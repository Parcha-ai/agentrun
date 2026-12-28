// OpenCode with its network held to the run's own model proxy and tool server, and its own server reached by this process
// alone (harness-opencode/host/egress.ts): the real jail (agentrun-jail) and the pinned OpenCode, the model a scripted fetch.
//
// The jail is a Linux binary built from packages/serve/runas/jail: without it (AGENTRUN_SCRIPT_JAIL_PATH) its rows skip.
// login-egress.test.mjs runs this file where there is one (the CI job that builds it), and there a missing OpenCode fails.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";
import { processAlive } from "@parcha/agentrun-kernel/host";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { findOpenCode } from "../dist/harness-opencode/binary.js";
import { jailed as jailCommand } from "../dist/harness-opencode/host/egress.js";
import { startOpenCodeServer } from "../dist/harness-opencode/host/server.js";
import { openCodeAdapter } from "../dist/harness-opencode/index.js";
import { verifyOpenCodeBinary } from "../dist/harness-opencode/verify.js";

const JAIL = process.env.AGENTRUN_SCRIPT_JAIL_PATH || "/usr/local/bin/agentrun-jail";
const noJail = process.platform !== "linux" ? "needs Linux" : existsSync(JAIL) ? false : `no jail at ${JAIL}`;
const onLinux = { skip: process.platform !== "linux" && "needs Linux", timeout: 60_000 };
const test = (name, fn) => nodeTest(name, { skip: noJail, timeout: 60_000 }, fn);
// The held adapter takes OpenCode by its pinned sha256 alone, and only Linux x64's is pinned.
const testPinned = (name, fn) => nodeTest(name, { skip: noJail || (process.arch !== "x64" && "OpenCode's sha256 is pinned for x64 alone"), timeout: 120_000 }, fn);

const ROOT = mkdtempSync(join(tmpdir(), "agentrun-opencode-egress-"));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const PROBE = fileURLToPath(new URL("./fixtures/opencode-egress-probe.mjs", import.meta.url));
const REFUSED = /^(EACCES|EPERM|EAFNOSUPPORT|ECONNREFUSED|EPROTONOSUPPORT)$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const read = (path) => { try { return readFileSync(path, "utf8"); } catch { return ""; } };
const parentOf = (pid) => { const s = read(`/proc/${pid}/stat`); return Number(s.slice(s.lastIndexOf(")") + 2).split(" ")[1]); };

/** Each OpenCode under a jail that `host` started, with its jail's pid and arguments. */
function held(host = process.pid) {
  return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((name) => {
    const argv = read(`/proc/${name}/cmdline`).split("\0");
    const jail = parentOf(name);
    if (argv[1] !== "serve" || parentOf(jail) !== host) return [];
    let exe;
    try { exe = readlinkSync(`/proc/${jail}/exe`); } catch { return []; }
    return exe === realpathSync(JAIL) ? [{ pid: Number(name), jail, argv, args: read(`/proc/${jail}/cmdline`).split("\0") }] : [];
  });
}
const gone = async (...pids) => {
  for (const end = Date.now() + 5_000; Date.now() < end && pids.some(processAlive); ) await sleep(20);
  return pids.filter(processAlive);
};

/** A connection from this process as any other of the machine makes one, not through the jail. */
const plainConnect = (port, host = "127.0.0.1") => new Promise((resolve) => {
  const socket = connect({ host, port });
  socket.setTimeout(1500, () => (resolve("timeout"), socket.destroy()));
  socket.on("connect", () => (resolve("connected"), socket.destroy()));
  socket.on("error", (error) => resolve(error.code));
});
async function listener(t) {
  const server = createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return server.address().port;
}
async function server(t, options) {
  const stop = new AbortController();
  t.after(() => stop.abort());
  const started = await startOpenCodeServer({ command: process.execPath, args: [], cwd: mkdtempSync(join(ROOT, "cwd-")), env: {}, password: "pw", signal: stop.signal, ...options });
  if (started.kind !== "listening") throw started.error;
  return started.server;
}

