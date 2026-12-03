// A run's own process spawned before its claim (run-child-host.ts WarmChildren), so its imports are done when the claim
// comes. The bar: one process per claim, never reused, ended with its claim; until its hand-over it holds no claim, key,
// model key or listening socket; a crash or a timeout before the hand-over leaves nothing a later run can read. Each test
// says which of these it shows; the slots' helper is a stand-in of the image's (agentrun-runas): it logs each call, `run`
// becomes the process (its pid recorded as the slot's), and `reap` kills every pid recorded for the slot, as the
// image's kills every process of the slot's uid. image-custody.sh shows the same as the image's users.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";
import { agent, follow, serve, whenFree, withEnv } from "./support.mjs";

const { childLoops } = await import("../dist/runner/run-child-host.js");
const { Channel } = await import("../dist/runner/run-channel.js");
const { launchBody } = await import("../dist/run-launch.js");
const { heldRedactor } = await import("../dist/runner/redact.js");

const SECRETS_JS = new URL("../dist/secrets.js", import.meta.url).pathname;
const RUN_CHILD_JS = new URL("../dist/runner/run-child.js", import.meta.url).pathname;
const CHANNEL_URL = new URL("../dist/runner/run-channel.js", import.meta.url).href;
const KEY = "fake-test-key-warm-child-0123";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const scratchDir = (t, prefix) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

const until = async (done, what, ms = 30_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${typeof what === "function" ? what() : what}`);
    await sleep(25);
  }
};

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** The image's slot helper, stood in for (see the header). `own <slot>` fails once where `fail-own` exists; a reap is
 *  slow (1 s) where `slow` exists. Its log: `run <slot> <pid>`, `reaping <slot>`, `reaped <slot>`, each other call. */
function runasHelper(dir) {
  const helper = join(dir, "agentrun-runas");
  writeFileSync(
    helper,
    `#!/bin/sh
d=$(dirname "$0")
case "$1" in
run) echo "run $2 $$" >> "$d/log"; echo $$ >> "$d/pids-$2"; shift 2; while [ "$1" != -- ]; do shift; done; shift; exec "$@" ;;
reap) echo "reaping $2" >> "$d/log"; [ -e "$d/slow" ] && sleep 1; for p in $(cat "$d/pids-$2" 2>/dev/null); do kill -9 "$p" 2>/dev/null; done; : > "$d/pids-$2"; echo "reaped $2" >> "$d/log"; exit 0 ;;
own) if [ "$2" != runner ] && [ -e "$d/fail-own" ]; then rm -f "$d/fail-own"; echo "own $2 failed" >> "$d/log"; exit 1; fi; echo "$*" >> "$d/log"; exit 0 ;;
*) echo "$*" >> "$d/log"; exit 0 ;;
esac
`,
  );
  chmodSync(helper, 0o755);
  const log = () => (existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8").trim().split("\n") : []);
  const runs = () => log().flatMap((line) => (/^run \d+ \d+$/.test(line) ? [{ slot: Number(line.split(" ")[1]), pid: Number(line.split(" ")[2]) }] : []));
  return { helper, log, runs };
}

/** The sockets process `pid` holds: its TCP ones (local port, state; 0A is listening) and its listening unix ones. */
function socketsOf(pid) {
  const inodes = new Set();
  for (const fd of readdirSync(`/proc/${pid}/fd`)) {
    let link;
    try {
      link = readlinkSync(`/proc/${pid}/fd/${fd}`);
    } catch {
      continue;
    }
    const inode = /^socket:\[(\d+)\]$/.exec(link)?.[1];
    if (inode) inodes.add(inode);
  }
  const tcp = [];
  for (const [file, host] of [["tcp", "127.0.0.1"], ["tcp6", "::1"]]) {
    const text = existsSync(`/proc/${pid}/net/${file}`) ? readFileSync(`/proc/${pid}/net/${file}`, "utf8") : "";
    for (const line of text.trim().split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (inodes.has(cols[9])) tcp.push({ port: parseInt(cols[1].split(":")[1], 16), state: cols[3], host });
    }
  }
  const unixListening = [];
  for (const line of readFileSync(`/proc/${pid}/net/unix`, "utf8").trim().split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    // Num RefCount Protocol Flags Type St Inode Path: flag __SO_ACCEPTCON (00010000) is a listening socket.
    if (inodes.has(cols[6]) && cols[3] === "00010000") unixListening.push(cols[7] ?? "(unnamed)");
  }
  return { tcp, unixListening };
}

/** Whether a connect to `host`:`port` is taken ("connected") or refused ("refused"). */
const connectTo = (host, port) =>
  new Promise((resolve) => {
    const socket = connect({ host, port });
    socket.once("connect", () => (socket.destroy(), resolve("connected")));
    socket.once("error", (error) => resolve(error.code === "ECONNREFUSED" ? "refused" : error.code));
  });

/** A gated faux reply: it writes what its process holds (pid, TMPDIR, HOME) to `info`, waits for `gate`, then answers its
 *  pid. */
function gatedReply(dir) {
  const info = join(dir, "info.json");
  const gate = join(dir, "gate");
  const reply = join(dir, "faux-gated.mjs");
  writeFileSync(
    reply,
    `import { existsSync, writeFileSync } from "node:fs";
