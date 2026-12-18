// A pane's tool bridge (runner/pane-bridge.ts) and the two clients a CLI that keeps no tools of agentrun's reaches it by:
// the shell prefix Claude Code's Bash runs through (runner/pane-sh.ts) and the pane MCP server's sandbox tools
// (runner/pane-mcp.ts, pi's read, write and edit). The sandbox is the stand-in whose process calls run real programs on
// this machine over a folder bound at /workspace (workspace-fake-processes.mjs).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";

const { boxWork, startPaneBridge } = await import("../dist/runner/pane-bridge.js");
const { boxExec } = await import("../dist/runner/pi-box.js");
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

// The first command gets no start reply. Subsequent commands identify the sandbox they used.
async function unanswered(t, release, next) {
  const { computeMeter } = await import("../dist/compute-cost.js");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const clock = activityClock();
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const calls = [];
  const stops = [];
  const drops = [];
  let made = 0;
  const box = sharedBox(async () => {
    const id = ++made;
    const meter = computeMeter({ env: {}, ledger: {}, every: () => () => stops.push([id, Date.now()]) });
    await meter.start("archil", String(id), { cpus: 2, memoryMb: 4096, gpuType: null, gpuCount: null, diskGb: null });
    return {
      client: { async call(method) {
        if (method === "process.start") {
          calls.push(id);
          if (calls.length === 1) {
            started.resolve();
            return pending.promise;
          }
          await next?.();
          return { ok: true, value: { id: "next" } };
        }
        if (method === "process.read") return { ok: true, value: { data: "", nextOffset: 0, exited: true } };
        assert.equal(method, "process.wait");
        return { ok: true, value: { running: false, exitCode: 0 } };
      } },
      release: async () => {
        drops.push([id, Date.now()]);
        await release?.promise;
        await meter.stopAll();
      },
    };
  }, 60_000, clock);
  t.after(() => {
    pending.resolve({ ok: false, error: { message: "test ended" } });
    release?.resolve();
    return box.drop("test done");
  });
  const { bridge } = await bridged(t, { box, clock });
  return { box, clock, env: bridge.env, started: started.promise, calls, drops, stops, made: () => made };
}

async function piCommand(env) {
  const { sandboxBash } = await import("../dist/runner/pi-pane-extension.js");
  const out = [];
  const { exitCode } = await sandboxBash(undefined, env).exec("true", "/workspace", { onData: (data) => out.push(data) });
  return { code: exitCode, out: Buffer.concat(out).toString(), warned: "" };
}

function backgroundCommand(env) {
  const prefix = fileURLToPath(new URL("../dist/runner/pane-sh.js", import.meta.url));
  return new Promise((resolve) => {
    execFile(process.execPath, [prefix, "true"], { env }, (error, out, warned) => resolve({ code: error?.code ?? 0, out, warned }));
  });
}

for (const [caller, run] of [["pi bash without a timeout", piCommand], ["a background Claude Code command through pane-sh", backgroundCommand]]) {
  test(`${caller} ends an unanswered start and stops the idle sandbox at the deadline`, { timeout: 10_000 }, async (t) => {
    const { env, clock, started, calls, stops } = await unanswered(t);
    const running = run(env);
    running.catch(() => undefined);
    await started;
    t.mock.timers.tick(29_999);
    await new Promise(setImmediate);
    assert.ok(clock.busy());
    assert.deepEqual(stops, []);
    t.mock.timers.tick(1);
    await new Promise(setImmediate);
    assert.deepEqual({ busy: clock.busy(), stops }, { busy: false, stops: [[1, 30_000]] });
    const result = await running;
    assert.equal(result.code, 124);
    assert.match(result.out, /timed out.*may have run/i);
    assert.equal(result.warned, "");
    assert.deepEqual(calls, [1]);
  });
}

for (const when of ["at idle", "at drop"]) test(`a new command during deadline release waits for confirmed deletion and runs on a fresh sandbox (${when})`, { timeout: 10_000 }, async (t) => {
  const deleted = Promise.withResolvers();
  const { box, env, started, calls, drops, stops, made, clock } = await unanswered(t, deleted);
  const first = sh(env, "first");
  await started;
  let second;
  const admit = () => { second = boxWork(box, clock, (client) => boxExec(client, "second", "/workspace", () => {})); };
  // Race both edges: queued when work ends and reentrant as the sandbox's users hear it is going away.
  if (when === "at idle") {
    const off = clock.onWork(() => { off(); queueMicrotask(admit); });
  } else await box.get(admit);
  t.mock.timers.tick(30_000);
  await new Promise(setImmediate);
  assert.deepEqual(drops, [[1, 30_000]]);
  assert.equal((await first).code, 124);
  assert.ok(second);
  assert.equal(made(), 1);
  assert.deepEqual(calls, [1]);
  t.mock.timers.tick(12_345);
  assert.deepEqual(stops, []);
  deleted.resolve();
  assert.equal(await second, 0);
  assert.deepEqual(calls, [1, 2]);
  assert.deepEqual(stops, [[1, 42_345]]);
});

test("a start deadline on a lost sandbox leaves its replacement alone", { timeout: 10_000 }, async (t) => {
  const { box, env, started, drops, clock } = await unanswered(t);
  const first = sh(env, "first");
  await started;
  await box.drop("sandbox lost");
  const replacement = await box.get(() => undefined);
  t.mock.timers.tick(30_000);
  await new Promise(setImmediate);
  assert.equal(clock.busy(), false);
  assert.equal((await first).code, 124);
  assert.deepEqual(drops, [[1, 0]]);
  assert.equal(await box.get(() => undefined), replacement);
});

test("a start deadline leaves another command using the same sandbox alone", { timeout: 10_000 }, async (t) => {
  const waiting = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { env, started, calls, drops, clock } = await unanswered(t, undefined, () => {
    waiting.resolve();
    return resume.promise;
  });
  const first = sh(env, "first");
  t.after(() => resume.resolve());
  await started;
  t.mock.timers.tick(25_000);
  const second = sh(env, "second");
  await waiting.promise;
  t.mock.timers.tick(5_000);
  await new Promise(setImmediate);
  assert.deepEqual(calls, [1, 1]);
  const late = new Promise((resolve) => AbortSignal.timeout(1_500).addEventListener("abort", () => resolve({ code: "pending" })));
  assert.equal((await Promise.race([first, late])).code, 124);
  assert.ok(clock.busy());
  assert.deepEqual(drops, []);
  resume.resolve();
  assert.equal((await second).code, 0);
  assert.deepEqual(drops, []);
});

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
