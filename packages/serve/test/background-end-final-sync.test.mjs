// At a run's end, its background programs are ended before the last save of a copied folder (runner/final-sync.ts
// registerComputerRelease), so what one writes as it is asked to stop is in that save: said on the run, and the computer
// kept, where the disk does not take it. Through the runner, the store, both specs and the claim's computer as they run:
// the sandbox is a loopback stand-in holding a synced folder, its disk a fake, its programs real processes, and the model
// a loopback gateway's (the CLI harness's is the faux one). The wait's bound and a runner's close window are shown on the
// release itself (runner/loop/release.ts).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, describe, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import * as durable from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { until } from "./runner-support.mjs";
import { atTestEnd, dropSchema, freshSchema, onPostgres, PG_URL } from "./store-target.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

// No host model setting or model key from this process reaches the runs below: their model is the loopback gateway's.
for (const name of Object.keys(process.env)) if (/^(AGENT_MODEL|ANTHROPIC_|OPENAI_|OPENROUTER_|AWS_)/.test(name)) delete process.env[name];

const { openStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { childLoops } = await import("../dist/runner/run-child-host.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { ARCHIL_API_KEY_ROW, claimComputer, runKey } = await import("../dist/workspace/index.js");
const { openRunWorkspace } = await import("../dist/workspace/run-workspace.js");
const { listFiles } = await import("../dist/run-files.js");
const { putSealedKey } = await import("../dist/server-keys.js");
const { saveArchilSettings, storeAgentDisk } = await import("../dist/archil-settings.js");
const { sealColumn, sealedAt } = await import("../dist/store/seal.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { FOLDER_SYNC_FAILED } = await import("../dist/timeline/index.js");
const { keptKeyOf } = await import("../dist/workspace/computer-kept.js");
const { END_PROGRAMS_MS, registerComputerRelease } = await import("../dist/runner/final-sync.js");
const { createReleaseWindow } = await import("../dist/runner/loop/release.js");
const { hostLifecycle } = await import("../dist/runner/adapter-loop.js");
const { KINDS: JOURNAL_KINDS } = await import("../dist/runner/journal-kinds.js");

const RUN = "run-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };
const ARCHIL = { diskId: "dsk-0000000000000005", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
const HELLO = { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] };
const FAUX_HARNESS = new URL("./fixtures/faux-harness.mjs", import.meta.url).pathname;
after(closeOpenSessions);

/** A background program that takes a moment, then writes `bye.txt`, when it is asked to stop: longer than the sync that
 *  the signal itself asks for, which nothing waits for. */
const WRITES_AT_TERM = "trap 'sleep 1; echo bye > bye.txt; exit 0' TERM; touch ready; while :; do sleep 0.05; done";
/** The same for a run on its agent's one folder, whose shell starts there and whose own folder is inside. */
const WRITES_OWN_AT_TERM = WRITES_AT_TERM.replace("> bye.txt", `> runs/${RUN}/work/bye.txt`);
/** One that does not stop when asked. */
const IGNORES_TERM = "trap '' TERM; touch ready; while :; do sleep 0.05; done";

/** The sandbox: real processes in a folder of this machine, which only tar.pull copies out. `seen.programs`: each
 *  background program's last state; `seen.signals`: what each was sent. `seen.silent`, once it says so, has a signal never
 *  answered. `seen.removing` is told of each removal of the run's scratch: the end's sweep, after the last save. */
function sandbox(dir) {
  const held = new Map();
  const seen = { made: 0, root: undefined, signals: [], programs: async () => [], kill: async () => {}, silent: () => false, removing: () => {} };
  const computerOf = (root, epoch) => {
    const one = realProcesses(fakeComputer(root, { readBack: { kind: "sync", epoch }, deep: true }), root);
    const { "process.start": start, "process.wait": wait, "process.signal": signal } = one.overrides;
    const started = [];
    one.overrides["process.start"] = async (params) => {
      const made = await start(params);
      started.push({ id: made.id, pid: made.pid, argv: params.argv, startedAt: Date.now() });
      return made;
    };
    one.overrides["process.signal"] = (params) => {
      seen.signals.push(params.signal);
      return signal(params);
    };
    const list = () => Promise.all(started.map(async (each) => ({ ...each, ...(await wait({ id: each.id, timeoutMs: 0 })) })));
    one.overrides["process.list"] = async () => ({ processes: await list(), truncated: false, next: 0 });
    const call = one.client.call.bind(one.client);
    one.client.call = (method, params, options) => {
      // A call with no answer ends as a client's does: when its caller's signal fires.
      if (method === "process.signal" && seen.silent()) return new Promise((resolve) => {
        const cut = () => resolve({ ok: false, error: { code: "aborted", message: "the call was cut" } });
        if (options.signal.aborted) cut();
        else options.signal.addEventListener("abort", cut, { once: true });
      });
      if (method === "files.remove" && params.path.endsWith("/.agentrun/tmp")) seen.removing();
      return call(method, params, options);
    };
    seen.programs = async () => (await list()).filter((each) => each.argv[3] === "agentrun-background");
    seen.kill = async () => {
      for (const each of started) await signal({ id: each.id, signal: "KILL" });
    };
    const pulls = new Map();
    one.overrides["tar.pull.begin"] = ({ path }) => {
      const id = `t${randomUUID()}`;
      pulls.set(id, execFileSync("tar", ["-cf", "-", "-C", join(root, relative("/workspace", path)), "."], { maxBuffer: 1 << 26 }));
      return { id };
    };
    one.overrides["tar.pull.read"] = ({ id, maxBytes = 262_144 }) => {
      const part = pulls.get(id).subarray(0, maxBytes);
      pulls.set(id, pulls.get(id).subarray(maxBytes));
      return { data: part.toString("base64"), eof: part.length < maxBytes };
    };
    one.overrides["tar.pull.end"] = ({ id }) => (pulls.delete(id), {});
    return one;
  };
  const provider = {
    id: "daytona",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    list: async () => ({ ok: true, value: [] }),
    async create(spec) {
      const ref = { id: `c${++seen.made}`, name: `c${seen.made}` };
      seen.root = mkdtempSync(join(dir, "box-"));
      held.set(ref.id, computerOf(seen.root, Number(spec.labels["agentrun.epoch"])));
      return { ok: true, value: ref };
    },
    async connect({ id }) {
      const one = held.get(id);
      if (!one) return { ok: false, error: { code: "gone", message: `no computer ${id}` } };
      return { ok: true, value: { client: { call: (method, params, options) => one.client.call(method, params, options), close() {} }, hello: HELLO, close: async () => {} } };
    },
    async attach(ref) {
      const one = held.get(ref.id);
      if (!one) return { ok: false, error: { code: "not_found", message: `no computer ${ref.id}` } };
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", mount: (await one.readBack()).value } } };
    },
    async release() {
      return { ok: true, value: undefined };
    },
  };
  return { provider, seen };
}

const results = (body) => (body?.messages ?? []).flatMap((message) => (Array.isArray(message.content) ? message.content : [])).filter((block) => block?.type === "tool_result").length;

/** A run that starts `command` in the background, looks until it is up, then answers, or asks the person (`park`).
 *  `where`: the runner's own loop or a process of its own. `harness`: "codex" runs the CLI spec. `lost`: the runner's
 *  fence says, from the last answer on, that the claim holds no longer. `silent`: from then on the computer answers no
 *  signal. `refused`: a file the disk takes no write of. `shared`: the run is on its agent's one folder (workspace/shared-copy.ts),
 *  its computer holding a copy of it. */
async function ran(t, { command = WRITES_AT_TERM, park = false, where = "runner", harness = "pi", lost = false, silent = false, refused, shared = false } = {}) {
  const cli = harness === "codex";
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "bg-final-sync-"));
  // These tests run concurrently. Give both roles this test's schema without changing the process environment.
  const schema = onPostgres ? await freshSchema(t) : undefined;
  if (schema) atTestEnd(() => dropSchema(schema), t);
  const target = { dataDir: dir, url: PG_URL ?? "", env: {} };
  // A small pool: these rows run side by side, and the files beside this one share the same database.
  if (onPostgres) target.env = { AGENTRUN_STORE_SCHEMA: schema, AGENTRUN_STORE_POOL_SIZE: "3" };
  const server = await openStore({ ...target, role: "server" });
  const store = await openStore({ ...target, role: "runner" });
  let answered = false;
  const box = sandbox(dir);
  const gw = await startFauxGateway({
    call: ({ body }) => {
      const had = results(body);
      if (had === 0) return { name: "bash_background", input: { command } };
      // Looked at until it says it is up.
      if (!existsSync(join(box.seen.root, "ready"))) return { name: "bash_output", input: { id: "1" } };
      const first = !answered;
      answered = true;
      return park && first ? { name: "ask_person", input: { question: "Go on?" } } : undefined;
    },
    text: "done",
  });
  let runner;
  t.after(async () => {
    await runner?.close();
    await box.seen.kill();
    await gw.close();
    await store.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const tools = cli ? ["bash", "bash_background"] : ["bash_background", "bash_output", "ask_person"];
  const instructions = cli ? `Start in the background, then wait for the file ready: ${JSON.stringify(command)}.` : "Work.";
  await server.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions, tools, ...(cli ? { harness } : {}), computer: { kind: "sandbox", provider: "daytona" } } });
  await putSealedKey(server, SEAL_KEY, "ANTHROPIC_API_KEY", "not-a-secret-background");
  await putSealedKey(server, SEAL_KEY, "DAYTONA_API_KEY", "fake-test-key");
  await saveArchilSettings(server, ARCHIL);
  await storeAgentDisk(server, "agent-1", { diskId: ARCHIL.diskId });
  await server.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key"));
  const model = cli ? { provider: "openai", modelId: "gpt-6.1-sol" } : { provider: "anthropic", modelId: "claude-sonnet-5-5" };
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness, model, ...(shared ? { one_file_system: "agent" } : {}) } });
  await server.flush?.();
  box.seen.silent = () => silent && answered;

  const disk = new FakeArchilDisk();
  disk.id = ARCHIL.diskId;
  disk.pageSize = 1_000;
  disk.files.set(`${runKey("agent-1", RUN)}/held.txt`, Buffer.from("held"));
  // The disk takes no write of the file named `refused`.
  for (const op of ["putObject", "createObject"]) {
    const write = disk[op].bind(disk);
    disk[op] = async (key, body) => {
      if (refused && key.endsWith(`/${refused}`)) {
        box.seen.atRefusal ??= [(await box.seen.programs()).map(each => each.running), Boolean(await store.settings.get(keptKeyOf(RUN)))];
        throw new Error("made-up disk failure");
      }
      return write(key, body);
    };
  }
  const saved = (name) => {
    const bytes = disk.files.get(`${runKey("agent-1", RUN)}/${name}`);
    return bytes === undefined ? undefined : Buffer.from(bytes).toString();
  };
  /** What the disk held of bye.txt as the end's sweep began. */
  let atSweep;
  box.seen.removing = () => void (atSweep ??= { bye: saved("bye.txt") });
  const control = archilControlFetch();
  const lines = [];
  const log = (line) => void lines.push(String(line));
  const env = {
    PATH: process.env.PATH, TMPDIR: dir, NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT ?? "1",
    ...(cli ? { AGENT_MODEL_BASE_URL: `${gw.url}/v1`, AGENT_MODEL: model.modelId, AGENT_MODEL_API_KEY: "not-a-secret", AGENT_MODEL_PRICE: "1,2,0.5", AGENTRUN_HARNESS_TABLE: fauxTable(FAUX_HARNESS) } : { ANTHROPIC_BASE_URL: gw.url }),
  };
  const computerDeps = { kinds: KINDS, providers: { daytona: () => box.provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 600_000, network: "none" }), check: { readBackOf }, keepsUnsaved: true, log };
  const deps = { env, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf: cli ? async () => assert.fail("a CLI run takes no pi route") : routeOf, computerForClaim: claimComputer, computerDeps, makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch }, log };
  const specOf = cli ? cliRunSpecFromLaunch : adapterRunSpecFromLaunch;
  const loops = where === "process"
    ? childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log })
    : createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (name, given) => (name === harness ? createAdapterLoop((claim, run) => specOf(given, run, deps, claim)) : undefined) });
  // A silent computer also holds the end's own calls until its release's cut: made short here.
  const createLoop = (loopDeps) => loops({ ...loopDeps, ...(lost ? { stillHolds: async () => !answered && (await loopDeps.stillHolds()) } : {}), ...(silent ? { releaseBoundMs: 15_000 } : {}) });
  runner = startRunner({ store, name: "runner-a", ...TIMING, createLoop });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return !["queued", "running"].includes(now.state) && now.runner === null && now;
  }, "the run rests", 90_000).catch(async (error) => { throw new Error(`${error.message}\n${lines.join("\n")}`); });
  assert.equal(row.state, park ? "parked" : "ended", `${JSON.stringify(row)}\n${lines.join("\n")}`);
  const endedLines = (await runTimeline(server, RUN, ctx)).filter((entry) => /^Ended with the run:/.test(entry.summary ?? "")).map((entry) => entry.summary);
  const { entries } = await journalRecords(server.journal({ runId: RUN, runner: "reader", epoch: row.epoch, until: 0, from: row.state }), ctx);
  const said = entries.filter((entry) => entry.kind === FOLDER_SYNC_FAILED);
  const kept = Boolean(await store.settings.get(keptKeyOf(RUN)));
  if (refused) box.seen.pickup = [await store.settings.get("computer_keep_for:" + RUN), (await store.settings.all({ prefix: "computer_unsaved_keep:" }))[0]?.value];
  /** The run's list of its own files, as the server reads it off the disk. */
  const listed = async () => {
    const opened = await openRunWorkspace({ mode: 2, agentId: "agent-1", runId: RUN, redact: Object.assign((words) => words, { heldValues: () => [] }), archil: { disk, region: ARCHIL.region, token: async () => "fake" }, log });
    return (await listFiles(opened.workspace, 100)).files.map((file) => file.path);
  };
  const copiedShared = disk.files.has(`${runKey("agent-1", RUN).replace(/work$/, "copy.json")}`);
  return { saved, listed, copiedShared, atSweep, seen: box.seen, endedLines, lines, said, kept };
}

