// The shadow audit (runner/audit.ts, learn/audit.ts): a run its promoted learned workflow answered alone (path `workflow`;
// never one it handed back) is drawn for an audit at 1/k, a seeded choice that is a function of the run's id alone (k is the agent
// definition's `learning.audit_every`, 10 by default). A drawn run starts a shadow run at its end: the same agent on the
// same input with learning off, marked as the audit of that run (its launch's `audit`, its record's path `audit`), billed
// to the agent as learning cost, capped at what the served run's cap left (none left: no shadow, a `skipped` row). A
// shadow never waits on a person: one that would (a raise of that cap, an approval its owner's setting asks) ends at once,
// a `parked` row, no verdict. Once both ended, a later claim writes one row to the agent's audit records (Store.learning,
// kind audit: {run, shadow_run, workflow, digest, source, agreed, served_cost, shadow_cost, turn, at}, agreed by sameAnswer of
// the shadow's answer and the served run's answer `turn` names, the one it gave when the audit began). The hold rule reads those rows: when the last `hold_window` rows of the serving digest hold at least
// `hold_disagree` disagreements, the workflow stops serving (a hold carrying `audit`) and the agent's next run asks ONE
// recompile with those rows as data; a second hold within `stop_window` served runs of the first stops it, asks no
// compile, and says so on the record.
//   (a) with k = 10, exactly the drawn served runs start a shadow, and the draw is a function of the run id;
//   (b) an audit row lands in the agent's audit records with both costs;
//   (c) the shadow's cost is the served run's learning cost in the agent's cost series, and the shadow is no row of it;
//   (d) 3 disagreements in 10 rows hold the workflow and ask exactly one recompile carrying those rows;
//   (e) a second hold inside stop_window asks no compile and writes the stop message;
//   (g) the definition's numbers stand in for the defaults: k 5, hold at 2 of 5.
// The agent's runs are real runs of the store on a pi run of the faux gateway; its promotion is S3a's record shape.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { landWorkflows, readmeOf, startAt, putPromotions } from "./learned-workflow-seed-support.mjs";
import { gradeRow } from "../dist/runner/audit.js";
import { putGrade } from "../dist/learn/promote.js";

/** Who each run here was started for (run-caller.ts): one caller, so each run learns from the others. */
const CALLER = "token:default";

const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { readLaunchBody } = await import("../dist/run-launch.js");
const { promotionsOf } = await import("../dist/learn/promote.js");
const { CORRECTED_HOLD } = await import("../dist/runner/promotion.js");
const { learningCommit } = await import("../dist/learn/commit.js");
const { learningOf } = await import("../dist/learn/rows.js");
const { workflowDigest } = await import("../dist/runner/workflow-first.js");
const { askedForCompile } = await import("../dist/learn/compile.js");
const { readAudits } = await import("../dist/learn/audit.js");
const { noteRunLearning } = await import("../dist/agent-run-learning.js");
const { agentCostOverStore, runAllInOverStore } = await import("../dist/store-reads/learning.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { viewOverStore } = await import("../dist/store-view.js");

const SEAL_KEY = Buffer.alloc(32, 7);
const MODEL = "claude-sonnet-5-5";
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
/** The agent's own answer to every question: what each audit scores the served answer against. */
const AGENT_SAYS = JSON.stringify({ answer: 42, sure: true });
const WRONG = { answer: 41, sure: true };

/** The audit's draw as the definition states it: drawn when the first 8 hex digits of sha256("audit:" + run id), read
 *  as a number, are a multiple of k. A function of the run id and k alone. */
const drawn = (runId, k) => Number.parseInt(createHash("sha256").update(`audit:${runId}`).digest("hex").slice(0, 8), 16) % k === 0;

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
/** A compile answer whose draft fails its dry run: no draft lands from the faux model, so a recompile ask stays the one. */
const BROKEN_DRAFT = `\`\`\`\`workflow answer\n---\ndescription: Answers a question as a number; use when asked\nexample: {"question":"What is six times seven?"}\n---\n${JSON.stringify({ ...FIRST, root: { node: "chain", steps: [{ ...FIRST.root.steps[0], as: "other" }] } })}\n\`\`\`\``;

const offers = (body, name) => (body?.tools ?? []).some((tool) => tool?.name === name);
const hasResult = (body) => (body?.messages ?? []).some((message) => Array.isArray(message.content) && message.content.some((block) => block?.type === "tool_result"));
const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((part) => (part?.type === "text" ? part.text : "")).join(""));
/** A compile turn's first ask (askedForCompile true), never an attempt the checks sent back ("again": the same compile
 *  turn's retries, which BROKEN_DRAFT always draws). */
const compileAskOf = (body) => {
  const last = (body?.messages ?? []).findLast((message) => message.role === "user");
  return askedForCompile(textOf(last)) === true ? textOf(last) : "";
};
/** Any compile message, a first ask or a retry: what the faux model answers with BROKEN_DRAFT. */
const anyCompileAsk = (body) => {
  const last = (body?.messages ?? []).findLast((message) => message.role === "user");
  return askedForCompile(textOf(last)) !== false;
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
const FINAL = ["ended", "failed", "stopped"];

/** An agent of `learning` with `prior` runs of its own ("Question 0" …), the learned workflow `answer` landed and promoted
 *  by its check (S3a's record, at the landed commit), and a runner claiming every run from its stored launch. The
 *  workflow's node submits `submit(requestText)` ({answer: 42, sure: true} by default); the agent answers AGENT_SAYS; a
 *  first compile ask is answered with BROKEN_DRAFT, and a revision ask is refused. `says(body)`: the agent's answer to a
 *  request instead (undefined: AGENT_SAYS); `call(body)`: a tool call the agent makes instead of answering; `tools` and
 *  `toolSettings`: the agent's (none by default); `outputSchema`: its definition's output_schema (none by default);
 *  `grader(request)`: a grader request's answer (default: the faux grader's verdict, fixtures/faux-grader.mjs); `wait(request)`:
 *  what a model request waits for before it is answered (none by default). */
async function world(t, { learning, prior = 0, submit, paused = false, env = {}, priced, says, call, tools = [], toolSettings, outputSchema, grader, wait } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "learn-audit-ledger-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const gw = await startFauxGateway({
    call: ({ body }) => (offers(body, "submit") && !hasResult(body) ? { name: "submit", input: { value: submit ? submit(JSON.stringify(body)) : { answer: 42, sure: true } } } : call?.(body)),
    text: ({ body }) => (offers(body, "submit") ? "submitted" : anyCompileAsk(body) ? BROKEN_DRAFT : (says?.(body) ?? AGENT_SAYS)),
    // A revision ask is refused, as learn-promote-once's landsRevision: a test lands any revision itself, and a recompile
    // whose drafts failed would be recorded as its stop (runner/learning-end.ts recordDraftFailed, S3b).
    refuse: ({ body }) => (compileAskOf(body).startsWith("One more turn: revise") ? { message: "the test lands any revision itself" } : undefined),
    ...(grader ? { grader } : {}),
    ...(wait ? { wait } : {}),
  });
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await gw.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  // No tool that can write (learn/audit.ts auditWriterOf): an agent the audit may run a second time.
  await server.agents.create({ id: "agent-1", name: "Audited" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools, learning, ...(toolSettings ? { toolSettings } : {}), ...(outputSchema ? { outputSchema } : {}) } });
  // `priced`: what each request costs, in order (the route's price is the booking's figure), else its tokens at the price.
  const price = (model, usage) => (priced ? priced(model, usage) : ((usage.input ?? 0) * 3 + (usage.output ?? 0) * 15) / 1e6);
  const route = { model: MODEL, provider: { api: "anthropic-messages", origin: gw.url, credential: () => `not-a-secret-${"pi"}` }, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, outputCeiling: 8_192, price, fetch: globalThis.fetch };
  const logs = [];
  const deps = { env, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: async () => route, computerForClaim: async () => ({ release: async () => {} }), log: (line) => logs.push(line) };
  const specOf = async (claim, run) => adapterRunSpecFromLaunch(readLaunchBody((await store.runs.launch(claim.runId)).body), run, deps, claim);
  /** The runner, started once (`paused`: only when the test resumes it, and one run at a time, so the runs made before are
   *  claimed one by one, oldest first, and each shadow is made in the order of its served run). */
  const resume = () => {
    runner ??= startRunner({ store, name: "runner-a", ...TIMING, ...(paused ? { loops: 1 } : {}), createLoop: createAdapterLoop(specOf) });
  };
  if (!paused) resume();
  const ended = (id) => until(async () => {
    const row = await server.runs.get(id);
    return FINAL.includes(row?.state) && row.runner === null && row;
  }, `run ${id} ended`);
  const launchOf = (question, learningStart, extra = {}) => ({ input: { content: `${question}?`, question }, title: question, place: { mode: "runner" }, caller: CALLER, model: { provider: "anthropic", modelId: MODEL }, ...(learningStart ? { learning: learningStart } : {}), ...extra });
  for (let i = 0; i < prior; i++) {
    await server.runs.create({ id: `prior-${i}`, agentId: "agent-1", revisionId: "rev-1" }, { body: launchOf(`Question ${i}`) });
    await ended(`prior-${i}`);
  }
  const seed = await landWorkflows(server, "agent-1", [{ name: "answer", description: "Answers a question as a number", workflow: FIRST }]);
  // Promoted by its check, as S3a's claim records it: it serves every fitting run first from here.
  await putPromotions(server, "agent-1", [{ workflow: "answer", digest: DIGEST, at: new Date().toISOString(), decided: "promote", reason: "checked: promoted", check: { compile_after: 5, agree_min: 0.8, alone_min: 0.7, attempt: 1, n: 5, agreed: 5, alone: 5, of: [] }, commit: seed }]);
  /** The shadow runs: those whose launch names the run they audit, whatever their state. */
  const shadows = async () => {
    const out = [];
    for (const row of await server.runs.list({ agentId: "agent-1" })) {
      const launch = readLaunchBody((await server.runs.launch(row.id)).body);
      if (launch?.audit) out.push({ row, launch });
    }
    return out;
  };
  const shadowOf = async (id) => (await shadows()).find(({ launch }) => launch.audit.of === id);
  const asks = new Map();
  /** Runs `id` on `question` at the agent's newest save now, as the server launches it; then, when it started a
   *  shadow, waits for that one to end too, so the next claim reads both ended. */
  /** Makes run `id` on `question` (its launch with `extra` too) at the agent's newest save now, as the server does. */
  const create = async (id, question, extra) => server.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: launchOf(question, startAt((await server.learning.seed("agent-1")).save.id), extra) });
  const start = async (id, question, extra) => {
    const before = gw.requests.length;
    await create(id, question, extra);
    const row = await ended(id);
    const shadow = await shadowOf(id);
    if (shadow) await ended(shadow.row.id);
    asks.set(id, gw.requests.slice(before).map((request) => compileAskOf(request.body)).filter(Boolean));
    return row;
  };
  const audits = () => readAudits(server.learning, "agent-1");
  const replaysEnded = (count) => until(async () => {
    const all = [];
    for (const row of await server.runs.list({ agentId: "agent-1" })) if ((await server.runs.launch(row.id)).body?.replay) all.push(row);
    return all.length === count && all.every((row) => FINAL.includes(row.state) && row.runner === null) && all;
  }, `the ${count} replay runs ended`, 120_000);
  return { dir, server, store, gw, logs, create, start, resume, asks, shadows, shadowOf, audits, replaysEnded, ended };
}

/** Lands `workflow` as the next revision of `answer` on the agent's learning, as the recompile's merge lands it. */
async function landRevision(store, workflow, runId) {
  const merged = await learningCommit(learningOf(store, "agent-1"), {
    runId, reason: "revised answer",
    files: [{ path: "workflows/answer/workflow.json", text: JSON.stringify(workflow) }, { path: "workflows/answer/README.md", text: readmeOf("answer", "Answers a question as a number") }],
  });
  assert.equal(merged.ok, true, JSON.stringify(merged));
}

/** The fence of the recompile ask's audit rows alone. */
const fenceOf = (ask) => /----- begin (\w+): the disagreements -----\n([\s\S]*?)\n----- end \1 -----/.exec(ask)?.[2] ?? "";

