// A learned workflow's check starts at the end of the run that compiled it (runner/promotion.ts checkWritten): its replay
// runs run on that run's input and the agent's last runs before it, and once they ended the check is decided at once
// (settleWhenEnded), never waiting for the agent's next run to start or settle it. So a draft compiled at run N is
// promoted before run N+1, and run N+1 is the first served by it. A check that waits for more of the agent's runs
// (draft_after under serve_after) starts nothing at that end and says how many more it needs. A served run's audit
// shadow is listed in its learning work from its start, and its row is written once the two ended, with no later claim.
// The agent's earlier runs are real runs of the store (its list, launches and journals), on a pi run of the faux gateway.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { startAt } from "./learned-workflow-seed-support.mjs";

/** Who each run here was started for (run-caller.ts): one caller, so each run learns from the others. */
const CALLER = "token:default";

const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { readLaunchBody } = await import("../dist/run-launch.js");
const { promotionsOf } = await import("../dist/learn/promote.js");
const { readAudits, shadowRunId } = await import("../dist/learn/audit.js");
const { askedForCompile } = await import("../dist/learn/compile.js");
const { learningWorkOf } = await import("../dist/learning-work.js");
const { workflowDigest } = await import("../dist/runner/workflow-first.js");

const SEAL_KEY = Buffer.alloc(32, 7);
const MODEL = "claude-sonnet-5-5";
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
/** The agent's own answer to every question, in the output format the workflow gives it: what its check scores against. */
const AGENT_SAYS = JSON.stringify({ answer: 42, sure: true });

/** The workflow its compile turn writes: one node answers the question as a number; an escalate hands it back when it is
 *  not sure. */
const FLOW = {
  v: 2, name: "answer",
  schemas: {
    In: { type: "object", required: ["question"], properties: { question: { type: "string" } } },
    Answer: { type: "object", required: ["answer", "sure"], properties: { answer: { type: "number" }, sure: { type: "boolean" } } },
  },
  input: { schemaId: "In" }, output: { schemaId: "Answer", path: "answer" },
  root: { node: "chain", steps: [
    { node: "extract", label: "answer", instructions: "Answer the question; say whether you are sure.", out: "Answer", as: "answer" },
    { node: "escalate", label: "unsure", when: { predicate: "field_equals", path: "answer.sure", value: false }, kind: "unsure", stage: "answer", summary: "not sure of {answer.answer}" },
  ] },
};
/** The digest of the workflow the agent's newest save holds (as its compile wrote it). */
const writtenDigest = async (server) => {
  const { readView, learningOf } = await import("../dist/learn/rows.js");
  const { workflowsAt } = await import("../dist/runner/learning-seed.js");
  const { secretsShown } = await import("../dist/learning.js");
  const main = (await readView(learningOf(server, "agent-1"))).main;
  const [flow] = await workflowsAt({ store: server, agentId: "agent-1", shown: async () => secretsShown([]) }, main);
  return workflowDigest(flow);
};
/** The compile turn's answer: FLOW as its draft, which passes the checks and its dry run. */
const COMPILED = `\`\`\`\`workflow answer\n---\ndescription: Answers a question as a number; use when asked\nexample: {"question":"What is six times seven?"}\n---\n${JSON.stringify(FLOW)}\n\`\`\`\``;

const offers = (body, name) => (body?.tools ?? []).some((tool) => tool?.name === name);
const hasResult = (body) => (body?.messages ?? []).some((message) => Array.isArray(message.content) && message.content.some((block) => block?.type === "tool_result"));
const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((part) => (part?.type === "text" ? part.text : "")).join(""));
const asksCompile = (body) => askedForCompile(textOf((body?.messages ?? []).findLast((message) => message.role === "user")));

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};
const FINAL = ["ended", "failed", "stopped"];

/** An agent of `learning` whose `prior` earlier runs (questions "Question 0" ... , oldest first) ended on its own path, a
 *  runner claiming every run from its stored launch. The agent answers AGENT_SAYS, the workflow's node submits {answer:
 *  42, sure: true}, and a compile ask is answered with COMPILED. */
async function world(t, { learning, prior = 0 }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "learn-check-at-compile-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const gw = await startFauxGateway({
    call: ({ body }) => (offers(body, "submit") && !hasResult(body) ? { name: "submit", input: { value: { answer: 42, sure: true } } } : undefined),
    text: ({ body }) => (offers(body, "submit") ? "submitted" : asksCompile(body) ? COMPILED : AGENT_SAYS),
  });
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await gw.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Learns" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: ["read"], learning } });
  const price = (_model, usage) => ((usage.input ?? 0) * 3 + (usage.output ?? 0) * 15) / 1e6;
  const route = { model: MODEL, provider: { api: "anthropic-messages", origin: gw.url, credential: () => `not-a-secret-${"pi"}` }, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, outputCeiling: 8_192, price, fetch: globalThis.fetch };
  const logs = [];
  const deps = { env: {}, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: async () => ({ release: async () => {} }), log: (line) => logs.push(line) };
  const specOf = async (claim, run) => adapterRunSpecFromLaunch(readLaunchBody((await store.runs.launch(claim.runId)).body), run, deps, claim);
  runner = startRunner({ store, name: "runner-a", ...TIMING, createLoop: createAdapterLoop(specOf) });
  const ended = (id) => until(async () => {
    const row = await server.runs.get(id);
    return FINAL.includes(row?.state) && row.runner === null && row;
  }, `run ${id} ended`);
  const launchOf = (question, learningStart) => ({ input: { content: `${question}?`, question }, title: question, place: { mode: "runner" }, caller: CALLER, model: { provider: "anthropic", modelId: MODEL }, ...(learningStart ? { learning: learningStart } : {}) });
  for (let i = 0; i < prior; i++) {
    await server.runs.create({ id: `prior-${i}`, agentId: "agent-1", revisionId: "rev-1" }, { body: launchOf(`Question ${i}`) });
    assert.equal((await ended(`prior-${i}`)).state, "ended");
  }
  /** Runs `id` on `question` at the agent's newest save now, as the server launches it, to its end. */
  const start = async (id, question) => {
    await server.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: launchOf(question, startAt((await server.learning.seed("agent-1")).save.id)) });
    return ended(id);
  };
  /** The replay runs the agent's checks made (their launch names the run replayed), whatever their state. */
  const replays = async () => {
    const out = [];
    for (const row of await server.runs.list({ agentId: "agent-1" })) if ((await server.runs.launch(row.id)).body?.replay) out.push(row);
    return out;
  };
  const decisions = async () => (await promotionsOf(server.learning, "agent-1")).map(({ digest, decided }) => [digest, decided]);
  return { server, logs, start, replays, decisions };
}

