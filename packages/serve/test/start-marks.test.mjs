// The step marks of a run's first tool call (src/step-marks.ts), each piece of time from the model's tool_use to the
// command's result that had no mark of its own:
// - the gate before the call's intent, whole (loop.gate) and its parts: the kernel's beforeIntent hooks
//   (loop.gate.intent), the cap's wrap-up read of the run's spend (loop.gate.wrap_up) and the run's own gate
//   (loop.gate.spec);
// - from the gate's allow to the host's call (loop.tool.checkpoint: pi's execute checkpoint commit and its execute's
//   reads), the flush before a side effect (loop.tool.flush), the call's COMPUTER_CALLS commit (loop.tool.calls), the
//   kernel's beforeResult point (loop.tool.before_result) and from the host's answer to the next model request
//   (loop.tool.result: pi's afterTool and its result commit);
// - the run process's ask to make its sandbox, across the channel to the runner (computer.hop), the synced folder's
//   listing on the disk (computer.stored: its pages and entries), each read of the machine by its provider
//   (computer.provider_attach: its ordinal in the claim and its caller) and each sync of the synced folder
//   (computer.sync: the call that asked it, the entries listed and put, whether it answers more than one call).
// The loop's steps are said once, for the claim's first tool call; the computer's each time. Their fields are counts,
// ordinals and fixed words: never a path, a file's name, a key or the command.
//
// A Mode 2 run in a process of its own (run-child-host.ts childLoops), on a loopback Daytona sandbox that holds the run's
// folder as a synced folder over the Archil fake, its model a loopback gateway that asks one bash call and then answers;
// the claim's second read of its machine (the runner's folder for the MCP's files, attachedIn) and a remake's, at the
// claim's own seam; the sync's fields at syncingClient over syncOf.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { readBackOf, syncingClient } from "@parcha/agentrun-computer";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";
import { memoryIntervals } from "./memory-intervals.mjs";

// No host model setting or model key from this process reaches the run below: its model is the loopback gateway's.
for (const name of Object.keys(process.env)) if (/^(AGENT_MODEL|ANTHROPIC_|OPENAI_|OPENROUTER_|AWS_)/.test(name)) delete process.env[name];

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { archilWorkspace, claimComputer, computerForClaim, runKey, ARCHIL_API_KEY_ROW } = await import("../dist/workspace/index.js");
const { childLoops } = await import("../dist/runner/run-child-host.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { putSealedKey } = await import("../dist/server-keys.js");
const { saveArchilSettings, storeAgentDisk } = await import("../dist/archil-settings.js");
const { sealColumn, sealedAt } = await import("../dist/store/seal.js");
const { bookedIn } = await import("../dist/paid-calls.js");
const { attachedIn, runHands } = await import("../dist/workspace/run-tools.js");
const { finalGuarded, syncOf } = await import("../dist/workspace/synced-folder.js");
const { stepMarks } = await import("../dist/step-marks.js");
const { stepMarksOf } = await import("../scripts/run-steps.mjs");

const RUN = "run-1";
const AGENT = "agent-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const DISK = { diskId: "dsk-0000000000000005", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
/** Keys of the run's: fakes, never a real key's shape. */
const SEALED = "fake-test-key-start-marks-model-0001";
const DAYTONA_KEY = "fake-test-key-start-marks-daytona-0001";
const ARCHIL_KEY = "fake-test-key-start-marks-archil-0001";
const PROMPT = "List the start-marks folder please.";
const COMMAND = "echo start-marks-command-body";
/** The files the run's disk holds before its claim: their names never reach a mark. */
const FILES = ["start-marks-alpha.txt", "start-marks-beta.txt", "start-marks-dir/start-marks-gamma.txt"];
const HELLO = { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] };
after(closeOpenSessions);

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
const scratch = (name) => {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), name)));
  dirs.push(dir);
  return dir;
};

