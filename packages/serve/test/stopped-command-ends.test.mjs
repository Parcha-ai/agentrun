// A command an agent runs in its computer, at its runner's stop: it is ended in the computer before the claim lets the
// computer go or keeps it for the next runner, so nothing of it runs on in the computer the next claim has. The computer
// is a stand-in whose processes live by themselves, as computerd's do: a
// closed connection ends none of them. Through the runner, its store and the spec builder pi really uses.
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { linkHarnesses } from "./support.mjs";
import { sleep, until } from "./runner-support.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

// No host model setting or model key from this process reaches the runs below: their model is the loopback gateway's.
for (const name of Object.keys(process.env)) if (/^(AGENT_MODEL|ANTHROPIC_|OPENAI_|OPENROUTER_|AWS_)/.test(name)) delete process.env[name];

const { openSqliteStore } = await import("../dist/store/index.js");
const { readKept } = await import("../dist/workspace/computer-kept.js");
const { startRunner, runnerStopBy } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { childLoops } = await import("../dist/runner/run-child-host.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { callComputer } = await import("../dist/computer-channel.js");
const { ARCHIL_API_KEY_ROW, claimComputer } = await import("../dist/workspace/index.js");
const { putSealedKey } = await import("../dist/server-keys.js");
const { saveArchilSettings, storeAgentDisk } = await import("../dist/archil-settings.js");
const { sealColumn, sealedAt } = await import("../dist/store/seal.js");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };
const ARCHIL = { diskId: "dsk-0000000000000005", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
after(closeOpenSessions);

const b64 = (text) => Buffer.from(text).toString("base64");

/** The stand-in's processes: `slow MS NAME` runs MS ms, writes a line to NAME in the run's folder and says "ran NAME";
 *  `every MS NAME` writes one each MS ms until it is ended; any other command ends at once. Each lives to its own end or a KILL, whoever is connected. `log`: what happened, in order. */
function processes(root, log) {
  const all = new Map();
  const waiting = new Set();
  const changed = () => { for (const wake of [...waiting]) wake(); };
  const over = (one, how) => {
    if (!one.running) return;
    Object.assign(one, { running: false, endedAt: Date.now() }, how);
    clearTimeout(one.timer);
    clearInterval(one.timer);
    log.push(`${one.id} ${how.signal ? `ended by ${how.signal}` : "ran to its end"}`);
    changed();
  };
  const waitFor = async (done, ms) => {
    const end = Date.now() + ms;
    while (!done() && Date.now() < end) await new Promise((resolve) => { const wake = () => { waiting.delete(wake); clearTimeout(timer); resolve(); }; const timer = setTimeout(wake, Math.max(1, end - Date.now())); waiting.add(wake); });
  };
  const machine = { all, deaf: false };
  return Object.assign(machine, {
    methods: {
      "process.start": ({ argv }) => {
        const one = { id: `p${all.size + 1}`, pid: 40 + all.size, argv, running: true, startedAt: Date.now(), out: "", exitCode: null, signal: null };
        all.set(one.id, one);
        const [, how, ms, name] = /(slow|every) (\d+) (\w+\.txt)/.exec(argv.join(" ")) ?? [];
        log.push(`${one.id} starts${name ? ` ${name}` : ""}`);
        if (how === "every") {
          one.timer = setInterval(() => appendFileSync(join(root, name), "a line\n"), Number(ms));
          return { id: one.id, pid: one.pid };
        }
        const run = () => { if (name) { appendFileSync(join(root, name), "ran\n"); one.out = `ran ${name}\n`; } over(one, { exitCode: 0 }); };
        one.timer = setTimeout(run, Number(ms ?? 1));
        return { id: one.id, pid: one.pid };
      },
      "process.read": async ({ id, stream, offset, waitMs = 0 }) => {
        const one = all.get(id);
        await waitFor(() => !one.running, waitMs);
        const text = stream === "stdout" ? one.out.slice(offset) : "";
        return { data: b64(text), nextOffset: offset + text.length, dropped: 0, exited: !one.running, size: one.out.length };
      },
      "process.signal": ({ id, signal }) => { log.push(`${signal} to ${id}`); const one = all.get(id); if (signal === "KILL" && !machine.deaf) setTimeout(() => over(one, { signal: "KILL" }), 5); return {}; },
      "process.wait": async ({ id, timeoutMs }) => { const one = all.get(id); await waitFor(() => !one.running, timeoutMs); return { running: one.running, exitCode: one.exitCode, signal: one.signal }; },
      "process.list": () => ({ processes: [...all.values()].map(({ id, pid, argv, running, exitCode, signal, startedAt, endedAt }) => ({ id, pid, argv, running, exitCode, signal, startedAt, endedAt: endedAt ?? null, pty: false })), truncated: false, next: all.size }),
    },
  });
}

/** A sandbox any runner reaches, with a synced or mounted folder, kept at a runner's stop. */
function sandboxes(log) {
  const held = new Map();
  const box = { held, made: [], roots: new Map() };
  const gone = { ok: false, error: { code: "gone", message: "the connection was closed" } };
  box.provider = {
    id: "fake",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    async list(labels) {
      const listed = [...held.values()].filter((one) => Object.entries(labels).every(([name, value]) => one.labels[name] === value));
      return { ok: true, value: listed.map((one) => ({ ref: one.ref, labels: one.labels, state: "running", network: "none" })) };
    },
    async create(spec) {
      const ref = { id: `c${box.made.length + 1}`, name: `c${box.made.length + 1}` };
      box.made.push(ref.id);
      const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "stopped-command-box-"));
      box.roots.set(ref.id, root);
      const computer = fakeComputer(root, { readBack: readBackOf(spec.mount, Number(spec.labels["agentrun.epoch"])) });
      const running = processes(root, log);
      Object.assign(computer.overrides, running.methods);
      held.set(ref.id, { ref, labels: spec.labels, computer, processes: running.all, machine: running });
      return { ok: true, value: ref };
    },
    async connect(ref) {
      let closed = false;
      const close = async () => { if (!closed) log.push(`connection to ${ref.id} closed`); closed = true; };
      // As the real client (computer/src/client.ts): a call whose signal is aborted is refused before it is sent, and one in
      // flight is given up at the abort.
      const aborted = (method, sent) => ({ ok: false, error: { code: "aborted", message: `${method} was aborted${sent ? "" : " before it was sent"}` } });
      const call = async (method, params, { signal } = {}) => {
        if (closed) return gone;
        if (signal?.aborted) { log.push(`${method} refused: its signal was aborted`); return aborted(method, false); }
        const answer = held.get(ref.id).computer.client.call(method, params);
        if (!signal) return await answer;
        let onAbort;
        const cut = new Promise((resolve) => { onAbort = () => resolve(aborted(method, true)); signal.addEventListener("abort", onAbort, { once: true }); });
        try { return await Promise.race([answer, cut]); } finally { signal.removeEventListener("abort", onAbort); }
      };
      return { ok: true, value: { client: { call, close }, hello: { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] }, close } };
    },
    async attach(ref) {
      log.push(`${ref.id} attached`);
      const read = await held.get(ref.id).computer.readBack();
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", ...(read.ok ? { mount: read.value } : {}) } } };
    },
    async release(ref) {
      for (const one of held.get(ref.id)?.processes.values() ?? []) if (one.running) { clearTimeout(one.timer); one.running = false; log.push(`${one.id} gone with ${ref.id}`); }
      log.push(`${ref.id} deleted`);
      held.delete(ref.id);
      return { ok: true, value: undefined };
    },
  };
  return box;
}