test("compiled at run N: its check replays run N's input and the agent's last runs before it at run N's end, promotes the draft before any other run, and run N+1 is served by it; that run's audit row is written once its shadow ended, with no later run", { timeout: 240_000 }, async (t) => {
  const w = await world(t, { learning: { compile_after: 3, audit_every: 1 }, prior: 2 });
  const compiled = await w.start("run-3", "What is six times seven");
  assert.deepEqual([compiled.state, compiled.metrics?.path], ["ended", "agent"], JSON.stringify(compiled.metrics));
  const DIGEST = await writtenDigest(w.server);
  // Its check started at its end: the replay runs exist with no other run started, on its own input among them.
  const replays = await until(async () => {
    const all = await w.replays();
    return all.length === 3 && all.every((row) => FINAL.includes(row.state) && row.runner === null) && all;
  }, `the check's 3 replay runs started at run-3's end and ended: ${JSON.stringify(w.logs.filter((line) => line.includes("workflow-first")))}`, 30_000);
  assert.deepEqual(replays.map((row) => row.metrics?.replay?.of).sort(), ["prior-0", "prior-1", "run-3"], "the compiling run's input and the agent's last runs before it");
  assert.deepEqual(replays.map((row) => row.metrics?.replay?.outcome), ["answered", "answered", "answered"]);
  // Decided as soon as they ended: promoted with no other run's claim.
  await until(async () => JSON.stringify(await w.decisions()) === JSON.stringify([[DIGEST, "replaying"], [DIGEST, "promote"]]), `promoted with no further run: ${JSON.stringify(await w.decisions())}`, 30_000);
  const work = await learningWorkOf(w.server, "run-3", { learns: true, compiling: false, compiled: true, endedAt: compiled.endedAt, compileBy: null });
  assert.equal(work.state, "ended", JSON.stringify(work));

  // The very next run is served by it, and its audit's shadow is listed from its start and settled with no later claim.
  const next = await w.start("run-4", "What is seven times six");
  assert.deepEqual([next.metrics?.path, next.metrics?.workflow_digest], ["workflow", DIGEST], `served first: ${JSON.stringify(next.metrics)}`);
  const shadow = shadowRunId("run-4");
  const listed = await learningWorkOf(w.server, "run-4", { learns: true, compiling: false, compiled: false, endedAt: next.endedAt, compileBy: null }, async () => null);
  assert.equal(listed.shadow?.run_id, shadow, `its shadow is listed: ${JSON.stringify(listed)}`);
  const row = await until(async () => (await readAudits(w.server.learning, "agent-1")).find((one) => one.run === "run-4" && one.source === "shadow"), "run-4's audit row written once its shadow ended, with no later claim", 30_000);
  assert.deepEqual([row.shadow_run, row.agreed], [shadow, true], JSON.stringify(row));
});

test("a draft whose check waits for more runs (draft_after 2 under serve_after 3): compiled at run 2, its end starts no check and says it needs 1 more run", { timeout: 240_000 }, async (t) => {
  const w = await world(t, { learning: { draft_after: 2, serve_after: 3 }, prior: 1 });
  const compiled = await w.start("run-2", "What is six times seven");
  assert.equal(compiled.state, "ended");
  const DIGEST = await writtenDigest(w.server);
  assert.ok(w.logs.some((line) => line.includes(`answer at ${DIGEST} is new: its check waits for 3 completed runs of the agent's own (serve_after; 2 of 3 so far: it needs 1 more run)`)), w.logs.filter((line) => line.includes("workflow-first")).join("\n"));
  assert.deepEqual(await w.decisions(), [], "no check reserved");
  assert.deepEqual(await w.replays(), []);
});

test("A draft is asked for only where its check can pass (pi).", async t => {
  const { runAllInOverStore } = await import("../dist/store-reads/learning.js");
  const w = await world(t, { learning: { serve_after: 1 } });
  await w.start("first", "What is six times seven");
  const digest = await writtenDigest(w.server);
  await until(async () => (await w.decisions()).some(([, decision]) => decision === "promote"), "promoted");
  const first = await runAllInOverStore(w.server, "first");
  const check = (await promotionsOf(w.server.learning, "agent-1")).at(-1).check.cost_usd;
  assert.ok(first.compile_usd > 0 && check > 0);
  for (const id of ["second", "third"]) {
    const run = await w.start(id, "What is six times seven");
    assert.equal(run.metrics.workflow_digest, digest);
    const figures = await runAllInOverStore(w.server, id);
    assert.deepEqual([figures.compile_usd, figures.check_usd], [0, 0]);
    assert.equal(figures.share_usd, id === "second" ? Math.round((first.compile_usd + check) * 1e6) / 1e6 : 0);
  }
});