const until = async (done, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** The fields of each save's line but how long its listing took, which every one of these saves says. */
const syncLines = (lines) => stepMarksOf(lines.join("\n")).filter((one) => one.step === "computer.sync").map(({ fields: { list_ms, ...rest } }) => {
  assert.match(String(list_ms), /^\d+$/);
  return rest;
});
/** Each step's fields as `name=value`, every one a label, a count or an ordinal: never a path, a name or a key. */
const FIELD = /^(vendor=[a-z0-9-]+|count=\d+|mode=[a-z0-9_]+|from=[a-z_]+|epoch=\d+|kept=1|lazy=1|pages=\d+|entries=\d+|ordinal=\d+|caller=(setup|attach_to|following|attached_in|hands|remake)|why=[a-z]+(\.[a-z]+)*|listed=\d+|list_ms=\d+|put=\d+|coalesced=[01]|failed=1|bytes=\d+|files=\d+|largest=\d+|disk_ms=\d+|computer_ms=\d+)$/;

/** The computerd calls a sync is asked by (mount-archil.ts syncingClient): one that may change the folder, or a read that
 *  saw its process end; `claim`, the claim's own (its release's final one). */
const SYNC_WHY = new Set(["files.write", "files.move", "files.remove", "files.mkdir", "tar.push.begin", "tar.push.end", "tar.push.write", "exec.run", "process.start", "process.write", "process.signal", "process.wait", "process.read", "claim"]);

/** A Daytona sandbox vendor on loopback: each create a fake computer over a folder of its own, holding the run's folder
 *  as a synced folder read back under the claim's epoch (its labels'). */
function syncedVendor() {
  const held = new Map();
  const provider = {
    id: "fake",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    async list(labels) {
      const listed = [...held.values()].filter((one) => Object.entries(labels).every(([name, value]) => one.labels[name] === value));
      return { ok: true, value: listed.map((one) => ({ ref: one.ref, labels: one.labels, state: "running", network: "none" })) };
    },
    async create(spec, context) {
      context.mark?.("create", 0);
      assert.deepEqual(spec.mount, { kind: "sync" }, "the run's folder is synced into it");
      const ref = { id: `c${held.size + 1}`, name: `c${held.size + 1}` };
      const epoch = Number(spec.labels["agentrun.epoch"]);
      held.set(ref.id, { ref, labels: spec.labels, computer: fakeComputer(scratch("start-marks-box-"), { readBack: { kind: "sync", epoch } }) });
      return { ok: true, value: ref };
    },
    async connect(ref) {
      const one = held.get(ref.id);
      return { ok: true, value: { client: one.computer.client, hello: HELLO, close: async () => {} } };
    },
    async attach(ref) {
      const one = held.get(ref.id);
      if (!one) return { ok: false, error: { code: "not_found", message: `no fake computer has the id ${ref.id}` } };
      const read = await one.computer.readBack();
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", ...(read.ok ? { mount: read.value } : {}) } } };
    },
    async release(ref) {
      held.delete(ref.id);
      return { ok: true, value: undefined };
    },
  };
  return { provider, held };
}

/** run-1 in Mode 2 on a synced Daytona sandbox, in a process of its own, its model asking one bash call and then
 *  answering: until it rests. The log (every line the runner, its loops and the run's process said, in order), the
 *  gateway, the run's row and the disk. */
async function bashRun(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "start-marks-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const lines = [];
  const log = (line) => lines.push(line);
  let asked = 0;
  const gw = await startFauxGateway({
    call: (request) => (request.path.endsWith("/v1/messages") && (asked += 1) === 1 ? { name: "bash", input: { command: COMMAND } } : undefined),
    text: "done",
  });
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await gw.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: AGENT, name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", computer: { kind: "sandbox", provider: "daytona" }, tools: ["bash"] } });
  await putSealedKey(server, SEAL_KEY, "ANTHROPIC_API_KEY", SEALED);
  await putSealedKey(server, SEAL_KEY, "DAYTONA_API_KEY", DAYTONA_KEY);
  // Mode 2: the agent's Archil disk, the in-memory fake, its folder holding FILES.
  await saveArchilSettings(server, DISK);
  await storeAgentDisk(server, AGENT, { diskId: DISK.diskId });
  await server.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), ARCHIL_KEY));
  const disk = new FakeArchilDisk();
  disk.id = DISK.diskId;
  for (const name of FILES) disk.files.set(`${runKey(AGENT, RUN)}/${name}`, Buffer.from(`held ${name}`));
  const control = archilControlFetch();
  await server.runs.create({ id: RUN, agentId: AGENT, revisionId: "rev-1" }, { body: { input: { content: PROMPT }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } } });
  await server.flush?.();
  const env = { PATH: process.env.PATH, TMPDIR: dir, ANTHROPIC_BASE_URL: gw.url, AGENTRUN_TELEMETRY: "0", NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT ?? "1" };
  const vendor = syncedVendor();
  const computerDeps = { kinds: KINDS, providers: { daytona: () => vendor.provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), check: { readBackOf }, log };
  const deps = { env, data: dir, journal: (claim) => store.journal(claim), store, sealKey: SEAL_KEY, routeOf, computerForClaim: claimComputer, computerDeps, log, makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch } };
  const createLoop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log });
  runner = startRunner({ store, name: "runner-a", leaseMs: 60_000, stopMarginMs: 5_000, createLoop });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return ["ended", "failed", "stopped", "parked"].includes(now.state) && now.runner === null && now;
  }, "the run rests");
  return { lines, gw, row, disk };
}

