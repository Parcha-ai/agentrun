// The end of a run whose command passed its limit in a sandbox that holds a synced folder: the command's answer goes out
// while the sync after its end still runs (workspace/attach.ts), so the run's end, and a park, wait for that sync before
// they make their last one (runner/final-sync.ts). A stop, a runner's close and a lost computer wait for it no longer
// than they did. Through the runner, the store, the pi spec and the claim's computer as they really run, on the
// runner's own loop and in a process of its own; the sandbox is a loopback stand-in, its disk a fake whose writes the
// test slows, and the model a loopback gateway's.
//
// The bounds of the last copy (FINAL_SYNC_MS, FINAL_SYNC_MAX_MS) are measured on performance.now, which only they read
// here: it runs CLOCK times as fast in this file, so their 45 seconds pass in 4.5.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, describe, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { sleep, until } from "./runner-support.mjs";
import { raw } from "./store-target.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

// No host model setting or model key from this process reaches the runs below: their model is the loopback gateway's.
for (const name of Object.keys(process.env)) if (/^(AGENT_MODEL|ANTHROPIC_|OPENAI_|OPENROUTER_|AWS_)/.test(name)) delete process.env[name];

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { childLoops } = await import("../dist/runner/run-child-host.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { ARCHIL_API_KEY_ROW, claimComputer, runKey } = await import("../dist/workspace/index.js");
const { keptKeyOf } = await import("../dist/workspace/computer-kept.js");
const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");
const { putSealedKey } = await import("../dist/server-keys.js");
const { saveArchilSettings, storeAgentDisk } = await import("../dist/archil-settings.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { runUsageOverStore } = await import("../dist/run-usage.js");
const { sealColumn, sealedAt } = await import("../dist/store/seal.js");
const { computerQuietNote } = await import("../dist/workspace/computer-deps.js");
const { rowWords } = await import("../dist/runner/loop/computer-notes.js");
const { FOLDER_SYNC_FAILED } = await import("../dist/timeline/index.js");
const { FINAL_SYNC_PAID_MS, registerComputerRelease } = await import("../dist/runner/final-sync.js");
const { hostLifecycle } = await import("../dist/runner/adapter-loop.js");
const { earlyAnswers } = await import("../dist/workspace/synced-folder.js");

const CLOCK = 10;
const real = performance.now.bind(performance);
const began = real();
performance.now = () => began + (real() - began) * CLOCK;

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };
const ARCHIL = { diskId: "dsk-0000000000000005", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
const HELLO = { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] };
/** 2 vCPUs at $0.01 a second, 4 GiB at $0.001. */
const PRICES = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.01", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.001" };
/** Room for a loaded machine beside the last copy's bounds. */
const REST_MS = 12_000;
/** What 800 files take at 8 a time and a second each. */
const COPY_MS = 100_000;
/** The disk takes 8 writes at a time. */
const AT_ONCE = 8;
after(closeOpenSessions);

/** The sandbox: a command of `make-files` writes `files` files of its own name into the run's folder once it is up, and
 *  runs until it is sent KILL; one of `make-soon` writes them and ends by itself. `output`: what each says on its stdout,
 *  at once. `stays`: its programs can't be ended (endPrograms); `seen.ended`: when that was asked; `seen.leftRunning`: one runs. `seen.lost`: every sandbox is gone; `seen.root`: the last one's folder; `seen.ran`: each command's name, start
 *  and end. */
