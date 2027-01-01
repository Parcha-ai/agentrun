// A sandbox the claim holds, lost mid-run (computer-for-claim.ts lostAware), at the claim's own seam: in Mode 2 the new
// one is made as the lost one was, under the claim's labels and its own request, with the lost one's mount credential
// removed and a new one minted for its mount, which is read back before it serves a call. Only a call inside one of the
// run's tool calls (paid-calls.ts bookedIn) starts one, one at a time; a start that fails is tried again under the same
// request and counts for nothing; a provider read that comes back after the sandbox it asked about was replaced changes
// nothing; a sandbox taken back from the run's park is started again the same way; and the loss once the claim's bound
// (`recreates`) is reached stops the run at once, through its ledger's pause, for good, in computer_unavailable's words.
// A synced folder's new sandbox is pushed the disk's folder, and the claim's sync goes on from that sandbox's listing.
// The provider is a loopback fake; the kind registry is the agreed stand-in (workspace-kinds-fixture.mjs).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { putSealedKey } from "../dist/server-keys.js";
import { accountOf, imageKey } from "../dist/image-builds.js";
import { archilWorkspace, computerForClaim, localWorkspace, runKey } from "../dist/workspace/index.js";
import { KEEP_MS, keptKeyOf, readKept } from "../dist/workspace/computer-kept.js";
import { RunnerClosing } from "../dist/workspace/archil-claim.js";
import { runnerCloseOf } from "../dist/workspace/open-commands.js";
import { FINAL_SYNC_MS } from "../dist/workspace/synced-folder.js";
import { bookedIn } from "../dist/paid-calls.js";
import { runHands } from "../dist/workspace/run-tools.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";
import { memoryIntervals } from "./memory-intervals.mjs";

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** Whose run each claim here is (computer-for-claim.ts ClaimIdentity): this server's id, and the run row's start. */
const SERVER = "0123456789ab";
const STARTED = 1_764_547_200_000;
const CLAIM = `${SERVER}:${STARTED}:run-1#3`;

const HELLO = { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] };
const GONE = (id) => ({ ok: false, error: { code: "gone", message: `the connection to ${id} ended` } });
/** Serve's sentence for a machine its provider refused or no longer has (provider-error-words.ts). */
const MACHINE = (provider) => `${provider} refused the sandbox, or no longer has it. Try again, and a new one starts.`;
/** The answer of the call a loss cut: gone, never not_found, saying it was lost and not run again, in serve's words (the
 *  provider's own are the runner log's). */
const LOST = (provider = "Modal") => ({ ok: false, error: { code: "gone", message: `The computer was lost while this call ran. The call may have run in part, and it was not run again. The next call gets a new computer. Check what was done before you run it again. Check your files. What lay outside your folder or ran in the background is gone.${provider === "Daytona" ? ` ${MISSING}` : ""}` } });
/** What a loss adds where the run's folder is copied from the computer (here Daytona's, synced). */
const MISSING = "Files written in it since the run's folder was last saved may be missing.";

/** The server's settings in memory, as the store keeps them: a compare-and-set on the JSON text, a prefix read. */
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

/** Where a synced claim's run folder is on its fake disk. */
const SYNCED = runKey("acme", "r1");

/** A fake sandbox over a folder of its own, reading back a synced folder under epoch 3: a push into it is extracted for
 *  real, each file at its header's mtime as computerd's extraction keeps it (the one FolderSync.push gives), and its
 *  exec writes out.txt, the same bytes each time. Written again in the millisecond of the push that brought them, they
 *  keep its size, and the write still moves its mtime off the pushed one, so the next sync sees it. `atOnce`: what has
 *  arrived of a push lies in the folder before its end, as computerd's extraction leaves it. */
function syncedComputer(atOnce = false) {
  const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-lost-synced-")));
  dirs.push(root);
  const computer = fakeComputer(root, { readBack: { kind: "sync", epoch: 3 }, exec: () => (writeFileSync(join(root, "out.txt"), "made by the exec\n"), undefined) });
  const pushes = [];
  computer.overrides["tar.push.begin"] = () => ({ id: `push-${pushes.push([])}` });
  const of = (id) => pushes[Number(id.slice("push-".length)) - 1];
  computer.overrides["tar.push.write"] = ({ id, data }) => {
    of(id).push(Buffer.from(data, "base64"));
    if (atOnce) spawnSync("tar", ["-x", "-C", root], { input: Buffer.concat(of(id)) });
    return {};
  };
  computer.root = root;
  computer.overrides["tar.push.end"] = ({ id }) => {
    const extracted = spawnSync("tar", ["-x", "-C", root], { input: Buffer.concat(of(id).splice(0)) });
    if (extracted.status !== 0) throw new Error(`tar: ${extracted.stderr}`);
    return { entries: readdirSync(root).length };
  };
  const pulls = new Map();
  computer.overrides["tar.pull.begin"] = ({ path }) => {
    const id = `pull-${pulls.size + 1}`;
    const from = join(root, relative("/workspace", path));
    const what = statSync(from).isDirectory() ? [from, "."] : [dirname(from), basename(from)];
    pulls.set(id, spawnSync("tar", ["-cf", "-", "-C", ...what], { maxBuffer: 1 << 26 }).stdout);
    return { id };
  };
  computer.overrides["tar.pull.read"] = ({ id, maxBytes = 262_144 }) => {
    const part = pulls.get(id).subarray(0, maxBytes);
    pulls.set(id, pulls.get(id).subarray(maxBytes));
    return { data: part.toString("base64"), eof: part.length < maxBytes };
  };
  computer.overrides["tar.pull.end"] = () => ({});
  return computer;
}

/**
 * A Mode 2 claim (epoch 3) of a Modal sandbox. Its provider deletes a computer at the call `record.lose(id, method)`
 * picks; `record.attachOf(ref)`, when set, answers the provider's read of a machine in place of its own; `record.refuse`
 * refuses that many creates first, each with `record.refusal`. `kept`: the run parked at epoch 2 keeping sandbox c0,
 * which this claim takes back. `synced`: a fake disk; the sandbox is then Daytona's with no DAYTONA_ARCHIL_EGRESS, each
 * one holding the run's folder synced from that disk (syncedComputer). `archil`: a fake disk whose sync.json the Archil
 * mount's park and release record the folder's modes and links in (syncStore), the sandbox Modal's as without it.
 * `keys`: the provider's saved keys (dummies), in place of the default ones. The runner log lines are `record.lines`.
 * The sandbox starts at the run's first call of it (computer-for-claim.ts lazyLaunch): the claim makes it as such a call
 * does, inside a tool call, before it answers, unless `lazy`, which leaves it unmade. The Timeline's starting and ready
 * lines are `record.said`, each kind told to the run's journal `record.made`, and every call the provider's machines
 * were sent `record.calls` (method names). `record.fail(id, method)`, when it answers an error, is that call's answer, the
 * machine left as it was; `record.releaseFails`: a delete answers a failure. `signal`: the claim's. `runs`: the store's
 * runs, which the claim reads its own row from. `atOnce`: syncedComputer's.
 */