/** The new steps of a first tool call on a synced sandbox, in the order their lines are said (each as its step ends),
 *  among the computer's steps they sit between: the gate's parts and the whole, pi's checkpoint and the flush; inside the
 *  call, the hop to the runner, the folder's listing, the image, the folder pushed in, the provider's read of the
 *  machine under the attach, the attach and the scratch folder; then the call's COMPUTER_CALLS commit (a Mode 2 run's
 *  computer calls come back from the runner's Workspace into the run's process as the tool call's, so they are recorded
 *  on its row), the beforeResult point and the result. */
const FIRST_CALL = [
  "loop.gate.intent",
  "loop.gate.wrap_up",
  "loop.gate.spec",
  "loop.gate",
  "loop.tool.checkpoint",
  "loop.tool.flush",
  "computer.hop",
  "computer.stored",
  "computer.image",
  "computer.folder",
  "computer.provider_attach",
  "computer.attach",
  "computer.scratch",
  "loop.tool.calls",
  "loop.tool.before_result",
  "loop.tool.result",
];

test("a Mode 2 run on a synced sandbox in a process of its own: its first bash call says each step from the gate to its result once, in order, with its fields; each sync of the folder is said with why it ran", { timeout: 120_000 }, async (t) => {
  const { lines, gw, row, disk } = await bashRun(t);
  assert.equal(row.state, "ended", `the run ran: ${JSON.stringify(row)}\n${lines.join("\n")}`);
  const answered = gw.requests.filter((request) => request.path.endsWith("/v1/messages")).at(-1);
  assert.ok(JSON.stringify(answered?.body?.messages ?? []).includes("tool_result"), "the bash call ran and its result went back to the model");
  const steps = lines.filter((line) => /(?:^|\s)event=step(?:\s|$)/.test(line));
  const marks = stepMarksOf(steps.join("\n"));
  assert.equal(marks.length, steps.length, `every step line parses:\n${steps.join("\n")}`);
  assert.ok(marks.every((mark) => mark.run === RUN), `each line its run's:\n${steps.join("\n")}`);
  const said = marks.map((mark) => mark.step).filter((step) => FIRST_CALL.includes(step));
  assert.deepEqual(said, FIRST_CALL, `each step once, in order:\n${steps.join("\n")}`);
  const one = (step) => marks.find((mark) => mark.step === step);
  // The folder's listing on the disk: every page its recursive listing read, and the entries it found.
  const listed = disk.calls.filter((call) => call.op === "listPage" && call.recursive && call.prefix === `${runKey(AGENT, RUN)}/`).length;
  const stored = one("computer.stored").fields;
  assert.deepEqual(Object.keys(stored), ["pages", "entries"], "the listing's pages and its entries");
  assert.equal(stored.pages, String(listed), "every page of the disk's listing of the folder");
  assert.ok(listed >= 2, `the listing took pages: ${listed}`);
  assert.ok(Number(stored.entries) >= FILES.length + 1, `the entries it listed, the three files and the folder above one among them: ${stored.entries}`);
  assert.deepEqual(one("computer.provider_attach").fields, { ordinal: "1", caller: "setup" }, "the claim's first read of its machine, by the sandbox's set-up");
  assert.deepEqual(one("computer.hop").fields, {}, "the hop says its length alone");
  // What the folder's push moved and what it waited for: numbers alone beside the provider's label.
  const { vendor, ...pushed } = one("computer.folder").fields;
  assert.deepEqual(Object.keys(pushed), ["files", "bytes", "largest", "disk_ms", "computer_ms"], `beside ${vendor}`);
  assert.ok(Object.values(pushed).every((value) => /^\d+$/.test(value)), JSON.stringify(pushed));
  // The three files and the run's own message (inputs/message.md), no directory among them.
  const sizes = [...FILES, "inputs/message.md"].map((name) => disk.files.get(`${runKey(AGENT, RUN)}/${name}`).length);
  assert.deepEqual([pushed.files, pushed.bytes, pushed.largest], [sizes.length, sizes.reduce((sum, size) => sum + size, 0), Math.max(...sizes)].map(String));
  // The syncs inside the call: each after the scratch folder (set up unsynced) and before its beforeResult point.
  const at = (step) => marks.findIndex((mark) => mark.step === step);
  const syncs = marks.slice(at("computer.scratch"), at("loop.tool.before_result")).filter((mark) => mark.step === "computer.sync");
  assert.ok(syncs.length >= 2, `the bash call's process calls synced the folder at least twice:\n${steps.join("\n")}`);
  for (const sync of syncs) {
    assert.ok(SYNC_WHY.has(sync.fields.why), `a sync says the call that asked it: ${JSON.stringify(sync.fields)}`);
    assert.match(sync.fields.listed, /^\d+$/, "the entries it listed");
    assert.match(sync.fields.put, /^\d+$/, "the entries it put");
    assert.match(sync.fields.coalesced, /^[01]$/, "whether it answers more than one call");
  }
  assert.ok(Number(syncs[0].fields.put) >= 1, "the first sync puts the scratch folder the set-up made unsynced");
  // Only labels, counts and ordinals: never a key, the prompt, the command, a file's name or a path.
  for (const line of lines) for (const key of [SEALED, DAYTONA_KEY, ARCHIL_KEY]) assert.ok(!line.includes(key), `a line carries a key: ${line}`);
  for (const line of steps) for (const word of [PROMPT, COMMAND, "start-marks-command-body", "Work.", gw.url, "start-marks-", runKey(AGENT, RUN), "/workspace", DISK.diskId]) assert.ok(!line.includes(word), `a step line carries ${word}: ${line}`);
  for (const mark of marks) for (const [name, value] of Object.entries(mark.fields)) assert.match(`${name}=${value}`, FIELD, `a step's fields are labels, counts and ordinals: ${name}=${value}`);
});