/** `target` as a runner that may die sees it: once `life.over`, nothing it asks there is done or answered, as of a process
 *  that was killed. */
const mortal = (target, life) => {
  const serves = (value) => value !== null && typeof value === "object" && Object.getPrototypeOf(value) !== Array.prototype && !ArrayBuffer.isView(value) && Reflect.ownKeys(value).concat(Reflect.ownKeys(Object.getPrototypeOf(value) ?? {})).some((key) => key !== "constructor" && typeof value[key] === "function");
  const own = (value) => (serves(value) && !(value instanceof AbortSignal) && !(value instanceof Map) && !(value instanceof Set) && !(value instanceof Date) ? mortal(value, life) : value);
  return new Proxy({}, {
    get: (_, key) => {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return own(value);
      return (...args) => {
        // Its row's end has it refused, so nothing of it waits on.
        const never = () => new Promise((_, refuse) => life.left.push(() => refuse(new Error("the runner is dead"))));
        if (life.over) return never();
        const answer = value.apply(target, args);
        return answer instanceof Promise ? answer.then((it) => (life.over ? never() : own(it))) : own(answer);
      };
    },
    has: (_, key) => key in target,
    ownKeys: () => Reflect.ownKeys(target),
    getOwnPropertyDescriptor: (_, key) => (key in target ? { value: Reflect.get(target, key, target), configurable: true, enumerable: true, writable: true } : undefined),
  });
};

