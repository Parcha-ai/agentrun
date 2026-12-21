// A run its host never raises (RunCreate `raises: "never"`, raises/1, paid-calls.ts Ledger.raises): a paid tool call the
// run's cap refuses for room is answered to the agent in words that name no raise, and the run goes on without it, where a
// run that may be raised pauses there and parks at its next request (adapter-paid-pause.test.mjs). An owed step (time
// already used) and a refused model request park either way. The start takes the field only as "never", keeps it in its
// launch and serves it on the run read, and capabilities and the document say the server takes it. No key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cap, capRun, rootEntries } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { NO_WEB, agent, follow, serve, whenFree } from "./support.mjs";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { after } from "node:test";

const { paidRequest, paidStep, bookedIn } = await import("../dist/paid-calls.js");
const { parallelSearchFee } = await import("@parcha/agentrun-web/server");
const { timelineOf } = await import("../dist/timeline/index.js");
const { readLaunchBody, launchBody } = await import("../dist/run-launch.js");
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
after(closeOpenSessions);

/** The run's own model, free: its requests always fit, so only the paid call meets the cap. */
const FREE = { id: "claude-sonnet-5-5", api: "anthropic-messages", price: { input: 0, output: 0 }, outputCeiling: 8_192 };
const NO_RAISE = /this run's budget will not be raised: go on without /;
const FAUX_TOOLS = new URL("./fixtures/faux-tools-cost.mjs", import.meta.url).pathname;
const RUN_MODEL = "mcp:fal/run_model";

/** A run under a cap of `capUsd` (with `raises`, when given) whose one tool `pay` makes one paid web search, then says
 *  "done": the run's row, its pauses, what the tool was answered, how often Parallel was reached, and the rows. */
async function searchRun(t, capUsd, raises) {
  const answered = [];
  let reached = 0;
  const script = [{ call: "pay" }, { say: "done" }];
  const pay = {
    name: "pay",
    replaySafe: false,
    run: async () => {
      let text;
      try {
        text = `searched (${(await paidRequest(parallelSearchFee(10), async () => (reached++, { billed: true }))).kind})`;
      } catch (error) {
        text = String(error?.message ?? error);
      }
      answered.push(text);
      return text;
    },
  };
  const specOf = (sent) => async (claim, run) => piAdapterSpec({ script, tools: { pay }, hooks: quiet }, { fetch: scriptedOrigin(script, sent) })(claim, run);
  const runCap = { capUsd, park: (refusal) => cap.parkOf(refusal, capUsd), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf, ...(raises ? { raises } : {}) };
  const run = await capRun(t, { script, specOf, cap: runCap, runCap: { capUsd: () => capUsd, modelOf: () => FREE } });
  return { ...run, answered, reached: () => reached, budgets: await rootEntries(run.server, "agentrun.budget"), rows: timelineOf(await rootEntries(run.server), { settled: true }) };
}

