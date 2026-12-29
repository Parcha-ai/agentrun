// pi's edit tool diffs every edit before it writes, on the thread that serves the run, and jsdiff's line diff grows
// with the square of the lines changed: one edit that rewrites every other line of a 20,000-line file took about two
// minutes, so the child was ended as hung and a resumed run met the same edit again. The workspace's
// patch of pi (scripts/pnpm-patches) bounds every diff of one edit together: past the budget, a window is shown and
// patched as one replacement. These run pi's own edit tool, as the run child builds it.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createEditToolDefinition } from "@earendil-works/pi-coding-agent";
import { scratch } from "./support.mjs";

// The jsdiff pi itself runs, to check that the patch an edit answers gives the new text.
const fromPi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
const { applyPatch } = await import(pathToFileURL(fromPi.resolve("diff")).href);

const lines = (count, line) => Array.from({ length: count }, (_, i) => line(i)).join("\n") + "\n";

async function edit(dir, before, edits) {
  const path = join(dir, "file.txt");
  await writeFile(path, before);
  const tool = createEditToolDefinition(dir);
  const started = Date.now();
  const result = await tool.execute("call-1", { path: "file.txt", edits }, undefined, undefined, { cwd: dir });
  return { ms: Date.now() - started, details: result.details, written: await readFile(path, "utf8") };
}

test("an edit that rewrites every other line of a 20,000-line file is written whole, with an exact patch, in seconds", async (t) => {
  const dir = await scratch(t);
  const before = lines(20_000, (i) => `line ${i} ${"x".repeat(20)}`);
  const after = lines(20_000, (i) => (i % 2 ? `changed ${i}` : `line ${i} ${"x".repeat(20)}`));

  const { ms, details, written } = await edit(dir, before, [{ oldText: before, newText: after }]);

  assert.equal(written, after);
  assert.ok(ms < 20_000, `the edit took ${ms} ms; unbounded, its two diffs take minutes`);
  assert.equal(applyPatch(before, details.patch), after, "the patch is exact, though not minimal");
  assert.equal(details.firstChangedLine, 1);
});

test("a small edit keeps the minimal diff: only its own line is marked", async (t) => {
  const dir = await scratch(t);
  const before = lines(2_000, (i) => `line ${i}`);
  const after = before.replace("line 1000\n", "line one thousand\n");

  const { details, written } = await edit(dir, before, [{ oldText: "line 1000\n", newText: "line one thousand\n" }]);

  assert.equal(written, after);
  assert.equal(applyPatch(before, details.patch), after);
  const marked = details.diff.split("\n").filter((line) => /^[-+]/.test(line));
  assert.deepEqual(marked.map((line) => line.replace(/^([-+])\s*\d+ /, "$1")), ["-line 1000", "+line one thousand"]);
  assert.equal(details.firstChangedLine, 1001);
});