/** What each harness is run on here, and its name for bash. Codex's model is asked at the server's own gateway: one of
 *  its classic ones, which calls bash by name and so needs no jail for its code mode. */
const CLAUDE = { model: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, env: (url) => ({ ANTHROPIC_BASE_URL: url }) };
const HARNESSES = {
  pi: { ...CLAUDE, bash: "bash" },
  "claude-agent": { ...CLAUDE, bash: "mcp__hands__bash" },
  codex: {
    model: { provider: "agent-model", modelId: "gpt-test" }, bash: "bash",
    env: (url) => ({ AGENT_MODEL_BASE_URL: `${url}/v1`, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: "not-a-secret", AGENT_MODEL_PRICE: "1,2,0.5" }),
  },
};
/** What a request to the model holds of its calls' answers, in either API's form. */
const answersIn = (body) => [
  ...(body?.messages ?? []).flatMap(({ content }) => (Array.isArray(content) ? content : [])).filter((block) => block?.type === "tool_result").map(({ content }) => (typeof content === "string" ? content : (content ?? []).map(({ text }) => text).join(""))),
  ...(Array.isArray(body?.input) ? body.input : []).filter((item) => /_call_output$/.test(item?.type ?? "")).map(({ output }) => (typeof output === "string" ? output : JSON.stringify(output))),
];

/** run-1 in a sandbox any runner reaches, its folder copied into it or mounted. The model asks for each of `commands` in turn, the
 *  next once it was sent the last one's answer, then says "done". `where` runs it: the runner's own loop ("runner"), or a
 *  process of its own ("process"), as any harness of HARNESSES. */
async function opened(t, { where, commands, harness = "pi", mounted = false }) {
  const log = [], times = [];
  log.push = (line) => { times.push(Date.now()); return Array.prototype.push.call(log, line); };
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "stopped-command-"));
  // Claude Code and Codex as their first-use installs lay them, from this checkout's own packages: no install runs.
  await linkHarnesses(dir);
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const [stores, runners, lines, told] = [[server], [], [], []];
  const { model, env: modelEnv, bash } = HARNESSES[harness];
  const gw = await startFauxGateway({ call: ({ body }) => {
    const had = answersIn(body);
    if (had.length > 0) told.push(had);
    // A request of the harness's own (a title, a summary) is offered no bash, and is none of the run's.
    const offered = JSON.stringify(body?.tools ?? []).includes(`"${bash}"`);
    return offered && had.length < commands.length ? { name: bash, input: { command: commands[had.length] } } : undefined;
  }, text: "done" });
  const docker = sandboxes(log);
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    await gw.close();
    for (const store of stores.reverse()) await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
    // A program left running on purpose ends with the row, before its folder goes.
    for (const { processes: left } of docker.held.values()) for (const one of left.values()) clearTimeout(one.timer);
    for (const root of docker.roots.values()) rmSync(root, { recursive: true, force: true });
  });
  const vendor = mounted ? "e2b" : "daytona";
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", tools: ["bash"], computer: { kind: "sandbox", provider: vendor } } });
  await putSealedKey(server, SEAL_KEY, "ANTHROPIC_API_KEY", `not-a-secret-${"stopped-command"}`);
  await putSealedKey(server, SEAL_KEY, mounted ? "E2B_API_KEY" : "DAYTONA_API_KEY", "fake-test-key");
  await saveArchilSettings(server, ARCHIL);
  await storeAgentDisk(server, "agent-1", { diskId: ARCHIL.diskId });
  await server.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key"));
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness, model } });
  await server.flush?.();
  const disk = Object.assign(new FakeArchilDisk(), { id: ARCHIL.diskId });
  const control = archilControlFetch();
  const say = (line) => void lines.push(String(line));
  const env = { PATH: process.env.PATH, TMPDIR: dir, ...modelEnv(gw.url), NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT ?? "1" };
  const depsOf = (provider) => ({ kinds: KINDS, providers: { [vendor]: () => provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 600_000, network: "none" }), check: { readBackOf }, log: say });
  /** Starts runner `name`. With `life`, it dies as `life.over` is set: its store and the computers' vendor hear no more of it. */
  const start = async (name, { life, timing = TIMING } = {}) => {
    const opened = await openSqliteStore({ dataDir: dir, role: "runner" });
    stores.push(opened);
    const store = life ? mortal(opened, life) : opened;
    const computerDeps = depsOf(life ? mortal(docker.provider, life) : docker.provider);
    const deps = { env, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf, computerForClaim: claimComputer, computerDeps, makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch }, log: say };
    const createLoop = where === "process"
      ? childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: say })
      : createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (harness, given) => (harness === "pi" ? createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(given, run, deps, claim)) : undefined) });
    const runner = startRunner({ store, name, ...timing, createLoop, onEvent: () => {} });
    runners.push(life ? { close: () => { life.over = false; for (const refuse of life.left.splice(0)) refuse(); return runner.close(); } } : runner);
    return runner;
  };
  const ended = () => until(async () => { const row = await server.runs.get(RUN); return !["queued", "running"].includes(row.state) && row.runner === null && row; }, "the run ends", 60_000)
    .catch(async (error) => { throw new Error(`${error.message}: ${JSON.stringify(await server.runs.get(RUN))}\n${log.join("\n")}\n${lines.join("\n")}`); });
  return { log, times, gw, server, docker, disk, start, ended, told, lines };
}

