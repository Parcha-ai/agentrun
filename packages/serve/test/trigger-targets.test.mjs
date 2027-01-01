// The trigger target policy (trigger-targets.ts) over a real one store (A): what a trigger may start or message, and the
// words each refusal answers with, rewritten over the run write half and the run readers. The run view (a run's moment, its
// status) and the agent reads are passed in; these tests build them directly, as the switch wires the real ones.
import assert from "node:assert/strict";
import { getTestContext, test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const { ConversationMoved } = await import("../dist/store/index.js");
const { triggerTargets, previousCarriedWords, previousResultTooLarge, RECIPE_MESSAGE_PERSON_ONLY } = await import("../dist/trigger-targets.js");
const { readLaunchBody } = await import("../dist/run-launch.js");
const { ApiError } = await import("../dist/errors.js");
const handedValues = await import("../dist/handed-values.js");
const { runnersRefused } = await import("../dist/runner/presence.js");
const { carriesPrevious } = await import("../dist/trigger-adapter.js");
const { TRIGGER_ADAPTERS } = await import("../dist/trigger-adapters.js");

async function freshStore() {
  const { store } = await storeOn(getTestContext(), { clock: { get now() { return Date.now(); } } });
  await store.agents.create({ id: "a1", name: "Agent one" }, { id: "r1", kind: "agentic", body: { instructions: "Answer." } });
  return store;
}

const revisionOf = (over = {}) => ({ id: "r1", agentId: "a1", kind: "agentic", body: { instructions: "Answer.", tools: [], skills: {}, ...over }, createdAt: 0 });
const entryOf = (over = {}) => ({ agent: { id: "a1", name: "Agent one", description: null, currentRevision: "r1", createdAt: 0, archivedAt: null }, revision: revisionOf(), version: 1, revisions: 1, sizes: new Map(), ...over });

const startDeps = (over = {}) => ({
  runBodyIssues: () => [],
  pinnedOf: async () => ({ revision: revisionOf(), version: 1 }),
  inputIssuesOf: async () => [],
  explainRun: async (issues) => issues,
  told: (error) => error,
  runnable: async () => {},
  readyFiles: async () => [],
  fallbackPlace: () => ({ mode: "runner" }),
  workflowTitle: (name) => `Workflow of ${name}`,
  serverSecrets: () => [],
  toolSettings: () => ({}),
  planeEnv: () => ({}),
  modelOf: () => ({ provider: "anthropic", modelId: "claude" }),
  ...over,
});

const moment = (over = {}) => ({
  id: "run-1", agentId: "a1", kind: "agentic", cancelled: false, terminal: false, working: true,
  awaitingAnswer: false, steers: true, live: true, paused: false, waitsOnPerson: false, maxCostUsd: 5, ...over,
});

const deps = (over = {}) => {
  const { start: startOver, ...rest } = over;
  return {
    start: startDeps(startOver),
    getAgent: async () => entryOf(),
    needAgent: async () => entryOf(),
    momentOf: async () => moment(),
    // The server's delete turn: here the write alone.
    runWrite: (_agentId, _runId, work) => work(),
    cutHeld: async (_runId, text) => text,
    runStatus: async () => "working",
    ...rest,
  };
};

const from = { kind: "trigger", trigger_id: "t1", source: "schedule", owner: true };
/** A message_run trigger t1 to run-1, holding firings `keys` due: what a trigger's message is queued under. */
async function dueFirings(store, keys = ["f1"]) {
  await store.triggers.create({ id: "t1", agentId: "a1", name: "poke", enabled: true, source: { kind: "schedule" }, target: { kind: "message_run", run_id: "run-1", input: { content: "hi" } }, nextAt: null, catchupWindowS: 3600 });
  await store.triggers.record("t1", keys.map((key) => ({ key, by: "schedule", nominalAt: 0, status: "due" })));
}
const BOUND = { max: 1, reason: "A message from this trigger is already waiting." };

// ---- targetIssues ---------------------------------------------------------------------------------------------------

test("a message_run target with a cap is allowed", async () => {
  const store = await freshStore();
  const t = triggerTargets(store, deps());
  assert.deepEqual(await t.targetIssues({ kind: "message_run", run_id: "run-1", input: { content: "hi" } }), []);
});

test("a message_run target to an unknown run is not_found", async () => {
  const store = await freshStore();
  const t = triggerTargets(store, deps({ momentOf: async () => undefined }));
  const issues = await t.targetIssues({ kind: "message_run", run_id: "run-x", input: { content: "hi" } });
  assert.equal(issues[0].reason, "not_found");
});

test("a message_run target to a run with no cap is refused with the cap words", async () => {
  const store = await freshStore();
  const t = triggerTargets(store, deps({ momentOf: async () => moment({ maxCostUsd: undefined }) }));
  const issues = await t.targetIssues({ kind: "message_run", run_id: "run-1", input: { content: "hi" } });
  assert.equal(issues[0].reason, "not_allowed");
  assert.match(issues[0].message, /only messages a run with one/);
});

test("a message_run target to a workflow run is not_allowed", async () => {
  const store = await freshStore();
  const t = triggerTargets(store, deps({ momentOf: async () => moment({ kind: "workflow" }) }));
  const issues = await t.targetIssues({ kind: "message_run", run_id: "run-1", input: { content: "hi" } });
  assert.match(issues[0].message, /A workflow run takes no messages here\./);
});

test("a message_run target to a run on a plan-billed harness recipe is not_allowed: its turn would run on its owner's own sign-in; a run on any other harness is allowed", async () => {
  const store = await freshStore();
  const planRecipe = (harness) => harness === "model-agent";
  const refused = triggerTargets(store, deps({ momentOf: async () => moment({ harness: "model-agent" }), planRecipe }));
  const issues = await refused.targetIssues({ kind: "message_run", run_id: "run-1", input: { content: "hi" } });
  assert.deepEqual(issues, [{ field: "target.run_id", reason: "not_allowed", message: RECIPE_MESSAGE_PERSON_ONLY }]);
  assert.match(RECIPE_MESSAGE_PERSON_ONLY, /owner's own sign-in only for what a person starts.*not every one is saved\. Save them in Settings → Harness keys/);
  // Before the cap words: an uncapped run on one is refused for the sign-in, the rule a cap does not change.
  const uncapped = triggerTargets(store, deps({ momentOf: async () => moment({ harness: "model-agent", maxCostUsd: undefined }), planRecipe }));
  assert.equal((await uncapped.targetIssues({ kind: "message_run", run_id: "run-1", input: { content: "hi" } }))[0].message, RECIPE_MESSAGE_PERSON_ONLY);
  const allowed = triggerTargets(store, deps({ momentOf: async () => moment({ harness: "pi" }), planRecipe }));
  assert.deepEqual(await allowed.targetIssues({ kind: "message_run", run_id: "run-1", input: { content: "hi" } }), []);
});

test("a start_run target for an unknown agent is not_found", async () => {
  const store = await freshStore();
  const t = triggerTargets(store, deps({ getAgent: async () => undefined }));
  const issues = await t.targetIssues({ kind: "start_run", agent_id: "aX", input: { content: "hi" }, max_cost_usd: 1 });
  assert.equal(issues[0].reason, "not_found");
});

test("a start_run target for an agent with no current revision is invalid", async () => {
  const store = await freshStore();
  const t = triggerTargets(store, deps({ getAgent: async () => entryOf({ revision: null }) }));
  const issues = await t.targetIssues({ kind: "start_run", agent_id: "a1", input: { content: "hi" }, max_cost_usd: 1 });
  assert.match(issues[0].message, /has no current revision/);
});

test("a start_run target with no cap and no agent default is allowed: its runs start with no cap, as a run started directly does", async () => {
  const store = await freshStore();
  const t = triggerTargets(store, deps());
  assert.deepEqual(await t.targetIssues({ kind: "start_run", agent_id: "a1", input: { content: "hi" } }), []);
});

test("start with no cap on the target and no agent default starts a run with no cap", async () => {
  const store = await freshStore();
  const t = triggerTargets(store, deps());
  const { run_id } = await t.start({ kind: "start_run", agent_id: "a1", input: { content: "Go." } }, { content: "Go." }, { id: "t1", firing_key: "f-uncapped" }, from, undefined, false);
  assert.equal((await store.runs.get(run_id)).state, "queued");
  assert.equal(readLaunchBody((await store.runs.launch(run_id)).body).maxCostUsd, undefined);
});

test("a workspace and a fetch group of the same name count as one account for a hosted worker", async () => {
  const store = await freshStore();
  const name = "account:one";
  await store.runs.create({ id: "lead", agentId: "a1", revisionId: "r1", workspace: name },
    { body: { input: {}, title: "Lead", place: { mode: "runner" }, browser_sends: { per_day: 7 } } });
  const target = { kind: "start_run", agent_id: "a1", input: { content: "Go." }, team: { lead: "lead", name: "worker", revision_id: "r1" } };
  await store.triggers.create({ id: "t1", agentId: "a1", name: "worker", enabled: true, source: { kind: "schedule" }, target, nextAt: null, catchupWindowS: 3600 });
  await store.triggers.record("t1", [{ key: "f1", by: "schedule", nominalAt: Date.now(), status: "due" }]);
  const { run_id } = await triggerTargets(store, deps()).start(target, target.input, { id: "t1", firing_key: "f1" }, from, undefined, false,
    { body: {}, admittedAt: Date.now(), fetchGroup: name, browserSends: { per_day: 7 } });
  assert.deepEqual(await store.runs.fetchScope("lead"), { name, by: "workspace" });
  assert.deepEqual(await store.runs.fetchScope(run_id), { name, by: "group" });
  assert.deepEqual(readLaunchBody((await store.runs.launch(run_id)).body).browserSends, { per_day: 7 });
});

test("a start_run target with the agent's default cap is allowed", async () => {
  const store = await freshStore();
  const t = triggerTargets(store, deps({ start: { pinnedOf: async () => ({ revision: revisionOf({ maxCostUsd: 2 }), version: 1 }) } }));
  assert.deepEqual(await t.targetIssues({ kind: "start_run", agent_id: "a1", input: { content: "hi" } }), []);
});

// ---- the previous result -------------------------------------------------------------------------------------------

test("only the schedule's runs are handed their trigger's last result: every other source's firings are different events", () => {
  assert.deepEqual(TRIGGER_ADAPTERS.filter(carriesPrevious).map((a) => a.id), ["schedule"]);
});

test("a source that says nothing about the previous result hands none", () => {
  assert.equal(carriesPrevious({}), false);
});

// A previous result over the limit (32 KiB as JSON.stringify(x, null, 2) lays it out, in UTF-8 bytes) whose run's output
// schema names x-carried: only those fields, the ones the output holds; its carried arrays give up entries from the front
// (a template keeps them oldest first) until the carried fields fit, from the array largest in bytes right then, a tie to
// the first in x-carried order. The expected texts are the source's own words (previousCarriedWords,
// previousResultTooLarge): a test pins the fields, the whole result's bytes and the counts dropped. The expected counts
// were worked out apart from the source, by laying the picked JSON out again after every drop.
const entry = (list, i, words = 20) => `https://jobs.example.com/${list}/${String(i).padStart(3, "0")} ${"word ".repeat(words).trim()}`;
const entries = (list, n) => Array.from({ length: n }, (_, i) => entry(list, i));
const NOISE = "word ".repeat(7 * 1024).trim();
const PREVIOUS_RUN = "run-prev";
const ENDED = "2026-11-19T09:00:00.000Z";
const OVER = previousResultTooLarge(PREVIOUS_RUN);
/** The words a run is handed `picked` in, the carried fields of `output` (its whole bytes), `dropped` from the front. */
const carriedText = (output, picked, dropped) =>
  previousCarriedWords(PREVIOUS_RUN, ENDED, Object.keys(picked), Buffer.byteLength(JSON.stringify(output, null, 2)), JSON.stringify(picked, null, 2), dropped);

/** What a schedule's run is handed when its trigger's last completed run (run-prev) ended with `output`, its pinned
 *  schema naming `carried` in x-carried (none when undefined): the text after the run's message. */
async function handedAfter(output, carried) {
  const store = await freshStore();
  await store.runs.create({ id: PREVIOUS_RUN, agentId: "a1", revisionId: "r1" });
  await dueFirings(store, ["f0"]);
  await store.triggers.settle("t1", "f0", { status: "started", runId: PREVIOUS_RUN });
  const completedOutput = async (runId) => (runId === PREVIOUS_RUN ? { output, endedAt: ENDED, ...(carried ? { carried } : {}) } : undefined);
  const t = triggerTargets(store, deps({ completedOutput }));
  const { run_id } = await t.start({ kind: "start_run", agent_id: "a1", input: { content: "Go." }, max_cost_usd: 1 }, { content: "Go." }, { id: "t1", firing_key: "f1" }, from, undefined, true);
  const content = readLaunchBody((await store.runs.launch(run_id)).body).input.content;
  assert.ok(content.startsWith("Go."), "the run's own message comes first");
  return content.slice("Go.".length);
}

test("the run is told how many entries each carried array lost from its front, never that they were its oldest: the engine reads no dates", () => {
  const words = previousCarriedWords("run-x", null, ["b", "a"], 40000, "{}", [["b", 2], ["a", 1]]);
  assert.ok(words.includes("dropped to fit (b: the first 2 entries dropped; a: the first entry dropped)"), `per field, the first N entries: ${words}`);
  assert.ok(words.includes("(the template keeps the array oldest first)"), `the order is the template's: ${words}`);
  assert.doesNotMatch(words, /oldest entr/, "never that the engine knows which entries are the oldest");
});

test("over the limit with no x-carried: the too-large line, never every field read as carried; beside it, the same result carrying seen", async () => {
  // Over the limit by an array alone: read as carried, its first entries would go and the rest would fit.
  const output = { seen: entries("seen", 300), tag: "newer" };
  assert.equal(await handedAfter(output, ["seen"]), carriedText(output, { seen: output.seen.slice(68) }, [["seen", 68]]), "the control is handed its carried field, trimmed to fit");
  assert.equal(await handedAfter(output, undefined), OVER, "no x-carried, the too-large line and nothing of the result");
});

test("a carried field absent from the output is left out, never a null in its place; a pick with none of them present is the too-large line", async () => {
  const output = { seen: entries("seen", 2), noise: NOISE };
  assert.equal(await handedAfter(output, ["seen", "tag"]), carriedText(output, { seen: output.seen }, []), "x-carried [seen, tag], no tag: seen alone, named alone");
  assert.equal(await handedAfter(output, ["tag"]), OVER, "x-carried [tag], no tag: nothing to pick, the too-large line, never {}");
});

test("carried fields over the limit: the first entries of a carried array are dropped until they fit, the rest handed in order, said per field", async () => {
  const seen = entries("seen", 300);
  const output = { seen, tag: "newer" };
  assert.equal(await handedAfter(output, ["seen"]), carriedText(output, { seen: seen.slice(68) }, [["seen", 68]]), "the first 68 are dropped, the last 232 kept in their order");
  assert.ok(Buffer.byteLength(JSON.stringify({ seen: seen.slice(68) }, null, 2)) <= 32768 && Buffer.byteLength(JSON.stringify({ seen: seen.slice(67) }, null, 2)) > 32768, "no more dropped than it takes");
  assert.equal(output.seen.length, 300, "the run's output itself is left whole");
});

test("the largest carried array gives up its entries: a small ranked array beside it is handed whole", async () => {
  const ranked = ["theme one: 12", "theme two: 7", "theme three: 3"];
  const seen = entries("seen", 300);
  const output = { ranked, seen, tag: "newer" };
  assert.equal(await handedAfter(output, ["ranked", "seen"]), carriedText(output, { ranked, seen: seen.slice(69) }, [["seen", 69]]), "only the largest array is trimmed, and only it is named");
});

test("two carried arrays the same size: the first in x-carried order gives up an entry, then the larger one, measured again after each drop", async () => {
  const a = entries("a", 120);
  const b = entries("b", 120);
  const output = { a, b };
  // b first (the tie, by x-carried order, never the output's key order), then a (now larger), then b (the tie again).
  assert.equal(await handedAfter(output, ["b", "a"]), carriedText(output, { b: b.slice(2), a: a.slice(1) }, [["b", 2], ["a", 1]]), "the tie goes to b, then each drop to the larger, named in x-carried order");
});

test("carried fields are measured in UTF-8 bytes: non-ASCII entries a character count says fit still give up their first", async () => {
  const seen = Array.from({ length: 280 }, (_, i) => `https://jobs.example.com/${String(i).padStart(3, "0")} café crème brûlée 日本語の求人 `.repeat(2).trim());
  const picked = JSON.stringify({ seen }, null, 2);
  assert.ok(picked.length <= 32768 && Buffer.byteLength(picked) > 32768, `the setup: ${picked.length} characters, ${Buffer.byteLength(picked)} bytes`);
  const output = { seen, noise: "x" };
  assert.equal(await handedAfter(output, ["seen"]), carriedText(output, { seen: seen.slice(58) }, [["seen", 58]]), "the first 58 are dropped, by bytes");
});

test("a carried scalar or object is never cut: over the limit with no entry left to drop, the too-large line; beside it a drop that fits", async () => {
  const fits = { seen: entries("seen", 300), noise: NOISE };
  assert.equal(await handedAfter(fits, ["seen"]), carriedText(fits, { seen: fits.seen.slice(68) }, [["seen", 68]]), "the control trims to fit");
  assert.equal(await handedAfter({ noise: NOISE, seen: entries("seen", 10) }, ["noise", "seen"]), OVER, "a carried string over the limit is never cut; dropping every entry of seen does not fit");
  const meta = { found: entries("meta", 300) };
  assert.equal(await handedAfter({ seen: entries("seen", 20), meta }, ["seen", "meta"]), OVER, "an object is never cut, nor an array inside it");
  assert.equal(meta.found.length, 300);
});

test("carried fields under the limit are handed as they are, nothing dropped; beside it a drop", async () => {
  const over = { seen: entries("seen", 300), tag: "newer" };
  assert.equal(await handedAfter(over, ["seen", "tag"]), carriedText(over, { seen: over.seen.slice(68), tag: "newer" }, [["seen", 68]]), "the control trims to fit");
  const seen = entries("seen", 50);
  const output = { seen, noise: NOISE, tag: "newer" };
  assert.equal(await handedAfter(output, ["seen", "tag"]), carriedText(output, { seen, tag: "newer" }, []), "under the limit the carried fields are whole, no drop named");
});

// ---- start / message / statusOf / runOf -----------------------------------------------------------------------------

test("start inserts a queued, capped run under the firing's key", async () => {
  const store = await freshStore();
  const t = triggerTargets(store, deps());
  const { run_id } = await t.start({ kind: "start_run", agent_id: "a1", input: { content: "hi" }, max_cost_usd: 3 }, { content: "hi" }, { id: "t1", firing_key: "f1" }, from, undefined, false);
  const row = await store.runs.get(run_id);
  assert.equal(row.state, "queued");
  assert.equal(readLaunchBody((await store.runs.launch(run_id)).body).maxCostUsd, 3);
  // The firing's key found the run: a retry gets the same one.
  assert.equal((await store.runOfOrigin("f1")).runId, run_id);
});

test("message to a working run writes a steer that answers no person, its firing marked sent in the same write; past the trigger's bound for the run a firing is skipped in words, nothing written", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" });
  await dueFirings(store, ["f1", "f2"]);
  const t = triggerTargets(store, deps());
  const target = { kind: "message_run", run_id: "run-1", input: { content: "from the schedule" } };
  assert.equal(await t.message(target, { content: "from the schedule" }, "f1", from, BOUND), undefined);
  const rows = await store.commands("run-1", 0);
  assert.deepEqual(rows.map((row) => [row.kind, row.body.text, row.body.answers, row.body.origin]), [["steer", "from the schedule", false, from]]);
  assert.deepEqual([(await store.triggers.firing("t1", "f1")).status, (await store.triggers.firing("t1", "f1")).runId], ["sent", "run-1"], "sent with its row, in one transaction");
  assert.deepEqual(await t.message(target, { content: "from the schedule" }, "f2", from, BOUND), { skipped: BOUND.reason });
  assert.equal((await store.commands("run-1", 0)).length, 1, "the second waits for nothing: skipped");
  assert.equal((await store.triggers.firing("t1", "f2")).status, "skipped");
});

test("a conversation's follow-up read while its run was completed, the run opened again since: the steer goes through the trigger's door, its firing sent in that write; once the trigger moved to another agent it is refused (ConversationMoved), nothing written", async () => {
  const store = await freshStore();
  await store.agents.create({ id: "a2", name: "Agent two" }, { id: "r2", kind: "agentic", body: { instructions: "Answer." } });
  await store.triggers.create({ id: "t1", agentId: "a1", name: "thread", enabled: true, source: { kind: "webhook", conversation: true }, target: { kind: "start_run", agent_id: "a1", input: { content: "Answer." } }, nextAt: null, catchupWindowS: 3600 });
  const due = (key) => ({ key, by: "webhook", nominalAt: 0, status: "due", attrs: { conversation: "C1" } });
  await store.triggers.record("t1", [due("k-open"), due("k-mid"), due("k-next")]);
  await store.triggers.fire({ triggerId: "t1", key: "k-open" }, { id: "run-1", agentId: "a1", revisionId: "r1" });
  assert.equal((await store.triggers.conversation("t1", "C1")).runId, "run-1");
  // Read as completed; the store holds it running (another message opened it again meanwhile).
  const t = triggerTargets(store, deps({ momentOf: async () => moment({ terminal: true, terminalKind: "completed", working: false }) }));
  const target = { kind: "message_run", run_id: "run-1", input: {} };
  const hook = { ...from, source: "webhook", owner: false };
  const bound = { max: 20, reason: "full" };
  assert.equal(await t.message(target, { content: "Also this." }, "k-mid", hook, bound, { conversation: "C1" }), undefined);
  assert.deepEqual((await store.commands("run-1", 0)).map((row) => row.body.text), ["Also this."]);
  assert.deepEqual([(await store.triggers.firing("t1", "k-mid")).status, (await store.triggers.firing("t1", "k-mid")).runId], ["sent", "run-1"], "sent in the steer's own write");
  await store.triggers.update("t1", { agentId: "a2", target: { kind: "start_run", agent_id: "a2", input: { content: "Answer." } } });
  await assert.rejects(t.message(target, { content: "And this." }, "k-next", hook, bound, { conversation: "C1" }), (error) => error instanceof ConversationMoved && error.key === "C1");
  assert.equal((await store.commands("run-1", 0)).length, 1, "nothing written to the run of the agent it left");
  assert.equal((await store.triggers.firing("t1", "k-next")).status, "due");
});

test("a conversation's follow-up (expect_mode follow_up) read completed, then working inside its write turn, whose run completed again before its row was written, is retried as the follow-up it is: the run opens again with it, its firing sent", async () => {
  // The catch decides on the run the write turn read (working: the queue's door, RunFinal there), never on the read before
  // it (completed), which would throw the RunFinal to the host as a failed delivery.
  const store = await freshStore();
  await store.triggers.create({ id: "t1", agentId: "a1", name: "thread", enabled: true, source: { kind: "webhook", conversation: true }, target: { kind: "start_run", agent_id: "a1", input: { content: "Answer." } }, nextAt: null, catchupWindowS: 3600 });
  const due = (key) => ({ key, by: "webhook", nominalAt: 0, status: "due", attrs: { conversation: "C1" } });
  await store.triggers.record("t1", [due("k-open"), due("k-again")]);
  await store.triggers.fire({ triggerId: "t1", key: "k-open" }, { id: "run-1", agentId: "a1", revisionId: "r1" });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  await store.runs.update(claim, { state: "ended" });
  const completed = moment({ terminal: true, terminalKind: "completed", working: false, steers: false });
  const reads = [completed, moment({ steers: false })];
  const t = triggerTargets(store, deps({ momentOf: async () => reads.shift() ?? completed }));
  const target = { kind: "message_run", run_id: "run-1", input: {} };
  const hook = { ...from, source: "webhook", owner: false };

  assert.equal(await t.message(target, { content: "Also this." }, "k-again", hook, { max: 20, reason: "full" }, { conversation: "C1", expectMode: "follow_up" }), undefined);

  assert.equal((await store.runs.get("run-1")).state, "running", "opened again with the follow-up");
  assert.deepEqual([(await store.triggers.firing("t1", "k-again")).status, (await store.triggers.firing("t1", "k-again")).runId], ["sent", "run-1"]);
});

test("a message_run firing's delivery sent as a steer (expect_mode steer) whose run ended just before its row was written is 412 mode_not_expected (follow_up), never a RunFinal: its host sends it on as the follow-up it is", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  await store.runs.update(claim, { state: "ended" });
  await dueFirings(store);
  // Read working (before and inside its write turn); the store holds it ended by the insert.
  const t = triggerTargets(store, deps({ momentOf: async () => moment({ steers: true }) }));

  await assert.rejects(
    t.message({ kind: "message_run", run_id: "run-1", input: { content: "hi" } }, { content: "hi" }, "f1", from, BOUND, { handed: { admittedAt: 0, values: [] }, expectMode: "steer" }),
    (error) => error instanceof ApiError && error.code === "precondition_failed" && error.extra.details?.reason === "mode_not_expected" && error.extra.details?.mode === "follow_up",
  );
  assert.equal((await store.commands("run-1", 0)).length, 0, "nothing written");
  assert.equal((await store.triggers.firing("t1", "f1")).status, "due", "the firing stays due");
});

