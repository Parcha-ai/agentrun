// A run its host never raises (RunCreate `raises: "never"`, raises/1, paid-calls.ts Ledger.raises): a paid tool call the
// run's cap refuses for room is answered to the agent in words that name no raise, and the run goes on without it, where a
// run that may be raised pauses there and parks at its next request (adapter-paid-pause.test.mjs). An owed step (time
// already used) and a refused model request park either way. The start takes the field only as "never", keeps it in its
// launch and serves it on the run read, and capabilities and the document say the server takes it. No key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cap, capRun, rootEntries } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { agent, serve, whenFree } from "./support.mjs";
import { after } from "node:test";

const { paidRequest, paidStep, bookedIn } = await import("../dist/paid-calls.js");
const { parallelSearchFee } = await import("@parcha/agentrun-web");
const { timelineOf } = await import("../dist/timeline/index.js");
const { readLaunchBody, launchBody } = await import("../dist/run-launch.js");
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
after(closeOpenSessions);

/** The run's own model, free: its requests always fit, so only the paid call meets the cap. */
const FREE = { id: "claude-sonnet-5-5", api: "anthropic-messages", price: { input: 0, output: 0 }, outputCeiling: 8_192 };
const NO_RAISE = /this run's budget will not be raised: go on without /;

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
        text = `searched (${(await paidRequest(parallelSearchFee(10), async () => (reached++, new Response("{}", { status: 200 })))).status})`;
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
