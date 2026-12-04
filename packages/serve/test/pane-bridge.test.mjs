// A pane's tool bridge (runner/pane-bridge.ts) and the two clients a CLI that keeps no tools of agentrun's reaches it by:
// the shell prefix Claude Code's Bash runs through (runner/pane-sh.ts) and the pane MCP server's sandbox tools
// (runner/pane-mcp.ts, pi's read, write and edit). The sandbox is the stand-in whose process calls run real programs on
// this machine over a folder bound at /workspace (workspace-fake-processes.mjs).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";

const { startPaneBridge } = await import("../dist/runner/pane-bridge.js");
const { commandOf, runInBox } = await import("../dist/runner/pane-sh.js");
const { startPaneMcp, SANDBOX_TOOLS } = await import("../dist/runner/pane-mcp.js");
const { sharedBox } = await import("../dist/runner/codex-attach.js");
const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
const pi = await import("@earendil-works/pi-coding-agent");

/** A sandbox over a folder of the test's, shared as a session's is, the bridge before it; each touch counted. */
async function bridged(t, extra = {}) {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pane-bridge-"));
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pane-bridge-private-"));
  t.after(() => (rmSync(root, { recursive: true, force: true }), rmSync(dir, { recursive: true, force: true })));
  const computer = realProcesses(fakeComputer(root), root);
  let made = 0;
  const box = sharedBox(async () => ((made += 1), { client: computer.client, release: async () => undefined }), 60_000);
  const touches = { start: 0, end: 0 };
  const bridge = await startPaneBridge({ box, dir, touch: { start: () => (touches.start += 1), end: () => (touches.end += 1) }, ...extra });
  t.after(async () => (await bridge.close(), await box.drop("the test's end")));
  return { root, dir, bridge, computer, touches, made: () => made };
}

/** What runInBox writes and warns, and its code. */
async function sh(env, command, signal = new AbortController().signal) {
  const out = [];
  const warned = [];
  const code = await runInBox(command, env, (data) => out.push(data), (text) => warned.push(text), signal);
  return { code, out: Buffer.concat(out).toString("utf8"), warned: warned.join("") };
}

test("the shell prefix: a command runs in the sandbox's /workspace, its output written as it comes and its exit code the prefix's; the bridge's command hook is applied first", async (t) => {
  const { root, bridge, touches, made } = await bridged(t, { command: (command) => `echo HOOKED; ${command}` });
  writeFileSync(join(root, "here.txt"), "in the box\n");
  const ran = await sh(bridge.env, "cat here.txt; printf 'err\\n' >&2; exit 7");
  assert.equal(ran.code, 7);
  assert.equal(ran.out, "HOOKED\nin the box\nerr\n", "the hook's line first; stderr is the output too, as a terminal shows it");
  assert.equal(ran.warned, "");
  assert.equal(made(), 1, "the sandbox got when the first command needed it");
  assert.deepEqual(touches, { start: 1, end: 1 }, "the pane in use while it ran");
  const ok = await sh(bridge.env, "pwd >/dev/null; echo done");
  assert.deepEqual([ok.code, ok.out], [0, "HOOKED\ndone\n"]);
  assert.equal(made(), 1, "the same sandbox");
});

test("the shell prefix: Claude Code's invocation is its one argument (or a shell's -c); no bridge, a refused token or a bridge gone is 126 with why; a stop kills the sandbox's process", async (t) => {
  assert.equal(commandOf(["source ~/.snapshot && eval 'ls' < /dev/null"]), "source ~/.snapshot && eval 'ls' < /dev/null");
  assert.equal(commandOf(["-c", "ls -la"]), "ls -la");
  assert.equal(commandOf(["ls", "-la"]), "ls -la");
  assert.equal(commandOf(["-l", "-c", "echo hi"]), "echo hi", "a shell's call with its options before -c (a CLI's $SHELL)");
  assert.equal(commandOf(["-c", "echo hi", "sh", "x"]), "echo hi");

  const none = await sh({}, "true");
  assert.equal(none.code, 126);
  assert.match(none.warned, /no sandbox to run the command in/);

  const { dir, bridge } = await bridged(t);
  const wrong = join(dir, "wrong-token");
  writeFileSync(wrong, "not-the-token");
  const refused = await sh({ ...bridge.env, AGENTRUN_PANE_BRIDGE_TOKEN_FILE: wrong }, "true");
  assert.equal(refused.code, 126);
  assert.match(refused.warned, /answered 401/);

  // A command that would run on: the stop ends the request, and the bridge kills it in the sandbox.
  const stop = new AbortController();
  const out = [];
  const running = runInBox("echo PID=$$; exec sleep 300", bridge.env, (data) => out.push(data), () => undefined, stop.signal);
  let pid;
  for (let i = 0; i < 500 && !pid; i += 1) {
    pid = Number(/PID=(\d+)/.exec(Buffer.concat(out).toString())?.[1]) || undefined;
    if (!pid) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(pid, "the command started");
  stop.abort(new Error("SIGTERM"));
  assert.equal(await running, 130, "a stopped command's code, as a shell's on an interrupt");
  const gone = () => {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    try {
      return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").startsWith("Z");
    } catch {
      return true;
    }
  };
  for (let i = 0; i < 300 && !gone(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(gone(), `the sandbox's process ${pid} killed`);

  await bridge.close();
  const closed = await sh(bridge.env, "true");
  assert.equal(closed.code, 126);
  assert.match(closed.warned, /could not be reached/);
});

async function connect(t, mcp) {
  const client = new Client({ name: "pane-bridge-test", version: "1.0.0" }, { capabilities: {} });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.url), { requestInit: { headers: { authorization: `Bearer ${mcp.token}` } } }));
  t.after(() => client.close());
  return client;
}

