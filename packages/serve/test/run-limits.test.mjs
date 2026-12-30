// A run's budgets (`limits`): the one parser every route that takes them reads (a run create, a trigger's target, a
// raise), its sum against the cap, a raise that only raises, and the budgets a run stands under after its raises.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CLAUDE_LOGIN_PROVIDER } from "../dist/claude-login.js";
import { PLAN_PROVIDER } from "../dist/chatgpt-plan.js";
import { FAL_TOOL } from "../dist/fal-gateway-models.js";
import { MODEL_KEYS } from "../dist/model.js";
import { budgetProviders, offKeyProviders, pricesInForce, timeProviders, TOOL_PROVIDERS } from "../dist/prices.js";
import { MONID_PROVIDER } from "../dist/tool-names.js";
import { capOfBody, launchAllowancesOf, limitsAfterRaisesOf, limitsBody, limitsIssues as issuesOf, limitsNowOf, limitsSumUsd, modelKeyUsdOf, raisedLimits as raisedOf, raiseRowLimits, runLimitsOf } from "../dist/run-limits.js";

const fields = (issues) => issues.map((issue) => [issue.field, issue.reason]);
// The providers a server prices, as their charges name them: an allowance names one of them, letter for letter.
const KNOWN = () => new Set(["daytona", "e2b", "anthropic"]);
const limitsIssues = (body, at) => issuesOf(body, KNOWN, at);
const raisedLimits = (from, body) => raisedOf(from, body, KNOWN);
const GOOD = { time_usd: 1, other_usd: 2, allowances: [{ provider: "daytona", usd: 0.5 }, { provider: "anthropic", usd: 1.5 }] };

test("budgets that add up to the cap pass, read back as given; without max_cost_usd the cap is their sum", () => {
  assert.deepEqual(limitsIssues({ limits: GOOD, max_cost_usd: 5 }), []);
  assert.deepEqual(limitsIssues({ limits: GOOD }), []);
  // A float's own tail is the same figure (CAP_TOLERANCE).
  assert.deepEqual(limitsIssues({ limits: { time_usd: 0.1, other_usd: 0.2 }, max_cost_usd: 0.3 }), []);
  // time_usd and other_usd may each be 0; allowances may be left out.
  assert.deepEqual(limitsIssues({ limits: { time_usd: 0, other_usd: 3 } }), []);
  assert.deepEqual(limitsIssues({ limits: { time_usd: 0, other_usd: 0, allowances: [{ provider: "daytona", usd: 2 }] } }), []);
  assert.deepEqual(limitsIssues({ max_cost_usd: 5 }), [], "a body without limits has none to check");
  const limits = runLimitsOf(GOOD);
  assert.deepEqual(limits, { timeUsd: 1, otherUsd: 2, allowances: [{ provider: "daytona", usd: 0.5 }, { provider: "anthropic", usd: 1.5 }] });
  assert.equal(limitsSumUsd(limits), 5);
  assert.deepEqual(limitsBody(limits), GOOD);
  assert.deepEqual(limitsBody(runLimitsOf({ time_usd: 0, other_usd: 3 })), { time_usd: 0, other_usd: 3, allowances: [] });
  assert.equal(capOfBody({ limits: GOOD }), 5, "no max_cost_usd: the sum");
  assert.equal(capOfBody({ limits: GOOD, max_cost_usd: 5 }), 5);
  assert.equal(capOfBody({ max_cost_usd: 2 }), 2);
  assert.equal(capOfBody({}), undefined);
});

