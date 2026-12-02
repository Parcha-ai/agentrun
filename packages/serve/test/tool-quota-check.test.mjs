// A tool quota's `check` (tool-quotas.ts, toolquotacheck/1): each call the quota covers is put to the launch hook's host
// once it would run, signed as the hook's firings are, with `kind: "tool_check"`, the run's agent, id and labels, the
// tool as its settings key asks it, and the call's arguments (learning-judge.ts). The call runs only on the host's
// allow; a refusal is said in the host's words, and any other answer, or none, refuses the call as unchecked. A refused
// call frees its slot. A call parked for a person is put to the host only once they approve it, so the host never hears
// of a call that does not run. A call no quota checks never reaches the host. A server with no launch hook has no host
// to ask: it refuses `check` at the start and says so in its capabilities. pi on the faux model against the fake MCP
// server, the host a server on 127.0.0.1 that checks the signature; the gate alone through adapterRunGate on a real
// store. No key, no network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, call, clientOwnerSession, follow, serve, whenFree, withEnv } from "./support.mjs";
import { stores } from "./runner-support.mjs";
import { hookServer } from "./trigger-support.mjs";

const { adapterRunGate } = await import("../dist/runner/adapter-run-spec.js");
const { mintSecret, verify } = await import("../dist/standard-webhooks.js");
const quotas = await import("../dist/tool-quotas.js");

const FAUX_CALLS = new URL("./fixtures/faux-email.mjs", import.meta.url).pathname;
const TOKEN = `not-a-secret-${"tool-quota-check-0001"}`;
const json = { "content-type": "application/json" };
const note = (text) => ["mcp__fake__note", { text }];
const add = (a, b) => ["mcp__fake__add", { a, b }];
const answer = (res, status, body) => res.writeHead(status, json).end(JSON.stringify(body));

/** A server with a launch hook whose host answers each tool check with `host(sent)` ({ status, body }), on the faux calls
 *  model with the fake MCP server saved as `fake`: `add` read-only, `note` a write, both allowed. */
async function served(t, { accounts = false, host }) {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const secret = mintSecret();
  const hook = await hookServer(t, (res, sent) => {
    const { status, body } = host(sent);
    answer(res, status, body);
  });
  const server = await serve(t, { faux: FAUX_CALLS, accounts, openSetup: accounts, launchHook: { url: hook.url, secret } });
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  const text = { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false };
  // The notes the fake server was sent, in order.
  const notes = [];
  fake.tools.note = { description: "Write a note.", input: text, annotations: { readOnlyHint: false, destructiveHint: false }, run: ({ text: said }) => (notes.push(said), { content: [{ type: "text", text: `noted ${said}` }] }) };
  assert.equal((await server.api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN } })).status, 200);
  assert.equal((await server.api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "allow" } })).status, 200);
  return { server, api: server.api, notes, hook, secret };
}

