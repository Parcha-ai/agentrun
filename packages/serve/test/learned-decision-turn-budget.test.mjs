// A run held to a turn budget never spends on a learned workflow's decision whose model has no price. The start's check
// refuses a workflow it lays with one, but a workflow can reach the run's learned_workflow tool other ways: a newer save
// read at the run's first claim (runner/learning-reseed.ts), or a champion served from an older save
// (runner/learning-seed.ts workflowsAt). So the decision is refused where it would spend (runner/workflow-spec.ts
// decisionJudging): it fails unsent before anything is held or asked, and the run stops for good in words that name the
// workflow and the model. A model priced at $0 runs; a run with no turn budget is unchanged; a catalog that can't be read
// fails the decision unsent, as on a capped run.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";

const { learnedWorkflowHostTool, hostToolCtxOf } = await import("../dist/runner/adapter-run-spec.js");
const { reseededLaunchOf } = await import("../dist/runner/learning-reseed.js");
const { layLearningSeed, workflowsAt } = await import("../dist/runner/learning-seed.js");
const { launchBody, readLaunchBody } = await import("../dist/run-launch.js");
const { CLAIM_GONE } = await import("../dist/runner/dispatch.js");

const CATALOG = new URL("./fixtures/faux-openrouter-catalog.mjs", import.meta.url).pathname;
/** The claim's environment: an OpenRouter key, answered by the faux catalog and Decisions API above. */
const ENV = { OPENROUTER_API_KEY: "not-a-secret", AGENTRUN_SERVE_FAUX: "1", AGENTRUN_SERVE_FAUX_OPENROUTER: CATALOG };
const PROTECTED = { hostScope: { source: "example", kind: "session", id: "one", version: "1" }, initialTurnId: "turn-1", turnRates: { "*": 1 }, features: { live_usage_v1: true, turn_budget_v1: true } };
const SHOWN = async () => ({ text: (s) => s, name: (s) => s, holds: () => false });
const ALLOW_ALL = { policy: () => "allow", denyFrom: () => "default", refresh: async () => {} };
const UNPRICED = /^spend_cap_reached: Not sent: the workflow coi-check asks the decision model unpriced\/two at its node coi, which has no price here, so this run's turn budget cannot be kept on it/;

const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const scratchDir = () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "learned-decision-turn-"));
  dirs.push(dir);
  return dir;
};

/** A learned workflow `name` of one judge node asking OpenRouter's `model`: is the document a certificate of incorporation? */
const flowOf = (name, model) => JSON.stringify({
  v: 2, name,
  schemas: {
    In: { type: "object", required: ["doc"], properties: { doc: { type: "string" } } },
    Coi: { type: "object", additionalProperties: false, required: ["is_coi"], properties: { is_coi: { type: "boolean", description: "Is the document a certificate of incorporation?" } } },
  },
  input: { schemaId: "In" }, output: { schemaId: "Coi", path: "coi" },
  root: { node: "chain", steps: [{ node: "judge", label: "coi", provider: "openrouter", model, state: { doc: "{doc}" }, out: "Coi", as: "coi" }] },
});
const README = (name) => `---\nname: ${name}\ndescription: Says whether a document is a certificate of incorporation.\n---\n\nUse it for a document.\n`;
/** The agent's learning as save `id` (version `version`) left it: one active workflow `name` whose judge asks `model`. */
const learningAt = (id, version, name, model) => ({
  save: { id, version, at: version * 1_000 },
  items: [{ kind: "workflow", name, version, body: JSON.stringify({ [`workflows/${name}/README.md`]: README(name), [`workflows/${name}/workflow.json`]: flowOf(name, model) }), byRun: "run-1", writers: null, change: version === 1 ? "added" : "changed", person: false, pos: 0, at: version * 1_000 }],
  history: [{ kind: "workflow", name, version, byRun: "run-1", writers: null, change: version === 1 ? "added" : "changed", person: false, pos: 0, at: version * 1_000 }],
});

/** The run's decisions on its one cap as the adapter loop hands them (RunLedger.decisions), recording each admission. */
function booking() {
  const admitted = [];
  const settled = [];
  return {
    admitted, settled,
    async admit(request) { admitted.push(request); return { holdUsd: 0.001 }; },
    async settle(id, how) { settled.push([id, how]); return how.usd ?? null; },
    spentUsd: () => 0, heldUsd: () => 0,
  };
}

