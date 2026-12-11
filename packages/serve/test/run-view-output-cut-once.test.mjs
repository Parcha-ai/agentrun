// A run's listing (listingOverStore) and its end's notice (summaryOverStore) are built from the run's view, and keep only
// its summary: never its output, its answer or its input. They are built on the server's event loop on every change a
// list or the run-end follower reads, so a build that cut a workflow's large output (redactedOutputWhole, every view of
// it read for each held value) held the loop for seconds and the server shed its reads (503 loop_behind). Neither cuts
// what it does not keep. A run's own read (viewOverStore) serves the output, cut once per output and held value set, as
// its answer and its input are (store-view.ts keptOnce): a second read of an unchanged run reads it no more, a value saved
// since is cut on the next read, and a purged run's cut output stays in no memory (forgetServed).
//
// Through the real workflow loop (startRunner over createWorkflowLoop and workflowSpecOf) on a real store. The redactor's
// own count of what it read (redact/match.ts scanned) says what each build cut: a count, never a clock.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { anthropicPolicy } from "@parcha/agentrun-harness-claude";
import { scriptedOrigin } from "./conformance-pi-adapter.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createWorkflowLoop } = await import("../dist/runner/workflow-loop.js");
const { workflowSpecOf } = await import("../dist/runner/workflow-spec.js");
const { forgetServed, listingOverStore, summaryOverStore, viewOverStore } = await import("../dist/store-view.js");
const { scanned } = await import("../dist/redact/match.js");

const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
const MODEL = Object.freeze({ id: "faux-free", api: "anthropic-messages", price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 16_384 });
const ORIGIN = "http://127.0.0.1:7340";

/** One extract node whose note is the workflow's output. */
const workflow = {
  v: 2, name: "one-report",
  schemas: { In: { type: "object", additionalProperties: true }, Report: { type: "object", required: ["report"], properties: { report: { type: "string" } } } },
  input: { schemaId: "In" },
  output: { schemaId: "Report", path: "report" },
  root: { node: "extract", label: "report", instructions: "Report it.", out: "Report", as: "report" },
};

// Values of 24 characters in no secret's shape, made at runtime.
const HELD = ["Zq8V", "bN3x", "LmT6", "pR2w", "Yk9H", "sD4f"].join("");
const LATER = ["Wt5N", "hQ2c", "Jr8M", "vX3e", "Pd6K", "gB7s"].join("");
const OTHER = ["Kc4T", "mW9r", "Fh2Q", "xV7n", "Ls3D", "jP8y"].join("");

/** About 120 KiB of report: CJK and emoji between ASCII words, with what each decoder family reads (a percent byte, a
 *  "+", an entity, a JSON escape, quotes), so every view of it is read; LATER once, near its end. */
function reportText() {
  const words = "数据分析报告结果显示了明显的增长趋势😀🚀";
  let text = "";
  for (let n = 0; text.length < 120_000; n++) text += `第${n}行 ${words.slice(n % 9)} it's 50% + more &amp; "q" a\\nb %E4%B8%AD; `;
  return `${text} key ${LATER} end`;
}

/** run-1 and run-2, two completed workflow runs whose output is `report`, in a fresh store: the server's store. */
async function completedRun(t, report) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-view-cut-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Flow" }, { id: "rev-1", kind: "workflow", body: { workflow } });
  for (const id of ["run-1", "run-2"]) await server.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { doc: "a doc" }, title: "A report", place: { mode: "runner" } } });
  const fetch = scriptedOrigin([{ call: "submit", args: { report } }]);
  const providerOf = () => ({
    modelId: MODEL.id, api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"o"}`,
    policy: anthropicPolicy({ model: MODEL.id, tools: [] }), price: () => 0, capModel: MODEL, fetch,
  });
  runner = startRunner({ store, createLoop: createWorkflowLoop(workflowSpecOf({ store, providerOf, env: {} })), name: "runner-a", ...TIMING });
  const from = Date.now();
  for (;;) {
    const rows = await Promise.all(["run-1", "run-2"].map((id) => server.runs.get(id)));
    if (rows.every((row) => ["ended", "failed", "stopped"].includes(row.state) && row.runner === null)) {
      for (const row of rows) assert.equal(row.state, "ended", `the run ends: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
      break;
    }
    assert.ok(Date.now() - from < 30_000, "the runs end within 30 s");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return server;
}

