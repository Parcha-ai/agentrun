// Two test processes started the way the package's scripts start them (--import of sqlite-guard-register.mjs) never
// share a temporary folder, so a folder named by something two test files share (a workflow run's
// agentrun-workflow-run-1) is never one folder for both. Each is gone once its process exits.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const serve = join(dirname(fileURLToPath(import.meta.url)), "..");

test("each test process has a temporary folder of its own, under the one it was given, removed when it exits", (t) => {
  const given = mkdtempSync(join(tmpdir(), "given-"));
  t.after(() => rmSync(given, { recursive: true, force: true }));
  // Each process makes a run's folder by its name, as a workflow run with no data directory does, and keeps it.
  const script = 'const { mkdirSync } = require("node:fs"); const { join } = require("node:path"); const { tmpdir } = require("node:os"); mkdirSync(join(tmpdir(), "agentrun-workflow-run-1")); console.log(tmpdir());';
  const start = () => spawnSync(process.execPath, ["--import=./test/fixtures/sqlite-guard-register.mjs", "-e", script], { cwd: serve, env: { ...process.env, TMPDIR: given, TEMP: given, TMP: given }, encoding: "utf8" });
  const first = start();
  const second = start();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, `the second process could not make the same run's folder: ${second.stderr}`);
  const [a, b] = [first.stdout.trim(), second.stdout.trim()];
  assert.notEqual(a, b, "two test processes shared one temporary folder");
  for (const own of [a, b]) {
    assert.equal(dirname(own), given, `${own} is not a folder under the temporary folder the process was given`);
    assert.equal(existsSync(own), false, `${own} was left behind after its process exited`);
  }
});