const ONE = ["Ended with the run: 1 background command that was still running."];
const warned = (run) => run.lines.filter((line) => !line.includes("event=step")).join("\n");

describe("a run's background programs and its last save", { concurrency: 3 }, () => {
  for (const [name, how] of [["on the runner's own loop", {}], ["in a process of its own", { where: "process" }], ["a CLI harness", { harness: "codex" }]]) {
    test(`what a program writes when it is asked to stop at the run's end is in the run's folder with the last save, the program counted once (${name})`, { timeout: 150_000 }, async (t) => {
      const run = await ran(t, how);
      assert.deepEqual(run.atSweep, { bye: "bye\n" }, warned(run));
      assert.equal(run.saved("bye.txt"), "bye\n");
      assert.deepEqual(run.seen.signals, ["TERM"]);
      assert.deepEqual(run.endedLines, ONE);
      assert.deepEqual([run.said, run.kept], [[], false]);
    });
  }

  test("what a program writes in the run's folder as it is asked to stop is on the disk and among the run's files, where the run's computer holds a copy of its agent's folder", { timeout: 150_000 }, async (t) => {
    const run = await ran(t, { shared: true, command: WRITES_OWN_AT_TERM });
    assert.equal(run.copiedShared, true, "the copy of a shared folder keeps its list");
    assert.deepEqual(run.atSweep, { bye: "bye\n" }, warned(run));
    assert.equal(run.saved("bye.txt"), "bye\n");
    assert.ok((await run.listed()).includes("bye.txt"));
    assert.deepEqual(run.seen.signals, ["TERM"]);
    assert.deepEqual([run.endedLines, run.said, run.kept], [ONE, [], false]);
  });

  test("a file written as the program is asked to stop, which the disk does not take, is said on the run, and the computer is kept", { timeout: 150_000 }, async (t) => {
    const run = await ran(t, { refused: "bye.txt" });
    assert.equal(run.saved("bye.txt"), undefined);
    assert.equal(run.said.length, 1, warned(run));
    assert.equal(run.kept, true, warned(run));
  });

  test("a child runner ends every background program before the failed last save and keeps a quiet computer", { timeout: 150_000 }, async t => {
    const run = await ran(t, { where: "process", refused: "bye.txt" });
    assert.deepEqual([run.seen.signals, run.seen.atRefusal, run.endedLines], [["TERM"], [[false], false], ONE]);
    const [reasons, note] = run.seen.pickup;
    assert.deepEqual([reasons, note.sealed, note.until > Date.now()], [undefined, undefined, true]);
    assert.deepEqual([run.said.length, run.kept, (await run.seen.programs()).map(each => each.running)], [1, true, [false]], warned(run));
  });

  test("a park leaves the program running", { timeout: 150_000 }, async (t) => {
    const run = await ran(t, { park: true });
    assert.deepEqual(run.seen.signals, []);
    assert.deepEqual((await run.seen.programs()).map((each) => each.running), [true]);
    assert.equal(run.saved("bye.txt"), undefined);
  });

  test("a program that does not stop is ended by force, and the last save is made", { timeout: 150_000 }, async (t) => {
    const run = await ran(t, { command: IGNORES_TERM });
    assert.deepEqual(run.seen.signals, ["TERM", "KILL"]);
    assert.equal(run.saved("ready"), "");
    assert.deepEqual((await run.seen.programs()).map((each) => each.running), [false]);
    assert.deepEqual(run.endedLines, ONE);
  });

  test("a computer that does not answer when asked to end the programs: the last save is made all the same, after the wait's bound, and one line of the log says so", { timeout: 150_000 }, async (t) => {
    const run = await ran(t, { silent: true });
    assert.equal(run.saved("ready"), "", warned(run));
    assert.deepEqual(run.said, []);
    assert.equal(run.lines.filter((line) => line.endsWith("may not have ended before the last save of its folder: they did not end within 10 s")).length, 1, warned(run));
    assert.deepEqual(run.endedLines, ONE);
  });

  test("a claim that holds the run no longer ends nothing before the last save", { timeout: 150_000 }, async (t) => {
    const run = await ran(t, { lost: true });
    assert.deepEqual(run.atSweep, undefined, "nor is its scratch swept");
    assert.equal(run.saved("ready"), "", "the save was made");
    assert.equal(run.saved("bye.txt"), undefined, "the program ran on through it");
  });
});

