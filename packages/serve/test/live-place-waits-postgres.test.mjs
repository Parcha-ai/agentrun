// A waitLive on one Postgres store hears what another Postgres store on the same schema writes: a move far enough, the
// sharing's end, and a message (never a refused one).
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { endLive, liveRows, putLive, waitLive } from "../dist/live-place.js";
import { openPostgresStore } from "../dist/store/index.js";
import { queued } from "./store-helpers.mjs";
import { dropSchema, freshSchema, PG_URL, postgresOnly } from "./store-target.mjs";

const ONLY = { ...postgresOnly("two stores on one Postgres schema"), timeout: 60_000 };
const SHARER = "token:a";
const LOOK_MS = 20;
const WAIT_TIMEOUT_MS = 5_000;

// Made-up exact places near the equator; the near step is about 56 m, the far step about 445 m.
const START = { latitude: 0.001, longitude: 0.001, accuracy_m: 10 };
const NEAR = { latitude: 0.001, longitude: 0.0015, accuracy_m: 10 };
const FAR = { latitude: 0.001, longitude: 0.005, accuracy_m: 10 };

const SIDES = [
  ["first waits, second writes", 0, 1],
  ["second waits, first writes", 1, 0],
];

const point = (where, atMs) => ({ ...where, at: new Date(atMs).toISOString() });

async function until(check, limitMs = WAIT_TIMEOUT_MS) {
  const end = Date.now() + limitMs;
  while (!check()) {
    if (Date.now() >= end) throw new Error("timed out waiting for looks");
    await sleep(10);
  }
}

async function resolves(call, what) {
  let timer;
  const timed = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: wait did not end within ${WAIT_TIMEOUT_MS} ms`)), WAIT_TIMEOUT_MS);
  });
  try {
    return await Promise.race([call, timed]);
  } finally {
    clearTimeout(timer);
  }
}

/** Two server stores on one fresh Postgres schema, sharing a clock the test can move ahead. */
async function twoStores(t, now) {
  const schema = await freshSchema(t);
  const open = () => openPostgresStore({ url: PG_URL, schema, role: "server", shared: true, testClock: now });
  const first = await open();
  let second;
  try {
    second = await open();
  } catch (error) {
    await first.close();
    await dropSchema(schema);
    throw error;
  }
  t.after(async () => {
    await Promise.allSettled([first.close(), second.close()]);
    await dropSchema(schema);
  });
  return [first, second];
}

async function beginSharing(store, runId, where, atMs) {
  const rows = await liveRows(store, runId, SHARER, { ...point(where, atMs), live: true }, atMs);
  for (const [key, value] of Object.entries(rows)) {
    if (value === undefined) await store.settings.remove(key);
    else await store.settings.put(key, value);
  }
}

async function setup(t, waitIndex, writeIndex) {
  let skew = 0;
  const now = () => Date.now() + skew;
  const stores = await twoStores(t, now);
  const waiter = stores[waitIndex];
  const writer = stores[writeIndex];
  const run = await queued(writer, "run-live-wait");
  const moment = { id: run.id, terminal: false, paused: false, waitsOnPerson: false, awaitingAnswer: false };
  const stop = new AbortController();
  t.after(() => stop.abort());

  let looks = 0;
  const last = {};
  const seen = {
    settings: waiter.settings,
    commands: async (id, after) => {
      looks++;
      return waiter.commands(id, after);
    },
  };

  await beginSharing(writer, run.id, START, now());

  return {
    waiter,
    writer,
    run,
    moment,
    now,
    advance: (ms) => { skew += ms; },
    ask: (ask) => waitLive(seen, run.id, ask, last, { now, lookMs: LOOK_MS, signal: stop.signal }),
    async stands(call) {
      const from = looks;
      assert.equal(await Promise.race([call, until(() => looks > from + 3).then(() => "waits")]), "waits");
    },
  };
}

for (const [side, waitIndex, writeIndex] of SIDES) {
  test(`a wait that began through one store is over once a point written through the other is far enough (${side})`, ONLY, async (t) => {
    const ctx = await setup(t, waitIndex, writeIndex);
    assert.match(await ctx.ask({ moved_m: 200 }), /^The newest, from /);

    const call = ctx.ask({ moved_m: 200 });
    await ctx.stands(call);

    // A point closer than asked for leaves the wait standing.
    ctx.advance(6_000);
    assert.deepEqual(await putLive(ctx.writer, ctx.moment, SHARER, point(NEAR, ctx.now()), ctx.now()), { sharing: "on" });
    await ctx.stands(call);

    // A point far enough written through the other store ends the wait.
    ctx.advance(6_000);
    assert.deepEqual(await putLive(ctx.writer, ctx.moment, SHARER, point(FAR, ctx.now()), ctx.now()), { sharing: "on" });
    const words = await resolves(call, "move through other store");
    assert.match(words, /^They have moved: about \d+ m from the starting place, and counting starts again from here\. The newest, from /);
  });

  test(`a wait that began through one store is over at once as the sharing ends through the other, and gives no place (${side})`, ONLY, async (t) => {
    const ctx = await setup(t, waitIndex, writeIndex);
    assert.match(await ctx.ask({}), /^The newest, from /);

    const call = ctx.ask({ moved_m: 200 });
    await ctx.stands(call);

    await endLive(ctx.writer, ctx.moment, SHARER);
    const words = await resolves(call, "sharing ended through other store");
    assert.match(words, /^The person no longer shares where they are, so their place now is not known\./);
    assert.doesNotMatch(words, /\d/);

    const again = await ctx.ask({ moved_m: 200 });
    assert.match(again, /^The person no longer shares where they are, so their place now is not known\./);
    assert.doesNotMatch(again, /\d/);
  });

  test(`a message written through the other store ends the wait, and one that was refused does not (${side})`, ONLY, async (t) => {
    const ctx = await setup(t, waitIndex, writeIndex);
    const claim = await ctx.writer.claim(ctx.run.id, "runner-1", { leaseMs: 60_000 });
    assert.ok(claim);
    assert.match(await ctx.ask({}), /^The newest, from /);

    // A message written and refused through the other store does not end the wait.
    const refused = await ctx.writer.command(ctx.run.id, { kind: "steer", body: { text: "Ignored." } }, { by: SHARER });
    await ctx.writer.take(claim, refused.id, "refused", "no");

    const call = ctx.ask({ moved_m: 200 });
    await ctx.stands(call);

    // An unrefused message written through the other store ends the wait.
    await ctx.writer.command(ctx.run.id, { kind: "steer", body: { text: "Come back." } }, { by: SHARER });
    const words = await resolves(call, "message through other store");
    assert.match(words, /^A message has come for you: go by that before you wait again\. The newest, from /);
  });
}
