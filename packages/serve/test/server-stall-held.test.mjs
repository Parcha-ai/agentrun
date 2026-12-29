// A server whose event loop is held and never comes back says so while it is held: its stall watch's worker writes the
// line to the server's own stdout (stall-profile.ts heldFd), since the held thread can't, and whatever then ends the
// process leaves the line written. A JavaScript loop is named by its function. A thread asleep in a call names no
// function V8 can see, so the line says where the kernel has it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const HOLD = pathToFileURL(fileURLToPath(new URL("./fixtures/server-hold.mjs", import.meta.url))).href;

/** The stall lines a real server writes within `ms` of its loop being held as `kind`, the loop held all the while. */
async function heldServer(t, kind, { unfinished = [], ms = 40_000 } = {}) {
  const data = mkdtempSync(join(tmpdir(), "stall-held-"));
  const child = spawn(process.execPath, ["--import", HOLD, CLI, "--data", data, "--port", "0", "--no-runner"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: data, HOLD_KIND: kind, AGENTRUN_TELEMETRY: "0" },
  });
  const exited = new Promise((resolve) => child.on("exit", (_code, signal) => resolve(signal)));
  t.after(async () => {
    child.kill("SIGKILL");
    await exited;
    rmSync(data, { recursive: true, force: true });
  });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (out += chunk));
  const said = () => out.split("\n").filter((line) => / event=server_stall_profile /.test(line));
  for (const end = Date.now() + 60_000; !out.includes("agentrun-serve on ") && Date.now() < end; ) await sleep(50);
  assert.match(out, /agentrun-serve on /, "the server started");
  // The watch up and beating, and the start's own work over.
  await sleep(2_000);
  const base = /agentrun-serve on (http:\S+)/.exec(out)[1].replace(/\/v2\/?$/, "");
  const token = /^AGENTRUN_API_KEY=(\S+)/m.exec(out)[1];
  // Each a request whose body never comes to its end, so it is under way until the server is gone.
  for (const path of unfinished) {
    const req = request(`${base}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": "100" } });
    req.on("error", () => undefined);
    req.write("{");
  }
  await sleep(1_000);
  const before = said().length;
  child.kill("SIGUSR2");
  for (const end = Date.now() + ms; said().length === before && Date.now() < end; ) await sleep(50);
  // A second line for the same hold would come within this wait.
  await sleep(1_000);
  assert.equal(child.exitCode, null, "the server is still there, its loop held");
  return said().slice(before);
}

test("a server held for good in a JavaScript loop names the function while it is held", { timeout: 150_000 }, async (t) => {
  const lines = await heldServer(t, "js");
  assert.equal(lines.length, 1, `one line a hold: ${JSON.stringify(lines)}`);
  assert.match(lines[0], / started_after_ms=\d+ samples=\d+ top1="\d+% [^"]*server-hold\.mjs:\d+[^"]*"/);
  assert.match(lines[0], / still_held=1 held_ms=\d+ .*level=warn$/);
});

test("a server held for good in a call that uses no CPU, one V8 can interrupt, names the function while it is held", { timeout: 150_000 }, async (t) => {
  const lines = await heldServer(t, "asleep");
  assert.equal(lines.length, 1, `one line a hold: ${JSON.stringify(lines)}`);
  assert.match(lines[0], / top1="\d+% [^"]*server-hold\.mjs:\d+[^"]*" .*still_held=1 held_ms=\d+ /);
});

test("a server held for good in a native call says so while it is held, where the kernel has it, and the requests under way by route, never by path", { timeout: 150_000 }, async (t) => {
  const lines = await heldServer(t, "native", { unfinished: ["/v2/runs?q=private-word"] });
  assert.equal(lines.length, 1, `one line a hold: ${JSON.stringify(lines)}`);
  assert.match(lines[0], / started_after_ms=\d+ profile=unanswered .*still_held=1 held_ms=\d+ before_doing="[^"]*POST \/v2\/runs \d+ms[^"]*" level=warn$/);
  if (process.platform === "linux") assert.match(lines[0], / thread_state=S thread_wait=\w+ thread_syscall=\w+ /);
  assert.doesNotMatch(lines[0], /private-word/);
});