test("the MCP server's sandbox tools are pi's read, write and edit (bash only when asked), in pi's words, each run in the sandbox; a path under the CLI's own folder is the same path under /workspace", { timeout: 120_000 }, async (t) => {
  const { root, bridge } = await bridged(t);
  const journal = [];
  const cwd = "/runner/pane-workspace";
  const mcp = await startPaneMcp({ sandbox: { env: bridge.env, cwd }, journal: async (kind, data) => void journal.push({ kind, data }), redact: (text) => text });
  t.after(() => mcp.close());
  assert.deepEqual([...mcp.tools], [...SANDBOX_TOOLS]);
  const client = await connect(t, mcp);
  const listed = (await client.listTools()).tools;
  assert.deepEqual(listed.map((tool) => tool.name).sort(), ["edit", "read", "write"]);
  const words = { read: pi.createReadToolDefinition("/workspace"), write: pi.createWriteToolDefinition("/workspace"), edit: pi.createEditToolDefinition("/workspace") };
  for (const tool of listed) assert.equal(tool.description, words[tool.name].description, `${tool.name}: pi's own words`);

  const wrote = await client.callTool({ name: "write", arguments: { path: `${cwd}/src/new.txt`, content: "alpha\nbeta\n" } });
  assert.ok(!wrote.isError, JSON.stringify(wrote.content));
  assert.equal(readFileSync(join(root, "src", "new.txt"), "utf8"), "alpha\nbeta\n", "the CLI's path, written under /workspace");
  const edited = await client.callTool({ name: "edit", arguments: { path: "src/new.txt", edits: [{ oldText: "beta", newText: "gamma" }] } });
  assert.ok(!edited.isError, JSON.stringify(edited.content));
  assert.equal(readFileSync(join(root, "src", "new.txt"), "utf8"), "alpha\ngamma\n", "a relative path is the workspace's");
  const read = await client.callTool({ name: "read", arguments: { path: "/workspace/src/new.txt" } });
  assert.match(read.content[0].text, /alpha\ngamma/);
  const missing = await client.callTool({ name: "read", arguments: { path: `${cwd}/nope.txt` } });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /nope\.txt/);
  assert.deepEqual(journal.filter((e) => e.kind === "agentrun.call.start").map((e) => e.data.tool), ["sandbox.write", "sandbox.edit", "sandbox.read", "sandbox.read"], "each sandbox call journaled on the run, as the server's web calls are");

  const withBash = await startPaneMcp({ sandbox: { env: bridge.env, bash: true }, journal: async () => undefined, redact: (text) => text });
  t.after(() => withBash.close());
  const second = await connect(t, withBash);
  assert.deepEqual((await second.listTools()).tools.map((tool) => tool.name).sort(), ["bash", "edit", "read", "write"]);
  const ran = await second.callTool({ name: "bash", arguments: { command: "cat src/new.txt | wc -l" } });
  assert.match(ran.content[0].text, /^\s*2\s*$/m);
});

