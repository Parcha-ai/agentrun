// EXPERIMENTAL (runner/pty-pane.ts): a PTY pane's model proxy takes its key from the pane's own CLI alone. Another local
// process that holds the key (read from the CLI's environment) is refused where the host enforces the proxy's peer check
// (AGENTRUN_MODEL_PROXY_PEER_CHECK=enforce), whether the CLI runs on its own or in the pane's jail, which starts it as
// its child; the CLI itself is answered either way. Real pseudo-terminals, a stand-in CLI (fixtures/pane-proxy-caller.mjs)
// and the fake Anthropic API behind the proxy. Linux alone: the check reads /proc.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { endsWith } from "./fixtures/endings.mjs";

const { startPtyPane } = await import("../dist/runner/pty-pane.js");
const { PTY_WIRE } = await import("../dist/runner/pty-host.js");
const { claudePanePolicy } = await import("../dist/runner/claude-attach.js");
const { CLAUDE_CLI } = await import("../dist/attach-clis.js");
const { jailedProcessOf, paneIsolation } = await import("../dist/runner/pane-jail.js");

const MODEL = "claude-sonnet-5-5";
const CALLER = fileURLToPath(new URL("./fixtures/pane-proxy-caller.mjs", import.meta.url));
const STAND_IN_JAIL = fileURLToPath(new URL("./fixtures/fake-pane-jail.mjs", import.meta.url));
const skip = process.platform !== "linux" ? "the peer check reads Linux's /proc" : false;

