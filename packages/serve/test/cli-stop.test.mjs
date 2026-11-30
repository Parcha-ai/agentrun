// The CLI's stop on a signal. A terminal's Ctrl-C reaches the server twice within milliseconds (the terminal's process
// group, and the npx command passing it on): that is one press, and the server drains as on one signal. A second press
// later is a person who wants out now: the server says it stops now, and that the cut runs resume on the next start.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { REPEAT_MS } from "../dist/stop-signals.js";
import { agent, client, FAUX, scratch } from "./support.mjs";

const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
const TOKEN = `ar_test_${"s".repeat(40)}`;

async function until(check, what, ms = 60_000) {
  for (const end = Date.now() + ms; !(await check()); await new Promise((resolve) => setTimeout(resolve, 50))) assert.ok(Date.now() < end, `${what} (not in ${ms} ms)`);
}

/** The CLI on its own data root with one run mid-turn (the faux model waits a minute on its second request), so a stop's
 *  drain (3 s, or `drain`) has a run to wait on. */
async function midTurn(t, drain = "3s") {
  const dir = await scratch(t);
  const data = join(dir, "agents");
  const child = spawn(process.execPath, [CLI, "--data", data, "--port", "0", "--faux", FAUX, "--drain-timeout", drain], { env: { ...process.env, AGENTRUN_ACCOUNTS: "0", AGENTRUN_TOKEN: TOKEN }, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  t.after(() => child.exitCode === null && child.signalCode === null && child.kill("SIGKILL"));
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (out += chunk));
  await until(() => /^Open /m.test(out), `the banner: ${out}`);
  const port = Number(/^agentrun-serve on http:\/\/127\.0\.0\.1:(\d+)\/v2 /m.exec(out)[1]);
  const api = client(`http://127.0.0.1:${port}/v2`, TOKEN);
  assert.equal((await api("POST", "/agents", agent("slow"))).status, 201);
  const signal = join(dir, "asked");
  const run = await api("POST", "/agents/slow/runs", { input: { content: `Write a file, then signal ${signal} and wait.` } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await until(() => existsSync(signal), "the run's second request started");
  await rm(signal);
  return { child, exited, data, said: () => out };
}

test("one Ctrl-C that reaches the server twice in a moment drains as one stop: it waits for the run, exits 0 and removes its record", { timeout: 120_000 }, async (t) => {
  const { child, exited, data, said } = await midTurn(t);
  child.kill("SIGINT");
  await new Promise((resolve) => setTimeout(resolve, 5));
  child.kill("SIGINT");
  const end = await exited;
  assert.deepEqual(end, { code: 0, signal: null }, said());
  assert.match(said(), /^agentrun-serve: stopping: waiting up to \d+ s for 1 run to finish its turn$/m);
  assert.equal(said().match(/^SIGINT: stopping, draining 1 run for up to \d+ s$/gm)?.length, 1, `the first press said once, by name: ${said()}`);
  assert.doesNotMatch(said(), /stopping now/);
  assert.equal(existsSync(join(data, ".server.json")), false, "the record is removed");
});

test("a second Ctrl-C a while later stops at once, saying the runs resume on the next start", { timeout: 120_000 }, async (t) => {
  // A 30 s drain: a stop at once ends far inside it, however slow the machine.
  const { child, exited, data, said } = await midTurn(t, "30s");
  child.kill("SIGINT");
  // The second press goes once the server has taken the first (it says it is stopping) and the moment a repeat of that
  // press could be has passed (stop-signals.ts REPEAT_MS), timed from what it said, never from a guess at its speed.
  await until(() => /^agentrun-serve: stopping: waiting up to \d+ s for 1 run/m.test(said()), `the first stop taken: ${said()}`);
  await new Promise((resolve) => setTimeout(resolve, REPEAT_MS + 250));
  const forcedAt = Date.now();
  child.kill("SIGINT");
  const end = await exited;
  assert.ok(Date.now() - forcedAt < 15_000, `it stopped at once, not after the 30 s drain (${Date.now() - forcedAt} ms)`);
  assert.doesNotMatch(said(), /passed its deadline/, "stopped by the press, not by the drain's deadline");
  assert.equal(end.signal, null, "it exits by itself, not by the signal");
  assert.equal(end.code, 130, said());
  assert.match(said(), /^stopping now; runs resume on the next start \(1 was running\)$/m);
  assert.equal(existsSync(join(data, ".server.json")), false, "the record is removed");
});

/** The CLI on a fresh data root, sent `signal` the moment its output first matches `at` (the start still under way, or
 *  its banner just shown): how it ended, its data root and what it said. */
async function signalledAt(t, at, signal = "SIGTERM") {
  const dir = await scratch(t);
  const data = join(dir, "agents");
  const child = spawn(process.execPath, [CLI, "--data", data, "--port", "0", "--faux", FAUX, "--drain-timeout", "3s"], { env: { ...process.env, AGENTRUN_ACCOUNTS: "0", AGENTRUN_TOKEN: TOKEN }, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.on("exit", (code, sig) => resolve({ code, signal: sig })));
  t.after(() => child.exitCode === null && child.signalCode === null && child.kill("SIGKILL"));
  let out = "";
  let sent = false;
  const read = (chunk) => {
    out += chunk;
    if (!sent && at.test(out)) {
      sent = true;
      child.kill(signal);
    }
  };
  child.stdout.on("data", read);
  child.stderr.on("data", read);
  const end = await exited;
  assert.ok(sent, `it never printed ${at}: ${out}`);
  return { end, data, said: out };
}

// A platform's redeploy sends SIGTERM whenever it likes: the moment the banner shows, or while the server still starts.
// The stop is listened for from before the start, so it is the same stop as any other (its drain, exit 0, its record
// removed), never the default end by signal that cuts a run's paid request in flight.
test("a SIGTERM the moment the banner shows is the server's own stop: exit 0, its record removed, never the end by signal", { timeout: 120_000 }, async (t) => {
  const { end, data, said } = await signalledAt(t, /^Open /m);
  assert.deepEqual(end, { code: 0, signal: null }, said);
  assert.equal(said.match(/^SIGTERM: stopping, no runs to drain$/gm)?.length, 1, `the drain shows in the log: ${said}`);
  assert.equal(existsSync(join(data, ".server.json")), false, "the record is removed");
});

test("a SIGTERM while the server still starts is kept and runs once the start is done: exit 0, never the end by signal", { timeout: 120_000 }, async (t) => {
  // The seal key's line is said as the store opens, before the server listens.
  const { end, data, said } = await signalledAt(t, /made a new seal key/);
  assert.deepEqual(end, { code: 0, signal: null }, said);
  assert.equal(said.match(/^SIGTERM: stopping, no runs to drain$/gm)?.length, 1, `the kept signal said once: ${said}`);
  assert.equal(existsSync(join(data, ".server.json")), false, "the record is removed");
});
