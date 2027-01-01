// A desktop or a phone kept through its run's park (serve/src/workspace/computer-kept.ts, computer-for-claim.ts park and
// re-attach): the claim that parks keeps the machine running for 10 minutes, its row in the server's settings; a resume
// within that time attaches the same one (no create, nothing of the run's let go, not called a new one), and a resume
// after it makes a new one, said so with why. The janitor's pass over the rows (sweepKept) ends one past its time, or
// whose run ended, whatever process parked it: a server's restart keeps it found, and ended, on time. A sandbox is kept
// the same way, once the run's first tool call that uses it has made it; a paired computer and --faux's desktop are never kept. Every provider is a loopback fake that keeps its computers across
// claims, as a vendor's account does; the clock is the test's.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { AttachHub, readBackOf } from "@parcha/agentrun-computer";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { FakeUiDriver, serveUiSocket } from "@parcha/agentrun-computer/fake-ui-driver";
import { bookedIn } from "../dist/paid-calls.js";
import { getSealedKey, putSealedKey } from "../dist/server-keys.js";
import { Fenced } from "../dist/store/index.js";
import { archilClaim, archilWorkspace, computerForClaim, localWorkspace, openRunWorkspace, runKey, runTools, serverIdOf } from "../dist/workspace/index.js";
import { FakeArchilDisk, FakeDiskError } from "./fixtures/archil-fake.mjs";
import { pairedOf } from "../dist/workspace/attached-computers.js";
import { fauxComputers } from "../dist/faux-computers.js";
import { SERVER_ID_KEY } from "../dist/workspace/agent-computer.js";
import { computerKeptWords, computerReadyWords, computerReplacedNote } from "../dist/workspace/computer-deps.js";
import { capKeepKeyOf, capKeepOf, computerLapsedWords, endKept, HANDOVER_KEEP_MS, KEEP_MS, keptExpiredWords, KEPT_DELETE_MS, KEPT_METHODS, keptKeyOf, readKept, sweepKept, unsavedKeepKeyOf } from "../dist/workspace/computer-kept.js";
import { VERSION } from "../../computer/test/fake-host.mjs";
import { startJanitor, sweepKeptComputers, sweepServerComputers } from "../dist/workspace/computer-janitor.js";
import { syncTally } from "../dist/workspace/sync-tally.js";
import { SpecHolds } from "../dist/runner/spec-holds.js";
import { ChannelClosed } from "../dist/runner/run-channel.js";
import { RECONNECT } from "../dist/workspace/computer-reconnect.js";
import { ARCHIL_API_KEY_ROW, agentDiskKey, clearArchilSettings, saveArchilSettings } from "../dist/archil-settings.js";
import { archilMount, MOUNT_TTL_MS } from "../dist/workspace/archil-claim.js";
import { StoreLaunchMissing } from "../dist/store/index.js";
import { computerStillOffWords } from "../dist/refusal-words.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { memoryIntervals } from "./memory-intervals.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

/** run-1's row's start (runs.started_at): with the server's id, whose run a claim's computer is (ClaimIdentity). */
const STARTED = 1_764_547_200_000;
/** The identity of a claim made outside one server's store here (--faux's desktop, a paired computer). */
const WHOSE = { server: "0123456789ab", startedAt: STARTED };
const DEFAULT_KEY = "fake-default";
const EAST_KEY = "fake-east";
/** What the fake providers' park records of the daemon (Kept.daemon, Kept.methods). */
const BY_SERVER = { daemon: "0", methods: KEPT_METHODS };
const WEST_KEY = "fake-west";

/** A log line that is no step mark (step-marks.ts): the claim's computer says its steps on the same log. */
const notStep = (line) => !/ event=step /.test(line);
const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function scratch() {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-kept-computer-")));
  dirs.push(dir);
  const root = join(dir, "work");
  mkdirSync(root);
  return root;
}

/** The server's settings in memory, as the store keeps them: a compare-and-set on the JSON text, a prefix read. A write
 *  under a claim (putIfAbsent's and replaceIf's `claim`) first asks `fence`, which throws for a claim that no longer
 *  holds the run, as the store's does (Fenced), and nothing is written. */
function memorySettings(fence = () => {}) {
  const rows = new Map();
  return {
    rows,
    get: async (key) => (rows.has(key) ? structuredClone(rows.get(key)) : undefined),
    put: async (key, value) => void rows.set(key, structuredClone(value)),
    putIfAbsent: async (key, value, _capacity, claim) => {
      fence(claim);
      return structuredClone(rows.has(key) ? rows.get(key) : (rows.set(key, structuredClone(value)), value));
    },
    replaceIf: async (key, was, value, claim) => {
      fence(claim);
      return rows.has(key) && JSON.stringify(rows.get(key)) === JSON.stringify(was) && (rows.set(key, structuredClone(value)), true);
    },
    removeIf: async (key, was) => rows.has(key) && JSON.stringify(rows.get(key)) === JSON.stringify(was) && rows.delete(key),
    remove: async (key) => void rows.delete(key),
    all: async (filter) => [...rows].filter(([key]) => !filter?.prefix || key.startsWith(filter.prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
  };
}

/** The store parts the claim reads, its settings shared by every claim and the janitor (one server's store), and its
 *  clock (`now`), the one a kept row's `until` is stamped and judged on. */
function memoryStore(now = Date.now) {
  const keys = new Map();
  const runs = new Map([["run-1", { id: "run-1", agentId: "agent-1", state: "parked", epoch: 0, runner: null, startedAt: STARTED }]]);
  return {
    // `take`: a runner's claim of the run, at `epoch` (the store's claim moves the epoch up and names the runner); `end`:
    // its end, park or release commit (the epoch up by one, no runner); `drop`: the run deleted from the store. No run has
    // a launch record: its Archil disk is its agent's.
    runs: {
      drop: (id) => void runs.delete(id),
      get: async (id) => runs.get(id),
      // Runs.workspace: the run's own, else its agent's; neither is in one here, and an unknown run reads undefined.
      workspace: async (id) => (runs.has(id) ? null : undefined),
      launch: async (id) => { throw new StoreLaunchMissing(id); },
      heldAt: async () => undefined,
      list: async () => [...runs.values()],
      set: (id, state) => runs.set(id, { ...runs.get(id), id, state }),
      take: (id, epoch) => runs.set(id, { ...runs.get(id), epoch, runner: `runner-${epoch}` }),
      end: (id) => runs.set(id, { ...runs.get(id), epoch: runs.get(id).epoch + 1, runner: null }),
    },
    agents: { revision: async () => undefined },
    // A write under a claim is fenced on the run's epoch, as the store's is (its lease aside): a later claim, or an end,
    // park or release commit, has moved it past the claim's.
    settings: memorySettings((claim) => {
      if (claim && runs.get(claim.runId)?.epoch !== claim.epoch) throw new Fenced(claim.runId, claim.epoch);
    }),
    sealedKeys: { get: async (name) => keys.get(name), put: async (name, sealed) => void keys.set(name, sealed), remove: async (name) => void keys.delete(name), all: async () => [...keys].map(([name]) => ({ name })), clock: async () => now() },
    computerLedger: { put: async () => {}, get: async () => undefined, list: async () => [], remove: async () => {} },
    computerIntervals: memoryIntervals(),
  };
}

/** A vendor's account: its computers by id, kept across claims (and across a server's restart). Create makes `c<n>`
 *  under the spec's labels; attach finds one and reads its mount back under its own epoch label, as a provider reads it;
 *  delete ends it. Every call is recorded. */
function vendor(root, groups, machine = "linux", { parks } = {}) {
  const computers = new Map();
  const calls = [];
  const computer = fakeComputer(root);
  let made = 0;
  const provider = {
    id: "fake",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000, ...(parks ? { release: ["stop", "delete"], parks } : {}) }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    async list(labels) {
      calls.push(["list", labels]);
      const held = [...computers.values()].filter((one) => Object.entries(labels).every(([name, value]) => one.labels[name] === value));
      return { ok: true, value: held.map((one) => ({ ref: { id: one.id, name: one.id }, labels: { ...one.labels }, deadline: new Date(Date.now() + 3_600_000), state: "running", network: "none" })) };
    },
    async create(spec) {
      const id = `c${++made}`;
      calls.push(["create", id]);
      computers.set(id, { id, labels: { ...spec.labels }, mount: spec.mount });
      return { ok: true, value: { id, name: id } };
    },
    async connect({ id }) {
      calls.push(["connect", id]);
      if (!computers.has(id)) return { ok: false, error: { code: "gone", message: `no computer ${id}` } };
      const os = machine === "android" ? { os: "android", osVersion: "15" } : { os: "linux" };
      return { ok: true, value: { client: computer.client, hello: { version: "0", ...os, kind: machine, arch: "amd64", groups }, close: async () => void calls.push(["close", id]) } };
    },
    async attach({ id }) {
      calls.push(["attach", id]);
      const one = computers.get(id);
      if (!one) return { ok: false, error: { code: "not_found", message: `no computer ${id}` } };
      const mount = one.mount ? readBackOf(one.mount, Number(one.labels["agentrun.epoch"])) : undefined;
      return { ok: true, value: { id, name: id, spec: { image: "i", user: "1000:1000", network: "none", ...(mount ? { mount } : {}) } } };
    },
    async watch() {
      return { ok: true, value: { input: async () => ({ ok: true, value: { done: 0 } }), close: async () => {} } };
    },
    async release(ref, how) {
      calls.push(["release", ref.id, how]);
      if (!computers.has(ref.id)) return { ok: false, error: { code: "not_found", message: `no computer ${ref.id}` } };
      if (how === "delete") computers.delete(ref.id);
      return { ok: true, value: undefined };
    },
  };
  return { provider, computers, calls, computer };
}

const DESKTOP_GROUPS = ["exec", "files", "processes", "screen", "input.pointer", "input.keys"];
const PHONE_GROUPS = ["screen", "input.touch", "input.keys", "apps", "ui"];
const E2B_DESKTOP = { kind: "desktop", provider: "e2b" };
const SPEC = () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" });
const T0 = 1_800_000_000_000;
/** The agent's Archil disk, where run-1's folder and its mount credentials are. */
const DISK = "dsk-0000000000000001";

/** Archil's control plane holding token users on the run's disk, by nickname (archil-mount-credential.ts nicknameOf):
 *  run-1's of claim epochs 1 and 3 (the parking claim's), a later claim's of run-1, and another run's. */
const mountUsers = () => archilControlFetch({ existing: ["agentrun:run-1:1", "agentrun:run-1:3", "agentrun:run-1:6", "agentrun:run-2:3"].map((nickname, n) => ({ type: "token", identifier: `tok-${n}`, nickname, disk: DISK })) });
/** The token users' nicknames still at Archil. */
const nicknames = (archil) => [...archil.users.values()].map((user) => user.nickname).sort();

/** One server: its store, a vendor's account, a clock, and its claims of run-1 (each a claim at `epoch`). `archil`: the
 *  fake of Archil's control plane (archilControlFetch) its janitor reaches, with the server's Archil settings, its sealed
 *  account key and the agent's disk saved. */
async function server({ setting = E2B_DESKTOP, mode = 1, groups = DESKTOP_GROUPS, machine, keys = { E2B_API_KEY: "fake-test-key" }, workspace, archil, parks } = {}) {
  const root = scratch();
  // One clock for the store and the claims: a kept row's `until` is stamped and judged on the store's.
  const clock = { now: T0 };
  const store = memoryStore(() => clock.now);
  const sealKey = randomBytes(32);
  for (const [name, value] of Object.entries(keys)) await putSealedKey(store, sealKey, name, value);
  if (archil) {
    await saveArchilSettings(store, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
    await putSealedKey(store, sealKey, ARCHIL_API_KEY_ROW, "fake-test-key");
    await store.settings.put(agentDiskKey("agent-1"), { diskId: DISK });
  }
  const mountControl = archil ? { mountControl: { baseUrl: archil.baseUrl, fetch: archil.fetch } } : {};
  const account = vendor(root, groups, machine, { parks });
  const providers = Object.fromEntries(["docker", "e2b", "agent37", "phone-harness", "daytona", "render"].map((id) => [id, () => account.provider]));
  const mounts = { revoked: 0, inherited: 0, steps: [] };
  // Whose run-1 is (computer-for-claim.ts ClaimIdentity): this server's id, as its run end and janitor read it, and the
  // run row's start.
  const whose = { server: await serverIdOf(store), startedAt: STARTED };
  const deps = { mode, kinds: KINDS, sealKey, providers, spec: SPEC, workspace: workspace ?? localWorkspace(root), revokeMount: async () => void (mounts.revoked += 1, mounts.steps.push("revoke")), inheritMount: () => void (mounts.inherited += 1, mounts.steps.push("inherit")), ...(archil ? { mountDisk: () => DISK } : {}), now: () => clock.now };
  // `launch`: more of the claim's launch (its `holder`: the runner that claims and its incarnation). `runners`: who is
  // there, as the claim reads it (its give-back of a kept row, its park's keep); absent, none is read. A sandbox starts at
  // the run's first tool call that uses it: the claim's answer has it made so, inside a tool call, as the run's first call
  // would. `made`: the kind the claim told the run's journal it made or took back (onMade), once it did.
  const claim = async (epoch, extra = {}, launch = {}, runners = undefined) => {
    store.runs.take(launch.runId ?? "run-1", epoch);
    const told = [];
    const answer = await computerForClaim({ runId: "run-1", epoch, ...whose, computer: setting, ...launch }, runners ? { ...store, runners } : store, { ...deps, check: { readBackOf, epoch }, onMade: (kind) => void told.push(kind), ...extra });
    if (answer.computer?.lazy) await bookedIn({ call: "toolu_0", pause: async () => {} }, () => answer.computer.lazy.make());
    return Object.defineProperty(answer, "made", { get: () => told.at(-1), enumerable: true });
  };
  // `self` and `runners`: the janitor of a runner (its name and incarnation), reading which runners are there. `now`: its
  // process's own clock, where it is not the store's. `log`: where it says what it did. One start over the left removes
  // kept across its passes, as startJanitor keeps one.
  const leftStart = {};
  const janitor = ({ self, runners, now = () => clock.now, log, deleteMs, keepsUnsaved } = {}) => sweepKeptComputers({ store: runners ? { ...store, runners } : store, computers: { keepsUnsaved, kinds: KINDS, providers, keyOf: (name) => getSealedKey(store, sealKey, name) }, env: {}, sealKey, ...mountControl, now, leftStart, ...(self ? { self } : {}), ...(log ? { log } : {}), ...(deleteMs ? { deleteMs } : {}) });
  // A full janitor pass as the runner process runs it (startJanitor's first: the kept pass, then every provider's sweep),
  // as runner `self` reading `runners`; one vendor account behind every provider, as a dial vendor's (or one Docker
  // engine) both runners list. The store without its agents, so no server id is minted. What it logged.
  const pass = async ({ self, runners, deleteMs } = {}) => {
    const logged = [];
    const swept = { runs: store.runs, computerLedger: store.computerLedger, settings: store.settings, sealedKeys: store.sealedKeys, computerIntervals: store.computerIntervals, ...(runners ? { runners } : {}) };
    const running = startJanitor({ store: swept, computers: { kinds: KINDS, providers, keyOf: (name) => getSealedKey(store, sealKey, name) }, env: {}, sealKey, ...mountControl, log: (line) => void logged.push(line), everyMs: 600_000, now: () => clock.now, ...(self ? { self } : {}), ...(deleteMs ? { deleteMs } : {}) });
    try {
      await running.first;
    } finally {
      await running.close();
    }
    return logged;
  };
  return { store, account, clock, mounts, claim, janitor, pass, sealKey, keys, whose };
}

const creates = (account) => account.calls.filter(([verb]) => verb === "create").map(([, id]) => id);
const deletes = (account) => account.calls.filter(([verb, , how]) => verb === "release" && how === "delete").map(([, id]) => id);

test("single-account Archil keeps a park and a lost claim without a region", async () => {
  const { takeLeft } = await import("../dist/workspace/computer-left.js");
  const setting = { provider: "archil", kind: "sandbox" };
  const one = await server({ setting, groups: ["exec", "files", "processes"] });
  const env = { AGENTRUN_COMPUTER_ARCHIL_REGION: "aws-us-east-1", ARCHIL_API_KEY: "fake-test-key" };
  const deps = { noFolder: true, startNow: true, providers: { archil: () => one.account.provider },
    settings: { archilRegion: "aws-us-east-1" }, keyOf: async name => env[name], archilCleanup: () => ({ env }) };
  const first = await one.claim(3, deps);
  assert.equal(await first.park("approval"), true);
  const ref = { ...setting, id: "c1", name: "c1", epoch: 3 };
  assert.deepEqual(await one.store.settings.get(keptKeyOf("run-1")), { ...ref, until: T0 + KEEP_MS, started: STARTED, ...BY_SERVER });
  const resumed = await one.claim(5, deps, { holder: RUNNER_A });
  assert.equal(await resumed.leave(), true);
  const claim = { runId: "run-1", ...one.whose, epoch: 7 };
  const left = takeLeft(claim, RUNNER_A, setting);
  assert.ok(left, "the runner can recover the original entry without a region");
  const { drop, ...saved } = left;
  await drop();
  assert.deepEqual(saved, { ...ref, runId: "run-1", ...one.whose, holder: RUNNER_A, daemon: "0" });
});

test("single-account Archil leaves a second failed revoke under the run and disk pair", async () => {
  let refuse = false;
  const archil = archilControlFetch({ answer: ({ method }) => refuse && method === "DELETE" ? { status: 500, body: { error: "Archil is down" } } : undefined });
  const one = await server({ mode: 2, archil });
  const step = await archilStepOf(one, archil, 3, { env: {} });
  await step.token();
  const first = { epoch: 1, disk: "dsk-00000000000000ff", until: T0 };
  await one.store.settings.put("archil_revoke:run-1", first);
  step.release();
  refuse = true;
  await assert.rejects(step.revoke(), /Archil is down/);
  assert.deepEqual(await one.store.settings.get("archil_revoke:run-1"), first);
  assert.deepEqual(await one.store.settings.all({ prefix: "archil_revoke_disk:" }), [{
    key: "archil_revoke_disk:" + JSON.stringify(["run-1", DISK]), value: { run: "run-1", epoch: 3, disk: DISK, until: T0 },
  }]);
});

test("single-account Archil marks a legacy park ending before delete even when the claim epoch changed", async () => {
  const { runLabels } = await import("@parcha/agentrun-computer");
  const { store, account, whose, sealKey } = await server();
  store.runs.set("run-1", "stopped");
  const { value: box } = await account.provider.create({ labels: runLabels("run-1", 5, whose.server, STARTED) });
  const key = keptKeyOf("run-1");
  const kept = { provider: "archil", kind: "sandbox", ...box, epoch: 3, until: T0 + KEEP_MS, started: STARTED };
  await store.settings.put(key, kept);
  const marked = [];
  const providers = { archil: () => ({ ...account.provider, release: async (...args) => {
    marked.push((await store.settings.get(key)).ending);
    return account.provider.release(...args);
  } }) };
  const env = { AGENTRUN_COMPUTER_ARCHIL_REGION: "aws-us-east-1" };
  await sweepServerComputers({ store, computers: { kinds: KINDS, providers, keyOf: async () => "fake-test-key" }, env, sealKey });
  assert.deepEqual(marked, [true]);
  assert.deepEqual(deletes(account), [box.id]);
  assert.deepEqual(await store.settings.get(key), { ...kept, ended: true });
});

test("a desktop parked and resumed within 10 minutes is the same computer: attached again, no create, nothing let go, never called a new one, its mount credential kept", async () => {
  const one = await server();
  const said = [];
  const first = await one.claim(3);
  assert.equal(first.keeps, "desktop", "the claim's desktop is one a park keeps");
  assert.equal(await first.park(), true, "kept");
  assert.deepEqual(deletes(one.account), [], "nothing deleted at the park");
  assert.equal(one.mounts.revoked, 0, "its mount credential is left in place");
  assert.deepEqual(one.account.calls.at(-1), ["close", "c1"], "its connection closed, the machine left running");
  const row = await readKept(one.store.settings, "run-1");
  assert.deepEqual(row, { provider: "e2b", kind: "desktop", id: "c1", name: "c1", epoch: 3, until: T0 + KEEP_MS, started: STARTED }, "the run's start beside its machine: a run made again under its id never takes it back");
  await first.release();
  assert.deepEqual(deletes(one.account), [], "a release after the park lets nothing more go");

  one.clock.now = T0 + KEEP_MS - 1;
  const before = one.account.calls.length;
  const resumed = await one.claim(5, { hadComputer: async () => true, onConnected: (words) => void said.push(words) });
  const calls = one.account.calls.slice(before);
  assert.deepEqual(calls.filter(([verb]) => verb !== "attach"), [["connect", "c1"]], `no list (no older claim's let go), no create: ${JSON.stringify(calls)}`);
  assert.ok(calls.some(([verb, id]) => verb === "attach" && id === "c1"), "the kept one attached again");
  assert.deepEqual([resumed.replaced, resumed.made, resumed.keeps], [undefined, "desktop", "desktop"], "not replaced; still the run's own, kept again at a later park");
  assert.equal(said.length, 1);
  assert.equal(said[0].kept, true);
  assert.equal(computerReadyWords(said[0]), "The desktop is ready: Linux (amd64), from E2B. It's the same desktop, as the wait left it.");
  assert.equal(await readKept(one.store.settings, "run-1"), undefined, "its row taken by the resume");
  assert.equal(one.mounts.inherited, 1, "the earlier claim's mount credential is this claim's");
  await resumed.release();
  assert.deepEqual(deletes(one.account), ["c1"], "the run's end lets it go");
  assert.equal(one.mounts.revoked, 1);
});

test("a computer whose provider parks by pause is paused at the run's park (release stop, after its connection closed), and the resume attaches the same one: no create, nothing deleted; one whose provider does not park is left running", async () => {
  const one = await server({ parks: "pause" });
  const first = await one.claim(3);
  assert.equal(await first.park(), true, "kept");
  assert.deepEqual(one.account.calls.slice(-2), [["close", "c1"], ["release", "c1", "stop"]], "its connection closed, then the machine paused");
  assert.deepEqual(deletes(one.account), [], "nothing deleted at the park");
  assert.equal(one.mounts.revoked, 0, "its mount credential is left in place");
  one.clock.now = T0 + KEEP_MS - 1;
  const before = one.account.calls.length;
  const resumed = await one.claim(5, { hadComputer: async () => true });
  const calls = one.account.calls.slice(before);
  assert.ok(calls.some(([verb, id]) => verb === "attach" && id === "c1"), "the paused one attached again (its provider resumes it)");
  assert.deepEqual(creates(one.account), ["c1"], "no create");
  assert.equal(resumed.replaced, undefined, "not replaced");
  await resumed.release();
  assert.deepEqual(deletes(one.account), ["c1"], "the run's end lets it go");
  const plain = await server();
  assert.equal(await (await plain.claim(3)).park(), true);
  assert.deepEqual(plain.account.calls.filter(([verb, , how]) => verb === "release" && how === "stop"), [], "a provider that does not park by pause is never stopped at a park");
});

test("a paused computer its vendor stopped meanwhile (attach reads it gone, though there): the resume says it could not be taken back, in the provider's words, and goes on on a new one, said replaced", async () => {
  const one = await server({ parks: "pause" });
  assert.equal(await (await one.claim(3)).park(), true, "kept");
  const attach = one.account.provider.attach;
  one.account.provider.attach = async (ref, ...rest) => (ref.id === "c1" ? { ok: false, error: { code: "gone", message: "the computer c1 is stopped: its processes and its folder's mount ended with it" } } : attach(ref, ...rest));
  one.clock.now = T0 + KEEP_MS - 1;
  const logged = [];
  const resumed = await one.claim(5, { hadComputer: async () => true, log: (line) => void logged.push(line) });
  assert.ok(logged.some((line) => /could not be taken back, so the claim goes on on a new one: the computer c1 is stopped/.test(line)), logged.join("\n"));
  assert.deepEqual(creates(one.account), ["c1", "c2"], "a new one");
  assert.equal(resumed.replaced?.refused, true, "said replaced, as a refused one is");
  await resumed.release();
});

test("Mode 2, a resume of a run whose desktop an earlier claim's deny turned off: the desktop its park kept is deleted and its mount revoked at once, so the run's folder is its own again, and the claim goes on with none", async () => {
  const one = await server({ mode: 2 });
  await (await one.claim(3)).park();
  const said = [];
  const resumed = await one.claim(5, { turnedOff: "desktop", hadComputer: async () => true, onComputerNote: (words) => void said.push(words) });
  assert.deepEqual([resumed.computer, resumed.off], [undefined, true], "the claim has no computer");
  assert.deepEqual(creates(one.account), ["c1"], "none made");
  assert.deepEqual(deletes(one.account), ["c1"], "the kept desktop deleted now, not at the end of its 10 minutes");
  // archil-claim.ts revoke removes only a credential its claim minted or took on: the parking claim's is taken on first.
  assert.deepEqual(one.mounts.steps, ["inherit", "revoke"], "its mount credential taken on, then revoked");
  assert.equal((await readKept(one.store.settings, "run-1"))?.ended, true, "its row ended: nothing left for the janitor");
  assert.deepEqual(said, [computerStillOffWords("desktop")]);
  await resumed.release();
  assert.deepEqual(deletes(one.account), ["c1"], "the run's end lets nothing more go");
});

test("a later run leaves the prior run's kept computer available for its own cleanup", async () => {
  const one = await server({ mode: 2 });
  assert.equal(await (await one.claim(3)).park(), true);
  const kept = await readKept(one.store.settings, "run-1");
  const scope = { startedAt: STARTED + 1 };
  const off = await one.claim(5, { turnedOff: "desktop" }, scope);
  assert.equal(off.off, true);
  assert.deepEqual(deletes(one.account), []);
  assert.deepEqual(one.mounts.steps, []);
  assert.deepEqual(await readKept(one.store.settings, "run-1"), kept);
  const fresh = await one.claim(6, {}, scope);
  assert.equal(await fresh.park(), false);
  assert.deepEqual(deletes(one.account), ["c2"]);
  assert.deepEqual(await readKept(one.store.settings, "run-1"), kept);
});

test("a claim of a run whose desktop is off, with nothing kept: none is made, nothing deleted or revoked", async () => {
  const one = await server({ mode: 2 });
  const resumed = await one.claim(5, { turnedOff: "desktop", hadComputer: async () => true });
  assert.deepEqual([resumed.computer, resumed.off], [undefined, true]);
  assert.deepEqual([creates(one.account), deletes(one.account), one.mounts.steps], [[], [], []]);
});

/** A mount revoke that never answers until let go (Archil not answering): its `called` settles when it is asked. */
function hangingRevoke() {
  let asked;
  let letGo;
  const called = new Promise((done) => { asked = done; });
  const answered = new Promise((done) => { letGo = done; });
  return { called, letGo: () => letGo(), revokeMount: () => { asked(); return answered; } };
}

test("Mode 2, a resume of a run whose desktop is off, its kept desktop's mount revoke not answering: the claim goes on after KEPT_DELETE_MS, the row left ending for the janitor", async (t) => {
  const one = await server({ mode: 2 });
  await (await one.claim(3)).park();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const revoke = hangingRevoke();
  const claimed = one.claim(5, { turnedOff: "desktop", hadComputer: async () => true, revokeMount: revoke.revokeMount });
  await revoke.called;
  t.mock.timers.tick(KEPT_DELETE_MS);
  const resumed = await claimed;
  assert.deepEqual([resumed.computer, resumed.off], [undefined, true]);
  assert.deepEqual(deletes(one.account), ["c1"], "the desktop deleted all the same");
  assert.equal((await readKept(one.store.settings, "run-1"))?.ending, true, "its row left ending");
  revoke.letGo();
});

test("Mode 2, a resume of a run whose desktop is off, stopped while its kept desktop's mount revoke does not answer: the claim goes on at the stop", async () => {
  const one = await server({ mode: 2 });
  await (await one.claim(3)).park();
  const revoke = hangingRevoke();
  const stop = new AbortController();
  const claimed = one.claim(5, { turnedOff: "desktop", hadComputer: async () => true, revokeMount: revoke.revokeMount, signal: stop.signal });
  await revoke.called;
  stop.abort();
  const resumed = await claimed;
  assert.deepEqual([resumed.computer, resumed.off], [undefined, true]);
  assert.equal((await readKept(one.store.settings, "run-1"))?.ending, true, "its row left ending");
  revoke.letGo();
});

/** A claim's Archil mount credentials as archil-claim.ts holds them, over the run's `tokens` (by the epoch that minted
 *  each): its revoke removes the run's tokens of its epoch and earlier only once it took one on (inherit). */
function archilClaimOf(tokens, epoch) {
  let inherited = false;
  return {
    inheritMount: () => { inherited = true; },
    revokeMount: async () => {
      if (!inherited) return;
      inherited = false;
      for (const token of [...tokens]) if (token <= epoch) tokens.delete(token);
    },
  };
}

test("Mode 2, a claim whose desktop is off loses its park's kept desktop to a later claim that takes it back: it never takes on the mount credential, so its loss's revoke leaves the later claim's mount in place", async () => {
  const one = await server({ mode: 2 });
  await (await one.claim(3)).park();
  const tokens = new Set([3]);
  const [b, c] = [archilClaimOf(tokens, 5), archilClaimOf(tokens, 6)];
  // Claim 6 (its tools allowed again) takes the kept desktop back between claim 5's read of the row and its end of it.
  const replaceIf = one.store.settings.replaceIf.bind(one.store.settings);
  let later;
  let taking = false;
  one.store.settings.replaceIf = async (key, ...rest) => {
    // Once: claim 6's own take back is a write of the row too.
    if (key === keptKeyOf("run-1") && !taking) {
      taking = true;
      later = await one.claim(6, { hadComputer: async () => true, ...c });
    }
    return replaceIf(key, ...rest);
  };
  // Claim 5 lost the run to claim 6: its end of the desktop is refused under its claim.
  await assert.rejects(one.claim(5, { turnedOff: "desktop", hadComputer: async () => true, ...b }), /is no longer the run's/);
  assert.equal(later?.made, "desktop", "claim 6 took the kept desktop back");
  assert.deepEqual(deletes(one.account), [], "nothing deleted");
  // Claim 5 lost: archil-claim.ts lost() revokes.
  await b.revokeMount();
  assert.deepEqual([...tokens], [3], "the mount credential claim 6's desktop holds stands");
  await later.release();
});

test("Mode 2, a claim whose desktop is off finds its park's kept desktop ended: nothing taken on or revoked, as whatever ended it removed its credential", async () => {
  const one = await server({ mode: 2 });
  await (await one.claim(3)).park();
  const row = await readKept(one.store.settings, "run-1");
  assert.equal(row?.folder, "archil");
  await endKept(one.store.settings, "run-1", row, async () => {});
  const off = await one.claim(5, { turnedOff: "desktop", hadComputer: async () => true });
  assert.deepEqual([off.computer, off.off], [undefined, true]);
  assert.deepEqual(one.mounts.steps, [], "no credential to take on");
});

test("a headless run naming an AWS workspace disk on a GCP default uses AWS for runner exec, its box and janitor cleanup", { timeout: 60_000 }, async t => {
  const { agent, follow, serve, withEnv } = await import("./support.mjs");
  const { claimComputer } = await import("../dist/workspace/computer-deps.js");
  const region = "aws-us-east-1", key = "fake-headless-east", image = `docker.io/library/debian@sha256:${"9e".repeat(32)}`;
  const env = { AGENTRUN_ARCHIL_REGION: "gcp-us-central1", ARCHIL_API_KEY: DEFAULT_KEY,
    AGENTRUN_ARCHIL_PLACEMENT: `workspace=${region}`, ARCHIL_API_KEY_AWS_US_EAST_1: key, AGENTRUN_ARCHIL_IMAGE: image };
  withEnv(t, env, ["AGENTRUN_ARCHIL_S3_URL"]);
  const control = archilControlFetch({ region, strict: true });
  const disk = new FakeArchilDisk(), opened = [], boxes = [];
  const account = vendor(scratch(), ["exec", "files", "processes"]);
  const providers = { archil: options => { boxes.push([options.region, options.apiKey]); return account.provider; } };
  const makeDisk = options => Object.assign(disk, { id: options.disk });
  // Run an actual shell command through the runner's workspace before the sandbox mounts it.
  // Start the sandbox eagerly so the scripted question parks the run with a box to clean up.
  let shell;
  const { api, store } = await serve(t, {
    computers: { load: async (id, options) => {
      assert.equal(id, "archil");
      return providers.archil(options);
    } },
    archilControl: { fetch: control.fetch, makeDisk },
    archil: { control: { fetch: control.fetch }, makeDisk: options => {
      opened.push([options.disk, options.region, options.key()]);
      return makeDisk(options);
    } },
    computerForClaim: async (launch, held, deps) => {
      const answer = await deps.workspace.exec(["printf", "hello"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10_000 });
      shell = [deps.noExec, answer.code, Buffer.from(answer.stdout).toString()];
      return claimComputer(launch, held, { ...deps, startNow: true });
    },
  });
  const placed = await api("POST", "/workspace/disk");
  assert.equal(placed.status, 200, JSON.stringify(placed.body));
  const diskId = placed.body.workspace_disk.disk_id;
  const created = await api("POST", "/agents", agent("notes", { tools: ["ask_person"], computer: { kind: "sandbox", provider: "archil" } }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const started = await api("POST", "/agents/notes/runs", { input: { content: "Pick a region." }, archil_disk: { disk_id: diskId } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  const { last } = await follow(api, runId, ["input_required", "failed", "completed"]);
  assert.equal(last.status, "input_required", JSON.stringify(last));
  const { body } = await store.runs.launch(runId);
  assert.equal(body.pane, undefined);
  assert.deepEqual(body.archil_disk, { disk_id: diskId, kind: "launch", region });
  assert.deepEqual(opened, [[diskId, region, key]]);
  assert.deepEqual(shell, [undefined, 0, "hello"]);
  assert.deepEqual(disk.calls.find(call => call.op === "exec").image, { baseImage: image });
  // The run's own claim writes its kept row at the park (keepKept), through its runner's store: the run can read
  // input_required here before that write lands, so wait for the row, bounded.
  let kept;
  for (const end = Date.now() + 15_000; (kept = await readKept(store.settings, runId)) === undefined && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(kept, "the park writes the run's kept row");
  assert.deepEqual([kept.disk, kept.region], [diskId, region]);
  assert.deepEqual(boxes, [[region, key]]);
  const mount = account.computers.get(kept.id).mount;
  assert.deepEqual([mount.disk, mount.region], [diskId, region]);
  assert.ok(control.users.size > 0);
  // Advance only the janitor's clock past the keep, with the real parked row and provider.
  const swept = await sweepKeptComputers({ store: { ...store, sealedKeys: { ...store.sealedKeys, clock: async () => kept.until + 1 } },
    computers: { kinds: KINDS, providers, keyOf: async name => env[name] }, env, leftStart: {}, mountControl: { fetch: control.fetch } });
  assert.deepEqual(swept.failed, []);
  assert.deepEqual(swept.ended, [kept.id]);
  assert.deepEqual(boxes, [[region, key], [region, key]]);
  assert.deepEqual(deletes(account), [kept.id]);
  assert.equal(control.users.size, 0);
  assert.deepEqual([...new Set(control.requests.map(request => request.authorization))], [`Bearer ${key}`]);
});

test("reclaim after a stand-alone Archil region change ends the old box there and makes a fresh box here", async () => {
  const { archilProviderSettings } = await import("../dist/archil-settings.js");
  const groups = ["exec", "files", "processes"];
  const one = await server({ setting: { provider: "archil", kind: "sandbox" }, groups });
  const east = one.account, west = vendor(scratch(), groups);
  const made = [];
  const providers = { archil: options => {
    made.push([options.region, options.apiKey]);
    return options.region === "aws-us-east-1" ? east.provider : west.provider;
  } };
  const claim = (epoch, env) => one.claim(epoch, { providers, noFolder: true, startNow: true,
    keyOf: async name => env[name], archilCleanup: () => ({ env }), settings: archilProviderSettings(undefined, env) });
  const first = await claim(3, { AGENTRUN_COMPUTER_ARCHIL_REGION: "aws-us-east-1", ARCHIL_API_KEY: EAST_KEY, ARCHIL_API_KEY_AWS_US_WEST_2: WEST_KEY });
  assert.equal(await first.park("approval"), true);
  assert.equal((await readKept(one.store.settings, "run-1")).region, "aws-us-east-1");
  const resumed = await claim(5, { AGENTRUN_COMPUTER_ARCHIL_REGION: "aws-us-west-2", ARCHIL_API_KEY: WEST_KEY, ARCHIL_API_KEY_AWS_US_EAST_1: EAST_KEY });
  assert.deepEqual(deletes(east), ["c1"]);
  assert.deepEqual(deletes(west), []);
  assert.equal(east.computers.size, 0);
  assert.ok(west.computers.has("c1"), "the same id in the new account belongs to the new box");
  assert.deepEqual(made, [["aws-us-east-1", EAST_KEY], ["aws-us-east-1", EAST_KEY], ["aws-us-west-2", WEST_KEY]]);
  assert.equal(await resumed.park("approval"), true);
  assert.equal((await readKept(one.store.settings, "run-1")).region, "aws-us-west-2");
});

for (const [state, mark] of [["taking", { taking: 4 }], ["ending", { ending: true }]]) {
  test(`reclaim after a region change leaves a kept row already ${state} as it is`, async () => {
    const { archilProviderSettings } = await import("../dist/archil-settings.js");
    const groups = ["exec", "files", "processes"];
    const one = await server({ setting: { provider: "archil", kind: "sandbox" }, groups });
    const east = one.account, west = vendor(scratch(), groups);
    const providers = { archil: options => (options.region === "aws-us-east-1" ? east.provider : west.provider) };
    const claim = (epoch, env) => one.claim(epoch, { providers, noFolder: true, startNow: true,
      keyOf: async name => env[name], archilCleanup: () => ({ env }), settings: archilProviderSettings(undefined, env) });
    const first = await claim(3, { AGENTRUN_COMPUTER_ARCHIL_REGION: "aws-us-east-1", ARCHIL_API_KEY: EAST_KEY, ARCHIL_API_KEY_AWS_US_WEST_2: WEST_KEY });
    assert.equal(await first.park("approval"), true);
    const left = { ...(await readKept(one.store.settings, "run-1")), ...mark };
    await one.store.settings.put(keptKeyOf("run-1"), left);
    await claim(5, { AGENTRUN_COMPUTER_ARCHIL_REGION: "aws-us-west-2", ARCHIL_API_KEY: WEST_KEY, ARCHIL_API_KEY_AWS_US_EAST_1: EAST_KEY });
    assert.deepEqual(deletes(east), []);
    assert.deepEqual(await readKept(one.store.settings, "run-1"), left);
  });
}

for (const source of ["stand-alone", "legacy disk", "unchanged"]) {
  test(`run end checks the default Archil account when no disk region was recorded (${source})`, async () => {
    const { archilProviderSettings } = await import("../dist/archil-settings.js");
    const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");
    const setting = { provider: "archil", kind: "sandbox" };
    const groups = ["exec", "files", "processes"];
    const one = await server({ setting, groups });
    const { store, sealKey, account: east } = one;
    const west = vendor(scratch(), groups);
    const made = [], logged = [];
    const providers = { archil: options => {
      made.push([options.region, options.apiKey]);
      return options.region === "aws-us-east-1" ? east.provider : west.provider;
    } };
    const claim = (epoch, env) => one.claim(epoch, { providers, noFolder: true, startNow: true, log: line => logged.push(line),
      keyOf: async name => env[name], archilCleanup: () => ({ env }), settings: archilProviderSettings(undefined, env) });
    const first = await claim(3, { AGENTRUN_COMPUTER_ARCHIL_REGION: "aws-us-east-1", ARCHIL_API_KEY: EAST_KEY, ARCHIL_API_KEY_AWS_US_WEST_2: WEST_KEY });
    assert.equal(await first.park("approval"), true);
    const moved = source !== "unchanged";
    if (moved) {
      // The old key is unavailable on resume. The new runner dies before parking its own box.
      await claim(5, { AGENTRUN_COMPUTER_ARCHIL_REGION: "aws-us-west-2", ARCHIL_API_KEY: WEST_KEY, AGENTRUN_ARCHIL_PLACEMENT: "agent=aws-us-west-2" });
      assert.equal((await readKept(store.settings, "run-1")).ending, true);
      assert.ok(west.computers.has("c1"));
    }
    if (source === "legacy disk") await store.settings.put("archil.run.run-1", { diskId: DISK });
    store.runs.end("run-1");
    const run = await store.runs.get("run-1");
    store.runs.get = async () => ({ ...run, state: "stopped", revisionId: "rev" });
    store.agents.revision = async () => ({ body: { computer: setting } });
    store.runs.launch = async () => ({ body: { input: {}, title: "Test", place: { mode: "runner" } } });
    made.length = 0;
    const env = source === "legacy disk" ? { AGENTRUN_ARCHIL_REGION: "aws-us-west-2", ARCHIL_API_KEY_AWS_US_EAST_1: EAST_KEY }
      : { AGENTRUN_COMPUTER_ARCHIL_REGION: moved ? "aws-us-west-2" : "aws-us-east-1", ARCHIL_API_KEY_AWS_US_EAST_1: EAST_KEY };
    await runEndComputers({ store, computers: { kinds: KINDS, providers, keyOf: async () => moved ? WEST_KEY : EAST_KEY },
      env, sealKey, log: line => logged.push(line), timeoutMs: 1_000, retryMs: 5 })({ runId: "run-1", epoch: moved ? 5 : 3, startedAt: STARTED });
    assert.deepEqual(deletes(east), ["c1"]);
    assert.deepEqual(deletes(west), moved ? ["c1"] : [], logged.join("\n"));
    assert.equal(await readKept(store.settings, "run-1"), undefined);
    assert.deepEqual(made.sort(), moved ? [["aws-us-east-1", EAST_KEY], ["aws-us-west-2", WEST_KEY]] : [["aws-us-east-1", EAST_KEY]]);
  });
}

// The real provider pauses a run's mounted box at its park. Only the SDK and the disk are fake.
async function pausedArchilAccount(t, placed, persisted, timeouts) {
  const { writeFileSync } = await import("node:fs");
  const { ArchilProvider } = await import("@parcha/agentrun-computer/archil");
  const { fakeArchil } = await import("../../computer/test/fake-archil-sandbox.mjs");
  const region = "aws-us-east-1";
  const key = "fake-paused-account";
  const defaults = placed ? { region: "gcp-us-central1", s3Url: "https://s3.default.example" }
    : { region, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
  const env = placed ? { AGENTRUN_ARCHIL_PLACEMENT: "agent=aws-us-east-1", ARCHIL_API_KEY_AWS_US_EAST_1: key } : {};
  const control = archilControlFetch({ region, strict: true, disks: [{ id: DISK }],
    // The paused box's own hold on the run's folder, as Archil lists it.
    answer: ({ method, path }) => (method === "GET" && path === `/api/disks/${DISK}/delegations` ? { status: 200, body: { data: { delegations: [{ clientId: "c-paused", inodeId: 7, path: runKey("agent-1", "run-1"), isPending: false, isOrphaned: false }] } } } : undefined) });
  const account = fakeArchil({ region, host: { box: { reached: [] } } });
  t.after(() => account.cleanup());
  const daemonPath = join(scratch(), "computerd");
  writeFileSync(daemonPath, "stand-in for the fake host's computerd");
  const setting = { kind: "sandbox", provider: "archil" };
  const defaultKey = placed ? "fake-unrelated-default" : key;
  const one = await server({ mode: 2, setting, keys: { [ARCHIL_API_KEY_ROW]: defaultKey } });
  const calls = [];
  const providers = { archil: (options, { ledger }) => {
    calls.push([options.region, options.apiKey]);
    const provider = new ArchilProvider({ ...options, ledger, Archil: account.Archil, daemonPath, ...(timeouts ? { timeouts } : {}) });
    // The SDK fake's daemon handles the mount, but lacks the files.list used to save its modes on park.
    const connect = provider.connect.bind(provider);
    provider.connect = async (...given) => {
      const result = await connect(...given);
      if (result.ok) {
        const { client } = result.value;
        result.value.client = { call: (method, ...args) => (method === "files.list" ? one.account.computer.client : client).call(method, ...args) };
      }
      return result;
    };
    return provider;
  } };
  const { sealKey } = one;
  const store = persisted ?? one.store;
  await saveArchilSettings(store, defaults);
  await store.settings.put(agentDiskKey("agent-1"), placed ? { diskId: DISK, region, scope: { kind: "agent", id: "agent-1" } } : { diskId: DISK });
  const computers = { kinds: KINDS, providers, keyOf: async name => name === "ARCHIL_API_KEY" ? defaultKey : undefined };
  const deps = { store, env, computers, sealKey, mountControl: { fetch: control.fetch } };
  return { one, account, calls, defaults, region, key, deps, setting, control };
}

for (const placed of [false, true]) {
  for (const finish of ["at run end", "by the janitor"]) test(`a paused Archil run box resumes and is retired ${finish} in its ${placed ? "stored AWS" : "single"} account`, async t => {
    const { withArchilRegion } = await import("../dist/archil-settings.js");
    const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");
    const { one, account, calls, defaults, region, key, deps, setting, control } = await pausedArchilAccount(t, placed);
    const { store, env, computers, sealKey, mountControl } = deps;
    const park = async epoch => {
      const disk = await archilClaim({ settings: defaults, keys: store.sealedKeys, sealKey, env, signal: new AbortController().signal,
        run: { agentId: "agent-1", store }, mount: { runId: "run-1", epoch, ttlMs: MOUNT_TTL_MS },
        control: mountControl, makeDisk: () => Object.assign(new FakeArchilDisk(), { id: DISK }) });
      const opened = await openRunWorkspace({ mode: 2, agentId: "agent-1", runId: "run-1", archil: disk, redact: Object.assign(text => text, { heldValues: () => [] }) });
      t.after(async () => { await opened.end(); disk.release(); });
      const box = await one.claim(epoch, { ...computers, workspace: opened.workspace, startNow: true, hadComputer: async () => epoch > 3,
        settings: withArchilRegion({}, disk, env), ...archilMount(disk), inheritMount: () => disk.inherit(), revokeMount: () => disk.revoke(),
        archilCleanup: () => ({ env, mountControl }) });
      assert.equal(await box.park("approval"), true);
      const kept = await store.settings.get(keptKeyOf("run-1"));
      assert.deepEqual(kept, { ...setting, id: kept.id, name: kept.name, disk: DISK, folder: "archil",
        epoch: 3, until: T0 + KEEP_MS, started: STARTED, daemon: VERSION, methods: KEPT_METHODS, ...(placed ? { region } : {}) });
      assert.equal(account.records.get(kept.id).status, "paused");
      return kept;
    };
    const { id, name } = await park(3);
    if (placed) env.AGENTRUN_ARCHIL_PLACEMENT = "agent=gcp-us-central1";
    assert.equal((await park(5)).id, id);
    assert.deepEqual(account.named("resume"), [["resume", id]]);
    assert.deepEqual(account.named("pause"), [["pause", id], ["pause", id]]);
    assert.equal(account.named("create").length, 1);
    await store.settings.remove(agentDiskKey("agent-1"));
    if (finish === "at run end") {
      store.runs.end("run-1");
      const run = await store.runs.get("run-1");
      store.runs.get = async () => ({ ...run, revisionId: "rev", state: "stopped" });
      store.agents.revision = async () => ({ body: { computer: setting } });
      store.runs.launch = async () => ({ body: { input: {}, title: "Test", place: { mode: "runner" } } });
      await runEndComputers({ ...deps, timeoutMs: 3_000, retryMs: 10 })({ runId: "run-1", epoch: 5, startedAt: STARTED });
    } else {
      one.clock.now += KEEP_MS + 1;
      const swept = await sweepKeptComputers({ ...deps, leftStart: {} });
      assert.deepEqual(swept.failed, []);
      assert.deepEqual(swept.ended, [name]);
    }
    assert.deepEqual(account.named("delete"), [["delete", id]]);
    assert.ok(calls.length >= 3, "each claim and the cleanup open the account");
    for (const options of calls) assert.deepEqual(options, [region, key]);
    assert.deepEqual([...new Set(control.requests.map(request => request.authorization))], [`Bearer ${key}`]);
    assert.equal(control.users.size, 0);
  });
}

// A first pause writes all of a box's memory and takes minutes, past its request: Archil then refuses a resume, a stop
// and a delete (fake-archil-sandbox.mjs holdPauses, in its words).
async function pausingBox(t, timeouts = {}, cause = "shutdown") {
  const { withArchilRegion } = await import("../dist/archil-settings.js");
  const paused = await pausedArchilAccount(t, false, undefined, { requestMs: 1_500, pollMs: 10, ...timeouts });
  const { one, account, defaults, deps } = paused;
  const { store, env, computers, sealKey, mountControl } = deps;
  const claim = async (epoch, extra = {}, launch = {}, runners = undefined) => {
    const disk = await archilClaim({ settings: defaults, keys: store.sealedKeys, sealKey, env, signal: new AbortController().signal,
      run: { agentId: "agent-1", store }, mount: { runId: "run-1", epoch, ttlMs: MOUNT_TTL_MS },
      control: mountControl, makeDisk: () => Object.assign(new FakeArchilDisk(), { id: DISK }) });
    const opened = await openRunWorkspace({ mode: 2, agentId: "agent-1", runId: "run-1", archil: disk, redact: Object.assign(text => text, { heldValues: () => [] }) });
    t.after(async () => { await opened.end(); disk.release(); });
    return one.claim(epoch, { ...computers, workspace: opened.workspace, startNow: true, hadComputer: async () => epoch > 3,
      settings: withArchilRegion({}, disk, env), ...archilMount(disk), inheritMount: () => disk.inherit(), revokeMount: () => disk.revoke(),
      archilCleanup: () => ({ env, mountControl }), ...extra }, launch, runners);
  };
  const logged = [];
  const first = await claim(3, { log: (line) => void logged.push(line) });
  account.holdPauses = true;
  assert.equal(await first.park(cause), true);
  account.holdPauses = false;
  const kept = await store.settings.get(keptKeyOf("run-1"));
  assert.equal(account.records.get(kept.id).status, "pausing");
  assert.deepEqual(logged.filter((line) => line.includes("pause failed")), [], "a pause past its request is not a failed one");
  const janitor = () => sweepKeptComputers({ ...deps, now: () => one.clock.now, leftStart: {} });
  return { ...paused, claim, kept, janitor };
}
const soon = () => new Promise((done) => setTimeout(done, 200));

test("a claim of a run whose kept box is still being paused says it is getting it back, waits, and takes the same box; the janitor meanwhile ends nothing", async t => {
  const { account, deps, claim, kept, janitor } = await pausingBox(t);
  const said = [];
  const next = claim(5, { onComputerNote: (words) => void said.push(words) });
  await soon();
  assert.deepEqual(said, ["Getting your sandbox back…"]);
  const during = await janitor();
  assert.deepEqual([during.ended, during.failed], [[], []]);
  account.endPause(kept.id);
  await next;
  assert.equal(account.records.get(kept.id).status, "running");
  assert.equal(account.named("create").length, 1, "the same box: none made");
  assert.deepEqual([account.named("delete"), account.named("stop")], [[], []]);
  assert.equal(await readKept(deps.store.settings, "run-1"), undefined);
});

/** Both clocks moved on by `ms`: the provider's (this process's) and the store's. */
function clocks(t, one) {
  const real = Date.now;
  let on = 0;
  t.after(() => void (Date.now = real));
  Date.now = () => real() + on;
  return (ms) => { on += ms; one.clock.now += ms; };
}
const MINUTE = 60_000;
const waitsOf = (lines) => lines.filter((line) => line.includes("event=paused_computer_wait")).map((line) => [/event=(\w+)/.exec(line)[1], / then=(\w+)/.exec(line)?.[1]].filter(Boolean).join(" "));

for (const minutes of [6, 12, 29]) test(`a pause that ends ${minutes} minutes into the claim's wait gives the same box back, and the janitor ends nothing before`, async t => {
  const { account, one, deps, claim, kept, janitor } = await pausingBox(t);
  const on = clocks(t, one);
  const lines = [];
  const next = claim(5, { log: (line) => void lines.push(line) });
  await soon();
  const row = await deps.store.settings.get(keptKeyOf("run-1"));
  assert.deepEqual(row, { ...kept, taking: 5, until: T0 + 31 * MINUTE, taker: { until: kept.until, waiting: true } }, "held while the claim waits");
  on(minutes * MINUTE);
  await soon();
  const during = await janitor();
  assert.deepEqual([during.ended, during.failed], [[], []]);
  assert.deepEqual(await deps.store.settings.get(keptKeyOf("run-1")), row, "the row is as it was");
  const long = lines.filter((line) => line.includes("event=paused_computer_waiting"));
  assert.equal(long.length, 1, "past a minute the log says once that it still waits");
  assert.match(long[0], / last=pausing .*level=warn/);
  account.endPause(kept.id);
  assert.equal((await next).replaced, undefined);
  assert.equal(account.named("create").length, 1, "the same box: none made");
  assert.equal(account.records.get(kept.id).status, "running");
  assert.equal(account.fake.rootRuns.filter(({ verb }) => verb === "revoke").length, 0, "its hold on the folder never forced off");
  assert.deepEqual(waitsOf(lines), ["paused_computer_wait", "paused_computer_waiting", "paused_computer_waited same"]);
  assert.match(lines.find((line) => line.includes("paused_computer_waited")), / last=paused/, "what the wait's last read said");
  const seconds = Number(/ seconds=(\d+)/.exec(lines.find((line) => line.includes("paused_computer_waited")))[1]);
  assert.ok(seconds >= minutes * 60 && seconds < minutes * 60 + 30, `${seconds} s said`);
});

test("a pause that never ends: after 30 minutes the claim goes on on a new box, said on the log, and the janitor ends the old one once it can", async t => {
  const { account, one, claim, kept, janitor } = await pausingBox(t);
  const on = clocks(t, one);
  const lines = [];
  const ready = [];
  const next = claim(5, { log: (line) => void lines.push(line), onConnected: ({ replaced }) => void ready.push(replaced) });
  await soon();
  on(30 * MINUTE + 1_000);
  const told = { kind: "sandbox", folder: "archil", unsaved: true };
  assert.deepEqual((await next).replaced, told, "the agent is told its sandbox is new, and that the old one's newest changes may be missing");
  assert.deepEqual(ready, [told], "and so is the person");
  const forced = lines.filter((line) => line.includes("event=archil_forced_mount"));
  assert.equal(forced.length, 1);
  for (const field of ["run=run-1", "provider=archil", `pausing=${kept.name}`, "released=none", "held=yes", "mounted=yes"]) assert.ok(forced[0].includes(field), `${field}: ${forced[0]}`);
  assert.equal(account.named("create").length, 2);
  assert.deepEqual(waitsOf(lines).filter((said) => said !== "paused_computer_waiting"), ["paused_computer_wait", "paused_computer_waited new"]);
  assert.match(lines.find((line) => line.includes("paused_computer_waited")), / level=warn/);
  account.endPause(kept.id);
  assert.deepEqual((await janitor()).ended, [kept.name]);
});

test("a computer made at the run's first call, beside an older one the claim's first look didn't show: the ready line says what may be missing", async t => {
  const { account, deps, claim, kept } = await pausingBox(t);
  await deps.store.settings.remove(keptKeyOf("run-1"));
  // Listed only from the new one's start on, still being paused then.
  const old = account.records.get(kept.id);
  account.records.delete(kept.id);
  const lines = [];
  const ready = [];
  const box = await claim(5, { startNow: false, hadComputer: async () => false, log: (line) => void lines.push(line),
    onStarting: () => void account.records.set(kept.id, old), onConnected: ({ replaced }) => void ready.push(replaced) });
  assert.equal(box.replaced, undefined, "the claim saw none");
  await bookedIn({ call: "toolu_0", pause: async () => {} }, () => box.computer.lazy.make()).catch(() => undefined);
  assert.deepEqual(ready, [{ kind: "sandbox", folder: "archil", unsaved: true }]);
  assert.equal(lines.filter((line) => line.includes("event=archil_forced_mount") && line.includes(`pausing=${kept.name}`)).length, 1);
});

test("a stop during the wait for a pause ends it at once and puts the row's own end back", async t => {
  const { account, deps, claim, kept } = await pausingBox(t);
  const cut = new AbortController();
  const lines = [];
  const next = assert.rejects(claim(5, { signal: cut.signal, log: (line) => void lines.push(line) }));
  await soon();
  assert.equal((await deps.store.settings.get(keptKeyOf("run-1"))).until, T0 + 31 * MINUTE);
  const at = Date.now();
  cut.abort(new Error("the run was stopped"));
  await next;
  assert.ok(Date.now() - at < 5_000);
  assert.deepEqual(await deps.store.settings.get(keptKeyOf("run-1")), kept);
  assert.equal(account.named("create").length, 1);
  assert.deepEqual(waitsOf(lines), ["paused_computer_wait", "paused_computer_waited stopped"]);
});

test("a wait cut after the row's own end is over leaves the box to the run's next claim for a whole keep more, and that claim takes the same box; one with no next claim is the janitor's after it", async t => {
  const { account, one, deps, claim, kept, janitor } = await pausingBox(t);
  const told = [];
  for (const [epoch, minutes] of [[5, 26], [7, 55]]) {
    const cut = new AbortController();
    const next = assert.rejects(claim(epoch, { signal: cut.signal, onPauseWait: (waiting) => void told.push([epoch, waiting]) }));
    await soon();
    one.clock.now = T0 + minutes * MINUTE;
    assert.deepEqual((await janitor()).ended, [], "held while the claim waits");
    cut.abort(new Error("the runner stops"));
    await next;
    assert.deepEqual(await deps.store.settings.get(keptKeyOf("run-1")), { ...kept, until: T0 + minutes * MINUTE + KEEP_MS });
    assert.deepEqual((await janitor()).ended, [], "nobody ends it before the next claim");
    one.clock.now += 9 * MINUTE;
  }
  account.endPause(kept.id);
  assert.equal((await claim(9, { onPauseWait: (waiting) => void told.push([9, waiting]) })).replaced, undefined);
  assert.deepEqual(told, [[5, true], [5, false], [7, true], [7, false]], "told as each wait began and as it was over; a claim that waits for nothing tells nothing");
  assert.equal(account.named("create").length, 1, "the same box: none made");
  assert.deepEqual([account.named("delete"), account.named("stop")], [[], []]);

  const left = await pausingBox(t);
  const cut = new AbortController();
  const next = assert.rejects(left.claim(5, { signal: cut.signal }));
  await soon();
  left.one.clock.now = T0 + 26 * MINUTE;
  cut.abort(new Error("the runner stops"));
  await next;
  left.account.endPause(left.kept.id);
  left.one.clock.now += KEEP_MS + 1;
  assert.deepEqual((await left.janitor()).ended, [left.kept.name]);
});

test("the end of the wait for a pause is told before the box is sent anything", async t => {
  const { account, claim, kept } = await pausingBox(t);
  const seen = [];
  const next = claim(5, { onPauseWait: (waiting) => void seen.push([waiting, account.named("resume").length]) });
  await soon();
  account.endPause(kept.id);
  await next;
  assert.deepEqual(seen, [[true, 0], [false, 0]]);
  assert.equal(account.named("resume").length, 1);
});

test("a row whose claiming runner died while it waited is the janitor's again after 31 minutes: the box is not left standing", async t => {
  const { account, one, deps, kept, janitor } = await pausingBox(t);
  const { takeKept } = await import("../dist/workspace/computer-kept.js");
  assert.ok(await takeKept(deps.store.settings, "run-1", kept, 5, undefined, T0 + 31 * MINUTE));
  account.endPause(kept.id);
  one.clock.now += 30 * MINUTE;
  assert.deepEqual((await janitor()).ended, []);
  one.clock.now += MINUTE + 1;
  assert.deepEqual((await janitor()).ended, [kept.name]);
  assert.equal(account.records.get(kept.id).status, "deleted");
});

test("a kept box that is gone is replaced at once, with no wait", async t => {
  const { account, claim, kept } = await pausingBox(t);
  account.endPause(kept.id);
  account.records.get(kept.id).status = "deleted";
  const lines = [];
  const next = await claim(5, { log: (line) => void lines.push(line) });
  assert.deepEqual(next.replaced, { kind: "sandbox", folder: "archil" });
  assert.equal(account.named("create").length, 2);
  assert.deepEqual(waitsOf(lines), []);
});

test("a claim of a box still being paused past the wait spends none of the turn's tries: it goes on on a new box, and the janitor deletes the old one once it can", async t => {
  const { account, one, claim, kept, janitor } = await pausingBox(t, { parkedMs: 200 });
  const next = await claim(5);
  assert.deepEqual(next.replaced, { kind: "sandbox", folder: "archil", unsaved: true }, "the agent is told its sandbox is new");
  assert.equal(account.named("create").length, 2);
  assert.equal(account.records.get(kept.id).status, "pausing", "left as it is");
  assert.deepEqual(account.fake.rootRuns.filter(({ verb }) => verb === "revoke").length, 1, "the new box forces the old one's hold on the folder off");
  one.clock.now += KEEP_MS + 1;
  const during = await janitor();
  assert.deepEqual([during.ended, during.failed.length], [[], 1], "a delete Archil would refuse keeps the row for the next pass");
  account.endPause(kept.id);
  assert.deepEqual((await janitor()).ended, [kept.name]);
  assert.equal(account.records.get(kept.id).status, "deleted");
});

test("a wait for a pause cut by a shutdown or a stop leaves the box kept as it was, for the next claim", async t => {
  const { account, deps, claim, kept } = await pausingBox(t);
  const cut = new AbortController();
  const next = claim(5, { signal: cut.signal });
  await soon();
  cut.abort(new Error("the runner is closing"));
  await assert.rejects(next);
  assert.deepEqual(await deps.store.settings.get(keptKeyOf("run-1")), kept, "neither taken nor marked ending");
  assert.deepEqual(account.named("delete"), []);
  account.endPause(kept.id);
  await claim(7);
  assert.equal(account.named("create").length, 1);
  assert.equal(account.records.get(kept.id).status, "running");
});

test("a stop or a shutdown that comes after the box was resumed pauses it again and leaves it kept for the next claim", async t => {
  const { account, deps, claim, kept } = await pausingBox(t);
  account.endPause(kept.id);
  const cut = new AbortController();
  account.onResume = () => cut.abort(new Error("the runner is closing"));
  await assert.rejects(claim(5, { signal: cut.signal }));
  account.onResume = undefined;
  assert.equal(account.named("resume").length, 1);
  assert.equal(account.records.get(kept.id).status, "paused", "not left running with no claim");
  assert.deepEqual(await deps.store.settings.get(keptKeyOf("run-1")), kept);
  assert.deepEqual(account.named("delete"), []);
  await claim(7);
  assert.equal(account.named("create").length, 1);
  assert.equal(account.records.get(kept.id).status, "running");
});

test("a stop or a shutdown that comes while the box's resume is under way waits for it, then pauses the box again: never left running with no claim", async t => {
  const { account, deps, claim, kept } = await pausingBox(t);
  account.endPause(kept.id);
  const cut = new AbortController();
  const takes = Promise.withResolvers();
  account.slowResume = takes.promise;
  const next = assert.rejects(claim(5, { signal: cut.signal }));
  await soon();
  assert.equal(account.named("resume").length, 1);
  cut.abort(new Error("the runner is closing"));
  await soon();
  takes.resolve();
  await next;
  await soon();
  account.slowResume = undefined;
  assert.equal(account.records.get(kept.id).status, "paused");
  assert.deepEqual(await deps.store.settings.get(keptKeyOf("run-1")), kept);
  await claim(7);
  assert.equal(account.named("create").length, 1);
});

test("a claim that waits for the box and is itself replaced: the next claim takes its place and the same box, and the first one sends the box nothing", async t => {
  const { account, deps, claim, kept } = await pausingBox(t);
  const cut = new AbortController();
  const lost = assert.rejects(claim(5, { signal: cut.signal }), Fenced);
  await soon();
  const waiting = await deps.store.settings.get(keptKeyOf("run-1"));
  assert.deepEqual([waiting.taking, waiting.taker.waiting, waiting.taker.until], [5, true, kept.until]);
  const next = claim(7);
  await soon();
  assert.equal((await deps.store.settings.get(keptKeyOf("run-1"))).taking, 7);
  assert.equal(account.named("create").length, 1, "no second box");
  account.endPause(kept.id);
  await lost;
  assert.equal((await next).replaced, undefined);
  assert.deepEqual(account.calls.filter(([name, id]) => ["resume", "pause", "stop", "delete"].includes(name) && id === kept.id).map(([name]) => name).filter((name) => name !== "pause"), ["resume"], "woken once");
  assert.equal(account.records.get(kept.id).status, "running");
  assert.equal(await deps.store.settings.get(keptKeyOf("run-1")), undefined);
  assert.equal(account.named("create").length, 1);
});

test("a claim replaced while it waits, then stopped: its own end leaves the box and the row to the next claim", async t => {
  const { account, deps, claim, kept } = await pausingBox(t);
  const cut = new AbortController();
  const lost = assert.rejects(claim(5, { signal: cut.signal }));
  await soon();
  const next = claim(7);
  await soon();
  const pauses = account.named("pause").length;
  cut.abort(new Error("the claim was lost"));
  await lost;
  assert.equal((await deps.store.settings.get(keptKeyOf("run-1"))).taking, 7);
  assert.equal(account.named("pause").length, pauses, "not paused under the next claim");
  account.endPause(kept.id);
  assert.equal((await next).replaced, undefined);
  assert.equal(account.records.get(kept.id).status, "running");
  assert.equal(account.named("create").length, 1);
});

test("a claim that has begun to wake the box: a later claim takes it over once that claim's runner is gone, and leaves it to one that is only slow", async t => {
  for (const gone of [true, false]) {
    const { account, deps, claim, kept } = await pausingBox(t);
    const settings = deps.store.settings, key = keptKeyOf("run-1");
    const { takeKept } = await import("../dist/workspace/computer-kept.js");
    account.endPause(kept.id);
    // The older claim's row, as it reads from its wake-up on: its process then ended there, or is slow.
    assert.ok(await takeKept(settings, "run-1", kept, 5, undefined, T0 + 31 * MINUTE, RUNNER_A));
    const next = await claim(7, {}, { holder: RUNNER_B }, { live: async () => (gone ? [RUNNER_B] : [RUNNER_A, RUNNER_B]) });
    assert.equal(account.named("create").length, gone ? 1 : 2);
    assert.deepEqual(next.replaced, gone ? undefined : { kind: "sandbox", folder: "archil" });
    if (gone) assert.equal(await settings.get(key), undefined);
  }
});

test("a claim taken over while it wakes the box, then stopped: it sends the box nothing, and the next claim goes on in it", async t => {
  const { account, deps, claim, kept } = await pausingBox(t);
  account.endPause(kept.id);
  const cut = new AbortController();
  const takes = Promise.withResolvers();
  account.slowResume = takes.promise;
  const older = assert.rejects(claim(5, { signal: cut.signal }, { holder: RUNNER_A }));
  await soon();
  assert.equal(account.named("resume").length, 1, "its resume is under way");
  // Its runner reads gone: the next claim takes the row over.
  const next = claim(7, {}, { holder: RUNNER_B }, { live: async () => [RUNNER_B] });
  await soon();
  assert.equal((await deps.store.settings.get(keptKeyOf("run-1"))).taking, 7);
  const before = account.named("pause").length;
  cut.abort(new Error("the runner is closing"));
  await soon();
  takes.resolve();
  account.slowResume = undefined;
  await older;
  assert.equal((await next).replaced, undefined);
  await soon();
  assert.deepEqual([account.named("pause").length - before, account.named("stop").length, account.named("delete").length], [0, 0, 0]);
  assert.equal(account.records.get(kept.id).status, "running");
  assert.equal(account.named("create").length, 1);
});

test("two claims wait for one paused run box at the same time, each through its own provider on the server's ledger: the one still asked for it gets the same box, and nothing marks it ending", async t => {
  const { runLabels } = await import("@parcha/agentrun-computer");
  const { cleanupProviderOptions } = await import("../dist/workspace/computer-janitor.js");
  const { storeLedger } = await import("../dist/workspace/index.js");
  const { storeOn } = await import("./store-helpers.mjs");
  const { store } = await storeOn(t);
  const { deps, account } = await pausedArchilAccount(t, false, store, { requestMs: 300, pollMs: 10 });
  const value = result => (assert.equal(result.ok, true, result.error?.message), result.value);
  const provider = async () => {
    const chosen = await cleanupProviderOptions("archil", undefined, deps, () => {});
    return deps.computers.providers.archil(chosen.options, { ledger: storeLedger(store.computerLedger, "archil") });
  };
  const first = await provider();
  const ref = value(await first.create({ image: SPEC().image, network: "none", lifetimeMs: 3_600_000, labels: runLabels("run-1", 3, await serverIdOf(store), STARTED) }, { requestId: "first" }));
  account.holdPauses = true;
  value(await first.release(ref, "stop"));
  assert.equal(account.records.get(ref.id).status, "pausing");
  const entries = await store.computerLedger.list("archil");
  const waits = [];
  const attach = async (name, goesOn) => (await provider()).attach({ id: ref.id }, { onParking: () => waits.push(name), onWake: async () => goesOn });
  const older = attach("older", false);
  await soon();
  const newer = attach("newer", true);
  await soon();
  assert.deepEqual(waits, ["older", "newer"], "both are open at once: neither holds the other up");
  account.endPause(ref.id);
  assert.equal((await older).error?.code, "aborted");
  assert.equal(value(await newer).id, ref.id);
  assert.deepEqual(account.named("resume"), [["resume", ref.id]]);
  assert.equal(account.records.get(ref.id).status, "running");
  assert.deepEqual(await store.computerLedger.list("archil"), entries, "the ledger reads as before");
  assert.deepEqual([account.named("stop"), account.named("delete")], [[], []]);
});

test("an idle pause that outlasts its request counts as parked, and the next message's claim waits for it and takes the same box", async t => {
  const { account, deps, claim, kept, janitor } = await pausingBox(t, {}, "idle");
  const said = [];
  const next = claim(5, { onComputerNote: (words) => void said.push(words) });
  await soon();
  assert.deepEqual(said, ["Getting your sandbox back…"]);
  assert.deepEqual(account.named("delete"), []);
  assert.deepEqual((await janitor()).ended, []);
  account.endPause(kept.id);
  assert.equal((await next).replaced, undefined);
  assert.equal(account.named("create").length, 1);
  assert.equal(account.records.get(kept.id).status, "running");
  assert.equal(await deps.store.settings.get(keptKeyOf("run-1")), undefined);
});

// The provider also keeps an agent's unmounted sandbox across runs. Serve still rejects a
// persistent run mount, so exercise that separate contract at the provider boundary.
for (const placed of [false, true]) test(`a paused Archil agent box resumes, detaches on takeover and is swept in its ${placed ? "disk's stored AWS" : "single"} account`, async t => {
  const { ownerFilter, releaseOlder, runLabels } = await import("@parcha/agentrun-computer");
  const { agentDiskOf } = await import("../dist/archil-settings.js");
  const { cleanupProviderOptions } = await import("../dist/workspace/computer-janitor.js");
  const { storeLedger } = await import("../dist/workspace/index.js");
  const { storeOn } = await import("./store-helpers.mjs");
  // Each provider instance sees the same persisted ledger, including the janitor after restart.
  const { store } = await storeOn(t);
  const { deps, account, calls, defaults, key, region } = await pausedArchilAccount(t, placed, store);
  const { env, computers } = deps;
  const owner = { agent: "agent-1", server: await serverIdOf(store), idleTtlMs: 86_400_000 };
  const value = result => {
    assert.equal(result.ok, true, result.error?.message);
    return result.value;
  };
  const provider = async () => {
    const disk = await agentDiskOf(store, owner.agent, defaults.region, placed);
    const chosen = await cleanupProviderOptions("archil", placed ? disk.region : undefined, deps, () => {});
    assert.equal(chosen.ok, true);
    return computers.providers.archil(chosen.options, { ledger: storeLedger(store.computerLedger, "archil") });
  };
  const first = await provider();
  const ref = value(await first.create({ owner, image: SPEC().image, network: "none",
    labels: runLabels("run-1", 3, owner.server, STARTED) }, { requestId: "first" }));
  value(await first.release(ref, "detach"));
  assert.equal(account.records.get(ref.id).status, "paused");
  if (placed) env.AGENTRUN_ARCHIL_PLACEMENT = "agent=gcp-us-central1";
  const next = await provider();
  const back = value(await next.attach({ labels: ownerFilter(owner) }, { claim: { run: "run-2", epoch: 1 } }));
  assert.equal(back.id, ref.id);
  assert.deepEqual(account.named("resume"), [["resume", ref.id]]);
  const retired = value(await releaseOlder(next, "run-2", 2, { serverId: owner.server }));
  assert.deepEqual(retired.detached.map(box => box.id), [ref.id]);
  assert.equal(account.records.get(ref.id).status, "paused");
  assert.deepEqual(account.named("delete"), []);
  // The agent is gone. Only the configured account and the persisted ledger remain.
  await store.settings.remove(agentDiskKey(owner.agent));
  const swept = await sweepServerComputers(deps);
  assert.deepEqual(swept.map(row => [row.region, value(row.swept).deleted]), [[placed ? region : undefined, [ref.name]]]);
  assert.deepEqual(account.named("delete"), [["delete", ref.id]]);
  assert.deepEqual(calls, [[region, key], [region, key], [region, key]]);
});

async function regionalBox(t, log, before, close) {
  const { withArchilRegion } = await import("../dist/archil-settings.js");
  const region = "aws-us-east-1", key = "fake-regional-key";
  let disk;
  const defaults = { region: "gcp-us-central1", s3Url: "https://s3.default.example" };
  const control = archilControlFetch({ region, strict: true, disks: [{ id: DISK }] });
  const one = await server({ mode: 2, setting: { provider: "archil", kind: "sandbox" }, groups: ["exec", "files", "processes"], keys: { ARCHIL_API_KEY: DEFAULT_KEY } });
  const { store, sealKey } = one;
  await saveArchilSettings(store, defaults);
  const env = { ARCHIL_API_KEY_AWS_US_EAST_1: key };
  await store.settings.put(agentDiskKey("agent-1"), { diskId: DISK, region, scope: { kind: "agent", id: "agent-1" } });
  const claim = await archilClaim({ settings: defaults, keys: store.sealedKeys, sealKey, env, signal: new AbortController().signal,
    run: { agentId: "agent-1", store }, mount: { runId: "run-1", epoch: 3, ttlMs: MOUNT_TTL_MS },
    control: { fetch: control.fetch }, makeDisk: options => (disk = Object.assign(new FakeArchilDisk(), { id: options.disk })) });
  const opened = await openRunWorkspace({ mode: 2, agentId: "agent-1", runId: "run-1", archil: claim, redact: Object.assign(text => text, { heldValues: () => [] }) });
  t.after(async () => { await opened.end(); claim.release(); });
  const made = [];
  const providers = { archil: options => { made.push([options.region, options.apiKey]); return one.account.provider; } };
  await before?.(one);
  const computer = await one.claim(3, { providers, workspace: opened.workspace, startNow: true, ...(log ? { log } : {}), ...(close ? { close } : {}),
    settings: withArchilRegion({}, claim), ...archilMount(claim) });
  assert.deepEqual(made, [[region, key]]);
  const mount = one.account.computers.get("c1").mount;
  assert.equal(mount.region, region);
  assert.equal(mount.disk, DISK);
  assert.ok(!JSON.stringify(mount).includes(key), "the mount holds only the minted credential");
  return { one, store, sealKey, env, control, defaults, region, key, made, providers, computer, disk, claim, workspace: opened.workspace };
}

async function parkedRegionalBox(t) {
  const { computer, ...box } = await regionalBox(t);
  const { store, region, key } = box;
  assert.equal(await computer.park("approval"), true);
  const kept = await readKept(store.settings, "run-1");
  assert.deepEqual([kept.disk, kept.region], [DISK, region]);
  assert.ok(!JSON.stringify(kept).includes(key));
  return box;
}

test("a runner's shutdown keeps a computer that mounts the folder also where its modes and links could not be recorded: the next claim takes the same one back, or says it was replaced where it no longer answers, and a park for another reason keeps nothing", async t => {
  const { withArchilRegion } = await import("../dist/archil-settings.js");
  for (const [cause, kept, answers] of [["shutdown", true, true], ["shutdown", true, false], ["approval", false]]) {
    const lines = [];
    const { one, computer, disk, claim, workspace, providers } = await regionalBox(t, (line) => lines.push(line));
    const refused = [];
    disk.putObject = async (name) => { refused.push(name); throw new FakeDiskError(503, "ServiceUnavailable", "the disk is away"); };
    // A mode of its own, so there is something to record.
    one.account.computers.get("c1").plant?.file("/workspace/run.sh", "x", 0o755);
    if (kept) assert.equal(await computer.park(cause), true);
    else await assert.rejects(computer.park(cause), /modes and links were not recorded/);
    assert.ok(refused.length > 0, "the record was tried");
    assert.deepEqual(deletes(one.account), kept ? [] : ["c1"], cause);
    const said = lines.filter((line) => line.includes("event=mount_kept_unrecorded"));
    assert.equal(said.length, kept ? 1 : 0, cause);
    if (!kept) continue;
    assert.match(said[0], /event=mount_kept_unrecorded run=run-1 provider=archil level=warn code=[a-z_]+$/);
    delete disk.putObject;
    if (!answers) one.account.computers.delete("c1");
    const next = await one.claim(5, { providers, workspace, startNow: true, hadComputer: async () => true, settings: withArchilRegion({}, claim), ...archilMount(claim) });
    assert.deepEqual([creates(one.account), next.replaced], answers ? [["c1"], undefined] : [["c1", "c2"], { kind: "sandbox", folder: "archil" }]);
    await next.release();
  }
});

/** Hold the listing even after cancellation, so a late successful answer can test the write too. */
function holdListing(one) {
  const { client } = one.account.computer;
  const call = client.call.bind(client);
  const listing = Promise.withResolvers();
  const signals = [];
  client.call = (method, params, options) => {
    if (method !== "files.list") return call(method, params, options);
    signals.push(options?.signal);
    return listing.promise;
  };
  return { signals, answer: () => listing.resolve({ ok: true, value: { entries: [], truncated: false } }) };
}

for (const sooner of [false, true]) {
  test(`a shutdown cuts a mounted folder's listing at ${sooner ? "the earlier close cut" : "three seconds"} and keeps the computer`, async t => {
    const lines = [];
    const { one, computer, disk, store } = await regionalBox(t, line => lines.push(line));
    const { signals, answer } = holdListing(one);
    const writes = () => disk.calls.filter(call => call.op === "putObject" && call.key.endsWith("sync.json")).length;
    const before = writes();
    const cut = new AbortController();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let kept;
    const parking = computer.park("shutdown", undefined, cut.signal).then(value => { kept = value; });
    await turned(() => signals.length, "the listing started");
    assert.equal((await readKept(store.settings, "run-1"))?.id, "c1", "row first");
    t.mock.timers.tick(sooner ? 10 : 2_999);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(kept, undefined);
    assert.equal(signals[0]?.aborted, false);
    if (sooner) cut.abort();
    else t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(kept, true, "the park answered at the bound");
    await parking;
    assert.ok(signals.every(signal => signal.aborted));
    assert.equal((await readKept(store.settings, "run-1"))?.id, "c1");
    assert.deepEqual(deletes(one.account), []);
    assert.equal(lines.filter(line => /event=mount_kept_unrecorded .*code=timeout$/.test(line)).length, 1);
    answer();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(writes(), before, "no record even after a late answer");
  });
}

test("a question still waits for the mounted folder's listing past three seconds", async t => {
  const { one, computer } = await regionalBox(t);
  const { signals, answer } = holdListing(one);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let kept;
  const parking = computer.park("answer").then(value => { kept = value; });
  await turned(() => signals.length, "the listing started");
  t.mock.timers.tick(3_001);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(kept, undefined);
  assert.equal(signals[0].aborted, false);
  answer();
  await parking;
  assert.equal(kept, true);
});

test("a shutdown records a small mounted folder's modes and links", async t => {
  const { one, computer, disk } = await regionalBox(t);
  const { plant } = one.account.computer;
  plant.file("/workspace/run.sh", "x");
  chmodSync(plant.at("/workspace/run.sh"), 0o755);
  plant.link("/workspace/go", "run.sh");
  assert.equal(await computer.park("shutdown"), true);
  const record = [...disk.files].find(([key]) => key.endsWith("sync.json"));
  assert.deepEqual(JSON.parse(Buffer.from(record[1]).toString()), { modes: { "run.sh": 0o755 }, links: { go: "run.sh" } });
});

test("a shutdown stops waiting for a synced folder's delta at the earlier close cut", async t => {
  const one = await syncedServer();
  const computer = await one.claim(3);
  one.account.computer.plant.file("/workspace/new.txt", "new");
  let writing = false;
  one.disk.putObject = () => { writing = true; return new Promise(() => {}); };
  const cut = new AbortController();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let kept;
  const parking = computer.park("shutdown", undefined, cut.signal).then(value => { kept = value; });
  await turned(() => writing, "the delta reached the disk");
  t.mock.timers.tick(10);
  assert.equal(kept, undefined);
  cut.abort();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(kept, true, "the park answered at the cut");
  await parking;
  assert.equal((await readKept(one.store.settings, "run-1"))?.id, "c1");
  assert.deepEqual(await computer.finalSync.lostAtKeep(), { code: "timeout", late: true });
});

/** `account` as a vendor whose box runs real processes, whose pause freezes them, to the resume (attach), and whose
 *  connection drops what is still on its way once it is closed: a signal takes `lineMs` to arrive. */
async function freezing(t, account, lineMs = 100) {
  const { streamingSandbox } = await import("./fixtures/streaming-sandbox.mjs");
  const { provider, computer } = account;
  const box = streamingSandbox(scratch());
  t.after(() => box.release());
  for (const [method, answer] of Object.entries(box.computer.computer.overrides)) if (method.startsWith("process.")) computer.overrides[method] = answer;
  // As computerd's: the signal goes to the command's whole group.
  computer.overrides["process.signal"] = ({ id, signal }) => {
    const one = computer.overrides["process.list"]({}).processes.find((entry) => entry.id === id);
    if (one?.running) process.kill(-one.pid, `SIG${signal}`);
    return {};
  };
  const running = async () => (await computer.client.call("process.list", {})).value.processes.filter((one) => one.running);
  const all = async (signal) => { for (const { pid } of [...(await running()), ...execs]) process.kill(-pid, signal); };
  // A run of its own (exec.run), as computerd's client has it: a cancelled one is answered `aborted` at once, its whole group
  // is told to end once the cancel has arrived, and `late` is told once it has ended.
  const execs = new Set();
  const exec = ({ argv }, { signal, late } = {}) => new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { detached: true, stdio: "ignore" });
    execs.add(child);
    child.once("exit", (exitCode) => {
      execs.delete(child);
      const aborted = { ok: false, error: { code: "aborted", message: "exec.run was cancelled; the program and everything it started were ended" } };
      if (signal?.aborted) late?.(aborted);
      else resolve({ ok: true, value: { exitCode, stdout: "", stderr: "", timedOut: false, truncated: false } });
    });
    signal?.addEventListener("abort", () => {
      resolve({ ok: false, error: { code: "aborted", message: "exec.run was aborted" } });
      setTimeout(() => process.kill(-child.pid, "SIGTERM"), lineMs);
    }, { once: true });
  });
  t.after(() => { for (const { pid } of execs) process.kill(-pid, "SIGKILL"); });
  const { connect, attach, release, capabilities } = provider;
  provider.capabilities = () => ({ ...capabilities(), release: ["stop", "delete"], parks: "pause" });
  provider.connect = async (ref) => {
    const got = await connect(ref);
    if (!got.ok) return got;
    const { client, close } = got.value;
    let open = true;
    const call = async (method, ...rest) => {
      if (method === "process.signal") await new Promise((done) => setTimeout(done, lineMs));
      if (open && method === "exec.run" && !rest[0].argv?.[2]?.includes("/proc/1/stat")) return exec(...rest);
      return open ? client.call(method, ...rest) : { ok: false, error: { code: "gone", message: "the connection was closed" } };
    };
    return { ok: true, value: { ...got.value, client: { ...client, call }, close: async () => { open = false; await close(); } } };
  };
  provider.release = async (ref, how) => {
    if (how === "stop") await all("SIGSTOP");
    return release(ref, how);
  };
  provider.attach = async (ref, context) => {
    await all("SIGCONT");
    return attach(ref, context);
  };
  return { running, execs };
}

test("a command cut by its runner's stop has ended before its Archil sandbox is paused: once the next claim resumes it, nothing of the command runs on", async t => {
  const { withArchilRegion } = await import("../dist/archil-settings.js");
  const { runHands } = await import("../dist/workspace/run-tools.js");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  let box, closing = false;
  const { one, computer, claim, workspace, providers } = await regionalBox(t, undefined, async ({ account }) => { box = await freezing(t, account); }, { closing: () => closing });
  const hands = await runHands(workspace, computer.computer, { mode: 2, noExec: undefined, context: BACKGROUND_CONTEXT });
  const stop = new AbortController();
  const cut = hands.workspace.exec(["/bin/sh", "-c", "sleep 2; echo again > ran-on.txt"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 60_000, signal: stop.signal }).then(() => "ended", (error) => error);
  for (const until = Date.now() + 5_000; (await box.running()).length === 0 && Date.now() < until;) await new Promise((done) => setTimeout(done, 20));
  assert.equal((await box.running()).length, 1, "the command runs");
  // The stop's bound is over: the loop is left behind and the computer parked at once, the command's own cut still on its way.
  closing = true;
  stop.abort(new Error("the runner is closing"));
  assert.equal(await computer.park("shutdown"), true);
  const next = await one.claim(5, { providers, workspace, startNow: true, hadComputer: async () => true, settings: withArchilRegion({}, claim), ...archilMount(claim) });
  assert.deepEqual([creates(one.account), next.replaced], [["c1"], undefined], "the same sandbox");
  assert.deepEqual((await box.running()).map(({ argv }) => argv.at(-1)), [], "the cut command does not run on in it");
  await cut;
  await next.release();
});

test("a run of the computer's own (exec.run) cut by its runner's stop has ended by the time the release goes on, and nothing of it runs in the paused and resumed sandbox", async t => {
  const { withArchilRegion } = await import("../dist/archil-settings.js");
  let box, closing = false;
  const { one, computer, claim, workspace, providers } = await regionalBox(t, undefined, async ({ account }) => { box = await freezing(t, account); }, { closing: () => closing });
  const [stop, late] = [new AbortController(), join(scratch(), "late.txt")];
  const cut = computer.computer.computer.client.call("exec.run", { argv: ["/bin/sh", "-c", `sleep 1; echo late > ${late}`], timeoutMs: 60_000 }, { signal: stop.signal });
  assert.equal(box.execs.size, 1, "it runs");
  closing = true;
  stop.abort(new Error("the runner is closing"));
  const ended = await computer.endCommands();
  assert.equal(box.execs.size, 0, "it has ended before the last save");
  assert.deepEqual(ended.map((one) => one.ended), ["stopped"]);
  assert.equal(await computer.park("shutdown"), true);
  const next = await one.claim(5, { providers, workspace, startNow: true, hadComputer: async () => true, settings: withArchilRegion({}, claim), ...archilMount(claim) });
  assert.deepEqual([creates(one.account), next.replaced], [["c1"], undefined], "the same sandbox");
  await new Promise((done) => setTimeout(done, 1_300));
  assert.equal(existsSync(late), false, "what it would have written is never written");
  assert.equal((await cut).error.code, "aborted");
  await next.release();
});

test("a claim that loses the run before changing regions leaves the parked box and its mount for the new claim", async t => {
  const { withArchilRegion } = await import("../dist/archil-settings.js");
  const { one, store, env, control, providers } = await parkedRegionalBox(t);
  const parked = await readKept(store.settings, "run-1");
  const next = vendor(scratch(), ["exec", "files", "processes"]);
  const resuming = one.claim(5, { noFolder: true, startNow: true,
    settings: withArchilRegion({}, { region: "aws-us-west-2" }), keyOf: async () => "fake-west",
    archilCleanup: () => ({ env, mountControl: { fetch: control.fetch } }),
    providers: { archil: options => options.region === "aws-us-west-2" ? next.provider : providers.archil(options) } });
  store.runs.take("run-1", 6);
  await assert.rejects(resuming, Fenced);
  assert.deepEqual(deletes(one.account), []);
  assert.deepEqual(await readKept(store.settings, "run-1"), parked);
  assert.ok(control.users.size > 0);
  assert.equal(next.computers.size, 0);
});

test("a new disk region on reclaim ends the parked box and removes its mount in the old region", async t => {
  const { withArchilRegion } = await import("../dist/archil-settings.js");
  const { workspaceDiskKey } = await import("../dist/workspace/workspace-disk.js");
  const { one, store, sealKey, env, control, defaults, region, key, made, providers } = await parkedRegionalBox(t);
  const west = "aws-us-west-2", id = "dsk-0000000000000002", next = vendor(scratch(), ["exec", "files", "processes"]);
  const fresh = archilControlFetch({ region: west, strict: true, disks: [{ id }] });
  // A workspace disk became ready while the pane was parked on the agent's disk.
  await store.settings.put(workspaceDiskKey(null), { diskId: id, region: west, scope: { kind: "workspace", id: null } });
  store.agents.workspace = async () => null;
  const claim = await archilClaim({ settings: defaults, keys: store.sealedKeys, sealKey, env: { ...env, ARCHIL_API_KEY_AWS_US_WEST_2: "fake-west" },
    signal: new AbortController().signal, run: { agentId: "agent-1", store, launch: { kind: "workspace", diskId: id, region: west } },
    mount: { runId: "run-1", epoch: 5, ttlMs: MOUNT_TTL_MS },
    control: { fetch: fresh.fetch }, makeDisk: () => Object.assign(new FakeArchilDisk(), { id }) });
  const opened = await openRunWorkspace({ mode: 2, agentId: "agent-1", runId: "run-1", archil: claim, redact: Object.assign(text => text, { heldValues: () => [] }) });
  t.after(async () => { await opened.end(); claim.release(); });
  const resumed = await one.claim(5, { startNow: true, workspace: opened.workspace, settings: withArchilRegion({}, claim),
    ...archilMount(claim), archilCleanup: () => ({ env, mountControl: { fetch: control.fetch } }),
    providers: { archil: options => options.region === west ? next.provider : providers.archil(options) } });
  assert.deepEqual(deletes(one.account), ["c1"]);
  assert.deepEqual(made, [[region, key], [region, key]]);
  assert.equal(control.users.size, 0, "the old disk's mount is revoked");
  assert.equal(next.computers.get("c1").mount.disk, id);
  assert.equal(fresh.users.size, 1, "the new mount survives");
  assert.deepEqual(one.mounts.steps, [], "the new claim never takes on the old mount");
  await resumed.release();
  await claim.revoke();
});

test("a regional Archil box and its mount are made and ended in the same account even after its disk row is gone", async t => {
  const { withArchilRegion } = await import("../dist/archil-settings.js");
  const { one, store, sealKey, env, control, region, key, made, providers } = await parkedRegionalBox(t);
  const next = vendor(scratch(), ["exec", "files", "processes"]);
  const logged = [];
  const resumed = await one.claim(5, { noFolder: true, startNow: true, log: line => logged.push(line),
    settings: withArchilRegion({}, { region: "aws-us-west-2" }), keyOf: async () => "fake-west",
    archilCleanup: () => ({ env: {}, mountControl: { fetch: control.fetch } }),
    providers: { archil: options => options.region === "aws-us-west-2" ? next.provider : providers.archil(options) } });
  assert.equal(resumed.made, "sandbox", "a missing old key cannot block a fresh box");
  assert.equal((await readKept(store.settings, "run-1")).ending, true);
  assert.match(logged.join("\n"), /ARCHIL_API_KEY_AWS_US_EAST_1/);
  assert.deepEqual(deletes(one.account), []);
  await resumed.release();
  await store.settings.remove(agentDiskKey("agent-1"));
  store.runs.set("run-1", "stopped");
  const sweep = (env) => sweepKeptComputers({ store, computers: { kinds: KINDS, providers, keyOf: async () => "fake-default" },
    env, sealKey, leftStart: {}, mountControl: { fetch: control.fetch } });
  assert.equal((await sweep({})).failed.length, 1);
  assert.equal(made.length, 1, "a missing regional key never falls back to the default");
  assert.equal((await readKept(store.settings, "run-1")).region, region);
  assert.ok(control.users.size > 0, "the mount is still due");
  const swept = await sweep(env);
  assert.deepEqual(swept.failed, []);
  assert.deepEqual(swept.ended, ["c1"]);
  assert.deepEqual(made, [[region, key], [region, key]]);
  assert.equal(control.users.size, 0);
  assert.deepEqual([...new Set(control.requests.map(r => r.authorization))], [`Bearer ${key}`]);
});

for (const old of ["available", "missing key", "not listed", "retry", "same region"]) {
  test(`run end sweeps the current disk account and the parked account independently (old account: ${old})`, async t => {
    const { runLabels } = await import("@parcha/agentrun-computer");
    const { keepPaneDisk } = await import("../dist/archil-settings.js");
    const { endingKept } = await import("../dist/workspace/computer-kept.js");
    const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");
    const { one, store, sealKey, region, key, control } = await parkedRegionalBox(t);
    const current = old === "same region" ? region : "aws-us-west-2";
    const next = current === region ? one.account : vendor(scratch(), ["exec", "files", "processes"]);
    const claim = { runId: "run-1", epoch: 5, startedAt: STARTED };
    store.runs.take(claim.runId, claim.epoch);
    await keepPaneDisk(store.settings, claim, { diskId: "dsk-0000000000000002", region: current, scope: { kind: "workspace", id: null } });
    await endingKept(store.settings, claim.runId, claim.epoch, STARTED);
    // The new runner made its box and died before parking it. In different accounts both boxes are c1.
    const fresh = await next.provider.create({ labels: runLabels(claim.runId, claim.epoch, one.whose.server, STARTED) });
    store.runs.end(claim.runId);
    const run = await store.runs.get(claim.runId);
    store.runs.get = async () => ({ ...run, revisionId: "rev", state: "stopped" });
    store.agents.revision = async () => ({ body: { computer: { kind: "sandbox", provider: "archil" } } });
    store.runs.launch = async () => ({ body: { input: {}, title: "Test", place: { mode: "runner" }, pane: "codex",
      archil_disk: { disk_id: DISK, kind: "agent", region } } });
    if (old === "not listed") one.account.provider.list = async () => ({ ok: true, value: [] });
    if (old === "retry") {
      const list = one.account.provider.list;
      one.account.provider.list = async () => {
        one.account.provider.list = list;
        return { ok: false, error: { code: "unreachable", message: "try later" } };
      };
    }
    const made = [], logged = [];
    const providers = { archil: options => {
      made.push([options.region, options.apiKey]);
      return options.region === region ? one.account.provider : next.provider;
    } };
    const env = { ARCHIL_API_KEY_AWS_US_WEST_2: "fake-west", ...(old === "missing key" ? {} : { ARCHIL_API_KEY_AWS_US_EAST_1: key }) };
    await runEndComputers({ store, computers: { kinds: KINDS, providers, keyOf: async () => "fake-default" },
      env, sealKey, mountControl: { fetch: control.fetch }, log: line => logged.push(line), timeoutMs: 1_000, retryMs: 5 })(claim);
    assert.ok(!next.computers.has(fresh.value.id), "the current box is deleted even when the previous account is unavailable");
    const expected = old === "missing key" ? [] : [[region, key]];
    if (old === "retry") expected.push([region, key]);
    if (current !== region) expected.push([current, "fake-west"]);
    assert.deepEqual(made.sort(), expected);
    if (old === "missing key" || old === "not listed") {
      if (old === "missing key") assert.match(logged.join("\n"), /ARCHIL_API_KEY_AWS_US_EAST_1/);
      assert.ok(one.account.computers.has("c1"));
      assert.equal((await readKept(store.settings, claim.runId)).ending, true);
      assert.ok(control.users.size > 0, "a matching id in the new account cannot finish the old mount");
    } else {
      assert.ok(!one.account.computers.has("c1"));
      assert.equal(await readKept(store.settings, claim.runId), undefined);
      assert.equal(control.users.size, 0);
    }
  });
}

test("a run end finds the box account from its kept computer, launch or first claim when only that account is available", async () => {
  const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");
  for (const source of ["kept", "launch", "first claim"]) {
    const one = await server(), { store } = one;
    const region = "aws-us-east-1", archil = { disk_id: DISK, kind: "launch", region };
    const run = await store.runs.get("run-1");
    store.runs.get = async () => ({ ...run, epoch: 4, state: "stopped", revisionId: "rev" });
    store.agents.revision = async () => ({ body: { computer: { kind: "sandbox", provider: "archil" } } });
    store.runs.launch = async () => ({ body: { input: {}, title: "Test", place: { mode: "runner" },
      ...(source === "first claim" ? {} : { archil_disk: source === "launch" ? archil : { ...archil, region: "aws-us-west-2" } }) } });
    if (source === "kept") await store.settings.put(keptKeyOf("run-1"), { provider: "archil", kind: "sandbox", id: "c1", name: "c1", epoch: 3, until: T0 + KEEP_MS, started: STARTED, region });
    await store.settings.put("archil.run.run-1", { diskId: DISK, region: source === "first claim" ? region : "aws-us-west-2" });
    const made = [], logged = [];
    const providers = { archil: options => { made.push([options.region, options.apiKey]); return one.account.provider; } };
    const env = { AGENTRUN_ARCHIL_REGION: "gcp-us-central1", ARCHIL_API_KEY_AWS_US_EAST_1: "fake-end-key" };
    const end = (env, timeoutMs) => runEndComputers({ store, computers: { kinds: KINDS, providers, keyOf: async () => "fake-default" },
      env, sealKey: one.sealKey, log: line => logged.push(line), timeoutMs, retryMs: 5 })({ runId: "run-1", epoch: 3, startedAt: STARTED });
    if (source === "launch") {
      const defaults = { AGENTRUN_ARCHIL_REGION: env.AGENTRUN_ARCHIL_REGION };
      // Without regional accounts, the default has no exec, even with a region on the launch.
      await end(defaults, 100);
      assert.deepEqual(made, []);
      assert.match(logged.join("\n"), /archilRegion/);
      assert.doesNotMatch(logged.join("\n"), /ARCHIL_API_KEY_AWS_US_EAST_1/);
      logged.length = 0;
      // With placement enabled the launch's account is still required after a rule change.
      await end({ ...defaults, AGENTRUN_ARCHIL_PLACEMENT: "agent=aws-us-west-2" }, 100);
      assert.deepEqual(made, [], "the default is not a substitute for the missing account");
      assert.match(logged.join("\n"), /ARCHIL_API_KEY_AWS_US_EAST_1/);
      assert.doesNotMatch(logged.join("\n"), /asked until its bound|fake-default/);
    }
    await end(env, 500);
    assert.deepEqual(made, [[region, "fake-end-key"]], `${source} ${logged.join("\n")}`);
    if (source === "kept") assert.match(logged.join("\n"), /ARCHIL_API_KEY_AWS_US_WEST_2/);
    assert.ok(one.account.calls.some(([action]) => action === "list"));
  }
});

for (const taking of [false, true]) {
  test(`the Archil sweep matches a legacy stand-alone park in the previous region by claim (${taking ? "being reclaimed" : "idle"})`, async () => {
    const { runLabels } = await import("@parcha/agentrun-computer");
    const { store, account: old, whose, sealKey } = await server();
    const current = vendor(scratch(), ["exec", "files", "processes"]);
    store.runs.set("run-1", "stopped");
    const { value: box } = await old.provider.create({ labels: runLabels("run-1", 3, whose.server, STARTED) });
    const { value: fresh } = await current.provider.create({ labels: runLabels("run-1", 5, whose.server, STARTED) });
    assert.equal(box.id, fresh.id);
    const key = keptKeyOf("run-1");
    const legacy = { provider: "archil", kind: "sandbox", ...box, epoch: 3, until: T0 + KEEP_MS, started: STARTED, ...(taking ? { taking: 5 } : {}) };
    await store.settings.put(key, legacy);
    const marked = [];
    const providers = { archil: ({ region }) => {
      const { provider } = region === "aws-us-east-1" ? old : current;
      return { ...provider, release: async (...args) => {
        const row = await readKept(store.settings, "run-1");
        if (row.ending) marked.push(region);
        return provider.release(...args);
      } };
    } };
    const env = { AGENTRUN_COMPUTER_ARCHIL_REGION: "aws-us-west-2", ARCHIL_API_KEY_AWS_US_EAST_1: "fake-east" };
    await sweepServerComputers({ store, computers: { kinds: KINDS, providers, keyOf: async () => "fake-west" }, env, sealKey });
    assert.deepEqual(marked, taking ? [] : ["aws-us-east-1"]);
    assert.deepEqual(deletes(old), taking ? [] : [box.id]);
    assert.deepEqual(deletes(current), [fresh.id]);
    assert.deepEqual(await store.settings.get(key), taking ? legacy : { ...legacy, ended: true });
  });
}

test("the Archil sweep leaves a replacement keep in another region even when the box id is the same", async () => {
  const { store, account, whose, sealKey } = await server();
  store.runs.set("run-1", "stopped");
  const { value: box } = await account.provider.create({ labels: {
    "agentrun.run": "run-1", "agentrun.epoch": "3", "agentrun.run.server": whose.server, "agentrun.run.start": String(whose.startedAt),
  } });
  const key = keptKeyOf("run-1");
  const old = { provider: "archil", kind: "sandbox", ...box, epoch: 3, until: T0 + KEEP_MS, started: STARTED, region: "aws-us-east-1" };
  const replacement = { ...old, epoch: 4, region: "aws-us-west-2" };
  await store.settings.put(key, old);
  const replace = store.settings.replaceIf;
  let moved = false;
  store.settings.replaceIf = async (name, ...args) => {
    if (name === key && !moved) {
      moved = true;
      await store.settings.put(key, replacement);
    }
    return replace(name, ...args);
  };
  const env = { AGENTRUN_ARCHIL_REGION: "gcp-us-central1", ARCHIL_API_KEY_AWS_US_EAST_1: "fake-east-key" };
  const sweep = () => sweepServerComputers({ store, computers: { kinds: KINDS, providers: { archil: () => account.provider } }, env, sealKey });
  await sweep();
  assert.ok(moved, "the park changed during the mark");
  assert.deepEqual(await store.settings.get(key), replacement);
  await sweep();
  assert.deepEqual(deletes(account), [box.id], "the next pass can still delete the original box");
  assert.deepEqual(await store.settings.get(key), replacement, "the other region keeps its own box");
});

test("the provider sweep reaches each configured Archil box account once, including a region removed from placement", async () => {
  const { store, sealKey } = await server();
  const providers = {}, made = [];
  const computers = { kinds: KINDS, keyOf: async () => "fake-default", providers: { archil: options => {
    if (options.apiKey === "fake-broken") throw new Error("regional account refused");
    made.push([options.region, options.apiKey]);
    const account = vendor(scratch(), ["exec", "files", "processes"]);
    providers[options.region] = account;
    return account.provider;
  } } };
  const env = { AGENTRUN_ARCHIL_REGION: "gcp-us-central1", ARCHIL_API_KEY_AWS_US_EAST_1: "fake-east-key", ARCHIL_API_KEY_AWS_US_WEST_2: "fake-west-key" };
  const result = await sweepServerComputers({ store, computers, env, sealKey });
  assert.deepEqual(made.sort(), [["aws-us-east-1", "fake-east-key"], ["aws-us-west-2", "fake-west-key"]]);
  assert.ok(result.every(entry => entry.swept.ok));
  assert.deepEqual(result.map(entry => entry.region).sort(), ["aws-us-east-1", "aws-us-west-2"]);
  for (const account of Object.values(providers)) assert.equal(account.calls.filter(([action]) => action === "list").length, 1);
  // Even a broken regional key must leave the next account's cleanup running.
  made.length = 0;
  const retry = await sweepServerComputers({ store, computers, env: { ...env, ARCHIL_API_KEY_AWS_US_EAST_1: "fake-broken" }, sealKey });
  assert.deepEqual(retry.map(({ region, swept }) => [region, swept.ok]).sort(), [["aws-us-east-1", false], ["aws-us-west-2", true]]);
  assert.deepEqual(made, [["aws-us-west-2", "fake-west-key"]]);
  assert.doesNotMatch(JSON.stringify(retry), /fake-broken|fake-west-key|fake-default/);
});

test("Mode 2, a run stopped while parked, its parking runner gone: the janitor's pass deletes the kept desktop and removes the run's mount credentials up to the parking claim's epoch at Archil, by name, with the server's key", async () => {
  const archil = mountUsers();
  const one = await server({ mode: 2, archil });
  await (await one.claim(3)).park();
  assert.equal((await readKept(one.store.settings, "run-1"))?.folder, "archil", "its row says the desktop holds the run's folder on Archil");
  // The stop's claim ends the run with no loop and never takes the row (computer-kept.ts); the runner that parked it is gone.
  one.store.runs.set("run-1", "stopped");
  const logged = await one.pass();
  assert.deepEqual(logged.filter((line) => line.includes("could not")), [], logged.join("\n"));
  assert.deepEqual(deletes(one.account), ["c1"]);
  assert.equal(await readKept(one.store.settings, "run-1"), undefined, "its row removed");
  assert.deepEqual(nicknames(archil), ["agentrun:run-1:6", "agentrun:run-2:3"], "the parking claim's credential and an earlier one's removed now, not left for their 24-hour ttl; a later claim's and another run's stand");
  assert.ok(archil.requests.every((request) => request.authorization === "Bearer fake-test-key"), "with the server's saved Archil key");
});

test("Mode 2, a resume whose computer setting is none leaves the park's kept desktop to its time; the janitor that ends it then removes the parking claim's mount credential", async () => {
  const archil = mountUsers();
  const one = await server({ mode: 2, archil });
  await (await one.claim(3)).park();
  const resumed = await one.claim(5, { hadComputer: async () => true }, { computer: { kind: "none" } });
  assert.equal(resumed.computer, undefined);
  assert.deepEqual(one.mounts.steps, [], "the resume took nothing on");
  assert.equal((await readKept(one.store.settings, "run-1"))?.ended, undefined, "its row is left to its time");
  one.clock.now = T0 + KEEP_MS;
  const swept = await one.janitor();
  assert.deepEqual([swept.ended, swept.failed], [["c1"], []]);
  assert.equal((await readKept(one.store.settings, "run-1"))?.ended, true);
  assert.deepEqual(nicknames(archil), ["agentrun:run-1:6", "agentrun:run-2:3"], "the parking claim's credential removed with its desktop");
});

test("Mode 2, a claim that began a kept desktop's end and died before its delete: the janitor's next pass deletes it and removes the parking claim's mount credential", async () => {
  const archil = mountUsers();
  const one = await server({ mode: 2, archil });
  await (await one.claim(3)).park();
  const row = await readKept(one.store.settings, "run-1");
  await assert.rejects(endKept(one.store.settings, "run-1", row, async () => { throw new Error("the runner died"); }));
  const swept = await one.janitor();
  assert.deepEqual([swept.ended, swept.failed], [["c1"], []]);
  assert.deepEqual(nicknames(archil), ["agentrun:run-1:6", "agentrun:run-2:3"]);
});

for (const [how, release, said] of [
  ["fails", async () => ({ ok: false, error: { code: "vendor", message: "the vendor is down" } }), /the vendor is down/],
  ["never answers", () => new Promise(() => {}), /did not answer within 0\.05 s/],
])
  test(`Mode 2, a kept desktop past its time whose delete ${how}: its mount credential is removed all the same, and the row is left ending until a pass deletes it`, async () => {
    const archil = mountUsers();
    const one = await server({ mode: 2, archil });
    await (await one.claim(3)).park();
    const real = one.account.provider.release;
    one.clock.now = T0 + KEEP_MS - 1;
    one.account.provider.release = release;
    await one.janitor({ deleteMs: 50 });
    assert.ok(nicknames(archil).includes("agentrun:run-1:3"), "within its time the run may still wake: its credential stands");
    one.clock.now = T0 + KEEP_MS;
    const first = await one.janitor({ deleteMs: 50 });
    assert.deepEqual(first.ended, []);
    assert.match(first.failed.join("\n"), said);
    assert.deepEqual(nicknames(archil), ["agentrun:run-1:6", "agentrun:run-2:3"], "the credential removed, the machine still there");
    assert.equal((await readKept(one.store.settings, "run-1"))?.ending, true, "left ending: no resume takes it");
    one.account.provider.release = real;
    assert.deepEqual((await one.janitor()).ended, ["c1"]);
    assert.equal((await readKept(one.store.settings, "run-1"))?.ended, true);
  });

test("Mode 2, the parking runner's own timer whose delete fails removes the mount credential all the same, and leaves the row ending", async (t) => {
  const one = await server({ mode: 2 });
  const logged = [];
  const first = await one.claim(3, { log: (line) => void logged.push(line) });
  one.account.provider.release = async () => ({ ok: false, error: { code: "vendor", message: "the vendor is down" } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    assert.equal(await first.park("approval"), true, "kept");
    assert.equal(one.mounts.revoked, 0, "kept with its credential");
    t.mock.timers.tick(KEEP_MS);
  } finally {
    t.mock.timers.reset();
  }
  for (let turn = 0; turn < 10; turn += 1) await new Promise((done) => setImmediate(done));
  assert.equal(one.mounts.revoked, 1);
  assert.equal((await readKept(one.store.settings, "run-1"))?.ending, true);
  assert.equal(logged.filter((line) => line.includes("the vendor is down")).length, 1, logged.join("\n"));
});

for (const check of ["off", "lagging", "still listed"]) test(`mount removal read-back: ${check}`, async t => {
  let reads = 0;
  const archil = archilControlFetch({
    existing: [{ type: "token", identifier: "tok-3", nickname: "agentrun:run-1:3", disk: DISK }],
    answer: ({ method }) => {
      if (method === "DELETE") return { status: 200, body: {} };
      if (method === "GET") reads++;
    },
  });
  const one = await server({ mode: 2, archil });
  await (await one.claim(3)).park();
  one.store.runs.set("run-1", "stopped");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pass = one.janitor({ keepsUnsaved: check !== "off" });
  await new Promise(resolve => setImmediate(resolve));
  const before = reads;
  if (check === "lagging") archil.users.delete("tok-3");
  t.mock.timers.tick(3000);
  const { failed } = await pass;
  assert.deepEqual([before, reads], check === "off" ? [1, 1] : [2, 3]);
  if (check === "still listed") {
    assert.match(failed[0], /still lists/);
    assert.equal((await readKept(one.store.settings, "run-1")).ending, true);
  } else assert.deepEqual(failed, []);
});

test("Mode 2, the janitor's pass whose mount remove Archil refuses: the kept desktop is deleted, the row left ending and said, and the next pass removes it", async () => {
  let refuse = true;
  const archil = archilControlFetch({
    existing: [{ type: "token", identifier: "tok-3", nickname: "agentrun:run-1:3", disk: DISK }],
    answer: ({ method }) => (refuse && method === "DELETE" ? { status: 500, body: { error: "Archil is down" } } : undefined),
  });
  const one = await server({ mode: 2, archil });
  await (await one.claim(3)).park();
  one.store.runs.set("run-1", "stopped");
  const first = await one.janitor();
  assert.deepEqual(first.ended, []);
  assert.equal(first.failed.length, 1);
  assert.match(first.failed[0], /Archil is down/);
  assert.equal((await readKept(one.store.settings, "run-1"))?.ending, true, "left ending for the next pass");
  assert.deepEqual(nicknames(archil), ["agentrun:run-1:3"]);
  refuse = false;
  const second = await one.janitor();
  assert.deepEqual([second.ended, second.failed], [["c1"], []]);
  assert.equal(await readKept(one.store.settings, "run-1"), undefined, "its row removed");
  assert.deepEqual(nicknames(archil), []);
});

test("Mode 2, a stopped run's kept desktop whose mount remove Archil refuses for good: the row stays ending until the credential's ttl is past its keep, then the janitor's next pass ends it and removes the row with no call to Archil", async () => {
  const archil = archilControlFetch({
    existing: [{ type: "token", identifier: "tok-3", nickname: "agentrun:run-1:3", disk: DISK }],
    answer: ({ method }) => (method === "DELETE" ? { status: 403, body: { error: "not allowed" } } : undefined),
  });
  const one = await server({ mode: 2, archil });
  await (await one.claim(3)).park();
  const { until } = await readKept(one.store.settings, "run-1");
  one.store.runs.set("run-1", "stopped");
  const first = await one.janitor();
  assert.deepEqual(first.ended, []);
  assert.match(first.failed.join("\n"), /not allowed/);
  one.clock.now = until + MOUNT_TTL_MS - 1;
  const before = await one.janitor();
  assert.deepEqual(before.ended, [], "a credential minted before the park may still be live: its remove is still asked");
  assert.match(before.failed.join("\n"), /not allowed/);
  assert.equal((await readKept(one.store.settings, "run-1"))?.ending, true, "left ending");
  one.clock.now = until + MOUNT_TTL_MS;
  const asked = archil.requests.length;
  const past = await one.janitor();
  assert.deepEqual([past.ended, past.failed], [["c1"], []]);
  assert.deepEqual(archil.requests.slice(asked), [], "no remove asked: the credential has ended at its ttl");
  assert.equal(await readKept(one.store.settings, "run-1"), undefined, "its row removed");
});

test("Mode 2, the give-up of a kept desktop's credential remove is judged on the store's clock, the one its `until` was stamped on, never the janitor process's own", async () => {
  const refusing = () => archilControlFetch({
    existing: [{ type: "token", identifier: "tok-3", nickname: "agentrun:run-1:3", disk: DISK }],
    answer: ({ method }) => (method === "DELETE" ? { status: 403, body: { error: "not allowed" } } : undefined),
  });
  // The store's clock past the keep plus the credential's ttl, the process's an hour behind the park: given up, no call.
  const behind = refusing();
  const late = await server({ mode: 2, archil: behind });
  await (await late.claim(3)).park();
  const { until } = await readKept(late.store.settings, "run-1");
  late.store.runs.set("run-1", "stopped");
  late.clock.now = until + MOUNT_TTL_MS;
  const past = await late.janitor({ now: () => T0 - 3_600_000 });
  assert.deepEqual([past.ended, past.failed], [["c1"], []]);
  assert.deepEqual(behind.requests, [], "no remove asked: on the store's clock the credential has ended at its ttl");
  // The store's clock just short of it, the process's an hour past it: the remove is still asked.
  const ahead = refusing();
  const early = await server({ mode: 2, archil: ahead });
  await (await early.claim(3)).park();
  early.store.runs.set("run-1", "stopped");
  early.clock.now = until + MOUNT_TTL_MS - 1;
  const short = await early.janitor({ now: () => until + MOUNT_TTL_MS + 3_600_000 });
  assert.deepEqual(short.ended, []);
  assert.match(short.failed.join("\n"), /not allowed/, "on the store's clock the credential may still be live: its remove is asked");
  assert.equal((await readKept(early.store.settings, "run-1"))?.ending, true, "left ending");
});

test("Mode 2, a kept desktop's row left ending with this server's Archil settings gone: the janitor says why until the credential's ttl is past its keep, then ends the row with no call to Archil", async () => {
  const archil = mountUsers();
  const one = await server({ mode: 2, archil });
  await (await one.claim(3)).park();
  const { until } = await readKept(one.store.settings, "run-1");
  await clearArchilSettings(one.store);
  one.clock.now = until;
  const first = await one.janitor();
  assert.deepEqual(first.ended, []);
  assert.match(first.failed.join("\n"), /Archil settings are gone/);
  assert.equal((await readKept(one.store.settings, "run-1"))?.ending, true, "left ending");
  one.clock.now = until + MOUNT_TTL_MS - 1;
  assert.match((await one.janitor()).failed.join("\n"), /Archil settings are gone/);
  assert.equal((await readKept(one.store.settings, "run-1"))?.ending, true, "still ending");
  one.clock.now = until + MOUNT_TTL_MS;
  const past = await one.janitor();
  assert.deepEqual([past.ended, past.failed], [["c1"], []]);
  assert.equal((await readKept(one.store.settings, "run-1"))?.ended, true, "marked ended");
  assert.deepEqual(archil.requests, []);
});

test("Mode 2, a run deleted from the store before the janitor's pass: its kept desktop is deleted and its mount credentials removed on the disk its park wrote into the row", async () => {
  const archil = mountUsers();
  const one = await server({ mode: 2, archil });
  await (await one.claim(3)).park();
  assert.equal((await readKept(one.store.settings, "run-1"))?.disk, DISK, "the park writes the disk the run's mount credential is on");
  one.store.runs.drop("run-1");
  const swept = await one.janitor();
  assert.deepEqual([swept.ended, swept.failed], [["c1"], []]);
  assert.deepEqual(deletes(one.account), ["c1"]);
  assert.equal(await readKept(one.store.settings, "run-1"), undefined, "its row removed");
  assert.deepEqual(nicknames(archil), ["agentrun:run-1:6", "agentrun:run-2:3"], "removed now, not left to the ttl though no run names a disk");
});

test("Mode 2, the agent's disk changed after the park: the janitor removes the run's mount credentials on the disk the park wrote, not the agent's new one", async () => {
  const archil = mountUsers();
  const one = await server({ mode: 2, archil });
  await (await one.claim(3)).park();
  await one.store.settings.put(agentDiskKey("agent-1"), { diskId: "dsk-0000000000000002" });
  one.store.runs.set("run-1", "stopped");
  const swept = await one.janitor();
  assert.deepEqual([swept.ended, swept.failed], [["c1"], []]);
  assert.deepEqual(nicknames(archil), ["agentrun:run-1:6", "agentrun:run-2:3"]);
  assert.ok(archil.requests.every((request) => request.path.startsWith(`/api/disks/${DISK}`)), archil.requests.map((request) => request.path).join("\n"));
});

test("Mode 2, a resume that took the parked desktop parks it again: its row keeps the disk the credential it took on is on, not the resuming claim's", async () => {
  const one = await server({ mode: 2, archil: mountUsers() });
  await (await one.claim(3)).park();
  one.clock.now = T0 + 1;
  const resumed = await one.claim(5, { hadComputer: async () => true, mountDisk: () => "dsk-0000000000000002" });
  assert.equal(resumed.replaced, undefined, "the kept desktop attached again");
  assert.equal(await resumed.park("approval"), true);
  const row = await readKept(one.store.settings, "run-1");
  assert.deepEqual([row?.epoch, row?.disk], [3, DISK]);
});

test("Mode 2, a kept Archil desktop whose row names no disk: the janitor ends it with no call to Archil and says, naming the run, that its credential lapses at its ttl", async () => {
  const archil = mountUsers();
  const one = await server({ mode: 2, archil });
  await (await one.claim(3)).park();
  const key = keptKeyOf("run-1");
  const { disk, ...noDisk } = await one.store.settings.get(key);
  assert.equal(disk, DISK);
  await one.store.settings.put(key, noDisk);
  assert.equal((await readKept(one.store.settings, "run-1"))?.folder, "archil");
  one.store.runs.set("run-1", "stopped");
  const logged = [];
  const swept = await one.janitor({ log: (line) => void logged.push(line) });
  assert.deepEqual([swept.ended, swept.failed], [["c1"], []]);
  assert.deepEqual(archil.requests, [], "no disk, so nothing asked of Archil");
  assert.equal(nicknames(archil).length, 4, "every credential left to its ttl");
  assert.ok(logged.some((line) => /run-1/.test(line) && /no disk/.test(line) && /ttl/.test(line)), logged.join("\n"));
});

test("a kept desktop whose folder is not on Archil: the janitor ends it with no call to Archil", async () => {
  const archil = mountUsers();
  const one = await server({ archil });
  await (await one.claim(3)).park();
  assert.notEqual((await readKept(one.store.settings, "run-1"))?.folder, "archil");
  one.store.runs.set("run-1", "stopped");
  const swept = await one.janitor();
  assert.deepEqual([swept.ended, swept.failed], [["c1"], []]);
  assert.deepEqual(archil.requests, []);
});

/** A claim's own Archil step, as archil-claim.ts makes it, for `one`'s run-1 at `epoch`, over the fake `archil`, with
 *  `extra` options (its log). */
const archilStepOf = (one, archil, epoch, extra = {}) =>
  archilClaim({
    settings: { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" },
    keys: one.store.sealedKeys,
    sealKey: one.sealKey,
    signal: new AbortController().signal,
    mount: { runId: "run-1", epoch, ttlMs: 86_400_000 },
    control: { baseUrl: archil.baseUrl, fetch: archil.fetch },
    run: { agentId: "agent-1", store: one.store },
    makeDisk: (options) => ({ id: options.disk }),
    ...extra,
  });

test("Mode 2, the parking runner's own timer deletes the kept desktop and Archil refuses its mount credential's remove: the row is left ending and said, and the janitor's next pass removes the credential", async (t) => {
  let refuse = true;
  const archil = archilControlFetch({ answer: ({ method }) => (refuse && method === "DELETE" ? { status: 500, body: { error: "Archil is down" } } : undefined) });
  const one = await server({ mode: 2, archil });
  // The parking claim's own Archil step: its mount credential minted at epoch 3.
  const mount = await archilStepOf(one, archil, 3);
  await mount.token();
  assert.deepEqual(nicknames(archil), ["agentrun:run-1:3"]);
  // The timer's revoke, settled: what the timer does after it is the store's in memory, done within a few turns.
  let revoked;
  const logged = [];
  const first = await one.claim(3, { revokeMount: () => (revoked = mount.revoke()), inheritMount: () => mount.inherit(), log: (line) => void logged.push(line) });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    assert.equal(await first.park("approval"), true, "kept");
    t.mock.timers.tick(KEEP_MS);
  } finally {
    t.mock.timers.reset();
  }
  await revoked?.catch(() => undefined);
  for (let turn = 0; turn < 10; turn += 1) await new Promise((done) => setImmediate(done));
  assert.deepEqual(deletes(one.account), ["c1"], "the timer deleted it");
  refuse = false;
  one.clock.now = T0 + KEEP_MS;
  const swept = await one.janitor();
  assert.deepEqual(nicknames(archil), [], "the parking claim's credential removed by the janitor's pass, not left for its 24-hour ttl");
  assert.deepEqual([swept.ended, swept.failed], [["c1"], []]);
  assert.equal((await readKept(one.store.settings, "run-1"))?.ended, true);
  assert.equal(logged.filter((line) => line.includes("Archil is down")).length, 1, `the timer's failure said: ${JSON.stringify(logged)}`);
});

test("Mode 2, a resume that took the parked desktop and its mount credential parks again; its timer deletes the desktop and Archil refuses the credential's remove: the row is left ending and said, and the janitor's next pass removes the credential", async (t) => {
  let refuse = false;
  const archil = archilControlFetch({ answer: ({ method }) => (refuse && method === "DELETE" ? { status: 500, body: { error: "Archil is down" } } : undefined) });
  const one = await server({ mode: 2, archil });
  // Epoch 3 mints its credential and parks, the desktop kept.
  const parked = await archilStepOf(one, archil, 3);
  await parked.token();
  await (await one.claim(3, { revokeMount: () => parked.revoke(), inheritMount: () => parked.inherit() })).park("approval");
  // Epoch 5 takes the desktop back and, with it, epoch 3's credential: it mints none of its own.
  one.clock.now = T0 + 1;
  const taken = await archilStepOf(one, archil, 5);
  let revoked;
  const logged = [];
  const resumed = await one.claim(5, { hadComputer: async () => true, revokeMount: () => (revoked = taken.revoke()), inheritMount: () => taken.inherit(), log: (line) => void logged.push(line) });
  assert.equal(resumed.replaced, undefined, "the kept desktop attached again");
  assert.deepEqual(nicknames(archil), ["agentrun:run-1:3"], "nothing new minted");
  refuse = true;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    assert.equal(await resumed.park("approval"), true, "kept again");
    t.mock.timers.tick(KEEP_MS);
  } finally {
    t.mock.timers.reset();
  }
  await revoked?.catch(() => undefined);
  for (let turn = 0; turn < 10; turn += 1) await new Promise((done) => setImmediate(done));
  assert.deepEqual(deletes(one.account), ["c1"], "the timer deleted it");
  const row = await readKept(one.store.settings, "run-1");
  // The epoch its labels carry: the claim that made it, so the janitor's remove reaches the credential taken on.
  assert.deepEqual([row?.epoch, row?.ending, row?.ended], [3, true, undefined], "left ending: the janitor's to finish");
  refuse = false;
  one.clock.now = T0 + 1 + KEEP_MS;
  const swept = await one.janitor();
  assert.deepEqual(nicknames(archil), [], "the taken-on credential removed by the janitor's pass, not left for its 24-hour ttl");
  assert.deepEqual([swept.ended, swept.failed], [["c1"], []]);
  assert.equal((await readKept(one.store.settings, "run-1"))?.ended, true);
  assert.equal(logged.filter((line) => line.includes("Archil is down")).length, 1, `the timer's failure said: ${JSON.stringify(logged)}`);
});

test("Mode 2, a resume of a run whose desktop is off, Archil refusing the remove of the credential it took on: the kept desktop deleted, the claim goes on, the row left ending, and the janitor's next pass removes the credential", async () => {
  let refuse = false;
  const archil = archilControlFetch({ answer: ({ method }) => (refuse && method === "DELETE" ? { status: 500, body: { error: "Archil is down" } } : undefined) });
  const one = await server({ mode: 2, archil });
  const parked = await archilStepOf(one, archil, 3);
  await parked.token();
  await (await one.claim(3, { revokeMount: () => parked.revoke(), inheritMount: () => parked.inherit() })).park("approval");
  refuse = true;
  const taken = await archilStepOf(one, archil, 5);
  const resumed = await one.claim(5, { turnedOff: "desktop", hadComputer: async () => true, revokeMount: () => taken.revoke(), inheritMount: () => taken.inherit() });
  assert.deepEqual([resumed.computer, resumed.off], [undefined, true], "the claim goes on with none");
  assert.deepEqual(deletes(one.account), ["c1"], "the kept desktop deleted all the same");
  assert.deepEqual(nicknames(archil), ["agentrun:run-1:3"], "still at Archil");
  const row = await readKept(one.store.settings, "run-1");
  assert.deepEqual([row?.ending, row?.ended], [true, undefined], "left ending: the janitor's to finish");
  refuse = false;
  one.clock.now = T0 + KEEP_MS;
  const swept = await one.janitor();
  assert.deepEqual(nicknames(archil), [], "the taken-on credential removed by the janitor's pass, not left for its 24-hour ttl");
  assert.deepEqual([swept.ended, swept.failed], [["c1"], []]);
  assert.equal((await readKept(one.store.settings, "run-1"))?.ended, true);
});

test("a desktop resumed after 10 minutes is a new one: the kept one let go, said once with why", async () => {
  const one = await server();
  await (await one.claim(3)).park();
  one.clock.now = T0 + KEEP_MS;
  const said = [];
  const resumed = await one.claim(5, { hadComputer: async () => true, onConnected: (words) => void said.push(words) });
  assert.deepEqual(creates(one.account), ["c1", "c2"], "a new desktop");
  assert.deepEqual(deletes(one.account), ["c1"], "the kept one let go before it");
  assert.deepEqual(resumed.replaced, { kind: "desktop", lapsed: true });
  assert.equal(computerReadyWords(said[0]), "The desktop is ready: Linux (amd64), from E2B. The time to keep the desktop has expired. It's a new desktop: the one before is gone, with what was on it.");
  assert.equal(said.length, 1, "said once");
  await resumed.release();
});

test("a claim of another run never takes run-1's kept desktop: it makes its own, and run-1's row and machine are left as its park kept them", async () => {
  const one = await server();
  await (await one.claim(3)).park();
  const row = await readKept(one.store.settings, "run-1");
  one.store.runs.set("run-2", "parked");
  const other = await one.claim(3, {}, { runId: "run-2" });
  assert.deepEqual(creates(one.account), ["c1", "c2"], "run-2's own desktop");
  assert.ok(!one.account.calls.some(([verb, id]) => verb === "attach" && id === "c1"), "run-1's kept desktop is never attached");
  assert.deepEqual(deletes(one.account), [], "nor let go");
  assert.equal(one.account.computers.get("c2").labels["agentrun.run"], "run-2");
  assert.deepEqual(await readKept(one.store.settings, "run-1"), row, "run-1's row as its park wrote it");
  assert.equal(await readKept(one.store.settings, "run-2"), undefined);
  await other.release();
  assert.deepEqual(deletes(one.account), ["c2"], "run-2's end lets go of its own alone");
});

test("a run made again under run-1's id (another start) never takes the kept desktop of the run-1 before it, at its first claim or a later one within the keep: it makes its own", async () => {
  const one = await server();
  await (await one.claim(1)).park();
  const row = await readKept(one.store.settings, "run-1");
  assert.deepEqual([row.started, row.epoch], [STARTED, 1]);
  // The new run's first claim (epoch 1 again, as the run before it had), then a later one (its runner lost), both while
  // the earlier run's row is kept.
  await one.claim(1, {}, { startedAt: STARTED + 1 });
  const later = await one.claim(2, {}, { startedAt: STARTED + 1 });
  assert.deepEqual(creates(one.account), ["c1", "c2", "c3"], "desktops of its own");
  assert.ok(!one.account.calls.some(([verb, id]) => verb === "attach" && id === "c1"), "the earlier run's kept desktop is never attached");
  assert.equal((await readKept(one.store.settings, "run-1"))?.taking, undefined, "nor its row taken");
  // The later claim's takeover let go of the claims' computers before it (the first claim's c2, and the earlier run's c1).
  await later.release();
});

test("the park's hold words and the timeout words name the kind and the 10 minutes", () => {
  assert.equal(computerKeptWords("desktop"), "The desktop is kept for up to 10 minutes while the run waits.");
  assert.equal(computerKeptWords("phone"), "The phone is kept for up to 10 minutes while the run waits.");
  assert.equal(KEEP_MS, 600_000);
});

for (const end of ["park", "leave"]) test(`a newly required host list refuses a phone before attach after ${end}`, async () => {
  const { computerSpecOf } = await import("../dist/workspace/computer-deps.js");
  const one = await server({ setting: { kind: "phone", provider: "phone-harness" }, groups: PHONE_GROUPS, machine: "android", keys: { PHONE_HARNESS_API_KEY: "fake-test-key" } });
  const launch = { boxAllow: ["pypi.org"], holder: RUNNER_A };
  const first = await one.claim(3, { spec: computerSpecOf({}) }, launch);
  assert.equal(await first[end](), true);
  const before = one.account.calls.length;
  await assert.rejects(one.claim(5, { spec: computerSpecOf({ AGENTRUN_BOX_ALLOW: "example.org" }) }, launch),
    { code: "computer_unavailable", message: /AGENTRUN_BOX_ALLOW/ });
  assert.deepEqual(one.account.calls.slice(before).filter(([op]) => ["attach", "create", "connect"].includes(op)), []);
});

test("a phone is kept and attached again within 10 minutes, as a desktop is", async () => {
  const one = await server({ setting: { kind: "phone", provider: "phone-harness" }, groups: PHONE_GROUPS, machine: "android", keys: { PHONE_HARNESS_API_KEY: "fake-test-key" } });
  const first = await one.claim(3);
  assert.equal(first.keeps, "phone");
  assert.equal(await first.park(), true);
  one.clock.now = T0 + 60_000;
  const resumed = await one.claim(5, { hadComputer: async () => true });
  assert.deepEqual(creates(one.account), ["c1"]);
  assert.equal(resumed.replaced, undefined);
  await resumed.release();
  assert.deepEqual(deletes(one.account), ["c1"]);
});

test("Mode 2: the kept desktop's Archil mount reads back under its own claim's epoch, and nothing new is minted", async () => {
  const one = await server({ mode: 2 });
  const first = await one.claim(3);
  assert.notEqual(one.account.computers.get("c1").mount, undefined, "the run's folder mounted");
  await first.park();
  const resumed = await one.claim(5, { hadComputer: async () => true });
  assert.equal(resumed.computer.kind, "desktop", "its mount check passed under epoch 3");
  assert.deepEqual(creates(one.account), ["c1"]);
  assert.equal(one.mounts.inherited, 1);
  assert.equal(one.mounts.revoked, 0, "nothing revoked while the run goes on");
  await resumed.release();
  assert.equal(one.mounts.revoked, 1, "revoked once, at the run's end");
});

test("a server's restart during the keep: the janitor's pass finds the kept desktop and leaves it within 10 minutes, a resume then still attaches it, and past them ends it", async () => {
  const one = await server();
  await (await one.claim(3)).park();
  // The parking process is gone; a new one's janitor reads the row.
  one.clock.now = T0 + 5 * 60_000;
  const early = await one.janitor();
  assert.deepEqual(early, { ended: [], failed: [], next: T0 + KEEP_MS }, "left, and woken again at its time");
  assert.deepEqual(deletes(one.account), []);
  const resumed = await one.claim(5, { hadComputer: async () => true });
  assert.deepEqual(creates(one.account), ["c1"], "still found");
  await resumed.park();

  // Kept again at that park, from its own time; nobody resumes: the janitor ends it at its time.
  const row = await readKept(one.store.settings, "run-1");
  assert.equal(row.until, one.clock.now + KEEP_MS);
  assert.equal(row.epoch, 3, "the epoch its labels carry");
  one.clock.now = row.until;
  const due = await one.janitor();
  assert.deepEqual(due, { ended: ["c1"], failed: [] });
  assert.deepEqual(deletes(one.account), ["c1"]);
  assert.equal((await readKept(one.store.settings, "run-1")).ended, true, "marked ended, for the resume to say why");

  const said = [];
  const late = await one.claim(7, { hadComputer: async () => true, onConnected: (words) => void said.push(words) });
  assert.deepEqual(late.replaced, { kind: "desktop", lapsed: true });
  assert.match(computerReadyWords(said[0]), /The time to keep the desktop has expired\. It's a new desktop/);
  await late.release();
});

test("a kept desktop whose run ended while parked (a stop, a cancel) is ended at the janitor's next pass, its row removed", async () => {
  const one = await server();
  await (await one.claim(3)).park();
  one.store.runs.set("run-1", "stopped");
  assert.deepEqual(await one.janitor(), { ended: ["c1"], failed: [] });
  assert.deepEqual(deletes(one.account), ["c1"]);
  assert.equal(one.store.settings.rows.has(keptKeyOf("run-1")), false);
});

test("a kept desktop the run's end already let go (run-end-computers.ts) has its row removed by the janitor's next pass, with nothing failed", async () => {
  const one = await server();
  await (await one.claim(3)).park();
  const identity = await one.store.settings.get(SERVER_ID_KEY);
  assert.ok(identity);
  one.account.computers.delete("c1");
  one.store.runs.set("run-1", "stopped");
  assert.deepEqual(await one.janitor(), { ended: ["c1"], failed: [] });
  assert.equal(one.store.settings.rows.has(keptKeyOf("run-1")), false);
  // What is left is the server's, none the run's: its id, and the provider's last start (provider-last-start.ts).
  assert.deepEqual([...one.store.settings.rows.keys()], [SERVER_ID_KEY, "computer.last_start.e2b"]);
  assert.deepEqual(await one.store.settings.get(SERVER_ID_KEY), identity);
});

test("the keep's end and a resume never both have it: a row the resume took is not ended, and one ended is not attached", async () => {
  const one = await server();
  await (await one.claim(3)).park();
  const row = await readKept(one.store.settings, "run-1");
  const resumed = await one.claim(5, { hadComputer: async () => true });
  one.clock.now = T0 + KEEP_MS;
  const providerOf = async () => one.account.provider;
  assert.deepEqual(await sweepKept({ settings: one.store.settings, runs: one.store.runs, now: one.clock.now, providerOf }), { ended: [], failed: [] }, "nothing left to end");
  // The row as it was, put back: its end finds it no longer the row it read.
  assert.equal(await one.store.settings.replaceIf(keptKeyOf("run-1"), { ...row, ended: true }, row), false);
  await resumed.release();
});

test("a process that died after its end began, before the delete answered: the row reads ending, no resume takes it, and the janitor's next pass deletes it and marks it ended", async () => {
  const one = await server();
  await (await one.claim(3)).park();
  const row = await readKept(one.store.settings, "run-1");
  one.clock.now = row.until;
  // The parking process's end: its delete never answers (the process is gone).
  void endKept(one.store.settings, "run-1", row, () => new Promise(() => {}));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await readKept(one.store.settings, "run-1")).ending, true);
  assert.deepEqual(await one.janitor(), { ended: ["c1"], failed: [] }, "deleted again by the janitor");
  assert.deepEqual(deletes(one.account), ["c1"]);
  assert.equal((await readKept(one.store.settings, "run-1")).ended, true);
});

test("a kept computer's delete that hangs is bounded: the pass goes on to the next row, says it, and the next pass deletes it again", async () => {
  const one = await server();
  await (await one.claim(3)).park();
  // A second run's kept desktop, its run no longer in the store.
  one.account.computers.set("c9", { id: "c9", labels: {} });
  await one.store.settings.put(keptKeyOf("run-2"), { provider: "e2b", kind: "desktop", id: "c9", name: "c9", epoch: 1, until: T0 + KEEP_MS });
  one.clock.now = T0 + KEEP_MS;
  let hang = true;
  const provider = { ...one.account.provider, release: (ref, how) => (hang && ref.id === "c1" ? new Promise(() => {}) : one.account.provider.release(ref, how)) };
  const pass = () => sweepKept({ settings: one.store.settings, runs: one.store.runs, now: one.clock.now, providerOf: async () => provider, deleteMs: 50 });
  const first = await pass();
  assert.deepEqual(first.ended, ["c9"], "the next row ended in the same pass");
  assert.equal(first.failed.length, 1);
  assert.match(first.failed[0], /^c1 of run run-1: its delete did not answer within 0\.05 s; the next pass tries again$/);
  assert.equal((await readKept(one.store.settings, "run-1")).ending, true, "left ending: no resume takes it");
  hang = false;
  assert.deepEqual(await pass(), { ended: ["c1"], failed: [] });
  assert.equal(one.account.computers.has("c1"), false);
});

test("the janitor's wake at a kept computer's time, come while a provider sweep runs, ends it as soon as that sweep is done", async () => {
  const root = scratch();
  const store = memoryStore();
  const sealKey = randomBytes(32);
  await putSealedKey(store, sealKey, "E2B_API_KEY", "fake-test-key");
  const account = vendor(root, DESKTOP_GROUPS);
  account.computers.set("c1", { id: "c1", labels: {} });
  await store.settings.put(keptKeyOf("run-1"), { provider: "e2b", kind: "desktop", id: "c1", name: "c1", epoch: 3, until: Date.now() + 100 });
  // The provider sweep's list takes 2.5 s; the wake comes at about 1.1 s, while it runs.
  const slow = { ...account.provider, list: async (labels) => { await new Promise((resolve) => setTimeout(resolve, 2_500)); return account.provider.list(labels); } };
  const logged = [];
  const janitor = startJanitor({ store, computers: { kinds: KINDS, providers: { e2b: () => slow }, keyOf: (name) => getSealedKey(store, sealKey, name) }, env: {}, log: (line) => void logged.push(line), everyMs: 600_000 });
  try {
    for (let i = 0; i < 60 && account.computers.has("c1"); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(account.computers.has("c1"), false, `ended once the sweep was done: ${JSON.stringify(logged)}`);
    assert.equal((await readKept(store.settings, "run-1")).ended, true);
  } finally {
    await janitor.close();
  }
});

const SANDBOX = { setting: { kind: "sandbox", provider: "docker" }, groups: ["exec", "files", "processes"], keys: {} };

test("a sandbox parked and resumed within 10 minutes is the same sandbox: no create, a file outside the run folder still there, never called a new one", async () => {
  const one = await server(SANDBOX);
  const said = [];
  const first = await one.claim(3);
  assert.equal(first.keeps, "sandbox", "the claim's sandbox is one a park keeps");
  assert.equal(first.fresh, true, "one this claim started (pr-checkout.ts may hand it a token)");
  // What the run left in the sandbox outside its folder before the park (/tmp/outside-1), as the vendor's machine holds it.
  one.account.computers.get("c1").outside = "/tmp/outside-1";
  assert.equal(await first.park("approval"), true, "kept");
  assert.deepEqual(deletes(one.account), [], "nothing deleted at the park");
  assert.equal(one.mounts.revoked, 0);
  assert.deepEqual(await readKept(one.store.settings, "run-1"), { provider: "docker", kind: "sandbox", id: "c1", name: "c1", epoch: 3, until: T0 + KEEP_MS, folder: "bind", started: STARTED, ...BY_SERVER }, "the row says how it holds the run's folder");

  one.clock.now = T0 + 60_000;
  const resumed = await one.claim(5, { hadComputer: async () => true, onConnected: (words) => void said.push(words) });
  assert.deepEqual(creates(one.account), ["c1"], "no create");
  assert.equal(resumed.computer.kind, "sandbox");
  assert.deepEqual([resumed.replaced, resumed.keeps], [undefined, "sandbox"], "not replaced (no replaced line, no note); kept again at a later park");
  assert.equal(resumed.fresh, undefined, "not one this claim started: what an earlier claim left in it may still run, so no checkout is made in it");
  assert.equal(one.account.computers.get("c1").outside, "/tmp/outside-1", "the file outside the run folder is still there");
  assert.equal(said.length, 1);
  assert.equal(computerReadyWords(said[0]), "The sandbox is ready: Linux (amd64), from Docker. It's the same sandbox, as the wait left it.");
  await resumed.release();
  assert.deepEqual(deletes(one.account), ["c1"], "the run's end lets it go");
});

test("a sandbox resumed after 10 minutes is a new one: the kept one let go, said once with why, its note says what is gone", async () => {
  const one = await server(SANDBOX);
  await (await one.claim(3)).park("approval");
  one.clock.now = T0 + KEEP_MS;
  const said = [];
  const resumed = await one.claim(5, { hadComputer: async () => true, onConnected: (words) => void said.push(words) });
  assert.deepEqual(creates(one.account), ["c1", "c2"], "a new sandbox");
  assert.deepEqual(deletes(one.account), ["c1"], "the kept one let go before it");
  assert.deepEqual(resumed.replaced, { kind: "sandbox", lapsed: true });
  assert.equal(resumed.fresh, true, "a new one, this claim's own start");
  assert.equal(said.length, 1, "said once");
  assert.equal(computerReadyWords(said[0]), "The sandbox is ready: Linux (amd64), from Docker. The time to keep the sandbox has expired. It's a new sandbox: the one before is gone, with what was on it.");
  assert.equal(computerReplacedNote(resumed.replaced), "AgentRun server note: your computer was replaced. The earlier one is gone, with its files and processes. Check its files again before relying on them.");
  await resumed.release();
});

test("a server's restart during a sandbox's keep: the janitor leaves it within 10 minutes and ends it past them", async () => {
  const one = await server(SANDBOX);
  await (await one.claim(3)).park("answer");
  one.clock.now = T0 + 5 * 60_000;
  assert.deepEqual(await one.janitor(), { ended: [], failed: [], next: T0 + KEEP_MS });
  assert.deepEqual(deletes(one.account), []);
  one.clock.now = T0 + KEEP_MS;
  assert.deepEqual(await one.janitor(), { ended: ["c1"], failed: [] });
  assert.deepEqual(deletes(one.account), ["c1"]);
  assert.equal((await readKept(one.store.settings, "run-1")).ended, true);
});

test("a sandbox's park hold words and timeout words", () => {
  assert.equal(computerKeptWords("sandbox"), "The sandbox is kept for up to 10 minutes while the run waits.");
  assert.equal(computerLapsedWords("sandbox"), "The sandbox wasn't kept: 10 minutes passed.");
  assert.equal(keptExpiredWords("sandbox"), "The time to keep the sandbox has expired.", "where the park's cause isn't known: no length");
});

// Claim affinity (computer-kept.ts pinnedOf): a Docker computer is on the claiming runner's engine, so its park names
// that runner and its incarnation on the row; the store's claim rule then gives the run to that runner alone while it is
// there (store-claim-affinity.test.mjs, runner-claim-affinity.test.mjs).
const RUNNER_A = { runner: "runner-a", incarnation: "inc-a" };
const RUNNER_B = { runner: "runner-b", incarnation: "inc-b" };

// A runner's shutdown keeps the run's computer for the next claim, as a park does (ParkCause "shutdown"): the run is handed
// back at once and another runner takes it, so only a computer any runner reaches is kept (pinnedOf); one only this runner
// reaches goes as at the run's end.
test("a sandbox its runner's shutdown keeps is taken back by another runner's next claim with what runs on it: the row names no runner, no create, nothing let go, said to be the same sandbox", async () => {
  // A Daytona sandbox (syncedServer): a vendor's, which any runner reaches.
  const one = await syncedServer();
  const first = await one.claim(3, {}, { holder: RUNNER_A });
  assert.equal(first.keeps, "sandbox");
  // A process the run started in the box before the shutdown (a dev server, a test suite), as the vendor's machine holds it.
  one.account.computers.get("c1").running = ["postgres"];
  assert.equal(await first.park("shutdown"), true, "kept for the next claim");
  assert.deepEqual(one.account.calls.filter(([verb, id]) => verb === "release" && id === "c1"), [], "neither deleted nor paused");
  assert.equal(one.mounts.revoked, 0, "its mount credential kept");
  const row = await readKept(one.store.settings, "run-1");
  assert.deepEqual([row?.provider, row?.id, row?.epoch, row?.until], ["daytona", "c1", 3, T0 + KEEP_MS]);
  assert.deepEqual([row.runner, row.incarnation], [undefined, undefined], "pinned to no runner: any runner's claim takes it");

  one.clock.now = T0 + 5_000;
  const said = [];
  const resumed = await one.claim(5, { hadComputer: async () => true, onConnected: (words) => void said.push(words) }, { holder: RUNNER_B });
  assert.deepEqual(creates(one.account), ["c1"], "no create");
  assert.deepEqual([resumed.replaced, resumed.keeps], [undefined, "sandbox"]);
  assert.deepEqual(one.account.computers.get("c1").running, ["postgres"], "the process started before the shutdown still runs");
  assert.equal(said.length, 1);
  assert.match(computerReadyWords(said[0]), /It's the same sandbox, as the wait left it\.$/);
  await resumed.release();
  assert.deepEqual(deletes(one.account), ["c1"], "the run's end lets it go");
});

test("a pinned box isn't moved at its runner's shutdown: a Docker sandbox, on that runner's engine alone, goes as at the run's end, no row written, and the next claim makes its own", async () => {
  const one = await server(SANDBOX);
  const first = await one.claim(3, {}, { holder: RUNNER_A });
  assert.equal(first.keeps, "sandbox", "a park would keep it, pinned to runner-a");
  assert.equal(await first.park("shutdown"), false, "the shutdown keeps nothing");
  assert.deepEqual(deletes(one.account), ["c1"], "let go as at the run's end");
  assert.equal(await one.store.settings.get(keptKeyOf("run-1")), undefined, "no row");
  one.clock.now = T0 + 5_000;
  const resumed = await one.claim(5, { hadComputer: async () => true }, { holder: RUNNER_B });
  assert.deepEqual(creates(one.account), ["c1", "c2"], "a new sandbox");
  await resumed.release();
});

// A claim's release through its spec (SpecHolds), the run's tools ending as theirs do, on the computer: where a park or a
// lost claim ends up keeping nothing, they end before the computer is let go.
/** The claim `claimedBy` makes on `one`, released through SpecHolds (`how`, and `lost`: the runner lost the claim). Its
 *  tools' end asks the computer, whose connection is cut once it is deleted (`dead`: from the start), as a container's
 *  is. `ends`: what each tools' end was answered, and what had been deleted by then. */
async function releasedAsking(one, claimedBy, { how, lost, dead } = {}) {
  const client = one.account.computer.client;
  const send = client.call.bind(client);
  client.call = async (...args) => (!dead && one.account.computers.has("c1") ? send(...args) : { ok: false, error: { code: "gone", message: "the connection to the computer was cut" } });
  const claimed = await claimedBy();
  const ends = [], lines = [];
  const holds = new SpecHolds();
  holds.logTo((line) => void lines.push(line));
  holds.hold({ computer: claimed, stillHolds: () => true, ...(lost ? { lost: () => true } : {}), tools: { end: async () => {
    const answer = await claimed.computer.computer.client.call("process.list", {});
    ends.push({ answered: answer.ok, deleted: deletes(one.account) });
    if (!answer.ok) throw new Error(answer.error.message);
  } } });
  const outcome = await holds.release(how);
  return { outcome, ends, lines };
}

const ENDED_FIRST = { outcome: { kind: "released" }, ends: [{ answered: true, deleted: [] }], lines: [] };
const SHUTDOWN = { parked: "shutdown" };

test("a pinned box its runner's shutdown lets go: the run's tools end on it before it is deleted, once, and nothing says their end failed", async () => {
  const one = await server(SANDBOX);
  assert.deepEqual(await releasedAsking(one, () => one.claim(3, {}, { holder: RUNNER_A }), { how: SHUTDOWN }), ENDED_FIRST);
  assert.deepEqual(deletes(one.account), ["c1"]);
});

test("a park that finds only late that it can't keep, no row written: the run's tools end before the computer is deleted", async () => {
  const one = await server();
  one.store.settings.putIfAbsent = async () => { throw new Error("store down"); };
  assert.deepEqual(await releasedAsking(one, () => one.claim(3, {}, { holder: RUNNER_A }), { how: SHUTDOWN }), ENDED_FIRST);
  assert.deepEqual(deletes(one.account), ["c1"]);
  assert.equal(await one.store.settings.get(keptKeyOf("run-1")), undefined, "no row");
});

test("a lost claim with no runner named on it can leave nothing: the run's tools end before the computer is deleted", async () => {
  const one = await server(SANDBOX);
  assert.deepEqual(await releasedAsking(one, () => one.claim(3), { lost: true }), ENDED_FIRST);
  assert.deepEqual(deletes(one.account), ["c1"]);
});

test("a computer that died before its runner's shutdown: the tools' end that fails on it is said once, and it is let go after", async () => {
  const one = await server(SANDBOX);
  // QUICK: its cut connection is answered well inside the step's limit, so what fails is the tools' end itself.
  const { outcome, ends, lines } = await releasedAsking(one, () => one.claim(3, { reconnect: QUICK }, { holder: RUNNER_A }), { how: SHUTDOWN, dead: true });
  assert.deepEqual([outcome, ends], [{ kind: "released" }, [{ answered: false, deleted: [] }]]);
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0], /^the run's tools' end failed: /);
  assert.deepEqual(deletes(one.account), ["c1"]);
});

test("a lost claim whose written keep the next claim has: its release ends no tools on that claim's computer before letting it go", async () => {
  const one = await server();
  const claimed = await one.claim(3);
  assert.equal(await claimed.keepRow(), true);
  await one.store.settings.put(keptKeyOf("run-1"), { ...(await one.store.settings.get(keptKeyOf("run-1"))), epoch: 4 });
  const closedAtEnd = [];
  const holds = new SpecHolds();
  holds.hold({ computer: claimed, lost: () => true, tools: { end: async () => void closedAtEnd.push(one.account.calls.some(([verb]) => verb === "close")) } });
  await holds.release();
  assert.deepEqual([closedAtEnd, deletes(one.account)], [[true], []], "asked only once this claim's connection was closed, as before");
});

// That step is waited for 5 s at most, on the test's own clock here: the folder's last save, the delete and the booking
// come after it, inside what is left of a closing runner's window.
const STEP_LIMIT_MS = 5_000;

/** Turns of the event loop until `done()` holds, while setTimeout is the test's own: within 5 s of the real clock. */
async function turned(done, what) {
  const by = process.hrtime.bigint() + 5_000_000_000n;
  while (!done() && process.hrtime.bigint() < by) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(done(), what);
}

/** A runner's shutdown of a synced sandbox that keeps nothing (its row can't be written), released through SpecHolds on
 *  the test's clock. The run's tools' end asks the computer, which answers after `toolsMs` (absent: never), and the
 *  folder's last save takes `saveMs`. `way`: more of what the run holds (WAYS). `order`: the tools' end answered, the
 *  pull request's checkout removed, the save begun, the computer deleted. */
async function syncedShutdown(t, { toolsMs, saveMs = 0, way = () => ({}), how = SHUTDOWN } = {}) {
  const one = await syncedServer();
  one.store.settings.putIfAbsent = async () => { throw new Error("store down"); };
  const order = [], lines = [], after = [];
  const client = one.account.computer.client;
  const send = client.call.bind(client);
  let ending = false;
  client.call = (method, ...rest) => {
    if (!ending || method !== "process.list") return send(method, ...rest);
    ending = false;
    return new Promise((resolve) => { if (toolsMs !== undefined) setTimeout(() => resolve(send(method, ...rest)), toolsMs); });
  };
  const { release } = one.account.provider;
  one.account.provider.release = (ref, how) => (order.push("delete"), release(ref, how));
  const put = one.disk.putObject.bind(one.disk);
  one.disk.putObject = async (path, ...rest) => {
    if (path.endsWith("late.log")) {
      order.push("save");
      if (saveMs > 0) await new Promise((resolve) => setTimeout(resolve, saveMs));
    }
    return put(path, ...rest);
  };
  const claimed = await one.claim(3, { log: (line) => void lines.push(line) }, { holder: RUNNER_A });
  one.account.computer.plant.file("/workspace/late.log", "written before the shutdown\n");
  const holds = new SpecHolds();
  holds.logTo((line) => void lines.push(line));
  let asked = false;
  const part = way(order);
  holds.hold({
    ...part,
    computer: heldOf(part, claimed),
    stillHolds: () => true,
    archil: { revoke: async () => void after.push("revoke") },
    ws: { end: async () => void after.push("workspace") },
    tools: { end: async () => {
      asked = ending = true;
      await claimed.computer.computer.client.call("process.list", {});
      order.push("tools");
    } },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let outcome;
  void holds.release(how).then((answer) => void (outcome = answer));
  await turned(() => asked, "the tools' end is asked");
  const said = () => lines.filter((line) => /step before its computer was let go|tools' end failed/.test(line));
  return { one, order, after, said, outcome: () => outcome, tick: (ms) => t.mock.timers.tick(ms) };
}

/** A few real turns, for what would happen at once if it were going to. */
const aWhile = async () => { for (let turn = 0; turn < 200; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };

/** Every step of the release after the tools' end ran: the save landed whole, the delete, the booking and the rest. */
async function letGoWhole({ one, after, outcome }) {
  assert.deepEqual(outcome(), { kind: "released" });
  assert.equal(text(one.disk.files.get(`${RUN_ROOT}/late.log`)), "written before the shutdown\n", "the last save landed");
  assert.deepEqual(deletes(one.account), ["c1"]);
  assert.deepEqual((await intervalsOf(one)).map((at) => [at.providerId, at.endedAt !== null]), [["c1", true]], "its time booked");
  assert.deepEqual([one.mounts.revoked, after], [1, ["revoke", "workspace"]]);
}

test("a computer that never answers the run's tools' end at a shutdown is waited for 5 s: the last save lands, the computer is deleted and its time booked", async (t) => {
  const run = await syncedShutdown(t);
  run.tick(STEP_LIMIT_MS - 1);
  await aWhile();
  assert.deepEqual([run.order, run.said()], [[], []], "still waiting on the tools' end");
  run.tick(1);
  await turned(() => run.outcome() !== undefined, "the release goes on at the limit");
  assert.deepEqual(run.order, ["save", "delete"]);
  assert.equal(run.said().length, 1, run.said().join("\n"));
  assert.match(run.said()[0], /^run run-1's step before its computer was let go failed: /);
  await letGoWhole(run);
});

test("a tools' end that takes 1 s at a shutdown is waited for: the tools, then the last save, then the delete, and no line", async (t) => {
  const run = await syncedShutdown(t, { toolsMs: 1_000 });
  run.tick(999);
  await aWhile();
  assert.deepEqual(run.order, []);
  run.tick(1);
  await turned(() => run.outcome() !== undefined, "released once the tools ended");
  assert.deepEqual([run.order, run.said()], [["tools", "save", "delete"], []]);
  await letGoWhole(run);
});

test("a computer no park keeps, at the run's own end: its tools' end is waited for however long it takes, then the last save, then the delete, and no line", async (t) => {
  const run = await syncedShutdown(t, { toolsMs: 60_000, way: () => ({ unkept: true }), how: {} });
  run.tick(59_999);
  await aWhile();
  assert.deepEqual([run.order, run.said()], [[], []]);
  run.tick(1);
  await turned(() => run.outcome() !== undefined, "released once the tools ended");
  assert.deepEqual([run.order, run.said()], [["tools", "save", "delete"], []]);
  await letGoWhole(run);
});

test("a slow last save beside a tools' end that never answers: the closing takes the save's time and the 5 s limit, no more", async (t) => {
  const SAVE_MS = 3_000;
  const run = await syncedShutdown(t, { saveMs: SAVE_MS });
  run.tick(STEP_LIMIT_MS);
  await turned(() => run.order.includes("save"), "the save begins at the limit");
  run.tick(SAVE_MS - 1);
  await aWhile();
  assert.deepEqual([run.order, run.outcome()], [["save"], undefined], "the save still under way");
  run.tick(1);
  await turned(() => run.outcome() !== undefined, "released once the save landed");
  assert.deepEqual(run.order, ["save", "delete"]);
  await letGoWhole(run);
});

// The other ways to a computer that may not be kept: they ask no park, and wait for the same step as long.
const CHECKOUT = ["a run with a pull request's checkout at a shutdown", (order) => ({ checkout: { needsNewComputer: true, end: async () => void order.push("checkout") } })];
const TURNED_OFF = ["a computer the run turned off, at a shutdown", () => ({ computerOff: () => true })];
// A computer no park keeps (a paired one): the claim's computer with no `keeps`, its folder saved at its release.
const UNKEPT = ["a computer no park keeps, at a shutdown", () => ({ unkept: true })];
const WAYS = [CHECKOUT, TURNED_OFF, UNKEPT];
/** `claimed` as a run holds it with `part` (WAYS). */
const heldOf = (part, claimed) => {
  if (!part.unkept) return claimed;
  const { keeps: _, ...held } = claimed;
  return held;
};

for (const [what, way] of WAYS) {
  const removed = way === CHECKOUT[1] ? ["checkout"] : [];

  test(`${what}: a computer that never answers the run's tools' end is waited for 5 s: the last save lands, the computer is deleted and its time booked`, async (t) => {
    const run = await syncedShutdown(t, { way });
    run.tick(STEP_LIMIT_MS - 1);
    await aWhile();
    assert.deepEqual([run.order, run.said()], [[], []], "still waiting on the tools' end");
    run.tick(1);
    await turned(() => run.outcome() !== undefined, "the release goes on at the limit");
    assert.deepEqual(run.order, ["save", "delete", ...removed], "a removal that had not begun comes once the computer is gone");
    assert.equal(run.said().length, 1, run.said().join("\n"));
    assert.match(run.said()[0], /^run run-1's step before its computer was let go failed: the run's tools and checkout did not end within 5 s$/);
    await letGoWhole(run);
  });

  test(`${what}: a tools' end that takes 1 s is waited for, then the last save, then the delete, and no line`, async (t) => {
    const run = await syncedShutdown(t, { toolsMs: 1_000, way });
    run.tick(999);
    await aWhile();
    assert.deepEqual(run.order, []);
    run.tick(1);
    await turned(() => run.outcome() !== undefined, "released once the tools ended");
    assert.deepEqual([run.order, run.said()], [["tools", ...removed, "save", "delete"], []]);
    await letGoWhole(run);
  });
}

/** A synced sandbox let go by `way`, the run's tools ending as theirs do (runTools) on a computer with one background
 *  command, a real program that writes a file and ignores TERM. The computer's client refuses a call whose signal is
 *  aborted and drops the answer of one cut since, as DaemonClient does. The list of processes is answered once
 *  `answerList()` is called. All on the test's clock: `advance(ms)`. `grown`: whether the program still writes. */
async function endedByRunTools(t, way) {
  const one = await syncedServer();
  one.store.settings.putIfAbsent = async () => { throw new Error("store down"); };
  const order = [], lines = [], signals = [];
  const written = join(scratch(), "written.log");
  const command = spawn("sh", ["-c", `trap "" TERM; n=0; while [ $n -lt 6000 ]; do echo x >> "$1"; n=$((n+1)); sleep 0.01; done`, "sh", written], { stdio: "ignore", detached: true });
  const running = () => command.exitCode === null && command.signalCode === null;
  const stop = () => { if (running()) process.kill(-command.pid, "SIGKILL"); };
  t.after(stop);
  let answerList, ending = false, listed = false;
  const answered = new Promise((resolve) => (answerList = resolve));
  const list = () => ({ ok: true, value: { processes: [{ id: "p1", pid: command.pid, argv: ["bash", "-c", "", "agentrun-background", "1", "write"], running: running(), exitCode: null, signal: null, startedAt: 0, endedAt: null, pty: false }], truncated: false, next: 0 } });
  const client = one.account.computer.client;
  const send = client.call.bind(client);
  const aborted = (method) => ({ ok: false, error: { code: "aborted", message: `${method} was aborted` } });
  client.call = (method, params, options) => {
    if (!ending || !method.startsWith("process.")) return send(method, params, options);
    if (options?.signal?.aborted) return Promise.resolve(aborted(method));
    if (method === "process.signal") {
      signals.push(params.signal);
      // Not once it is gone: the release's delete is the test's to see, not this program's end.
      if (running()) process.kill(-command.pid, `SIG${params.signal}`);
      return Promise.resolve({ ok: true, value: {} });
    }
    listed = true;
    return new Promise((resolve) => {
      options?.signal?.addEventListener("abort", () => resolve(aborted(method)), { once: true });
      void answered.then(() => resolve(list()));
    });
  };
  const { release } = one.account.provider;
  one.account.provider.release = (ref, how) => (order.push("delete"), release(ref, how));
  const put = one.disk.putObject.bind(one.disk);
  let saving;
  one.disk.putObject = async (path, ...rest) => {
    if (path.endsWith("late.log")) {
      order.push("save");
      await new Promise((resolve) => (saving = resolve));
    }
    return put(path, ...rest);
  };
  const claimed = await one.claim(3, { log: (line) => void lines.push(line) }, { holder: RUNNER_A });
  // What the run's tools hand their computer's client: nothing more once the step is given up.
  const handed = [];
  const under = claimed.computer.computer.client;
  const hand = under.call.bind(under);
  under.call = (method, ...rest) => (handed.push(method), hand(method, ...rest));
  const tools = await runTools(archilWorkspace(one.disk, RUN_ROOT), claimed.computer, { mode: 2, context: BACKGROUND_CONTEXT, signal: new AbortController().signal });
  const holds = new SpecHolds();
  holds.logTo((line) => void lines.push(line));
  const part = way(order);
  holds.hold({ ...part, computer: heldOf(part, claimed), stillHolds: () => true, tools });
  // The run used its sandbox before its end: attached there on the real clock.
  await tools.hands.processes.list();
  ending = true;
  const from = Date.now();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: from });
  let outcome;
  void holds.release(SHUTDOWN).then((given) => void (outcome = given));
  await turned(() => listed, "the list of processes is asked for");
  const advance = async (ms) => {
    for (let left = ms; left > 0; left -= 50) {
      t.mock.timers.tick(Math.min(left, 50));
      for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    }
  };
  /** Real time: the program runs on its own. */
  const grown = () => {
    const size = () => (existsSync(written) ? readFileSync(written).length : 0);
    const before = size(), by = process.hrtime.bigint() + 2_000_000_000n;
    while (size() === before && process.hrtime.bigint() < by);
    return size() > before;
  };
  const said = () => lines.filter((line) => /step before .*computer was let go failed|tools' end failed/.test(line));
  /** Written just before the limit, so only a save after the step finds it (a signal sent through the run's synced folder
   *  has a sync of its own). */
  const write = () => one.account.computer.plant.file("/workspace/late.log", "written before the shutdown\n");
  return { one, order, signals, handed, advance, answerList, write, running, grown, said, saved: () => saving(), outcome: () => outcome };
}

/** The save held open long past every wait of the tools' end: the program goes on writing, and nothing more is sent. Then
 *  the save and the delete. */
async function undisturbed(run, sent, handedBefore) {
  await turned(() => run.order.includes("save"), "the save begins at the limit");
  await run.advance(10_000);
  assert.deepEqual(run.signals, sent, "nothing is sent to a step given up");
  assert.ok(run.running() && run.grown(), "the command writes on while the folder is saved");
  assert.deepEqual(run.handed.slice(handedBefore), [], "nothing more is handed to the computer's client");
  run.saved();
  await turned(() => run.outcome() !== undefined, "released once the save landed");
  assert.deepEqual(run.outcome(), { kind: "released" });
  assert.equal(text(run.one.disk.files.get(`${RUN_ROOT}/late.log`)), "written before the shutdown\n");
  assert.deepEqual([run.order.filter((step) => step !== "checkout"), deletes(run.one.account), run.signals], [["save", "delete"], ["c1"], sent]);
  assert.equal(run.said().length, 1, run.said().join("\n"));
}

for (const [what, way] of [["a park that keeps nothing", () => ({})], ...WAYS]) {
  test(`${what}: a list of processes that comes only after the 5 s signals nothing, and the save and the delete go on`, { timeout: 15_000 }, async (t) => {
    const run = await endedByRunTools(t, way);
    await run.advance(STEP_LIMIT_MS - 50);
    run.write();
    const handed = run.handed.length;
    await run.advance(50);
    await turned(() => run.order.includes("save"), "the save begins at the limit");
    run.answerList();
    await undisturbed(run, [], handed);
  });

  test(`${what}: a step given up between TERM and KILL sends no KILL: the command writes on while the folder is saved`, { timeout: 15_000 }, async (t) => {
    const run = await endedByRunTools(t, way);
    await run.advance(4_000);
    run.answerList();
    await run.advance(STEP_LIMIT_MS - 4_000 - 50);
    assert.deepEqual([run.signals, run.order], [["TERM"], []], "TERM sent, and the step still waited for");
    run.write();
    const handed = run.handed.length;
    await run.advance(50);
    await undisturbed(run, ["TERM"], handed);
  });
}

/** A quiet computer let go by `way` while its answer to the run's tools' end is out: at the 5 s, or, with `closing`, cut by
 *  the close right after the call was sent. */
async function quietLetGo(t, way, { closing = false } = {}) {
  const box = await quietBox(t, { hung: (method) => method === "process.list" });
  const cut = new AbortController();
  let asked = false, outcome;
  const holds = new SpecHolds();
  const part = way([]);
  holds.hold({
    ...part,
    computer: heldOf(part, box.claimed),
    stillHolds: () => true,
    ...(closing ? { letGoCut: () => cut.signal, letGoAskMs: () => 500 } : {}),
    tools: { waiting: () => asked, end: () => ((asked = true), box.claimed.computer.computer.client.call("process.list", {})) },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  void holds.release(SHUTDOWN).then((answer) => void (outcome = answer));
  await turned(() => asked, "the tools' end is asked");
  if (closing) cut.abort();
  else t.mock.timers.tick(STEP_LIMIT_MS);
  await turned(() => outcome, "let go");
  t.mock.timers.reset();
  assert.deepEqual(outcome, { kind: "released" });
  return box;
}

for (const [what, way] of WAYS) {
  test(`${what}: a call still out at the 5 s is the computer's silence: it is not pinged, and it is booked up to its last answer`, { timeout: 15_000 }, async (t) => {
    const box = await quietLetGo(t, way);
    assert.deepEqual(box.sent, ["process.list"]);
    toItsLastAnswer(await box.booked());
  });

  test(`${what}: the close's cut of a call still out is no silence of the computer: it is pinged, and it is booked up to its delete`, { timeout: 15_000 }, async (t) => {
    const box = await quietLetGo(t, way, { closing: true });
    assert.deepEqual(box.sent, ["process.list", "ping"]);
    toItsDelete(await box.booked());
  });
}

// A sandbox that dials, handed over at its runner's shutdown (dial-handover.ts). The account is a vendor's whose machines
// dial: one is reached only by the runner that holds it (`on`), once it has dialed there (`dialsAfter` tries of connect).
const DIALS = { setting: { kind: "sandbox", provider: "render" }, groups: ["exec", "files", "processes"], keys: { RENDER_API_KEY: "fake-test-key", RENDER_WORKSPACE_ID: "tea-fake" } };
const FAST = { withinMs: 1_500, pausesMs: [5], deleteAgainMs: 50 };
async function dialingServer(options = {}) {
  const one = await server({ ...DIALS, mode: 2, workspace: archilWorkspace(new FakeArchilDisk(), RUN_ROOT), ...options });
  const line = { on: "runner-a", dialsAfter: 0, bootedMsAgo: 3_600_000, tries: 0, letGo: [] };
  const connect = one.account.provider.connect;
  const connectFrom = (runner) => async (ref) => {
    if (one.account.computers.has(ref.id) && (line.on !== runner || (line.tries += 1) <= line.dialsAfter)) return { ok: false, error: { code: "unreachable", message: `${ref.id} is not dialed in here` } };
    const connected = await connect(ref);
    if (!connected.ok) return connected;
    const client = connected.value.client;
    // The machine's clock and its first program's start, in ticks, as the age read asks for them.
    // A push into a new one is taken as landed (syncedServer).
    const call = async (method, params, opts) => {
      if (method.startsWith("tar.push.")) return { ok: true, value: method === "tar.push.begin" ? { id: "push-1" } : {} };
      if (method === "exec.run" && params.argv?.[2]?.includes("/proc/1/stat")) return { ok: true, value: { exitCode: 0, stdout: Buffer.from(`0 ${line.bootedMsAgo / 10}\n`).toString("base64"), stderr: "" } };
      return client.call(method, params, opts);
    };
    return { ok: true, value: { ...connected.value, client: Object.assign(Object.create(client), { call }) } };
  };
  // One runner's part, over the test's one store: `take` is the store's transaction (dial-handover.test.mjs), its token
  // half here `line.on`.
  const partOf = (holder) => ({
    holder,
    letGo: (machine) => void line.letGo.push([holder.runner, machine]),
    take: async (move, claim) => {
      if (move.from.runner !== line.on || !(await one.store.settings.replaceIf(move.key, move.was, move.value, claim))) return false;
      line.on = holder.runner;
      return true;
    },
  });
  const claim = (epoch, holder, extra = {}, { off = false } = {}) => {
    one.account.provider.connect = connectFrom(holder.runner);
    // A machine a claim makes dials the runner that made it.
    const create = one.account.provider.create.bind(one.account.provider);
    return one.claim(epoch, { reconnect: FAST, ...(off ? {} : { dialHandover: partOf(holder) }), ...extra }, { holder }).finally(() => (one.account.provider.create = create));
  };
  const create = one.account.provider.create;
  let by = "runner-a";
  one.account.provider.create = async (...args) => ((line.on = by), (line.dialsAfter = 0), create(...args));
  return { ...one, line, claimOn: (epoch, holder, extra, how) => ((by = holder.runner), claim(epoch, holder, extra, how)) };
}

test("a sandbox that dials is handed over at its runner's shutdown: the next runner takes the same one, with what runs on it, once it dials there, and the run's end lets it go", async () => {
  const one = await dialingServer();
  const first = await one.claimOn(3, RUNNER_A);
  one.account.computers.get("c1").running = ["postgres"];
  one.clock.now = T0 + 30_000;
  assert.equal(await first.park("shutdown"), true);
  assert.deepEqual(one.line.letGo, [["runner-a", "c1"]]);
  assert.deepEqual(deletes(one.account), []);
  const row = await readKept(one.store.settings, "run-1");
  assert.deepEqual([row.id, row.runner, row.from, row.until], ["c1", undefined, RUNNER_A, T0 + 30_000 + HANDOVER_KEEP_MS]);

  one.clock.now = T0 + 40_000;
  Object.assign(one.line, { tries: 0, dialsAfter: 3 });
  const said = [];
  const next = await one.claimOn(5, RUNNER_B, { hadComputer: async () => true, onConnected: (words) => void said.push(words) });
  assert.ok(one.line.tries > 3, "it waited for the machine's own redial");
  assert.deepEqual(creates(one.account), ["c1"], "no create");
  assert.deepEqual([next.replaced, next.keeps], [undefined, "sandbox"]);
  assert.deepEqual(one.account.computers.get("c1").running, ["postgres"]);
  assert.match(computerReadyWords(said[0]), /It's the same sandbox/);
  assert.equal(await one.store.settings.get(keptKeyOf("run-1")), undefined, "its row is gone");
  // The old claim's late release reaches nothing.
  await first.release();
  assert.deepEqual(deletes(one.account), []);
  one.clock.now = T0 + 90_000;
  await next.release();
  assert.deepEqual(deletes(one.account), ["c1"]);
  assert.deepEqual((await intervalsOf(one)).map((at) => [at.providerId, at.startedAt, at.endedAt]), [["c1", T0, T0 + 90_000]], "one interval over both runners, ended once");
});

test("handed over twice, by the runner that took it too", async () => {
  const one = await dialingServer();
  assert.equal(await (await one.claimOn(3, RUNNER_A)).park("shutdown"), true);
  assert.equal(await (await one.claimOn(5, RUNNER_B, { hadComputer: async () => true })).park("shutdown"), true);
  assert.deepEqual((await readKept(one.store.settings, "run-1")).from, RUNNER_B);
  const last = await one.claimOn(7, RUNNER_A, { hadComputer: async () => true });
  assert.deepEqual([creates(one.account), deletes(one.account), last.replaced], [["c1"], [], undefined]);
  await last.release();
});

for (const [what, spoil] of [
  ["never dials there", (line) => void (line.dialsAfter = Infinity)],
  ["started again meanwhile", (line) => void (line.bootedMsAgo = 1_000)],
]) {
  test(`a handed-over sandbox that ${what} is let go once, and the run goes on on a new one, said so`, async () => {
    const one = await dialingServer();
    assert.equal(await (await one.claimOn(3, RUNNER_A)).park("shutdown"), true);
    one.clock.now = T0 + 20_000;
    one.line.tries = 0;
    spoil(one.line);
    const next = await one.claimOn(5, RUNNER_B, { hadComputer: async () => true });
    assert.deepEqual([creates(one.account), deletes(one.account)], [["c1", "c2"], ["c1"]]);
    assert.ok(next.replaced, "the model is told it is a new one");
    assert.equal((await readKept(one.store.settings, "run-1")).ended, true, "its row says it ended");
    await next.release();
    assert.deepEqual(deletes(one.account), ["c1", "c2"]);
    assert.ok((await intervalsOf(one)).every((at) => at.endedAt !== null), "both ended");
  });
}

test("a handed-over sandbox nobody claims is ended after 2 minutes by any runner's janitor, not before", async () => {
  const one = await dialingServer();
  assert.equal(await (await one.claimOn(3, RUNNER_A)).park("shutdown"), true);
  one.clock.now = T0 + HANDOVER_KEEP_MS - 1;
  assert.deepEqual((await one.janitor({ self: RUNNER_B })).ended, []);
  one.clock.now = T0 + HANDOVER_KEEP_MS;
  assert.deepEqual(await one.janitor({ self: RUNNER_B }), { ended: ["c1"], failed: [] });
  assert.deepEqual(deletes(one.account), ["c1"]);
  assert.deepEqual((await intervalsOf(one)).map((at) => at.endedAt), [T0 + HANDOVER_KEEP_MS]);
});

// One record per computer over two runners: each books its own part, and nothing twice.
for (const moved of [true, false]) {
  test(`a handed-over sandbox's time is booked once: ${moved ? "each runner books its own part" : "a hand-over that fails leaves what was booked, and the new one's time has its own record"}`, async () => {
    const one = await dialingServer();
    const { ledger, admits, settles } = ledgerOf();
    const env = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_RENDER: "0.00001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_RENDER: "0.000002" };
    const [a, b] = [ticker(), ticker()];
    const records = async () => (await intervalsOf(one)).map((row) => [row.providerId, row.startedAt, row.endedAt, row.bookedMs]);
    const first = await one.claimOn(3, RUNNER_A, { spec: SIZED, compute: { ledger, env, every: a.every } });
    one.clock.now = T0 + 300_000;
    await a.tick();
    assert.deepEqual(await records(), [["c1", T0, null, 300_000]], "before");
    one.clock.now = T0 + 330_000;
    assert.equal(await first.park("shutdown"), true);
    assert.deepEqual(await records(), [["c1", T0, null, 330_000]], "at the stop: booked up to it, still open");
    const atStop = bookings(admits);
    assert.deepEqual(atStop, [["vcpu", 0.006], ["memory", 0.0024], ["vcpu", 0.0006], ["memory", 0.00024]]);

    one.clock.now = T0 + 350_000;
    // The old runner's tick, late: its meter stopped with the hand-over.
    await a.tick();
    Object.assign(one.line, { tries: 0, dialsAfter: moved ? 2 : Infinity });
    const next = await one.claimOn(5, RUNNER_B, { hadComputer: async () => true, spec: SIZED, compute: { ledger, env, every: b.every } });
    assert.deepEqual(bookings(admits), atStop, "the take itself books nothing");
    assert.deepEqual(await records(), moved ? [["c1", T0, null, 330_000]] : [["c1", T0, T0 + 350_000, 330_000], ["c2", T0 + 350_000, null, 0]]);

    one.clock.now = T0 + 400_000;
    await next.release();
    await b.settle();
    // The next runner's own 50 s, on c1's record or on the new one's.
    assert.deepEqual(bookings(admits), [...atStop, ["vcpu", 0.001], ["memory", 0.0004]]);
    assert.deepEqual(await records(), moved ? [["c1", T0, T0 + 400_000, 380_000]] : [["c1", T0, T0 + 350_000, 330_000], ["c2", T0 + 350_000, T0 + 400_000, 50_000]]);
    const holds = admits.filter((one) => one.hold).map((one) => one.id);
    assert.ok(holds.every((id) => settles.some(([settled, usd, back]) => settled === id && usd === 0 && back)), "every hold given back");
  });
}

test("a sandbox whose folder did not reach the disk at the stop is handed over as any other: the next runner has the same one and saves its folder whole", async () => {
  const disk = new FakeArchilDisk();
  const one = await dialingServer({ workspace: archilWorkspace(disk, RUN_ROOT) });
  const first = await one.claimOn(3, RUNNER_A);
  one.account.computer.plant.file("/workspace/late.log", "x");
  const put = disk.putObject;
  disk.putObject = async () => { throw new FakeDiskError(503, "ServiceUnavailable", "the disk is away"); };
  assert.equal((await first.finalSync.sync()).ok, false);
  disk.putObject = put;
  assert.equal(await first.park("shutdown"), true);
  assert.deepEqual(deletes(one.account), []);
  const next = await one.claimOn(5, RUNNER_B, { hadComputer: async () => true });
  assert.deepEqual([creates(one.account), next.savedWhole], [["c1"], "c1"]);
  assert.equal(disk.files.has(`${RUN_ROOT}/late.log`), true);
  await next.release();
});

test("a next runner without the switch never drives a handed-over sandbox: it lets it go and makes its own", async () => {
  const one = await dialingServer();
  assert.equal(await (await one.claimOn(3, RUNNER_A)).park("shutdown"), true);
  const next = await one.claimOn(5, RUNNER_B, { hadComputer: async () => true }, { off: true });
  assert.deepEqual([creates(one.account), deletes(one.account)], [["c1", "c2"], ["c1"]]);
  assert.ok(next.replaced);
  await next.release();
});

test("without the switch a sandbox that dials goes at its runner's shutdown, as at the run's end", async () => {
  const one = await dialingServer();
  const first = await one.claimOn(3, RUNNER_A, {}, { off: true });
  assert.equal(await first.park("shutdown"), false);
  assert.deepEqual([deletes(one.account), one.line.letGo], [["c1"], []]);
  assert.equal(await one.store.settings.get(keptKeyOf("run-1")), undefined);
});

test("a claim cut while it waits for a handed-over sandbox leaves it to the run's next claim", async () => {
  const one = await dialingServer();
  assert.equal(await (await one.claimOn(3, RUNNER_A)).park("shutdown"), true);
  Object.assign(one.line, { tries: 0, dialsAfter: Infinity });
  const stop = new AbortController();
  setTimeout(() => stop.abort(new Error("the runner stops")), 100);
  await assert.rejects(one.claimOn(5, RUNNER_B, { hadComputer: async () => true, signal: stop.signal }));
  assert.deepEqual(deletes(one.account), []);
  const row = await readKept(one.store.settings, "run-1");
  assert.deepEqual([row.from, row.taking], [RUNNER_B, undefined], "its mark is off, and the row names the runner whose the token is now");
  assert.deepEqual(one.line.letGo.at(-1), ["runner-b", "c1"]);
  Object.assign(one.line, { tries: 0, dialsAfter: 1 });
  const next = await one.claimOn(6, RUNNER_A, { hadComputer: async () => true });
  assert.deepEqual([creates(one.account), next.replaced], [["c1"], undefined]);
  await next.release();
  assert.deepEqual(deletes(one.account), ["c1"]);
});

test("a box kept at a shutdown is driven by the newest claim alone: the shutting claim's connection closes at the keep and its late release lets nothing go, and a claim the run moved past before its take-back never attaches it", async () => {
  const key = keptKeyOf("run-1");
  const one = await syncedServer();
  const first = await one.claim(3, {}, { holder: RUNNER_A });
  assert.equal(await first.park("shutdown"), true);
  assert.ok(one.account.calls.some(([verb, id]) => verb === "close" && id === "c1"), "the shutting claim's connection closed at the keep");
  const written = await one.store.settings.get(key);
  one.clock.now = T0 + 5_000;
  // A claim at epoch 5 starts; before it marks the row, the run is claimed again at epoch 6 (its lease ran out).
  const stale = one.claim(5, { hadComputer: async () => true });
  one.store.runs.take("run-1", 6);
  await assert.rejects(stale, Fenced, "the claim the run moved past ends at its refused take");
  assert.equal(JSON.stringify(await one.store.settings.get(key)), JSON.stringify(written), "the row as the keep wrote it");
  assert.deepEqual(one.account.calls.filter(([verb, id]) => (verb === "attach" || verb === "release") && id === "c1"), [], "never attached nor let go by the claim the run moved past");
  assert.deepEqual(creates(one.account), ["c1"], "nor did it make one");
  const newest = await one.claim(6, { hadComputer: async () => true }, { holder: RUNNER_B });
  assert.equal(newest.replaced, undefined, "the newest claim took it back");
  assert.ok(one.account.calls.some(([verb, id]) => verb === "attach" && id === "c1"));
  await first.release();
  assert.deepEqual(deletes(one.account).filter((id) => id === "c1"), [], "the shutting claim's late release lets nothing go");
  await newest.release();
  assert.deepEqual(deletes(one.account).filter((id) => id === "c1"), ["c1"], "the newest claim's end does");
});

// The race's other order: the newest claim has taken the kept box back (its row gone) before a claim the run moved past
// starts. That claim finds no row, and its release of the older claims' computers would read the box (still labelled with
// the keeping claim's epoch, below its own) as one: each such release asks the store first (fencedReleases), so it is
// refused (Fenced) and lets nothing go, at a shutdown's keep and a park's alike.
for (const cause of ["shutdown", "approval"]) {
  test(`a claim the run moved past, started after the newest claim took the ${cause} keep's box back, neither attaches nor deletes it, nor makes one: only the newest claim's end lets the box go`, async () => {
    const one = await syncedServer();
    const first = await one.claim(3, {}, { holder: RUNNER_A });
    assert.equal(await first.park(cause), true);
    one.clock.now = T0 + 5_000;
    const newest = await one.claim(6, { hadComputer: async () => true }, { holder: RUNNER_B });
    assert.equal(newest.replaced, undefined, "the newest claim took c1 back");
    const attached = one.account.calls.filter(([verb, id]) => verb === "attach" && id === "c1").length;
    // A claim at epoch 5, the store's run already at 6: its take of the run is the stale one, so the run is left as it is.
    const take = one.store.runs.take;
    one.store.runs.take = () => {};
    // Its sandbox's first make (the claim's first call of it) is refused there, before any create.
    await assert.rejects(one.claim(5, { hadComputer: async () => true }, { holder: RUNNER_A }));
    one.store.runs.take = take;
    assert.equal(one.account.calls.filter(([verb, id]) => verb === "attach" && id === "c1").length, attached, "never attached by the claim the run moved past");
    assert.deepEqual(deletes(one.account), [], "nothing deleted: c1 is the newest claim's");
    assert.deepEqual(creates(one.account), ["c1"], "nor anything made");
    await first.release();
    assert.deepEqual(deletes(one.account), [], "nor by the keeping claim's late release");
    await newest.release();
    assert.deepEqual(deletes(one.account), ["c1"], "only the newest claim's end lets it go");
  });
}

test("leak (b): another runner's janitor leaves a kept row pinned to a runner still there, whatever its time; that runner's own janitor ends it, and once it is gone any janitor does", async () => {
  const one = await server(SANDBOX);
  await (await one.claim(3, {}, { holder: RUNNER_A })).park("approval");
  const key = keptKeyOf("run-1");
  // As this build's park writes it; put raw, so a janitor with no pin rule fails on its own pass alone.
  const row = { ...(await one.store.settings.get(key)), ...RUNNER_A };
  await one.store.settings.put(key, row);
  const live = [{ ...RUNNER_A, refused: null }];
  const runners = { live: async () => live };
  one.clock.now = T0 + KEEP_MS + 60_000;
  // runner-b's janitor: only runner-a's engine has the container, so a delete from here finds nothing, reads as done,
  // marks the row ended, and runner-a's own timer then finds it ended and deletes nothing: the container leaks.
  assert.deepEqual(await one.janitor({ self: RUNNER_B, runners }), { ended: [], failed: [] }, "runner-b's janitor leaves runner-a's row");
  assert.deepEqual(deletes(one.account), [], "nothing deleted from runner-b");
  assert.deepEqual(await one.store.settings.get(key), row, "the row as runner-a's park left it");
  assert.deepEqual(await one.janitor({ self: RUNNER_A, runners }), { ended: ["c1"], failed: [] }, "runner-a's own janitor ends it at its time");
  assert.deepEqual(deletes(one.account), ["c1"]);

  const gone = await server(SANDBOX);
  await (await gone.claim(3, {}, { holder: RUNNER_A })).park("approval");
  await gone.store.settings.put(key, { ...(await gone.store.settings.get(key)), ...RUNNER_A });
  gone.clock.now = T0 + KEEP_MS;
  assert.deepEqual(await gone.janitor({ self: RUNNER_B, runners: { live: async () => [] } }), { ended: ["c1"], failed: [] }, "runner-a gone: any runner's janitor ends it as before");
  const failing = await server(SANDBOX);
  await (await failing.claim(3, {}, { holder: RUNNER_A })).park("approval");
  await failing.store.settings.put(key, { ...(await failing.store.settings.get(key)), ...RUNNER_A });
  failing.clock.now = T0 + KEEP_MS;
  assert.deepEqual(await failing.janitor({ self: RUNNER_B, runners: { live: async () => { throw new Error("store down"); } } }), { ended: [], failed: [] }, "the runners unread: the pinned row is left for a later pass, never ended blind");
});

test("runner-b's full janitor pass, after runner-b ended runner-a's parked run, deletes runner-a's kept machine in its provider sweep on a provider both runners list (the run is over, so the machine has no user) and leaves the row to runner-a, whose own pass finds it gone and removes it", async () => {
  // runner-a parked the run with its machine kept; runner-b then ended the run (a person's stop, ends-only): the run is
  // final, the row still runner-a's, inside its keep.
  const parkedThenStopped = async () => {
    const one = await server(SANDBOX);
    await (await one.claim(3, {}, { holder: RUNNER_A })).park("approval");
    one.store.runs.set("run-1", "stopped");
    one.clock.now = T0 + 60_000;
    return one;
  };
  const key = keptKeyOf("run-1");
  const one = await parkedThenStopped();
  const row = await one.store.settings.get(key);
  assert.deepEqual([row?.runner, row?.incarnation], ["runner-a", "inc-a"], "the park pinned it to runner-a");
  const logged = await one.pass({ self: RUNNER_B, runners: { live: async () => [{ ...RUNNER_A, refused: null }] } });
  // The kept pass leaves the row to runner-a; the provider sweep lists the same machine, its run over, and ends it.
  assert.deepEqual(deletes(one.account), ["c1"], `runner-b's provider sweep deletes the stopped run's machine: ${JSON.stringify(logged)}`);
  assert.equal(one.account.computers.has("c1"), false, "nothing left billing for a run that is over");
  assert.deepEqual(await one.store.settings.get(key), { ...row, ended: true }, "its row marked ending before the delete, so no claim takes the machine back mid-delete, and ended once the delete took it, so the run's next park writes its own keep");
  // runner-a's own pass: its delete reads not_found, as good as done, and the row goes, the run being over.
  await one.pass({ self: RUNNER_A, runners: { live: async () => [{ ...RUNNER_A, refused: null }] } });
  assert.equal(await one.store.settings.get(key), undefined, "runner-a's own pass removes its row, the run being over");

  // runner-a gone (its word stale): runner-b's pass ends it as before, once.
  const gone = await parkedThenStopped();
  await gone.pass({ self: RUNNER_B, runners: { live: async () => [] } });
  assert.deepEqual(deletes(gone.account), ["c1"], "runner-a gone: runner-b's pass ends it");
  assert.equal(await gone.store.settings.get(key), undefined);
  // runner-a restarted under its name (a new incarnation): the machine is no live process's, and goes the same way.
  const again = await parkedThenStopped();
  await again.pass({ self: RUNNER_B, runners: { live: async () => [{ runner: "runner-a", incarnation: "inc-a2", refused: null }] } });
  assert.deepEqual(deletes(again.account), ["c1"], "runner-a's new incarnation: runner-b's pass ends it");

  // The kept rows' list unread: the kept pass says so, and the provider sweep, which reads only each machine's own run's
  // row, still marks and ends the stopped run's machine (runner-a there or not), never skipping a provider for it.
  const unread = await parkedThenStopped();
  unread.store.settings.all = async () => {
    throw new Error("the store did not answer");
  };
  const said = await unread.pass({ self: RUNNER_B, runners: { live: async () => [{ ...RUNNER_A, refused: null }] } });
  assert.deepEqual(deletes(unread.account), ["c1"], `the kept rows unread: the provider sweep still ends the stopped run's machine: ${JSON.stringify(said)}`);
  assert.ok(said.some((line) => line.startsWith("the computer janitor could not end a computer kept at a park: the kept computers could not be read")), JSON.stringify(said));
  assert.ok(!said.some((line) => line.startsWith("the computer janitor could not sweep docker's computers")), JSON.stringify(said));
});

// One meaning of "still there" for a kept machine's runner (store.ts KEPT_PREFIX): its runners row seen within the
// staleness under the row's incarnation, refusing claims or not. A refusal frees the run for any runner's claim; it never
// frees the machine for another runner's janitor, since the refusing runner is still there to end it.
test("a kept machine's runner that is still there but refusing claims still holds it: another runner's janitor, kept pass and full pass alike, leaves its row (and, while its run is not over, its machine), and its own pass ends it", async () => {
  const refusing = { live: async () => [{ ...RUNNER_A, refused: "draining" }] };
  const key = keptKeyOf("run-1");
  const due = await server(SANDBOX);
  await (await due.claim(3, {}, { holder: RUNNER_A })).park("approval");
  const row = await due.store.settings.get(key);
  due.clock.now = T0 + KEEP_MS + 60_000;
  assert.deepEqual(await due.janitor({ self: RUNNER_B, runners: refusing }), { ended: [], failed: [] }, "runner-b's kept pass leaves the refusing runner-a's row past its time");
  assert.deepEqual(await due.store.settings.get(key), row, "its row as runner-a's park left it");
  assert.deepEqual(deletes(due.account), [], "nothing deleted from runner-b");
  assert.deepEqual(await due.janitor({ self: RUNNER_A, runners: refusing }), { ended: ["c1"], failed: [] }, "runner-a's own kept pass ends it at its time, refusing or not");

  const stopped = await server(SANDBOX);
  await (await stopped.claim(3, {}, { holder: RUNNER_A })).park("approval");
  stopped.store.runs.set("run-1", "stopped");
  stopped.clock.now = T0 + 60_000;
  const stoppedRow = await stopped.store.settings.get(key);
  const logged = await stopped.pass({ self: RUNNER_B, runners: refusing });
  // The run is over, so its machine has no user: the provider sweep ends it from any runner. The row stays runner-a's.
  assert.deepEqual(deletes(stopped.account), ["c1"], `runner-b's provider sweep ends the stopped run's machine: ${JSON.stringify(logged)}`);
  assert.deepEqual(await stopped.store.settings.get(key), { ...stoppedRow, ended: true }, "runner-b's kept pass leaves the refusing runner-a's row, and its provider sweep marks it ending before the delete and ended after it");
  await stopped.pass({ self: RUNNER_A, runners: refusing });
  assert.equal(await stopped.store.settings.get(key), undefined, "runner-a's own pass removes its row, the run being over");
});

test("a Docker sandbox's park names the runner that claimed it and its incarnation; a resume by another runner that cannot reach it makes a new one, said lost with that runner and naming none", async () => {
  const one = await server(SANDBOX);
  await (await one.claim(3, {}, { holder: RUNNER_A })).park("approval");
  assert.deepEqual(await readKept(one.store.settings, "run-1"), { provider: "docker", kind: "sandbox", id: "c1", name: "c1", epoch: 3, until: T0 + KEEP_MS, folder: "bind", ...RUNNER_A, started: STARTED, ...BY_SERVER }, "pinned to runner-a, this process");
  // runner-a is gone (the claim rule let runner-b have the run), and its engine with the container: runner-b's finds none.
  one.account.computers.delete("c1");
  one.clock.now = T0 + 60_000;
  const said = [];
  const resumed = await one.claim(5, { hadComputer: async () => true, onConnected: (words) => void said.push(words) }, { holder: RUNNER_B });
  assert.deepEqual(creates(one.account), ["c1", "c2"], "a new sandbox");
  assert.deepEqual(resumed.replaced, { kind: "sandbox", lost: true });
  assert.equal(said.length, 1, "said once");
  assert.equal(computerReadyWords(said[0]), "The sandbox is ready: Linux (amd64), from Docker. The sandbox wasn't kept: the runner that kept it is gone. It's a new sandbox: the one before is gone, with what was on it.");
  await resumed.release();
});

test("a resume whose clock read fails before it takes a kept row pinned to another runner says neither that runner is gone nor that it ends it: who is there was never read, so a plain new one", async () => {
  for (const runners of [{ live: async () => [{ ...RUNNER_A, refused: "draining" }] }, { live: async () => [] }]) {
    const one = await server(SANDBOX);
    await (await one.claim(3, {}, { holder: RUNNER_A })).park("approval");
    one.account.computers.delete("c1");
    one.clock.now = T0 + 60_000;
    // The store's clock does not answer for the resume's claim: its take never runs.
    const clock = one.store.sealedKeys.clock;
    one.store.sealedKeys.clock = async () => {
      throw new Error("the store's clock did not answer");
    };
    const said = [];
    const resumed = await one.claim(5, { hadComputer: async () => true, onConnected: (words) => void said.push(words) }, { holder: RUNNER_B }, runners);
    one.store.sealedKeys.clock = clock;
    assert.deepEqual(resumed.replaced, { kind: "sandbox" }, `neither lost nor elsewhere: ${JSON.stringify(resumed.replaced)}`);
    assert.equal(computerReadyWords(said[0]), "The sandbox is ready: Linux (amd64), from Docker. It's a new sandbox: the one before is gone, with what was on it.");
    await resumed.release();
  }
});

// A park after a claim went on without a kept machine pinned to another runner (keepKept): never over that runner's row
// while it is there, which its end compares; the park's own machine then goes as at the run's end.
test("a park never writes over a kept row pinned to another runner still there: it keeps nothing, its own machine goes as at the run's end, and that row is left ending for its runner's end; once that runner is gone, the park's row replaces it", async () => {
  const key = keptKeyOf("run-1");
  const refusing = { live: async () => [{ ...RUNNER_A, refused: "draining" }] };
  /** run-1 parked by runner-a, then claimed by runner-b reading `runners`: runner-a's container is on its own engine, so
   *  runner-b's finds none and makes c2. */
  const reclaimed = async (runners) => {
    const one = await server(SANDBOX);
    await (await one.claim(3, {}, { holder: RUNNER_A })).park("approval");
    const atPark = await readKept(one.store.settings, "run-1");
    const written = await one.store.settings.get(key);
    one.account.computers.delete("c1");
    one.clock.now = T0 + 60_000;
    const said = [];
    const resumed = await one.claim(5, { hadComputer: async () => true, onConnected: (words) => void said.push(words) }, { holder: RUNNER_B }, runners);
    assert.deepEqual(creates(one.account), ["c1", "c2"], "runner-b went on on a new sandbox");
    assert.equal(said.length, 1, "said once");
    return { one, atPark, written, resumed, said };
  };

  // runner-a there: runner-b gave its row back marked ending, said so, and its park leaves the row so.
  const there = await reclaimed(refusing);
  assert.deepEqual(there.resumed.replaced, { kind: "sandbox", elsewhere: true });
  assert.equal(computerReadyWords(there.said[0]), "The sandbox is ready: Linux (amd64), from Docker. The sandbox wasn't kept: another runner kept it and couldn't take the run, so that runner ends it. It's a new sandbox; nothing on the one before comes with it.");
  assert.equal(JSON.stringify(await there.one.store.settings.get(key)), JSON.stringify({ ...there.written, ending: true }), "runner-a's row given back, marked ending");
  assert.equal(await there.resumed.park("approval"), false, "runner-b's park keeps nothing");
  assert.equal(JSON.stringify(await there.one.store.settings.get(key)), JSON.stringify({ ...there.written, ending: true }), "runner-a's row stands");
  assert.deepEqual(deletes(there.one.account), ["c2"], "runner-b's own sandbox went as at the run's end: nothing left with no row");
  assert.equal(await endKept(there.one.store.settings, "run-1", there.atPark, async () => {}), true, "runner-a's end at its time still finds its row, and ends it");
  assert.equal((await readKept(there.one.store.settings, "run-1")).ended, true);

  // runner-a there, its row as its park wrote it (a claim that never took it back): the park marks it ending, so no claim
  // takes that machine back as the run's, and runner-a's end still finishes it.
  const untaken = await reclaimed(refusing);
  await untaken.one.store.settings.put(key, untaken.written);
  assert.equal(await untaken.resumed.park("approval"), false, "runner-b's park keeps nothing");
  assert.equal(JSON.stringify(await untaken.one.store.settings.get(key)), JSON.stringify({ ...untaken.written, ending: true }), "runner-a's row, marked ending");
  assert.deepEqual(deletes(untaken.one.account), ["c2"]);
  assert.equal(await endKept(untaken.one.store.settings, "run-1", untaken.atPark, async () => {}), true, "runner-a's end finishes it");

  // runner-a gone: its row (left as its park wrote it) is replaced by runner-b's park, as before.
  const gone = await reclaimed({ live: async () => [] });
  assert.deepEqual(gone.resumed.replaced, { kind: "sandbox", lost: true }, "lost with its runner, said so");
  assert.equal(JSON.stringify(await gone.one.store.settings.get(key)), JSON.stringify({ ...gone.written, ending: true }), "runner-a gone: its row back all the same, marked ending, for any janitor to end");
  await gone.one.store.settings.put(key, gone.written);
  assert.equal(await gone.resumed.park("approval"), true, "runner-b's park keeps its sandbox");
  assert.deepEqual(await readKept(gone.one.store.settings, "run-1"), { provider: "docker", kind: "sandbox", id: "c2", name: "c2", epoch: 5, until: T0 + 60_000 + KEEP_MS, folder: "bind", ...RUNNER_B, started: STARTED, ...BY_SERVER }, "runner-b's row replaced runner-a's");
  assert.deepEqual(deletes(gone.one.account), [], "nothing deleted at the park");
  await gone.resumed.release();
});

test("a park never writes over a kept row marked ending, though the runner it names is gone: it keeps nothing, its own machine goes as at the run's end, and the row stays for that runner's next process or any janitor to end", async () => {
  const key = keptKeyOf("run-1");
  const one = await server(SANDBOX);
  await (await one.claim(3, {}, { holder: RUNNER_A })).park("approval");
  const atPark = await readKept(one.store.settings, "run-1");
  const written = await one.store.settings.get(key);
  // runner-a's container is on its own engine: runner-b's lists none of it, and runner-a is gone.
  one.account.computers.delete("c1");
  one.clock.now = T0 + 60_000;
  const resumed = await one.claim(5, { hadComputer: async () => true }, { holder: RUNNER_B }, { live: async () => [] });
  assert.deepEqual(resumed.replaced, { kind: "sandbox", lost: true });
  assert.equal(JSON.stringify(await one.store.settings.get(key)), JSON.stringify({ ...written, ending: true }), "runner-a's row back, marked ending");
  assert.equal(await resumed.park("approval"), false, "runner-b's park keeps nothing over the ending row");
  assert.equal(JSON.stringify(await one.store.settings.get(key)), JSON.stringify({ ...written, ending: true }), "the ending row stands: the only record of runner-a's machine");
  assert.deepEqual(deletes(one.account), ["c2"], "runner-b's own sandbox went as at the run's end: nothing left with no row");
  assert.equal(await endKept(one.store.settings, "run-1", atPark, async () => {}), true, "runner-a's next process ends it at its time");
});

// A claim that took a kept row pinned to another runner and could not reach its machine puts the row back marked ending
// whatever its read of who is there says: that read can say gone for a runner still running (its word late), whose own
// end at its time must still find its row.
test("a claim that can't reach a kept machine pinned to another runner puts its row back marked ending though its read says that runner is gone: a runner whose word was only late still ends its machine at its time", async () => {
  const key = keptKeyOf("run-1");
  const one = await server(SANDBOX);
  await (await one.claim(3, {}, { holder: RUNNER_A })).park("approval");
  const atPark = await readKept(one.store.settings, "run-1");
  const written = await one.store.settings.get(key);
  // runner-a's container is on its own engine: runner-b's lists none of it.
  const onA = one.account.computers.get("c1");
  one.account.computers.delete("c1");
  one.clock.now = T0 + 60_000;
  const said = [];
  const resumed = await one.claim(5, { hadComputer: async () => true, onConnected: (words) => void said.push(words) }, { holder: RUNNER_B }, { live: async () => [] });
  one.account.computers.set("c1", onA);
  assert.deepEqual(resumed.replaced, { kind: "sandbox", lost: true }, "said lost, as the read said");
  assert.equal(JSON.stringify(await one.store.settings.get(key)), JSON.stringify({ ...written, ending: true }), "the row back, marked ending, though the read said its runner was gone");
  // runner-a was there all along: its end at its time finds its row and ends its machine.
  const ended = [];
  assert.equal(await endKept(one.store.settings, "run-1", atPark, async () => void ended.push(atPark.id)), true, "runner-a's end finds its row");
  assert.deepEqual(ended, ["c1"]);
  assert.equal((await readKept(one.store.settings, "run-1")).ended, true);
  await resumed.release();
});

/** Fails the next `times` writes of a kept row marked ending (a give-back's), as a store that does not answer them:
 *  Infinity fails every one. Answers the restore. */
function failEndingWrites(one, times) {
  const { settings } = one.store;
  const { putIfAbsent, replaceIf } = settings;
  let left = times;
  const fails = (value) => value?.ending === true && left > 0 && ((left -= 1), true);
  settings.putIfAbsent = async (key, value, ...rest) => {
    if (fails(value)) throw new Error("the store did not answer");
    return putIfAbsent(key, value, ...rest);
  };
  settings.replaceIf = async (key, was, value, ...rest) => {
    if (fails(value)) throw new Error("the store did not answer");
    return replaceIf(key, was, value, ...rest);
  };
  return () => Object.assign(settings, { putIfAbsent, replaceIf });
}

/** The vendor's next attach waits until `release()`: `reached` resolves once one is waiting. Later ones answer at once. */
function holdNextAttach(one) {
  const attach = one.account.provider.attach;
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let reachedIt;
  const reached = new Promise((resolve) => (reachedIt = resolve));
  let next = true;
  one.account.provider.attach = async (...args) => {
    if (next) {
      next = false;
      reachedIt();
      await gate;
    }
    return attach(...args);
  };
  return { reached, release: () => release() };
}

// A claim that takes a kept row back marks it taking instead of removing it: the row is there until the claim either
// holds the machine (the mark taken off) or goes on without it (the mark turned ending). A give-back the store fails is
// tried again; one that never lands leaves the row marked taking, which is ended at its time as any row, so the machine
// is never left running with no row to end it.
test("a claim that can't reach a kept machine pinned to another runner tries its give-back again when the store fails it: the row reads ending, said so, and that runner's end at its time ends the machine", async () => {
  const key = keptKeyOf("run-1");
  const one = await server(SANDBOX);
  await (await one.claim(3, {}, { holder: RUNNER_A })).park("approval");
  const atPark = await readKept(one.store.settings, "run-1");
  const written = await one.store.settings.get(key);
  const onA = one.account.computers.get("c1");
  one.account.computers.delete("c1");
  one.clock.now = T0 + 60_000;
  const restore = failEndingWrites(one, 1);
  const resumed = await one.claim(5, { hadComputer: async () => true }, { holder: RUNNER_B }, { live: async () => [{ ...RUNNER_A, refused: "draining" }] });
  restore();
  one.account.computers.set("c1", onA);
  assert.equal(JSON.stringify(await one.store.settings.get(key)), JSON.stringify({ ...written, ending: true }), "the give-back, tried again, put the row back marked ending");
  assert.deepEqual(resumed.replaced, { kind: "sandbox", elsewhere: true }, "said that runner ends it, its row there to end");
  const ended = [];
  assert.equal(await endKept(one.store.settings, "run-1", atPark, async () => void ended.push(atPark.id)), true, "runner-a's end at its time finds its row");
  assert.deepEqual(ended, ["c1"]);
  await resumed.release();
});

test("a give-back the store never takes leaves the row marked taking, never gone: the new machine's words say neither that runner ends it nor that it is gone, and that runner's end at its time still ends the machine", async () => {
  const key = keptKeyOf("run-1");
  const one = await server(SANDBOX);
  await (await one.claim(3, {}, { holder: RUNNER_A })).park("approval");
  const atPark = await readKept(one.store.settings, "run-1");
  const written = await one.store.settings.get(key);
  const onA = one.account.computers.get("c1");
  one.account.computers.delete("c1");
  one.clock.now = T0 + 60_000;
  const restore = failEndingWrites(one, Infinity);
  const resumed = await one.claim(5, { hadComputer: async () => true }, { holder: RUNNER_B }, { live: async () => [{ ...RUNNER_A, refused: "draining" }] });
  restore();
  one.account.computers.set("c1", onA);
  assert.equal(JSON.stringify(await one.store.settings.get(key)), JSON.stringify({ ...written, taking: 5 }), "the row is there, marked taking by the claim at epoch 5");
  assert.deepEqual(resumed.replaced, { kind: "sandbox" }, "its give-back never landed: no word of who ends it");
  const ended = [];
  assert.equal(await endKept(one.store.settings, "run-1", atPark, async () => void ended.push(atPark.id)), true, "runner-a's end at its time ends a row marked taking");
  assert.deepEqual(ended, ["c1"]);
  assert.equal((await readKept(one.store.settings, "run-1")).ended, true);
  await resumed.release();
});

test("a give-back late past a later claim's park: that park never writes over the row marked taking, so the give-back still marks it ending and the keeper's end finds it", async () => {
  const key = keptKeyOf("run-1");
  const refusing = { live: async () => [{ ...RUNNER_A, refused: "draining" }] };
  const one = await server(SANDBOX);
  await (await one.claim(3, {}, { holder: RUNNER_A })).park("approval");
  const atPark = await readKept(one.store.settings, "run-1");
  const written = await one.store.settings.get(key);
  const onA = one.account.computers.get("c1");
  one.account.computers.delete("c1");
  one.clock.now = T0 + 60_000;
  // runner-b's attach of runner-a's container hangs; its lease lapses, and runner-c claims, makes c2 and parks.
  const held = holdNextAttach(one);
  const reaching = one.claim(5, { hadComputer: async () => true }, { holder: RUNNER_B }, refusing);
  await held.reached;
  // runner-c reads runner-a gone, so only the mark keeps its park off the row.
  const later = await one.claim(7, {}, { holder: { runner: "runner-c", incarnation: "inc-c" } }, { live: async () => [] });
  assert.equal(await later.park("approval"), false, "runner-c's park keeps nothing over a row another claim is taking back");
  held.release();
  const resumed = await reaching;
  one.account.computers.set("c1", onA);
  assert.equal(JSON.stringify(await one.store.settings.get(key)), JSON.stringify({ ...written, ending: true }), "runner-b's late give-back marked runner-a's row ending");
  assert.ok(deletes(one.account).includes("c2"), "runner-c's own sandbox went at its park, as at the run's end");
  const ended = [];
  assert.equal(await endKept(one.store.settings, "run-1", atPark, async () => void ended.push(atPark.id)), true, "runner-a's end at its time finds its row");
  assert.deepEqual(ended, ["c1"]);
  await resumed.release();
});

test("a keeper's end at its time, come while a claim is reaching the machine, ends it: that claim then never uses it, and goes on on a new one said lapsed", async () => {
  const one = await server(SANDBOX);
  await (await one.claim(3, {}, { holder: RUNNER_A })).park("approval");
  const atPark = await readKept(one.store.settings, "run-1");
  one.clock.now = T0 + 60_000;
  const held = holdNextAttach(one);
  const reaching = one.claim(5, { hadComputer: async () => true }, { holder: RUNNER_B }, { live: async () => [{ ...RUNNER_A, refused: "draining" }] });
  await held.reached;
  one.clock.now = atPark.until;
  const ended = [];
  assert.equal(await endKept(one.store.settings, "run-1", atPark, async () => void ended.push(atPark.id)), true, "runner-a's end finds the row a claim is taking back, and ends it");
  held.release();
  const resumed = await reaching;
  assert.deepEqual(ended, ["c1"]);
  assert.deepEqual(creates(one.account), ["c1", "c2"], "the claim went on on a new sandbox");
  assert.equal(resumed.replaced?.lapsed, true, `said lapsed: ${JSON.stringify(resumed.replaced)}`);
  await resumed.release();
});

// A row given back to a keeper still there (restoreKept) carries its machine's mount credential with it: the claim that
// gave it back takes nothing on and removes nothing, no other runner's janitor touches the row or Archil while the keeper
// is there, and the keeper's own end removes the credential with the machine, up to the row's epoch, never the claim's.
test("Mode 2, a kept Archil desktop given back to its runner still there: the giving claim takes on and removes nothing, another runner's janitor leaves the row and asks Archil nothing, and the keeper's own pass ends it and removes the credentials up to its park's epoch, the later claim's left", async () => {
  const archil = mountUsers();
  const one = await server({ mode: 2, archil });
  await (await one.claim(3)).park();
  const key = keptKeyOf("run-1");
  // Pinned to runner-a, as a park on its engine or hub writes it.
  const written = { ...(await one.store.settings.get(key)), ...RUNNER_A };
  await one.store.settings.put(key, written);
  assert.equal(written.disk, DISK, "the park wrote the credential's disk");
  const there = { live: async () => [{ ...RUNNER_A, refused: "draining" }, { ...RUNNER_B, refused: null }] };
  // runner-a's machine is out of runner-b's reach: runner-b's claim at epoch 6 makes a new one.
  const onA = one.account.computers.get("c1");
  one.account.computers.delete("c1");
  one.clock.now = T0 + 60_000;
  const resumed = await one.claim(6, { hadComputer: async () => true }, { holder: RUNNER_B }, there);
  one.account.computers.set("c1", onA);
  assert.equal(resumed.replaced?.elsewhere, true, `given back to runner-a: ${JSON.stringify(resumed.replaced)}`);
  assert.equal(JSON.stringify(await one.store.settings.get(key)), JSON.stringify({ ...written, ending: true }), "the row back, marked ending, its disk with it");
  assert.deepEqual(one.mounts.steps, [], "the give-back took no credential on and removed none");

  // runner-b's kept pass, before and past the keep's time: the row is runner-a's, its credential too.
  for (const at of [T0 + 60_000, T0 + KEEP_MS + 60_000]) {
    one.clock.now = at;
    assert.deepEqual(await one.janitor({ self: RUNNER_B, runners: there }), { ended: [], failed: [] }, "runner-b's kept pass leaves runner-a's row");
  }
  assert.equal(JSON.stringify(await one.store.settings.get(key)), JSON.stringify({ ...written, ending: true }), "the row as given back");
  assert.deepEqual(archil.requests, [], "runner-b asked Archil nothing");
  // Every credential stands here only because this claim's mint is stubbed. In production the giving claim's first mint
  // removes the run's older epochs on its disk (archil-claim.ts removeOlderMountTokens), the kept machine's with them,
  // before the keeper's pass: fail-closed. What this pins is the keeper's pass alone.
  assert.equal(nicknames(archil).length, 4, "every credential stands");
  assert.deepEqual(deletes(one.account), [], "runner-b deleted nothing");

  // runner-a's own pass ends the machine and removes the credentials up to its park's epoch; runner-b's claim's (6) stands.
  assert.deepEqual(await one.janitor({ self: RUNNER_A, runners: there }), { ended: ["c1"], failed: [] });
  assert.deepEqual(deletes(one.account), ["c1"]);
  assert.equal((await readKept(one.store.settings, "run-1"))?.ended, true);
  assert.deepEqual(nicknames(archil), ["agentrun:run-1:6", "agentrun:run-2:3"], "the kept machine's credentials went with it; the giving claim's stands");
  await resumed.release();
});

test("Mode 2, a run's end that keeps nothing, Archil refusing its credential's remove: the janitor's next pass removes it, not its 24-hour ttl, and asks nothing after", async () => {
  let refuse = false;
  const archil = archilControlFetch({ answer: ({ method }) => (refuse && method === "DELETE" ? { status: 500, body: { error: "Archil is down" } } : undefined) });
  const one = await server({ mode: 2, archil });
  const step = await archilStepOf(one, archil, 3);
  await step.token();
  assert.deepEqual(nicknames(archil), ["agentrun:run-1:3"]);
  const holds = new SpecHolds();
  const logged = [];
  holds.logTo((line) => void logged.push(line));
  holds.hold({ archil: step });
  refuse = true;
  await holds.release();
  assert.ok(logged.some((line) => /mount credential could not be revoked: .*Archil is down/.test(line)), logged.join("\n"));
  assert.deepEqual(nicknames(archil), ["agentrun:run-1:3"], "still at Archil");
  refuse = false;
  one.store.runs.set("run-1", "completed");
  const swept = await one.janitor();
  assert.deepEqual(swept.failed, []);
  assert.deepEqual(nicknames(archil), [], "removed by the janitor's pass");
  const asked = archil.requests.length;
  assert.deepEqual((await one.janitor()).failed, []);
  assert.equal(archil.requests.length, asked, "done: the next pass asks Archil nothing");
});

test("Mode 2, a run's process whose credential remove failed, its runner's release of the claim: the janitor's next pass removes the credential", async () => {
  let refuse = true;
  const archil = archilControlFetch({ answer: ({ method }) => (refuse && method === "DELETE" ? { status: 500, body: { error: "Archil is down" } } : undefined) });
  const one = await server({ mode: 2, archil });
  const step = await archilStepOf(one, archil, 3);
  await step.token();
  // The run's process's release asked its runner's step to revoke, and Archil refused; then the runner releases the claim.
  await assert.rejects(step.revoke(), /Archil is down/);
  step.release();
  for (let turn = 0; turn < 10; turn += 1) await new Promise((done) => setImmediate(done));
  refuse = false;
  const swept = await one.janitor();
  assert.deepEqual(swept.failed, []);
  assert.deepEqual(nicknames(archil), [], "removed by the janitor's pass");
});

for (const placement of [false, true]) test(`Mode 2, a lost claim's revoke failing after its release leaves a row the janitor clears (placement ${placement ? "on" : "off"})`, async () => {
  let refuse = false;
  const archil = archilControlFetch({ answer: ({ method }) => (refuse && method === "DELETE" ? { status: 500, body: { error: "Archil is down" } } : undefined) });
  const one = await server({ mode: 2, archil });
  const env = placement ? { AGENTRUN_ARCHIL_PLACEMENT: "agent=aws-us-east-1" } : {};
  const step = await archilStepOf(one, archil, 3, { env });
  await step.token();
  // A lost claim: its release first (nothing owed yet, nothing left), then its revoke, which Archil refuses.
  step.release();
  refuse = true;
  await assert.rejects(step.revoke(), /Archil is down/);
  assert.deepEqual(await one.store.settings.get("archil_revoke:run-1"), { epoch: 3, disk: DISK, ...(placement ? { region: "aws-us-east-1" } : {}), until: T0 }, "the remove left for the janitor");
  assert.deepEqual(nicknames(archil), ["agentrun:run-1:3"], "still at Archil");
  refuse = false;
  assert.deepEqual((await one.janitor()).failed, []);
  assert.deepEqual(nicknames(archil), [], "removed by the janitor's pass");
  assert.equal(await one.store.settings.get("archil_revoke:run-1"), undefined, "and its row");
});

test("Mode 2, a left remove past its time plus the credential's ttl: the janitor's pass removes its row and removes none of its credentials; one in its ttl has its removed", async () => {
  const archil = mountUsers();
  const one = await server({ mode: 2, archil });
  await one.store.settings.put("archil_revoke:run-1", { epoch: 3, disk: DISK, until: T0 - MOUNT_TTL_MS });
  await one.store.settings.put("archil_revoke:run-2", { epoch: 3, disk: DISK, until: T0 - MOUNT_TTL_MS + 1 });
  assert.deepEqual((await one.janitor()).failed, []);
  assert.equal(await one.store.settings.get("archil_revoke:run-1"), undefined, "the row past its ttl removed");
  assert.equal(await one.store.settings.get("archil_revoke:run-2"), undefined, "the row in its ttl removed once its remove answered");
  assert.deepEqual(nicknames(archil), ["agentrun:run-1:1", "agentrun:run-1:3", "agentrun:run-1:6"], "run-1's past its ttl not asked; run-2's up to epoch 3 removed");
});

test("Mode 2, a claim's release whose leave the store fails: it is said on the log, and a later leave writes the row, not the failed write again", async () => {
  let refuse = true;
  const archil = archilControlFetch({ answer: ({ method }) => (refuse && method === "DELETE" ? { status: 500, body: { error: "Archil is down" } } : undefined) });
  const one = await server({ mode: 2, archil });
  const logged = [];
  const step = await archilStepOf(one, archil, 3, { log: (line) => void logged.push(line) });
  await step.token();
  await assert.rejects(step.revoke(), /Archil is down/);
  // The store fails the leave's first write, as a store blip does.
  const settings = one.store.settings;
  const putIfAbsent = settings.putIfAbsent;
  let failing = 1;
  settings.putIfAbsent = async (key, ...rest) => {
    if (key === "archil_revoke:run-1" && failing > 0) {
      failing -= 1;
      throw new Error("the store dropped the write");
    }
    return putIfAbsent(key, ...rest);
  };
  step.release();
  for (let turn = 0; turn < 10; turn += 1) await new Promise((done) => setImmediate(done));
  assert.equal(failing, 0, "the release's leave asked the store");
  assert.ok(logged.some((line) => /run run-1's Archil mount credential remove could not be left for the janitor, so it lapses at its ttl: .*the store dropped the write/.test(line)), logged.join("\n"));
  await step.leave();
  assert.equal((await settings.get("archil_revoke:run-1"))?.epoch, 3, "a later leave writes the row");
  refuse = false;
  assert.deepEqual((await one.janitor()).failed, []);
  assert.deepEqual(nicknames(archil), [], "removed by the janitor's pass");
});

test("Mode 2, a left credential remove whose Archil never answers is bounded: the pass goes on to its provider sweep and its next wake, the call is cut, and the row stays for the next pass", { timeout: 10_000 }, async () => {
  const real = mountUsers();
  let hang = true;
  let cut = 0;
  // Archil not answering: a call waits until its signal is aborted, if it has one.
  const archil = {
    ...real,
    fetch: (input, init = {}) => {
      if (!hang) return real.fetch(input, init);
      return new Promise((_, reject) => init.signal?.addEventListener("abort", () => { cut += 1; reject(init.signal.reason); }, { once: true }));
    },
  };
  const one = await server({ mode: 2, archil });
  one.store.runs.set("run-1", "completed");
  await one.store.settings.put("archil_revoke:run-1", { epoch: 3, disk: DISK, until: T0 });
  // A kept row of a run still going, in its time, so the pass has a next wake to answer.
  one.store.runs.set("run-2", "working");
  await one.store.settings.put("computer_kept:run-2", { provider: "e2b", kind: "desktop", id: "c9", name: "c9", epoch: 1, until: T0 + KEEP_MS });

  const swept = await one.janitor({ deleteMs: 50 });
  assert.equal(swept.next, T0 + KEEP_MS, "the next wake answered");
  assert.equal(swept.failed.length, 1, swept.failed.join("\n"));
  assert.match(swept.failed[0], /run run-1: .*did not answer within 0\.05 s/);
  assert.ok(cut >= 1, "the Archil call was cut, not left to hang");
  assert.deepEqual(await one.store.settings.get("archil_revoke:run-1"), { epoch: 3, disk: DISK, until: T0 }, "left for the next pass");

  const logged = await one.pass({ deleteMs: 50 });
  assert.ok(one.account.calls.some(([verb]) => verb === "list"), "the provider sweep ran after it");
  assert.ok(logged.some((line) => /could not end a computer kept at a park: .*run-1/.test(line)), logged.join("\n"));

  hang = false;
  assert.deepEqual((await one.janitor()).failed, []);
  assert.deepEqual(nicknames(real), ["agentrun:run-1:6", "agentrun:run-2:3"], "the next pass removed run-1's up to epoch 3");
  assert.equal(await one.store.settings.get("archil_revoke:run-1"), undefined);
});

// The provider sweep ends a stopped run's kept machine whoever kept it, and marks its row ended so the run's next park
// writes its own keep. An ended row is one no kept pass removes a credential for, so a machine kept on Archil has its
// park's mount credential removed by that sweep before the row is marked ended; a remove that fails leaves the row ending,
// and the kept pass that then ends it removes the credential.
test("Mode 2, a stopped run's kept Archil desktop pinned to a runner still there: another runner's provider sweep deletes it and removes the park's mount credentials before it marks the row ended; a remove Archil refuses leaves the row ending, and the keeper's own kept pass removes them and ends it", async () => {
  for (const refuse of [false, true]) {
    let refusing = refuse;
    const archil = archilControlFetch({
      existing: ["agentrun:run-1:1", "agentrun:run-1:3", "agentrun:run-1:6", "agentrun:run-2:3"].map((nickname, n) => ({ type: "token", identifier: `tok-${n}`, nickname, disk: DISK })),
      answer: ({ method }) => (refusing && method === "DELETE" ? { status: 500, body: { error: "Archil is down" } } : undefined),
    });
    const one = await server({ mode: 2, archil });
    await (await one.claim(3)).park();
    const key = keptKeyOf("run-1");
    // Pinned to runner-a, still there: runner-b's kept pass leaves the row.
    const written = { ...(await one.store.settings.get(key)), ...RUNNER_A };
    await one.store.settings.put(key, written);
    assert.equal(written.disk, DISK, "the park wrote the credential's disk");
    one.store.runs.set("run-1", "stopped");
    one.clock.now = T0 + 60_000;
    // runner-b's provider sweep, on the one provider its row names.
    const { store, sealKey } = one;
    const swept = await sweepServerComputers({
      store: { runs: store.runs, computerLedger: store.computerLedger, settings: store.settings, sealedKeys: store.sealedKeys, computerIntervals: store.computerIntervals },
      computers: { kinds: KINDS, providers: { e2b: () => one.account.provider }, keyOf: (name) => getSealedKey(store, sealKey, name) },
      env: {}, sealKey, mountControl: { baseUrl: archil.baseUrl, fetch: archil.fetch }, now: () => one.clock.now,
    });
    assert.ok(swept.every(({ swept: result }) => result.ok), `refuse ${refuse}: ${JSON.stringify(swept)}`);
    assert.deepEqual(deletes(one.account), ["c1"], `refuse ${refuse}: the stopped run's machine deleted`);
    if (!refuse) {
      assert.deepEqual(nicknames(archil), ["agentrun:run-1:6", "agentrun:run-2:3"], "the park's credential and an earlier one's removed with the machine; a later claim's and another run's stand");
      assert.deepEqual(await store.settings.get(key), { ...written, ended: true }, "the row ended once the credential was removed");
      continue;
    }
    assert.equal(nicknames(archil).length, 4, "Archil refused the remove");
    assert.deepEqual(await store.settings.get(key), { ...written, ending: true }, "the row left ending, never ended with its credential standing");
    refusing = false;
    const there = { live: async () => [{ ...RUNNER_A, refused: null }] };
    assert.deepEqual(await one.janitor({ self: RUNNER_A, runners: there }), { ended: ["c1"], failed: [] }, "runner-a's kept pass ends the row left ending");
    assert.deepEqual(nicknames(archil), ["agentrun:run-1:6", "agentrun:run-2:3"], "and removes the park's credentials");
    assert.equal(await readKept(store.settings, "run-1"), undefined, "the row removed, the run being over");
  }
});

/** The store's next clock read waits until `release()`: `reached` resolves once a read is waiting. Later reads answer
 *  at once. */
function holdNextClock(one) {
  const clock = one.store.sealedKeys.clock;
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let reachedIt;
  const reached = new Promise((resolve) => (reachedIt = resolve));
  let next = true;
  one.store.sealedKeys.clock = async () => {
    if (next) {
      next = false;
      reachedIt();
      await gate;
    }
    return clock();
  };
  return { reached, release: () => release() };
}

// A park on a claim that lost the run: runner-a's park is held just before its keep writes (its clock read for the
// keep's end), its lease lapses, and runner-b claims the run (the store's claim moves the epoch past runner-a's). Every
// write of the keep is under runner-a's claim, so the store refuses it (Fenced): runner-a's keep writes and marks
// nothing, and its timeline says no keep (keepRow false), as for any park that kept nothing.
test("a park on a claim that lost the run keeps nothing and marks nothing: runner-b's row, written by its own claim's park meanwhile, stays runner-b's and its resume gets the same sandbox; with no row there, none is written for runner-a", async () => {
  const key = keptKeyOf("run-1");
  const there = { live: async () => [{ ...RUNNER_A, refused: null }, { ...RUNNER_B, refused: null }] };
  /** runner-a's claim at epoch 3 (its sandbox c1, on runner-a's engine) parks, held before its keep; runner-b claims the
   *  run at epoch 5 on its own engine, which lists none of runner-a's, and makes c2. */
  const lostToB = async () => {
    const one = await server(SANDBOX);
    const a = await one.claim(3, {}, { holder: RUNNER_A }, there);
    const held = holdNextClock(one);
    const parking = a.park("approval");
    await held.reached;
    const onA = one.account.computers.get("c1");
    one.account.computers.delete("c1");
    one.clock.now = T0 + 60_000;
    const b = await one.claim(5, {}, { holder: RUNNER_B }, there);
    one.account.computers.set("c1", onA);
    assert.deepEqual(creates(one.account), ["c1", "c2"], "runner-b made its own sandbox");
    return { one, a, b, parking, held };
  };

  // runner-b parks and keeps c2 (its park's commit: the epoch up by one, no runner); then runner-a's park goes on.
  const kept = await lostToB();
  assert.equal(await kept.b.park("approval"), true, "runner-b's park keeps its sandbox");
  kept.one.store.runs.end("run-1");
  const bRow = await kept.one.store.settings.get(key);
  assert.deepEqual(await readKept(kept.one.store.settings, "run-1"), { provider: "docker", kind: "sandbox", id: "c2", name: "c2", epoch: 5, until: T0 + 60_000 + KEEP_MS, folder: "bind", ...RUNNER_B, started: STARTED, ...BY_SERVER }, "pinned to runner-b");
  kept.held.release();
  assert.equal(await kept.parking, false, "runner-a's park keeps nothing");
  assert.equal(JSON.stringify(await kept.one.store.settings.get(key)), JSON.stringify(bRow), "runner-b's row untouched: pinned to runner-b, not ending");
  assert.equal(await kept.a.keepRow(), false, "runner-a's timeline says no keep");
  assert.deepEqual(deletes(kept.one.account), ["c1"], "runner-a's own sandbox went as at the run's end");
  const said = [];
  const resumed = await kept.one.claim(7, { hadComputer: async () => true, onConnected: (words) => void said.push(words) }, { holder: RUNNER_B }, there);
  assert.deepEqual(creates(kept.one.account), ["c1", "c2"], "runner-b's resume: the same sandbox, no create");
  assert.equal(resumed.replaced, undefined, "never called a new one");
  assert.equal(said[0]?.kept, true, "said to be the same one");
  await resumed.release();

  // No row there: runner-b's claim let the run go keeping nothing (its release, then its commit), then runner-a's park
  // goes on. Nothing is written for a run runner-a no longer holds.
  const none = await lostToB();
  await none.b.release();
  none.one.store.runs.end("run-1");
  none.held.release();
  assert.equal(await none.parking, false, "runner-a's park keeps nothing");
  assert.equal(await none.one.store.settings.get(key), undefined, "no row written for runner-a");
  assert.equal(await none.a.keepRow(), false, "runner-a's timeline says no keep");
  assert.deepEqual(deletes(none.one.account), ["c2", "c1"], "runner-b's sandbox at its release, runner-a's at its park");
});

// A take-back on a claim that lost the run: its mark goes under its claim (takeKept's fence), so the store refuses it.
test("a resume on a claim that lost the run before its take-back takes nothing: the kept row stays as its park wrote it, and the kept machine is never attached by that claim", async () => {
  const key = keptKeyOf("run-1");
  const one = await server(SANDBOX);
  await (await one.claim(3)).park("approval");
  const written = await one.store.settings.get(key);
  one.clock.now = T0 + 60_000;
  // The claim at epoch 5 starts; before it marks the row, the run is claimed again at epoch 6 (its lease ran out).
  const resuming = one.claim(5, { hadComputer: async () => true });
  one.store.runs.take("run-1", 6);
  await resuming.then((claimed) => claimed.release?.(), () => undefined);
  assert.equal(JSON.stringify(await one.store.settings.get(key)), JSON.stringify(written), "the row as its park wrote it, never marked taking");
  assert.deepEqual(one.account.calls.filter(([verb, id]) => verb === "attach" && id === "c1"), [], "the kept machine was never attached by the lost claim");
});

// The keeper's end (endKept) holds the row as its park wrote it. Another claim that went on without the machine may have
// marked it ending since (restoreKept, keepKept): the end still finishes it, reading it ending. A row taken since, or
// written over, is another claim's: the end deletes nothing.
test("a keeper's end at its time finishes its row marked ending by another claim since its park, and leaves a row taken or written over since", async () => {
  const key = keptKeyOf("run-1");
  const kept = { provider: "docker", kind: "sandbox", id: "c1", name: "c1", epoch: 3, until: T0 + KEEP_MS, folder: "bind", ...RUNNER_A };
  const ends = (store, ended) => endKept(store.settings, "run-1", kept, async () => void ended.push(kept.id));

  const marked = memoryStore();
  await marked.settings.put(key, { ...kept, ending: true });
  const ended = [];
  assert.equal(await ends(marked, ended), true, "the end finds its row marked ending, and finishes it");
  assert.deepEqual(ended, ["c1"], "its machine deleted");
  assert.equal(JSON.stringify(await marked.settings.get(key)), JSON.stringify({ ...kept, ended: true }), "its row reads ended");

  const taken = memoryStore();
  const none = [];
  assert.equal(await ends(taken, none), false, "a row taken since: the end deletes nothing");
  const over = memoryStore();
  await over.settings.put(key, { ...kept, id: "c2", name: "c2", epoch: 5 });
  assert.equal(await ends(over, none), false, "a row another park wrote since: the end deletes nothing");
  assert.deepEqual(none, []);
  assert.equal((await readKept(over.settings, "run-1")).id, "c2", "that row stands");
});

// A runner of a later build may have kept it, with more on the row than this build reads.
test("a kept computer whose row holds a field this build does not know is still ended at its time, by its keeper's end and by the janitor's pass", async () => {
  const key = keptKeyOf("run-1");
  const kept = { provider: "docker", kind: "sandbox", id: "c1", name: "c1", epoch: 3, until: T0 + KEEP_MS, folder: "bind", ...RUNNER_A };
  const atItsTime = {
    keeper: (store, ended) => endKept(store.settings, "run-1", kept, async () => void ended.push("c1")),
    janitor: async (store, ended) => {
      const providerOf = async () => ({ release: async (ref) => (ended.push(ref.id), { ok: true, value: undefined }) });
      return (await sweepKept({ settings: store.settings, runs: { get: async () => ({ state: "awaiting_input" }) }, now: kept.until, providerOf })).ended.length === 1;
    },
  };
  for (const [who, end] of Object.entries(atItsTime)) {
    const store = memoryStore();
    await store.settings.put(key, { ...kept, fromALaterBuild: [1] });
    const ended = [];
    assert.equal(await end(store, ended), true, who);
    assert.deepEqual(ended, ["c1"], `${who}: its machine deleted`);
    assert.equal(JSON.stringify(await store.settings.get(key)), JSON.stringify({ ...kept, ended: true }), `${who}: its row reads ended`);
  }
});

test("a kept computer whose row reads ended by now is not deleted a second time by its keeper's end", async () => {
  const key = keptKeyOf("run-1");
  const kept = { provider: "docker", kind: "sandbox", id: "c1", name: "c1", epoch: 3, until: T0 + KEEP_MS, folder: "bind", ...RUNNER_A };
  for (const row of [{ ...kept, ended: true }, { ...kept, fromALaterBuild: [1], ended: true }]) {
    const store = memoryStore();
    await store.settings.put(key, row);
    const deleted = [];
    assert.equal(await endKept(store.settings, "run-1", kept, async () => void deleted.push("c1")), false);
    assert.deepEqual(deleted, []);
    assert.equal(JSON.stringify(await store.settings.get(key)), JSON.stringify(row), "its row stands as it was");
  }
  // One left ending is deleted again, whatever a later build wrote on it.
  const store = memoryStore();
  await store.settings.put(key, { ...kept, fromALaterBuild: [1], ending: true });
  const deleted = [];
  assert.equal(await endKept(store.settings, "run-1", kept, async () => void deleted.push("c1")), true);
  assert.deepEqual(deleted, ["c1"]);
});

// A keep row written ahead of the park's timeline line (keepRow), for a park that never followed (the line's commit
// refused: a lost claim), goes at the claim's release with its machine, only while it reads as written.
test("a keep row written for a park that never followed is taken off at the claim's release, with its machine; a row changed since is left", async () => {
  const key = keptKeyOf("run-1");
  const one = await server(SANDBOX);
  const a = await one.claim(3, {}, { holder: RUNNER_A });
  assert.equal(await a.keepRow(), true, "the keep row written");
  assert.equal((await readKept(one.store.settings, "run-1"))?.id, "c1");
  await a.release();
  assert.equal(await one.store.settings.get(key), undefined, "its row taken off: no row names a machine that is gone");
  assert.deepEqual(deletes(one.account), ["c1"], "its machine went with the release");

  const two = await server(SANDBOX);
  const b = await two.claim(3, {}, { holder: RUNNER_A });
  assert.equal(await b.keepRow(), true);
  const changed = { ...(await two.store.settings.get(key)), ending: true };
  await two.store.settings.put(key, changed);
  await b.release();
  assert.equal(JSON.stringify(await two.store.settings.get(key)), JSON.stringify(changed), "a row changed since is left");
});

/** The kept `c1` refused by its provider's attach in `words`, as Docker refuses one that no longer matches it; every
 *  other machine attached as before. */
function refuseAttach(one, words) {
  const attach = one.account.provider.attach;
  one.account.provider.attach = async (ref, context) => {
    if (ref.id !== "c1") return attach(ref, context);
    one.account.calls.push(["attach", ref.id]);
    return { ok: false, error: { code: "refused", message: words } };
  };
}

/** The provider's words never reach the person: no host path, no JSON, nothing of the refusal's own. */
function plainOf(said) {
  for (const part of ["/", "{", "[", "HostConfig", "does not match", "attach refuses", "left as it is", "egress", "r2-home"]) assert.ok(!said.includes(part), `no ${JSON.stringify(part)} in ${JSON.stringify(said)}`);
}

/** The Docker provider's refusal of a container kept by a runner whose home its computerd is bound from. */
const DOCKER_MOUNTS_REFUSAL =
  'the computer c1 does not match this provider, so attach refuses it and it is left as it is: HostConfig.Mounts: declared [{"Type":"bind","Source":"/tmp/wsb/a/r2-home/.cache/agentrun-computer/computerd-0123abcd","Target":"/opt/agentrun/computerd","ReadOnly":true}]';

test("a kept Docker sandbox its provider refuses to attach again (its proxy made before the egress bridge) is replaced: the run goes on, its timeline says so in serve's own words, and the provider's go to the log alone", async () => {
  const one = await server(SANDBOX);
  await (await one.claim(3, {}, { holder: RUNNER_A })).park("approval");
  const words =
    "the computer c1 does not match this provider, so attach refuses it and it is left as it is: network: network allow, but its egress proxy c1-egress is on Docker's default bridge: an earlier release of this provider made it there, before the egress bridge agentrun-egress; delete the computer and create it again";
  refuseAttach(one, words);
  one.clock.now = T0 + 60_000;
  const said = [];
  const logged = [];
  const resumed = await one.claim(5, { hadComputer: async () => true, onConnected: (phase) => void said.push(phase), log: (line) => void logged.push(line) }, { holder: RUNNER_A });
  assert.ok(one.account.calls.some(([verb, id]) => verb === "attach" && id === "c1"), "the kept one was tried");
  assert.deepEqual(creates(one.account), ["c1", "c2"], "a new sandbox");
  assert.deepEqual(deletes(one.account), ["c1"], "the refused one deleted as an older claim's");
  assert.equal(resumed.computer?.kind, "sandbox", "the claim gave the run a computer, never failed");
  assert.equal(said.length, 1, "said once");
  const ready = computerReadyWords(said[0]);
  plainOf(ready);
  assert.equal(ready, "The sandbox is ready: Linux (amd64), from Docker. The sandbox wasn't kept: it couldn't be taken back. It's a new sandbox: the one before is gone, with what was on it.");
  assert.deepEqual(resumed.replaced, { kind: "sandbox", refused: true });
  assert.deepEqual(logged.filter(notStep), [`run run-1's kept sandbox c1 could not be taken back, so the claim goes on on a new one: ${words}`], "the provider's words on the log alone");
  assert.equal((await readKept(one.store.settings, "run-1"))?.ended, true, "its delete at the launch marked its row ended");
  await resumed.release();
});

// The keeper gone (a runner's stop), and its Docker container on the engine the claiming runner shares: the claim tries
// it all the same, and the provider refuses it (its computerd bound from the other runner's home). The person reads why
// the kept one wasn't kept (its runner is gone), never the provider's refusal; the launch deletes it as an older
// claim's, which ends its row; the run's end then removes the row, as a lapsed run's end does.
test("a kept Docker sandbox whose runner is gone and whose take-back its provider refuses says the runner that kept it is gone, in no word of the provider's; its row reads ended once the launch deleted it, and the run's end removes it", async () => {
  const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");
  const key = keptKeyOf("run-1");
  const one = await server(SANDBOX);
  await (await one.claim(3, {}, { holder: RUNNER_A })).park("approval");
  refuseAttach(one, DOCKER_MOUNTS_REFUSAL);
  one.clock.now = T0 + 60_000;
  const said = [];
  const logged = [];
  const resumed = await one.claim(5, { hadComputer: async () => true, onConnected: (phase) => void said.push(phase), log: (line) => void logged.push(line) }, { holder: RUNNER_B }, { live: async () => [] });
  assert.deepEqual(creates(one.account), ["c1", "c2"], "a new sandbox");
  assert.deepEqual(deletes(one.account), ["c1"], "the refused one deleted at the launch, an older claim's");
  const ready = computerReadyWords(said[0]);
  plainOf(ready);
  assert.equal(ready, "The sandbox is ready: Linux (amd64), from Docker. The sandbox wasn't kept: the runner that kept it is gone. It's a new sandbox: the one before is gone, with what was on it.");
  assert.deepEqual(resumed.replaced, { kind: "sandbox", lost: true, refused: true });
  assert.deepEqual(logged.filter(notStep), [`run run-1's kept sandbox c1 could not be taken back, so the claim goes on on a new one: ${DOCKER_MOUNTS_REFUSAL}`]);
  assert.equal((await readKept(one.store.settings, "run-1"))?.ended, true, "the launch's delete marked its row ended: nothing is left for a janitor");
  await resumed.release();
  // The run ends with the claim at epoch 5: its end removes the row.
  one.store.runs.set("run-1", "completed");
  one.store.runs.end("run-1");
  const runs = { ...one.store.runs, launch: async () => ({ body: null }) };
  await runEndComputers({ store: { ...one.store, runs }, computers: { kinds: KINDS, providers: {} }, log: () => {}, retryMs: 50 })({ runId: "run-1", epoch: 5, startedAt: STARTED });
  assert.equal(await one.store.settings.get(key), undefined, "the run's end removed its row");
});

test("a kept Docker sandbox whose runner is still there and whose take-back its provider refuses says that runner ends it, in no word of the provider's", async () => {
  const one = await server(SANDBOX);
  await (await one.claim(3, {}, { holder: RUNNER_A })).park("approval");
  refuseAttach(one, DOCKER_MOUNTS_REFUSAL);
  one.clock.now = T0 + 60_000;
  const said = [];
  const resumed = await one.claim(5, { hadComputer: async () => true, onConnected: (phase) => void said.push(phase), log: () => {} }, { holder: RUNNER_B }, { live: async () => [{ ...RUNNER_A, refused: "draining" }] });
  const ready = computerReadyWords(said[0]);
  plainOf(ready);
  assert.equal(ready, "The sandbox is ready: Linux (amd64), from Docker. The sandbox wasn't kept: another runner kept it and couldn't take the run, so that runner ends it. It's a new sandbox; nothing on the one before comes with it.");
  assert.deepEqual(resumed.replaced, { kind: "sandbox", elsewhere: true, refused: true });
  await resumed.release();
});

test("a phone harness kept at its park is not pinned: its row names no runner, and another runner's resume attaches the same phone", async () => {
  const one = await server({ setting: { kind: "phone", provider: "phone-harness" }, groups: PHONE_GROUPS, machine: "android", keys: { PHONE_HARNESS_API_KEY: "fake-test-key" } });
  const first = await one.claim(3, {}, { holder: RUNNER_A });
  assert.equal(await first.park(), true);
  const row = await readKept(one.store.settings, "run-1");
  assert.deepEqual([row.runner, row.incarnation], [undefined, undefined], "the vendor's phone: any runner reaches it, so nothing pins the run");
  one.clock.now = T0 + 60_000;
  const said = [];
  const resumed = await one.claim(5, { hadComputer: async () => true, onConnected: (words) => void said.push(words) }, { holder: RUNNER_B });
  assert.deepEqual(creates(one.account), ["c1"], "the same phone: no create");
  assert.equal(resumed.replaced, undefined);
  assert.equal(said[0]?.kept, true, "said to be the same one");
  await resumed.release();
  assert.deepEqual(deletes(one.account), ["c1"]);
});

/** A Mode 2 Daytona sandbox with no DAYTONA_ARCHIL_EGRESS (a synced folder), its run's folder on a fake disk. */
const RUN_ROOT = runKey("acme", "r1");
const text = (bytes) => (bytes === undefined ? undefined : Buffer.from(bytes).toString());
async function syncedServer() {
  const disk = new FakeArchilDisk();
  const one = await server({ setting: { kind: "sandbox", provider: "daytona" }, mode: 2, groups: ["exec", "files", "processes"], keys: { DAYTONA_API_KEY: "fake-test-key" }, workspace: archilWorkspace(disk, RUN_ROOT) });
  // The fake computer has no tar: a push into a new one is taken as landed (every computer of the account is one host
  // folder, which already holds what the disk does).
  const connect = one.account.provider.connect;
  one.account.provider.connect = async (ref) => {
    const connected = await connect(ref);
    if (!connected.ok) return connected;
    const client = connected.value.client;
    const call = (method, params, options) => (method.startsWith("tar.push.") ? Promise.resolve({ ok: true, value: method === "tar.push.begin" ? { id: "push-1" } : {} }) : client.call(method, params, options));
    return { ok: true, value: { ...connected.value, client: Object.assign(Object.create(client), { call }) } };
  };
  return { ...one, disk };
}

/** Real time until `done()` holds, for what runs after a mocked timer fired. */
async function until(done, what) {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(done(), what);
}

test("a synced folder's park lands its delta on the disk before the computer is kept; its end at its time deletes it with no read-back, so what was written while kept is lost", async (t) => {
  const one = await syncedServer();
  const first = await one.claim(3);
  assert.equal(first.keeps, "sandbox");
  one.account.computer.plant.file("/workspace/before-park.log", "written before the park\n");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    assert.equal(await first.park("approval"), true, "kept");
    assert.equal(text(one.disk.files.get(`${RUN_ROOT}/before-park.log`)), "written before the park\n", "the park's delta landed");
    assert.equal((await readKept(one.store.settings, "run-1")).folder, "sync", "the row says it holds a synced folder");
    // A background program of the run's writes while it is kept: no call of the run's lands it.
    one.account.computer.plant.file("/workspace/while-kept.log", "written while kept\n");
    const before = one.account.calls.length;
    t.mock.timers.tick(KEEP_MS);
    t.mock.timers.reset();
    await until(() => deletes(one.account).includes("c1"), "deleted at its time");
    assert.equal(one.disk.files.has(`${RUN_ROOT}/while-kept.log`), false, "no read-back before the delete");
    const after = one.account.calls.slice(before).map(([verb, , how]) => (how ? `${verb} ${how}` : verb));
    assert.deepEqual(after, ["release delete"], "the delete alone, as the janitor's");
    assert.equal(one.mounts.revoked, 1);
  } finally {
    t.mock.timers.reset();
  }
});

test("a synced folder's park whose delta does not land keeps nothing: the computer goes as at the run's end, saying writes may be lost, no row", async () => {
  const one = await syncedServer();
  const first = await one.claim(3);
  one.account.computer.plant.file("/workspace/late.log", "x");
  one.disk.putObject = async () => { throw new FakeDiskError(503, "ServiceUnavailable", "the disk is away"); };
  // Archil's failure in serve's words (its own, "the disk is away", on the runner log line).
  await assert.rejects(first.park("approval"), /^Error: the run's folder was not let go cleanly: the final sync failed \(.*late\.log: put "late\.log": Archil answered with an error \(HTTP 503\)\. Try again in a minute\. The server log has its answer\.\), so writes since the last sync may be lost$/, "not kept; the runner logs why");
  assert.deepEqual(deletes(one.account), ["c1"]);
  assert.equal(await readKept(one.store.settings, "run-1"), undefined);
  assert.equal(one.mounts.revoked, 1);
});

test("a runner that lost its claim has its writes to the run's folder refused by the claim epoch: once runner B holds the run, nothing runner A sends reaches the disk, and B's writes land", async () => {
  const one = await syncedServer();
  const writes = () => one.disk.calls.filter(({ op }) => op === "putObject" || op === "deleteObject" || op === "appendObject").length;
  const a = await one.claim(1);
  const aClient = a.computer.computer.client;
  one.account.computer.plant.file("/workspace/a1.txt", "A, holding the claim\n");
  assert.equal((await aClient.call("files.mkdir", { path: "/workspace/d1" })).ok, true);
  assert.equal(text(one.disk.files.get(`${RUN_ROOT}/a1.txt`)), "A, holding the claim\n");

  // Runner B claims the run at epoch 2; runner A goes on, not knowing yet.
  const b = await one.claim(2);
  const before = writes();
  one.account.computer.plant.file("/workspace/a2.txt", "A, after B's claim\n");
  const late = await aClient.call("files.mkdir", { path: "/workspace/d2" });
  assert.equal(late.ok, false, "A's call answers that its folder was not made durable");
  assert.match(late.error.message, /^files\.mkdir ran, but the run's folder could not be made durable: .*this runner no longer holds the run's claim/);
  assert.equal(writes(), before, "nothing A sent reached the disk");
  assert.equal(one.disk.files.has(`${RUN_ROOT}/a2.txt`), false);
  assert.equal(one.disk.dirs.has(`${RUN_ROOT}/d2`), false);
  // A's release: its final delta is refused too (its computer, which B's claim let go, is gone already).
  await a.release().catch(() => undefined);
  assert.equal(writes(), before, "nothing of A's final delta reached the disk");

  // B's writes land.
  one.account.computer.plant.file("/workspace/b.txt", "B\n");
  assert.equal((await b.computer.computer.client.call("files.mkdir", { path: "/workspace/d3" })).ok, true);
  assert.equal(text(one.disk.files.get(`${RUN_ROOT}/b.txt`)), "B\n");
  assert.equal(one.disk.dirs.has(`${RUN_ROOT}/d3`), true);
  await b.release();

  // B's run ends (its end commit: the epoch up by one, no runner), so no claim holds the run: A is still refused.
  one.store.runs.end("run-1");
  const after = writes();
  one.account.computer.plant.file("/workspace/a3.txt", "A, after B's end\n");
  const later = await aClient.call("files.mkdir", { path: "/workspace/d4" });
  assert.equal(later.ok, false, "a run that a later claim ended is not A's again");
  assert.match(later.error.message, /this runner no longer holds the run's claim/);
  assert.equal(writes(), after);
  assert.equal(one.disk.files.has(`${RUN_ROOT}/a3.txt`), false);
});

test("a claim's own end or park lets its final writes through: the epoch one past its own with no runner is still the claim's", async () => {
  const one = await syncedServer();
  const a = await one.claim(4);
  // The adapter loop's end commit lands before the final delta: the epoch up by one, no runner.
  one.store.runs.end("run-1");
  one.account.computer.plant.file("/workspace/last.txt", "written after the end commit\n");
  await a.release();
  assert.equal(text(one.disk.files.get(`${RUN_ROOT}/last.txt`)), "written after the end commit\n");
});

test("a synced folder's final sync is made before the run's end is written, under the live claim: it lands what was written since the last call, and the release after the end makes no second one", async () => {
  const one = await syncedServer();
  const writes = () => one.disk.calls.filter(({ op }) => op === "putObject" || op === "deleteObject" || op === "appendObject").length;
  const a = await one.claim(4);
  assert.equal(a.finalSync?.provider, "daytona", "a synced folder's claim has a final sync, naming its provider");
  one.account.computer.plant.file("/workspace/last.txt", "written before the end\n");
  assert.deepEqual(await a.finalSync.sync(), { ok: true, value: undefined });
  assert.equal(text(one.disk.files.get(`${RUN_ROOT}/last.txt`)), "written before the end\n", "landed under the claim, before the end");
  one.store.runs.end("run-1");
  const before = writes();
  await a.release();
  assert.equal(writes(), before, "the release made no second final sync");
  assert.deepEqual(deletes(one.account), ["c1"], "the computer still goes");
});

/** `one`'s connections made to die: `cut` ends each open one, and while `up` is false none is made. `refuses`: what an
 *  attach answers, where given. */
function cutting(one) {
  const link = { up: true, turn: 0, refuses: undefined };
  const { connect, attach } = one.account.provider;
  const dead = () => ({ ok: false, error: { code: "gone", goneReason: "not_connected", message: "no connection" } });
  one.account.provider.connect = async (ref) => {
    if (!link.up) return dead();
    const connected = await connect(ref);
    if (!connected.ok) return connected;
    const { turn } = link;
    const { client } = connected.value;
    return { ok: true, value: { ...connected.value, client: Object.assign(Object.create(client), { call: (...asked) => (turn === link.turn ? client.call(...asked) : Promise.resolve(dead())) }) } };
  };
  one.account.provider.attach = (...asked) => (link.refuses ? Promise.resolve(link.refuses) : attach(...asked));
  return Object.assign(link, { cut: (up) => { link.turn += 1; link.up = up; } });
}
const QUICK = { withinMs: 200, pausesMs: [10], sayMs: 20, pingMs: 20, deleteAgainMs: 60_000 };

test("a synced folder's final sync over a connection that died meanwhile connects again to the same computer and lands, also for a run that was stopped; then the computer goes", async () => {
  for (const stopped of [false, true]) {
    const one = await syncedServer();
    const link = cutting(one);
    const stop = new AbortController();
    const a = await one.claim(4, { signal: stop.signal });
    one.account.computer.plant.file("/workspace/last.txt", "written before the end\n");
    link.cut(true);
    if (stopped) stop.abort();
    assert.deepEqual(await a.finalSync.sync(), { ok: true, value: undefined }, `stopped: ${stopped}`);
    assert.equal(text(one.disk.files.get(`${RUN_ROOT}/last.txt`)), "written before the end\n");
    assert.deepEqual(deletes(one.account), [], "copied first");
    await a.release();
    assert.deepEqual([creates(one.account), deletes(one.account)], [["c1"], ["c1"]]);
  }
});

test("a synced folder's final sync over a connection that does not come back holds the release no longer than its own deadline: the computer goes at once, and nothing connects to it again", async () => {
  const one = await syncedServer();
  const link = cutting(one);
  const a = await one.claim(4);
  link.cut(false);
  let answered;
  void a.finalSync.sync().then((synced) => void (answered = synced));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(answered, undefined, "still waiting: its hook gives up at its deadline and says files may be missing");
  const from = performance.now();
  await a.release().catch(() => undefined);
  assert.ok(performance.now() - from < 2_000);
  assert.deepEqual(deletes(one.account), ["c1"]);
  link.up = true;
  const connects = one.account.calls.filter(([verb]) => verb === "connect").length;
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(one.account.calls.filter(([verb]) => verb === "connect").length, connects);
  assert.equal(answered.ok, false);
});

test("a park, or a claim's leave, keeps no computer that was lost or that is another's now: another's is never deleted", async () => {
  for (const [refuses, gone] of [[{ ok: false, error: { code: "gone", standing: "failed", message: "failed" } }, ["c1"]], [{ ok: false, error: { code: "refused", standing: "other", message: "held" } }, []]]) {
    for (const how of ["park", "leave"]) {
      const one = await server(SANDBOX);
      const link = cutting(one);
      const a = await one.claim(3, { reconnect: QUICK }, { holder: RUNNER_A });
      link.cut(true);
      link.refuses = refuses;
      assert.equal((await bookedIn({ call: "toolu_1", pause: async () => {} }, () => a.computer.computer.client.call("files.stat", { path: "/workspace" }))).ok, false);
      assert.equal(await a[how]("shutdown"), false, `${how} keeps nothing`);
      assert.equal(await readKept(one.store.settings, "run-1"), undefined);
      assert.deepEqual(deletes(one.account), gone);
    }
  }
});

test("a synced folder's final sync that fails is answered to its caller, and the release after it makes no second one and still lets the computer go, throwing nothing", async () => {
  const one = await syncedServer();
  const a = await one.claim(4);
  one.account.computer.plant.file("/workspace/late.log", "x");
  one.disk.putObject = async () => { throw new FakeDiskError(503, "ServiceUnavailable", "the disk is away"); };
  const synced = await a.finalSync.sync();
  assert.equal(synced.ok, false);
  const puts = one.disk.calls.length;
  one.store.runs.end("run-1");
  await a.release();
  assert.equal(one.disk.calls.length, puts, "no second sync at the release");
  assert.deepEqual(deletes(one.account), ["c1"]);
  assert.equal(one.mounts.revoked, 1);
});

test("a synced folder's final sync after its computer was let go already syncs nothing and answers nothing", async () => {
  const one = await syncedServer();
  const a = await one.claim(4);
  await a.release();
  const calls = one.disk.calls.length;
  one.account.computer.plant.file("/workspace/gone.txt", "after the release\n");
  assert.equal(await a.finalSync.sync(), undefined, "nothing to sync: its computer is gone");
  assert.equal(one.disk.calls.length, calls, "nothing reached the disk");
});

test("a synced folder's final sync on a claim another runner took mid-run is refused by the claim's fence, and its release after makes no second try: nothing of it reaches the disk", async () => {
  const one = await syncedServer();
  const writes = () => one.disk.calls.filter(({ op }) => op === "putObject" || op === "deleteObject" || op === "appendObject").length;
  const a = await one.claim(1);
  await one.claim(2);
  const before = writes();
  one.account.computer.plant.file("/workspace/a-late.txt", "A, after B's claim\n");
  const synced = await a.finalSync.sync();
  assert.equal(synced.ok, false, "refused");
  assert.match(synced.error.message, /this runner no longer holds the run's claim/);
  // Its computer, which B's claim let go, is gone already: the release's delete answers so, and nothing of a sync.
  await assert.rejects(a.release(), /no computer c1/);
  assert.equal(writes(), before, "nothing A sent reached the disk, at its final sync or its release");
  assert.equal(one.disk.files.has(`${RUN_ROOT}/a-late.txt`), false);
});

test("a park after a final sync that never answered keeps nothing and does not wait on it: its keep's sync would queue behind the hung one, so the computer goes as at the run's end", async () => {
  const one = await syncedServer();
  const a = await one.claim(3);
  one.account.computer.plant.file("/workspace/stuck.log", "x");
  one.disk.putObject = () => new Promise(() => {});
  void a.finalSync.sync();
  // The final sync's hook gave up at its deadline (runner/final-sync.ts); the run parks.
  const parked = await Promise.race([a.park("approval"), new Promise((resolve) => setTimeout(() => resolve("waited"), 3_000))]);
  assert.equal(parked, false, "kept nothing, without waiting on the hung sync");
  assert.equal(await readKept(one.store.settings, "run-1"), undefined, "no row");
  assert.deepEqual(deletes(one.account), ["c1"], "the computer went");
});

test("a park after a final sync that failed keeps nothing: the folder it would keep did not land", async () => {
  const one = await syncedServer();
  const a = await one.claim(3);
  one.account.computer.plant.file("/workspace/late.log", "x");
  const put = one.disk.putObject;
  one.disk.putObject = async () => { throw new FakeDiskError(503, "ServiceUnavailable", "the disk is away"); };
  assert.equal((await a.finalSync.sync()).ok, false);
  one.disk.putObject = put;
  assert.equal(await a.park("approval"), false);
  assert.equal(await readKept(one.store.settings, "run-1"), undefined);
});

test("a park after a final sync that landed keeps the computer as before", async () => {
  const one = await syncedServer();
  const a = await one.claim(3);
  one.account.computer.plant.file("/workspace/kept.log", "x");
  assert.equal((await a.finalSync.sync()).ok, true);
  assert.equal(await a.park("approval"), true, "kept");
  assert.equal(await a.finalSync.lostAtKeep(), undefined, "its copy landed");
  assert.equal((await readKept(one.store.settings, "run-1")).folder, "sync");
});

// A runner's shutdown while the folder's last sync still runs: the computer is kept for the next claim, which pulls the
// folder whole; what the run says of the cut sync stands until then.
const saved = (one) => [...one.disk.files.keys()].filter((key) => key.startsWith(`${RUN_ROOT}/`)).map((key) => key.slice(RUN_ROOT.length + 1)).sort();
/** Runner A's claim of a run whose folder holds `count` files, its final sync cut after `landed` of them: the hook's
 *  note, and `on`, which lets the disk take writes again. */
async function cutShort(count, landed, extra = {}, launch = {}) {
  const { finalSyncRelease } = await import("../dist/runner/final-sync.js");
  const one = await syncedServer();
  const a = await one.claim(3, extra, { holder: RUNNER_A, ...launch });
  for (let i = 0; i < count; i++) one.account.computer.plant.file(`/workspace/f${String(i).padStart(3, "0")}.txt`, `made up ${i}\n`);
  const put = one.disk.putObject;
  const stuck = [];
  let puts = 0;
  const cuts = [];
  one.disk.putObject = (...args) => ((puts += 1) <= landed ? put.apply(one.disk, args) : new Promise((resolve, reject) => (cuts.push(syncTally.getStore()?.cut), stuck.push(() => put.apply(one.disk, args).then(resolve, reject)))));
  const notes = [];
  const commit = async (fn) => fn({ appendEntry: async (_root, entry) => void notes.push(entry) });
  await finalSyncRelease(a.finalSync, { runId: "run-1", log: () => {}, deadlineMs: 300 })({ commit });
  assert.ok(stuck.length > 0, "the sync still runs");
  return { one, a, notes, cuts, on: () => { one.disk.putObject = put; }, late: () => Promise.allSettled(stuck.map((go) => go())) };
}

test("a runner's shutdown while its last sync still runs keeps the computer, and the next claim saves the folder whole: all 400 files, each one whole, and one deleted since stays deleted", async () => {
  const { landedNote } = await import("../dist/runner/final-sync.js");
  const { folderSyncFailedOf } = await import("../dist/run-view.js");
  const { one, a, notes, on } = await cutShort(400, 120);
  assert.equal(notes.length, 1);
  assert.deepEqual([notes[0].data.timed_out, notes[0].data.computer], [true, "c1"], "said on the run at once, of that computer");
  assert.equal(await a.park("shutdown"), true, "kept");
  assert.deepEqual(deletes(one.account), []);
  const cut = saved(one).filter((path) => /^f\d+\.txt$/.test(path));
  assert.ok(cut.length > 0 && cut.length < 400, `the sync was cut in the middle: ${cut.length}`);
  // While no runner has it: a program of the run's deletes a file that was saved, and writes one.
  rmSync(one.account.computer.plant.at(`/workspace/${cut[0]}`));
  one.account.computer.plant.file("/workspace/while-kept.txt", "written while kept\n");
  on();
  one.clock.now = T0 + 5_000;
  const b = await one.claim(5, { hadComputer: async () => true }, { holder: RUNNER_B });
  assert.deepEqual(creates(one.account), ["c1"], "the same computer");
  assert.equal(b.savedWhole, "c1");
  const all = Array.from({ length: 400 }, (_, i) => `f${String(i).padStart(3, "0")}.txt`).filter((path) => path !== cut[0]);
  assert.deepEqual(saved(one).filter((path) => path.endsWith(".txt")), [...all, "while-kept.txt"].sort(), "every file, and the deleted one not back");
  for (const path of all) assert.equal(text(one.disk.files.get(`${RUN_ROOT}/${path}`)), `made up ${Number(path.slice(1, 4))}\n`, path);
  const landed = landedNote(notes, b.savedWhole);
  assert.equal(folderSyncFailedOf(notes)?.reason, "timeout");
  assert.equal(folderSyncFailedOf([...notes, landed]), undefined, "taken back once saved");
  assert.equal(landedNote([...notes, landed], b.savedWhole), undefined, "and said once");
  await b.release();
  assert.deepEqual(deletes(one.account), ["c1"]);
});

test("the next claim puts every file of the folder again, through the same check as any save: one refused there is not saved, the computer stays in use, and the run goes on saying files may be missing until it lands", async () => {
  const { one, a, on } = await cutShort(20, 5);
  assert.equal(await a.park("shutdown"), true);
  on();
  const put = one.disk.putObject;
  const asked = [];
  let refuse = true;
  one.disk.putObject = async (key, ...rest) => {
    asked.push(key.slice(RUN_ROOT.length + 1));
    if (refuse && key.endsWith("/f007.txt")) throw new FakeDiskError(403, "AccessDenied", "refused");
    return put.call(one.disk, key, ...rest);
  };
  const b = await one.claim(5, { hadComputer: async () => true }, { holder: RUNNER_B });
  const names = Array.from({ length: 20 }, (_, i) => `f${String(i).padStart(3, "0")}.txt`);
  assert.deepEqual(names.filter((name) => !asked.includes(name)), [], "none taken as saved before");
  assert.deepEqual([creates(one.account), deletes(one.account)], [["c1"], []], "the same computer, in use");
  assert.equal(b.savedWhole, undefined, "nothing said to be saved");
  assert.equal(saved(one).includes("f007.txt"), false);
  refuse = false;
  assert.equal((await b.computer.computer.client.call("files.mkdir", { path: "/workspace/next" })).ok, true);
  assert.equal(text(one.disk.files.get(`${RUN_ROOT}/f007.txt`)), "made up 7\n", "sent again at the next save");
  await b.release();
});

test("a computer kept with its last sync cut is no other run's, and goes at its time: the next claim makes a new one and takes no note back", async () => {
  const { landedNote } = await import("../dist/runner/final-sync.js");
  const { one, a, notes, on } = await cutShort(10, 3);
  assert.equal(await a.park("shutdown"), true);
  on();
  const row = await readKept(one.store.settings, "run-1");
  assert.deepEqual([row.id, row.until, row.started], ["c1", T0 + KEEP_MS, STARTED], "as any kept one: this run's, for as long");
  const other = await one.claim(5, {}, { runId: "run-2", holder: RUNNER_B });
  assert.deepEqual(creates(one.account), ["c1", "c2"], "another run gets its own");
  await other.release();
  one.clock.now = T0 + KEEP_MS;
  const b = await one.claim(5, { hadComputer: async () => true }, { holder: RUNNER_B });
  assert.deepEqual([b.replaced?.lapsed, b.savedWhole], [true, undefined]);
  assert.ok(deletes(one.account).includes("c1"), "the kept one is gone");
  assert.equal(landedNote(notes, b.savedWhole), undefined, "what the run says stands");
  await b.release();
});

test("a person's stop while such a computer is kept: the run's end takes it off and no claim gets it back", async () => {
  const { one, a, on } = await cutShort(10, 3);
  assert.equal(await a.park("shutdown"), true);
  on();
  const { endingKept } = await import("../dist/workspace/computer-kept.js");
  assert.equal((await endingKept(one.store.settings, "run-1", 5, STARTED)).kind, "marked", "the run's end takes it as any kept one");
  const b = await one.claim(6, { hadComputer: async () => true }, { holder: RUNNER_B });
  assert.deepEqual([creates(one.account), b.savedWhole], [["c1", "c2"], undefined]);
  await b.release();
});

for (const [how, breaks] of [
  ["its vendor refuses it", (one) => { one.account.provider.attach = async () => ({ ok: false, error: { code: "refused", message: "not here" } }); }],
  ["it is gone", (one) => { one.account.computers.delete("c1"); }],
]) {
  test(`a computer kept with its last sync cut, and ${how}: the next claim goes on on a new one and takes no note back`, async () => {
    const { one, a, on } = await cutShort(10, 3);
    assert.equal(await a.park("shutdown"), true);
    on();
    const attach = one.account.provider.attach;
    breaks(one);
    const b = await one.claim(5, { hadComputer: async () => true, log: () => {} }, { holder: RUNNER_B });
    one.account.provider.attach = attach;
    assert.deepEqual([creates(one.account), b.savedWhole], [["c1", "c2"], undefined]);
    await b.release();
  });
}

test("a shutdown that hands the computer over cuts the writes its last sync still has out, once the next runner can find the computer; a park that keeps nothing cuts none", async () => {
  const { one, a, cuts, on } = await cutShort(40, 5);
  assert.ok(cuts.length > 0 && cuts.every((cut) => cut?.aborted === false), "out, and not cut before the hand-over");
  assert.equal(await a.park("shutdown"), true);
  assert.ok((await readKept(one.store.settings, "run-1")) !== undefined, "the next runner finds it");
  assert.ok(cuts.every((cut) => cut.aborted), "each write out is cut");
  on();
  const b = await one.claim(5, { hadComputer: async () => true }, { holder: RUNNER_B });
  assert.equal(b.savedWhole, "c1");
  await b.release();
  const other = await cutShort(40, 5);
  other.on();
  assert.equal(await other.a.park("approval"), false);
  assert.ok(other.cuts.every((cut) => cut.aborted === false));
});

test("the old runner's cut sync sends nothing more once the next claim has the run", async () => {
  const { one, a, on, late } = await cutShort(40, 5);
  assert.equal(await a.park("shutdown"), true);
  on();
  const b = await one.claim(5, { hadComputer: async () => true }, { holder: RUNNER_B });
  const before = saved(one);
  one.account.computer.plant.file("/workspace/later.txt", "B's\n");
  await late();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(saved(one), before, "nothing of the old runner's after the writes it had in flight");
  await b.release();
});

test("the time a computer is kept with its last sync cut, and the save its next claim makes of the whole folder, are in no interval: its time counts again once the folder is saved", async () => {
  const { ledger, admits } = ledgerOf();
  const env = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.00001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.000002" };
  const [first, next] = [ticker(), ticker()];
  const { one, a, on } = await cutShort(10, 3, { spec: SIZED, compute: { ledger, env, every: first.every } });
  const records = async () => (await intervalsOf(one)).map((row) => [row.providerId, row.startedAt, row.endedAt, row.bookedMs]);
  one.clock.now = T0 + 30_000;
  await a.settle();
  assert.equal(await a.park("shutdown"), true);
  assert.deepEqual(await records(), [["c1", T0, null, 30_000]], "booked up to the stop, the cut save's time once");
  const atStop = bookings(admits);
  on();
  one.clock.now = T0 + 90_000;
  // The whole save takes 60 s of the clock.
  const put = one.disk.putObject;
  let once = false;
  one.disk.putObject = (...args) => { if (!once) { once = true; one.clock.now += 60_000; } return put.apply(one.disk, args); };
  const b = await one.claim(5, { hadComputer: async () => true, spec: SIZED, compute: { ledger, env, every: next.every } }, { holder: RUNNER_B });
  assert.equal(b.savedWhole, "c1");
  assert.deepEqual(bookings(admits), atStop, "neither the wait nor the save again");
  one.clock.now += 20_000;
  await b.release();
  await next.settle();
  assert.deepEqual(await records(), [["c1", T0, T0 + 170_000, 50_000]], "30 s before the stop and 20 s after the save");
});

test("a runner's shutdown whose keep makes the folder's last copy itself, still running at its time or failed, keeps the computer too and says it on the runner's log", async (t) => {
  for (const how of ["late", "failed"]) {
    const one = await syncedServer();
    const lines = [];
    const a = await one.claim(3, { log: (line) => void lines.push(line) }, { holder: RUNNER_A });
    one.account.computer.plant.file("/workspace/late.txt", "whole\n");
    const put = one.disk.putObject;
    let asked = false;
    one.disk.putObject = (...args) => { asked = true; return how === "late" ? new Promise(() => {}) : Promise.reject(new FakeDiskError(503, "ServiceUnavailable", "the disk is away")); };
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let parked;
    try {
      const parking = a.park("shutdown").then((value) => value, () => false);
      for (let i = 0; i < 400 && !asked; i++) await new Promise((resolve) => setImmediate(resolve));
      assert.equal(asked, true, how);
      let done = false;
      void parking.then(() => { done = true; });
      for (let i = 0; i < 400 && !done; i++) { t.mock.timers.tick(100); await new Promise((resolve) => setImmediate(resolve)); }
      parked = await parking;
    } finally {
      t.mock.timers.reset();
    }
    assert.equal(parked, true, how);
    assert.equal(lines.filter((line) => line.includes("event=final_sync_failed")).length > 0, true, how);
    one.disk.putObject = put;
    const b = await one.claim(5, { hadComputer: async () => true }, { holder: RUNNER_B });
    assert.deepEqual([b.savedWhole, creates(one.account)], ["c1", ["c1"]], how);
    assert.equal(text(one.disk.files.get(`${RUN_ROOT}/late.txt`)), "whole\n");
    await b.release();
  }
});

test("a runner's shutdown after its last sync failed keeps the computer: the next claim takes the same one back and saves every file; a park for another reason keeps nothing", async () => {
  for (const [cause, kept] of [["shutdown", true], ["approval", false]]) {
    const one = await syncedServer();
    const a = await one.claim(3, {}, { holder: RUNNER_A });
    one.account.computer.plant.file("/workspace/late.txt", "whole\n");
    const put = one.disk.putObject;
    one.disk.putObject = async () => { throw new FakeDiskError(503, "ServiceUnavailable", "the disk is away"); };
    assert.equal((await a.finalSync.sync()).ok, false, cause);
    assert.equal(await a.park(cause), kept, cause);
    one.disk.putObject = put;
    const b = await one.claim(5, { hadComputer: async () => true }, { holder: RUNNER_B });
    assert.deepEqual([b.savedWhole, creates(one.account)], kept ? ["c1", ["c1"]] : [undefined, ["c1", "c2"]], cause);
    assert.equal(one.disk.files.has(`${RUN_ROOT}/late.txt`), kept, cause);
    await b.release();
  }
});

test("a runner that stops keeps the run's computer before it copies the folder a last time: ended in that copy, its next claim takes the same one back and saves every file", async () => {
  const { RunnerClosing } = await import("../dist/workspace/archil-claim.js");
  const { runnerCloseOf } = await import("../dist/workspace/open-commands.js");
  const { registerComputerRelease } = await import("../dist/runner/final-sync.js");
  const one = await syncedServer();
  const stops = new AbortController();
  const a = await one.claim(3, { close: runnerCloseOf(stops.signal) }, { holder: RUNNER_A });
  const hooks = [];
  registerComputerRelease({ beforeRelease: (hook) => void hooks.push(hook), beforeJobEnd() {}, releaseCut() {}, settle() {} }, a, { runId: "run-1", log: () => {} });
  one.account.computer.plant.file("/workspace/late.txt", "whole\n");
  assert.deepEqual(await a.endCommands(), []);
  assert.equal(await readKept(one.store.settings, "run-1"), undefined, "nothing kept while its runner stays");
  stops.abort(new RunnerClosing());
  const put = one.disk.putObject;
  let copying;
  const copies = new Promise((resolve) => (copying = resolve));
  one.disk.putObject = () => (copying(), new Promise(() => {}));
  // The release's hooks in their order. The runner is ended while the copy still runs: nothing after it is ever reached.
  const harness = { commit: async (fn) => fn({ appendEntry: async () => {} }) };
  void (async () => { for (const hook of hooks) await hook(harness); })().catch(() => {});
  await copies;
  assert.equal((await readKept(one.store.settings, "run-1"))?.id, "c1", "kept before the copy ended");
  one.disk.putObject = put;
  const b = await one.claim(5, { hadComputer: async () => true }, { holder: RUNNER_B });
  assert.deepEqual([b.savedWhole, creates(one.account), deletes(one.account)], ["c1", ["c1"], []]);
  assert.equal(text(one.disk.files.get(`${RUN_ROOT}/late.txt`)), "whole\n");
  await b.release();
});

test("a run that ends as its runner stops keeps no computer: the row written first is taken off and the computer goes", async () => {
  const { RunnerClosing } = await import("../dist/workspace/archil-claim.js");
  const { runnerCloseOf } = await import("../dist/workspace/open-commands.js");
  const one = await syncedServer();
  const a = await one.claim(3, { close: runnerCloseOf(AbortSignal.abort(new RunnerClosing())) }, { holder: RUNNER_A });
  await a.endCommands();
  assert.equal((await readKept(one.store.settings, "run-1"))?.id, "c1");
  await a.release();
  assert.equal(await readKept(one.store.settings, "run-1"), undefined);
  assert.deepEqual(deletes(one.account), ["c1"]);
});

/** A's release begun as its runner closes: the row that keeps the computer written, before any copy of the folder. */
async function closingFirst(launch = {}, deps = {}, ran = 0) {
  const { RunnerClosing } = await import("../dist/workspace/archil-claim.js");
  const { runnerCloseOf } = await import("../dist/workspace/open-commands.js");
  const one = await syncedServer();
  const a = await one.claim(3, { close: runnerCloseOf(AbortSignal.abort(new RunnerClosing())), ...deps }, { holder: RUNNER_A, ...launch });
  one.account.computer.plant.file("/workspace/late.txt", "whole\n");
  one.clock.now += ran;
  await a.endCommands();
  assert.equal((await readKept(one.store.settings, "run-1"))?.id, "c1");
  return { one, a };
}

const NO_SECRETS = async () => ({ body: null, sealed: null });
const saveCompute = () => ({ ledger: ledgerOf().ledger, env: { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.00001" }, every: ticker().every });
test("the time a computer is kept past its run's end for files that end could not save is in no interval: it counts again from when the next message's claim takes it back", async () => {
  const { runnerCloseOf } = await import("../dist/workspace/open-commands.js");
  const { ledger } = ledgerOf();
  const env = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.00001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.000002" };
  const [first, next] = [ticker(), ticker()];
  const one = await syncedServer();
  one.store.runs.launch = NO_SECRETS;
  const claim = (epoch, every, holder) => one.claim(epoch, { hadComputer: async () => epoch > 3, close: runnerCloseOf(new AbortController().signal), keepsUnsaved: true, spec: SIZED, compute: { ledger, env, every } }, { holder, agentId: "agent-1" });
  const records = async () => (await intervalsOf(one)).map((row) => [row.providerId, row.startedAt, row.endedAt, row.bookedMs]);
  const a = await claim(3, first.every, RUNNER_A);
  one.account.computer.plant.file("/workspace/last.txt", "whole\n");
  one.clock.now = T0 + 30_000;
  const put = one.disk.putObject;
  one.disk.putObject = async () => { throw new Error("the disk is away"); };
  assert.equal((await a.finalSync.sync({ last: true })).ok, false);
  assert.equal(await a.finalSync.keepUnsaved(), true);
  await a.settle();
  assert.equal(await a.parkUnsaved(), true);
  await a.release();
  assert.deepEqual([await records(), deletes(one.account)], [[["c1", T0, null, 30_000]], []], "booked up to the end");
  one.disk.putObject = put;
  one.clock.now += 6 * 60_000;
  const b = await claim(5, next.every, RUNNER_B);
  assert.equal(b.savedBeside, "c1");
  await b.finalSync.open();
  assert.equal(text(one.disk.files.get(`${RUN_ROOT}/last.txt`)), "whole\n");
  one.clock.now += 2 * 60_000;
  await b.settle();
  await b.release();
  await next.settle();
  assert.deepEqual([await records(), deletes(one.account)], [[["c1", T0, T0 + 510_000, 150_000]], ["c1"]], "30 s of the first turn and the 2 minutes of the second");
});

for (const [how, last] of [["the run ends", true], ["the run parks", false]])
  test(`a sandbox that mounts the folder, kept for files the last save left and taken back by the next message, answers that the folder is saved only where a save was made: ${how}`, async (t) => {
    const { withArchilRegion } = await import("../dist/archil-settings.js");
    const { runnerCloseOf } = await import("../dist/workspace/open-commands.js");
    const { one, computer, claim, workspace, providers } = await regionalBox(t);
    await computer.release();
    const { client } = one.account.computer;
    const call = client.call;
    let [away, saves] = [true, 0];
    one.store.runs.launch = NO_SECRETS;
    client.call = (method, ...rest) => (method === "mount.sync" ? (saves++, Promise.resolve({ ok: true, value: { exitCode: away ? 1 : 0 } })) : call.call(client, method, ...rest));
    const turn = (epoch) => one.claim(epoch, { providers, workspace, startNow: true, hadComputer: async () => epoch > 5, keepsUnsaved: true, spec: SIZED, compute: saveCompute(), close: runnerCloseOf(new AbortController().signal), settings: withArchilRegion({}, claim), ...archilMount(claim) }, { agentId: "agent-1" });
    const a = await turn(5);
    assert.equal(a.savedBeside, undefined);
    assert.equal((await a.finalSync.sync({ last: true })).ok, false);
    assert.equal(await a.finalSync.keepUnsaved(), true);
    assert.equal(await a.parkUnsaved(), true);
    await a.release();
    [away, saves] = [false, 0];
    const b = await turn(7);
    assert.deepEqual([creates(one.account).at(-1), b.savedBeside, b.savedWhole], ["c2", "c2", undefined], "the same one, its note standing until a save landed");
    assert.deepEqual([await b.finalSync.sync(last ? { last: true } : undefined), saves], last ? [{ ok: true, value: undefined }, 1] : [undefined, 0]);
    await b.release();
  });

for (const how of ["release", "leave"]) test(`a runner whose computer the run's next claim took back meanwhile lets nothing go at its ${how}: the next claim works on in it`, async () => {
  const { one, a } = await closingFirst();
  const b = await one.claim(5, { hadComputer: async () => true }, { holder: RUNNER_B });
  assert.equal(b.savedWhole, "c1");
  assert.ok(!(await a[how]()));
  await a.release();
  assert.deepEqual(deletes(one.account), []);
  one.account.computer.plant.file("/workspace/after.txt", "b's\n");
  assert.equal((await b.finalSync.sync()).ok, true);
  assert.equal(text(one.disk.files.get(`${RUN_ROOT}/after.txt`)), "b's\n");
  await b.release();
  assert.deepEqual(deletes(one.account), ["c1"]);
});

for (const how of ["settle", "release", "leave"]) test(`the time of a computer the run's next claim took back, its stopping runner's ${how} after that, is booked up to that runner's keep and then from the next claim's start`, async () => {
  const { ledger } = ledgerOf();
  const env = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.00001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.000002" };
  let lost = false;
  // A claim that lost the run books nothing: its ledger refuses every step.
  const paid = { ...ledger.paid, admit: async (step) => (lost ? Promise.reject(new Error("the claim lost the run")) : ledger.paid.admit(step)) };
  const [first, next] = [ticker(), ticker()];
  const { one, a } = await closingFirst({}, { spec: SIZED, compute: { ledger: { ...ledger, paid }, env, every: first.every } }, 30_000);
  one.clock.now += 10_000;
  lost = true;
  const b = await one.claim(5, { hadComputer: async () => true, spec: SIZED, compute: { ledger, env, every: next.every } }, { holder: RUNNER_B });
  assert.equal(b.savedWhole, "c1");
  one.clock.now += 20_000;
  await a[how]();
  await a.release();
  one.clock.now += 5_000;
  await b.settle();
  await b.release();
  assert.deepEqual((await intervalsOf(one)).map((row) => [row.providerId, row.bookedMs]), [["c1", 55_000]], "30 s before the keep and 25 s of the next claim's");
  assert.equal(one.store.computerIntervals.owed.size, 0);
});

test("the time a stopping runner's computer is kept counts from the end of its last copy; a park with its own end, as the runner closes, makes its copy and keeps it no longer than that", async () => {
  const stops = await closingFirst();
  stops.one.clock.now = T0 + 7 * 60_000;
  assert.equal(await stops.a.park("shutdown"), true);
  assert.equal((await readKept(stops.one.store.settings, "run-1")).until, T0 + 17 * 60_000);
  assert.equal(text(stops.one.disk.files.get(`${RUN_ROOT}/late.txt`)), "whole\n");
  const parks = await closingFirst();
  assert.equal(await parks.a.keepRow(parks.one.clock.now + 60_000), true);
  assert.equal(text(parks.one.disk.files.get(`${RUN_ROOT}/late.txt`)), "whole\n");
  const { until } = await readKept(parks.one.store.settings, "run-1");
  assert.equal(until, T0 + 60_000);
  assert.equal(await parks.a.park("approval"), true);
  assert.equal((await readKept(parks.one.store.settings, "run-1")).until, until);
});

/** Runner B took the computer A's stop kept, and saves its folder whole, 30 files, when `how` comes after the tenth. */
async function saveCut(how, extra = {}) {
  const { one, a, on } = await cutShort(30, 5, extra);
  await a.settle?.();
  assert.equal(await a.park("shutdown"), true);
  on();
  const put = one.disk.putObject;
  const leaves = new AbortController();
  let puts = 0;
  let stuck;
  const reached = new Promise((resolve) => (stuck = resolve));
  one.disk.putObject = async (...args) => {
    if ((puts += 1) < 10) return put.apply(one.disk, args);
    if (how === "killed") return (stuck(), new Promise(() => {}));
    if (puts === 10 && how === "lost") one.store.runs.take("run-1", 6);
    if (puts === 10) leaves.abort(new Error("the claim's work is cut"));
    throw new FakeDiskError(503, "ServiceUnavailable", "cut");
  };
  one.clock.now = T0 + 8 * 60_000;
  const b = one.claim(5, { hadComputer: async () => true, ...extra, signal: leaves.signal }, { holder: RUNNER_B }).then((claimed) => ({ claimed }), (error) => ({ error }));
  if (how === "killed") await reached;
  else assert.ok((await b).error, how);
  one.disk.putObject = put;
  return one;
}

for (const [how, says] of [["stops", "that stops"], ["lost", "that loses the run"], ["killed", "ended at once"]]) test(`a second runner ${says} while it saves the folder whole leaves the computer to the next claim, which saves every file`, async () => {
  const one = await saveCut(how);
  assert.deepEqual(deletes(one.account), [], "the only copy of its files is not let go");
  // Past the end its first keep had.
  one.clock.now = T0 + 12 * 60_000;
  const c = await one.claim(7, { hadComputer: async () => true }, { holder: RUNNER_A });
  assert.deepEqual([c.savedWhole, creates(one.account), deletes(one.account)], ["c1", ["c1"], []]);
  assert.equal(saved(one).filter((path) => /^f\d+\.txt$/.test(path)).length, 30);
  assert.equal(await readKept(one.store.settings, "run-1"), undefined, "its own once saved");
  await c.release();
  assert.deepEqual(deletes(one.account), ["c1"]);
});

for (const [how, says] of [["killed", "ended"], ["lost", "lost the run"]]) test(`the time a computer waits after a runner ${says} while it saved the folder is booked to nobody: 40 minutes later the next claim books from when it holds the folder`, async () => {
  const { ledger, admits } = ledgerOf();
  const env = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.00001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.000002" };
  const every = ticker();
  const compute = { ledger, env, every: every.every };
  const one = await saveCut(how, { spec: SIZED, compute });
  const atStop = bookings(admits);
  const before = (await intervalsOf(one)).map((row) => row.bookedMs);
  assert.equal(one.store.computerIntervals.owed.size, 0);
  one.clock.now = T0 + 48 * 60_000;
  const c = await one.claim(7, { hadComputer: async () => true, spec: SIZED, compute }, { holder: RUNNER_A });
  assert.deepEqual([c.savedWhole, creates(one.account)], ["c1", ["c1"]]);
  assert.deepEqual(bookings(admits), atStop, "none of the wait");
  one.clock.now += 20_000;
  await c.release();
  await every.settle();
  assert.deepEqual((await intervalsOf(one)).map((row) => row.bookedMs), before.map((ms) => ms + 20_000), "20 s after the save");
});

test("a computer whose folder takes longer to save than its row's hour is kept while the save goes on", async (t) => {
  const { one, a, on } = await cutShort(30, 5);
  assert.equal(await a.park("shutdown"), true);
  on();
  const put = one.disk.putObject;
  const ends = [];
  // Each file takes six minutes, on the claim's clock and the store's: three hours in all.
  let at = Date.now();
  t.mock.method(Date, "now", () => at);
  one.disk.putObject = async (...args) => {
    at += 6 * 60_000;
    one.clock.now += 6 * 60_000;
    const landed = await put.apply(one.disk, args);
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    ends.push([one.clock.now, (await readKept(one.store.settings, "run-1")).until]);
    await one.janitor();
    return landed;
  };
  const b = await one.claim(5, { hadComputer: async () => true }, { holder: RUNNER_B });
  assert.ok(ends.length >= 30 && ends.at(-1)[0] > T0 + 2 * 60 * 60_000, "longer than an hour");
  assert.ok(ends.every(([clock, until]) => until > clock), "never over while it is saved");
  assert.deepEqual([b.savedWhole, creates(one.account), deletes(one.account)], ["c1", ["c1"], []]);
  await b.release();
});

test("a computer whose later end the store took, its answer lost, is still its claim's once its folder is saved", async (t) => {
  const { one, a, on } = await cutShort(30, 5);
  assert.equal(await a.park("shutdown"), true);
  on();
  const { settings } = one.store;
  const { replaceIf } = settings;
  let lost = 0;
  settings.replaceIf = async (...args) => {
    const took = await replaceIf.apply(settings, args);
    if (took && lost === 0 && args[1]?.taker?.saving && args[2].until > args[1].until) throw ((lost += 1), new Error("the answer was lost"));
    return took;
  };
  const put = one.disk.putObject;
  let at = Date.now();
  t.mock.method(Date, "now", () => at);
  one.disk.putObject = async (...args) => {
    at += 6 * 60_000;
    one.clock.now += 6 * 60_000;
    const landed = await put.apply(one.disk, args);
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
    return landed;
  };
  const b = await one.claim(5, { hadComputer: async () => true }, { holder: RUNNER_B });
  assert.equal(lost, 1);
  assert.deepEqual([b.savedWhole, creates(one.account), deletes(one.account)], ["c1", ["c1"], []]);
  assert.equal(await readKept(settings, "run-1"), undefined, "its own once saved");
  await b.release();
});

test("a disk that can't be listed as a kept computer's folder is saved leaves the computer to the next claim", async () => {
  const { one, a, on } = await cutShort(30, 5);
  assert.equal(await a.park("shutdown"), true);
  on();
  const list = one.disk.listPage;
  let asked = 0;
  one.disk.listPage = async () => { asked += 1; throw new FakeDiskError(503, "ServiceUnavailable", "the disk is away"); };
  await assert.rejects(one.claim(5, { hadComputer: async () => true }, { holder: RUNNER_B }));
  assert.ok(asked > 0, "it was to be listed");
  assert.deepEqual(deletes(one.account), []);
  one.disk.listPage = list;
  const c = await one.claim(6, { hadComputer: async () => true }, { holder: RUNNER_A });
  assert.deepEqual([c.savedWhole, creates(one.account)], ["c1", ["c1"]]);
  assert.equal(saved(one).filter((path) => /^f\d+\.txt$/.test(path)).length, 30);
  await c.release();
});

test("a computer that is gone while its folder is saved whole is not kept: its row goes, and the next claim starts a new one", async () => {
  const { one, a, on } = await cutShort(30, 5);
  assert.equal(await a.park("shutdown"), true);
  on();
  const { putObject } = one.disk;
  const { connect } = one.account.provider;
  let gone = false;
  let puts = 0;
  one.account.provider.connect = async (ref) => {
    const connected = await connect(ref);
    if (!connected.ok || ref.id !== "c1") return connected;
    const client = connected.value.client;
    const call = (...args) => (gone ? Promise.resolve({ ok: false, error: { code: "gone", message: "the sandbox is gone", retryable: false } }) : client.call(...args));
    return { ok: true, value: { ...connected.value, client: Object.assign(Object.create(client), { call }) } };
  };
  one.disk.putObject = async (...args) => {
    if ((puts += 1) === 10) (gone = true, one.account.computers.delete("c1"));
    return putObject.apply(one.disk, args);
  };
  const b = await one.claim(5, { hadComputer: async () => true, reconnect: FAST }, { holder: RUNNER_B }).then((claimed) => ({ claimed }), (error) => ({ error }));
  assert.ok(gone);
  const row = await readKept(one.store.settings, "run-1");
  assert.ok(row === undefined || row.ended === true, JSON.stringify(row));
  assert.deepEqual([...new Set(deletes(one.account))], ["c1"]);
  await b.claimed?.release();
  const c = await one.claim(7, { hadComputer: async () => true, reconnect: FAST }, { holder: RUNNER_A });
  assert.equal(c.savedWhole, undefined);
  assert.ok(creates(one.account).length > 1, "a new one");
  await c.release();
});

test("a run a person cancels while its folder is saved whole ends with no computer kept: its end lets it go", async () => {
  const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");
  const one = await saveCut("stops");
  one.store.runs.take("run-1", 5);
  one.store.runs.end("run-1");
  one.store.runs.set("run-1", "cancelled");
  const setting = { kind: "sandbox", provider: "daytona" };
  (await one.store.runs.get("run-1")).revisionId = "rev";
  const runs = { ...one.store.runs, launch: async () => ({ body: { input: {}, title: "Test", place: { mode: "runner" } } }) };
  const agents = { ...one.store.agents, revision: async () => ({ body: { computer: setting } }) };
  assert.equal((await readKept(one.store.settings, "run-1"))?.id, "c1", "kept, as it was cut");
  await runEndComputers({ store: { ...one.store, runs, agents }, computers: { kinds: KINDS, providers: { daytona: () => one.account.provider }, keyOf: (name) => getSealedKey(one.store, one.sealKey, name) }, env: {}, sealKey: one.sealKey, log: () => {}, retryMs: 50 })({ runId: "run-1", epoch: 5, startedAt: STARTED });
  assert.deepEqual(deletes(one.account), ["c1"]);
  assert.ok([undefined, true].includes((await readKept(one.store.settings, "run-1"))?.ended));
});

test("a second runner lost while it saves the folder whole says nothing is saved: what the run says stands", async () => {
  const { landedNote } = await import("../dist/runner/final-sync.js");
  const { one, a, notes, on } = await cutShort(30, 5);
  assert.equal(await a.park("shutdown"), true);
  on();
  const put = one.disk.putObject;
  const leaves = new AbortController();
  let puts = 0;
  one.disk.putObject = async (...args) => { if ((puts += 1) === 10) leaves.abort(new Error("the runner stops")); if (puts >= 10) throw new FakeDiskError(503, "ServiceUnavailable", "cut"); return put.apply(one.disk, args); };
  const b = await one.claim(5, { hadComputer: async () => true }, { holder: RUNNER_B, signal: leaves.signal }).catch((error) => ({ error }));
  assert.ok(saved(one).filter((path) => /^f\d+\.txt$/.test(path)).length < 30, "cut in the middle");
  assert.equal(b.savedWhole, undefined);
  assert.equal(landedNote(notes, b.savedWhole), undefined);
  one.disk.putObject = put;
  await b.release?.();
});

test("a park's keep whose own copy fails after the final sync landed answers why, and logs one alertable line without the provider's words; a keep refused for another reason answers no lost copy and logs none", async () => {
  const lost = await syncedServer();
  const lines = [];
  const a = await lost.claim(3, { log: (line) => void lines.push(line) });
  assert.equal((await a.finalSync.sync()).ok, true, "the final sync landed");
  assert.equal(await a.finalSync.lostAtKeep(), undefined, "no keep asked yet");
  lost.account.computer.plant.file("/workspace/after-final.log", "x");
  lost.disk.putObject = async () => { throw new FakeDiskError(503, "ServiceUnavailable", "the disk is away"); };
  assert.equal(await a.keepRow(), false);
  assert.equal(typeof (await a.finalSync.lostAtKeep())?.code, "string");
  assert.equal(await a.park("approval"), false);
  const alerts = lines.filter((line) => line.includes("event=final_sync_failed"));
  assert.equal(alerts.length, 1, "said once, by the keep the park reuses");
  assert.match(alerts[0], / run=run-1 provider=daytona level=error code=\w+ /);
  assert.doesNotMatch(alerts[0], /the disk is away|after-final/);
  assert.deepEqual(deletes(lost.account), ["c1"], "the computer went");

  // The claim is another runner's by the keep's write: the row is refused, the folder had landed.
  const other = await syncedServer();
  const quiet = [];
  const b = await other.claim(3, { log: (line) => void quiet.push(line) });
  assert.equal((await b.finalSync.sync()).ok, true);
  other.store.runs.take("run-1", 6);
  assert.equal(await b.keepRow(), false);
  assert.equal(await b.finalSync.lostAtKeep(), undefined);
  assert.deepEqual(quiet.filter((line) => line.includes("event=final_sync_failed")), []);

  // The final sync itself failed: that is said already, and the keep makes no copy of its own.
  const first = await syncedServer();
  const c = await first.claim(3);
  first.account.computer.plant.file("/workspace/late.log", "x");
  first.disk.putObject = async () => { throw new FakeDiskError(503, "ServiceUnavailable", "the disk is away"); };
  assert.equal((await c.finalSync.sync()).ok, false);
  assert.equal(await c.keepRow(), false);
  assert.equal(await c.finalSync.lostAtKeep(), undefined);
});

test("a synced folder is copied while its computer stays in use, before the final sync, which still lands what comes after; once the computer was let go there is nothing to copy", async () => {
  const one = await syncedServer();
  const a = await one.claim(4);
  one.account.computer.plant.file("/workspace/answer.txt", "the job's\n");
  assert.equal((await a.finalSync.copy()).ok, true);
  assert.equal(text(one.disk.files.get(`${RUN_ROOT}/answer.txt`)), "the job's\n");
  one.account.computer.plant.file("/workspace/after.txt", "the look-back's\n");
  assert.equal((await a.finalSync.sync()).ok, true);
  assert.equal(text(one.disk.files.get(`${RUN_ROOT}/after.txt`)), "the look-back's\n");
  await a.release();
  assert.equal(await a.finalSync.copy(), undefined);
});

test("a call that changes the folder while the copy before the look-back runs waits for it and answers its own result; once the copy was given up, it fails at once", async (t) => {
  const { FINAL_SYNC_MS } = await import("../dist/workspace/synced-folder.js");
  const one = await syncedServer();
  const a = await one.claim(4);
  const client = a.computer.computer.client;
  one.account.computer.plant.file("/workspace/answer.txt", "the job's\n");
  const put = one.disk.putObject;
  let go;
  one.disk.putObject = (...args) => new Promise((resolve) => (go = () => resolve(put.apply(one.disk, args))));
  const copied = a.finalSync.copy();
  await until(() => go, "the copy waits on the disk");
  const made = client.call("files.mkdir", { path: "/workspace/during" });
  one.disk.putObject = put;
  go();
  assert.equal((await copied).ok, true);
  assert.equal((await made).ok, true, "its own answer, not a refusal");

  one.account.computer.plant.file("/workspace/late.txt", "x");
  let asked = false;
  one.disk.putObject = () => ((asked = true), new Promise(() => {}));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    void a.finalSync.copy();
    for (let turn = 0; turn < 200 && !asked; turn++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(asked, true, "the copy waits on the disk");
    let late;
    const after = client.call("files.mkdir", { path: "/workspace/after" }).then((answer) => (late = answer));
    t.mock.timers.tick(FINAL_SYNC_MS);
    for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(late, undefined, "a copy not given up yet is still waited for");
    a.finalSync.copyLeft();
    await after;
    assert.equal(late.ok, false);
    assert.match(late.error.message, /ran, but the run's folder could not be made durable/);
  } finally {
    t.mock.timers.reset();
  }
});

test("a park after a final sync that landed, whose keep's own sync never answers, keeps nothing once the final sync's bound passes: the computer goes as at the run's end, the park never held", async (t) => {
  const { FINAL_SYNC_MS } = await import("../dist/workspace/synced-folder.js");
  const one = await syncedServer();
  const a = await one.claim(3);
  assert.equal((await a.finalSync.sync()).ok, true, "the final sync landed");
  // Written after it: the keep's sync has a delta to land, and the disk never answers it.
  one.account.computer.plant.file("/workspace/after-final.log", "x");
  let putAsked = false;
  one.disk.putObject = () => ((putAsked = true), new Promise(() => {}));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let parked;
  const turns = async (n) => {
    for (let turn = 0; turn < n; turn++) await new Promise((resolve) => setImmediate(resolve));
  };
  try {
    void a.park("approval").then((kept) => (parked = { kept }));
    // The keep's sync is under way (its bound's timer set before it was asked), with the clock not yet moved.
    for (let turn = 0; turn < 200 && !putAsked; turn++) await turns(1);
    assert.equal(putAsked, true, "the keep's sync asked the disk");
    t.mock.timers.tick(FINAL_SYNC_MS - 1);
    await turns(20);
    assert.equal(parked, undefined, "the park still waits for its sync just before the bound");
    t.mock.timers.tick(1);
    await turns(20);
  } finally {
    t.mock.timers.reset();
  }
  assert.deepEqual(parked, { kept: false }, "the park answered at the bound, keeping nothing");
  assert.deepEqual(await a.finalSync.lostAtKeep(), { code: "timeout", late: true }, "why, for the loop's park to say on the run");
  assert.equal(await readKept(one.store.settings, "run-1"), undefined, "no row");
  assert.deepEqual(deletes(one.account), ["c1"], "the computer went");
});

test("a claim whose computer holds no synced folder has no final sync", async () => {
  const plain = await server();
  assert.equal((await plain.claim(3)).finalSync, undefined, "a desktop with no synced folder");
});

test("a kept computer holding the run's folder another way is not taken back: as any kind or provider mismatch, the claim's launch deletes it as an older claim's and makes a new one, its row and mount token left to its keep's end", async () => {
  const one = await syncedServer();
  const made = await one.account.provider.create({ labels: { "agentrun.run": "run-1", "agentrun.epoch": "3", "agentrun.run.server": one.whose.server, "agentrun.run.start": String(one.whose.startedAt) }, mount: { kind: "archil", disk: "dsk-1", region: "aws-us-east-1", folder: "acme/r1/work" } });
  await one.store.settings.put(keptKeyOf("run-1"), { provider: "daytona", kind: "sandbox", id: made.value.id, name: made.value.name, epoch: 3, until: T0 + KEEP_MS, started: STARTED, folder: "archil" });
  const resumed = await one.claim(5, { hadComputer: async () => true });
  assert.deepEqual(creates(one.account), ["c1", "c2"], "a new sandbox");
  assert.deepEqual(deletes(one.account), ["c1"], "the kept one deleted, never attached");
  assert.equal(one.account.calls.some(([verb, id]) => verb === "attach" && id === "c1"), false);
  assert.deepEqual([one.mounts.inherited, one.mounts.revoked], [0, 0], "its Archil token is still the parking claim's");
  assert.equal((await readKept(one.store.settings, "run-1")).id, "c1", "its row is left to its keep's end");
  assert.equal(resumed.computer.kind, "sandbox");
  await resumed.release();
});

test("a park closes the desktop's live view with what the run waits for and until when it is kept, never `ended`", async () => {
  for (const cause of ["approval", "answer", "cap", "refusal", "workflow"]) {
    const one = await server();
    const closes = [];
    const openComputerView = async () => ({ ok: true, view: { close: (why) => void closes.push(why) } });
    const first = await one.claim(3, { openComputerView });
    assert.equal(await first.park(cause), true);
    assert.deepEqual(closes, [{ parked: cause, until: T0 + KEEP_MS }], cause);
    await first.release();
    assert.equal(closes.length, 1, "the release after the park closes nothing more");
  }
});

test("a paired computer and --faux's desktop are never kept: their park lets them go as the run's end does", async () => {
  const faux = fauxComputers();
  const store = memoryStore();
  const fauxDesk = await computerForClaim({ runId: "run-1", epoch: 3, ...WHOSE, computer: { kind: "desktop", provider: "faux-desktop" } }, store, { mode: 1, kinds: faux.kinds, keyTable: faux.keyTable, launch: faux.launch, providers: {}, spec: () => ({ image: "faux", lifetimeMs: 60_000, network: "open" }), check: { readBackOf }, workspace: localWorkspace(scratch()) });
  assert.equal(fauxDesk.keeps, undefined, "--faux's desktop");
  assert.equal(await fauxDesk.park(), false);
  assert.equal(store.settings.rows.size, 0);
  assert.equal(store.computerIntervals.rows.size, 0, "--faux's desktop is no computer of a provider's: no interval");

  const driver = new FakeUiDriver({ groups: ["screen", "input.pointer", "input.keys", "apps", "ui"] });
  const row = { id: "c-1", name: "Test Mac", hello: driver.hello(), driver: "0", labels: { owner: "test" }, pairingId: "p-1", createdAt: 0, seenAt: 0, revokedAt: null };
  const hub = new AttachHub();
  const [served, computer] = socketPair();
  serveUiSocket(driver, computer);
  assert.equal((await hub.accept(pairedOf(row), served)).ok, true);
  try {
    const pairedStore = memoryStore();
    const held = await computerForClaim({ runId: "run-1", epoch: 3, ...WHOSE, computer: { kind: "desktop", provider: row.id } }, pairedStore, { mode: 1, kinds: KINDS, sealKey: randomBytes(32), providers: {}, spec: () => ({ image: "attached", lifetimeMs: 60_000, network: "open" }), check: { readBackOf, epoch: 3 }, workspace: localWorkspace(scratch()), attached: { rows: async () => [row], hub } });
    assert.equal(held.keeps, undefined, "a paired computer");
    assert.equal(await held.park(), false);
    assert.equal(pairedStore.settings.rows.size, 0);
    assert.equal(pairedStore.computerIntervals.rows.size, 0, "a paired computer is no computer of the run's own: no interval");
  } finally {
    driver.close();
  }
});

function socketPair() {
  const ends = [{ text: [], closes: [] }, { text: [], closes: [] }];
  let closed;
  const side = (me, peer) => ({
    send(text) { if (!closed) queueMicrotask(() => peer.text.forEach((listener) => listener(text))); },
    close(code, reason) {
      if (closed) return;
      closed = { code, reason };
      queueMicrotask(() => [...me.closes, ...peer.closes].forEach((listener) => listener(code, reason)));
    },
    onText(listener) { me.text.push(listener); },
    onClose(listener) { me.closes.push(listener); },
    get closed() { return closed; },
  });
  return [side(ends[0], ends[1]), side(ends[1], ends[0])];
}

// Each computer a run made, from its create to its proven delete (computer-intervals.ts): the rows the claim, its park,
// its release and the janitor write. The expected rows are worked out from the vendor's ids (c1, c2, ...) and the test's
// clock, under the setting's provider (e2b): this server's id for the provider, not the provider object's own ("fake").
const intervalsOf = (one) => one.store.computerIntervals.forRun("run-1");

test("a run's desktop has an interval: opened at its create by the provider's id, the create's asks null where it asked none; kept at the park; ended when the keep's end deletes it", async () => {
  const one = await server();
  const first = await one.claim(3);
  const opened = { runId: "run-1", provider: "e2b", providerId: "c1", kind: "desktop", gpuType: null, gpuCount: null, cpus: null, memoryMb: null, diskGb: null, startedAt: T0, connectedAt: T0 };
  assert.deepEqual(await intervalsOf(one), [{ ...opened, kept: false, endedAt: null, bookedMs: 0 }]);
  one.clock.now = T0 + 30_000;
  assert.equal(await first.park(), true);
  assert.deepEqual(await intervalsOf(one), [{ ...opened, kept: true, endedAt: null, bookedMs: 0 }], "kept past its claim, not ended");
  one.clock.now = T0 + 30_000 + KEEP_MS;
  assert.deepEqual(await one.janitor(), { ended: ["c1"], failed: [] });
  assert.deepEqual(await intervalsOf(one), [{ ...opened, kept: true, endedAt: T0 + 30_000 + KEEP_MS, bookedMs: 0 }], "ended when its delete answered ok");
});

test("the seconds a kept computer's delete runs it again for its folder open no interval and no hold: the same one ends later, and nothing more is booked", async () => {
  const one = await server();
  await (await one.claim(3)).park();
  const [parked] = await intervalsOf(one);
  one.clock.now = T0 + KEEP_MS;
  const release = one.account.provider.release;
  one.account.provider.release = async (...args) => {
    one.clock.now += 20_000;
    return release.apply(one.account.provider, args);
  };
  assert.deepEqual(await one.janitor(), { ended: ["c1"], failed: [] });
  assert.deepEqual(await intervalsOf(one), [{ ...parked, endedAt: T0 + KEEP_MS + 20_000 }]);
});

test("a run's sandbox released at its end is ended at that moment; a release whose delete fails leaves it open, never a guessed end", async () => {
  const one = await server(SANDBOX);
  const first = await one.claim(3, { spec: () => ({ ...SPEC(), cpus: 2, memoryMb: 4096 }) });
  one.clock.now = T0 + 90_000;
  await first.release();
  assert.deepEqual(await intervalsOf(one), [{ runId: "run-1", provider: "docker", providerId: "c1", kind: "sandbox", gpuType: null, gpuCount: null, cpus: 2, memoryMb: 4096, diskGb: null, startedAt: T0, connectedAt: T0, kept: false, endedAt: T0 + 90_000, bookedMs: 0 }]);

  const two = await server(SANDBOX);
  const held = await two.claim(3);
  two.account.provider.release = async () => ({ ok: false, error: { code: "unavailable", message: "the vendor did not answer" } });
  await assert.rejects(held.release(), /the vendor did not answer/);
  assert.deepEqual((await intervalsOf(two)).map((row) => [row.providerId, row.endedAt]), [["c1", null]], "left open: no delete was proven");
});

test("an earlier claim's computer let go by a later claim's launch is ended; the new one is opened beside it", async () => {
  const one = await server();
  await one.claim(3);
  // The runner that held claim 3 is lost: claim 5 lets its desktop go (releaseOlderClaims) and makes a new one.
  one.clock.now = T0 + 60_000;
  const later = await one.claim(5);
  assert.deepEqual((await intervalsOf(one)).map((row) => [row.providerId, row.startedAt, row.endedAt]), [["c1", T0, T0 + 60_000], ["c2", T0 + 60_000, null]]);
  await later.release();
});

test("an earlier claim's computer deleted before another one's delete failed keeps its end, though the later claim fails (#3332 review)", async () => {
  const one = await server();
  await one.claim(3);
  // A second computer of claim 3 (a lost runner's retry), whose delete the vendor refuses.
  one.account.computers.set("x9", { id: "x9", labels: { ...one.account.computers.get("c1").labels } });
  const release = one.account.provider.release.bind(one.account.provider);
  one.account.provider.release = async (ref, how) => (ref.id === "x9" ? { ok: false, error: { code: "unavailable", message: "the vendor did not answer" } } : release(ref, how));
  one.clock.now = T0 + 60_000;
  await assert.rejects(one.claim(5), (error) => /E2B answered with an error\. The server log has the details\.$/.test(error.message) && !error.message.includes("the vendor did not answer"));
  assert.deepEqual((await intervalsOf(one)).map((row) => [row.providerId, row.endedAt]), [["c1", T0 + 60_000]], "c1's delete answered ok: its end is kept");
});

test("a resumed kept desktop is the same interval: no second row, and the run's end ends it", async () => {
  const one = await server();
  await (await one.claim(3)).park();
  one.clock.now = T0 + 60_000;
  const resumed = await one.claim(5, { hadComputer: async () => true });
  one.clock.now = T0 + 120_000;
  await resumed.release();
  assert.deepEqual((await intervalsOf(one)).map((row) => [row.providerId, row.kept, row.endedAt]), [["c1", true, T0 + 120_000]]);
});

test("an interval that can't be written never fails the claim: it is said on the log, and the computer is the run's as before", async () => {
  const one = await server();
  one.store.computerIntervals = memoryIntervals({ fail: true });
  const said = [];
  const held = await one.claim(3, { log: (line) => void said.push(line) });
  assert.equal(held.computer.kind, "desktop");
  assert.equal(await held.park(), true, "its park keeps it as before");
  assert.deepEqual(said.filter(notStep), ["the computer interval of e2b c1 (run run-1) was not written: the store is down", "the computer interval of e2b c1's first connection was not written: the store is down", "the computer interval of e2b c1 was not written: the store is down"]);
});

// A computer's time on the run's ledger (compute-cost.ts), priced by the operator's per-resource settings: its first
// stretch held before its create, each stretch booked and the next held, the rest booked when it is let go. The ledger
// here records each admit and settle; `refuse` refuses a hold (never an owed booking) in the cap's words.
function ledgerOf({ refuse = () => false } = {}) {
  const admits = [];
  const settles = [];
  const pauses = [];
  const paid = {
    async admit(request) {
      if (!request.owed && refuse(request)) throw Object.assign(new Error("spend_cap_reached: this run's cap of $0.01 has no room for the computer's next stretch"), { code: "spend_cap_reached", forGood: false });
      admits.push(request);
      return {};
    },
    async settle(id, usd, options) {
      settles.push([id, usd, options?.givenBack === true]);
      return usd;
    },
  };
  return { admits, settles, pauses, ledger: { paid, pause: async (refusal) => void pauses.push(refusal) } };
}
/** $0.00001 a vCPU-second and $0.000002 a GiB-second on e2b: 2 vCPUs and 4 GiB cost $0.000028 a second, $0.0084 a stretch. */
const PRICES = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_E2B: "0.00001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_E2B: "0.000002" };
const SIZED = () => ({ ...SPEC(), cpus: 2, memoryMb: 4096 });
/** The meter's timer, run by hand: `tick()` runs each stretch's tick once and waits for it. */
function ticker() {
  const ticks = new Set();
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  return { every: (tick) => (ticks.add(tick), () => ticks.delete(tick)), settle, tick: async () => { for (const tick of ticks) tick(); await settle(); } };
}
const bookings = (admits) => admits.filter((one) => one.owed && !one.hold).map((one) => [one.tag, Math.round(one.holdUsd * 1e9) / 1e9]);

test("a priced computer's first stretch is held before its create; a cap with no room for it makes nothing, in the cap's words", async () => {
  const one = await server();
  const { ledger, admits } = ledgerOf({ refuse: () => true });
  await assert.rejects(one.claim(3, { spec: SIZED, compute: { ledger, env: PRICES } }), /spend_cap_reached: this run's cap of \$0\.01 has no room for the computer's next stretch/);
  assert.deepEqual(creates(one.account), [], "nothing made, nothing billed");
  assert.deepEqual(admits, [], "nothing held");
});

for (const answer of ["immediate", "delayed", "failed"]) test(`a pane start deadline keeps the interval open until confirmed deletion: ${answer}`, { timeout: 10_000 }, async (t) => {
  const { sharedBox } = await import("../dist/runner/codex-attach.js");
  const { boxWork } = await import("../dist/runner/pane-bridge.js");
  const { boxRun } = await import("../dist/runner/pi-box.js");
  const { activityClock } = await import("../dist/runner/activity-clock.js");
  const one = await server({ setting: { kind: "sandbox", provider: "e2b" }, groups: SANDBOX.groups });
  let metering = false;
  const every = () => {
    metering = true;
    return () => { metering = false; };
  };
  const held = await one.claim(3, { spec: SIZED, noFolder: true, startNow: true, compute: { ledger: ledgerOf().ledger, env: PRICES, every } });
  assert.equal(metering, true);
  const finish = Promise.withResolvers();
  const requested = [];
  const release = one.account.provider.release;
  one.account.provider.release = async (ref, how) => {
    requested.push([ref.id, how, one.clock.now]);
    if (answer !== "immediate") await finish.promise;
    if (answer === "failed") return { ok: false, error: { code: "unavailable", message: "delete refused" } };
    return release(ref, how);
  };
  const log = [];
  const clock = activityClock();
  const box = sharedBox(async () => ({
    client: { call: () => new Promise(() => {}) },
    release: () => held.release(),
  }), 60_000, clock, (line) => log.push(line));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const start = boxWork(box, clock, (client) => boxRun(client, ["true"])).catch((e) => e.message);
  await new Promise(setImmediate);
  one.clock.now = T0 + 30_000;
  t.mock.timers.tick(30_000);
  await new Promise(setImmediate);
  assert.deepEqual(requested, [["c1", "delete", one.clock.now]]);
  assert.match(await start, /timed out/);
  assert.equal(clock.busy(), false);
  if (answer !== "immediate") {
    assert.equal(metering, true);
    assert.equal((await intervalsOf(one))[0].endedAt, null);
    one.clock.now += 9_000;
    t.mock.timers.tick(9_000);
    assert.equal(metering, true);
    finish.resolve();
    await new Promise(setImmediate);
  }
  if (answer !== "failed") {
    assert.equal(metering, false);
    const [closed] = await intervalsOf(one);
    assert.equal(closed.endedAt, one.clock.now);
    assert.equal(closed.bookedMs, answer === "immediate" ? 30_000 : 39_000);
    assert.deepEqual(deletes(one.account), ["c1"]);
    return;
  }
  assert.match(log.join(" "), /delete refused/);
  const [open] = await intervalsOf(one);
  assert.equal(open.endedAt, null);
  assert.equal(open.bookedMs, 39_000);
  t.mock.timers.reset();
  one.account.provider.release = release;
  one.store.runs.set("run-1", "stopped");
  one.clock.now += 60_000;
  const { store, sealKey } = one;
  const computers = { kinds: KINDS, providers: { e2b: () => one.account.provider }, keyOf: (name) => getSealedKey(store, sealKey, name) };
  await sweepServerComputers({ store, computers, env: {}, sealKey, now: () => one.clock.now });
  assert.deepEqual(deletes(one.account), ["c1"]);
  assert.equal((await intervalsOf(one))[0].endedAt, one.clock.now);
});

test("a priced computer's time is booked each stretch, the next held; the rest is booked at its delete, its holds given back, and its interval says how much was booked", async () => {
  const one = await server();
  const { ledger, admits, settles } = ledgerOf();
  const clock = ticker();
  const held = await one.claim(3, { spec: SIZED, compute: { ledger, env: PRICES, every: clock.every } });
  await clock.settle();
  const holds = () => admits.filter((one) => one.hold).map((one) => [one.holdUsd, one.owed === true]);
  assert.deepEqual(holds(), [[0.0084, false], [0.0084, true]], "a stretch held before the create, then one owed for the computer made");
  one.clock.now = T0 + 300_000;
  await clock.tick();
  // 300 s of 2 vCPUs at $0.00001 is $0.006; of 4 GiB at $0.000002, $0.0024.
  assert.deepEqual(bookings(admits), [["vcpu", 0.006], ["memory", 0.0024]]);
  assert.ok(admits.filter((one) => one.owed && !one.hold).every((one) => one.tool === "compute" && one.chargedBy === "e2b"));
  one.clock.now = T0 + 345_000;
  await held.release();
  // The last 45 s at its delete: $0.0009 and $0.00036.
  assert.deepEqual(bookings(admits), [["vcpu", 0.006], ["memory", 0.0024], ["vcpu", 0.0009], ["memory", 0.00036]]);
  await clock.settle();
  const holdIds = admits.filter((one) => one.hold).map((one) => one.id);
  assert.ok(holdIds.every((id) => settles.some(([settled, usd, back]) => settled === id && usd === 0 && back)), `every hold given back: ${JSON.stringify(settles)}`);
  assert.deepEqual((await intervalsOf(one)).map((row) => [row.cpus, row.memoryMb, row.bookedMs, row.endedAt]), [[2, 4096, 345_000, T0 + 345_000]]);
});

test("a parked computer's time is booked by its settle, once, up to the settle: the meter stops there, so the park and the wait after it book nothing", async () => {
  const one = await server();
  const { ledger, admits } = ledgerOf();
  const clock = ticker();
  const held = await one.claim(3, { spec: SIZED, compute: { ledger, env: PRICES, every: clock.every } });
  await clock.settle();
  one.clock.now = T0 + 100_000;
  await held.settle();
  // 100 s of 2 vCPUs at $0.00001 is $0.002; of 4 GiB at $0.000002, $0.0008.
  const settled = [["vcpu", 0.002], ["memory", 0.0008]];
  assert.deepEqual(bookings(admits), settled, "the settle books the time up to it");
  one.clock.now = T0 + 130_000;
  await clock.tick();
  assert.equal(await held.park(), true, "the park keeps it");
  one.clock.now = T0 + 400_000;
  await clock.tick();
  assert.deepEqual(bookings(admits), settled, "nothing booked after the settle: not by the meter's next stretch, not by the park");
  assert.equal(await bookedMsOf(one, 100_000), 100_000, "its interval's booked time is the time to the settle");
  assert.deepEqual((await intervalsOf(one)).map((row) => [row.kept, row.endedAt]), [[true, null]], "kept, not ended");
});

test("a stretch a lost claim's ledger refused is kept owed on its computer, and the run's next claim books it with that claim's refs, its time then the interval's booked time", async () => {
  const one = await server();
  // Claim 3 lost the run while its computer ran: the run's ledger refuses every booking under it (its epoch is no
  // longer the run's), as the store's fence refuses it.
  const lost = ledgerOf();
  const admit = lost.ledger.paid.admit;
  lost.ledger.paid.admit = async (request) => {
    if (request.ref !== undefined) throw new Fenced("run-1", 3);
    return admit(request);
  };
  const said = [];
  const clock = ticker();
  const held = await one.claim(3, { spec: SIZED, compute: { ledger: lost.ledger, env: PRICES, every: clock.every }, log: (line) => void said.push(line) });
  one.clock.now = T0 + 300_000;
  await clock.tick();
  await until(() => one.store.computerIntervals.owed.size === 1, "the refused stretch kept owed");
  assert.ok(said.some((line) => line.includes("compute_spend_unbooked")), "said unbooked on the log, as before");
  await held.release();
  assert.equal(await bookedMsOf(one, 0), 0, "none of it booked under the lost claim");

  // The run's next claim books what is owed, once, with the refs the lost claim's steps had.
  const next = ledgerOf();
  await one.claim(4, { compute: { ledger: next.ledger, env: PRICES, every: ticker().every } });
  await until(() => one.store.computerIntervals.owed.size === 0, "what was owed booked");
  const [row] = await intervalsOf(one);
  const owedRefs = next.admits.filter((step) => step.ref?.startsWith(`compute:e2b:${row.providerId}:`)).map((step) => [step.ref, step.owed === true, Math.round(step.holdUsd * 1e9) / 1e9]);
  assert.deepEqual(owedRefs.sort(), [
    [`compute:e2b:${row.providerId}:memory@${T0}-${T0 + 300_000}`, true, 0.0024],
    [`compute:e2b:${row.providerId}:vcpu@${T0}-${T0 + 300_000}`, true, 0.006],
  ]);
  assert.equal(await bookedMsOf(one, 300_000), 300_000, "its time is the interval's booked time");
});

test("a cap with no room for a computer's next stretch pauses the run once, and the time it runs on is still booked, never refused", async () => {
  const one = await server();
  let full = false;
  const { ledger, admits, pauses } = ledgerOf({ refuse: () => full });
  const clock = ticker();
  const held = await one.claim(3, { spec: SIZED, compute: { ledger, env: PRICES, every: clock.every } });
  full = true;
  one.clock.now = T0 + 300_000;
  await clock.tick();
  one.clock.now = T0 + 600_000;
  await clock.tick();
  assert.equal(pauses.length, 1, "paused once, in the cap's words");
  assert.match(pauses[0].refuse, /spend_cap_reached/);
  assert.equal(pauses[0].forGood, false, "a raise lets it go on");
  assert.deepEqual(bookings(admits), [["vcpu", 0.006], ["memory", 0.0024], ["vcpu", 0.006], ["memory", 0.0024]], "both stretches booked");
  await held.release();
});

/** A ledger whose cap judges only once the run's spec is built (RunLedger.judges): each step waits for the build
 *  (`built()`), and fails with it (`failed()`). */
function buildingLedger() {
  const { admits, ledger } = ledgerOf();
  let judges = false;
  let built;
  let failed;
  const spec = new Promise((resolve, reject) => ((built = resolve), (failed = reject)));
  spec.catch(() => undefined);
  const paid = {
    admit: async (request) => (await spec, ledger.paid.admit(request)),
    settle: async (id, usd, options) => (await spec, ledger.paid.settle(id, usd, options)),
  };
  return { admits, ledger: { paid, pause: ledger.pause, judges: () => judges }, built: () => ((judges = true), built()), failed: () => failed(new Error("the run's spec failed")) };
}
/** Its interval's booked time, once the writes after a booking have landed (real time, bounded). */
async function bookedMsOf(one, want) {
  for (let i = 0; i < 200 && (await intervalsOf(one))[0]?.bookedMs !== want; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  return (await intervalsOf(one))[0]?.bookedMs;
}

test("a computer let go while the run's spec is built has its time booked once the cap judges, never waited for at its delete and never dropped", async () => {
  const one = await server();
  const building = buildingLedger();
  const held = await one.claim(3, { spec: SIZED, compute: { ledger: building.ledger, env: PRICES, every: ticker().every } });
  one.clock.now = T0 + 60_000;
  // Its delete answers while the spec is still built: the stop does not wait on a cap that can't judge yet.
  await held.release();
  assert.deepEqual(bookings(building.admits), [], "nothing booked while the cap can't judge");
  building.built();
  await until(() => bookings(building.admits).length === 2, "its time booked once the cap judges");
  // 60 s of 2 vCPUs at $0.00001: $0.0012; of 4 GiB at $0.000002: $0.00048.
  assert.deepEqual(bookings(building.admits), [["vcpu", 0.0012], ["memory", 0.00048]]);
  assert.equal(await bookedMsOf(one, 60_000), 60_000, "its interval says how much was booked");
});

test("a computer let go because the run's spec failed books nothing, and says so on the log: its time is the run's unheld time", async () => {
  const one = await server();
  const building = buildingLedger();
  const said = [];
  const held = await one.claim(3, { spec: SIZED, compute: { ledger: building.ledger, env: PRICES, every: ticker().every }, log: (line) => void said.push(line) });
  one.clock.now = T0 + 60_000;
  await held.release();
  building.failed();
  await until(() => said.filter((line) => line.includes("compute_spend_unbooked")).length === 2, "each resource's unbooked time said");
  assert.ok(said.some((line) => /60 s of e2b c1's vcpu time was not booked on the run's ledger \(.*the run's spec failed/.test(line)), said.join("\n"));
  assert.deepEqual(bookings(building.admits), []);
  assert.equal(await bookedMsOf(one, 0), 0, "none of it booked");
});

test("a computer with no price set is never refused and never held: it runs as before, its time on the usage read alone", async () => {
  const one = await server();
  const { ledger, admits } = ledgerOf({ refuse: () => true });
  const held = await one.claim(3, { spec: SIZED, compute: { ledger, env: {} } });
  assert.deepEqual(creates(one.account), ["c1"]);
  one.clock.now = T0 + 60_000;
  await held.release();
  assert.deepEqual(admits, [], "nothing held or booked");
  assert.deepEqual((await intervalsOf(one)).map((row) => row.bookedMs), [0]);
});

test("the provider's own figures price the computer where its create said them, over what was asked", async () => {
  const one = await server();
  const create = one.account.provider.create.bind(one.account.provider);
  one.account.provider.create = async (spec) => {
    const made = await create(spec);
    return { ok: true, value: { ...made.value, resources: { cpus: 4, memoryMb: 8192, diskGb: 20 } } };
  };
  const { ledger, admits } = ledgerOf();
  const clock = ticker();
  const held = await one.claim(3, { spec: SIZED, compute: { ledger, env: PRICES, every: clock.every } });
  one.clock.now = T0 + 100_000;
  await held.release();
  // 100 s of 4 vCPUs: $0.004; of 8 GiB: $0.0016. Its disk has no price set: unpriced, never booked.
  assert.deepEqual(bookings(admits), [["vcpu", 0.004], ["memory", 0.0016]]);
  assert.deepEqual((await intervalsOf(one)).map((row) => [row.cpus, row.memoryMb, row.diskGb]), [[4, 8192, 20]]);
});

test("a computer's next stretch is asked for once the booked one's hold is given back, so a cap with room for it holds it (#3338 review)", async () => {
  // A cap of $0.02 that counts what is booked and what is still held: a stretch is $0.0084. At the first tick $0.0084 is
  // booked; with the booked stretch's hold still counted, a next $0.0084 would make $0.0252 and be refused.
  const one = await server();
  const live = new Map();
  let spent = 0;
  const admits = [];
  const pauses = [];
  const paid = {
    async admit(request) {
      const held = [...live.values()].reduce((sum, usd) => sum + usd, 0);
      if (!request.owed && spent + held + request.holdUsd > 0.02 + 1e-12) throw Object.assign(new Error("spend_cap_reached: no room"), { code: "spend_cap_reached", forGood: false });
      admits.push(request);
      if (request.hold) live.set(request.id, request.holdUsd);
      else spent += request.holdUsd;
      return {};
    },
    async settle(id, usd) {
      live.delete(id);
      return usd;
    },
  };
  const clock = ticker();
  const held = await one.claim(3, { spec: SIZED, compute: { ledger: { paid, pause: async (refusal) => void pauses.push(refusal) }, env: PRICES, every: clock.every } });
  await clock.settle();
  one.clock.now = T0 + 300_000;
  await clock.tick();
  assert.deepEqual(pauses, [], "the run is not paused: the cap has room for the next stretch");
  assert.equal(live.size, 1, "the next stretch is held");
  assert.ok(Math.abs([...live.values()][0] - 0.0084) < 1e-9);
  await held.release();
  await clock.settle();
  assert.equal(live.size, 0, "every hold given back at its delete");
});

test("a computer whose resources the operator priced at $0 is booked at $0 each stretch, never held, so its usage reads $0 and not unpriced (#3338 review)", async () => {
  const one = await server();
  const { ledger, admits } = ledgerOf({ refuse: () => true });
  const clock = ticker();
  const env = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_E2B: "0", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_E2B: "0" };
  const held = await one.claim(3, { spec: SIZED, compute: { ledger, env, every: clock.every } });
  assert.deepEqual(creates(one.account), ["c1"], "made, though the cap refuses every hold: nothing is held");
  one.clock.now = T0 + 300_000;
  await clock.tick();
  one.clock.now = T0 + 345_000;
  await held.release();
  assert.deepEqual(admits.filter((one) => one.hold), [], "nothing held");
  assert.deepEqual(bookings(admits), [["vcpu", 0], ["memory", 0], ["vcpu", 0], ["memory", 0]], "each stretch booked at $0");
  assert.deepEqual((await intervalsOf(one)).map((row) => row.bookedMs), [345_000], "its time is held by the claim, not unheld");
});

// A stopped run's end reads the run, marks the kept row ending, then reads the run again (run-end-computers.ts). A
// follow-up that queued the run again and claimed it between those reads read the row before the mark, so its take-back
// finds the row ending and fails: the stop's end took the machine from it, well within the keep's 10 minutes. The end's
// second read sees that later claim and leaves the row ending and the machine to it, and the follow-up's launch lets the
// machine go (an earlier claim's) and makes a new one. That new one was replaced, never lapsed: no 10 minutes passed.
// The row is not put back for the follow-up: by the second read its claim may have read the row ending, or failed its
// take already and gone on to delete the machine at its launch, so a row put back could name a machine being deleted.
test("a follow-up whose take-back a stopped run's end beat (the end marked the kept row ending between its two reads of the run) gets a new sandbox said replaced, never lapsed, within the keep's time", async () => {
  const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");
  const one = await server(SANDBOX);
  await (await one.claim(3)).park("approval");
  const atPark = await readKept(one.store.settings, "run-1");
  one.clock.now = T0 + 60_000;
  // A person's stop: the claim at epoch 4 ends the run, its end commit moving the epoch to 5. Its run's end has not run.
  one.store.runs.take("run-1", 4);
  one.store.runs.set("run-1", "stopped");
  one.store.runs.end("run-1");
  const said = [];
  let reaching;
  /** The end's reads of the run: after its first, the follow-up claims the run at epoch 7 and reads the kept row, held
   *  at its clock read just before its take-back. */
  let reads = 0;
  const runs = {
    ...one.store.runs,
    get: async (id) => {
      const row = await one.store.runs.get(id);
      reads += 1;
      if (reads === 1) {
        const held = holdNextClock(one);
        reaching = { held, claim: one.claim(7, { hadComputer: async () => true, onConnected: (words) => void said.push(words) }) };
        await held.reached;
        assert.deepEqual(await readKept(one.store.settings, "run-1"), atPark, "the follow-up read the row as the park wrote it");
      }
      return row;
    },
  };
  const logged = [];
  await runEndComputers({ store: { ...one.store, runs }, computers: { kinds: KINDS, providers: {} }, log: (line) => void logged.push(line), retryMs: 50 })({ runId: "run-1", epoch: 4, startedAt: STARTED });
  assert.deepEqual(logged, ["run run-1's end at claim 4 lets no computer go: a later claim took the run again and may hold one of them, so they are that claim's to let go"], "the end's second read saw the follow-up's claim");
  assert.deepEqual(await readKept(one.store.settings, "run-1"), { ...atPark, ending: true }, "the end marked the row ending before it");
  reaching.held.release();
  const resumed = await reaching.claim;
  assert.deepEqual(creates(one.account), ["c1", "c2"], "the take-back found the row ending: a new sandbox");
  assert.deepEqual(deletes(one.account), ["c1"], "the kept one let go at the follow-up's launch, an earlier claim's");
  assert.deepEqual(resumed.replaced, { kind: "sandbox" }, `replaced, not lapsed: ${JSON.stringify(resumed.replaced)}`);
  assert.equal(computerReadyWords(said[0]), "The sandbox is ready: Linux (amd64), from Docker. It's a new sandbox: the one before is gone, with what was on it.");
  await resumed.release();
});

// A claim this runner lost while the runner goes on (its process held past the claim's lease, say), and the run's next
// claim. The lost claim's loop lets its spec go as a loss does: SpecHolds' release, the runner's fence saying the claim
// was lost (`lost`). A computer left so waits one minute for the same runner's next claim.
const LEFT_MS = 60_000;

/** Claim `epoch` of run-1 by `holder`, then its loss: the spec's release with the claim lost, its tools' end recorded. */
async function lostClaim(one, epoch, holder) {
  const claimed = await one.claim(epoch, {}, { holder });
  one.account.computers.get("c1").outside = "/tmp/render-in-progress";
  const ended = [];
  const holds = new SpecHolds();
  holds.hold({ computer: claimed, tools: { end: async () => void ended.push("tools") }, stillHolds: () => false, lost: () => true });
  await holds.release();
  return { claimed, ended };
}

/** `check` once it holds, turning the event loop (setImmediate: a test's mocked setTimeout does not stop it). */
async function settled(check, what) {
  for (let turn = 0; turn < 200; turn += 1) {
    if (await check()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`never: ${what}`);
}

const intervalOf = async (one, id) => (await one.store.computerIntervals.forRun("run-1")).find((row) => row.providerId === id);

test("a sandbox whose claim this runner lost is the same sandbox at the same runner's next claim: nothing deleted, its background processes not ended, never called a new one", async () => {
  const one = await server(SANDBOX);
  const { ended } = await lostClaim(one, 1, RUNNER_A);
  assert.deepEqual(deletes(one.account), [], "the lost claim's release deletes nothing");
  assert.deepEqual(ended, [], "the run's background processes are not ended: they run on in the sandbox");
  assert.equal(one.mounts.revoked, 0, "its mount credential is left in place");

  const said = [];
  const again = await one.claim(2, { hadComputer: async () => true, onConnected: (words) => void said.push(words) }, { holder: RUNNER_A });
  assert.deepEqual(creates(one.account), ["c1"], "no create");
  assert.deepEqual(deletes(one.account), [], "nothing deleted at the next claim");
  assert.equal(again.computer.kind, "sandbox");
  assert.deepEqual([again.replaced, again.keeps], [undefined, "sandbox"], "not replaced (no replaced line, no note); kept at a later park");
  assert.equal(again.fresh, undefined, "not one this claim started: what the lost claim left in it may still run");
  assert.equal(one.account.computers.get("c1").outside, "/tmp/render-in-progress", "what ran in it is still there");
  assert.equal(said.length, 1);
  assert.equal(computerReadyWords(said[0]), "The sandbox is ready: Linux (amd64), from Docker.");
  assert.equal(one.mounts.inherited, 1, "the lost claim's mount credential is this claim's");
  assert.equal((await intervalOf(one, "c1"))?.endedAt, null, "its interval goes on");
  await again.release();
  assert.deepEqual(deletes(one.account), ["c1"], "the run's end lets it go");
});

test("a sandbox whose claim this runner lost, claimed next by another runner or by this runner's name in a new process: a new sandbox, the lost one deleted", async () => {
  for (const [who, holder] of [["another runner", RUNNER_B], ["a new process of the runner", { ...RUNNER_A, incarnation: "inc-a-2" }]]) {
    const one = await server(SANDBOX);
    await lostClaim(one, 1, RUNNER_A);
    const said = [];
    const again = await one.claim(2, { hadComputer: async () => true, onConnected: (words) => void said.push(words) }, { holder });
    assert.deepEqual(creates(one.account), ["c1", "c2"], `${who}: a new sandbox`);
    assert.deepEqual(deletes(one.account), ["c1"], `${who}: the lost one deleted before it`);
    assert.deepEqual(again.replaced, { kind: "sandbox" }, who);
    assert.equal(computerReadyWords(said[0]), "The sandbox is ready: Linux (amd64), from Docker. It's a new sandbox: the one before is gone, with what was on it.", who);
    assert.notEqual((await intervalOf(one, "c1"))?.endedAt, null, `${who}: the lost one's interval ended`);
    await again.release();
  }
});

test("a later claim in a different disk region leaves the computer for its timer to revoke the original mount", async (t) => {
  const { takeLeft } = await import("../dist/workspace/computer-left.js");
  const east = "aws-us-east-1", west = "aws-us-west-2";
  const left = [];
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [from, to] of [[east, west], [east, undefined], [undefined, east]]) {
    const archil = archilControlFetch({ region: east, strict: true, disks: [{ id: DISK }] });
    const one = await server({ mode: 2, archil });
    if (from) await one.store.settings.put(agentDiskKey("agent-1"), { diskId: DISK, region: from, scope: { kind: "agent", id: "agent-1" } });
    const mount = await archilStepOf(one, archil, 3, from ? {
      settings: { region: west, s3Url: "https://s3.default.example" },
      env: { ARCHIL_API_KEY: DEFAULT_KEY, ARCHIL_API_KEY_AWS_US_EAST_1: EAST_KEY },
    } : { env: { ARCHIL_API_KEY: DEFAULT_KEY } });
    await mount.token();
    const first = await one.claim(3, { ...archilMount(mount), revokeMount: () => mount.revoke() }, { holder: RUNNER_A });
    assert.equal(await first.leave(), true);
    mount.release();

    const claim = { runId: "run-1", ...one.whose, epoch: 4 };
    const taken = takeLeft(claim, RUNNER_A, { ...E2B_DESKTOP, folder: "archil", region: to });
    assert.deepEqual(nicknames(archil), ["agentrun:run-1:3"]);
    left.push({ one, archil, from, taken });
  }
  assert.deepEqual(left.map(({ taken }) => taken), [undefined, undefined, undefined]);
  t.mock.timers.tick(LEFT_MS);
  for (const { one, archil, from } of left) {
    await settled(() => archil.users.size === 0, "the original mount revoked");
    assert.deepEqual(deletes(one.account), ["c1"]);
    const removals = archil.requests.filter(request => request.method === "DELETE");
    assert.deepEqual(removals.map(request => request.authorization), [`Bearer ${from ? EAST_KEY : DEFAULT_KEY}`]);
  }
});

test("a sandbox whose claim this runner lost, never claimed again by this runner: deleted after LEFT_MS, its interval ended and its mount credential revoked", async (t) => {
  const one = await server(SANDBOX);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await lostClaim(one, 1, RUNNER_A);
  assert.deepEqual(deletes(one.account), [], "left running at the loss");
  t.mock.timers.tick(LEFT_MS - 1);
  assert.deepEqual(deletes(one.account), [], "still left just before LEFT_MS");
  t.mock.timers.tick(1);
  await settled(async () => deletes(one.account).length > 0 && (await intervalOf(one, "c1"))?.endedAt != null && one.mounts.revoked === 1, "the left sandbox deleted, its interval ended, its mount credential revoked");
  assert.deepEqual(deletes(one.account), ["c1"], "deleted at LEFT_MS");
});

test("a claim not lost, or lost with no fence to say so, lets its sandbox go at the release as before", async () => {
  for (const lost of [undefined, () => false]) {
    const one = await server(SANDBOX);
    const claimed = await one.claim(1, {}, { holder: RUNNER_A });
    const ended = [];
    const holds = new SpecHolds();
    holds.hold({ computer: claimed, tools: { end: async () => void ended.push("tools") }, stillHolds: () => true, ...(lost ? { lost } : {}) });
    await holds.release();
    assert.deepEqual([deletes(one.account), ended], [["c1"], ["tools"]], "deleted, its processes ended");
  }
});

test("after a final sync that never answered, a moved project's sync fails at once instead of waiting behind it: the capture at the run's end reads uncertain rather than holding the end", async () => {
  const one = await syncedServer();
  const a = await one.claim(3);
  one.account.computer.plant.file("/workspace/stuck.log", "x");
  one.disk.putObject = () => new Promise(() => {});
  void a.finalSync.sync();
  // The final sync's hook gave up at its deadline (runner/final-sync.ts); the run's end captures its project.
  const synced = await Promise.race([a.syncProject().then(() => "synced", (error) => error), new Promise((resolve) => setTimeout(() => resolve("waited"), 3_000))]);
  assert.ok(synced instanceof Error, `refused, without waiting on the hung sync: ${String(synced)}`);
  assert.match(synced.message, /could not be durably synchronized/);
});

test("after a final sync that landed, a moved project's sync still runs: what was written since lands on the disk", async () => {
  const one = await syncedServer();
  const a = await one.claim(3);
  one.account.computer.plant.file("/workspace/first.log", "x");
  assert.equal((await a.finalSync.sync()).ok, true);
  one.account.computer.plant.file("/workspace/after.log", "written after the final sync\n");
  await a.syncProject();
  assert.equal(text(one.disk.files.get(`${RUN_ROOT}/after.log`)), "written after the final sync\n", "the capture's sync landed it");
});

test("after a final sync that failed, a moved project's sync still runs: a failed final sync holds no queue", async () => {
  const one = await syncedServer();
  const a = await one.claim(3);
  one.account.computer.plant.file("/workspace/late.log", "x");
  const put = one.disk.putObject;
  one.disk.putObject = async () => { throw new FakeDiskError(503, "ServiceUnavailable", "the disk is away"); };
  assert.equal((await a.finalSync.sync()).ok, false);
  one.disk.putObject = put;
  await a.syncProject();
  assert.equal(text(one.disk.files.get(`${RUN_ROOT}/late.log`)), "x", "the capture's sync landed what the final one did not");
});

// A kept row that cannot be read or taken may still be there: a delete of its machine could land after a later claim
// took it back.
const failsOnce = (settings, method) => {
  const real = settings[method];
  let failed = false;
  settings[method] = async (key, ...rest) => {
    if (failed || key !== keptKeyOf("run-1")) return real(key, ...rest);
    failed = true;
    throw new Error("the store did not answer");
  };
};
// A claim of a runner lost mid-run: its sandbox is started at the claim.
const RESUMED = { claim: { runId: "run-1", epoch: 5, from: "running" } };
for (const [name, method, hadOne, options, launch = {}] of [
  ["a desktop, its row's read failing", "get", true, {}],
  ["a desktop, its row's take failing", "replaceIf", true, {}],
  ["a resumed sandbox, its row's read failing", "get", true, { setting: SANDBOX.setting, groups: SANDBOX.groups, keys: {} }, RESUMED],
  ["a sandbox made at its first call, its row's read failing", "get", false, { setting: SANDBOX.setting, groups: SANDBOX.groups, keys: {} }],
]) {
  test(`a claim that cannot tell whether a computer is kept lets no earlier claim's computer go: ${name}`, async () => {
    const one = await server(options);
    assert.equal(await (await one.claim(3)).park(), true, "kept");
    const row = await readKept(one.store.settings, "run-1");
    failsOnce(one.store.settings, method);
    const logged = [];
    const resumed = await one.claim(5, { hadComputer: async () => hadOne, log: (line) => void logged.push(line) }, launch);
    assert.deepEqual(creates(one.account), ["c1", "c2"], "it goes on on a new one");
    assert.deepEqual(deletes(one.account), [], "the earlier claim's computer is left");
    assert.deepEqual(await readKept(one.store.settings, "run-1"), row, "its row as the park wrote it");
    assert.ok(logged.some((line) => line.includes("lets no earlier claim's computer go")), logged.join("\n"));
    await resumed.release();
  });
}

/** `one`'s vendor, a create of it given to `said` first: what the claim hands a create to say how far it is. */
function measuring(one, said) {
  const { create } = one.account.provider;
  one.account.provider.create = async (spec, context) => {
    const answer = await create(spec, context);
    said(context.mountDistance);
    return answer;
  };
}
const SANDBOXED = { setting: SANDBOX.setting, groups: SANDBOX.groups, keys: {} };
/** Daytona takes an image its setting names. */
const OWN_IMAGES = { setting: { kind: "sandbox", provider: "daytona" }, groups: SANDBOX.groups, keys: { DAYTONA_API_KEY: "fake-test-key" } };
/** The step lines of `step` among `lines`, each without its time. */
const stepsNamed = (lines, step) => lines.filter((line) => line.includes(` event=step run=run-1 step=${step} `)).map((line) => line.slice(line.indexOf("step=")));

test("a resumed claim's release of older computers says its step before the new one's create, once, and also where that start fails", async () => {
  for (const fails of [false, true]) {
    // Nothing kept: the claim finds no older machine to let go, and says the step all the same.
    const one = await server(SANDBOXED);
    if (fails) one.account.provider.create = async () => ({ ok: false, error: { code: "refused", message: "no" } });
    const logged = [];
    const claimed = one.claim(5, { hadComputer: async () => true, log: (line) => void logged.push(line) }, { ...RESUMED });
    if (fails) await assert.rejects(claimed);
    else await (await claimed).release();
    const steps = logged.flatMap((line) => / event=step run=run-1 step=(computer\.release_older|computer\.create) /.exec(line)?.[1] ?? []);
    // A create its provider refused says its own step too, after the release's.
    assert.deepEqual(steps, ["computer.release_older", "computer.create"], logged.join("\n"));
  }
});

test("how far a mounted computer is from its files is one step line: the measured ms or why not, the provider's id, and whose image where the claim knows it", async () => {
  const { boxImageRef } = await import("@parcha/agentrun-computer");
  // [measured, the image the provider prepares, the one the setting names, the line's fields]
  for (const [measured, prepared, named, fields] of [
    [{ ms: 12 }, undefined, undefined, "ms=12 provider=docker"],
    [{ why: "refused" }, undefined, undefined, "provider=docker why=refused"],
    [{ ms: 0 }, boxImageRef(), undefined, "ms=0 provider=docker image=box"],
    [{ ms: 3 }, undefined, "registry.example/mine:1", "ms=3 provider=daytona image=own"],
  ]) {
    const own = named !== undefined;
    const one = await server(own ? { ...OWN_IMAGES, setting: { ...OWN_IMAGES.setting, image: named } } : SANDBOXED);
    if (prepared) one.account.provider.prepareImage = async () => ({ ok: true, value: prepared });
    measuring(one, (tell) => tell(measured));
    const logged = [];
    const claimed = await one.claim(3, { ...(own ? { noFolder: true, startNow: true } : {}), log: (line) => void logged.push(line) });
    assert.deepEqual(stepsNamed(logged, "computer.mount_distance"), [`step=computer.mount_distance ${fields}`], logged.join("\n"));
    await claimed.release();
  }
});

// A box kept through its run's park holds the daemon the server of that day put in it. A later version's claim takes it
// back only where it reports the version the kept row records (Kept.daemon), as written by the server that made it.
const OLDER = "0.0.1-earlier";
async function keptByEarlier(t, { row = {}, reports = OLDER, protocol, cause = "shutdown" } = {}) {
  const paused = await pausingBox(t, {}, cause);
  const { account, deps, kept } = paused;
  account.endPause(kept.id);
  const machine = account.fake.machines.get(account.records.get(kept.id).machine);
  machine.box.hello = { ...machine.box.hello, version: reports, ...(protocol ? { protocol } : {}) };
  const written = { ...kept, daemon: OLDER, ...row };
  for (const [field, value] of Object.entries(written)) if (value === undefined) delete written[field];
  await deps.store.settings.put(keptKeyOf("run-1"), written);
  return { ...paused, machine };
}

test("a park's row records the daemon version the server put in the box, and the methods it calls", async t => {
  const { kept } = await pausingBox(t);
  assert.deepEqual([kept.daemon, kept.methods], [VERSION, KEPT_METHODS]);
});

// Releases with one daemon version keep each other's boxes: the row holds what the box says, never the release's own version.
test("a box kept by one release is taken back by another with the same daemon, each way, with its programs, and the row names the daemon's version", async t => {
  const release = JSON.parse(readFileSync(new URL("../../computer/package.json", import.meta.url), "utf8")).version;
  assert.notEqual(VERSION, release, "the daemon's version is not this release's");
  // Kept here: the row is what an earlier release with this daemon, whose own version was the daemon's, holds a box to.
  const { account, deps, claim, kept, machine } = await keptByEarlier(t, { reports: VERSION, row: { daemon: VERSION } });
  assert.equal(kept.daemon, VERSION, "the row this release writes is the one the earlier release wrote");
  const programs = machine.init;
  const next = await claim(5);
  assert.equal(next.replaced, undefined);
  assert.equal(machine.init, programs, "its programs were never started again");
  assert.equal(await next.park("shutdown"), true);
  assert.equal((await readKept(deps.store.settings, "run-1")).daemon, VERSION, "and a later release reads the same version");
  await claim(7);
  assert.deepEqual([account.named("create").length, account.named("delete")], [1, []]);
});

test("a kept box an earlier version made is taken back, the same box with its programs, and its next park records the same version", async t => {
  const { account, deps, claim, kept, machine } = await keptByEarlier(t);
  const programs = machine.init;
  const next = await claim(5);
  assert.equal(account.records.get(kept.id).status, "running");
  assert.equal(machine.init, programs, "init, over every program in the box, was never started again");
  assert.deepEqual([account.named("create").length, account.named("delete"), account.named("stop")], [1, [], []]);
  // The claim's later attach and connect of it expect the recorded version too.
  assert.equal((await next.computer.computer.readBack()).ok, true);
  assert.equal(await next.park("shutdown"), true);
  assert.equal((await readKept(deps.store.settings, "run-1")).daemon, OLDER);
  await claim(7);
  assert.equal(account.named("create").length, 1);
});

for (const [what, given] of [
  ["a box reporting another version than the recorded one", { reports: "0.0.2-other" }],
  ["a box whose row records no version, made by another", { row: { daemon: undefined, methods: undefined } }],
  ["a box kept by a server that called other methods", { row: { methods: "0000000000000000" } }],
  ["a box speaking an incompatible protocol", { protocol: "0.1" }],
]) {
  test(`${what} is refused and deleted at once, and the claim goes on on a new one`, async t => {
    const { account, claim, kept } = await keptByEarlier(t, given);
    const logged = [];
    const next = await claim(5, { log: (line) => void logged.push(line) });
    assert.match(logged.join("\n"), /could not be taken back.*does not match this provider/);
    assert.deepEqual(next.replaced, { kind: "sandbox", folder: "archil", refused: true });
    assert.equal(account.named("create").length, 2);
    assert.equal(account.records.get(kept.id).status, "deleted");
  });
}

/** A run of the `sandbox` setting parked (`cause`) at claim 3, then ended at claim 5 by a person's stop, as a runner
 *  writes it: the run stopped, its end's computers asked (run-end-computers.ts). `processes`: what runs on its machine. */
async function stoppedAtPark(cause, { mode = 1, archil, outcome = "stopped", features } = {}) {
  const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");
  const setting = { kind: "sandbox", provider: mode === 1 ? "docker" : "e2b" };
  const one = await server({ setting, groups: ["exec", "files", "processes"], mode, ...(archil ? { archil } : {}), parks: "pause" });
  const first = await one.claim(3);
  one.account.computers.get("c1").processes = ["a server the agent started"];
  if (features) one.store.runs.launch = async () => ({ body: { input: {}, title: "Test", place: { mode: "runner" }, host_scope: { source: "example", kind: "session", id: "opaque", version: "01" }, features } });
  assert.equal(await first.park(cause), true, "kept");
  await first.release();
  // `self` and `runners`: the runner the end runs in, and who is there, as a runner's own end reads them. `before`: what
  // lands between the end's commit and its computers' end.
  const stop = async (epoch = 5, restore = true, { self, runners, before } = {}) => {
    one.store.runs.take("run-1", epoch);
    one.store.runs.end("run-1");
    one.store.runs.set("run-1", "stopped");
    (await one.store.runs.get("run-1")).outcome = outcome;
    const logged = [];
    const providers = { [setting.provider]: () => one.account.provider };
    (await one.store.runs.get("run-1")).revisionId = "rev";
    one.store.agents.revision = async () => ({ body: { computer: setting } });
    const { launch } = one.store.runs;
    one.store.runs.launch = async () => ({ body: { input: {}, title: "Test", place: { mode: "runner" } } });
    await before?.();
    await runEndComputers({ store: runners ? { ...one.store, runners } : one.store, ...(self ? { self: () => self } : {}), computers: { kinds: KINDS, providers, keyOf: (name) => getSealedKey(one.store, one.sealKey, name) }, env: {}, sealKey: one.sealKey, log: (line) => void logged.push(line), watchMs: 5,
      ...(archil ? { mountControl: { baseUrl: archil.baseUrl, fetch: archil.fetch } } : {}) })({ runId: "run-1", epoch, startedAt: STARTED });
    // Only the run's end reads them here: the claims and sweeps after it read the store as before.
    if (restore) one.store.runs.launch = launch;
    return logged;
  };
  /** A follow-up opens the run again: running, with no runner until its next claim. */
  const followUp = async () => {
    one.store.runs.set("run-1", "running");
    delete (await one.store.runs.get("run-1")).outcome;
  };
  return { ...one, stop, followUp };
}

const soonTrue = async (done) => {
  for (let tries = 0; tries < 400 && !done(); tries += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(done(), "not in time");
};

for (const cause of ["cap", "refusal"]) {
  test(`a stop of a run parked at its cap (${cause}) leaves its sandbox and row, and a follow-up in time takes the same sandbox back, its process alive`, async () => {
    const one = await stoppedAtPark(cause);
    const row = await readKept(one.store.settings, "run-1");
    await one.stop();
    assert.deepEqual(deletes(one.account), [], "nothing deleted at the stop");
    assert.deepEqual(await readKept(one.store.settings, "run-1"), row, "its row as the park wrote it, so an older runner reads it");
    assert.deepEqual((await one.janitor()).ended, []);
    await one.pass();
    assert.deepEqual(deletes(one.account), [], "nor by the janitor's sweeps");
    await one.followUp();
    one.clock.now = T0 + KEEP_MS - 1;
    const resumed = await one.claim(7, { hadComputer: async () => true });
    assert.deepEqual([creates(one.account), deletes(one.account), resumed.replaced], [["c1"], [], undefined], "the same sandbox");
    assert.deepEqual(one.account.computers.get("c1").processes, ["a server the agent started"]);
    await resumed.release();
    assert.deepEqual(deletes(one.account), ["c1"]);
  });
}

test("a sandbox left at a stop with no follow-up is deleted at the keep's time, its mount credential removed, and a later follow-up is told the time passed", async () => {
  const archil = mountUsers();
  const one = await stoppedAtPark("cap", { mode: 2, archil });
  await one.stop();
  one.clock.now = T0 + KEEP_MS - 1;
  await one.pass();
  assert.deepEqual(deletes(one.account), []);
  one.clock.now = T0 + KEEP_MS;
  assert.deepEqual((await one.janitor()).ended, ["c1"]);
  assert.deepEqual(deletes(one.account), ["c1"]);
  assert.deepEqual(nicknames(archil), ["agentrun:run-1:6", "agentrun:run-2:3"], "the parking claim's mount credential removed");
  assert.equal((await readKept(one.store.settings, "run-1")).ended, true, "the row stays to say why, as a lapsed keep's does");
});

test("the parking runner's own timer deletes a sandbox a stop left, at the keep's time", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const one = await stoppedAtPark("cap");
  await one.stop();
  assert.deepEqual(deletes(one.account), []);
  t.mock.timers.tick(KEEP_MS);
  for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(deletes(one.account), ["c1"]);
});

test("a cancel after a stop at the cap deletes the sandbox and removes its mount credential with no janitor pass; a cancel before the stop ends it at once", async () => {
  const archil = mountUsers();
  const one = await stoppedAtPark("cap", { mode: 2, archil });
  await one.stop(5, false);
  assert.deepEqual(deletes(one.account), []);
  (await one.store.runs.get("run-1")).outcome = "cancelled";
  await soonTrue(() => nicknames(archil).length === 2);
  assert.deepEqual(deletes(one.account), ["c1"]);
  const cancelled = await stoppedAtPark("cap", { outcome: "cancelled" });
  await cancelled.stop();
  assert.deepEqual(deletes(cancelled.account), ["c1"]);
});

test("a run purged after a stop at the cap has its sandbox deleted and its mount credential removed with no janitor pass", async () => {
  const archil = mountUsers();
  const one = await stoppedAtPark("cap", { mode: 2, archil });
  await one.stop();
  assert.deepEqual(deletes(one.account), []);
  (await one.store.runs.get("run-1")).purgedAt = T0;
  await soonTrue(() => nicknames(archil).length === 2);
  assert.deepEqual(deletes(one.account), ["c1"]);
});

for (const [where, keeper, gone] of [["this runner", RUNNER_A, ["c1"]], ["another runner still there", RUNNER_B, []]]) {
  test(`a run purged after a stop at the cap, its sandbox kept by ${where}: the end's pass ${gone.length ? "deletes it, with no janitor pass" : "leaves it to that runner"}`, async () => {
    const one = await stoppedAtPark("cap");
    const row = { ...(await readKept(one.store.settings, "run-1")), ...keeper };
    await one.store.settings.put(keptKeyOf("run-1"), row);
    await one.store.settings.put(capKeepKeyOf("run-1"), capKeepOf(row));
    let reads = 0;
    const runners = { live: async () => (reads += 1, [RUNNER_A, RUNNER_B].map((one) => ({ ...one, refused: null }))) };
    const run = () => one.store.runs.get("run-1");
    await one.stop(5, true, { self: RUNNER_A, runners });
    assert.deepEqual(deletes(one.account), []);
    (await run()).purgedAt = T0;
    await soonTrue(() => (gone.length ? deletes(one.account).length > 0 : reads > 0));
    for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(deletes(one.account), gone);
    if (!gone.length) assert.deepEqual(await one.store.settings.get(keptKeyOf("run-1")), row, "its row stays that runner's");
  });
}

test("a follow-up that opens the run before its stop's end reaches its computers finds the same sandbox", async () => {
  const one = await stoppedAtPark("cap");
  const row = await readKept(one.store.settings, "run-1");
  await one.stop(5, true, { before: () => one.followUp() });
  assert.deepEqual(deletes(one.account), []);
  assert.deepEqual(await readKept(one.store.settings, "run-1"), row);
  assert.deepEqual((await one.janitor()).ended, [], "nor by the janitor's kept pass before its claim");
  const resumed = await one.claim(7, { hadComputer: async () => true });
  assert.deepEqual([creates(one.account), resumed.replaced], [["c1"], undefined]);
  await resumed.release();
});

test("a computer end that throws in the watch after a stop is logged, and nothing is thrown", async () => {
  const one = await stoppedAtPark("cap");
  const logged = await one.stop();
  const row = await one.store.runs.get("run-1");
  one.store.runs.get = async () => ({ ...row, outcome: "cancelled", get epoch() { throw new Error("an unreadable row"); } });
  await soonTrue(() => logged.some((line) => line.includes("an unreadable row")));
});

test("a stop of a run parked for anything but its cap ends its sandbox as before", async () => {
  const one = await stoppedAtPark("approval");
  await one.stop();
  assert.deepEqual(deletes(one.account), ["c1"]);
});

test("a stop at the cap after the keep's time ends the sandbox at once", async () => {
  const one = await stoppedAtPark("cap");
  one.clock.now = T0 + KEEP_MS;
  await one.stop();
  assert.deepEqual(deletes(one.account), ["c1"]);
});

for (const [name, cause, features] of [["a run with live usage", "cap", { live_usage_v1: true }], ["a park for stale usage", "stale", undefined]]) {
  test(`a stop of ${name} ends its sandbox at the stop`, async () => {
    const one = await stoppedAtPark(cause, { features });
    await one.stop();
    assert.deepEqual(deletes(one.account), ["c1"]);
  });
}

// Up to when a computer let go at a close is booked: to its delete while it answers its sign of life, else to its last
// answer. The step before the let go skips that sign of life only where it found the computer silent.
const QUIET_MS = 5 * MINUTE;

/** A computer whose time is metered, its row unwritable so a shutdown lets it go, its last answer five minutes old. From then on `sent` lists the methods asked of
 *  it; `dead`, none is answered; `hung(method)`, that one is not. `booked()`: the ms of its ended interval. */
async function quietBox(t, { dead = false, hung = () => false } = {}) {
  const one = await server();
  one.store.settings.putIfAbsent = async () => { throw new Error("store down"); };
  const on = clocks(t, one);
  const client = one.account.computer.client;
  const send = client.call.bind(client);
  const sent = [], lines = [];
  let quiet = false;
  client.call = (method, ...rest) => {
    if (!quiet) return send(method, ...rest);
    sent.push(method);
    return dead || hung(method) ? new Promise(() => {}) : send(method, ...rest);
  };
  const claimed = await one.claim(3, { spec: SIZED, compute: { ledger: ledgerOf().ledger, env: PRICES, every: ticker().every }, log: (line) => void lines.push(line) }, { holder: RUNNER_A });
  on(QUIET_MS);
  quiet = true;
  const booked = async () => {
    const [row] = await intervalsOf(one);
    assert.notEqual(row.endedAt, null, "let go");
    return row.bookedMs;
  };
  return { one, claimed, sent, lines, booked };
}
const toItsDelete = (ms) => assert.ok(ms >= QUIET_MS - 3_000 && ms <= QUIET_MS + 3_000, `booked up to its delete: ${ms} ms of ${QUIET_MS}`);
const toItsLastAnswer = (ms) => assert.ok(ms < 3_000, `booked up to its last answer: ${ms} ms`);

/** A shutdown's release of `box` with its step's cut and the wait for a sign of life after it, as a closing runner's loop
 *  gives them: `left` false, no time is left before the cut; else it comes right after the tools' end sent its call.
 *  The ms the release took. */
async function letGoAtClose(box, { left }) {
  const cut = new AbortController();
  if (!left) cut.abort();
  const holds = new SpecHolds();
  holds.hold({
    computer: box.claimed,
    stillHolds: () => true,
    letGoCut: () => cut.signal,
    letGoAskMs: () => 500,
    tools: { end: () => {
      const call = box.claimed.computer.computer.client.call("process.list", {});
      setImmediate(() => cut.abort());
      return call;
    } },
  });
  const from = Date.now();
  assert.deepEqual(await holds.release(SHUTDOWN), { kind: "released" });
  return Date.now() - from;
}

test("a quiet computer that answers, a close with no time left to ask it: it is asked for its sign of life and booked up to its delete", { timeout: 15_000 }, async (t) => {
  const box = await quietBox(t);
  await letGoAtClose(box, { left: false });
  assert.deepEqual(box.sent, ["ping"]);
  toItsDelete(await box.booked());
});

test("a quiet computer that answers, the close's cut right after the tools' end asked it: it is booked up to its delete", { timeout: 15_000 }, async (t) => {
  const box = await quietBox(t, { hung: (method) => method === "process.list" });
  await letGoAtClose(box, { left: true });
  assert.deepEqual(box.sent, ["process.list", "ping"]);
  toItsDelete(await box.booked());
});

for (const [why, left, asked] of [["not asked", false, ["ping"]], ["cut off by the close", true, ["process.list", "ping"]]]) {
  test(`a dead computer the step ${why} is pinged once, for the close's short wait, and booked up to its last answer`, { timeout: 15_000 }, async (t) => {
    const box = await quietBox(t, { dead: true });
    const tookMs = await letGoAtClose(box, { left });
    assert.ok(tookMs < 4_000, `one short ping, not the claim's ${RECONNECT.pingMs} ms: ${tookMs} ms`);
    assert.deepEqual(box.sent, asked);
    toItsLastAnswer(await box.booked());
  });
}

test("a step that fails on a run's process that is gone says nothing of the computer: one that answers is booked up to its delete", { timeout: 15_000 }, async (t) => {
  const box = await quietBox(t);
  assert.equal(await box.claimed.park("shutdown", async () => { throw new ChannelClosed("the run's process is gone"); }), false);
  assert.equal(box.lines.filter((line) => /step before its computer was let go failed: the run's process is gone/.test(line)).length, 1, box.lines.join("\n"));
  assert.deepEqual(box.sent, ["ping"]);
  toItsDelete(await box.booked());
});

test("a call still out when the step's 5 s run out is the computer's silence: it is not pinged, and it is booked up to its last answer", { timeout: 15_000 }, async (t) => {
  const box = await quietBox(t, { dead: true });
  let asked = false, outcome;
  const holds = new SpecHolds();
  holds.hold({ computer: box.claimed, stillHolds: () => true, tools: { waiting: () => asked, end: () => ((asked = true), box.claimed.computer.computer.client.call("process.list", {})) } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  void holds.release(SHUTDOWN).then((answer) => void (outcome = answer));
  await turned(() => asked, "the tools' end is asked");
  t.mock.timers.tick(STEP_LIMIT_MS);
  await turned(() => outcome, "let go");
  t.mock.timers.reset();
  assert.deepEqual([outcome, box.sent], [{ kind: "released" }, ["process.list"]]);
  toItsLastAnswer(await box.booked());
});

/** Every connection of `one`'s vendor made from here on, as the daemon's client keeps it: nothing is sent on one closed.
 *  `sent`: each call that reached the computer, under whose connection it went (`as`, set before a claim is made). A
 *  list of processes answers one running background command, so a tools' end that reaches the computer signals it. */
function wired(one) {
  const wire = { as: "", sent: [], listAfter: 0 };
  const command = { id: "p1", pid: 7, argv: ["bash", "-c", "", "agentrun-background", "1", "write"], running: true, exitCode: null, signal: null, startedAt: 0, endedAt: null, pty: false };
  const connect = one.account.provider.connect;
  one.account.provider.connect = async (ref) => {
    const connected = await connect(ref);
    if (!connected.ok) return connected;
    const { client, close } = connected.value;
    const whose = wire.as;
    let closed = false;
    const call = (method, params, options) => {
      if (closed) return Promise.resolve({ ok: false, error: { code: "gone", goneReason: "not_connected", message: "the connection was closed" } });
      wire.sent.push(`${whose} ${method}`);
      if (method === "process.list") {
        const listed = { ok: true, value: { processes: [command], truncated: false, next: 0 } };
        return wire.listAfter > 0 ? new Promise((resolve) => setTimeout(() => resolve(listed), wire.listAfter)) : Promise.resolve(listed);
      }
      if (method === "process.signal") return Promise.resolve({ ok: true, value: {} });
      return client.call(method, params, options);
    };
    const shut = () => void (closed = true);
    return { ...connected, value: { ...connected.value, client: Object.assign(Object.create(client), { call, close: shut }), close: async () => (shut(), close()) } };
  };
  return wire;
}

/** Two claims of one run on one sandbox: `a`, whose computer `b`, the run's next claim, has by now. `a` finds that at
 *  its park where it took the computer back for files a save left and still saves them beside its turn, and at its lost
 *  claim's release where its park's row was written ahead of the park. */
async function leftBehind(how) {
  const { runnerCloseOf } = await import("../dist/workspace/open-commands.js");
  const one = await syncedServer();
  const wire = wired(one);
  if (how === "park") one.store.runs.launch = NO_SECRETS;
  const claim = (as, epoch, holder) => ((wire.as = as), one.claim(epoch, { ...(how === "park" && { spec: SIZED, compute: saveCompute() }), hadComputer: async () => epoch > 3, close: runnerCloseOf(new AbortController().signal), keepsUnsaved: true }, { holder, agentId: "agent-1" }));
  if (how === "park") {
    const before = await claim("earlier", 3, RUNNER_A);
    one.account.computer.plant.file("/workspace/last.txt", "whole\n");
    const put = one.disk.putObject;
    one.disk.putObject = async () => { throw new Error("the disk is away"); };
    assert.equal((await before.finalSync.sync({ last: true })).ok, false);
    assert.equal(await before.finalSync.keepUnsaved(), true);
    assert.equal(await before.parkUnsaved(), true);
    await before.release();
    one.disk.putObject = put;
  }
  const a = await claim("old", how === "park" ? 5 : 3, RUNNER_A);
  // Its own save beside the turn is held at its first write, before the next claim comes: what it read by then is not
  // the question here.
  const put = one.disk.putObject;
  let held = false;
  if (how === "park") {
    one.disk.putObject = () => ((held = true), new Promise(() => {}));
    void a.finalSync.open();
    await until(() => held, "the old claim's save is at its first write");
    one.disk.putObject = put;
  }
  const tools = await runTools(archilWorkspace(one.disk, RUN_ROOT), a.computer, { mode: 2, context: BACKGROUND_CONTEXT, signal: new AbortController().signal });
  await tools.hands.processes.list();
  if (how === "leave") assert.equal(await a.keepRow(), true);
  const b = await claim("next", 7, RUNNER_B);
  assert.deepEqual(creates(one.account), ["c1"], "one sandbox between them");
  wire.as = "old";
  return { one, wire, a, b, tools };
}

for (const how of ["park", "leave"]) test(`a ${how} that finds the run's next claim has its computer: nothing of the old claim reaches it after, and the next claim's calls go on`, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { one, wire, a, b, tools } = await leftBehind(how);
  const holds = new SpecHolds();
  holds.logTo(() => {});
  // The pull request's checkout, removed by a command in the computer, as where the run's disk runs none.
  holds.hold({ computer: a, lost: () => true, stillHolds: () => false, tools, checkout: { end: async () => void (await a.computer.computer.client.call("process.start", { argv: ["rm", "-rf", "repo"] })) } });
  // Long enough with no call that a computer is asked whether it answers before its time is booked.
  t.mock.timers.tick(30_000);
  wire.sent.length = 0;
  const outcome = await holds.release(how === "park" ? { parked: "approval" } : undefined);
  assert.deepEqual(wire.sent, [], "not one call of the old claim");
  assert.deepEqual([outcome, deletes(one.account)], [{ kind: "released" }, []], "not kept, and nothing let go");
  assert.equal((await b.computer.computer.client.call("files.mkdir", { path: "/workspace/next" })).ok, true);
  assert.ok(wire.sent.includes("next files.mkdir"), wire.sent.join(", "));
  await b.release();
  assert.deepEqual(deletes(one.account), ["c1"]);
});

/** A run's end with AGENTRUN_KEEP_UNSAVED_FILES on, in the loop's order: the last save (`files`: it leaves files behind,
 *  its disk away), then the run's tools' end, then the release. `silent`: the computer stops answering once the last save
 *  is over, so the tools' end's call runs out of its time, five minutes on. */
async function endedWithSwitchOn(t, { files, silent }) {
  const { registerComputerRelease } = await import("../dist/runner/final-sync.js");
  const { runnerCloseOf } = await import("../dist/workspace/open-commands.js");
  const one = await syncedServer();
  one.store.runs.launch = NO_SECRETS;
  const on = clocks(t, one);
  const client = one.account.computer.client;
  const send = client.call.bind(client);
  let quiet = false;
  const sent = [];
  client.call = (method, ...rest) => {
    if (!quiet) return send(method, ...rest);
    sent.push(method);
    if (method !== "process.list") return new Promise(() => {});
    on(QUIET_MS);
    return Promise.resolve({ ok: false, error: { code: "timeout", message: `${method} got no answer in its time` } });
  };
  const env = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.00001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.000002" };
  const claimed = await one.claim(3, { keepsUnsaved: true, close: runnerCloseOf(new AbortController().signal), spec: SIZED, compute: { ledger: ledgerOf().ledger, env, every: ticker().every } }, { holder: RUNNER_A, agentId: "agent-1" });
  const tools = await runTools(archilWorkspace(one.disk, RUN_ROOT), claimed.computer, { mode: 2, context: BACKGROUND_CONTEXT, signal: new AbortController().signal });
  await tools.hands.processes.list();
  const holds = new SpecHolds();
  holds.logTo(() => {});
  holds.hold({ computer: claimed, stillHolds: () => true, tools: { end: (options) => tools.end(options), unanswered: () => tools.unanswered?.(), waiting: () => tools.waiting?.() === true } });
  one.account.computer.plant.file("/workspace/last.txt", "made up\n");
  on(30_000);
  const put = one.disk.putObject;
  if (files) one.disk.putObject = async () => { throw new Error("the disk is away"); };
  const notes = [];
  const commit = async (write) => write({ appendEntry: async (_root, entry) => void notes.push(entry) });
  const hooks = [];
  registerComputerRelease({ beforeEnd() {}, beforeRelease: (hook) => hooks.push(hook), beforeJobEnd() {}, releaseCut() {}, settle() {} }, claimed, { runId: "run-1", log: () => {}, redact: (text) => text });
  for (const hook of hooks) await hook({ commit }, { ending: true, extend() {}, leaving: () => false });
  one.disk.putObject = put;
  quiet = silent;
  // The run's end removes its checkout before it is committed, which ends its tools first.
  await holds.endCheckout();
  // The release, on the test's clock: how long it took, a half second at a time.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let outcome, ms = 0;
  void holds.release().then((given) => void (outcome = given));
  for (; outcome === undefined && ms < 60_000; ms += 500) {
    for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    if (outcome !== undefined) break;
    on(500);
    t.mock.timers.tick(500);
  }
  t.mock.timers.reset();
  const [booked] = await intervalsOf(one);
  return { one, outcome, ms, sent, notes, booked };
}

test("a run whose last save left files, on a computer that stops answering after it: the computer is not kept, the release waits no longer than with no such files, the run still says so, and the silent time is not booked", { timeout: 20_000 }, async (t) => {
  const run = await endedWithSwitchOn(t, { files: true, silent: true });
  assert.deepEqual([run.outcome, deletes(run.one.account)], [{ kind: "released" }, ["c1"]], "not kept");
  assert.equal(await readKept(run.one.store.settings, "run-1"), undefined, "no row keeps it");
  assert.equal(await run.one.store.settings.get(unsavedKeepKeyOf("agent-1", "run-1")), undefined, "nor the note that has the run's end leave it");
  assert.equal(run.notes.length, 1);
  assert.match(run.notes[0].data.words, /may be missing/);
  assert.ok(run.booked.endedAt !== null && run.booked.bookedMs < 40_000, `booked up to its last answer: ${run.booked.bookedMs} ms`);
  const without = await endedWithSwitchOn(t, { files: false, silent: true });
  assert.deepEqual([run.ms, run.sent], [without.ms, without.sent], "as long, and asked the same, as with no files left");
});

test("a run whose last save left files, on a computer that answers: the computer is kept for the run's next message", { timeout: 20_000 }, async (t) => {
  const run = await endedWithSwitchOn(t, { files: true, silent: false });
  assert.deepEqual([run.outcome, deletes(run.one.account)], [{ kind: "kept" }, []]);
  assert.equal((await readKept(run.one.store.settings, "run-1"))?.id, "c1");
  assert.notEqual(await run.one.store.settings.get(unsavedKeepKeyOf("agent-1", "run-1")), undefined);
  assert.match(run.notes[0].data.words, /may be missing/);
});

test("a step given up on a computer that the run's next claim has: not one call of the old claim reaches it after, and the checkout's removal is not tried again", { timeout: 15_000 }, async (t) => {
  const { one, wire, a, b, tools } = await leftBehind("leave");
  const holds = new SpecHolds();
  holds.logTo(() => {});
  let removals = 0;
  // The turned-off computer of a lost claim: the step comes before the release that finds who has it.
  holds.hold({ computer: a, computerOff: () => true, lost: () => true, stillHolds: () => false, tools: { end: (options) => tools.end(options), unanswered: () => tools.unanswered?.(), waiting: () => tools.waiting?.() === true }, checkout: { end: async () => void (removals += 1) } });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  t.mock.timers.tick(30_000);
  wire.sent.length = 0;
  // The list of processes comes at 4 s: TERM is sent, and its KILL would be due at 7 s.
  wire.listAfter = 4_000;
  let outcome;
  void holds.release().then((given) => void (outcome = given));
  const advance = async (ms) => {
    for (let left = ms; left > 0; left -= 50) {
      t.mock.timers.tick(Math.min(left, 50));
      for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    }
  };
  await advance(STEP_LIMIT_MS - 50);
  assert.ok(wire.sent.includes("old process.signal"), "TERM sent within the step");
  const before = wire.sent.length;
  await advance(10_050);
  assert.deepEqual([wire.sent.slice(before), removals], [[], 0], "no save, no KILL, no removal");
  assert.deepEqual([outcome, deletes(one.account)], [{ kind: "released" }, []]);
  t.mock.timers.reset();
  assert.equal((await b.computer.computer.client.call("files.mkdir", { path: "/workspace/next" })).ok, true);
  await b.release();
  assert.deepEqual(deletes(one.account), ["c1"]);
});

test("the checkout's removal tried again through the computer the run's folder is mounted in, that computer gone: it ends at once, and one line says the folder stayed", { timeout: 15_000 }, async (t) => {
  const { one, computer, workspace } = await regionalBox(t);
  const tools = await runTools(workspace, computer.computer, { mode: 2, context: BACKGROUND_CONTEXT, signal: new AbortController().signal });
  assert.equal(tools.shell, "computer");
  const client = one.account.computer.client;
  const send = client.call.bind(client);
  let ending = false;
  client.call = (method, ...rest) => (ending && method === "process.list" ? new Promise(() => {}) : send(method, ...rest));
  const holds = new SpecHolds();
  const lines = [];
  holds.logTo((line) => void lines.push(line));
  const remove = async () => {
    const removed = await tools.workspace.exec(["rm", "-rf", "--", "repo"], { env: {}, timeoutMs: 295_000 });
    if (removed.code !== 0) throw new Error(`exit ${removed.code}`);
  };
  holds.hold({ computer: heldOf({ unkept: true }, computer), stillHolds: () => true, tools: { end: (options) => ((ending = true), tools.end(options)), waiting: () => tools.waiting?.() === true }, checkout: { needsNewComputer: true, end: remove } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let outcome;
  void holds.release(SHUTDOWN).then((given) => void (outcome = given));
  await turned(() => ending, "the tools' end is asked");
  await aWhile();
  t.mock.timers.tick(STEP_LIMIT_MS);
  // No further tick: the second try needs no limit to end here.
  await turned(() => outcome, "released");
  t.mock.timers.reset();
  assert.deepEqual(deletes(one.account), ["c1"]);
  assert.equal(lines.filter((line) => line.startsWith("the run's checkout stayed in its folder: ")).length, 1, lines.join("\n"));
});

test("on a host that can sleep, a sandbox too busy to sleep ends at the keep deadline and the run says why it has a new one", async t => {
  const one = await server({ ...SANDBOX, parks: "pause" });
  const { provider } = one.account;
  const release = provider.release;
  provider.release = (ref, how) => how === "stop" ? Promise.resolve({ ok: false, error: { code: "refused", message: "busy: a tool program is still running" } }) : release(ref, how);
  const logs = [];
  const first = await one.claim(3, { log: line => logs.push(line) });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    assert.equal(await first.park("approval"), true);
    assert.match(logs.join("\n"), /left running.*pause failed.*busy/);
    one.clock.now += KEEP_MS - 1;
    t.mock.timers.tick(KEEP_MS - 1);
    assert.ok(one.account.computers.has("c1"));
    one.clock.now++;
    t.mock.timers.tick(1);
  } finally {
    t.mock.timers.reset();
  }
  await until(() => !one.account.computers.has("c1"), "the parking runner's timer deleted the busy sandbox");
  assert.deepEqual(deletes(one.account), ["c1"]);
  const said = [];
  const next = await one.claim(5, { hadComputer: async () => true, onConnected: words => said.push(computerReadyWords(words)) });
  assert.equal(said.length, 1);
  assert.match(said[0], /The time to keep the sandbox has expired\. It's a new sandbox: the one before is gone/);
  await next.release();
});