export default async function reply(context, faux) {
  writeFileSync(${JSON.stringify(info)}, JSON.stringify({ pid: process.pid, tmp: process.env.TMPDIR, home: process.env.HOME }));
  while (existsSync(${JSON.stringify(dir)}) && !existsSync(${JSON.stringify(gate)})) await new Promise((resolve) => setTimeout(resolve, 25));
  return faux.message("pid " + process.pid);
}
`,
  );
  return { reply, info, gate };
}

/** A faux reply that answers its process's pid. */
function pidReply(dir) {
  const reply = join(dir, "faux-pid.mjs");
  writeFileSync(reply, `export default function reply(context, faux) { return faux.message("pid " + process.pid); }\n`);
  return reply;
}

async function started(api, id, body) {
  const made = await whenFree(() => api("POST", "/agents", agent(id)));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = await whenFree(() => api("POST", `/agents/${id}/runs`, body));
  assert.equal(run.status, 202, JSON.stringify(run.body));
  return run.body.run_id;
}
const answerOf = async (api, runId) => (await api("GET", `/runs/${runId}`)).body.result?.final_answer;

const loopDeps = (store) => ({ signal: new AbortController().signal, journal: (claim) => store.journal(claim), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor((text) => text) });

// Tests 1, 10 and 12: what a warm process holds before its hand-over, and what the hand-over gives it.
test("a run's process spawned before its claim holds no key, no claim and no listening socket (a connect to every port it holds is refused); its claim takes that very process, whose hand-over lays the claim's environment, closes the key pipe it was spawned with and hands it its viewer's listening socket", { timeout: 120_000 }, async (t) => {
  // A key in the runner's environment: a process spawned before any claim is never handed it.
  withEnv(t, { ANTHROPIC_API_KEY: KEY });
  const dir = scratchDir(t, "warm-holds-");
  const slots = runasHelper(dir);
  const { reply, info, gate } = gatedReply(dir);
  const lines = [];
  const server = await serve(t, { faux: reply, childRuns: { isolation: { kind: "uid", helper: slots.helper, first: 0, slots: 1 }, log: (line) => void lines.push(line) } });
  const [{ pid, slot }] = await until(() => slots.runs().length > 0 && slots.runs(), () => `a process spawned ahead of any claim: ${slots.log().join(" | ")}`);
  assert.equal(slot, 0);
  // Its imports under way or done: the module's channel is open (fd 4) before it is read.
  await until(() => existsSync(`/proc/${pid}/fd/4`), "its channel");
  const environ = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
  assert.ok(!environ.some((entry) => entry.includes(KEY)), "no key in the environment it was spawned with");
  assert.ok(!environ.some((entry) => entry.startsWith("ANTHROPIC_API_KEY=") || entry.startsWith("AGENTRUN_SECRETS_")), environ.filter((entry) => /KEY|SECRET/.test(entry)).map((entry) => entry.split("=")[0]).join(","));
  assert.ok(environ.includes("HOME=/nonexistent") && environ.includes("TMPDIR=/nonexistent"), "no home or temporary folder it can write before its claim");
  assert.ok(!readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(KEY));
  const links = readdirSync(`/proc/${pid}/fd`).map((fd) => {
    try {
      return readlinkSync(`/proc/${pid}/fd/${fd}`);
    } catch {
      return "";
    }
  });
  assert.deepEqual(links.filter((link) => link.startsWith(server.data)), [], "nothing of the data directory open");
  const keyPipe = readlinkSync(`/proc/${pid}/fd/3`);
  assert.match(keyPipe, /^socket:\[\d+\]$/, "its key pipe, empty until the hand-over");
  // Test 12: no listening socket, and a connect to every port it holds is refused (none waits in a backlog for the next
  // claim's viewer).
  const before = socketsOf(pid);
  assert.deepEqual(before.tcp.filter((socket) => socket.state === "0A"), [], `a listening TCP socket before any claim: ${JSON.stringify(before)}`);
  assert.deepEqual(before.unixListening, [], "a listening unix socket before any claim");
  for (const socket of before.tcp) assert.equal(await connectTo(socket.host, socket.port), "refused", `a connect to port ${socket.port} it holds`);

  const runId = await started(server.api, "warm-holds", { input: { content: "Hello." } });
  const said = JSON.parse(await until(() => (existsSync(info) ? readFileSync(info, "utf8") : undefined), () => `the run's process answered: ${lines.join("\n")}`));
  assert.equal(said.pid, pid, "the claim took the process spawned ahead of it");
  // Test 10: the claim's environment, laid at the hand-over; the key pipe it was spawned with closed.
  assert.notEqual(said.tmp, "/nonexistent", "the claim's TMPDIR");
  assert.ok(said.tmp?.startsWith(server.data) && said.home?.startsWith(server.data), JSON.stringify(said));
  const fd3 = existsSync(`/proc/${pid}/fd/3`) ? readlinkSync(`/proc/${pid}/fd/3`) : undefined;
  assert.notEqual(fd3, keyPipe, "the key pipe it was spawned with is closed at the hand-over");
  // The probe's control: after the hand-over it holds listening sockets (its viewer's, handed at the hand-over, among
  // them), and a connect to each is taken.
  const after = socketsOf(pid);
  const listening = after.tcp.filter((socket) => socket.state === "0A");
  assert.ok(listening.length >= 1, `its viewer's listening socket, handed at the hand-over: ${JSON.stringify(after)}`);
  for (const socket of listening) assert.equal(await connectTo(socket.host, socket.port), "connected", `port ${socket.port}`);
  writeFileSync(gate, "");
  await follow(server.api, runId, ["completed"], { deadlineMs: 60_000 });
  assert.equal(await answerOf(server.api, runId), `pid ${pid}`);
});