for (const [where, harness] of [["runner", "pi"], ["process", "pi"], ["process", "claude-agent"], ["process", "codex"]]) {
  test(`a command still running as its runner stops is ended in the kept computer before the computer is let go of (${harness}, ${where})`, { timeout: 120_000 }, async (t) => {
    const run = await opened(t, { where, harness, commands: ["slow 8000 once.txt"] });
    const first = await run.start("runner-a");
    await until(() => run.log.includes("p1 starts once.txt"), "the command runs", 45_000).catch(async (error) => { throw new Error(`${error.message}\nrun: ${JSON.stringify(await run.server.runs.get(RUN))}\nasked: ${run.gw.requests.map(({ path, body }) => `${path} ${body?.model} ${JSON.stringify([...(body?.tools ?? []), ...(Array.isArray(body?.input) ? body.input : [])].map((one) => one.name ?? one.type))}`).join("; ")}\n${run.lines.join("\n")}`); });
    const startedAt = Date.now();
    await first.close();
    const closed = [...run.log];
    const closeMs = Date.now() - startedAt;
    assert.deepEqual((({ state, runner }) => [state, runner])(await run.server.runs.get(RUN)), ["running", null], "handed on once, never failed");
    await run.start("runner-b");
    const row = await run.ended();
    await sleep(Math.max(0, startedAt + 8_500 - Date.now()));
    t.diagnostic(JSON.stringify({ closeMs, at: run.log.map((line, n) => `${run.times[n] - startedAt} ${line}`), closed, log: run.log, told: run.told.at(-1), lines: run.lines }));
    assert.equal(row.state, "ended");
    assert.deepEqual(run.docker.made, ["c1"], "the next runner took the same computer back");
    assert.ok(!run.log.includes("p1 ran to its end"), "the cut command did not go on");
    const ended = closed.indexOf("p1 ended by KILL");
    assert.ok(ended >= 0 && ended < closed.indexOf("connection to c1 closed"), "it was ended before the runner let go of the computer");
    // The next claim's model is told what is known of it, in place of an outcome nobody knows.
    const asked = JSON.stringify(run.gw.requests.at(-1).body);
    assert.match(asked, /the server running this command had to stop, so it ended the command after \d+ seconds?, before it was finished/);
    assert.doesNotMatch(asked, /may or may not have taken effect|outcome is unknown|it may have taken effect/);
  });
}

