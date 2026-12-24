// A run's moves from the model login it is on (MessageCreate `model_access`, model-access-move.ts), to a model key and to a
// newer sign-in of the same connection, over the API with no runner: who may ask, what the key must serve, and what the
// message's write leaves in the run's launch, on either store. The turn itself, through the pinned CLI, is
// host-model-login.test.mjs. The gateway is a stand-in; every key is made up.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { agent, asOwner, serve, withEnv } from "./support.mjs";
import { dropSchema, freshSchema, onPostgres, PG_URL } from "./store-target.mjs";
import { evidence } from "./turn-evidence.mjs";

const { mintSecret } = await import("../dist/standard-webhooks.js");
const { readLaunchBody } = await import("../dist/run-launch.js");
const { claimSecrets, openRunModelKey } = await import("../dist/runner/claim-secrets.js");
const { usageJournalSample } = await import("../dist/run-usage.js");
const { staysInRunner } = await import("../dist/runner/run-child-host.js");
const { writeLearningJudge } = await import("../dist/learning-judge.js");
const { signInMoveOf } = await import("../dist/model-access-move.js");
const { modelAccessOf } = await import("../dist/model-access.js");
const { modelLoginCheck } = await import("../dist/model-login-claim.js");
const LIMIT_END = { state: "stopped", outcome: "stopped", summary: "model_login_plan_limit: made up" };
const DONE = { state: "ended", outcome: "completed", summary: "Done." };
const MOVE = { content: "Go on.", model_access: { kind: "model_key" }, model_key: "not-a-secret-key" };
/** The login every run here starts on, at `generation` (5 at its start), and a message that moves a run to it. */
const signIn = (generation, more = {}) => ({ kind: "host_login", provider: "claude", connection_id: "conn-1", generation, ...more });
const newer = (generation, more) => ({ content: "Go on.", model_access: signIn(generation, more) });

/** A gateway that lists `lists[key]` to each key: ids, or a status it refuses the list with. */
async function gateway(t, lists) {
  const server = createServer((req, res) => {
    const listed = lists[String(req.headers.authorization).replace("Bearer ", "")] ?? 401;
    if (typeof listed === "number") return void res.writeHead(listed, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "made up" } }));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: listed.map((id) => ({ id })) }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

/** A server whose host supplies model logins, with an agent; `run(end)` is a run of it on its host's login that ended so. */
async function hosted(t, { lists = { "not-a-secret-key": ["claude-sonnet-5-5"] }, model = "anthropic/claude-sonnet-5-5", env = {}, computer, ...options } = {}) {
  const url = await gateway(t, lists);
  if (onPostgres) {
    const schema = await freshSchema();
    withEnv(t, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
    t.after(() => dropSchema(schema));
  }
  withEnv(t, { AGENT_MODEL_BASE_URL: url, ANTHROPIC_BASE_URL: url, PARALLEL_API_KEY: "not-a-secret", ...env }, ["AGENT_MODEL_API_KEY", "ANTHROPIC_API_KEY"]);
  const server = await serve(t, { runner: false, runnerApart: true, faux: undefined, harnesses: false, launchHook: { url: "http://127.0.0.1:9/agentrun/firings", secret: mintSecret() }, ...options });
  const { api, store } = server;
  const made = await api("POST", "/agents", agent("coder", { harness: "claude-agent", model, tools: ["web_search"], ...(computer ? { computer } : {}) }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = async (end, body = { model_access: signIn(5) }) => {
    const started = await api("POST", "/agents/coder/runs", { input: { content: "Do the task." }, max_cost_usd: 5, ...body });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const id = started.body.run_id;
    if (end) await finish(store, id, end);
    return id;
  };
  const launch = async (id) => (await store.runs.launch(id)).body;
  const send = (id, body, headers) => api("POST", `/runs/${id}/messages`, body, headers);
  /** The refusal of `body`, after which the run is as it was: its launch, its state and its commands. */
  const refused = async (id, body, by = api) => {
    const now = async () => JSON.stringify([await store.runs.launch(id), await store.runs.get(id), await store.commands(id, 0)], (key, value) => (value instanceof Uint8Array ? [...value] : value));
    const before = await now();
    const answer = await by("POST", `/runs/${id}/messages`, body);
    assert.ok(answer.status >= 400, JSON.stringify(answer.body));
    assert.equal(await now(), before, "nothing was written");
    const { code, fields, details } = answer.body.error;
    return { status: answer.status, code, fields: (fields ?? []).map((one) => [one.field, one.code]), reason: details?.reason, message: `${answer.body.error.message} ${JSON.stringify(fields ?? [])}` };
  };
  return { ...server, server, run, launch, send, refused };
}
/** Ends run `id` as `end` says, its journal with `records` of the runner's; `reads`: once its turn took its messages, as a
 *  turn that ran did. */
async function finish(store, id, end, records = [], { reads = false } = {}) {
  const claim = await store.claim(id, "runner-a", { leaseMs: 60_000 });
  // The first message, which a run that waits for another reads by.
  const journal = store.journal(claim);
  const user = { id: await journal.mintId(), conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "Do the task.", timestamp: Date.now() }] };
  if ((await store.runs.get(id)).epoch === 1) await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, { type: "entry", value: user }], BACKGROUND_CONTEXT);
  if (reads) for (const command of await store.commands(id, 0)) if (command.takenAt === null) await store.take(claim, command.id);
  for (const record of records) await commitWrites(journal, [{ type: "entry", value: { id: await journal.mintId(), conversationId: 1, model: [], ...record } }], BACKGROUND_CONTEXT);
  await store.runs.update(claim, { costUsd: 0, ...end });
}