async function claim({ signal, runs, recreates, kept = false, synced, archil, keys: saved, lazy = false, noExec, onLost, onSandboxLost, image, pins = {}, resources, atOnce } = {}) {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-lost-computer-")));
  dirs.push(dir);
  const root = join(dir, "work");
  mkdirSync(root);
  const keys = new Map();
  const store = {
    agents: { revision: async () => undefined },
    sealedKeys: { get: async (name) => keys.get(name), put: async (name, sealed) => void keys.set(name, sealed), remove: async () => {}, all: async () => [], clock: async () => Date.now() },
    computerLedger: { put: async () => {}, get: async () => undefined, list: async () => [], remove: async () => {} },
    computerIntervals: memoryIntervals(),
    settings: memorySettings(),
    ...(runs === undefined ? {} : { runs }),
  };
  const sealKey = randomBytes(32);
  const vendor = synced ? "daytona" : "modal";
  for (const [name, value] of Object.entries(saved ?? (synced ? { DAYTONA_API_KEY: "fake-test-key" } : { MODAL_TOKEN_ID: "mi", MODAL_TOKEN_SECRET: "ms" }))) await putSealedKey(store, sealKey, name, value);
  // The image pins the store holds before the claim (image-builds.ts), by key.
  for (const [key, pin] of Object.entries(pins)) await store.settings.put(key, pin);
  // `gate`: a promise each create waits on before it answers (a create held open), or, given the create's signal, what it
  // answers. `sent`: each call with its params.
  // `gone`: the images the vendor no longer holds (a create from one is refused, hasImage says false); `built`: each
  // build of a spec, which answers img-<n>.
  const record = { created: [], requests: [], released: [], revoked: 0, minted: 0, inherited: 0, notes: [], lines: [], said: [], made: [], calls: [], sent: [], gate: undefined, releaseGate: undefined, lose: () => false, fail: () => undefined, releaseFails: false, attachOf: undefined, refuse: 0, refusal: { code: "vendor", vendor: "modal", message: "Modal answered 503" }, lostAnswer: GONE, gone: new Set(), built: [] };
  const held = new Map();
  if (kept) {
    held.set("c0", fakeComputer(root));
    await store.settings.put(keptKeyOf("run-1"), { provider: "modal", kind: "sandbox", id: "c0", name: "c0", epoch: 2, until: Date.now() + KEEP_MS, started: STARTED, folder: "archil" });
  }
  const provider = {
    id: "fake",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    list: async () => ({ ok: true, value: [] }),
    buildRefusal: () => undefined,
    async buildImage(spec) {
      record.built.push(spec);
      return { ok: true, value: `img-${record.built.length}` };
    },
    hasImage: async (image) => ({ ok: true, value: !record.gone.has(image) }),
    async create(spec, context) {
      record.requests.push(context.requestId);
      const refused = await (typeof record.gate === "function" ? record.gate(context.signal) : record.gate);
      if (refused) return { ok: false, error: refused };
      if (record.gone.has(spec.image)) return { ok: false, error: { code: "invalid", message: `Snapshot ${spec.image} not found` } };
      if (record.refuse > 0) {
        record.refuse -= 1;
        return { ok: false, error: record.refusal };
      }
      record.created.push(spec);
      const id = `c${record.created.length}`;
      held.set(id, synced ? syncedComputer(atOnce) : fakeComputer(root));
      return { ok: true, value: { id, name: id, ...(resources ? { resources } : {}) } };
    },
    async connect(ref) {
      const client = {
        async call(method, params, options) {
          record.calls.push(method);
          record.sent.push([method, params]);
          if (!held.has(ref.id)) return record.lostAnswer(ref.id);
          const failed = await record.fail(ref.id, method, options?.signal);
          if (failed) return { ok: false, error: failed };
          if (record.lose(ref.id, method)) {
            held.delete(ref.id);
            return record.lostAnswer(ref.id);
          }
          return held.get(ref.id).client.call(method, params);
        },
        close() {},
      };
      return { ok: true, value: { client, hello: HELLO, close: async () => {} } };
    },
    async attach(ref) {
      if (record.attachOf) return record.attachOf(ref);
      const one = held.get(ref.id);
      if (!one) return { ok: false, error: { code: "not_found", message: `no fake computer has the id ${ref.id}` } };
      const read = await one.readBack();
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", ...(read.ok ? { mount: read.value } : {}) } } };
    },
    async release(ref, how) {
      record.released.push([ref.id, how]);
      await record.releaseGate;
      if (record.releaseFails) return { ok: false, error: { code: "vendor", message: "the delete failed" } };
      held.delete(ref.id);
      return { ok: true, value: undefined };
    },
  };
  // The run's folder: a local one standing in for the Archil folder, its mount minted (counted) at each ask. Its other
  // methods are the local one's, called on it.
  const local = localWorkspace(root);
  const own = {
    mountSpec: async () => {
      record.minted += 1;
      return local.mountSpec();
    },
    attach: (computer, check) => local.attach(computer, check),
  };
  if (archil) {
    const disk = archilWorkspace(archil, SYNCED);
    own.syncStore = () => disk.syncStore();
    // Each command on the folder (the disk's serverless exec, run here on the local folder), with how many computers had
    // been let go when it was sent.
    record.execs = [];
    own.exec = (argv, options) => {
      record.execs.push({ argv, released: record.released.length });
      return local.exec(argv, options);
    };
  }
  const workspace = new Proxy(local, { get: (target, key) => (key in own ? own[key] : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
  /** The run's claim at `epoch`, on this store and provider: a resume is a later one. */
  const at = (epoch) => computerForClaim({ runId: "run-1", epoch, server: SERVER, startedAt: STARTED, computer: { kind: "sandbox", provider: vendor, ...(image === undefined ? {} : { image }) } }, store, {
    mode: 2,
    kinds: KINDS,
    sealKey,
    providers: { [vendor]: () => provider },
    spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }),
    workspace: synced ? archilWorkspace(synced, SYNCED) : workspace,
    check: { readBackOf, epoch },
    revokeMount: async () => void (record.revoked += 1),
    inheritMount: () => void (record.inherited += 1),
    onComputerNote: (words) => void record.notes.push(words),
    log: (line) => void record.lines.push(line),
    onStarting: (said) => void record.said.push(["starting", said.kind]),
    onConnected: (said) => void record.said.push(["ready", said.kind]),
    onMade: (kind) => void record.made.push(kind),
    ...(recreates === undefined ? {} : { recreates }),
    launchRetry: { pausesMs: [1, 1], leastMs: 1, totalMs: 60_000 },
    ...(noExec === undefined ? {} : { noExec }),
    ...(signal === undefined || epoch !== 3 ? {} : { signal, close: runnerCloseOf(signal) }),
    ...(onLost === undefined ? {} : { onLost }),
    ...(onSandboxLost === undefined ? {} : { onSandboxLost }),
  });
  const answer = await at(3);
  const client = answer.computer.computer.client;
  const paused = [];
  /** `body` inside a tool call of the run's, each with an id of its own (its ledger, whose pause the run stops through). */
  let calls = 0;
  const inTool = (body) => bookedIn({ call: `toolu_${++calls}`, pause: async (refusal) => void paused.push(refusal) }, body);
  /** One call of the computer's, inside a tool call of the run's. */
  const inCall = (method, params) => inTool(() => client.call(method, params));
  if (!lazy && answer.computer.lazy) await inTool(() => answer.computer.lazy.make());
  return { record, answer, client, inCall, inTool, paused, store, at, workspace, root, held };
}

const STAT = ["files.stat", { path: "/workspace" }];

/** The claim's computer's size (ClaimComputer.size), and how many reads of the store's rows its asks have made. */
function sizeAsks({ answer, store }) {
  const { forRun } = store.computerIntervals;
  const counted = { reads: 0, size: () => answer.size() };
  store.computerIntervals.forRun = (runId) => (counted.reads++, forRun(runId));
  return counted;
}
const SIZED = { cpus: 4, memoryMb: 8192 };

test("a computer's size is read from the store once, however many commands ask it; a replaced computer's is read once more", async () => {
  const run = await claim({ resources: SIZED });
  const asked = sizeAsks(run);
  for (let command = 0; command < 10; command += 1) assert.deepEqual(await asked.size(), { cpus: 4, memory_gb: 8 });
  assert.equal(asked.reads, 1);
  run.record.lose = (id, method) => id === "c1" && method === "files.stat";
  await run.inCall(...STAT);
  assert.equal((await run.inCall(...STAT)).ok, true, "c2 serves");
  for (let command = 0; command < 10; command += 1) assert.deepEqual(await asked.size(), { cpus: 4, memory_gb: 8 });
  assert.equal(asked.reads, 2);
  await run.answer.release();
});

test("a replaced computer whose row could not be written is told no size, never the lost one's", async () => {
  const run = await claim({ resources: SIZED });
  assert.deepEqual(await run.answer.size(), { cpus: 4, memory_gb: 8 });
  const { opened } = run.store.computerIntervals;
  run.store.computerIntervals.opened = async (row) => {
    if (row.providerId === "c2") throw new Error("the store is down");
    return opened(row);
  };
  run.record.lose = (id, method) => id === "c1" && method === "files.stat";
  await run.inCall(...STAT);
  assert.equal((await run.inCall(...STAT)).ok, true, "c2 serves");
  assert.equal(await run.answer.size(), null);
  await run.answer.release();
});

test("a lost Mode 2 sandbox: the next tool call's computer call starts a new one under the claim, its mount credential minted anew and the lost one's removed, read back, then serves the call", async () => {
  const { record, answer, inCall, paused, store } = await claim();
  assert.equal(record.minted, 1, "the claim's first mount");
  record.lose = (id, method) => id === "c1" && method === "files.stat";
  const cut = await inCall(...STAT);
  assert.deepEqual(cut, LOST(), "the call the loss cut fails, saying it was lost and not run again");
  assert.equal(record.created.length, 1, "nothing made on the cut call itself");
  const next = await inCall(...STAT);
  assert.equal(next.ok, true, "the next call ran on the new sandbox");
  assert.deepEqual(record.requests, [CLAIM, `${CLAIM}#lost-1`], "its own request under the claim: a retry finds it, never a second");
  assert.deepEqual(record.created[1].labels, record.created[0].labels, "the claim's labels, its epoch among them");
  assert.notEqual(record.created[1].mount, undefined, "the run's folder mounted in it");
  assert.equal(record.revoked, 1, "the lost one's mount credential removed");
  assert.equal(record.minted, 2, "a new one minted for the new mount");
  assert.deepEqual(record.released, [["c1", "delete"]], "the lost one let go");
  assert.deepEqual(record.notes, ["Its computer was lost; started a new one (c2)."]);
  assert.deepEqual(paused, []);
  // Each sandbox its own interval (computer-intervals.ts): the lost one ended by its delete, the new one opened.
  const intervals = async () => (await store.computerIntervals.forRun("run-1")).map((one) => [one.provider, one.providerId, one.kind, one.endedAt !== null]);
  assert.deepEqual(await intervals(), [["modal", "c1", "sandbox", true], ["modal", "c2", "sandbox", false]]);
  await answer.release();
  assert.deepEqual(record.released, [["c1", "delete"], ["c2", "delete"]], "the run's end lets the new one go");
  assert.deepEqual(await intervals(), [["modal", "c1", "sandbox", true], ["modal", "c2", "sandbox", true]]);
  assert.equal(record.revoked, 2);
});

test("an Archil-mounted sandbox lost and replaced, then released: the release records the folder's modes and links through the new one, never the lost one, so it neither fails nor leaves sync.json unwritten", async () => {
  const disk = new FakeArchilDisk();
  const { record, answer, inCall } = await claim({ archil: disk });
  record.lose = (id, method) => id === "c1" && method === "files.stat";
  assert.deepEqual(await inCall(...STAT), LOST());
  assert.equal((await inCall(...STAT)).ok, true, "c2 serves the next call");
  const before = disk.calls.length;
  await answer.release();
  const meta = disk.calls.slice(before).filter((call) => call.op === "putObject" && call.key.endsWith("sync.json"));
  assert.equal(meta.length, 1, "sync.json written once at the release, read through c2");
  assert.deepEqual(record.released, [["c1", "delete"], ["c2", "delete"]], "the new one let go at the run's end");
});

for (const [where, noExec] of [["where the disk runs commands", undefined], ["in a region with no serverless exec", "gcp-us-central1"]]) {
  test(`an Archil-mounted sandbox's park ${where}, whose listing of the folder's modes and links takes longer than a synced folder's final-sync bound, still keeps it: that listing has its own bound, not FINAL_SYNC_MS`, async (t) => {
    const disk = new FakeArchilDisk();
    const { record, answer, store } = await claim({ archil: disk, ...(noExec ? { noExec } : {}) });
    const LISTING_MS = FINAL_SYNC_MS + 1_000;
    // Each listing of the folder through the sandbox answers LISTING_MS late.
    record.fail = (id, method) => (method === "files.list" ? new Promise((resolve) => setTimeout(() => resolve(undefined), LISTING_MS)) : undefined);
    const turns = async (n) => {
      for (let turn = 0; turn < n; turn++) await new Promise((resolve) => setImmediate(resolve));
    };
    const listings = () => record.calls.filter((method) => method === "files.list").length;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let parked;
    try {
      void answer.park("approval").then((kept) => (parked = { kept }));
      for (let turn = 0; turn < 200 && listings() === 0; turn++) await turns(1);
      assert.equal(listings(), 1, "the park lists the folder through the sandbox");
      t.mock.timers.tick(FINAL_SYNC_MS);
      await turns(20);
      assert.equal(parked, undefined, "still listing past a synced folder's final-sync bound");
      t.mock.timers.tick(LISTING_MS - FINAL_SYNC_MS);
      for (let turn = 0; turn < 400 && parked === undefined; turn++) await turns(1);
    } finally {
      t.mock.timers.reset();
    }
    assert.deepEqual(parked, { kept: true }, "kept once its listing answered");
    assert.equal(listings(), 1, "one listing, none started again by a release");
    assert.equal((await readKept(store.settings, "run-1"))?.folder, "archil");
    assert.deepEqual(record.released, [], "the sandbox stays");
  });
}

/** The folder of a claim (`root`, the local stand-in for the Archil folder) given a script, a private folder and a link. */
function modesAndLinks(root) {
  writeFileSync(join(root, "tool.sh"), "#!/bin/sh\n");
  chmodSync(join(root, "tool.sh"), 0o755);
  mkdirSync(join(root, "private"), { mode: 0o700 });
  chmodSync(join(root, "private"), 0o700);
  symlinkSync("tool.sh", join(root, "latest"));
  writeFileSync(join(root, "plain.txt"), "plain\n");
  // The default mode whatever the umask (a host's 0077 would write it 0600, a mode the sync records).
  chmodSync(join(root, "plain.txt"), 0o644);
}

test("an Archil mount's release where the disk runs commands: the computer is let go first, then one command on the disk records the folder's modes and links, never a listing through the computer (a big folder's took over 60 s over the network and was cut off)", async () => {
  const disk = new FakeArchilDisk();
  const { record, answer, root } = await claim({ archil: disk });
  modesAndLinks(root);
  const listed = () => record.calls.filter((method) => method === "files.list").length;
  const before = listed();
  await answer.release();
  assert.equal(listed(), before, "no listing through the computer at the release");
  assert.deepEqual(record.released.map(([id]) => id), ["c1"]);
  assert.equal(record.execs.length, 1, "one command on the disk");
  assert.equal(record.execs[0].released, 1, "sent once the computer was let go");
  assert.deepEqual(await archilWorkspace(disk, SYNCED).syncStore().readMeta(), { modes: { private: 0o700, "tool.sh": 0o755 }, links: { latest: "tool.sh" } });
});

test("an Archil mount's release where the disk's region runs no command: the folder's modes and links are listed through the computer before it is let go, as before", async () => {
  const disk = new FakeArchilDisk();
  const { record, answer, root } = await claim({ archil: disk, noExec: "gcp-us-central1" });
  modesAndLinks(root);
  const before = record.calls.filter((method) => method === "files.list").length;
  await answer.release();
  assert.ok(record.calls.filter((method) => method === "files.list").length > before, "listed through the computer");
  assert.equal(record.execs.length, 0, "no command on the disk");
  assert.deepEqual(await archilWorkspace(disk, SYNCED).syncStore().readMeta(), { modes: { private: 0o700, "tool.sh": 0o755 }, links: { latest: "tool.sh" } });
});

test("a lost synced sandbox: the new one is pushed the disk's folder and the claim's sync goes on from its listing, so the next exec puts the one file it wrote, never the whole folder", async () => {
  const disk = new FakeArchilDisk();
  for (const name of ["a.txt", "b.txt", "c.txt"]) disk.files.set(`${SYNCED}/${name}`, Buffer.from(name));
  const { record, answer, inCall } = await claim({ synced: disk });
  record.lose = (id, method) => id === "c1" && method === "files.stat";
  assert.deepEqual(await inCall(...STAT), LOST("Daytona"));
  const before = disk.calls.length;
  const ran = await inCall("exec.run", { argv: ["sh", "-c", "echo made by the exec > out.txt"], cwd: "/workspace", timeoutMs: 10_000 });
  assert.equal(ran.ok, true, JSON.stringify(ran));
  assert.equal(record.created.length, 2, "a new sandbox, c2, ran it");
  const puts = disk.calls.slice(before).filter((call) => call.op === "putObject" && call.key.startsWith(`${SYNCED}/`)).map((call) => call.key);
  assert.deepEqual(puts, [`${SYNCED}/out.txt`], "the one file the exec wrote: the folder pushed into c2 is not put back");
  await answer.release();
});

test("a sandbox whose stale image pin its start healed, then lost: the new one starts from the rebuilt image, never the gone one", async () => {
  const disk = new FakeArchilDisk();
  const spec = { from: "python:3.12-slim", build: ["pip install requests"] };
  const pins = { [imageKey("daytona", spec)]: { id: "img-gone", account: accountOf("daytona", { DAYTONA_API_KEY: "fake-test-key" }) } };
  const { record, answer, inCall } = await claim({ synced: disk, image: spec, pins, lazy: true, keys: { DAYTONA_API_KEY: "fake-test-key" } });
  record.gone.add("img-gone");
  assert.equal((await inCall(...STAT)).ok, true, `made at the first call: ${record.lines.join("\n")}`);
  assert.deepEqual([record.built.length, record.created.map((one) => one.image)], [1, ["img-1"]], "the gone pin built again once, started from");
  record.lose = (id, method) => id === "c1" && method === "files.stat";
  assert.deepEqual(await inCall(...STAT), LOST("Daytona"));
  assert.equal((await inCall(...STAT)).ok, true, "a new one serves the next call");
  assert.deepEqual(record.created.map((one) => one.image), ["img-1", "img-1"], "the new one from the rebuilt image");
  assert.equal(record.built.length, 1, "built once");
  await answer.release();
});

test("a lost synced sandbox found by an exec, which syncs after it: that sync starts no new sandbox under it, so the disk gets only the file the next exec wrote on the new one, never the whole folder", async () => {
  const disk = new FakeArchilDisk();
  for (const name of ["a.txt", "b.txt", "c.txt"]) disk.files.set(`${SYNCED}/${name}`, Buffer.from(name));
  const { record, answer, inCall } = await claim({ synced: disk });
  record.lose = (id, method) => id === "c1" && method === "exec.run";
  const before = disk.calls.length;
  const exec = ["exec.run", { argv: ["sh", "-c", "echo made by the exec > out.txt"], cwd: "/workspace", timeoutMs: 10_000 }];
  assert.deepEqual(await inCall(...exec), LOST("Daytona"));
  const ran = await inCall(...exec);
  assert.equal(ran.ok, true, JSON.stringify(ran));
  assert.equal(record.created.length, 2, "a new sandbox, c2, ran it");
  const puts = disk.calls.slice(before).filter((call) => call.op === "putObject" && call.key.startsWith(`${SYNCED}/`)).map((call) => call.key);
  assert.deepEqual(puts, [`${SYNCED}/out.txt`], "the one file the exec on c2 wrote: the folder pushed into c2 is not put back");
  await answer.release();
});

test("a synced sandbox lost after an exec ran on it, found by that exec's sync: the sync marks it lost and starts nothing, so the next exec runs on a new one, never on the lost one (the first sandbox and a new one alike)", async () => {
  const disk = new FakeArchilDisk();
  for (const name of ["a.txt", "b.txt", "c.txt"]) disk.files.set(`${SYNCED}/${name}`, Buffer.from(name));
  const { record, answer, inCall } = await claim({ synced: disk });
  const exec = ["exec.run", { argv: ["sh", "-c", "echo made by the exec > out.txt"], cwd: "/workspace", timeoutMs: 10_000 }];
  for (const [lostId, nextId, made] of [["c1", "c2", 2], ["c2", "c3", 3]]) {
    record.lose = (id, method) => id === lostId && method === "files.list";
    await inCall(...exec);
    assert.equal(record.created.length, made - 1, `the sync that found ${lostId} lost started nothing`);
    record.lose = () => false;
    const before = disk.calls.length;
    const ran = await inCall(...exec);
    assert.equal(ran.ok, true, `the next exec ran on ${nextId}, not on the lost ${lostId}: ${JSON.stringify(ran)}`);
    assert.equal(record.created.length, made, `${nextId} was started for it`);
    const puts = disk.calls.slice(before).filter((call) => call.op === "putObject" && call.key.startsWith(`${SYNCED}/`)).map((call) => call.key);
    assert.deepEqual(puts, [`${SYNCED}/out.txt`], `the one file the exec on ${nextId} wrote`);
  }
  await answer.release();
});

test("confirmed deletion cuts both calls and replaces the sandbox once under either wording", async () => {
  for (const message of ["the computer c1 (c1) was deleted: Daytona no longer has it", "The instance has been withdrawn."]) {
    const { record, inCall, answer, store } = await claim();
    record.lostAnswer = () => ({ ok: false, error: { code: "gone", goneReason: "provider_deleted", message } });
    record.lose = (id) => id === "c1";
    let probes = 0;
    record.attachOf = async () => {
      probes++;
      return { ok: false, error: { code: "unreachable", message: "the instance directory is temporarily unavailable" } };
    };
    const before = record.sent.length;
    const both = await Promise.all([inCall(...STAT), inCall(...STAT)]);
    assert.deepEqual(both, [LOST(), LOST()], "confirmed loss survives a change of words and a failed recheck");
    assert.equal(probes, 0, "the hosted adapter already confirmed deletion");
    assert.deepEqual(record.sent.slice(before), [STAT, STAT], "each interrupted call was sent once");
    assert.equal(record.created.length, 1, "nothing made while they ran");
    assert.deepEqual(record.released, [], "the next tool call owns the replacement");
    record.attachOf = undefined;
    assert.equal((await inCall(...STAT)).ok, true, "the next call ran on the new sandbox");
    assert.deepEqual(record.requests, [CLAIM, `${CLAIM}#lost-1`]);
    assert.deepEqual(record.released, [["c1", "delete"]]);
    assert.deepEqual(await intervalsOf(store), [["c1", true], ["c2", false]]);
    await answer.release();
    assert.deepEqual(await intervalsOf(store), [["c1", true], ["c2", true]]);
  }
});

test("an ordinary not_found never marks a sandbox lost, and asks its provider nothing", async () => {
  const { record, inCall, answer, store } = await claim();
  const failure = { ok: false, error: { code: "not_found", message: "the computer c1 (c1) was deleted: text from a remote call" } };
  record.lostAnswer = () => failure;
  record.lose = (id) => id === "c1";
  let probes = 0;
  record.attachOf = async () => (probes++, { ok: false, error: { code: "unreachable", message: "down" } });
  assert.deepEqual(await inCall(...STAT), failure);
  assert.deepEqual(await inCall(...STAT), failure, "neither reply authorizes a replacement");
  assert.equal(probes, 0);
  assert.deepEqual(record.requests, [CLAIM]);
  assert.deepEqual(record.released, []);
  assert.deepEqual(await intervalsOf(store), [["c1", false]]);
  await answer.release();
});

test("a call outside the run's tool calls (the run's end, the owner's channel) gets the loss's answer and starts nothing", async () => {
  const { record, client, answer } = await claim();
  record.lose = (id) => id === "c1";
  const gone = { ok: false, error: { code: "gone", message: MACHINE("Modal") } };
  assert.deepEqual(await client.call(...STAT), gone, "the call that found the loss answers in serve's words");
  assert.deepEqual(await client.call(...STAT), gone, "and so does the next one");
  assert.equal(record.created.length, 1);
  await answer.release();
});

test("a loss found outside the run's tool calls tells onLost once, in serve's words, so a caller with no tool calls (a pane) can let the claim go and make another; a loss inside one tells it too", async () => {
  const told = [];
  const { record, client, inCall, answer } = await claim({ onLost: (words) => void told.push(words) });
  record.lose = (id) => id === "c1";
  const gone = { ok: false, error: { code: "gone", message: MACHINE("Modal") } };
  assert.deepEqual(await client.call(...STAT), gone);
  assert.deepEqual(await client.call(...STAT), gone, "a later call outside one answers the same loss");
  assert.deepEqual(told, [MACHINE("Modal")], "told once, for the one loss, never the provider's words");
  assert.equal((await inCall(...STAT)).ok, true, "a tool call still starts the new one");
  record.lose = (id) => id === "c2";
  await inCall(...STAT);
  assert.equal(told.length, 2, "the new one's loss is told as well");
  await answer.release();
});

test("a run told of its sandbox's loss for its background commands still has its next tool call say it", async () => {
  const told = [];
  const { record, client, inCall, answer } = await claim({ onSandboxLost: () => void told.push(1) });
  record.lose = (id) => id === "c1";
  await client.call(...STAT); // Found outside a tool call, for example by the owner's channel.
  assert.equal(told.length, 1);
  const next = await inCall(...STAT);
  assert.equal(next.ok, false);
  assert.match(next.error.message, /^The computer was lost before this call ran\. It did not run\./);
  assert.equal((await inCall(...STAT)).ok, true, "the call after it runs on the new one");
  await answer.release();
});

test("the loss once `recreates` new sandboxes were started stops the run at once, in the call that found it, and every later call answers the same", async () => {
  const { record, inCall, paused, answer } = await claim({ recreates: 1 });
  record.lose = () => true;
  assert.deepEqual(await inCall(...STAT), LOST(), "the first loss: a new one may still be started");
  assert.deepEqual(paused, []);
  const words = `computer_unavailable: the run's sandbox was lost 2 times, and a run starts at most 1 new one in place of a lost one: ${MACHINE("Modal")}`;
  const stopped = await inCall(...STAT);
  assert.deepEqual(stopped, { ok: false, error: { code: "gone", message: words } }, "the call that lost the one new sandbox ends the run");
  assert.equal(record.created.length, 2, "one new one, which is lost too");
  assert.deepEqual(paused.map((one) => [one.refuse, one.forGood]), [[words, true]], "stopped for good, with no later call needed");
  assert.deepEqual(await inCall(...STAT), stopped, "a later call answers the same, starting nothing");
  assert.equal(record.created.length, 2);
  assert.equal(paused.length, 1);
  await answer.release();
});

test("a start that fails answers its words and counts for nothing: the next call tries again under the same request, and the bound still allows its new ones", async () => {
  const { record, inCall, paused, answer } = await claim({ recreates: 1 });
  record.lose = (id) => id === "c1";
  await inCall(...STAT);
  record.refuse = 2;
  for (let i = 0; i < 2; i++) {
    const refused = await inCall(...STAT);
    assert.equal(refused.ok, false);
    // "Modal answered 503", by the one text table: down; Modal's own words are the runner log's.
    assert.equal(refused.error.message, "The computer was lost, and a new one could not be started. This call did not run. Why: Modal couldn't be reached. Try again, or pick another place in Settings.");
  }
  const next = await inCall(...STAT);
  assert.equal(next.ok, true, "the third try started one, though the bound is 1");
  assert.deepEqual(record.requests, [CLAIM, `${CLAIM}#lost-1`, `${CLAIM}#lost-1`, `${CLAIM}#lost-1`], "each try under the same request");
  assert.deepEqual(record.released, [["c1", "delete"]], "the lost one let go once");
  assert.deepEqual(paused, []);
  await answer.release();
});

test("a loss and a failed replacement start whose words carry the provider's own key (opaque, no secret's shape): the runner log lines have the words, never the key", async () => {
  // Dummy keys, neither of a secret's shape: only the provider's keys, passed to the loss's log line, cut them.
  const TOKEN = "plain-modal-token-for-tests";
  const SECRET = "plain-modal-secret-for-tests";
  const { record, inCall, answer } = await claim({ keys: { MODAL_TOKEN_ID: TOKEN, MODAL_TOKEN_SECRET: SECRET } });
  record.lose = (id) => id === "c1";
  record.lostAnswer = (id) => ({ ok: false, error: { code: "gone", message: `the connection to ${id} ended for ${TOKEN}` } });
  const cut = await inCall(...STAT);
  assert.equal(cut.ok, false);
  record.refuse = 1;
  record.refusal = { code: "vendor", vendor: "modal", message: `Modal answered 503 to ${TOKEN}:${SECRET}` };
  const refused = await inCall(...STAT);
  assert.equal(refused.ok, false);
  for (const words of [cut.error.message, refused.error.message]) assert.ok(!words.includes(TOKEN) && !words.includes(SECRET), words);
  for (const [site, mark] of [["lost", "the connection to c1 ended"], ["lost-start", "Modal answered 503"]]) {
    const lines = record.lines.filter((line) => line.includes(mark));
    assert.equal(lines.length, 1, `${site}: one runner log line: ${JSON.stringify(record.lines)}`);
    assert.ok(lines[0].startsWith(`run run-1 ${site}: `), lines[0]);
    assert.ok(!lines[0].includes(TOKEN) && !lines[0].includes(SECRET), `${site}: the provider's keys are cut from the log line: ${lines[0]}`);
  }
  await answer.release();
});

test("two calls cut by one loss share one read of the provider: one new sandbox serves on, and no allowance is spent twice", async () => {
  const { record, inCall, paused, answer } = await claim({ recreates: 1 });
  // c1 is deleted; every read of it answers not_found, the first one held a moment.
  record.lose = (id) => id === "c1";
  let reads = 0;
  let letRead;
  const held = new Promise((resolve) => (letRead = resolve));
  record.attachOf = async (ref) => {
    reads += 1;
    if (reads === 1) await held;
    return { ok: false, error: { code: "not_found", message: `no fake computer has the id ${ref.id}` } };
  };
  const [slow, fast] = [inCall(...STAT), inCall(...STAT)];
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(reads, 1, "two calls share one wait, and one read");
  letRead();
  assert.deepEqual([await slow, await fast], [LOST(), LOST()], "both are cut by the one loss");
  record.attachOf = undefined;
  assert.equal((await inCall(...STAT)).ok, true, "a new one, c2, serves");
  assert.equal((await inCall(...STAT)).ok, true, "c2 still serves");
  assert.equal(record.created.length, 2);
  assert.deepEqual(record.released, [["c1", "delete"]], "c2 never let go");
  assert.deepEqual(paused, [], "no allowance spent past the one new sandbox");
  await answer.release();
});

test("a sandbox taken back from the run's park and then lost is started again under this claim: its own request and labels, the inherited credential removed, a new mount minted", async () => {
  const { record, inCall, answer } = await claim({ kept: true });
  assert.equal(record.created.length, 0, "the kept c0 taken back, nothing made");
  assert.equal(record.inherited, 1);
  assert.equal(record.minted, 0, "its mount is the one it was made with");
  record.lose = (id) => id === "c0";
  assert.deepEqual(await inCall(...STAT), LOST());
  assert.equal((await inCall(...STAT)).ok, true, "the next call ran on a new one");
  assert.deepEqual(record.requests, [`${CLAIM}#lost-1`], "this claim's request");
  assert.deepEqual(record.created[0].labels, { "agentrun.run": "run-1", "agentrun.epoch": "3", "agentrun.run.server": SERVER, "agentrun.run.start": String(STARTED) }, "this claim's labels, not the park's");
  assert.equal(record.created[0].image, "agentrun/computer:prepared");
  assert.notEqual(record.created[0].mount, undefined, "the run's folder mounted in it");
  assert.equal(record.revoked, 1, "the inherited credential removed");
  assert.equal(record.minted, 1, "a new one minted");
  assert.deepEqual(record.released, [["c0", "delete"]]);
  assert.deepEqual(record.notes, ["Its computer was lost; started a new one (c1)."]);
  await answer.release();
});

test("a kept sandbox replaced under this claim, then parked, is kept as the new one under this claim's epoch, and the next claim takes it back with that epoch's mount check", async () => {
  const { record, inCall, answer, store, at } = await claim({ kept: true });
  record.lose = (id) => id === "c0";
  await inCall(...STAT);
  assert.equal((await inCall(...STAT)).ok, true, "c1 replaced the kept c0");
  assert.equal(await answer.park("approval"), true, "the park keeps it");
  const row = await readKept(store.settings, "run-1");
  assert.deepEqual([row.id, row.epoch], ["c1", 3], "the new one, under the epoch its labels and mount carry, not the park's 2");
  const resumed = await at(4);
  assert.equal(record.created.length, 1, "the resume made nothing");
  assert.equal(resumed.computer.computer.id, "c1", "it took back c1");
  assert.equal(resumed.computer.check.epoch, 3, "its mount read back under epoch 3");
  await resumed.release();
});

// A sandbox starts at the run's first call of it (computer-for-claim.ts lazyLaunch), not at the claim: one no tool call
// uses is never made. Serve's words for a call before it is made, outside a tool call (computer-for-claim.ts
// NO_COMPUTER_YET).
const NO_COMPUTER_YET = "there is no computer yet: the run's sandbox starts at its first tool call that uses it";
const intervalsOf = async (store) => (await store.computerIntervals.forRun("run-1")).map((one) => [one.providerId, one.endedAt !== null]);

test("a sandbox no tool call uses is never made: the claim rents nothing, mints no mount, books no time and says nothing, and its release lets nothing go", async () => {
  const { record, answer, store } = await claim({ lazy: true });
  assert.deepEqual(record.requests, [], "no create asked");
  assert.equal(record.minted, 0, "no mount credential minted");
  assert.deepEqual(record.said, [], "no starting line on the Timeline");
  assert.deepEqual(record.made, [], "nothing told to the run's journal");
  assert.equal(await answer.computer.lazy.made(), false);
  await answer.release();
  assert.deepEqual([record.requests, record.released], [[], []], "the release made none and let none go");
  assert.deepEqual(await intervalsOf(store), [], "no computer time");
});

test("a sandbox never made holding an Archil mount or a synced folder: its release records and syncs nothing, through no computer, and does not fail", async () => {
  for (const [what, options] of [["an Archil mount", { archil: new FakeArchilDisk() }], ["a synced folder", { synced: new FakeArchilDisk() }]]) {
    const disk = options.archil ?? options.synced;
    const { record, answer } = await claim({ ...options, lazy: true });
    const before = disk.calls.length;
    await answer.release();
    assert.deepEqual(record.calls, [], `${what}: no call to a computer`);
    assert.deepEqual(disk.calls.slice(before).filter((call) => call.op === "putObject"), [], `${what}: nothing written to the disk`);
    assert.deepEqual([record.requests, record.released], [[], []], `${what}: none made, none let go`);
  }
});

test("the first call inside a tool call makes it once, as a start at the claim does: its starting and ready lines inside that call, its mount minted then, the run's journal told; concurrent first calls share the one start", async () => {
  const { record, answer, client, inTool, store } = await claim({ lazy: true });
  const answers = await inTool(async () => {
    record.said.push(["tool_use"]);
    const both = await Promise.all([client.call(...STAT), client.call(...STAT)]);
    record.said.push(["tool_result"]);
    return both;
  });
  assert.deepEqual(answers.map((one) => one.ok), [true, true], JSON.stringify(answers));
  assert.deepEqual(record.requests, [CLAIM], "one create, the claim's own request");
  assert.deepEqual(record.said, [["tool_use"], ["starting", "sandbox"], ["ready", "sandbox"], ["tool_result"]], "the Timeline's lines between the call's tool_use and its tool_result");
  assert.equal(record.minted, 1, "the run's mount minted for it");
  assert.notEqual(record.created[0].mount, undefined, "the run's folder mounted in it");
  assert.deepEqual(record.created[0].labels, { "agentrun.run": "run-1", "agentrun.epoch": "3", "agentrun.run.server": SERVER, "agentrun.run.start": String(STARTED) }, "the claim's labels");
  assert.deepEqual(record.made, ["sandbox"], "told to the run's journal once");
  assert.equal(answer.computer.computer.id, "c1");
  assert.equal(await answer.computer.lazy.made(), true);
  assert.deepEqual(await intervalsOf(store), [["c1", false]]);
  assert.equal((await inTool(() => client.call(...STAT))).ok, true);
  assert.equal(record.created.length, 1, "a later call goes to it");
  await answer.release();
  assert.deepEqual(record.released, [["c1", "delete"]]);
  assert.deepEqual(await intervalsOf(store), [["c1", true]]);
});

test("a call outside the run's tool calls before it is made (the owner's channel, the run's end) starts nothing and answers that there is no computer yet; the next tool call makes it", async () => {
  const { record, answer, client, inCall } = await claim({ lazy: true });
  assert.deepEqual(await client.call(...STAT), { ok: false, error: { code: "refused", message: NO_COMPUTER_YET } });
  await assert.rejects(answer.computer.lazy.make(), { message: NO_COMPUTER_YET }, "made as a call makes it: not outside a tool call");
  assert.deepEqual(record.requests, [], "nothing made");
  assert.equal((await inCall(...STAT)).ok, true, "a tool call makes it");
  assert.equal(record.created.length, 1);
  await answer.release();
});

test("a sandbox made at its first call and then lost is started again as any is: under the claim's labels and its own request, its mount minted anew", async () => {
  const { record, answer, inCall } = await claim({ lazy: true });
  assert.equal((await inCall(...STAT)).ok, true, "made at the first call");
  record.lose = (id, method) => id === "c1" && method === "files.stat";
  assert.deepEqual(await inCall(...STAT), LOST());
  assert.equal((await inCall(...STAT)).ok, true, "a new one serves the next call");
  assert.deepEqual(record.requests, [CLAIM, `${CLAIM}#lost-1`]);
  assert.deepEqual(record.created[1].labels, record.created[0].labels);
  assert.notEqual(record.created[1].mount, undefined, "the run's folder mounted in the new one");
  assert.deepEqual([record.minted, record.revoked], [2, 1], "the lost one's credential removed, a new one minted");
  assert.deepEqual(record.notes, ["Its computer was lost; started a new one (c2)."]);
  assert.deepEqual(record.made, ["sandbox"], "the journal told once: the new one is the claim's own as the first was");
  await answer.release();
  assert.deepEqual(record.released, [["c1", "delete"], ["c2", "delete"]]);
});

test("a first start that fails ends the run in the start's words, at the call that asked, and every later call answers them, making nothing", async () => {
  const { record, answer, inCall, paused, store } = await claim({ lazy: true });
  record.refuse = 3;
  const refused = await inCall(...STAT);
  assert.equal(refused.ok, false);
  assert.match(refused.error.message, /Modal couldn't be reached/, refused.error.message);
  assert.deepEqual(paused.map((one) => [one.refuse, one.forGood]), [[refused.error.message, true]], "the run stopped for good in them");
  assert.deepEqual(await inCall(...STAT), refused, "a later call answers the same");
  assert.deepEqual(record.requests, [CLAIM, `${CLAIM}#retry-1`, `${CLAIM}#retry-2`], "a provider not reached (a 503) is tried twice more, each a new request");
  assert.deepEqual(await intervalsOf(store), []);
  assert.equal(record.revoked, 1, "the mount credential minted for it removed");
  await answer.release();
});

test("a park with nothing made keeps nothing, and the run's next claim starts its sandbox at its first call again; one made is kept as one made at the claim is", async () => {
  const unmade = await claim({ lazy: true });
  assert.equal(await unmade.answer.park("approval"), false, "nothing to keep");
  assert.equal(await readKept(unmade.store.settings, "run-1"), undefined, "no kept row");
  const resumed = await unmade.at(4);
  assert.deepEqual(unmade.record.requests, [], "the resume made nothing either");
  assert.equal(await resumed.computer.lazy.made(), false, "its sandbox starts at its first call");
  await resumed.release();
  assert.deepEqual(unmade.record.released, []);

  const made = await claim({ lazy: true });
  assert.equal((await made.inCall(...STAT)).ok, true);
  assert.equal(await made.answer.park("approval"), true, "the park keeps the one the first call made");
  const row = await readKept(made.store.settings, "run-1");
  assert.deepEqual([row.id, row.kind, row.epoch], ["c1", "sandbox", 3]);
  const back = await made.at(4);
  assert.equal(back.computer.computer.id, "c1", "the next claim takes it back");
  assert.equal(back.computer.lazy, undefined, "a kept one taken back is there at the claim");
  assert.equal(made.record.created.length, 1);
  await back.release();
});

test("a Mode 2 sandbox's folder: mounted when it is made, at the run's first call of it; filing makes none; a later file write goes to the computer", async () => {
  const { record, answer, inTool, workspace } = await claim({ lazy: true });
  const hands = await runHands(workspace, answer.computer, { mode: 2, noExec: undefined, context: BACKGROUND_CONTEXT });
  assert.deepEqual([record.requests, record.minted], [[], 0], "the run's tools made nothing and minted no mount");
  await hands.filed.write("filed.txt", "filed\n");
  assert.deepEqual(record.requests, [], "filing into the run's folder makes no sandbox");
  const before = record.calls.length;
  await inTool(() => hands.workspace.write("note.txt", "written\n"));
  assert.equal(record.created.length, 1, "the first write made it");
  assert.equal(record.minted, 1, "its mount minted then");
  assert.notEqual(record.created[0].mount, undefined, "the run's folder mounted in it");
  assert.ok(record.calls.slice(before).some((method) => method.startsWith("files.")), `the write went to the computer: ${JSON.stringify(record.calls.slice(before))}`);
  const later = record.calls.length;
  await inTool(() => hands.workspace.write("again.txt", "again\n"));
  assert.ok(record.calls.slice(later).some((method) => method.startsWith("files.")), "and so does a later one");
  assert.equal(record.created.length, 1);
  hands.ending();
  await answer.release();
});

/** Waits (bounded) until `ready()` holds. */
async function until(ready) {
  for (let tries = 0; !ready() && tries < 400; tries += 1) await new Promise((resolve) => setTimeout(resolve, 5));
}

test("a Mode 2 filing made while the run's first start is underway waits for it and goes through the computer, never over the disk its mount holds; a filing with no start underway makes none", async () => {
  const { record, answer, inTool, workspace } = await claim({ lazy: true });
  const hands = await runHands(workspace, answer.computer, { mode: 2, noExec: undefined, context: BACKGROUND_CONTEXT });
  await hands.filed.write("before.txt", "before\n");
  assert.deepEqual(record.requests, [], "a filing with no start underway makes none");
  let open;
  record.gate = new Promise((resolve) => (open = resolve));
  const first = inTool(() => hands.workspace.write("note.txt", "written\n"));
  await until(() => record.requests.length === 1);
  assert.equal(record.requests.length, 1, "the first write's create is underway, held open");
  const filing = hands.filed.write("filed.txt", "filed\n");
  await new Promise((resolve) => setTimeout(resolve, 20));
  open();
  await Promise.all([first, filing]);
  // A write lands as a temporary file moved into place: the filing's name is in one of the computer's file calls.
  const filed = record.sent.filter(([method, params]) => method.startsWith("files.") && JSON.stringify(params ?? {}).includes("/filed.txt"));
  assert.ok(filed.length > 0, `the filing went through the computer: ${JSON.stringify(record.sent.map(([method]) => method))}`);
  assert.equal(record.created.length, 1, "the one start");
  hands.ending();
  await answer.release();
});

/** Rejects with `promise`'s error within `ms`, or fails the test if `promise` does not settle in time. */
async function rejectsWithin(promise, ms, message) {
  let timer;
  const outcome = await Promise.race([
    promise.then(() => ({ settled: "resolved" }), (error) => ({ settled: "rejected", error })),
    new Promise((resolve) => { timer = setTimeout(() => resolve({ settled: "timed_out" }), ms); }),
  ]).finally(() => clearTimeout(timer));
  assert.equal(outcome.settled, "rejected", `${message} (${outcome.settled})`);
  return outcome.error;
}

/** Minimal ExecOptions for a command on a Workspace. */
const EXEC = { env: {}, timeoutMs: 10_000 };

test("a stopped command does not wait for a sandbox still being made: it rejects with its signal's reason at once, sends no process.start when the create finishes, and the next command uses that same sandbox", async () => {
  const { record, answer, inTool, workspace } = await claim({ lazy: true });
  const hands = await runHands(workspace, answer.computer, { mode: 2, noExec: undefined, context: BACKGROUND_CONTEXT });
  let open;
  record.gate = new Promise((resolve) => (open = resolve));
  const stop = new AbortController();
  const reason = new Error("turn stopped");
  try {
    const first = inTool(() => hands.workspace.exec(["/bin/sh", "-c", "echo stopped-cmd"], { ...EXEC, signal: stop.signal }));
    await until(() => record.requests.length === 1);
    const t0 = Date.now();
    stop.abort(reason);
    const error = await rejectsWithin(first, 1_000, "the stopped command rejects while the create is still held");
    assert.equal(error, reason, "rejected with the signal's reason");
    assert.ok(Date.now() - t0 < 1_000, "rejected within a second");
    assert.equal(record.created.length, 0, "the create is still held");
    open();
    const second = await inTool(() => hands.workspace.exec(["/bin/sh", "-c", "echo second-cmd"], EXEC));
    assert.equal(record.created.length, 1, "one sandbox was made");
    assert.equal(second.code, 0);
    assert.equal(Buffer.from(second.stdout).toString("utf8"), "out");
    const starts = record.sent.filter(([method]) => method === "process.start");
    assert.equal(starts.some(([, params]) => JSON.stringify(params ?? {}).includes("stopped-cmd")), false, "no process.start for the stopped command");
    assert.equal(starts.some(([, params]) => JSON.stringify(params ?? {}).includes("second-cmd")), true, "the second command ran in that sandbox");
  } finally {
    open?.();
    hands.ending();
    await answer.release();
  }
});

test("two commands wait for the same sandbox start and one is stopped: the stopped one rejects at once and the other runs in that sandbox", async () => {
  const { record, answer, inTool, workspace } = await claim({ lazy: true });
  const hands = await runHands(workspace, answer.computer, { mode: 2, noExec: undefined, context: BACKGROUND_CONTEXT });
  let open;
  record.gate = new Promise((resolve) => (open = resolve));
  const stop = new AbortController();
  const reason = new Error("first command stopped");
  let second;
  try {
    const first = inTool(() => hands.workspace.exec(["/bin/sh", "-c", "echo cmd-one"], { ...EXEC, signal: stop.signal }));
    await until(() => record.requests.length === 1);
    second = inTool(() => hands.workspace.exec(["/bin/sh", "-c", "echo cmd-two"], EXEC));
    stop.abort(reason);
    const error = await rejectsWithin(first, 1_000, "the stopped command rejects while the create is still held");
    assert.equal(error, reason, "rejected with the signal's reason");
    assert.equal(record.created.length, 0, "the create is still held");
    open();
    const ran = await second;
    assert.equal(ran.code, 0);
    assert.equal(Buffer.from(ran.stdout).toString("utf8"), "out");
    assert.equal(record.created.length, 1, "one sandbox was made");
    const starts = record.sent.filter(([method]) => method === "process.start");
    assert.equal(starts.some(([, params]) => JSON.stringify(params ?? {}).includes("cmd-one")), false, "no process.start for the stopped command");
    assert.equal(starts.some(([, params]) => JSON.stringify(params ?? {}).includes("cmd-two")), true, "the other command ran in that sandbox");
  } finally {
    second?.catch(() => {});
    open?.();
    hands.ending();
    await answer.release();
  }
});

test("a command called with a signal already aborted rejects with its reason and starts no sandbox", async () => {
  const { record, answer, inTool, workspace } = await claim({ lazy: true });
  const hands = await runHands(workspace, answer.computer, { mode: 2, noExec: undefined, context: BACKGROUND_CONTEXT });
  const stop = new AbortController();
  const reason = new Error("already aborted");
  stop.abort(reason);
  try {
    const error = await rejectsWithin(inTool(() => hands.workspace.exec(["/bin/sh", "-c", "echo never"], { ...EXEC, signal: stop.signal })), 1_000, "aborted beforehand");
    assert.equal(error, reason, "rejected with the signal's reason");
    assert.deepEqual(record.requests, [], "no create asked for");
    assert.equal(await answer.computer.lazy.made(), false);
  } finally {
    hands.ending();
    await answer.release();
  }
});

test("a sandbox create that fails after its command was stopped ends the run in the start's words once, with no unhandled rejection", async () => {
  const { record, answer, inTool, paused, workspace } = await claim({ lazy: true });
  const hands = await runHands(workspace, answer.computer, { mode: 2, noExec: undefined, context: BACKGROUND_CONTEXT });
  record.refuse = 3;
  let open;
  record.gate = new Promise((resolve) => (open = resolve));
  const stop = new AbortController();
  const reason = new Error("stopped before create failed");
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  try {
    const first = inTool(() => hands.workspace.exec(["/bin/sh", "-c", "echo never"], { ...EXEC, signal: stop.signal }));
    await until(() => record.requests.length === 1);
    stop.abort(reason);
    const error = await rejectsWithin(first, 1_000, "the stopped command rejects while the create is still held");
    assert.equal(error, reason, "rejected with the signal's reason");
    open();
    await until(() => paused.length > 0);
    await answer.computer.lazy.starting();
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(paused.length, 1, "the run was stopped once");
    assert.match(paused[0].refuse, /Modal couldn't be reached/, paused[0].refuse);
    assert.equal(paused[0].forGood, true, "stopped for good");
    assert.deepEqual(unhandled, [], "no unhandled rejection");
  } finally {
    open?.();
    process.off("unhandledRejection", onUnhandled);
    hands.ending();
    await answer.release();
  }
});

test("a run that ends while its sandbox is being made lets that sandbox go once the create answers", async () => {
  const { record, answer, inTool, store, workspace } = await claim({ lazy: true });
  const hands = await runHands(workspace, answer.computer, { mode: 2, noExec: undefined, context: BACKGROUND_CONTEXT });
  let open;
  record.gate = new Promise((resolve) => (open = resolve));
  try {
    const first = inTool(() => hands.workspace.exec(["/bin/sh", "-c", "echo never"], EXEC)).then(() => undefined, (error) => error);
    await until(() => record.requests.length === 1);
    hands.ending();
    const released = answer.release();
    open();
    await released;
    await first;
    assert.deepEqual(record.released, [["c1", "delete"]], "the sandbox was released");
    assert.deepEqual(await intervalsOf(store), [["c1", true]], "its time ended");
  } finally {
    open?.();
  }
});

test("releasing a claim while a lazy sandbox start's clean-up is underway waits until the sandbox is let go and its interval has ended", async () => {
  const claimStop = new AbortController();
  const { record, answer, inTool, store, workspace } = await claim({ lazy: true, signal: claimStop.signal });
  const hands = await runHands(workspace, answer.computer, { mode: 2, noExec: undefined, context: BACKGROUND_CONTEXT, signal: claimStop.signal });
  // Hang the sandbox's set-up on its scratch mkdir until its call signal aborts, as a real daemon call cut by claimCutClient does.
  record.fail = (_id, method, signal) =>
    method === "files.mkdir"
      ? new Promise((resolve) => {
          const end = () => resolve({ code: "aborted", message: "aborted" });
          if (signal?.aborted) end();
          else signal?.addEventListener("abort", end, { once: true });
        })
      : undefined;
  let openRelease;
  record.releaseGate = new Promise((resolve) => (openRelease = resolve));
  try {
    const first = inTool(() => hands.workspace.exec(["/bin/sh", "-c", "echo never"], { ...EXEC, signal: claimStop.signal }));
    await until(() => record.calls.includes("files.mkdir"));
    assert.equal(record.calls.includes("files.mkdir"), true, "set-up reached files.mkdir");
    assert.deepEqual(await intervalsOf(store), [["c1", false]], "interval is open while set-up hangs");
    claimStop.abort(new Error("runner closing"));
    await rejectsWithin(first, 1_000, "the command leaves at once on close");
    await until(() => record.released.length === 1);
    assert.equal(record.released.length, 1, "start clean-up reached provider.release");
    assert.deepEqual(await intervalsOf(store), [["c1", false]], "interval is still open while clean-up is held");
    hands.ending();
    let releaseDone = false;
    const released = answer.release().then(() => { releaseDone = true; });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(releaseDone, false, "claim release waits for the start's clean-up");
    assert.deepEqual(await intervalsOf(store), [["c1", false]], "interval has not ended before the gate opens");
    openRelease();
    await released;
    assert.equal(releaseDone, true);
    assert.deepEqual(record.released, [["c1", "delete"]], "the sandbox was let go");
    assert.deepEqual(await intervalsOf(store), [["c1", true]], "its interval ended before release returned");
  } finally {
    openRelease?.();
  }
});

test("a person's stop leaves a hung lazy start at once, and a claim release right after still waits until the sandbox is let go and its interval has ended", async () => {
  const claimStop = new AbortController();
  const personStop = new AbortController();
  const reason = new Error("person stopped the turn");
  const { record, answer, inTool, store, workspace } = await claim({ lazy: true, signal: claimStop.signal });
  const hands = await runHands(workspace, answer.computer, { mode: 2, noExec: undefined, context: BACKGROUND_CONTEXT, signal: claimStop.signal });
  record.fail = (_id, method, signal) =>
    method === "files.mkdir"
      ? new Promise((resolve) => {
          const end = () => resolve({ code: "aborted", message: "aborted" });
          if (signal?.aborted) end();
          else signal?.addEventListener("abort", end, { once: true });
        })
      : undefined;
  let openRelease;
  record.releaseGate = new Promise((resolve) => (openRelease = resolve));
  try {
    const first = inTool(() => hands.workspace.exec(["/bin/sh", "-c", "echo never"], { ...EXEC, signal: personStop.signal }));
    await until(() => record.calls.includes("files.mkdir"));
    assert.equal(record.calls.includes("files.mkdir"), true, "set-up reached files.mkdir");
    assert.deepEqual(await intervalsOf(store), [["c1", false]], "interval is open while set-up hangs");
    // Person stops first: the command leaves immediately while the claim is still open.
    personStop.abort(reason);
    const error = await rejectsWithin(first, 1_000, "the command leaves at once on person's stop");
    assert.equal(error, reason, "rejected with the person's stop reason");
    // Runner closes right after: claim aborts and release must wait until clean-up ends the interval.
    claimStop.abort(new Error("runner closing"));
    await until(() => record.released.length === 1);
    assert.equal(record.released.length, 1, "start clean-up reached provider.release");
    assert.deepEqual(await intervalsOf(store), [["c1", false]], "interval is still open while clean-up is held");
    hands.ending();
    let releaseDone = false;
    const released = answer.release().then(() => { releaseDone = true; });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(releaseDone, false, "claim release waits for the start's clean-up");
    openRelease();
    await released;
    assert.equal(releaseDone, true);
    assert.deepEqual(record.released, [["c1", "delete"]], "the sandbox was let go");
    assert.deepEqual(await intervalsOf(store), [["c1", true]], "its interval ended before release returned");
  } finally {
    openRelease?.();
  }
});

for (const step of ["create", "set-up"]) test(`a claim released while a stopped command's sandbox start hangs in its ${step} cuts that start, and stops no run`, async () => {
  const claimStop = new AbortController();
  const personStop = new AbortController();
  const { record, answer, inTool, paused, store, workspace } = await claim({ lazy: true, signal: claimStop.signal });
  const hands = await runHands(workspace, answer.computer, { mode: 2, noExec: undefined, context: BACKGROUND_CONTEXT, signal: claimStop.signal });
  // Never answered: only its signal ends it.
  const hung = (signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ code: "aborted", message: "aborted" }), { once: true }));
  let begun = false;
  if (step === "create") record.gate = (signal) => ((begun = true), hung(signal));
  else record.fail = (_id, method, signal) => (method === "files.mkdir" ? ((begun = true), hung(signal)) : undefined);
  try {
    const first = inTool(() => hands.workspace.exec(["/bin/sh", "-c", "echo never"], { ...EXEC, signal: personStop.signal }));
    await until(() => begun);
    personStop.abort(new Error("person stopped the turn"));
    await rejectsWithin(first, 1_000, "the command leaves at once on person's stop");
    hands.ending();
    const late = new Promise((resolve) => setTimeout(() => resolve("late"), 5_000).unref());
    assert.equal(await Promise.race([answer.release().then(() => "released"), late]), "released", "the claim's own signal was never cut");
    assert.deepEqual(record.released, step === "create" ? [] : [["c1", "delete"]], "a sandbox that was made is let go");
    assert.deepEqual(await intervalsOf(store), step === "create" ? [] : [["c1", true]], "its interval ended");
    assert.deepEqual([paused, record.notes], [[], []], "no run is stopped and nothing is said of it");
  } finally {
    claimStop.abort(new Error("the test ended"));
  }
});