// Test 2: the key pipe is empty until the claim.
test("a run's process gets no byte on its key pipe before its claim, and its claim's keys, all of them, at its hand-over", { timeout: 60_000 }, async (t) => {
  const { store, dir } = await storeOn(t);
  const seen = join(dir, "pipe.json");
  const fixture = join(dir, "keys-fixture.mjs");
  writeFileSync(
    fixture,
    `import { writeFileSync } from "node:fs";
import { Socket } from "node:net";
const { Channel } = await import(${JSON.stringify(CHANNEL_URL)});
let got = Buffer.alloc(0);
let asked;
let ended = false;
const say = () => writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ bytes: got.length, text: got.toString("latin1"), asked: asked ?? null }));
// Once it holds its start and its whole pipe, it has said all it can: it exits, and its claim ends with it.
const done = () => { if (ended && asked !== undefined) setTimeout(() => process.exit(0), 200); };
const pipe = new Socket({ fd: 3, readable: true, writable: false });
pipe.on("data", (chunk) => { got = Buffer.concat([got, chunk]); say(); });
pipe.on("end", () => { ended = true; say(); done(); });
const channel = new Channel(new Socket({ fd: 4, readable: true, writable: true }), { onClose: () => process.exit(0) });
channel.expose("loop", (method, args) => {
  if (method !== "start") return undefined;
  asked = args[0].keysBytes;
  if (process.connected) process.disconnect();
  say();
  done();
  return new Promise(() => {});
});
say();
`,
  );
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", tools: [] } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody({ input: { content: "Do the task." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } }) });
  const deps = { store, data: dir, sealKey: Buffer.alloc(32, 7), env: { ANTHROPIC_API_KEY: KEY }, serverFacts: () => ({ runner: { placement: "beside" } }), computerForClaim: async () => assert.fail("the run names no computer") };
  const factory = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: () => {}, argv: [process.execPath, fixture] });
  t.after(() => factory.close());
  const read = () => (existsSync(seen) ? JSON.parse(readFileSync(seen, "utf8")) : undefined);
  await until(() => read(), "the process is up");
  // A window, not a wait for something: no byte arrives while no claim is made, however long it waits.
  await sleep(500);
  assert.deepEqual(read(), { bytes: 0, text: "", asked: null }, "no byte on the key pipe before its claim");
  const loop = factory(loopDeps(store));
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const ended = loop.start(claim).then(() => undefined, (error) => error);
  t.after(() => ended);
  const handed = await until(() => {
    const now = read();
    return now?.asked !== null && now?.bytes === now?.asked && now;
  }, () => `the claim's keys on the pipe: ${JSON.stringify(read())}`);
  assert.ok(handed.bytes > 0, "the claim hands a key");
  assert.match(handed.text, new RegExp(`ANTHROPIC_API_KEY=${KEY}\\0`), "the claim's model key, on the pipe alone");
  await ended;
  await factory.close();
});

