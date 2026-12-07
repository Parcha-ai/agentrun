// The no-hook state (launch-hook-off.ts): an API-only server with no launch hook hands its host nothing, and its start
// says so once, in one line at error level naming each decision and the two settings; capabilities'
// features.launch_hook says whether the hook is set. A server with the hook (the hosted one) says nothing and reads
// true, and a server that is not API-only (the local CLI) says nothing.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { FAUX, printed, scratch, serve } from "./support.mjs";

const { mintSecret } = await import("../dist/standard-webhooks.js");
const { HOOK_DECISIONS, LAUNCH_HOOK_OFF, launchHookOffLine } = await import("../dist/launch-hook-off.js");

const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
const TOKEN = `ar_test_${"k".repeat(40)}`;
// The start reads the hook's settings and never calls it, so nothing listens here.
const HOOK = { url: "http://127.0.0.1:9/agentrun/firings", secret: mintSecret() };
// Each start: API-only with no hook, API-only with its hook (as hosted), not API-only with none (the local CLI's), and
// not API-only with a hook.
const STARTS = [{ apiOnly: true }, { apiOnly: true, launchHook: HOOK }, {}, { launchHook: HOOK }];
const named = (options) => JSON.stringify({ ...options, launchHook: Boolean(options.launchHook) });
const offLines = (lines) => lines.filter((line) => line.includes(`event=${LAUNCH_HOOK_OFF} `));

test("the line is said only for an API-only server with no hook: at error level, naming each decision, the switch and both settings", () => {
  assert.deepEqual(HOOK_DECISIONS.map((one) => one.id), ["trigger_firings", "workspace_scans", "learning"]);
  const line = launchHookOffLine(true, false);
  assert.match(line, /^at=\S+ event=launch_hook_off level=error off=trigger_firings,workspace_scans,learning line="/);
  for (const words of ["AGENTRUN_API_ONLY=1", "AGENTRUN_LAUNCH_HOOK_URL", "AGENTRUN_LAUNCH_HOOK_SECRET", ...HOOK_DECISIONS.map((one) => `${one.id}: ${one.without}`)]) assert.ok(line.includes(words), `${words}: ${line}`);
  assert.deepEqual([launchHookOffLine(true, true), launchHookOffLine(false, false), launchHookOffLine(false, true)], [undefined, undefined, undefined]);
});

test("a server's start says the no-hook state once when it is API-only with no hook, and never otherwise; capabilities' features.launch_hook is whether the hook is set", { timeout: 120_000 }, async (t) => {
  for (const [i, options] of STARTS.entries()) {
    const lines = [];
    const { api, stop } = await serve(t, { runner: false, log: (line) => lines.push(line), ...options });
    const said = offLines(lines);
    assert.equal(said.length, i === 0 ? 1 : 0, `${named(options)}: ${lines.join("\n")}`);
    if (i === 0) assert.match(said[0], / level=error off=trigger_firings,workspace_scans,learning /);
    const answer = await api("GET", "/capabilities");
    assert.equal(answer.status, 200, named(options));
    assert.equal(answer.body.features.launch_hook, options.launchHook !== undefined, named(options));
    await stop();
  }
});

/** The CLI started on a fresh data directory with `extra` in its environment, stopped with the test: what it printed by
 *  its banner, stdout and stderr both. */
async function cliStart(t, extra) {
  const data = join(await scratch(t), "agents");
  const { AGENTRUN_PUBLIC_URL: _, RENDER_EXTERNAL_URL: __, AGENTRUN_API_ONLY: ___, AGENTRUN_LAUNCH_HOOK_URL: ____, AGENTRUN_LAUNCH_HOOK_SECRET: _____, ...inherited } = process.env;
  // An API-only start needs the Archil settings (runner/local-run-folders.ts): a region serve knows is enough, and no run
  // runs here.
  const archil = extra.AGENTRUN_API_ONLY ? { AGENTRUN_ARCHIL_REGION: "aws-us-east-1" } : {};
  const child = spawn(process.execPath, [CLI, "--data", data, "--port", "0", "--faux", FAUX], { env: { ...inherited, AGENTRUN_TOKEN: TOKEN, ...archil, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  child.stderr.on("data", (chunk) => (err += chunk));
  const exited = new Promise((resolve) => child.once("exit", resolve));
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await exited;
  });
  const out = await printed(child, /^agentrun-serve on http:\/\/127\.0\.0\.1:\d+\/v2 /m);
  return `${out}\n${err}`;
}

test("the CLI: an API-only start with no hook prints the line once; the same start with the hook (as hosted) and a local start print none", { timeout: 120_000 }, async (t) => {
  const apiOnlyNoHook = await cliStart(t, { AGENTRUN_API_ONLY: "1" });
  assert.equal(offLines(apiOnlyNoHook.split("\n")).length, 1, apiOnlyNoHook);
  assert.match(apiOnlyNoHook, /event=launch_hook_off level=error off=trigger_firings,workspace_scans,learning /);
  const hosted = await cliStart(t, { AGENTRUN_API_ONLY: "1", AGENTRUN_LAUNCH_HOOK_URL: HOOK.url, AGENTRUN_LAUNCH_HOOK_SECRET: HOOK.secret });
  assert.equal(offLines(hosted.split("\n")).length, 0, hosted);
  const local = await cliStart(t, {});
  assert.equal(offLines(local.split("\n")).length, 0, local);
  assert.ok(!local.includes("launch_hook_off"), local);
});