/** A lazy synced claim's first start, its first sandbox answering `error` to a push's write, as `options` set the claim. */
async function firstPush(error, { on = "tar.push.write", releaseFails = false, before, setUp, diskFails = false, ...options } = {}) {
  const disk = new FakeArchilDisk();
  disk.files.set(`${SYNCED}/a.txt`, Buffer.from("a"));
  const made = await claim({ synced: disk, lazy: true, ...options });
  made.record.releaseFails = releaseFails;
  made.record.fail = (id, method) => {
    if (id !== "c1" || method !== on) return undefined;
    before?.();
    return error;
  };
  if (setUp) await made.answer.computer.lazy.setUp(setUp);
  if (diskFails) {
    // The file's own bytes, read as they are pushed.
    const { getRange, getRangeStream } = disk;
    const read = (key) => { if (key === `${SYNCED}/a.txt`) throw Object.assign(new Error("the disk's read failed"), { code: "gone" }); };
    disk.getRange = async (key, range) => (read(key), getRange.call(disk, key, range));
    disk.getRangeStream = async function* (key, range) { read(key); yield* getRangeStream.call(disk, key, range); };
  }
  return { ...made, stat: await made.inCall(...STAT) };
}
const NO_ANSWER = { code: "gone", message: "the daemon's stream failed: the connection closed" };

