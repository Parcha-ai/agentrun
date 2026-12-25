// A run's usage lines from its booking (run-usage.ts usageLinesOf), over journal entries written the way the runner books
// them: model requests in the harness's session, decisions in theirs, paid calls and browser time in the paid-tools
// session, browser seconds on the root. The expected lines are worked out by hand from the entries, not from the code.
import assert from "node:assert/strict";
import { test } from "node:test";
import { usageLinesOf } from "../dist/run-usage.js";
import { StoreLaunchMissing } from "../dist/store/index.js";

let id = 0;
const e = (conversationId, kind, data) => ({ id: String(++id), conversationId, kind, data });
const keys = () => [
  e(1, "agentrun.session.key", { key: "harness", conversation: 7 }),
  e(1, "agentrun.session.key", { key: "decisions", conversation: 8 }),
  e(1, "agentrun.session.key", { key: "paid-tools", conversation: 9 }),
];
const usage = (input, output, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite });
/** A model request answered at `usd`, reported by its gateway (the proxy keeps the table's figure beside it). */
const reported = (conv, turn, model, usd, use) => [e(conv, "runner.request", { turn, model }), e(conv, "runner.turn", { turn, usd, bookedUsd: usd, tableUsd: usd, usage: use, rule: "answered" })];
/** A model request priced from a table. */
const estimated = (conv, turn, model, usd, use) => [e(conv, "runner.request", { turn, model }), e(conv, "runner.turn", { turn, usd, bookedUsd: usd, estimated: true, usage: use, rule: "answered" })];
/** A paid charge booked in the paid-tools session. */
const paid = (turn, name, by, usd, extra = {}) => [e(9, "runner.request", { turn, model: `paid:${name}`, paid: true, charged_by: by, ...extra }), e(9, "runner.turn", { turn, usd, bookedUsd: usd, rule: "answered" })];
/** The line on `meter` for `name`: its model, its charger or its provider. */
const line = (lines, meter, name) => lines.find((one) => one.meter === meter && (one.model ?? one.charged_by ?? one.provider) === name);
const nameOf = (one) => one.model ?? one.charged_by ?? one.provider;
const micro = (usd) => Math.round(usd * 1e6);

test("a run on two models, a decision, two paid tools and a browser: a line per model, per charger and per provider, joining to the run's cost", () => {
  const entries = [
    ...keys(),
    ...reported(7, 1, "anthropic/claude-sonnet-5-5", 0.03, usage(1000, 200, 500, 100)),
    ...reported(7, 2, "anthropic/claude-sonnet-5-5", 0.02, usage(800, 100)),
    ...estimated(7, 3, "openai/gpt-6.1-mini", 0.001, usage(300, 50)),
    ...reported(8, 1, "jev", 0.00004, usage(40, 1)),
    ...paid(1, "monid:faux/person/enrich", "monid", 0.003),
    ...paid(2, "mcp:fake/paid", "fake", 0.05),
    ...paid(3, "monid:faux/person/enrich", "monid", 0.003),
    ...paid(4, "browser", "browserbase", 0.002, { tool: "browser", tag: "s1" }),
    ...paid(5, "browser", "browserbase", 0.0005, { tool: "browser", tag: "s1" }),
    e(1, "agentrun.browser_charged", { tool: "browser", charged_by: "browserbase", seconds: 60, tag: "s1" }),
    e(1, "agentrun.browser_charged", { tool: "browser", charged_by: "browserbase", seconds: 15.25, tag: "s1" }),
  ];
  const { lines, total } = usageLinesOf(entries, { model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } });
  assert.deepEqual(lines.map((one) => `${one.meter}/${nameOf(one)}`), ["tokens/anthropic/claude-sonnet-5-5", "tokens/jev", "tokens/openai/gpt-6.1-mini", "tools/fake", "tools/monid", "browser_time/browserbase"], "tokens first, then tools, then browser time, each by its name");

  const sonnet = line(lines, "tokens", "anthropic/claude-sonnet-5-5");
  assert.deepEqual(sonnet, { meter: "tokens", model: "anthropic/claude-sonnet-5-5", provider: "anthropic", charged_by: "anthropic", quantity: 2700, unit: "token", basis: "reported", attempt: null, billable: true, usd: 0.05, requests: 2, tokens: { input: 1800, output: 300, cache_read: 500, cache_write: 100 }, unmetered_requests: 0 });
  const mini = line(lines, "tokens", "openai/gpt-6.1-mini");
  assert.equal(mini.basis, "estimate", "priced from a table");
  assert.equal(mini.quantity, 350);
  assert.equal(mini.provider, null, "a model the server did not route itself: no provider named");
  assert.equal(line(lines, "tokens", "jev").usd, 0.00004, "a decision is a model request on its own model");
  assert.equal(line(lines, "tokens", "jev").provider, null);

  assert.deepEqual(line(lines, "tools", "monid"), { meter: "tools", model: null, provider: "monid", charged_by: "monid", quantity: 2, unit: "call", basis: "estimate", attempt: null, billable: true, usd: 0.006 });
  assert.deepEqual(line(lines, "tools", "fake"), { meter: "tools", model: null, provider: "fake", charged_by: "fake", quantity: 1, unit: "call", basis: "estimate", attempt: null, billable: true, usd: 0.05 });
  assert.deepEqual(line(lines, "browser_time", "browserbase"), { meter: "browser_time", model: null, provider: "browserbase", charged_by: null, quantity: 75.25, unit: "second", basis: "estimate", attempt: null, billable: true, usd: 0.0025 });

  // 0.03 + 0.02 + 0.001 + 0.00004 + 0.003 + 0.05 + 0.003 + 0.002 + 0.0005
  assert.deepEqual(total, { usd: 0.10954 }, "the join of every charge");
  assert.equal(micro(lines.reduce((sum, one) => sum + one.usd, 0)), micro(total.usd), "the lines sum to it");
});

test("a charge of unknown cost: its line's usd is null with what is known beside it, and the total is null, never $0", () => {
  const entries = [
    ...keys(),
    ...reported(7, 1, "m", 0.01, usage(100, 10)),
    ...paid(1, "monid:faux/late", "monid", 0.003),
    e(9, "runner.request", { turn: 2, model: "paid:monid:faux/late", paid: true, charged_by: "monid" }),
    e(9, "runner.turn", { turn: 2, usd: null, rule: "answered" }),
  ];
  const { lines, total } = usageLinesOf(entries);
  const tools = line(lines, "tools", "monid");
  assert.equal(tools.usd, null);
  assert.equal(tools.so_far_usd, 0.003, "the known charge");
  assert.equal(tools.unpriced, 1);
  assert.equal(tools.quantity, 2, "both calls were made");
  assert.equal(line(lines, "tokens", "m").usd, 0.01, "the other meter is still known");
  assert.deepEqual(total, { usd: null, so_far_usd: 0.013, unpriced: 1 }, "the total says what is known of it, never a bare null");
});

test("a request sent and never answered: counted on its model as unpriced and unmetered, in no token count", () => {
  const entries = [...keys(), ...reported(7, 1, "m", 0.01, usage(100, 10)), e(7, "runner.request", { turn: 2, model: "m" })];
  const { lines, total } = usageLinesOf(entries);
  const m = line(lines, "tokens", "m");
  assert.equal(m.requests, 2);
  assert.equal(m.unmetered_requests, 1);
  assert.equal(m.quantity, 110);
  assert.equal(m.usd, null);
  assert.equal(m.so_far_usd, 0.01);
  assert.deepEqual(total, { usd: null, so_far_usd: 0.01, unpriced: 1 });
});

test("a run that booked nothing has no lines and costs $0; a hold given back is no line", () => {
  assert.deepEqual(usageLinesOf(keys()), { lines: [], total: { usd: 0 } });
  const given = [...keys(), e(9, "runner.request", { turn: 1, model: "paid:x", paid: true, charged_by: "monid" }), e(9, "runner.turn", { turn: 1, usd: 0, givenBack: true })];
  assert.deepEqual(usageLinesOf(given), { lines: [], total: { usd: 0 } });
});

test("browser seconds with no charge booked for them: the seconds are said, their cost unknown", () => {
  const entries = [...keys(), e(1, "agentrun.browser_charged", { tool: "browser", charged_by: "steel", seconds: 12, tag: "s" })];
  const { lines, total } = usageLinesOf(entries);
  assert.deepEqual(lines, [{ meter: "browser_time", model: null, provider: "steel", charged_by: null, quantity: 12, unit: "second", basis: "unpriced", attempt: null, billable: true, usd: null }]);
  assert.deepEqual(total, { usd: null, so_far_usd: 0, unpriced: 1 });
});

test("a model gateway's requests name no provider: the server does not know its upstream; a direct route names its own", () => {
  const entries = [...keys(), ...reported(7, 1, "claude-sonnet-5-5", 0.01, usage(10, 1))];
  assert.equal(usageLinesOf(entries, { model: { provider: "agent-model", modelId: "claude-sonnet-5-5" } }).lines[0].provider, null, "behind the gateway");
  assert.equal(usageLinesOf(entries, { model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } }).lines[0].provider, "anthropic", "the run's model on its provider's key, as the CLI books it (its bare id)");
  assert.equal(usageLinesOf(entries).lines[0].provider, null, "no launch: unknown");
});

test("a paid tool's basis: `reported` when every charge is its provider's own figure, `estimate` once one is a price this server holds", () => {
  const own = [...keys(), ...paid(1, "monid:a", "monid", 0.003, { reported: true }), ...paid(2, "monid:a", "monid", 0.004, { reported: true })];
  assert.equal(line(usageLinesOf(own).lines, "tools", "monid").basis, "reported");
  const mixed = [...own, ...paid(3, "monid:a", "monid", 0.001)];
  assert.equal(line(usageLinesOf(mixed).lines, "tools", "monid").basis, "estimate", "an older record with no mark is an estimate");
  const given = [...own, e(9, "runner.request", { turn: 4, model: "paid:monid:a", paid: true, charged_by: "monid" }), e(9, "runner.turn", { turn: 4, usd: 0, givenBack: true })];
  assert.equal(line(usageLinesOf(given).lines, "tools", "monid").basis, "reported", "a hold given back was never priced, so it says nothing of the basis");
});

test("tool calls with no price set are counted on their charger's line, outside its dollars, as GET /usage counts them", () => {
  const unmetered = (by) => e(1, "agentrun.tool_unmetered", { tool: "mcp__docs__search", charged_by: by, call: `c${id}` });
  const entries = [...keys(), ...paid(1, "mcp:fake/paid", "fake", 0.05), unmetered("fake"), unmetered("docs"), unmetered("docs")];
  const { lines, total } = usageLinesOf(entries);
  assert.deepEqual(line(lines, "tools", "fake"), { meter: "tools", model: null, provider: "fake", charged_by: "fake", quantity: 1, unit: "call", basis: "estimate", attempt: null, billable: true, usd: 0.05, not_metered_calls: 1 });
  assert.deepEqual(line(lines, "tools", "docs"), { meter: "tools", model: null, provider: "docs", charged_by: "docs", quantity: 0, unit: "call", basis: "unpriced", attempt: null, billable: true, usd: 0, not_metered_calls: 2 }, "a server its owner priced nothing on: its calls said, no charge booked");
  assert.deepEqual(total, { usd: 0.05 }, "they never make the cost unknown");
});

test("a request cut at its hold: its line and the total are a bound, and say so", () => {
  const entries = [...keys(), ...reported(7, 1, "m", 0.01, usage(10, 1)), e(7, "runner.request", { turn: 2, model: "m" }), e(7, "runner.turn", { turn: 2, bookedUsd: 0.02, rule: "cut", atMost: true })];
  const { lines, total } = usageLinesOf(entries);
  assert.equal(line(lines, "tokens", "m").upper_bound, true);
  assert.equal(total.upper_bound, true, "the total keeps the bound, as cost.usd does");
  assert.equal(micro(total.usd), micro(0.03));
});

test("a browser hold given back with no time charged used nothing: no line, and the total stays known (#3281 review)", () => {
  const entries = [...keys(), ...reported(7, 1, "m", 0.01, usage(10, 1)), e(9, "runner.request", { turn: 1, model: "paid:browser", paid: true, charged_by: "browserbase", tool: "browser", hold: true }), e(9, "runner.turn", { turn: 1, usd: 0, givenBack: true })];
  const { lines, total } = usageLinesOf(entries);
  assert.deepEqual(lines.map((one) => one.meter), ["tokens"]);
  assert.deepEqual(total, { usd: 0.01 });
});

/** A workflow decision booked as the cap books it: its request named by its id, its cost kept, no usage. */
const decision = (turn, id, usd) => [e(8, "runner.request", { turn, model: `decision:${id}` }), e(8, "runner.turn", { turn, usd, bookedUsd: usd, rule: "answered" })];

test("a decision's tokens are its receipt's, and it is not counted as reporting none (#3281 review)", () => {
  const entries = [...keys(), ...decision(1, "d1", 0.00003), ...decision(2, "d2", 0.00002)];
  const receipts = new Map([["d1", { model: "jev-1.14.0", provider: "jev", cost_basis: "reported", usage: { input_tokens: 400, output_tokens: 3 } }], ["d2", { model: "jev-1.14.0", provider: "jev", cost_basis: "reported" }]]);
  const [jev] = usageLinesOf(entries, undefined, receipts).lines;
  assert.deepEqual([jev.model, jev.provider, jev.requests, jev.tokens, jev.quantity, jev.unmetered_requests, jev.usd, jev.basis], ["jev-1.14.0", "jev", 2, { input: 400, output: 3, cache_read: 0, cache_write: 0 }, 403, 1, 0.00005, "reported"], "d2's receipt says no tokens: it alone reported none");
});

test("one model reached two ways is two lines, each with its own route's provider; a receipt with no model leaves model null (#3281 review)", () => {
  const entries = [...keys(), ...reported(7, 1, "openai/gpt-6.1-mini", 0.001, usage(100, 10)), ...decision(1, "d1", 0.0002), ...decision(2, "d2", 0.0001)];
  const receipts = new Map([["d1", { model: "openai/gpt-6.1-mini", provider: "openrouter", cost_basis: "reported" }], ["d2", { provider: "openrouter", cost_basis: "reported" }]]);
  const { lines } = usageLinesOf(entries, { model: { provider: "agent-model", modelId: "openai/gpt-6.1-mini" } }, receipts);
  assert.deepEqual(lines.map((one) => [one.model, one.provider, one.usd]), [[null, "openrouter", 0.0001], ["openai/gpt-6.1-mini", null, 0.001], ["openai/gpt-6.1-mini", "openrouter", 0.0002]]);
});

test("a decision Parallel answered on its own API is a paid call on Parallel's tools line, beside its web search; one sent through OpenRouter stays a model's tokens; the lines still join to the run's cost", async () => {
  const { runCostOf } = await import("../dist/runner/metrics.js");
  const entries = [
    ...keys(),
    ...reported(7, 1, "m", 0.01, usage(100, 10)),
    ...paid(1, "Parallel's search", "parallel", 0.001),
    ...decision(1, "d1", 0.001),
    ...decision(2, "d2", 0.001),
    ...decision(3, "d3", 0.00003),
    ...decision(4, "d4", 0.0012),
  ];
  const receipts = new Map([
    // Parallel's API: its list price, an estimate (@parcha/agentrun-decisions parallelProvider).
    ["d1", { model: "parallel-fast", provider: "parallel", cost_basis: "estimate", usage: { input_tokens: 120, output_tokens: 0 } }],
    ["d2", { model: "parallel-fast", provider: "parallel", cost_basis: "estimate" }],
    ["d3", { model: "jev-1.14.0", provider: "jev", cost_basis: "reported" }],
    // The same provider through OpenRouter: the cost OpenRouter reported, OpenRouter's to charge.
    ["d4", { model: "parallel/decisions-fast", provider: "parallel", cost_basis: "reported" }],
  ]);
  const { lines, total } = usageLinesOf(entries, undefined, receipts);
  assert.deepEqual(lines.map((one) => `${one.meter}/${nameOf(one)}`), ["tokens/jev-1.14.0", "tokens/m", "tokens/parallel/decisions-fast", "tools/parallel"]);
  // The search's $0.001 and the two decisions' $0.001 each.
  assert.deepEqual(line(lines, "tools", "parallel"), { meter: "tools", model: null, provider: "parallel", charged_by: "parallel", quantity: 3, unit: "call", basis: "estimate", attempt: null, billable: true, usd: 0.003 });
  assert.equal(line(lines, "tokens", "parallel/decisions-fast").usd, 0.0012, "OpenRouter's route is a model's cost");
  // 0.01 + 0.001 + 0.001 + 0.001 + 0.00003 + 0.0012
  assert.deepEqual(total, { usd: 0.01423 }, "nothing counted twice");
  assert.equal(micro(lines.reduce((sum, one) => sum + one.usd, 0)), micro(total.usd), "the lines sum to it");
  assert.equal(micro(runCostOf(entries).usd), micro(total.usd), "and it is the run's cost");
});

