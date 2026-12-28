// A person's stop of a run whose sandbox holds a synced folder, while the copy of what its last command wrote is slow
// (synced-folder.ts, final-sync.ts): ending the command starts a copy, and the run's end must wait for no copy but its
// last one, and for that one no longer than its limit. Through the runner, the store, the pi spec and the claim's
// computer as they really run, on the runner's own loop and in a process of its own (run-child-host.ts); the sandbox is
// a loopback stand-in, its disk a fake whose writes the test slows, and the model a loopback gateway's. The time of the
// computer is booked once, to its real end, also when the run's process is killed.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { sleep, until, within } from "./runner-support.mjs";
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
const { sendCommand } = await import("../dist/runner/commands.js");
const { runUsageOverStore } = await import("../dist/run-usage.js");
const { ARCHIL_API_KEY_ROW, claimComputer, runKey } = await import("../dist/workspace/index.js");
const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");
const { putSealedKey } = await import("../dist/server-keys.js");
const { saveArchilSettings, storeAgentDisk } = await import("../dist/archil-settings.js");
const { sealColumn, sealedAt } = await import("../dist/store/seal.js");
const { FOLDER_SYNC_FAILED } = await import("../dist/timeline/index.js");
const { FINAL_SYNC_MAX_MS, FINAL_SYNC_MS } = await import("../dist/runner/final-sync.js");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };
const ARCHIL = { diskId: "dsk-0000000000000005", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
const HELLO = { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] };
/** 2 vCPUs at $0.01 a second. */
const PRICES = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.01", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.001" };
/** What a run's end may take beside its last copy, on a loaded machine: far under the wait a copy it does not need would add. */
const REST_MS = 9_000;
after(closeOpenSessions);

/** The sandbox: a command of `make-files` writes `files` files into the run's folder once it is up, and runs until it is
 *  sent KILL. `refuse` deletes are refused before one is taken. */
function sandbox(dir, files, refuse) {
  const held = new Map();
  const seen = { made: 0, deletes: 0, gone: undefined, wrote: false, killed: undefined };
  const computerOf = (root, epoch) => {
    const one = fakeComputer(root, { readBack: { kind: "sync", epoch }, deep: true });
    const programs = new Map();
    one.overrides["process.start"] = ({ argv }) => {
      const id = `p${programs.size + 1}`;
      programs.set(id, { runs: JSON.stringify(argv).includes("make-files") });
      return { id, pid: 42 };
    };
    one.overrides["process.read"] = async ({ id, offset = 0 }) => {
      const program = programs.get(id);
      if (program.runs && !seen.wrote) {
        for (let n = 0; n < files; n++) writeFileSync(join(root, `new-${n}.txt`), `file ${n}`);
        seen.wrote = true;
      }
      if (program.runs) await sleep(25);
      return { data: "", nextOffset: offset, dropped: 0, exited: !program.runs };
    };
    one.overrides["process.signal"] = ({ id }) => {
      seen.killed ??= Date.now();
      programs.get(id).runs = false;
      return {};
    };
    one.overrides["process.wait"] = ({ id }) => ({ running: programs.get(id).runs, exitCode: null, signal: "KILL" });
    return one;
  };
  const provider = {
    id: "daytona",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    list: async (labels) => ({ ok: true, value: [...held.values()].filter((one) => Object.entries(labels ?? {}).every(([name, value]) => one.labels[name] === value)).map((one) => ({ ref: one.ref, labels: one.labels, deadline: new Date(Date.now() + 3_600_000), state: "running", network: "open" })) }),
    async create(spec) {
      const ref = { id: `c${++seen.made}`, name: `c${seen.made}` };
      held.set(ref.id, { ref, labels: { ...spec.labels }, computer: computerOf(mkdtempSync(join(dir, "box-")), Number(spec.labels["agentrun.epoch"])) });
      return { ok: true, value: ref };
    },
    async connect({ id }) {
      const one = held.get(id);
      if (!one) return { ok: false, error: { code: "gone", message: `no computer ${id}` } };
      return { ok: true, value: { client: { call: (method, params, options) => one.computer.client.call(method, params, options), close() {} }, hello: HELLO, close: async () => {} } };
    },
    async attach(ref) {
      const one = held.get(ref.id);
      if (!one) return { ok: false, error: { code: "not_found", message: `no computer ${ref.id}` } };
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", mount: (await one.computer.readBack()).value } } };
    },
    async release({ id }) {
      seen.deletes += 1;
      if (seen.deletes <= refuse) return { ok: false, error: { code: "unavailable", message: "the provider took no delete" } };
      if (held.delete(id)) seen.gone = Date.now();
      return { ok: true, value: undefined };
    },
  };
  return { provider, seen };
}