/** A fake run whose one ledger books decisions on `book` and records each pause in `paused`. */
function runOn(book, paused) {
  const portModels = { getModel: () => undefined, getModels: () => [], completeSimple: async () => ({}), streamSimple: () => ({}) };
  return {
    harness: { commit: async () => {}, snapshot: async () => undefined, conversation: async () => undefined, waitForTask: async () => undefined },
    registry: {}, setModels: () => {},
    ledger: { models: async () => portModels, decisions: book, pause: async (refusal) => void paused.push(refusal) },
  };
}

/** `workflows` run on the learned_workflow tool of a run launched with `features`: what the call answered, what was
 *  admitted on the run's decisions, the run's pauses, and how many decisions reached OpenRouter. */
async function runWorkflow(workflows, features, name = "coi-check") {
  globalThis.__fauxDecisionsSent = 0;
  const work = scratchDir();
  const book = booking();
  const paused = [];
  const run = runOn(book, paused);
  const tool = await learnedWorkflowHostTool({ run, kind: "agentic", granted: ["read"], plane: undefined, env: ENV, work, workflows, permissions: ALLOW_ALL, ctx: hostToolCtxOf(run, ctx, new Map(), work), ...(features ? { features } : {}) });
  assert.ok(tool, "the run has learned_workflow");
  const answer = await tool.call({ name, input: { doc: "Certificate of Incorporation of Example, Inc." } }, { callId: "call-1", signal: new AbortController().signal, attempt: 0 });
  const text = typeof answer?.text === "string" ? answer.text : JSON.stringify(answer);
  return { text, isError: answer?.isError === true || /isError/.test(text), admitted: book.admitted, paused, sent: globalThis.__fauxDecisionsSent };
}

/** Its decision refused where it would spend: never held, never asked, and the run stopped for good in words that name
 *  the workflow and the model. */
function refusedUnpriced(out, what) {
  assert.equal(out.sent, 0, `${what}: no decision reached OpenRouter`);
  assert.deepEqual(out.admitted, [], `${what}: nothing held on the run's decisions`);
  assert.equal(out.paused.length, 1, `${what}: the run stops on the refusal: ${JSON.stringify(out.paused)}`);
  assert.equal(out.paused[0].forGood, true, `${what}: for good`);
  assert.equal(out.paused[0].code, "spend_cap_reached");
  assert.match(out.paused[0].refuse, UNPRICED, what);
  assert.match(out.text, /coi-check/, `${what}: the call answers why: ${out.text}`);
}

for (const shape of ["no cap", "capped"]) {
  test(`held to a turn budget (${shape}), a workflow laid by a newer save read at the first claim, asking a model with no price, fails its decision unsent and stops the run`, async () => {
    const data = scratchDir();
    // Started from save-1, which laid nothing; a round it named ended since, and save-2 holds coi-check.
    const launch = { input: {}, title: "t", place: { mode: "runner" }, ...PROTECTED, ...(shape === "capped" ? { maxCostUsd: 5 } : {}), learning: { seed: "save-1", section: "", after: ["run-1"] } };
    const written = [];
    const stored = { runId: "run-2", body: launchBody(launch), sealed: null, census: null, createdAt: 0 };
    const store = {
      runs: {
        launch: async () => (written.length ? { ...stored, body: { ...stored.body, learning: written.at(-1) } } : stored),
        get: async (id) => (id === "run-2" ? { id, agentId: "agent-1", state: "running", epoch: 1 } : undefined),
        reseedLearning: async (_runId, learning) => (written.push(learning), true),
      },
      readJournal: () => ({ scanConversations: async () => ({ items: [] }) }),
      commands: async () => [],
      learning: {
        seed: async () => learningAt("save-2", 2, "coi-check", "unpriced/two"),
        proposal: async () => undefined,
        itemsAt: async (_agent, id) => (id === "save-2" ? learningAt("save-2", 2, "coi-check", "unpriced/two") : undefined),
      },
    };
    const got = await reseededLaunchOf({ store, data, shown: SHOWN, log: () => {}, waitMs: 0 })("run-2", 1);
    assert.notEqual(got, CLAIM_GONE);
    const reseeded = readLaunchBody(got.body);
    assert.equal(reseeded.learning?.seed, "save-2", "the claim read the newer save");
    // What the claim then lays on the run's tool (runner/learning-seed.ts layLearningSeed), on the launch's features.
    const laid = await layLearningSeed({ seed: reseeded.learning.seed, store, agentId: "agent-1", shown: SHOWN, log: () => {} });
    assert.deepEqual(laid.workflows.map(({ name }) => name), ["coi-check"], "laid: coi-check");
    refusedUnpriced(await runWorkflow(laid.workflows, reseeded.features), `reseeded, ${shape}`);
  });
}

