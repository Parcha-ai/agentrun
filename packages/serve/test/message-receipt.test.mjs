// A host that lost the answer to a message looks it up (resolve_only) by what the message named, after_message_id (null:
// no message yet): the receipt of the message the server took, or a fence that a delayed send cannot pass.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { openStore } from "../dist/store/index.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { onPostgres, raw, serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";

const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const DAY = 86_400_000;

/** An API-only server (`apiOnly: false`: not hosted) with one run behind a gateway. `hang`: the run's first model request
 *  is never answered, so the run is working until a Stop. */
async function behind(t, { apiOnly = true, runner = true, hang = false } = {}) {
  await serverStoreOnTarget();
  const gateway = await startFauxGateway({ text: "Answered.", hang: () => hang && posts().length === 1 });
  const posts = () => gateway.requests.filter((request) => request.method === "POST");
  t.after(() => gateway.close());
  withEnv(t, { AGENT_MODEL_BASE_URL: gateway.url, AGENT_MODEL: "gpt-6.1-terra", AGENT_MODEL_PRICE: "10,20", AGENT_MODEL_API_KEY: "not-a-secret" }, NAMES);
  const data = join(await scratch(t), "agents");
  const at = { posts, data };
  const start = async (options) => Object.assign(at, { server: await serve(t, { data, apiOnly, faux: undefined, openStore: async (opts) => (at.db = await openStore(opts)), ...options }) });
  // An API-only server makes no agent: the agent and its run are made on the same data first.
  await start({ apiOnly: false, runner: false });
  const made = await at.server.api("POST", "/agents", agent("reader"));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = await at.server.api("POST", "/agents/reader/runs", { input: { content: "Read." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  at.runId = run.body.run_id;
  await at.server.close();
  await start({ runner });
  at.send = (body, key) => at.server.api("POST", `/runs/${at.runId}/messages`, { content: "Go on.", ...body }, key ? { "idempotency-key": key } : {});
  at.look = (body, key) => at.send({ ...body, resolve_only: true }, key);
  at.read = async () => (await at.server.api("GET", `/runs/${at.runId}`)).body;
  at.written = async () => (await at.server.store.commands(at.runId, 0)).filter((command) => command.kind === "steer").length;
  at.settle = async (status) => {
    await follow(at.server.api, at.runId, [status], { deadlineMs: 90_000 });
    return at.read();
  };
  /** The server again on the same data, with no kept answer file: the store alone says what was taken. */
  at.restart = async ({ forget = true } = {}) => {
    await at.server.close();
    if (forget) await rm(join(data, ".idempotency.json"), { force: true });
    await start({ runner });
  };
  /** Every stored receipt `ms` older, in the store itself (Postgres judges its age by the database's clock, which no test
   *  moves), then the server again: the store alone answers. */
  at.age = async (ms) => {
    const db = await raw(onPostgres ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(data, "store.sqlite"), { timeout: 15_000 });
    try {
      assert.ok((await db.run("UPDATE idempotency SET at = at - ?", ms)).changes > 0, "a stored receipt was aged");
    } finally {
      await db.close();
    }
    await at.restart();
  };
  return at;
}

const same = (reply, sent, note) => assert.deepEqual([reply.status, reply.body], [202, sent.body], note ?? JSON.stringify(reply.body));
/** With no kept answer the store's receipt answers: it says the run as it was at the write, so its `status` may differ
 *  from the first answer's. */
const taken = (reply, sent) => assert.deepEqual([reply.status, reply.body.message_id, reply.body.mode], [202, sent.body.message_id, sent.body.mode], JSON.stringify(reply.body));
const refused = (reply) => assert.deepEqual([reply.status, reply.body.error?.code], [412, "precondition_failed"], JSON.stringify(reply.body));

test("a taken message is looked up as its own receipt, also once the run ended and after a restart", { timeout: 200_000 }, async (t) => {
  const at = await behind(t);
  await at.settle("completed");
  const first = { after_message_id: null };
  const sent = await at.send(first, "first");
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await at.settle("completed");
  const next = { after_message_id: sent.body.message_id };
  const second = await at.send(next, "second");
  assert.equal(second.status, 202, JSON.stringify(second.body));
  await at.settle("completed");
  const posts = at.posts().length;
  same(await at.look(first, "first"), sent);
  same(await at.look(next, "second"), second);
  // Without a key there is nothing to look up (400, as before this lookup too).
  assert.equal((await at.look(first)).status, 400);
  await at.restart();
  taken(await at.look(first, "first"), sent);
  taken(await at.send(next, "second"), second);
  assert.deepEqual([await at.written(), at.posts().length], [2, posts]);
});

test("a message that never arrived is refused at the lookup, and its delayed send after it: no model request", { timeout: 200_000 }, async (t) => {
  const at = await behind(t);
  await at.settle("completed");
  const posts = at.posts().length;
  for (const lookup of await Promise.all([at.look({ after_message_id: null }, "lost"), at.look({ after_message_id: null }, "lost")])) refused(lookup);
  refused(await at.send({ after_message_id: null }, "lost"));
  await at.restart();
  refused(await at.send({ after_message_id: null }, "lost"));
  assert.deepEqual([await at.written(), at.posts().length, (await at.read()).status], [0, posts, "completed"]);
});

test("after a person's Stop: a message whose answer was lost is taken once, and one that never arrived not at all", { timeout: 200_000 }, async (t) => {
  const at = await behind(t, { hang: true });
  await follow(at.server.api, at.runId, ["working"], { deadlineMs: 90_000, done: () => at.posts().length === 1 });
  assert.equal((await at.server.api("POST", `/runs/${at.runId}/stop`, {})).status < 300, true);
  await at.settle("input_required");
  refused(await at.look({ after_message_id: null }, "never"));
  refused(await at.send({ after_message_id: null }, "never"));
  assert.deepEqual([await at.written(), at.posts().length], [0, 1]);
  const body = { after_message_id: null };
  const sent = await at.send(body, "after-stop");
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  same(await at.look(body, "after-stop"), sent);
  await at.settle("completed");
  same(await at.send(body, "after-stop"), sent);
  await at.restart({ forget: false });
  same(await at.look(body, "after-stop"), sent);
  same(await at.send(body, "after-stop"), sent);
  await at.restart();
  taken(await at.look(body, "after-stop"), sent);
  taken(await at.send(body, "after-stop"), sent);
  assert.deepEqual([await at.written(), at.posts().length], [1, 2]);
});

test("a hosted server answers the lookup for seven days, and no longer after them", { timeout: 100_000 }, async (t) => {
  const at = await behind(t, { runner: false });
  assert.equal((await at.server.api("GET", "/capabilities")).body.features.messages.durable_after_message, true);
  const body = { after_message_id: null };
  const sent = await at.send(body, "kept");
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await at.age(7 * DAY - 60_000);
  taken(await at.look(body, "kept"), sent);
  await at.age(120_000);
  refused(await at.look(body, "kept"));
  assert.equal(await at.written(), 1);
});

test("after two days and a later plain message, a taken message is still looked up as its receipt", { timeout: 100_000 }, async (t) => {
  const at = await behind(t, { runner: false });
  const body = { after_message_id: null };
  const sent = await at.send(body, "kept");
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await at.age(2 * DAY);
  assert.equal((await at.send({}, "plain")).status, 202);
  taken(await at.look(body, "kept"), sent);
  taken(await at.send(body, "kept"), sent);
  assert.equal(await at.written(), 2);
});

test("after two days and a later plain message, a refused key still refuses its delayed send: no model request", { timeout: 200_000 }, async (t) => {
  const at = await behind(t);
  await at.settle("completed");
  refused(await at.look({ after_message_id: null }, "lost"));
  await at.age(2 * DAY);
  assert.equal((await at.send({}, "plain")).status, 202);
  await at.settle("completed");
  const posts = at.posts().length;
  // The send first: a lookup would refuse the key anew.
  refused(await at.send({ after_message_id: null }, "lost"));
  refused(await at.look({ after_message_id: null }, "lost"));
  assert.deepEqual([await at.written(), at.posts().length, (await at.read()).status], [1, posts, "completed"]);
});

test("a plain message sent again after two days answers as its first: one message, no second model request", { timeout: 200_000 }, async (t) => {
  const at = await behind(t);
  await at.settle("completed");
  const sent = await at.send({}, "plain");
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await at.settle("completed");
  const posts = at.posts().length;
  await at.age(2 * DAY);
  taken(await at.send({}, "plain"), sent);
  assert.deepEqual([await at.written(), at.posts().length, (await at.read()).status], [1, posts, "completed"]);
});

test("a server that is not hosted keeps the receipt one day and does not name the feature", { timeout: 100_000 }, async (t) => {
  const at = await behind(t, { apiOnly: false, runner: false });
  assert.equal((await at.server.api("GET", "/capabilities")).body.features.messages.durable_after_message, undefined);
  const body = { after_message_id: null };
  const sent = await at.send(body, "kept");
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await at.age(DAY - 60_000);
  taken(await at.look(body, "kept"), sent);
  await at.age(120_000);
  refused(await at.look(body, "kept"));
  assert.equal(await at.written(), 1);
});

/** One keyed message without resolve_only to a queued run, with the key the server kept its receipt under. */
async function receiptOf(t, body) {
  const at = await behind(t, { runner: false });
  const lookup = t.mock.method(at.db, "mutationReceipt");
  const sent = await at.send(body, "one");
  const key = lookup.mock.calls[0].arguments[0];
  const answer = { run_id: at.runId, message_id: sent.body.message_id, mode: "steer", status: "queued", state: "working", poll_after_ms: 1000 };
  assert.deepEqual([sent.status, JSON.stringify(sent.body)], [202, JSON.stringify(answer)]);
  const kept = await at.db.mutationReceipt(key);
  assert.equal(JSON.stringify(kept.answer), JSON.stringify({ status: 202, body: answer }));
  return { at, sent, key };
}

test("a message without after_message_id keeps the same answer and receipt, on a hosted server seven days too", { timeout: 100_000 }, async (t) => {
  const { key } = await receiptOf(t, {});
  assert.equal(key.lifetimeMs, 7 * DAY);
});

test("a message that names after_message_id answers the same and keeps its receipt seven days, its key taken for that long", { timeout: 100_000 }, async (t) => {
  const { at, sent, key } = await receiptOf(t, { after_message_id: null });
  assert.equal(key.lifetimeMs, 7 * DAY);
  await at.age(2 * DAY);
  taken(await at.send({ after_message_id: null }, "one"), sent);
  const other = await at.send({ content: "Another.", after_message_id: null }, "one");
  assert.equal(other.body.error?.code, "idempotency_mismatch", JSON.stringify(other.body));
  const plain = await at.look({}, "plain");
  assert.deepEqual([plain.status, plain.body.error?.message], [400, "resolve_only requires a keyed steer, conditional answer, guarded follow-up or message naming after_message_id, and must be true when supplied"]);
  assert.equal(await at.written(), 1);
});
