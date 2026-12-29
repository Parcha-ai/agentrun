// The harness conformance suite derives the cases a harness does not do by design from the facts its adapter declares
// (AdapterFacts), never from a list kept by hand: steer false rules out the mid-turn steer, the steer's origin (taken
// by the turn in flight) and a runner lost after placing a steer; rerunsStarted false (a harness whose started call is
// never run again, only its model calls again) rules out the replay-safe rerun and the bounded restarts of a call that
// faults every time. Flip a fact and its cases run: claude-agent and Codex no longer declare it (their resume runs a
// replay-safe call a crash or a lapse cut again), so both cases run on them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { facts as claudeFacts } from "@parcha/agentrun-harness-claude/facts";
import { facts as codexFacts } from "@parcha/agentrun-harness-codex/facts";
import { factsRuleOut, registerHarnessConformance } from "../dist/runner/conformance/harness.js";

test("steer false and rerunsStarted false rule out their cases, each with why", () => {
  const out = factsRuleOut({ id: "a-cli", steer: false, rerunsStarted: false });
  assert.deepEqual(Object.keys(out).sort(), ["fault-restarts-bounded", "replay-safe-rerun", "steer-mid-turn", "steer-origin", "steer-placed-crash"]);
  assert.match(out["replay-safe-rerun"], /a CLI never reruns a call that started; only the model calls again/);
  assert.match(out["steer-mid-turn"], /steer false/);
  assert.match(out["steer-origin"], /steer false/);
  assert.match(out["steer-placed-crash"], /steer false/);
});

test("recoversCutAnswers rules out one output-limit case: above 0 the cut final answer, 0 the run going on from a cut", () => {
  assert.deepEqual(Object.keys(factsRuleOut({ id: "a-cli", steer: true, recoversCutAnswers: 3 })), ["length-ends-completed"]);
  assert.match(factsRuleOut({ id: "a-cli", steer: true, recoversCutAnswers: 3 })["length-ends-completed"], /up to 3 times in one turn/);
  assert.deepEqual(Object.keys(factsRuleOut({ id: "a-cli", steer: true, recoversCutAnswers: 0 })), ["length-mid-run"]);
});

test("a harness that steers and reruns a started call has nothing ruled out", () => {
  assert.deepEqual(factsRuleOut({ id: "pi", steer: true }), {});
  assert.deepEqual(factsRuleOut(undefined), {});
});
test("claude-agent's own facts rule out the four cases: it steers mid-turn, so its steer cases run; its resume reruns a replay-safe call a crash cut, so the rerun cases run; its CLI resumes a cut answer itself, so a single cut never ends its run; it defers MCP tools behind its own tool search, so the host's tools_search and tools_call are not offered", () => {
  assert.equal(claudeFacts.steer, true);
  assert.equal(claudeFacts.rerunsStarted, undefined);
  assert.deepEqual(Object.keys(factsRuleOut(claudeFacts)).sort(), ["length-ends-completed", "meta-call-deny", "meta-call-park", "meta-search"]);
  assert.match(factsRuleOut(claudeFacts)["meta-search"], /ownToolSearch/);
  assert.match(factsRuleOut(claudeFacts)["length-ends-completed"], /up to 3 times in one turn/);
});

test("codex's own facts rule out the four cases: a cut ends its turn, so no later step of the turn follows one; it runs scripts in its own code mode, so the host's codemode is not offered; it steers mid-turn, so none of the steer cases", () => {
  assert.deepEqual(Object.keys(factsRuleOut(codexFacts)).sort(), ["length-mid-run", "meta-codemode-crash", "meta-codemode-park", "meta-codemode-stop"]);
  assert.match(factsRuleOut(codexFacts)["meta-codemode-park"], /ownCodemode/);
});

test("codex on a model it runs no code mode for (its adapter's ownCodemode false) runs the host's codemode cases: only its cut case stays ruled out", async () => {
  const { codexRunsCodeMode } = await import("@parcha/agentrun-harness-codex");
  const { codexSubject, MODEL } = await import("./conformance-codex.mjs");
  assert.equal(codexRunsCodeMode(MODEL), false, "the suite's Codex model is one Codex runs no code mode for");
  assert.equal(codexSubject.ownCodemode, false, "the subject says so, from its adapter's answer for its model");
  assert.deepEqual(Object.keys(factsRuleOut(codexFacts, codexSubject.ownCodemode)).sort(), ["length-mid-run"]);
  assert.match(factsRuleOut(codexFacts, true)["meta-codemode-park"], /its own code mode on this model/);
});

test("a loop with no host tools over its tools skips their cases, saying so", () => {
  const registered = [];
  registerHarnessConformance({ name: "s", createLoop: () => undefined, metaTools: false }, { test: (name, options) => registered.push([name, options.skip]) });
  const skips = registered.filter(([name]) => /tools_search|tools_call|codemode/.test(name)).map(([, skip]) => skip);
  assert.equal(skips.length, 6);
  assert.ok(skips.every((skip) => /no tools_search, tools_call or codemode/.test(skip)), JSON.stringify(skips));
});

test("registered, a ruled-out case is skipped saying it is by design; the rest run", () => {
  const registered = [];
  registerHarnessConformance({ name: "s", createLoop: () => undefined, facts: { id: "s", steer: false, rerunsStarted: false } }, { test: (name, options) => registered.push([name, options.skip]) });
  const skipOf = (title) => registered.find(([name]) => name.includes(title))?.[1];
  assert.match(skipOf("replay-safe tool reruns after a crash"), /does not do this by design: a CLI never reruns/);
  assert.equal(skipOf("park on ask; resume on the command row"), undefined, "case 10 runs");
});

test("the claude-agent subject runs steer-placed-crash: its loop keeps a CLI's record, so a runner can be lost between a steer's placement and its take", async () => {
  const { claudeAgentSubject } = await import("./conformance-claude-agent.mjs");
  const registered = [];
  registerHarnessConformance(claudeAgentSubject, { test: (name, options) => registered.push([name, options.skip]) });
  const crash = registered.filter(([name]) => name.includes("a steer placed by a runner lost before its row was taken"));
  assert.equal(crash.length, 1);
  assert.equal(crash[0][1], undefined, `steer-placed-crash is not skipped: ${crash[0][1]}`);
});
