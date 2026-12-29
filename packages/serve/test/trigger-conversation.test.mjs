// A webhook trigger's conversations, through the API, on the faux model: a sender's thread (its `conversation`) is one
// run. The thread's first event starts its run; a later one is a message to that run, the trigger's (owner false), never
// the owner's; an event that may not open one (`opens: false`) on a thread with no run is skipped; a restart keeps the
// thread's run; a request sent again under its webhook-id is its one firing.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { ApiError } from "../dist/errors.js";
import { openStore } from "../dist/store/index.js";
import { webhook } from "../dist/trigger-webhook.js";
import { follow, scratch, serve, withEnv } from "./support.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { fakeClock, firings, hookServer, keyOf, made, until } from "./trigger-support.mjs";
import { mintSecret } from "../dist/standard-webhooks.js";

const { Webhook } = createRequire(import.meta.url)("standardwebhooks");
const SEAL = { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") };
const THREAD = "T01:C02:1733300000.000100";

/** The hook's request with `body` (JSON), signed by `secret` as a sender signs it, under webhook-id `id`. */
async function post(baseUrl, triggerId, body, secret, id = `msg_${randomBytes(8).toString("hex")}`) {
  const text = JSON.stringify(body);
  const at = Math.floor(Date.now() / 1000);
  const res = await fetch(`${baseUrl}/hooks/${triggerId}`, { method: "POST", headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": String(at), "webhook-signature": new Webhook(secret).sign(id, new Date(at * 1000), text) }, body: text });
  return { status: res.status, body: await res.json().catch(() => null), replayed: res.headers.get("idempotent-replayed") };
}

const conversational = (agentId) => ({ name: "thread", source: { kind: "webhook", conversation: true }, target: { kind: "start_run", agent_id: agentId, input: { content: "Answer the thread." }, max_cost_usd: 0.5 } });

/** The trigger's firing `key`, once it is no longer due. */
const settled = (api, id, key) => until(async () => {
  const { status, body } = await api("GET", `/triggers/${id}/firings/${key}`);
  assert.equal(status, 200, JSON.stringify(body));
  return body.status !== "due" && body;
}, 30_000, `firing ${key} settled`);

test("demo: a webhook trigger's conversation is one run per thread: the first event opens it, the next messages it as the trigger's, opens:false on an unknown thread is skipped, a restart keeps the thread's run, a retried webhook-id is one firing", { timeout: 240_000 }, async (t) => {
  withEnv(t, SEAL);
  const dir = await scratch(t);
  const data = join(dir, "agents");
  const first = await serve(t, { data });
  await made(first.api, "threads");
  const created = await first.api("POST", "/triggers", conversational("threads"));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.source.conversation, true);
  const { id, signing_secret: secret } = created.body;

  // The thread's first event: a firing that names its conversation, then starts the thread's run.
  const opened = await post(first.baseUrl, id, { conversation: THREAD, text: "What changed in the deploy?", user: "U042" }, secret, "msg_open");
  assert.equal(opened.status, 202, JSON.stringify(opened.body));
  assert.equal(opened.body.conversation, THREAD);
  const start = await settled(first.api, id, opened.body.key);
  assert.equal(start.status, "started", JSON.stringify(start));
  const runId = start.run_id;
  await follow(first.api, runId, ["completed"]);

  // The same thread again: a message to that run, its run named in the answer at once, its row the trigger's.
  const next = await post(first.baseUrl, id, { conversation: THREAD, text: "And the rollback?" }, secret);
  assert.equal(next.status, 202, JSON.stringify(next.body));
  assert.deepEqual([next.body.conversation, next.body.run_id], [THREAD, runId], "the thread's run, known at once");
  const sent = await settled(first.api, id, next.body.key);
  assert.deepEqual([sent.status, sent.run_id], ["sent", runId], JSON.stringify(sent));
  const { rows } = await follow(first.api, runId, ["completed"], { done: (rows) => rows.some((r) => r.origin === "trigger" && /And the rollback\?/.test(JSON.stringify(r))) });
  const fromTrigger = rows.filter((r) => r.origin === "trigger");
  assert.ok(fromTrigger.some((r) => /And the rollback\?/.test(JSON.stringify(r))), `the message is on the timeline as the trigger's: ${JSON.stringify(rows.map((r) => [r.kind, r.origin, r.summary]))}`);
  assert.equal(rows.filter((r) => r.kind === "user_message" && r.origin !== "trigger" && /rollback/.test(JSON.stringify(r))).length, 0, "never the owner's");
  assert.equal((await first.api("GET", "/agents/threads/runs")).body.runs.length, 1, "one run for the thread");

  // A thread with no run, and an event that may not open one: skipped in words, answered 200, no run.
  const stray = await post(first.baseUrl, id, { conversation: "T01:C02:other", opens: false, text: "Thanks!" }, secret);
  assert.equal(stray.status, 200, JSON.stringify(stray.body));
  assert.deepEqual([stray.body.status, stray.body.reason, stray.body.run_id, stray.body.conversation], ["skipped", "no conversation", null, "T01:C02:other"]);
  assert.deepEqual((await first.api("GET", `/triggers/${id}/firings/${stray.body.key}`)).body.status, "skipped");

  // A body that names no conversation: 422 naming the field, no firing.
  const nameless = await post(first.baseUrl, id, { text: "Who am I?" }, secret);
  assert.equal(nameless.status, 422, JSON.stringify(nameless.body));
  assert.deepEqual(nameless.body.error.fields.map((f) => [f.field, f.reason]), [["conversation", "missing"]]);

  // The first event's webhook-id again: its one firing, no second run.
  const again = await post(first.baseUrl, id, { conversation: THREAD, text: "What changed in the deploy?", user: "U042" }, secret, "msg_open");
  assert.deepEqual([again.status, again.replayed, again.body.key, again.body.run_id], [200, "true", opened.body.key, runId]);
  assert.equal((await firings(first.api, id, 3)).length, 3, "three firings: the opener, the message, the skipped one");

  // A firing it never made: 404.
  assert.equal((await first.api("GET", `/triggers/${id}/firings/fir_${"0".repeat(32)}`)).status, 404);

  // After a restart the thread still reaches its run.
  await first.close();
  const second = await serve(t, { data });
  const later = await post(second.baseUrl, id, { conversation: THREAD, text: "Still there?" }, secret);
  assert.deepEqual([later.status, later.body.run_id], [202, runId], JSON.stringify(later.body));
  const after = await settled(second.api, id, later.body.key);
  assert.deepEqual([after.status, after.run_id], ["sent", runId], JSON.stringify(after));
  await follow(second.api, runId, ["completed"], { done: (rows) => rows.some((r) => r.origin === "trigger" && /Still there\?/.test(JSON.stringify(r))) });
  assert.equal((await second.api("GET", "/agents/threads/runs")).body.runs.length, 1, "still one run");
});

test("a webhook keeps its newest 200 settled firings and any older firing still due", async (t) => {
  withEnv(t, SEAL);
  const clock = fakeClock(new Date().toISOString());
  const { api, baseUrl, store } = await serve(t, { triggerClock: clock });
  await made(api, "history");
  for (const withDue of [false, true]) {
    const created = await api("POST", "/triggers", { ...conversational("history"), name: withDue ? "pending" : "settled" });
    assert.equal(created.status, 201);
    const { id, signing_secret: secret } = created.body;
    const row = (event, status) => ({ key: keyOf("webhook", id, event), by: "webhook", nominalAt: clock.now(), status });
    const due = row("pending", "due");
    const skipped = Array.from({ length: 200 }, (_, i) => row(String(i), "skipped"));
    await store.triggers.record(id, [...(withDue ? [due] : []), ...skipped]);

    const event = { conversation: THREAD, opens: false, text: "Follow up" };
    const latest = await post(baseUrl, id, event, secret, "latest");
    assert.equal(latest.body.status, "skipped");
    const list = async () => (await api("GET", `/triggers/${id}/firings`)).body.firings;
    const history = await list();
    assert.equal(history.filter((f) => f.status === "skipped").length, 200);
    assert.equal(history[0].key, latest.body.key);
    assert.ok(!history.some((f) => f.key === skipped[0].key));
    if (withDue) assert.ok(history.some((f) => f.key === due.key && f.status === "due"));

    const replay = await post(baseUrl, id, event, secret, "0");
    assert.equal(replay.replayed, "true");
    assert.deepEqual(await list(), history);
  }
});

test("a failed history prune warns, the webhook starts its run once and the next firing trims the history", async (t) => {
  withEnv(t, SEAL);
  const lines = [];
  const clock = fakeClock(new Date().toISOString());
  let atPrune;
  const { api, baseUrl, store } = await serve(t, {
    triggerClock: clock, runner: false, log: (line) => lines.push(line),
    async openStore(config) {
      const opened = await openStore(config);
      t.mock.method(opened.triggers, "prune", async (id) => {
        atPrune = await opened.triggers.firing(id, keyOf("webhook", id, "open"));
        throw new Error("history write failed");
      }, { times: 1 });
      return opened;
    },
  });
  await made(api, "history");
  const created = await api("POST", "/triggers", conversational("history"));
  assert.equal(created.status, 201);
  const { id, signing_secret: secret } = created.body;
  const due = keyOf("webhook", id, "pending");
  await store.triggers.record(id, [
    { key: due, by: "webhook", nominalAt: clock.now(), status: "due" },
    ...Array.from({ length: 200 }, (_, i) => ({ key: keyOf("webhook", id, String(i)), by: "webhook", nominalAt: clock.now(), status: "skipped" })),
  ]);

  const event = { conversation: THREAD, text: "Hello" };
  const opened = await post(baseUrl, id, event, secret, "open");
  assert.equal(atPrune?.status, "due");
  assert.equal(opened.status, 202);
  assert.equal(opened.body.key, atPrune.key);
  assert.ok(lines.some((line) => line.includes("condition=triggers_unwritable") && line.includes(`trigger=${id}`) && line.includes("level=warn")));
  const start = await settled(api, id, opened.body.key);
  assert.equal(start.status, "started");
  const history = async () => (await api("GET", `/triggers/${id}/firings`)).body.firings;
  assert.equal((await history()).length, 202);

  const next = await post(baseUrl, id, { conversation: "other", opens: false, text: "Follow up" }, secret);
  assert.equal(next.body.status, "skipped");
  const shown = await history();
  assert.equal(shown.filter((f) => f.status !== "due").length, 200);
  assert.ok(shown.some((f) => f.key === due && f.status === "due"));
  assert.equal(shown[0].key, next.body.key);
  const replay = await post(baseUrl, id, event, secret, "open");
  assert.deepEqual([replay.replayed, replay.body.run_id], ["true", start.run_id]);
  assert.equal((await api("GET", "/agents/history/runs")).body.runs.length, 1);
});

test("a conversation trigger's body: its conversation and opens read, its text what the run is told, its other short fields named as attrs; a bad conversation, opens or text is refused naming the field", () => {
  const source = { kind: "webhook", conversation: true };
  const headers = { "webhook-id": "msg_1", "webhook-timestamp": "1", "webhook-signature": "v1,x" };
  const parse = (body) => webhook.push.parse(headers, Buffer.from(JSON.stringify(body)), source);
  const [event] = parse({ conversation: "T1:C1:1.0", text: "Hi there", user: "U1", n: 3, nested: { a: 1 }, "Bad Name": "x" });
  assert.deepEqual(event.conversation, { key: "T1:C1:1.0", opens: true });
  assert.equal(event.text, "Hi there");
  assert.deepEqual(event.attrs, { user: "U1", n: "3", scheme: "standard" });
  assert.deepEqual(parse({ conversation: "k", opens: false })[0].conversation, { key: "k", opens: false });
  assert.equal(parse({ conversation: "k", other: 1 })[0].text, JSON.stringify({ conversation: "k", other: 1 }), "no text: the whole body");
  const refused = (body, field, reason) => assert.throws(() => parse(body), (error) => error instanceof ApiError && error.status === 422 && error.extra.fields[0].field === field && error.extra.fields[0].reason === reason, JSON.stringify(body));
  refused({ text: "no key" }, "conversation", "missing");
  refused({ conversation: "has space" }, "conversation", "invalid");
  refused({ conversation: "x".repeat(257) }, "conversation", "invalid");
  refused({ conversation: "k", opens: "no" }, "opens", "wrong_type");
  refused({ conversation: "k", text: 7 }, "text", "wrong_type");
  assert.throws(() => webhook.push.parse(headers, Buffer.from("not json"), source), (error) => error instanceof ApiError && error.status === 422);
  // A trigger without conversations reads none, as before.
  const [plain] = webhook.push.parse(headers, Buffer.from(JSON.stringify({ text: "no key" })), { kind: "webhook" });
  assert.equal(plain.conversation, undefined);
});

test("a conversation trigger needs a start_run target: with message_run it is a 422 on source.conversation; a non-boolean conversation is refused", { timeout: 60_000 }, async (t) => {
  withEnv(t, SEAL);
  const { api } = await serve(t, { runner: false });
  await made(api, "lone");
  const run = await api("POST", "/agents/lone/runs", { input: { content: "Hi." }, max_cost_usd: 0.5 });
  assert.ok(run.status < 300, JSON.stringify(run.body));
  const refused = await api("POST", "/triggers", { name: "thread", source: { kind: "webhook", conversation: true }, target: { kind: "message_run", run_id: run.body.run_id ?? run.body.id, input: { content: "Hi." } } });
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error.fields.map((f) => [f.field, f.reason]), [["source.conversation", "not_allowed"]]);
  const typed = await api("POST", "/triggers", { ...conversational("lone"), source: { kind: "webhook", conversation: "yes" } });
  assert.equal(typed.status, 422, JSON.stringify(typed.body));
  // A trigger made with it, then moved to message_run: refused as well.
  const made2 = await api("POST", "/triggers", conversational("lone"));
  assert.equal(made2.status, 201, JSON.stringify(made2.body));
  const moved = await api("PATCH", `/triggers/${made2.body.id}`, { target: { kind: "message_run", run_id: run.body.run_id ?? run.body.id, input: { content: "Hi." } } });
  assert.equal(moved.status, 422, JSON.stringify(moved.body));
  assert.ok(moved.body.error.fields.some((f) => f.field === "source.conversation"), JSON.stringify(moved.body));
});

test("GET /triggers/{id}/conversations/{key} reads a thread's state through conversationState: none for one never opened, opening while the launch hook's host holds its opener with no run, open with its run once the host starts it; 404 only for an unknown trigger", { timeout: 120_000 }, async (t) => {
  withEnv(t, SEAL);
  const hook = await hookServer(t, (res) => res.writeHead(200, { "content-type": "application/json" }).end("{}"));
  const { api, baseUrl } = await serve(t, { runner: false, launchHook: { url: hook.url, secret: mintSecret() } });
  await made(api, "threads");
  const created = await api("POST", "/triggers", conversational("threads"));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { id, signing_secret: secret } = created.body;
  const read = async (key) => {
    const { status, body } = await api("GET", `/triggers/${id}/conversations/${encodeURIComponent(key)}`);
    assert.equal(status, 200, JSON.stringify(body));
    return body;
  };

  assert.deepEqual(await read(THREAD), { key: THREAD, state: "none", run_id: null, last_at: null }, "never opened: none, 200");

  const opened = await post(baseUrl, id, { conversation: THREAD, text: "Deploy?" }, secret);
  assert.equal(opened.status, 202, JSON.stringify(opened.body));
  await until(async () => (await api("GET", `/triggers/${id}/firings/${opened.body.key}`)).body.status === "sent", 30_000, "the host took the opener with no run");
  const opening = await read(THREAD);
  assert.deepEqual([opening.state, opening.run_id], ["opening", null], JSON.stringify(opening));
  assert.match(opening.last_at, /^\d{4}-\d\d-\d\dT/);

  const run = await api("POST", "/agents/threads/runs", { input: { content: "Deploy?" }, max_cost_usd: 0.5, trigger_firing: { trigger_id: id, firing_id: opened.body.key } });
  assert.ok(run.status < 300, JSON.stringify(run.body));
  const runId = run.body.run_id ?? run.body.id;
  assert.deepEqual(await read(THREAD), { key: THREAD, state: "open", run_id: runId, last_at: opening.last_at }, "open with the host's run");

  assert.equal((await api("GET", `/triggers/trg_${"0".repeat(26)}/conversations/${encodeURIComponent(THREAD)}`)).status, 404, "an unknown trigger");
});

const fixture = (name) => new URL(`./fixtures/${name}`, import.meta.url).pathname;
const STOPPED = "The run is stopped: it goes on with a person's message, never a trigger's.";
const GATE = { faux: fixture("faux-gate.mjs"), harnessTable: fauxTable(fixture("faux-gate.mjs")), fauxWeb: fixture("faux-gate-web.mjs"), accounts: true, openSetup: true };

// A run a person stopped goes on with that person's message alone. Five events, since five failures in a row pause a trigger.
for (const hooked of [false, true]) test(`a thread's events after a person stopped its run ${hooked ? "and the launch hook's host delivers them " : ""}are skipped in words, after a restart too: the run stays stopped, the trigger stays on, and the thread is heard again once the person writes`, { timeout: 200_000 }, async (t) => {
  withEnv(t, { ...SEAL, FAUX_WEB_LOG: join(await scratch(t), "dialled.txt") });
  await serverStoreOnTarget();
  let api;
  const answers = [];
  const hook = hooked && await hookServer(t, async (res, sent) => {
    const trigger_firing = { trigger_id: sent.trigger_id, firing_id: sent.firing_id };
    if (sent.kind === "message") answers.push(await api("POST", `/runs/${sent.run_id}/messages`, { content: sent.input.content, trigger_firing }));
    else await api("POST", `/agents/${sent.agent_id}/runs`, { input: sent.input, max_cost_usd: 0.5, trigger_firing });
    res.writeHead(202, { "content-type": "application/json" }).end("{}");
  });
  const data = join(await scratch(t), "agents");
  const served = await serve(t, { ...GATE, data, ...(hooked ? { launchHook: { url: hook.url, secret: mintSecret() } } : {}) });
  ({ api } = served);
  assert.equal((await api("PUT", "/settings/tools", { web_fetch: { permission: "ask" } })).status, 200);
  const ask = "Fetch http://public.example/ once.";
  await made(api, "threads", { harness: "pi", instructions: ask, tools: ["web_fetch"] });
  const created = await api("POST", "/triggers", conversational("threads"));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { id, signing_secret: secret } = created.body;
  const opened = await post(served.baseUrl, id, { conversation: THREAD, text: ask }, secret);
  const { run_id: runId } = await settled(api, id, opened.body.key);
  await follow(api, runId, ["input_required"], { deadlineMs: 55_000 });
  assert.equal((await api("POST", `/runs/${runId}/stop`, {})).body.stopped, true);
  await until(async () => (await served.store.runs.get(runId)).state === "stopped", 30_000, "the run stopped");

  for (let n = 1; n <= 5; n++) {
    const next = await post(served.baseUrl, id, { conversation: THREAD, text: `Event ${n}` }, secret);
    assert.deepEqual([next.status, next.body.run_id], [202, runId], JSON.stringify(next.body));
    const firing = await settled(api, id, next.body.key);
    assert.deepEqual([firing.status, firing.reason], ["skipped", STOPPED], JSON.stringify(firing));
  }
  assert.deepEqual(answers.map(({ status, body }) => [status, body.error.code]), hooked ? Array(5).fill([409, "not_continuable"]) : []);
  assert.equal((await served.store.runs.get(runId)).state, "stopped");
  const { enabled, failures_in_a_row: failures } = (await api("GET", `/triggers/${id}`)).body;
  assert.deepEqual([enabled, failures], [true, 0]);
  const said = (await api("GET", `/runs/${runId}/timeline`)).body.rows;
  assert.ok(!JSON.stringify(said).includes("Event "), "no event reached the run");

  // After a restart too, by a server that delivers the events itself.
  await served.close();
  const next = await serve(t, { ...GATE, data });
  const deaf = await post(next.baseUrl, id, { conversation: THREAD, text: "Event 6" }, secret);
  const kept = await settled(next.api, id, deaf.body.key);
  assert.deepEqual([kept.status, kept.reason], ["skipped", STOPPED], JSON.stringify(kept));

  // The person's message opens it, and with it the thread is heard again.
  assert.equal((await next.api("POST", `/runs/${runId}/messages`, { content: "Go on." })).status, 202);
  await follow(next.api, runId, ["completed"], { done: (rows) => rows.some((row) => /Go on\./.test(JSON.stringify(row))), deadlineMs: 55_000 });
  const heard = await post(next.baseUrl, id, { conversation: THREAD, text: "Event 7" }, secret);
  const taken = await settled(next.api, id, heard.body.key);
  assert.deepEqual([taken.status, taken.run_id], ["sent", runId], JSON.stringify(taken));
  await follow(next.api, runId, ["completed"], { done: (rows) => rows.some((row) => row.origin === "trigger" && /Event 7/.test(JSON.stringify(row))), deadlineMs: 55_000 });
});

test("a thread's event to a run a person asked to stop is skipped before the stop is taken", { timeout: 60_000 }, async (t) => {
  withEnv(t, SEAL);
  await serverStoreOnTarget();
  const data = join(await scratch(t), "agents");
  const first = await serve(t, { data });
  await made(first.api, "threads");
  const { id, signing_secret: secret } = (await first.api("POST", "/triggers", conversational("threads"))).body;
  const opened = await post(first.baseUrl, id, { conversation: THREAD, text: "Hello." }, secret);
  const { run_id: runId } = await settled(first.api, id, opened.body.key);
  await follow(first.api, runId, ["completed"]);
  await first.close();

  // No runner here: the message opens the run again, and the stop after it stays asked.
  const { api, baseUrl } = await serve(t, { data, runner: false });
  assert.equal((await api("POST", `/runs/${runId}/messages`, { content: "Go on." })).status, 202);
  assert.equal((await api("POST", `/runs/${runId}/stop`, {})).body.stopped, true);
  const next = await post(baseUrl, id, { conversation: THREAD, text: "And now?" }, secret);
  const firing = await settled(api, id, next.body.key);
  assert.deepEqual([firing.status, firing.reason], ["skipped", STOPPED], JSON.stringify(firing));
});