test("a firing's message to a run on a plan-billed harness recipe is skipped in words at each firing, nothing written and its firing not sent: a server started with the recipe since the trigger was made never runs its turn on the sign-in", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" });
  await dueFirings(store, ["f1"]);
  const t = triggerTargets(store, deps({ momentOf: async () => moment({ harness: "model-agent" }), planRecipe: (harness) => harness === "model-agent" }));
  const target = { kind: "message_run", run_id: "run-1", input: { content: "from the schedule" } };
  assert.deepEqual(await t.message(target, { content: "from the schedule" }, "f1", from, BOUND), { skipped: RECIPE_MESSAGE_PERSON_ONLY });
  assert.equal((await store.commands("run-1", 0)).length, 0, "no turn queued");
  assert.notEqual((await store.triggers.firing("t1", "f1")).status, "sent");
});

test("a firing's message is sent in its run's agent's delete turn (runWrite): refused there, as a purge of the run refuses it, it writes nothing and its firing stays due", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" });
  await dueFirings(store, ["f1"]);
  const turns = [];
  const purged = new Error("The run run-1 was purged.");
  const t = triggerTargets(store, deps({
    runWrite: async (agentId, runId) => {
      turns.push([agentId, runId]);
      throw purged;
    },
  }));
  await assert.rejects(() => t.message({ kind: "message_run", run_id: "run-1", input: { content: "hi" } }, { content: "hi" }, "f1", from, BOUND), (error) => error === purged);
  assert.deepEqual(turns, [["a1", "run-1"]], "in the turn of its run's agent");
  assert.equal((await store.commands("run-1", 0)).length, 0, "nothing written");
  assert.notEqual((await store.triggers.firing("t1", "f1")).status, "sent", "its firing is not marked sent");
});

