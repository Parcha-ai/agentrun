// Wakes are sent here by a client of the test's own (pg_notify), never by queue(): a store of this process reaches its own
// watchers through the in-process wake, which would pass these tests with Postgres delivery broken.
// The Postgres wake for a queued run (PgConnection.listenQueued / notifyQueued, through store.watchCommands): a run another
// store of the schema queues is heard as a "queued" wake; a LISTEN connection that is lost (the database restarted, the
// network dropped: here its backend is terminated) is opened again, and the runner's poll covers what is queued meanwhile;
// the payload is the run id and nothing else. Runs only on Postgres (AGENTRUN_TEST_PG_URL).
import assert from "node:assert/strict";
import { test } from "node:test";
import { queue, sleep, stores, until, release } from "./runner-support.mjs";
import { client, postgresOnly } from "./store-target.mjs";

const PG = postgresOnly("LISTEN/NOTIFY");

const schemaOf = (opened) => opened.file.slice("pg:".length);
const channelOf = (opened) => `agentrun_queued_${schemaOf(opened)}`.slice(0, 63);

/** Tells `runId` queued on the schema's channel from a connection that is no store's. */
async function notify(opened, runId) {
  const sender = await client();
  try {
    await sender.query("SELECT pg_notify($1, $2)", [channelOf(opened), runId]);
  } finally {
    await sender.end();
  }
}

/** Ends every LISTEN backend of `schema`, as a database restart or a dropped network would; the count ended. */
async function cutListeners(schema) {
  const admin = await client();
  try {
    const { rows } = await admin.query("SELECT pid FROM pg_stat_activity WHERE application_name = $1", [`agentrun-store-listen:${schema}`]);
    for (const { pid } of rows) await admin.query("SELECT pg_terminate_backend($1)", [pid]);
    return rows.length;
  } finally {
    await admin.end();
  }
}

test("a run the server queues is told on the schema's channel, with its id as the only payload", { ...PG, timeout: 30_000 }, async () => {
  const opened = await stores();
  const heard = await client();
  const payloads = [];
  heard.on("notification", (message) => message.channel === channelOf(opened) && payloads.push(message.payload));
  try {
    await heard.query(`LISTEN "${channelOf(opened)}"`);
    await queue(opened.server, "run-1");
    await until(() => payloads.length > 0, "the NOTIFY");
    assert.deepEqual(payloads, ["run-1"]);
  } finally {
    await heard.end();
    await release(opened);
  }
});

test("a NOTIFY on the channel wakes a watcher as queued", { ...PG, timeout: 30_000 }, async () => {
  const opened = await stores();
  const woke = [];
  const unwatch = opened.runners[0].watchCommands((event) => woke.push(event));
  try {
    await sleep(300);
    await notify(opened, "run-1");
    await until(() => woke.some((event) => event.what === "queued" && event.runId === "run-1"), "the NOTIFY's wake");
  } finally {
    unwatch();
    await release(opened);
  }
});

test("a lost LISTEN connection is opened again, and a run queued after it wakes the watcher", { ...PG, timeout: 30_000 }, async () => {
  const opened = await stores();
  const woke = [];
  const unwatch = opened.runners[0].watchCommands((event) => woke.push(event.runId));
  try {
    await until(() => listening(schemaOf(opened)), "the LISTEN connection up");
    assert.equal(await cutListeners(schemaOf(opened)), 1, "one listener ended");
    // The retry is 2 s after the loss: a notice inside it is lost to the watcher (the runner's poll finds the run), one
    // after it wakes.
    await notify(opened, "during-gap");
    await until(() => listening(schemaOf(opened)), "the LISTEN connection back", 10_000);
    await sleep(200);
    await notify(opened, "after-gap");
    await until(() => woke.includes("after-gap"), "the wake after the reconnect");
  } finally {
    unwatch();
    await release(opened);
  }
});

test("closing the last watcher ends the LISTEN connection", { ...PG, timeout: 30_000 }, async () => {
  const opened = await stores();
  const unwatch = opened.runners[0].watchCommands(() => undefined);
  try {
    await until(() => listening(schemaOf(opened)), "the LISTEN connection up");
    unwatch();
    await until(async () => !(await listening(schemaOf(opened))), "the LISTEN connection closed");
  } finally {
    await release(opened);
  }
});

async function listening(schema) {
  const admin = await client();
  try {
    const { rows } = await admin.query("SELECT 1 FROM pg_stat_activity WHERE application_name = $1", [`agentrun-store-listen:${schema}`]);
    return rows.length > 0;
  } finally {
    await admin.end();
  }
}
