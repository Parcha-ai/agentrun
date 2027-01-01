// A run's compile facts (runner/learning-end.ts compileAskOf) that ask no compile turn say why, through `skipped`
// (learning.ts CompileSkip), which the end-of-run step keeps on the run's learning as its `compile`: not due (no caller,
// the run failed, a learned workflow already, too few of the caller's own completed runs: how many of compile_after),
// or errored (the agent's learning could not be read), never silent.
import assert from "node:assert/strict";
import { test } from "node:test";

const { compileAskOf } = await import("../dist/runner/learning-end.js");
const { StoreLaunchMissing } = await import("../dist/store/store.js");
const CALLER = "token:default";

/** A store with `own` completed runs of agent-1 before run `now`, its definition's compile_after 5. Past the due count
 *  the facts read the agent's learning, which throws here. */
function storeOf(own) {
  const rows = [];
  for (let i = 0; i < own; i++) rows.push({ id: `own-${i}`, agentId: "agent-1", revisionId: "rev-1", state: "ended", outcome: "completed", metrics: null, archivedAt: null, importedFrom: null });
  rows.push({ id: "now", agentId: "agent-1", revisionId: "rev-1", state: "running", outcome: null, metrics: null, archivedAt: null, importedFrom: null });
  const newestFirst = [...rows].reverse();
  return {
    settings: { get: async () => undefined },
    runs: {
      get: async (id) => rows.find((row) => row.id === id),
      // No run here has a launch row: none denied tools at its start (learn/compile.ts deniedAtStart).
      launch: async (runId) => { throw new StoreLaunchMissing(runId); },
      list: async ({ state, archived, limit } = {}) => newestFirst.filter((row) => (state === undefined || row.state === state) && (archived === undefined || (row.archivedAt !== null) === archived)).slice(0, limit),
    },
    agents: { revision: async () => ({ body: { learning: { compile_after: 5 } } }) },
    learning: { proposal: async () => undefined, records: async () => [], ...Object.fromEntries(["saveOf", "newest", "itemsAt"].map((read) => [read, async () => { throw new Error("the folder is gone"); }])) },
  };
}

/** The facts' answer and what they said through `skipped`. */
async function skipOf(own, input) {
  const said = [];
  const lines = [];
  const ask = await compileAskOf({ store: storeOf(own), log: (line) => lines.push(line) }, { runId: "now", agentId: "agent-1", outcome: "completed", refuse: [], caller: CALLER, seedWorkflows: 0, ...input, skipped: (why) => said.push(why) });
  return { ask, said, lines };
}

test("facts that ask no compile turn say why: no caller, a failed run, a learned workflow, too few own runs (how many of compile_after)", async () => {
  assert.deepEqual(await skipOf(5, { caller: undefined }).then(({ ask, said }) => [ask, said]), [undefined, [{ outcome: "not_due", reason: "no_caller" }]]);
  assert.deepEqual((await skipOf(5, { outcome: "failed" })).said, [{ outcome: "not_due", reason: "run_failed" }]);
  assert.deepEqual((await skipOf(5, { seedWorkflows: 1 })).said, [{ outcome: "not_due", reason: "has_workflow" }]);
  assert.deepEqual((await skipOf(2, {})).said, [{ outcome: "not_due", reason: "runs", runs: 3, compile_after: 5 }], "2 own completed runs and the ending one, of 5");
});

test("facts that could not read the agent's learning ask nothing and say errored, with why", async () => {
  const { ask, said } = await skipOf(5, {});
  assert.equal(ask, undefined);
  assert.deepEqual(said, [{ outcome: "errored", reason: "the agent's learning could not be read: the folder is gone" }]);
});

const { KINDS } = await import("../dist/runner/journal-kinds.js");
const opened = (tool, callId = tool, parent) => ({ kind: KINDS.callStart, data: { callId, tool, parent } });
const ended = (callId, status = "done") => ({ kind: KINDS.callEnd, data: { callId, status, output: "Done." } });
const change = "mcp__desk__change";
const action = [opened(change), ended(change)];

function checkInputs(harness) {
  const store = storeOf(5);
  store.triggers = { all: async () => [] };
  store.commands = async () => [];
  store.learning.newest = store.learning.saveOf = async () => undefined;
  const listing = { name: "change", inputSchema: {} };
  const lookup = { name: "lookup", inputSchema: {}, annotations: { readOnlyHint: true } };
  store.agents.revision = async () => ({ kind: "agentic", mcpPin: { desk: { tools: [listing, lookup] } }, body: {
    instructions: "Answer.", harness, learning: { serve_after: 2 }, approvals: "never", tools: ["mcp:desk/*"],
  } });
  store.runs.launch = async id => ({ body: { input: {}, title: "Task", place: { mode: "runner" }, caller: CALLER,
    ...(id === "own-4" ? { harness: "pi" } : {}) } });
  const calls = new Map([["own-4", action], ["own-2", action]]);
  store.readJournal = id => ({
    scanConversations: async () => ({ items: [{ id: "root" }] }),
    scanEntries: async () => ({ items: calls.get(id) ?? [] }),
  });
  const ask = () => compileAskOf({ store }, { runId: "now", agentId: "agent-1", outcome: "completed", refuse: [], caller: CALLER });
  return { ask, calls, listing };
}

test("A draft is asked for only where its check can pass (check inputs).", async () => {
  const { ask, calls, listing } = checkInputs("codex");
  // The writing run and own-3 fill the window. A different harness and an older call cannot supply it.
  assert.equal(await ask(), undefined);
  for (const status of ["refused", "failed", "done"]) {
    calls.set("own-3", [opened(change), ended(change, status)]);
    assert.equal((await ask())?.mode, status === "done" ? "new" : undefined, status);
  }
  listing.annotations = { readOnlyHint: true };
  assert.equal(await ask(), undefined, "the pinned tool only reads");
});

test("A draft is asked for only where its check can pass (call results).", async () => {
  const { ask, calls } = checkInputs("codex");
  for (const status of ["failed", "refused"]) {
    calls.set("now", [...action, opened("bash"), ended("bash", status)]);
    assert.equal((await ask())?.mode, "new", status);
  }
  calls.set("now", [...action, opened("bash"), ended("bash", "failed"), opened("bash", "again"), ended("again")]);
  assert.equal(await ask(), undefined);
  const reads = [opened("llm"), ended("llm"), opened("mcp__desk__lookup"), ended("mcp__desk__lookup")];
  calls.set("own-3", reads);
  assert.equal(await ask(), undefined, "the action must be in the qualifying run");
  calls.set("own-3", [...reads, ...action]);
  assert.equal((await ask())?.mode, "new", "an earlier run in the window qualifies");
});

for (const [harness, helper, entries] of [
  ["claude-agent", "ToolSearch", [opened("ToolSearch"), ended("ToolSearch"), ...action]],
  ["codex", "exec", [opened("exec"), opened(change, "inner", "exec"), ended("inner"), ended("exec")]],
]) {
  test(`A draft is asked for only where its check can pass (${helper}).`, async () => {
    const { ask, calls } = checkInputs(harness);
    calls.set("now", action);
    assert.equal((await ask())?.mode, "new");
    calls.set("now", entries);
    assert.equal(await ask(), undefined);
  });
}