test("a firing's message to a run whose launch's sealed part doesn't open here is skipped in words, nothing written and its firing not sent: its text can't be cut of what the run was handed", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" });
  await dueFirings(store, ["f1"]);
  const withheld = new ApiError("not_continuable", handedValues.WITHHELD_MESSAGE, { details: { reason: "withheld" } });
  const t = triggerTargets(store, deps({ cutHeld: async () => { throw withheld; } }));
  const answer = await t.message({ kind: "message_run", run_id: "run-1", input: { content: "hi" } }, { content: "hi" }, "f1", from, BOUND);
  assert.deepEqual(answer, { skipped: handedValues.WITHHELD_MESSAGE });
  assert.equal(typeof handedValues.WITHHELD_MESSAGE, "string");
  assert.equal((await store.commands("run-1", 0)).length, 0, "nothing written");
  assert.notEqual((await store.triggers.firing("t1", "f1")).status, "sent", "its firing is not marked sent");
});

test("message to a run waiting on a person is skipped, nothing written", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" });
  const t = triggerTargets(store, deps({ momentOf: async () => moment({ waitsOnPerson: true }) }));
  const answer = await t.message({ kind: "message_run", run_id: "run-1", input: { content: "hi" } }, { content: "hi" }, "f1", from, BOUND);
  assert.deepEqual(answer, { skipped: "The run is waiting on a person." });
  assert.equal((await store.commands("run-1", 0)).length, 0);
});