function sandbox(dir, files, output, stays) {
  const held = new Map();
  const seen = { made: 0, gone: undefined, killed: 0, lost: false, root: undefined, ran: [], ended: [], leftRunning: false };
  const GONE = { ok: false, error: { code: "gone", message: "the connection ended" } };
  const computerOf = (root, epoch) => {
    const one = fakeComputer(root, { readBack: { kind: "sync", epoch }, deep: true });
    const programs = new Map();
    one.overrides["exec.run"] = ({ argv }) => {
      const ending = String(argv[2]).includes("guards()");
      if (ending) seen.ended.push(Date.now());
      if (ending && !stays) seen.leftRunning = false;
      return { exitCode: ending && stays ? 1 : 0, stdout: "", stderr: "", timedOut: false, truncated: false };
    };
    one.overrides["process.start"] = ({ argv }) => {
      const id = `p${programs.size + 1}`;
      programs.set(id, { name: /make-(?:files|soon) (\w+)/.exec(JSON.stringify(argv))?.[1], soon: JSON.stringify(argv).includes("make-soon"), startedAt: Date.now(), endedAt: null });
      if (programs.get(id).name === undefined) programs.get(id).endedAt = Date.now();
      else seen.ran.push(programs.get(id));
      return { id, pid: 42 };
    };
    one.overrides["process.read"] = async ({ id, stream, offset = 0 }) => {
      const program = programs.get(id);
      if (program.name && !program.wrote) {
        for (let n = 0; n < files; n++) writeFileSync(join(root, `new-${program.name}-${n}.txt`), `file ${n}`);
        program.wrote = true;
        if (program.soon) program.endedAt = Date.now();
      }
      const said = program.name && stream === "stdout" ? output.subarray(offset, offset + 65_536) : Buffer.alloc(0);
      if (said.length > 0) return { data: said.toString("base64"), nextOffset: offset + said.length, dropped: 0, exited: false };
      if (program.endedAt === null) await sleep(25);
      return { data: "", nextOffset: offset, dropped: 0, exited: program.endedAt !== null, ...(program.soon ? { exitCode: 0 } : {}) };
    };
    one.overrides["process.signal"] = ({ id }) => {
      seen.killed += 1;
      // A moment after the signal, as a real program: rounded to its limit or less, it would count as ended in time.
      programs.get(id).endedAt ??= Date.now() + 5;
      return {};
    };
    const pulls = new Map();
    one.overrides["tar.pull.begin"] = ({ path }) => {
      const under = join(root, relative("/workspace", path));
      const id = `t${randomUUID()}`;
      pulls.set(id, execFileSync("tar", ["-cf", "-", "-C", under, "."], { maxBuffer: 1 << 26 }));
      return { id };
    };
    one.overrides["tar.pull.read"] = ({ id, maxBytes = 262_144 }) => {
      const part = pulls.get(id).subarray(0, maxBytes);
      pulls.set(id, pulls.get(id).subarray(maxBytes));
      return { data: part.toString("base64"), eof: part.length < maxBytes };
    };
    one.overrides["tar.pull.end"] = ({ id }) => (pulls.delete(id), {});
    one.overrides["process.wait"] = ({ id }) => ({ running: programs.get(id).endedAt === null, exitCode: null, signal: "KILL" });
    one.overrides["process.list"] = () => ({ processes: [...programs].map(([id, { startedAt, endedAt }]) => ({ id, pid: 42, argv: ["sh"], startedAt, endedAt, exitCode: null })) });
    return one;
  };
  const provider = {
    id: "daytona",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    list: async (labels) => ({ ok: true, value: seen.lost ? [] : [...held.values()].filter((one) => Object.entries(labels ?? {}).every(([name, value]) => one.labels[name] === value)).map((one) => ({ ref: one.ref, labels: one.labels, deadline: new Date(Date.now() + 3_600_000), state: "running", network: "open" })) }),
    async create(spec) {
      const ref = { id: `c${++seen.made}`, name: `c${seen.made}` };
      seen.root = mkdtempSync(join(dir, "box-"));
      held.set(ref.id, { ref, labels: { ...spec.labels }, computer: computerOf(seen.root, Number(spec.labels["agentrun.epoch"])) });
      return { ok: true, value: ref };
    },
    async connect({ id }) {
      const one = seen.lost ? undefined : held.get(id);
      if (!one) return { ok: false, error: { code: "gone", message: `no computer ${id}` } };
      return { ok: true, value: { client: { call: async (method, params, options) => (seen.lost ? GONE : one.computer.client.call(method, params, options)), close() {} }, hello: HELLO, close: async () => {} } };
    },
    async attach(ref) {
      const one = seen.lost ? undefined : held.get(ref.id);
      if (!one) return { ok: false, error: { code: "not_found", message: `no computer ${ref.id}` } };
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", mount: (await one.computer.readBack()).value } } };
    },
    async release({ id }, how) {
      if ((how === undefined || how === "delete") && held.delete(id)) Object.assign(seen, { gone: Date.now(), leftRunning: false });
      return { ok: true, value: undefined };
    },
  };
  return { provider, seen };
}

/** How many tool results the model was sent. */
const results = (body) => (body?.messages ?? []).flatMap((message) => (Array.isArray(message.content) ? message.content : [])).filter((block) => block?.type === "tool_result").length;

/** run-1 in a synced sandbox: `commands` commands, each writing `files` files and cut at its limit of a second, then the
 *  model's answer, or its question to the person (`park`), at once. Each write of one of those files to the run's disk
 *  takes `putMs`, and none but the first `landing` ever lands. `soon`: the commands end by themselves, within their limit.
 *  `output`: what each command says. `cap`: the run's cost cap has room for its computer's first hold and for no request
 *  beside it. `idle`: clients are attached to the run's session, and none of them has anything left to say after its first
 *  turn.
 *  `late`: files a program left running writes once the model has its last answer. `stays`: sandbox's.
 *  `deps`: more of the claim's computer's deps. `where` runs it: the runner's own loop ("runner") or a process of its own ("process"). */