// Test 3: one claim per process.
test("a run's process refuses a second start: its first start is its one claim's, whatever comes after", { timeout: 60_000 }, async (t) => {
  const child = spawn(process.execPath, ["--import", SECRETS_JS, RUN_CHILD_JS], { stdio: ["ignore", "inherit", "inherit", "pipe", "pipe", "ipc"], env: { PATH: process.env.PATH, AGENTRUN_TELEMETRY: "0" } });
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  child.stdio[3].on("error", () => {});
  child.stdio[3].end();
  const channel = new Channel(child.stdio[4], { onClose: () => {} });
  t.after(() => channel.close());
  const init = (runId) => ({ claim: { runId, epoch: 1 }, data: tmpdir(), env: { set: {}, unset: [] }, keysBytes: 0 });
  const first = channel.call("loop", "start", [init("run-first")]).then(() => undefined, (error) => error);
  const second = channel.call("loop", "start", [init("run-second")]).then(() => undefined, (error) => error);
  const refused = await second;
  assert.ok(refused instanceof Error, "the second start is refused");
  assert.match(refused.message, /runs one claim/, refused.message);
  child.kill("SIGKILL");
  await first;
});

// Test 4: a process that speaks before its hand-over is ended and its place filled.
test("a run's process that writes on its channel before its claim is ended, its slot reaped, and its place filled by a new process", { timeout: 60_000 }, async (t) => {
  const dir = scratchDir(t, "warm-early-");
  const slots = runasHelper(dir);
  const fixture = join(dir, "early.mjs");
  writeFileSync(fixture, `import { writeSync } from "node:fs";\nwriteSync(4, "x");\nsetInterval(() => {}, 1000);\n`);
  const factory = childLoops({ deps: { env: {}, data: dir }, isolation: { kind: "uid", helper: slots.helper, first: 0, slots: 1 }, log: () => {}, argv: [process.execPath, fixture] });
  t.after(() => factory.close());
  const runs = await until(() => slots.runs().length >= 2 && slots.runs(), () => `a second process after the first spoke: ${slots.log().join(" | ")}`, 20_000);
  // Closed before its folder goes: no process is spawned from a fixture already gone.
  await factory.close();
  assert.notEqual(runs[0].pid, runs[1].pid);
  const log = slots.log();
  const between = log.slice(log.indexOf(`run 0 ${runs[0].pid}`) + 1, log.indexOf(`run 0 ${runs[1].pid}`));
  assert.ok(between.includes("reaped 0"), `the slot reaped between: ${log.join(" | ")}`);
  assert.equal(alive(runs[0].pid), false, "the one that spoke is gone");
});