test("message to a run with no cap is refused with the cap words", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" });
  const t = triggerTargets(store, deps({ momentOf: async () => moment({ maxCostUsd: undefined }) }));
  await assert.rejects(
    () => t.message({ kind: "message_run", run_id: "run-1", input: { content: "hi" } }, { content: "hi" }, "f1", from, BOUND),
    (e) => e.code === "not_continuable" && /only messages a run with one/.test(e.message),
  );
});

test("message while every runner here refused to claim is refused runner_refused in their words, nothing written and the firing left for the engine to fail; a start alike", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1" });
  await dueFirings(store, ["f1"]);
  // The refusal is the store's (a refused runner's row): a message reads it in message(), a start through its deps, as the
  // server wires them (server.ts refusedNow).
  await store.runners.put({ runner: "r1", incarnation: "a", refused: "set AGENTRUN_RUN_USER=same." });
  const words = "No runner of this server can take a run: set AGENTRUN_RUN_USER=same.";
  const t = triggerTargets(store, deps({ start: { runnersRefused: () => runnersRefused(store.runners) } }));
  await assert.rejects(
    () => t.message({ kind: "message_run", run_id: "run-1", input: { content: "hi" } }, { content: "hi" }, "f1", from, BOUND),
    (e) => e.code === "runner_refused" && e.message === words,
  );
  assert.equal((await store.commands("run-1", 0)).length, 0, "no message waits on a runner that never comes");
  assert.equal((await store.triggers.firing("t1", "f1")).status, "due", "not marked sent");
  await assert.rejects(
    () => t.start({ kind: "start_run", agent_id: "a1", input: { content: "hi" }, max_cost_usd: 1 }, { content: "hi" }, { id: "t1", firing_key: "f2" }, from),
    (e) => e.code === "runner_refused" && e.message === words,
  );
});

