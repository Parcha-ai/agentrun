// Learning belongs to the agent, not its harness (src/learn/SPEC.md "The rows"): an agent whose definition moves from
// one harness to another (PUT /agents/{id}/definition with a new `harness`, a new revision of the same agent) keeps
// what it learned. Over a server with one model on every harness, a loopback gateway (fixtures/faux-carry.mjs: pi on
// the gateway, claude-agent and codex on the faux harness, fixtures/faux-table.mjs, each session's proxy and every
// learned workflow's model node on the gateway), no key and no network:
// The agent makes the same call on each harness. A check takes only runs on its own harness.
// The correction, compile threshold and cost ledger belong to the agent across those moves.
import { compileTools } from "./fixtures/compile-action.mjs";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ANSWER, SEEN_ENV, gatewayAnswers, isJob, systemOfBody } from "./fixtures/faux-carry.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { CORRECTIONS_INTRO, ended, learner, learningAt, made, runnerKnowsLearn, sleep, started } from "./learn-support.mjs";
import { scratch, serve, withEnv } from "./support.mjs";

const CARRY = new URL("./fixtures/faux-carry.mjs", import.meta.url).pathname;
const ID = "carry";
const FIRST = "Convert every amount to euros before comparing.";
const SECOND = "Name the source of each figure.";

/** A server on the gateway and the faux harnesses, agent ID on `harness` with `learning`: its handle, what the jobs since
 *  the last look were given (`seen`), the agent moved to another harness (`move`) and a run it takes by hand (`byHand`). */
async function world(t, harness, learning) {
  const file = join(await scratch(t), "seen.jsonl");
  const gateway = await startFauxGateway(gatewayAnswers);
  t.after(() => gateway.close());
  withEnv(t, { [SEEN_ENV]: file, AGENT_MODEL_BASE_URL: gateway.url, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: ["not-a-secret", "gateway"].join("-"), AGENT_MODEL_PRICE: "1,2,0.5" }, ["AGENT_MODEL_STRONG", "ANTHROPIC_BASE_URL", "OPENROUTER_API_KEY"]);
  const server = await serve(t, { learning: "on", faux: undefined, harnessTable: fauxTable(CARRY) });
  await runnerKnowsLearn(server.store);
  const tools = await compileTools(t, server.api);
  // One model on every harness, the gateway's: only the harness changes.
  const definition = (on) => learner(ID, { harness: on, tools, model: "agent-model/gpt-test", learning }).definition;
  await made(server.api, { definition: definition(harness) });
  let read = 0;
  let asked = 0;
  /** What the jobs since the last call were given: each line a CLI harness noted, and each job's request pi sent the
   *  gateway, as its instructions and tools. */
  const seen = () => {
    let lines = [];
    try {
      lines = readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const fresh = lines.slice(read);
    read = lines.length;
    const sent = gateway.requests.slice(asked).filter(({ body }) => isJob(body)).map(({ body }) => ({ system: systemOfBody(body), tools: (body.tools ?? []).map((tool) => ({ name: tool.name ?? tool.function?.name ?? "", description: tool.description ?? tool.function?.description ?? "" })) }));
    asked = gateway.requests.length;
    return [...fresh, ...sent];
  };
  /** The agent moved to harness `on`: a new revision of the same agent, its definition otherwise the same. */
  const move = async (on) => {
    const { version: _version, ...edit } = definition(on);
    const put = await server.api("PUT", `/agents/${ID}/definition`, { definition: edit });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const read = await server.api("GET", `/agents/${ID}`);
    assert.equal(read.body.definition.harness, on, JSON.stringify(read.body.definition));
  };
  /** A run its agent takes from its first turn (`workflow_first: false`), and what its job was given (jobOf). */
  const byHand = async (content, what) => {
    seen();
    const view = await ran(server.api, content, { workflow_first: false });
    assert.deepEqual([view.path, view.first_choice], ["agent", "off"], what);
    return { view, job: jobOf(seen(), what) };
  };
  const checks = async () => (await server.api("GET", `/agents/${ID}/learning/promotions`)).body.promotions;
  const waiting = async (inputs = []) => {
    const own = async () => {
      const run = await ran(server.api, "Compare the two estimates.");
      assert.deepEqual([run.path, run.first_choice], ["agent", "not_promoted"], JSON.stringify(run).slice(0, 800));
      return run;
    };
    while (inputs.length < learning.compile_after) inputs.push(await own());
    const next = await own();
    const check = (await checks()).at(-1);
    assert.equal(check.decided, "replaying", JSON.stringify(check));
    assert.deepEqual([...check.inputs].sort(), inputs.map(run => run.run_id).sort());
    for (const id of check.runs) await until(async () => (await server.api("GET", `/runs/${id}`)).body.status, status => status === "completed", "the replay finishes");
    return [...inputs, next];
  };
  return { ...server, seen, move, byHand, checks, waiting, look: `${file}.look` };
}

/** A run of the agent followed until its learning ended: its view (with its receipt). `extra`: the start's own fields. */
async function ran(api, content, extra = {}) {
  const runId = await started(api, ID, content, extra);
  const { view } = await ended(api, runId);
  assert.equal(view.status, "completed", JSON.stringify(view).slice(0, 800));
  return view;
}

/** The owner's grade of run `runId` with words: a correction round, which appends them to corrections.md. */
async function corrected(api, runId, label) {
  const graded = await api("PUT", `/runs/${runId}/grade`, { correct: true, label });
  assert.deepEqual([graded.status, graded.body.feedback], [200, "correction"], JSON.stringify(graded.body));
  const { view } = await ended(api, runId);
  assert.equal(view.learning?.state, "merged", JSON.stringify(view.learning));
  return view;
}

/** `read()` polled until `done(value)`, which it answers; fails saying `what`. */
async function until(read, done, what, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    assert.ok(Date.now() < end, `${what}: ${JSON.stringify(value).slice(0, 1200)}`);
    await sleep(50);
  }
}