test("a move writes a run on a key with its message: no login, the same model, its web ranking back, and its read says where the login's turns end", { timeout: 120_000 }, async (t) => {
  const { api, store, run, launch, send } = await hosted(t);
  for (const end of [LIMIT_END, DONE]) {
    const id = await run(end);
    const before = await launch(id);
    assert.equal(before.plane.jev, "off", "positive control");
    const view = (await api("GET", `/runs/${id}`)).body;
    const { epoch, endedAt } = await store.runs.get(id);
    const last = `${epoch}.${endedAt}`;
    assert.deepEqual([view.model_payer, view.web_ranking.enabled], [{ now: "host_login" }, false]);
    const sent = await send(id, { ...MOVE, after_message_id: null });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    assert.deepEqual([sent.body.run_id, sent.body.mode], [id, "follow_up"]);
    const { model_access_moved: moved, ...after } = await launch(id);
    const { model_access: _login, plane: { jev: _off, ...plane }, ...rest } = before;
    assert.deepEqual(after, { ...rest, plane }, "nothing else of the launch changed");
    assert.deepEqual([moved.message_id, moved.after_turn], [sent.body.message_id, last]);
    const read = (await api("GET", `/runs/${id}`)).body;
    assert.deepEqual(read.model_payer, { now: "model_key", moved: { after_turn: last, message_id: sent.body.message_id, at: new Date(moved.at).toISOString() } });
    assert.equal(read.web_ranking, undefined);
    assert.equal((await store.commands(id, 0)).length, 1);
  }
});

test("a retry of a move under its key is its first answer; a second move, sent after it or beside it, is refused", { timeout: 120_000 }, async (t) => {
  const { store, run, send, refused, launch } = await hosted(t);
  const id = await run(LIMIT_END);
  const both = await Promise.all([send(id, MOVE, { "idempotency-key": "one" }), send(id, MOVE, { "idempotency-key": "two" })]);
  assert.deepEqual(both.map((one) => one.status).sort(), [202, 409], JSON.stringify(both.map((one) => one.body)));
  const won = both.findIndex((one) => one.status === 202);
  const again = await send(id, MOVE, { "idempotency-key": ["one", "two"][won] });
  assert.deepEqual([again.status, again.body.message_id], [202, both[won].body.message_id]);
  assert.equal((await store.commands(id, 0)).length, 1);
  await finish(store, id, DONE);
  const kept = (await launch(id)).model_access_moved;
  assert.deepEqual((({ status, code, reason }) => [status, code, reason])(await refused(id, MOVE)), [409, "not_continuable", "model_access_moved"]);
  const next = await send(id, { content: "More.", model_key: "not-a-secret-key" });
  assert.equal(next.status, 202, JSON.stringify(next.body));
  assert.deepEqual((await launch(id)).model_access_moved, kept);
});

test("a move that names the last message is refused, in its write, once another message came first", { timeout: 120_000 }, async (t) => {
  let id, between = async () => { between = undefined; await store.runs.reopen(id, { kind: "steer", body: { text: "Another first.", message_id: "msg_other" } }); await finish(store, id, LIMIT_END); };
  const { store, run, launch, send } = await hosted(t, { beforeSubmit: () => between?.() });
  id = await run(LIMIT_END);
  const late = await send(id, { ...MOVE, after_message_id: null });
  assert.deepEqual([late.status, late.body.error?.code, (await launch(id)).model_access?.kind], [409, "raise_superseded", "host_login"], JSON.stringify(late.body));
});