test("a stalled mount listing lets the run's process exit inside the close window and the next runner take the same computer", { timeout: 120_000 }, async t => {
  const run = await opened(t, { where: "process", commands: ["slow 60000 once.txt"], mounted: true });
  const timing = { ...TIMING, drainMs: 0, leaseMs: 1_350, renewEveryMs: 200, stopMarginMs: 400, cleanupMs: 150, releaseMarginMs: 400 };
  const window = runnerStopBy(0, 0, timing.leaseMs, timing.stopMarginMs, timing.cleanupMs, timing.releaseMarginMs);
  // Observe the actual child. A forced kill can also leave a running row with no runner.
  const children = [];
  const observe = ({ process }) => children.push(process);
  const spawned = channel("child_process");
  spawned.subscribe(observe);
  t.after(() => spawned.unsubscribe(observe));
  const first = await run.start("runner-a", { timing });
  await until(() => run.log.includes("p1 starts once.txt"), "the command runs", 45_000);
  const child = children.find(one => one.spawnargs.some(arg => arg.includes("run-child.js")));
  assert.ok(child);
  const { computer } = run.docker.held.get("c1");
  // The first page of a large folder arrives, the next never does.
  const entries = Array.from({ length: 4_096 }, (_, i) => ({
    path: `/workspace/file-${String(i).padStart(4, "0")}`, type: "file", size: 1, mode: 0o755, mtimeMs: 1, uid: 1, gid: 1,
  }));
  let stalled = false;
  computer.overrides["files.list"] = ({ after }) => {
    if (!after) return { entries, truncated: true };
    stalled = true;
    return new Promise(() => {});
  };
  const began = performance.now();
  await first.close();
  const elapsed = performance.now() - began;
  assert.ok(stalled, "the second page was requested");
  assert.ok(run.log.includes("p1 ended by KILL"));
  assert.deepEqual([child.exitCode, child.signalCode], [0, null], "the process exited by itself");
  assert.ok(elapsed < window, `closed in ${elapsed} ms of ${window} ms`);
  const row = await run.server.runs.get(RUN);
  assert.deepEqual([row.state, row.runner], ["running", null]);
  const kept = await readKept(run.server.settings, RUN);
  assert.deepEqual([kept?.id, kept?.folder], ["c1", "archil"]);
  const handoff = run.log.length;
  delete computer.overrides["files.list"];
  await run.start("runner-b");
  assert.equal((await run.ended()).state, "ended");
  assert.deepEqual(run.docker.made, ["c1"]);
  assert.ok(run.log.slice(handoff).includes("c1 attached"));
});

test("a command that writes until it is ended: the runner's stop ends it before the folder's last save, which holds all it wrote", { timeout: 120_000 }, async (t) => {
  const run = await opened(t, { where: "process", commands: ["every 5 lines.txt"] });
  const first = await run.start("runner-a");
  const box = () => join(run.docker.roots.get("c1"), "lines.txt");
  await until(() => run.log.includes("p1 starts lines.txt"), "the command runs", 60_000);
  await until(() => existsSync(box()) && readFileSync(box(), "utf8").length > 200, "the command writes", 60_000);
  await first.close();
  assert.ok(run.log.includes("p1 ended by KILL"));
  const saved = [...run.disk.files].find(([key]) => key.endsWith("/lines.txt"))?.[1];
  assert.equal(Buffer.from(saved ?? "").toString().length, readFileSync(box(), "utf8").length);
});

for (const where of ["runner", "process"]) {
  test(`a program the computer's owner started through the API runs on over the runner's stop, which ends the run's own command (${where})`, { timeout: 120_000 }, async (t) => {
    const run = await opened(t, { where, commands: ["slow 60000 once.txt"] });
    const first = await run.start("runner-a");
    await until(() => run.log.includes("p1 starts once.txt"), "the command runs", 60_000);
    const answer = await callComputer(run.server, RUN, { method: "process.start", params: { argv: ["/bin/sh", "-c", "slow 60000 owner.txt"] } }, { sealKey: SEAL_KEY });
    assert.deepEqual([answer.ok, answer.value?.id], [true, "p2"], JSON.stringify(answer));
    await first.close();
    assert.deepEqual(run.log.filter((line) => /^p\d (starts|ended|ran)|^KILL/.test(line)).slice(-2), ["KILL to p1", "p1 ended by KILL"]);
    assert.equal(run.docker.held.get("c1").processes.get("p2").running, true);
  });
}