test("the sandbox's calls are journaled on the run (input and output redacted, output cut at its bound, how long it took) and told as events; Claude Code's own Bash through the bridge is too, a pi tool's is not", { timeout: 120_000 }, async (t) => {
  const journal = [];
  const events = [];
  const tools = (name) => (events.push({ name, phase: "start" }), (ok) => events.push({ name, phase: "end", ok }));
  const { root, bridge } = await bridged(t, { journal: async (kind, data) => void journal.push({ kind, data }), redact: (text) => text.replaceAll("SECRET-1", "[redacted]"), events: { toolStart: (_id, name) => tools(name) } });
  writeFileSync(join(root, "big.txt"), `SECRET-1\n${"x".repeat(20_000)}\n`);
  const mcp = await startPaneMcp({ sandbox: { env: bridge.env, bash: true }, journal: async (kind, data) => void journal.push({ kind, data }), redact: (text) => text.replaceAll("SECRET-1", "[redacted]"), events: { toolStart: (_id, name) => tools(name) } });
  t.after(() => mcp.close());
  const client = await connect(t, mcp);
  await client.callTool({ name: "read", arguments: { path: "big.txt" } });
  await client.callTool({ name: "read", arguments: { path: "nope.txt" } });
  await client.callTool({ name: "bash", arguments: { command: "echo SECRET-1 >/dev/null; echo ran" } });

  const starts = journal.filter((e) => e.kind === "agentrun.call.start");
  const ends = journal.filter((e) => e.kind === "agentrun.call.end");
  assert.deepEqual(starts.map((e) => [e.data.tool, e.data.replaySafe]), [["sandbox.read", true], ["sandbox.read", true], ["sandbox.bash", false]], "a read is safe to run again, a command is not");
  assert.deepEqual(ends.map((e) => e.data.callId), starts.map((e) => e.data.callId));
  assert.deepEqual(ends.map((e) => e.data.status), ["done", "failed", "done"]);
  for (const end of ends) assert.ok(Number.isInteger(end.data.ms) && end.data.ms >= 0, `${end.data.callId}: how long it took`);
  assert.ok(ends[0].data.output.length < 5_000, `the output journaled is cut: ${ends[0].data.output.length}`);
  assert.match(ends[0].data.output, /^\[redacted\]/);
  assert.match(ends[0].data.output, /more characters not journaled\)$/);
  assert.match(starts[2].data.input.command, /echo \[redacted\] >/);
  assert.deepEqual(events, [
    { name: "sandbox.read", phase: "start" }, { name: "sandbox.read", phase: "end", ok: true },
    { name: "sandbox.read", phase: "start" }, { name: "sandbox.read", phase: "end", ok: false },
    { name: "sandbox.bash", phase: "start" }, { name: "sandbox.bash", phase: "end", ok: true },
  ], "the MCP server's calls alone: the bridge operations under them are not told again");

  journal.length = 0;
  events.length = 0;
  const ran = await sh(bridge.env, "echo SECRET-1; exit 3");
  assert.equal(ran.code, 3);
  assert.deepEqual(journal.map((e) => [e.kind, e.data.tool ?? e.data.status]), [["agentrun.call.start", "Bash"], ["agentrun.call.end", "failed"]], "Claude Code's Bash, as Claude names it; a non-zero exit is a failed call");
  assert.equal(journal[0].data.input.command, "echo [redacted]; exit 3");
  assert.equal(journal[1].data.output, "[redacted]\n");
  assert.equal(journal[1].data.exitCode, 3);
  assert.deepEqual(events, [{ name: "Bash", phase: "start" }, { name: "Bash", phase: "end", ok: false }]);
});

test("a sandbox call is journaled before it runs: a start entry that can't be written stops it; an end entry that can't be written leaves its answer as it was", { timeout: 120_000 }, async (t) => {
  const { root, bridge } = await bridged(t);
  const failing = (kind) => async (k) => {
    if (k === kind) throw new Error("the journal is down");
  };
  const noStart = await startPaneMcp({ sandbox: { env: bridge.env }, journal: failing("agentrun.call.start"), redact: (text) => text });
  t.after(() => noStart.close());
  const stopped = await (await connect(t, noStart)).callTool({ name: "write", arguments: { path: "never.txt", content: "x" } });
  assert.equal(stopped.isError, true);
  assert.throws(() => readFileSync(join(root, "never.txt")), /ENOENT/, "not journaled, not run");

  const noEnd = await startPaneMcp({ sandbox: { env: bridge.env }, journal: failing("agentrun.call.end"), redact: (text) => text });
  t.after(() => noEnd.close());
  const wrote = await (await connect(t, noEnd)).callTool({ name: "write", arguments: { path: "made.txt", content: "y" } });
  assert.ok(!wrote.isError, `the call ran, so its answer is the call's: ${JSON.stringify(wrote.content)}`);
  assert.equal(readFileSync(join(root, "made.txt"), "utf8"), "y");
});