test("a move aimed at a completed turn, as a run with per-turn budgets asks: taken at that turn alone", { timeout: 120_000 }, async (t) => {
  const { store, run, launch, send, refused } = await hosted(t);
  const first = await run();
  const { agentId, revisionId } = await store.runs.get(first);
  const id = "run-1"; // The one turn-evidence.mjs's samples are of.
  await store.runs.create({ id, agentId, revisionId }, { body: { ...(await launch(first)), host_scope: { source: "example", kind: "session", id: "scope-42", version: "1" }, turn_id: "one", turn_rates: { "*": 1 }, features: { turn_budget_v1: true } } });
  await finish(store, id, LIMIT_END);
  await evidence(store, id, 23);
  const { epoch, endedAt } = await store.runs.get(id);
  const body = { ...MOVE, expect_mode: "follow_up", follow_up_after: `${epoch}.${endedAt}`, expected_turn_id: "one" };
  const stale = await send(id, { ...body, expected_turn_id: "two" }, { "idempotency-key": "stale" });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.ok((await launch(id)).model_access, "a refused move leaves the login");
  assert.ok((await refused(id, MOVE)).status === 409, "nor does one that names no turn");
  const sent = await send(id, body, { "idempotency-key": "next" });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.notEqual(sent.body.turn_budget.turn_id, "one");
  assert.deepEqual(((moved) => [moved.model_access, moved.model_access_moved.after_turn])(await launch(id)), [undefined, `${epoch}.${endedAt}`]);
  assert.deepEqual((await send(id, body, { "idempotency-key": "next" })).body, sent.body);
});

test("only a server token asks for a move, in words of its own, with a key; every other ask is refused and writes nothing", { timeout: 120_000 }, async (t) => {
  const { run, refused, server, store } = await hosted(t);
  const id = await run(LIMIT_END);
  const shape = async (body) => { const { status, fields } = await refused(id, body); return [status, fields]; };
  const { model_key: _key, ...keyless } = MOVE;
  assert.deepEqual(await shape(keyless), [422, [["model_key", "model_access_key_missing"]]]);
  assert.deepEqual(await shape({ content: "Go on.", model_key: "not-a-secret-key" }), [422, [["model_key", "model_access_model_key"]]], "a key alone never moves a run");
  for (const value of [{ kind: "host_login" }, { kind: "model_key", more: true }, "model_key", null]) {
    assert.deepEqual(await shape({ ...MOVE, model_access: value }), [422, [["model_access", "model_access_invalid"]]], JSON.stringify(value));
  }
  assert.deepEqual(await shape({ ...MOVE, expect_mode: "steer" }), [422, [["expect_mode", "model_access_turn"]]]);
  assert.deepEqual(await shape({ ...MOVE, question_asked_at: "2026-01-01T00:00:00.000Z" }), [422, [["question_asked_at", "model_access_turn"]]]);
  // The owner's session, as the console sends a person's message.
  const person = await refused(id, MOVE, asOwner(server));
  assert.deepEqual([person.status, person.reason], [403, "model_access_server_token"], person.message);
  // A run that is not stopped or done takes none: queued, working and failed.
  const queued = await run();
  assert.equal((await refused(queued, MOVE)).status, 412);
  await store.claim(queued, "runner-b", { leaseMs: 60_000 });
  assert.equal((await refused(queued, MOVE)).status, 412);
  const failed = await run({ state: "failed", outcome: null, summary: "model_login_forbidden: made up" });
  assert.deepEqual((({ status, code }) => [status, code])(await refused(failed, MOVE)), [409, "not_continuable"]);
});

test("a key that can't run the run's model is refused before anything is written, and one whose list can't be read decides at its turn", { timeout: 120_000 }, async (t) => {
  const { run, refused, send } = await hosted(t, { lists: { "not-a-secret-other": ["claude-haiku-5-5", "gpt-6"], "not-a-secret-broken": 500, "not-a-secret-all": ["claude-*"] } });
  const id = await run(LIMIT_END);
  for (const [key, words] of [["not-a-secret-other", /does not list claude-sonnet-5-5/], ["not-a-secret-unknown", /refused the key/]]) {
    const { status, fields, message } = await refused(id, { ...MOVE, model_key: key });
    assert.deepEqual([status, fields], [422, [["model_key", "model_access_key_model"]]], message);
    assert.match(message, words);
  }
  assert.equal((await send(id, { ...MOVE, model_key: "not-a-secret-all" })).status, 202);
  assert.equal((await send(await run(DONE), { ...MOVE, model_key: "not-a-secret-broken" })).status, 202);
});