async function started(t, { where = "runner", files, putMs, commands = 1, park = false, soon = false, landing = Infinity, output = "", cap = false, idle = false, late = 0, stays = false, deps: more = {} }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "early-answer-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const puts = { begun: 0, done: new Set(), last: 0, at: [] };
  /** What the store was last sent of each file of whole output: a run that rests removes that folder. */
  const outputs = new Map();
  /** Each request to the model, as text. */
  const asked = [];
  /** When the model was sent the last command's answer, and how many of the files the disk held then; whether its cap
   *  refused a request (`cap`). */
  const answer = { at: undefined, held: undefined, words: undefined, refused: false };
  const gw = await startFauxGateway({
    call: ({ body }) => {
      const had = results(body);
      asked.push(JSON.stringify(body));
      if (had < commands) return { name: "bash", input: { command: `make-${soon ? "soon" : "files"} n${had}`, timeout: soon ? 60 : 1 } };
      if (had === commands) Object.assign(answer, { at: Date.now(), held: puts.done.size, words: JSON.stringify(body.messages.at(-1)) });
      if (had === commands && late > 0) box.seen.leftRunning = true;
      if (had === commands) for (let n = 0; n < late; n++) writeFileSync(join(box.seen.root, `new-late-${n}.txt`), `file ${n}`);
      return park && had === commands ? { name: "ask_person", input: { question: "Go on?" } } : undefined;
    },
    text: "done",
  });
  let runner;
  let over = false;
  t.after(async () => {
    over = true;
    await runner?.close().catch(() => {});
    await gw.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", tools: ["bash", "ask_person"], computer: { kind: "sandbox", provider: "daytona" } } });
  await putSealedKey(server, SEAL_KEY, "ANTHROPIC_API_KEY", `not-a-secret-${"early-answer"}`);
  await putSealedKey(server, SEAL_KEY, "DAYTONA_API_KEY", "fake-test-key");
  await saveArchilSettings(server, ARCHIL);
  await storeAgentDisk(server, "agent-1", { diskId: ARCHIL.diskId });
  await server.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key"));
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" }, ...(cap ? { max_cost_usd: 7.205 } : {}) } });
  await server.flush?.();

  const disk = new FakeArchilDisk();
  disk.id = ARCHIL.diskId;
  disk.pageSize = 1_000;
  disk.files.set(`${runKey("agent-1", RUN)}/held.txt`, Buffer.from("held"));
  for (const op of ["putObject", "createObject"]) {
    const write = disk[op].bind(disk);
    disk[op] = async (key, body) => {
      const name = /\/(new-\w+-\d+)\.txt/.exec(key)?.[1];
      if (name === undefined) {
        const wrote = await write(key, body);
        const file = /\.agentrun\/output\/\w+\.log$/.exec(key)?.[0];
        if (file) outputs.set(file, Buffer.from(disk.files.get(key)).toString());
        return wrote;
      }
      const stuck = ++puts.begun > landing;
      if (!over) await sleep(putMs);
      while (stuck && !over) await sleep(50);
      const wrote = await write(key, body);
      puts.done.add(name);
      puts.last = Date.now();
      puts.at.push(puts.last);
      return wrote;
    };
  }
  const control = archilControlFetch();
  const box = sandbox(dir, files, Buffer.from(output), stays);
  const [lines, events] = [[], []];
  const log = (line) => void lines.push(String(line));
  const env = { PATH: process.env.PATH, TMPDIR: dir, ANTHROPIC_BASE_URL: gw.url, NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT ?? "1", ...PRICES };
  const computerDeps = { kinds: KINDS, providers: { daytona: () => box.provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 600_000, network: "none", cpus: 2, memoryMb: 4096 }), check: { readBackOf }, log, ...more };
  const deps = { env, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf, computerForClaim: claimComputer, computerDeps, makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch }, log };
  const createLoop = where === "process"
    ? childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log })
    : createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (name, given) => (name === "pi" ? createAdapterLoop(async (claim, run) => {
      const spec = await adapterRunSpecFromLaunch(given, run, deps, claim);
      if (cap) return { ...spec, cap: { ...spec.cap, park: (...asked) => (answer.refused = true, spec.cap.park(...asked)) } };
      if (idle) return { ...spec, attached: { held: () => false, used: () => {}, idle: () => true } };
      return spec;
    }) : undefined) });
  runner = startRunner({ store, name: "runner-a", ...TIMING, createLoop, onEvent: (event) => void events.push({ ...event, at: Date.now() }), runEnded: runEndComputers({ store, computers: { ...computerDeps, keyOf: async () => "fake-test-key" }, log, env, sealKey: SEAL_KEY, retryMs: 50 }) });
  /** The run once it rests in one of `states`. */
  const rested = async (...states) => {
    const row = await until(async () => {
      const now = await server.runs.get(RUN);
      return !["queued", "running"].includes(now.state) && now.runner === null && now;
    }, "the run rests", 150_000).catch(async (error) => { throw new Error(`${error.message}: ${JSON.stringify(await server.runs.get(RUN))}\n${lines.join("\n")}`); });
    const restedAt = Date.now();
    assert.ok(states.includes(row.state), `${JSON.stringify(row)}\n${lines.join("\n")}`);
    const { entries } = await journalRecords(server.journal({ runId: RUN, runner: "reader", epoch: row.epoch, until: 0, from: row.state }), ctx);
    return { row, restedAt, said: entries.filter((entry) => entry.kind === FOLDER_SYNC_FAILED) };
  };
  /** Once the model's last word is in and the run waits for the files. */
  const waiting = async () => {
    await until(() => answer.at, "the last command is answered", 150_000);
    await sleep(1_500);
    assert.equal(box.seen.gone, undefined, "the computer is still there");
    assert.ok(puts.done.size < files * commands, "files are still on their way");
  };
  /** The first moment the run reads as parked, and what the store had been sent then: how many of the files, and `file`'s text. */
  const parkedFirst = async (file) => {
    for (const by = Date.now() + 150_000; Date.now() < by; await sleep(5)) {
      const row = await server.runs.get(RUN);
      const { state } = row;
      if (state === "parked") return { at: Date.now(), held: puts.done.size, output: outputs.get(file) };
      assert.ok(["queued", "running"].includes(state), `${JSON.stringify(row)}\n${lines.join("\n")}`);
    }
    throw new Error(`never parked\n${lines.join("\n")}`);
  };
  /** The computer's time is booked once, up to its delete but for `unpaidMs` of it, and nothing is left owed. Undefined:
   *  how much is unpaid can't be said, since a last copy waited on this file's clock, ten times the meter's. */
  const bookedOnce = async (unpaidMs) => {
    await until(() => box.seen.gone, "the computer is deleted", 60_000);
    await until(async () => (await server.computerIntervals.forRun(RUN)).every((one) => one.endedAt !== null), "its interval ended", 20_000);
    const intervals = await server.computerIntervals.forRun(RUN);
    assert.equal(intervals.length, 1, "one computer");
    const [interval] = intervals;
    const lifeMs = interval.endedAt - interval.startedAt;
    assert.ok(interval.bookedMs <= lifeMs + 50 && (unpaidMs === undefined || Math.abs(lifeMs - unpaidMs - interval.bookedMs) < 3_000), `booked to its end: ${interval.bookedMs} of ${lifeMs} ms`);
    const usd = (await runUsageOverStore(server, RUN)).lines.filter((line) => line.meter === "compute_time").reduce((sum, line) => sum + (line.usd ?? 0), 0);
    assert.ok(Math.abs(usd - (2 * 0.01 + 4 * 0.001) * (interval.bookedMs / 1000)) < 1e-6, `its lines are its booked seconds, once: $${usd}`);
    assert.deepEqual(await store.computerIntervals.owedForRun(RUN), [], "no time left owed");
    return interval;
  };
  return { waiting, bookedOnce, dir, asked, clock: where === "process" ? 1 : CLOCK, server, store, runner, disk, puts, answer, seen: box.seen, lines, events, rested, parkedFirst, all: files * commands + late };
}

