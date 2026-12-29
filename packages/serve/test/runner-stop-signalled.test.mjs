// Whether a step's process ended by a machine's stop (run-death.ts stopSignalled), read off the errors a real bash gives
// through codexOnRunner (the pane's Codex fetch on the runner): a signal of the stop's to the shell or to a child of its
// own is the stop's; the step's own timeout, a kill its parent made and any other exit are the step's own failure.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { stopSignalled } = await import("../dist/runner/run-death.js");
const { codexOnRunner } = await import("../dist/runner/codex-attach.js");
const { PaneUnprepared } = await import("../dist/runner/loop-contract.js");
const { failureOf } = await import("../dist/runner/failure-of.js");

const failed = async (running) => {
  try {
    await running;
  } catch (error) {
    return error;
  }
  assert.fail("the step did not fail");
};

/** A step that waits on a child of its shell, its pid (`child`) or the shell's (`shell`) signalled once written. */
async function signalledStep(t, which, signal) {
  const dir = mkdtempSync(join(tmpdir(), "stop-signalled-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pid = join(dir, "pid");
  const running = codexOnRunner(`set -eu\nsleep 60 &\necho $$ $! > ${JSON.stringify(pid)}\nwait $!`);
  for (let i = 0; i < 1_000 && !(existsSync(pid) && readFileSync(pid, "utf8").trim()); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  const [shell, child] = readFileSync(pid, "utf8").trim().split(" ").map(Number);
  t.after(() => { try { process.kill(child, "SIGKILL"); } catch {} });
  process.kill(which === "child" ? child : shell, signal);
  // A stop signals every process: the shell's child goes too, else it holds the step's output open.
  if (which === "shell") process.kill(child, "SIGKILL");
  return failed(running);
}

test("a stop's signal to the step's shell, or to a child its shell waits on (exit 128 + the signal), is the stop's", { timeout: 30_000 }, async (t) => {
  // A child bash runs in the background ignores SIGINT (a non-interactive shell's rule), so SIGINT goes to the shell.
  for (const signal of ["SIGTERM", "SIGHUP"]) {
    const child = await signalledStep(t, "child", signal);
    assert.equal(child.cause?.signal ?? null, null, `${signal}: its shell lived to exit`);
    assert.ok(child.cause?.code > 128, `${signal}: exit ${child.cause?.code}`);
    assert.equal(stopSignalled(child), true, `${signal} to the child: ${child.message}`);
    // Wrapped as a pane's step before its session is (PaneUnprepared), still read through its cause.
    assert.equal(stopSignalled(new PaneUnprepared(child)), true);
  }
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    const shell = await signalledStep(t, "shell", signal);
    assert.deepEqual([shell.cause?.signal, shell.cause?.killed], [signal, false], shell.message);
    assert.equal(stopSignalled(shell), true, `${signal} to the shell: ${shell.message}`);
  }
});

test("a step's own failure is never the stop's: its timeout, a SIGKILL, an exit of its own", { timeout: 30_000 }, async (t) => {
  const timedOut = await failed(codexOnRunner("sleep 60", 200));
  assert.deepEqual([timedOut.cause?.signal, timedOut.cause?.killed], ["SIGTERM", true], "execFile's timeout kills with SIGTERM, marked killed");
  assert.equal(stopSignalled(timedOut), false);
  assert.equal(stopSignalled(await signalledStep(t, "child", "SIGKILL")), false);
  const exited = await failed(codexOnRunner("echo 'the pinned Codex could not be put in place' >&2; exit 6"));
  assert.match(exited.message, /^Codex \S+ on the runner: the pinned Codex could not be put in place$/);
  assert.equal(stopSignalled(exited), false);
  assert.equal(stopSignalled(new Error("Terminated")), false, "never read off the words");
});

test("a pane's step before its session that fails is the harness not available here, unless what it threw has a class of its own", () => {
  assert.equal(failureOf(new PaneUnprepared(new Error("Codex 0.172.0 on the runner: exit 4")), "harness_error"), "harness_install");
  assert.equal(failureOf(new Error("Codex's session ended"), "harness_error"), "harness_error");
  const installCode = Object.assign(new Error("agy is not installed"), { code: "AGY_NOT_INSTALLED" });
  assert.equal(failureOf(new PaneUnprepared(installCode), "harness_error"), "harness_install");
  assert.equal(new PaneUnprepared("words").message, "words");
});