/** One claim's release at the run's end over an in-memory journal: a copied folder's final sync (`sync`, as `finalSync`
 *  has it) behind the end of its programs (`end`), with a hook after them. `closeIn`: what is left of a runner's close
 *  window as the release reads it, undefined with no close. */
async function released(t, { end, sync = async () => ({ ok: true, value: undefined }), finalSync = {}, closeIn = () => undefined, boundMs = 35_000, deadlineMs }) {
  const harness = await durable.Harness.open(new durable.MemoryStorage(), { models: createModels(), registry: durable.createRegistry(), onReport: () => {} }, ctx);
  t.after(() => harness.close(ctx));
  await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
  const [order, lines, held] = [[], [], []];
  const began = Date.now();
  const life = hostLifecycle();
  const computer = { finalSync: { provider: "daytona", sync: async () => (order.push(["sync", Date.now() - began]), sync()), copy: async () => undefined, ...finalSync } };
  registerComputerRelease(life.register, computer, { runId: "run-1", log: (line) => void lines.push(line), redact: (text) => text, ...(deadlineMs ? { deadlineMs } : {}) }, async () => {
    order.push(["end", Date.now() - began]);
    await end();
  });
  life.register.beforeRelease(() => void order.push(["next"]));
  const releaseBy = () => {
    const left = closeIn();
    return left === undefined ? undefined : Date.now() + left;
  };
  const window = createReleaseWindow({ releaseBoundMs: boundMs, releaseBy, releaseHeld: (ms) => void held.push(ms) }, { gate: undefined, settled: undefined, specNow: { lifecycle: life }, parked: undefined, clearParked() {}, hostReleased: false });
  await window.hooksFor(harness, "end")();
  const entries = (await (await harness.conversation(durable.ROOT_CONVERSATION_ID, ctx)).entries({ order: "ascending" }, 500, undefined, ctx)).items;
  return { order: order.map(([what]) => what), syncAt: order.find(([what]) => what === "sync")?.[1], lines, held: held.reduce((sum, ms) => sum + ms, 0), said: entries.filter((entry) => entry.kind === FOLDER_SYNC_FAILED), cut: entries.some((entry) => entry.kind === JOURNAL_KINDS.releaseCut) };
}
const never = () => new Promise(() => {});