test("each refusal of a run's budgets names its field, in the input_invalid vocabulary", () => {
  const cases = [
    // A figure that is not a number, not finite, or below 0.
    [{ limits: { ...GOOD, time_usd: "1" } }, [["limits.time_usd", "wrong_type"]]],
    [{ limits: { ...GOOD, other_usd: -0.01 } }, [["limits.other_usd", "invalid"]]],
    [{ limits: { ...GOOD, time_usd: Infinity } }, [["limits.time_usd", "invalid"]]],
    [{ limits: { ...GOOD, allowances: [{ provider: "daytona", usd: Number.NaN }] } }, [["limits.allowances[0].usd", "invalid"]]],
    [{ limits: { ...GOOD, allowances: [{ provider: "daytona", usd: -1 }] } }, [["limits.allowances[0].usd", "invalid"]]],
    // Missing figures.
    [{ limits: { other_usd: 1 } }, [["limits.time_usd", "missing"]]],
    [{ limits: { time_usd: 1, other_usd: 1, allowances: [{ provider: "daytona" }] } }, [["limits.allowances[0].usd", "missing"]]],
    // An allowance of 0.
    [{ limits: { ...GOOD, allowances: [{ provider: "daytona", usd: 0 }] } }, [["limits.allowances[0].usd", "invalid"]]],
    // A provider twice.
    [{ limits: { ...GOOD, allowances: [{ provider: "daytona", usd: 1 }, { provider: "e2b", usd: 1 }, { provider: "daytona", usd: 1 }] } }, [["limits.allowances[2].provider", "duplicate"]]],
    // An empty or missing provider.
    [{ limits: { ...GOOD, allowances: [{ provider: "", usd: 1 }] } }, [["limits.allowances[0].provider", "invalid"]]],
    [{ limits: { ...GOOD, allowances: [{ usd: 1 }] } }, [["limits.allowances[0].provider", "missing"]]],
    [{ limits: { ...GOOD, allowances: [{ provider: 7, usd: 1 }] } }, [["limits.allowances[0].provider", "wrong_type"]]],
    // Unknown keys inside limits and inside an allowance.
    [{ limits: { ...GOOD, cash_usd: 1 } }, [["limits.cash_usd", "not_allowed"]]],
    [{ limits: { ...GOOD, allowances: [{ provider: "daytona", usd: 1, kind: "time" }] } }, [["limits.allowances[0].kind", "not_allowed"]]],
    // Not the shape at all.
    [{ limits: 5 }, [["limits", "wrong_type"]]],
    [{ limits: [] }, [["limits", "wrong_type"]]],
    [{ limits: { ...GOOD, allowances: { daytona: 1 } } }, [["limits.allowances", "wrong_type"]]],
    [{ limits: { ...GOOD, allowances: ["daytona"] } }, [["limits.allowances[0]", "wrong_type"]]],
    // A sum that differs from the cap by more than the tolerance, either way.
    [{ limits: GOOD, max_cost_usd: 5.01 }, [["limits", "invalid"]]],
    [{ limits: GOOD, max_cost_usd: 4.999999 }, [["limits", "invalid"]]],
    // Budgets of $0 in all: no cap.
    [{ limits: { time_usd: 0, other_usd: 0 } }, [["limits", "invalid"]]],
    // Budgets each finite whose sum is not: no cap at all once kept (Infinity is stored as null).
    [{ limits: { time_usd: 1e308, other_usd: 1e308 } }, [["limits", "invalid"]]],
    [{ limits: { time_usd: 0, other_usd: 1e308, allowances: [{ provider: "daytona", usd: 1e308 }] } }, [["limits", "invalid"]]],
  ];
  for (const [body, expected] of cases) assert.deepEqual(fields(limitsIssues(body)), expected, JSON.stringify(body));
  // A trigger's target names its own place.
  assert.deepEqual(fields(limitsIssues({ limits: { ...GOOD, cash_usd: 1 } }, "target.limits")), [["target.limits.cash_usd", "not_allowed"]]);
  // The sum's refusal says both figures and how to fix it.
  const [sum] = limitsIssues({ limits: GOOD, max_cost_usd: 6 });
  assert.match(sum.message, /\$5 .*\$6:/);
  assert.match(sum.fix, /max_cost_usd 5/);
});

test("an allowance names a provider this server prices, as its charges name it: another name, or another case, is refused", () => {
  const wrongCase = limitsIssues({ limits: { time_usd: 0, other_usd: 1, allowances: [{ provider: "anthropic", usd: 1 }, { provider: "Daytona", usd: 1 }] } });
  assert.deepEqual(fields(wrongCase), [["limits.allowances[1].provider", "not_an_option"]]);
  assert.match(wrongCase[0].message, /Daytona/);
  assert.match(wrongCase[0].fix, /"daytona"/, "the fix names the provider as its charges name it");
  const unknown = limitsIssues({ limits: { time_usd: 0, other_usd: 0, allowances: [{ provider: "some-new-provider", usd: 1 }] } }, "target.limits");
  assert.deepEqual(fields(unknown), [["target.limits.allowances[0].provider", "not_an_option"]]);
  assert.match(unknown[0].message, /anthropic, daytona, e2b/, "the message lists the providers it may name");
  // A raise is held to the same names.
  assert.deepEqual(fields(raisedLimits(runLimitsOf(GOOD), { limits: { allowances: [{ provider: "E2B", usd: 1 }] } }).issues), [["limits.allowances[0].provider", "not_an_option"]]);
  // The list is read only when an allowance names a provider.
  assert.deepEqual(issuesOf({ limits: { time_usd: 1, other_usd: 1 } }, () => assert.fail("read")), []);
});

