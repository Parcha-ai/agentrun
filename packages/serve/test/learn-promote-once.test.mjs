// Promote once (runner/promotion.ts startCheck/settleCheck, learn/compile.ts compileDue, learning-setting.ts): an agent
// whose definition says `learning: { compile_after, agree_min, alone_min }` (each optional; true is every default)
// compiles its job once, at compile_after completed agent runs, and checks the draft once: a replay of it on the inputs
// of the agent's last compile_after completed runs, each judged against its best known answer: a grade's expected answer
// where the input's run has one, else the agent's own recorded answer (learn/field-check.ts; no teacher). It is promoted
// when, of those inputs, it answered at least alone_min alone and every field passes (against the agent's answers: at
// least agree_min of those said what the agent said); else held, and the agent's next run recompiles it once with the
// inputs it did not agree on as data; that revision is checked the same way, then promoted or stopped: nothing compiles
// again. A check's promotion is never moved by its served runs' grades, a refit or a second replay.
//   (a) no compile before compile_after completed runs, exactly one at it (a definition's 5);
//   (b) a passing draft promotes and serves workflow-first on the next fitting run;
//   (c) under a bar: held, the next run's compile asks for one revision with the disagreements, and that revision's check
//       promotes it;
//   (d) the revision's check holds it too: stopped, and no run after compiles anything;
//   (e) the definition's numbers stand in for the defaults: at agree_min 0.9, 4 of 5 is held (the default 0.8 passes it);
//   (f) on graded inputs, the grade's expected answer is the known answer of each key it holds, not the agent's;
//   and a check's promotion never queues a rival, never refits on its served runs' grades, never replays again.
// The agent's earlier runs are real runs of the store (its list, launches and journals), on a pi run of the faux gateway.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { currentDigest, landWorkflows, putPromotions, readmeOf, startAt } from "./learned-workflow-seed-support.mjs";
import { hookServer } from "./trigger-support.mjs";
import { CORRECTED_HOLD } from "../dist/runner/promotion.js";
import { runLearningEnd } from "../dist/store-reads/learning.js";
import { wordsOf, said } from "../dist/learning-words.js";
import { correctionAppliesOf } from "../dist/runner/learning-end.js";

/** Who each run here was started for (run-caller.ts): one caller, so each run learns from the others. */
const CALLER = "token:default";

const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { StoreLaunchMissing } = await import("../dist/store/store.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { childLoops } = await import("../dist/runner/run-child-host.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { readLaunchBody } = await import("../dist/run-launch.js");
const { putGrade, promotionsOf, promotionsShown, recordPromotion } = await import("../dist/learn/promote.js");
const { WORKFLOW_NAME } = await import("../dist/learn/workflow-draft.js");
const { learningCommit } = await import("../dist/learn/commit.js");
const { learningOf } = await import("../dist/learn/rows.js");
const { workflowDigest } = await import("../dist/runner/workflow-first.js");
const { askedForCompile } = await import("../dist/learn/compile.js");
const { secretsShown } = await import("../dist/learning.js");
const { LEARNING_JUDGE_KEY, startLearningRelay } = await import("../dist/learning-judge.js");
const { mintSecret } = await import("../dist/standard-webhooks.js");

const SEAL_KEY = Buffer.alloc(32, 7);
const MODEL = "claude-sonnet-5-5";
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
/** The agent's own answer to every question, in the output format the workflow gives it (its `answer` object): what
 *  each check scores the draft against. */
const AGENT_SAYS = JSON.stringify({ answer: 42, sure: true });

/** The learned workflow: one node answers the question as a number; an escalate hands it back when it is not sure.
 *  `how`: its node's instructions (a revision changes them, so the faux node can answer it otherwise). */
const answerFlow = (how = "Answer the question; say whether you are sure.") => ({
  v: 2, name: "answer",
  schemas: {
    In: { type: "object", required: ["question"], properties: { question: { type: "string" } } },
    Answer: { type: "object", required: ["answer", "sure"], properties: { answer: { type: "number" }, sure: { type: "boolean" } } },
  },
  input: { schemaId: "In" }, output: { schemaId: "Answer", path: "answer" },
  root: { node: "chain", steps: [
    { node: "extract", label: "answer", instructions: how, out: "Answer", as: "answer", tier: "fast" },
    { node: "escalate", label: "unsure", when: { predicate: "field_equals", path: "answer.sure", value: false }, kind: "unsure", stage: "answer", summary: "not sure of {answer.answer}" },
  ] },
});
const REVISED = "Answer the question exactly; say whether you are sure.";
const FIRST = answerFlow();
const DIGEST = workflowDigest({ workflow: JSON.stringify(FIRST) });
const DIGEST_2 = workflowDigest({ workflow: JSON.stringify(answerFlow(REVISED)) });

/** A compile answer whose draft fails its dry run (its answer's state is never written): the compile's failure is on a
 *  promotion record, and no draft ever lands from the faux model. */
const draftOf = (name, flow) => `\`\`\`\`workflow ${name}\n---\ndescription: Answers a question as a number; use when asked\nexample: {"question":"What is six times seven?"}\n---\n${JSON.stringify(flow)}\n\`\`\`\``;
const brokenDraft = (name = "answer") => draftOf(name, { ...FIRST, name, root: { node: "chain", steps: [{ ...FIRST.root.steps[0], as: "other" }] } });

const offers = (body, name) => (body?.tools ?? []).some((tool) => tool?.name === name);
const hasResult = (body) => (body?.messages ?? []).some((message) => Array.isArray(message.content) && message.content.some((block) => block?.type === "tool_result"));
const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((part) => (part?.type === "text" ? part.text : "")).join(""));
/** The request's last user message, when it is a compile ask (learn/compile.ts askedForCompile): its text, else "". */
const compileAskOf = (body) => {
  const last = (body?.messages ?? []).findLast((message) => message.role === "user");
  return askedForCompile(textOf(last)) ? textOf(last) : "";
};

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** An agent of `learning` whose `prior` earlier runs (questions "Question 0" … , oldest first) ended on its own path
 *  before `flows` landed on its learning (none: nothing lands), a runner claiming every run from its stored
 *  launch. The agent answers AGENT_SAYS; the workflow's node submits `submit(requestText)` ({answer: 42, sure: true}
 *  by default); a compile ask is answered with brokenDraft(draftName). `landsRevision`: the revision ask is refused
 *  instead (its turn ends before it answers: no draft of it failed its checks), for a test that lands the revision
 *  itself, as a graded recompile merges it. `revision`: a revision ask is answered with this workflow as its draft, one
 *  that passes the checks. `env`: the runner's environment (a secret-named value in it is one the run refuses). `hook`: a
 *  launch hook's host (trigger-support.mjs hookServer) that judges what the agent learned, as an API-only server's does:
 *  its row, and the server's relay to it. `wait`: what a model request waits for before it is answered. */
async function world(t, { learning, tools = ["read"], prior = 0, flows = [{ name: "answer", description: "Answers a question as a number", workflow: FIRST }], submit, landsRevision = false, revision, env = {}, draftName, childRuns = false, hook, wait } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "learn-promote-once-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const gw = await startFauxGateway({
    wait,
    call: ({ body }) => (offers(body, "submit") && !hasResult(body) ? { name: "submit", input: { value: submit ? submit(JSON.stringify(body)) : { answer: 42, sure: true } } } : undefined),
    text: ({ body }) => (offers(body, "submit") ? "submitted" : revision && compileAskOf(body).startsWith("One more turn: revise") ? draftOf("answer", revision) : compileAskOf(body) ? brokenDraft(draftName) : AGENT_SAYS),
    refuse: ({ body }) => ((typeof landsRevision === "function" ? landsRevision() : landsRevision) && compileAskOf(body).startsWith("One more turn: revise") ? { message: "the test lands this revision itself" } : undefined),
  });
  let runner, relay;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await relay?.close().catch(() => {});
    await gw.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Learns" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools, learning } });
  if (hook) {
    await server.settings.put(LEARNING_JUDGE_KEY, { v: 1, judged: true, relay: true });
    relay = startLearningRelay({ settings: server.settings, hook: { url: hook.url, secret: mintSecret() } });
  }
  const price = (_model, usage) => ((usage.input ?? 0) * 3 + (usage.output ?? 0) * 15) / 1e6;
  const route = { model: MODEL, provider: { api: "anthropic-messages", origin: gw.url, credential: () => `not-a-secret-${"pi"}` }, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, outputCeiling: 8_192, price, fetch: globalThis.fetch };
  const logs = [];
  // `childRuns`: each run a process of its own (run-child-host.ts childLoops), as the CLI's start runs them: its model
  // the faux gateway's Messages route (ANTHROPIC_BASE_URL), on a dummy key its claim hands it; its store writes, its
  // promotion's among them, the runner's.
  const runEnv = childRuns ? { PATH: process.env.PATH, TMPDIR: dir, ANTHROPIC_BASE_URL: gw.url, ANTHROPIC_API_KEY: `not-a-secret-${"pi"}`, ...env } : env;
  const deps = { env: runEnv, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: async () => ({ release: async () => {} }), log: (line) => logs.push(line) };
  const specOf = async (claim, run) => adapterRunSpecFromLaunch(readLaunchBody((await store.runs.launch(claim.runId)).body), run, deps, claim);
  const createLoop = childRuns ? childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: deps.log }) : createAdapterLoop(specOf);
  runner = startRunner({ store, name: "runner-a", ...TIMING, createLoop });
  const ended = (id) => until(async () => {
    const row = await server.runs.get(id);
    return ["ended", "failed", "stopped"].includes(row?.state) && row.runner === null && row;
  }, `run ${id} ended`);
  const launchOf = (question, learningStart, cap) => ({ input: { content: `${question}?`, question }, title: question, place: { mode: "runner" }, caller: CALLER, model: { provider: "anthropic", modelId: MODEL }, ...(learningStart ? { learning: learningStart } : {}), ...(cap !== undefined ? { max_cost_usd: cap } : {}) });
  // The agent's earlier runs: by hand, each ended before the next starts (the newest last), no learning start.
  for (let i = 0; i < prior; i++) {
    await server.runs.create({ id: `prior-${i}`, agentId: "agent-1", revisionId: "rev-1" }, { body: launchOf(`Question ${i}`) });
    const row = await ended(`prior-${i}`);
    // No learning start: its runs learn nothing and have no workflow to take (no path metric), the agent's own all the same.
    assert.deepEqual([row.state, row.metrics?.path], ["ended", undefined], JSON.stringify(row));
  }
  if (flows.length) await landWorkflows(server, "agent-1", flows);
  /** Each run's compile asks: by run id, the asks its requests made (`compiles` reads them after the run). */
  const asks = new Map();
  /** Runs `id` on `question` at the agent's newest save now, as the server launches it (under `cap`, when given; at save
   *  `seed`, when given: a run launched then, queued until now; `use`: a run that starts from what its agent learned and
   *  keeps nothing, so asks no compile turn); its compile asks kept. */
  const start = async (id, question, { cap, seed, use } = {}) => {
    const before = gw.requests.length;
    const learningStart = startAt(seed ?? (await server.learning.seed("agent-1")).save.id);
    await server.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: launchOf(question, use ? { ...learningStart, use: true } : learningStart, cap) });
    const row = await ended(id);
    asks.set(id, gw.requests.slice(before).map((request) => compileAskOf(request.body)).filter(Boolean));
    return row;
  };
  /** A person's follow-up `text` on ended run `id`: the run opens again, takes it as a message and ends; its asks kept. */
  const followUp = async (id, text) => {
    const before = gw.requests.length;
    await server.runs.reopen(id, { kind: "steer", body: { text } });
    const row = await ended(id);
    asks.set(`${id}+`, gw.requests.slice(before).map((request) => compileAskOf(request.body)).filter(Boolean));
    return row;
  };
  /** The replay runs the agent's checks made (their launch names the run replayed), whatever their state. */
  const replays = async () => {
    const out = [];
    for (const row of await server.runs.list({ agentId: "agent-1" })) if ((await server.runs.launch(row.id)).body?.replay) out.push(row);
    return out;
  };
  const replaysEnded = (count) => until(async () => {
    const all = await replays();
    return all.length === count && all.every((row) => ["ended", "failed", "stopped"].includes(row.state) && row.runner === null) && all;
  }, `the ${count} replay runs ended`);
  return { dir, server, gw, logs, start, followUp, asks, replays, replaysEnded };
}

