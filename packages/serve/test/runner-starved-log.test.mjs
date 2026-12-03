// Serve's own lines (the runner's log, its gauge, the computer log) are written off the event loop when they go to a
// regular file: a disk that stalls on those writes (a starved disk under a busy machine's other writes) never holds the
// thread its runner's renew timer and loss deadline run on, so a claim is renewed on time and never lost to the log.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, openSync, closeSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const CHILD = new URL("./fixtures/starved-log-runner.mjs", import.meta.url);
const LEASE_MS = 1_500;
const RENEW_EVERY_MS = 300;
const MARGIN_MS = 300;
// Each write holds the disk longer than the whole lease.
const STALL_MS = 2_000;
const SPAN_MS = 4_000;

/** The child's report, its stdout and stderr regular files in a folder of its own. */
async function starved() {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-starved-out-"));
  const out = openSync(join(dir, "out.log"), "w");
  const err = openSync(join(dir, "err.log"), "w");
  try {
    const env = { ...process.env, AGENTRUN_TELEMETRY: "0" };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, [CHILD.pathname, ...[STALL_MS, SPAN_MS, LEASE_MS, RENEW_EVERY_MS, MARGIN_MS].map(String)], { stdio: ["ignore", out, err, "ipc"], env });
    let report;
    child.on("message", (message) => (report = message));
    const code = await new Promise((resolve) => child.on("exit", resolve));
    assert.ok(report, `the child said nothing (exit ${code})`);
    return report;
  } finally {
    closeSync(out);
    closeSync(err);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a runner whose log goes to a stalled disk renews its claim on time and never loses it", async () => {
  const report = await starved();
  assert.deepEqual(report.lost, [], `the claim was lost while the log's writes stalled ${STALL_MS} ms each`);
  assert.equal(report.revived, 0, "no deadline fired late, so none had to take its claim back");
  assert.ok(report.maxGapMs < LEASE_MS - MARGIN_MS, `a renew ${report.maxGapMs} ms after the one before it: the loop was held past the lease less its margin (${LEASE_MS - MARGIN_MS} ms)`);
});
