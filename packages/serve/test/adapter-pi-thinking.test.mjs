// A pi run thinks at its effort: the session spec's `thinking` (the launch's effort, adapter-run-spec.ts) is the pi
// agent's thinking level, so a model that reasons is asked to think at it. With none, pi's own default holds.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeOpenSessions, hostTools, MODEL, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { capRun, quiet, SONNET } from "./adapter-pi-cap-support.mjs";
import { specFor } from "./runner-spec-support.mjs";

const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { subagentTool } = await import("../dist/runner/subagent.js");
after(closeOpenSessions);

const provider = { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"pi-thinking"}` };

/** One pi run on a model that reasons, its session at `thinking` (or none): every request body pi sent. */
async function bodiesAt(t, thinking) {
  const requests = [];
  const fetch = scriptedOrigin([{ say: "done" }], requests);
  const specOf = () => (_claim, run) => ({
    adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: MODEL, like: { reasoning: true, maxTokens: 64_000 }, provider, fetch, price: () => 0 }),
    session: { key: "root", label: "root", system: ["Answer."], tools: hostTools({}), context: "fresh", ...(thinking ? { thinking } : {}) },
    input: "Answer.",
    hooks: quiet,
    gate: () => "allow",
  });
  const { row } = await capRun(t, { script: [{ say: "done" }], specOf, runCap: { capUsd: () => undefined, modelOf: () => SONNET } });
  assert.equal(row.state, "ended", `the run ended: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
  return requests;
}

test("a pi session's thinking is its agent's thinking level: a reasoning model is asked to think at it", async (t) => {
  const low = await bodiesAt(t, "low");
  const high = await bodiesAt(t, "high");
  assert.ok(low.length >= 1 && high.length >= 1, "pi asked the model");
  // Anthropic's wire, on a model that thinks adaptively only: thinking on, at the level by name.
  assert.deepEqual([low[0].thinking?.type, low[0].output_config?.effort], ["adaptive", "low"], `low: ${JSON.stringify(low[0].thinking)}`);
  assert.deepEqual([high[0].thinking?.type, high[0].output_config?.effort], ["adaptive", "high"], `high: ${JSON.stringify(high[0].thinking)}`);
  const none = await bodiesAt(t, undefined);
  assert.notDeepEqual(none[0].output_config, high[0].output_config, `none leaves pi's default: ${JSON.stringify(none[0].thinking)}`);
});

test("a pi run's spec carries the launch's effort as its session's thinking, and none without one", async (t) => {
  const { spec } = await specFor(t, { body: { instructions: "Do it." }, launch: { effort: "high" } });
  assert.equal(spec.session.thinking, "high");
  const { spec: none } = await specFor(t, { body: { instructions: "Do it." } });
  assert.equal(none.session.thinking, undefined);
});

/** One pi run at session thinking "low" whose agent calls subagent once with `args`: every request body pi sent, the
 *  child's (its system says it is a subagent) and the run's own apart. */
async function subagentBodies(t, args) {
  const requests = [];
  const script = [{ call: "subagent", args: { prompt: "Say hi", ...args } }, { say: "done" }];
  const fetch = scriptedOrigin(script, requests);
  const tool = subagentTool({ granted: [], sessionNames: () => [], tier: () => ({ why: "none here" }) });
  const specOf = () => (_claim, run) => ({
    adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: MODEL, like: { reasoning: true, maxTokens: 64_000 }, provider, fetch, price: () => 0, tools: [tool] }),
    session: { key: "root", label: "root", system: ["Answer."], tools: hostTools({}), context: "fresh", thinking: "low" },
    input: "Answer.",
    hooks: quiet,
    gate: () => "allow",
  });
  const { row } = await capRun(t, { script, specOf, runCap: { capUsd: () => undefined, modelOf: () => SONNET } });
  assert.equal(row.state, "ended", `the run ended: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
  const child = (body) => JSON.stringify(body.system ?? "").includes("You are a subagent.");
  return { child: requests.filter(child), own: requests.filter((body) => !child(body)) };
}

test("a subagent call's effort is its child's thinking level, reaching the child's model request; absent, the child thinks as the agent does", async (t) => {
  const high = await subagentBodies(t, { effort: "high" });
  assert.ok(high.child.length >= 1 && high.own.length >= 2, `the child and the run both asked: ${high.child.length}, ${high.own.length}`);
  assert.deepEqual(high.child.map((body) => body.output_config?.effort), high.child.map(() => "high"), `the child thinks high: ${JSON.stringify(high.child.map((body) => body.thinking))}`);
  assert.deepEqual(high.own.map((body) => body.output_config?.effort), high.own.map(() => "low"), "the run's own requests stay at its own low");
  const same = await subagentBodies(t, {});
  assert.ok(same.child.length >= 1);
  assert.deepEqual(same.child.map((body) => body.output_config?.effort), same.child.map(() => "low"), `no effort: the agent's own level: ${JSON.stringify(same.child.map((body) => body.thinking))}`);
});