test("a Parallel decision of unknown cost (sent, its answer lost) makes Parallel's tools line unknown, its known charges beside it", () => {
  const entries = [...keys(), ...paid(1, "Parallel's search", "parallel", 0.001), e(8, "runner.request", { turn: 1, model: "decision:d1" }), e(8, "runner.turn", { turn: 1, usd: null, rule: "answered" })];
  const receipts = new Map([["d1", { model: "parallel-fast", provider: "parallel", cost_basis: "estimate" }]]);
  const { lines, total } = usageLinesOf(entries, undefined, receipts);
  assert.deepEqual(lines.map((one) => [one.meter, nameOf(one), one.quantity, one.usd, one.so_far_usd, one.unpriced]), [["tools", "parallel", 2, null, 0.001, 1]]);
  assert.deepEqual(total, { usd: null, so_far_usd: 0.001, unpriced: 1 });
});

test("bookedDecisionsOf: the decisions named, at what each was booked, every other decision and request left out", async () => {
  const { bookedDecisionsOf } = await import("../dist/runner/metrics.js");
  const entries = [...keys(), ...reported(7, 1, "m", 0.01, usage(100, 10)), ...paid(1, "x", "parallel", 0.001), ...decision(1, "d1", 0.001), ...decision(2, "d2", 0.00003)];
  const charged = bookedDecisionsOf(entries, new Set(["d1"]));
  assert.deepEqual([charged.requests, charged.usd], [1, 0.001]);
  assert.deepEqual([bookedDecisionsOf(entries, new Set()).requests, bookedDecisionsOf(entries, new Set()).usd], [0, 0]);
});

test("chargedByParallel: Parallel's own API at its list price is Parallel's charge; its model through OpenRouter, and any other provider, is not", async () => {
  const { chargedByParallel, parallelChargedDecisions } = await import("../dist/store-reads/decisions.js");
  assert.equal(chargedByParallel({ provider: "parallel", cost_basis: "estimate" }), true);
  assert.equal(chargedByParallel({ provider: "parallel", cost_basis: "reported" }), false, "OpenRouter's route reports its cost");
  assert.equal(chargedByParallel({ provider: "parallel", cost_basis: "unknown" }), false);
  assert.equal(chargedByParallel({ provider: "jev", cost_basis: "estimate" }), false);
  assert.deepEqual([...parallelChargedDecisions([{ decision_id: "a", provider: "parallel", cost_basis: "estimate" }, { id: "b", provider: "parallel", cost_basis: "estimate" }, { decision_id: "c", provider: "openrouter", cost_basis: "reported" }])], ["a", "b"]);
});

/** A store over `run` and its journal (`entries`, `submissions`), each read inside its snapshot only: a read of the store
 *  outside it throws, and `reads` says what was read inside. */
function snapshotStore(run, { entries = [], submissions = [], launch, rounds = 0, intervals = [] } = {}) {
  const reads = [];
  const conversations = [...new Set(entries.map((one) => one.conversationId))].map((one) => ({ id: one }));
  const page = (items) => ({ items });
  const inside = {
    runs: {
      get: async () => (reads.push("run"), run),
      launch: async () => { reads.push("launch"); if (!launch) throw new Error("no launch"); return { body: launch }; },
    },
    learning: { proposal: async (_id, round) => (reads.push("rounds"), rounds === 0 ? undefined : { round: round ?? rounds }) },
    readJournal: () => (reads.push("journal"), {
      scanConversations: async () => page(conversations),
      scanEntries: async ({ conversationId }) => page(entries.filter((one) => one.conversationId === conversationId)),
      scanTasks: async () => page([]),
      scanSubmissions: async () => page(submissions),
    }),
    computerIntervals: { forRun: async () => (reads.push("intervals"), intervals) },
  };
  const outside = new Proxy({}, { get: (_, key) => { throw new Error(`read outside the snapshot: ${String(key)}`); } });
  // `origin` is the store's identity, no read of it (store.ts Store.origin): what a reader keeps per store (a run's held
  // values, store-reads/journal.ts servedSince) is keyed by it, outside any snapshot.
  const store = new Proxy(outside, { get: (target, key) => (key === "snapshot" ? (read) => read(inside) : key === "origin" ? store : target[key]) });
  return { store, reads };
}
const ENDED = Date.UTC(2026, 10, 19, 10, 0, 0);
const ended = (extra = {}) => ({ id: "run_1", state: "ended", endedAt: ENDED, importedFrom: null, ...extra });

test("an ended run's usage is read in one snapshot of the store, every read of it: its state, launch and journal (its rounds no longer decide whether it has lines)", async () => {
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const { store, reads } = snapshotStore(ended(), { entries: [...keys(), ...reported(7, 1, "m", 0.01, usage(10, 1))] });
  const read = await runUsageOverStore(store, "run_1");
  assert.deepEqual(reads, ["run", "launch", "journal", "intervals"], "each read inside the snapshot, none outside (an outside read throws)");
  assert.equal(read.ended_at, "2026-11-19T10:00:00.000Z", "the moment the lines cover");
  assert.deepEqual(read.total, { usd: 0.01 });
  assert.equal(read.lines.length, 1);
});

test("a run at work says so with no lines and no end; an unknown run is undefined", async () => {
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const { store } = snapshotStore({ id: "run_1", state: "running", endedAt: null });
  assert.deepEqual(await runUsageOverStore(store, "run_1"), { run_id: "run_1", ended_at: null, currency: "USD", total: null, lines: null, browser_sessions: null, browser_sends: null, computer_intervals: null, infra_usd: null, reason: "running" });
  assert.equal(await runUsageOverStore(snapshotStore(undefined).store, "run_nope"), undefined);
});

test("not_booked: an imported run, an SDK run and a native run, whose figure is their harness's, never split into lines", async () => {
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const { readLaunchBody } = await import("../dist/run-launch.js");
  // A native binding the launch reader keeps (native/binding.ts nativeBindingOf); one it rejects would read as no launch.
  const native = { runtime: "claude-code", project: "/srv/native-project", machine_id: "machine-1", selector: { kind: "project" }, connected: true, fingerprint: "f", configuration: [], skills: [], mcp_servers: [], issues: [], capabilities: { launch: true } };
  const nativeLaunch = { place: { mode: "runner" }, native };
  assert.equal(readLaunchBody(nativeLaunch)?.native?.runtime, "claude-code", "the binding is read back, so the case below is a native run");
  // Its record is a CLI harness's with the model's answer and no request booked: what a managed CLI run past its proxy
  // reads as lines (below). A native run's figure is its own CLI's, so it reads not_booked all the same.
  const cliPastProxy = [...keys(), e(5, "agentrun.message", { role: "model", content: [{ type: "text", text: "Done." }] })];
  const cases = [
    snapshotStore(ended({ importedFrom: { harness: "claude-code", session: "s" } })),
    snapshotStore(ended(), { launch: { place: { mode: "runner" }, sdk: { runtime: "claude-agent-sdk", instructions: "" } } }),
    snapshotStore(ended(), { entries: cliPastProxy, launch: nativeLaunch }),
  ];
  for (const { store } of cases) {
    const read = await runUsageOverStore(store, "run_1");
    assert.deepEqual([read.lines, read.total, read.reason, read.ended_at], [null, null, "not_booked", "2026-11-19T10:00:00.000Z"]);
  }
});

// A CLI run whose model answered past its proxy (store-reads/cap.ts unbookedCli): no model request booked, so its model's
// cost is unknown. Its paid calls and computers were booked here all the same, so it has lines (runusage/11): those, and
// one `tokens` line for its model with no figure. Before, it read `not_booked` with no lines, and a host that bills a
// run's tools and computer time from them waited for a figure that never came.
const CLI_LAUNCH = { place: { mode: "runner" }, model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } };
/** The model's answer in a CLI harness's record, with no request booked for it. */
const pastProxy = () => [e(5, "agentrun.message", { role: "model", content: [{ type: "text", text: "Done." }] })];
const unknownModel = { meter: "tokens", model: "claude-sonnet-5-5", provider: "anthropic", charged_by: "anthropic", quantity: null, unit: "token", basis: "unpriced", attempt: null, billable: true, usd: null, so_far_usd: 0, unpriced: 1, held_usd: null, requests: 0 };

test("an ended CLI run whose model went past its proxy, with no paid call and no computer: lines, its model's alone and unknown; no tools or computer time, so both are $0", async () => {
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const { store } = snapshotStore(ended(), { entries: [...keys(), ...pastProxy()], launch: CLI_LAUNCH });
  const read = await runUsageOverStore(store, "run_1");
  assert.equal(read.reason, null, "it has lines, so no reason for none");
  assert.equal(read.ended_at, "2026-11-19T10:00:00.000Z");
  assert.deepEqual(read.lines, [unknownModel], "its model's line, unknown; no tools or compute_time line: it used none");
  assert.deepEqual(read.total, { usd: null, so_far_usd: 0, unpriced: 1 }, "unknown, as its usage row says it, never $0");
  assert.deepEqual([read.computer_intervals, read.browser_sessions, read.infra_usd], [[], [], 0], "no computer made, no browser, nothing redone");
});

test("an ended CLI run whose model went past its proxy, with paid calls and a computer: their booked lines as any run's, beside its model's unknown one", async () => {
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  // Two monid calls at $0.003; a sandbox with 2 vCPUs and 4 GiB that lived 1,000 s, 600 s of it booked: $0.012 of vCPU and
  // $0.0048 of memory (the compute test above works the same figures).
  const computeStep = (turn, tag, usd) => paid(turn, "compute", "e2b", usd, { tool: "compute", tag, owed: true });
  const entries = [...keys(), ...pastProxy(), ...paid(1, "monid:faux/person/enrich", "monid", 0.003), ...paid(2, "monid:faux/person/enrich", "monid", 0.003), ...computeStep(3, "vcpu", 0.012), ...computeStep(4, "memory", 0.0048)];
  const intervals = [interval("sbx-1", { cpus: 2, memoryMb: 4096, startedAt: ENDED - 1_000_000, endedAt: ENDED, bookedMs: 600_000 })];
  const { store } = snapshotStore(ended(), { entries, launch: CLI_LAUNCH, intervals });
  const read = await runUsageOverStore(store, "run_1");
  assert.equal(read.reason, null);
  assert.deepEqual(read.lines[0], unknownModel, "its model's line first, unknown");
  assert.deepEqual(line(read.lines, "tools", "monid"), { meter: "tools", model: null, provider: "monid", charged_by: "monid", quantity: 2, unit: "call", basis: "estimate", attempt: null, billable: true, usd: 0.006 });
  assert.deepEqual(read.lines.filter((one) => one.meter === "compute_time").map((one) => [one.resource, one.quantity, one.usd]), [["vcpu", 2000, 0.012], ["memory", 4000, 0.0048]]);
  assert.equal(read.computer_intervals.length, 1, "the computer it made");
  assert.deepEqual(read.total, { usd: null, so_far_usd: 0.0228, unpriced: 1 }, "unknown with its model, beside the $0.0228 its calls and computer booked");
});

test("a CLI run whose model went past its proxy, still at work: running, with no lines, as any run at work", async () => {
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const { store } = snapshotStore({ id: "run_1", state: "running", endedAt: null, importedFrom: null }, { entries: [...keys(), ...pastProxy()], launch: CLI_LAUNCH });
  const read = await runUsageOverStore(store, "run_1");
  assert.deepEqual([read.reason, read.lines, read.total, read.ended_at], ["running", null, null, null]);
});

test("reopened: a learning run a follow-up opened again has every round's job and follow-up lines, each round's learning turn left out", async () => {
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const job = [...keys(), ...reported(7, 1, "m", 0.01, usage(10, 1)), ...paid(1, "monid:faux/person/enrich", "monid", 0.003)];
  // Round 1's learning turn, closed by the run's first end.
  const look1 = [e(7, "agentrun.end-of-run.turn", { role: "person", requestId: "learn-reflect-1" }), ...reported(7, 2, "m", 0.5, usage(5000, 500)), e(1, "agentrun.end", { status: "completed" })];
  // The follow-up's turn: a model request and a second paid call, the job's.
  const follow = [...reported(7, 3, "m", 0.02, usage(20, 2)), ...paid(2, "monid:faux/person/enrich", "monid", 0.003)];
  // Round 2's learning turn, closed by the run's second end.
  const look2 = [e(7, "agentrun.end-of-run.turn", { role: "person", requestId: "learn-reflect-1:round-2" }), ...reported(7, 4, "m", 0.4, usage(4000, 400)), e(1, "agentrun.end", { status: "completed" })];
  const { store } = snapshotStore(ended(), { rounds: 2, entries: [...job, ...look1, ...follow, ...look2] });
  const read = await runUsageOverStore(store, "run_1");
  assert.equal(read.reason, null);
  assert.deepEqual(read.lines.map((one) => [one.meter, nameOf(one), one.quantity, micro(one.usd)]), [["tokens", "m", 33, 30000], ["tools", "monid", 2, 6000]], "both rounds' job and follow-up, no learning turn");
  assert.deepEqual(read.total, { usd: 0.036 });
});

test("reopened: a browser charge recorded in a round's learning turn and booked by the follow-up keeps its seconds on the store's read", async () => {
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const job = [...keys(), ...reported(7, 1, "m", 0.01, usage(10, 1))];
  // Round 1's learning turn holds the raced browser's charge; its booking failed there.
  const look1 = [e(7, "agentrun.end-of-run.turn", { role: "person", requestId: "learn-reflect-1" }), e(1, "agentrun.browser_charged", { tool: "browser", charged_by: "browserbase", seconds: 600, tag: "unheld:bb-raced", final: true }), e(1, "agentrun.end", { status: "completed" })];
  // The follow-up's reopen books it.
  const follow = [...paid(2, "browser", "browserbase", 0.02, { tool: "browser", tag: "unheld:bb-raced", ref: "browser:unheld:bb-raced/final" })];
  const { store } = snapshotStore(ended(), { rounds: 1, entries: [...job, ...look1, ...follow] });
  const read = await runUsageOverStore(store, "run_1");
  assert.deepEqual(read.lines.filter((one) => one.meter === "browser_time").map((one) => [one.quantity, one.usd, one.absorbed]), [[600, 0.02, "create_race"]]);
});

test("the end-of-run learning turn is not on the lines: it is the server's work for the agent, which cost.usd leaves out too", async () => {
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const job = [...keys(), ...reported(7, 1, "m", 0.01, usage(10, 1))];
  // The learning turn: its person entry opens it, the run's end closes it; its request is on the same model.
  const start = e(7, "agentrun.end-of-run.turn", { role: "person", requestId: "learn-reflect-1" });
  const learning = [start, ...reported(7, 2, "m", 0.5, usage(5000, 500)), e(1, "agentrun.end", { status: "completed" })];
  const { store } = snapshotStore(ended(), { rounds: 1, entries: [...job, ...learning] });
  const read = await runUsageOverStore(store, "run_1");
  assert.deepEqual(read.lines.map((one) => [one.model, one.requests, one.usd]), [["m", 1, 0.01]], "the job's request alone");
  assert.deepEqual(read.total, { usd: 0.01 });
});