test("(a) k = 10 by default: exactly the served runs whose id the draw picks start a shadow, each the audit of its run, learning off, path audit", { timeout: 240_000 }, async (t) => {
  // One run by hand first, at $1: past COST_WINDOW served runs the money rule holds the workflow to a by-hand cost.
  let priced = 0;
  const w = await world(t, { learning: true, prior: 1, priced: (model, usage) => (priced++ === 0 ? 1 : ((usage.input ?? 0) * 3 + (usage.output ?? 0) * 15) / 1e6) });
  const ids = Array.from({ length: 14 }, (_, i) => `drawn-${i}`);
  const expected = ids.filter((id) => drawn(id, 10));
  // The ids are chosen so the draw picks some and leaves most: the test means something either way.
  assert.ok(expected.length > 0 && expected.length < ids.length / 2, JSON.stringify(expected));
  for (const id of ids) {
    const row = await w.start(id, `Question for ${id}`);
    assert.deepEqual([row.state, row.metrics?.path, row.metrics?.workflow_digest], ["ended", "workflow", DIGEST], `served first: ${JSON.stringify(row.metrics)}`);
  }
  const shadows = await w.shadows();
  assert.deepEqual(shadows.map(({ launch }) => launch.audit.of).sort(), [...expected].sort(), "a shadow for each drawn run, none other");
  for (const { row, launch } of shadows) {
    assert.deepEqual(launch.audit, { of: launch.audit.of, workflow: "answer", digest: DIGEST, deadlineAt: launch.audit.deadlineAt });
    assert.ok(Number.isFinite(launch.audit.deadlineAt) && launch.audit.deadlineAt > Date.now(), "a learning child's deadline, ahead of now");
    assert.equal(launch.learning, undefined, "the shadow runs with learning off: no seed, no look-back");
    const served = readLaunchBody((await w.server.runs.launch(launch.audit.of)).body);
    assert.deepEqual(launch.input, served.input, "the same input");
    assert.deepEqual([row.state, row.metrics?.path, row.agentId, row.revisionId], ["ended", "audit", "agent-1", "rev-1"], JSON.stringify(row));
  }
});

test("(b, c) an audit row lands in the audit records with both costs, and the shadow's cost is the served run's learning cost in the agent's cost series", { timeout: 240_000 }, async (t) => {
  const w = await world(t, { learning: { audit_every: 1 } });
  const served = await w.start("served-1", "What is six times seven");
  assert.equal(served.metrics?.path, "workflow");
  const shadow = (await w.shadowOf("served-1")).row;
  assert.equal(shadow.state, "ended");
  // A later claim writes the row once both ended.
  await w.start("served-2", "What is seven times six");
  const rows = await w.audits();
  const row = rows.find((one) => one.run === "served-1");
  assert.ok(row, `the audit records: ${JSON.stringify(rows)}`);
  const shadowRow = await w.server.runs.get(shadow.id);
  // Counted for the promotion that served it: its promote record's `at`.
  const promotedAt = (await promotionsOf(w.server.learning, "agent-1"))[0].at;
  // `turn`: the served run's answer row the audit compared, its newest when the audit began.
  const answerRow = (await runTimeline(w.server, "served-1", BACKGROUND_CONTEXT, { settled: true })).findLast((one) => one.kind === "final_answer");
  assert.ok(answerRow?.id, "the served run has an answer row");
  assert.deepEqual({ ...row, at: typeof row.at }, {
    run: "served-1", shadow_run: shadow.id, workflow: "answer", digest: DIGEST, promoted_at: promotedAt, source: "shadow", agreed: true,
    served_cost: served.costUsd, shadow_cost: shadowRow.costUsd, turn: answerRow.id, at: "string",
  });
  assert.ok(served.costUsd > 0 && shadowRow.costUsd > 0, `both runs are priced: ${served.costUsd}, ${shadowRow.costUsd}`);
  // The cost series the Learning tab reads: the served run carries its shadow's cost as learning, the shadow is no row.
  const cost = await agentCostOverStore(w.server, "agent-1");
  assert.equal(cost.runs.some((one) => one.run_id === shadow.id), false, "the shadow is no run of the series");
  const one = cost.runs.find((each) => each.run_id === "served-1");
  const usd = (value) => Math.round(value * 1e6) / 1e6;
  assert.deepEqual([one.path, one.cost_usd, one.learning_usd, one.total_usd], ["workflow", usd(served.costUsd), usd(shadowRow.costUsd), usd(served.costUsd + shadowRow.costUsd)], JSON.stringify(one));
});

// The run read a caller polls (GET /runs/{run_id}: its view's learning_work, and its cost as server.ts composes it from
// runAllInOverStore and learningSpendOf) says a served run was audited, on the server's key (runner-keyed-learning covers
// the run's own key): its shadow listed in learning_work from its start, in `runs` while it runs, then `shadow` completed
// with its verdict and its cost, the one figure `cost.shadow_usd` already counts, never added again. A served run the
// draw passed over lists none, and its cost carries no shadow.
test("a served run's read lists its audit's shadow from its start: in learning_work.runs while it runs, then completed with its verdict and cost, that cost counted once; a served run not drawn lists none", { timeout: 240_000 }, async (t) => {
  const { learningSpendOf } = await import("../dist/learning-cost.js");
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  t.after(() => open());
  // The shadow is the one run here that asks the agent (a served run's node offers submit): its requests wait for the gate.
  const w = await world(t, { learning: { audit_every: 2 }, wait: (request) => (offers(request.body, "submit") ? undefined : gate) });
  const ids = Array.from({ length: 20 }, (_, i) => `served-${i}`);
  const [hit, miss] = [ids.find((id) => drawn(id, 2)), ids.find((id) => !drawn(id, 2))];
  const view = async (id) => (await viewOverStore(w.server, id, { origin: "", serverSecrets: () => [], sealKey: SEAL_KEY })).learning_work;
  const costOf = async (id) => {
    const all = await runAllInOverStore(w.server, id);
    const spend = learningSpendOf({ capUsd: null, usd: all.usd, lines: { compile: all.compile_usd, followup: all.followup_usd, check: all.check_usd, shadow: all.shadow_usd } });
    return { usd: all.usd, learning_usd: all.learning_usd, shadow_usd: all.shadow_usd, all_in_usd: all.all_in_usd, shadow_line: spend.lines.filter((line) => line.kind === "shadow").map((line) => line.usd) };
  };
  const usd = (value) => Math.round(value * 1e9) / 1e9;

  // Not drawn: no shadow, none listed, nothing of one in its cost.
  const plain = await w.start(miss, `Question for ${miss}`);
  assert.equal(plain.metrics?.path, "workflow", JSON.stringify(plain.metrics));
  assert.equal(await w.shadowOf(miss), undefined, "no shadow made");
  const unaudited = await view(miss);
  assert.deepEqual([unaudited.shadow, unaudited.runs, unaudited.state === "running"], [undefined, [], false], JSON.stringify(unaudited));
  assert.deepEqual(await costOf(miss), { usd: plain.costUsd, learning_usd: 0, shadow_usd: 0, all_in_usd: plain.costUsd, shadow_line: [0] });

  // Drawn: its shadow listed while it runs, its cost unknown (never $0) until it ends.
  await w.create(hit, `Question for ${hit}`);
  const served = await w.ended(hit);
  assert.equal(served.metrics?.path, "workflow", JSON.stringify(served.metrics));
  const shadow = await until(async () => (await w.shadowOf(hit))?.row, `${hit}'s shadow`);
  await until(() => w.gw.requests.some((request) => !offers(request.body, "submit")), "the shadow at its first model request");
  const going = await view(hit);
  assert.deepEqual({ ...going, deadline_at: typeof going.deadline_at }, { state: "running", runs: [shadow.id], ended_at: null, deadline_at: "string", shadow: { run_id: shadow.id, state: "running", agreed: null, cost_usd: null } }, JSON.stringify(going));
  assert.deepEqual(await costOf(hit), { usd: served.costUsd, learning_usd: null, shadow_usd: null, all_in_usd: null, shadow_line: [null] });

  // Ended, its audit row written with no later claim: completed, agreed, at its cost.
  open();
  const ended = await w.ended(shadow.id);
  assert.ok(ended.state === "ended" && ended.costUsd > 0, JSON.stringify(ended));
  await until(async () => (await w.audits()).some((one) => one.run === hit && one.source === "shadow"), `${hit}'s audit row`);
  assert.deepEqual(await view(hit), { state: "ended", runs: [], ended_at: new Date(ended.endedAt).toISOString(), deadline_at: null, shadow: { run_id: shadow.id, state: "completed", agreed: true, cost_usd: ended.costUsd } });
  // The shadow's cost is the one figure in shadow_usd, learning_usd and the shadow line, beside the served run's own,
  // never in it and never twice.
  const settled = await costOf(hit);
  assert.deepEqual(settled, { usd: served.costUsd, learning_usd: ended.costUsd, shadow_usd: ended.costUsd, all_in_usd: settled.all_in_usd, shadow_line: [ended.costUsd] });
  assert.equal(usd(settled.all_in_usd), usd(served.costUsd + ended.costUsd), JSON.stringify(settled));
  assert.equal((await w.server.runs.get(hit)).costUsd, served.costUsd, "the served run's own cost is as it ended");
});

/** The questions the workflow answers wrong (41, where the agent says 42): the first revision on `wrong`, the revision
 *  on `wrongLater`. */
const answers = ({ wrong = [], wrongLater = [] }) => (text) => {
  const asked = (list) => list.some((question) => text.includes(`${question}?`));
  return text.includes("exactly") ? (asked(wrongLater) ? WRONG : { answer: 42, sure: true }) : asked(wrong) ? WRONG : { answer: 42, sure: true };
};