test("the providers an allowance may name: each GET /settings/prices lists, each model provider whose key this server takes, fal, whose jobs the built-in fal tool makes, and monid, which charges each granted endpoint's call", () => {
  const env = { AGENTRUN_BROWSER_USD_PER_HOUR_NEWBROWSER: "1" };
  const known = budgetProviders(env);
  // Read from the server's own price table and model keys, so the list can't drift from what it prices.
  const prices = pricesInForce(env);
  const listed = [...prices.compute, ...prices.browser].map((row) => row.provider);
  assert.ok(listed.includes("daytona") && listed.includes("newbrowser"), JSON.stringify(listed));
  // And each provider a gateway's deployment is charged to (model-charger.ts SERVED_PROVIDERS): azure. And fal, the name
  // each of the built-in fal tool's jobs is charged by (fal-gateway.ts), so a run's fal allowance pays them.
  // And monid, the name each granted monid endpoint's call is charged by (runner/monid-run.ts), so its allowance pays them.
  assert.deepEqual([...known].sort(), [...new Set([...listed, ...MODEL_KEYS.map((key) => key.id), "azure", FAL_TOOL, MONID_PROVIDER])].sort());
  assert.ok(known.has("anthropic"));
  assert.ok(known.has("fal"));
  assert.deepEqual(issuesOf({ limits: { time_usd: 0, other_usd: 0, allowances: [{ provider: "fal", usd: 1 }] } }, () => known, "limits"), [], "a run's fal allowance is taken");
  assert.deepEqual(issuesOf({ limits: { time_usd: 0, other_usd: 0, allowances: [{ provider: "monid", usd: 1 }] } }, () => known, "limits"), [], "a run's monid allowance is taken");
  assert.equal(issuesOf({ limits: { time_usd: 0, other_usd: 0, allowances: [{ provider: "Monid", usd: 1 }] } }, () => known, "limits")[0]?.reason, "not_an_option", "letter for letter");
  // Never another case, nor a plan's sign-in, which bills its owner's plan and never a run.
  for (const provider of ["Daytona", "ANTHROPIC", PLAN_PROVIDER, CLAUDE_LOGIN_PROVIDER, ""]) assert.ok(!known.has(provider), provider);
});

test("a raise of a run's budgets: every figure may rise and none may fall; one left out keeps its own; a new provider is added; the cap is the new sum", () => {
  const from = runLimitsOf(GOOD);
  // Other raised alone: the rest kept, the cap their sum.
  assert.deepEqual(raisedLimits(from, { limits: { other_usd: 4 } }), { limits: { timeUsd: 1, otherUsd: 4, allowances: [{ provider: "daytona", usd: 0.5 }, { provider: "anthropic", usd: 1.5 }] }, capUsd: 7 });
  // One allowance raised, a new one added, the other kept.
  assert.deepEqual(raisedLimits(from, { limits: { allowances: [{ provider: "daytona", usd: 1 }, { provider: "e2b", usd: 2 }] } }), { limits: { timeUsd: 1, otherUsd: 2, allowances: [{ provider: "daytona", usd: 1 }, { provider: "anthropic", usd: 1.5 }, { provider: "e2b", usd: 2 }] }, capUsd: 7.5 });
  // max_cost_usd beside them equals the new sum.
  assert.equal(raisedLimits(from, { limits: { time_usd: 2 }, max_cost_usd: 6 }).capUsd, 6);
  // Nothing raised: the same budgets and cap (the cap's own rule then answers it: a retry, or not a raise).
  assert.deepEqual(raisedLimits(from, { limits: {} }), { limits: from, capUsd: 5 });
  const refused = [
    [{ limits: { time_usd: 0.5 } }, [["limits.time_usd", "invalid"]]],
    [{ limits: { other_usd: 1, time_usd: 3 } }, [["limits.other_usd", "invalid"]]],
    [{ limits: { allowances: [{ provider: "e2b", usd: 1 }, { provider: "anthropic", usd: 1 }] } }, [["limits.allowances[1].usd", "invalid"]]],
    [{ limits: { other_usd: 3 }, max_cost_usd: 5 }, [["max_cost_usd", "invalid"]]],
    [{ limits: { other_usd: 3 }, max_cost_usd: "6" }, [["max_cost_usd", "invalid"]]],
    [{ limits: { allowances: [{ provider: "e2b", usd: 1 }, { provider: "e2b", usd: 2 }] } }, [["limits.allowances[1].provider", "duplicate"]]],
    [{ limits: { allowances: [{ provider: "e2b", usd: 0 }] } }, [["limits.allowances[0].usd", "invalid"]]],
    [{ limits: { time_usd: -1 } }, [["limits.time_usd", "invalid"]]],
    [{ limits: { cash_usd: 1 } }, [["limits.cash_usd", "not_allowed"]]],
    [{ limits: "more" }, [["limits", "wrong_type"]]],
    // Raised past what a number holds: no cap.
    [{ limits: { time_usd: 1.7e308, other_usd: 1.7e308 } }, [["limits", "invalid"]]],
  ];
  for (const [body, expected] of refused) {
    const answer = raisedLimits(from, body);
    assert.deepEqual(fields(answer.issues ?? []), expected, JSON.stringify([body, answer]));
  }
  assert.match(raisedLimits(from, { limits: { time_usd: 0.5 } }).issues[0].message, /only raised/);
});