test("raises never: a paid web search the cap has no room for is answered to the agent in words that name no raise, nothing is sent, and the run goes on to its end without a pause", async (t) => {
  const run = await searchRun(t, 0.0005, "never");
  assert.equal(run.answered.length, 1, JSON.stringify(run.answered));
  assert.match(run.answered[0], /^spend_cap_reached: Not sent: .+ could cost up to \$0\.001 \(/, `the call's own words: ${run.answered[0]}`);
  assert.match(run.answered[0], /more than this run has left for it\. Nothing was sent or charged, and this run's budget will not be raised: go on without /);
  assert.doesNotMatch(run.answered[0], /Raise the cap/, "no raise is named: none will come");
  assert.equal(run.reached(), 0, "the search was never sent");
  assert.deepEqual(run.budgets, [], "no pause");
  assert.equal(run.row.state, "ended", `the run went on to its end: ${JSON.stringify({ state: run.row.state, summary: run.row.summary })}`);
  assert.equal(run.sent.length, 2, "its model was asked again after the refused call, and answered");
});

test("without raises, the same refused search pauses the run in the cap's words, as before: parked at its next request with one pause naming a cap to raise to", async (t) => {
  const run = await searchRun(t, 0.0005);
  assert.match(run.answered[0] ?? "", /could cost up to \$0\.001 .*Raise the cap to at least \$0\.01 to continue\.$/, run.answered[0]);
  assert.doesNotMatch(run.answered[0] ?? "", NO_RAISE);
  assert.equal(run.row.state, "parked");
  assert.equal(run.budgets.length, 1, JSON.stringify(run.budgets));
  assert.equal(run.reached(), 0);
});

/** A booking whose admit refuses every step for room, as the kernel cap's refusal does: its words and figures. */
const refusing = (figures) => {
  const words = `spend_cap_reached: Not sent: this run has spent $0 of its $0.0005 cap, and the next step, ${figures.step.name}, could cost up to $${figures.step.holdUsd} (${figures.step.basis}). Raise the cap to at least $0.01 to continue.`;
  const booking = { admit: async () => { throw Object.assign(new Error(words), { code: "spend_cap_reached", forGood: false, spentUsd: 0, figures }); }, settle: async () => undefined };
  return { booking, words };
};
const STEP = { name: "fal fal-ai/flux/schnell", holdUsd: 0.003, basis: "this agent's price for one job" };

test("paidStep: under raises never, a step of the agent's own refused for room answers in the no-raise words and pauses nothing; an owed step pauses as ever; without raises the cap's words and a pause, byte for byte", async () => {
  const figures = { spentUsd: 0, heldUsd: 0, needsUsd: 0.003, leastCapUsd: 0.01, step: STEP, allowance: { provider: "fal", allowanceLeftUsd: null, poolLeftUsd: 0 } };
  const { booking, words } = refusing(figures);
  const fee = { name: STEP.name, holdUsd: STEP.holdUsd, basis: STEP.basis, by: "fal" };
  let paused = [];
  const pause = async (refusal) => void paused.push(refusal);
  const ran = () => assert.fail("a refused step never runs");
  const unraised = await paidStep(booking, "call-1", fee, ran, () => null, pause, "never");
  assert.equal(unraised.refused, "spend_cap_reached: Not sent: fal fal-ai/flux/schnell could cost up to $0.003 (this agent's price for one job), more than this run has left for it (fal has no allowance on this run, and the run's remaining budget has $0 left). Nothing was sent or charged, and this run's budget will not be raised: go on without fal fal-ai/flux/schnell.");
  assert.deepEqual(paused, [], "nothing paused");
  // An owed step (time already used) pauses whatever the run's raises: what it books was spent already.
  const owed = await paidStep(booking, "call-2", { ...fee, owed: true }, ran, () => null, pause, "never");
  assert.equal(owed.refused, words, "the cap's words, as they were");
  assert.equal(paused.length, 1, "and the run's pause");
  paused = [];
  const asBefore = await paidStep(booking, "call-3", fee, ran, () => null, pause);
  assert.equal(asBefore.refused, words, "without raises: the cap's words, byte for byte");
  assert.equal(paused.length, 1, "and a pause");
  assert.equal(paused[0].refuse, words);
});

test("paidStep: under raises never, a step of the agent's own refused for room is handed to the ledger's `refused` once, with its call, its provider and what its allowance lacked; an owed step and a run that may be raised hand it nothing", async () => {
  const cases = [
    [{ provider: "fal", allowanceLeftUsd: null, poolLeftUsd: 0 }, { call: "call-1", provider: "fal", allowance: "none" }],
    [{ provider: "fal", allowanceLeftUsd: 0.001, poolLeftUsd: 0 }, { call: "call-1", provider: "fal", allowance: "short" }],
    [{ provider: null, allowanceLeftUsd: null, poolLeftUsd: 0 }, { call: "call-1", provider: "fal", allowance: null }],
    [undefined, { call: "call-1", provider: "fal", allowance: null }],
  ];
  const fee = { name: STEP.name, holdUsd: STEP.holdUsd, basis: STEP.basis, by: "fal" };
  const ran = () => assert.fail("a refused step never runs");
  for (const [allowance, expected] of cases) {
    const figures = { spentUsd: 0, heldUsd: 0, needsUsd: 0.003, leastCapUsd: 0.01, step: STEP, ...(allowance ? { allowance } : {}) };
    const { booking } = refusing(figures);
    const told = [];
    const refused = async (note) => void told.push(note);
    const stepped = await bookedIn({ call: "call-1", paid: booking, pause: async () => {}, refused, raises: "never" }, () => paidStep(booking, "call-1", fee, ran, () => null));
    assert.match(stepped.refused, NO_RAISE);
    assert.deepEqual(told, [expected], JSON.stringify(allowance));
    told.length = 0;
    await bookedIn({ call: "call-2", paid: booking, pause: async () => {}, refused, raises: "never" }, () => paidStep(booking, "call-2", { ...fee, owed: true }, ran, () => null));
    await bookedIn({ call: "call-3", paid: booking, pause: async () => {}, refused }, () => paidStep(booking, "call-3", fee, ran, () => null));
    assert.deepEqual(told, [], "an owed step pauses, and a run that may be raised pauses: neither is a refused call it goes on without");
  }
});

test("a carried ledger keeps its `refused` across the run's channel, as it keeps its pause", async () => {
  const { carriedLedger, withinCarried } = await import("../dist/paid-calls.js");
  const told = [];
  const refused = async (note) => void told.push(note);
  const carried = await bookedIn({ call: "call-7", pause: async () => {}, refused, raises: "never" }, async () => carriedLedger());
  assert.equal(typeof carried.refused, "function", "carried with the call");
  const own = { over: (child) => child };
  const figures = { spentUsd: 0, heldUsd: 0, needsUsd: 0.003, leastCapUsd: 0.01, step: STEP, allowance: { provider: "fal", allowanceLeftUsd: null, poolLeftUsd: 0 } };
  const { booking } = refusing(figures);
  await withinCarried({ ...carried, paid: booking }, () => paidStep(booking, "call-7", { name: STEP.name, holdUsd: STEP.holdUsd, basis: STEP.basis, by: "fal" }, () => assert.fail("never runs"), () => null), own);
  assert.deepEqual(told, [{ call: "call-7", provider: "fal", allowance: "none" }], "the runner's side tells the run's own ledger");
});

test("a paid request in a call's ledger takes the ledger's raises: refused for room under raises never, PaidRefused says the no-raise words and the ledger's pause is never called", async () => {
  const figures = { spentUsd: 0, heldUsd: 0, needsUsd: 0.001, leastCapUsd: 0.01, step: { name: "web_search", holdUsd: 0.001, basis: "Parallel's price" } };
  const { booking } = refusing(figures);
  let paused = 0;
  const said = await bookedIn({ call: "call-9", paid: booking, pause: async () => void paused++, raises: "never" }, async () => {
    try {
      await paidRequest(parallelSearchFee(10), async () => assert.fail("never sent"));
      return "sent";
    } catch (error) {
      return String(error?.message ?? error);
    }
  });
  assert.match(said, NO_RAISE, said);
  assert.equal(paused, 0);
});

test("the launch keeps raises never and reads it back; any other value reads as none", () => {
  const base = { input: { content: "hi" }, title: "hi", place: { mode: "runner" } };
  assert.equal(readLaunchBody(launchBody({ ...base, raises: "never" })).raises, "never");
  assert.equal(readLaunchBody(launchBody(base)).raises, undefined);
  assert.equal(readLaunchBody({ ...launchBody(base), raises: "always" }).raises, undefined, "a hand-written value is not taken");
});

test("the start takes raises only as never (422 not_an_option otherwise), keeps it and serves it on the run read; capabilities and the document say the server takes it", { timeout: 60_000 }, async (t) => {
  const { api } = await serve(t);
  assert.equal((await whenFree(() => api("POST", "/agents", agent("raised")))).status, 201);
  for (const raises of ["always", true, null]) {
    const sent = await api("POST", "/agents/raised/runs", { input: { content: "hi" }, raises });
    assert.equal(sent.status, 422, JSON.stringify([raises, sent.body]));
    assert.deepEqual(sent.body.error.fields.map((field) => [field.field, field.reason]), [["raises", "not_an_option"]]);
  }
  const never = await api("POST", "/agents/raised/runs", { input: { content: "hi" }, raises: "never" });
  assert.equal(never.status, 202, JSON.stringify(never.body));
  assert.equal((await api("GET", `/runs/${never.body.run_id}`)).body.raises, "never");
  const plain = await api("POST", "/agents/raised/runs", { input: { content: "hi" } });
  assert.equal(plain.status, 202, JSON.stringify(plain.body));
  assert.equal("raises" in (await api("GET", `/runs/${plain.body.run_id}`)).body, false, "absent when the start gave none");
  assert.equal((await api("GET", "/capabilities")).body.budgets?.raises, true, "capabilities say it");
  const doc = (await api("GET", "/openapi.json")).body;
  assert.deepEqual(doc.components.schemas.RunCreate.properties.raises?.enum, ["never"]);
  assert.equal(doc.components.schemas.RunCreate.properties.raises?.["x-agentrun-serve"], "raises/1");
  assert.ok(doc.components.schemas.RunCreateInline.properties.raises, "POST /runs takes it too");
  assert.deepEqual(doc.components.schemas.Run.properties.raises?.enum, ["never"]);
  assert.equal(doc.components.schemas.Capabilities.properties.budgets.properties.raises?.type, "boolean");
});

/** The real server and runner, a faux model at $0.0012 a request, and a fake MCP server saved with the toolkit `fal`: a
 *  run under a $0.01 cap whose budgets give fal an allowance of $0.001 (the rest the pool's) asks for one flux/schnell
 *  job fal prices at $0.50 (1 megapixel at $0.50), which neither fal's allowance nor the pool has room for. `raises`, when
 *  given, is the start's. Its view, timeline rows, and how often fal's run_model was reached. */
async function falRun(t, raises) {
  const { api } = await serve(t, { faux: FAUX_TOOLS });
  const fake = await startFakeMcp({});
  t.after(() => fake.close());
  fake.tools.get_pricing = { description: "fal's price for an endpoint.", input: { type: "object", properties: { endpoint_id: { type: "string" } }, required: ["endpoint_id"], additionalProperties: false }, run: ({ endpoint_id }) => ({ content: [{ type: "text", text: JSON.stringify({ prices: [{ endpoint_id, unit_price: 0.5, unit: "megapixels", currency: "USD" }], next_cursor: null, has_more: false }) }] }) };
  fake.tools.run_model = { description: "Run a fal model.", input: { type: "object", properties: {} }, run: (args) => ({ content: [{ type: "text", text: JSON.stringify({ status: "completed", submission_replayed: false, endpoint_id: args.endpoint_id, request_id: "r1", result: { images: [{ url: "https://v3.fal.media/1.png", width: 1000, height: 1000 }] }, has_result: true }) }] }) };
  assert.equal((await api("PUT", "/settings/mcp-servers/fal", { url: fake.url, auth: { type: "none" }, toolkit: "fal" })).status, 200);
  const made = await api("POST", "/agents", agent("art", { tools: [RUN_MODEL], tool_settings: { ...NO_WEB, [RUN_MODEL]: { permission: "allow" } } }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const ask = { endpoint_id: "fal-ai/flux/schnell", input: { prompt: "a lighthouse", image_size: { width: 1000, height: 1000 }, num_images: 1 } };
  const limits = { time_usd: 0, other_usd: 0.009, allowances: [{ provider: "fal", usd: 0.001 }] };
  const run = await api("POST", "/agents/art/runs", { input: { content: `Call mcp__fal__run_model with ${JSON.stringify(ask)}` }, max_cost_usd: 0.01, limits, ...(raises ? { raises } : {}) });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const { rows } = await follow(api, run.body.run_id, ["completed", "failed", "input_required"], { deadlineMs: 60_000 });
  const view = (await api("GET", `/runs/${run.body.run_id}`)).body;
  const reached = fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "run_model").length;
  return { view, rows, reached };
}

test("raises never on a served run: a fal job past fal's allowance and the pool is answered to the agent in the no-raise words naming fal's allowance, never sent, and the run completes", { timeout: 120_000 }, async (t) => {
  const { view, rows, reached } = await falRun(t, "never");
  assert.equal(reached, 0, "the job was never sent to fal");
  assert.equal(view.status, "completed", JSON.stringify({ status: view.status, error: view.error, pending: view.pending }));
  assert.equal(view.raises, "never");
  const said = JSON.stringify(rows);
  const [answered] = rows.filter((row) => row.kind === "tool_result" && row.tool_name === RUN_MODEL);
  assert.equal(answered?.tool_status, "failed", JSON.stringify(answered));
  assert.match(answered.tool_result_preview, /^spend_cap_reached: Not sent: mcp:fal\/run_model could cost up to \$0\.50 \(fal's price for fal-ai\/flux\/schnell: /, "the refusal the agent read");
  assert.match(answered.tool_result_preview, /more than this run has left for it \(fal's allowance has less than a cent left and the run's remaining budget \$0\.01\)\. Nothing was sent or charged, and this run's budget will not be raised: go on without mcp:fal\/run_model\.$/);
  assert.equal(rows.at(-1)?.kind === "usage" ? rows.at(-2)?.kind : rows.at(-1)?.kind, "final_answer", "the agent answered after it");
  assert.doesNotMatch(said, /Raise the cap/);
  assert.equal(view.cost.tools_usd ?? 0, 0, "nothing charged for the job");
  // The refused call is on the run's read (paidrefused/1), by its provider and what its allowance lacked, and it is no
  // wind-down for the cap: stopped_for and budget_refused_calls stay as they were.
  assert.deepEqual(view.paid_calls_refused, [{ provider: "fal", allowance: "short", calls: 1 }]);
  assert.deepEqual([view.stopped_for, view.budget_refused_calls], [null, 0]);
});

test("without raises, the same served run pauses at its cap for a raise, the job unsent", { timeout: 120_000 }, async (t) => {
  const { view, reached } = await falRun(t);
  assert.equal(reached, 0, "the job was never sent to fal");
  assert.equal(view.status, "input_required", JSON.stringify({ status: view.status, error: view.error, pending: view.pending }));
  assert.equal(view.pending?.kind, "budget", JSON.stringify(view.pending));
  assert.equal("raises" in view, false);
  assert.deepEqual(view.paid_calls_refused, [], "a pause is no call the run went on without");
});

test("the run's view groups its refused paid calls by provider and what the allowance lacked, each call once (a replay is the same call), in the order first refused, its end-of-run turn's left out", async () => {
  const { paidCallsRefusedOf } = await import("../dist/run-view.js");
  const { PAID_CALL_REFUSED } = await import("../dist/timeline/index.js");
  const entry = (id, call, provider, allowance) => ({ id, kind: PAID_CALL_REFUSED, data: { call, provider, allowance } });
  const entries = [
    entry(1, "c1", "monid", "none"),
    { id: 2, kind: "agentrun.cap_refused", data: { callId: "c9", capUsd: 1 } },
    entry(3, "c2", "fal", "short"),
    entry(4, "c1", "monid", "none"),
    entry(5, "c3", "monid", "none"),
    entry(6, "c4", "parallel", null),
    entry(7, "c5", "fal", "short"),
    entry(8, "c6", "exa", null),
  ];
  assert.deepEqual(paidCallsRefusedOf(entries, (id) => id === 8), [
    { provider: "monid", allowance: "none", calls: 2 },
    { provider: "fal", allowance: "short", calls: 2 },
    { provider: "parallel", allowance: null, calls: 1 },
  ]);
  assert.deepEqual(paidCallsRefusedOf([]), []);
  assert.deepEqual(paidCallsRefusedOf([{ id: 1, kind: PAID_CALL_REFUSED, data: { provider: "fal" } }]), [], "an entry with no call is not counted");
});
