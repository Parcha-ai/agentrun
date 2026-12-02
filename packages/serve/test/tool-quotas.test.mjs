// A run's tool quotas (RunCreate `tool_quotas`, toolquotas/1, tool-quotas.ts): an operator's limits on some of the run's
// tools, kept by its gate (runner/adapter-run-spec.ts adapterRunGate) at every call. A deny still refuses first; then a
// call past a covering quota's `most` is refused before it runs, never parked; then a quota's `ask` puts the call to a
// person, whatever its setting or the agent's approvals say, the card saying the quota's reason. A failed call frees its
// slot, a call run again is not counted twice, two calls at once for one last slot never both run, and a `writes` quota
// passes over a tool the run's pin marks read-only. The run read serves each quota with `used`. A workflow's node can
// neither count nor wait, so its call of a covered tool is refused. pi on the faux model against the fake MCP server;
// the gate alone through adapterRunGate on a real store. No key, no network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { agent, call, clientOwnerSession, follow, serve, whenFree, withEnv } from "./support.mjs";
import { stores } from "./runner-support.mjs";

const { adapterRunGate } = await import("../dist/runner/adapter-run-spec.js");
const { noApproverText } = await import("../dist/tool-gate.js");
const { deniedText } = await import("../dist/refusal-words.js");
// Undefined before toolquotas/1: each test that reads one fails on what it finds missing.
const quotas = await import("../dist/tool-quotas.js").catch(() => ({}));

// The faux model that makes the calls a run's input lists (`Email calls: [[tool, args], ...]`, one after another) and
// then says every answer it was handed back (`Saw: [...]`).
const FAUX_CALLS = new URL("./fixtures/faux-email.mjs", import.meta.url).pathname;
const TOKEN = `not-a-secret-${"tool-quotas-mcp-0001"}`;
const json = { "content-type": "application/json" };
const sent = (fake, tool) => fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === tool).length;
const listed = (calls) => `Email calls: ${JSON.stringify(calls)}`;
const note = (text) => ["mcp__fake__note", { text }];
const add = (a, b) => ["mcp__fake__add", { a, b }];

/** A server on the faux calls model with the fake MCP server saved as `fake` and every one of its tools allowed: `add`
 *  read-only, `note` a write, `flaky` a write whose first call fails. `accounts`: whether a person can approve. */
async function served(t, { accounts }) {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { faux: FAUX_CALLS, accounts, openSetup: accounts });
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  const text = { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false };
  fake.tools.note = { description: "Write a note.", input: text, annotations: { readOnlyHint: false, destructiveHint: false }, run: ({ text: said }) => ({ content: [{ type: "text", text: `noted ${said}` }] }) };
  let flakes = 0;
  fake.tools.flaky = { description: "Write a note; the first call fails.", input: text, annotations: { readOnlyHint: false }, run: ({ text: said }) => (++flakes === 1 ? { content: [{ type: "text", text: "flaky failed" }], isError: true } : { content: [{ type: "text", text: `flaky ${said}` }] }) };
  const saved = await server.api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal((await server.api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "allow" } })).status, 200);
  return { server, api: server.api, fake };
}