/** The run's own processes under this one, by the folder its runner gave them: no other case's. */
function runProcess(dir) {
  const parents = new Map();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      parents.set(Number(name), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]));
    } catch { /* it ended */ }
  }
  const under = (pid) => pid === process.pid || (parents.has(pid) && under(parents.get(pid)));
  return [...parents.keys()].filter((pid) => pid !== process.pid && under(pid)).filter((pid) => {
    try { return readFileSync(`/proc/${pid}/environ`, "utf8").includes(dir); } catch { return false; }
  });
}

/** run-1 in a synced sandbox, its first command writing `files` files and never ending, stopped by a person once they are
 *  written. Each write of one of them to the run's disk takes `putMs`, and waits for `landed` when given. `where` runs it:
 *  the runner's own loop ("runner") or a process of its own ("process"). `frozen`: the run's process stands still from the
 *  stop on, and its grace is short. */
async function stoppedRun(t, { where, files, putMs = 0, landed, onCopyLeft, refuse = 0, frozen = false }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "stop-copying-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const gw = await startFauxGateway({ call: () => ({ name: "bash", input: { command: "make-files" } }), text: "done" });
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await gw.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", tools: ["bash"], computer: { kind: "sandbox", provider: "daytona" } } });
  await putSealedKey(server, SEAL_KEY, "ANTHROPIC_API_KEY", `not-a-secret-${"stop-copying"}`);
  await putSealedKey(server, SEAL_KEY, "DAYTONA_API_KEY", "fake-test-key");
  await saveArchilSettings(server, ARCHIL);
  await storeAgentDisk(server, "agent-1", { diskId: ARCHIL.diskId });
  await server.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key"));
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } } });
  await server.flush?.();

  const disk = new FakeArchilDisk();
  disk.id = ARCHIL.diskId;
  disk.pageSize = 1_000;
  disk.files.set(`${runKey("agent-1", RUN)}/held.txt`, Buffer.from("held"));
  const puts = { started: 0, done: 0 };
  let over = false;
  t.after(() => (over = true));
  for (const op of ["putObject", "createObject"]) {
    const write = disk[op].bind(disk);
    disk[op] = async (key, body) => {
      if (!/\/new-\d+/.test(key)) return write(key, body);
      puts.started += 1;
      if (!over) await sleep(putMs);
      if (!over) await landed;
      const answer = await write(key, body);
      puts.done += 1;
      return answer;
    };
  }
  const control = archilControlFetch();
  const box = sandbox(dir, files, refuse);
  const [lines, events] = [[], []];
  const log = (line) => void lines.push(String(line));
  const env = { PATH: process.env.PATH, TMPDIR: dir, ANTHROPIC_BASE_URL: gw.url, NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT ?? "1", ...PRICES };
  const computerDeps = { kinds: KINDS, providers: { daytona: () => box.provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 600_000, network: "none", cpus: 2, memoryMb: 4096 }), check: { readBackOf }, log };
  const deps = { env, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf, computerForClaim: claimComputer, computerDeps, makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch }, log };
  // The stop can start writing long before the last copy is asked for. Release the writes only once it is given up.
  if (onCopyLeft) deps.computerForClaim = async (...args) => {
    const claimed = await claimComputer(...args);
    const final = claimed.finalSync;
    const copyLeft = final.copyLeft.bind(final);
    final.copyLeft = () => {
      copyLeft();
      onCopyLeft();
    };
    return claimed;
  };
  const apart = where === "process" && childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log });
  let loops = 0;
  const createLoop = apart
    // STOP_GRACE_MS (30 s) is in every grace: taken off the first process's bound, 2 s and the margin are left.
    ? (given) => apart(frozen && (loops += 1) === 1 ? { ...given, releaseBoundMs: 2_000 - 30_000 } : given)
    : createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (name, given) => (name === "pi" ? createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(given, run, deps, claim)) : undefined) });
  runner = startRunner({ store, name: "runner-a", ...TIMING, createLoop, onEvent: (event) => void events.push(event), runEnded: runEndComputers({ store, computers: { ...computerDeps, keyOf: async () => "fake-test-key" }, log, env, sealKey: SEAL_KEY, retryMs: 50 }) });
  await until(async () => {
    const now = await server.runs.get(RUN);
    assert.ok(["queued", "running"].includes(now.state), `the run ended before its stop: ${JSON.stringify(now)} ${lines.join("\n")}`);
    return box.seen.wrote;
  }, "the command wrote its files", 60_000);
  if (frozen) for (const pid of runProcess(dir)) process.kill(pid, "SIGSTOP");
  const stoppedAt = Date.now();
  await sendCommand(server, RUN, { kind: "stop", body: {} });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return !["queued", "running"].includes(now.state) && now.runner === null && now;
  }, "the run rests", 150_000);
  const restedAt = Date.now();
  if (onCopyLeft) {
    assert.equal(puts.done, 0, "no file landed before the run rested");
    assert.ok(puts.started > 0, "writes were in flight at rest");
  }
  await until(() => events.some((event) => event.type === "released"), "its claim is let go", 20_000);
  await until(() => box.seen.gone, "the computer is deleted", 60_000).catch((error) => { throw new Error(`${error.message}: ${box.seen.deletes} deletes\n${lines.join("\n")}`); });
  await until(async () => (await server.computerIntervals.forRun(RUN)).every((one) => one.endedAt !== null), "its interval ended", 20_000);
  const { entries } = await journalRecords(server.journal({ runId: RUN, runner: "reader", epoch: row.epoch, until: 0, from: row.state }), ctx);
  const usage = await runUsageOverStore(server, RUN);
  return {
    row, lines, events, puts, stoppedAt, restedAt, server, store, seen: box.seen, tookMs: restedAt - stoppedAt,
    intervals: await server.computerIntervals.forRun(RUN),
    said: entries.filter((entry) => entry.kind === FOLDER_SYNC_FAILED),
    computeUsd: usage.lines.filter((line) => line.meter === "compute_time").reduce((sum, line) => sum + (line.usd ?? 0), 0),
    killed: lines.some((line) => line.includes("did not stop within its stop's grace")),
  };
}

