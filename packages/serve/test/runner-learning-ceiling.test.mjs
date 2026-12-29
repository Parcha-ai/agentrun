// A run under a ceiling (its host may raise its cap up to it) parks for a raise rather than send a step its cap would cut,
// but never its learning: a request of the end-of-run step (reflecting) is admitted under learning's own ceiling, and a
// refusal there drops the learning (learning_bound), never parks the run. So the compile turn's request its learning
// ceiling cuts is sent cut, as on a run with no ceiling, and its learning goes on. The job's own step under the same
// ceiling still parks. pi through the adapter loop (conformance-pi-adapter.mjs) on the end-of-run step.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { cap, quiet, SONNET, sleep, STEADY } from "./adapter-pi-cap-support.mjs";

after(closeOpenSessions);

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { createReflectHook } = await import("../dist/runner/reflect-hook.js");
const { seedOf } = await import("../dist/learning.js");

/** Sonnet's list price, the booking's. */
const listPrice = (_model, usage) => (usage.input * 3 + usage.output * 15 + (usage.cacheRead ?? 0) * 0.3 + (usage.cacheWrite ?? 0) * 3.75) / 1e6;
const lastUserText = (body) => {
  const content = [...(body.messages ?? [])].reverse().find((message) => message.role === "user")?.content;
  return typeof content === "string" ? content : (content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
};
/** The compile turn's prompt (learn/compile.ts compilePrompt, a new workflow). */
const isCompile = (body) => /Compile the whole job/.test(lastUserText(body));
/** The same model priced past what learning's ceiling leaves for its whole ask: $100 a million output tokens. */
const PRICEY = Object.freeze({ ...SONNET, price: { ...SONNET.price, output: 100 } });
const CAP = 1;

/** Run-1 under a $1 cap (learning's ceiling: $3) and `ceilingUsd`, its job's requests priced as `jobModel`, its compile
 *  turn's as PRICEY; settled at its end or its park. */
async function run(t, { ceilingUsd, jobModel = SONNET }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-learning-ceiling-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const stores = [];
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of stores) await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Learns" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: [], learning: true } });
  const seed = await seedOf(dir, server, "agent-1");
  const body = { input: { content: "Follow the script." }, title: "t", place: { mode: "runner" }, learning: { seed: seed.sha, section: "" }, max_cost_usd: CAP };
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body });
  const sent = [];
  let answered = false;
  const fetch = async (url, init = {}) => {
    const request = JSON.parse(String(init.body ?? "{}"));
    const step = (request.messages ?? []).filter((message) => message.role === "assistant").length;
    const answer = await scriptedOrigin([{ say: "The job's answer." }, ...Array.from({ length: step }, () => ({ say: "No change." }))], sent)(url, init);
    answered = true;
    return answer;
  };
  const endOfRun = createReflectHook({
    facts: async () => ({ learns: true, costUsd: 0 }),
    feedback: async () => [],
    correctionRefused: async () => [],
    compileFacts: async () => ({ mode: "new", reference: "REF", traces: [], tools: [], judges: false }),
    checkDraft: async () => ({ errors: ["the scripted answer is no draft"] }),
    commit: async () => assert.fail("nothing is committed: the draft was refused"),
  });
  const spec = piAdapterSpec({ script: [], tools: {}, hooks: quiet, agentId: "agent-1" }, { fetch, price: listPrice });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  stores.push(store);
  const job = createAdapterLoop(async (claim, launched) => ({
    ...(await spec(claim, launched)),
    cap: { capUsd: CAP, park: (refusal) => cap.parkOf(refusal, CAP), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf },
    runCap: { capUsd: () => CAP, modelOf: () => (answered ? PRICEY : jobModel), ...(ceilingUsd === undefined ? {} : { ceilingUsd: () => ceilingUsd }) },
    endOfRun,
  }));
  runners.push(startRunner({ store, createLoop: job, name: "runner-1", ...STEADY }));
  const from = Date.now();
  let row;
  for (;;) {
    row = await server.runs.get("run-1");
    if (row.state === "parked" || (row.runner === null && !["running", "queued"].includes(row.state))) break;
    if (Date.now() - from > 60_000) assert.fail(`run-1 did not settle: ${JSON.stringify(row)}`);
    await sleep(25);
  }
  const learned = await server.learning.proposal("run-1");
  return { row, sent, proposal: learned?.proposal };
}

test("under a $10 ceiling, the compile turn's request its learning ceiling cuts is sent cut as with no ceiling, never parked, and its learning goes on", { timeout: 120_000 }, async (t) => {
  const plain = await run(t, {});
  const ceiled = await run(t, { ceilingUsd: 10 });
  const compiled = (sent) => sent.filter(isCompile);
  assert.equal(compiled(plain.sent).length, 1, "with no ceiling, the compile request is sent");
  assert.ok(compiled(plain.sent)[0].max_tokens < SONNET.outputCeiling, `cut by learning's ceiling: ${compiled(plain.sent)[0].max_tokens}`);
  assert.deepEqual(compiled(ceiled.sent), compiled(plain.sent), "under the ceiling, the same request, cut the same way");
  assert.equal(ceiled.row.state, "ended", `never parked: ${JSON.stringify(ceiled.row)}`);
  assert.notEqual(ceiled.proposal?.reason, "learning_bound", `its learning is not dropped at the bound: ${JSON.stringify(ceiled.proposal)}`);
});

test("under the same ceiling, the job's own step its cap would cut parks the run for a raise", { timeout: 120_000 }, async (t) => {
  const { row, sent } = await run(t, { ceilingUsd: 10, jobModel: PRICEY });
  assert.equal(row.state, "parked", JSON.stringify(row));
  assert.equal(sent.length, 0, "nothing sent cut");
});