// Test 5: a process that dies before its hand-over has its slot reaped at its death.
test("a run's process killed before its claim has its slot reaped at its death, everything of its user with it, and again before the next process spawns there", { timeout: 60_000 }, async (t) => {
  const dir = scratchDir(t, "warm-killed-");
  const slots = runasHelper(dir);
  // A process of the slot's user it leaves behind: recorded as the slot's, as every process of the uid is the reap's.
  const fixture = join(dir, "leaves.mjs");
  writeFileSync(fixture, `import { spawn } from "node:child_process";\nimport { appendFileSync } from "node:fs";\nconst left = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });\nleft.unref();\nappendFileSync(${JSON.stringify(join(dir, "pids-0"))}, left.pid + "\\n");\nappendFileSync(${JSON.stringify(join(dir, "left"))}, left.pid + "\\n");\nsetInterval(() => {}, 1000);\n`);
  const factory = childLoops({ deps: { env: {}, data: dir }, isolation: { kind: "uid", helper: slots.helper, first: 0, slots: 1 }, log: () => {}, argv: [process.execPath, fixture] });
  t.after(() => factory.close());
  const [first] = await until(() => existsSync(join(dir, "left")) && slots.runs(), "the process and what it left");
  const left = Number(readFileSync(join(dir, "left"), "utf8").trim().split("\n")[0]);
  t.after(() => alive(left) && process.kill(left, "SIGKILL"));
  process.kill(first.pid, "SIGKILL");
  const runs = await until(() => slots.runs().length >= 2 && slots.runs(), () => `a new process after the death: ${slots.log().join(" | ")}`, 20_000);
  await factory.close();
  assert.equal(alive(left), false, "what it left is gone");
  const log = slots.log();
  const between = log.slice(log.indexOf(`run 0 ${first.pid}`) + 1, log.indexOf(`run 0 ${runs[1].pid}`));
  assert.deepEqual(between, ["reaping 0", "reaped 0", "reaping 0", "reaped 0"], `reaped at its death, and before the next spawn: ${log.join(" | ")}`);
});