test("held to a turn budget with no cap, a champion served from an older save, asking a model with no price, fails its decision unsent and stops the run", async () => {
  // The champion is coi-check as save-1 holds it (asking unpriced/two); save-2 revised it to a priced model. A run the
  // champion serves runs it as that older save holds it (runner/learning-seed.ts workflowsAt).
  const store = { learning: { itemsAt: async (_agent, id) => (id === "save-1" ? learningAt("save-1", 1, "coi-check", "unpriced/two") : id === "save-2" ? learningAt("save-2", 2, "coi-check", "priced/one") : undefined) } };
  const champion = await workflowsAt({ store, agentId: "agent-1", shown: SHOWN }, "save-1");
  assert.match(champion[0]?.workflow ?? "", /unpriced\/two/, "the champion's text, from the older save");
  refusedUnpriced(await runWorkflow(champion, PROTECTED.features), "champion");
});

for (const [model, what] of [["priced/one", "a priced model"], ["free/zero", "a model priced at $0"]]) {
  test(`held to a turn budget, ${what} runs as before: held on the run's decisions, asked, and settled`, async () => {
    const out = await runWorkflow([{ name: "coi-check", description: "", workflow: flowOf("coi-check", model) }], PROTECTED.features);
    assert.equal(out.isError, false, out.text);
    assert.equal(out.admitted.length, 1, "held on the run's decisions");
    assert.equal(out.sent, 1, "asked of OpenRouter");
    assert.deepEqual(out.paused, [], "no stop");
  });
}

test("with no turn budget, a decision asking a model with no price goes to the run's decisions as before", async () => {
  const out = await runWorkflow([{ name: "coi-check", description: "", workflow: flowOf("coi-check", "unpriced/two") }], undefined);
  assert.equal(out.admitted.length, 1, "handed to the run's decisions, which judge it as they always have");
  assert.equal(out.admitted[0].model.price, null, "priced as having no price");
  assert.equal(out.sent, 1, "admitted, so asked");
  assert.deepEqual(out.paused, []);
});

test("held to a turn budget, a decision whose model's price can't be read from the catalog fails unsent, as on a capped run, and nothing is held", async (t) => {
  globalThis.__fauxCatalogDown = true;
  t.after(() => { globalThis.__fauxCatalogDown = false; });
  const out = await runWorkflow([{ name: "coi-check", description: "", workflow: flowOf("coi-check", "priced/one") }], PROTECTED.features);
  assert.equal(out.sent, 0, "never asked");
  assert.deepEqual(out.admitted, [], "nothing held");
  assert.deepEqual(out.paused, [], "no stop for good: the catalog is read again next time");
  assert.match(out.text, /price could not be read from the catalog/, out.text);
});

test("held to a turn budget, a refused decision's stop that can't be kept fails the call rather than answering as if the run were stopped", async () => {
  // The run's pause writes its stop to the run's journal; a write that fails must not leave the call answering as though
  // the run had stopped, which a later claim could reuse past a stop it never finds.
  globalThis.__fauxDecisionsSent = 0;
  const work = scratchDir();
  const book = booking();
  const run = runOn(book, []);
  run.ledger.pause = async () => { throw new Error("the run's journal refused the write"); };
  const tool = await learnedWorkflowHostTool({ run, kind: "agentic", granted: ["read"], plane: undefined, env: ENV, work, workflows: [{ name: "coi-check", description: "", workflow: flowOf("coi-check", "unpriced/two") }], permissions: ALLOW_ALL, ctx: hostToolCtxOf(run, ctx, new Map(), work), features: PROTECTED.features });
  const answer = await tool.call({ name: "coi-check", input: { doc: "Certificate of Incorporation of Example, Inc." } }, { callId: "call-1", signal: new AbortController().signal, attempt: 0 }).then((value) => ({ value }), (error) => ({ error }));
  const said = answer.error?.message ?? (typeof answer.value?.text === "string" ? answer.value.text : JSON.stringify(answer.value));
  assert.match(said, /journal refused the write/, `the call fails on the stop that wasn't kept: ${said}`);
  assert.equal(globalThis.__fauxDecisionsSent, 0, "and the decision was never sent");
  assert.deepEqual(book.admitted, []);
});