/** Lands `workflow` as the next revision of `answer` on the agent's learning, as a graded recompile merges it. */
async function landRevision(store, workflow, runId) {
  const merged = await learningCommit(learningOf(store, "agent-1"), {
    runId, reason: "revised answer",
    files: [{ path: "workflows/answer/workflow.json", text: JSON.stringify(workflow) }, { path: "workflows/answer/README.md", text: readmeOf("answer", "Answers a question as a number") }],
  });
  assert.equal(merged.ok, true, JSON.stringify(merged));
}

const decisions = async (server) => (await promotionsOf(server.learning, "agent-1")).map(({ digest, decided }) => [digest, decided]);

// Compile once: a draft that fails its checks is the compile's attempt, on a promotion record (a hold naming the failed
// check, nothing checked). The first earns the one recompile, as a check's hold does; the recompile's failure stops.
test("(a, e) compile_after 5 on the definition: runs 1-4 compile nothing, run 5 is asked its one compile, run 6 its one recompile, then none", { timeout: 240_000 }, async (t) => {
  const w = await world(t, { learning: { compile_after: 5 }, flows: [] });
  const asked = [];
  for (let i = 1; i <= 8; i++) {
    const row = await w.start(`run-${i}`, `Question ${i}`);
    assert.equal(row.state, "ended", JSON.stringify(row));
    asked.push(w.asks.get(`run-${i}`).length > 0);
  }
  assert.deepEqual(asked, [false, false, false, false, true, true, false, false], "compiled at the 5th completed run, its one recompile at the 6th, never again");
  for (const id of ["run-5", "run-6"]) assert.ok(w.asks.get(id)[0].startsWith("One more turn: write this agent's job as a learned workflow."), w.asks.get(id)[0].slice(0, 200));
  const records = await promotionsOf(w.server.learning, "agent-1");
  assert.deepEqual(records.map(({ workflow, decided, check }) => [workflow, decided, check?.attempt, check?.n, check?.stopped ?? false]), [["answer", "hold", 1, 0, false], ["answer", "hold", 2, 0, true]], JSON.stringify(records));
  for (const { reason } of records) assert.match(reason, /^its draft failed its checks: .+/, reason);
  assert.notEqual(records[0].digest, records[1].digest, "each compile's failure is its own record");
});

// Review on #3064 (PRRT_kwDOUmdVMs64Qed-): a failed draft's name and errors are the model's words, cut of the run's own
// refuse values before its promotion record is saved or logged; the promotions read cuts only the server's secrets. A
// per-run credential that passes WORKFLOW_NAME (lowercase), named as the draft, reaches none of them.
test("a compile whose failed draft is named after a per-run credential: the credential is not in its promotion record, the promotions read or the log", { timeout: 180_000 }, async (t) => {
  const credential = ["run", "pass", randomBytes(8).toString("hex")].join("-");
  assert.match(credential, WORKFLOW_NAME, "a name the compile turn takes");
  const w = await world(t, { learning: { compile_after: 1 }, flows: [], env: { WIDGET_TOKEN: credential }, draftName: credential });
  const row = await w.start("run-1", "Question 1");
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.equal(w.asks.get("run-1").length > 0, true, "the first completed run is asked its compile");
  const records = await promotionsOf(w.server.learning, "agent-1");
  assert.deepEqual(records.map(({ decided, check }) => [decided, check?.attempt, check?.n]), [["hold", 1, 0]], JSON.stringify(records));
  assert.match(records[0].reason, /^its draft failed its checks: .+/, records[0].reason);
  assert.ok(w.logs.some((line) => line.includes("failed its checks (attempt 1)")), w.logs.join("\n"));
  const read = promotionsShown(records, secretsShown([]));
  for (const [where, text] of [["the saved record", JSON.stringify(records)], ["the promotions read", JSON.stringify(read)], ["the log", w.logs.join("\n")]]) {
    assert.equal(text.includes(credential), false, `${where} holds the run's credential: ${text.slice(0, 2_000)}`);
  }
});

test("(a) learning true: the default compile_after is 20, not an earlier count of notes or runs", { timeout: 180_000 }, async (t) => {
  const w = await world(t, { learning: true, prior: 18, flows: [] });
  const nineteenth = await w.start("run-19", "Question 19");
  assert.equal(nineteenth.state, "ended");
  assert.deepEqual(w.asks.get("run-19"), [], "19 completed runs: not due");
  await w.start("run-20", "Question 20");
  assert.equal(w.asks.get("run-20").length > 0, true, "the 20th completed run is asked its compile");
});

test("(b) a draft that says what the agent said on its last runs, alone, is promoted by its check and serves the next fitting run first; it never queues, refits or replays again", { timeout: 180_000 }, async (t) => {
  const w = await world(t, { learning: { compile_after: 5 }, prior: 5 });
  const first = await w.start("run-1", "What is six times seven");
  assert.equal(first.metrics?.path, "agent", `the agent takes the run while the draft is checked: ${JSON.stringify(first.metrics)}`);
  assert.ok(w.logs.some((line) => line.includes(`answer at ${DIGEST} is new: checking it on 5 inputs of the agent's last 5 completed runs against its own answers before it serves`)), w.logs.join("\n"));
  const runs = await w.replaysEnded(5);
  assert.deepEqual(runs.map((row) => [row.state, row.metrics?.path, row.metrics?.replay?.outcome]), runs.map(() => ["ended", "replay", "answered"]));
  assert.deepEqual(runs.map((row) => row.metrics.replay.of).sort(), ["prior-0", "prior-1", "prior-2", "prior-3", "prior-4"], "the inputs of the agent's last 5 completed runs");
  const second = await w.start("run-2", "What is seven times six");
  assert.deepEqual([second.metrics?.path, second.metrics?.workflow_digest], ["workflow", DIGEST], `served first: ${JSON.stringify(second.metrics)}`);
  const records = await promotionsOf(w.server.learning, "agent-1");
  assert.deepEqual(records.map(({ decided }) => [decided]), [["replaying"], ["promote"]]);
  const { fields, ...check } = records[1].check;
  assert.deepEqual({ ...check, of: [...check.of].sort(), cost_usd: typeof check.cost_usd }, {
    compile_after: 5, agree_min: 0.8, alone_min: 0.7, attempt: 1, n: 5, agreed: 5, alone: 5, agent_agreed: 5, joint: true,
    of: ["prior-0", "prior-1", "prior-2", "prior-3", "prior-4"], cost_usd: "number", outcomes: { answered: 5, handed_back: 0, failed: 0, skipped_write: 0 },
  });
  assert.deepEqual(Object.entries(fields).map(([name, one]) => [name, one.workflow_right, one.n, one.known, one.pass]), [["answer", 5, 5, "agent", true]]);
  // Its served runs graded wrong, 20 of them: a graded check would hold or refit it. A check's promotion stands.
  for (let i = 0; i < 20; i++) await putGrade(w.server.learning, "agent-1", { run: `served-${i}`, correct: false, expected: { answer: 41 }, source: "eval", at: new Date().toISOString(), path: "workflow", workflow: "answer", digest: DIGEST });
  const third = await w.start("run-3", "What is two times twenty-one");
  assert.deepEqual([third.metrics?.path, third.metrics?.workflow_digest], ["workflow", DIGEST], JSON.stringify(third.metrics));
  assert.deepEqual(await decisions(w.server), [[DIGEST, "replaying"], [DIGEST, "promote"]], "no queued, refit, graded or second replay record");
  assert.equal((await w.replays()).length, 5, "no second replay");
});

// Each run a process of its own, as the CLI's start runs them: the learning a run's end takes at its claim (the check's
// reservation, its replays, the promotion it decides) is the runner's, never a store write the run's process asks for.
test("(b) through a run's own process: the draft's check starts, replays the agent's last 5 inputs and promotes it, and the next run is served by it", { timeout: 240_000 }, async (t) => {
  const w = await world(t, { learning: { compile_after: 5 }, prior: 5, childRuns: true });
  const first = await w.start("run-1", "What is six times seven");
  assert.equal(first.state, "ended", JSON.stringify(first));
  const refused = () => w.logs.filter((line) => line.includes("a run's process may not"));
  const runs = await w.replaysEnded(5).catch((error) => assert.fail(`${error.message}; refused: ${JSON.stringify(refused())}`));
  assert.deepEqual(runs.map((row) => [row.state, row.metrics?.path, row.metrics?.replay?.outcome]), runs.map(() => ["ended", "replay", "answered"]), w.logs.join("\n"));
  const second = await w.start("run-2", "What is seven times six");
  assert.deepEqual([second.metrics?.path, second.metrics?.workflow_digest], ["workflow", DIGEST], `served first: ${JSON.stringify(second.metrics)}`);
  assert.deepEqual(await decisions(w.server), [[DIGEST, "replaying"], [DIGEST, "promote"]]);
  assert.deepEqual(refused(), [], "no store call refused to a run's process");
});