test("every call a sync can say it was asked by passes the field check, a tar push's three words included", () => {
  for (const why of SYNC_WHY) assert.match(`why=${why}`, FIELD, `why=${why}`);
  assert.doesNotMatch("why=tar.push.", FIELD, "a word ends each dot");
});

/** The server's settings in memory, as the store keeps them. */
function memorySettings() {
  const rows = new Map();
  return {
    get: async (key) => (rows.has(key) ? structuredClone(rows.get(key)) : undefined),
    put: async (key, value) => void rows.set(key, structuredClone(value)),
    putIfAbsent: async (key, value) => structuredClone(rows.has(key) ? rows.get(key) : (rows.set(key, structuredClone(value)), value)),
    replaceIf: async (key, was, value) => rows.has(key) && JSON.stringify(rows.get(key)) === JSON.stringify(was) && (rows.set(key, structuredClone(value)), true),
    removeIf: async (key, was) => rows.has(key) && JSON.stringify(rows.get(key)) === JSON.stringify(was) && rows.delete(key),
    remove: async (key) => void rows.delete(key),
    all: async (filter) => [...rows].filter(([key]) => !filter?.prefix || key.startsWith(filter.prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
  };
}

/** A Mode 2 claim (epoch 3) of a synced Daytona sandbox at the claim's own seam (computerForClaim), over the Archil fake
 *  `disk` holding three files: made at the run's first call of it. `lose(id, method)`: the provider deletes that machine
 *  at that call. The runner's log is `lines`. */
async function syncedClaim(lines) {
  const keys = new Map();
  const store = {
    agents: { revision: async () => undefined },
    sealedKeys: { get: async (name) => keys.get(name), put: async (name, sealed) => void keys.set(name, sealed), remove: async () => {}, all: async () => [], clock: async () => Date.now() },
    computerLedger: { put: async () => {}, get: async () => undefined, list: async () => [], remove: async () => {} },
    computerIntervals: memoryIntervals(),
    settings: memorySettings(),
  };
  const sealKey = Buffer.alloc(32, 9);
  await putSealedKey(store, sealKey, "DAYTONA_API_KEY", DAYTONA_KEY);
  const disk = new FakeArchilDisk();
  const folder = runKey("acme", "r1");
  for (const name of ["a.txt", "b.txt", "c.txt"]) disk.files.set(`${folder}/${name}`, Buffer.from(name));
  const record = { lose: () => false };
  const held = new Map();
  let made = 0;
  const provider = {
    id: "fake", version: "0", capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }), check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    list: async () => ({ ok: true, value: [] }),
    async create() {
      const id = `c${(made += 1)}`;
      held.set(id, fakeComputer(scratch("start-marks-claim-"), { readBack: { kind: "sync", epoch: 3 } }));
      return { ok: true, value: { id, name: id } };
    },
    async connect(ref) {
      const client = {
        async call(method, params) {
          if (!held.has(ref.id)) return { ok: false, error: { code: "gone", message: `the connection to ${ref.id} ended` } };
          if (record.lose(ref.id, method)) {
            held.delete(ref.id);
            return { ok: false, error: { code: "gone", message: `the connection to ${ref.id} ended` } };
          }
          return held.get(ref.id).client.call(method, params);
        },
        close() {},
      };
      return { ok: true, value: { client, hello: HELLO, close: async () => {} } };
    },
    async attach(ref) {
      const one = held.get(ref.id);
      if (!one) return { ok: false, error: { code: "not_found", message: `no fake computer has the id ${ref.id}` } };
      const read = await one.readBack();
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", ...(read.ok ? { mount: read.value } : {}) } } };
    },
    async release(ref) {
      held.delete(ref.id);
      return { ok: true, value: undefined };
    },
  };
  const workspace = archilWorkspace(disk, folder);
  const answer = await computerForClaim({ runId: RUN, epoch: 3, server: "0123456789ab", startedAt: 1_764_547_200_000, computer: { kind: "sandbox", provider: "daytona" } }, store, {
    mode: 2, kinds: KINDS, sealKey, providers: { daytona: () => provider },
    spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }),
    workspace, check: { readBackOf, epoch: 3 }, log: (line) => void lines.push(line),
    launchRetry: { pausesMs: [1, 1], leastMs: 1, totalMs: 60_000 },
  });
  const inTool = (body) => bookedIn({ call: "toolu_1", pause: async () => {} }, body);
  return { answer, workspace, record, inTool, held };
}