test("a first synced sandbox that stops answering while the folder is pushed into it, its stream lost or its call past its bound, is let go and a second made under a request of its own, which serves the call", async () => {
  for (const error of [NO_ANSWER, { code: "timeout", message: "tar.push.write did not answer within 60 s" }]) {
    const { record, answer, stat, paused, store } = await firstPush(error, { runs: { get: async () => ({ epoch: 3 }), workspace: async () => null } });
    assert.equal(stat.ok, true, JSON.stringify(stat));
    assert.deepEqual(record.requests, [CLAIM, `${CLAIM}#push-2`], error.code);
    assert.deepEqual(record.released, [["c1", "delete"]]);
    assert.deepEqual(paused, []);
    assert.deepEqual((await intervalsOf(store)).map(([id, ended]) => [id, ended]).sort(), [["c1", true], ["c2", false]]);
    await answer.release();
  }
});

/** A first start whose folder has four large files, so four pushes are open at once, each stuck in its second write until
 *  `ends(id)` says what they answer. */
async function stuckPushes(ends, options = {}) {
  const disk = new FakeArchilDisk();
  for (let i = 0; i < 4; i++) disk.files.set(`${SYNCED}/large${i}.bin`, Buffer.alloc(17 * 1024 * 1024, i));
  const made = await claim({ synced: disk, lazy: true, ...options });
  let writes = 0;
  let stuck = 0;
  let all;
  const allStuck = new Promise((resolve) => (all = resolve));
  const over = allStuck.then(ends);
  made.record.fail = (id, method) => {
    if (id !== "c1" || method !== "tar.push.write" || ++writes <= 5) return undefined;
    if (++stuck === 4) all();
    return over;
  };
  return { ...made, stat: await made.inCall(...STAT), stuck: () => stuck };
}