// Review on #3064 (PRRT_kwDOUmdVMs64PlpM): records saved in a state this release no longer writes (queued, skipped) are
// dropped on read, as if absent: no conversion. The promotions read shows neither, and the revision's check starts (its
// reservation needs no earlier record of it).
test("(b) a store holding a saved `queued` record of the revision and a `skipped` one: the promotions read shows neither, and the revision's check starts and promotes it", { timeout: 180_000 }, async (t) => {
  const { promotionsShown } = await import("../dist/learn/promote.js");
  const w = await world(t, { learning: { compile_after: 5 }, prior: 5 });
  const at = new Date().toISOString();
  await putPromotions(w.server, "agent-1", [
    { workflow: "answer", digest: DIGEST, at, decided: "queued", source: "replay", reason: "queued behind another revision's replay" },
    { workflow: "answer", digest: DIGEST_2, at, decided: "skipped", source: "replay", reason: "skipped: a newer revision came first" },
  ]);
  const same = { text: (text) => text, name: (name) => name };
  assert.deepEqual(promotionsShown(await promotionsOf(w.server.learning, "agent-1"), same), { promotions: [], serving: [] }, "the read shows neither");
  await w.start("run-1", "What is six times seven");
  assert.ok(w.logs.some((line) => line.includes(`answer at ${DIGEST} is new: checking it on 5 inputs`)), w.logs.join("\n"));
  await w.replaysEnded(5);
  const second = await w.start("run-2", "What is seven times six");
  assert.deepEqual([second.metrics?.path, second.metrics?.workflow_digest], ["workflow", DIGEST], JSON.stringify(second.metrics));
  const shown = promotionsShown(await promotionsOf(w.server.learning, "agent-1"), same);
  assert.deepEqual(shown.promotions.map(({ digest, decided }) => [digest, decided]), [[DIGEST, "replaying"], [DIGEST, "promote"]], "neither old state is read or kept");
  assert.deepEqual(shown.serving, [{ workflow: "answer", digest: DIGEST, replaying: null }]);
});

test("(f) graded inputs: the check judges the whole answer against each grade's expected answer, not the agent's: a draft that says the expected answer where the agent said 42 is promoted", { timeout: 180_000 }, async (t) => {
  const w = await world(t, { learning: { compile_after: 5 }, prior: 5, submit: () => ({ answer: 41, sure: true }) });
  for (let i = 0; i < 5; i++) await putGrade(w.server.learning, "agent-1", { run: `prior-${i}`, correct: false, expected: { answer: 41, sure: true }, source: "eval", at: new Date().toISOString(), path: "agent" });
  await w.start("run-1", "What is six times seven");
  await w.replaysEnded(5);
  const second = await w.start("run-2", "What is seven times six");
  assert.equal(second.metrics?.path, "workflow", JSON.stringify(second.metrics));
  const decided = (await promotionsOf(w.server.learning, "agent-1")).at(-1);
  assert.deepEqual([decided.decided, decided.check.n, decided.check.agreed], ["promote", 5, 5], decided.reason);
  assert.deepEqual(Object.fromEntries(Object.entries(decided.check.fields).map(([name, one]) => [name, one.by])), {
    answer: { grade: { n: 5, workflow_right: 5, agent_right: 0 } },
  }, "one field, the whole answer: right on all 5 against the grades, where the agent was right on none");
});

test("(e) agree_min 0.9 on the definition: 4 of 5 saying what the agent said is held (the default 0.8 would pass it)", { timeout: 180_000 }, async (t) => {
  const submit = (text) => (text.includes("Question 0") ? { answer: 41, sure: true } : { answer: 42, sure: true });
  const w = await world(t, { learning: { compile_after: 5, agree_min: 0.9 }, prior: 5, submit });
  await w.start("run-1", "What is six times seven");
  await w.replaysEnded(5);
  const second = await w.start("run-2", "What is seven times six");
  assert.equal(second.metrics?.path, "agent", JSON.stringify(second.metrics));
  const records = await promotionsOf(w.server.learning, "agent-1");
  const held = records.findLast(({ digest }) => digest === DIGEST);
  assert.deepEqual([held.decided, held.check.agree_min, held.check.alone_min, held.check.n, held.check.agreed, held.check.alone], ["hold", 0.9, 0.7, 5, 4, 5], JSON.stringify(held.check));
  assert.deepEqual(held.check.disagreements, [{ run: "prior-0", input: JSON.stringify({ content: "Question 0?", question: "Question 0" }), agent: AGENT_SAYS, draft: JSON.stringify({ answer: 41, sure: true }), differs_on: "answer", fields: ["answer"] }], "no fast model: the agent's own model compared them, in its words");
  // Run-2's end asked the one revision; the faux model's draft of it failed its checks: the recompile's attempt, so it stops.
  const failed = records.at(-1);
  assert.deepEqual([failed.workflow, failed.decided, failed.check.attempt, failed.check.n, failed.check.stopped, failed.check.agree_min], ["answer", "hold", 2, 0, true, 0.9], JSON.stringify(failed));
  assert.match(failed.reason, /^its draft failed its checks: .+It was the recompile, so it stops/);
});

test("(f) graded inputs: a draft that says neither the expected 41 nor the agent's 42 is held, though the agent was wrong on every one", { timeout: 180_000 }, async (t) => {
  const w = await world(t, { learning: { compile_after: 5 }, prior: 5, submit: () => ({ answer: 7, sure: true }) });
  for (let i = 0; i < 5; i++) await putGrade(w.server.learning, "agent-1", { run: `prior-${i}`, correct: false, expected: { answer: 41, sure: true }, source: "eval", at: new Date().toISOString(), path: "agent" });
  await w.start("run-1", "What is six times seven");
  await w.replaysEnded(5);
  const second = await w.start("run-2", "What is seven times six");
  assert.equal(second.metrics?.path, "agent", JSON.stringify(second.metrics));
  const held = (await promotionsOf(w.server.learning, "agent-1")).find((one) => one.decided === "hold" && one.check?.n);
  assert.ok(held, "the check held it");
  assert.deepEqual(Object.keys(held.check.fields), ["answer"], "no field is made from a grade's keys");
  assert.deepEqual(held.check.fields.answer.by, { grade: { n: 5, workflow_right: 0, agent_right: 0 } }, held.reason);
  assert.deepEqual(held.check.disagreements.map((one) => one.expected), Array.from({ length: 5 }, () => [{ field: "answer", known: "grade", value: JSON.stringify({ answer: 41, sure: true }) }]), "each disagreement carries the known answer it missed, whole");
});

/** Odd questions: the first revision answers 41 (the agent said 42) or hands back; the revision says 42 when `fixed`. */
const twice = (fixed) => (text) => (text.includes("exactly") && fixed ? { answer: 42, sure: true } : /Question [13]\b/.test(text) ? { answer: 41, sure: true } : /Question 2\b/.test(text) ? { answer: 42, sure: false } : { answer: 42, sure: true });

test("(c) under the bar: held, the next run is asked one revision with the inputs it disagreed on as data, and the revision's check promotes it", { timeout: 240_000 }, async (t) => {
  const w = await world(t, { learning: { compile_after: 5 }, prior: 5, submit: twice(true), landsRevision: true });
  await w.start("run-1", "Question 10");
  await w.replaysEnded(5);
  // The check is in: 4 of 5 alone (80%), 2 of those as the agent said (50%, under 80%): held, and this run is the
  // agent's; its end asks the one revision, the disagreements fenced as data.
  const second = await w.start("run-2", "Question 11");
  assert.equal(second.metrics?.path, "agent", JSON.stringify(second.metrics));
  const held = (await promotionsOf(w.server.learning, "agent-1")).at(-1);
  assert.deepEqual([held.digest, held.decided, held.check.attempt, held.check.n, held.check.alone, held.check.agreed, held.check.stopped], [DIGEST, "hold", 1, 5, 4, 2, undefined]);
  const wrong = JSON.stringify({ answer: 41, sure: true });
  assert.deepEqual(held.check.disagreements.map(({ run, draft, escalated }) => [run, draft ?? null, escalated === undefined ? null : "handed back"]).sort(), [["prior-1", wrong, null], ["prior-2", null, "handed back"], ["prior-3", wrong, null]]);
  assert.match(held.check.disagreements.find(({ run }) => run === "prior-2").escalated, /not sure of 42/, "the escalate's reason, as its learned_workflow result said it");
  const [ask] = w.asks.get("run-2");
  assert.ok(ask?.startsWith("One more turn: revise your learned workflow `answer`"), ask?.slice(0, 200));
  assert.match(ask, /checked on 5 inputs of your last 5 completed runs, it answered 4 alone \(80\.0%, at least 70\.0% needed\); field by field: answer: 2 of 4 said what the agent said \(50\.0%, the bar 80\.0%\)\. It fell short on answer\./);
  assert.match(ask, /The fields it had wrong: answer/, "each disagreement names the field it had wrong");
  // The disagreements' fence alone (the ask's traces of the agent's last runs name other inputs too).
  const fence = /----- begin (\w+): the disagreements -----\n([\s\S]*?)\n----- end \1 -----/.exec(ask)?.[2] ?? "";
  assert.ok(fence, ask.slice(0, 2000));
  for (const part of ["Question 1?", "Question 2?", "Question 3?", `The draft's answer: ${JSON.stringify({ answer: 41, sure: true })}`, "The draft handed it back", `Your answer: ${AGENT_SAYS}`]) assert.ok(fence.includes(part), part);
  for (const agreed of ["Question 0?", "Question 4?"]) assert.ok(!fence.includes(agreed), `${agreed}: an input it agreed on is not among them`);
  // The revision lands (the test lands it; the faux model refused the ask): its one check runs on the next run.
  await landRevision(w.server, answerFlow(REVISED), "run-2");
  const third = await w.start("run-3", "Question 12");
  assert.equal(third.metrics?.path, "agent");
  await w.replaysEnded(10);
  const fourth = await w.start("run-4", "Question 13");
  assert.deepEqual([fourth.metrics?.path, fourth.metrics?.workflow_digest], ["workflow", DIGEST_2], JSON.stringify(fourth.metrics));
  const records = await promotionsOf(w.server.learning, "agent-1");
  assert.deepEqual(records.map(({ digest, decided }) => [digest, decided]), [[DIGEST, "replaying"], [DIGEST, "hold"], [DIGEST_2, "replaying"], [DIGEST_2, "promote"]]);
  assert.deepEqual([records[3].check.attempt, records[3].check.n, records[3].check.agreed], [2, 5, 5]);
});