/** Agent `id` granted `tools` (and `extra` of its definition), run on `calls` with `tool_quotas`: the run's id. */
async function started(api, id, tools, calls, toolQuotas, extra = {}) {
  const made = await whenFree(() => api("POST", "/agents", agent(id, { harness: "pi", tools, ...extra })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = await whenFree(() => api("POST", `/agents/${id}/runs`, { input: { content: listed(calls) }, tool_quotas: toolQuotas }));
  assert.equal(run.status, 202, JSON.stringify(run.body));
  return run.body.run_id;
}

/** The run once it waits on a person or has ended: its read, and (ended) what the model was handed for each call. */
async function settled(api, runId) {
  await follow(api, runId, ["input_required", "completed", "failed"], { deadlineMs: 60_000 });
  const view = (await api("GET", `/runs/${runId}`)).body;
  const answer = view.result?.final_answer ?? "";
  const saw = answer.startsWith("Saw: ") ? JSON.parse(answer.slice(5)) : undefined;
  return { view, saw };
}

test("most: N calls of a covered tool run, call N+1 is refused before it runs (never parked) in words naming the quota and its reason, and the run read serves the quota with used N", { timeout: 120_000 }, async (t) => {
  const { api, fake } = await served(t, { accounts: false });
  const quota = { tools: ["mcp:fake/note"], most: 2, reason: "two notes a run" };
  const runId = await started(api, "most-two", ["mcp:fake/note"], [note("1"), note("2"), note("3")], [quota]);
  const { view, saw } = await settled(api, runId);
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.equal(sent(fake, "note"), 2, "two notes sent, the third never");
  assert.deepEqual(saw.slice(0, 2), ["noted 1", "noted 2"]);
  assert.equal(saw[2], quotas.quotaSpentText("mcp:fake/note", quota, 2), "the refusal names the quota, its reason, that it was not run, and not to retry");
  assert.match(saw[2], /two notes a run/);
  assert.match(saw[2], /It was not run: nothing was sent and nothing was charged\. Don't retry it\./);
  assert.deepEqual(view.tool_quotas, [{ ...quota, used: 2 }], "the run read: the quota as given, with used");
});

test("a failed call frees its slot: with most 1, a call whose tool failed is not counted, the next runs, and the one after is refused", { timeout: 120_000 }, async (t) => {
  const { api, fake } = await served(t, { accounts: false });
  const quota = { tools: ["mcp:fake/flaky"], most: 1 };
  const flaky = (text) => ["mcp__fake__flaky", { text }];
  const runId = await started(api, "frees", ["mcp:fake/flaky"], [flaky("a"), flaky("b"), flaky("c")], [quota]);
  const { view, saw } = await settled(api, runId);
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.equal(sent(fake, "flaky"), 2, "the failed call and the one after it were sent; the third never");
  assert.match(saw[0], /flaky failed/);
  assert.equal(saw[1], "flaky b");
  assert.match(saw[2], /past this run's tool quota/);
  assert.equal(view.tool_quotas?.[0]?.used, 1, "used counts the one call that ran to a good end");
});

test("mcp:<server>/* with writes: a tool its pin marks read-only is neither counted nor asked about; a write is counted, and asked about", { timeout: 150_000 }, async (t) => {
  const { server, api, fake } = await served(t, { accounts: true });
  const counted = { tools: ["mcp:fake/*"], writes: true, most: 1 };
  const runId = await started(api, "writes-most", ["mcp:fake/add", "mcp:fake/note"], [add(1, 2), add(3, 4), note("x"), note("y")], [counted]);
  const { view, saw } = await settled(api, runId);
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.equal(sent(fake, "add"), 2, "both reads ran, uncounted");
  assert.equal(sent(fake, "note"), 1, "one write ran, the second refused");
  assert.deepEqual(saw.slice(0, 3), ["3", "7", "noted x"]);
  assert.match(saw[3], /past this run's tool quota/);
  assert.equal(view.tool_quotas?.[0]?.used, 1);

  const asking = { tools: ["mcp:fake/*"], writes: true, ask: true, reason: "a person checks every write" };
  const askId = await started(api, "writes-ask", ["mcp:fake/add", "mcp:fake/note"], [add(5, 6), note("z")], [asking]);
  const { view: waiting } = await settled(api, askId);
  assert.equal(waiting.status, "input_required", "the write waits for a person");
  assert.equal(sent(fake, "add"), 3, "the read ran unasked");
  assert.equal(waiting.pending?.kind, "approval", JSON.stringify(waiting.pending));
  assert.equal(waiting.pending.tool, "mcp:fake/note");
  assert.equal(waiting.pending.asks_because, asking.reason);
  assert.equal(sent(fake, "note"), 1, "the asked write is not sent");
  void server;
});

test("ask: with approvers, a covered call parks even on an agent with approvals never and its tool allowed, its card saying the quota's reason; approved, it runs once", { timeout: 150_000 }, async (t) => {
  const { server, api, fake } = await served(t, { accounts: true });
  const quota = { tools: ["mcp:fake/note"], ask: true, reason: "a person reads every note first" };
  const runId = await started(api, "asks", ["mcp:fake/note"], [note("hi")], [quota], { approvals: "never" });
  const { view } = await settled(api, runId);
  assert.equal(view.status, "input_required", `parked on the quota's ask: ${JSON.stringify(view.error)}`);
  assert.equal(view.approvals, "never");
  assert.equal(view.pending?.kind, "approval", JSON.stringify(view.pending));
  assert.equal(view.pending.tool, "mcp:fake/note");
  assert.equal(view.pending.asks_because, quota.reason, "the card carries the quota's reason");
  assert.equal(sent(fake, "note"), 0, "nothing sent while it waits");
  const { cookie, origin } = await clientOwnerSession(server);
  const answered = await call(server.port, { method: "POST", path: `/v2/runs/${runId}/approvals/${encodeURIComponent(view.pending.id)}`, headers: { ...json, cookie, origin }, body: { decision: "allow" } });
  assert.equal(answered.status, 204, JSON.stringify(answered.json));
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
  const done = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(done.status, "completed", JSON.stringify(done.error));
  assert.equal(sent(fake, "note"), 1, "approved, it ran once");
  assert.equal(done.tool_quotas?.[0]?.used, 1);
});

test("ask: where no one can approve (accounts off), a covered call is refused at once in the no-approver words with the quota's reason, never parked, nothing sent", { timeout: 120_000 }, async (t) => {
  const { api, fake } = await served(t, { accounts: false });
  const quota = { tools: ["mcp:fake/note"], ask: true, reason: "a person reads every note first" };
  const runId = await started(api, "no-approver", ["mcp:fake/note"], [note("hi")], [quota], { approvals: "never" });
  const { view, saw } = await settled(api, runId);
  assert.equal(view.status, "completed", "refused at once, never parked");
  assert.deepEqual(saw, [noApproverText("mcp:fake/note", "no", quota.reason)]);
  assert.equal(sent(fake, "note"), 0);
});

test("a deny setting still beats a quota: the call is refused in the deny's words, never parked or counted", { timeout: 120_000 }, async (t) => {
  const { api, fake } = await served(t, { accounts: true });
  assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "allow" }, "mcp:fake/note": { permission: "deny" } })).status, 200);
  const runId = await started(api, "denied", ["mcp:fake/note"], [note("hi")], [{ tools: ["mcp:fake/note"], most: 5, ask: true, reason: "checked" }]);
  const { view, saw } = await settled(api, runId);
  assert.equal(view.status, "completed", "refused, never parked on the quota's ask");
  assert.equal(saw?.[0], deniedText("mcp:fake/note", undefined, "server"));
  assert.equal(sent(fake, "note"), 0);
  assert.deepEqual(view.tool_quotas?.map((quota) => quota.used), [0]);
});