/** Agent `id` run on `calls` with `tool_quotas` and `labels`: the run's id. */
async function started(api, id, calls, toolQuotas, { labels, extra = {} } = {}) {
  const made = await whenFree(() => api("POST", "/agents", agent(id, { harness: "pi", tools: ["mcp:fake/note", "mcp:fake/add"], ...extra })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = await whenFree(() => api("POST", `/agents/${id}/runs`, { input: { content: `Email calls: ${JSON.stringify(calls)}` }, tool_quotas: toolQuotas, ...(labels ? { labels } : {}) }));
  assert.equal(run.status, 202, JSON.stringify(run.body));
  return run.body.run_id;
}

/** The run once it waits on a person or has ended: its read, and what the model was handed for each call. */
async function settled(api, runId) {
  await follow(api, runId, ["input_required", "completed", "failed"], { deadlineMs: 60_000 });
  const view = (await api("GET", `/runs/${runId}`)).body;
  const final = view.result?.final_answer ?? "";
  return { view, saw: final.startsWith("Saw: ") ? JSON.parse(final.slice(5)) : undefined };
}

test("check: a covered call runs only on the host's allow; one it refuses is refused in its words on one line, never sent, and frees its slot; the host is asked, signed, with the run's labels, the tool's settings key and the call's arguments; a call no quota covers never reaches it", { timeout: 120_000 }, async (t) => {
  const { api, notes, hook, secret } = await served(t, { host: (sent) => (sent.arguments?.text === "bad" ? { status: 200, body: { verdict: "refuse", category: "spam", message: "Over this account's new-recipient cap:\n25 a day,\tresets at 00:00 UTC." } } : { status: 200, body: { verdict: "allow" } }) });
  const quota = { tools: ["mcp:fake/note"], most: 2, check: true, reason: "notes are checked" };
  const runId = await started(api, "checked", [note("ok1"), note("bad"), add(1, 2), note("ok2")], [quota], { labels: { job: "job-7" } });
  const { view, saw } = await settled(api, runId);
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.deepEqual(notes, ["ok1", "ok2"], "the refused note never sent; its slot freed, so the third note is the second of two");
  assert.equal(saw[1], quotas.checkRefusedText("mcp:fake/note", quota, "Over this account's new-recipient cap: 25 a day, resets at 00:00 UTC."));
  assert.match(saw[1], /It was not run: nothing was sent and nothing was charged\./);
  assert.equal(saw[2], "3", "the read-only add no quota covers ran");
  assert.equal(view.tool_quotas[0].used, 2);
  assert.equal(view.tool_quotas[0].check, true, "the run read serves the quota as given");
  const asked = hook.got.map((one) => one.sent);
  assert.deepEqual(asked.map((one) => one.arguments), [{ text: "ok1" }, { text: "bad" }, { text: "ok2" }], "only the covered calls were put to the host, the add never");
  for (const one of hook.got) {
    assert.equal(verify(secret, one.headers, one.body, Date.now()), undefined, "signed with the hook's secret");
    assert.equal(one.headers["webhook-id"], one.sent.event_id);
    assert.deepEqual({ ...one.sent, event_id: undefined, arguments: undefined }, { kind: "tool_check", agent_id: "checked", run_id: runId, labels: { job: "job-7" }, tool: "mcp:fake/note", event_id: undefined, arguments: undefined });
  }
});

test("check: a host that answers anything else (an outage) leaves the call unrun, refused as unchecked and to be retried, never counted", { timeout: 120_000 }, async (t) => {
  const { api, notes, hook } = await served(t, { host: () => ({ status: 503, body: { error: "moderation_unavailable" } }) });
  const quota = { tools: ["mcp:fake/note"], most: 5, check: true };
  const runId = await started(api, "outage", [note("one")], [quota]);
  const { view, saw } = await settled(api, runId);
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.deepEqual(notes, []);
  assert.equal(hook.got.length, 1);
  assert.equal(saw[0], quotas.checkUnjudgedText("mcp:fake/note", quota, "the host answered 503"));
  assert.match(saw[0], /could not be checked: the host answered 503\. It was not run: nothing was sent and nothing was charged\. It may be retried in a minute\./);
  assert.equal(view.tool_quotas[0].used, 0);
});

test("check with ask: a call parked for a person is not put to the host; approved, it is, and runs on the host's allow", { timeout: 150_000 }, async (t) => {
  const { server, api, notes, hook } = await served(t, { accounts: true, host: () => ({ status: 200, body: { verdict: "allow" } }) });
  const quota = { tools: ["mcp:fake/note"], ask: true, check: true, reason: "a person reads every note first" };
  const runId = await started(api, "asked-then-checked", [note("hi")], [quota]);
  const { view } = await settled(api, runId);
  assert.equal(view.status, "input_required", JSON.stringify(view.error));
  assert.equal(hook.got.length, 0, "the host hears nothing of a call waiting for a person");
  const { cookie, origin } = await clientOwnerSession(server);
  const answered = await call(server.port, { method: "POST", path: `/v2/runs/${runId}/approvals/${encodeURIComponent(view.pending.id)}`, headers: { ...json, cookie, origin }, body: { decision: "allow" } });
  assert.equal(answered.status, 204, JSON.stringify(answered.json));
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal((await api("GET", `/runs/${runId}`)).body.status, "completed");
  assert.equal(hook.got.length, 1, "approved, the call was put to the host once");
  assert.deepEqual(notes, ["hi"]);
});

test("a server with no launch hook refuses check at the start (422 under tool_quotas[i].check) and says tool_quota_check false; one with a hook says true", { timeout: 120_000 }, async (t) => {
  const bare = await serve(t, {});
  assert.equal((await bare.api("GET", "/capabilities")).body.features.tool_quota_check, false);
  assert.equal((await bare.api("POST", "/agents", agent("unhooked", { harness: "pi" }))).status, 201);
  const refused = await bare.api("POST", "/agents/unhooked/runs", { input: { content: "hi" }, tool_quotas: [{ tools: ["email_send"], most: 3 }, { tools: ["mcp:fake/note"], check: true }] });
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error.fields.map((field) => [field.field, field.reason]), [["tool_quotas[1].check", "not_allowed"]]);
  await bare.stop();
  const hooked = await serve(t, { launchHook: { url: "http://127.0.0.1:9/agentrun/firings", secret: mintSecret() } });
  assert.equal((await hooked.api("GET", "/capabilities")).body.features.tool_quota_check, true);
});

/** The gate as a claim builds it (adapterRunGate) over a real store, keeping `toolQuotas`, its host check `check`. */
async function gateOf(t, toolQuotas, check, { approvers = true } = {}) {
  const opened = await stores({ runners: 1 });
  await opened.server.settings.put("tool-settings", { web_fetch: { permission: "allow" } });
  if (!approvers) await opened.server.settings.put("approvers", { approvers: false });
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "tool-quota-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return adapterRunGate(opened.runners[0], { runId: "run-1" }, { kind: "agentic", body: { approvals: "ask" } }, root, undefined, { facts: undefined, quotas: toolQuotas, ...(check ? { check } : {}) });
}
const journal = ({ ran = [], ended = [] } = {}) => async () => ({ ran: new Set(ran), unnamed: 0, ended: new Set([...ran, ...ended]), args: new Map() });
const fetchCall = (callId, url = "https://example.com/") => ({ callId, tool: "web_fetch", args: { url } });
const refusal = (one) => (typeof one === "object" && "deny" in one ? one.deny : undefined);

test("the gate: checks of calls made at once are asked at once; a refused call frees its slot for the next; a call too large for the host is refused unchecked; a gate with no host refuses every checked call", async (t) => {
  const waiting = [];
  const listeners = new Set();
  const check = (tool, args) => new Promise((resolve) => {
    waiting.push({ tool, args, resolve });
    for (const heard of listeners) heard();
  });
  /** Resolves once `n` checks are out: the gate's store reads come first, so no count of event-loop turns bounds this. */
  const asked = (n) => new Promise((done) => {
    const heard = () => {
      if (waiting.length < n) return;
      listeners.delete(heard);
      done();
    };
    listeners.add(heard);
    heard();
  });
  const gate = await gateOf(t, [{ tools: ["web_fetch"], most: 2, check: true }], check);
  const empty = journal();
  const two = [gate(fetchCall("c1", "https://a.example/"), { ran: empty }), gate(fetchCall("c2", "https://b.example/"), { ran: empty })];
  // A gate that asked one check at a time would never have two out, however long it ran; the bound only ends that run.
  await Promise.race([asked(2), delay(60_000, undefined, { ref: false })]);
  assert.equal(waiting.length, 2, "both checks out at once, neither waiting on the other's answer");
  assert.deepEqual(waiting.map((one) => [one.tool, one.args.url]), [["web_fetch", "https://a.example/"], ["web_fetch", "https://b.example/"]]);
  waiting[0].resolve({ keep: true });
  waiting[1].resolve({ refused: true, message: "not that host" });
  const [first, second] = await Promise.all(two);
  assert.equal(first, "allow");
  assert.match(refusal(second) ?? "", /was refused by the check this run's tool quota on web_fetch puts every call to, which says: not that host\./);
  const third = gate(fetchCall("c3"), { ran: empty });
  const firstOut = await Promise.race([asked(3).then(() => "checked"), third.then((answer) => `answered ${JSON.stringify(answer)}`)]);
  assert.equal(firstOut, "checked", "the refused call's slot is free: the third is checked, not refused past most");
  waiting[2].resolve({ keep: true });
  assert.equal(await third, "allow");
  const fourth = await gate(fetchCall("c4"), { ran: empty });
  assert.match(refusal(fourth) ?? "", /past this run's tool quota of at most 2 calls of web_fetch: 2 have run/);
  assert.equal(waiting.length, 3, "a call past most is never put to the host");

  const unbounded = await gateOf(t, [{ tools: ["web_fetch"], check: true }], check);
  const large = await unbounded(fetchCall("c5", `https://example.com/${"x".repeat(quotas.MAX_CHECKED_ARGUMENT_BYTES ?? 262_144)}`), { ran: empty });
  assert.match(refusal(large) ?? "", /are more than the 262144 bytes a check takes\. It was not run/);
  assert.equal(waiting.length, 3, "a call too large is never put to the host");

  const hostless = await gateOf(t, [{ tools: ["web_fetch"], check: true }], undefined);
  assert.match(refusal(await hostless(fetchCall("c6"), { ran: empty })) ?? "", /could not be checked: this run's gate has no host to check calls with\./);
});