// Tests 6 and 7: each claim a process of its own, never reused; the slot reaped before anything else is spawned on it.
test("two runs one after the other on one slot: each in a process of its own, and the slot's reap after the first is over before any other reap or spawn on it", { timeout: 120_000 }, async (t) => {
  const dir = scratchDir(t, "warm-twice-");
  const slots = runasHelper(dir);
  const lines = [];
  const server = await serve(t, { faux: pidReply(dir), childRuns: { isolation: { kind: "uid", helper: slots.helper, first: 0, slots: 1 }, log: (line) => void lines.push(line) } });
  await until(() => slots.runs().length > 0, "a process spawned ahead of any claim");
  // From here each reap of the slot takes a second: anything that does not wait for it lands inside it.
  writeFileSync(join(dir, "slow"), "");
  const pids = [];
  for (const id of ["warm-twice-a", "warm-twice-b"]) {
    const runId = await started(server.api, id, { input: { content: "Hello." } });
    const { last } = await follow(server.api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
    assert.equal(last.status, "completed", `${JSON.stringify((await server.api("GET", `/runs/${runId}`)).body.error)}\n${lines.join("\n")}\n${slots.log().join(" | ")}`);
    pids.push(Number((await answerOf(server.api, runId)).split(" ")[1]));
  }
  assert.notEqual(pids[0], pids[1], "a process of its own for each claim");
  assert.ok(!pids.includes(process.pid));
  assert.equal(alive(pids[0]), false, "the first claim's process is gone");
  let reaping = false;
  for (const line of slots.log()) {
    if (line === "reaping 0") {
      assert.equal(reaping, false, `two reaps of the slot at once: ${slots.log().join(" | ")}`);
      reaping = true;
    } else if (line === "reaped 0") reaping = false;
    else if (line.startsWith("run 0 ")) assert.equal(reaping, false, `a process spawned on the slot under its reap: ${slots.log().join(" | ")}`);
  }
});

// Test 8: a claim lost before its hand-over never puts its process back.
test("a claim that fails before its hand-over ends the process it took: the next run is handed a new process, never that one", { timeout: 120_000 }, async (t) => {
  const dir = scratchDir(t, "warm-lost-");
  const slots = runasHelper(dir);
  const lines = [];
  const server = await serve(t, { faux: pidReply(dir), childRuns: { isolation: { kind: "uid", helper: slots.helper, first: 0, slots: 1 }, log: (line) => void lines.push(line) } });
  const [taken] = await until(() => slots.runs().length > 0 && slots.runs(), "a process spawned ahead of any claim");
  // The first claim's hand of the run's folders to its slot fails, after its process was taken and before its hand-over.
  writeFileSync(join(dir, "fail-own"), "");
  const lost = await started(server.api, "warm-lost-a", { input: { content: "Hello." } });
  const { last } = await follow(server.api, lost, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "failed", lines.join("\n"));
  assert.ok(slots.log().includes("own 0 failed"), slots.log().join(" | "));
  const next = await started(server.api, "warm-lost-b", { input: { content: "Hello." } });
  await follow(server.api, next, ["completed"], { deadlineMs: 60_000 });
  const pid = Number((await answerOf(server.api, next)).split(" ")[1]);
  assert.notEqual(pid, taken.pid, "the next run's process is a new one");
  assert.equal(alive(taken.pid), false, "the lost claim's process is gone");
});

// Test 9: the runner's close, and its death, end the processes spawned ahead of claims.
test("a runner's close ends its processes spawned ahead of claims, each slot reaped; a runner killed outright leaves none behind either", { timeout: 60_000 }, async (t) => {
  const dir = scratchDir(t, "warm-close-");
  const slots = runasHelper(dir);
  const factory = childLoops({ deps: { env: {}, data: dir }, isolation: { kind: "uid", helper: slots.helper, first: 0, slots: 1 }, log: () => {} });
  const [spare] = await until(() => slots.runs().length > 0 && slots.runs(), "a process spawned ahead of any claim");
  await until(() => existsSync(`/proc/${spare.pid}/fd/4`), "its channel");
  await factory.close();
  assert.equal(alive(spare.pid), false, "ended at the close");
  assert.deepEqual(slots.log().slice(-2), ["reaping 0", "reaped 0"], slots.log().join(" | "));
  await sleep(1_500);
  assert.equal(slots.runs().length, 1, "nothing spawned after the close");

  const script = join(dir, "runner.mjs");
  writeFileSync(script, `const { childLoops } = await import(${JSON.stringify(new URL("../dist/runner/run-child-host.js", import.meta.url).href)});\nchildLoops({ deps: { env: {} }, isolation: { kind: "process", why: "a test's runner" }, log: () => {} });\nsetInterval(() => {}, 1000);\n`);
  const runner = spawn(process.execPath, [script], { stdio: "ignore", env: { PATH: process.env.PATH, AGENTRUN_TELEMETRY: "0" } });
  t.after(() => runner.exitCode === null && runner.kill("SIGKILL"));
  const childrenOf = (pid) => {
    try {
      return readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number);
    } catch {
      return [];
    }
  };
  const [orphan] = await until(() => childrenOf(runner.pid).length > 0 && childrenOf(runner.pid), "the runner's process spawned ahead of a claim");
  t.after(() => alive(orphan) && process.kill(orphan, "SIGKILL"));
  await until(() => existsSync(`/proc/${orphan}/fd/4`), "its channel");
  runner.kill("SIGKILL");
  await until(() => !alive(orphan) || readFileSync(`/proc/${orphan}/stat`, "utf8").split(") ")[1]?.startsWith("Z"), "the process of a runner killed outright exits once its channel ends", 15_000);
});

// Test 11: the first turn's lazy imports are done before any claim.
test("a run's process spawned ahead of its claim loads pi-ai, its built-in providers and the codex harness before any claim", { timeout: 60_000 }, async (t) => {
  const dir = scratchDir(t, "warm-preload-");
  const out = join(dir, "resolved");
  const hook = join(dir, "hook.mjs");
  writeFileSync(hook, `import { registerHooks } from "node:module";\nimport { appendFileSync } from "node:fs";\nregisterHooks({ resolve(specifier, context, next) { appendFileSync(${JSON.stringify(out)}, specifier + "\\n"); return next(specifier, context); } });\n`);
  const factory = childLoops({ deps: { env: {} }, isolation: { kind: "process", why: "a test's runner" }, log: () => {}, argv: [process.execPath, "--import", hook, "--import", SECRETS_JS, RUN_CHILD_JS] });
  t.after(() => factory.close());
  const wanted = ["@earendil-works/pi-ai", "@earendil-works/pi-ai/providers/all", "@parcha/agentrun-harness-codex"];
  const resolved = () => new Set(existsSync(out) ? readFileSync(out, "utf8").trim().split("\n") : []);
  await until(() => wanted.every((name) => resolved().has(name)), () => `each preload resolved: ${wanted.filter((name) => !resolved().has(name)).join(", ")} missing`, 30_000);
  await factory.close();
});