test("a server whose Claude models go straight to Anthropic has no route for a key: the move is refused", { timeout: 120_000 }, async (t) => {
  const { run, refused } = await hosted(t, { env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9" } });
  const { status, fields } = await refused(await run(LIMIT_END), MOVE);
  assert.deepEqual([status, fields], [422, [["model_key", "model_access_key_model"]]]);
});

test("a run on the gateway's Claude model moves to that model, the one its login ran", { timeout: 120_000 }, async (t) => {
  const { run, launch, send } = await hosted(t, { model: "agent-model/claude-sonnet-5-5" });
  const id = await run(LIMIT_END);
  assert.deepEqual((await launch(id)).model, { provider: "anthropic", modelId: "claude-sonnet-5-5" }, "positive control");
  const sent = await send(id, MOVE);
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.deepEqual((await launch(id)).model, { provider: "agent-model", modelId: "claude-sonnet-5-5" });
});

test("a run is laid no model key of the server's before its move, and from the move on is one on a key: it holds its own", { timeout: 120_000 }, async (t) => {
  const sealKey = randomBytes(32);
  const { store, run, launch, send } = await hosted(t, { env: { AGENTRUN_SEAL_KEY: sealKey.toString("base64") } });
  const id = await run(LIMIT_END);
  const revision = await store.agents.revision((await store.runs.get(id)).revisionId);
  const laid = async () => (await claimSecrets({ store, sealKey, env: { ANTHROPIC_API_KEY: "not-a-secret" }, redact: { carry() {} } }, revision, readLaunchBody(await launch(id)), id)).ANTHROPIC_API_KEY;
  assert.equal(await laid(), undefined);
  assert.equal(await openRunModelKey({ store, sealKey }, id), undefined);
  assert.equal((await send(id, MOVE)).status, 202);
  assert.equal(await laid(), "not-a-secret", "as any run on a key: its runner drops it for the run's own");
  assert.equal((await openRunModelKey({ store, sealKey }, id))?.key, MOVE.model_key);
});

test("a move leaves the usage lines of the login's turns as they were: their provider and their id, which a host settles by", { timeout: 120_000 }, async (t) => {
  // An agent on the gateway's Claude model: the move puts the launch's model back on the gateway, whose provider no line names.
  const { api, store, run, launch, send } = await hosted(t, { model: "agent-model/claude-sonnet-5-5" });
  const first = await run();
  const { agentId, revisionId } = await store.runs.get(first);
  const id = "run-1";
  await store.runs.create({ id, agentId, revisionId }, { body: { ...(await launch(first)), host_scope: { source: "example", kind: "session", id: "scope-42", version: "1" }, turn_id: "one", turn_rates: { "*": 1 }, features: { turn_budget_v1: true } } });
  await finish(store, id, LIMIT_END, [
    { kind: "runner.request", data: { turn: 1, model: "claude-sonnet-5-5", plan: true } },
    { kind: "runner.turn", data: { turn: 1, usd: 0, billing: "plan", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } } },
  ]);
  const lines = async () => {
    const read = (await api("GET", `/runs/${id}/usage`)).body.lines.filter((line) => line.billing === "plan");
    const kept = (await usageJournalSample(store, id)).lines.filter((line) => line.billing === "plan");
    return [read.map((line) => line.provider), kept.map((line) => [line.provider, line.sourceLineId])];
  };
  const before = await lines();
  assert.deepEqual([before[0], before[1].map(([provider]) => provider)], [["anthropic"], ["anthropic"]], "positive control");
  await evidence(store, id, 23);
  const { epoch, endedAt } = await store.runs.get(id);
  const sent = await send(id, { ...MOVE, expect_mode: "follow_up", follow_up_after: `${epoch}.${endedAt}`, expected_turn_id: "one" }, { "idempotency-key": "next" });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.equal((await launch(id)).model.provider, "agent-model");
  await finish(store, id, { state: "failed", outcome: null, summary: "made up" }); // An end that leaves its message unread is final.
  assert.deepEqual(await lines(), before);
});

test("a move checks the run's computer in the region of the disk the run is on, not of the one its agent has now", { timeout: 120_000 }, async (t) => {
  // The server's own region has no sandboxes, so the check passes in the disk's region alone.
  const { api, store, run, launch, send } = await hosted(t, { env: { AGENTRUN_ARCHIL_REGION: "gcp-us-central1", ARCHIL_API_KEY_AWS_US_EAST_1: "not-a-secret-east" }, computer: { kind: "sandbox", provider: "archil" } });
  const disk = { diskId: "dsk-00000000000000ab", region: "aws-us-east-1" };
  await store.settings.put("archil.agent.coder", disk);
  const id = await run(LIMIT_END);
  assert.deepEqual((await launch(id)).archil_disk, { disk_id: disk.diskId, kind: "agent", region: disk.region }, "positive control");
  await store.settings.put("archil.agent.coder", { diskId: "dsk-00000000000000ac" });
  const sent = await send(id, MOVE);
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
});

test("a run that is on no login has nothing to move, and a runner of an earlier build holds a move back", { timeout: 120_000 }, async (t) => {
  const { store, run, refused } = await hosted(t);
  const keyed = await run(DONE, { model_key: "not-a-secret-key" });
  assert.deepEqual((({ status, fields }) => [status, fields])(await refused(keyed, MOVE)), [422, [["model_access", "model_access_no_login"]]]);
  const id = await run(LIMIT_END);
  await store.runners.put({ runner: "runner-old", incarnation: "i-old", refused: null, slots: 4, version: "0.1.0-beta.1000" });
  assert.deepEqual((({ status, code }) => [status, code])(await refused(id, MOVE)), [503, "unavailable"]);
});

test("GET /capabilities says a message takes each move where a start takes the login", { timeout: 120_000 }, async (t) => {
  const { api } = await hosted(t);
  const { features } = (await api("GET", "/capabilities")).body;
  assert.deepEqual([features.model_login, features.model_login_move, features.model_login_generation], [true, true, true]);
});

test("a message moves a run to a newer sign-in of its connection, more than once: its launch's generation alone changes, and a plain message leaves it", { timeout: 120_000 }, async (t) => {
  const { api, store, run, launch, send } = await hosted(t);
  for (const end of [LIMIT_END, { ...LIMIT_END, summary: "stopped" }, DONE]) {
    const id = await run(end);
    const before = await launch(id);
    const sent = await send(id, newer(6), { "idempotency-key": `first-${id}` });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    assert.deepEqual([sent.body.run_id, sent.body.mode], [id, "follow_up"]);
    assert.deepEqual(await launch(id), { ...before, model_access: signIn(6) });
    await ran(store, id);
    // A retry under its key is its first answer, though the run is on that generation by now.
    const again = await send(id, newer(6), { "idempotency-key": `first-${id}` });
    assert.deepEqual([again.status, again.body.message_id], [202, sent.body.message_id]);
    assert.equal((await store.commands(id, 0)).length, 1);
    // A key beside it is refused under that key too, and where the answer alone is asked for: neither answers for it.
    for (const over of [{}, { resolve_only: true, expect_mode: "follow_up", follow_up_after: "1.1" }]) {
      const keyed = await send(id, { ...newer(6), ...over, model_key: "not-a-secret-key" }, { "idempotency-key": `first-${id}` });
      assert.deepEqual([keyed.status, keyed.body.error?.fields?.map((one) => [one.field, one.code])], [422, [["model_key", "model_access_model_key"]]], JSON.stringify(keyed.body));
    }
    const plain = await send(id, { content: "More." });
    assert.deepEqual([plain.status, plain.body.mode], [202, "follow_up"]);
    await ran(store, id);
    assert.deepEqual((await launch(id)).model_access, signIn(6));
    assert.equal((await send(id, newer(9))).status, 202);
    assert.deepEqual(await launch(id), { ...before, model_access: signIn(9) });
    assert.deepEqual((await api("GET", `/runs/${id}`)).body.model_payer, { now: "host_login" });
  }
});

test("a move to a newer sign-in is refused for another connection, a generation not higher, a key beside it and a run on no login, and nothing is written", { timeout: 120_000 }, async (t) => {
  const { store, run, refused, server } = await hosted(t);
  const id = await run(LIMIT_END);
  const said = async (body, on = id) => { const { status, fields } = await refused(on, body); return [status, fields]; };
  assert.deepEqual(await said(newer(6, { connection_id: "conn-2" })), [422, [["model_access", "model_access_connection"]]]);
  const equal = await refused(id, newer(5));
  assert.deepEqual([equal.status, equal.fields], [422, [["model_access", "model_access_generation"]]]);
  assert.match(equal.message, /already on generation 5/);
  assert.deepEqual(await said(newer(4)), [422, [["model_access", "model_access_generation"]]]);
  for (const over of [{ provider: "other" }, { kind: "other" }, { generation: "6" }, { more: true }]) {
    assert.deepEqual(await said(newer(6, over)), [422, [["model_access", "model_access_invalid"]]], JSON.stringify(over));
  }
  assert.deepEqual(await said({ ...newer(6), model_key: "not-a-secret-key" }), [422, [["model_key", "model_access_model_key"]]]);
  for (const over of [{ expect_mode: "steer" }, { question_asked_at: "2026-01-01T00:00:00.000Z" }, { max_cost_usd: 1 }, { max_cost_usd: 1, ...MOVE }]) {
    assert.deepEqual(await said({ ...newer(6), ...over }), [422, [[Object.keys(over)[0], "model_access_turn"]]]);
  }
  const person = await refused(id, newer(6), asOwner(server));
  assert.deepEqual([person.status, person.reason], [403, "model_access_server_token"], person.message);
  const queued = await run();
  assert.equal((await refused(queued, newer(6))).status, 412);
  await store.claim(queued, "runner-b", { leaseMs: 60_000 });
  assert.equal((await refused(queued, newer(6))).status, 412);
  const failed = await run({ state: "failed", outcome: null, summary: "model_login_refused: made up" });
  assert.deepEqual((({ status, code }) => [status, code])(await refused(failed, newer(6))), [409, "not_continuable"]);
  assert.deepEqual(await said(newer(6), await run(DONE, { model_key: "not-a-secret-key" })), [422, [["model_access", "model_access_no_login"]]]);
});

test("a run that moved to a model key stays on it, and a runner of an earlier build holds a newer sign-in back", { timeout: 120_000 }, async (t) => {
  const { store, run, send, refused } = await hosted(t);
  const id = await run(LIMIT_END);
  assert.equal((await send(id, MOVE)).status, 202);
  await ran(store, id);
  assert.deepEqual((({ status, code, reason }) => [status, code, reason])(await refused(id, newer(6))), [409, "not_continuable", "model_access_moved"]);
  const other = await run(LIMIT_END);
  await store.runners.put({ runner: "runner-old", incarnation: "i-old", refused: null, slots: 4, version: "0.1.0-beta.1000" });
  assert.deepEqual((({ status, code }) => [status, code])(await refused(other, newer(6))), [503, "unavailable"]);
});

test("a move to a newer sign-in leaves what the earlier turns used as it was", { timeout: 120_000 }, async (t) => {
  const { api, store, run, send } = await hosted(t);
  const turn = (input) => [
    { kind: "runner.request", data: { turn: 1, model: "claude-sonnet-5-5", plan: true } },
    { kind: "runner.turn", data: { turn: 1, usd: 0, billing: "plan", usage: { input, output: 5, cacheRead: 0, cacheWrite: 0 } } },
  ];
  const id = await run();
  await finish(store, id, LIMIT_END, turn(10));
  const lines = async () => (await api("GET", `/runs/${id}/usage`)).body.lines;
  const before = await lines();
  assert.deepEqual(before.map((line) => [line.billing, line.usd]), [["plan", 0]], "positive control");
  assert.equal((await send(id, newer(6))).status, 202);
  await ran(store, id);
  assert.deepEqual(await lines(), before);
});

/** The turn a message opened, run to its end. */
const ran = (store, id) => finish(store, id, DONE, [], { reads: true });

/** Another server's write of a message to run `id`, straight to the store: with `generation`, one that moves it there. */
const beside = async (store, id, generation) => store.runs.reopen(id, { kind: "steer", body: { text: "Beside.", message_id: `beside-${generation}` } },
  generation === undefined ? {} : { relaunch: signInMoveOf((await store.runs.launch(id)).body, modelAccessOf(signIn(generation))).relaunch });

test("a newer sign-in whose checks passed is refused at its write where another message came first, and never takes the run back", { timeout: 120_000 }, async (t) => {
  let between;
  const { store, run, launch, send } = await hosted(t, { beforeSubmit: async (id) => { const now = between; between = undefined; await now?.(id); } });
  const raced = async (body, first) => {
    const id = await run(LIMIT_END);
    between = first;
    const { status, body: answer } = await send(id, body);
    return { status, code: answer.error?.fields?.[0]?.code ?? answer.error?.details?.reason, on: (await launch(id)).model_access?.generation, messages: (await store.commands(id, 0)).length };
  };
  // A plain message opened the run first: its turn runs on the login the run had.
  assert.deepEqual(await raced(newer(6), (id) => beside(store, id)), { status: 412, code: "mode_not_expected", on: 5, messages: 1 });
  // The other way round: the plain message goes into the turn the newer sign-in opened.
  assert.deepEqual(await raced({ content: "Go on." }, (id) => beside(store, id, 6)), { status: 202, code: undefined, on: 6, messages: 2 });
  // A second newer sign-in first, its turn not ended, then ended: neither is taken back to an earlier one.
  assert.deepEqual(await raced(newer(6), (id) => beside(store, id, 7)), { status: 412, code: "mode_not_expected", on: 7, messages: 1 });
  assert.deepEqual(await raced(newer(6), async (id) => { await beside(store, id, 7); await ran(store, id); }), { status: 422, code: "model_access_generation", on: 7, messages: 1 });
});

test("newer sign-ins and a plain message sent at once: one opens the run, and it is on the login that one named", { timeout: 120_000 }, async (t) => {
  const { store, run, launch, send } = await hosted(t);
  for (let round = 0; round < 5; round++) {
    const id = await run(LIMIT_END);
    // Straight to the store, as servers that share it write: none waits for another's turn in this process.
    const asked = [6, 7, undefined];
    const settled = await Promise.allSettled(asked.map((generation) => beside(store, id, generation)));
    const won = settled.flatMap((one, at) => (one.status === "fulfilled" ? [asked[at] ?? 5] : []));
    assert.equal(won.length, 1, JSON.stringify(settled.map((one) => String(one.reason ?? "written"))));
    assert.deepEqual([(await launch(id)).model_access, (await store.commands(id, 0)).length], [signIn(won[0]), 1]);
    const other = await run(DONE);
    const both = await Promise.all([send(other, newer(6)), send(other, newer(7))]);
    // The other finds the run's turn not ended, or, where it read the run after 7 was written, a generation not higher.
    assert.ok(both.filter((one) => one.status === 202).length === 1 && both.every((one) => [202, 412, 422].includes(one.status)), JSON.stringify(both.map((one) => one.body)));
    assert.equal((await launch(other)).model_access.generation, both[0].status === 202 ? 6 : 7);
  }
});

test("a claim asks its host for the generation its turn runs on alone: one from before a newer sign-in gets no login of it, and the claim after gets none of the old", { timeout: 120_000 }, async (t) => {
  const { store, run, send } = await hosted(t);
  const id = await run();
  const check = modelLoginCheck(store);
  const ask = (claim, generation) => check({ run_id: id, epoch: claim.epoch, provider: "claude", connection_id: "conn-1", generation, worker_public_key: `key-of-${claim.epoch}` });
  const old = await store.claim(id, "runner-a", { leaseMs: 60_000 });
  assert.equal(await ask(old, 5), undefined, "positive control");
  assert.match(await ask(old, 6), /not on that model login/);
  await store.runs.update(old, { costUsd: 0, ...LIMIT_END });
  assert.equal((await send(id, newer(6))).status, 202);
  for (const generation of [5, 6]) assert.ok(await ask(old, generation), `the ended claim gets none at ${generation}`);
  const next = await store.claim(id, "runner-b", { leaseMs: 60_000 });
  for (const generation of [5, 6]) assert.ok(await ask(old, generation), `nor once another holds the run, at ${generation}`);
  assert.match(await ask(next, 5), /not on that model login/);
  assert.equal(await ask(next, 6), undefined);
});

test("a move leaves the login's held network behind: it is taken, and claimed, where a runner can't hold that network", { timeout: 120_000 }, async (t) => {
  const { api, store, run, launch, send } = await hosted(t, { env: { AGENTRUN_LOGIN_EGRESS: "required", AGENTRUN_SCRIPT_JAIL_PATH: "/nonexistent/agentrun-jail" } });
  await writeLearningJudge(store.settings, { judged: false, relay: true });
  const id = await run(LIMIT_END);
  assert.equal((await launch(id)).model_access.egress, "required", "positive control: its server held it");
  await store.runners.put({ runner: "open", incarnation: "i-open", refused: null, slots: 1, version: "0.1.0-beta.9999" });
  await store.settings.put("runner.run_isolation.v1.i-open", "uid");
  await store.settings.put("runner.login_egress.v1.i-open", "cannot");
  const { features } = (await api("GET", "/capabilities")).body;
  assert.deepEqual([features.model_login, features.model_login_move], [false, true]);
  const claim = async () => staysInRunner({ store, sealKey: Buffer.alloc(32, 9), env: process.env, data: "/nonexistent" }, "claude-agent", readLaunchBody(await launch(id)), id, { kind: "uid", helper: "/nonexistent/agentrun-runas", first: 0, slots: 1 });
  await assert.rejects(claim(), (error) => error.name === "ClaimRefused" && /can't hold its network/.test(error.message));
  const sent = await send(id, MOVE);
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const moved = await launch(id);
  assert.equal(moved.model_access, undefined);
  assert.doesNotMatch(JSON.stringify(moved), /egress/);
  assert.equal((await claim()).stays, false, "a process of its own, on no login");
});

/** A run on the login `access` as another server's setting left it on the launch, ended so by its login's `code`. */
const startedElsewhere = async ({ store, run, launch }, id, access, code) => {
  const first = await run();
  const { agentId, revisionId } = await store.runs.get(first);
  await store.runs.create({ id, agentId, revisionId }, { body: { ...(await launch(first)), model_access: access } });
  await finish(store, id, { ...LIMIT_END, summary: `${code}: made up` });
};

for (const code of ["model_login_plan_limit", "model_login_token_refused"]) test(`a run whose login's network its server held stays held after ${code}, on a plain message and at a newer sign-in, where neither the server nor the runner is set so by now`, { timeout: 120_000 }, async (t) => {
  const at = await hosted(t, { env: { AGENTRUN_LOGIN_EGRESS: "off", AGENTRUN_SCRIPT_JAIL_PATH: "/nonexistent/agentrun-jail" } });
  const { store, launch, send } = at;
  await writeLearningJudge(store.settings, { judged: false, relay: true });
  const claim = async (id) => staysInRunner({ store, sealKey: Buffer.alloc(32, 9), env: process.env, data: "/nonexistent" }, "claude-agent", readLaunchBody(await launch(id)), id, { kind: "uid", helper: "/nonexistent/agentrun-runas", first: 0, slots: 1 });
  const refusedHere = (error) => error.name === "ClaimRefused" && /can't hold its network/.test(error.message);
  await startedElsewhere(at, "run-open", signIn(5), code);
  assert.equal((await claim("run-open")).stays, false, "positive control: a run that is not held is claimed here");
  const held = { ...signIn(5), egress: "required" };
  await startedElsewhere(at, "run-held", held, code);
  const before = await launch("run-held");
  assert.equal((await send("run-held", { content: "Go on." })).status, 202);
  assert.deepEqual(await launch("run-held"), before);
  await assert.rejects(claim("run-held"), refusedHere);
  await ran(store, "run-held");
  const sent = await send("run-held", newer(6));
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.deepEqual(await launch("run-held"), { ...before, model_access: { ...held, generation: 6 } });
  await assert.rejects(claim("run-held"), refusedHere);
});

test("a run started before its server was set to hold a login's network is held from its newer sign-in on, as a start then is", { timeout: 120_000 }, async (t) => {
  const at = await hosted(t, { env: { AGENTRUN_LOGIN_EGRESS: "required" } });
  await startedElsewhere(at, "run-open", signIn(5), "model_login_token_refused");
  const before = await at.launch("run-open");
  assert.equal((await at.send("run-open", newer(6))).status, 202);
  assert.deepEqual(await at.launch("run-open"), { ...before, model_access: { ...signIn(6), egress: "required" } });
});

test("while a login's network can't be held a newer sign-in is refused as a start is, and nothing is written", { timeout: 120_000 }, async (t) => {
  const { api, store, run, refused } = await hosted(t, { env: { AGENTRUN_LOGIN_EGRESS: "required" } });
  const id = await run(LIMIT_END);
  await store.runners.put({ runner: "open", incarnation: "i-open", refused: null, slots: 1, version: "0.1.0-beta.9999" });
  await store.settings.put("runner.run_isolation.v1.i-open", "uid");
  await store.settings.put("runner.login_egress.v1.i-open", "cannot");
  const answer = await refused(id, newer(6));
  assert.deepEqual([answer.status, answer.code, answer.reason], [503, "unavailable", "model_login_egress"]);
  const { features } = (await api("GET", "/capabilities")).body;
  assert.deepEqual([features.model_login, features.model_login_generation, features.model_login_move], [false, false, true]);
  await store.settings.put("runner.login_egress.v1.i-open", "held");
  assert.equal((await api("GET", "/capabilities")).body.features.model_login_generation, true);
  assert.equal((await api("POST", `/runs/${id}/messages`, newer(6))).status, 202);
});