const serving = async (api) => (await api("GET", `/agents/${ID}/learning/promotions`)).body.serving.find((one) => one.workflow === "answer");
const audits = async (api) => (await api("GET", `/agents/${ID}/learning/audits`)).body.audits;

/** The job's own line among `lines` (one learning run's, never an audit's shadow, which learns nothing): the one whose
 *  instructions hold # Learned. */
function jobOf(lines, what) {
  const own = lines.filter((line) => /\n# Learned\n/.test(line.system));
  assert.equal(own.length, 1, `${what}: one job given its learning: ${JSON.stringify(lines.map((line) => line.system.slice(-300)))}`);
  return own[0];
}

/** The corrections a job was given under # Learned, as lines. */
const learnedOf = (system) => {
  const at = system.indexOf(`# Learned\n\n${CORRECTIONS_INTRO}\n\n`);
  if (at < 0) return [];
  return system.slice(at).split("\n").filter((line) => line.startsWith("- "));
};

/** The learned_workflow tool a job was offered, by any name a harness calls it (claude-agent's MCP alias among them). */
const learnedTool = (tools) => tools.find((tool) => tool.name === "learned_workflow" || tool.name.endsWith("__learned_workflow"));

test("an agent moved from claude-agent to codex to pi keeps its correction and its promoted workflow, every run counted as its own; a correction made on codex is followed on claude-agent", { timeout: 300_000 }, async (t) => {
  const { api, store, move, byHand, waiting, seen } = await world(t, "claude-agent", { compile_after: 2, audit_every: 1 });

  // On claude-agent: run 1 corrected, run 2 compiles and its end starts the check (on run 2 and run 1), which promotes
  // the workflow once its replays end: run 3 is served by it.
  const one = await ran(api, "Compare the two invoices.");
  assert.deepEqual(one.learning_receipt?.items, [{ kind: "compile", outcome: "not_due", reason: "runs", runs: 1, compile_after: 2 }, { kind: "runs_until", what: "compile", n: 1 }], JSON.stringify(one.learning_receipt));
  await corrected(api, one.run_id, FIRST);
  assert.equal((await learningAt(store, ID)).text("corrections.md"), `- ${FIRST}\n`);
  const two = await ran(api, "Compare the two quotes.");
  // The revision it kept: the workflow at its digest, its check started.
  assert.deepEqual(two.learning_receipt?.items.map(({ digest: _, ...item }) => item), [{ kind: "workflow_compiled", workflow: "answer", kept: true, check: "started" }, { kind: "compile", outcome: "kept", workflow: "answer" }], JSON.stringify(two.learning_receipt));
  assert.match(two.learning_receipt.items[1].digest, /^[0-9a-f]{16}$/);
  const [check] = (await api("GET", `/agents/${ID}/learning/promotions`)).body.promotions;
  assert.deepEqual([check.decided, [...check.inputs].sort()], ["replaying", [one.run_id, two.run_id].sort()], JSON.stringify(check));
  await until(async () => (await api("GET", `/agents/${ID}/learning/promotions`)).body.promotions.map((record) => record.decided), (decided) => decided.includes("promote"), "its check promotes it with no further run");
  const servedA = await ran(api, "Compare the two bills.");
  assert.deepEqual([servedA.path, servedA.first_choice, servedA.workflow?.name], ["workflow", "served", "answer"], JSON.stringify(servedA).slice(0, 800));
  const digest = servedA.workflow.digest;
  assert.equal((await serving(api)).digest, digest);

  // Each move needs a fresh check before the workflow serves or appears among the tools.
  await move("codex");
  const codexRuns = await waiting();
  const servedB = await ran(api, "Compare the two orders.");
  const { view: own, job: onCodex } = await byHand("Compare the two receipts.", "codex, by hand");
  assert.deepEqual(learnedOf(onCodex.system), [`- ${FIRST}`], onCodex.system.slice(-600));
  assert.match(learnedTool(onCodex.tools)?.description ?? "", /answer/, JSON.stringify(onCodex.tools.map(({ name }) => name)));
  assert.deepEqual([servedB.path, servedB.first_choice, servedB.workflow?.name, servedB.workflow?.digest], ["workflow", "served", "answer", digest], JSON.stringify(servedB).slice(0, 800));
  assert.equal(servedB.result.final_answer, ANSWER);

  // Moved to pi: the same.
  await move("pi");
  const piRuns = await waiting();
  const servedC = await ran(api, "Compare the two orders.");
  const { view: ownC, job: onPi } = await byHand("Compare the two statements.", "pi, by hand");
  assert.deepEqual(learnedOf(onPi.system), [`- ${FIRST}`], onPi.system.slice(-600));
  assert.match(learnedTool(onPi.tools)?.description ?? "", /answer/, JSON.stringify(onPi.tools.map(({ name }) => name)));
  assert.deepEqual([servedC.path, servedC.first_choice, servedC.workflow?.digest], ["workflow", "served", digest], JSON.stringify(servedC).slice(0, 800));

  // The shadow must never repeat the action.
  const served = [servedA, servedB, servedC].map((run) => run.run_id);
  for (const run of served) assert.equal((await api("GET", `/runs/audit.${run}`)).status, 404);
  assert.deepEqual(await audits(api), []);
  assert.equal((await serving(api)).audit.rows, 0);
  await move("codex");
  const { view: later } = await byHand("Compare the two tickets.", "codex, by hand again");
  const hands = [one, two, ...codexRuns, own, ...piRuns, ownC, later];
  const cost = (await api("GET", `/agents/${ID}/learning/cost`)).body;
  const byPath = (path) => cost.runs.filter((run) => run.path === path).map((run) => run.run_id);
  assert.deepEqual(byPath("workflow"), served);
  assert.deepEqual(byPath("agent"), hands.map((run) => run.run_id));
  const [line] = cost.workflows;
  assert.deepEqual([line.workflow, line.digest, line.state, line.served.runs, line.by_hand.runs], ["answer", digest, "serving", 3, hands.length], JSON.stringify(line));
  const byHandMean = cost.runs.filter((run) => run.path === "agent").reduce((sum, run) => sum + run.cost_usd, 0) / hands.length;
  assert.ok(Math.abs(line.by_hand.mean_usd - byHandMean) < 1e-6, `${line.by_hand.mean_usd} vs ${byHandMean}`);
  assert.deepEqual(cost.bill.revisions.map((one) => [one.digest, one.served, one.state]), [[digest, 3, "serving"]]);

  // The revision's compile and check are spread over the first compile_after runs it served, claude-agent's and
  // codex's alike.
  const [revision] = cost.bill.revisions;
  const figuresOf = (run) => cost.runs.find((one) => one.run_id === run.run_id);
  assert.ok(revision.spend_usd > 0 && Math.abs(revision.attributed_usd - revision.spend_usd) < 1e-9, JSON.stringify(revision));
  assert.deepEqual([servedA, servedB, servedC].map((run) => figuresOf(run).share_usd), [revision.spend_usd / 2, revision.spend_usd / 2, 0].map((usd) => Math.round(usd * 1e6) / 1e6));
  for (const run of [servedA, servedB, servedC]) {
    const { learning_receipt: receipt, learning_work: work } = (await api("GET", `/runs/${run.run_id}`)).body;
    const figures = figuresOf(run);
    assert.deepEqual([figures.audited, figures.shadow_usd], [false, 0], JSON.stringify(figures));
    // Its compile was not due: the agent has its workflow (unsaid in the text).
    const [compile, first, third] = receipt.items;
    assert.deepEqual(compile, { kind: "compile", outcome: "not_due", reason: "has_workflow" }, JSON.stringify(receipt));
    assert.deepEqual(first, { kind: "workflow_served", workflow: "answer", served_usd: figures.cost_usd, by_hand_usd: line.by_hand.mean_usd }, JSON.stringify(receipt));
    assert.equal(work?.shadow, undefined);
    assert.equal(receipt.items.length, figures.share_usd ? 3 : 2, JSON.stringify(receipt));
    assert.match(receipt.text, /^Served by my workflow `answer`: .* by hand\./);
    if (figures.share_usd) {
      assert.equal(third.kind, "learning_cost_usd");
      assert.ok(Math.abs(third.usd - (figures.learning_usd + figures.share_usd)) < 1e-9, JSON.stringify(receipt));
      assert.match(receipt.text, /Learning cost /);
    }
  }

  // Only the latest promotion can be held by a correction.
  await corrected(api, later.run_id, SECOND);
  assert.equal((await learningAt(store, ID)).text("corrections.md"), `- ${FIRST}\n- ${SECOND}\n`);
  await move("pi");
  const held = await ran(api, "Compare the two leases.");
  assert.deepEqual([held.path, held.first_choice], ["agent", "not_promoted"], JSON.stringify(held).slice(0, 800));
  assert.deepEqual(held.learning_receipt.items.find((item) => item.kind === "workflow_held"), { kind: "workflow_held", workflow: "answer", reason: "correction", recompiling: true }, JSON.stringify(held.learning_receipt));
  await move("claude-agent");
  const { job: onClaude } = await byHand("Compare the two fares.", "claude-agent, after codex's correction");
  assert.deepEqual(learnedOf(onClaude.system), [`- ${FIRST}`, `- ${SECOND}`], onClaude.system.slice(-600));
  const back = await ran(api, "Compare the two leases.");
  assert.deepEqual([back.path, back.first_choice, back.workflow], ["agent", "not_promoted", null]);
  const returned = jobOf(seen(), "claude-agent on return");
  assert.deepEqual(learnedOf(returned.system), [`- ${FIRST}`, `- ${SECOND}`]);
  assert.equal(learnedTool(returned.tools), undefined);
});

test("compile_after counts across a move: two runs on claude-agent and one on codex compile on codex, and each check waits for its harness’s own runs before serving", { timeout: 300_000 }, async (t) => {
  const { api, move, checks, waiting } = await world(t, "claude-agent", { compile_after: 3 });
  const one = await ran(api, "Compare the two invoices.");
  assert.equal(one.learning_receipt.text, "2 more runs until I write my workflow.");
  const two = await ran(api, "Compare the two quotes.");
  assert.equal(two.learning_receipt.text, "1 more run until I write my workflow.");
  await move("codex");
  const three = await ran(api, "Compare the two bills.");
  assert.deepEqual(three.learning_receipt.items.map(({ digest: _, ...item }) => item), [{ kind: "workflow_compiled", workflow: "answer", kept: true }, { kind: "compile", outcome: "kept", workflow: "answer" }], JSON.stringify(three.learning_receipt));
  const loop = (await api("GET", `/agents/${ID}/learning/loop`)).body;
  assert.deepEqual([loop.completed_runs, loop.compiles.map((one) => one.run_id)], [3, [three.run_id]], JSON.stringify(loop));
  const needed = async () => (await api("GET", `/agents/${ID}/learning`)).body.workflows[0].needs_runs;
  assert.deepEqual(await checks(), []);
  assert.equal(await needed(), 2);
  const four = await ran(api, "Compare the two tickets.");
  assert.equal(await needed(), 1);
  const codex = await waiting([three, four]);
  assert.equal(await needed(), undefined);
  const served = async inputs => {
    const run = await ran(api, "Compare the two orders.");
    assert.deepEqual([run.path, run.first_choice, run.workflow?.name], ["workflow", "served", "answer"], JSON.stringify(run).slice(0, 800));
    const promoted = (await checks()).at(-1);
    assert.deepEqual([promoted.decided, promoted.check.n, promoted.check.agreed, [...promoted.check.of].sort()], ["promote", 3, 3, inputs.slice(0, 3).map(run => run.run_id).sort()], JSON.stringify(promoted));
  };
  await served(codex);
  await move("pi");
  await served(await waiting());
});

for (const harness of ["claude-agent", "codex"]) {
  test(`A draft is asked for only where its check can pass (${harness}).`, async t => {
    const { api, checks, look } = await world(t, harness, { serve_after: 2 });
    writeFileSync(look, "");
    for (let n = 1; n <= 4; n++) {
      const run = await ran(api, "Compare the two estimates.");
      const compile = (await api("GET", `/runs/${run.run_id}/learning`)).body.compile;
      assert.deepEqual([compile.outcome, compile.reason], ["not_due", n === 1 ? "runs" : "no_action"]);
      assert.deepEqual([run.cost.compile_usd, run.cost.check_usd], [0, 0]);
      assert.deepEqual(await checks(), []);
    }
    unlinkSync(look);
    const next = await ran(api, "Compare the two estimates.");
    assert.equal((await api("GET", `/runs/${next.run_id}/learning`)).body.compile.outcome, "kept");
  });
}