/** What the redactor read while `read` ran (scanned.chars), and what `read` gave. */
async function counted(read) {
  const before = scanned.chars;
  const out = await read();
  return { chars: scanned.chars - before, out };
}

test("a run's listing and its end's notice never cut the output they do not keep; its own read cuts it once per held value set", { timeout: 60_000 }, async (t) => {
  const report = reportText();
  const server = await completedRun(t, report);
  const deps = (held) => ({ origin: ORIGIN, serverSecrets: () => held });

  // Each summary of run-1 first, while nothing of it is kept under its value set, against the first full view of run-2 (the
  // same run again) under that set: both cut the run's rows once for the set (the report is in them, as the call that
  // made it), and the view cuts the output too. A summary that cut the output would read as much as the view; one that
  // does not reads the rows' cut alone. Then the same summary again: with the rows' cut kept, it reads almost nothing.
  for (const [name, held, build] of [["listing", [HELD], listingOverStore], ["notice", [HELD, OTHER], summaryOverStore]]) {
    const { chars, out } = await counted(() => build(server, "run-1", deps(held)));
    const view = await counted(() => viewOverStore(server, "run-2", deps(held)));
    assert.deepEqual(view.out.result.output, { report }, "nothing held is in the report: run-2's view serves it whole");
    assert.ok(chars < view.chars / 2, `the ${name}'s build never cuts the output it does not keep: read ${chars} chars, where a view that cuts it read ${view.chars}`);
    const repeat = await counted(() => build(server, "run-1", deps(held)));
    assert.ok(repeat.chars < report.length / 10, `the ${name} built again reads almost nothing: read ${repeat.chars} chars of a ${report.length}-char output`);
    assert.ok(out, `the ${name} is built`);
    const item = name === "listing" ? out.item : out;
    assert.equal(item.status, "completed", `the ${name} reads the run's status`);
    assert.equal(item.title, "A report", `the ${name} keeps the run's title`);
    assert.ok(!("result" in item) && !("input" in item), `the ${name} keeps no output or input`);
  }

  // The full view of run-1 serves the output, cut of the values held now (the rows' cut under them kept by the listing).
  const first = await counted(() => viewOverStore(server, "run-1", deps([HELD])));
  assert.equal(first.out.status, "completed");
  assert.deepEqual(first.out.result.output, { report }, "nothing held is in the report: it is served whole");
  assert.ok(first.chars > report.length, `its first read cuts the output: read ${first.chars} chars of a ${report.length}-char output`);

  // A second read of the unchanged run, under the same values: the output's cut is kept.
  const again = await counted(() => viewOverStore(server, "run-1", deps([HELD])));
  assert.deepEqual(again.out.result, first.out.result, "the second read serves the same result");
  assert.ok(again.chars < report.length / 10, `a second read of the same output under the same values cuts nothing again: read ${again.chars} chars`);

  // A value saved since, which the report holds: the next read cuts the output of it.
  const later = await counted(() => viewOverStore(server, "run-1", deps([HELD, LATER])));
  assert.ok(!JSON.stringify(later.out.result).includes(LATER), "a value saved since is cut from the output on the next read");
  assert.ok(later.chars > report.length, "under a new value set the output is cut again");

  // A purge drops the kept cut: the next read cuts it again.
  assert.ok(forgetServed(server, "run-1").includes("output run-1"), "a purge forgets the run's kept output");
  const purged = await counted(() => viewOverStore(server, "run-1", deps([HELD, LATER])));
  assert.deepEqual(purged.out.result, later.out.result);
  assert.ok(purged.chars > report.length, "after a purge the output is cut again, never served from memory");
});