test("validation: tool_quotas is a list of at most 16 quotas, each naming 1 to 64 distinct settings keys and giving most (0 to 100000), ask: true, or both; a reason is 1 to 300 characters with no control character; each issue names tool_quotas[i].<field> (422 input_invalid); capabilities and the document say the server takes it", { timeout: 60_000 }, async (t) => {
  const { api } = await serve(t);
  assert.equal((await whenFree(() => api("POST", "/agents", agent("checked", { tools: ["web_fetch"] })))).status, 201);
  const refused = async (toolQuotas) => {
    const sent = await api("POST", "/agents/checked/runs", { input: { content: "hi" }, tool_quotas: toolQuotas });
    assert.equal(sent.status, 422, JSON.stringify([toolQuotas, sent.body]));
    assert.equal(sent.body.error.code, "input_invalid");
    return sent.body.error.fields.map((field) => [field.field, field.reason]);
  };
  assert.deepEqual(await refused({ tools: ["web_fetch"], most: 1 }), [["tool_quotas", "wrong_type"]]);
  assert.deepEqual(await refused(Array.from({ length: 17 }, () => ({ tools: ["web_fetch"], most: 1 }))), [["tool_quotas", "too_many"]]);
  assert.deepEqual(await refused(["web_fetch"]), [["tool_quotas[0]", "wrong_type"]]);
  assert.deepEqual(await refused([{ most: 1 }]), [["tool_quotas[0].tools", "missing"]]);
  assert.deepEqual(await refused([{ tools: [], most: 1 }]), [["tool_quotas[0].tools", "too_few"]]);
  assert.deepEqual(await refused([{ tools: Array.from({ length: 65 }, (_, i) => `mcp:s${i}/*`), most: 1 }]), [["tool_quotas[0].tools", "too_many"]]);
  assert.deepEqual(await refused([{ tools: ["web_fetch", "Not A Key"], most: 1 }]), [["tool_quotas[0].tools[1]", "bad_format"]]);
  assert.deepEqual(await refused([{ tools: ["web_fetch", "web_fetch"], most: 1 }]), [["tool_quotas[0].tools[1]", "duplicate"]]);
  assert.deepEqual(await refused([{ tools: ["web_fetch"] }]), [["tool_quotas[0].most", "missing"]]);
  assert.deepEqual(await refused([{ tools: ["web_fetch"], ask: false }]), [["tool_quotas[0].most", "missing"]]);
  assert.deepEqual(await refused([{ tools: ["web_fetch"], most: -1 }]), [["tool_quotas[0].most", "invalid"]]);
  assert.deepEqual(await refused([{ tools: ["web_fetch"], most: 1.5 }]), [["tool_quotas[0].most", "invalid"]]);
  assert.deepEqual(await refused([{ tools: ["web_fetch"], most: 100_001 }]), [["tool_quotas[0].most", "invalid"]]);
  assert.deepEqual(await refused([{ tools: ["web_fetch"], most: "3" }]), [["tool_quotas[0].most", "wrong_type"]]);
  assert.deepEqual(await refused([{ tools: ["web_fetch"], ask: "yes" }]), [["tool_quotas[0].ask", "wrong_type"], ["tool_quotas[0].most", "missing"]]);
  assert.deepEqual(await refused([{ tools: ["web_fetch"], most: 1, writes: 1 }]), [["tool_quotas[0].writes", "wrong_type"]]);
  assert.deepEqual(await refused([{ tools: ["web_fetch"], most: 1, reason: "" }]), [["tool_quotas[0].reason", "too_short"]]);
  assert.deepEqual(await refused([{ tools: ["web_fetch"], most: 1, reason: "x".repeat(301) }]), [["tool_quotas[0].reason", "too_long"]]);
  assert.deepEqual(await refused([{ tools: ["web_fetch"], most: 1, reason: "two\nlines" }]), [["tool_quotas[0].reason", "bad_format"]]);
  assert.deepEqual(await refused([{ tools: ["web_fetch"], most: 1 }, { tools: ["web_fetch"], most: 1, per: "day" }]), [["tool_quotas[1].per", "not_allowed"]]);
  // At the edges: taken, and kept on the run as given.
  const edge = [{ tools: Array.from({ length: 64 }, (_, i) => `mcp:s${i}/*`), most: 100_000, reason: "é".repeat(300) }, { tools: ["web_fetch"], most: 0 }, { tools: ["mcp:fake/*"], ask: true, writes: true }];
  const taken = await api("POST", "/agents/checked/runs", { input: { content: "hi" }, tool_quotas: edge });
  assert.equal(taken.status, 202, JSON.stringify(taken.body));
  const read = (await api("GET", `/runs/${taken.body.run_id}`)).body;
  assert.deepEqual(read.tool_quotas?.map(({ used: _used, ...quota }) => quota), edge);
  assert.equal((await api("GET", "/capabilities")).body.features?.tool_quotas, true, "capabilities say it");
  const doc = (await api("GET", "/openapi.json")).body;
  const create = doc.components.schemas.RunCreate.properties.tool_quotas;
  assert.equal(create?.["x-agentrun-serve"], "toolquotas/1");
  assert.equal(create.items.properties.most.maximum, 100_000);
  assert.ok(doc.components.schemas.RunCreateInline.properties.tool_quotas, "POST /runs takes it too");
  assert.deepEqual(doc.components.schemas.Run.properties.tool_quotas?.items?.required, ["tools", "used"]);
});

