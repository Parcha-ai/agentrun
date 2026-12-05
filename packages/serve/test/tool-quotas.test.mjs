// A run's tool quotas (RunCreate `tool_quotas`, toolquotas/1, tool-quotas.ts): an operator's limits on some of the run's
// tools, kept by its gate (runner/adapter-run-spec.ts adapterRunGate) at every call. A deny still refuses first; then a
// call past a covering quota's `most` is refused before it runs, never parked; then a quota's `ask` puts the call to a
// person, whatever its setting or the agent's approvals say, the card saying the quota's reason. A failed call frees its
// slot, a call run again is not counted twice, two calls at once for one last slot never both run, and a `writes` quota
// passes over a tool the run's pin marks read-only. The run read serves each quota with `used`. A workflow's node can
// neither count nor wait, so its call of a covered tool is refused. A script's computer op is counted by the tool its
// arguments hold it to, on the gate and in the run read alike. A call nested in a learned workflow that runs on the
// approved card over it keeps its slot, and a workflow served first has its calls on the run's record, counted there.
// pi on the faux model against the fake MCP server, in the server's process and in a run process of its own
// (childRuns); the gate alone through adapterRunGate on a real store. No key, no network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { putLearning } from "./learn-support.mjs";
import { promoteChecked } from "./learned-workflow-seed-support.mjs";
import { agent, call, clientOwnerSession, follow, serve, whenFree, withEnv } from "./support.mjs";
import { stores } from "./runner-support.mjs";
import { storeOn, T0 } from "./store-helpers.mjs";

const { adapterRunGate } = await import("../dist/runner/adapter-run-spec.js");
const { KINDS, toolCalls } = await import("../dist/runner/journal-kinds.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { LEARNED_WORKFLOW_TOOL } = await import("../dist/learned-workflow.js");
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
 *  read-only, `note` a write, `flaky` a write whose first call fails, `slow_note` a write that answers after 1.5 s.
 *  `accounts`: whether a person can approve. `childRuns`: each run in a process of its own (support.mjs serve). */
async function served(t, { accounts, childRuns }) {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { faux: FAUX_CALLS, accounts, openSetup: accounts, ...(childRuns ? { childRuns } : {}) });
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  const text = { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false };
  fake.tools.note = { description: "Write a note.", input: text, annotations: { readOnlyHint: false, destructiveHint: false }, run: ({ text: said }) => ({ content: [{ type: "text", text: `noted ${said}` }] }) };
  let flakes = 0;
  fake.tools.flaky = { description: "Write a note; the first call fails.", input: text, annotations: { readOnlyHint: false }, run: ({ text: said }) => (++flakes === 1 ? { content: [{ type: "text", text: "flaky failed" }], isError: true } : { content: [{ type: "text", text: `flaky ${said}` }] }) };
  fake.tools.slow_note = { description: "Write a note after a wait.", input: text, annotations: { readOnlyHint: false, destructiveHint: false }, run: async ({ text: said }) => (await new Promise((resolve) => setTimeout(resolve, 1_500)), { content: [{ type: "text", text: `noted ${said}` }] }) };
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
async function gateOf(t, settings, toolQuotas, { approvers = true, shell } = {}) {
  const opened = await stores({ runners: 1 });
  await opened.server.settings.put("tool-settings", settings);
  if (!approvers) await opened.server.settings.put("approvers", { approvers: false });
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "tool-quotas-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return adapterRunGate(opened.runners[0], { runId: "run-1" }, { kind: "agentic", body: { approvals: "ask" } }, root, shell, { facts: undefined, quotas: toolQuotas });
}
/** A journal read (SpecGate's `ran`) that shows `ran` run to a good end and `ended` ended. */
const journal = ({ ran = [], ended = [] } = {}) => async () => ({ ran: new Set(ran), unnamed: 0, ended: new Set([...ran, ...ended]), args: new Map() });
const fetchCall = (callId) => ({ callId, tool: "web_fetch", args: { url: "https://example.com/" } });
const refusal = (answer) => (typeof answer === "object" && "deny" in answer ? answer.deny : undefined);

test("the gate: with one slot left, two calls at once never both run; a failed call frees its slot; a call run again is not counted against itself; a call no count reaches is refused", async (t) => {
  const gate = await gateOf(t, { web_fetch: { permission: "allow" } }, [{ tools: ["web_fetch"], most: 1 }]);
  const empty = journal();
  const both = await Promise.all([gate(fetchCall("c1"), { ran: empty }), gate(fetchCall("c2"), { ran: empty })]);
  // Either may take the slot (each one's store reads come first, in either order on Postgres), never both.
  assert.deepEqual(both.map((answer) => answer === "allow").sort(), [false, true], `one runs: ${JSON.stringify(both)}`);
  const won = both[0] === "allow" ? "c1" : "c2";
  assert.match(refusal(both.find((answer) => answer !== "allow")) ?? "", /past this run's tool quota of at most 1 call of web_fetch: 1 has run/);
  // The one that ran failed (ended, not run): its slot is free again.
  assert.equal(await gate(fetchCall("c3"), { ran: journal({ ended: [won] }) }), "allow");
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

// A script's computer op (computer_op) is held to the tool its op runs as (tool-gate.ts heldAs): shell.run to bash, a
// file's write to write. The gate counts it there when it lets it through, so the journal's record of it must be read
// with its arguments: by its name alone it is no call of bash's, and one that ran would never be counted, nor one that
// failed free its slot. Each record keeps a call's arguments its own way: a CLI's on its start, pi's on its model's call.
const SHELL = { op: "shell.run", args: { command: "id" } };
const WRITE = { op: "files.write", args: { path: "notes.txt", content: "x" } };
const READ = { op: "files.read", args: { path: "notes.txt" } };
const RECORDS = {
  cli: (callId, args, failed = false) => [
    { kind: KINDS.callStart, data: { callId, tool: "computer_op", input: args, at: T0 } },
    { kind: KINDS.callEnd, data: { callId, status: failed ? "failed" : "done", output: failed ? "it failed" : "ok", at: T0 } },
  ],
  pi: (callId, args, failed = false) => [
    { kind: "pi.assistant", model: [{ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: callId, name: "computer_op", arguments: args }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } }, timestamp: T0 }] },
    { kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: callId, toolName: "computer_op", content: [{ type: "text", text: failed ? "it failed" : "ok" }], isError: failed, timestamp: T0 }] },
  ],
};
/** A journal read over `entries`, as the loop reads its journal (adapter-loop.ts ranOf). */
const readOf = (entries) => async (tool) => toolCalls(entries, tool);
const op = (callId, args) => ({ callId, tool: "computer_op", args });

