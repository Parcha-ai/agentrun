// The harnesses the runner's loop factory runs, by the launch's harness name (runner/adapters/index.ts): each gives its
// adapter for one claim from what the launch says (its model, its provider, its price, a private directory per session)
// and who keeps the run's visible record. pi keeps its own; a CLI's is the loop's (record: "loop").
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const { RUNNER_HARNESSES, resolveHarness } = await import("../dist/runner/adapters/index.js");
// The one table-run runner: a harness module's entry's, and Goose's and Cursor's.
const { ON_TABLE } = await import("../dist/harness-table.js");
const { heldRedactor, secretRedactor } = await import("../dist/runner/redact.js");
const { productionConstructorHits, resetProductionConstructorHits } = await import("./production-cli-adapter.mjs");

const dir = mkdtempSync(join(tmpdir(), "runner-harnesses-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const launch = (extra = {}) => ({
  run: { harness: {}, registry: { install() {} }, setModels() {} },
  model: "claude-sonnet-5-5",
  provider: { origin: "https://faux.invalid", credential: () => `not-a-secret-${"x"}` },
  price: () => 0,
  sessionsDir: dir,
  ...extra,
});

test("runner harnesses: pi keeps its own record; each CLI's (claude-agent, codex, opencode, goose, cursor) is the loop's; an unknown harness has none", () => {
  assert.equal(resolveHarness("pi").record, undefined);
  assert.equal(resolveHarness("claude-agent").record, "loop");
  assert.equal(resolveHarness("codex").record, "loop");
  assert.equal(resolveHarness("opencode").record, "loop");
  // Goose and Cursor run from their table entries (facts and adapter): one shared runner, whose adapter is never asked.
  assert.equal(resolveHarness("goose"), ON_TABLE);
  assert.equal(resolveHarness("cursor"), ON_TABLE);
  assert.equal(ON_TABLE.record, "loop");
  assert.equal(resolveHarness("no-such-harness"), undefined);
  assert.equal(resolveHarness("__proto__"), undefined, "a name is looked up as data, never through the prototype");
  // The runner's static table: the built-ins whose runner adapter builds their run.
  assert.deepEqual(Object.keys(RUNNER_HARNESSES), ["pi"], "the native CLI adapters are built only by their production table entries");
});

test("runner harnesses: the shared runner of a table-run entry refuses to build an adapter, in words", async () => {
  await assert.rejects(ON_TABLE.adapter(launch()), /runs from its table entry/);
});

test("each native CLI conformance subject reaches its production constructor", async () => {
  resetProductionConstructorHits();
  const setup = { script: [], tools: {}, hooks: {} };
  const subjects = [
    [await import("./conformance-claude-agent.mjs"), "claudeAgentSpec"],
    [await import("./conformance-codex.mjs"), "codexSpec"],
    [await import("./conformance-opencode.mjs"), "openCodeSpec"],
  ];
  try {
    for (const [subject, spec] of subjects) await subject[spec](setup)({}, {});
    assert.deepEqual(productionConstructorHits(), { "claude-agent": 1, codex: 1, opencode: 1 });
  } finally {
    for (const [subject] of subjects) await subject.closeOpenSessions();
  }
});

test("runner harnesses: pi builds its adapter from the launch", async () => {
  // pi's redactor is the launch's (HarnessLaunch.redact), as the run's spec gives it (adapter-run-spec.ts: run.redact, the
  // runner's held one); one among the harness's own options is not read.
  const held = heldRedactor(secretRedactor([]));
  assert.equal((await resolveHarness("pi").adapter(launch({ redact: held }))).id, "pi");
  await assert.rejects(async () => resolveHarness("pi").adapter(launch()), /was given no redactor that holds keys/, "pi given no redactor builds no adapter");
  await assert.rejects(async () => resolveHarness("pi").adapter(launch(), { redact: held }), /was given no redactor that holds keys/, "pi reads its redactor off the launch alone");
});

test("runner harnesses: OpenCode's facts say it reruns a replay-safe call a crash cut, takes no steer mid-turn, and ends its turn at a cut answer", async () => {
  const { facts } = await import("../dist/harness-opencode/facts.js");
  assert.equal(facts.rerunsStarted, undefined, "its resume runs a replay-safe call a crash cut again (resumeUnstartedCalls)");
  assert.equal(facts.steer, false);
  assert.equal(facts.recoversCutAnswers, 0, "an answer cut at the output limit ends OpenCode's turn, as pi's does");
});
