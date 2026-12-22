// Who a run's model requests were charged by, on its usage lines (run-usage.ts usageLinesOf): the provider of the
// deployment its gateway said served each (the host its runner.turn keeps, servedHost), else the provider this server
// sent it to itself, else the model's primary provider marked a fallback (charged_by_fallback). The same model served by
// two deployments is two lines, one per charger. The expected lines are worked out by hand from the entries.
import assert from "node:assert/strict";
import { test } from "node:test";
import { usageLinesOf } from "../dist/run-usage.js";
import { withEnv } from "./support.mjs";

let id = 0;
const e = (conversationId, kind, data) => ({ id: String(++id), conversationId, kind, data });
const keys = () => [e(1, "agentrun.session.key", { key: "harness", conversation: 7 }), e(1, "agentrun.session.key", { key: "paid-tools", conversation: 9 })];
const use = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 };
/** A model request on `model`, answered at `usd`, its gateway naming `host` as the deployment that served it (or none). */
const served = (turn, model, usd, host) => [e(7, "runner.request", { turn, model }), e(7, "runner.turn", { turn, usd, bookedUsd: usd, tableUsd: usd, usage: use, rule: "answered", ...(host ? { servedHost: host } : {}) })];
const GATEWAY = { model: { provider: "agent-model", modelId: "gpt-5-mini" } };

test("one Claude model on a host login and on a key keeps separate payers, even at zero", () => {
  const model = "claude-sonnet-5-5";
  const { lines, total } = usageLinesOf([
    ...keys(),
    e(7, "runner.request", { turn: 1, model }),
    e(7, "runner.turn", { turn: 1, usage: use, billing: "plan", usd: null, bookedUsd: 0 }),
    e(7, "runner.request", { turn: 2, model, plan: true }),
    ...served(3, model, 0),
    ...served(4, model, 0.01),
    // A duplicate booking cannot change who paid.
    e(7, "runner.turn", { turn: 4, billing: "plan", usd: null }),
  ], { model: { provider: "anthropic", modelId: model } });
  assert.equal(lines.length, 2);
  const plan = lines.find(line => line.billing === "plan");
  assert.deepEqual([plan.provider, plan.charged_by, plan.billable, plan.usd, plan.requests, plan.quantity],
    ["anthropic", null, false, 0, 2, 110]);
  const key = lines.find(line => !("billing" in line));
  assert.deepEqual([key.charged_by, key.billable, key.usd, key.requests], ["anthropic", true, 0.01, 2]);
  assert.equal(total.usd, 0.01);
});

test("the booking marks a plan on a local login and ChatGPT, including a cut", () => {
  for (const [provider, model] of [["claude-login", "claude-sonnet-5-5"], ["chatgpt", "gpt-5-mini"]]) {
    const { lines } = usageLinesOf([...keys(), e(7, "runner.request", { turn: 1, model, plan: true }),
      e(7, "runner.turn", { turn: 1, billing: "plan", cut: true, usd: null, bookedUsd: 0 })],
      { model: { provider, modelId: model } });
    assert.deepEqual(lines.map(line => [line.billing, line.billable, line.usd]), [["plan", false, 0]]);
  }
});
const tokens = (lines) => lines.filter((one) => one.meter === "tokens").map((one) => ({ model: one.model, charged_by: one.charged_by, fallback: one.charged_by_fallback ?? false, requests: one.requests, usd: one.usd }));

test("one model behind a gateway, served by azure, then openai, then a response naming none: a line per charger, the last the primary marked a fallback", () => {
  const entries = [...keys(), ...served(1, "gpt-5-mini", 0.002, "acme-east.openai.azure.com"), ...served(2, "gpt-5-mini", 0.001, "api.openai.com"), ...served(3, "gpt-5-mini", 0.003, "acme-east.openai.azure.com"), ...served(4, "gpt-5-mini", 0.004, undefined)];
  const { lines, total } = usageLinesOf(entries, GATEWAY);
  const got = tokens(lines).sort((a, b) => `${a.charged_by}${a.fallback}`.localeCompare(`${b.charged_by}${b.fallback}`));
  assert.deepEqual(got, [
    { model: "gpt-5-mini", charged_by: "azure", fallback: false, requests: 2, usd: 0.005 },
    { model: "gpt-5-mini", charged_by: "openai", fallback: false, requests: 1, usd: 0.001 },
    { model: "gpt-5-mini", charged_by: "openai", fallback: true, requests: 1, usd: 0.004 },
  ]);
  assert.equal(total.usd, 0.01, "split by charger, the join is the same");
  for (const one of lines) if (one.charged_by_fallback === undefined) assert.ok(!("charged_by_fallback" in one), "the mark is absent, never false");
});

test("the staging walk's case: gpt-5-mini its gateway says api.openai.com served charges openai with no fallback mark", () => {
  const { lines } = usageLinesOf([...keys(), ...served(1, "gpt-5-mini", 0.001, "api.openai.com")], GATEWAY);
  const [line] = lines.filter((one) => one.meter === "tokens");
  assert.equal(line.charged_by, "openai");
  assert.ok(!("charged_by_fallback" in line));
});