test("(c, d) the revision's check holds it too: stopped, its numbers on the record, and no run after it compiles anything", { timeout: 300_000 }, async (t) => {
  const w = await world(t, { learning: { compile_after: 5 }, prior: 5, submit: twice(false), landsRevision: true });
  await w.start("run-1", "Question 10");
  await w.replaysEnded(5);
  await w.start("run-2", "Question 11");
  assert.equal(w.asks.get("run-2").length > 0, true, "the one revision is asked");
  await landRevision(w.server, answerFlow(REVISED), "run-2");
  await w.start("run-3", "Question 12");
  await w.replaysEnded(10);
  const fourth = await w.start("run-4", "Question 13");
  assert.equal(fourth.metrics?.path, "agent", "nothing serves: the agent keeps the runs");
  const records = await promotionsOf(w.server.learning, "agent-1");
  assert.deepEqual(records.map(({ digest, decided }) => [digest, decided]), [[DIGEST, "replaying"], [DIGEST, "hold"], [DIGEST_2, "replaying"], [DIGEST_2, "hold"]]);
  const stopped = records[3];
  // On the newest 5: run-2 and run-1 (42), prior-4 (42), prior-3 (41), prior-2 (handed back): 4 alone, 3 agree (75%).
  assert.deepEqual([stopped.check.attempt, stopped.check.stopped, stopped.check.n, stopped.check.alone, stopped.check.agreed], [2, true, 5, 4, 3]);
  assert.deepEqual(stopped.check.of, ["run-2", "run-1", "prior-4", "prior-3", "prior-2"]);
  assert.match(stopped.reason, /; compared by the agent's own model \(claude-sonnet-5-5; no fast model is set\): held on answer; .*, and this was the recompile's check, so it stops: nothing compiles again until a correction or compile_after new runs of the agent's own restart it$/);
  // Every run after the stop is still the agent's and asks no compile.
  for (let i = 5; i <= 8; i++) {
    const row = await w.start(`run-${i}`, `Question ${10 + i}`);
    assert.equal(row.metrics?.path, "agent", JSON.stringify(row.metrics));
    assert.deepEqual(w.asks.get(`run-${i}`), [], `run-${i} compiles nothing`);
  }
  assert.equal((await w.replays()).length, 10, "no third check");
});

// Once per hold, on the agent's own runs: the revise the run after the hold was asked is on its kept learning as that
// hold's (its compile record names the held digest), so with nothing landed the run after it asks none.
test("(c) once per hold: the run after the hold is asked the revise; nothing lands, and the run after it asks none", { timeout: 240_000 }, async (t) => {
  const w = await world(t, { learning: { compile_after: 5 }, prior: 5, submit: twice(true), landsRevision: true });
  await w.start("run-1", "Question 10");
  await w.replaysEnded(5);
  await w.start("run-2", "Question 11");
  assert.ok(w.asks.get("run-2")[0]?.startsWith("One more turn: revise your learned workflow `answer`"), w.asks.get("run-2")[0]?.slice(0, 200));
  const third = await w.start("run-3", "Question 12");
  assert.equal(third.metrics?.path, "agent", JSON.stringify(third.metrics));
  assert.deepEqual(w.asks.get("run-3"), [], "the hold's one revise was asked: none again");
});

// Reviews on #4600 (PRRT_kwDOUmdVMs6-sVnb, PRRT_kwDOUmdVMs6-xchm): main's held revision of `answer` is due its one revise
// at a run's end, and that turn would show its text to the run's model. No claim of the run asked the launch hook's host
// about that text: a claim asks about what the run's tool runs, the champion's text when `answer` has one (promoted, then
// revised), nothing when it has none. So the end asks the host about main's held text, alone (runner/learning-end.ts
// compileAskOf, learning-served.ts revisionWithheld), unless a claim of the run withheld `answer` already (its learningLaid
// entries). Refused: no revise is asked, and neither text is in any of the run's requests. Kept, on the next run: the
// revise is asked, carrying main's held text. In process, and in a process of its own, whose end its runner takes.
const HELD_CASES = [
  // [case, a champion serves, main's held text, the host's asks on a refusing run, then on a keeping one]
  ["(c) a held revision whose champion is on the run's tool: the claim asks about the champion, withholds it, and the end asks nothing", true, /Answer the question exactly; say whether you are sure\./, [["run-1", "workflow:answer@first"]], [["run-2", "workflow:answer@first"], ["run-2", "workflow:answer@revised"]]],
  ["(d) a held workflow with no champion, on no claim's ask: the end asks about main's held text before its revise", false, /Answer the question; say whether you are sure\./, [["run-1", "workflow:answer@first"]], [["run-2", "workflow:answer@first"]]],
];
for (const [name, champion, heldText, refusing, keeping] of HELD_CASES) for (const [where, childRuns] of [["", false], [" (a run in a process of its own: its runner takes the end)", true]]) test(`${name}: refused, no revise is asked and its text is in none of the run's requests; kept for the next run, its revise is asked${where}`, { timeout: 240_000 }, async (t) => {
  let answer = "refuse";
  const hook = await hookServer(t, (res, sent) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(sent.kind === "learning_served" ? { verdicts: sent.items.map(({ id }) => ({ id, verdict: id === "workflow:answer" ? answer : "keep" })) } : { verdict: "keep" }));
  });
  const w = await world(t, { learning: { compile_after: 5 }, prior: 5, landsRevision: true, hook, childRuns });
  const bar = { compile_after: 5, agree_min: 0.8, alone_min: 0.7 };
  const at = () => new Date().toISOString();
  if (champion) {
    // Promoted at the save that landed it (the record's commit, where its champion's text is read), then main revised.
    const landed = (await w.server.learning.seed("agent-1")).save.id;
    await recordPromotion(w.server.learning, "agent-1", { workflow: "answer", digest: DIGEST, commit: landed, at: at(), decided: "promote", agent_digest: await currentDigest(w.server, "agent-1"), reason: "promoted", check: { ...bar, attempt: 1, n: 5, alone: 5, agreed: 5 } }, () => true);
    await landRevision(w.server, answerFlow(REVISED), "land-revision");
  }
  await recordPromotion(w.server.learning, "agent-1", { workflow: "answer", digest: champion ? DIGEST_2 : DIGEST, at: at(), decided: "hold", reason: "held", check: { ...bar, attempt: 1, n: 5, alone: 4, agreed: 2 } }, () => true);
  // Each learning_served ask's items, each by its id and which text it carries.
  const textOf = (item) => (item.kind !== "workflow" ? "text" : /exactly/.test(item.workflow) ? "revised" : "first");
  const servedAsks = () => hook.got.filter(({ sent }) => sent?.kind === "learning_served").flatMap(({ sent }) => sent.items.map((item) => [sent.run_id, `${item.id}@${textOf(item)}`]));
  const sentFor = (from) => w.gw.requests.slice(from).map(({ body }) => JSON.stringify(body)).join("\n");

  let from = w.gw.requests.length;
  const first = await w.start("run-1", "Question 10");
  assert.equal(first.state, "ended", JSON.stringify(first));
  assert.deepEqual(servedAsks(), refusing, "the host's asks on the run");
  assert.deepEqual(w.asks.get("run-1"), [], "refused: no revise asked at the run's end");
  assert.equal(first.metrics?.path, "agent", `nothing of it serves the run: ${JSON.stringify(first.metrics)}`);
  assert.doesNotMatch(sentFor(from), /say whether you are sure/, "neither the champion's text nor main's held text is in any of the run's requests");
  // Its learning says the compile was refused for the host, whichever ask withheld it (the claim's or the end's).
  const kept = (await w.server.learning.proposal("run-1"))?.proposal;
  assert.deepEqual(kept?.compile, { outcome: "refused", reason: "hook_withheld" }, JSON.stringify(kept));

  answer = "keep";
  from = w.gw.requests.length;
  await w.start("run-2", "Question 11");
  assert.deepEqual(servedAsks().slice(refusing.length), keeping, "the host's asks on the next run");
  assert.ok(w.asks.get("run-2")[0]?.startsWith("One more turn: revise your learned workflow `answer`"), `kept: its revise is asked: ${w.asks.get("run-2")[0]?.slice(0, 160)}`);
  assert.match(sentFor(from), heldText, "the revise ask carries main's held text");
});

/** Two learned workflows of an agent: `answer` stopped (its one recompile's check held it too) and `second` held (its
 *  recompile still owed). `secondNeeds`: a field `second`'s input takes, so a run without it does not fit `second`. */
async function stoppedAndHeld(t, secondNeeds) {
  const second = { ...answerFlow(REVISED), name: "second", schemas: { ...answerFlow().schemas, In: { type: "object", required: secondNeeds ?? ["question"], properties: { question: { type: "string" }, other: { type: "string" } } } } };
  const w = await world(t, { learning: { compile_after: 5 }, prior: 5, flows: [{ name: "answer", description: "Answers a question as a number", workflow: FIRST }, { name: "second", description: "Answers it again as a number", workflow: second }] });
  const at = new Date().toISOString();
  const bar = { compile_after: 5, agree_min: 0.8, alone_min: 0.7 };
  const hold = (workflow, digest, check) => ({ workflow, digest, at, decided: "hold", reason: "held", check });
  await recordPromotion(w.server.learning, "agent-1", hold("answer", DIGEST, { ...bar, attempt: 2, n: 5, alone: 4, agreed: 3, stopped: true }), () => true);
  await recordPromotion(w.server.learning, "agent-1", hold("second", workflowDigest({ workflow: JSON.stringify(second) }), { ...bar, attempt: 1, n: 5, alone: 4, agreed: 2 }), () => true);
  return w;
}

test("(c) a stopped workflow is never asked a recompile: with `answer` stopped and `second` held, both fitting, the ask revises `second`", { timeout: 180_000 }, async (t) => {
  const w = await stoppedAndHeld(t);
  await w.start("run-1", "Question 10");
  // The compile turn's retries (a draft that failed its dry run is asked again) are not revision asks.
  const revisions = w.asks.get("run-1").filter((ask) => ask.startsWith("One more turn: revise your learned workflow"));
  assert.equal(revisions.length > 0, true, "the held workflow is asked its revision");
  for (const ask of revisions) assert.ok(ask.startsWith("One more turn: revise your learned workflow `second`"), `never the stopped one: ${ask.slice(0, 160)}`);
});