/** The run ended stopped, once, under the one claim that ran it. */
function endedOnce(run) {
  assert.equal(run.row.state, "stopped");
  assert.equal(run.events.filter((event) => event.type === "claimed").length, 1, "no later claim ran it");
  assert.deepEqual(run.events.filter((event) => event.type === "released").map((event) => event.end), ["stopped"]);
}

/** The computer's time is booked once: its one interval's seconds and no more, up to the run's end, nothing left owed. */
async function bookedOnce(run) {
  assert.equal(run.intervals.length, 1, "one computer");
  const [interval] = run.intervals;
  const lifeMs = interval.endedAt - interval.startedAt;
  assert.ok(interval.bookedMs <= lifeMs + 50, `never more than it ran: ${interval.bookedMs} of ${lifeMs} ms`);
  assert.ok(lifeMs - interval.bookedMs < 3_000, `booked to its end: ${interval.bookedMs} of ${lifeMs} ms`);
  assert.ok(Math.abs(run.computeUsd - (2 * 0.01 + 4 * 0.001) * (interval.bookedMs / 1000)) < 1e-6, `its lines are its booked seconds, once: $${run.computeUsd}`);
  assert.deepEqual(await run.store.computerIntervals.owedForRun(RUN), [], "no time left owed");
}

describe("a stop while a copy is slow", { concurrency: true }, () => {
  test("in a process of its own, a copy of 100 s begun by the stop: the run's own process writes its end once the last copy had its limit, says it once, and the computer goes, its time booked to there", { timeout: 200_000 }, async (t) => {
    // 8 writes at a time, a second each.
    const run = await stoppedRun(t, { where: "process", files: 800, putMs: 1_000 });
    t.diagnostic(`stop to rest ${run.tookMs} ms, ${run.puts.done} of 800 files, ${run.row.state}`);
    assert.equal(run.killed, false, run.lines.join("\n"));
    endedOnce(run);
    assert.ok(run.tookMs < FINAL_SYNC_MAX_MS + REST_MS, `ended ${run.tookMs} ms after the stop`);
    assert.equal(run.said.length, 1, "the copy that did not land is said once");
    assert.equal(run.said[0].data.timed_out, true);
    await bookedOnce(run);
  });

  for (const where of ["runner", "process"]) {
    test(`${where === "runner" ? "on the runner's own loop" : "in a process of its own"}, a copy that stands still: the end waits its limit for the last one alone`, { timeout: 200_000 }, async (t) => {
      const run = await stoppedRun(t, { where, files: 20, landed: new Promise(() => {}) });
      t.diagnostic(`stop to rest ${run.tookMs} ms`);
      assert.equal(run.killed, false, run.lines.join("\n"));
      endedOnce(run);
      assert.ok(run.tookMs < FINAL_SYNC_MS + REST_MS, `ended ${run.tookMs} ms after the stop`);
      assert.equal(run.said.length, 1);
      await bookedOnce(run);
    });
  }

  test("a copy that lands just after its limit: said once as not landed, the end written once by its own process, the late landing changing nothing of it", { timeout: 200_000 }, async (t) => {
    const files = 20;
    const { promise: landed, resolve: land } = Promise.withResolvers();
    const { promise: left, resolve: onCopyLeft } = Promise.withResolvers();
    const delay = left.then(() => sleep(500));
    const run = await stoppedRun(t, { where: "process", files, landed, onCopyLeft });
    assert.equal(run.killed, false, run.lines.join("\n"));
    endedOnce(run);
    assert.equal(run.said.length, 1);
    await bookedOnce(run);
    // The run and its intervals may take longer to settle than the delay after copyLeft.
    await within(delay, "finalSync.copyLeft called to release the late writes");
    land();
    await sleep(1_500);
    t.diagnostic(`stop to rest ${run.tookMs} ms, ${run.puts.done} files landed`);
    assert.equal(run.puts.done, files, "all files landed after the run rested");
    assert.deepEqual(await run.server.runs.get(RUN), run.row, "the ended run is as it was");
    assert.deepEqual(await run.server.computerIntervals.forRun(RUN), run.intervals, "nothing booked after the end");
  });

  for (const refuse of [0, 1]) {
    test(`a run's process killed at its grace's end: ${refuse ? "a delete its provider refused is logged, and the computer still goes" : "its computer goes"}, its runner writes the end, and its time is booked once to there`, { timeout: 200_000, skip: process.platform !== "linux" && "the run's process is found through /proc" }, async (t) => {
      const run = await stoppedRun(t, { where: "process", files: 20, putMs: 50, frozen: true, refuse });
      t.diagnostic(`stop to rest ${run.tookMs} ms, ${run.seen.deletes} deletes, epoch ${run.row.epoch}, booked ${JSON.stringify(run.intervals.map((one) => [one.bookedMs, one.endedAt - one.startedAt]))}`);
      assert.equal(run.killed, true, run.lines.join("\n"));
      endedOnce(run);
      assert.equal(typeof run.row.costUsd, "number", "its cost is known, the computer's time in it");
      assert.ok(run.row.costUsd >= run.computeUsd, `${run.row.costUsd} holds the computer's ${run.computeUsd}`);
      assert.equal(run.seen.made, 1, "no second computer");
      if (refuse) assert.ok(run.lines.some((line) => /run-1/.test(line) && /delete|release/.test(line) && /took no delete/.test(line)), `the refused delete is logged: ${run.lines.join("\n")}`);
      await bookedOnce(run);
    });
  }
});
