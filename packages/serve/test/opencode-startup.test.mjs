import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "node:test";
import { startOpenCodeServer } from "../dist/harness-opencode/host/server.js";

async function startup(t, options) {
  const cwd = mkdtempSync(join(tmpdir(), "opencode-startup-"));
  const abort = new AbortController();
  t.after(() => {
    abort.abort();
    rmSync(cwd, { recursive: true, force: true });
  });
  let pid;
  const started = await startOpenCodeServer({
    command: process.execPath, args: [], cwd, env: {}, password: "pw", signal: abort.signal,
    onSpawn: (spawned) => { pid = spawned; },
    ...options,
  });
  return { started, pid };
}

test("a spawn error is a startup failure with the launch error in its diagnostic", { timeout: 10_000 }, async (t) => {
  const cwd = join(tmpdir(), "opencode-working-directory-that-does-not-exist");
  const { started, pid } = await startup(t, { cwd });
  assert.equal(started.kind, "failed");
  assert.equal(started.reason, "spawn-error");
  assert.match(started.error.message, /OpenCode exited before it listened \(code null\):.*ENOENT/);
  assert.equal(pid, undefined);
});

test("a child that closes before listening reports its exit and stderr", { timeout: 10_000 }, async (t) => {
  const { started, pid } = await startup(t, { args: ["-e", 'process.stderr.write("fixture stopped"); process.exitCode = 23;'] });
  assert.equal(started.kind, "failed");
  assert.equal(started.reason, "close");
  assert.equal(started.error.message, "opencode: OpenCode exited before it listened (code 23): fixture stopped");
  if (typeof pid === "number") assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("a child that never announces its endpoint reports the listen timeout and is killed", { timeout: 10_000 }, async (t) => {
  const kill = t.mock.method(process, "kill");
  const { started } = await startup(t, { args: ["-e", "setInterval(() => {}, 1000)"], startMs: 50 });
  assert.equal(started.kind, "failed");
  assert.equal(started.reason, "timeout");
  assert.equal(started.error.message, "opencode: OpenCode did not say it listens within 0 s: it printed nothing");
  const signals = kill.mock.calls.map(({ arguments: args }) => args).filter(([pid, signal]) => pid < 0 && signal === "SIGKILL");
  assert.equal(signals.length, 1, "the child process group is killed once at timeout");
  const pid = -signals[0][0];
  // The timer ends startup before the child's exit callback runs.
  for (let tries = 0; tries < 100; tries++) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      assert.equal(error.code, "ESRCH");
      return;
    }
    await wait(10);
  }
  assert.fail("the timed-out child was still alive");
});