test("the budgets a run stands under: its newest raise its runner took, else its launch's; none for a run launched without them", () => {
  const launched = runLimitsOf({ time_usd: 1, other_usd: 1 });
  const raise = (limits, takenAt, refused = null) => ({ kind: "raise", body: { capUsd: limitsSumUsd(runLimitsOf(limits)), limits }, takenAt, refused });
  assert.equal(limitsNowOf(undefined, [raise({ time_usd: 2, other_usd: 2 }, 1)]), undefined);
  assert.deepEqual(limitsNowOf(launched, []), launched);
  assert.deepEqual(limitsNowOf(launched, [raise({ time_usd: 2, other_usd: 1 }, null)]), launched, "a raise not taken yet is not the run's");
  assert.deepEqual(limitsNowOf(launched, [raise({ time_usd: 2, other_usd: 1 }, 5), raise({ time_usd: 3, other_usd: 1 }, 6), raise({ time_usd: 4, other_usd: 1 }, null)]), runLimitsOf({ time_usd: 3, other_usd: 1 }));
  assert.deepEqual(limitsNowOf(launched, [raise({ time_usd: 2, other_usd: 1 }, 5), raise({ time_usd: 3, other_usd: 1 }, 6, "ended")]), runLimitsOf({ time_usd: 2, other_usd: 1 }), "a refused row is none");
  assert.deepEqual(limitsNowOf(launched, [{ kind: "steer", body: { limits: { time_usd: 9, other_usd: 9 } }, takenAt: 1, refused: null }]), launched);
});

test("the budgets a raise starts from: the newest raise written, taken or not, else the run's own; a refused raise is none", () => {
  const launched = runLimitsOf({ time_usd: 1, other_usd: 1 });
  const raise = (limits, takenAt, refused = null) => ({ kind: "raise", body: { capUsd: limitsSumUsd(runLimitsOf(limits)), limits }, takenAt, refused });
  assert.deepEqual(limitsAfterRaisesOf(launched, []), launched);
  // A raise not taken yet is the one the next raise builds on, so the next keeps what it raised.
  assert.deepEqual(limitsAfterRaisesOf(launched, [raise({ time_usd: 2, other_usd: 1 }, 5), raise({ time_usd: 3, other_usd: 1 }, null)]), runLimitsOf({ time_usd: 3, other_usd: 1 }));
  assert.deepEqual(limitsAfterRaisesOf(launched, [raise({ time_usd: 2, other_usd: 1 }, 5), raise({ time_usd: 3, other_usd: 1 }, 6, "ended")]), runLimitsOf({ time_usd: 2, other_usd: 1 }), "a refused row is none");
  assert.deepEqual(limitsAfterRaisesOf(launched, [{ kind: "steer", body: { limits: { time_usd: 9, other_usd: 9 } }, takenAt: null, refused: null }]), launched);
});