test("each read of the claim's machine by its provider is said with its ordinal in the claim and its caller: the set-up's, then the runner's folder that follows the sandbox (attachedIn), then a remake's", { timeout: 60_000 }, async (t) => {
  const lines = [];
  const { answer, workspace, record, inTool } = await syncedClaim(lines);
  t.after(() => answer.release().catch(() => {}));
  const hands = await runHands(workspace, answer.computer, { mode: 2, noExec: undefined, context: BACKGROUND_CONTEXT, mark: stepMarks(RUN, (line) => void lines.push(line)) });
  await inTool(() => hands.workspace.write("one.txt", "1\n"));
  const reads = () => stepMarksOf(lines.join("\n")).filter((mark) => mark.step === "computer.provider_attach").map((mark) => mark.fields);
  assert.deepEqual(reads(), [{ ordinal: "1", caller: "setup" }], `the first call made it, its set-up's attach reading it:\n${lines.join("\n")}`);
  await inTool(() => hands.workspace.write("two.txt", "2\n"));
  assert.equal(reads().length, 1, "a later call of the run's tools reads nothing again");
  const filed = await attachedIn(workspace, answer.computer);
  await filed.write("filed.txt", "filed\n");
  assert.deepEqual(reads(), [{ ordinal: "1", caller: "setup" }, { ordinal: "2", caller: "following" }], `the runner's folder for the MCP's files reads it again:\n${lines.join("\n")}`);
  // Lost: the next call starts a new one in its place, whose folder is read back before it serves the call.
  record.lose = (id, method) => id === "c1" && method === "files.stat";
  const client = answer.computer.computer.client;
  assert.equal((await inTool(() => client.call("files.stat", { path: "/workspace" }))).ok, false, "the call the loss cut fails");
  const next = await inTool(() => client.call("files.stat", { path: "/workspace" }));
  assert.equal(next.ok, true, `the next runs on the new one: ${JSON.stringify(next)}\n${lines.join("\n")}`);
  assert.deepEqual(reads(), [{ ordinal: "1", caller: "setup" }, { ordinal: "2", caller: "following" }, { ordinal: "3", caller: "remake" }], `the remake reads its new machine:\n${lines.join("\n")}`);
  // Its folder listed on the disk at the first call (three files, in two pages of the fake's two), and again at the remake,
  // the files written since among it.
  const stored = stepMarksOf(lines.join("\n")).filter((mark) => mark.step === "computer.stored").map((mark) => mark.fields);
  assert.equal(stored.length, 2, "the claim's listing and the remake's");
  assert.deepEqual(stored[0], { pages: "2", entries: "3" }, "the claim's listing: three files in two pages");
  assert.ok(Number(stored[1].entries) > 3 && Number(stored[1].pages) >= 2, `the remake's listing holds what was written since: ${JSON.stringify(stored[1])}`);
  for (const line of lines.filter((one) => / event=step /.test(one))) for (const word of ["a.txt", "one.txt", "filed.txt", "acme", "/workspace"]) assert.ok(!line.includes(word), `a step line carries ${word}: ${line}`);
});