/** Of the files the commands wrote, those the store holds. */
const saved = (run) => [...run.disk.files.keys()].filter((key) => /\/new-\w+-\d+\.txt$/.test(key)).length;

/** The command was answered while its files were still on their way, with more to come than a last copy's paid time. */
function answeredEarly(run, putMs) {
  assert.ok(run.answer.at !== undefined, "the command was answered");
  const leftMs = ((run.all - run.answer.held) / AT_ONCE) * putMs * run.clock;
  assert.ok(leftMs > FINAL_SYNC_PAID_MS * 1.3, `${run.answer.held} of ${run.all} files held at the answer: ${leftMs} ms of copying left`);
  assert.match(run.answer.words, /has not confirmed that/);
}

describe("a run's end behind a command's early answer", { concurrency: 8 }, () => {
  test("an ordinary end right after the answer, the sync behind it moving for longer than the last one may: every file is in the store", { timeout: 200_000 }, async (t) => {
    const run = await started(t, { files: 400, putMs: 400 });
    const { said } = await run.rested("ended");
    t.diagnostic(`${run.answer.held} files held at the answer, ${saved(run)} of ${run.all} at the end's rest`);
    answeredEarly(run, 400);
    await until(() => run.seen.gone, "the computer is deleted", 20_000);
    assert.equal(saved(run), run.all);
    assert.deepEqual(said, [], "nothing said of a lost copy");
    const interval = await run.bookedOnce(0);
    assert.ok(interval.startedAt + interval.bookedMs >= run.puts.last - 1_000, "the wait's time is booked too");
  });

  test("a park that keeps the computer right after the answer, the sync behind it moving for longer than the last one may: every file is in the store, and the computer is kept", { timeout: 200_000 }, async (t) => {
    const run = await started(t, { files: 400, putMs: 400, park: true });
    const { said } = await run.rested("parked");
    t.diagnostic(`${run.answer.held} files held at the answer, ${saved(run)} of ${run.all} at the park's rest`);
    answeredEarly(run, 400);
    assert.equal(saved(run), run.all);
    assert.deepEqual(said, [], "nothing said of a lost copy");
    assert.ok(await run.store.settings.get(keptKeyOf(RUN)), "the computer is kept");
    assert.equal(run.seen.gone, undefined);
    assert.deepEqual(run.seen.ended, [], "with its programs");
  });

  test("an ordinary end in a process of its own, the sync behind the answer taking over a minute: every file is in the store", { timeout: 300_000 }, async (t) => {
    const run = await started(t, { where: "process", files: 800, putMs: 700 });
    const { said } = await run.rested("ended");
    t.diagnostic(`${run.answer.held} files held at the answer, ${saved(run)} of ${run.all} at the end's rest`);
    answeredEarly(run, 700);
    assert.equal(saved(run), run.all);
    assert.deepEqual(said, []);
    await run.bookedOnce(0);
  });

  test("two commands answered early: the end waits for the files of both", { timeout: 300_000 }, async (t) => {
    const run = await started(t, { files: 320, putMs: 400, commands: 2 });
    const { said } = await run.rested("ended");
    t.diagnostic(`${run.answer.held} files held at the last answer, ${saved(run)} of ${run.all} at the end's rest`);
    assert.equal(saved(run), run.all);
    assert.deepEqual(said, []);
  });

  for (const where of ["runner", "process"]) {
    for (const park of [false, true]) {
      test(`a person's stop while ${park ? "a park" : "the end"} waits, ${where === "runner" ? "on the runner's own loop" : "in a process of its own"}: the run ends stopped under the same claim, once every file is in the store, and pays for the last copy's first 45 s alone`, { timeout: 300_000 }, async (t) => {
        const run = await started(t, { where, files: 800, putMs: 1_000, park });
        await run.waiting();
        const stoppedAt = Date.now();
        await sendCommand(run.server, RUN, { kind: "stop", body: {} });
        const { row, restedAt, said } = await run.rested("stopped", "parked");
        t.diagnostic(`stop to rest ${restedAt - stoppedAt} ms, ${row.state}, ${saved(run)} of ${run.all} files`);
        assert.equal(row.state, "stopped");
        const tookMs = restedAt - stoppedAt;
        assert.ok(tookMs > FINAL_SYNC_PAID_MS / run.clock && tookMs < COPY_MS + REST_MS, `ended ${tookMs} ms after the stop`);
        assert.equal(run.events.filter((event) => event.type === "claimed").length, 1, "no later claim ran it");
        assert.equal(saved(run), run.all);
        assert.deepEqual(said, [], "nothing said of a lost copy");
        assert.equal(run.seen.ended.length, 1, "the programs left running were ended, once");
        await run.bookedOnce(where === "process" ? tookMs - FINAL_SYNC_PAID_MS : undefined);
      });
    }

    test(`a stop whose last copy goes on past its paid time, the programs left running not to be ended, ${where === "runner" ? "on the runner's own loop" : "in a process of its own"}: all of it is paid`, { timeout: 300_000 }, async (t) => {
      const run = await started(t, { where, files: 800, putMs: 1_000, stays: true });
      await run.waiting();
      await sendCommand(run.server, RUN, { kind: "stop", body: {} });
      await run.rested("stopped");
      assert.equal(saved(run), run.all);
      assert.ok(run.seen.ended.length > 1, "asked again");
      await run.bookedOnce(0);
    });

    test(`a runner that closes while the end waits, ${where === "runner" ? "on the runner's own loop" : "in a process of its own"}: it closes within its own window, however long the copy still takes, and the run is left for the next claim`, { timeout: 300_000 }, async (t) => {
      const run = await started(t, { where, files: 800, putMs: 1_000 });
      await run.waiting();
      const closedAt = Date.now();
      await run.runner.close();
      const tookMs = Date.now() - closedAt;
      const row = await run.server.runs.get(RUN);
      t.diagnostic(`close took ${tookMs} ms, ${row.state}`);
      assert.ok(tookMs < TIMING.leaseMs, `closed after ${tookMs} ms`);
      assert.ok(["queued", "running"].includes(row.state), JSON.stringify(row));
    });
  }

  test("a cancel while the end waits, in a process of its own: it ends as a stop does, every file in the store", { timeout: 300_000 }, async (t) => {
    const run = await started(t, { where: "process", files: 800, putMs: 1_000 });
    await run.waiting();
    const at = Date.now();
    await sendCommand(run.server, RUN, { kind: "cancel", body: {} });
    const { row, restedAt, said } = await run.rested("stopped");
    t.diagnostic(`cancel to rest ${restedAt - at} ms, ${row.state}, ${saved(run)} of ${run.all} files`);
    assert.equal(saved(run), run.all);
    assert.deepEqual(said, [], "nothing said of a lost copy");
    await run.bookedOnce(restedAt - at - FINAL_SYNC_PAID_MS);
  });

  for (const where of ["runner", "process"]) {
    test(`a message sent while a stopped run's last copy goes on, ${where === "runner" ? "on the runner's own loop" : "in a process of its own"}: kept, and the model gets it once, on the whole folder; each computer's time is booked once`, { timeout: 300_000 }, async (t) => {
      const run = await started(t, { where, files: 800, putMs: 1_000 });
      await run.waiting();
      const requests = run.asked.length;
      const stoppedAt = Date.now();
      await sendCommand(run.server, RUN, { kind: "stop", body: {} });
      await sleep(5_000);
      assert.ok(saved(run) < run.all * 0.75, `${saved(run)} of ${run.all} files are in the store`);
      await sendCommand(run.server, RUN, { kind: "steer", body: { text: "A word meanwhile." } });
      const holding = () => run.asked.filter((body) => body.includes("A word meanwhile."));
      const first = await until(() => holding().length > 0 && saved(run), "the model is sent the message", 200_000);
      const askedAt = Date.now();
      const { row, said } = await run.rested("ended");
      const intervals = await run.server.computerIntervals.forRun(RUN);
      t.diagnostic(`stop to the message's request ${askedAt - stoppedAt} ms, ${first} of ${run.all} files, ${row.state}, booked ${JSON.stringify(intervals.map((one) => [one.bookedMs, one.endedAt - one.startedAt]))}`);
      assert.equal(first, run.all, "the message met the whole folder");
      assert.equal(run.asked.length - requests, holding().length, "no request to the model between the stop and the message");
      for (const body of holding()) assert.equal(body.split("A word meanwhile.").length - 1, 1, "once in a request");
      assert.deepEqual(said, [], "nothing said of a lost copy");
      const [interval] = intervals;
      if (where === "process") assert.ok(interval.endedAt - interval.startedAt - interval.bookedMs > (COPY_MS - FINAL_SYNC_PAID_MS) / 3, "what the copy took past its paid time is not booked");
      const usd = (await runUsageOverStore(run.server, RUN)).lines.filter((line) => line.meter === "compute_time").reduce((sum, line) => sum + (line.usd ?? 0), 0);
      assert.ok(Math.abs(usd - (2 * 0.01 + 4 * 0.001) * (intervals.reduce((sum, one) => sum + one.bookedMs, 0) / 1000)) < 1e-6, `its lines are its booked seconds, once: $${usd}`);
    });
  }

  test("a computer lost while the end waits: the run ends, and says that its last files were not saved", { timeout: 200_000 }, async (t) => {
    const run = await started(t, { files: 800, putMs: 1_000, deps: { reconnect: { withinMs: 1_000, pausesMs: [50, 100], sayMs: 200, pingMs: 200, deleteAgainMs: 1_000 } } });
    await run.waiting();
    const lostAt = Date.now();
    run.seen.lost = true;
    const { restedAt, said } = await run.rested("ended");
    t.diagnostic(`lost to rest ${restedAt - lostAt} ms: ${JSON.stringify(said.map((one) => one.data))}`);
    assert.ok(restedAt - lostAt < 20_000, `ended ${restedAt - lostAt} ms after the loss`);
    assert.equal(said.length, 1);
  });

  test("a sync behind the answer that stands still: given up after as long as a write to the store may take, then the last copy's own limit, and said", { timeout: 200_000 }, async (t) => {
    const run = await started(t, { files: 400, putMs: 50, landing: 40, deps: { releaseCopy: { openStillMs: 3_000 } } });
    await run.waiting();
    const { restedAt, said } = await run.rested("ended");
    t.diagnostic(`answer to rest ${restedAt - run.answer.at} ms, ${saved(run)} of ${run.all} files`);
    assert.ok(restedAt - run.answer.at > 2_000 && restedAt - run.answer.at < 3_000 + FINAL_SYNC_PAID_MS / CLOCK + REST_MS);
    assert.equal(said.length, 1);
    assert.equal(said[0].data.timed_out, true);
  });

  test("a run whose command ended within its limit ends at once after its last answer", { timeout: 200_000 }, async (t) => {
    const run = await started(t, { files: 40, putMs: 100, soon: true });
    const { restedAt, said } = await run.rested("ended");
    t.diagnostic(`answer to rest ${restedAt - run.answer.at} ms`);
    assert.equal(run.answer.held, run.all, "its own call waited for its files");
    assert.ok(restedAt - run.answer.at < 5_000, `ended ${restedAt - run.answer.at} ms after the answer`);
    assert.deepEqual(said, []);
  });
});