test("a computer that goes silent under four pushes at once ends by what ends one: its stream lost, the opening fails once, it is let go once and its time ends once, and another serves the call", async () => {
  const { record, answer, stat, paused, store, stuck } = await stuckPushes(() => NO_ANSWER, { runs: { get: async () => ({ epoch: 3 }), workspace: async () => null } });
  assert.equal(stat.ok, true, JSON.stringify(stat));
  assert.equal(stuck(), 4);
  assert.deepEqual(record.requests, [CLAIM, `${CLAIM}#push-2`]);
  assert.deepEqual(record.released, [["c1", "delete"]]);
  assert.deepEqual(paused, []);
  assert.deepEqual((await intervalsOf(store)).sort(), [["c1", true], ["c2", false]]);
  await answer.release();
  assert.deepEqual((await intervalsOf(store)).sort(), [["c1", true], ["c2", true]]);
});

test("a stop, or a refused write, under four pushes at once: the opening ends, the computer is let go once and its time ends once, and no push is asked for more after it", async () => {
  for (const [what, end] of [["stopped", (stop) => { stop.abort(); return { code: "aborted", message: "aborted" }; }], ["refused", () => ({ code: "refused", message: "no room" })]]) {
    const stop = new AbortController();
    const { record, answer, stat, store } = await stuckPushes(() => end(stop), { signal: stop.signal });
    assert.equal(stat.ok, false, what);
    assert.deepEqual(record.requests, [CLAIM], what);
    assert.deepEqual(record.released, [["c1", "delete"]], what);
    assert.deepEqual(await intervalsOf(store), [["c1", true]], what);
    const calls = record.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(record.calls.length, calls, `${what}: nothing after its end`);
    await answer.release().catch(() => {});
    assert.deepEqual(record.released, [["c1", "delete"]], `${what}: the claim's release lets nothing go again`);
    assert.deepEqual(await intervalsOf(store), [["c1", true]], what);
  }
});