test("a program in OpenCode's place, and one it starts, reach the run's model proxy and tool server and nothing any other way, and only this process reaches it", async (t) => {
  const [direct, proxy, tools] = [await listener(t), await listener(t), await listener(t)];
  let heard = 0;
  const udp = createSocket("udp4").on("message", () => heard++);
  await new Promise((resolve) => udp.bind(0, "127.0.0.1", resolve));
  t.after(() => udp.close());
  const start = (egress) => server(t, { args: [PROBE, JSON.stringify({ direct, proxy, tools, udp: udp.address().port, held: Boolean(egress) })], ...(egress ? { egress } : {}) });

  // Without the jail, the same program does each of them: what the rows below refuse is the jail's doing.
  const free = await start();
  const open = (await free.request("GET", "/probe")).body;
  assert.deepEqual([open.direct, open.proxy, open.tools, open.listen, open.listenAll, open.udp], ["connected", "connected", "connected", "listening", "listening", "sent"]);
  assert.ok(heard >= 2, "its datagram and its DNS question arrived");
  assert.equal(await plainConnect(new URL(free.url).port), "connected");

  heard = 0;
  const caged = await start({ jail: JAIL, ports: [proxy, tools] });
  for (const from of ["/probe", "/below"]) {
    const out = (await caged.request("GET", from)).body;
    assert.deepEqual([out.proxy, out.tools], ["connected", "connected"], from);
    for (const way of ["direct", "elsewhere", "elsewhere6", "listen", "listenAll", "listen6", "udp", "dns"]) assert.match(out[way], REFUSED, `${from} ${way}: ${out[way]}`);
    // A port of its own on another address: its socket is held to the loopback device, where nothing answers.
    assert.match(out.proxyPortElsewhere, /^(timeout|EACCES|EPERM|EHOSTUNREACH|ENETUNREACH)$/);
  }
  assert.equal(heard, 0, "no datagram left");
  // Many at once, each a connection of its own.
  const said = await Promise.all(Array.from({ length: 12 }, () => caged.request("GET", "/")));
  assert.deepEqual(said.map((one) => [one.status, one.body.from]), said.map(() => [200, "127.0.0.1"]));
  assert.deepEqual(said[0].body.env.filter((name) => /NODE_CHANNEL/.test(name)), [], "the way in is not named to it");
  assert.equal(await plainConnect(new URL(caged.url).port), "timeout", "another connection to its port gets no answer");
  caged.kill();
  await assert.rejects(caged.request("GET", "/"), /./, "none is made once it ended");
});

const usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
const sse = (n, item) => [
  { type: "response.created", response: { id: `resp_${n}`, object: "response", created_at: 1, model: "gpt-test", status: "in_progress", output: [] } },
  { type: "response.output_item.added", output_index: 0, item: { ...item, ...(item.type === "message" ? { content: [] } : { arguments: "" }) } },
  ...(item.type === "message" ? [{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text }] : []),
  { type: "response.output_item.done", output_index: 0, item },
  { type: "response.completed", response: { id: `resp_${n}`, object: "response", created_at: 1, model: "gpt-test", status: "completed", output: [], usage } },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
const callLookup = { type: "function_call", id: "fc_1", call_id: "call_1", name: "hands_lookup", arguments: '{"q":"x"}', status: "completed" };
const say = (n) => ({ type: "message", id: `msg_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: `said ${n}`, annotations: [] }] });

/** A session whose first answer calls its one tool; `during` runs inside the call. */
async function session(t, { egress = { jail: JAIL }, during = async () => {}, ...more } = {}) {
  // For this test alone: login-egress.test.mjs has tests of its own in this process.
  for (const [name, value] of Object.entries({ AGENTRUN_MODEL_PROXY_PEER_CHECK: "enforce", AGENTRUN_OPENCODE_STANDIN: "1" })) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => (before === undefined ? delete process.env[name] : (process.env[name] = before)));
  }
  const [seen, ran, logged] = [[], [], []];
  const adapter = openCodeAdapter({
    model: "gpt-test",
    provider: { origin: "https://provider.invalid", credential: () => "made-up-provider-key", ...(egress ? { egress } : {}) },
    price: () => null,
    sessionsDir: mkdtempSync(join(ROOT, "sessions-")),
    log: (message, fields) => logged.push(JSON.stringify([message, fields ?? null])),
    fetch: async (_url, init) => {
      seen.push({ body: JSON.parse(init.body), authorization: new Headers(init.headers).get("authorization") });
      return new Response(sse(seen.length, seen.length === 1 ? callLookup : say(seen.length)), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
    ...more,
  });
  const lookup = { name: "lookup", description: "Look a thing up.", inputSchema: { type: "object", properties: { q: { type: "string" } } }, call: async (args) => { ran.push(args); await during(); return { text: "found it" }; } };
  const io = { writer: await memorySessionStore().open("s1"), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} };
  const live = await adapter.open({ key: "s1", label: "root", system: [], tools: [lookup], context: "fresh" }, io);
  t.after(() => live.close().catch(() => {}));
  return { live, seen, ran, logged };
}
const turn = async (s, text) => (await s.live.send(text), s.live.turnEnd());

testPinned("the pinned OpenCode completes a turn with a tool call, and a follow-up, in the jail", async (t) => {
  const found = [];
  const s = await session(t, { during: async () => {
    const [one] = held();
    const [, { url }] = JSON.parse(s.logged.find((line) => line.includes("OpenCode listens")));
    found.push({ ...one, status: read(`/proc/${one.pid}/status`), reached: await plainConnect(new URL(url).port) });
  } });
  assert.deepEqual(await turn(s, "go"), { status: "completed" });
  assert.deepEqual(await turn(s, "again"), { status: "completed" });
  assert.deepEqual(s.ran, [{ q: "x" }]);
  assert.equal(s.seen.length, 3);
  const last = JSON.stringify(s.seen[2].body.input);
  assert.ok(last.includes("found it") && last.includes("again"), "the follow-up, in a jail of its own, has the first turn");
  assert.ok(s.seen.every((one) => one.authorization === "Bearer made-up-provider-key"));
  assert.deepEqual(s.logged.filter((line) => /model_proxy\.peer/.test(line)), [], "the proxy knew the jailed OpenCode for its own");
  assert.equal(found.length, 1);
  const [{ pid, jail, argv, args, status, reached }] = found;
  assert.equal(argv[0], findOpenCode().path);
  assert.match(status, /Seccomp:\t2/);
  assert.equal(args.filter((flag) => flag === "--connect").length, 2, "its two ports");
  assert.ok(!args.join(" ").includes("made-up"));
  assert.equal(reached, "timeout", "no other connection reaches its server");
  await s.live.close();
  assert.deepEqual(await gone(pid, jail), []);
});

testPinned("the pinned OpenCode in the jail still asks its caller for the run's password", async (t) => {
  const home = mkdtempSync(join(ROOT, "home-"));
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, "c"), XDG_DATA_HOME: join(home, "d"), XDG_CACHE_HOME: join(home, "ca"), XDG_STATE_HOME: join(home, "s"), OPENCODE_SERVER_PASSWORD: "right", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1", npm_config_offline: "true" };
  for (const [password, status] of [["right", 200], ["wrong", 401]]) {
    const live = await server(t, { command: findOpenCode().path, args: ["serve", "--hostname", "127.0.0.1", "--port", "0"], env, password, egress: { jail: JAIL, ports: [] } });
    assert.equal((await live.request("GET", "/path")).status, status, password);
    live.kill();
    await live.exited;
  }
});

testPinned("a platform's stop signals to the jail end no turn; an interrupt ends it and leaves nothing running", async (t) => {
  const found = [];
  const s = await session(t, { during: async () => {
    const [one] = held();
    found.push(one);
    for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"]) process.kill(one.jail, signal);
    await sleep(300);
  } });
  assert.deepEqual(await turn(s, "go"), { status: "completed" });
  assert.equal(s.seen.length, 2, "on one OpenCode: nothing was asked again");

  const cut = Promise.withResolvers();
  const stopped = await session(t, { during: async () => { found.push(...held()); cut.resolve(); await sleep(1_000); } });
  await stopped.live.send("go");
  await cut.promise;
  await stopped.live.interrupt();
  assert.equal((await stopped.live.turnEnd()).status, "interrupted");
  await Promise.all([s.live.close(), stopped.live.close()]);
  assert.deepEqual(await gone(...found.flatMap(({ pid, jail }) => [pid, jail])), []);
});

testPinned("a stop signal to OpenCode itself ends its turn in the jail as it does without it", async (t) => {
  const ends = [];
  for (const egress of [undefined, { jail: JAIL }]) {
    const s = await session(t, { egress: egress ?? null, during: async () => {
      const mine = readdirSync("/proc").filter((name) => /^\d+$/.test(name) && read(`/proc/${name}/cmdline`).startsWith(`${findOpenCode().path}\0serve`) && [parentOf(name), parentOf(parentOf(name))].includes(process.pid));
      assert.equal(mine.length, 1);
      process.kill(Number(mine[0]), "SIGTERM");
      await sleep(300);
    } });
    ends.push((await turn(s, "go")).status);
    await s.live.close();
  }
  assert.equal(ends[0], ends[1], ends.join(", "));
});

testPinned("a host that is SIGKILLed leaves neither the jail nor OpenCode behind", async (t) => {
  const script = `
    import { memorySessionStore } from ${JSON.stringify(import.meta.resolve("@parcha/agentrun-kernel/testing"))};
    import { openCodeAdapter } from ${JSON.stringify(new URL("../dist/harness-opencode/index.js", import.meta.url).href)};
    const adapter = openCodeAdapter({ model: "gpt-test", provider: { origin: "https://provider.invalid", credential: () => "made-up", egress: { jail: ${JSON.stringify(JAIL)} } }, sessionsDir: ${JSON.stringify(mkdtempSync(join(ROOT, "orphan-")))}, fetch: () => (console.log("asked"), new Promise(() => {})) });
    const session = await adapter.open({ key: "o", label: "o", system: [], tools: [], context: "fresh" }, { writer: await memorySessionStore().open("o"), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
    await session.send("go");
    setInterval(() => {}, 1000);`;
  const host = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => host.kill("SIGKILL"));
  await new Promise((resolve, reject) => { host.stdout.on("data", (chunk) => String(chunk).includes("asked") && resolve()); host.on("exit", () => reject(new Error("it ended"))); });
  const [one] = held(host.pid);
  assert.ok(one, "OpenCode runs in the jail");
  host.kill("SIGKILL");
  assert.deepEqual(await gone(one.pid, one.jail), []);
});

for (const [why, make, words] of [
  ["refuses", (dir) => { const jail = join(dir, "jail"); writeFileSync(jail, '#!/bin/sh\necho "agentrun-jail: gate: a network-only pane\'s network can\'t be held here: Landlock is below ABI 4; nothing ran" >&2\nexit 126\n', { mode: 0o755 }); return jail; }, /Landlock is below ABI 4; nothing ran/],
  ["is older than --serve", (dir) => { const jail = join(dir, "jail"); writeFileSync(jail, '#!/bin/sh\necho "agentrun-jail: usage: agentrun-jail exec --parent PID -- <program> [args...]" >&2\nexit 2\n', { mode: 0o755 }); return jail; }, /doesn't know --serve/],
  ["is not there", (dir) => join(dir, "no-jail"), /ENOENT/],
]) {
  nodeTest(`a jail that ${why} ends the turn in words, and OpenCode never starts without it`, onLinux, async (t) => {
    const jail = make(mkdtempSync(join(ROOT, "jail-")));
    const mark = join(mkdtempSync(join(ROOT, "mark-")), "started");
    const standIn = { command: process.execPath, args: ["-e", `require("fs").writeFileSync(${JSON.stringify(mark)}, "")`] };
    const refused = await session(t, { egress: { jail }, standIn });
    const end = await turn(refused, "go");
    assert.equal(end.status, "failed");
    assert.match(end.error, /^model_login_egress: /);
    assert.match(end.error, words);
    assert.deepEqual([existsSync(mark), refused.seen.length], [false, 0]);
    await turn(await session(t, { egress: null, standIn }), "go");
    assert.equal(existsSync(mark), true, "positive control: without the hold it starts");
  });
}

nodeTest("a process that never checked OpenCode makes its adapter without starting it outside the jail", { ...onLinux, skip: onLinux.skip || (verifyOpenCodeBinary(findOpenCode(), undefined, { start: false }) instanceof Error && "no pinned OpenCode here") }, () => {
  // Every program a new process starts while it makes the adapter: the functions are replaced before any module binds them.
  const starts = (egress) => {
    const script = `
      import { createRequire, syncBuiltinESMExports } from "node:module";
      const cp = createRequire(import.meta.url)("node:child_process");
      const started = [];
      for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) { const was = cp[name]; cp[name] = (...args) => (started.push(args[0]), was(...args)); }
      syncBuiltinESMExports();
      const { openCodeAdapter } = await import(${JSON.stringify(new URL("../dist/harness-opencode/index.js", import.meta.url).href)});
      openCodeAdapter({ model: "m", provider: { origin: "https://provider.invalid", credential: () => "made-up", ...${JSON.stringify(egress ? { egress } : {})} }, sessionsDir: ${JSON.stringify(ROOT)} });
      console.log(JSON.stringify(started));`;
    const ran = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 50_000 });
    assert.equal(ran.status, 0, ran.stderr);
    return JSON.parse(ran.stdout.trim().split("\n").at(-1)).filter((command) => command === findOpenCode().path);
  };
  assert.deepEqual(starts({ jail: "/nonexistent/agentrun-jail" }), []);
  assert.deepEqual(starts(undefined), [findOpenCode().path], "positive control: with no hold its check asks its version");
});

nodeTest("the jail's command names its ports, the way in and its environment's names, never a value", () => {
  assert.deepEqual(jailCommand({ jail: "/j" }, { command: "/oc", args: ["serve"] }, { GIVEN: "not-on-the-command-line" }, [4001, 4002]), {
    command: "/j",
    args: ["pane", "--network-only", "--hold-stops", "--serve", "3", "--parent", String(process.pid), "--connect", "4001", "--connect", "4002", "--keep-env", "GIVEN", "--", "/oc", "serve"],
  });
});