describe("a person's answer sent while a park makes its last copy", { concurrency: true }, () => {
  /** The person's answer to the run's question, and what the model is sent with it: `leftRunning` then, and its request. */
  const answered = async (run) => {
    const before = run.asked.length;
    await sendCommand(run.server, RUN, { kind: "steer", body: { text: "Yes, go on." } });
    const at = await until(() => run.asked.length > before && { saved: saved(run), leftRunning: run.seen.leftRunning }, "the model is sent the answer", 200_000);
    await run.rested("ended");
    assert.equal(run.asked.length, before + 1, "asked once");
    const request = run.asked[before];
    assert.equal(request.split("Yes, go on.").length - 1, 1, "the answer is there once");
    assert.equal(run.events.filter((event) => event.type === "claimed").length, 2);
    return { ...at, noted: request.split(rowWords(computerQuietNote).slice(1)).length - 1, replaced: request.includes("your computer was replaced") };
  };

  test("a park whose last copy takes over a minute, its files a program's left running, the person's answer sent meanwhile: the run goes on once every file is in the store, on the same computer, its model told that its programs were ended, and pays for the copy's first 45 s alone", { timeout: 300_000 }, async (t) => {
    const run = await started(t, { where: "process", files: 8, putMs: 1_000, soon: true, park: true, late: 640 });
    await until(() => run.seen.ended.length > 0, "the copy's paid time passed", 150_000);
    const askedAt = run.answer.at;
    assert.ok(Date.now() - askedAt > FINAL_SYNC_PAID_MS - 2_000, "not before");
    const [interval] = await run.server.computerIntervals.forRun(RUN);
    assert.ok(saved(run) < run.all, "files are still on their way");
    const then = await answered(run);
    // The next claim has no list of what the store holds, so it puts the folder whole once more: the copy is the first of each.
    const copyMs = run.puts.at[run.all - 1] - askedAt;
    const next = run.events.filter((event) => event.type === "claimed")[1].at;
    assert.ok(copyMs > FINAL_SYNC_PAID_MS + 15_000, `the copy took ${copyMs} ms`);
    assert.ok(next >= askedAt + copyMs, "the run is claimed again once its files are in the store");
    assert.deepEqual(then, { saved: run.all, leftRunning: false, noted: 1, replaced: false });
    assert.equal(run.seen.made, 1, "one computer");
    assert.equal(run.seen.ended.length, 1, "its programs were ended once");
    const { said, restedAt } = await run.rested("ended");
    assert.deepEqual(said, [], "nothing said of a lost copy");
    await run.bookedOnce(undefined);
    const [paid, ...more] = await run.server.computerIntervals.forRun(RUN);
    assert.deepEqual(more, []);
    // Paid: to the moment its programs were ended, and from the next claim on. Neither the rest of the copy nor the wait.
    const toPayMs = run.seen.ended[0] - interval.startedAt + (restedAt - next);
    t.diagnostic(`the copy took ${copyMs} ms, the next claim came ${next - askedAt - copyMs} ms after it; booked ${paid.bookedMs} ms, to pay ${toPayMs} ms, of ${restedAt - interval.startedAt} ms`);
    // Never more than that (but for one look at the copy); less by what the claim takes to have the computer back, and its end.
    assert.ok(paid.bookedMs < toPayMs + 1_500 && paid.bookedMs > toPayMs - 8_000, `booked ${paid.bookedMs} ms, to pay ${toPayMs} ms`);
  });

  test("a park whose last copy lands in time, a program left running: it still runs when the person answers, and the model is told nothing of it", { timeout: 200_000 }, async (t) => {
    const run = await started(t, { where: "process", files: 8, putMs: 1_000, soon: true, park: true, late: 40 });
    await run.rested("parked");
    const then = await answered(run);
    assert.deepEqual(then, { saved: run.all, leftRunning: true, noted: 0, replaced: false });
    assert.deepEqual([run.seen.made, run.seen.ended], [1, []]);
  });

  test("a park whose last copy is given up at its limit, the person's answer sent meanwhile: the run goes on once, on a new computer, and says how many files were not saved", { timeout: 400_000 }, async (t) => {
    const run = await started(t, { files: 8, putMs: 1_000, soon: true, park: true, late: 1_600 });
    await until(() => run.seen.ended.length > 0, "the copy's paid time passed", 150_000);
    const then = await answered(run);
    const { said } = await run.rested("ended");
    t.diagnostic(JSON.stringify([then, said.map((one) => one.data.words)]));
    assert.ok(run.seen.gone, "the computer the files were left in is gone");
    assert.deepEqual([then.leftRunning, then.noted, then.replaced], [false, 0, true]);
    assert.equal(said.length, 1);
    assert.match(said[0].data.words, /\(\d+ of them not saved\)/);
  });
});