test("no second sandbox is made for a first one not proven let go, a claim that lost its run or was stopped, a push refused, a disk that failed, or a set-up that failed after the push: the run ends in the start's words", async () => {
  const stopped = new AbortController();
  for (const [what, error, options] of [
    ["the delete failed", NO_ANSWER, { releaseFails: true }],
    ["another claim has the run", NO_ANSWER, { runs: { get: async () => ({ epoch: 4 }), workspace: async () => null } }],
    ["the run's row can't be read", NO_ANSWER, { runs: { get: async () => { throw new Error("the store is down"); }, workspace: async () => { throw new Error("the store is down"); } } }],
    ["the claim's signal fired", NO_ANSWER, { signal: stopped.signal, before: () => stopped.abort() }],
    ["the push was refused", { code: "refused", message: "the tripwire failed" }, {}],
    ["the push was cut", { code: "aborted", message: "aborted" }, {}],
    ["the disk's read failed", undefined, { diskFails: true }],
    ["set-up after the push", undefined, { setUp: async () => { throw Object.assign(new Error(NO_ANSWER.message), NO_ANSWER); } }],
  ]) {
    const { record, answer, stat, paused } = await firstPush(error, options);
    assert.equal(stat.ok, false, what);
    assert.deepEqual(record.requests, [CLAIM], what);
    assert.equal(record.released[0]?.[0], "c1", what);
    assert.equal(paused.length, 1, `${what}: the run stopped`);
    await answer.release().catch(() => {});
  }
});

