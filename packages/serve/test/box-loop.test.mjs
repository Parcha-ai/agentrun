// The tests' box loop (fixtures/box-loop.mjs) never outlives the test process that started it: a test process killed
// mid-test never runs its t.after, and a loop it left would run on under init, writing for hours.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// A test process: it starts a loop that writes its pid, then waits to be killed.
const CHILD = `
const { boxLoop } = await import(${JSON.stringify(new URL("./fixtures/box-loop.mjs", import.meta.url).href)});
const { readFileSync } = await import("node:fs");
const at = readFileSync(0, "utf8");
boxLoop('echo $$ > "$0"; while :; do sleep 0.05; done', [at]);
setInterval(() => {}, 60_000);
`;

test("a box loop dies with the test process that started it, when that process is killed before its t.after", { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentrun-box-loop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = join(dir, "pid");
  const child = spawn(process.execPath, ["--input-type=module", "-e", CHILD], { stdio: ["pipe", "ignore", "inherit"] });
  child.stdin.end(at);
  const started = Date.now();
  while (!(existsSync(at) && readFileSync(at, "utf8").trim() !== "")) {
    assert.ok(Date.now() - started < 20_000, "the loop started");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const loop = Number(readFileSync(at, "utf8").trim());
  t.after(() => {
    try {
      process.kill(-loop, "SIGKILL");
    } catch {}
  });
  assert.ok(alive(loop), "the loop runs while its test process does");
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await exited;
  const killed = Date.now();
  while (alive(loop) && Date.now() - killed < 10_000) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(alive(loop), false, `the loop (pid ${loop}) is gone ${Date.now() - killed} ms after its test process was killed`);
});