test("runOf finds a run started under a key: a run is inserted whole, so a found run started", async () => {
  const store = await freshStore();
  await store.runs.create({ id: "run-1", agentId: "a1", revisionId: "r1", origin: { key: "f1" } });
  const t = triggerTargets(store, deps());
  assert.deepEqual(await t.runOf("f1"), { run_id: "run-1" });
  assert.equal(await t.runOf("nope"), null);
});

test("a run on a person's computer takes no trigger's message, delivered here, by a host or as the run's own wake", async () => {
  const store = await freshStore();
  const owner = { workspace: "team:one", person: "user:ada" };
  await store.ownedComputers.addCode({ id: "pairing-1", codeSha256: "code", expiresAt: Date.now() + 60_000, owner, account: "Ada", place: "One" });
  const id = "cmp-abcdefghijkmnpqr";
  assert.ok(await store.ownedComputers.pair("code", owner, { id, name: "Ada's PC", hello: { protocol: "0.2", version: "1", os: "windows", kind: "desktop", arch: "x64", groups: ["screen"] }, labels: {}, tokenSha256: "token" }));
  const on = (computer) => ({ ...store, runs: { ...store.runs, get: async () => ({ id: "run-1", agentId: "a1", revisionId: "r1" }) }, agents: { ...store.agents, revision: async () => revisionOf({ computer }) } });
  const target = { kind: "message_run", run_id: "run-1", input: { content: "hi" } };
  await dueFirings(store, ["f1"]);
  const theirs = triggerTargets(on({ kind: "desktop", provider: id }), deps());
  for (const options of [undefined, { handed: { admittedAt: 0, values: [] } }, { wake: { told: [] } }]) {
    await assert.rejects(theirs.message(target, { content: "hi" }, "f1", from, BOUND, options), (error) => error instanceof ApiError && error.code === "agent_not_runnable" && /belongs to a person/.test(error.message));
  }
  // Removed since, it is still no computer a trigger speaks to.
  await store.ownedComputers.revoke(id, owner);
  assert.equal((await theirs.targetRefusal(target)).code, "agent_not_runnable");
  assert.equal(await triggerTargets(on({ kind: "desktop", provider: "cmp-bbbbbbbbbbbbbbbb" }), deps()).targetRefusal(target), undefined, "the operator's own is refused elsewhere, not here");
});