test("a first start whose run's folder its sandbox does not read back (the attach refused) ends the run in those words, code computer_unavailable as at the claim: the sandbox let go, its time ended, and a later call answers the same and makes no second one", async () => {
  const { record, answer, inTool, paused, store, workspace } = await claim({ lazy: true });
  const hands = await runHands(workspace, answer.computer, { mode: 2, noExec: undefined, context: BACKGROUND_CONTEXT });
  // The provider reads back no mount in the sandbox it made.
  record.attachOf = (ref) => ({ ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none" } } });
  const refused = await inTool(() => hands.workspace.write("note.txt", "written\n")).then(() => undefined, (error) => error);
  assert.ok(refused instanceof Error, "the first call fails");
  assert.equal(refused.code, "computer_unavailable", `${refused.code}: ${refused.message}`);
  assert.match(refused.message, /did not say what it mounts/);
  assert.deepEqual(paused.map((one) => [one.refuse, one.forGood]), [[refused.message, true]], "the run stopped for good in them");
  assert.deepEqual(record.released, [["c1", "delete"]], "the sandbox let go");
  assert.deepEqual(await intervalsOf(store), [["c1", true]], "its time ended");
  const again = await inTool(() => hands.workspace.write("again.txt", "again\n")).then(() => undefined, (error) => error);
  assert.equal(again?.message, refused.message, "a later call answers the same");
  assert.equal(record.created.length, 1, "no second create");
  hands.ending();
  await answer.release();
});

test("while a first start sets its sandbox up, only the set-up's own calls reach it: a tool call's direct computer call waits for the start and, when the set-up fails, runs nothing and answers its words; the owner's channel gets no computer yet", async () => {
  const { record, answer, client, inCall, inTool, workspace } = await claim({ lazy: true });
  const hands = await runHands(workspace, answer.computer, { mode: 2, noExec: undefined, context: BACKGROUND_CONTEXT });
  // A slow read-back that then finds no mount: the set-up fails once `open` lets it answer.
  let open;
  const held = new Promise((resolve) => (open = resolve));
  let reading = false;
  record.attachOf = async (ref) => {
    reading = true;
    await held;
    return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none" } } };
  };
  const first = inTool(() => hands.workspace.write("note.txt", "written\n")).then(() => undefined, (error) => error);
  await until(() => reading);
  assert.ok(reading, "the set-up's read-back is underway");
  const from = record.sent.length;
  const direct = inCall(...STAT);
  const owner = await client.call(...STAT);
  assert.deepEqual(owner, { ok: false, error: { code: "refused", message: NO_COMPUTER_YET } }, "the owner's channel: no computer yet");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(record.sent.slice(from), [], "nothing reached the sandbox while it was set up");
  open();
  const refused = await first;
  assert.ok(refused instanceof Error, "the start failed");
  assert.deepEqual(await direct, { ok: false, error: { code: "refused", message: refused.message } }, "the direct call answers the start's words");
  assert.deepEqual(record.sent.slice(from), [], "and ran nothing on it");
  assert.deepEqual(record.released, [["c1", "delete"]]);
  hands.ending();
  await answer.release();
});

const sumOf = (bytes) => createHash("sha256").update(bytes).digest("hex");
/** Every file under `root` with its bytes' sum, by path. */
const filesUnder = (root) => Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true }).filter((one) => one.isFile())
  .map((one) => join(one.parentPath, one.name)).sort().map((path) => [path.slice(root.length + 1), sumOf(readFileSync(path))]));