test("served, a name on a line is cut of the server's secrets, as the run's trace serves a model's name (#3281 review)", async () => {
  const { servedRunUsage } = await import("../dist/run-usage.js");
  const secret = "sk-planted-0123456789abcdef";
  const { store } = snapshotStore(ended(), { entries: [...keys(), ...reported(7, 1, `acme/${secret}`, 0.01, usage(10, 1))] });
  // The cut reads the run's row outside the snapshot, as the trace's does, and the messages sent to it (run-cut.ts: what
  // a person said to it is held): none here.
  const served = new Proxy(store, { get: (target, key) => (key === "runs" ? { get: async () => ended(), launch: async () => { throw new StoreLaunchMissing("run_1"); } } : key === "commands" ? async () => [] : target[key]) });
  const read = await servedRunUsage({ serverSecrets: () => [secret] }, served, "run_1");
  assert.equal(read.lines.length, 1);
  assert.ok(!JSON.stringify(read).includes(secret), "the secret is not served");
  assert.match(read.lines[0].model, /^acme\/\[redacted\]/);
  assert.deepEqual(read.total, { usd: 0.01 }, "the figures are as read");
});

test("served, a run whose launch row can't be read is withheld: it may hold what the run's caller handed it sealed", async () => {
  const { servedRunUsage } = await import("../dist/run-usage.js");
  const { store } = snapshotStore(ended(), { entries: [...keys(), ...reported(7, 1, "m", 0.01, usage(10, 1))] });
  const served = new Proxy(store, { get: (target, key) => (key === "runs" ? { get: async () => ended(), launch: async () => { throw new Error("the store failed the read"); } } : target[key]) });
  await assert.rejects(servedRunUsage({ serverSecrets: () => [] }, served, "run_1"), (error) => error.status === 403, "withheld, never cut of the server's secrets alone");
});

test("a purge keeps the usage as served, its names cut and its run id left to the row; a withheld run keeps none (runusage/8)", async () => {
  const { keptRunUsage, purgedRunUsage } = await import("../dist/run-usage.js");
  const secret = "sk-planted-kept-0123456789abcdef";
  const { store } = snapshotStore(ended(), { entries: [...keys(), ...reported(7, 1, `acme/${secret}`, 0.01, usage(10, 1))] });
  const served = new Proxy(store, { get: (target, key) => (key === "runs" ? { get: async () => ended(), launch: async () => { throw new StoreLaunchMissing("run_1"); } } : key === "commands" ? async () => [] : target[key]) });
  const kept = await keptRunUsage({ serverSecrets: () => [secret] }, served, "run_1");
  assert.equal(kept.run_id, undefined, "the run's id is its tombstone row's");
  assert.ok(!JSON.stringify(kept).includes(secret), "kept as served: the secret cut");
  assert.deepEqual(kept.total, { usd: 0.01 });
  // Its tombstone answers it with the run's id, `purged` and when; a row not purged, or one that kept none, answers none.
  const purgedAt = Date.parse("2026-12-01T16:10:46.000Z");
  assert.deepEqual(purgedRunUsage({ id: "run_1", purgedAt, metrics: { purged: { usage: kept } } }), { run_id: "run_1", ...kept, purged: true, purged_at: "2026-12-01T16:10:46.000Z" });
  assert.equal(purgedRunUsage({ id: "run_1", purgedAt: null, metrics: { purged: { usage: kept } } }), undefined);
  for (const usage of [null, undefined]) assert.equal(purgedRunUsage({ id: "run_1", purgedAt, metrics: { purged: { usage } } }), undefined);

  const withheld = new Proxy(store, { get: (target, key) => (key === "runs" ? { get: async () => ended(), launch: async () => { throw new Error("the store failed the read"); } } : target[key]) });
  assert.equal(await keptRunUsage({ serverSecrets: () => [] }, withheld, "run_1"), null, "withheld: nothing kept, never kept uncut");
});

test("served, a browser session's words are cut of the server's secrets too: its provider's id for it and its provider's record", async () => {
  const { servedRunUsage } = await import("../dist/run-usage.js");
  const secret = "sk-planted-session-0123456789";
  const ending = e(0, "agentrun.browser_session_ended", { tag: "t1", provider: "browserbase", provider_session_id: `sess-${secret}`, started_at: "2026-11-19T10:00:00.000Z", ended_at: "2026-11-19T10:01:00.000Z", release_reason: `closed ${secret}`, provider_record: { started_at: secret, ended_at: null, proxy_bytes: 12 }, provider_record_status: "read" });
  const { store } = snapshotStore(ended(), { entries: [...keys(), ...reported(7, 1, "m", 0.01, usage(10, 1)), ending] });
  const served = new Proxy(store, { get: (target, key) => (key === "runs" ? { get: async () => ended(), launch: async () => { throw new StoreLaunchMissing("run_1"); } } : key === "commands" ? async () => [] : target[key]) });
  const read = await servedRunUsage({ serverSecrets: () => [secret] }, served, "run_1");
  assert.equal(read.browser_sessions.length, 1);
  assert.ok(!JSON.stringify(read).includes(secret), "the secret is not served");
  assert.match(read.browser_sessions[0].provider_session_id, /^sess-\[redacted\]/);
  assert.equal(read.browser_sessions[0].provider_record.proxy_bytes, 12, "its figures are as read");
});

/** A computer interval row as the store reads it (store.computerIntervals.forRun), its times on the test's clock. */
const interval = (providerId, extra = {}) => ({ runId: "run_1", provider: "e2b", providerId, kind: "sandbox", gpuType: null, gpuCount: null, cpus: null, memoryMb: null, diskGb: null, startedAt: ENDED - 600_000, kept: false, endedAt: null, bookedMs: 0, ...extra });

test("an ended run's computers are served beside its lines, in the store's order, each time as ISO and its machine facts null where nothing said them; its unpriced time is a compute line with no figure, and leaves total alone", async () => {
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const intervals = [
    interval("gpu-1", { provider: "daytona", gpuType: "H100", gpuCount: 1, cpus: 4, memoryMb: 8192, diskGb: 10, startedAt: ENDED - 900_000, endedAt: ENDED - 60_000 }),
    interval("sbx-2", { kind: "desktop", kept: true }),
  ];
  const { store } = snapshotStore(ended(), { entries: [...keys(), ...reported(7, 1, "m", 0.01, usage(10, 1))], intervals });
  const read = await runUsageOverStore(store, "run_1");
  assert.deepEqual(read.computer_intervals, [
    { provider: "daytona", provider_id: "gpu-1", kind: "sandbox", gpu: { type: "H100", count: 1 }, cpus: 4, memory_mb: 8192, disk_gb: 10, started_at: "2026-11-19T09:45:00.000Z", ended_at: "2026-11-19T09:59:00.000Z", kept: false, booked_seconds: 0, attempt: null, billable: true },
    { provider: "e2b", provider_id: "sbx-2", kind: "desktop", gpu: null, cpus: null, memory_mb: null, disk_gb: null, started_at: "2026-11-19T09:50:00.000Z", ended_at: null, kept: true, booked_seconds: 0, attempt: null, billable: true },
  ]);
  // No price is set and no claim booked any of it: every compute line is unpriced (usd null), all of its time unheld, and
  // the total is the run's booked cost, the model request's alone. gpu-1 lived 840 s: 4 vCPUs are 3,360 vCPU-seconds, 8 GiB
  // 6,720 GiB-seconds, one H100 840 GPU-seconds, 10 GB of disk 10 × 840 / 2,628,000 GB-months. sbx-2 said no figure.
  const compute = read.lines.filter((one) => one.meter === "compute_time").map(({ measured_to, ...one }) => one);
  const line = (provider, resource, gpu_type, quantity, unit, open = 0) => ({ meter: "compute_time", model: null, provider, charged_by: provider, quantity, unit, basis: "unpriced", attempt: null, billable: true, usd: null, resource, gpu_type, unheld_quantity: quantity, open_computers: open });
  assert.deepEqual(compute, [
    line("daytona", "vcpu", null, 3360, "vcpu_second"),
    line("daytona", "memory", null, 6720, "gib_second"),
    line("daytona", "gpu", "H100", 840, "gpu_second"),
    line("daytona", "disk", null, Math.round((10 * 840 / 2_628_000) * 1e6) / 1e6, "gb_month"),
    line("e2b", "vcpu", null, null, "vcpu_second", 1),
    line("e2b", "memory", null, null, "gib_second", 1),
  ]);
  assert.equal(read.lines[0].meter, "tokens");
  assert.deepEqual(read.total, { usd: 0.01 }, "the run's booked cost: unpriced time is in no total");
});

test("a compute line's money is what the run's ledger booked for its provider and resource, so total stays the run's booked cost; the time no claim held is said apart", async () => {
  const { usageLinesOf } = await import("../dist/run-usage.js");
  // A sandbox with 2 vCPUs and 4 GiB lived 1,000 s; a claim booked 600 s of it (the rest it was kept for a follow-up).
  // At $0.00001 a vCPU-second and $0.000002 a GiB-second, 600 s booked $0.012 of vCPU and $0.0048 of memory.
  const rows = [interval("sbx-1", { cpus: 2, memoryMb: 4096, startedAt: ENDED - 1_000_000, endedAt: ENDED, kept: true, bookedMs: 600_000 })];
  const computeStep = (turn, tag, usd) => paid(turn, "compute", "e2b", usd, { tool: "compute", tag, owed: true });
  // A stretch's hold, given back: it names no resource and books nothing.
  const hold = [e(9, "runner.request", { turn: 9, model: "paid:hold", paid: true, charged_by: "e2b", tool: "compute", hold: true }), e(9, "runner.turn", { turn: 9, usd: 0, givenBack: true, rule: "answered" })];
  const entries = [...keys(), ...reported(7, 1, "m", 0.01, usage(10, 1)), ...computeStep(1, "vcpu", 0.012), ...computeStep(2, "memory", 0.0048), ...hold];
  const { lines, total } = usageLinesOf(entries, undefined, new Map(), { rows, at: ENDED });
  const compute = lines.filter((one) => one.meter === "compute_time");
  assert.deepEqual(compute.map((one) => [one.resource, one.quantity, one.unit, one.basis, one.usd, one.unheld_quantity, one.open_computers]), [
    ["vcpu", 2000, "vcpu_second", "estimate", 0.012, 800, 0],
    ["memory", 4000, "gib_second", "estimate", 0.0048, 1600, 0],
  ]);
  assert.deepEqual(lines.filter((one) => one.meter === "tools"), [], "a computer's bookings are not tool calls");
  assert.deepEqual(total, { usd: 0.0268 }, "the model's $0.01 and the $0.0168 booked for the computer: the lines' sum");
});

test("a computer still open is counted up to the read, and says so; a provider that bills nothing is $0, never unpriced", async () => {
  const { usageLinesOf } = await import("../dist/run-usage.js");
  const rows = [interval("box-1", { provider: "docker", cpus: 1, memoryMb: 1024, startedAt: ENDED - 60_000 })];
  const { lines } = usageLinesOf([...keys()], undefined, new Map(), { rows, at: ENDED });
  assert.deepEqual(lines.map((one) => [one.resource, one.quantity, one.basis, one.usd, one.open_computers, one.measured_to]), [
    ["vcpu", 60, "estimate", 0, 1, new Date(ENDED).toISOString()],
    ["memory", 60, "estimate", 0, 1, new Date(ENDED).toISOString()],
  ]);
  // No claim books a provider that bills nothing, yet none of its time is outside the run's cost: unheld reads 0, so a
  // free run on Docker reads as free all through (the console's $0 receipt), where a paid provider's unbooked time does not.
  assert.deepEqual(lines.map((one) => one.unheld_quantity), [0, 0]);
  const paid = usageLinesOf([...keys()], undefined, new Map(), { rows: [interval("sbx-1", { provider: "e2b", cpus: 1, memoryMb: 1024, startedAt: ENDED - 60_000, endedAt: ENDED })], at: ENDED }).lines;
  assert.deepEqual(paid.map((one) => [one.basis, one.usd, one.unheld_quantity]), [["unpriced", null, 60], ["unpriced", null, 60]]);
});

test("a run that made no computer reads [] for its computers; a run with no lines reads null, as its browser sessions do", async () => {
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const none = await runUsageOverStore(snapshotStore(ended(), { entries: [...keys(), ...reported(7, 1, "m", 0.01, usage(10, 1))] }).store, "run_1");
  assert.deepEqual(none.computer_intervals, []);
  const notBooked = await runUsageOverStore(snapshotStore(ended({ importedFrom: { harness: "claude-code", session: "s" } }), { intervals: [interval("sbx-1")] }).store, "run_1");
  assert.deepEqual([notBooked.lines, notBooked.computer_intervals], [null, null]);
});

test("served, a computer's words are cut of the server's secrets: a secret planted in its provider's id, its kind or its GPU type is not served", async () => {
  const { servedRunUsage } = await import("../dist/run-usage.js");
  const secret = "sk-planted-computer-0123456789";
  const intervals = [interval(`sbx-${secret}`, { gpuType: `gpu-${secret}`, gpuCount: 2, kind: `k-${secret}` })];
  const { store } = snapshotStore(ended(), { entries: [...keys(), ...reported(7, 1, "m", 0.01, usage(10, 1))], intervals });
  const served = new Proxy(store, { get: (target, key) => (key === "runs" ? { get: async () => ended(), launch: async () => { throw new StoreLaunchMissing("run_1"); } } : key === "commands" ? async () => [] : target[key]) });
  const read = await servedRunUsage({ serverSecrets: () => [secret] }, served, "run_1");
  assert.equal(read.computer_intervals.length, 1);
  assert.ok(!JSON.stringify(read).includes(secret), "the secret is not served");
  assert.match(read.computer_intervals[0].provider_id, /^sbx-\[redacted\]/);
  assert.equal(read.computer_intervals[0].gpu.count, 2, "its figures are as read");
});

test("a job's browser released at the run's end, inside the learning turn's range, keeps its end; a session the learning turn opened is not the job's (#3285 review)", async () => {
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const open = (tag) => e(0, "agentrun.browser_session_open", { tag, provider: "browserbase" });
  const end = (tag, id) => e(0, "agentrun.browser_session_ended", { tag, provider: "browserbase", provider_session_id: id, started_at: "2026-11-19T09:58:00.000Z", ended_at: "2026-11-19T10:00:00.000Z", release_reason: "run_end", provider_record: null, provider_record_status: "not_offered" });
  const job = [...keys(), ...reported(7, 1, "m", 0.01, usage(10, 1)), open("job-tab")];
  // The learning turn runs to the run's end; the run's end lets the job's browser go inside it.
  const learning = [e(7, "agentrun.end-of-run.turn", { role: "person", requestId: "learn-reflect-1" }), open("learn-tab"), end("learn-tab", "bb-learn"), end("job-tab", "bb-job"), e(1, "agentrun.end", { status: "completed" })];
  const { store } = snapshotStore(ended(), { rounds: 1, entries: [...job, ...learning] });
  const read = await runUsageOverStore(store, "run_1");
  assert.deepEqual(read.browser_sessions.map((one) => [one.tag, one.provider_session_id, one.ended_at, one.release_reason]), [["job-tab", "bb-job", "2026-11-19T10:00:00.000Z", "run_end"]]);
});