test("two stops, one right after the other: the command each one cuts is ended before the next claim's starts", { timeout: 120_000 }, async (t) => {
  const run = await opened(t, { where: "process", commands: ["slow 20000 one.txt", "slow 20000 two.txt"] });
  const first = await run.start("runner-a");
  await until(() => run.log.includes("p1 starts one.txt"), "the first command runs", 60_000);
  await first.close();
  const second = await run.start("runner-b");
  await until(() => run.log.includes("p2 starts two.txt"), "the second command runs", 60_000);
  await second.close();
  await run.start("runner-c");
  assert.equal((await run.ended()).state, "ended");
  assert.deepEqual(run.docker.made, ["c1"]);
  assert.deepEqual(run.log.filter((line) => /^p\d (starts|ended|ran)/.test(line)), ["p1 starts one.txt", "p1 ended by KILL", "p2 starts two.txt", "p2 ended by KILL"]);
});

for (const [where, harness] of [["runner", "pi"], ["process", "claude-agent"]]) {
  test(`a command whose end the stopping runner could not see is looked for by the next one in the same computer, and ended before its model hears a word (${harness}, ${where})`, { timeout: 120_000 }, async (t) => {
    const run = await opened(t, { where, harness, commands: ["slow 60000 once.txt"] });
    const first = await run.start("runner-a");
    await until(() => run.log.includes("p1 starts once.txt"), "the command runs", 60_000);
    // The computer takes the signal and nothing comes of it, as of a program that hangs in the kernel.
    const { machine } = run.docker.held.get("c1");
    machine.deaf = true;
    await first.close();
    assert.equal(machine.all.get("p1").running, true);
    machine.deaf = false;
    const asked = run.gw.requests.length;
    await run.start("runner-b");
    await until(() => run.gw.requests.length > asked, "the next model request", 60_000);
    assert.equal(machine.all.get("p1").running, false, "ended before the model was asked");
    assert.equal((await run.ended()).state, "ended");
    assert.deepEqual(run.docker.made, ["c1"]);
    assert.match(JSON.stringify(run.gw.requests.at(-1).body), /The command still ran when the next server took over, which ended it before it was finished/);
  });
}

test("a command that neither runner can see end holds the next claim up for the bound alone: the run goes on, and its model is told that the outcome is not known", { timeout: 120_000 }, async (t) => {
  const run = await opened(t, { where: "runner", commands: ["slow 60000 once.txt"] });
  const first = await run.start("runner-a");
  await until(() => run.log.includes("p1 starts once.txt"), "the command runs", 60_000);
  run.docker.held.get("c1").machine.deaf = true;
  await first.close();
  await run.start("runner-b");
  assert.equal((await run.ended()).state, "ended");
  assert.deepEqual(run.docker.made, ["c1"]);
  const body = JSON.stringify(run.gw.requests.at(-1).body);
  assert.doesNotMatch(body, /had to stop/, "never said ended");
  assert.match(body, /interrupted before it reported an outcome/);
});

test("a runner that dies at once ends nothing: the next one lets the old computer go, the command with it, before it asks the model, and says that the outcome is not known", { timeout: 120_000 }, async (t) => {
  const timing = { ...TIMING, leaseMs: 4_000, renewEveryMs: 500, stopMarginMs: 1_000 };
  const run = await opened(t, { where: "runner", commands: ["slow 60000 once.txt"] });
  const life = { over: false, left: [] };
  await run.start("runner-a", { life, timing });
  await until(() => run.log.includes("p1 starts once.txt"), "the command runs", 60_000);
  life.over = true;
  const asked = run.gw.requests.length;
  await run.start("runner-b", { timing });
  await until(() => run.gw.requests.length > asked, "the next model request", 60_000);
  assert.ok(run.log.indexOf("p1 gone with c1") >= 0 && run.log.includes("c1 deleted"), run.log.join("\n"));
  assert.equal((await run.ended()).state, "ended");
  assert.deepEqual(run.docker.made.slice(0, 2), ["c1", "c2"], "a new computer");
  const body = JSON.stringify(run.gw.requests.at(-1).body);
  assert.doesNotMatch(body, /had to stop/);
  assert.match(body, /interrupted before it reported an outcome/);
  assert.match(body, /your computer was replaced/);
});