for (const [record, ran] of Object.entries(RECORDS)) {
  test(`the gate, on ${record}'s record: a script's shell op that ran takes bash's slot, and one that failed frees it`, async (t) => {
    const quota = { tools: ["bash"], most: 1 };
    const spent = await gateOf(t, {}, [quota], { shell: "none" });
    assert.match(refusal(await spent(op("c2", SHELL), { ran: readOf(ran("c1", SHELL)) })) ?? "", /past this run's tool quota of at most 1 call of bash: 1 has run/);
    const freed = await gateOf(t, {}, [quota], { shell: "none" });
    assert.equal(await freed(op("c2", SHELL), { ran: readOf(ran("c1", SHELL, true)) }), "allow", "the failed op left the slot free");
    // c2, let through and held, failed too: its result on the record frees its slot for c3.
    assert.equal(await freed(op("c3", SHELL), { ran: readOf([...ran("c1", SHELL, true), ...ran("c2", SHELL, true)]) }), "allow", "c2's slot freed by its failed result");
  });
}

test("the run read's used counts a script's computer ops by the tool each is held to, on a CLI's record and on pi's: a read is no write", async (t) => {
  const { store } = await storeOn(t);
  const toolQuotas = [{ tools: ["bash"], most: 5 }, { tools: ["write"], most: 5 }];
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "hi" }, title: "Ops", place: { mode: "runner" }, tool_quotas: toolQuotas } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const records = [...RECORDS.cli("c1", SHELL), ...RECORDS.cli("c2", WRITE), ...RECORDS.cli("c3", READ), ...RECORDS.pi("p1", SHELL), ...RECORDS.pi("p2", WRITE, true)];
  const values = [];
  for (const one of records) values.push({ id: await journal.mintId(), conversationId: 1, ...one });
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, ...values.map((value) => ({ type: "entry", value }))], BACKGROUND_CONTEXT);
  const view = await viewOverStore(store, "run-1", { origin: "https://run.test", serverSecrets: () => [] });
  assert.deepEqual(view.tool_quotas.map(({ tools, used }) => [tools[0], used]), [["bash", 2], ["write", 1]], "two shell ops ran; one write ran and one failed; the read is neither");
});