test("a move takes from one allowance what it gives the shared budget: the sum stays the same to the last digit, in any order beside a raise", () => {
  const micros = (limits) => [limits.timeUsd, limits.otherUsd, ...limits.allowances.map((one) => one.usd)].reduce((sum, usd) => {
    assert.equal(Math.round(usd * 1e6) / 1e6, usd, `no float's tail: ${usd}`);
    return sum + Math.round(usd * 1e6);
  }, 0);
  const row = (kind, body, takenAt = 1, refused = null) => ({ kind, body, takenAt, refused });
  const move = (id, from, usd, ...rest) => row("move", { id, from, usd }, ...rest);
  const launched = runLimitsOf({ time_usd: 0.1, other_usd: 0.2, allowances: [{ provider: "daytona", usd: 0.7 }, { provider: "e2b", usd: 1.1 }] });
  const moves = [move("a", "daytona", 0.1), move("b", "e2b", 0.333333), move("c", "daytona", 0.3), move("d", "daytona", 0.3)];
  for (let taken = 0; taken <= moves.length; taken++) assert.equal(micros(limitsNowOf(launched, moves.slice(0, taken))), 2_100_000);
  assert.deepEqual(limitsNowOf(launched, moves), { ...launched, otherUsd: 1.233333, allowances: [{ provider: "e2b", usd: 0.766667 }] }, "one moved whole is left out");
  assert.deepEqual(limitsNowOf(launched, [move("a", "daytona", 0.1, null), move("b", "e2b", 0.1, 5, "refused")]), launched, "one not taken, or refused, moved nothing");
  // A raise over the budgets as they stand keeps the moves taken, those still to be taken, and an allowance moved whole.
  const raised = raisedLimits(limitsAfterRaisesOf(limitsNowOf(launched, moves), moves), { limits: { other_usd: 2, allowances: [{ provider: "daytona", usd: 0.25 }] } });
  assert.ok(!raised.issues, JSON.stringify(raised.issues));
  const raise = row("raise", { capUsd: raised.capUsd, limits: limitsBody(raiseRowLimits(raised.limits, moves)) });
  const now = limitsNowOf(launched, [...moves, raise]);
  const sorted = (limits) => ({ ...limits, allowances: [...limits.allowances].sort((x, y) => x.provider.localeCompare(y.provider)) });
  assert.deepEqual(sorted(now), sorted(raised.limits));
  assert.equal(micros(now), Math.round(raised.capUsd * 1e6));
  const later = move("e", "e2b", 0.7);
  for (const order of [[...moves, raise, later], [...moves, later, raise]]) assert.deepEqual(sorted(limitsNowOf(launched, order)), { ...launched, otherUsd: 2.7, allowances: [{ provider: "daytona", usd: 0.25 }, { provider: "e2b", usd: 0.066667 }] });
});

test("kept budgets that are not budgets read as none", () => {
  for (const kept of [undefined, null, 5, { time_usd: 1 }, { time_usd: 1, other_usd: -1 }, { time_usd: 1, other_usd: 1, allowances: [{ provider: "x", usd: 0 }] }, { time_usd: 1, other_usd: 1, allowances: [{ provider: "x", usd: 1 }, { provider: "x", usd: 1 }] }, { time_usd: 1, other_usd: 1, allowances: "x" }]) {
    assert.equal(runLimitsOf(kept), undefined, JSON.stringify(kept));
  }
});

test("a run's model-key budget leaves out monid's allowance, as it does computer and browser time's: monid's calls go out on the server's monid key; fal's jobs go out on the model key, so fal's allowance stays in", () => {
  const env = {};
  const off = offKeyProviders(env);
  assert.ok(off.has("monid") && !off.has("fal") && !off.has("anthropic"), JSON.stringify([...off]));
  for (const provider of timeProviders(env)) assert.ok(off.has(provider), provider);
  assert.deepEqual([...TOOL_PROVIDERS], ["fal", "monid"]);
  const limits = { timeUsd: 2, otherUsd: 0.5, allowances: [{ provider: "anthropic", usd: 1 }, { provider: "fal", usd: 0.25 }, { provider: "monid", usd: 3 }, { provider: "daytona", usd: 4 }] };
  // other_usd + anthropic's + fal's: never monid's $3 nor daytona's $4.
  assert.equal(modelKeyUsdOf(limits, off), 1.75);
  // And the cap leaves their charges out of the key's spend (the kernel's offModelKey), beside its budget.
  const cap = launchAllowancesOf({ limits }, off, () => true);
  assert.equal(cap.modelKeyUsd(), 1.75);
  assert.ok(cap.offModelKey("monid") && cap.offModelKey("daytona") && !cap.offModelKey("fal") && !cap.offModelKey("anthropic"));
  assert.equal(launchAllowancesOf({ limits }).offModelKey, undefined, "no key budget, nothing left out of it");
});