for (const conversation of [undefined, "C1"]) test(`a ${conversation ? "conversation" : "plain"} firing sent as a steer cannot open a turn pause reached before its write`, async () => {
  const { BACKGROUND_CONTEXT: context } = await import("@earendil-works/chord/context");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { KINDS } = await import("../dist/runner/journal-kinds.js");
  const store = await freshStore();
  const run = { id: "run-1", agentId: "a1", revisionId: "r1" };
  if (conversation) {
    await store.triggers.create({ id: "t1", agentId: "a1", name: "thread", enabled: true, source: { kind: "webhook", conversation: true }, target: { kind: "start_run", agent_id: "a1", input: { content: "Answer." } }, nextAt: null, catchupWindowS: 3600 });
    await store.triggers.record("t1", ["open", "f1"].map((key) => ({ key, by: "webhook", nominalAt: 0, status: "due", attrs: { conversation } })));
    await store.triggers.fire({ triggerId: "t1", key: "open" }, run);
  } else {
    await store.runs.create(run);
    await dueFirings(store);
  }
  const claim = await store.claim(run.id, "runner", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const targets = triggerTargets(store, deps({ async beforeSubmit() {
    await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], context);
    const figure = await journal.mintId(), id = await journal.mintId(), words = "At the turn limit.";
    journal.stage({ run: { state: "parked", summary: words }, effect: id });
    await commitWrites(journal, [
      { type: "entry", value: { id: figure, conversationId: 1, kind: KINDS.turnFigure, data: { command: 1, usd: 1, fromUsd: 0 } } },
      { type: "entry", value: { id, conversationId: 1, kind: KINDS.budget, data: { words, pending: { kind: "budget", limit: "turn", cap_usd: 1 } } } },
    ], context);
    await journal.close(context);
    await store.release(claim);
  } }));
  const target = { kind: "message_run", run_id: run.id, input: { content: "hi" } };
  await assert.rejects(targets.message(target, target.input, "f1", from, BOUND, { conversation, handed: { admittedAt: 0, values: [] }, expectMode: "steer" }),
    (error) => error.code === "precondition_failed" && error.extra.details?.reason === "mode_not_expected" && error.extra.details.mode === "follow_up");
  assert.deepEqual(await store.commands(run.id, 0), []);
  assert.equal((await store.runs.get(run.id)).state, "parked");
  assert.equal((await store.triggers.firing("t1", "f1")).status, "due");
});