describe("the wait for the programs before the last save", { concurrency: 4 }, () => {
  test("programs that do not end within the bound leave the save untouched: it has its own time after it, and the release's bound moved by the wait", { timeout: 60_000 }, async (t) => {
    const run = await released(t, { end: never, boundMs: 2_000, deadlineMs: 800, sync: () => delay(500, { ok: true, value: undefined }) });
    assert.ok(run.syncAt >= END_PROGRAMS_MS - 100 && run.syncAt < END_PROGRAMS_MS + 3_000, `the save began at ${run.syncAt} ms`);
    assert.deepEqual([run.order, run.said, run.cut], [["end", "sync", "next"], [], false]);
    assert.ok(run.held >= END_PROGRAMS_MS - 100 && run.held <= END_PROGRAMS_MS, `the bound moved by ${run.held} ms`);
  });

  test("an end that fails leaves the save to be made at once, and one line of the log says so", async (t) => {
    const run = await released(t, { end: async () => { throw new Error("made-up failure"); } });
    assert.deepEqual([run.order, run.said], [["end", "sync", "next"], []]);
    assert.deepEqual(run.lines, ["run run-1: its background programs may not have ended before the last save of its folder: it failed"]);
  });

  test("a close window that does not hold both the wait and the save's own full bound has the save go first, with no wait; one that holds both ends the programs first", async (t) => {
    // 10 s for the programs; 15 s for the save, and 30 s more while it moves.
    const short = await released(t, { end: never, closeIn: () => 50_000 });
    assert.deepEqual([short.order, short.held, short.lines], [["sync", "next"], 0, []]);
    assert.ok(short.syncAt < 1_000);
    const long = await released(t, { end: async () => {}, closeIn: () => 60_000 });
    assert.deepEqual(long.order, ["end", "sync", "next"]);
  });

  test("a close that comes while the programs are being ended leaves that wait once only the save's time is left", async (t) => {
    const began = Date.now();
    const run = await released(t, { end: never, closeIn: () => (Date.now() - began < 500 ? undefined : 40_000) });
    assert.deepEqual(run.order, ["end", "sync", "next"]);
    assert.ok(run.syncAt < 3_000, `the save began at ${run.syncAt} ms`);
    assert.match(run.lines.join("\n"), /the runner's close leaves no more time for it$/);
  });

  test("a mounted folder is asked to end nothing before its save", async (t) => {
    const run = await released(t, { end: never, finalSync: { mounted: true } });
    assert.deepEqual(run.order, ["sync", "next"]);
  });
});