test("a large file being written is left by the sync a program's start alone asked, said with its size; any other call's sync, the last one, and one of its own after a while leave none", { timeout: 60_000 }, async () => {
  const lines = [];
  const mark = stepMarks(RUN, (line) => void lines.push(line));
  const made = [];
  let gate;
  const folder = {
    async sync(options = {}) {
      made.push(options.moving ? "may leave" : "all");
      options.listed?.(1);
      if (gate) await gate;
      options.moving?.(1, 5_000_000);
      return { ok: true, value: { put: 0, mkdir: 0, removed: 0, meta: false } };
    },
  };
  const held = { folder };
  const raw = { call: async () => ({ ok: true, value: {} }), close() {} };
  const start = (client) => client.call("process.start", { argv: ["true"] });
  const of = (movingMs) => { const sync = syncOf(held, mark, undefined, undefined, movingMs); return { sync, client: syncingClient(raw, sync) }; };
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Its own sync comes though no call does, once.
  const alone = of(50);
  await start(alone.client);
  await until(() => made.length === 2, "the sync of its own");
  await pause(200);
  assert.deepEqual(made.splice(0), ["may leave", "all"]);
  assert.deepEqual(stepMarksOf(lines.join("\n")).map(({ fields: { why, moving, moving_bytes } }) => ({ why, moving, moving_bytes })), [
    { why: "process.start", moving: "1", moving_bytes: "5000000" },
    { why: "process.start", moving: undefined, moving_bytes: undefined },
  ]);

  // Shared by another call than a start, in either order, it leaves none; shared by starts alone, it may.
  const shared = of(60_000);
  for (const [calls, then] of [[["process.start", "process.wait"], "all"], [["files.write", "process.start"], "all"], [["process.start", "process.start"], "may leave"]]) {
    let open;
    gate = new Promise((resolve) => (open = resolve));
    const first = start(shared.client);
    await until(() => made.length === 1, "the first sync runs");
    const rest = calls.map((method) => shared.client.call(method, {}));
    await pause(20);
    gate = undefined;
    open();
    await Promise.all([first, ...rest]);
    assert.deepEqual(made.splice(0), ["may leave", then], calls.join(" and "));
  }

  // The last sync takes it, and none comes after it; nor after the connection was cut for good.
  const last = of(50);
  await start(last.client);
  await last.sync(undefined, { last: true });
  await pause(200);
  assert.deepEqual(made.splice(0), ["may leave", "all"]);
  const cut = new AbortController();
  held.cut = { signal: cut.signal };
  await start(of(50).client);
  cut.abort();
  await pause(200);
  assert.deepEqual(made.splice(0), ["may leave"]);
});