for (const team of [true, false]) test(`a steer at an idle pause ${team ? "keeps the team's existing figure" : "carries the delivery's new figure"}`, async () => {
  const { IDLE_PAUSED_WORDS } = await import("../dist/idle-pause.js");
  const store = await freshStore();
  const id = "run-1";
  await store.runs.create({ id, agentId: "a1", revisionId: "r1" });
  await dueFirings(store);
  const claim = await store.claim(id, "runner", { leaseMs: 60_000 });
  const first = await store.command(id, { kind: "steer", body: { text: "First", max_turn_cost_usd: 1 } });
  await store.take(claim, first.id);
  await store.runs.update(claim, { state: "parked", summary: IDLE_PAUSED_WORDS });
  await store.release(claim);
  const targets = triggerTargets(store, deps({ momentOf: async () => moment({ working: false, heldIdle: true, live: false }) }));
  const target = { kind: "message_run", run_id: id, input: { content: "hi" }, ...(team ? { team: { lead: "lead", name: "worker" } } : {}) };
  await targets.message(target, target.input, "f1", from, BOUND, { handed: { admittedAt: 0, values: [], ...(team ? {} : { turnCost: 2 }) }, expectMode: "steer" });
  assert.equal((await store.triggers.firing("t1", "f1")).status, "sent");
  const row = (await store.commands(id, 0)).at(-1);
  assert.equal(row.body.text, "hi");
  assert.equal(row.body.max_turn_cost_usd, team ? undefined : 2);
});