test("a run with a cut attempt: only the request the cut attempt never finished is not billable (the claim after it sends it again); its answered request, its paid call and its computer are the task's, reused", async () => {
  const { usageLinesOf, computerIntervalsOf, infraUsdOf, attemptTags } = await import("../dist/run-usage.js");
  // Attempt 1 (entries from id 1) was cut by a drain; attempt 2 (entries from id 100) took the turn over; a later turn (a
  // follow-up, entries from id 200) ran once. Each claim's first journal id is the run's next id when it claimed.
  const attempts = [
    { runId: "run_1", epoch: 1, turn: 1, attempt: 1, cause: null, cut: "drain", runner: "a", from: "queued", journalFrom: 1, claimedAt: ENDED - 900_000 },
    { runId: "run_1", epoch: 3, turn: 1, attempt: 2, cause: "drain", cut: null, runner: "b", from: "running", journalFrom: 100, claimedAt: ENDED - 600_000 },
    { runId: "run_1", epoch: 5, turn: 2, attempt: 1, cause: null, cut: null, runner: "b", from: "running", journalFrom: 200, claimedAt: ENDED - 300_000 },
  ];
  const at = (from, entries) => entries.map((one, i) => ({ ...one, id: String(from + i) }));
  // Attempt 1: one answered request and one paid call (saved: attempt 2 resumes past them), then a request the drain cut
  // (booked as cut, no answer), and a crash-cut one (sent, nothing booked after): attempt 2 sends the turn's next request.
  const entries = [
    ...at(1, [...keys(), ...reported(7, 1, "m", 0.01, usage(100, 10)), ...paid(1, "monid:faux/person/enrich", "monid", 0.003), e(1, "agentrun.browser_session_open", { tag: "s1", provider: "browserbase" }), e(7, "runner.request", { turn: 2, model: "m" }), e(7, "runner.turn", { turn: 2, cut: true, usd: null }), e(7, "runner.request", { turn: 3, model: "m" })]),
    ...at(100, [...reported(7, 4, "m", 0.02, usage(200, 20)), ...paid(2, "monid:faux/person/enrich", "monid", 0.003)]),
    ...at(200, reported(7, 5, "m", 0.04, usage(400, 40))),
  ];
  const { lines, total } = usageLinesOf(entries, undefined, new Map(), { rows: [], at: 0 }, attempts);
  assert.deepEqual(lines.map((one) => [one.meter, nameOf(one), one.attempt, one.billable, one.requests, one.usd === null ? null : micro(one.usd)]), [
    ["tokens", "m", 1, false, 2, null],
    ["tokens", "m", 1, true, 2, micro(0.05)],
    ["tokens", "m", 2, true, 1, micro(0.02)],
    ["tools", "monid", 1, true, undefined, micro(0.003)],
    ["tools", "monid", 2, true, undefined, micro(0.003)],
  ], "the cut attempt's two unfinished requests apart; its answered request with the later turn's first attempt, billable");
  const { billableUsdOf, paidPartsOverStore } = await import("../dist/store-view.js");
  const { store } = snapshotStore(ended(), { entries });
  const parts = await store.snapshot(snapshot => paidPartsOverStore({ ...snapshot, runAttempts: { forRun: async () => attempts } }, "run_1"));
  assert.equal(parts.absorbed_usd, null, "an unpriced retry without an absorbed tag has unknown infrastructure cost");
  assert.equal(billableUsdOf(0.123, parts.absorbed_usd), null, "a known total cannot substitute for an unknown split");
  assert.equal(infraUsdOf(lines), null, "the unfinished requests have no known cost: infra_usd is unknown, never a guess");
  assert.equal(total.usd, null, "nor is the total, as before attempts were kept");
  assert.equal(micro(infraUsdOf(lines.map((one) => (one.billable ? one : { ...one, usd: 0.005 })))), micro(0.005), "infra_usd is the non-billable lines' sum when each is known");
  // A computer is its maker's attempt, and billable: its time is the task's whatever claim made it.
  const computers = computerIntervalsOf([interval("sbx-1", { startedAt: ENDED - 800_000 }), interval("sbx-2", { startedAt: ENDED - 500_000 })], attempts);
  assert.deepEqual(computers.map((one) => [one.provider_id, one.attempt, one.billable]), [["sbx-1", 1, true], ["sbx-2", 2, true]]);
  const tags = attemptTags(attempts);
  assert.deepEqual([tags.atEntry("5"), tags.atEntry("150"), tags.atEntry("250")], [{ attempt: 1, billable: true }, { attempt: 2, billable: true }, { attempt: 1, billable: true }]);
  assert.deepEqual([tags.redoneAt("5"), tags.redoneAt("150"), tags.redoneAt("250")], [{ attempt: 1, billable: false }, { attempt: 2, billable: true }, { attempt: 1, billable: true }], "redone: only attempt 1 of turn 1, which attempt 2 worked again");
  assert.deepEqual(attemptTags([]).atEntry("5"), { attempt: null, billable: true }, "a run from before attempts were kept: every part billable");
});

/** A claim's attempt row as the store reads it (store.runAttempts.forRun). */
const claimRow = (epoch, turn, attempt, journalFrom, claimedAt, extra = {}) => ({ runId: "run_1", epoch, turn, attempt, cause: attempt > 1 ? "drain" : null, cut: null, runner: "r", from: epoch === 1 ? "queued" : "running", journalFrom, claimedAt, ...extra });
const ids = (from, entries) => entries.map((one, i) => ({ ...one, id: String(from + i) }));

test("a browser charge whose booking the next claim recovered (its ref) stays one line, the attempt's that wrote the charge, its total known (#3351 review)", async () => {
  const { usageLinesOf, infraUsdOf } = await import("../dist/run-usage.js");
  // Attempt 1 (cut by a drain) committed the charge on the root, then lost its process before the booking; attempt 2's
  // reopen booked it by its ref (bookRootCharges).
  const attempts = [claimRow(1, 1, 1, 1, ENDED - 900_000, { cut: "drain" }), claimRow(3, 1, 2, 100, ENDED - 600_000)];
  const charge = { tool: "browser", charged_by: "browserbase", seconds: 60, tag: "s1", at: "2026-11-19T09:50:00.000Z" };
  const entries = [
    ...ids(1, [...keys(), e(1, "agentrun.browser_charged", charge)]),
    ...ids(100, [...paid(1, "browser", "browserbase", 0.002, { tool: "browser", tag: "s1", ref: "browser:s1@2026-11-19T09:50:00.000Z" }), ...reported(7, 1, "m", 0.01, usage(10, 1))]),
  ];
  const { lines, total } = usageLinesOf(entries, undefined, new Map(), { rows: [], at: 0 }, attempts);
  const browser = lines.filter((one) => one.meter === "browser_time");
  assert.deepEqual(browser.map((one) => [one.quantity, one.usd, one.attempt, one.billable]), [[60, 0.002, 1, true]], "its seconds and its money on one line, the cut attempt's, billable: a finished charge is the task's");
  assert.equal(micro(total.usd), micro(0.012), "the total is known");
  assert.equal(infraUsdOf(lines), 0, "nothing was sent again");
});

test("a session's last browser charge whose booking the next claim recovered (its ref names it final) stays one line, the attempt's that wrote the charge, its total known", async () => {
  const { usageLinesOf } = await import("../dist/run-usage.js");
  const attempts = [claimRow(1, 1, 1, 1, ENDED - 900_000, { cut: "drain" }), claimRow(3, 1, 2, 100, ENDED - 600_000)];
  const charge = { tool: "browser", charged_by: "browserbase", seconds: 60, tag: "s1", at: "2026-11-19T09:50:00.000Z", final: true };
  const entries = [
    ...ids(1, [...keys(), e(1, "agentrun.browser_charged", charge)]),
    ...ids(100, [...paid(1, "browser", "browserbase", 0.002, { tool: "browser", tag: "s1", ref: "browser:s1@2026-11-19T09:50:00.000Z/final" }), ...reported(7, 1, "m", 0.01, usage(10, 1))]),
  ];
  const { lines, total } = usageLinesOf(entries, undefined, new Map(), { rows: [], at: 0 }, attempts);
  const browser = lines.filter((one) => one.meter === "browser_time");
  assert.deepEqual(browser.map((one) => [one.quantity, one.usd, one.attempt, one.billable]), [[60, 0.002, 1, true]], "its seconds and its money on one line, the cut attempt's");
  assert.equal(micro(total.usd), micro(0.012), "the total is known");
});

test("a create-race browser's charge committed by one claim and booked by the next (its ref, browserChargeRef) is one absorbed line with its seconds and its money, the totals known", async () => {
  const { usageLinesOf, infraUsdOf } = await import("../dist/run-usage.js");
  // Attempt 1 (cut by a drain) released the raced browser and committed its charge on the root, then lost its process
  // before the booking; attempt 2's reopen booked it by its ref (bookRootCharges), the ref every unheld charge takes.
  const attempts = [claimRow(1, 1, 1, 1, ENDED - 900_000, { cut: "drain" }), claimRow(3, 1, 2, 100, ENDED - 600_000)];
  const charge = { tool: "browser", charged_by: "browserbase", seconds: 600, tag: "unheld:bb-raced", at: "2026-11-19T09:50:00.000Z", final: true };
  const entries = [
    ...ids(1, [...keys(), e(1, "agentrun.browser_charged", charge)]),
    ...ids(100, [...paid(1, "browser", "browserbase", 0.02, { tool: "browser", tag: "unheld:bb-raced", ref: "browser:unheld:bb-raced/final" }), ...reported(7, 1, "m", 0.01, usage(10, 1))]),
  ];
  const { lines, total } = usageLinesOf(entries, undefined, new Map(), { rows: [], at: 0 }, attempts);
  const browser = lines.filter((one) => one.meter === "browser_time");
  assert.deepEqual(browser.map((one) => [one.quantity, one.usd, one.attempt, one.billable, one.absorbed]), [[600, 0.02, 1, false, "create_race"]], "its seconds and its money on one absorbed line, the attempt's that wrote the charge");
  assert.equal(micro(total.usd), micro(0.03), "the total is known");
  assert.equal(micro(infraUsdOf(lines)), micro(0.02), "infra_usd is known: the absorbed time");
  const { billableUsdOf, paidPartsOverStore } = await import("../dist/store-view.js");
  const { store } = snapshotStore(ended(), { entries });
  const parts = await store.snapshot(snapshot => paidPartsOverStore({ ...snapshot, runAttempts: { forRun: async () => attempts } }, "run_1"));
  assert.equal(parts.absorbed_usd, 0.02);
  assert.equal(billableUsdOf(total.usd, parts.absorbed_usd), 0.01, "a line with both billable false and create_race is deducted once");
});

test("a computer kept across a park is billed by the claims that held it: each claim's window of its time sits with that claim's bookings, never a line of unknown quantity (#3351 review)", async () => {
  const { usageLinesOf } = await import("../dist/run-usage.js");
  // Made under claim 1 (turn 1, parked), kept; claim 2 (turn 2) resumed it and was cut; claim 3 (turn 2, attempt 2)
  // ended the run. 1 vCPU, 1,000 s: 200 s in claim 1's window, 300 s in claim 2's, 500 s in claim 3's.
  const attempts = [claimRow(1, 1, 1, 1, ENDED - 1_000_000), claimRow(3, 2, 1, 100, ENDED - 800_000, { cut: "drain" }), claimRow(5, 2, 2, 200, ENDED - 500_000)];
  const rows = [interval("sbx-1", { cpus: 1, startedAt: ENDED - 1_000_000, endedAt: ENDED, kept: true, bookedMs: 1_000_000 })];
  const computeStep = (turn, usd) => paid(turn, "compute", "e2b", usd, { tool: "compute", tag: "vcpu", owed: true });
  const entries = [...ids(1, [...keys(), ...computeStep(1, 0.002)]), ...ids(100, computeStep(2, 0.003)), ...ids(200, computeStep(3, 0.005))];
  const { lines, total } = usageLinesOf(entries, undefined, new Map(), { rows, at: ENDED }, attempts);
  // Its vCPU lines (its memory said no figure: those lines have no quantity, and no booking).
  const compute = lines.filter((one) => one.meter === "compute_time" && one.resource === "vcpu");
  // Claim 1's and claim 2's windows are both an attempt 1 (of turns 1 and 2), billable: one line, 200 s + 300 s.
  assert.deepEqual(compute.map((one) => [one.attempt, one.billable, one.quantity, one.usd, one.unheld_quantity]), [
    [1, true, 500, 0.005, 0],
    [2, true, 500, 0.005, 0],
  ], "a line per attempt, each window's quantity with its own bookings' money");
  assert.equal(micro(total.usd), micro(0.01));
});

for (const settled of [true, false]) test(`a Daytona disk booking the next claim ${settled ? "settles" : "leaves open"} keeps the measured disk on its original attempt`, () => {
  // A 10 GB disk lived for 2,628 s (0.01 GB-month). Its first 1,971 s were held. The first claim booked vCPU and
  // memory before it lost the run. Only disk still needed its booking retried by the second claim, after deletion.
  const from = ENDED - 2_628_000;
  const to = from + 1_971_000;
  const attempts = [claimRow(1, 1, 1, 1, from), claimRow(3, 1, 2, 100, ENDED)];
  const rows = [interval("sbx-1", { provider: "daytona", cpus: 2, memoryMb: 4096, diskGb: 10, startedAt: from, endedAt: ENDED, bookedMs: to - from })];
  const computeStep = (turn, tag, usd) => paid(turn, "compute", "daytona", usd, { tool: "compute", tag, owed: true, ref: `compute:daytona:sbx-1:${tag}@${from}-${to}` });
  const disk = computeStep(3, "disk", 0.0006);
  const entries = [
    ...ids(1, [...keys(), ...computeStep(1, "vcpu", 0.03942), ...computeStep(2, "memory", 0.015768)]),
    ...ids(100, settled ? disk : disk.slice(0, 1)),
  ];

  const { lines, total } = usageLinesOf(entries, undefined, new Map(), { rows, at: ENDED }, attempts);

  assert.deepEqual(lines.filter((one) => one.meter === "compute_time").map((one) => [one.resource, one.attempt, one.quantity, one.unheld_quantity, one.usd]), [
    ["vcpu", 1, 5256, 1314, 0.03942],
    ["memory", 1, 10512, 2628, 0.015768],
    ["disk", 1, 0.01, 0.0025, settled ? 0.0006 : null],
  ]);
  assert.deepEqual(total, settled ? { usd: 0.055788 } : { usd: null, so_far_usd: 0.055188, unpriced: 1 });
  if (!settled) assert.equal(lines.find((one) => one.resource === "disk").unpriced, 1);
});

test("a fresh compute booking stays with the claim that made it when the runner clock is behind the store", () => {
  const from = ENDED - 60_000;
  const attempts = [claimRow(1, 1, 1, 1, from - 1000), claimRow(3, 1, 2, 100, from + 30)];
  const rows = [interval("sbx-1", { provider: "daytona", cpus: 1, startedAt: from, endedAt: ENDED, bookedMs: 60_000 })];
  const entries = [
    ...ids(1, keys()),
    ...ids(100, paid(1, "compute", "daytona", 0.001, { tool: "compute", tag: "vcpu", ref: `compute:daytona:sbx-1:vcpu@${from}-${ENDED}` })),
  ];

  const { lines } = usageLinesOf(entries, undefined, new Map(), { rows, at: ENDED }, attempts);

  const priced = lines.filter((one) => one.meter === "compute_time" && one.usd !== null);
  assert.deepEqual(priced.map((one) => [one.attempt, one.quantity, one.usd]), [[2, 59.97, 0.001]]);
});