/** The gate as a claim builds it (adapterRunGate), over a real store whose server settings are `settings`, keeping
 *  `toolQuotas`. */
async function gateOf(t, settings, toolQuotas, { approvers = true } = {}) {
  const opened = await stores({ runners: 1 });
  await opened.server.settings.put("tool-settings", settings);
  if (!approvers) await opened.server.settings.put("approvers", { approvers: false });
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "tool-quotas-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return adapterRunGate(opened.runners[0], { runId: "run-1" }, { kind: "agentic", body: { approvals: "ask" } }, root, undefined, { facts: undefined, quotas: toolQuotas });
}
/** A journal read (SpecGate's `ran`) that shows `ran` run to a good end and `ended` ended. */
const journal = ({ ran = [], ended = [] } = {}) => async () => ({ ran: new Set(ran), unnamed: 0, ended: new Set([...ran, ...ended]), args: new Map() });
const fetchCall = (callId) => ({ callId, tool: "web_fetch", args: { url: "https://example.com/" } });
const refusal = (answer) => (typeof answer === "object" && "deny" in answer ? answer.deny : undefined);

test("the gate: with one slot left, two calls at once never both run; a failed call frees its slot; a call run again is not counted against itself; a call no count reaches is refused", async (t) => {
  const gate = await gateOf(t, { web_fetch: { permission: "allow" } }, [{ tools: ["web_fetch"], most: 1 }]);
  const empty = journal();
  const both = await Promise.all([gate(fetchCall("c1"), { ran: empty }), gate(fetchCall("c2"), { ran: empty })]);
  assert.deepEqual(both.map((answer) => answer === "allow"), [true, false], `one runs: ${JSON.stringify(both)}`);
  assert.match(refusal(both[1]) ?? "", /past this run's tool quota of at most 1 call of web_fetch: 1 has run/);
  // c1 failed (ended, not run): its slot is free again.
  assert.equal(await gate(fetchCall("c3"), { ran: journal({ ended: ["c1"] }) }), "allow");
  // c3 ran: the quota is spent, but c3 asked again (a rerun after a crash) is not counted against itself.
  assert.ok(refusal(await gate(fetchCall("c4"), { ran: journal({ ran: ["c3"] }) })));
  assert.equal(await gate(fetchCall("c3"), { ran: journal({ ran: ["c3"] }), replayed: true }), "allow");
  // A replay refused says whether it took effect is not known.
  assert.match(refusal(await gate(fetchCall("c5"), { ran: journal({ ran: ["c3"] }), replayed: true })) ?? "", /whether it took effect is not known/);
  // No journal read to count by: refused, never let through uncounted.
  assert.match(refusal(await gate(fetchCall("c6"))) ?? "", /could not be counted/);
});

test("the gate: a deny setting beats a quota, in the deny's words; most 0 refuses every call", async (t) => {
  const denied = await gateOf(t, { web_fetch: { permission: "deny" } }, [{ tools: ["web_fetch"], most: 0, ask: true }]);
  assert.equal(refusal(await denied(fetchCall("d1"), { ran: journal() })), deniedText("web_fetch", undefined, "server"));
  const none = await gateOf(t, { web_fetch: { permission: "allow" } }, [{ tools: ["web_fetch"], most: 0 }]);
  assert.match(refusal(await none(fetchCall("n1"), { ran: journal() })) ?? "", /at most 0 calls of web_fetch/);
  // A tool no quota names is untouched.
  assert.equal(await none({ callId: "s1", tool: "web_search", args: { query: "x" } }, { ran: journal() }), "allow");
});

test("the gate, where no one can approve: a call an asking quota covers is refused in the quota's words, its tool's ask setting included, and past most in the most's words; an ask setting no quota covers keeps the setting's words", async (t) => {
  const quota = { tools: ["web_fetch"], most: 1, ask: true, reason: "a person reads every fetch first" };
  const gate = await gateOf(t, { web_fetch: { permission: "ask" }, web_search: { permission: "ask" } }, [quota], { approvers: false });
  assert.equal(refusal(await gate(fetchCall("a1"), { ran: journal() })), noApproverText("web_fetch", "no", quota.reason));
  assert.match(refusal(await gate(fetchCall("a2"), { ran: journal({ ran: ["a0"] }) })) ?? "", /past this run's tool quota of at most 1 call of web_fetch \(a person reads every fetch first\): 1 has run/);
  assert.equal(refusal(await gate({ callId: "s1", tool: "web_search", args: { query: "x" } }, { ran: journal() })), noApproverText("web_search", "no"));
});

/** A workflow of one `llm` call node whose output takes anything: only the call's own refusal fails it. */
const oneLlmCall = {
  v: 2, name: "one-call",
  schemas: { In: { type: "object", additionalProperties: true }, Any: {} },
  input: { schemaId: "In" },
  output: { schemaId: "Any", path: "c0" },
  root: { node: "call", label: "call-0", via: "tool", tool: "llm", args: { prompt: "QUOTA-CALL: say ok." }, out: "Any", as: "c0", deadline_s: 120 },
};

test("a workflow run's call node of a tool a quota covers is refused at the call in the quota's words, nothing sent: a node neither counts nor waits", { timeout: 60_000 }, async (t) => {
  const { openSqliteStore } = await import("../dist/store/index.js");
  const { startRunner } = await import("../dist/runner/runner.js");
  const { createWorkflowLoop } = await import("../dist/runner/workflow-loop.js");
  const { workflowSpecOf } = await import("../dist/runner/workflow-spec.js");
  const { anthropicPolicy } = await import("@parcha/agentrun-harness-claude");
  const { existsSync, readFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "tool-quotas-workflow-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  const quota = { tools: ["llm"], most: 5, reason: "five model calls a run" };
  await server.agents.create({ id: "agent-1", name: "Calls" }, { id: "rev-1", kind: "workflow", body: { workflow: oneLlmCall, tools: ["llm"], toolSettings: { llm: { permission: "allow" } } } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: {}, title: "t", place: { mode: "runner" }, max_cost_usd: 100, tool_quotas: [quota] } });
  let requests = 0;
  const model = Object.freeze({ id: "faux-priced", api: "anthropic-messages", price: { input: 0, output: 100, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 16_384 });
  const providerOf = () => ({
    modelId: model.id, api: model.api, origin: "https://faux.invalid", credential: () => `not-a-secret-${"q"}`,
    policy: anthropicPolicy({ model: model.id, tools: [] }), price: () => 0, capModel: model,
    fetch: async () => { requests += 1; throw new Error("no model request is sent in this test"); },
  });
  runner = startRunner({ store, createLoop: createWorkflowLoop(workflowSpecOf({ store, providerOf })), name: "runner-a", leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 });
  const from = Date.now();
  let row;
  for (;;) {
    row = await server.runs.get("run-1");
    if (["ended", "failed", "stopped", "parked"].includes(row.state) && row.runner === null) break;
    if (Date.now() - from > 30_000) assert.fail(`the run never left running: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(row.state, "failed", JSON.stringify({ state: row.state, summary: row.summary }));
  const text = ["store.sqlite", "store.sqlite-wal"].map((name) => join(dir, name)).filter(existsSync).map((file) => readFileSync(file).toString("utf8")).join("\n");
  const words = quotas.quotaNodeText?.("llm", quota) ?? "the quota's words";
  assert.ok(text.includes(words), `the node fails in the quota's words: ${words}`);
  assert.equal(requests, 0, "nothing sent");
});
