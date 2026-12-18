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
const { activityClock } = await import("../dist/runner/activity-clock.js");
const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
const pi = await import("@earendil-works/pi-coding-agent");

/** A sandbox over a folder of the test's, shared as a session's is, the bridge before it; each start and end of work on
 *  the session's clock counted. */
async function bridged(t, extra = {}) {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pane-bridge-"));
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pane-bridge-private-"));
  t.after(() => (rmSync(root, { recursive: true, force: true }), rmSync(dir, { recursive: true, force: true })));
  const computer = realProcesses(fakeComputer(root), root);
  let made = 0;
  const clock = activityClock();
  const box = sharedBox(async () => ((made += 1), { client: computer.client, release: async () => undefined }), 60_000, clock);
  const touches = { start: 0, end: 0 };
  clock.onWork((working) => (working ? (touches.start += 1) : (touches.end += 1)));
  const bridge = await startPaneBridge({ box, dir, clock, ...extra });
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

for (const stall of ["process.start", "process.read"]) test(`aborting /exec releases the idle sandbox and its meter even when ${stall} never answers`, { timeout: 10_000 }, async (t) => {
  const { computeMeter } = await import("../dist/compute-cost.js");
  const stalled = Promise.withResolvers();
  const released = Promise.withResolvers();
  const clock = activityClock();
  const calls = [];
  let metering = false;
  const meter = computeMeter({ env: {}, ledger: {}, every: () => {
    metering = true;
    return () => { metering = false; };
  } });
  const box = sharedBox(async () => {
    await meter.start("archil", "sample", { cpus: 2, memoryMb: 4096, gpuType: null, gpuCount: null, diskGb: null });
    return {
      client: { async call(method) {
        calls.push(method);
        if (method === stall) {
          stalled.resolve();
          return new Promise(() => {});
        }
        return { ok: true, value: { id: "sample" } };
      } },
      release: async () => { await meter.stopAll(); released.resolve(); },
    };
  }, 20, clock);
  t.after(() => box.drop("the test's end"));
  const { bridge } = await bridged(t, { box, clock });
  const stop = new AbortController();
  const running = sh(bridge.env, "true", stop.signal);
  await stalled.promise;
  assert.ok(clock.busy() && metering);
  stop.abort();
  assert.equal((await running).code, 130);
  await Promise.race([released.promise, new Promise((resolve) => setTimeout(resolve, 1_500).unref())]);
  assert.deepEqual({ busy: clock.busy(), metering }, { busy: false, metering: false });
  assert.equal(calls.filter((method) => method === "process.start").length, 1);
  assert.equal(calls.filter((method) => method === "process.signal").length, stall === "process.start" ? 0 : 1);
});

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
  assert.deepEqual(journal, [], "the sandbox's tools are the session's own work, in its conversation: none journaled as a server call");

  const withBash = await startPaneMcp({ sandbox: { env: bridge.env, bash: true }, journal: async () => undefined, redact: (text) => text });
  t.after(() => withBash.close());
  const second = await connect(t, withBash);
  assert.deepEqual((await second.listTools()).tools.map((tool) => tool.name).sort(), ["bash", "edit", "read", "write"]);
  const ran = await second.callTool({ name: "bash", arguments: { command: "cat src/new.txt | wc -l" } });
  assert.match(ran.content[0].text, /^\s*2\s*$/m);
});

/** A raw POST to the bridge: its body written in the pieces given, then ended, or the socket destroyed before the end. */
async function rawPost(bridge, path, pieces, { destroy = false, length } = {}) {
  const { request } = await import("node:http");
  const token = readFileSync(bridge.tokenFile, "utf8");
  const total = length ?? pieces.reduce((n, piece) => n + piece.length, 0);
  return new Promise((resolve) => {
    const req = request(`${bridge.url}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": total } }, (res) => {
      let text = "";
      res.on("data", (data) => (text += data));
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", () => resolve({ error: true }));
    // Each piece its own write, a pause apart, so the bridge reads them apart.
    void (async () => {
      for (const piece of pieces) {
        req.write(piece);
        await new Promise((next) => setTimeout(next, 50));
      }
      if (destroy) req.destroy(), resolve({ destroyed: true });
      else req.end();
    })();
  });
}

test("the bridge: a request whose client goes while its body still arrives ends there, the runner unharmed; a body whose UTF-8 is split between pieces is read whole", async (t) => {
  const { root, bridge } = await bridged(t);
  const rejections = [];
  const seen = (error) => rejections.push(error);
  process.on("unhandledRejection", seen);
  t.after(() => process.off("unhandledRejection", seen));
  assert.deepEqual(await rawPost(bridge, "/write", [Buffer.from('{"path":"/workspace/half.txt","content":"')], { destroy: true, length: 1_000_000 }), { destroyed: true });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(rejections, [], "no rejection left unhandled");
  const body = Buffer.from(JSON.stringify({ path: "/workspace/accent.txt", content: "café ñandú" }), "utf8");
  const split = body.indexOf(Buffer.from("é", "utf8")) + 1;
  const answer = await rawPost(bridge, "/write", [body.subarray(0, split), body.subarray(split)]);
  assert.equal(answer.status, 200);
  assert.match(answer.text, /"done"/);
  assert.equal(readFileSync(join(root, "accent.txt"), "utf8"), "café ñandú", "the content as sent");
});

test("the bridge's /keep is the pane's own keep: asked the path a client names, it answers where that function kept it; its refusal is the request's failure; with no keep there is no /keep", async (t) => {
  const asked = [];
  const { bridge } = await bridged(t, {
    keep: async (from, signal) => {
      asked.push([from, signal instanceof AbortSignal]);
      if (from.endsWith("refused.txt")) throw new Error("only an output file of this CLI's is kept");
      return `/tmp/kept/${from.split("/").at(-1)}`;
    },
  });
  const kept = await rawPost(bridge, "/keep", [Buffer.from(JSON.stringify({ path: "/runner/spill/out-1.txt" }))]);
  assert.equal(kept.status, 200);
  assert.match(kept.text, /"\/tmp\/kept\/out-1\.txt"/, kept.text);
  const refused = await rawPost(bridge, "/keep", [Buffer.from(JSON.stringify({ path: "/runner/spill/refused.txt" }))]);
  assert.match(refused.text, /only an output file of this CLI's is kept/, refused.text);
  assert.deepEqual(asked, [["/runner/spill/out-1.txt", true], ["/runner/spill/refused.txt", true]]);
  const { bridge: none } = await bridged(t);
  assert.equal((await rawPost(none, "/keep", [Buffer.from(JSON.stringify({ path: "/runner/spill/out-1.txt" }))])).status, 404);
});