test("a fully replayed compute stretch rejoins the closed computer's measured time", () => {
  const from = ENDED - 2_628_000;
  const until = from + 1_314_000;
  const attempts = [claimRow(1, 1, 1, 1, from), claimRow(3, 1, 2, 100, ENDED)];
  const rows = [interval("sbx-1", { provider: "daytona", cpus: 2, memoryMb: 4096, diskGb: 10, startedAt: from, endedAt: ENDED, bookedMs: until - from })];
  const computeStep = (turn, tag, usd) => paid(turn, "compute", "daytona", usd, { tool: "compute", tag, owed: true, ref: `compute:daytona:sbx-1:${tag}@${from}-${until}` });
  const entries = [
    ...ids(1, keys()),
    ...ids(100, [...computeStep(1, "vcpu", 0.02628), ...computeStep(2, "memory", 0.010512), ...computeStep(3, "disk", 0.0004)]),
  ];

  const { lines, total } = usageLinesOf(entries, undefined, new Map(), { rows, at: ENDED }, attempts);

  assert.deepEqual(lines.filter((one) => one.meter === "compute_time").map((one) => [one.resource, one.attempt, one.quantity, one.unheld_quantity, one.usd]), [
    ["vcpu", 1, 5256, 2628, 0.02628],
    ["memory", 1, 10512, 5256, 0.010512],
    ["disk", 1, 0.01, 0.005, 0.0004],
  ]);
  assert.deepEqual(total, { usd: 0.037192 });
});

test("a run that took its first attempt row after its earlier work (an older run's follow-up): what came before is no attempt's, billable, even when that follow-up is cut (#3351 review)", async () => {
  const { usageLinesOf, infraUsdOf, attemptTags } = await import("../dist/run-usage.js");
  const attempts = [claimRow(7, 2, 1, 100, ENDED - 600_000, { from: "running", cut: "drain" }), claimRow(9, 2, 2, 200, ENDED - 300_000)];
  // The cut follow-up answered one request and was cut in its next (sent, never answered), which attempt 2 sent again.
  const entries = [...ids(1, [...keys(), ...reported(7, 1, "m", 0.01, usage(10, 1))]), ...ids(100, [...reported(7, 2, "m", 0.02, usage(10, 1)), e(7, "runner.request", { turn: 3, model: "m" })]), ...ids(200, reported(7, 4, "m", 0.04, usage(10, 1)))];
  const { lines } = usageLinesOf(entries, undefined, new Map(), { rows: [], at: 0 }, attempts);
  assert.deepEqual(lines.map((one) => [one.attempt, one.billable, one.usd === null ? null : micro(one.usd)]), [[null, true, micro(0.01)], [1, false, null], [1, true, micro(0.02)], [2, true, micro(0.04)]]);
  assert.equal(infraUsdOf(lines), null, "only the cut follow-up's unfinished request, of no known cost");
  assert.deepEqual(attemptTags(attempts).atTime(ENDED - 700_000), { attempt: null, billable: true }, "a computer made before it too");
});

test("browser time a create race left (charged under unheld:<id>) is booked and absorbed: a browser_time line of its own, not billable, in total and in infra_usd; the provider's other browser time stays billable", async () => {
  const { usageLinesOf, infraUsdOf } = await import("../dist/run-usage.js");
  const entries = [
    ...keys(),
    ...reported(7, 1, "m", 0.01, usage(100, 10)),
    ...paid(1, "browser", "browserbase", 0.002, { tool: "browser", tag: "s1" }),
    e(1, "agentrun.browser_charged", { tool: "browser", charged_by: "browserbase", seconds: 60, tag: "s1" }),
    ...paid(2, "browser", "browserbase", 0.02, { tool: "browser", tag: "unheld:bb-raced" }),
    e(1, "agentrun.browser_charged", { tool: "browser", charged_by: "browserbase", seconds: 600, tag: "unheld:bb-raced" }),
  ];
  const { lines, total } = usageLinesOf(entries);
  const browser = lines.filter((one) => one.meter === "browser_time");
  assert.deepEqual(browser, [
    { meter: "browser_time", model: null, provider: "browserbase", charged_by: null, quantity: 600, unit: "second", basis: "estimate", attempt: null, billable: false, absorbed: "create_race", usd: 0.02 },
    { meter: "browser_time", model: null, provider: "browserbase", charged_by: null, quantity: 60, unit: "second", basis: "estimate", attempt: null, billable: true, usd: 0.002 },
  ].sort((a, b) => Number(a.billable) - Number(b.billable)), "the raced browser's time on a line of its own; the run's own session's billable");
  assert.equal(micro(total.usd), micro(0.032), "the ledger's record is whole: total holds the absorbed time");
  assert.equal(micro(infraUsdOf(lines)), micro(0.02), "infra_usd is the absorbed time");
  const billed = lines.filter((one) => one.billable).reduce((sum, one) => sum + one.usd, 0);
  assert.equal(micro(billed), micro(0.012), "a bill of the billable lines leaves the raced browser's time out");
  assert.ok(lines.every((one) => one.absorbed === undefined || one.absorbed === "create_race"));
  assert.equal(lines.filter((one) => "absorbed" in one).length, 1, "absent on every other line");
});

test("a browser charge whose record sits in an end-of-run range the read leaves out, booked by a later claim: its line keeps the charge's seconds and its claim, read from the whole journal; a charge whose booking is left out with it adds none", () => {
  const ENDED = Date.UTC(2026, 10, 19, 10, 0, 0);
  const claimRow = (epoch, turn, journalFrom, claimedAt) => ({ runId: "run_1", epoch, turn, attempt: 1, cause: null, cut: null, runner: "r", from: epoch === 1 ? "queued" : "running", journalFrom, claimedAt });
  const attempts = [claimRow(1, 1, 1, ENDED - 900_000), claimRow(2, 2, 100, ENDED - 600_000)];
  const at = (from, entries) => entries.map((one, i) => ({ ...one, id: String(from + i) }));
  const charge = { tool: "browser", charged_by: "browserbase", seconds: 600, tag: "unheld:bb-raced", at: "2026-11-19T09:55:00.000Z", final: true };
  const learned = { tool: "browser", charged_by: "browserbase", seconds: 30, tag: "ar-learn", at: "2026-11-19T09:56:00.000Z", final: true };
  const round1 = at(1, [...keys(), ...reported(7, 1, "m", 0.01, usage(10, 1))]);
  // Round 1's end-of-run range: the raced browser's charge (its booking failed there), and a session the learning turn
  // opened, charged and booked inside it.
  const reflect = at(50, [e(1, "agentrun.browser_charged", charge), e(1, "agentrun.browser_charged", learned), ...paid(4, "browser", "browserbase", 0.001, { tool: "browser", tag: learned.tag, ref: "browser:ar-learn@2026-11-19T09:56:00.000Z/final" })]);
  // The follow-up claim's reopen books the raced charge.
  const followUp = at(100, [...paid(2, "browser", "browserbase", 0.02, { tool: "browser", tag: charge.tag, ref: "browser:unheld:bb-raced/final" }), ...reported(7, 2, "m", 0.01, usage(10, 1))]);
  const job = [...round1, ...followUp];
  const { lines } = usageLinesOf(job, undefined, new Map(), { rows: [], at: 0 }, attempts, [...round1, ...reflect, ...followUp]);
  const browser = lines.filter((one) => one.meter === "browser_time");
  assert.equal(browser.length, 1, JSON.stringify(browser));
  assert.equal(browser[0].quantity, 600, "the raced charge's seconds, from its record in the left-out range");
  assert.equal(browser[0].usd, 0.02);
  assert.equal(browser[0].absorbed, "create_race");
  assert.equal(browser[0].attempt, 1);
  // A booking a later attempt of the same turn wrote (a claim that took the run over) stays on the attempt whose claim
  // wrote the charge.
  const retried = [claimRow(1, 1, 1, ENDED - 900_000), { ...claimRow(1, 1, 100, ENDED - 600_000), attempt: 2 }];
  const again = usageLinesOf(job, undefined, new Map(), { rows: [], at: 0 }, retried, [...round1, ...reflect, ...followUp]).lines.filter((one) => one.meter === "browser_time" && one.absorbed === "create_race");
  assert.deepEqual(again.map((one) => [one.attempt, one.quantity]), [[1, 600]], JSON.stringify(again));
  // Read over the job alone, as before: the dollars stay, the seconds are unknown.
  assert.equal(usageLinesOf(job, undefined, new Map(), { rows: [], at: 0 }, attempts).lines.find((one) => one.meter === "browser_time").quantity, null);
});

test("the same attempt number on two logical turns keeps two cumulative groups", () => {
  const entries = keys();
  const a = reported(7, 1, "example/model", 0.03, usage(1, 1, 0, 0));
  const b = reported(7, 2, "example/model", 0.02, usage(1, 1, 0, 0));
  entries.push(...a, ...b);
  const attempts = [a, b].map(([first], i) => ({
    turn: i + 1, attempt: 1, epoch: 1 + i * 2, journalFrom: Number(first.id), claimedAt: i, from: "queued",
  }));
  const boundaries = [{ turnId: "first", afterEpoch: 0 }, { turnId: "second", afterEpoch: 1 }];
  const live = usageLinesOf(entries, undefined, undefined, undefined, attempts, entries, { boundaries });
  assert.deepEqual(live.lines.map(l => [l.turnId, l.attempt, l.usd]), [["first", 1, 0.03], ["second", 1, 0.02]]);
  const ordinary = usageLinesOf(entries, undefined, undefined, undefined, attempts);
  assert.equal(ordinary.lines.length, 1);
  assert.equal(Object.hasOwn(ordinary.lines[0], "turnId"), false);
});

test("operator-paid decisions cost the job $0.03 and add nothing to the customer bill", async () => {
  const { billableOfRead } = await import("../dist/store-view.js");
  const { infraUsdOf } = await import("../dist/run-usage.js");
  const entries = [...keys(), ...[1, 2, 3].flatMap(i => decision(i, "d" + i, 0.01))];
  const receipts = new Map([1, 2, 3].map(i => ["d" + i, { provider: "typesafe", cost_basis: "reported" }]));
  const { lines, total } = usageLinesOf(entries, undefined, receipts);
  assert.deepEqual(lines.map(line => [line.provider, line.usd, line.billable]), [["typesafe", 0.03, true]]);
  // Model the operator's classification at the line boundary. No absorbed tag is required.
  const operator = { ...lines[0], billable: false };
  assert.equal(operator.absorbed, undefined);
  const read = items => billableOfRead(total.usd, total.usd, infraUsdOf(items));
  assert.deepEqual(read(lines), { usd: 0.03, billable_usd: 0.03 });
  assert.deepEqual(read([operator]), { usd: 0.03, billable_usd: 0 });
  assert.deepEqual(read([{ ...operator, usd: null }]), { usd: 0.03, billable_usd: null });
});

test("only a matching bound entirely on excluded lines can give an exact bill", async () => {
  const { billAtBound } = await import("../dist/run-usage.js");
  const total = { usd: 0.33, upper_bound: true, so_far_usd: 0.13, unpriced: 1 };
  const retry = { usd: 0.2, upper_bound: true, so_far_usd: 0, unpriced: 1, billable: false };
  const paid = { usd: 0.1, billable: true };
  const absorbed = { usd: 0.03, billable: false, absorbed: "create_race" };
  const lines = [paid, retry, absorbed];
  assert.equal(billAtBound(total, { total, lines }), 0.1);
  assert.equal(billAtBound(total, { total, lines }, { total: { ...total, usd: 0.34 }, lines }), undefined,
    "matching grouped lines cannot override a different journal total");
  for (const changed of [{ usd: 0.34 }, { so_far_usd: 0.14 }, { unpriced: 2 }, { upper_bound: undefined }]) {
    assert.equal(billAtBound({ ...total, ...changed }, { total, lines }), undefined);
  }
  for (const other of [
    [paid, { ...retry, billable: true }, absorbed],
    [paid, { ...retry, usd: null }, absorbed],
    [paid, { ...retry, usd: 0.19 }, absorbed],
    [paid, { ...retry, upper_bound: undefined }, absorbed],
  ]) assert.equal(billAtBound(total, { total, lines: other }), undefined);
  const mixed = { ...total, so_far_usd: 0.03, unpriced: 2 };
  const alsoBound = { ...paid, upper_bound: true, so_far_usd: 0, unpriced: 1 };
  assert.equal(billAtBound(mixed, { total: mixed, lines: [alsoBound, retry, absorbed] }), undefined);
});

test("a retry bound with a learning turn reserves only the job when splitting the bill", async () => {
  const { billAtBound } = await import("../dist/run-usage.js");
  const { learningSpendOf } = await import("../dist/learning-cost.js");
  const job = {
    total: { usd: 1.6414, upper_bound: true, so_far_usd: 0.003, unpriced: 1 },
    lines: [{ usd: 1.6384, upper_bound: true, so_far_usd: 0, unpriced: 1, billable: false }, { usd: 0.003, billable: true }],
  };
  const total = { ...job.total, usd: 1.7414, so_far_usd: 0.103 };
  const all = { total, lines: [...job.lines, { usd: 0.1, billable: true }] };
  const billableUsd = billAtBound(total, job, all);
  assert.equal(billableUsd, 0.003);
  const spend = learningSpendOf({ capUsd: 100, usd: job.total.usd, billableUsd,
    lines: { compile: 0.1, followup: 0, shadow: 0, check: 0 } });
  assert.equal(spend.room_usd, 98.3586);
  assert.equal(spend.bill_usd, 0.103);
  assert.equal(billAtBound(total, job, { ...all, lines: job.lines }), undefined);
  assert.equal(billAtBound(total, job, { ...all, total: job.total }), undefined);
  assert.equal(billAtBound(total, { ...job, lines: all.lines }, all), undefined);
});

test("known lines reserve an absorbed browser charge once alongside an unpriced paid call", async () => {
  const { knownLinesOverStore } = await import("../dist/store-view.js");
  const entries = [
    ...keys(), ...reported(7, 1, "m", 0.01, usage(100, 10)),
    ...paid(1, "browser", "browserbase", 0.02, { tool: "browser", tag: "unheld:race" }),
    e(1, "agentrun.browser_charged", { tool: "browser", charged_by: "browserbase", seconds: 600, tag: "unheld:race" }),
    ...paid(2, "lookup", "tools", null),
  ];
  const { store } = snapshotStore(ended(), { entries, launch: {} });
  assert.deepEqual(await store.snapshot(s => knownLinesOverStore(s, "run_1")), { usd: 0.03, billable_usd: 0.01 });
});

test("a redirect cannot establish a zero bill from known lines whose only priced charge is absorbed", async () => {
  const { knownLinesOverStore } = await import("../dist/store-view.js");
  const { receiptDigest } = await import("../dist/runner/runner-ledger.js");
  const entries = [
    ...keys(),
    ...paid(1, "browser", "browserbase", 0.02, { tool: "browser", tag: "unheld:race" }),
    e(1, "agentrun.browser_charged", { tool: "browser", charged_by: "browserbase", seconds: 600, tag: "unheld:race" }),
    ...paid(2, "lookup", "tools", null),
  ];
  const elsewhere = { intended: receiptDigest("elsewhere-source"), observed: receiptDigest("elsewhere-destination"), usd: 0.1 };
  const read = (run, mismatches) => snapshotStore(run, { entries, launch: {} }).store
    .snapshot(s => knownLinesOverStore(s, "run_1", mismatches && { epoch: 1, reports: { committed: [], mismatches }, storedCeiling: false }));
  assert.deepEqual(await read(ended({ epoch: 1, costUsd: 0.02 })), { usd: 0.02, billable_usd: 0 }, "no redirect: the journal's own gap keeps its known lines");
  assert.equal(await read(ended({ epoch: 1, costUsd: 0.02 }), [elsewhere]), undefined, "the gross is 0.02, but the bill it leaves is 0");
  assert.deepEqual(await read(ended({ epoch: 1, costUsd: null }), [elsewhere]), { usd: 0.02, billable_usd: 0 }, "a journal gap with no stored figure keeps its known lines");
});