/** A learned workflow of one map node: a call of `tool` for each of the input's `items`, both at once. */
const bothAtOnce = (tool) => ({
  v: 2, name: "both-at-once",
  schemas: { In: { type: "object", properties: { items: { type: "array", items: { type: "string" } } }, required: ["items"] }, Any: {} },
  input: { schemaId: "In" }, output: { schemaId: "Any", path: "notes" },
  root: { node: "map", label: "each", itemsPath: "items", as: "notes", maxConcurrency: 2, body: { node: "call", label: "note", via: "tool", tool, args: { text: "{item}" }, out: "Any", as: "note", deadline_s: 60 } },
});
/** One call node on the fake server's `add`, its sum the output: fits an input with numbers `a` and `b`. */
const ADD_FLOW = {
  v: 2, name: "add-two",
  schemas: { In: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] }, Out: { type: "number" } },
  input: { schemaId: "In" }, output: { schemaId: "Out", path: "result" },
  root: { node: "call", label: "mcp", via: "tool", tool: "mcp:fake/add", args: { a: "{a}", b: "{b}" }, out: "Out", as: "result", deadline_s: 60 },
};
/** Agent `id`, learning, granted `tools`, with `flows` learned and promoted. */
async function learner(server, id, tools, flows) {
  const made = await whenFree(() => server.api("POST", "/agents", agent(id, { harness: "pi", learning: true, tools })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  await putLearning(server.store, id, Object.fromEntries(flows.flatMap((flow) => [[`workflows/${flow.name}/workflow.json`, JSON.stringify(flow)], [`workflows/${flow.name}/README.md`, `---\nname: ${flow.name}\ndescription: Runs ${flow.name}\n---\n`]])));
  await promoteChecked(server.store, id, flows.map((workflow) => ({ name: workflow.name, workflow })));
}

for (const [where, childRuns] of [["in the server's process", undefined], ["in a run process of its own", {}]]) {
  test(`${where}: calls nested in a learned workflow that run on its approved card keep their slots: two at once for one last slot never both run`, { timeout: 180_000 }, async (t) => {
    const { server, api, fake } = await served(t, { accounts: true, childRuns });
    // The tool asks, so the learned_workflow call's card names it and the person's allow of that card runs each nested call.
    assert.equal((await api("PUT", "/settings/tools", { "mcp:fake/*": { permission: "allow" }, "mcp:fake/slow_note": { permission: "ask" }, [LEARNED_WORKFLOW_TOOL]: { permission: "allow" } })).status, 200);
    await learner(server, "both", ["mcp:fake/slow_note"], [bothAtOnce("mcp:fake/slow_note")]);
    const quota = { tools: ["mcp:fake/slow_note"], most: 1 };
    const run = await whenFree(() => api("POST", "/agents/both/runs", { input: { content: listed([[LEARNED_WORKFLOW_TOOL, { name: "both-at-once", input: { items: ["left", "right"] } }]]) }, tool_quotas: [quota] }));
    assert.equal(run.status, 202, JSON.stringify(run.body));
    const { view } = await settled(api, run.body.run_id);
    assert.equal(view.status, "input_required", `the learned_workflow call asks once, on its card: ${JSON.stringify(view.error)}`);
    assert.equal(view.pending?.tool, LEARNED_WORKFLOW_TOOL, JSON.stringify(view.pending));
    const { cookie, origin } = await clientOwnerSession(server);
    const answered = await call(server.port, { method: "POST", path: `/v2/runs/${run.body.run_id}/approvals/${encodeURIComponent(view.pending.id)}`, headers: { ...json, cookie, origin }, body: { decision: "allow" } });
    assert.equal(answered.status, 204, JSON.stringify(answered.json));
    await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 90_000 });
    const done = (await api("GET", `/runs/${run.body.run_id}`)).body;
    // One item's call took the last slot; the other was refused at the gate, which fails the workflow and may cut the
    // first before it is sent. Never both sent.
    assert.match(done.result?.final_answer ?? "", /past this run's tool quota of at most 1 call of mcp:fake\/slow_note: 1 has run/, JSON.stringify(done.result));
    assert.ok(sent(fake, "slow_note") <= 1, `never both sent: ${sent(fake, "slow_note")}`);
    assert.ok((done.tool_quotas?.[0]?.used ?? 0) <= 1, JSON.stringify(done.tool_quotas));
  });

  test(`${where}: a learned workflow served first has its MCP calls on the run's record: the run read counts them`, { timeout: 150_000 }, async (t) => {
    const { server, api, fake } = await served(t, { accounts: false, childRuns });
    await learner(server, "adder", ["mcp:fake/add"], [ADD_FLOW]);
    const quota = { tools: ["mcp:fake/add"], most: 3 };
    const run = await whenFree(() => api("POST", "/agents/adder/runs", { input: { content: "Add two and three", a: 2, b: 3 }, tool_quotas: [quota] }));
    assert.equal(run.status, 202, JSON.stringify(run.body));
    await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 90_000 });
    // A served run its id draws for an audit has a shadow, started at its end: followed to its end when there is one.
    const { shadowRunId } = await import("../dist/learn/audit.js");
    if ((await api("GET", `/runs/${shadowRunId(run.body.run_id)}`)).status === 200) await follow(api, shadowRunId(run.body.run_id), ["completed", "failed"], { deadlineMs: 90_000 });
    const view = (await api("GET", `/runs/${run.body.run_id}`)).body;
    assert.equal(view.status, "completed", JSON.stringify(view.error));
    assert.equal(String(view.result?.final_answer).trim(), "5", "the workflow answered alone");
    assert.equal(sent(fake, "add"), 1);
    assert.equal(view.tool_quotas?.[0]?.used, 1, `the served call is counted: ${JSON.stringify(view.tool_quotas)}`);
  });
}