/** The file of the whole output the last command's answer names, in the run's folder. */
const outputFile = (run) => /\.agentrun\/output\/[0-9a-f]+\.log/.exec(run.answer.words)?.[0];
const LONG = Array.from({ length: 20_000 }, (_, n) => `line ${n}\n`).join("");

describe("what comes after a command's early answer", { concurrency: 4 }, () => {
  for (const where of ["runner", "process"]) {
    test(`a command with a long output is answered as early as one with a short output, its whole output is there to read, and in the store as the run first reads as parked (${where})`, { timeout: 300_000 }, async (t) => {
      const run = await started(t, { where, files: 400, putMs: 600, output: LONG, park: true });
      await until(() => run.answer.at, "the command is answered", 150_000);
      const file = outputFile(run);
      const atAnswer = file && readFileSync(join(run.seen.root, file), "utf8");
      const tookMs = run.answer.at - run.seen.ran[0].startedAt;
      t.diagnostic(`answered ${tookMs} ms after its start, ${run.answer.held} of ${run.all} files held`);
      assert.ok(tookMs < 12_000, `answered ${tookMs} ms after its start, ${run.answer.held} of ${run.all} files held`);
      assert.ok(atAnswer === LONG, `the file the answer names held ${atAnswer?.length} of ${LONG.length} characters`);
      assert.doesNotMatch(run.answer.words, /may be incomplete/);
      const first = await run.parkedFirst(file);
      assert.equal(first.held, run.all);
      assert.ok(first.output === LONG, `the store was sent ${first.output?.length} of ${LONG.length} characters of the output`);
    });
  }

  for (const where of ["runner", "process"]) {
    test(`the command after an early answer is stopped at its own limit, counted from its start, and its files are saved (${where})`, { timeout: 300_000 }, async (t) => {
      const run = await started(t, { where, files: 200, putMs: 600, commands: 2 });
      const { said } = await run.rested("ended");
      const ranMs = run.seen.ran.map((one) => one.endedAt - one.startedAt);
      t.diagnostic(`limit 1000 ms, ran ${ranMs.join(" and ")} ms`);
      assert.equal(ranMs.length, 2);
      assert.ok(ranMs[1] >= 950 && ranMs[1] < 5_000, `limit 1000 ms, the second command ran ${ranMs[1]} ms`);
      assert.equal(saved(run), run.all);
      assert.deepEqual(said, []);
    });
  }

  const PARKS = { "a question": { park: true }, "idle clients": { idle: true }, "the cost cap": { cap: true } };
  for (const [why, how] of Object.entries(PARKS)) {
    test(`a park on ${why}: at the first moment the run reads as parked, every file is in the store`, { timeout: 300_000 }, async (t) => {
      const run = await started(t, { files: 400, putMs: 400, ...how });
      const first = await run.parkedFirst();
      // The cap parks the run before the model is sent the answer.
      if (why !== "the cost cap") answeredEarly(run, 400);
      t.diagnostic(`${first.held} of ${run.all} files held as the run first read as parked`);
      assert.equal(first.held, run.all, `${first.held} of ${run.all} files held as the run first read as parked`);
      await run.rested("parked");
      assert.equal(saved(run), run.all);
      assert.ok(await run.store.settings.get(keptKeyOf(RUN)), "the computer is kept");
    });

    /** The run in the wait before this park, and every state it reads in from then on. */
    const inWait = async (t) => {
      const run = await started(t, { files: 400, putMs: 400, ...how });
      await until(() => run.seen.killed > 0, "the command is stopped at its limit", 60_000);
      // The cap parks the run before the model is sent the answer; else the model is sent it, replies, and the wait begins.
      if (why === "the cost cap") {
        await until(() => run.answer.refused, "the request that would send the answer is refused at the cap", 60_000);
        await sleep(200);
      } else {
        await until(() => run.answer.at !== undefined, "the model is sent the answer", 60_000);
        await sleep(2_000);
      }
      assert.equal(run.answer.at === undefined, why === "the cost cap", "the model was sent the answer, but for the cap");
      assert.ok(saved(run) < run.all * 0.75, `${saved(run)} of ${run.all} files are in the store`);
      const states = [];
      const look = setInterval(() => void run.server.runs.get(RUN).then((row) => states.at(-1) !== row.state && states.push(row.state), () => {}), 10);
      t.after(() => clearInterval(look));
      return { run, states };
    };

    test(`a person's stop in the wait before a park on ${why}: the run ends stopped under the same claim, and never reads as parked`, { timeout: 300_000 }, async (t) => {
      const { run, states } = await inWait(t);
      const at = Date.now();
      await sendCommand(run.server, RUN, { kind: "stop", body: {} });
      const { row, restedAt } = await run.rested("stopped", "parked");
      t.diagnostic(`stop to rest ${restedAt - at} ms, ${states.join(", ")}`);
      assert.equal(row.state, "stopped");
      assert.ok(!states.includes("parked"), states.join(", "));
      assert.equal(run.events.filter((event) => event.type === "claimed").length, 1);
      assert.ok(restedAt - at < FINAL_SYNC_PAID_MS / run.clock + REST_MS, `ended ${restedAt - at} ms after the stop`);
      await run.bookedOnce();
    });

    test(`a message sent in the wait before a park on ${why}: the model gets it once, after every file is in the store`, { timeout: 300_000 }, async (t) => {
      const { run, states } = await inWait(t);
      await sendCommand(run.server, RUN, { kind: "steer", body: { text: "A word meanwhile." } });
      if (why === "the cost cap") {
        await sendCommand(run.server, RUN, { kind: "raise", body: { capUsd: 50 } });
      }
      const holding = () => run.asked.filter((body) => body.includes("A word meanwhile."));
      const first = await until(() => holding().length > 0 && saved(run), "the model is sent the message", 100_000);
      await run.rested("parked", "ended");
      t.diagnostic(`${first} of ${run.all} files as the model was sent it; ${states.join(", ")}`);
      assert.equal(first, run.all);
      assert.ok(states.includes("parked"), states.join(", "));
      for (const body of holding()) assert.equal(body.split("A word meanwhile.").length - 1, 1, "once in a request");
    });

    test(`a runner that closes in the wait before a park on ${why}: it closes at once but for the last copy's limit, and the run is the next claim's`, { timeout: 300_000 }, async (t) => {
      const { run, states } = await inWait(t);
      const at = Date.now();
      await run.runner.close();
      const tookMs = Date.now() - at;
      const row = await run.server.runs.get(RUN);
      t.diagnostic(`close took ${tookMs} ms, ${row.state}, ${saved(run)} of ${run.all} files; ${states.join(", ")}`);
      assert.ok(tookMs < FINAL_SYNC_PAID_MS / run.clock + REST_MS, `closed after ${tookMs} ms`);
      // The cap's refusal is written at a close, as without the wait: read by nobody, a refused turn would look like a failed one.
      assert.ok(["queued", "running", ...(why === "the cost cap" ? ["parked"] : [])].includes(row.state), JSON.stringify(row));
    });

    test(`a claim lost in the wait before a park on ${why}: its runner writes nothing more, and waits for nothing`, { timeout: 300_000 }, async (t) => {
      const { run, states } = await inWait(t);
      // Through raw(): the runner's store is this process's own, and commits from this thread (fixtures/sqlite-guard.mjs).
      const db = await raw(join(run.dir, "store.sqlite"), { timeout: 10_000 });
      await db.run("UPDATE runs SET epoch = epoch + 1, runner = 'runner-b', claimed_until = ? WHERE id = ?", Date.now() + 600_000, RUN);
      await db.close();
      await until(() => run.events.some((event) => event.type === "claim-lost"), "the claim is lost", 10_000);
      const at = Date.now();
      await run.runner.close();
      const tookMs = Date.now() - at;
      t.diagnostic(`the runner was done ${tookMs} ms after the loss, ${saved(run)} of ${run.all} files; ${states.join(", ")}`);
      assert.ok(tookMs < FINAL_SYNC_PAID_MS / run.clock + REST_MS, `done after ${tookMs} ms`);
      assert.ok(saved(run) < run.all, "files were still on their way");
      const row = await run.server.runs.get(RUN);
      assert.deepEqual([row.state, row.runner], ["running", "runner-b"]);
      assert.ok(!states.includes("parked"));
    });
  }
});