/** Every file of the run's folder on `disk` with its bytes' sum, by path. */
const filesOn = (disk) => Object.fromEntries([...disk.files].filter(([key]) => key.startsWith(`${SYNCED}/`)).sort(([a], [b]) => (a < b ? -1 : 1))
  .map(([key, bytes]) => [key.slice(SYNCED.length + 1), sumOf(bytes)]));

for (const where of ["at the run's first call", "in a lost one's place"]) for (const how of ["a person's stop", "its runner's close"])
  test(`a folder on its way into a computer made ${where}, cut by ${how}: the disk keeps every file, that computer is not kept, and the next claim's has the whole folder`, { timeout: 60_000 }, async () => {
    const disk = new FakeArchilDisk();
    for (let i = 0; i < 12; i++) disk.files.set(`${SYNCED}/f${i % 3}/n${i}.txt`, Buffer.from(`file ${i}\n`));
    disk.files.set(`${SYNCED}/large.bin`, randomBytes(3 * 1024 * 1024));
    const target = where === "in a lost one's place" ? "c2" : "c1";
    const stop = new AbortController();
    let epoch = 3, writes = 0, cut;
    const reached = new Promise((resolve) => (cut = resolve));
    const run = await claim({ synced: disk, lazy: true, atOnce: true, signal: stop.signal, runs: { get: async () => ({ epoch }), workspace: async () => null } });
    // The third piece of the push gets no answer until the stop.
    run.record.fail = (id, method, signal) => {
      if (id !== target || method !== "tar.push.write" || ++writes !== 3) return undefined;
      cut();
      return new Promise((resolve) => signal?.addEventListener("abort", () => resolve({ code: "aborted", message: "aborted" }), { once: true }));
    };
    if (target === "c2") {
      assert.equal((await run.inCall("exec.run", { argv: ["sh", "-c", "x"], cwd: "/workspace", timeoutMs: 10_000 })).ok, true);
      run.record.lose = (id, method) => id === "c1" && method === "files.stat";
      await run.inCall(...STAT);
    }
    const before = filesOn(disk);
    assert.equal("out.txt" in before, target === "c2", "the lost one's own file is on the disk");
    const filling = run.inCall(...STAT);
    await reached;
    const half = filesUnder(run.held.get(target).root);
    assert.ok(Object.keys(half).length > 0, "some of it arrived");
    assert.notDeepEqual(half, before, "and not all of it");
    const closes = how === "its runner's close";
    stop.abort(closes ? new RunnerClosing() : new Error("cut"));
    // A runner that closes ends the run's commands first, while the folder is still on its way.
    if (closes) await run.answer.endCommands?.();
    await filling;
    await run.answer.finalSync?.sync();
    if (closes) assert.notEqual(await run.answer.park("shutdown"), true, "nothing is kept");
    await run.answer.release();
    assert.ok(run.record.released.some(([id]) => id === target), "it is let go");
    assert.equal(await readKept(run.store.settings, "run-1"), undefined);
    epoch = 4;
    const next = await run.at(4);
    await bookedIn({ call: "toolu_next", pause: async () => {} }, () => next.computer.lazy.make());
    assert.deepEqual(filesUnder(run.held.get(`c${run.record.created.length}`).root), before, "the next computer has the whole folder");
    await next.release();
    assert.deepEqual(filesOn(disk), before);
  });