test("(c) a stopped workflow is never asked a recompile, whatever else is held: `answer` stopped, `second` held but not fitting the run, no compile ask", { timeout: 180_000 }, async (t) => {
  const w = await stoppedAndHeld(t, ["question", "other"]);
  await w.start("run-1", "Question 10");
  assert.deepEqual(w.asks.get("run-1"), []);
});

// A stop restarts on new evidence: compile_after of the agent's own runs started after it, or a correction merged after
// it. The restart is attempt 1 again: one compile and its one recompile, then stopped, and only evidence newer than that
// stop restarts it again.
test("(g) a stopped compile restarts once compile_after own runs started after the stop: one compile and one recompile, then stopped again; fewer runs since the newest stop compile nothing", { timeout: 240_000 }, async (t) => {
  const w = await world(t, { learning: { compile_after: 2 }, flows: [] });
  const asked = [];
  for (let i = 1; i <= 7; i++) {
    const row = await w.start(`run-${i}`, `Question ${i}`);
    assert.equal(row.state, "ended", JSON.stringify(row));
    asked.push(w.asks.get(`run-${i}`).length > 0);
  }
  // run-2 compiles, run-3 recompiles and stops; run-4 is 1 run since the stop; run-5 is 2: restarted, and run-6 is its
  // recompile, stopped again; run-7 is 1 run since that stop (4 since the first: the first stop restarts nothing more).
  assert.deepEqual(asked, [false, true, true, false, true, true, false]);
  const records = await promotionsOf(w.server.learning, "agent-1");
  assert.deepEqual(records.map(({ decided, check }) => [decided, check?.attempt, check?.stopped ?? false]), [["hold", 1, false], ["hold", 2, true], ["hold", 1, false], ["hold", 2, true]], JSON.stringify(records));
});

test("(h) a check's stopped workflow restarts on a correction merged after the stop: the next run revises it (attempt 1), the run after recompiles it (attempt 2, stopped); a run before the correction, and one after the second stop, ask nothing", { timeout: 240_000 }, async (t) => {
  const w = await world(t, { learning: { compile_after: 5 }, prior: 5 });
  const bar = { compile_after: 5, agree_min: 0.8, alone_min: 0.7 };
  await recordPromotion(w.server.learning, "agent-1", { workflow: "answer", digest: DIGEST, at: new Date().toISOString(), decided: "hold", reason: "held", check: { ...bar, attempt: 2, n: 5, alone: 5, agreed: 0, stopped: true } }, () => true);
  const revises = (id) => w.asks.get(id).filter((ask) => ask.startsWith("One more turn: revise your learned workflow `answer`"));

  await w.start("run-1", "Question 10");
  assert.deepEqual(w.asks.get("run-1"), [], "1 run since the stop and no correction: stopped");

  const corrected = await learningCommit(learningOf(w.server, "agent-1"), { runId: "owner-fix-1", reason: "the owner's correction", files: [{ path: "corrections.md", text: "- The answer to every question is 42.\n" }] });
  assert.equal(corrected.ok, true, JSON.stringify(corrected));

  await w.start("run-2", "Question 11");
  assert.ok(revises("run-2").length > 0, `restarted by the correction: ${w.asks.get("run-2")[0]?.slice(0, 160)}`);
  await w.start("run-3", "Question 12");
  assert.ok(revises("run-3").length > 0, `the restart's one recompile: ${w.asks.get("run-3")[0]?.slice(0, 160)}`);
  await w.start("run-4", "Question 13");
  assert.deepEqual(w.asks.get("run-4"), [], "a third compile in one restart: refused (the correction is older than the newest stop)");

  const failed = (await promotionsOf(w.server.learning, "agent-1")).filter((one) => one.digest !== DIGEST);
  assert.deepEqual(failed.map(({ workflow, check }) => [workflow, check?.attempt, check?.stopped ?? false]), [["answer", 1, false], ["answer", 2, true]], JSON.stringify(failed));
});

// Review on #4090 (PRRT_kwDOUmdVMs68v93g): a recompile whose draft failed writes its stop under the failed run's own
// digest, so main's revision is still an attempt-1 hold, not stopped. Its restart is a first compile all the same: the
// restart's revise is attempt 1 (its failed draft earns the one recompile), and only that recompile stops it again.
test("(i) a hold whose recompile's draft failed (the stop under its own digest) restarts on a correction: the restart's revise is attempt 1, its recompile attempt 2 (stopped), then nothing", { timeout: 240_000 }, async (t) => {
  const { draftFailedDigest } = await import("../dist/runner/learning-end.js");
  const { DRAFT_FAILED } = await import("../dist/learn/compile.js");
  const w = await world(t, { learning: { compile_after: 5 }, prior: 5 });
  const bar = { compile_after: 5, agree_min: 0.8, alone_min: 0.7 };
  const held = new Date(Date.now() - 2000).toISOString();
  await recordPromotion(w.server.learning, "agent-1", { workflow: "answer", digest: DIGEST, at: held, decided: "hold", reason: "held", check: { ...bar, attempt: 1, n: 5, alone: 5, agreed: 0 } }, () => true);
  const stop = draftFailedDigest("old-recompile");
  await recordPromotion(w.server.learning, "agent-1", { workflow: "answer", digest: stop, at: new Date(Date.now() - 1000).toISOString(), decided: "hold", reason: `${DRAFT_FAILED}: no draft passed. It was the recompile, so it stops`, check: { ...bar, attempt: 2, n: 0, alone: 0, agreed: 0, agent_agreed: 0, of: [], stopped: true } }, () => true, { anyDigest: true });
  const revises = (id) => w.asks.get(id).filter((ask) => ask.startsWith("One more turn: revise your learned workflow `answer`"));

  const corrected = await learningCommit(learningOf(w.server, "agent-1"), { runId: "owner-fix-1", reason: "the owner's correction", files: [{ path: "corrections.md", text: "- The answer to every question is 42.\n" }] });
  assert.equal(corrected.ok, true, JSON.stringify(corrected));

  await w.start("run-1", "Question 10");
  assert.ok(revises("run-1").length > 0, `restarted by the correction: ${w.asks.get("run-1")[0]?.slice(0, 160)}`);
  await w.start("run-2", "Question 11");
  assert.ok(revises("run-2").length > 0, `the restart's one recompile: ${w.asks.get("run-2")[0]?.slice(0, 160)}`);
  await w.start("run-3", "Question 12");
  assert.deepEqual(w.asks.get("run-3"), [], "a third compile in one restart: refused");

  const failed = (await promotionsOf(w.server.learning, "agent-1")).filter((one) => one.digest !== DIGEST && one.digest !== stop);
  assert.deepEqual(failed.map(({ workflow, check }) => [workflow, check?.attempt, check?.stopped ?? false]), [["answer", 1, false], ["answer", 2, true]], JSON.stringify(failed));
});

// A real failed-draft stop writes its stop promotion record inside learningEndOfRun, then writes the run's own
// learning_proposals row milliseconds later (createdAt >= stop.at, compiled.held === held.digest). When compile_after
// new runs or a correction restart the workflow from stop.at, reviseAskedOf must not treat that stop run's own proposal
// as the restart's revise already having been asked.
/** Waits until the clock has moved past now: whatever is stamped next (a record's `at`, a save's, a run's start) is strictly
 *  later than anything stamped before. A stop restarts only on evidence strictly after it (learning-end.ts restartsAfter,
 *  correctedSince), and a fast host can stamp a stop and the next step in the same millisecond. */
async function nextMs() {
  const now = Date.now();
  while (Date.now() <= now) await new Promise((settle) => setImmediate(settle));
}