test("a redirect cannot establish a zero bill from known lines whose priced charge is a retried first attempt", async t => {
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { queued, storeOn } = await import("./store-helpers.mjs");
  const { knownLinesOverStore } = await import("../dist/store-view.js");
  const { receiptDigest, runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const { store } = await storeOn(t);
  const runId = "retried";
  await queued(store, runId);
  const append = async (claim, records, writes = []) => {
    const journal = store.journal(claim);
    for (const record of records) writes.push({ type: "entry", value: { ...record, id: await journal.mintId() } });
    await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  };
  const first = await store.claim(runId, "first", { leaseMs: 60_000 });
  await append(first, [...keys(), e(7, "runner.request", { turn: 1, model: "m", heldUsd: 1 }),
    e(7, "runner.turn", { turn: 1, usd: 0.3, bookedUsd: 0.3, usage: usage(3, 1), rule: "cut", cut: true })],
  [1, 7, 8, 9].map(n => ({ type: "conversation", value: { id: n } })));
  await store.release(first, { cut: "drain" });
  const next = await store.claim(runId, "second", { leaseMs: 60_000 });
  const tool = paid(1, "lookup", "tools", null);
  tool[1].data.awaitingCharge = { key: "lookup" };
  await store.settings.putIfAbsent(runnerLedgerKey(runId),
    { mismatches: [{ intended: receiptDigest("elsewhere-source"), observed: receiptDigest("elsewhere-destination"), usd: 0.1 }] }, undefined, next);
  await append(next, [e(7, "runner.request", { turn: 2, model: "m" }), e(7, "runner.turn", { turn: 2, usd: 0, bookedUsd: 0, usage: usage(1, 1), rule: "answered" }),
    ...tool, e(1, "agentrun.end", { status: "completed" })]);
  await store.runs.update(next, { state: "ended", outcome: "completed", costUsd: 0.3 });
  assert.equal(await store.snapshot(s => knownLinesOverStore(s, runId)), undefined,
    "the known lines cost 0.3 and bill nothing; an unrelated redirect leaves that zero unproven");
});

test("a retry bound including learning keeps an acknowledged tool charge beside a redirect", async t => {
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { queued, storeOn } = await import("./store-helpers.mjs");
  const { store } = await storeOn(t);
  const { paidPartsOverStore } = await import("../dist/store-view.js");
  const { receiptDigest } = await import("../dist/runner/runner-ledger.js");
  const first = [...keys(), e(7, "runner.request", { turn: 1, model: "m", heldUsd: 1 }),
    e(7, "runner.turn", { turn: 1, usd: null, bookedUsd: 1, cut: true, atMost: true, rule: "cut" })];
  const retry = reported(7, 2, "m", 0.25, usage(2, 1));
  const tool = (turn, key, usd) => {
    const records = paid(turn, "lookup", "tools", usd);
    records[1].data.awaitingCharge = { key };
    return records;
  };
  const entries = [...retry, ...tool(1, "source", 0.25), ...tool(2, "destination", 0.25), ...tool(3, "own", 0.125),
    e(9, "runner.charge", { turn: 2, key: "destination", usd: 0.25 }),
    e(9, "runner.charge", { turn: 3, key: "own", usd: 0.125 }),
    e(7, "agentrun.end-of-run.turn", { role: "person", requestId: "learn-reflect-1" }),
    ...reported(7, 3, "m", 0.5, usage(4, 1)), e(1, "agentrun.end", { status: "completed" })];
  const append = async (claim, records, conversations = []) => {
    const journal = store.journal(claim);
    const writes = conversations.map(id => ({ type: "conversation", value: { id } }));
    for (const record of records) writes.push({ type: "entry", value: { ...record, id: await journal.mintId() } });
    await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  };
  const own = receiptDigest("own");
  const reports = { committed: [], mismatches: [
    { intended: receiptDigest("source"), observed: receiptDigest("destination"), usd: 0.25, refused: true },
    { intended: own, observed: own, usd: 0.5 },
  ] };
  const read = async (runId, usd) => {
    await queued(store, runId);
    const initial = await store.claim(runId, "first", { leaseMs: 60_000 });
    await append(initial, first, [1, 7, 8, 9]);
    await store.release(initial, { cut: "drain" });
    const next = await store.claim(runId, "second", { leaseMs: 60_000 });
    await append(next, entries);
    await store.runs.update(next, { state: "ended", outcome: "completed", costUsd: usd, costUpperBound: true });
    const { epoch } = await store.runs.get(runId);
    return store.snapshot(s => paidPartsOverStore(s, runId, undefined,
      { usd, upper_bound: true, so_far_usd: usd - 1, unpriced: 1 }, { epoch, reports, storedCeiling: false }));
  };
  const parts = await read("current", 2.375);
  assert.equal(parts.tools_usd, 0.625);
  assert.equal((await read("stale", 2.75)).exactBill, undefined, "a stale bound using the runner amount proves no bill");
  assert.deepEqual(parts.exactBill, { usd: 1.875, billable_usd: 0.875 });
});

// Keep the retry, the job's other bookings and a separate learning turn in one stored bound.
async function retryBill(t, extra, prepare, learning = [], { streamed = false, duplicate = false, served } = {}) {
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { queued, storeOn } = await import("./store-helpers.mjs");
  const { runCostOverStore } = await import("../dist/store-view.js");
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  const { store } = served ?? await storeOn(t);
  const runId = "retry";
  await queued(store, runId);
  const append = async (claim, records, writes = []) => {
    const journal = store.journal(claim);
    for (const record of records) writes.push({ type: "entry", value: { ...record, id: await journal.mintId() } });
    await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  };
  const first = await store.claim(runId, "first", { leaseMs: 60_000 });
  const cut = () => e(7, "runner.turn", { turn: 1, usd: null, bookedUsd: 1, cut: true, atMost: true, rule: "cut" });
  await append(first, [...keys(), e(7, "runner.request", { turn: 1, model: "m", heldUsd: 1 }),
    cut()],
  [1, 7, 8, 9].map(id => ({ type: "conversation", value: { id } })));
  await store.release(first, { cut: "drain" });
  const next = await store.claim(runId, "second", { leaseMs: 60_000 });
  const retry = reported(7, 2, "m", 0.25, usage(2, 1));
  if (streamed) Object.assign(retry[1].data, { rule: "stopped", usd: null, streamed: true });
  const reflection = learning === null ? [] : [
    e(7, "agentrun.end-of-run.turn", { role: "person", requestId: "learn-reflect-1" }), ...learning,
    ...reported(7, 3, "m", 0.5, usage(4, 1))];
  await append(next, [...(duplicate ? [cut()] : []), ...retry, ...await prepare(store, next),
    ...reflection, e(1, "agentrun.end", { status: "completed" })]);
  const usd = (learning === null ? 1.25 : 1.75) + extra;
  await store.runs.update(next, { state: "ended", outcome: "completed", costUsd: usd, costUpperBound: true });
  const bound = { usd, upper_bound: true, so_far_usd: usd - 1, unpriced: 1 };
  const parts = await runCostOverStore(store, runId, usd, undefined, false, undefined, bound);
  return { store, runId, parts, usage: await runUsageOverStore(store, runId) };
}

test("an exact retry bill beside a learning turn reports only the job's known part", async t => {
  const { serve } = await import("./support.mjs");
  const served = await serve(t, { runner: false });
  const { runId, parts, usage } = await retryBill(t, 0, () => [], [], { served });
  assert.deepEqual(parts.exactBill, { usd: 1.25, billable_usd: 0.25 });
  assert.equal(usage.total.so_far_usd, 0.25, "usage reads the job alone");
  const { cost } = (await served.api("GET", `/runs/${runId}`)).body;
  assert.equal(cost.usd, null);
  assert.equal(cost.billable_usd, 0.25);
  assert.equal(cost.so_far_usd, 0.25, "the learning turn is not also part of the job");
  assert.equal(cost.unpriced, 1);
});

test("a retry after a duplicate cut has just one hold to prove", async t => {
  const { parts, usage } = await retryBill(t, 0, () => [], [], { duplicate: true });
  assert.equal(usage.total.unpriced, 1);
  assert.deepEqual(parts.exactBill, { usd: 1.25, billable_usd: 0.25 });
});

for (const actual of [0.125, null]) test(`a streamed retry cannot certify a bound missing a host decision (${actual})`, async t => {
  const { jevAllowance } = await import("../dist/runner/jev-allowance.js");
  const { parts, usage } = await retryBill(t, 0, async (store, claim) => {
    const settle = await jevAllowance(store, claim, {}, assert.fail)(0.125);
    await settle(actual, true);
    return [];
  }, [], { streamed: true });
  assert.equal(usage.lines.find(l => l.charged_by === "typesafe").usd, actual);
  assert.equal(parts.exactBill, undefined);
});

test("a job with an unpriced tool keeps its journal split for a same-receipt mismatch", async t => {
  const { paidPartsOverStore } = await import("../dist/store-view.js");
  const { receiptDigest, runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const { store, runId } = await retryBill(t, 0.125, async (store, claim) => {
    const tool = paid(1, "lookup", "tools", null);
    tool[1].data.awaitingCharge = { key: "lookup" };
    const id = receiptDigest("lookup");
    const mismatches = [{ intended: id, observed: id, usd: 0.125 }];
    await store.settings.putIfAbsent(runnerLedgerKey(claim.runId), { mismatches }, undefined, claim);
    return tool;
  });
  const parts = await store.snapshot(s => paidPartsOverStore(s, runId));
  assert.equal(parts.tools_usd, 0.125);
  assert.equal(parts.absorbed_usd, null, "a same-receipt amount cannot complete the journal's absorbed split");
});

for (const other of ["confirmed", "pending"]) test(`an unrelated ${other} redirect does not let a same-receipt amount complete an unpriced tool's split`, async t => {
  const { paidPartsOverStore } = await import("../dist/store-view.js");
  const { receiptDigest, runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const { store, runId } = await retryBill(t, 0.125, async (store, claim) => {
    const tool = paid(1, "lookup", "tools", null);
    tool[1].data.awaitingCharge = { key: "lookup" };
    const id = receiptDigest("lookup");
    const elsewhere = { intended: receiptDigest("elsewhere-source"), observed: receiptDigest("elsewhere-destination"), usd: 0.1 };
    const row = other === "confirmed"
      ? { mismatches: [{ intended: id, observed: id, usd: 0.125 }, elsewhere] }
      : { mismatches: [{ intended: id, observed: id, usd: 0.125 }], pendingRedirects: [elsewhere] };
    await store.settings.putIfAbsent(runnerLedgerKey(claim.runId), row, undefined, claim);
    return tool;
  });
  const parts = await store.snapshot(s => paidPartsOverStore(s, runId));
  assert.equal(parts.tools_usd, 0.125);
  assert.equal(parts.absorbed_usd, null, "only a redirect from the unpriced call itself prices it");
});

// A job's lookup booked at 0.25 that the runner reported at 0.125, beside a late paid call. Only a job call with no
// price but the runner's lets the runner's amount price the lookup. A learning turn's call with no price moves the
// learning receipts' disagreements to the runner's amounts, never the job's. A refused redirect still prices its source.
// Each stored bound reads one lookup price on every path: the bound, the tools split and GET.
const exactAt = { usd: 1.5, billable_usd: 0.5 };
for (const [where, proven] of [
  ["only a learning turn has a call with no price", 2.125],
  ["the job has a call with no price", 2],
  ["no call lacks a price", 2.125],
  ["only a learning turn lacks a price, the lookup agreed", 2.125],
  ["only a learning turn lacks a price, its report a refused redirect", 2.125],
]) for (const usd of [2, 2.125, 2.25, 2.5, 3, 3.75]) test(`a stored bound of ${usd} reads one lookup price on every path: ${where}`, async t => {
  const { paidPartsOverStore } = await import("../dist/store-view.js");
  const { receiptDigest, runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const { serve } = await import("./support.mjs");
  const served = await serve(t, { runner: false });
  const inJob = where.startsWith("the job");
  const lookup = paid(1, "lookup", "tools", 0.25);
  const late = paid(2, "late", "tools", where.startsWith("no call") ? 0.125 : null);
  lookup[1].data.awaitingCharge = { key: "lookup" };
  late[1].data.awaitingCharge = { key: "late" };
  const { store, runId, parts } = await retryBill(t, usd - 1.75, async (store, claim) => {
    const keys = where.endsWith("agreed") ? ["late"] : ["lookup", "late"];
    const mismatches = keys.map(key => ({ intended: receiptDigest(key), observed: receiptDigest(key), usd: 0.125 }));
    // The late call's report landed on another receipt, which refused it: the runner's amount still prices the call.
    if (where.endsWith("refused redirect")) mismatches[1] = { intended: receiptDigest("late"), observed: receiptDigest("elsewhere"), usd: 0.125, refused: true };
    await store.settings.putIfAbsent(runnerLedgerKey(claim.runId), { mismatches }, undefined, claim);
    return inJob ? [...lookup, ...late] : lookup;
  }, inJob ? [] : late, { served });
  // The bound proves a bill only where it prices the lookup as the tools split does.
  assert.deepEqual(parts.exactBill, usd === proven ? exactAt : undefined);
  assert.equal(parts.tools_usd, 0.25);
  // The bill's tools part: what it bills less the retried model turn (0.25).
  if (parts.exactBill) assert.equal(parts.exactBill.billable_usd - 0.25, parts.tools_usd);
  assert.equal((await store.snapshot(s => paidPartsOverStore(s, runId))).tools_usd, parts.tools_usd, "the read without a bound");
  const { cost } = (await served.api("GET", `/runs/${runId}`)).body;
  assert.equal(cost.tools_usd, parts.tools_usd, "GET /runs");
});

// A second learning receipt with a price of its own that the runner reported apart (booked 0.25, reported 0.125), beside
// the learning call with no price. While only learning has a call with no price, every learning receipt with a
// disagreement takes the runner's amount, not only that call's, so the bound that proves the bill counts this one at
// 0.125: 2.25, never 2.375. The job's lookup keeps its acknowledged 0.25 either way.
for (const usd of [2.125, 2.25, 2.375]) test(`a stored bound of ${usd} prices every disagreeing learning receipt at the runner's amount`, async t => {
  const { paidPartsOverStore } = await import("../dist/store-view.js");
  const { receiptDigest, runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const { serve } = await import("./support.mjs");
  const served = await serve(t, { runner: false });
  const tool = (turn, key, price) => {
    const records = paid(turn, key, "tools", price);
    records[1].data.awaitingCharge = { key };
    return records;
  };
  const { store, runId, parts } = await retryBill(t, usd - 1.75, async (store, claim) => {
    const mismatches = ["lookup", "late", "priced"].map(key => ({ intended: receiptDigest(key), observed: receiptDigest(key), usd: 0.125 }));
    await store.settings.putIfAbsent(runnerLedgerKey(claim.runId), { mismatches }, undefined, claim);
    return tool(1, "lookup", 0.25);
  }, [...tool(2, "late", null), ...tool(3, "priced", 0.25)], { served });
  assert.deepEqual(parts.exactBill, usd === 2.25 ? exactAt : undefined);
  assert.equal(parts.tools_usd, 0.25);
  assert.equal((await store.snapshot(s => paidPartsOverStore(s, runId))).tools_usd, parts.tools_usd, "the read without a bound");
  const { cost } = (await served.api("GET", `/runs/${runId}`)).body;
  assert.equal(cost.tools_usd, parts.tools_usd, "GET /runs");
});

for (const where of ["learning turn", "job", "job without learning"]) test(`a retry bound checks the only missing tool price in the ${where}`, async t => {
  const learning = where === "learning turn";
  const { receiptDigest, runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const tool = paid(1, "lookup", "tools", null);
  tool[1].data.awaitingCharge = { key: "lookup" };
  const { parts } = await retryBill(t, 0.125, async (store, claim) => {
    const id = receiptDigest("lookup");
    const mismatches = [{ intended: id, observed: id, usd: 0.125 }];
    await store.settings.putIfAbsent(runnerLedgerKey(claim.runId), { mismatches }, undefined, claim);
    return learning ? [] : tool;
  }, learning ? tool : where === "job" ? [] : null);
  assert.equal(parts.tools_usd, learning ? 0 : 0.125);
  assert.deepEqual(parts.exactBill, learning ? { usd: 1.25, billable_usd: 0.25 } : { usd: 1.375, billable_usd: 0.375 });
});

for (const where of ["job", "learning", "both"]) for (const billable of [false, true]) test(`a retry bill follows the decision receipt and operator payer (billable: ${billable}, ${where})`, async t => {
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { decisionKey } = await import("../dist/workflow/decisions.js");
  const { jevAllowance } = await import("../dist/runner/jev-allowance.js");
  const count = where === "both" ? 2 : 1;
  const learning = where === "job" ? [] : decision(count, "d" + count, 0.125);
  const { parts, usage } = await retryBill(t, count * 0.125, async (store, claim) => {
    const reserve = jevAllowance(store, claim, {}, assert.fail);
    const journal = store.journal(claim);
    const doc = async (kind, value, key) => ({ type: "document.create", record: { id: await journal.mintId(), kind,
      scope: { kind: "session" }, history: "latest", fork: "asOf", ...(key && { key }) }, content: { kind: "base", version: 1, value } });
    const writes = [await doc("agentrun.decisions.count", { count })];
    for (let i = 0; i < count; i++) {
      const settle = await reserve(0.125);
      await settle(0.125, billable);
      writes.push(await doc("agentrun.decisions", { decision_id: "d" + (i + 1), provider: "jev", model: "jev-1.14.0" }, decisionKey(i)));
    }
    await commitWrites(journal, writes, BACKGROUND_CONTEXT);
    return where === "learning" ? [] : decision(1, "d1", 0.125);
  }, learning);
  assert.equal(usage.lines.find(l => l.charged_by === "typesafe").billable, billable);
  assert.deepEqual(parts.exactBill, where === "learning"
    ? { usd: 1.25, billable_usd: 0.25 }
    : { usd: 1.375, billable_usd: billable ? 0.375 : 0.25 });
});

for (const split of [true, false]) test(`a matching bound assigns a host-only decision only without a learning turn (split: ${split})`, async t => {
  const { jevAllowance } = await import("../dist/runner/jev-allowance.js");
  const { parts, usage } = await retryBill(t, 0.125, async (store, claim) => {
    const settle = await jevAllowance(store, claim, {}, assert.fail)(0.125);
    await settle(0.125, true);
    return [];
  }, split ? [] : null);
  assert.equal(usage.lines.find(l => l.charged_by === "typesafe").usd, 0.125);
  assert.deepEqual(parts.exactBill, split ? undefined : { usd: 1.375, billable_usd: 0.375 });
});

const memorySiblings = ["copy", "copy without vcpu", "provider", "ref", "tag", "no tag", "no provider", "lookup", "other session"];
for (const { name, workerMs, duration = 1_000, tags = [], firstRequest, sibling, before, lookup, learner = "measured", legacy, unknownMemory, free, short, expect } of [
  { name: "learning only", expect: 0.25 },
  { name: "zero duration", workerMs: 0, duration: 0, expect: 0.25 },
  { name: "zero duration with unknown memory", workerMs: 0, duration: 0, unknownMemory: true },
  { name: "zero duration with recorded time", workerMs: 1, duration: 0 },
  { name: "covered pair", workerMs: 1_000, tags: ["vcpu", "memory"], expect: 0.375 },
  { name: "unbooked", workerMs: 0 },
  { name: "partial", workerMs: 999, tags: ["vcpu", "memory"] },
  { name: "memory ends early", workerMs: 1_000, tags: ["vcpu", "memory"], short: true },
  { name: "unknown memory", workerMs: 1_000, tags: ["vcpu"], unknownMemory: true },
  { name: "unknown quantity with a price", workerMs: 1_000, tags: ["vcpu", "memory"], unknownMemory: true },
  { name: "missing memory", workerMs: 1_000, tags: ["vcpu"] },
  { name: "unmetered", workerMs: 0, free: true, expect: 0.25 },
  { name: "booking only", tags: ["vcpu", "memory"], learner: "booking only", expect: 0.375 },
  { name: "legacy worker", workerMs: 1_000, tags: ["vcpu", "memory"], legacy: true, learner: "none", expect: 0.375 },
  { name: "worker only", workerMs: 1_000, tags: ["vcpu", "memory"], learner: "none", expect: 0.375 },
  { name: "lookup on another turn", workerMs: 1_000, tags: ["vcpu", "memory"], learner: "none", lookup: true, expect: 0.4375 },
  { name: "shared charge only", workerMs: 1_000, firstRequest: "vcpu", tags: ["memory"], learner: "booking only" },
  { name: "shared charge then vcpu", workerMs: 1_000, firstRequest: "vcpu", tags: ["memory", "vcpu"], learner: "booking only" },
  { name: "shared charge then memory", workerMs: 1_000, firstRequest: "memory", tags: ["vcpu", "memory"], learner: "booking only" },
  ...memorySiblings.flatMap(sibling => [true, false].map(before => ({
    name: `${sibling} ${before ? "before" : "after"} memory`, workerMs: 1_000, learner: "booking only", sibling, before,
    tags: sibling === "copy without vcpu" ? ["memory"] : ["memory", "vcpu"], expect: sibling === "copy" ? 0.375 : undefined,
  }))),
  { name: "worker plus learner booking", workerMs: 1_000, tags: ["vcpu", "memory"], learner: "booking only", expect: 0.375 },
  { name: "another computer's memory", workerMs: 1_000, tags: ["vcpu"], learner: "booking only" },
  { name: "another computer's charges", workerMs: 1_000, learner: "booking only" },
]) test(`a computer booked during learning cannot cover another computer in the job (${name})`, async t => {
  const { T0 } = await import("./store-helpers.mjs");
  const charge = (turn, box, tag) => paid(turn, "compute", "e2b", 0.0625, {
    tool: "compute", tag, owed: true,
    ...(legacy ? {} : { ref: `compute:e2b:${box}:${tag}@${T0}-${T0 + (short && turn === 2 ? 999 : 1_000)}` }),
  });
  const learning = learner === "none" ? [] : [...charge(3, "learner", "vcpu"), ...charge(4, "learner", "memory")];
  const extra = tags.length * 0.0625 + (learner === "none" ? 0 : 0.125) + (lookup ? 0.0625 : 0);
  const { parts } = await retryBill(t, extra, async (store, claim) => {
    const measure = async (providerId, ms, memoryMb, provider = "e2b") => {
      await store.computerIntervals.opened({ runId: claim.runId, provider, providerId, kind: "sandbox",
        gpuType: null, gpuCount: null, cpus: 2, memoryMb, diskGb: null, startedAt: T0 });
      await store.computerIntervals.ended(provider, providerId, T0 + (providerId === "worker" ? duration : 1_000));
      if (ms) await store.computerIntervals.booked(provider, providerId, ms);
    };
    if (workerMs !== undefined) await measure("worker", workerMs, unknownMemory ? null : 1024, free ? "docker" : "e2b");
    if (learner === "measured") await measure("learner", 1_000, 1024);
    const records = tags.flatMap((tag, i) => charge(i + 1, "worker", tag));
    if (lookup) records.push(...paid(5, "lookup", "tools", 0.0625));
    if (firstRequest) records.unshift(charge(1, "worker", firstRequest)[0]);
    if (sibling) {
      const [request] = charge(1, "worker", "memory");
      if (sibling === "provider") request.data.charged_by = "other";
      if (sibling === "ref") request.data.ref = charge(1, "other", "memory")[0].data.ref;
      if (sibling === "tag") request.data.tag = "vcpu";
      if (sibling === "no tag") delete request.data.tag;
      if (sibling === "no provider") delete request.data.charged_by;
      if (sibling === "lookup") request.data = paid(1, "lookup", "tools", 0.0625)[0].data;
      if (sibling === "other session") { request.conversationId = 8; request.data.tag = "vcpu"; }
      records.splice(before ? 0 : 1, 0, request);
    }
    return records;
  }, learning);
  assert.deepEqual(parts.exactBill, expect === undefined ? undefined : { usd: 1 + expect, billable_usd: expect });
});

for (const booked of [true, false]) for (const split of [true, false]) test(`a retry bill checks measured computer time against usage (booked: ${booked}, split: ${split})`, async t => {
  const { T0 } = await import("./store-helpers.mjs");
  const { parts, usage } = await retryBill(t, booked ? 0.125 : 0, async (store, claim) => {
    await store.computerIntervals.opened({ runId: claim.runId, provider: "e2b", providerId: "box", kind: "sandbox",
      gpuType: null, gpuCount: null, cpus: 2, memoryMb: 1024, diskGb: null, startedAt: T0 });
    await store.computerIntervals.ended("e2b", "box", T0 + 1_000);
    if (!booked) return [];
    await store.computerIntervals.booked("e2b", "box", 1_000);
    return ["vcpu", "memory"].flatMap((tag, i) => paid(i + 1, "compute", "e2b", 0.0625, { tool: "compute", tag, owed: true }));
  }, split ? [] : null);
  assert.deepEqual(usage.lines.filter(l => l.meter === "compute_time").map(l => l.usd), booked ? [0.0625, 0.0625] : [null, null]);
  if (booked) {
    assert.equal(usage.total.usd, 1.375);
    assert.deepEqual(parts.exactBill, { usd: usage.total.usd, billable_usd: 0.375 });
  } else assert.equal(parts.exactBill, undefined, "unpriced computer time prevents an exact bill");
});

test("a redirected estimate cannot prove a retry bill without the destination's own report", async t => {
  const { receiptDigest, runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const { parts, usage } = await retryBill(t, 0.5, async (store, claim) => {
    const source = paid(1, "lookup", "tools", 0.25);
    source[1].data.awaitingCharge = { key: "source", ceilingUsd: 0.25 };
    const destination = paid(2, "lookup", "tools", null);
    destination[1].data.awaitingCharge = { key: "destination" };
    const mismatch = { intended: receiptDigest("source"), observed: receiptDigest("destination"), usd: 0.25 };
    await store.settings.putIfAbsent(runnerLedgerKey(claim.runId), { mismatches: [mismatch] }, undefined, claim);
    return [...source, ...destination, e(9, "runner.charge", { turn: 2, key: "destination", usd: 0.25 })];
  });
  assert.equal(usage.lines.find(l => l.meter === "tools").usd, null);
  assert.equal(parts.exactBill, undefined);
  assert.deepEqual(usage.total, { usd: null, so_far_usd: 0.5, unpriced: 2 });
  assert.equal(parts.absorbed_usd, null);
  assert.equal(parts.all.usd, 2.25);
  assert.equal(parts.tools_usd, 0.25, "the tool split undoes the confirmed copy on the destination, which has no price of its own");
});

test("each concurrent cut needs its own priced retry on a later attempt", async () => {
  const { paidPartsOverStore } = await import("../dist/store-view.js");
  const read = async (prices, { duplicate = false, cutAttempts = [1, 1] } = {}) => {
    const entries = [...keys()];
    const rows = [];
    const attempts = Math.max(...prices, ...cutAttempts);
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const batch = [];
      prices.forEach((at, i) => {
        if (at !== attempt) return;
        const pair = reported(7, cutAttempts.length + 1 + i, "m", 0.25, usage(2, 1));
        batch.push(...pair);
        if (duplicate) batch.push(e(7, "runner.turn", pair[1].data));
      });
      const cuts = cutAttempts.flatMap((at, i) => at === attempt ? [i + 1] : []);
      for (const turn of cuts) batch.push(e(7, "runner.request", { turn, model: "m", heldUsd: 1 }));
      for (const turn of cuts) batch.push(e(7, "runner.turn", { turn, usd: null, bookedUsd: 1, cut: true, atMost: true, rule: "cut" }));
      rows.push({ epoch: attempt, turn: 1, attempt, journalFrom: Number(batch[0].id) });
      entries.push(...batch);
    }
    const soFar = prices.length * 0.25;
    const bound = { usd: cutAttempts.length + soFar, upper_bound: true, so_far_usd: soFar, unpriced: cutAttempts.length };
    const { store } = snapshotStore(ended({ costAtMostUsd: bound.usd }), { entries, launch: {} });
    const parts = await store.snapshot(s => paidPartsOverStore({ ...s, runAttempts: { forRun: async () => rows } },
      "run_1", undefined, bound));
    return parts.exactBill;
  };
  assert.equal(await read([2]), undefined, "one resend cannot prove two cuts");
  assert.equal(await read([2], { duplicate: true }), undefined, "a duplicate booking is still one resend");
  assert.equal(await read([2, 2, 3], { cutAttempts: [1, 2, 2] }), undefined, "only one price follows the last two cuts");
  assert.equal(await read([3], { cutAttempts: [1, 2] }), undefined, "serial cuts still need distinct prices");
  assert.equal(await read([1, 2]), undefined, "a price on the cut attempt cannot prove a resend");
  const exact = { usd: 2.5, billable_usd: 0.5 };
  assert.deepEqual(await read([2, 2]), exact);
  assert.deepEqual(await read([2, 3], { cutAttempts: [1, 2] }), exact, "the later cut needs the last price");
});

test("a priced request proves a resend only in the cut session and logical turn", async () => {
  const { paidPartsOverStore } = await import("../dist/store-view.js");
  const first = [...keys(), e(7, "runner.request", { turn: 1, model: "m", heldUsd: 1 }),
    e(7, "runner.turn", { turn: 1, usd: null, bookedUsd: 1, cut: true, atMost: true, rule: "cut" })];
  const read = async (conversation, turn, stop) => {
    const next = reported(conversation, 2, "m", 0.25, usage(2, 1));
    if (stop) Object.assign(next[1].data, { rule: "stopped", usd: null, ...stop });
    const entries = [...first, ...next];
    const rows = [
      { epoch: 1, turn: 1, attempt: 1, from: "queued", journalFrom: Number(first[0].id) },
      { epoch: 2, turn: 1, attempt: 2, journalFrom: Number(next[0].id) },
      ...(turn === 1 ? [] : [{ epoch: 3, turn, attempt: 1, journalFrom: Number(next[0].id) }]),
    ];
    const { store } = snapshotStore(ended({ costAtMostUsd: 1.25 }), { entries, launch: {} });
    const bound = { usd: 1.25, upper_bound: true, so_far_usd: 0.25, unpriced: 1 };
    const parts = await store.snapshot(s => paidPartsOverStore({ ...s, runAttempts: { forRun: async () => rows } },
      "run_1", undefined, bound));
    return parts.exactBill;
  };
  assert.deepEqual(await read(7, 1), { usd: 1.25, billable_usd: 0.25 });
  assert.deepEqual(await read(7, 1, { streamed: true }), { usd: 1.25, billable_usd: 0.25 });
  assert.equal(await read(7, 1, { atMost: true }), undefined);
  assert.equal(await read(7, 1, {}), undefined);
  assert.equal(await read(8, 1), undefined, "a different session cannot answer for the cut");
  assert.equal(await read(7, 2), undefined, "a follow-up cannot answer for an earlier turn");
});

// One operator-aware pass counts each line no customer pays for once: a retried request, an operator-settled
// decision, or both at once. The first claim's work is a retry once a second claim takes the turn.
async function carryRun(t, { retry = true, decision: where, billable = false, unpriced = false } = {}) {
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { decisionKey } = await import("../dist/workflow/decisions.js");
  const { jevAllowance } = await import("../dist/runner/jev-allowance.js");
  const { journalRecords } = await import("../dist/runner/journal-reader.js");
  const { queued, storeOn } = await import("./store-helpers.mjs");
  const { store } = await storeOn(t);
  const runId = "carry";
  await queued(store, runId);
  const append = async (claim, records, writes = []) => {
    const journal = store.journal(claim);
    for (const record of records) writes.push({ type: "entry", value: { ...record, id: await journal.mintId() } });
    await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  };
  // A host-settled Jev decision at $0.125, its receipt in the journal, the operator's payer rule `billable`.
  const settled = async (claim, cutAt = false) => {
    const reserve = jevAllowance(store, claim, {}, assert.fail);
    const journal = store.journal(claim);
    const doc = async (kind, value, key) => ({ type: "document.create", record: { id: await journal.mintId(), kind,
      scope: { kind: "session" }, history: "latest", fork: "asOf", ...(key && { key }) }, content: { kind: "base", version: 1, value } });
    const settle = await reserve(0.125);
    await settle(0.125, billable);
    await commitWrites(journal, [await doc("agentrun.decisions.count", { count: 1 }),
      await doc("agentrun.decisions", { decision_id: "d1", provider: "jev", model: "jev-1.14.0" }, decisionKey(0))], BACKGROUND_CONTEXT);
    // In the claim a later one redid, the decision was cut at its settled figure: a retry the operator also settled.
    return cutAt ? [e(8, "runner.request", { turn: 2, model: "decision:d1" }), e(8, "runner.turn", { turn: 2, usd: 0.125, bookedUsd: 0.125, cut: true, rule: "cut" })]
      : decision(2, "d1", 0.125);
  };
  const first = await store.claim(runId, "first", { leaseMs: 60_000 });
  await append(first, keys(), [1, 7, 8, 9].map(id => ({ type: "conversation", value: { id } })));
  // The first claim's model request was cut at $0.25. A second claim sends it again, so the first send is a retry.
  const sent = retry ? [e(7, "runner.request", { turn: 1, model: "m" }), e(7, "runner.turn", { turn: 1, usd: 0.25, bookedUsd: 0.25, cut: true, rule: "cut" })]
    : reported(7, 1, "m", 0.25, usage(2, 1));
  await append(first, [...sent, ...(where === "first" ? await settled(first, true) : [])]);
  let next = first;
  if (retry) {
    await store.release(first, { cut: "drain" });
    next = await store.claim(runId, "second", { leaseMs: 60_000 });
  }
  await append(next, [...reported(7, 3, "m", 0.5, usage(4, 1)), ...(where === "last" ? await settled(next) : []),
    ...(unpriced ? [e(9, "runner.request", { turn: 4, model: "paid:img", paid: true, charged_by: "fal" })] : []),
    e(1, "agentrun.end", { status: "completed" })]);
  const { runUsageOverStore } = await import("../dist/run-usage.js");
  // What the run's requests and decision cost; an unpriced call leaves it a bound.
  const usd = 0.75 + (where ? 0.125 : 0);
  await store.runs.update(next, { state: "ended", outcome: "completed", costUsd: usd, ...(unpriced && { costUpperBound: true }) });
  const entries = async () => (await journalRecords(store.readJournal(runId), BACKGROUND_CONTEXT)).entries;
  return { store, runId, usage: await runUsageOverStore(store, runId), entries };
}

const nonBillable = lines => lines.filter(l => !l.billable).map(l => [l.charged_by ?? l.model ?? l.provider, l.usd]);

for (const where of ["first", "last"]) test(`a retried run's operator-settled decision is excluded from the bill once (${where} claim)`, async t => {
  const { runCostOverStore, billableOfRead } = await import("../dist/store-view.js");
  const { usage, store, runId } = await carryRun(t, { decision: where });
  assert.equal(usage.total.usd, 0.875);
  // The first claim's request is a retry. A decision settled there is non-billable twice over, and is still one line.
  assert.deepEqual(nonBillable(usage.lines).map(([, usd]) => usd).sort(), [0.125, 0.25]);
  assert.equal(usage.infra_usd, 0.375);
  const parts = await runCostOverStore(store, runId, usage.total.usd);
  assert.equal(parts.absorbed_usd, 0.375, "each non-billable line once");
  const { billable_usd } = billableOfRead(usage.total.usd, usage.total.usd, parts.absorbed_usd);
  assert.equal(billable_usd, 0.5);
  assert.equal(billable_usd + parts.absorbed_usd, usage.total.usd);
});

test("an operator run whose Jev decision the operator settled as not billable leaves it off the bill exactly once", async t => {
  const { runCostOverStore, billableOfRead } = await import("../dist/store-view.js");
  const { usage, store, runId } = await carryRun(t, { retry: false, decision: "last" });
  const jev = usage.lines.filter(l => l.meter === "tokens" && l.provider === "jev");
  assert.deepEqual(jev.map(l => [l.usd, l.billable, l.absorbed, l.charged_by]), [[0.125, false, undefined, "typesafe"]]);
  assert.equal(usage.total.usd, 0.875);
  const parts = await runCostOverStore(store, runId, usage.total.usd);
  assert.equal(parts.absorbed_usd, 0.125);
  const { billable_usd } = billableOfRead(usage.total.usd, usage.total.usd, parts.absorbed_usd);
  assert.equal(billable_usd + parts.absorbed_usd, usage.total.usd);
  assert.equal(billable_usd, 0.75);
});

test("a retry-only run with nothing absorbed and no operator excludes its retried request from the bill", async t => {
  const { paidForCost } = await import("../dist/run-usage.js");
  const { runCostOverStore } = await import("../dist/store-view.js");
  const { usage, store, runId, entries } = await carryRun(t);
  assert.deepEqual(nonBillable(usage.lines), [["m", 0.25]]);
  // Its own attempts read: no hold and no operator still need both claims to see the retry.
  const direct = await paidForCost(store, runId, await entries());
  assert.equal(direct.absorbed_usd, 0.25);
  assert.equal((await runCostOverStore(store, runId, usage.total.usd)).absorbed_usd, 0.25);
});

test("known lines leave out only the unpriced call: the retry and the operator decision count once each", async t => {
  const { paidForCost } = await import("../dist/run-usage.js");
  const { knownLinesOverStore } = await import("../dist/store-view.js");
  const { usage, store, runId, entries } = await carryRun(t, { decision: "last", unpriced: true });
  assert.deepEqual(nonBillable(usage.lines).map(([name, usd]) => [name, usd]).sort(), [["fal", null], ["m", 0.25], ["typesafe", 0.125]].sort());
  assert.deepEqual(await knownLinesOverStore(store, runId), { usd: 0.875, billable_usd: 0.5 });
  const all = await entries();
  assert.equal((await paidForCost(store, runId, all, undefined, { leaving: "cut_unpriced" })).absorbed_usd, 0.375);
  assert.equal((await paidForCost(store, runId, all)).absorbed_usd, null, "the unpriced call has no figure");
});

test("the stopped requests' cached tokens are summed on their line, a count alone, and absent when none was counted", () => {
  const stop = (turn, extra = {}) => [e(7, "runner.request", { turn, model: "m" }), e(7, "runner.turn", { turn, usd: null, bookedUsd: 0.02, rule: "stopped", streamed: true, ...extra })];
  const of = (...entries) => line(usageLinesOf([...keys(), ...entries.flat()]).lines, "tokens", "m");
  const counted = of(reported(7, 1, "m", 0.01, usage(10, 1, 500)), stop(2, { stoppedCachedTokens: 4_000 }), stop(3), stop(4, { stoppedCachedTokens: 96 }));
  assert.deepEqual([counted.stopped_requests, counted.stopped_cached_tokens, micro(counted.stopped_usd)], [3, 4_096, micro(0.06)]);
  assert.equal(counted.tokens.cache_read, 500, "never among the tokens the provider reported");
  assert.ok(!("stopped_cached_tokens" in of(stop(1))), "none counted: absent");
  assert.ok(!("stopped_cached_tokens" in of(stop(1, { stoppedCachedTokens: "4000" }))), "no count: absent");
});

const stoppedAt = (turn, extra = {}) => [e(7, "runner.request", { turn, model: "m" }), e(7, "runner.turn", { turn, usd: null, bookedUsd: 0.02, rule: "stopped", streamed: true, ...extra })];
const linesOf = (...entries) => usageLinesOf([...keys(), ...entries.flat()]);

test("stopped_usd takes what a stop used where its record says it, else its figure; usd keeps every figure", () => {
  // One record from before stoppedCostUsd, one with it.
  const counted = line(linesOf(stoppedAt(1), stoppedAt(2, { stoppedCostUsd: 0.005 })).lines, "tokens", "m");
  assert.deepEqual([counted.stopped_requests, micro(counted.usd), micro(counted.stopped_usd)], [2, micro(0.04), micro(0.025)]);
  assert.ok(counted.usd > counted.stopped_usd);
});

test("a stoppedCostUsd above the request's figure, or no figure, is ignored", () => {
  for (const stoppedCostUsd of [0.03, -0.001, Number.NaN, Number.POSITIVE_INFINITY, "0.001", null]) {
    assert.equal(micro(line(linesOf(stoppedAt(1, { stoppedCostUsd })).lines, "tokens", "m").stopped_usd), micro(0.02), String(stoppedCostUsd));
  }
});

test("a line with stopped_requests always has stopped_usd, however small", () => {
  for (const stoppedCostUsd of [0, 1e-15]) {
    const one = line(linesOf(stoppedAt(1, { stoppedCostUsd })).lines, "tokens", "m");
    assert.deepEqual([one.stopped_requests, one.stopped_usd], [1, 0]);
  }
});

test("an answer that ended with no usage is no stopped request", () => {
  const one = line(linesOf(stoppedAt(1, { rule: "answered", stoppedCostUsd: 0.001 })).lines, "tokens", "m");
  assert.ok(!("stopped_requests" in one) && !("stopped_usd" in one));
});

test("stoppedCostUsd moves nothing a limit reads: a line's usd, the total and the turn budget's figure", async () => {
  const { ratedTurn } = await import("../dist/turn-budget.js");
  const read = (extra) => {
    const { lines, total } = linesOf(stoppedAt(1, extra));
    const cut = { turnId: "t", lines: lines.map((one) => ({ turnId: "t", provider: "example", billable: true, providerMicros: micro(one.usd) })), unmatched: [] };
    return { lines: lines.map(({ stopped_usd, ...rest }) => rest), total, turn: ratedTurn(cut, { rates: { example: 1 } }) };
  };
  assert.deepEqual(read({ stoppedCostUsd: 0.001 }), read({}));
});

test("a usage read before the run's cut is made serves every figure, and a name only when the whole of it is this server's own: any other is null and named, never priced as none (textnotready/1)", async () => {
  const { runUsageOverStore, servedRunUsage, usageNotReady } = await import("../dist/run-usage.js");
  const { ownNames } = await import("../dist/own-names.js");
  const said = "zebrafinch";
  const entries = [
    ...keys(),
    ...reported(7, 1, "anthropic/claude-sonnet-5-5", 0.03, usage(1000, 200)),
    ...reported(7, 2, `anthropic/claude-sonnet-5-5 ${said}`, 0.02, usage(10, 1)),
    ...paid(1, "monid:faux/one", "monid", 0.003),
    ...paid(2, `mcp:${said}/paid`, said, 0.05),
    ...paid(3, "mcp:near/paid", "Monid", 0.01),
    e(0, "agentrun.browser_session_ended", { tag: said, provider: "browserbase", provider_session_id: said, started_at: "2026-11-19T10:00:00.000Z", ended_at: "2026-11-19T10:01:00.000Z", release_reason: said }),
  ];
  const intervals = [interval(`sbx-${said}`, { gpuType: said, gpuCount: 2, endedAt: ENDED }), interval("sbx-2", { kind: null, endedAt: ENDED })];
  const { store } = snapshotStore(ended(), { entries, intervals });
  const over = (launch) => new Proxy(store, { get: (target, key) => (key === "runs" ? { get: async () => ended(), launch } : key === "commands" ? async () => [] : target[key]) });
  const served = over(async () => { throw new StoreLaunchMissing("run_1"); });
  const names = ownNames({});
  const whole = await runUsageOverStore(served, "run_1");
  const read = await usageNotReady({ serverSecrets: () => [] }, served, "run_1", names);
  assert.equal(JSON.stringify(read).includes(said), false, "no name of the run's own");
  assert.deepEqual(read.text_not_ready, { retry_after_ms: 5000, message: "The run's words can't be shown yet." });
  assert.deepEqual(read.total, whole.total);
  const NAMES = ["model", "provider", "charged_by", "gpu_type"];
  whole.lines.forEach((line, at) => {
    const shown = read.lines[at];
    const withheld = NAMES.filter((name) => typeof line[name] === "string" && line[name] !== "" && shown[name] === null);
    assert.deepEqual(shown.names_not_ready ?? [], withheld, `line ${at}: each withheld name is said, and no other`);
    const { names_not_ready: _, ...rest } = shown;
    assert.deepEqual({ ...rest, ...Object.fromEntries(withheld.map((name) => [name, line[name]])) }, line, `line ${at}: the rest as it is`);
  });
  const tools = read.lines.filter((line) => line.meter === "tools");
  assert.deepEqual(tools.map((line) => [line.charged_by, line.names_not_ready]).filter(([by]) => by !== null), [["monid", undefined]], "another spelling of a name is not the name");
  assert.equal(read.lines.some((line) => line.meter === "tokens" && line.model === "anthropic/claude-sonnet-5-5"), true);
  const [session] = read.browser_sessions;
  assert.deepEqual([session.provider, session.tag, session.provider_session_id], ["browserbase", null, null]);
  assert.deepEqual([session.started_at, session.ended_at], ["2026-11-19T10:00:00.000Z", "2026-11-19T10:01:00.000Z"], "a time is no word of the run's");
  const figures = ({ started_at, ended_at, seconds, quantity, usd, meter }) => ({ started_at, ended_at, seconds, quantity, usd, meter });
  assert.deepEqual(read.browser_sessions.map(figures), whole.browser_sessions.map(figures), "what a session is booked by is unchanged");
  const odd = snapshotStore(ended(), { entries: [...keys(), e(0, "agentrun.browser_session_ended", { tag: "t", provider: "browserbase", provider_session_id: "s", started_at: `2026-11-19 ${said}`, ended_at: "2026-11-19", release_reason: "run_end" })] }).store;
  const [oddly] = (await usageNotReady({ serverSecrets: () => [] }, new Proxy(odd, { get: (target, key) => (key === "runs" ? { get: async () => ended(), launch: async () => { throw new StoreLaunchMissing("run_1"); } } : key === "commands" ? async () => [] : target[key]) }), "run_1", names)).browser_sessions;
  assert.deepEqual([oddly.started_at, oddly.ended_at], [null, null], "only a whole time as this server writes one is served");
  const [first, second] = read.computer_intervals;
  assert.deepEqual([first.provider, first.provider_id, first.kind, first.gpu, first.names_not_ready], ["e2b", null, "sandbox", { type: null, count: 2 }, ["provider_id", "gpu.type"]]);
  assert.deepEqual([second.kind, second.names_not_ready], [null, ["provider_id"]], "a name that isn't there is not said to be withheld");
  // By the cut itself: each field a whole read has something cut in is null here, so a field the cut comes to touch later is seen.
  const cut = await servedRunUsage({ serverSecrets: () => [said] }, over(async () => { throw new StoreLaunchMissing("run_1"); }), "run_1");
  const touched = [];
  const walk = (value, shown, path) => {
    if (typeof value === "string" && value.includes("[redacted]")) touched.push([path, shown]);
    else if (value !== null && typeof value === "object") for (const [key, one] of Object.entries(value)) walk(one, shown?.[key], `${path}/${key}`);
  };
  walk(cut, read, "");
  assert.ok(touched.length >= 8, `the whole read has fields the cut touched: ${touched.length}`);
  assert.deepEqual(touched.filter(([, shown]) => shown !== null), []);
  for (const paidByUs of ["jev", "typesafe"]) assert.ok(names.providers.has(paidByUs), `${paidByUs} is never withheld: a reader leaves its lines out by that name`);
  await assert.rejects(usageNotReady({ serverSecrets: () => [] }, over(async () => { throw new Error("the store failed the read"); }), "run_1", names), (error) => error.status === 403, "a run withheld for good stays refused");
});