test("a large file left by a start's sync is saved though a sync after it fails, and by none after the run's last sync, nor once the folder went to another runner", { timeout: 60_000 }, async () => {
  const made = [];
  let answer = () => ({ ok: true, value: { put: 0, mkdir: 0, removed: 0, meta: false } });
  const refused = { ok: false, error: { code: "refused", message: "the store is away" } };
  const folder = { sync: async (options = {}) => (made.push(options.moving ? "may leave" : "all"), options.moving?.(1, 5_000_000), answer()) };
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const well = answer;
  const starts = { why: "process.start", calls: 1, starts: true };

  // A call's sync that fails, and then its own: each is made twice, and one more comes after a while until one answers.
  const held = { folder };
  const sync = syncOf(held, undefined, undefined, undefined, 50);
  await sync(starts);
  answer = () => refused;
  assert.equal((await sync({ why: "files.write", calls: 1 })).ok, false);
  await until(() => made.length >= 5, "its own sync after the failed one");
  answer = well;
  const failed = made.length;
  await until(() => made.length > failed, "one more after its own failed");
  await pause(200);
  assert.equal(made.length, failed + 1, "none after one that answered");
  assert.ok(made.splice(0).slice(1).every((one) => one === "all"));

  // One over a cap saved what it could: no other comes for it.
  await sync(starts);
  answer = () => ({ ok: false, error: { code: "limit", message: "over" } });
  await sync({ why: "files.write", calls: 1 });
  await pause(200);
  assert.deepEqual(made.splice(0), ["may leave", "all"]);
  answer = well;

  // Due behind a start's sync and a call's that waits its turn: the call's saves the file, and its own sends nothing.
  let go;
  await sync(starts);
  answer = () => new Promise((resolve) => (go = () => resolve(well())));
  const [first, second] = [sync(starts), sync({ why: "files.write", calls: 1 })];
  await until(() => go !== undefined, "a start's sync runs");
  await pause(150);
  answer = well;
  go();
  await Promise.all([first, second]);
  await pause(150);
  assert.deepEqual(made.splice(0), ["may leave", "may leave", "all"]);

  // Due while the run's last sync is under way: that one takes the file, and nothing is sent after it.
  let open;
  const guarded = finalGuarded(syncOf(held, undefined, undefined, undefined, 50));
  await guarded.sync(starts);
  answer = () => new Promise((resolve) => (open = () => resolve(well())));
  const last = guarded.final({ last: true });
  await until(() => open !== undefined, "the last sync runs");
  await pause(150);
  answer = well;
  open();
  assert.equal((await last).ok, true);
  await pause(150);
  assert.deepEqual(made.splice(0), ["may leave", "all"]);

  // Due behind a sync still under way as the folder goes to another runner: nothing is sent.
  open = undefined;
  const cut = new AbortController();
  const lost = syncOf({ folder, cut }, undefined, undefined, undefined, 50);
  await lost(starts);
  answer = () => new Promise((resolve) => (open = () => resolve(well())));
  const under = lost(starts);
  await until(() => open !== undefined, "a sync runs");
  await pause(150);
  cut.abort();
  answer = well;
  open();
  await under;
  await pause(150);
  assert.deepEqual(made, ["may leave", "may leave"]);
});

test("each sync of a synced folder is said: the call that asked it, the entries it listed and put, and whether it answers more than one call; a failed one says so; the claim's own says claim", async () => {
  const lines = [];
  const mark = stepMarks(RUN, (line) => void lines.push(line));
  const gates = [];
  let fails = false;
  const folder = {
    async sync(options = {}) {
      options.listed?.(5);
      await new Promise((resolve) => gates.push(resolve));
      return fails ? { ok: false, error: { code: "refused", message: "the disk refused a put of /workspace/secret-name.txt" } } : { ok: true, value: { put: 2, mkdir: 1, removed: 0, meta: false } };
    },
  };
  const raw = { call: async () => ({ ok: true, value: {} }), close() {} };
  const sync = syncOf({ folder }, mark);
  const client = syncingClient(raw, sync);
  const syncs = () => syncLines(lines);
  // One call, one sync.
  const first = client.call("files.write", { path: "/workspace/x", data: "" });
  await until(() => gates.length === 1, "the first sync runs");
  // Two calls while it runs share one more.
  const second = client.call("files.mkdir", { path: "/workspace/d" });
  const third = client.call("files.remove", { path: "/workspace/y" });
  gates.shift()();
  await first;
  await until(() => gates.length === 1, "the shared sync runs");
  gates.shift()();
  await Promise.all([second, third]);
  assert.deepEqual(syncs(), [
    { why: "files.write", listed: "5", put: "3", coalesced: "0" },
    { why: "files.mkdir", listed: "5", put: "3", coalesced: "1" },
  ]);
  // A failed one, and the claim's own (its release's final sync, asked by no call).
  fails = true;
  const failing = client.call("process.start", { argv: ["true"] });
  await until(() => gates.length === 1, "the failing sync runs");
  gates.shift()();
  await until(() => gates.length === 1, "it is made once more");
  gates.shift()();
  await failing;
  fails = false;
  const final = sync();
  await until(() => gates.length === 1, "the claim's sync runs");
  gates.shift()();
  assert.equal((await final).ok, true);
  assert.deepEqual(syncs().slice(2), [
    { why: "process.start", listed: "5", coalesced: "0", failed: "1" },
    { why: "claim", listed: "5", put: "3", coalesced: "0" },
  ]);
  for (const line of lines) assert.ok(!line.includes("secret-name") && !line.includes("/workspace"), `a sync line carries a path: ${line}`);
});