describe("the wait for what an early answer left open", () => {
  const ok = { ok: true, value: undefined };
  const settled = async (promise) => {
    let done = false;
    void promise.then(() => (done = true));
    for (let n = 0; n < 10; n++) await new Promise((resolve) => setImmediate(resolve));
    return done;
  };

  test("with no early answer it answers at once, a sync open or not", async () => {
    const early = earlyAnswers(() => new Promise(() => {}), {});
    void early.sync();
    assert.equal(await settled(early.open()), true);
  });

  test("two early answers open at once, and the sync asked behind the first one's end: all are waited for", async () => {
    const [ends, syncs] = [[], []];
    const early = earlyAnswers(() => new Promise((resolve) => syncs.push(resolve)), {});
    for (let n = 0; n < 2; n++) early.behind(() => new Promise((resolve) => ends.push(resolve)));
    await settled(Promise.resolve());
    const open = early.open();
    ends[0]();
    assert.equal(await settled(open), false, "the second's end is open");
    void early.sync();
    ends[1]();
    assert.equal(await settled(open), false, "the sync is open");
    syncs[0](ok);
    assert.equal(await settled(open), true);
  });

  test("a sync that gets further is waited for past the standstill's bound, one that stands still is not", async () => {
    const held = {};
    const early = earlyAnswers(() => new Promise(() => {}), held, 300);
    early.behind(async () => {});
    void early.sync();
    const began = Date.now();
    const moving = setInterval(() => held.moved?.(), 50);
    setTimeout(() => clearInterval(moving), 1_000);
    // The wait's own timer does not keep a process running.
    const alive = setInterval(() => {}, 1_000);
    await early.open();
    clearInterval(alive);
    assert.ok(Date.now() - began >= 1_200, `${Date.now() - began} ms`);
  });

  test("a mounted folder, which has no last copy, gives a run's end nothing to wait for", () => {
    const life = hostLifecycle();
    registerComputerRelease(life.register, { settle: async () => {} }, { runId: RUN, log: () => {} });
    assert.deepEqual(life.beforeEnd, []);
  });
});
