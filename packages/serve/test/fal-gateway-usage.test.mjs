// Book once: a fal job sent through the model gateway on the run's own model key is booked on the run's ledger (its cap
// holds it, its cost counts it) on fal's `tools` line marked `on_model_key`, a line of its own beside fal's other charges,
// and is left out of `tools_usd`: the gateway bills that key for it beside the run's model requests, so a caller that bills
// the key's spend has billed it already, and `usd` less `tools_usd` is what the key was spent on.
import assert from "node:assert/strict";
import { test } from "node:test";
import { journalEntries } from "../dist/runner/journal-reader.js";
import { usageLinesOf, withoutModelKeyed } from "../dist/run-usage.js";
import { bookedSpend, costWordsOf } from "../dist/runner/metrics.js";

let id = 0;
const e = (conversationId, kind, data) => ({ id: String(++id), conversationId, kind, data });
const keys = () => [e(1, "agentrun.session.key", { key: "harness", conversation: 7 }), e(1, "agentrun.session.key", { key: "paid-tools", conversation: 9 })];
/** A paid charge booked in the paid-tools session. */
const paid = (turn, name, by, usd, extra = {}) => [e(9, "runner.request", { turn, model: `paid:${name}`, paid: true, charged_by: by, ...extra }), e(9, "runner.turn", { turn, usd, bookedUsd: usd, rule: "answered" })];
const use = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 };
const model = (turn, usd) => [e(7, "runner.request", { turn, model: "gpt-5-mini" }), e(7, "runner.turn", { turn, usd, bookedUsd: usd, tableUsd: usd, usage: use, rule: "answered" })];
const GATEWAY = { model: { provider: "agent-model", modelId: "gpt-5-mini" } };
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);

const entries = () => [
  ...keys(),
  ...model(1, 0.01),
  ...paid(1, "fal fal-ai/flux/schnell", "fal", 0.003, { tool: "fal", on_model_key: true }),
  ...paid(2, "fal fal-ai/flux/schnell", "fal", 0.003, { tool: "fal", on_model_key: true }),
  ...paid(3, "mcp:fal/generate_image", "fal", 0.04),
  ...paid(4, "monid:a/b", "monid", 0.002),
];

test("a gateway fal job's charge is on fal's tools line marked on_model_key, apart from fal's own MCP charges", () => {
  const { lines, total } = usageLinesOf(entries(), GATEWAY);
  const tools = lines.filter((one) => one.meter === "tools").map((one) => ({ charged_by: one.charged_by, on_model_key: one.on_model_key ?? false, quantity: one.quantity, usd: one.usd }));
  tools.sort((a, b) => `${a.charged_by}${a.on_model_key}`.localeCompare(`${b.charged_by}${b.on_model_key}`));
  assert.deepEqual(tools, [
    { charged_by: "fal", on_model_key: false, quantity: 1, usd: 0.04 },
    { charged_by: "fal", on_model_key: true, quantity: 2, usd: 0.006 },
    { charged_by: "monid", on_model_key: false, quantity: 1, usd: 0.002 },
  ]);
  near(total.usd, 0.058, "the run's cost counts every charge, the gateway's among them");
  for (const one of lines) if (one.on_model_key === undefined) assert.ok(!("on_model_key" in one), "absent, never false");
});

test("a late report changes the run's cost once and stays off the separately billed tools subtotal", async () => {
  const rows = [
    ...keys(),
    e(9, "runner.request", { turn: 1, heldUsd: 1, model: "paid:fal example", paid: true, charged_by: "fal", tool: "fal", on_model_key: true }),
    e(9, "runner.turn", { turn: 1, usd: null, awaitingCharge: { key: "receipt" } }),
    e(7, "runner.charge", { turn: 1, key: "receipt", usd: 3 }),
    e(9, "runner.charge", { turn: 2, key: "receipt", usd: 4 }),
    e(9, "runner.charge", { turn: 1, key: "another", usd: 5 }),
    e(9, "runner.charge", { turn: 1, key: "receipt", usd: 0.125 }),
    e(9, "runner.charge", { turn: 1, key: "receipt", usd: 9 }),
  ];
  const all = await journalEntries({
    scanConversations: async () => ({ items: [1, 7, 9].map((id) => ({ id })) }),
    scanEntries: async ({ conversationId }) => ({ items: rows.filter((r) => r.conversationId === conversationId) }),
  });
  const { lines, total } = usageLinesOf(all, GATEWAY);
  assert.deepEqual(lines.map((line) => [line.quantity, line.usd, line.on_model_key]), [[1, 0.125, true]]);
  assert.equal(total.usd, 0.125);
  assert.equal(costWordsOf([bookedSpend(withoutModelKeyed(all), "paid")]).usd, 0);
  assert.equal(rows.find((r) => r.kind === "runner.turn").data.usd, null);
});

test("tools_usd leaves the charges on the run's model key out: usd less tools_usd is what the key paid for", () => {
  const all = entries();
  const kept = withoutModelKeyed(all);
  const tools = costWordsOf([bookedSpend(kept, "paid")]);
  near(tools.usd, 0.042, "fal's MCP charge and monid's, never the gateway's");
  assert.equal(withoutModelKeyed([...keys(), ...model(1, 0.01)]).length, 4, "a run with none keeps every entry");
});