test("a sync's line says the bytes it read out of the computer and the time it waited for them, reads at once counted once; one that read nothing says neither", async () => {
  const { holdSynced, syncOf } = await import("../dist/workspace/synced-folder.js");
  const lines = [];
  const mark = stepMarks(RUN, (line) => void lines.push(line));
  const bodies = new Map([["a.txt", Buffer.alloc(1001, "a")], ["b.txt", Buffer.alloc(2000, "b")]]);
  const waits = [];
  let files = [];
  const client = {
    async call(method, params) {
      if (method === "tar.push.begin") return { ok: true, value: { id: "push" } };
      if (method === "files.list") return { ok: true, value: { entries: files, truncated: false } };
      if (method !== "files.read") return { ok: true, value: {} };
      await new Promise((resolve) => waits.push(resolve));
      const body = bodies.get(params.path.slice("/workspace/".length));
      return { ok: true, value: { data: body.toString("base64"), eof: true, size: body.length } };
    },
    close() {},
  };
  const put = [];
  const done = { ok: true, value: undefined };
  const store = { async *entries() {}, async *read() {}, async readMeta() {}, async put(path) { put.push(path); return done; }, async mkdir() { return done; }, async remove() { return done; }, async meta() { return done; } };
  const sync = syncOf({ folder: await holdSynced(store, client, { entries: [], linkObjects: [], meta: { modes: {}, links: {} } }) }, mark);
  const syncs = () => syncLines(lines);
  assert.equal((await sync()).ok, true);
  assert.deepEqual(syncs(), [{ why: "claim", listed: "0", put: "0", coalesced: "0" }]);
  files = [...bodies].map(([path, body], n) => ({ path: `/workspace/${path}`, type: "file", size: body.length, mode: 0o644, mtimeMs: 1_000 + n * 10_000 }));
  const began = performance.now();
  const second = sync();
  await until(() => waits.length === 2, "both files are being read");
  await new Promise((resolve) => setTimeout(resolve, 120));
  for (const answer of waits) answer();
  assert.equal((await second).ok, true);
  const took = performance.now() - began;
  assert.deepEqual(put.toSorted(), ["a.txt", "b.txt"]);
  const { fetch_bytes, fetch_ms, slowest_ms, ...rest } = syncs()[1];
  assert.deepEqual([fetch_bytes, rest], ["3001", { why: "claim", listed: "2", put: "2", coalesced: "0", files: "2", way: "line", requests: "3" }]);
  assert.ok(Number(slowest_ms) >= 119 && Number(slowest_ms) <= Math.ceil(took), `its slowest request took ${slowest_ms} ms`);
  assert.ok(Number(fetch_ms) >= 119 && Number(fetch_ms) <= Math.ceil(took), `waited ${fetch_ms} ms of the sync's ${took}`);
});

test("a read that failed is waited for but brings no bytes, and a tar's pieces add up", async () => {
  const { fetchTallied, SyncTally, syncTally } = await import("../dist/workspace/sync-tally.js");
  const answers = [{ ok: true, value: { data: Buffer.alloc(700).toString("base64"), eof: false } }, { ok: true, value: { data: Buffer.alloc(41).toString("base64"), eof: true } }, { ok: false, error: { code: "gone", message: "the computer is gone" } }];
  const client = fetchTallied({ async call(method) { if (method !== "tar.pull.read") return { ok: true, value: { data: "AAAA" } }; const answer = answers.shift(); if (answer === undefined) throw new Error("no more"); return answer; }, close() {} });
  const tally = new SyncTally();
  await syncTally.run(tally, async () => {
    await client.call("files.stat", {});
    for (let n = 0; n < 3; n++) await client.call("tar.pull.read", { id: "1" });
    await assert.rejects(client.call("tar.pull.read", { id: "1" }), /no more/);
  });
  // Outside a sync nothing is told.
  await assert.rejects(client.call("tar.pull.read", { id: "1" }), /no more/);
  assert.equal(tally.fields().fetch_bytes, 741);
});

test("a read still out when the line is written counts up to then, and its time is not counted again once it ends", async () => {
  const { SyncTally } = await import("../dist/workspace/sync-tally.js");
  const tally = new SyncTally();
  assert.deepEqual(tally.fields(), {}, "nothing was read");
  const began = performance.now();
  const ended = tally.fetching();
  await new Promise((resolve) => setTimeout(resolve, 60));
  const out = tally.fields();
  assert.equal(out.fetch_bytes, 0);
  assert.ok(out.fetch_ms >= 59 && out.fetch_ms <= Math.ceil(performance.now() - began), `counted ${out.fetch_ms} ms`);
  ended(10);
  const over = tally.fields();
  assert.equal(over.fetch_bytes, 10);
  assert.ok(over.fetch_ms >= out.fetch_ms && over.fetch_ms <= Math.ceil(performance.now() - began), `counted ${over.fetch_ms} ms`);
});
