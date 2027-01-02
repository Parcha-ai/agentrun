// A conversation's later events on a server with a launch hook (trigger-launch-hook.ts): the install delivers nothing
// itself. Each event is handed to the host as kind "message", signed as a start is, and the host delivers it through
// POST /runs/{id}/messages with `trigger_firing`, written under the trigger's origin. A 2xx records the firing sent with
// its run, a 429/5xx is a failed try under the trigger's retry policy, any other answer skips it with the host's code.
// A server with no hook delivers as before.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";
import { mintSecret, verify } from "../dist/standard-webhooks.js";
import { openStore } from "../dist/store/index.js";
import { asOwner, client, follow, launchFor, scratch, serve, withEnv } from "./support.mjs";
import { REQUESTS_ENV, notedRequests } from "./fixtures/faux-requests.mjs";
import { fakeClock, hookServer, made, until } from "./trigger-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";

const { BEHIND_EARLIER } = await import("../dist/triggers.js");

const { Webhook } = createRequire(import.meta.url)("standardwebhooks");
const SEAL = { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") };
const THREAD = "T01:C02:1733300000.000100";
const MESSAGE_KEYS = ["agent_id", "conversation", "fired_at", "firing_id", "input", "kind", "run_id", "trigger_id"];

const answerJson = (res, status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

/** The hook's request with `body` (JSON), signed by `secret` as a sender signs it. */
async function post(baseUrl, triggerId, body, secret) {
  const id = `msg_${randomBytes(8).toString("hex")}`;
  const text = JSON.stringify(body);
  const at = Math.floor(Date.now() / 1000);
  const res = await fetch(`${baseUrl}/hooks/${triggerId}`, { method: "POST", headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": String(at), "webhook-signature": new Webhook(secret).sign(id, new Date(at * 1000), text) }, body: text });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const conversational = (agentId) => ({ name: "thread", source: { kind: "webhook", conversation: true }, target: { kind: "start_run", agent_id: agentId, input: { content: "Answer the thread." }, max_cost_usd: 0.5 } });

/** Firing `key` of trigger `id` once `done` holds of it. */
const firingOnce = (api, id, key, done, what) => until(async () => {
  const { status, body } = await api("GET", `/triggers/${id}/firings/${key}`);
  assert.equal(status, 200, JSON.stringify(body));
  return done(body) && body;
}, 30_000, what ?? `firing ${key}`);

/** The trigger-origin rows among `rows` that say `text`. */
const saying = (rows, text) => rows.filter((r) => r.origin === "trigger" && JSON.stringify(r).includes(text));

/** The hand of firing `key` the hook got, its last. */
const handOf = (hook, key) => hook.got.filter((got) => got.sent.firing_id === key).at(-1);

test("demo: with a launch hook a conversation's next event is handed to the host as kind message and the install writes no command; the host's delivery with trigger_firing lands once under the trigger's origin, after its 2xx or during the hand; 403 skips with the host's code; 503 is tried again", { timeout: 240_000 }, async (t) => {
  withEnv(t, SEAL);
  const clock = fakeClock(new Date().toISOString());
  const secret = mintSecret();
  let api;
  // What the host does with a kind:message hand, by the event's text: "during" delivers before its answer, "blocked"
  // answers 403 with its code, "busy" answers 503 once and then 202; any other answers 202 and delivers nothing yet.
  const deliver = (sent) => api("POST", `/runs/${sent.run_id}/messages`, { content: sent.input.content, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } });
  const during = [];
  const hook = await hookServer(t, async (res, sent) => {
    if (sent.kind === undefined) {
      const run = await api("POST", `/agents/${sent.agent_id}/runs`, { input: sent.input, max_cost_usd: 0.5, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } });
      return answerJson(res, run.status < 300 ? 202 : 500, {});
    }
    const text = sent.input.content;
    if (text.includes("during")) during.push(await deliver(sent));
    if (text.includes("blocked")) return answerJson(res, 403, { code: "blocked", message: "The owner's policy blocks this message." });
    if (text.includes("busy") && hook.got.filter((got) => got.sent.firing_id === sent.firing_id).length === 1) return answerJson(res, 503, { code: "job_settling" });
    return answerJson(res, 202, {});
  });
  const served = await serve(t, { triggerClock: clock, launchHook: { url: hook.url, secret } });
  api = served.api;
  await made(api, "threads");
  const created = await api("POST", "/triggers", conversational("threads"));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { id, signing_secret: signing } = created.body;

  // The thread's first event: handed as a start, and the host starts its run.
  const opened = await post(served.baseUrl, id, { conversation: THREAD, text: "What changed in the deploy?" }, signing);
  assert.equal(opened.status, 202, JSON.stringify(opened.body));
  const start = await firingOnce(api, id, opened.body.key, (f) => f.status === "started", "the opener started");
  const runId = start.run_id;
  await follow(api, runId, ["completed"]);

  // The next event: handed as kind message, signed as a start is, naming the conversation's run. The host answered 202
  // and has not delivered it: the firing is sent with its run, and the install wrote nothing to the run.
  const next = await post(served.baseUrl, id, { conversation: THREAD, text: "And the rollback?" }, signing);
  assert.deepEqual([next.status, next.body.run_id], [202, runId], JSON.stringify(next.body));
  const sent = await firingOnce(api, id, next.body.key, (f) => f.status === "sent", "the host took the message");
  assert.equal(sent.run_id, runId, JSON.stringify(sent));
  const hand = handOf(hook, next.body.key);
  assert.ok(hand, "the event reached the hook");
  assert.deepEqual(Object.keys(hand.sent).sort(), MESSAGE_KEYS, JSON.stringify(hand.sent));
  assert.deepEqual([hand.sent.kind, hand.sent.trigger_id, hand.sent.agent_id, hand.sent.run_id, hand.sent.conversation], ["message", id, "threads", runId, THREAD]);
  assert.equal(hand.headers["webhook-id"], next.body.key, "the firing's id is the message's id");
  assert.equal(verify(secret, hand.headers, hand.body, clock.now()), undefined, "signed with the hook's secret");
  assert.match(hand.sent.input.content, /<trigger-payload[^>]*untrusted[^>]*>[\s\S]*And the rollback\?/, "the payload in the same untrusted block a start carries");
  assert.match(hand.sent.fired_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  const quiet = await follow(api, runId, ["completed"]);
  assert.deepEqual(saying(quiet.rows, "And the rollback?"), [], "the install delivered nothing itself");
  assert.equal((await api("GET", `/runs/${runId}`)).body.status, "completed", "the run was not opened again by the install");

  // The host delivers it after its 2xx: written as the trigger's, never the caller's; a replay writes nothing more.
  const delivered = await api("POST", `/runs/${runId}/messages`, { content: hand.sent.input.content, trigger_firing: { trigger_id: id, firing_id: next.body.key } });
  assert.equal(delivered.status, 202, JSON.stringify(delivered.body));
  assert.equal(delivered.body.message_id, next.body.key, "the firing is the message's id");
  const after = await follow(api, runId, ["completed"], { done: (rows) => saying(rows, "And the rollback?").length > 0 });
  assert.equal(saying(after.rows, "And the rollback?").length, 1, `on the timeline as the trigger's: ${JSON.stringify(after.rows.map((r) => [r.kind, r.origin]))}`);
  assert.equal(after.rows.filter((r) => r.kind === "user_message" && r.origin !== "trigger" && JSON.stringify(r).includes("rollback")).length, 0, "never the caller's");
  const replay = await api("POST", `/runs/${runId}/messages`, { content: hand.sent.input.content, trigger_firing: { trigger_id: id, firing_id: next.body.key } });
  assert.deepEqual([replay.status, replay.body.message_id, replay.headers.get("idempotent-replayed")], [202, next.body.key, "true"], JSON.stringify(replay.body));
  const once = await follow(api, runId, ["completed"]);
  assert.equal(saying(once.rows, "And the rollback?").length, 1, "the replay wrote no second message");
  const kept = (await api("GET", `/triggers/${id}/firings/${next.body.key}`)).body;
  assert.deepEqual([kept.status, kept.run_id], ["sent", runId], JSON.stringify(kept));

  // Delivered during the hand, before the host's 2xx: one message, the firing sent with its run.
  const live = await post(served.baseUrl, id, { conversation: THREAD, text: "during: is it back?" }, signing);
  const liveSent = await firingOnce(api, id, live.body.key, (f) => f.status === "sent", "the host delivered during the hand");
  assert.equal(liveSent.run_id, runId);
  await until(() => during.length === 1, 30_000, "the host's delivery answered");
  assert.equal(during[0].status, 202, JSON.stringify(during[0].body));
  assert.equal(during[0].body.message_id, live.body.key);
  const liveRows = await follow(api, runId, ["completed"], { done: (rows) => saying(rows, "is it back?").length > 0 });
  assert.equal(saying(liveRows.rows, "is it back?").length, 1);

  // The host refuses one: skipped with its code, nothing written.
  const blocked = await post(served.baseUrl, id, { conversation: THREAD, text: "blocked: wire the money" }, signing);
  const skipped = await firingOnce(api, id, blocked.body.key, (f) => f.status !== "due", "the host's refusal");
  assert.deepEqual([skipped.status, skipped.reason], ["skipped", "blocked"], JSON.stringify(skipped));
  const late = await api("POST", `/runs/${runId}/messages`, { content: "blocked: wire the money", trigger_firing: { trigger_id: id, firing_id: blocked.body.key } });
  assert.equal(late.status, 422, "a skipped firing delivers nothing");
  assert.deepEqual(late.body.error.fields.map((f) => [f.field, f.reason]), [["trigger_firing.firing_id", "not_due"]]);
  assert.deepEqual(saying((await follow(api, runId, ["completed"])).rows, "wire the money"), []);

  // A 503 is a failed try, tried again on the trigger's backoff, then taken.
  const busy = await post(served.baseUrl, id, { conversation: THREAD, text: "busy: any news?" }, signing);
  const tried = await firingOnce(api, id, busy.body.key, (f) => f.attempts === 1, "the 503 counted as a try");
  assert.equal(tried.status, "due", JSON.stringify(tried));
  assert.match(tried.reason, /^hook_failed \(503\)/);
  // The clock moved to the retry each read: the engine arms its timer after the try's write, so a single move can come first.
  const retried = await firingOnce(api, id, busy.body.key, (f) => (clock.to(tried.retry_at), f.status === "sent"), "taken on its retry");
  assert.equal(retried.run_id, runId);
  assert.equal(hook.got.filter((got) => got.sent.firing_id === busy.body.key).length, 2, "handed twice under one webhook-id");
});

test("a message the host took for a conversation's completed run is delivered to that conversation after the owner turns source.conversation off: the run opens again with it, the firing sent", { timeout: 240_000 }, async (t) => {
  withEnv(t, SEAL);
  const clock = fakeClock(new Date().toISOString());
  const secret = mintSecret();
  let api;
  const hook = await hookServer(t, async (res, sent) => {
    if (sent.kind === undefined) {
      const run = await api("POST", `/agents/${sent.agent_id}/runs`, { input: sent.input, max_cost_usd: 0.5, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } });
      return answerJson(res, run.status < 300 ? 202 : 500, {});
    }
    return answerJson(res, 202, {});
  });
  let writeAt;
  const served = await serve(t, {
    triggerClock: clock, launchHook: { url: hook.url, secret },
    openStore: (options) => openStore({ ...options, now: () => writeAt ?? Date.now() }),
  });
  api = served.api;
  await made(api, "threads");
  const created = await api("POST", "/triggers", conversational("threads"));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { id, signing_secret: signing } = created.body;
  const opened = await post(served.baseUrl, id, { conversation: THREAD, text: "What changed in the deploy?" }, signing);
  const runId = (await firingOnce(api, id, opened.body.key, (f) => f.status === "started", "the opener started")).run_id;
  await follow(api, runId, ["completed"]);

  // The host takes the next event for the completed run; before it delivers, the owner turns conversations off.
  const next = await post(served.baseUrl, id, { conversation: THREAD, text: "And the rollback?" }, signing);
  const pending = await firingOnce(api, id, next.body.key, (f) => f.status === "sent" && f.start_by, "the host took the message");
  const hand = handOf(hook, next.body.key);
  assert.equal(hand.sent.conversation, THREAD);
  const off = await api("PATCH", `/triggers/${id}`, { source: { kind: "webhook", conversation: false } });
  assert.equal(off.status, 200, JSON.stringify(off.body));

  // Its delivery keeps the conversation it was handed with: the completed run opens again with the message.
  // The host checked in its window, while the store's write now sees a time after that window.
  writeAt = Date.parse(pending.start_by) + 1;
  const delivered = await api("POST", `/runs/${runId}/messages`, { content: hand.sent.input.content, trigger_firing: { trigger_id: id, firing_id: next.body.key } }).finally(() => { writeAt = undefined; });
  assert.equal(delivered.status, 202, JSON.stringify(delivered.body));
  assert.equal(delivered.body.message_id, next.body.key);
  const after = await follow(api, runId, ["completed"], { done: (rows) => saying(rows, "And the rollback?").length > 0 });
  assert.equal(saying(after.rows, "And the rollback?").length, 1);
  const kept = (await api("GET", `/triggers/${id}/firings/${next.body.key}`)).body;
  assert.deepEqual([kept.status, kept.run_id], ["sent", runId], JSON.stringify(kept));
});

test("with wakes on, a conversation's next event still opens its completed run behind a launch hook", { timeout: 120_000 }, async (t) => {
  withEnv(t, { ...SEAL, AGENTRUN_RUN_WAKES: "1" });
  await serverStoreOnTarget();
  let api;
  const hook = await hookServer(t, async (res, sent) => {
    if (sent.kind !== undefined) return answerJson(res, 202, {});
    const run = await api("POST", `/agents/${sent.agent_id}/runs`, { input: sent.input, max_cost_usd: 0.5, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } });
    return answerJson(res, run.status < 300 ? 202 : 500, {});
  });
  const served = await serve(t, { triggerClock: fakeClock(new Date().toISOString()), launchHook: { url: hook.url, secret: mintSecret() } });
  api = served.api;
  await made(api, "threads");
  const { id, signing_secret: signing } = (await api("POST", "/triggers", conversational("threads"))).body;
  const opened = await post(served.baseUrl, id, { conversation: THREAD, text: "What changed in the deploy?" }, signing);
  const runId = (await firingOnce(api, id, opened.body.key, (f) => f.status === "started", "the opener started")).run_id;
  await follow(api, runId, ["completed"]);
  const next = await post(served.baseUrl, id, { conversation: THREAD, text: "And the rollback?" }, signing);
  await firingOnce(api, id, next.body.key, (f) => f.status === "sent" && f.start_by, "the host took the message");
  const delivered = await api("POST", `/runs/${runId}/messages`, { content: handOf(hook, next.body.key).sent.input.content, trigger_firing: { trigger_id: id, firing_id: next.body.key } });
  assert.equal(delivered.status, 202, JSON.stringify(delivered.body));
  const after = await follow(api, runId, ["completed"], { done: (rows) => saying(rows, "And the rollback?").length > 0 });
  assert.equal(saying(after.rows, "And the rollback?").length, 1);
});

/** What a conversation's message becomes once its host took it and let its time to deliver it pass, its agent called "wake". */
async function neverDelivered(t, wakes) {
  withEnv(t, { ...SEAL, ...(wakes ? { AGENTRUN_RUN_WAKES: "1" } : {}) }, ["AGENTRUN_RUN_WAKES"]);
  await serverStoreOnTarget();
  const clock = fakeClock("2026-12-01T12:00:00Z");
  let api;
  const hook = await hookServer(t, async (res, sent) => {
    if (sent.kind !== undefined) return answerJson(res, 202, {});
    const run = await api("POST", `/agents/${sent.agent_id}/runs`, { input: sent.input, max_cost_usd: 0.5, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } });
    return answerJson(res, run.status < 300 ? 202 : 500, {});
  });
  const served = await serve(t, { triggerClock: clock, launchHook: { url: hook.url, secret: mintSecret() } });
  api = served.api;
  await made(api, "wake");
  // A schedule a year off keeps the timer armed, so the server looks at what is due either way.
  assert.equal((await api("POST", "/triggers", { name: "yearly", source: { kind: "schedule", at: "2027-12-01T12:00:00Z" }, target: { kind: "start_run", agent_id: "wake", input: { content: "Look." }, max_cost_usd: 0.5 } })).status, 201);
  const { id, signing_secret: signing } = (await api("POST", "/triggers", conversational("wake"))).body;
  const opened = await post(served.baseUrl, id, { conversation: THREAD, text: "What changed?" }, signing);
  const runId = (await firingOnce(api, id, opened.body.key, (f) => f.status === "started", "the opener started")).run_id;
  await follow(api, runId, ["completed"]);
  const next = await post(served.baseUrl, id, { conversation: THREAD, text: "And the rollback?" }, signing);
  await firingOnce(api, id, next.body.key, (f) => f.status === "sent" && f.start_by, "the host took the message");
  for (const minutes of [11, 12, 13]) {
    const end = Date.now() + 400;
    await until(() => (clock.to(`2026-12-01T12:${minutes}:00Z`), Date.now() >= end), 10_000);
  }
  const { status, reason, error, run_id } = (await api("GET", `/triggers/${id}/firings/${next.body.key}`)).body;
  await served.close();
  return { hands: hook.got.map(({ sent }) => [sent.kind, sent.firing_id === next.body.key]), firing: { status, reason, error }, its: run_id === runId };
}
test("with wakes on, a message its host took and never delivered is not handed again when its agent is called \"wake\": only a run's own wake is asked about again", { timeout: 120_000 }, async (t) => {
  // Each in a test of its own: its store is let go before the next one opens.
  const came = {};
  for (const wakes of [false, true]) await t.test(`wakes ${wakes ? "on" : "off"}`, async (one) => void (came[wakes] = await neverDelivered(one, wakes)));
  const off = came[false];
  assert.deepEqual([off.hands, off.firing.status, off.its], [[[undefined, false], ["message", true]], "sent", true], JSON.stringify(off));
  assert.deepEqual(came[true], off);
});

test("purging a conversation's run leaves its pending host delivery unable to start a run", { timeout: 120_000 }, async (t) => {
  const requests = join(await scratch(t), "model-requests");
  withEnv(t, { ...SEAL, [REQUESTS_ENV]: requests });
  const clock = fakeClock(new Date().toISOString());
  let api;
  const hook = await hookServer(t, async (res, sent) => {
    if (sent.kind === "message") return answerJson(res, 202, {});
    const started = await api("POST", `/agents/${sent.agent_id}/runs`, {
      input: sent.input, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id },
    });
    return answerJson(res, started.status < 300 ? 202 : 500, {});
  });
  const faux = new URL("./fixtures/faux-gate.mjs", import.meta.url).pathname;
  const served = await serve(t, { faux, triggerClock: clock, launchHook: { url: hook.url, secret: mintSecret() } });
  api = served.api;
  await made(api, "threads");
  const created = await api("POST", "/triggers", conversational("threads"));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { id, signing_secret: signing } = created.body;
  const opened = await post(served.baseUrl, id, { conversation: THREAD, text: "First event" }, signing);
  assert.equal(opened.status, 202, JSON.stringify(opened.body));
  const runId = (await firingOnce(api, id, opened.body.key, (f) => f.status === "started", "the opener started")).run_id;
  await follow(api, runId, ["completed"]);
  const before = notedRequests(requests).length;
  assert.ok(before > 0, "the opener reached the fake model");

  const next = await post(served.baseUrl, id, { conversation: THREAD, text: "Follow-up event" }, signing);
  assert.equal(next.status, 202, JSON.stringify(next.body));
  const key = next.body.key;
  await firingOnce(api, id, key, (f) => f.status === "sent" && f.run_id === runId && f.start_by, "the host accepted a delivery");
  assert.equal(handOf(hook, key).sent.kind, "message");

  const purged = await api("DELETE", `/runs/${runId}`);
  assert.equal(purged.status, 204, JSON.stringify(purged.body));
  const start = await api("POST", "/agents/threads/runs", {
    input: { content: "This host delivery must never start a run." }, trigger_firing: { trigger_id: id, firing_id: key },
  });
  // If a run slipped through, wait for its turn so the model count cannot win a race with the runner.
  if (start.body?.run_id) await follow(api, start.body.run_id, ["completed"]);
  const listed = await api("GET", "/agents/threads/runs");
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual({ status: start.status, runs: listed.body.runs.length, requests: notedRequests(requests).length - before },
    { status: 422, runs: 0, requests: 0 });
  assert.deepEqual(start.body.error.fields.map(({ field, reason }) => [field, reason]), [["trigger_firing.firing_id", "not_due"]]);
  const retired = (await api("GET", `/triggers/${id}/firings/${key}`)).body;
  assert.deepEqual([retired.status, retired.run_id, retired.start_by, retired.conversation, retired.reason],
    ["skipped", null, undefined, undefined, "its run was deleted"]);
});