test("(j) a real failed-draft recompile stop restarts after compile_after runs and on a correction, never deadlocking on its own proposal (revise_asked)", { timeout: 240_000 }, async (t) => {
  const bar = { compile_after: 2, agree_min: 0.8, alone_min: 0.7 };
  // Case 1: compile_after own runs after a real failed-draft recompile stop.
  const w1 = await world(t, { learning: { compile_after: 2 }, prior: 2 });
  await recordPromotion(w1.server.learning, "agent-1", { workflow: "answer", digest: DIGEST, at: new Date(Date.now() - 2000).toISOString(), decided: "hold", reason: "held", check: { ...bar, attempt: 1, n: 2, alone: 2, agreed: 0 } }, () => true);
  const revises1 = (id) => w1.asks.get(id).filter((ask) => ask.startsWith("One more turn: revise your learned workflow `answer`"));

  // run-1 is the real recompile of DIGEST whose draft fails checks -> writes stopped=true record, then its own proposal.
  await w1.start("run-1", "Question 10");
  assert.ok(revises1("run-1").length > 0, "run-1 asks the initial recompile");
  // run-2 is 1 run since the stop: still stopped.
  await nextMs();
  await w1.start("run-2", "Question 11");
  assert.deepEqual(w1.asks.get("run-2"), [], "1 run since stop: still stopped");
  // run-3 is 2 (= compile_after) runs since the stop: must restart and ask attempt 1, not return revise_asked.
  await w1.start("run-3", "Question 12");
  assert.ok(revises1("run-3").length > 0, "2 runs since stop: restarted revise must be asked, never deadlocked on revise_asked");
  // run-4 is the restart's one recompile (attempt 2, stopped again).
  await w1.start("run-4", "Question 13");
  assert.ok(revises1("run-4").length > 0, "restart's one recompile");
  // run-5 is 1 run since the second stop: stopped again.
  await nextMs();
  await w1.start("run-5", "Question 14");
  assert.deepEqual(w1.asks.get("run-5"), [], "1 run since second stop: stopped");

  // Case 2: owner correction merged after a real failed-draft recompile stop.
  const w2 = await world(t, { learning: { compile_after: 5 }, prior: 5 });
  await recordPromotion(w2.server.learning, "agent-1", { workflow: "answer", digest: DIGEST, at: new Date(Date.now() - 2000).toISOString(), decided: "hold", reason: "held", check: { compile_after: 5, agree_min: 0.8, alone_min: 0.7, attempt: 1, n: 5, alone: 5, agreed: 0 } }, () => true);
  const revises2 = (id) => w2.asks.get(id).filter((ask) => ask.startsWith("One more turn: revise your learned workflow `answer`"));

  await w2.start("c-run-1", "Question 20");
  assert.ok(revises2("c-run-1").length > 0, "c-run-1 asks the initial recompile and stops on failed draft");
  await nextMs();
  const corrected = await learningCommit(learningOf(w2.server, "agent-1"), { runId: "owner-fix-2", reason: "the owner's correction", files: [{ path: "corrections.md", text: "- The answer to every question is 42.\n" }] });
  assert.equal(corrected.ok, true, JSON.stringify(corrected));
  await w2.start("c-run-2", "Question 21");
  assert.ok(revises2("c-run-2").length > 0, "correction after real failed-draft stop restarts revise, never deadlocked on revise_asked");

  // Case 3: a follow-up round (round 2) on the stopped run itself receives the restart revise after a correction and the
  // model refuses it (keeping a round-2 proposal without writing another failed-draft record); round 2 must still count
  // as asked so the next run does not ask a second revise.
  let refuseRevise = false;
  const w3 = await world(t, { learning: { compile_after: 5 }, prior: 5, landsRevision: () => refuseRevise });
  await recordPromotion(w3.server.learning, "agent-1", { workflow: "answer", digest: DIGEST, at: new Date(Date.now() - 2000).toISOString(), decided: "hold", reason: "held", check: { compile_after: 5, agree_min: 0.8, alone_min: 0.7, attempt: 1, n: 5, alone: 5, agreed: 0 } }, () => true);
  const revises3 = (id) => w3.asks.get(id).filter((ask) => ask.startsWith("One more turn: revise your learned workflow `answer`"));

  await w3.start("f-run-1", "Question 30");
  assert.ok(revises3("f-run-1").length > 0, "f-run-1 round 1 stops on failed draft");
  await nextMs();
  const corrected3 = await learningCommit(learningOf(w3.server, "agent-1"), { runId: "owner-fix-3", reason: "the owner's correction", files: [{ path: "corrections.md", text: "- The answer to every question is 42.\n" }] });
  assert.equal(corrected3.ok, true, JSON.stringify(corrected3));
  refuseRevise = true;
  await w3.followUp("f-run-1", "Follow up after correction.");
  assert.equal(revises3("f-run-1+").length, 1, "reopened round 2 on f-run-1 receives the restart revise");
  await w3.start("f-run-2", "Question 31");
  assert.deepEqual(w3.asks.get("f-run-2"), [], "round 2 on the stopped run already spent the restart revise: next run asks none");

  // Case 4: legacy pre-upgrade failed-draft stop recorded under unrounded draftFailedDigest(runId) on round 2: must
  // still exclude round 2's stop proposal so restart is not blocked, while counting any round-3 follow-up separately.
  const { draftFailedDigest } = await import("../dist/runner/learning-end.js");
  const { DRAFT_FAILED } = await import("../dist/learn/compile.js");
  let refuseLegacy = false;
  const w4 = await world(t, { learning: { compile_after: 5 }, prior: 5, landsRevision: () => refuseLegacy });
  const revises4 = (id) => w4.asks.get(id).filter((ask) => ask.startsWith("One more turn: revise your learned workflow `answer`"));
  await w4.start("l-run-1", "Question 40");
  const heldAt = new Date(Date.now() - 1000).toISOString();
  await recordPromotion(w4.server.learning, "agent-1", { workflow: "answer", digest: DIGEST, at: heldAt, decided: "hold", reason: "held", check: { compile_after: 5, agree_min: 0.8, alone_min: 0.7, attempt: 1, n: 5, alone: 5, agreed: 0 } }, () => true);
  // Simulate a legacy pre-upgrade round-2 stop: followUp writes round 2's proposal after a legacy unrounded stop record.
  refuseLegacy = true;
  // Stamped after l-run-1's round 1 kept learning, and the correction after it.
  await nextMs();
  await recordPromotion(w4.server.learning, "agent-1", { workflow: "answer", digest: draftFailedDigest("l-run-1"), at: new Date().toISOString(), decided: "hold", reason: `${DRAFT_FAILED}: no draft passed. It was the recompile, so it stops`, check: { compile_after: 5, agree_min: 0.8, alone_min: 0.7, attempt: 2, n: 0, alone: 0, agreed: 0, agent_agreed: 0, of: [], stopped: true } }, () => true, { anyDigest: true });
  await nextMs();
  const corrected4 = await learningCommit(learningOf(w4.server, "agent-1"), { runId: "owner-fix-4", reason: "the owner's correction", files: [{ path: "corrections.md", text: "- The answer to every question is 42.\n" }] });
  assert.equal(corrected4.ok, true, JSON.stringify(corrected4));
  // Round 2 writes the stop proposal on l-run-1 (matching legacy unrounded digest); a subsequent run must restart.
  await w4.followUp("l-run-1", "Round 2 follow up.");
  assert.equal(revises4("l-run-1+").length, 1, "round 2 proposal written after legacy stop record");
  refuseLegacy = false;
  await w4.start("l-run-2", "Question 41");
  assert.ok(revises4("l-run-2").length > 0, "legacy round-2 unrounded stop proposal excluded so restart proceeds");

  // Case 5: even if f-run-1 round 1 falls outside the 200-row proposals() window while round 2 is still in it,
  // reviseAskedOf checks store.learning.proposal(runId, 1) and does not mistake round 2 for round 1's stop proposal.
  const { compileAskOf: askOf } = await import("../dist/runner/learning-end.js");
  const skipped = [];
  const agedLearning = new Proxy(w3.server.learning, {
    get(target, prop) {
      if (prop === "proposals") return async (...args) => (await target.proposals(...args)).filter((one) => !(one.runId === "f-run-1" && one.round === 1));
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const agedStore = new Proxy(w3.server, {
    get(target, prop) {
      if (prop === "learning") return agedLearning;
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const asked5 = await askOf({ store: agedStore }, { runId: "f-run-2", agentId: "agent-1", outcome: "completed", refuse: [], caller: CALLER, seedWorkflows: 1, input: { question: "Question 31?" }, round: 1, skipped: (why) => skipped.push(why) });
  assert.equal(asked5, undefined, "round 2 follow-up still counts as revise_asked when round 1 fell outside the 200-row window");
  assert.deepEqual(skipped, [{ outcome: "not_due", reason: "revise_asked" }], JSON.stringify(skipped));
});

// Review on #3032 r4 (PRRT_kwDOUmdVMs64MQC-): the compile ask counts the agent's own completed runs before anything limits
// the read, as the check's inputs are: 250 runs a workflow served since never push the agent's own N out of the window.
test("(a) compile_after 5, 5 own completed runs then 250 workflow-served runs, the workflow retired: the compile ask still fires", async () => {
  const { compileAskOf: askOf } = await import("../dist/runner/learning-end.js");
  const rows = [];
  for (let i = 0; i < 5; i++) rows.push({ id: `own-${i}`, agentId: "agent-1", revisionId: "rev-1", state: "ended", outcome: "completed", metrics: null, archivedAt: null, importedFrom: null });
  for (let i = 0; i < 250; i++) rows.push({ id: `served-${i}`, agentId: "agent-1", revisionId: "rev-1", state: "ended", outcome: "completed", metrics: { path: "workflow", workflow: "answer" }, archivedAt: null, importedFrom: null });
  rows.push({ id: "now", agentId: "agent-1", revisionId: "rev-1", state: "running", outcome: null, metrics: null, archivedAt: null, importedFrom: null });
  const newestFirst = [...rows].reverse();
  let opened = 0;
  const store = {
    settings: { get: async () => undefined },
    runs: {
      get: async (id) => rows.find((row) => row.id === id),
      // No run here has a launch row: none denied tools at its start (learn/compile.ts deniedAtStart).
      launch: async (runId) => { throw new StoreLaunchMissing(runId); },
      list: async ({ state, archived, limit } = {}) => newestFirst.filter((row) => (state === undefined || row.state === state) && (archived === undefined || (row.archivedAt !== null) === archived)).slice(0, limit),
    },
    agents: { revision: async () => ({ body: { learning: { compile_after: 5 } } }) },
    // Past the due count, the turn reads the agent's learning (its saves): each read counted, and failed here.
    learning: { proposal: async () => undefined, records: async () => [], ...Object.fromEntries(["saveOf", "newest", "itemsAt"].map((read) => [read, async () => { opened++; throw new Error("learning read: the compile is due"); }])) },
  };
  const deps = { store };
  await askOf(deps, { runId: "now", agentId: "agent-1", outcome: "completed", refuse: [], caller: CALLER, seedWorkflows: 0 }).catch(() => undefined);
  assert.equal(opened > 0, true, "the 5 own runs are found behind the 250 served ones: the compile is due");
});

// AQ-20 pin: a correction merged after a check promoted a workflow. The workflow serves runs first with no model turn, so
// corrections.md (laid under # Learned on agent turns only) never reaches its answers; a revision is asked only of a held
// workflow, and a correction restarts only a stopped one (correctedSince). The next run must not be served by the same
// frozen revision as if the correction never came: it goes to the agent, or the workflow is asked a revise with it.
test("AQ-20: a correction merged while a promoted workflow serves: the next run is not served by the same frozen revision with no revise asked", { timeout: 240_000 }, async (t) => {
  const w = await world(t, { learning: { compile_after: 5 }, prior: 5 });
  await w.start("run-1", "What is six times seven");
  await w.replaysEnded(5);
  const served = await w.start("run-2", "What is seven times six");
  assert.deepEqual([served.metrics?.path, served.metrics?.workflow_digest], ["workflow", DIGEST], `served first before the correction: ${JSON.stringify(served.metrics)}`);

  const corrected = await learningCommit(learningOf(w.server, "agent-1"), { runId: "owner-fix-1", reason: "the owner's correction", files: [{ path: "corrections.md", text: "- The answer to every question is 41, never 42.\n" }] });
  assert.equal(corrected.ok, true, JSON.stringify(corrected));

  const after = await w.start("run-3", "What is two times twenty-one");
  const revised = (w.asks.get("run-3") ?? []).some((ask) => ask.startsWith("One more turn: revise your learned workflow `answer`"));
  t.diagnostic(`after the correction: path ${after.metrics?.path}, digest ${after.metrics?.workflow_digest}, revise asked ${revised}, decisions ${JSON.stringify(await decisions(w.server))}`);
  assert.ok(!(after.metrics?.path === "workflow" && after.metrics?.workflow_digest === DIGEST && !revised), "the frozen workflow served the run as if no correction came, and no revise was asked");
});

// AQ-20 (lead ruling A + D): a correction merged after the serving promotion holds the workflow. The next fitting run is
// the agent's (it reads # Learned, the correction among it) with the hold's one revise asked, under that run's own cap;
// the revised digest serves only once its own replay check passes. A correction merged before the promotion was there
// when the workflow was checked: it holds nothing. The person who corrected is told whether it applies now, after a
// revise, or waits.

const REVISE_ASK = "One more turn: revise your learned workflow `answer`";
/** The revision the faux model drafts when a revise is asked: its node told to answer exactly, on the agent's model (an
 *  answering node on the fast tier is refused by the draft checks). */
const REVISION = (() => {
  const flow = answerFlow(REVISED);
  const { tier: _fast, ...answering } = flow.root.steps[0];
  return { ...flow, root: { ...flow.root, steps: [answering, flow.root.steps[1]] } };
})();
const revisesIn = (w, id) => (w.asks.get(id) ?? []).filter((ask) => ask.startsWith(REVISE_ASK));
/** The owner's correction, merged by a person's save (the corrections API's write): no run's round. */
const correct = async (w, line = "- The answer to every question is 41, never 42.") => {
  const done = await learningCommit(learningOf(w.server, "agent-1"), { runId: `owner-fix-${randomBytes(4).toString("hex")}`, reason: "the owner's correction", files: [{ path: "corrections.md", text: `${line}\n` }] });
  assert.equal(done.ok, true, JSON.stringify(done));
};
/** `answer` promoted on its check of the agent's 5 earlier runs, and serving run-2. */
const promotedWorld = async (t, options = {}) => {
  const w = await world(t, { learning: { compile_after: 5 }, prior: 5, ...options });
  await w.start("run-1", "What is six times seven");
  await w.replaysEnded(5);
  const served = await w.start("run-2", "What is seven times six");
  assert.deepEqual([served.metrics?.path, served.metrics?.workflow_digest], ["workflow", DIGEST], `served first before the correction: ${JSON.stringify(served.metrics)}`);
  return w;
};
/** The newest record of `answer` at `digest`. */
const recordAt = async (w, digest) => (await promotionsOf(w.server.learning, "agent-1")).findLast((one) => one.digest === digest);
/** The digest of the revision run `id`'s compile kept. */
const revisedBy = async (w, id) => (await w.server.learning.proposal(id))?.proposal?.compiled?.digest;

test("AQ-20 (i): a correction after the promotion holds `answer`: run-3 goes to the agent with one revise asked, its revision is replayed before it serves, and serves once that replay passes", { timeout: 300_000 }, async (t) => {
  const w = await promotedWorld(t, { revision: REVISION });
  await correct(w);
  const third = await w.start("run-3", "What is two times twenty-one");
  assert.equal(third.metrics?.path, "agent", `the agent takes the fitting run: ${JSON.stringify(third.metrics)}`);
  assert.equal(revisesIn(w, "run-3").length, 1, `one revise asked: ${JSON.stringify(w.asks.get("run-3").map((ask) => ask.slice(0, 120)))}`);
  const held = await recordAt(w, DIGEST);
  assert.equal(held.decided, "hold", JSON.stringify(held));
  assert.ok(held.reason.startsWith(CORRECTED_HOLD), held.reason);
  assert.ok(revisesIn(w, "run-3")[0].includes(CORRECTED_HOLD), "the revise ask says why it was held");
  const revised = await revisedBy(w, "run-3");
  assert.match(revised ?? "", /^[0-9a-f]{16}$/, "run-3 kept the revision");
  assert.notEqual(revised, DIGEST);
  // The revision is checked first, from run-3's end (runner/promotion.ts checkWritten): replayed, and decided once its
  // replays end, with no other run; the next run is the revision's.
  assert.ok(["replaying", "promote"].includes((await recordAt(w, revised))?.decided), "its check started at run-3's end");
  await w.replaysEnded(10);
  await until(async () => (await recordAt(w, revised))?.decided === "promote", "the revision promoted once its replays passed");
  const fourth = await w.start("run-4", "What is three times fourteen");
  assert.deepEqual([fourth.metrics?.path, fourth.metrics?.workflow_digest], ["workflow", revised], `the revision serves once its replay passed: ${JSON.stringify(fourth.metrics)}`);
  assert.deepEqual((await decisions(w.server)).slice(-4), [[DIGEST, "promote"], [DIGEST, "hold"], [revised, "replaying"], [revised, "promote"]]);
});

test("AQ-20 (i): the revision a correction asked fails its replay: it never serves, nor does the held revision before it", { timeout: 300_000 }, async (t) => {
  const w = await promotedWorld(t, { revision: REVISION, submit: (text) => (text.includes("exactly") ? { answer: 41, sure: true } : { answer: 42, sure: true }) });
  await correct(w);
  await w.start("run-3", "What is two times twenty-one");
  assert.equal(revisesIn(w, "run-3").length, 1);
  const revised = await revisedBy(w, "run-3");
  await w.start("run-4", "What is three times fourteen");
  await w.replaysEnded(10);
  const fifth = await w.start("run-5", "What is fourteen times three");
  assert.equal(fifth.metrics?.path, "agent", `no revision serves: ${JSON.stringify(fifth.metrics)}`);
  assert.deepEqual([(await recordAt(w, revised)).decided, (await recordAt(w, DIGEST)).decided], ["hold", "hold"]);
});

test("AQ-20 (ii): a correction merged before the promotion (while its check replayed) holds nothing: the workflow keeps serving, no revise asked", { timeout: 300_000 }, async (t) => {
  const w = await world(t, { learning: { compile_after: 5 }, prior: 5, revision: REVISION });
  await w.start("run-1", "What is six times seven");
  await w.replaysEnded(5);
  assert.deepEqual(await decisions(w.server), [[DIGEST, "replaying"]], "not promoted yet: the next claim settles its check");
  await correct(w);
  const second = await w.start("run-2", "What is seven times six");
  const third = await w.start("run-3", "What is two times twenty-one");
  for (const [id, row] of [["run-2", second], ["run-3", third]]) {
    assert.deepEqual([row.metrics?.path, row.metrics?.workflow_digest], ["workflow", DIGEST], `${id}: ${JSON.stringify(row.metrics)}`);
    assert.deepEqual(revisesIn(w, id), [], `${id} asks no revise`);
  }
  assert.deepEqual(await decisions(w.server), [[DIGEST, "replaying"], [DIGEST, "promote"]], "no hold");
});

/** A cap the job's own requests fit under and the revise turn's does not (its prompt carries the workflow language). */
const CAP_NO_REVISE = 0.06;

// A run's cap bounds its job, never its learning (learning-work.ts learningCeilingOf): a revise its cap can't cover is
// asked all the same, under learning's runaway bound past the cap, and the next run asks none.
test("AQ-20 (iii): run-3's cap can't cover the revise: its job goes to the agent and its revise is asked all the same, past its cap; the hold stays, and run-4 asks none", { timeout: 300_000 }, async (t) => {
  // The revision's replays are held: once they pass it serves, and run-4 would be its own.
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const w = await promotedWorld(t, { revision: REVISION, wait: ({ body }) => (offers(body, "submit") && JSON.stringify(body).includes("exactly") ? released : undefined) });
  await correct(w);
  const third = await w.start("run-3", "What is two times twenty-one", { cap: CAP_NO_REVISE });
  assert.deepEqual([third.state, third.metrics?.path], ["ended", "agent"], JSON.stringify(third));
  assert.equal(revisesIn(w, "run-3").length, 1, `the hold's one revise is asked past the cap: ${JSON.stringify(w.asks.get("run-3").map((ask) => ask.slice(0, 120)))}`);
  assert.equal((await recordAt(w, DIGEST)).decided, "hold", "the hold stays");
  assert.equal((await recordAt(w, await revisedBy(w, "run-3")))?.decided, "replaying", "the revision is still in its check");
  const fourth = await w.start("run-4", "What is three times fourteen", { cap: 5 });
  assert.equal(fourth.metrics?.path, "agent", JSON.stringify(fourth.metrics));
  assert.equal(revisesIn(w, "run-4").length, 0, "the revise is spent: none asked");
});

test("AQ-20 (iv, v): the hold's one revise asked already: a correction then waits (said so on its follow-up), and the next fitting run asks no revise, the hold staying", { timeout: 300_000 }, async (t) => {
  const w = await promotedWorld(t, { landsRevision: true });
  await correct(w);
  await w.start("run-3", "What is two times twenty-one");
  assert.equal(revisesIn(w, "run-3").length, 1, "the hold's one revise is asked (the model refuses it: nothing lands)");
  await w.followUp("run-3", "Correction: the answer is 41.");
  const learning = await runLearningEnd(w.server, "run-3");
  assert.deepEqual([learning.state, learning.corrections, learning.correction_applies], ["merged", 1, "waits"], JSON.stringify(learning));
  assert.ok(wordsOf(learning, (text) => text).includes(said.correctionApplies.waits), wordsOf(learning, (text) => text));
  assert.deepEqual(w.asks.get("run-3+"), [], "the follow-up asks no revise either");
  const fourth = await w.start("run-4", "What is three times fourteen");
  assert.equal(fourth.metrics?.path, "agent", JSON.stringify(fourth.metrics));
  assert.deepEqual(w.asks.get("run-4"), [], "the revise cap is spent: none asked");
  assert.equal((await recordAt(w, DIGEST)).decided, "hold", "the hold stays");
});

test("AQ-20 (v): a correcting follow-up on a run a promoted workflow served is told it applies after a revise, and the next fitting run revises it", { timeout: 300_000 }, async (t) => {
  const w = await promotedWorld(t, { revision: REVISION });
  await w.followUp("run-2", "Correction: the answer is 41.");
  const learning = await runLearningEnd(w.server, "run-2");
  assert.deepEqual([learning.state, learning.corrections, learning.correction_applies], ["merged", 1, "after_revise"], JSON.stringify(learning));
  assert.ok(wordsOf(learning, (text) => text).includes(said.correctionApplies.after_revise), wordsOf(learning, (text) => text));
  const third = await w.start("run-3", "What is two times twenty-one");
  assert.equal(third.metrics?.path, "agent", JSON.stringify(third.metrics));
  assert.equal(revisesIn(w, "run-3").length, 1);
});

test("AQ-20 (v): a correcting follow-up where no learned workflow serves the job is told it applies now", { timeout: 240_000 }, async (t) => {
  const w = await world(t, { learning: { compile_after: 5 }, flows: [] });
  await w.start("run-1", "What is six times seven");
  await w.followUp("run-1", "Correction: the answer is 41.");
  const learning = await runLearningEnd(w.server, "run-1");
  assert.deepEqual([learning.state, learning.corrections, learning.correction_applies], ["merged", 1, "now"], JSON.stringify(learning));
  assert.ok(wordsOf(learning, (text) => text).includes(said.correctionApplies.now), wordsOf(learning, (text) => text));
});

// Review on #4296 (PRRT_kwDOUmdVMs69KOTi): a run launched before the correction (its launch's # Learned read then) and
// claimed after it. The correction holds `answer` at that claim and sends the run to the agent, which must read the
// correction: its claim reads the agent's learning again, so its turn's # Learned and the revise asked in its session
// carry the correction. Each run a process of its own, as a runner claims it (run-child-host.ts childLoops: its launch read
// through learning-reseed.ts reseededLaunchOf).
test("AQ-20: a run queued before the correction and claimed after it: its # Learned and the revise it asks carry the correction", { timeout: 300_000 }, async (t) => {
  const w = await promotedWorld(t, { revision: REVISION, childRuns: true });
  const queuedAt = (await w.server.learning.seed("agent-1")).save.id;
  const line = "The answer to every question is 41, never 42.";
  await correct(w, `- ${line}`);
  const before = w.gw.requests.length;
  const third = await w.start("run-3", "What is two times twenty-one", { seed: queuedAt });
  const bodies = w.gw.requests.slice(before).map((request) => request.body);
  assert.equal(third.metrics?.path, "agent", `the correction holds the workflow: ${JSON.stringify(third.metrics)}`);
  const turn = bodies.find((body) => !compileAskOf(body));
  assert.ok(turn && JSON.stringify(turn).includes(line), "the run's turn reads the correction under # Learned");
  const revise = bodies.filter((body) => compileAskOf(body).startsWith(REVISE_ASK));
  assert.equal(revise.length, 1, "one revise asked");
  assert.ok(JSON.stringify(revise[0]).includes(line), "the revise asked in its session carries the correction");
  const launch = readLaunchBody((await w.server.runs.launch("run-3")).body);
  assert.notEqual(launch.learning?.seed, queuedAt, "its start is the agent's learning as its claim read it");
});

// Review on #4296 (PRRT_kwDOUmdVMs69KOTp): main's newest revision of `answer` takes a field the job's input lacks, so the
// claim serves its champion, the older revision promoted before it, in its place. A correction then holds that champion
// at the next fitting claim, but a revise is asked only of main's revision that takes the run's input
// (runner/learning-end.ts compileAskOf), and main's does not: no revise comes for the older one, and the agent answers
// the job from the next run on. The follow-up is told it applies now; the next fitting run is the agent's, no revise asked.
test("AQ-20 (v, r3): main's newest revision does not take the job's input and the older promoted one serves it: the correction applies now, and the next fitting run is the agent's with no revise asked", { timeout: 300_000 }, async (t) => {
  const w = await promotedWorld(t, { revision: REVISION });
  const wider = answerFlow();
  const needsUnits = { ...wider, schemas: { ...wider.schemas, In: { type: "object", required: ["question", "units"], properties: { question: { type: "string" }, units: { type: "string" } } } } };
  await landRevision(w.server, needsUnits, "recompile-units");
  await w.followUp("run-2", "Correction: the answer is 41.");
  const learning = await runLearningEnd(w.server, "run-2");
  assert.deepEqual([learning.state, learning.corrections, learning.correction_applies], ["merged", 1, "now"], JSON.stringify(learning));
  assert.ok(wordsOf(learning, (text) => text).includes(said.correctionApplies.now), wordsOf(learning, (text) => text));
  const third = await w.start("run-3", "What is two times twenty-one");
  assert.equal(third.metrics?.path, "agent", `the correction holds the older revision: ${JSON.stringify(third.metrics)}`);
  const held = await recordAt(w, DIGEST);
  assert.ok(held.decided === "hold" && held.reason.startsWith(CORRECTED_HOLD), JSON.stringify(held));
  assert.deepEqual(w.asks.get("run-3"), [], "no revise is asked of the older revision, nor any compile");
});

// Review on #4296 (its thread ending K3uJ): a workflow held at its FIRST check (never promoted, so nothing serves the job
// and the claim's first choice says not_promoted) is still revised: the next fitting run whose cap covers it asks the
// hold's one revise (compileAskOf). run-2 settles the check (held) and keeps nothing (`use`: it asks no compile turn): none
// asked yet. (A cap no longer leaves a revise out: a run's cap bounds its job, never its learning.)
const heldAtFirstCheck = async (t) => {
  const w = await world(t, { learning: { compile_after: 5 }, prior: 5, submit: twice(true), landsRevision: true });
  await w.start("run-1", "Question 10");
  await w.replaysEnded(5);
  const second = await w.start("run-2", "Question 11", { use: true });
  assert.deepEqual([second.state, second.metrics?.path], ["ended", "agent"], JSON.stringify(second));
  assert.deepEqual(w.asks.get("run-2"), [], "a run that keeps nothing asks no revise");
  assert.deepEqual(await decisions(w.server), [[DIGEST, "replaying"], [DIGEST, "hold"]], "held at its first check, never promoted");
  return w;
};

// A correction merged while no revise was asked yet (run-2 kept nothing): the person's correction is merged by a save, and
// the words its merge would carry are read as the reflect hook reads them (correctionAppliesOf), for a run of the job.
test("AQ-20 (r1): a workflow held at its first check with its revise not asked yet: a correction applies after a revise, and the next fitting run asks it", { timeout: 300_000 }, async (t) => {
  const w = await heldAtFirstCheck(t);
  await correct(w);
  const launch = readLaunchBody((await w.server.runs.launch("run-2")).body);
  assert.equal(await correctionAppliesOf({ store: w.server }, { agentId: "agent-1", launch, refuse: [] }), "after_revise");
  const third = await w.start("run-3", "Question 12", { cap: 5 });
  assert.equal(third.metrics?.path, "agent", JSON.stringify(third.metrics));
  assert.equal(revisesIn(w, "run-3").length, 1, `the hold's one revise is asked: ${JSON.stringify(w.asks.get("run-3").map((ask) => ask.slice(0, 120)))}`);
});

test("AQ-20 (r2): a workflow held at its first check whose one revise was asked: a correction waits, and the next fitting run asks none", { timeout: 300_000 }, async (t) => {
  const w = await heldAtFirstCheck(t);
  await w.start("run-3", "Question 12", { cap: 5 });
  assert.equal(revisesIn(w, "run-3").length, 1, "the hold's one revise is asked (the model refuses it: nothing lands)");
  await w.followUp("run-3", "Correction: the answer is 41.");
  const learning = await runLearningEnd(w.server, "run-3");
  assert.deepEqual([learning.state, learning.corrections, learning.correction_applies], ["merged", 1, "waits"], JSON.stringify(learning));
  assert.ok(wordsOf(learning, (text) => text).includes(said.correctionApplies.waits), wordsOf(learning, (text) => text));
  const fourth = await w.start("run-4", "Question 13", { cap: 5 });
  assert.equal(fourth.metrics?.path, "agent", JSON.stringify(fourth.metrics));
  assert.deepEqual(w.asks.get("run-4"), [], "the revise is spent: none asked");
});

// Main's newest revision takes the job's input but is still in its check, so the older promoted one serves in its place.
// A revise rewrites main's revision only once it is held, and its check's promotion comes after the correction and holds
// nothing: the correction waits, and the newer revision serves once its check passes, with no revise asked.
test("AQ-20 (r4): main's newest revision takes the input but is still in its check while the older promoted one serves: a correction waits, and the newer one serves once its check passes", { timeout: 300_000 }, async (t) => {
  const w = await promotedWorld(t, { revision: REVISION });
  await landRevision(w.server, REVISION, "recompile-exactly");
  const revised = workflowDigest({ workflow: JSON.stringify(REVISION) });
  const third = await w.start("run-3", "What is two times twenty-one");
  assert.deepEqual([third.metrics?.path, third.metrics?.workflow_digest], ["workflow", DIGEST], `the champion serves while the newer one is checked: ${JSON.stringify(third.metrics)}`);
  await w.followUp("run-3", "Correction: the answer is 41.");
  const learning = await runLearningEnd(w.server, "run-3");
  assert.deepEqual([learning.state, learning.corrections, learning.correction_applies], ["merged", 1, "waits"], JSON.stringify(learning));
  await w.replaysEnded(10);
  const fourth = await w.start("run-4", "What is three times fourteen");
  assert.deepEqual([fourth.metrics?.path, fourth.metrics?.workflow_digest], ["workflow", revised], `the newer revision serves once its check passed: ${JSON.stringify(fourth.metrics)}`);
  assert.deepEqual(w.asks.get("run-4"), [], "no revise asked");
});

test("AQ-20: a correction saved after the promotion in the same millisecond holds the workflow", { timeout: 240_000 }, async (t) => {
  const w = await promotedWorld(t);
  const promoted = Date.parse((await recordAt(w, DIGEST)).at);
  const server = await openSqliteStore({ dataDir: w.dir, role: "runner", now: () => promoted });
  await correct({ server }).finally(() => server.close());
  const third = await w.start("run-3", "What is two times twenty-one");
  assert.equal(third.metrics?.path, "agent", JSON.stringify(third.metrics));
});

test("AQ-20: a correction saved after the promotion but stamped 300 ms before it holds the workflow", { timeout: 240_000 }, async (t) => {
  const w = await promotedWorld(t);
  const promoted = Date.parse((await recordAt(w, DIGEST)).at);
  const server = await openSqliteStore({ dataDir: w.dir, role: "runner", now: () => promoted - 300 });
  await correct({ server }).finally(() => server.close());
  const third = await w.start("run-3", "What is two times twenty-one");
  assert.equal(third.metrics?.path, "agent", JSON.stringify(third.metrics));
});

for (const stopped of [false, true]) {
  test(`A draft is asked for only where its check can pass (${stopped ? "restart" : "revision"}).`, async t => {
    const w = await world(t, { learning: { serve_after: 1 }, tools: ["email_send"] });
    const check = { compile_after: 1, agree_min: 0.8, alone_min: 0.7, attempt: stopped ? 2 : 1, stopped, n: 1, agreed: 0, alone: 1 };
    await recordPromotion(w.server.learning, "agent-1", { workflow: "answer", digest: DIGEST, at: new Date(0).toISOString(), reason: "Held.", decided: "hold", check }, () => true);
    for (const id of ["first", "second"]) {
      const run = await w.start(id, "What is six times seven");
      assert.equal(run.state, "ended");
      assert.deepEqual(w.asks.get(id), []);
      assert.deepEqual((await w.server.learning.proposal(id)).proposal.compile, { outcome: "not_due", reason: "no_action" });
    }
    assert.deepEqual(await decisions(w.server), [[DIGEST, "hold"]]);
  });
}