test("(d, e) 3 disagreements in the last 10 rows hold the workflow and ask exactly one recompile with those rows; a second hold within stop_window stops it, asks no compile and says why", { timeout: 600_000 }, async (t) => {
  const wrong = ["Question 18", "Question 19", "Question 20"];
  const wrongLater = ["Question 31", "Question 32", "Question 33"];
  const w = await world(t, { learning: { compile_after: 5, audit_every: 1 }, prior: 5, submit: answers({ wrong, wrongLater }) });
  for (let i = 1; i <= 10; i++) {
    const row = await w.start(`served-${i}`, `Question ${10 + i}`);
    assert.deepEqual([row.metrics?.path, row.metrics?.workflow_digest], ["workflow", DIGEST], `served-${i}: ${JSON.stringify(row.metrics)}`);
    assert.deepEqual(w.asks.get(`served-${i}`), [], "serving, nothing compiles");
  }
  // The 11th claim writes served-10's row: 3 of the last 10 disagree. Held: the agent takes the run, and its end asks
  // the one recompile with those rows as data.
  const eleventh = await w.start("run-11", "Question 21");
  assert.equal(eleventh.metrics?.path, "agent", JSON.stringify(eleventh.metrics));
  const rows = (await w.audits()).filter((one) => one.digest === DIGEST);
  assert.equal(rows.length, 10, JSON.stringify(rows));
  assert.deepEqual(rows.filter((one) => one.agreed === false).map((one) => one.run).sort(), ["served-10", "served-8", "served-9"]);
  const held = (await promotionsOf(w.server.learning, "agent-1")).at(-1);
  assert.deepEqual([held.digest, held.decided, held.audit.window, held.audit.disagree, held.audit.rows, held.audit.stopped], [DIGEST, "hold", 10, 3, 10, undefined], JSON.stringify(held));
  assert.deepEqual(held.audit.disagreements.map((one) => one.served).sort(), ["served-10", "served-8", "served-9"]);
  for (const one of held.audit.disagreements) {
    assert.equal(one.agent, AGENT_SAYS, "the agent's answer: the shadow's");
    assert.deepEqual(JSON.parse(one.draft), WRONG, "the served answer");
    assert.equal(one.run, (await w.shadowOf(one.served)).row.id, "the input's agent run: its shadow");
  }
  assert.equal(w.asks.get("run-11").length, 1, "exactly one recompile");
  const [ask] = w.asks.get("run-11");
  assert.ok(ask.startsWith("One more turn: revise your learned workflow `answer`"), ask.slice(0, 200));
  assert.match(ask, /disagreed with the known answer \(a grade's where a person gave one, else yours\) on 3 of its last 10 audited runs/);
  const fence = fenceOf(ask);
  assert.ok(fence, ask.slice(0, 3000));
  for (const question of wrong) assert.ok(fence.includes(`${question}?`), question);
  for (const part of [`The workflow's answer: ${JSON.stringify(WRONG)}`, `Your answer: ${AGENT_SAYS}`]) assert.ok(fence.includes(part), part);
  for (const agreed of ["Question 11?", "Question 17?"]) assert.ok(!fence.includes(agreed), `${agreed} agreed: not among them`);
  // Once per hold: the next run asks nothing more.
  await w.start("run-12", "Question 22");
  assert.deepEqual(w.asks.get("run-12"), []);

  // The recompile lands: its one check runs on the agent's last 5 inputs and the 3 disagreeing ones, then promotes it.
  await landRevision(w.server, answerFlow(REVISED), "run-11");
  const check = await w.start("run-13", "Question 23");
  assert.equal(check.metrics?.path, "agent");
  await w.replaysEnded(8);
  const back = await w.start("served-30", "Question 30");
  assert.deepEqual([back.metrics?.path, back.metrics?.workflow_digest], ["workflow", DIGEST_2], JSON.stringify(back.metrics));
  const promoted = (await promotionsOf(w.server.learning, "agent-1")).at(-1);
  assert.deepEqual([promoted.digest, promoted.decided, promoted.check.attempt, promoted.check.n], [DIGEST_2, "promote", 2, 8], JSON.stringify(promoted.check));
  for (const one of held.audit.disagreements) assert.ok(promoted.check.of.includes(one.run), `the check ran on ${one.run}, a disagreeing input`);

  // It disagrees again, 3 times, within stop_window (100) served runs of the first hold: stopped, no compile, said.
  for (const [i, question] of wrongLater.entries()) await w.start(`served-${31 + i}`, question);
  const after = await w.start("run-40", "Question 40");
  assert.equal(after.metrics?.path, "agent", JSON.stringify(after.metrics));
  const stopped = (await promotionsOf(w.server.learning, "agent-1")).at(-1);
  assert.deepEqual([stopped.digest, stopped.decided, stopped.audit.stopped, stopped.reason], [DIGEST_2, "hold", true, "stopped: the workflow disagreed with the known answer twice"], JSON.stringify(stopped));
  assert.deepEqual(w.asks.get("run-40"), [], "no compile: it stopped");
  const later = await w.start("run-41", "Question 41");
  assert.equal(later.metrics?.path, "agent");
  assert.deepEqual(w.asks.get("run-41"), [], "nothing compiles again");
});

test("(g) the definition's numbers stand in: audit_every 5 draws at 1/5, and hold_window 5 with hold_disagree 2 holds on 2 disagreements", { timeout: 240_000 }, async (t) => {
  // Drawn at 1/5 but not at the default 1/10: their shadows come from the definition's k alone.
  const picked = Array.from({ length: 200 }, (_, i) => `g-${i}`).filter((id) => drawn(id, 5) && !drawn(id, 10)).slice(0, 2);
  const skipped = Array.from({ length: 200 }, (_, i) => `g-${i}`).find((id) => !drawn(id, 5));
  assert.equal(picked.length, 2);
  const w = await world(t, { learning: { audit_every: 5, hold_window: 5, hold_disagree: 2 }, submit: answers({ wrong: picked.map((id) => `Question for ${id}`) }) });
  for (const id of [skipped, ...picked]) assert.equal((await w.start(id, `Question for ${id}`)).metrics?.path, "workflow");
  assert.deepEqual((await w.shadows()).map(({ launch }) => launch.audit.of).sort(), [...picked].sort());
  const next = await w.start("g-next", "Question next");
  assert.equal(next.metrics?.path, "agent", "held on 2 of the last 5 rows");
  const held = (await promotionsOf(w.server.learning, "agent-1")).at(-1);
  assert.deepEqual([held.decided, held.audit.window, held.audit.disagree, held.audit.rows], ["hold", 5, 2, 2], JSON.stringify(held));
});

test("(run learning) the hold takes the numbers of the agent's newest run that asked to learn: its revision at every default, its runs at hold_window 5 with hold_disagree 2, held on 2 disagreements", { timeout: 240_000 }, async (t) => {
  const settings = { audit_every: 5, hold_window: 5, hold_disagree: 2 };
  const picked = Array.from({ length: 200 }, (_, i) => `rl-${i}`).filter((id) => drawn(id, 5) && !drawn(id, 10)).slice(0, 2);
  const skipped = Array.from({ length: 200 }, (_, i) => `rl-${i}`).find((id) => !drawn(id, 5));
  assert.equal(picked.length, 2);
  const w = await world(t, { learning: true, submit: answers({ wrong: picked.map((id) => `Question for ${id}`) }) });
  // Each run asked to learn with `settings` (its launch's learning.settings, as POST /agents/{id}/runs keeps them).
  const asked = async () => ({ learning: { ...startAt((await w.server.learning.seed("agent-1")).save.id), settings } });
  const first = await w.start(skipped, `Question for ${skipped}`, await asked());
  assert.equal(first.metrics?.path, "workflow");
  // Named the agent's newest run that asked, as its start names it (agent-run-learning.ts noteRunLearning).
  await noteRunLearning(w.server, "agent-1", first.id, first.startedAt);
  for (const id of picked) assert.equal((await w.start(id, `Question for ${id}`, await asked())).metrics?.path, "workflow");
  assert.deepEqual((await w.shadows()).map(({ launch }) => launch.audit.of).sort(), [...picked].sort(), "drawn at the runs' audit_every 5");
  const next = await w.start("rl-next", "Question next", await asked());
  assert.equal(next.metrics?.path, "agent", "held on 2 of the last 5 rows: the asking run's numbers, not the revision's defaults (3 of 10)");
  const held = (await promotionsOf(w.server.learning, "agent-1")).at(-1);
  assert.deepEqual([held.decided, held.audit.window, held.audit.disagree, held.audit.rows], ["hold", 5, 2, 2], JSON.stringify(held));
});

test("(r2) three shadows that end between two claims are each written as it ends, oldest first, with no claim: hold_window 2 holds on the 2 newest", { timeout: 240_000 }, async (t) => {
  const w = await world(t, { learning: { audit_every: 1, hold_window: 2, hold_disagree: 2 }, paused: true, submit: answers({ wrong: ["Batch 2", "Batch 3"] }) });
  // Made before the runner starts: a claim takes the oldest run first, so the three served runs are claimed before any of
  // their shadows is, and none of their claims settles a row. Each row is written once its shadow ended (runner/audit.ts),
  // one run at a time here, so oldest first, before any later claim.
  for (const i of [1, 2, 3]) await w.create(`batch-${i}`, `Batch ${i}`);
  w.resume();
  for (const i of [1, 2, 3]) {
    assert.equal((await w.ended(`batch-${i}`)).metrics?.path, "workflow", `batch-${i} served`);
    await w.ended((await until(() => w.shadowOf(`batch-${i}`), `batch-${i}'s shadow`)).row.id);
  }
  await until(async () => (await w.audits()).length === 3, "each shadow's row written with no claim");
  assert.deepEqual((await w.audits()).map((row) => row.run), ["batch-1", "batch-2", "batch-3"], "appended oldest first");
  const next = await w.start("batch-next", "Batch next");
  assert.equal(next.metrics?.path, "agent", "held: the 2 newest rows disagree");
  const held = (await promotionsOf(w.server.learning, "agent-1")).at(-1);
  assert.deepEqual([held.decided, held.audit.rows], ["hold", 2], JSON.stringify(held));
  assert.deepEqual(held.audit.disagreements.map((one) => one.served).sort(), ["batch-2", "batch-3"]);
});

test("(r2) rows go in in served order, never in the order shadows end: an older audit still at work holds back the newer ones' rows until it ends", async (t) => {
  const { addAuditLines } = await import("../dist/learn/audit.js");
  const { settleAudits } = await import("../dist/runner/audit.js");
  // No runner: each run is ended here, in the order the test says.
  const w = await world(t, { learning: { audit_every: 1, hold_window: 2, hold_disagree: 2 }, paused: true });
  const finish = async (id) => {
    const claim = await w.store.claim(id, "runner-x", { leaseMs: 60_000 });
    await w.store.runs.update(claim, { state: "ended", costUsd: 0.01 });
  };
  for (const id of ["older", "middle", "newest"]) {
    await w.create(id, `Question for ${id}`);
    await w.server.runs.create({ id: `audit.${id}`, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Question?" }, title: "t", place: { mode: "runner" }, audit: { of: id, workflow: "answer", digest: DIGEST } } });
    await finish(id);
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  await addAuditLines(w.server.learning, "agent-1", ["older", "middle", "newest"].map((id) => ({ source: "started", run: id, shadow_run: `audit.${id}`, workflow: "answer", digest: DIGEST, promoted_at: null, at: new Date().toISOString() })));
  const settle = () => settleAudits({ store: w.server, agentId: "agent-1", revisionId: "rev-1", context: BACKGROUND_CONTEXT, shown: async () => ({ text: (text) => text }), log: () => {} });
  // The two newer shadows ended first; the older one is still at work: no row yet.
  await finish("audit.newest");
  await finish("audit.middle");
  await settle();
  assert.deepEqual((await w.audits()).map((row) => row.run), [], "held back behind the older audit");
  await finish("audit.older");
  await settle();
  assert.deepEqual((await w.audits()).map((row) => row.run), ["older", "middle", "newest"], "in served order once it ended");
});

test("(r2) a served run whose end has not committed holds back the rows until it does; one a follow-up reopened since holds back none: each is of the turn its audit drew", async (t) => {
  const { addAuditLines } = await import("../dist/learn/audit.js");
  const { settleAudits } = await import("../dist/runner/audit.js");
  const w = await world(t, { learning: { audit_every: 1, hold_window: 2, hold_disagree: 2 }, paused: true });
  // Each served run's audit is drawn at its end, in its claim: its line keeps the claim's epoch.
  const claims = new Map();
  const end = (claim, costUsd) => w.store.runs.update(claim, { state: "ended", costUsd });
  for (const id of ["older", "middle", "newest"]) {
    await w.create(id, `Question for ${id}`);
    await w.server.runs.create({ id: `audit.${id}`, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Question?" }, title: "t", place: { mode: "runner" }, audit: { of: id, workflow: "answer", digest: DIGEST } } });
    claims.set(id, await w.store.claim(id, "runner-x", { leaseMs: 60_000 }));
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  await addAuditLines(w.server.learning, "agent-1", ["older", "middle", "newest"].map((id) => ({ source: "started", run: id, shadow_run: `audit.${id}`, workflow: "answer", digest: DIGEST, promoted_at: null, epoch: claims.get(id).epoch, at: new Date().toISOString() })));
  await end(claims.get("middle"), 0.01);
  await end(claims.get("newest"), 0.01);
  for (const id of ["older", "middle", "newest"]) await end(await w.store.claim(`audit.${id}`, "runner-x", { leaseMs: 60_000 }), 0.01);
  const settle = () => settleAudits({ store: w.server, agentId: "agent-1", revisionId: "rev-1", context: BACKGROUND_CONTEXT, shown: async () => ({ text: (text) => text }), log: () => {} });
  // Every shadow ended, but the oldest served run's end, the one that drew its audit, is not committed: its cost is not
  // final, and its row waits, holding back the newer ones.
  await settle();
  assert.deepEqual((await w.audits()).map((row) => row.run), [], "held back behind the older run's end");
  await end(claims.get("older"), 0.02);
  // Then it took a follow-up: it is at work again, at a later epoch.
  await w.server.runs.reopen("older", { kind: "steer", body: { text: "Go on." } });
  assert.equal((await w.server.runs.get("older")).state, "running");
  await settle();
  const rows = await w.audits();
  assert.deepEqual(rows.map((row) => row.run), ["older", "middle", "newest"], "every row written, in served order");
  assert.equal(rows[0].served_cost, 0.02, "the older row has its run's cost at the end that drew it");
});

test("(r2) a served run whose end repair is pending when its shadow ends: its watcher writes the row once the repair lands, with no claim, at the repaired cost", { timeout: 60_000 }, async (t) => {
  const { addAuditLines } = await import("../dist/learn/audit.js");
  const { settleWhenShadowEnded } = await import("../dist/runner/audit.js");
  const w = await world(t, { learning: { audit_every: 1, hold_window: 2, hold_disagree: 2 }, paused: true });
  await w.create("served", "Question for served");
  await w.server.runs.create({ id: "audit.served", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Question?" }, title: "t", place: { mode: "runner" }, audit: { of: "served", workflow: "answer", digest: DIGEST } } });
  const claim = await w.store.claim("served", "runner-x", { leaseMs: 60_000 });
  await addAuditLines(w.server.learning, "agent-1", [{ source: "started", run: "served", shadow_run: "audit.served", workflow: "answer", digest: DIGEST, promoted_at: null, epoch: claim.epoch, at: new Date().toISOString() }]);
  // The served run's end could not read its cost or metrics in time: written unknown, its repair pending.
  await w.store.runs.update(claim, { state: "ended", costUsd: null, metrics: null, endRepair: { runner: "runner-x", cost: true, metrics: true, forMs: 600_000 } });
  const ended = await w.server.runs.get("served");
  await w.store.runs.update(await w.store.claim("audit.served", "runner-x", { leaseMs: 60_000 }), { state: "ended", costUsd: 0.01 });
  const lines = [];
  settleWhenShadowEnded({ store: w.server, agentId: "agent-1", revisionId: "rev-1", context: BACKGROUND_CONTEXT, shown: async () => ({ text: (text) => text }), log: (line) => lines.push(line) }, "served", "audit.served", claim.epoch);
  // Both ended: the watcher's settle meets the pending repair and writes no row.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.deepEqual(await w.audits(), [], "no row while the repair is pending");
  // The repair lands: the watcher, still there, writes the row, at the repaired cost.
  assert.deepEqual(await w.server.runs.repairEnd("served", ended.epoch, { cost: { costUsd: 0.02, costUpperBound: false }, metrics: { path: "workflow" } }), { cost: true, metrics: true });
  await until(async () => (await w.audits()).length === 1, "the watcher wrote the row once the repair landed", 20_000).catch((error) => assert.fail(`${error.message}: ${JSON.stringify(lines)}`));
  assert.equal((await w.audits())[0].served_cost, 0.02, "at the repaired cost");
});

test("(r2) the hold is the ledger's: rows committed with 3 disagreements whose hold write failed hold the workflow at the next claim, which adds no row", { timeout: 300_000 }, async (t) => {
  const ids = Array.from({ length: 400 }, (_, i) => `c-${i}`);
  const wrong = ids.filter((id) => drawn(id, 5)).slice(0, 3);
  const quiet = ids.filter((id) => !drawn(id, 5)).slice(0, 2);
  const w = await world(t, { learning: { audit_every: 5 }, submit: answers({ wrong: wrong.map((id) => `Question for ${id}`) }) });
  // While `failing`, the hold's write to the promotion records fails: a crash between the ledger's commit and that write.
  let failing = false;
  const real = w.store.learning.changeRecords.bind(w.store.learning);
  w.store.learning.changeRecords = (agentId, kind, update) => real(agentId, kind, (records) => {
    const out = update(records);
    if (failing && kind === "promotion" && JSON.stringify(out).includes('"audit":{"window"')) throw new Error("the promotion write failed");
    return out;
  });
  for (const id of wrong.slice(0, 2)) assert.equal((await w.start(id, `Question for ${id}`)).metrics?.path, "workflow", `${id} served`);
  // The third disagreeing row is committed by its shadow's watcher, which tries again until it is written, or by the next
  // claim, whichever comes first; the hold it makes is never written either way. (Two disagreements make no hold write.)
  failing = true;
  assert.equal((await w.start(wrong[2], `Question for ${wrong[2]}`)).metrics?.path, "workflow", `${wrong[2]} served`);
  const lost = await w.start(quiet[0], `Question for ${quiet[0]}`);
  await until(async () => (await w.audits()).filter((row) => row.agreed === false).length === 3, "the third disagreeing row committed");
  failing = false;
  assert.equal(lost.metrics?.path, "workflow", "still served: its hold was lost");
  const rows = await w.audits();
  assert.deepEqual(rows.filter((row) => row.agreed === false).map((row) => row.run).sort(), [...wrong].sort(), "the ledger holds the 3 disagreements");
  assert.equal((await promotionsOf(w.server.learning, "agent-1")).at(-1).decided, "promote", "no hold was recorded");
  // The next claim adds no row (quiet[0] was not drawn), and holds from the ledger alone.
  const next = await w.start(quiet[1], `Question for ${quiet[1]}`);
  assert.equal((await w.audits()).length, rows.length, "this claim added no row");
  assert.equal(next.metrics?.path, "agent", `held from the ledger: ${JSON.stringify(next.metrics)}`);
  const held = (await promotionsOf(w.server.learning, "agent-1")).at(-1);
  assert.deepEqual([held.decided, held.audit.disagreements.length], ["hold", 3], JSON.stringify(held));
});

test("(r2) a run a trigger started whose context is more than its input (GitHub's, an email's, a webhook conversation's) is never audited: drawn by its id, it starts no shadow, and is counted not auditable; a run over the API beside it is audited", { timeout: 240_000 }, async (t) => {
  const { notAuditableOf } = await import("../dist/runner/audit.js");
  const w = await world(t, { learning: { audit_every: 1 } });
  // Each launch as the server stores it (run-launch.ts launchBody: the origin under input_origin).
  const fired = (id, source, attrs) => ({ trigger: { id, firing_key: `${id}-delivery-1`, ...(attrs ? { attrs } : {}) }, input_origin: { kind: "trigger", trigger_id: id, source, owner: false } });
  const kept = [["gh-1", fired("trigger-gh", "github")], ["mail-1", fired("trigger-mail", "email")], ["talk-1", fired("trigger-talk", "webhook", { conversation: "team:channel:1" })]];
  for (const [id, extra] of kept) {
    const row = await w.start(id, "What is six times seven", extra);
    assert.deepEqual([row.state, row.metrics?.path, row.metrics?.not_auditable], ["ended", "workflow", true], `${id}: ${JSON.stringify(row.metrics)}`);
    assert.ok(drawn(id, 1), "drawn at 1 in 1");
    assert.equal(await w.shadowOf(id), undefined, `${id}: no shadow, its trigger's context is never rebuilt`);
  }
  const api = await w.start("api-1", "What is seven times six");
  assert.equal(api.metrics?.not_auditable, undefined);
  assert.ok(await w.shadowOf("api-1"), "a run over the API is audited");
  assert.equal(await notAuditableOf(w.server, "agent-1", "answer", DIGEST, { stop_window: 100 }), kept.length, "the read counts the triggered runs");
});

test("(r2) a run a schedule or a plain webhook started is audited: its whole context is its input, and its shadow carries no trigger, no origin and no follow-up, so it never answers through the trigger", { timeout: 240_000 }, async (t) => {
  const { notAuditableOf } = await import("../dist/runner/audit.js");
  const w = await world(t, { learning: { audit_every: 1 } });
  const runs = [
    ["schedule-1", "trigger-schedule", "schedule", true, undefined],
    ["webhook-1", "trigger-hook", "webhook", false, { event: "lead.created" }],
  ];
  for (const [id, triggerId, source, owner, attrs] of runs) {
    const trigger = { id: triggerId, firing_key: `${triggerId}-1`, ...(attrs ? { attrs } : {}) };
    const row = await w.start(id, "What is six times seven", { trigger, input_origin: { kind: "trigger", trigger_id: triggerId, source, owner }, follow_up: true });
    assert.deepEqual([row.state, row.metrics?.path, row.metrics?.not_auditable], ["ended", "workflow", undefined], `${id}: ${JSON.stringify(row.metrics)}`);
    const served = readLaunchBody((await w.server.runs.launch(id)).body);
    assert.deepEqual([served.trigger?.id, served.inputOrigin?.source, served.followUp], [triggerId, source, true], "the served run's launch reads back its trigger");
    const shadow = await w.shadowOf(id);
    assert.ok(shadow, `${id} is audited`);
    assert.equal(shadow.row.state, "ended");
    assert.deepEqual([shadow.launch.trigger, shadow.launch.inputOrigin, shadow.launch.followUp], [undefined, undefined, undefined], `${id}'s shadow is no run of its trigger: ${JSON.stringify(shadow.launch)}`);
    assert.deepEqual(shadow.launch.input, served.input, "the shadow runs on the served run's whole input");
  }
  assert.equal(await notAuditableOf(w.server, "agent-1", "answer", DIGEST, { stop_window: 100 }), 0);
});

// Review on #3061 r3 (PRRT_kwDOUmdVMs64P8Kc): a hold's disagreement texts are redacted whole, then cut (redact/secrets.ts
// excerptShown, the one rule a check's use too): cut first, a secret straddling CHECK_TEXT_MAX left its prefix, which no
// later redactor (the promotions read, the recompile prompt) matches.
test("(r3) a secret straddling char 1,200 of an audited input leaves no 8 characters of it in the ledger, the hold, the promotions read or the recompile prompt", { timeout: 300_000 }, async (t) => {
  const { CHECK_TEXT_MAX, promotionsShown } = await import("../dist/learn/promote.js");
  const { secretsShown } = await import("../dist/learning.js");
  const secret = ["Zq81Trb", "N4wX7cV", "2mKp09L", "dHy5aEg", "3UfJxQ"].join("");
  // The input as the hold reads it is the launch's input in JSON: {"content":"<question>?","question":...}; the secret
  // starts 10 characters before the cut.
  const head = '{"content":"';
  const question = `Leaky ${"filler ".repeat(200)}`.slice(0, CHECK_TEXT_MAX - 10 - head.length) + secret + " and more words after it";
  const w = await world(t, { learning: { compile_after: 5, audit_every: 1, hold_window: 1, hold_disagree: 1 }, prior: 5, env: { AUDIT_TEST_TOKEN: secret }, submit: (text) => (text.includes("Leaky") ? WRONG : { answer: 42, sure: true }) });
  const served = await w.start("leak-1", question);
  assert.equal(served.metrics?.path, "workflow", JSON.stringify(served.metrics));
  const at = JSON.stringify(readLaunchBody((await w.server.runs.launch("leak-1")).body).input).indexOf(secret);
  assert.ok(at < CHECK_TEXT_MAX && at + secret.length > CHECK_TEXT_MAX, `the secret straddles the cut: at ${at}`);
  const next = await w.start("leak-next", "Question 99");
  assert.equal(next.metrics?.path, "agent", `held on the one disagreement: ${JSON.stringify(next.metrics)}`);
  const held = (await promotionsOf(w.server.learning, "agent-1")).at(-1);
  assert.deepEqual([held.decided, held.audit.disagreements.length], ["hold", 1], JSON.stringify(held));
  assert.ok(held.audit.disagreements[0].input.includes("Leaky"), "the hold quotes the input");
  const [ask] = w.asks.get("leak-next");
  assert.ok(fenceOf(ask ?? "").includes("Leaky"), `the recompile ask quotes it: ${(ask ?? "").slice(0, 300)}`);
  const ledger = JSON.stringify(await w.server.learning.records("agent-1", "audit"));
  assert.ok(ledger.includes("leak-1"), ledger);
  const leaks = (text) => Array.from({ length: secret.length - 7 }, (_, i) => secret.slice(i, i + 8)).filter((part) => text.includes(part));
  assert.deepEqual(leaks(ledger), [], "the ledger");
  assert.deepEqual(leaks(JSON.stringify(held)), [], "the hold record");
  assert.deepEqual(leaks(JSON.stringify(promotionsShown(await promotionsOf(w.server.learning, "agent-1"), secretsShown([secret])))), [], "the promotions read");
  assert.deepEqual(leaks(ask), [], "the recompile prompt");
});

// Review on #3061 r3 (PRRT_kwDOUmdVMs64P8Kg): the hold rule counts only the rows of the runs the digest's current
// promotion served (each row keeps the promotion it was drawn under), so an owner's replay that promotes a held digest
// again is never held, or stopped, by the rows it was held on.
test("(r3) an audit hold, then the owner's replay promotes it again: the next claim, with no new served runs, neither holds nor stops it", { timeout: 300_000 }, async (t) => {
  const { recordPromotion } = await import("../dist/learn/promote.js");
  const picked = Array.from({ length: 200 }, (_, i) => `o-${i}`).filter((id) => drawn(id, 5)).slice(0, 2);
  const quiet = Array.from({ length: 200 }, (_, i) => `o-${i}`).filter((id) => !drawn(id, 5)).slice(0, 2);
  const w = await world(t, { learning: { audit_every: 5, hold_window: 5, hold_disagree: 2 }, submit: answers({ wrong: picked.map((id) => `Question for ${id}`) }) });
  for (const id of picked) assert.equal((await w.start(id, `Question for ${id}`)).metrics?.path, "workflow");
  assert.equal((await w.start(quiet[0], `Question for ${quiet[0]}`)).metrics?.path, "agent", "held on its 2 disagreements");
  const records = await promotionsOf(w.server.learning, "agent-1");
  const held = records.at(-1);
  assert.deepEqual([held.decided, held.audit.stopped], ["hold", undefined], JSON.stringify(held));
  // The owner's replay of the held digest passes: the record runner/promotion.ts decideCheck writes (a check's promote).
  const promoted = { workflow: "answer", digest: DIGEST, at: new Date().toISOString(), decided: "promote", reason: "checked on 5 of the agent's inputs: promoted", check: { compile_after: 5, agree_min: 0.8, alone_min: 0.7, attempt: 1, n: 5, agreed: 5, alone: 5, of: [], cost_usd: 0, outcomes: { answered: 5, handed_back: 0, failed: 0, skipped_write: 0 } }, commit: records[0].commit };
  assert.equal((await recordPromotion(w.server.learning, "agent-1", promoted, (was) => was?.at === held.at)).won, true);
  const next = await w.start(quiet[1], `Question for ${quiet[1]}`);
  assert.deepEqual([next.metrics?.path, next.metrics?.workflow_digest], ["workflow", DIGEST], `served again: ${JSON.stringify(next.metrics)}\n${w.logs.filter((line) => line.includes("workflow-first")).join("\n")}`);
  const after = (await promotionsOf(w.server.learning, "agent-1")).at(-1);
  assert.deepEqual([after.decided, after.check?.n, after.audit], ["promote", 5, undefined], `no hold, no stop: ${JSON.stringify(after)}`);
});

// Review on #3061 r3 (PRRT_kwDOUmdVMs64P8Kj): an audit is found by the `started` row startAudit writes, never by a window
// of the agent's newest runs: a shadow that ends after 1,300 newer runs started still settles.
test("(r3) a shadow that ends after 1,300 newer runs of the agent started still settles into the ledger and holds", { timeout: 300_000 }, async (t) => {
  const w = await world(t, { learning: { audit_every: 1, hold_window: 1, hold_disagree: 1 }, submit: (text) => (text.includes("Late question") ? WRONG : { answer: 42, sure: true }) });
  assert.equal((await w.start("late-1", "Late question")).metrics?.path, "workflow");
  assert.equal((await w.shadowOf("late-1")).row.state, "ended");
  // 1,300 runs of the agent started after it (imported: ended, never claimed), each newer than the shadow.
  const from = Date.now() + 1_000;
  for (let i = 0; i < 1_300; i++) {
    await w.server.importRun({ id: `newer-${i}`, agentId: "agent-1", revisionId: "rev-1", importedFrom: { source: "pi", session: `s-${i}` }, launch: { body: { input: { content: "hi" }, title: "t", place: { mode: "runner" }, caller: CALLER } }, startedAt: from + i, transcript: [] });
  }
  const next = await w.start("late-next", "Question next");
  const rows = await w.audits();
  assert.deepEqual(rows.map((row) => [row.run, row.agreed]), [["late-1", false]], JSON.stringify(rows));
  assert.equal(next.metrics?.path, "agent", `held on it: ${JSON.stringify(next.metrics)}`);
  const held = (await promotionsOf(w.server.learning, "agent-1")).at(-1);
  assert.deepEqual([held.decided, held.audit.disagreements.map((one) => one.served)], ["hold", ["late-1"]], JSON.stringify(held));
});

/** An agent's learning records in memory (Store.learning's records, addRecord and changeRecords), one agent's. */
function memoryRecords() {
  const kinds = new Map();
  let seq = 0;
  const stamp = (one) => ({ ...one, seq: one.seq ?? ++seq, at: one.at ?? Date.now() });
  return {
    records: async (_agentId, kind) => structuredClone(kinds.get(kind) ?? []),
    addRecord: async (_agentId, kind, record) => {
      const made = stamp({ ...record, seq: undefined });
      kinds.set(kind, [...(kinds.get(kind) ?? []), made]);
      return structuredClone(made);
    },
    changeRecords: async (_agentId, kind, update) => {
      const out = update(structuredClone(kinds.get(kind) ?? []));
      if ("records" in out) kinds.set(kind, out.records.map(stamp));
      return out.result;
    },
  };
}

/** A store of `served` runs the learned workflow `answer` served at `digest` and a shadow of each (newest first, as the
 *  store lists them), for runner/audit.ts startAudit alone: the agent's revision holds `learning`; `made` the runs created. */
function servedStore(served, learning, digest) {
  const rows = [];
  for (let i = 0; i < served; i++) {
    rows.push({ id: `s-${i}`, agentId: "agent-1", state: "ended", runner: null, archivedAt: null, importedFrom: null, outcome: "completed", startedAt: 2 * i, metrics: { path: "workflow", workflow: "answer", workflow_digest: digest } });
    rows.push({ id: `audit.s-${i}`, agentId: "agent-1", state: "ended", runner: null, archivedAt: null, importedFrom: null, outcome: "completed", startedAt: 2 * i + 1, metrics: { path: "audit" } });
  }
  rows.reverse();
  const made = [];
  const launches = new Map();
  const store = {
    // The settings a shadow's start writes: the served run's learning work names it first (learning-work.ts).
    settings: { get: async () => undefined, putIfAbsent: async (_key, value) => value, replaceIf: async () => true },
    learning: memoryRecords(),
    agents: { revision: async () => ({ id: "rev-1", body: { instructions: "Answer.", tools: [], learning }, mcpPin: null }) },
    runs: {
      list: async ({ state, archived, limit } = {}) => rows.filter((row) => (state === undefined || row.state === state) && (archived === undefined || (row.archivedAt !== null) === archived)).slice(0, limit ?? rows.length),
      get: async (id) => rows.find((row) => row.id === id),
      launch: async () => ({ body: {} }),
      create: async (row, launch) => {
        made.push(row.id);
        launches.set(row.id, launch?.body);
      },
    },
  };
  return { store, made, rows, launches };
}

test("(r2) the served count reads past the shadows: audit_every 1 over 1,100 served runs and their 1,100 shadows counts 1,100, so the rate switches to audit_every_later past audit_later_after", async (t) => {
  const { startAudit } = await import("../dist/runner/audit.js");
  const { lastRunsOf } = await import("../dist/learn/compile.js");
  const learning = { audit_every: 1, audit_every_later: 1000, audit_later_after: 1000 };
  const runId = Array.from({ length: 1000 }, (_, i) => `next-${i}`).find((id) => !drawn(id, 1000));
  const launch = { input: { content: "Next?" }, title: "Next", place: { mode: "runner" }, caller: CALLER, learning: startAt("0".repeat(40)) };
  const serve = { name: "answer", digest: DIGEST };
  // A drawn run's started line is written to the agent's audit records before its shadow is made.
  const claimOf = async (served) => {
    const { store, made } = servedStore(served, learning, DIGEST);
    await startAudit({ store, agentId: "agent-1", revisionId: "rev-1", context: {}, shown: async () => ({ text: (text) => text }), log: () => {}, runId, launch }, serve);
    return { store, made };
  };
  // 900 served: under audit_later_after, every served run is drawn (1 in 1).
  assert.deepEqual((await claimOf(900)).made, [`audit.${runId}`]);
  // 1,100 served among 2,200 runs: all 1,100 are counted, so the rate is 1 in 1,000 and this id is not drawn.
  const { store, made } = await claimOf(1_100);
  assert.deepEqual(made, [], "past audit_later_after: 1 in 1,000, not drawn");
  const servedAt = (row) => row.metrics?.path === "workflow" && row.metrics.workflow_digest === DIGEST;
  assert.equal((await lastRunsOf(store, "agent-1", 2_000, servedAt)).length, 1_100, "the served count's read");
});

test("a run before the agent's learning reset, or on a named disk, starts no audit at its end (a reopened one included): drawn at 1 in 1, no shadow is made", async (t) => {
  const { startAudit } = await import("../dist/runner/audit.js");
  const learning = { audit_every: 1 };
  const launch = { input: { content: "Next?" }, title: "Next", place: { mode: "runner" }, caller: CALLER, learning: startAt("0".repeat(40)) };
  const serve = { name: "answer", digest: DIGEST };
  const servedRow = (id, startedAt, disk = null) => ({ id, agentId: "agent-1", state: "ended", runner: null, archivedAt: null, importedFrom: null, outcome: "completed", startedAt, disk, metrics: { path: "workflow", workflow: "answer", workflow_digest: DIGEST } });
  const endOf = async (row, resetAt) => {
    const { store, made, rows } = servedStore(3, learning, DIGEST);
    rows.unshift(row);
    store.settings.get = async (key) => (resetAt !== undefined && key === "learning.reset-at.agent-1" ? { at: resetAt } : undefined);
    store.runs.seededBefore = async () => [];
    await startAudit({ store, agentId: "agent-1", revisionId: "rev-1", context: {}, shown: async () => ({ text: (text) => text }), log: () => {}, runId: row.id, launch }, serve);
    return made;
  };
  // The reset at 10,000 leaves no served run before it counted, so the rate is 1 in 1.
  assert.deepEqual(await endOf(servedRow("after", 20_000), 10_000), ["audit.after"], "a run after the reset is drawn and its shadow made");
  assert.deepEqual(await endOf(servedRow("before", 5_000), 10_000), [], "a run before the reset starts none");
  assert.deepEqual(await endOf(servedRow("named", 20_000, "disk-b")), [], "a run on a named disk starts none");
});

// Review on #3061 r4 (PRRT_kwDOUmdVMs64QkBm): the shadow's cap is what its served run's learning bound left, read at the
// served run's end, so the two never spend past it; less than a run's smallest cap left starts no shadow. The bound is
// the served run's cap and learning's runaway bound past it (learning-work.ts learningCeilingOf): a run's cap bounds its
// job, never its learning.
test("(r4) a shadow's cap is the served run's learning bound less what it spent: served cap $1.00 (bound $3.00), spent $0.30, the shadow's cap is $2.70", { timeout: 240_000 }, async (t) => {
  // Every request is booked at $0.30: the served run's workflow takes one (its node's call).
  const w = await world(t, { learning: { audit_every: 1 }, priced: () => 0.3 });
  const served = await w.start("capped-1", "What is six times seven", { max_cost_usd: 1 });
  assert.deepEqual([served.state, served.metrics?.path, served.costUsd], ["ended", "workflow", 0.3], JSON.stringify(served));
  const shadow = await w.shadowOf("capped-1");
  assert.ok(shadow, "drawn at 1 in 1: a shadow");
  assert.equal(readLaunchBody((await w.server.runs.launch(shadow.row.id)).body).maxCostUsd, 2.7, "the shadow's cap: the $3.00 bound less the $0.30 spent");
  assert.equal(shadow.row.state, "ended", "its answer given within its cap");
  assert.ok(shadow.row.costUsd <= 2.7, `within its cap: ${shadow.row.costUsd}`);
});

test("(r4) a protected served run's shadow cap reads its turn's ledger through the run's spec: $0.50 settled there leaves the shadow $2.20, never the $2.70 its journal alone leaves", { timeout: 240_000 }, async (t) => {
  const { runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const w = await world(t, { learning: { audit_every: 1 }, priced: () => 0.3 });
  // An earlier claim's protected tool call, settled on the turn's ledger at the host's rating: the journal never books it.
  await w.store.settings.put(runnerLedgerKey("guarded-1"), { epoch: 0, settled: 500_000, open: {} });
  // The turn's counter, as a usage cut would read it: nothing spent of its guard. This store keeps no cut to read.
  w.store.runs.turnBudget = async () => ({ guardUsd: 1000, spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0, turnId: "turn-1", baselineSequence: 0 });
  const served = await w.start("guarded-1", "What is six times seven", { max_cost_usd: 1, features: { turn_budget_v1: true }, turn_rates: { "*": 1 }, host_scope: { source: "example", kind: "session", id: "one", version: "1" } });
  assert.equal(served.state, "ended", JSON.stringify(served));
  const shadow = await w.shadowOf("guarded-1");
  assert.equal(readLaunchBody((await w.server.runs.launch(shadow.row.id)).body).maxCostUsd, 2.2, "the $3.00 bound less the $0.30 booked and the $0.50 settled");
});

test("(r4) a shadow that stops on its cap is `parked`: no verdict, never counted toward the hold (hold_window 1, hold_disagree 1), where an uncapped disagreement holds", { timeout: 300_000 }, async (t) => {
  // The workflow answers these wrong; the agent (and so each shadow) answers 42. The served run's one request is booked
  // at $0.30, every later one at $2.50.
  let booked = 0;
  const w = await world(t, { learning: { audit_every: 1, hold_window: 1, hold_disagree: 1 }, priced: () => (booked++ === 0 ? 0.3 : 2.5), submit: (text) => (text.includes("Wrong question") ? WRONG : { answer: 42, sure: true }) });
  // Its learning bound ($0.311 and $2 past it) leaves $2.011 after the $0.30 it spent: a shadow is started, and its first
  // request's $2.50 passes that cap.
  const served = await w.start("tight-1", "Wrong question one", { max_cost_usd: 0.311 });
  assert.deepEqual([served.state, served.metrics?.path, served.costUsd], ["ended", "workflow", 0.3], JSON.stringify(served));
  const shadow = (await w.shadowOf("tight-1")).row;
  assert.equal(readLaunchBody((await w.server.runs.launch(shadow.id)).body).maxCostUsd, 2.011);
  assert.equal(shadow.state, "failed", `never parked for a raise: ${JSON.stringify(shadow)}`);
  const next = await w.start("tight-next", "Question 99");
  assert.equal(next.metrics?.path, "workflow", `not held: ${JSON.stringify(next.metrics)}`);
  const row = (await w.audits()).find((one) => one.run === "tight-1");
  assert.deepEqual([row?.agreed, row?.parked, row?.shadow_run], [null, true, shadow.id], JSON.stringify(row));
  assert.equal((await promotionsOf(w.server.learning, "agent-1")).at(-1).decided, "promote", "a parked shadow neither holds nor counts");
  // The same disagreement with room for its shadow holds at once: the parked one was not counted, not merely agreed.
  await w.start("wide-1", "Wrong question two");
  const after = await w.start("wide-next", "Question 98");
  assert.equal(after.metrics?.path, "agent", `held on the uncapped disagreement: ${JSON.stringify(after.metrics)}`);
  const held = (await promotionsOf(w.server.learning, "agent-1")).at(-1);
  assert.deepEqual([held.decided, held.audit.disagreements.map((one) => one.served)], ["hold", ["wide-1"]], JSON.stringify(held));
});

// learning.agree_on: the audit compares the served answer and its shadow's on the paths that say the decision, as the
// check does (learn/promote.ts sameAnswer; nested paths are pinned in learn-agree-on.test.mjs: this workflow's answer is
// its Answer schema's {answer, sure}, nothing beside them). The agent (so each shadow) answers as a real model does,
// prose then a fenced json block with a rationale the workflow's answer never repeats: no disagreement on agree_on, a
// declared field that differs still holds.
const SHADOW_SAYS = `Six sevens.\n\n\`\`\`json\n${JSON.stringify({ answer: 42, sure: true, why: "six times seven is forty-two" })}\n\`\`\``;
test("(agree_on) a served answer that differs from its shadow's only in its rationale is no disagreement on answer and sure; a declared field that differs holds", { timeout: 300_000 }, async (t) => {
  const w = await world(t, { learning: { audit_every: 1, hold_window: 1, hold_disagree: 1, agree_on: ["answer", "sure"] }, says: () => SHADOW_SAYS, submit: (text) => (text.includes("Wrong question") ? WRONG : { answer: 42, sure: true }) });
  const served = await w.start("same-1", "What is six times seven");
  assert.equal(served.metrics?.path, "workflow", JSON.stringify(served.metrics));
  const next = await w.start("same-next", "What is seven times six");
  assert.equal(next.metrics?.path, "workflow", `not held: ${JSON.stringify(next.metrics)}`);
  const row = (await w.audits()).find((one) => one.run === "same-1");
  assert.equal(row?.agreed, true, JSON.stringify(row));
  assert.equal((await promotionsOf(w.server.learning, "agent-1")).at(-1).decided, "promote");
  await w.start("wrong-1", "Wrong question one");
  const after = await w.start("wrong-next", "Question 98");
  assert.equal(after.metrics?.path, "agent", `held on the declared field: ${JSON.stringify(after.metrics)}`);
  assert.equal((await w.audits()).find((one) => one.run === "wrong-1")?.agreed, false);
});

// Review on #3182 (PRRT_kwDOUmdVMs64_0mJ): a revision read that fails while an audit is settled is no "no agree_on": the
// row is not written (the audits are settled at a later claim), never compared on the whole answer and written as a
// disagreement for good. The read fails only for the audit's agree_on (the rest of the run reads its revision as ever).
test("(agree_on) a revision read that fails while the audit is settled leaves its row for a later claim, never a whole-answer disagreement", { timeout: 300_000 }, async (t) => {
  const w = await world(t, { learning: { audit_every: 1, hold_window: 1, hold_disagree: 1, agree_on: ["answer", "sure"] }, says: () => SHADOW_SAYS, submit: () => ({ answer: 42, sure: true }) });
  const revision = w.store.agents.revision.bind(w.store.agents);
  // Failing from before the served run: its audit is settled twice, by its shadow's own settle in the background once
  // both runs ended (runner/audit.ts settleWhenShadowEnded) and by the next claim, in either order, and both read agree_on
  // while it fails. Turned on only after the served run, the background settle may have written the row already, from a
  // read that worked (the next test).
  let failing = true;
  w.store.agents.revision = (id) => (failing && /agreeOnOfRun/.test(new Error().stack ?? "") ? Promise.reject(new Error("the store is busy")) : revision(id));
  const served = await w.start("same-1", "What is six times seven");
  assert.equal(served.metrics?.path, "workflow", JSON.stringify(served.metrics));
  const unsettled = () => w.logs.some((line) => line.includes("the audits were not settled") && line.includes("the store is busy"));
  await until(unsettled, "the shadow's settle, refused by the failed read");
  assert.equal((await w.audits()).find((one) => one.run === "same-1"), undefined, "no row from the shadow's settle while the read fails");
  const next = await w.start("same-next", "What is seven times six");
  assert.equal(next.metrics?.path, "workflow", `not held on a failed read: ${JSON.stringify(next.metrics)}`);
  assert.equal((await w.audits()).find((one) => one.run === "same-1"), undefined, "no row from the claim while the read fails");
  failing = false;
  const later = await w.start("same-later", "What is seven times six again");
  assert.equal(later.metrics?.path, "workflow", `not held: ${JSON.stringify(later.metrics)}`);
  assert.equal((await w.audits()).find((one) => one.run === "same-1")?.agreed, true, "settled at the later claim on agree_on");
});

// The other order: the shadow's settle wrote the row, from a read of agree_on that worked, before the read fails. The
// claim whose read fails keeps it as written: it never rewrites it, adds another, or holds on it.
test("(agree_on) a row the shadow's settle wrote before a revision read fails is kept as written: agreed on agree_on, no hold", { timeout: 300_000 }, async (t) => {
  const w = await world(t, { learning: { audit_every: 1, hold_window: 1, hold_disagree: 1, agree_on: ["answer", "sure"] }, says: () => SHADOW_SAYS, submit: () => ({ answer: 42, sure: true }) });
  const revision = w.store.agents.revision.bind(w.store.agents);
  let failing = false;
  w.store.agents.revision = (id) => (failing && /agreeOnOfRun/.test(new Error().stack ?? "") ? Promise.reject(new Error("the store is busy")) : revision(id));
  const served = await w.start("same-1", "What is six times seven");
  assert.equal(served.metrics?.path, "workflow", JSON.stringify(served.metrics));
  const row = await until(async () => (await w.audits()).find((one) => one.run === "same-1"), "same-1's row, written by its shadow's settle");
  assert.equal(row.agreed, true, JSON.stringify(row));
  failing = true;
  const next = await w.start("same-next", "What is seven times six");
  assert.equal(next.metrics?.path, "workflow", `not held: ${JSON.stringify(next.metrics)}`);
  assert.deepEqual((await w.audits()).filter((one) => one.run === "same-1"), [row], "the row as written, once");
});

// A run that asked to learn with agree_on (its launch's learning.settings), of an agent whose definition names none: its
// audit compares on the run's agree_on, at both ends. Its shadow (learning off, so its launch's audit carries the served
// run's settings, its process reading no other run's launch: runner/child-learning.ts) asks no grader, and the audit's
// verdict (runner/audit.ts agreeOnOfRun) reads the served run's launch, never the revision's whole answer.
test("(run learning) a run that asked with agree_on is audited on it: a served answer that differs from its shadow's only in its rationale is no disagreement, and the shadow asks no grader, though the revision names no agree_on", { timeout: 300_000 }, async (t) => {
  const settings = { audit_every: 1, hold_window: 1, hold_disagree: 1, agree_on: ["answer", "sure"] };
  const graded = [];
  // A grader asked (the whole answers compared) would call the rationale another decision.
  const w = await world(t, { learning: true, says: () => SHADOW_SAYS, grader: ({ body }) => (graded.push(JSON.stringify(body)), JSON.stringify({ same: false, differs_on: "the rationale" })), submit: () => ({ answer: 42, sure: true }) });
  const asked = async () => ({ learning: { ...startAt((await w.server.learning.seed("agent-1")).save.id), settings } });
  const served = await w.start("asked-1", "What is six times seven", await asked());
  assert.equal(served.metrics?.path, "workflow", JSON.stringify(served.metrics));
  await noteRunLearning(w.server, "agent-1", served.id, served.startedAt);
  const shadow = await w.shadowOf("asked-1");
  assert.ok(shadow, "drawn at the run's audit_every 1");
  assert.deepEqual(shadow.launch.audit?.settings?.agree_on, ["answer", "sure"], "the shadow's launch carries the served run's settings");
  assert.equal(graded.length, 0, `its shadow compared on the served run's agree_on, asking no grader: ${graded.join("\n")}`);
  const next = await w.start("asked-next", "What is seven times six", await asked());
  assert.equal(next.metrics?.path, "workflow", `not held: ${JSON.stringify(next.metrics)}`);
  assert.equal((await w.audits()).find((one) => one.run === "asked-1")?.agreed, true, "agreed on the run's agree_on");
});

// The hold of a run served on a revision the agent has moved past compares the asking run's start with the agent's
// current revision's save (runner/audit.ts auditLoopOfAgent), not with its served revision's: a revision saved after the
// asking run wins, and its hold is at the served revision's own numbers.
test("(run learning) a revision saved after the asking run wins for a run served on the revision before it: one disagreement holds nothing at that revision's numbers (3 of 10), never the asking run's (1 of 1)", { timeout: 300_000 }, async (t) => {
  const settings = { audit_every: 1, hold_window: 1, hold_disagree: 1 };
  const w = await world(t, { learning: true, submit: answers({ wrong: ["Question for moved-1"] }) });
  const asked = async () => ({ learning: { ...startAt((await w.server.learning.seed("agent-1")).save.id), settings } });
  const served = await w.start("moved-1", "Question for moved-1", await asked());
  assert.equal(served.metrics?.path, "workflow", JSON.stringify(served.metrics));
  assert.ok(await w.shadowOf("moved-1"), "drawn at the run's audit_every 1");
  // Saved after the asking run, current from here, at every default; the runs here stay on the revision before it.
  await w.server.agents.addRevision({ id: "rev-2", agentId: "agent-1", kind: "agentic", body: { instructions: "Answer.", tools: [], learning: true } });
  assert.ok((await w.server.agents.revision("rev-2")).createdAt > served.startedAt, "the revision was saved after the asking run");
  // Named at its start (its `at`), as its start names it, but written only now: the shadow's settle runs in the
  // background once the shadow ends (runner/audit.ts settleWhenShadowEnded), and one that read the name before rev-2 was
  // saved would hold at the asking run's 1 of 1 for good. Until now no run asked, so any settle took the revision's 3 of 10.
  await noteRunLearning(w.server, "agent-1", served.id, served.startedAt);
  const next = await w.start("moved-next", "Question next", await asked());
  assert.equal((await w.audits()).find((one) => one.run === "moved-1")?.agreed, false, "the disagreement is in the ledger");
  assert.equal(next.metrics?.path, "workflow", `not held on 1 of the revision's 10: ${JSON.stringify(next.metrics)}`);
  assert.equal((await promotionsOf(w.server.learning, "agent-1")).at(-1).decided, "promote");
});

// Review on #3182 (PRRT_kwDOUmdVMs65A5Eo): the check's side of the same rule. A revision read that fails when a new
// revision's check starts saves no bar (a bar with no agree_on would compare the whole answer for the check's life): the
// agent takes that run, and the next claim starts the check on the definition's agree_on.
test("(agree_on) a revision read that fails when a check starts saves no check: the agent takes the run, the next claim checks on agree_on", { timeout: 300_000 }, async (t) => {
  const w = await world(t, { prior: 3, learning: { compile_after: 3, agree_on: ["answer", "sure"] }, says: () => SHADOW_SAYS, submit: () => ({ answer: 42, sure: true }) });
  const revision = w.store.agents.revision.bind(w.store.agents);
  let failing = false;
  w.store.agents.revision = (id) => (failing && /loopOfRevision/.test(new Error().stack ?? "") ? Promise.reject(new Error("the store is busy")) : revision(id));
  await landRevision(w.server, answerFlow(REVISED), "prior-2");
  failing = true;
  const first = await w.start("run-a", "Question 50");
  assert.equal((await promotionsOf(w.server.learning, "agent-1")).find((one) => one.digest === DIGEST_2), undefined, "no check saved while the read fails");
  // promotionGate's catch: a promotion that could not be read leaves the run to its agent.
  assert.equal(first.metrics?.path, "agent", JSON.stringify(first.metrics));
  assert.ok(w.logs.some((line) => line.includes("could not be read") && line.includes("the store is busy")), w.logs.join("\n"));
  failing = false;
  await w.start("run-b", "Question 51");
  const checking = (await promotionsOf(w.server.learning, "agent-1")).find((one) => one.digest === DIGEST_2 && one.decided === "replaying");
  assert.deepEqual(checking?.check?.agree_on, ["answer", "sure"], JSON.stringify(checking));
  await w.replaysEnded(3);
});

// No agree_on and no fast model: the agent's own model compares the whole answers, whatever the output schema says (no
// field is picked from it: a schema's enum can be an echo of the owner's setting, not the decision). Its verdict stands:
// a rationale-only difference it reads as the same decision agrees and nothing holds; read as another decision, it holds.
test("(agree_on) with an output schema of enum and boolean fields, no agree_on and no fast model, the agent's own model compares the whole answers: its verdict on a rationale-only difference stands", { timeout: 300_000 }, async (t) => {
  const outputSchema = { type: "object", properties: { answer: { enum: [41, 42] }, sure: { type: "boolean" }, why: { type: "string" } } };
  for (const [same, path] of [[true, "workflow"], [false, "agent"]]) {
    const graded = [];
    const verdict = JSON.stringify({ same, differs_on: same ? null : "the rationale" });
    const w = await world(t, { learning: { audit_every: 1, hold_window: 1, hold_disagree: 1 }, outputSchema, says: () => SHADOW_SAYS, grader: ({ body }) => (graded.push(JSON.stringify(body)), verdict), submit: () => ({ answer: 42, sure: true }) });
    const served = await w.start(`same-${same}`, "What is six times seven");
    assert.equal(served.metrics?.path, "workflow", JSON.stringify(served.metrics));
    assert.equal(graded.length, 1, `same ${same}: one request to the agent's own model`);
    assert.ok(graded[0].includes("six times seven is forty-two"), `same ${same}: the whole answer is compared, its rationale too`);
    const next = await w.start(`same-${same}-next`, "What is seven times six");
    assert.equal(next.metrics?.path, path, `same ${same}: ${JSON.stringify(next.metrics)}`);
    assert.equal((await w.audits()).find((one) => one.run === `same-${same}`)?.agreed, same);
  }
});

// Review on #3061 r4 (PRRT_kwDOUmdVMs64SUUv): a shadow never waits on a person. Its agent only reads (web_fetch, a
// built-in the audit reads as a read: learn/audit.ts AUDIT_READ_TOOLS), and its owner set web_fetch to ask:
// the shadow's call is asked at the gate (never let through) and the shadow ends there at once, `parked`, the ask
// withdrawn in that end, so nothing waits on anyone, and the served run's all-in is known (its batch row closes).
test("(r5) an all-read agent whose owner set web_fetch to ask: the shadow ends parked at the ask, no approval pending anywhere, the served run's all-in known", { timeout: 300_000 }, async (t) => {
  const fetches = [];
  const w = await world(t, {
    learning: { audit_every: 1, hold_window: 1, hold_disagree: 1 },
    tools: ["web_fetch"],
    toolSettings: { web_fetch: { permission: "ask" } },
    // The agent's turn fetches a page first; the workflow's node only submits.
    call: (body) => (offers(body, "web_fetch") && !hasResult(body) && !anyCompileAsk(body) ? (fetches.push(1), { name: "web_fetch", input: { url: "http://audit.test/page" } }) : undefined),
  });
  const served = await w.start("asked-1", "What is six times seven");
  assert.deepEqual([served.state, served.metrics?.path], ["ended", "workflow"], JSON.stringify(served));
  const shadow = (await w.shadowOf("asked-1")).row;
  const { AUDIT_PARKED } = await import("../dist/runner/audit.js");
  assert.ok(fetches.length > 0, "the shadow called web_fetch");
  assert.deepEqual([shadow.state, shadow.summary], ["failed", `${AUDIT_PARKED}: it would wait on a person's approval of a tool call`], JSON.stringify(shadow));
  // Nothing waits on anyone: neither run reads input_required, and no approval is pending on either.
  for (const id of [shadow.id, "asked-1"]) {
    const view = await viewOverStore(w.server, id, { origin: "https://run.test", serverSecrets: () => [] });
    assert.deepEqual([view.status === "input_required", view.pending ?? null], [false, null], `${id}: ${JSON.stringify({ status: view.status, pending: view.pending })}`);
  }
  const rows = await runTimeline(w.server, shadow.id, BACKGROUND_CONTEXT, { settled: true });
  assert.ok(!rows.some((row) => /^Ran: web_fetch/.test(row.summary ?? "")), `the gate let nothing through: ${JSON.stringify(rows.map((row) => row.summary))}`);
  // The served run's all-in is known (the shadow's cost booked), so a batch's row on it closes (server.ts batch figures).
  assert.equal(typeof shadow.costUsd, "number", `the shadow's cost is booked: ${shadow.costUsd}`);
  const allIn = await runAllInOverStore(w.server, "asked-1");
  assert.equal(allIn.shadow_usd, shadow.costUsd, JSON.stringify(allIn));
  assert.equal(typeof allIn.all_in_usd, "number", JSON.stringify(allIn));
  // Settled at the next claim: `parked`, no verdict, never counted (hold_disagree 1 would hold on one disagreement).
  const next = await w.start("asked-next", "Question 99");
  const row = (await w.audits()).find((one) => one.run === "asked-1");
  assert.deepEqual([row?.agreed, row?.parked, row?.shadow_run], [null, true, shadow.id], JSON.stringify(row));
  assert.equal(next.metrics?.path, "workflow", `not held: ${JSON.stringify(next.metrics)}`);
});

// Review on #3061 r4 (PRRT_kwDOUmdVMs64SUU0): an audit compares the shadow with the served run's answer when the audit
// began (its started line's `turn`), read from the run by that row's id: a follow-up's answer since is never the one
// compared, for the verdict or the hold's disagreement.
const lastUserText = (body) => textOf((body?.messages ?? []).findLast((message) => message.role === "user"));
test("(r5) the workflow answers 41, the owner follows up and the run answers 42, the shadow answers 42: a disagreement on 41", { timeout: 300_000 }, async (t) => {
  const w = await world(t, { learning: { audit_every: 1, hold_window: 1, hold_disagree: 1 }, submit: (text) => (text.includes("Followed question") ? WRONG : { answer: 42, sure: true }) });
  const served = await w.start("follow-1", "Followed question");
  assert.equal(served.metrics?.path, "workflow", JSON.stringify(served.metrics));
  assert.equal((await w.shadowOf("follow-1")).row.state, "ended");
  const first = (await runTimeline(w.server, "follow-1", BACKGROUND_CONTEXT, { settled: true })).findLast((one) => one.kind === "final_answer");
  assert.deepEqual(JSON.parse(first.text), WRONG, `the workflow's answer: ${first.text}`);
  await w.server.runs.reopen("follow-1", { kind: "steer", body: { text: "Check that again." } });
  await w.ended("follow-1");
  const newest = (await runTimeline(w.server, "follow-1", BACKGROUND_CONTEXT, { settled: true })).findLast((one) => one.kind === "final_answer");
  assert.equal(newest.text, AGENT_SAYS, `the follow-up's answer is 42 now: ${newest.text}`);
  assert.notEqual(newest.id, first.id);
  const next = await w.start("follow-next", "Question 99");
  const row = (await w.audits()).find((one) => one.run === "follow-1");
  assert.deepEqual([row?.agreed, row?.turn], [false, first.id], `the audited answer is 41's: ${JSON.stringify(row)}`);
  assert.equal(next.metrics?.path, "agent", `held on the disagreement: ${JSON.stringify(next.metrics)}`);
  const held = (await promotionsOf(w.server.learning, "agent-1")).at(-1);
  assert.deepEqual([held.decided, held.audit.disagreements.length], ["hold", 1], JSON.stringify(held));
  assert.deepEqual(JSON.parse(held.audit.disagreements[0].draft), WRONG, "the hold's disagreement shows 41, the answer audited");
  assert.equal(held.audit.disagreements[0].agent, AGENT_SAYS);
});

test("(r5) a follow-up asks something else and the run answers it: no false disagreement, the audit agrees on the answer it began with", { timeout: 300_000 }, async (t) => {
  const OTHER = JSON.stringify({ answer: 7, sure: true });
  const w = await world(t, { learning: { audit_every: 1, hold_window: 1, hold_disagree: 1 }, says: (body) => (lastUserText(body).includes("Something else") ? OTHER : undefined) });
  const served = await w.start("other-1", "What is six times seven");
  assert.equal(served.metrics?.path, "workflow", JSON.stringify(served.metrics));
  assert.equal((await w.shadowOf("other-1")).row.state, "ended");
  const first = (await runTimeline(w.server, "other-1", BACKGROUND_CONTEXT, { settled: true })).findLast((one) => one.kind === "final_answer");
  await w.server.runs.reopen("other-1", { kind: "steer", body: { text: "Something else: what is one plus six?" } });
  await w.ended("other-1");
  const newest = (await runTimeline(w.server, "other-1", BACKGROUND_CONTEXT, { settled: true })).findLast((one) => one.kind === "final_answer");
  assert.equal(newest.text, OTHER, `the follow-up's own answer: ${newest.text}`);
  const next = await w.start("other-next", "Question 99");
  const row = (await w.audits()).find((one) => one.run === "other-1");
  assert.deepEqual([row?.agreed, row?.turn], [true, first.id], JSON.stringify(row));
  // The follow-up's words merged into corrections.md after the promotion: that holds the workflow (a correction-hold,
  // runner/promotion.ts holdCorrected), never the audit, whose row agreed.
  const held = (await promotionsOf(w.server.learning, "agent-1")).at(-1);
  assert.deepEqual([next.metrics?.path, held.decided, held.reason.startsWith(CORRECTED_HOLD), held.audit], ["agent", "hold", true, undefined], `${JSON.stringify(next.metrics)} ${JSON.stringify(held)}`);
});

// The room is what the served run's learning bound leaves (runner/learning-end.ts auditRoomOf): never nothing for a cap
// its job spent whole, or for a spend no one knows (learning-no-caps.test.mjs). Only learning's own bound, spent, skips.
test("(r4) a drawn run whose learning bound leaves under a run's smallest cap starts no shadow: its row says skipped \"learning_bound\", no verdict", async (t) => {
  const { startAudit } = await import("../dist/runner/audit.js");
  const learning = { audit_every: 1 };
  const serve = { name: "answer", digest: DIGEST };
  const launch = { input: { content: "Next?" }, title: "Next", place: { mode: "runner" }, caller: CALLER, maxCostUsd: 1, learning: startAt("0".repeat(40)) };
  const learned = memoryRecords();
  const endOf = async (runId, room) => {
    const { store, made, launches } = servedStore(3, learning, DIGEST);
    store.learning = learned;
    await startAudit({ store, agentId: "agent-1", revisionId: "rev-1", context: {}, shown: async () => ({ text: (text) => text }), log: () => {}, runId, launch, room: async () => room }, serve);
    return { made, launches };
  };
  const fits = await endOf("room-fits", 0.7);
  assert.deepEqual(fits.made, ["audit.room-fits"]);
  assert.equal(fits.launches.get("audit.room-fits").max_cost_usd, 0.7, "the room it was given, never the served launch's $1.00");
  for (const [runId, room] of [["room-short", 0.005], ["room-spent", 0]]) assert.deepEqual((await endOf(runId, room)).made, [], `${runId}: no shadow`);
  const rows = await readAudits(learned, "agent-1");
  assert.deepEqual(rows.map((row) => [row.run, row.shadow_run, row.agreed, row.skipped]), [["room-short", null, null, "learning_bound"], ["room-spent", null, null, "learning_bound"]], JSON.stringify(rows));
  // Its end again (a follow-up's): the row stands, no second row and no shadow.
  assert.deepEqual((await endOf("room-short", 0.5)).made, [], "once per run");
  assert.equal((await readAudits(learned, "agent-1")).filter((row) => row.run === "room-short").length, 1);
});

// Review on run tool denies: a run whose start denied tools is outside learning (runs-over-store.ts learningStartFor
// gives it no learning start), so it is never drawn for an audit: no shadow runs its caller's input with the tools that
// caller denied. Drawn at 1 in 1, the same launch with a learning start is audited.
test("a launch with its own denies has no learning start and is never drawn for an audit; with one it is", async () => {
  const { startAudit } = await import("../dist/runner/audit.js");
  const serve = { name: "answer", digest: DIGEST };
  const endOf = async (runId, extra) => {
    const { store, made } = servedStore(3, { audit_every: 1 }, DIGEST);
    const launch = { input: { content: "Next?" }, title: "Next", place: { mode: "runner" }, caller: CALLER, ...extra };
    await startAudit({ store, agentId: "agent-1", revisionId: "rev-1", context: {}, shown: async () => ({ text: (text) => text }), log: () => {}, runId, launch }, serve);
    return made;
  };
  assert.deepEqual(await endOf("denied", { toolSettings: { browser: { permission: "deny" } } }), [], "no shadow");
  assert.deepEqual(await endOf("open", { learning: startAt("0".repeat(40)) }), ["audit.open"], "a learning run is drawn");
});

// A served run's egress is its shadow's: "open" as it is, none as none, and one this server does not read (a later
// server's "open-v2", or a damaged "closed") carried as it was kept, never dropped to the list, which may reach more than
// it: the shadow's claim then refuses it as the served run's does (workspace-computer-deps.test.mjs).
test("a shadow keeps its served run's egress as kept: open, none, or one this server does not read, which it never drops", async () => {
  const { startAudit } = await import("../dist/runner/audit.js");
  const { launchBody } = await import("../dist/run-launch.js");
  const { egressUnread } = await import("../dist/run-egress.js");
  const serve = { name: "answer", digest: DIGEST };
  for (const egress of ["open-v2", "closed", "open", undefined]) {
    const { store, made, launches } = servedStore(3, { audit_every: 1 }, DIGEST);
    const kept = { ...launchBody({ input: { content: "Next?" }, title: "Next", place: { mode: "runner" }, caller: CALLER, learning: startAt("0".repeat(40)) }), ...(egress === undefined ? {} : { egress }) };
    const runId = `egress-${egress}`;
    await startAudit({ store, agentId: "agent-1", revisionId: "rev-1", context: {}, shown: async () => ({ text: (text) => text }), log: () => {}, runId, launch: readLaunchBody(kept) }, serve);
    assert.deepEqual(made, [`audit.${runId}`], String(egress));
    const shadow = launches.get(`audit.${runId}`);
    assert.equal(shadow.egress, egress, `${egress}: the shadow's launch keeps it as kept`);
    assert.equal(egressUnread(shadow), egress === "open-v2" || egress === "closed", `${egress}: the shadow's claim refuses it as the served run's does`);
  }
});

// The hosts a served run's browser is held to are its shadow's (src/listed-browser.ts): the shadow runs the same input.
test("a shadow's browser is held to its served run's list, and a run with none has a shadow with none", async () => {
  const { startAudit } = await import("../dist/runner/audit.js");
  const { launchBody } = await import("../dist/run-launch.js");
  for (const only of [["shop.example", "img.shop.example"], undefined]) {
    const { store, made, launches } = servedStore(3, { audit_every: 1 }, DIGEST);
    const launch = readLaunchBody(launchBody({ input: { content: "Next?" }, title: "Next", place: { mode: "runner" }, caller: CALLER, learning: startAt("0".repeat(40)), ...(only ? { browserOnly: only } : {}) }));
    const runId = only ? "listed" : "open";
    await startAudit({ store, agentId: "agent-1", revisionId: "rev-1", context: {}, shown: async () => ({ text: (text) => text }), log: () => {}, runId, launch }, { name: "answer", digest: DIGEST });
    assert.deepEqual(made, [`audit.${runId}`]);
    assert.deepEqual(launches.get(`audit.${runId}`).browser_only, only);
  }
});

// Review on #3746 (PRRT_kwDOUmdVMs68K74_): a started line whose digest a purge took since the draw is refused in the append's
// own transaction (appendLines' held). With no line, settleAudits would never settle a shadow, so none is made. A started
// line already there (a crash between the line and its shadow) still makes the shadow.
test("a drawn run whose workflow version a purge took after the draw starts no shadow and keeps no started line; a started line already there still makes its shadow", async (t) => {
  const { startAudit } = await import("../dist/runner/audit.js");
  const { addAuditLines, ledgerOf } = await import("../dist/learn/audit.js");
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "learn-audit-purged-"));
  const real = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(async () => { await real.close().catch(() => {}); rmSync(dir, { recursive: true, force: true }); });
  await landWorkflows(real, "agent-1", [{ name: "answer", description: "Answers a question", workflow: FIRST }]);
  const serve = { name: "answer", digest: DIGEST };
  const launch = { input: { content: "Next?" }, title: "Next", place: { mode: "runner" }, caller: CALLER, learning: startAt("0".repeat(40)) };
  const endOf = async (runId, room) => {
    const { store, made } = servedStore(3, { audit_every: 1 }, DIGEST);
    store.learning = real.learning;
    const logs = [];
    await startAudit({ store, agentId: "agent-1", revisionId: "rev-1", context: {}, shown: async () => ({ text: (text) => text }), log: (line) => logs.push(line), runId, launch, ...(room ? { room } : {}) }, serve);
    return { made, logs };
  };
  const started = async () => (await ledgerOf(real.learning, "agent-1")).filter((line) => line.source === "started").map((line) => line.run);
  // A crash after the started line was written, before its shadow: the end again finds the line and makes the shadow.
  await addAuditLines(real.learning, "agent-1", [{ source: "started", run: "crashed", shadow_run: "audit.crashed", workflow: "answer", digest: DIGEST, promoted_at: null, at: new Date().toISOString() }]);
  assert.deepEqual((await endOf("crashed")).made, ["audit.crashed"], "a started line already there: its shadow is made now");
  assert.deepEqual((await endOf("held")).made, ["audit.held"], "while a version holds the digest, a drawn run's line is kept and its shadow made");
  assert.deepEqual(await started(), ["crashed", "held"]);
  // The run that wrote the workflow's version is purged after the draw, before the line's append (the cap's room is read between).
  const purged = await endOf("after-purge", async () => {
    await real.learning.purgeRun("agent-1", "run-learned-1");
    return undefined;
  });
  assert.deepEqual(purged.made, [], `no shadow: no line would settle it: ${purged.logs.join(" | ")}`);
  assert.deepEqual(await started(), [], "no started line of the purged digest: the purge took the two before, and the drawn run's was never kept");
  assert.match(purged.logs.join("\n"), /purged since/, "it says why no shadow was made");
});

// Review on #3061 r4 (PRRT_kwDOUmdVMs64QkBr): A8's rule, null while unknown, never $0.
test("(r4) a served run's all-in is unknown while its shadow is queued or running, never $0; once the shadow ended it is served + shadow", async () => {
  const { figuresOf, record, shadowCostOf, spendByRun } = await import("../dist/learn/ledger.js");
  const { row } = record({ id: "served-1", agentId: "a", startedAt: 0, costUsd: 0.2, costAtMostUsd: null, metrics: { path: "workflow", workflow: "w", workflow_digest: "d".repeat(16) }, rounds: [] });
  const allInOf = (shadows, spend = []) => {
    const figures = figuresOf(row, { compile: 0, shadow: shadowCostOf("served-1", spendByRun(spend).audit, shadows), share: 0 });
    return { cost_usd: figures.usd, learning_usd: figures.series_learning_usd, total_usd: figures.series_total_usd, all_in_usd: figures.all_in_usd };
  };
  assert.deepEqual(allInOf(new Map([["served-1", "open"]])), { cost_usd: 0.2, learning_usd: null, total_usd: null, all_in_usd: null }, "queued or running: unknown, not the served part");
  // A shadow whose end named no audit is booked on the run its launch audits.
  const [ended] = record({ id: "audit.served-1", agentId: "a", startedAt: 1, costUsd: 0.25, costAtMostUsd: null, metrics: {}, rounds: [], auditOf: "served-1" }).spend;
  assert.deepEqual(allInOf(new Map([["served-1", "ended"]]), [ended]), { cost_usd: 0.2, learning_usd: 0.25, total_usd: 0.45, all_in_usd: 0.45 });
  assert.deepEqual(allInOf(new Map([["served-1", "ended"]]), [{ ...ended, usd: null }]), { cost_usd: 0.2, learning_usd: null, total_usd: null, all_in_usd: null }, "ended at an unknown cost: unknown");
  assert.deepEqual(allInOf(new Map()), { cost_usd: 0.2, learning_usd: 0, total_usd: 0.2, all_in_usd: 0.2 }, "never drawn: nothing beside it");
});

test('a moved project refuses an auxiliary audit before starting a shadow and preserves its learning configuration', async t => {
  const { startAudit } = await import('../dist/runner/audit.js');
  const learning = { audit_every: 1 }, f = servedStore(0, learning, DIGEST), logs = [];
  const launch = { input: { content: 'Work.' }, title: 'Work', place: { mode: 'runner' }, learning: startAt('0'.repeat(40)), sourceProject: { version: 1, sourceId: 'a'.repeat(64), baselineRevision: 'rev-1', digest: 'b'.repeat(64), receipt: 'c'.repeat(64) } };
  await startAudit({ store: f.store, agentId: 'agent-1', revisionId: 'rev-1', context: {}, shown: async () => ({ text: text => text }), log: line => logs.push(line), runId: 'source-run', launch }, { name: 'answer', digest: DIGEST });
  assert.deepEqual(f.made, []); assert.match(logs.join('\n'), /project placement/i);
  assert.deepEqual((await f.store.agents.revision('rev-1')).body.learning, learning);
});

// One ground truth for the check and the audit: a grade's expected answer where the owner gave one, else the agent's
// answer. The agent says 42 every time and its owner's grades say 43, so the check promotes the revision that says 43,
// while each shadow (the agent with learning off) still says 42. A served run the owner graded is judged against its
// grade, never against its shadow; an audit hold's recompile shows the known answer and asks for it.

const CORRECTED = { answer: 43, sure: true };
/** Grades run `runId` as PUT /runs/{id}/grade keeps it: the grade, then its audit row (runner/audit.ts gradeRow). */
const gradeIn = (w) => async (runId, correct, expected) => {
  const row = await w.server.runs.get(runId);
  const m = row.metrics ?? {};
  await putGrade(w.server.learning, "agent-1", { run: runId, correct, ...(expected ? { expected } : {}), source: "eval", at: new Date().toISOString(), path: m.path ?? "agent", ...(typeof m.workflow === "string" ? { workflow: m.workflow, digest: m.workflow_digest } : {}) });
  if (m.path !== "workflow") return;
  const deps = { store: w.server, agentId: "agent-1", revisionId: row.revisionId, context: BACKGROUND_CONTEXT, shown: async () => ({ text: (text) => text }), log: () => {} };
  await gradeRow(deps, row, correct, expected);
};

test("(known answer) the owner's grades correct the agent and the check promotes the draft that follows them; served runs the owner graded right are no disagreement though their shadows say the agent's old answer: no hold", { timeout: 600_000 }, async (t) => {
  const w = await world(t, { learning: { compile_after: 5, audit_every: 1, hold_window: 4, hold_disagree: 2 }, prior: 5, submit: (text) => (text.includes("exactly") ? CORRECTED : { answer: 42, sure: true }) });
  const grade = gradeIn(w);
  for (let i = 0; i < 5; i++) await grade(`prior-${i}`, false, { answer: 43 });
  // The revision that follows the corrections lands; its check runs on the 5 graded inputs and promotes it.
  await landRevision(w.server, answerFlow(REVISED), "prior-4");
  await w.start("check-1", "Question 50");
  await w.replaysEnded(5);
  const first = await w.start("served-1", "Question 51");
  assert.deepEqual([first.metrics?.path, first.metrics?.workflow_digest], ["workflow", DIGEST_2], JSON.stringify(first.metrics));
  const promoted = (await promotionsOf(w.server.learning, "agent-1")).findLast((one) => one.digest === DIGEST_2);
  assert.equal(promoted.decided, "promote", promoted.reason);
  assert.deepEqual([promoted.check.fields.answer.by.grade.n, promoted.check.fields.answer.workflow_right, promoted.check.agent_agreed], [5, 5, 0], "right against the grades, where the agent was wrong on each");
  // The owner grades the served answers right: a thumbs-up, and a grade whose expected answer is the served one.
  await grade("served-1", true);
  await w.start("served-2", "Question 52");
  await grade("served-2", true, { answer: 43 });
  const third = await w.start("served-3", "Question 53");
  // Each shadow's row is written once it ended (runner/audit.ts), served-3's with no later claim: the one ungraded
  // disagreement, under hold_disagree 2.
  await until(async () => (await w.audits()).some((one) => one.run === "served-3" && one.source === "shadow"), "served-3's audit row");
  const rows = (await w.audits()).filter((one) => one.digest === DIGEST_2);
  assert.deepEqual(rows.filter((one) => one.source === "shadow" && one.agreed === false).map((one) => one.run).sort(), ["served-1", "served-2", "served-3"], "the shadows still say the agent's old answer");
  assert.deepEqual(rows.filter((one) => one.source === "grade").map((one) => [one.run, one.agreed]), [["served-1", true], ["served-2", true]]);
  assert.equal((await promotionsOf(w.server.learning, "agent-1")).at(-1).decided, "promote", "not held: a graded run is judged against its grade");
  assert.deepEqual([third.metrics?.path, third.metrics?.workflow_digest], ["workflow", DIGEST_2], JSON.stringify(third.metrics));
});

test("(known answer) served runs graded wrong with the right answer given hold the workflow, and its recompile shows that known answer and asks for it, never the agent's answer back", { timeout: 600_000 }, async (t) => {
  const w = await world(t, { learning: { audit_every: 1, hold_window: 4, hold_disagree: 2 } });
  const grade = gradeIn(w);
  await w.start("served-1", "Question 61");
  await grade("served-1", false, { answer: 44 });
  await w.start("served-2", "Question 62");
  await grade("served-2", false, { answer: 44 });
  const held = await w.start("served-3", "Question 63");
  assert.equal(held.metrics?.path, "agent", JSON.stringify(held.metrics));
  assert.equal(w.asks.get("served-3").length, 1, "exactly one recompile");
  const [ask] = w.asks.get("served-3");
  assert.doesNotMatch(ask, /changed so it says what you said on these inputs/, "never asks for the agent's answer back");
  assert.match(ask, /changed so it says the known answer on these inputs/);
  assert.ok(fenceOf(ask).includes('The known answer (from a grade): {"answer":44}'), fenceOf(ask));
  const record = (await promotionsOf(w.server.learning, "agent-1")).at(-1);
  assert.deepEqual([record.decided, record.audit.disagreements.map((one) => [one.served, one.graded, one.expected])], ["hold", [["served-1", true, '{"answer":44}'], ["served-2", true, '{"answer":44}']]], JSON.stringify(record));
});

// The owner's verdict on a served answer stands: graded right, it agrees, however its expected answer words the rest.
// The served answer is {"answer":42,"reason":"calculated"} (with the `sure` the workflow's schema asks for), the grade's
// expected answer {"answer":42,"reason":"checked"}.
const WORDED = { answer: 42, sure: true, reason: "calculated" };
test("(known answer) a served answer graded right agrees, though its grade's expected answer words it otherwise: no hold", { timeout: 300_000 }, async (t) => {
  const w = await world(t, { learning: { audit_every: 1, hold_window: 2, hold_disagree: 1 }, submit: () => WORDED });
  const grade = gradeIn(w);
  await w.start("served-1", "Question 71");
  await grade("served-1", true, { answer: 42, reason: "checked" });
  const rows = (await w.audits()).filter((one) => one.source === "grade");
  assert.deepEqual(rows.map((one) => [one.run, one.agreed]), [["served-1", true]]);
  const next = await w.start("served-2", "Question 72");
  assert.equal(next.metrics?.path, "workflow", JSON.stringify(next.metrics));
});

// Graded wrong: on agree_on, only those fields judge the served answer, against the expected answer's values; on the
// whole answer, it disagrees.
test("(known answer) a served answer graded wrong: on agree_on, right on its fields agrees and wrong on one disagrees; on the whole answer it disagrees", { timeout: 300_000 }, async (t) => {
  const on = await world(t, { learning: { audit_every: 1, hold_window: 4, hold_disagree: 4, agree_on: ["answer"] }, submit: () => WORDED });
  const gradeOn = gradeIn(on);
  await on.start("served-1", "Question 81");
  await gradeOn("served-1", false, { answer: 42, reason: "checked" });
  await on.start("served-2", "Question 82");
  await gradeOn("served-2", false, { answer: 7 });
  assert.deepEqual((await on.audits()).filter((one) => one.source === "grade").map((one) => [one.run, one.agreed]), [["served-1", true], ["served-2", false]]);
  const whole = await world(t, { learning: { audit_every: 1, hold_window: 4, hold_disagree: 4 }, submit: () => WORDED });
  const gradeWhole = gradeIn(whole);
  await whole.start("served-1", "Question 91");
  await gradeWhole("served-1", false, { answer: 42, reason: "checked" });
  // Marked wrong though its expected answer is the served one: the owner said wrong, so it disagrees.
  await whole.start("served-2", "Question 92");
  await gradeWhole("served-2", false, { answer: 42 });
  assert.deepEqual((await whole.audits()).filter((one) => one.source === "grade").map((one) => [one.run, one.agreed]), [["served-1", false], ["served-2", false]]);
});