const scratch = (t, name) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `${name}-`));
  endsWith(t, () => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
async function until(check, what, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
const answerIn = (file) => until(() => existsSync(file) && readFileSync(file, "utf8") && JSON.parse(readFileSync(file, "utf8")), `an answer in ${file}`);

/** A pane whose terminal runs the stand-in CLI, on a proxy that enforces its peer check; `jail` as the pane takes it. A
 *  viewer attaches, which starts the terminal; the CLI's answer, and the environment it was given. */
async function paneWithCaller(t, jail, { serverFacts = () => ({ host: "127.0.0.1" }), proc, beforeAttach } = {}) {
  const before = process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK;
  process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = "enforce";
  endsWith(t, () => (before === undefined ? delete process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK : (process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = before)));
  const base = scratch(t, "pty-pane-peer");
  const model = await fakeAnthropic({ reply: () => ({ text: "ok" }) });
  endsWith(t, () => model.close());
  const route = { model: MODEL, provider: { api: "anthropic-messages", origin: model.url, credential: () => "provider-key", auth: "x-api-key" } };
  const lines = [];
  let given;
  let starts = 0;
  const pane = await startPtyPane({
    runId: "run-pane-peer",
    serverFacts,
    // In the refusal case, observe a premature launch directly instead of waiting for the CLI to exit.
    ...(beforeAttach ? { spawn: () => { starts++; throw new Error("unexpected terminal start"); } } : {}),
    makeBox: async () => {
      throw new Error("no sandbox in this test");
    },
    dir: join(base, "private"),
    route,
    hooks: { beforeRequest: async () => ({}), afterRequest: async () => undefined },
    hand: { put: async () => true, drop: async () => undefined },
    cli: CLAUDE_CLI,
    tag: "pane-peer",
    jailed: { proc, probe: process.execPath, path: dirname(process.execPath), read: [dirname(process.execPath), dirname(CALLER)], write: [base] },
    policy: () => claudePanePolicy(route, ["Bash"]),
    configure: async ({ proxy }) => async () => {
      // The stand-in jail runs on node from its PATH (#!/usr/bin/env node), and so does the CLI.
      given = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, CALLER_URL: proxy.url, CALLER_KEY: proxy.key, CALLER_MODEL: MODEL, CALLER_OUT: join(base, "cli.json") };
      return { file: process.execPath, args: [CALLER], cwd: base, env: given };
    },
    jail,
    log: (line) => lines.push(line),
  });
  endsWith(t, () => pane.stop());
  beforeAttach?.();
  const ws = new WebSocket(`ws://127.0.0.1:${pane.host.port}`, { headers: { authorization: `Bearer ${pane.host.token}` } });
  endsWith(t, () => ws.terminate());
  await once(ws, "open");
  ws.send(JSON.stringify({ t: "hello", v: PTY_WIRE, cols: 100, rows: 30 }));
  if (beforeAttach) {
    const [code] = await once(ws, "close");
    assert.equal(starts, 0);
    assert.equal(code, 1011);
    assert.match(lines.join("\n"), /filesystem isolation/);
    assert.equal(model.messages().length, 0);
    return;
  }
  const cli = await answerIn(join(base, "cli.json")).catch((error) => {
    throw new Error(`${error.message}; the pane said: ${lines.slice(-20).join(" | ")}`);
  });
  return { pane, model, base, given, cli, lines };
}

test("a shared terminal needs filesystem isolation even when only the CLI rules out tier B", { skip, timeout: 30_000 }, async (t) => {
  const serverFacts = () => ({ runner: { placement: "separate" } });
  await assert.rejects(paneWithCaller(t, STAND_IN_JAIL, { serverFacts, proc: "the CLI reads /proc/self" }), /filesystem isolation/);
});

test("a new terminal checks for additional callers since the pane opened", { skip, timeout: 30_000 }, async (t) => {
  let apiKeys = 0;
  await paneWithCaller(t, "/nonexistent/agentrun-jail", {
    serverFacts: () => ({ host: "127.0.0.1", apiKeys }),
    beforeAttach: () => { apiKeys = 1; },
  });
});

/** The stand-in run as another local process (not the pane's), with the CLI's own environment: its answer. */
async function outsider(t, { base, given }) {
  const out = join(base, "outsider.json");
  const child = spawn(process.execPath, [CALLER], { env: { ...given, CALLER_OUT: out }, stdio: "ignore" });
  endsWith(t, () => child.kill("SIGKILL"));
  return answerIn(out);
}

for (const [where, jail] of [["on its own", "/nonexistent/agentrun-jail"], ["in the pane's jail", STAND_IN_JAIL]]) {
  test(`a pane's model proxy answers its CLI, ${where}, and refuses another local process that holds the CLI's key`, { skip, timeout: 120_000 }, async (t) => {
    const run = await paneWithCaller(t, jail);
    assert.equal(run.pane.isolation.tier, jail === STAND_IN_JAIL ? "B" : "none", JSON.stringify(run.pane.isolation));
    assert.equal(run.cli.status, 200, `the CLI is answered: ${JSON.stringify(run.cli)}; ${run.lines.filter((line) => /model/.test(line)).join(" | ")}`);
    const asked = run.model.messages().length;
    const other = await outsider(t, run);
    assert.equal(other.status, 403, `another process with the key is refused: ${JSON.stringify(other)}`);
    assert.equal(run.model.messages().length, asked, "nothing of its request reached the provider");
    assert.ok(run.lines.some((line) => /refused the session's key from a process that is not the session's/.test(line)), "the refusal is logged");
    assert.ok(!run.lines.join("\n").includes(run.given.CALLER_KEY), "never with the key");
  });
}

test("the jail's CLI is its first child: found as it starts, and none once the jail has ended without one", { skip, timeout: 30_000 }, async () => {
  const jail = spawn("/bin/sh", ["-c", "/bin/sleep 30 & /bin/sleep 30 & wait"], { stdio: "ignore" });
  try {
    const found = await jailedProcessOf(jail.pid);
    assert.ok(found, "a child was found");
    assert.equal(Number(readFileSync(`/proc/${found}/stat`, "utf8").split(") ").at(-1).split(" ")[1]), jail.pid, "it is the jail's child");
  } finally {
    jail.kill("SIGKILL");
  }
  // A fork of the jail that runs the jail's own command line (the jail's count of its uid's tasks, before the CLI's
  // fork) is never the CLI, even while it is the only child, and the earliest.
  // The delay is the shell's own loop, so no other child runs meanwhile.
  // In a process group of its own, killed whole at the end: a failure before the shell's own kill would otherwise leave
  // its fork spinning. The fork's loop is bounded too, so even an orphan ends on its own.
  const counting = spawn("/bin/sh", ["-c", "(j=0; while [ $j -lt 20000000 ]; do j=$((j+1)); done) & P=$!; i=0; while [ $i -lt 300000 ]; do i=$((i+1)); done; kill $P; /bin/sleep 30 & wait"], { stdio: "ignore", detached: true });
  try {
    const found = await jailedProcessOf(counting.pid);
    assert.ok(found, "a child was found");
    assert.equal(readFileSync(`/proc/${found}/cmdline`, "latin1"), "/bin/sleep\u000030\u0000", "the child that ran a program of its own");
  } finally {
    process.kill(-counting.pid, "SIGKILL");
  }
  const childless = spawn("/bin/sh", ["-c", "exit 0"], { stdio: "ignore" });
  await once(childless, "exit");
  assert.equal(await jailedProcessOf(childless.pid, 2_000), undefined, "a jail that is gone has no CLI");
});

test("under tier A the pane's isolation names the uid the jail gave its CLI, whose sockets the proxy admits on the key; under tier B none", async (t) => {
  const base = scratch(t, "pane-tier");
  const said = async (line) => {
    const jail = join(base, `jail-${Math.random().toString(36).slice(2)}.sh`);
    writeFileSync(jail, `#!/bin/sh\necho ${JSON.stringify(`agentrun-jail: pane: ${line}`)} >&2\nexit 0\n`, { mode: 0o755 });
    return paneIsolation(jail, { program: process.execPath, args: ["--version"], cwd: base, read: [dirname(process.execPath)] });
  };
  assert.deepEqual(await said("tier A: a uid of its own (4242, its caller's [1000 1000 1000]); Landlock ABI 7; kernel 6.8"), { tier: "A", uid: 4242 });
  assert.deepEqual(await said("tier A+B: a uid of its own (4243) and Landlock's signal scope; Landlock ABI 7"), { tier: "A+B", uid: 4243 });
  assert.deepEqual(await said("tier B: Landlock's signal scope; Landlock ABI 7"), { tier: "B" });
});