test("trigger_firing on a message is accepted only for a firing handed for that run: a message_run trigger's event is handed with its target run and no conversation; a wrong run, firing, trigger or field, or an Idempotency-Key beside it, is 422 on trigger_firing", { timeout: 120_000 }, async (t) => {
  withEnv(t, SEAL);
  const hook = await hookServer(t, (res) => answerJson(res, 202, {}));
  const served = await serve(t, { runner: false, launchHook: { url: hook.url, secret: mintSecret() } });
  const { api } = served;
  await made(api, "lone");
  const target = (await api("POST", "/agents/lone/runs", { input: { content: "Hi." }, max_cost_usd: 0.5 })).body.run_id;
  const other = (await api("POST", "/agents/lone/runs", { input: { content: "Hello." }, max_cost_usd: 0.5 })).body.run_id;
  const created = await api("POST", "/triggers", { name: "pings", source: { kind: "webhook" }, target: { kind: "message_run", run_id: target, input: { content: "A ping came." } } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { id, signing_secret: signing } = created.body;

  const event = await post(served.baseUrl, id, { text: "ping" }, signing);
  assert.ok(event.status < 300, JSON.stringify(event.body));
  const key = event.body.key;
  const sent = await firingOnce(api, id, key, (f) => f.status === "sent", "the host took the message");
  assert.equal(sent.run_id, target);
  const hand = handOf(hook, key);
  assert.deepEqual([hand.sent.kind, hand.sent.run_id, hand.sent.conversation, hand.sent.agent_id], ["message", target, null, "lone"], JSON.stringify(hand.sent));

  const ref = { trigger_id: id, firing_id: key };
  const refused = async (runId, body, headers, field, reason) => {
    const answer = await api("POST", `/runs/${runId}/messages`, body, headers);
    assert.equal(answer.status, 422, JSON.stringify(answer.body));
    assert.deepEqual(answer.body.error.fields.map((f) => [f.field, f.reason]), [[field, reason]], JSON.stringify(answer.body));
  };
  await refused(other, { content: "ping", trigger_firing: ref }, {}, "trigger_firing.firing_id", "not_due");
  await refused(target, { content: "ping", trigger_firing: { ...ref, firing_id: `fir_${"0".repeat(32)}` } }, {}, "trigger_firing.firing_id", "not_found");
  await refused(target, { content: "ping", trigger_firing: { ...ref, trigger_id: `trg_${"0".repeat(26)}` } }, {}, "trigger_firing.trigger_id", "not_found");
  await refused(target, { content: "ping", trigger_firing: { ...ref, extra: 1 } }, {}, "trigger_firing.extra", "not_allowed");
  await refused(target, { content: "ping", said: "ping", trigger_firing: ref }, {}, "said", "not_allowed");
  await refused(target, { content: "ping", trigger_firing: "fir" }, {}, "trigger_firing", "wrong_type");
  await refused(target, { content: "ping", trigger_firing: ref }, { "idempotency-key": "host-1" }, "trigger_firing", "not_allowed");

  const delivered = await api("POST", `/runs/${target}/messages`, { content: hand.sent.input.content, trigger_firing: ref });
  assert.equal(delivered.status, 202, JSON.stringify(delivered.body));
  const replay = await api("POST", `/runs/${target}/messages`, { content: hand.sent.input.content, trigger_firing: ref });
  assert.deepEqual([replay.status, replay.headers.get("idempotent-replayed")], [202, "true"]);
});

test("a server with no launch hook delivers a message_run trigger's event itself, as before, and refuses trigger_firing on a message", { timeout: 120_000 }, async (t) => {
  withEnv(t, SEAL);
  const served = await serve(t, { runner: false });
  const { api } = served;
  await made(api, "lone");
  const target = (await api("POST", "/agents/lone/runs", { input: { content: "Hi." }, max_cost_usd: 0.5 })).body.run_id;
  const created = await api("POST", "/triggers", { name: "pings", source: { kind: "webhook" }, target: { kind: "message_run", run_id: target, input: { content: "A ping came." } } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { id, signing_secret: signing } = created.body;
  const event = await post(served.baseUrl, id, { text: "ping" }, signing);
  const sent = await firingOnce(api, id, event.body.key, (f) => f.status !== "due", "delivered here");
  assert.deepEqual([sent.status, sent.run_id], ["sent", target], JSON.stringify(sent));
  const answer = await api("POST", `/runs/${target}/messages`, { content: "ping", trigger_firing: { trigger_id: id, firing_id: event.body.key } });
  assert.equal(answer.status, 422, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.error.fields.map((f) => [f.field, f.reason]), [["trigger_firing", "not_allowed"]]);
});

test("trigger_firing on a message is taken only from a request a server token opened naming no person: a console-made key, the owner's session, or a server token with AgentRun-Caller is 403 forbidden at trigger_firing and writes nothing; the server token alone delivers it, and a second send writes nothing more", { timeout: 120_000 }, async (t) => {
  withEnv(t, SEAL);
  const hook = await hookServer(t, (res) => answerJson(res, 202, {}));
  const served = launchFor(await serve(t, { runner: false, launchHook: { url: hook.url, secret: mintSecret() } }));
  const { api } = served;
  await made(api, "lone");
  const target = (await api("POST", "/agents/lone/runs", { input: { content: "Hi." }, max_cost_usd: 0.5 })).body.run_id;
  const created = await api("POST", "/triggers", { name: "pings", source: { kind: "webhook" }, target: { kind: "message_run", run_id: target, input: { content: "A ping came." } } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { id, signing_secret: signing } = created.body;
  const event = await post(served.baseUrl, id, { text: "ping" }, signing);
  const key = event.body.key;
  await firingOnce(api, id, key, (f) => f.status === "sent", "the host took the message");
  const content = handOf(hook, key).sent.input.content;
  const body = { content, trigger_firing: { trigger_id: id, firing_id: key } };

  const apiKey = await asOwner(served)("POST", "/settings/api-keys", { name: "an app" });
  assert.equal(apiKey.status, 201, JSON.stringify(apiKey.body));
  const forbidden = async (answer, who) => {
    assert.equal(answer.status, 403, `${who}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.error.code, "forbidden", who);
    assert.deepEqual(answer.body.error.fields.map((f) => [f.field, f.reason]), [["trigger_firing", "forbidden"]], who);
    assert.match(answer.body.error.message, /server token/, who);
  };
  await forbidden(await client(served.baseUrl, apiKey.body.api_key)("POST", `/runs/${target}/messages`, body), "a console-made key");
  await forbidden(await api("POST", `/runs/${target}/messages`, body, { "agentrun-caller": "person@example.com" }), "a server token naming a person");
  await forbidden(await asOwner(served)("POST", `/runs/${target}/messages`, body), "the owner's session");
  const still = (await api("GET", `/triggers/${id}/firings/${key}`)).body;
  assert.deepEqual([still.status, typeof still.start_by], ["sent", "string"], `the refusals wrote nothing: ${JSON.stringify(still)}`);
  assert.deepEqual((await served.store.commands(target, 0)).filter((c) => c.body?.origin?.trigger_id === id), [], "no message of the trigger at the store");

  const delivered = await api("POST", `/runs/${target}/messages`, body);
  assert.deepEqual([delivered.status, delivered.body.message_id], [202, key], JSON.stringify(delivered.body));
  const again = await api("POST", `/runs/${target}/messages`, body);
  assert.deepEqual([again.status, again.body.message_id, again.headers.get("idempotent-replayed")], [202, key, "true"], JSON.stringify(again.body));
  assert.equal((await served.store.commands(target, 0)).filter((c) => c.body?.origin?.trigger_id === id).length, 1, "one message for the two sends");
});

test("per conversation, an event is handed only once the one before it was answered: a held answer keeps the next behind it, a 503 keeps it behind the retry, and another conversation is not held by it; a firing handed as kind message starts no run through RunCreate", { timeout: 240_000 }, async (t) => {
  withEnv(t, SEAL);
  const clock = fakeClock(new Date().toISOString());
  const secret = mintSecret();
  let api;
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let busy = true;
  // The host: a start is started; a message that says "hold" is answered once the test lets it, one that says "busy" is
  // 503 until the test says otherwise, any other 202 (delivered later, or not at all: order is about the hands).
  const hook = await hookServer(t, async (res, sent) => {
    if (sent.kind === undefined) {
      const run = await api("POST", `/agents/${sent.agent_id}/runs`, { input: sent.input, max_cost_usd: 0.5, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } });
      return answerJson(res, run.status < 300 ? 202 : 500, {});
    }
    if (sent.input.content.includes("hold")) await held;
    if (sent.input.content.includes("busy") && busy) return answerJson(res, 503, { code: "job_settling" });
    return answerJson(res, 202, {});
  });
  const served = await serve(t, { triggerClock: clock, launchHook: { url: hook.url, secret } });
  api = served.api;
  await made(api, "threads");
  const { id, signing_secret: signing } = (await api("POST", "/triggers", conversational("threads"))).body;
  const say = async (thread, text) => {
    const answer = await post(served.baseUrl, id, { conversation: thread, text }, signing);
    assert.equal(answer.status, 202, JSON.stringify(answer.body));
    return answer.body.key;
  };
  const open = async (thread, text) => {
    const start = await firingOnce(api, id, await say(thread, text), (f) => f.status === "started", `${thread} opened`);
    await follow(api, start.run_id, ["completed"]);
    return start.run_id;
  };
  /** Where firing `key` was first handed among the hook's requests (-1: never). */
  const reached = (key) => hook.got.findIndex((got) => got.sent.firing_id === key);
  const A = "T01:C02:1733300000.000100";
  const B = "T01:C02:1733300000.000200";
  await open(A, "What changed in the deploy?");

  // The host holds its answer to the first: the second is not handed meanwhile.
  const first = await say(A, "hold: and the rollback?");
  await until(() => reached(first) >= 0, 30_000, "the first event reached the hook");
  const second = await say(A, "and the alerts?");
  // A RunCreate with the firing being handed as kind message starts no run.
  const asStart = (key) => api("POST", "/agents/threads/runs", { input: { content: "x" }, max_cost_usd: 0.5, trigger_firing: { trigger_id: id, firing_id: key } });
  const during = await asStart(first);
  assert.equal(during.status, 422, JSON.stringify(during.body));
  assert.deepEqual(during.body.error.fields.map((f) => [f.field, f.reason]), [["trigger_firing.firing_id", "not_due"]]);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.equal(reached(second), -1, "the second event waits while the first's answer is held");
  release();
  await firingOnce(api, id, second, (f) => f.status === "sent", "the second handed after the first's answer");
  assert.equal((await api("GET", `/triggers/${id}/firings/${first}`)).body.status, "sent");
  assert.ok(reached(first) < reached(second), "handed in order");
  const after = await asStart(first);
  assert.equal(after.status, 422, JSON.stringify(after.body));
  assert.equal((await api("GET", "/agents/threads/runs")).body.runs.length, 1, "no run for a message firing");

  // A 503 on the third keeps the fourth behind it; the other thread goes on meanwhile.
  const third = await say(A, "busy: any news?");
  const tried = await firingOnce(api, id, third, (f) => f.attempts === 1, "the 503 counted as a try");
  assert.equal(tried.status, "due", JSON.stringify(tried));
  const fourth = await say(A, "and now?");
  const waits = await firingOnce(api, id, fourth, (f) => f.reason === BEHIND_EARLIER, "the fourth waits behind the third");
  assert.equal(waits.status, "due", JSON.stringify(waits));
  await open(B, "Is staging up?");
  const other = await say(B, "and prod?");
  await firingOnce(api, id, other, (f) => f.status === "sent", "the other thread's event is handed while the third waits on its retry");
  assert.equal(reached(fourth), -1, "the fourth is not handed while the third waits on its retry");
  assert.equal((await api("GET", `/triggers/${id}/firings/${third}`)).body.status, "due");
  // The host takes the third on its retry; then the fourth is handed. The clock moves on between reads.
  busy = false;
  clock.to(tried.retry_at);
  for (const end = Date.now() + 60_000; (await api("GET", `/triggers/${id}/firings/${fourth}`)).body.status !== "sent"; await new Promise((resolve) => setTimeout(resolve, 100))) {
    assert.ok(Date.now() < end, "the fourth handed after the third's retry");
    clock.to(new Date(clock.now() + 600).toISOString());
  }
  assert.equal((await api("GET", `/triggers/${id}/firings/${third}`)).body.status, "sent");
  const hands = hook.got.map((got) => got.sent.firing_id);
  assert.ok(hands.lastIndexOf(third) < hands.indexOf(fourth), `the fourth after the third's last hand: ${JSON.stringify(hands)}`);
});

for (const [asked, faux, of] of [["question", undefined, undefined], ["question with choices", new URL("./fixtures/faux-asks-choices.mjs", import.meta.url).pathname, 1]]) test(`a conversation's event that answers its run's ${asked} is delivered through trigger_firing and answers it; a message_run firing to the same waiting run is refused 409 not_continuable and skipped`, { timeout: 240_000 }, async (t) => {
  withEnv(t, SEAL);
  const secret = mintSecret();
  let api;
  const hook = await hookServer(t, async (res, sent) => {
    if (sent.kind === undefined) {
      const run = await api("POST", `/agents/${sent.agent_id}/runs`, { input: sent.input, max_cost_usd: 0.5, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } });
      return answerJson(res, run.status < 300 ? 202 : 500, {});
    }
    return answerJson(res, 202, {});
  });
  await serverStoreOnTarget();
  const served = await serve(t, { ...(faux ? { faux } : {}), launchHook: { url: hook.url, secret } });
  api = served.api;
  await made(api, "asks", { tools: ["ask_person"] });
  const { id, signing_secret: signing } = (await api("POST", "/triggers", { ...conversational("asks"), target: { kind: "start_run", agent_id: "asks", input: { content: "Pick a region." }, max_cost_usd: 0.5 } })).body;
  const opened = await post(served.baseUrl, id, { conversation: THREAD, text: "Deploy it." }, signing);
  const start = await firingOnce(api, id, opened.body.key, (f) => f.status === "started", "the opener started");
  const runId = start.run_id;
  await follow(api, runId, ["input_required"]);
  assert.equal((await api("GET", `/runs/${runId}`)).body.pending?.kind, "question");

  // A message_run trigger's firing to the waiting run answers no question: its delivery is 409, the firing skipped.
  const pings = (await api("POST", "/triggers", { name: "pings", source: { kind: "webhook" }, target: { kind: "message_run", run_id: runId, input: { content: "A ping came." } } })).body;
  const ping = await post(served.baseUrl, pings.id, { text: "ping" }, pings.signing_secret);
  await firingOnce(api, pings.id, ping.body.key, (f) => f.status === "sent", "the host took the ping");
  const refused = await api("POST", `/runs/${runId}/messages`, { content: handOf(hook, ping.body.key).sent.input.content, trigger_firing: { trigger_id: pings.id, firing_id: ping.body.key } });
  assert.deepEqual([refused.status, refused.body.error?.code], [409, "not_continuable"], JSON.stringify(refused.body));
  const pinged = (await api("GET", `/triggers/${pings.id}/firings/${ping.body.key}`)).body;
  assert.deepEqual([pinged.status, pinged.reason], ["skipped", "The run is waiting on a person."], JSON.stringify(pinged));
  assert.equal((await api("GET", `/runs/${runId}`)).body.pending?.kind, "question", "the question stands");

  // The thread's reply is handed as kind message and the host's delivery answers the question.
  const reply = await post(served.baseUrl, id, { conversation: THREAD, text: "eu" }, signing);
  assert.deepEqual([reply.status, reply.body.run_id], [202, runId], JSON.stringify(reply.body));
  await firingOnce(api, id, reply.body.key, (f) => f.status === "sent", "the host took the reply");
  const hand = handOf(hook, reply.body.key);
  assert.equal(hand.sent.kind, "message");
  const delivered = await api("POST", `/runs/${runId}/messages`, { content: hand.sent.input.content, trigger_firing: { trigger_id: id, firing_id: reply.body.key } });
  assert.deepEqual([delivered.status, delivered.body.message_id], [202, reply.body.key], JSON.stringify(delivered.body));
  const { rows } = await follow(api, runId, ["completed"]);
  const waited = rows.findIndex((row) => row.kind === "waiting");
  const answer = rows.findIndex((row, at) => at > waited && row.origin === "trigger");
  assert.ok(waited >= 0 && answer > waited, `the question was answered by the trigger's message: ${JSON.stringify(rows.map((r) => [r.kind, r.origin, String(r.text ?? "").slice(0, 40)]))}`);
  assert.match(JSON.stringify(rows[answer]), /eu/);
  assert.deepEqual(rows.filter((row) => row.of !== undefined && row.kind !== "waiting").map((row) => [row.id, row.of]), of ? [[rows[answer].id, of]] : [], "its row says it stands after a question with choices");
  assert.equal((await api("GET", `/runs/${runId}`)).body.pending ?? null, null, "nothing waits on a person");
});

test("with max_active_runs, a message the host took for an ended run holds the trigger's room until it is delivered: the same conversation's next event adds no run and is handed, another conversation's event that would open its ended run waits, and goes once the first run's turn has ended", { timeout: 240_000 }, async (t) => {
  withEnv(t, SEAL);
  const secret = mintSecret();
  let api;
  const hook = await hookServer(t, async (res, sent) => {
    if (sent.kind === undefined) {
      const run = await api("POST", `/agents/${sent.agent_id}/runs`, { input: sent.input, max_cost_usd: 0.5, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } });
      return answerJson(res, run.status < 300 ? 202 : 500, {});
    }
    return answerJson(res, 202, {});
  });
  const served = await serve(t, { launchHook: { url: hook.url, secret } });
  api = served.api;
  await made(api, "threads");
  const created = await api("POST", "/triggers", { ...conversational("threads"), max_active_runs: 1 });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { id, signing_secret: signing } = created.body;
  const say = async (thread, text) => {
    const answer = await post(served.baseUrl, id, { conversation: thread, text }, signing);
    assert.equal(answer.status, 202, JSON.stringify(answer.body));
    return answer.body.key;
  };
  const A = "T01:C02:1733300000.000100";
  const B = "T01:C02:1733300000.000200";
  const runs = {};
  for (const thread of [A, B]) {
    const start = await firingOnce(api, id, await say(thread, "What changed?"), (f) => f.status === "started", `${thread} opened`);
    await follow(api, start.run_id, ["completed"]);
    runs[thread] = start.run_id;
  }

  // The host takes A's next event for its completed run and has not delivered it: that run holds the one room.
  const first = await say(A, "And the rollback?");
  const taken = await firingOnce(api, id, first, (f) => f.status === "sent", "the host took A's event");
  assert.equal(taken.run_id, runs[A]);
  // A's next event goes to the run that already holds the room: it adds none, and is handed at once.
  const again = await say(A, "And the alerts?");
  assert.equal((await firingOnce(api, id, again, (f) => f.status !== "due", "A's next event handed")).status, "sent");
  const second = await say(B, "And prod?");
  const waits = await firingOnce(api, id, second, (f) => f.status === "due" && /max_active_runs 1/.test(f.reason ?? ""), "B's event waits for the room");
  assert.equal(hook.got.some((got) => got.sent.firing_id === second), false, `B's event is not handed while A's message holds the room: ${JSON.stringify(waits)}`);

  // Delivered, A's run works its turn and ends; then B's event is handed and taken.
  const delivered = await api("POST", `/runs/${runs[A]}/messages`, { content: handOf(hook, first).sent.input.content, trigger_firing: { trigger_id: id, firing_id: first } });
  assert.equal(delivered.status, 202, JSON.stringify(delivered.body));
  const alerts = await api("POST", `/runs/${runs[A]}/messages`, { content: handOf(hook, again).sent.input.content, trigger_firing: { trigger_id: id, firing_id: again } });
  assert.equal(alerts.status, 202, JSON.stringify(alerts.body));
  await follow(api, runs[A], ["completed"], { done: (rows) => saying(rows, "And the rollback?").length > 0 && saying(rows, "And the alerts?").length > 0 });
  const handed = await firingOnce(api, id, second, (f) => f.status === "sent", "B's event handed once the room is free");
  assert.equal(handed.run_id, runs[B]);
});

test("a host's delivery of a conversation's event that names expect_mode steer never opens a completed run again: 412 mode_not_expected, nothing written; delivered as the follow-up it is, it opens the run", { timeout: 240_000 }, async (t) => {
  withEnv(t, SEAL);
  const clock = fakeClock(new Date().toISOString());
  const secret = mintSecret();
  let api;
  const hook = await hookServer(t, async (res, sent) => {
    if (sent.kind === undefined) {
      const run = await api("POST", `/agents/${sent.agent_id}/runs`, { input: sent.input, max_cost_usd: 0.5, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } });
      return answerJson(res, run.status < 300 ? 202 : 500, {});
    }
    return answerJson(res, 202, {});
  });
  const served = await serve(t, { triggerClock: clock, launchHook: { url: hook.url, secret } });
  api = served.api;
  await made(api, "threads");
  const { id, signing_secret: signing } = (await api("POST", "/triggers", conversational("threads"))).body;
  const opened = await post(served.baseUrl, id, { conversation: THREAD, text: "What changed in the deploy?" }, signing);
  const runId = (await firingOnce(api, id, opened.body.key, (f) => f.status === "started", "the opener started")).run_id;
  await follow(api, runId, ["completed"]);
  const next = await post(served.baseUrl, id, { conversation: THREAD, text: "And the rollback?" }, signing);
  await firingOnce(api, id, next.body.key, (f) => f.status === "sent", "the host took the message");
  const hand = handOf(hook, next.body.key);
  const firing = { trigger_id: id, firing_id: next.body.key };

  const steered = await api("POST", `/runs/${runId}/messages`, { content: hand.sent.input.content, trigger_firing: firing, expect_mode: "steer" });
  assert.deepEqual([steered.status, steered.body.error?.details], [412, { reason: "mode_not_expected", mode: "follow_up" }], JSON.stringify(steered.body));
  assert.equal((await api("GET", `/runs/${runId}`)).body.status, "completed", "not opened again");
  assert.deepEqual(saying((await follow(api, runId, ["completed"])).rows, "And the rollback?"), [], "nothing written");

  const followed = await api("POST", `/runs/${runId}/messages`, { content: hand.sent.input.content, trigger_firing: firing, expect_mode: "follow_up" });
  assert.equal(followed.status, 202, JSON.stringify(followed.body));
  const after = await follow(api, runId, ["completed"], { done: (rows) => saying(rows, "And the rollback?").length > 0 });
  assert.equal(saying(after.rows, "And the rollback?").length, 1);
});

for (const refusal of ["follow_up", "figure", "steer"]) test(`a refused ${refusal} delivery opens exactly one turn thirty minutes later`, { timeout: 120_000 }, async (t) => {
  await serverStoreOnTarget();
  const requests = join(await scratch(t), "requests");
  withEnv(t, { ...SEAL, [REQUESTS_ENV]: requests });
  const clock = fakeClock(new Date().toISOString());
  let api;
  const hook = await hookServer(t, async (res, sent) => {
    if (sent.kind === "message") return answerJson(res, 202, {});
    const run = await api("POST", `/agents/${sent.agent_id}/runs`, {
      input: sent.input, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id },
    });
    return answerJson(res, run.status < 300 ? 202 : 500, {});
  });
  const faux = new URL("./fixtures/faux-wake.mjs", import.meta.url).pathname;
  const served = await serve(t, { faux, triggerClock: clock, launchHook: { url: hook.url, secret: mintSecret() } });
  api = served.api;
  await made(api, "threads");
  const release = join(await scratch(t), "release");
  const trigger = conversational("threads");
  trigger.target.input.content = `Hold until ${release}.\n`;
  const { id, signing_secret: signing } = (await api("POST", "/triggers", trigger)).body;
  const event = async (text, status) => {
    const sent = await post(served.baseUrl, id, { conversation: THREAD, text }, signing);
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    return firingOnce(api, id, sent.body.key, (f) => f.status === status);
  };
  const runId = (await event("Open", "started")).run_id;
  await until(() => notedRequests(requests).length === 1, 30_000, "the first turn began");
  const pending = await event("First reply", "sent");
  const deliver = (key, extra) => api("POST", `/runs/${runId}/messages`, {
    content: handOf(hook, key).sent.input.content, trigger_firing: { trigger_id: id, firing_id: key }, ...extra,
  });
  const refuse = async () => {
    const result = await deliver(pending.key, refusal === "figure" ? { max_turn_cost_usd: 0.1 } : { expect_mode: refusal });
    if (refusal === "figure") assert.deepEqual([result.status, result.body.error?.fields[0].field], [422, "max_turn_cost_usd"], JSON.stringify(result.body));
    else assert.deepEqual([result.status, result.body.error?.details.reason], [412, "mode_not_expected"], JSON.stringify(result.body));
  };
  try {
    if (refusal !== "steer") await refuse();
  } finally {
    await writeFile(release, "");
  }
  await follow(api, runId, ["completed"]);
  if (refusal === "steer") {
    await refuse();
    const later = await event("Second reply", "sent");
    assert.equal((await deliver(later.key)).status, 202);
    const first = await follow(api, runId, ["completed"], { done: (rows) => saying(rows, "Second reply").length === 1 });
    assert.equal(saying(first.rows, "First reply").length, 0);
  }
  const before = notedRequests(requests).length;
  clock.to(new Date(clock.now() + 30 * 60_000).toISOString());
  const answer = await deliver(pending.key, { expect_mode: "follow_up" });
  assert.equal(answer.status, 202, JSON.stringify(answer.body));
  const after = await follow(api, runId, ["completed"], { done: (rows) => saying(rows, "First reply").length > 0 });
  assert.equal(saying(after.rows, "First reply").length, 1);
  assert.equal(notedRequests(requests).length, before + 1);
});

test("a delivery that lands before a refused message's deadline write wins and replays", async (t) => {
  await serverStoreOnTarget();
  withEnv(t, SEAL);
  const hook = await hookServer(t, (res) => answerJson(res, 202, {}));
  let land;
  const served = await serve(t, {
    runner: false, launchHook: { url: hook.url, secret: mintSecret() },
    openStore: async (options) => {
      const store = await openStore(options);
      const settle = store.triggers.settle.bind(store.triggers);
      store.triggers.settle = async (id, key, change, streak) => {
        if (change.startByWas !== undefined && change.runId) await land();
        return settle(id, key, change, streak);
      };
      return store;
    },
  });
  const { api, store } = served;
  await made(api, "lone");
  const runId = (await api("POST", "/agents/lone/runs", { input: { content: "Hi." }, max_cost_usd: 0.5 })).body.run_id;
  const { id, signing_secret } = (await api("POST", "/triggers", { name: "pings", source: { kind: "webhook" }, target: { kind: "message_run", run_id: runId, input: { content: "Ping." } } })).body;
  const { key } = (await post(served.baseUrl, id, { text: "ping" }, signing_secret)).body;
  await firingOnce(api, id, key, (f) => f.status === "sent");
  const deliver = (expect_mode, max_turn_cost_usd) => api("POST", `/runs/${runId}/messages`, {
    content: "Ping.", trigger_firing: { trigger_id: id, firing_id: key }, expect_mode, max_turn_cost_usd,
  });
  const before = await store.triggers.firing(id, key);
  let failures = 0;
  land = async () => { failures++; throw new Error("store unavailable"); };
  const figure = await deliver(undefined, 0.1);
  assert.deepEqual([figure.status, figure.body.error?.fields[0].field], [422, "max_turn_cost_usd"]);
  const mode = await deliver("follow_up");
  assert.deepEqual([mode.status, mode.body.error?.details.reason], [412, "mode_not_expected"]);
  assert.equal(failures, 2);
  assert.deepEqual(await store.triggers.firing(id, key), before);

  land = async () => assert.equal((await deliver("steer")).status, 202);
  assert.equal((await deliver("follow_up")).status, 412);
  assert.deepEqual((await store.triggers.firing(id, key)).state, { kind: "delivered", runId });
  const commands = await store.commands(runId, 0);
  assert.equal(commands.filter((c) => c.body?.message_id === key).length, 1);
  const again = await deliver("steer");
  assert.deepEqual([again.status, again.headers.get("idempotent-replayed")], [202, "true"]);
  assert.deepEqual(await store.commands(runId, 0), commands);
});