test("a direct route is its own provider's charge, no fallback; a served host still wins; a model no provider's money pays names none", () => {
  const direct = { model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } };
  const { lines } = usageLinesOf([...keys(), ...served(1, "claude-sonnet-5-5", 0.03, undefined)], direct);
  assert.deepEqual(tokens(lines), [{ model: "claude-sonnet-5-5", charged_by: "anthropic", fallback: false, requests: 1, usd: 0.03 }]);
  const faux = usageLinesOf([...keys(), ...served(1, "faux-1", 0, undefined)], { model: { provider: "faux", modelId: "faux-1" } });
  assert.deepEqual(tokens(faux.lines).map((one) => [one.charged_by, one.fallback]), [[null, false]]);
  const plan = usageLinesOf([...keys(), ...served(1, "gpt-6.1-sol", 0, undefined)], { model: { provider: "chatgpt", modelId: "gpt-6.1-sol" } });
  assert.deepEqual(tokens(plan.lines).map((one) => [one.charged_by, one.fallback]), [[null, false]], "billed to a plan");
  const unknown = usageLinesOf([...keys(), ...served(1, "mystery-7b", 0.001, undefined)], { model: { provider: "agent-model", modelId: "mystery-7b" } });
  assert.deepEqual(tokens(unknown.lines).map((one) => [one.charged_by, one.fallback]), [[null, false]], "no primary to fall back to: none named, no mark");
});

test("a request admitted against a provider the server absorbs keeps it on its line, whatever deployment served it", (t) => {
  const against = (turn, by, usd, host) => served(turn, "gpt-5-mini", usd, host).map((one) => (one.kind === "runner.request" ? { ...one, data: { ...one.data, charged_by: by } } : one));
  const entries = [...keys(), ...against(1, "sponsored", 3, "api.openai.com"), ...against(2, "sponsored", 2, undefined), ...against(3, "openai", 1, "api.openai.com"), ...against(4, "openai", 0.5, "acme-east.openai.azure.com")];
  const read = () => {
    const { lines, total } = usageLinesOf(entries, GATEWAY);
    assert.equal(total.usd, 6.5, "who pays never changes what the requests cost");
    return tokens(lines).map(({ model, ...line }) => line).sort((a, b) => `${a.charged_by}${a.fallback}`.localeCompare(`${b.charged_by}${b.fallback}`));
  };
  withEnv(t, { AGENTRUN_ABSORBED_PROVIDERS: "sponsored" }, []);
  assert.deepEqual(read(), [
    { charged_by: "azure", fallback: false, requests: 1, usd: 0.5 },
    { charged_by: "openai", fallback: false, requests: 1, usd: 1 },
    { charged_by: "sponsored", fallback: false, requests: 2, usd: 5 },
  ]);
  delete process.env.AGENTRUN_ABSORBED_PROVIDERS;
  assert.deepEqual(read(), [
    { charged_by: "azure", fallback: false, requests: 1, usd: 0.5 },
    { charged_by: "openai", fallback: false, requests: 2, usd: 4 },
    { charged_by: "openai", fallback: true, requests: 1, usd: 2 },
  ], "none absorbed: each line names who served it, as before");
});

/** The `tokens` lines' provider and charger, by model. */
const routes = (lines) => lines.filter((one) => one.meter === "tokens").map((one) => ({ model: one.model, provider: one.provider, charged_by: one.charged_by, fallback: one.charged_by_fallback ?? false }));

test("an agy pane on OpenRouter's Gemini: its requests, booked under the bare id Gemini's wire sends (gemini-4-neon), are the launch's own model, sent to openrouter and charged to it", () => {
  const launch = { model: { provider: "openrouter", modelId: "google/gemini-4-neon" } };
  const { lines } = usageLinesOf([...keys(), ...served(1, "gemini-4-neon", 0.02, undefined), ...served(2, "gemini-4-neon", 0.01, undefined)], launch);
  assert.deepEqual(routes(lines), [{ model: "gemini-4-neon", provider: "openrouter", charged_by: "openrouter", fallback: false }]);
  const pi = usageLinesOf([...keys(), ...served(1, "google/gemini-4-neon", 0.02, undefined)], launch);
  assert.deepEqual(routes(pi.lines), [{ model: "google/gemini-4-neon", provider: "openrouter", charged_by: "openrouter", fallback: false }], "a harness that books the launch's own id reads as before");
});

test("a bare id is the launch's only where the launch's own model is sent as it: another model with the same last segment, or another provider's, is not", () => {
  const none = [{ model: "gemini-4-neon", provider: null, charged_by: null, fallback: false }];
  for (const model of [{ provider: "openrouter", modelId: "acme/gemini-4-neon" }, { provider: "acme", modelId: "google/gemini-4-neon" }]) {
    const { lines } = usageLinesOf([...keys(), ...served(1, "gemini-4-neon", 0.02, undefined)], { model });
    assert.deepEqual(routes(lines), none, `${model.provider}/${model.modelId} is not sent as gemini-4-neon`);
  }
  const other = usageLinesOf([...keys(), ...served(1, "gemini-4-flash", 0.02, undefined)], { model: { provider: "openrouter", modelId: "google/gemini-4-neon" } });
  assert.deepEqual(routes(other.lines), [{ model: "gemini-4-flash", provider: null, charged_by: null, fallback: false }], "another Gemini model is not the launch's");
});
