// The one composition of a run's computer (serve/src/workspace/computer-deps.ts computerDepsFrom): the kind registry,
// the provider makers (computer-providers.ts, the one place a provider is built), the computer's spec, the mount check
// and each provider key, read from the server's environment first and then the store's sealed rows, as the server reads
// it. The runner and the server both take computerForClaim and its deps from it; a spec builder adds only the claim's own
// (mode, Workspace, seal key), as it does here.
//
// Rule 5: a key goes only into the server-side provider call (the provider's options). The computer it makes carries no
// provider key, no account key and no database or Redis credential, anywhere in its spec (labels included). Each value
// here is planted, distinctive, and searched for in the whole spec. Every provider is a loopback stand-in; the kind
// registry is the agreed fixture (workspace-kinds-fixture.mjs).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { ownedDirectory } from "./fixtures/owned-directory.mjs";
import { DAYTONA_DEFAULT_SNAPSHOT, DEFAULT_DOCKER_IMAGE, PROVIDERS, providerFor } from "@parcha/agentrun-computer";
import { LocalBrowserProvider } from "@parcha/agentrun-computer/local-chrome";
import { dockerHost } from "./docker-host-fake.mjs";
import { fauxComputers } from "../dist/faux-computers.js";
import { providerOptions } from "../dist/computer-keys.js";
import { DEFAULT_BOX_ALLOW } from "../dist/box-settings.js";
import { startServe } from "../dist/index.js";
import { bookedIn } from "../dist/paid-calls.js";
import { putSealedKey } from "../dist/server-keys.js";
import { boxMaxTunnelsOf, computerDepsFrom as depsFrom, computerSpecOf, dockerHostAddressesOf, dockerVolumeOf, localWorkspace, serverIdOf } from "../dist/workspace/index.js";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";
import { withEnv } from "./support.mjs";

/** The composer with this machine's Docker answering up, unless a test gives its own. A failed Docker launch asks the
 *  daemon, and one that does not answer within DAEMON_ASK_MS is told as no Docker at all (docker-daemon.ts), which would
 *  stand in for the refusal a test reads; a loaded CI host's Docker answers late. No Docker is docker-daemon.test.mjs's
 *  and workspace-resolve-computer.test.mjs's. */
const computerDepsFrom = (options) => depsFrom({ daemon: async () => ({ up: true }), ...options });

/** A claim's sandbox made as the run's first tool call that uses it makes it (the claim makes none), inside that call. */
const firstCall = (answer) => bookedIn({ call: "toolu_0", pause: async () => {} }, () => answer.computer.lazy.make());

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function scratch() {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-computer-deps-")));
  dirs.push(dir);
  const root = join(dir, "work");
  mkdirSync(root);
  return root;
}

/** Distinctive planted values: none of them may show up in a computer's spec. */
const mark = (what) => `planted-${what}-${randomBytes(12).toString("hex")}`;
const PLANTED = {
  envKey: mark("e2b-env-key"),
  storeKey: mark("e2b-store-key"),
  orgoKey: mark("orgo-store-key"),
  account: mark("archil-account-key"),
  db: mark("db-password"),
  redis: mark("redis-password"),
};
/** The server's environment: E2B's key, which wins over its saved one; the account key; the database and Redis URLs. */
const ENV = {
  E2B_API_KEY: PLANTED.envKey,
  ARCHIL_API_KEY: PLANTED.account,
  DATABASE_URL: `postgres://agentrun:${PLANTED.db}@db.invalid:5432/agentrun`,
  REDIS_URL: `redis://:${PLANTED.redis}@redis.invalid:6379/0`,
  PATH: "/usr/bin:/bin",
};

/** The run row's start each claim here reads (runs.get): with the server's id, whose run the computer is. */
const STARTED = 1_764_547_200_000;

/** The store's parts the claim reads: no revision, sealed keys in memory, a ledger in memory, settings in memory (where
 *  the server's id is), and each run's row with its start. */
function memoryStore() {
  const keys = new Map();
  const ledger = new Map();
  const saved = new Map();
  return {
    agents: { revision: async () => undefined },
    sealedKeys: { get: async (name) => keys.get(name), put: async (name, sealed) => void keys.set(name, sealed), remove: async (name) => void keys.delete(name), all: async () => [...keys].map(([name]) => ({ name })) },
    computerLedger: { put: async (p, id, labels, detail) => void ledger.set(`${p}/${id}`, { sessionId: id, labels, detail }), get: async (p, id) => ledger.get(`${p}/${id}`), list: async () => [...ledger.values()], remove: async (p, id) => void ledger.delete(`${p}/${id}`) },
    settings: { get: async (key) => saved.get(key), putIfAbsent: async (key, value) => (saved.has(key) ? saved.get(key) : (saved.set(key, value), value)), all: async () => [], remove: async (key) => void saved.delete(key) },
    runs: { get: async (id) => ({ id, startedAt: STARTED }), launch: async (runId) => ({ runId, body: { input: { content: "Go." }, title: "t" }, sealed: null, createdAt: 0 }) },
  };
}

/** A desktop provider stand-in in the computer module's shape: create records its spec. */
function fakeDesktop(root, record) {
  const computer = fakeComputer(root);
  return {
    id: "fake",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    // Docker's descriptor says it prepares its image: the stand-in's is ready at once, under its own tag.
    prepareImage: async () => ({ ok: true, value: PREPARED }),
    list: async () => ({ ok: true, value: [] }),
    async create(spec) {
      record.created.push(structuredClone(spec));
      return { ok: true, value: { id: "c1", name: "c1" } };
    },
    connect: async () => ({ ok: true, value: { client: computer.client, hello: { version: "0", os: "linux", kind: "desktop", arch: "amd64", groups: ["screen", "input.pointer", "input.keys"] }, close: async () => {} } }),
    attach: async () => ({ ok: true, value: { id: "c1", name: "c1", spec: { image: "i", user: "1000:1000", network: "none" } } }),
    release: async (ref, how) => (record.released.push([ref.id, how]), { ok: true, value: undefined }),
  };
}

/** A run's desktop on `provider`, through the composer as the runner wires it and the spec builder calls it. */
async function desktopOn(provider) {
  const root = scratch();
  const store = memoryStore();
  const sealKey = randomBytes(32);
  await putSealedKey(store, sealKey, "E2B_API_KEY", PLANTED.storeKey);
  await putSealedKey(store, sealKey, "ORGO_API_KEY", PLANTED.orgoKey);
  await putSealedKey(store, sealKey, "ORGO_WORKSPACE_ID", "ws-orgo-1");
  const record = { created: [], released: [], loaded: [] };
  // The provider builder's load (providerFor in production): what the server-side provider call is given.
  // A provider whose descriptor declares a ledger (Orgo's, its agents' computers) is given the store's: functions, left
  // out of the copy kept here.
  const load = async (id, { ledger, ...options }) => (record.loaded.push([id, structuredClone(options), typeof ledger?.put]), fakeDesktop(root, record));
  // On the computer package's own registry (the composer's default), whose entries carry each provider's default image.
  const { computerForClaim, computerDeps } = computerDepsFrom({ env: ENV, store, sealKey, load });
  // As the spec builders call it: the composer's deps, then the claim's own.
  const answer = await computerForClaim({ runId: "run-1", epoch: 3, computer: { kind: "desktop", provider } }, store, { ...computerDeps, mode: 1, workspace: localWorkspace(root), sealKey });
  return { answer, record, server: await serverIdOf(store) };
}

/** Every planted value found anywhere in `value` (its JSON). */
const plantsIn = (value) => Object.entries(PLANTED).filter(([, planted]) => JSON.stringify(value).includes(planted)).map(([name]) => name);

test("a key named in the server's environment wins over its saved one, and goes only into the provider call: the computer's spec carries no key, account key or database credential", async () => {
  const { answer, record, server } = await desktopOn("e2b");
  assert.equal(answer.computer?.kind, "desktop");
  assert.deepEqual(record.loaded.map(([id, options]) => [id, options.apiKey]), [["e2b", PLANTED.envKey]], "the provider is built with the environment's key, over the saved one");
  assert.equal(record.created.length, 1);
  const [spec] = record.created;
  assert.deepEqual(plantsIn(spec), [], `no planted value in the computer's spec: ${JSON.stringify(spec)}`);
  assert.deepEqual(spec.labels, { "agentrun.run": "run-1", "agentrun.epoch": "3", "agentrun.run.server": server, "agentrun.run.start": String(STARTED) }, "its labels are the run's, this server's and the run's start, and only those");
  assert.equal(spec.env, undefined, "no environment is handed to the computer");
  assert.equal(spec.image, PREPARED, "the box template E2B's prepareImage() answers");
  assert.ok(spec.lifetimeMs > 0, "a deadline");
  await answer.release();
  assert.deepEqual(record.released, [["c1", "delete"]]);
});

test("a key only saved in the store is opened with the server's seal key for the provider call alone: the computer's spec carries none of it", async () => {
  const { answer, record, server } = await desktopOn("orgo");
  assert.equal(answer.computer?.kind, "desktop");
  assert.deepEqual(record.loaded.map(([id, options]) => [id, options.apiKey, options.workspaceId]), [["orgo", PLANTED.orgoKey, "ws-orgo-1"]], "the saved key and the workspace, opened for the provider");
  const [spec] = record.created;
  assert.deepEqual(plantsIn(spec), [], `no planted value in the computer's spec: ${JSON.stringify(spec)}`);
  assert.deepEqual(spec.labels, { "agentrun.run": "run-1", "agentrun.epoch": "3", "agentrun.run.server": server, "agentrun.run.start": String(STARTED) });
  assert.equal(spec.image, "linux", "Orgo's base desktop");
  await answer.release();
});

/** A store with saved computer keys (Settings → Computers'), as a server that has some keeps them. */
async function savedKeysStore(sealKey) {
  const store = memoryStore();
  for (const [name, value] of Object.entries({ E2B_API_KEY: PLANTED.storeKey, ORGO_API_KEY: PLANTED.orgoKey, ORGO_WORKSPACE_ID: "ws-orgo-1", FAUX_SANDBOX_KEY: mark("faux-key") })) await putSealedKey(store, sealKey, name, value);
  return store;
}

test("the composer builds a working claim on a docker box: the real Docker provider over a fake docker first on PATH gives a kinded sandbox, and its release ends it", async (t) => {
  // A host that keeps its images (none yet) over the computer package's fake docker (run, inspect, exec with the daemon's
  // hello, rm): no Docker is reached. The provider builds the recipe's image there first (docker-host-fake.mjs).
  const host = dockerHost();
  const fake = { ...host.fake, calls: host.calls };
  const path = process.env.PATH;
  process.env.PATH = `${host.dir}:${path}`;
  t.after(() => { process.env.PATH = path; });
  const root = scratch();
  const sealKey = randomBytes(32);
  const store = await savedKeysStore(sealKey);
  const cache = ownedDirectory();
  // The production builder (providerFor), told only where the fake daemon file and its cache are; docker is the one on PATH.
  const load = (id, options) => providerFor(id, { ...options, daemonPath: fake.daemonPath, daemonCache: cache });
  // The server's environment holds the PATH the fake is first on: the provider hands docker that PATH, never this process's.
  const { computerForClaim, computerDeps } = computerDepsFrom({ env: { ...ENV, PATH: process.env.PATH }, store, sealKey, load });
  const answer = await computerForClaim({ runId: "run-1", epoch: 3, computer: { kind: "sandbox", provider: "docker" } }, store, { ...computerDeps, mode: 1, workspace: localWorkspace(root), sealKey });
  assert.equal(answer.computer?.kind, "sandbox", "a kinded RunComputer");
  assert.equal(fake.calls().find((args) => args[0] === "run"), undefined, "the claim ran no container: the run's first tool call does");
  await firstCall(answer);
  const run = fake.calls().find((args) => args[0] === "run");
  assert.ok(run, `docker run was called: ${JSON.stringify(fake.calls())}`);
  assert.deepEqual(plantsIn(run), [], "no planted value on docker run's command line");
  assert.ok(run.includes("agentrun.run=run-1") || run.some((arg) => arg.includes("agentrun.run=run-1")), "made under the run's labels");
  await answer.release();
  assert.ok(fake.calls().some((args) => args[0] === "rm"), "its release removes the container");
});

test("the composer builds a working claim on the faux box: a faux desktop is a kinded RunComputer whose watch opens its live view, and its release ends both", async () => {
  const root = scratch();
  const sealKey = randomBytes(32);
  const store = await savedKeysStore(sealKey);
  const opened = [];
  const openComputerView = async (args) => {
    const view = { args, closed: [], ended: [] };
    opened.push(view);
    const watched = await args.watch({ frame: (_frame, ack) => ack(), ended: (error) => view.ended.push(error.code) }, {});
    return { ok: true, view: { close: (why) => (view.closed.push(why), watched.value.close()) } };
  };
  const { computerForClaim, computerDeps } = computerDepsFrom({ env: {}, store, sealKey, faux: fauxComputers(), openComputerView });
  const answer = await computerForClaim({ runId: "run-1", epoch: 3, computer: { kind: "desktop", provider: "faux-desktop" } }, store, { ...computerDeps, mode: 1, workspace: localWorkspace(root), sealKey });
  assert.equal(answer.computer?.kind, "desktop", "a kinded RunComputer");
  assert.equal(opened.length, 1, "its live view is opened at the claim");
  assert.deepEqual([opened[0].args.kind, opened[0].args.input, opened[0].args.tag], ["desktop", "desktop", "faux-desktop-1"]);
  await answer.release();
  assert.deepEqual(opened[0].closed, ["released"], "its release closed the view");
});

test("under faux, a provider that is not --faux's is still the package's: the registry holds both, and the key table too", () => {
  const { computerDeps } = computerDepsFrom({ env: {}, store: {}, sealKey: randomBytes(32), faux: fauxComputers() });
  const ids = computerDeps.kinds.PROVIDERS.map((one) => one.id);
  assert.ok(ids.includes("faux-desktop") && ids.includes("e2b") && ids.includes("docker"), ids.join(", "));
  assert.deepEqual(["faux-desktop", "e2b"].map((id) => computerDeps.launches(id)), [true, false]);
  assert.ok(computerDeps.keyTable.keys["faux-sandbox"] && computerDeps.keyTable.keys.e2b);
});

test("faux creates neither require nor pass provider settings until regional accounts are enabled", () => {
  const keys = { ARCHIL_API_KEY: PLANTED.account };
  const settings = { archilRegion: "aws-us-east-1" };
  const options = (env, given) => {
    const { computerDeps } = computerDepsFrom({ env, store: {}, sealKey: undefined, faux: fauxComputers() });
    return providerOptions("archil", keys, given, computerDeps.keyTable);
  };
  const plain = { ok: true, options: { apiKey: PLANTED.account } };
  assert.deepEqual(options(ENV, {}), plain);
  assert.deepEqual(options(ENV, settings), plain);
  for (const env of [{ ...ENV, AGENTRUN_ARCHIL_PLACEMENT: "workspace=aws-us-east-1" }, { ...ENV, ARCHIL_API_KEY_AWS_US_EAST_1: PLANTED.account }]) {
    assert.equal(options(env, {}).error?.code, "missing_setting");
    assert.deepEqual(options(env, settings), { ok: true, options: { apiKey: PLANTED.account, region: settings.archilRegion } });
  }
});

/** The tag a stand-in's prepareImage() answers. */
const PREPARED = "agentrun-computer:prepared";

/** A sandbox provider stand-in: create records its spec; its computer binds the run's folder (the read-back it gives).
 *  `declared`: more of its capabilities (the networks it makes, its longest lifetime). */
function fakeSandbox(root, record, declared = {}) {
  const computer = fakeComputer(root);
  return {
    id: "fake",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000, ...declared }),
    check: () => [],
    // Docker's descriptor says it prepares its image: the stand-in's is ready at once, under its own tag.
    prepareImage: async () => ({ ok: true, value: PREPARED }),
    list: async () => ({ ok: true, value: [] }),
    async create(spec) {
      record.created.push(structuredClone(spec));
      return { ok: true, value: { id: "c1", name: "c1" } };
    },
    connect: async () => ({ ok: true, value: { client: computer.client, hello: { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] }, close: async () => {} } }),
    async attach() {
      const read = await computer.readBack();
      return { ok: true, value: { id: "c1", name: "c1", spec: { image: "i", user: "1000:1000", network: "none", ...(read.ok ? { mount: read.value } : {}) } } };
    },
    release: async (ref, how) => (record.released.push([ref.id, how]), { ok: true, value: undefined }),
  };
}

/** A claim as the runner's spec builders make one (its run, epoch, revision and place), over a store that also has the
 *  run's launch row (runs.launch), as the runner's store does. `boxAllow`: the launch's box_allow. `declared`: more of
 *  the provider's capabilities. `env`: the server's environment. `launched`: more of the launch's body (its `egress`). A
 *  sandbox it gives is then made as the run's first tool call makes it, so `record.created` holds the spec it was made with. */
async function placeClaim(place, boxAllow, declared = {}, env = ENV, launched = {}) {
  const root = scratch();
  const sealKey = randomBytes(32);
  const saved = await savedKeysStore(sealKey);
  const store = { ...saved, runs: { ...saved.runs, workspace: async () => null, launch: async (runId) => ({ runId, body: { input: { content: "Go." }, title: "t", place, ...(boxAllow === undefined ? {} : { box_allow: boxAllow }), ...launched }, sealed: null, createdAt: 0 }) } };
  const record = { created: [], released: [], loaded: [] };
  const load = async (id, options) => (record.loaded.push([id, options]), fakeSandbox(root, record, declared));
  const { computerForClaim, computerDeps } = computerDepsFrom({ env, store, sealKey, kinds: KINDS, load });
  const answer = await computerForClaim({ runId: "run-1", epoch: 3, revisionId: "rev-1", place }, store, { ...computerDeps, mode: 1, workspace: localWorkspace(root), sealKey });
  if (answer.computer?.lazy) {
    assert.deepEqual(record.created, [], "the claim made no sandbox");
    await firstCall(answer);
  }
  return { answer, record };
}

// What the runner's stopgap (harness-loops.ts sandboxComputerForClaim) gives, the composer gives: none for a runner place,
// and for a sandbox place a Docker computer reaching what the run's launch allows (box_allow), no network otherwise.
test("for a runner place the composer's claim makes no computer", async () => {
  const { answer, record } = await placeClaim({ mode: "runner" });
  assert.equal(answer.computer, undefined);
  assert.deepEqual(record.loaded, [], "no provider built");
  await answer.release();
});

test("for a sandbox place the composer's claim makes a Docker computer that reaches what the run's launch allows, and none without an allow-list", async () => {
  const allowed = await placeClaim({ mode: "sandbox", box: "docker" }, ["example.com", "api.example.org"]);
  assert.equal(allowed.answer.computer?.kind, "sandbox");
  assert.deepEqual(allowed.record.loaded.map(([id]) => id), ["docker"]);
  assert.deepEqual(allowed.record.created[0].network, { allow: ["example.com", "api.example.org"] }, "the launch's box_allow is the computer's allow-list");
  await allowed.answer.release();
  for (const boxAllow of [undefined, "none"]) {
    const closed = await placeClaim({ mode: "sandbox", box: "docker" }, boxAllow);
    assert.equal(closed.record.created[0].network, "none", `box_allow ${JSON.stringify(boxAllow)}: no network`);
    await closed.answer.release();
  }
});

test("the claim makes a computer's spec from what its provider declares: one that makes only network none, within an hour, gets none and an hour under the server's default list", async () => {
  // The server's default box_allow (AGENTRUN_BOX_ALLOW unset) is a list; a provider declaring network ["none"] and an
  // hour's cap, as E2B's does, is asked for none and that hour, never the list or a day it refuses at create.
  const narrowed = await placeClaim({ mode: "sandbox", box: "docker" }, [...DEFAULT_BOX_ALLOW], { network: ["none"], maxLifetimeMs: 3_600_000 });
  assert.deepEqual([narrowed.record.created[0].network, narrowed.record.created[0].lifetimeMs], ["none", 3_600_000]);
  await narrowed.answer.release();
  // One that makes an allow-list (Docker's declaration) keeps the run's list and the day's bound.
  const listed = await placeClaim({ mode: "sandbox", box: "docker" }, [...DEFAULT_BOX_ALLOW], { network: ["none", "open", "allow"] });
  assert.deepEqual([listed.record.created[0].network, listed.record.created[0].lifetimeMs], [{ allow: [...DEFAULT_BOX_ALLOW] }, 24 * 60 * 60_000]);
  await listed.answer.release();
});

// A run whose launch opened its egress (RunCreate `egress`, a server token's alone) gets an open network where its provider
// makes one, read from the launch at the claim as its box_allow is; a provider that makes none keeps the list, and one
// that makes none at all keeps none: open never reaches past what the provider runs. Without it, the list, as ever.
test("a launch with egress open makes the claim's computer open where its provider makes open over a list, and the list or none where it does not or the server says none", async () => {
  const open = await placeClaim({ mode: "sandbox", box: "docker" }, [...DEFAULT_BOX_ALLOW], { network: ["none", "open", "allow"] }, ENV, { egress: "open" });
  assert.equal(open.record.created[0].network, "open", "the launch's egress opens it");
  await open.answer.release();
  const listed = await placeClaim({ mode: "sandbox", box: "docker" }, [...DEFAULT_BOX_ALLOW], { network: ["none", "allow"] }, ENV, { egress: "open" });
  assert.deepEqual(listed.record.created[0].network, { allow: [...DEFAULT_BOX_ALLOW] }, "a provider with no open network keeps the list");
  await listed.answer.release();
  const closed = await placeClaim({ mode: "sandbox", box: "docker" }, [...DEFAULT_BOX_ALLOW], { network: ["none"] }, ENV, { egress: "open" });
  assert.equal(closed.record.created[0].network, "none", "a provider that makes none alone keeps none");
  await closed.answer.release();
  const plain = await placeClaim({ mode: "sandbox", box: "docker" }, [...DEFAULT_BOX_ALLOW], { network: ["none", "open", "allow"] });
  assert.deepEqual(plain.record.created[0].network, { allow: [...DEFAULT_BOX_ALLOW] }, "without it, the list");
  await plain.answer.release();
  // An egress there that this server does not read (a later server's "open-v2", or a damaged field) makes no computer:
  // never the list in its place, which is not what the run asked, nor a pass as one without egress.
  for (const egress of ["open-v2", "closed", true, null]) {
    await assert.rejects(placeClaim({ mode: "sandbox", box: "docker" }, [...DEFAULT_BOX_ALLOW], { network: ["none", "open", "allow"] }, ENV, { egress }), (error) => {
      assert.equal(error.code, "computer_unavailable");
      assert.match(error.message, /names an egress this server does not read, so no computer is made for it/);
      return true;
    }, JSON.stringify(egress));
  }
  // Archil's own descriptor (none, open and a list): open with the field, the server's list without it.
  const spec = computerSpecOf({});
  const archil = PROVIDERS.find((one) => one.id === "archil");
  assert.deepEqual(archil.network, ["none", "open", "allow"]);
  assert.equal(spec(entryOf("archil"), "sandbox", { boxAllow: [...DEFAULT_BOX_ALLOW], egress: "open", networks: archil.network }).network, "open");
  assert.deepEqual(spec(entryOf("archil"), "sandbox", { boxAllow: [...DEFAULT_BOX_ALLOW], networks: archil.network }).network, { allow: [...DEFAULT_BOX_ALLOW] });
  // The operator's none stands: its start check refuses a provider that needs a network, and no host's addresses are read.
  assert.equal(spec(entryOf("archil"), "sandbox", { boxAllow: "none", egress: "open", networks: archil.network }).network, "none");
  const none = await placeClaim({ mode: "sandbox", box: "docker" }, "none", { network: ["none", "open", "allow"] }, ENV, { egress: "open" });
  assert.equal(none.record.created[0].network, "none", "box_allow none keeps no network under egress open");
  await none.answer.release();
  const browserbase = PROVIDERS.find((one) => one.id === "browserbase");
  assert.throws(() => spec(entryOf("browserbase"), "browser", { boxAllow: "none", egress: "open", networks: browserbase.network }), /AGENTRUN_BOX_ALLOW is none/, "an open-only provider is refused under none, as at the start");
});

// Daytona's and E2B's own providers (the computer package's, built with a fake key; nothing is called): under the server's
// default list, the spec the composer makes from their declared capabilities is the list, through the egress proxy their
// init starts, and their own check() takes it. Orgo's, which declares none alone, still gets none, as Settings says.
test("a Daytona or an E2B sandbox under the server's box_allow asks for that list within its provider's lifetime, and its provider's check takes the spec; none stays none", async () => {
  const spec = computerSpecOf({});
  for (const id of ["daytona", "e2b"]) {
    const provider = await providerFor(id, { apiKey: "fake-test-key" });
    const { network: networks, maxLifetimeMs } = provider.capabilities();
    // A provider that prepares its image (E2B) gets it from prepareImage() at the claim, as computer-for-claim does.
    const named = spec(entryOf(id), "sandbox", { boxAllow: [...DEFAULT_BOX_ALLOW], networks, maxLifetimeMs });
    const prepared = entryOf(id).prepareImage ? await provider.prepareImage() : undefined;
    const asked = prepared?.ok ? { ...named, image: prepared.value } : named;
    assert.deepEqual(asked.network, { allow: [...DEFAULT_BOX_ALLOW] }, id);
    assert.deepEqual(provider.check(asked), [], `${id}'s check takes the spec`);
    const operator = spec(entryOf(id), id === "e2b" ? "desktop" : "sandbox", { boxAllow: ["example.com"], boxAllowSet: true, networks, maxLifetimeMs });
    assert.deepEqual(operator.network, { allow: ["example.com"] }, `${id}: the operator's list`);
    // An explicit none stays none; nothing is widened.
    assert.equal(spec(entryOf(id), "sandbox", { boxAllow: "none", networks, maxLifetimeMs }).network, "none");
  }
  const orgo = PROVIDERS.find((one) => one.id === "orgo");
  assert.deepEqual(orgo.network, ["none"]);
  assert.equal(spec(entryOf("orgo"), "desktop", { boxAllow: ["example.com"], boxAllowSet: true, networks: orgo.network, maxLifetimeMs: 3_600_000 }).network, "none", "Orgo declares none alone: none");
});

// AGENTRUN_DAYTONA_SNAPSHOT names the snapshot of every Daytona computer (one of box/Dockerfile, which an Archil mount
// needs), as AGENTRUN_DOCKER_IMAGE names Docker's image; Daytona's provider sends it as the create's snapshot
// (computer/test/daytona-provider.test.mjs). Serve reads the variable Daytona's descriptor declares (imageEnv), never
// Daytona's id. Unset or blank, the registry's default stands. No other provider reads it.
test("AGENTRUN_DAYTONA_SNAPSHOT is the image of a Daytona computer and of no other provider's; unset or blank, Daytona's default snapshot", async () => {
  const snapshot = "agentrun-archil-0123456789ab";
  const spec = computerSpecOf({ AGENTRUN_DAYTONA_SNAPSHOT: ` ${snapshot} ` });
  const provider = await providerFor("daytona", { apiKey: "fake-test-key" });
  const { network: networks, maxLifetimeMs } = provider.capabilities();
  const asked = spec(entryOf("daytona"), "sandbox", { networks, maxLifetimeMs });
  assert.equal(asked.image, snapshot, "the snapshot the owner named, trimmed");
  assert.deepEqual(provider.check(asked), [], "Daytona's check takes it");
  assert.equal("image" in spec(entryOf("e2b"), "sandbox", {}), false, "E2B names none: its prepareImage() answers the box template");
  assert.equal("image" in spec(entryOf("modal"), "sandbox", {}), false, "Modal names none: its prepareImage() answers the box image");
  assert.equal(spec(entryOf("docker"), "sandbox", {}).image, DEFAULT_DOCKER_IMAGE, "Docker keeps its recipe");
  for (const env of [{}, { AGENTRUN_DAYTONA_SNAPSHOT: "" }, { AGENTRUN_DAYTONA_SNAPSHOT: "  " }]) {
    assert.equal(computerSpecOf(env)(entryOf("daytona"), "sandbox", {}).image, DAYTONA_DEFAULT_SNAPSHOT, JSON.stringify(env));
  }
  // Any provider whose descriptor declares an imageEnv gets the same, by its variable alone.
  const declared = { ...entryOf("e2b"), imageEnv: "AGENTRUN_FIXTURE_IMAGE" };
  assert.equal(computerSpecOf({ AGENTRUN_FIXTURE_IMAGE: "fixture-template" })(declared, "sandbox", {}).image, "fixture-template");
});

// AGENTRUN_DOCKER_IMAGES lists the images an agent's own setting may name for a Docker sandbox (Docker's descriptor
// takes a caller's image by name, kinds.ts imageChoice). Unset or blank, none is taken, and a setting that names none
// keeps the server's image. A listed one is the spec's image; one off the list is refused in words that name the list.
test("AGENTRUN_DOCKER_IMAGES: an agent's own Docker image is taken when listed and refused otherwise", () => {
  const docker = entryOf("docker");
  assert.deepEqual(docker.images, { names: docker.images.names, builds: false }, "Docker takes a caller's image by name, builds none");
  for (const env of [{}, { AGENTRUN_DOCKER_IMAGES: "" }, { AGENTRUN_DOCKER_IMAGES: " , " }]) {
    const spec = computerSpecOf(env);
    assert.equal(spec(docker, "sandbox", {}).image, DEFAULT_DOCKER_IMAGE, `no image named keeps the recipe: ${JSON.stringify(env)}`);
    assert.throws(() => spec(docker, "sandbox", {}, "ghcr.io/acme/box:1"), (error) => error.code === "computer_unavailable" && /AGENTRUN_DOCKER_IMAGES, and lists none/.test(error.message), JSON.stringify(env));
  }
  const spec = computerSpecOf({ AGENTRUN_DOCKER_IMAGES: " ghcr.io/acme/box:1 ,local-tag:dev", AGENTRUN_DOCKER_IMAGE: "server-image:1" });
  assert.equal(spec(docker, "sandbox", {}, "ghcr.io/acme/box:1").image, "ghcr.io/acme/box:1", "a listed image, trimmed");
  assert.equal(spec(docker, "sandbox", {}, "local-tag:dev").image, "local-tag:dev");
  assert.equal(spec(docker, "sandbox", {}).image, "server-image:1", "a setting that names none keeps AGENTRUN_DOCKER_IMAGE");
  // The refusal names the image asked for, never the listed ones: an author of a run on a shared server must not learn
  // the operator's (maybe private) registry references from it.
  const unlisted = (image) => (error) => error.code === "computer_unavailable" && error.message.includes(`not start from ${image}`)
    && !error.message.includes("ghcr.io/acme/box") && !error.message.includes("local-tag");
  assert.throws(() => spec(docker, "sandbox", {}, "evil:latest"), unlisted("evil:latest"));
  // A near miss is refused too: the match is exact, so another tag, a digest or no tag of a listed repository is not it.
  const pinned = computerSpecOf({ AGENTRUN_DOCKER_IMAGES: "ghcr.io/acme/box:pinned" });
  assert.equal(pinned(docker, "sandbox", {}, "ghcr.io/acme/box:pinned").image, "ghcr.io/acme/box:pinned");
  for (const near of ["ghcr.io/acme/box:other", "ghcr.io/acme/box", "ghcr.io/acme/box:latest", "ghcr.io/acme/box:pinned ", "GHCR.IO/acme/box:pinned", `ghcr.io/acme/box@sha256:${"0".repeat(64)}`]) {
    assert.throws(() => pinned(docker, "sandbox", {}, near), (error) => error.code === "computer_unavailable" && error.message.includes(`may not start from ${near}: `), near);
  }
  // A vendor's configured image is never held to Docker's list.
  assert.equal(computerSpecOf({})(entryOf("orgo"), "desktop", {}, "windows").image, "windows");
});

// An AGENTRUN_DOCKER_IMAGES entry may carry its image's size, `ref cpus=8 memory=24g pids=8192`, which a sandbox an
// agent starts from that image takes over AGENTRUN_BOX_CPUS, _MEMORY and _PIDS field by field. A size the Docker provider
// would refuse, or a word it doesn't know, throws at the server's start, naming the entry.
test("AGENTRUN_DOCKER_IMAGES: a listed image's own size sizes the sandbox started from it, over the server's", async () => {
  const { listedImagesOf } = await import("../dist/workspace/computer-deps.js");
  const docker = entryOf("docker");
  const env = { AGENTRUN_DOCKER_IMAGES: "reg/at-factory:latest cpus=8 memory=24g pids=8192, reg/small:1 memory=1g, plain:2", AGENTRUN_BOX_CPUS: "2", AGENTRUN_BOX_MEMORY: "4g" };
  assert.deepEqual(listedImagesOf(env), [
    { image: "reg/at-factory:latest", limits: { cpus: 8, memoryMb: 24576, pids: 8192 } },
    { image: "reg/small:1", limits: { memoryMb: 1024 } },
    { image: "plain:2", limits: {} },
  ]);
  const spec = computerSpecOf(env);
  const big = spec(docker, "sandbox", {}, "reg/at-factory:latest");
  assert.equal(big.image, "reg/at-factory:latest");
  assert.deepEqual([big.cpus, big.memoryMb, big.pids], [8, 24576, 8192], "the image's size");
  const small = spec(docker, "sandbox", {}, "reg/small:1");
  assert.deepEqual([small.cpus, small.memoryMb], [2, 1024], "field by field over the server's");
  const plain = spec(docker, "sandbox", {}, "plain:2");
  assert.deepEqual([plain.cpus, plain.memoryMb], [2, 4096], "no size of its own: the server's");
  const server = spec(docker, "sandbox", {});
  assert.deepEqual([server.cpus, server.memoryMb], [2, 4096], "no image named: the server's");
  assert.throws(() => listedImagesOf({ AGENTRUN_DOCKER_IMAGES: "a:1 gpus=2" }), /"gpus=2" in "a:1 gpus=2" is not a size/);
  // A word Object.prototype holds is no size word either, and is refused by name like any other.
  for (const word of ["constructor=8", "__proto__=8", "hasOwnProperty=8"]) assert.throws(() => listedImagesOf({ AGENTRUN_DOCKER_IMAGES: `a:1 ${word}` }), new RegExp(`AGENTRUN_DOCKER_IMAGES: "${word}" in "a:1 ${word}" is not a size`), word);
  assert.throws(() => listedImagesOf({ AGENTRUN_DOCKER_IMAGES: "a:1 memory=lots" }), /memory=lots for a:1 is refused by the Docker provider/);
});

// AGENTRUN_E2B_TEMPLATE names the template every E2B computer starts from in place of the box one, by E2B's imageEnv,
// as AGENTRUN_DAYTONA_SNAPSHOT names Daytona's; unset or blank, none, and its prepareImage() answers the box template.
test("AGENTRUN_E2B_TEMPLATE is the image of an E2B sandbox and desktop and of no other provider's; unset or blank, none", async () => {
  const spec = computerSpecOf({ AGENTRUN_E2B_TEMPLATE: " osworld-ubuntu " });
  for (const kind of ["sandbox", "desktop"]) assert.equal(spec(entryOf("e2b"), kind, {}).image, "osworld-ubuntu", kind);
  assert.equal(spec(entryOf("daytona"), "sandbox", {}).image, DAYTONA_DEFAULT_SNAPSHOT, "Daytona keeps its own");
  assert.equal("image" in spec(entryOf("modal"), "sandbox", {}), false, "Modal's prepareImage() answers its box image");
  for (const env of [{}, { AGENTRUN_E2B_TEMPLATE: "" }, { AGENTRUN_E2B_TEMPLATE: "  " }]) {
    assert.equal("image" in computerSpecOf(env)(entryOf("e2b"), "sandbox", {}), false, JSON.stringify(env));
  }
});

const NO_NETWORK_PHONE = "This agent's computer is a Phone harness phone, which needs a network (the vendor's own, or public addresses from this machine), and this server's AGENTRUN_BOX_ALLOW is none (no network): pick a computer that runs with no network in Settings → Computers.";

test("only a capped hosted phone gets a shorter provider lifetime", () => {
  const spec = computerSpecOf({});
  const run = { holdSeconds: 180, maxLifetimeMs: 3_600_000 };
  for (const kind of ["sandbox", "desktop"]) {
    assert.equal(spec(entryOf("e2b"), kind, run).lifetimeMs, 3_600_000);
  }
  const phone = entryOf("phone-harness");
  assert.equal(spec(phone, "phone", { maxLifetimeMs: 1_800_000 }).lifetimeMs, 1_800_000);
  assert.equal(spec(phone, "phone", { ...run, maxLifetimeMs: 200_000 }).lifetimeMs, 200_000);
  assert.equal(spec(phone, "phone", run).lifetimeMs, 240_000);
});

test("a cloud phone under the default list or with no box_allow, runs on the vendor's own network, and its provider's check takes the spec", async () => {
  const spec = computerSpecOf({});
  const provider = await providerFor("phone-harness", { apiKey: "fake-test-key" });
  const { network: networks, maxLifetimeMs } = provider.capabilities();
  for (const boxAllow of [[...DEFAULT_BOX_ALLOW], ["api.example.com"], undefined]) {
    const asked = spec(entryOf("phone-harness"), "phone", { ...(boxAllow === undefined ? {} : { boxAllow }), networks, maxLifetimeMs });
    assert.equal(asked.network, "open", `box_allow ${JSON.stringify(boxAllow)}`);
    assert.deepEqual(provider.check(asked), [], `the phone's check takes the spec under box_allow ${JSON.stringify(boxAllow)}`);
  }
  assert.deepEqual(provider.check({ ...spec(entryOf("phone-harness"), "phone", { networks, maxLifetimeMs }), network: { allow: [...DEFAULT_BOX_ALLOW] } }).map((one) => one.field), ["network"], "the list the spec asked before is refused");
});

test("a saved or current operator list rules out vendor-only networks even with open egress", () => {
  const proxy = entryOf("local-chrome");
  const listed = computerSpecOf({ AGENTRUN_BOX_ALLOW: "example.org" });
  assert.throws(() => listed(proxy, "browser", { networks: ["open"] }), /cannot enforce/, "the live provider supports only open");
  assert.throws(() => listed(entryOf("browserbase"), "browser", { networks: proxy.network }), /cannot enforce/, "the descriptor supports only open");
  for (const [id, kind] of [["phone-harness", "phone"], ["browserbase", "browser"], ["kernel", "browser"]]) {
    const entry = entryOf(id);
    for (const [env, launch] of [
      [{}, { boxAllow: DEFAULT_BOX_ALLOW, boxAllowSet: true }],
      [{ AGENTRUN_BOX_ALLOW: "example.org" }, { boxAllow: DEFAULT_BOX_ALLOW }],
      [{ AGENTRUN_BOX_ALLOW: "example.org" }, {}],
      [{ AGENTRUN_BOX_ALLOW: "none" }, { boxAllow: DEFAULT_BOX_ALLOW }],
    ]) {
      for (const egress of [undefined, "open"]) {
        assert.throws(() => computerSpecOf(env)(entry, kind, { ...launch, networks: entry.network, egress }),
          { code: "computer_unavailable", message: /AGENTRUN_BOX_ALLOW/ }, id);
      }
    }
  }
});

test("a vendor that prepares its image (Agent37, Modal, E2B) names none in the spec, and the owner's Docker image and Docker's recipe are Docker's alone", () => {
  const owned = computerSpecOf({ AGENTRUN_DOCKER_IMAGE: "owner/box:1" });
  for (const spec of [owned, computerSpecOf({})]) {
    for (const id of ["agent37", "e2b"]) {
      for (const kind of ["sandbox", "desktop"]) assert.equal("image" in spec(entryOf(id), kind, {}), false, `${id} ${kind}: its prepareImage() answers it`);
    }
    assert.equal("image" in spec(entryOf("modal"), "sandbox", {}), false, "modal sandbox: its prepareImage() answers it");
  }
  assert.deepEqual([owned(entryOf("docker"), "sandbox", {}).image, owned(entryOf("docker"), "desktop", {}).image], ["owner/box:1", "owner/box:1"]);
  assert.equal(computerSpecOf({})(entryOf("docker"), "sandbox", {}).image, DEFAULT_DOCKER_IMAGE);
  assert.throws(() => computerSpecOf({})(entryOf("docker"), "desktop", {}), /A Docker desktop needs an image with an X server; set one for desktops\./);
});

test("the spec starts from the image the setting's configuration names, else the kind's default; one named skips a kind with no default", () => {
  const spec = computerSpecOf({});
  assert.equal(spec(entryOf("orgo"), "desktop", {}, "windows").image, "windows");
  assert.equal(spec(entryOf("orgo"), "desktop", {}).image, entryOf("orgo").defaultImage.desktop);
  const bare = { ...entryOf("orgo"), defaultImage: undefined };
  assert.throws(() => spec(bare, "desktop", {}), /has no image for a desktop computer here/);
  assert.equal(spec(bare, "desktop", {}, "windows").image, "windows");
});

test("a cloud phone is refused in words at the claim where the run's box_allow is none, or it names none and the server's AGENTRUN_BOX_ALLOW is none", async () => {
  const provider = await providerFor("phone-harness", { apiKey: "fake-test-key" });
  const { network: networks, maxLifetimeMs } = provider.capabilities();
  assert.throws(() => computerSpecOf({})(entryOf("phone-harness"), "phone", { boxAllow: "none", networks, maxLifetimeMs }), { code: "computer_unavailable", message: NO_NETWORK_PHONE });
  assert.throws(() => computerSpecOf({ AGENTRUN_BOX_ALLOW: "none" })(entryOf("phone-harness"), "phone", { networks, maxLifetimeMs }), { code: "computer_unavailable", message: NO_NETWORK_PHONE });
  // Through the claim: refused before anything is made, the run failing computer_unavailable in those words.
  const root = scratch();
  const sealKey = randomBytes(32);
  const store = await savedKeysStore(sealKey);
  const record = { created: [], released: [], loaded: [] };
  const load = async (id) => (record.loaded.push(id), { ...fakeSandbox(root, record, { network: ["open"], maxLifetimeMs }), check: () => [] });
  const { computerForClaim, computerDeps } = computerDepsFrom({ env: { PHONE_HARNESS_API_KEY: "fake-test-key" }, store, sealKey, kinds: KINDS, load });
  await assert.rejects(
    computerForClaim({ runId: "run-1", epoch: 3, computer: { kind: "phone", provider: "phone-harness" }, boxAllow: "none" }, store, { ...computerDeps, mode: 1, workspace: localWorkspace(root), sealKey }),
    { code: "computer_unavailable", message: `computer_unavailable: Phone harness could not start a phone computer: ${NO_NETWORK_PHONE}` },
  );
  assert.deepEqual(record.created, [], "nothing is made");
});

// A desktop's browser is a browser: under the default list (a sandbox's package-install list, no browsing policy) a
// desktop whose provider makes "open" is open, public internet only through its egress proxy; the operator's or the
// launch's list is its allowlist; none is none; a sandbox keeps the list. Orgo, which makes none alone, stays none.
test("a desktop under the default list is open, under the operator's list that list, under none none; a sandbox keeps the default list", () => {
  const image = "example.org/desktop@sha256:" + "a".repeat(64);
  const desktops = PROVIDERS.filter((one) => one.kinds.includes("desktop") && one.network?.includes("open"));
  assert.deepEqual(desktops.map((one) => one.id).filter((id) => ["docker", "agent37", "e2b"].includes(id)).sort(), ["agent37", "docker", "e2b"], "Docker's, Agent37's and E2B's desktops make open");
  for (const entry of desktops) {
    // Daytona's desktop starts from the operator's snapshot of box/Dockerfile, as its dial needs.
    const spec = (env, run) => computerSpecOf({ AGENTRUN_DOCKER_IMAGE: image, AGENTRUN_DAYTONA_SNAPSHOT: "agentrun-box-0123456789ab", ...env })(entry, "desktop", { networks: entry.network, maxLifetimeMs: 3_600_000, ...run });
    assert.equal(spec({}, { boxAllow: [...DEFAULT_BOX_ALLOW] }).network, "open", `${entry.id}: the launch's default list`);
    assert.equal(spec({}, {}).network, "open", `${entry.id}: no box_allow, this server's default list`);
    assert.deepEqual(spec({}, { boxAllow: ["example.com"], boxAllowSet: true }).network, { allow: ["example.com"] }, `${entry.id}: the launch's operator list`);
    assert.deepEqual(spec({ AGENTRUN_BOX_ALLOW: "example.com" }, {}).network, { allow: ["example.com"] }, `${entry.id}: this server's operator list`);
    assert.equal(spec({}, { boxAllow: "none", boxAllowSet: true }).network, "none", `${entry.id}: the launch's none`);
    assert.equal(spec({ AGENTRUN_BOX_ALLOW: "none" }, {}).network, "none", `${entry.id}: this server's none`);
  }
  const docker = entryOf("docker");
  const sandbox = (run) => computerSpecOf({})(docker, "sandbox", { networks: docker.network, ...run }).network;
  assert.deepEqual(sandbox({ boxAllow: [...DEFAULT_BOX_ALLOW] }), { allow: [...DEFAULT_BOX_ALLOW] }, "a sandbox under the default list: the list");
  assert.equal(sandbox({}), "none", "a sandbox with no box_allow: none, as before");
  const orgo = entryOf("orgo");
  assert.equal(computerSpecOf({})(orgo, "desktop", { boxAllow: [...DEFAULT_BOX_ALLOW], networks: orgo.network, maxLifetimeMs: 3_600_000 }).network, "none", "Orgo makes none alone: none");
});

// Local Chrome makes "open" and "allow" behind its own egress proxy: an operator's list holds it to those hosts, the
// default list (a sandbox's package-install list, no browsing policy) leaves it open, and none refuses it.
test("Local Chrome at the claim: an operator's list is its allowlist, the default list leaves it open, none refuses it", async () => {
  const local = entryOf("local-chrome");
  assert.deepEqual(local.network, ["open", "allow"], "its descriptor declares the network forms its provider makes");
  const asked = { networks: local.network, maxLifetimeMs: 60_000 };
  const words = NO_NETWORK_PHONE.replace("Phone harness phone", "Local Chrome browser");
  // None, stamped on the launch or this server's now: refused before anything is made.
  assert.throws(() => computerSpecOf({})(local, "browser", { ...asked, boxAllow: "none", boxAllowSet: true }), { code: "computer_unavailable", message: words });
  assert.throws(() => computerSpecOf({ AGENTRUN_BOX_ALLOW: "none" })(local, "browser", asked), { code: "computer_unavailable", message: words });
  // The launch's list: the operator's is the allowlist; the default (no marker) is open, whatever hosts it names.
  assert.deepEqual(computerSpecOf({})(local, "browser", { ...asked, boxAllow: ["api.example.com"], boxAllowSet: true }).network, { allow: ["api.example.com"] });
  assert.equal(computerSpecOf({})(local, "browser", { ...asked, boxAllow: [...DEFAULT_BOX_ALLOW] }).network, "open");
  assert.equal(computerSpecOf({})(local, "browser", { ...asked, boxAllow: ["api.example.com"] }).network, "open", "a list without the operator's marker is the default's");
  // A launch that names no box_allow: this server's setting now, set or not.
  assert.deepEqual(computerSpecOf({ AGENTRUN_BOX_ALLOW: "api.example.com,*.example.org" })(local, "browser", asked).network, { allow: ["api.example.com", "*.example.org"] });
  assert.equal(computerSpecOf({})(local, "browser", asked).network, "open");
  // The provider takes each spec it is given.
  const provider = new LocalBrowserProvider({ executablePath: "/bin/true", root: scratch() });
  for (const network of ["open", { allow: ["api.example.com"] }]) assert.deepEqual(provider.check({ ...computerSpecOf({})(local, "browser", asked), network }).filter((one) => one.field === "network"), []);
});

// The computer's spec by kind (computerSpecOf): box_allow is the computer's egress list, so a sandbox with none (or
// "none") has no network; a browser, a desktop or a phone whose launch names none reaches what this server allows now
// (AGENTRUN_BOX_ALLOW, the default list when unset); an explicit list applies to any kind. These specs carry no
// provider networks (run.networks): a desktop whose provider makes "open" is "open" under the default list, in the
// desktop-rule test above. Each provider's image for a
// kind is its registry entry's (the computer package's PROVIDERS[].defaultImage); Docker's sandbox is the package's
// recipe, and a Docker desktop has none, so with no image the owner named it is refused in words, never made from the
// sandbox recipe, which has no X server. Any other kind with no default image is refused, naming the provider.
const entryOf = (id) => PROVIDERS.find((one) => one.id === id);
const DOCKER_DESKTOP_WORDS = "A Docker desktop needs an image with an X server; set one for desktops.";

test("box_allow is the computer's egress list: a sandbox with none has no network, any other kind with none reaches the server's own list when its provider's networks are not known, and an explicit list applies to a Docker desktop", () => {
  const named = "example.org/desktop@sha256:" + "a".repeat(64);
  const spec = computerSpecOf({ AGENTRUN_DOCKER_IMAGE: named });
  assert.equal(spec(entryOf("docker"), "sandbox", {}).network, "none", "a sandbox with no box_allow");
  assert.equal(spec(entryOf("docker"), "sandbox", {}).image, named, "Docker's image: the one the owner named");
  assert.equal(computerSpecOf({})(entryOf("docker"), "sandbox", {}).image, DEFAULT_DOCKER_IMAGE, "else the package's recipe");
  assert.equal(spec(entryOf("docker"), "sandbox", {}).lifetimeMs, 24 * 60 * 60_000, "the leak bound: a day");
  assert.deepEqual(spec(entryOf("docker"), "sandbox", { boxAllow: ["api.example.com"] }).network, { allow: ["api.example.com"] }, "a sandbox's allow-list");
  assert.equal(spec(entryOf("docker"), "sandbox", { boxAllow: "none" }).network, "none");
  // A launch that names no box_allow (a row from before every launch carried one): this server's own setting now, the
  // default list when AGENTRUN_BOX_ALLOW is unset, the operator's list or none when set. With its provider's networks
  // given, a Docker desktop under the default list is "open" (the desktop-rule test above).
  assert.deepEqual(spec(entryOf("docker"), "desktop", {}).network, { allow: [...DEFAULT_BOX_ALLOW] }, "a Docker desktop with no box_allow and no provider networks: the server's default list");
  assert.equal(spec(entryOf("docker"), "desktop", { networks: ["none", "open", "allow"] }).network, "open", "with Docker's networks: open, through its egress proxy");
  // A Docker desktop needs an image the owner named (the recipe has no X server): the same named image here.
  assert.deepEqual(computerSpecOf({ AGENTRUN_DOCKER_IMAGE: named, AGENTRUN_BOX_ALLOW: "pypi.org" })(entryOf("docker"), "desktop", {}).network, { allow: ["pypi.org"] }, "the operator's list");
  assert.equal(computerSpecOf({ AGENTRUN_DOCKER_IMAGE: named, AGENTRUN_BOX_ALLOW: "none" })(entryOf("docker"), "desktop", {}).network, "none", "the operator's none");
  assert.equal(computerSpecOf({ AGENTRUN_BOX_ALLOW: "none" })(entryOf("docker"), "sandbox", {}).network, "none");
  assert.deepEqual(spec(entryOf("docker"), "desktop", { boxAllow: ["example.com"] }).network, { allow: ["example.com"] }, "an explicit list applies to a Docker desktop");
  assert.equal(spec(entryOf("e2b"), "desktop", { boxAllow: "none" }).network, "none", "an explicit none applies to any kind");
});

test("each provider's default image comes from the computer package's registry (PROVIDERS[].defaultImage); a Docker desktop with no image the owner named is refused in words", async () => {
  const spec = computerSpecOf({});
  // A value only the registry entry has: the spec reads the entry it is given, no table of serve's own.
  assert.equal(spec({ ...entryOf("daytona"), defaultImage: { sandbox: "registry-only/snapshot-7f3a" } }, "sandbox", {}).image, "registry-only/snapshot-7f3a");
  // Every default the package's registry declares is the image of that provider's computer of that kind.
  const declared = PROVIDERS.flatMap((entry) => Object.entries(entry.defaultImage ?? {}).map(([kind, image]) => [entry.id, kind, image]));
  assert.ok(declared.length >= 6, `the registry declares the vendors' defaults: ${JSON.stringify(declared)}`);
  for (const [id, kind, image] of declared) assert.equal(spec(entryOf(id), kind, {}).image, image, `${id} ${kind}`);
  assert.equal(spec(entryOf("daytona"), "sandbox", {}).image, DAYTONA_DEFAULT_SNAPSHOT);
  assert.equal(entryOf("docker").defaultImage?.desktop, undefined, "the sandbox recipe has no X server: no desktop image of Docker's own");
  assert.throws(() => spec(entryOf("docker"), "desktop", {}), { message: DOCKER_DESKTOP_WORDS });
  // Any other kind with no default image: refused, naming the provider.
  assert.throws(() => spec({ ...entryOf("e2b"), prepareImage: undefined, defaultImage: { desktop: "desktop" } }, "sandbox", {}), { code: "computer_unavailable", message: /^E2B has no image for a sandbox computer here/ });
  assert.equal(computerSpecOf({ AGENTRUN_DOCKER_IMAGE: "example.org/x@sha256:" + "b".repeat(64) })(entryOf("docker"), "desktop", {}).image, "example.org/x@sha256:" + "b".repeat(64), "the image the owner named");
  // Through the claim: refused before anything is made, computer_unavailable in those words (on a machine whose Docker
  // answers: computerDepsFrom above).
  const root = scratch();
  const sealKey = randomBytes(32);
  const store = await savedKeysStore(sealKey);
  const record = { created: [], released: [], loaded: [] };
  const { computerForClaim, computerDeps } = computerDepsFrom({ env: {}, store, sealKey, kinds: KINDS, load: async (id, options) => (record.loaded.push(id), fakeDesktop(root, record)) });
  await assert.rejects(
    computerForClaim({ runId: "run-1", epoch: 3, computer: { kind: "desktop", provider: "docker" } }, store, { ...computerDeps, mode: 1, workspace: localWorkspace(root), sealKey }),
    (error) => error.code === "computer_unavailable" && error.message.includes(DOCKER_DESKTOP_WORDS),
  );
  assert.deepEqual(record.created, [], "nothing was made");
});

test("the composer builds every provider through the one provider builder, and gives the claim the mount check", async () => {
  const store = memoryStore();
  const { computerDeps } = computerDepsFrom({ env: {}, store, sealKey: undefined, kinds: KINDS, load: async () => { throw new Error("not built here"); } });
  assert.equal(computerDeps.kinds, KINDS);
  assert.deepEqual(Object.keys(computerDeps.providers), PROVIDERS.map(({ id }) => id), "one builder per registry provider");
  for (const { id } of PROVIDERS) assert.equal(typeof computerDeps.providers[id], "function", `${id} is built by the provider builder`);
  assert.equal(typeof computerDeps.check?.readBackOf, "function", "the mount check the claim's attach runs");
  assert.equal(typeof computerDeps.spec, "function");
});

test("the local browser's provider is built with the server's Chrome lookup (CHROME_PATH, PI_BROWSER_CHROME, PATH) and what Chrome reads (HOME, the display, the locale), and no other variable", async () => {
  const built = [];
  const reads = { PATH: "/opt/bin:/usr/bin", HOME: "/home/agentrun", DISPLAY: ":99", LANG: "C.UTF-8" };
  const env = { CHROME_PATH: "/opt/chrome/chrome", PI_BROWSER_CHROME: "/opt/pi/chrome", ...reads, ANTHROPIC_API_KEY: mark("model-key"), AGENTRUN_UNLISTED_SETTING: "plain" };
  const { computerDeps, factories } = computerDepsFrom({ env, store: memoryStore(), sealKey: undefined, kinds: KINDS, load: async (id, options) => (built.push([id, options]), {}) });
  await computerDeps.providers["local-chrome"]({}, { ledger: {} });
  await factories["local-chrome"]({});
  assert.deepEqual(built.map(([id]) => id), ["local-chrome", "local-chrome"], "the claim's and Settings → Computers' alike");
  for (const [, options] of built) assert.deepEqual(options.env, { CHROME_PATH: "/opt/chrome/chrome", PI_BROWSER_CHROME: "/opt/pi/chrome", ...reads }, "the local browser is built with what Chrome reads of the server's environment");
});

test("the Docker provider is built with what the docker CLI reads of the server's environment (where the daemon and its config are, PATH, HOME, a proxy), and no key or other variable", async () => {
  const built = [];
  const reads = { PATH: "/opt/bin:/usr/bin", HOME: "/home/agentrun", DOCKER_HOST: "unix:///run/docker.sock", DOCKER_CONFIG: "/etc/agentrun/docker", HTTPS_PROXY: "http://proxy.example.com:3128" };
  const env = { ...reads, ANTHROPIC_API_KEY: mark("model-key"), AWS_SECRET_ACCESS_KEY: mark("aws-key"), AGENTRUN_UNLISTED_SETTING: "plain" };
  const { computerDeps, factories } = computerDepsFrom({ env, store: memoryStore(), sealKey: undefined, kinds: KINDS, load: async (id, options) => (built.push([id, options]), {}) });
  await computerDeps.providers.docker({}, { ledger: {} });
  await factories.docker({});
  assert.deepEqual(built.map(([id]) => id), ["docker", "docker"], "the claim's and Settings → Computers' alike");
  for (const [, options] of built) assert.deepEqual(options.env, reads, "the Docker provider is built with what docker reads of the server's environment");
});

test("the phone's provider is built with the server's PHONE_HARNESS_APKS, the APKs every phone installs, and what its adb reads, and no other variable", async () => {
  const built = [];
  const apks = `/srv/apks/wikipedia.apk@sha256:${"a".repeat(64)}`;
  const env = { PHONE_HARNESS_APKS: apks, PATH: "/opt/bin:/usr/bin", ANDROID_HOME: "/opt/android-sdk", ADB_SERVER_SOCKET: "tcp:adb.invalid:5037", PHONE_HARNESS_API_KEY: mark("phone-key"), AGENTRUN_UNLISTED_SETTING: "plain" };
  const { computerDeps, factories } = computerDepsFrom({ env, store: memoryStore(), sealKey: undefined, kinds: KINDS, load: async (id, options) => (built.push([id, options]), {}) });
  await computerDeps.providers["phone-harness"]({}, { ledger: {} });
  await factories["phone-harness"]({});
  assert.deepEqual(built.map(([id]) => id), ["phone-harness", "phone-harness"], "the claim's and Settings → Computers' alike");
  for (const [, options] of built) assert.deepEqual(options.env, { PHONE_HARNESS_APKS: apks, PATH: "/opt/bin:/usr/bin", ANDROID_HOME: "/opt/android-sdk" });
});

test("every remote provider is built with the server's dial, the one the server holds, and a local one with none; a runner of its own process gives none", async () => {
  const dial = { url: "https://agentrun.example.com", tokens: { mint: async () => `art_${"0".repeat(64)}`, revoke: async () => undefined }, hub: {} };
  const built = new Map();
  const { factories } = computerDepsFrom({ env: {}, store: memoryStore(), sealKey: undefined, dial, load: async (id, options) => (built.set(id, options), {}) });
  for (const { id } of PROVIDERS) await factories[id]({});
  for (const { id, local } of PROVIDERS) assert.equal(built.get(id).dial, local ? undefined : dial, `${id}${local ? ", local," : ""} is built with ${local ? "no" : "the server's"} dial`);
  assert.ok(PROVIDERS.some(({ local }) => local) && PROVIDERS.some(({ local }) => !local), "both kinds are in the registry");

  const alone = new Map();
  const own = computerDepsFrom({ env: {}, store: memoryStore(), sealKey: undefined, load: async (id, options) => (alone.set(id, options), {}) });
  for (const { id } of PROVIDERS) await own.factories[id]({});
  for (const { id } of PROVIDERS) assert.equal(alone.get(id).dial, undefined, `${id} on a runner of its own process`);
});

// AGENTRUN_DOCKER_HOST_ADDRESSES: the Docker host's own addresses, for a Docker provider that isn't on that host (the
// server in a container). The provider's egress proxy refuses them as the host's; without them it refuses any
// allow-list there. Each entry is an IP address or the setting is refused in words; nothing is ever made up.
test("AGENTRUN_DOCKER_HOST_ADDRESSES is a comma list of IP addresses, each once; unset or empty is none; an entry that is no IP address is refused, named", () => {
  assert.equal(dockerHostAddressesOf({}), undefined);
  assert.equal(dockerHostAddressesOf({ AGENTRUN_DOCKER_HOST_ADDRESSES: "  " }), undefined);
  assert.equal(dockerHostAddressesOf({ AGENTRUN_DOCKER_HOST_ADDRESSES: " , ," }), undefined);
  assert.deepEqual(dockerHostAddressesOf({ AGENTRUN_DOCKER_HOST_ADDRESSES: "172.17.0.1, 192.0.2.10,fd00::1,172.17.0.1" }), ["172.17.0.1", "192.0.2.10", "fd00::1"]);
  for (const bad of ["host.docker.internal", "172.17.0.0/16", "192.0.2.10:2375", "300.1.1.1"]) {
    assert.throws(() => dockerHostAddressesOf({ AGENTRUN_DOCKER_HOST_ADDRESSES: `172.17.0.1,${bad}` }), { message: `AGENTRUN_DOCKER_HOST_ADDRESSES is a comma list of the Docker host's own IP addresses (such as 172.17.0.1): ${JSON.stringify(bad)} is not an IP address` });
  }
});

test("the claim's Docker provider gets the Docker host's addresses as its egress.hostAddresses when the setting names them, and none otherwise", async () => {
  const named = await placeClaim({ mode: "sandbox", box: "docker" }, [...DEFAULT_BOX_ALLOW], {}, { ...ENV, AGENTRUN_DOCKER_HOST_ADDRESSES: "172.17.0.1,fd00::1" });
  const [[id, options]] = named.record.loaded;
  assert.equal(id, "docker");
  assert.deepEqual(options.egress, { hostAddresses: ["172.17.0.1", "fd00::1"] });
  await named.answer.release();
  const unset = await placeClaim({ mode: "sandbox", box: "docker" }, [...DEFAULT_BOX_ALLOW]);
  assert.equal(unset.record.loaded[0][1].egress, undefined, "no addresses are made up");
  await unset.answer.release();
  // The computer package's own Docker provider takes the option as given (its egress options' check), built with no call
  // to Docker.
  const provider = await providerFor("docker", { daemonPath: join(scratch(), "computerd"), user: "1000:1000", egress: options.egress, image: { image: DEFAULT_DOCKER_IMAGE } });
  assert.equal(typeof provider.create, "function");
});

// AGENTRUN_BOX_MAX_TUNNELS: how many connections a Docker computer's egress proxy holds open at once. A whole number
// from 1 to 256 (the proxy's descriptor limit holds two per connection); anything else is refused in words at the start,
// never clamped.
test("AGENTRUN_BOX_MAX_TUNNELS is a whole number from 1 to 256; unset or empty is the proxy's default; anything else is refused, named", () => {
  assert.equal(boxMaxTunnelsOf({}), undefined);
  assert.equal(boxMaxTunnelsOf({ AGENTRUN_BOX_MAX_TUNNELS: "  " }), undefined);
  assert.equal(boxMaxTunnelsOf({ AGENTRUN_BOX_MAX_TUNNELS: "1" }), 1);
  assert.equal(boxMaxTunnelsOf({ AGENTRUN_BOX_MAX_TUNNELS: " 128 " }), 128);
  assert.equal(boxMaxTunnelsOf({ AGENTRUN_BOX_MAX_TUNNELS: "256" }), 256);
  for (const bad of ["0", "257", "1000", "064", "12.5", "-1", "abc", "1e2"]) {
    assert.throws(() => boxMaxTunnelsOf({ AGENTRUN_BOX_MAX_TUNNELS: bad }), { message: `AGENTRUN_BOX_MAX_TUNNELS ${JSON.stringify(bad)} is not a whole number from 1 to 256: it caps the connections a Docker computer's egress proxy holds open at once (unset, 64)` }, bad);
  }
});

test("a server whose AGENTRUN_BOX_MAX_TUNNELS is out of range doesn't start, in words naming the setting", async (t) => {
  withEnv(t, { AGENTRUN_BOX_MAX_TUNNELS: "300" }, ["AGENTRUN_BOX_MAX_TUNNELS"]);
  const data = join(scratch(), "agents");
  // A server that starts anyway is closed, so the test fails instead of holding the process open.
  const started = startServe({ data, port: 0, faux: new URL("./fixtures/faux-probe.mjs", import.meta.url).pathname });
  await assert.rejects(started.then(async (serve) => (await serve.close(), serve)), { message: /^AGENTRUN_BOX_MAX_TUNNELS "300" is not a whole number from 1 to 256/ });
});

test("the claim's Docker provider gets the egress proxy's cap as its egress.maxTunnels when the setting names one, beside the host's addresses, and none otherwise", async () => {
  const capped = await placeClaim({ mode: "sandbox", box: "docker" }, [...DEFAULT_BOX_ALLOW], {}, { ...ENV, AGENTRUN_BOX_MAX_TUNNELS: "128" });
  const [[id, options]] = capped.record.loaded;
  assert.equal(id, "docker");
  assert.deepEqual(options.egress, { maxTunnels: 128 });
  await capped.answer.release();
  const both = await placeClaim({ mode: "sandbox", box: "docker" }, [...DEFAULT_BOX_ALLOW], {}, { ...ENV, AGENTRUN_BOX_MAX_TUNNELS: "32", AGENTRUN_DOCKER_HOST_ADDRESSES: "172.17.0.1" });
  assert.deepEqual(both.record.loaded[0][1].egress, { hostAddresses: ["172.17.0.1"], maxTunnels: 32 });
  await both.answer.release();
  const unset = await placeClaim({ mode: "sandbox", box: "docker" }, [...DEFAULT_BOX_ALLOW]);
  assert.equal(unset.record.loaded[0][1].egress, undefined, "no cap is made up");
  await unset.answer.release();
  // The computer package's own Docker provider takes the cap as given (its egress options' check), built with no call to Docker.
  const provider = await providerFor("docker", { daemonPath: join(scratch(), "computerd"), user: "1000:1000", egress: options.egress, image: { image: DEFAULT_DOCKER_IMAGE } });
  assert.equal(typeof provider.create, "function");
});

// A server in a container of its Docker's, its data on a named volume (compose.yaml): the Docker provider mounts the run's
// folder and its daemon copy as that volume's subpaths, so the daemon copy goes under the volume's mount, never the
// server's home. On a host, or where no such volume was found, nothing is given.
test("on a named data volume, the Docker provider gets the volume, where it is mounted, and a daemon copy under it; on a host or with no volume, none", () => {
  const compose = dockerVolumeOf({ paths: { at: "/data", volume: "agentrun_agentrun-data" } });
  assert.deepEqual(compose, { volume: { name: "agentrun_agentrun-data", root: "/data" }, daemonCache: "/data/.agentrun/computerd" });
  assert.ok(compose.daemonCache.startsWith(`${compose.volume.root}/`), "the daemon copy is under the volume's mount");
  assert.equal(dockerVolumeOf({ here: true }), undefined);
  assert.equal(dockerVolumeOf({ reason: "no named volume" }), undefined);
});

test("the claim's Docker provider is built with the named data volume where this process's Docker has the data, read once", async () => {
  let read = 0;
  const dockerPaths = async () => (read++, { paths: { at: "/data", volume: "agentrun_agentrun-data" } });
  const root = scratch();
  const sealKey = randomBytes(32);
  const store = await savedKeysStore(sealKey);
  const record = { created: [], released: [], loaded: [] };
  const load = async (id, options) => (record.loaded.push([id, options]), fakeSandbox(root, record));
  const { computerForClaim, computerDeps } = computerDepsFrom({ env: ENV, store, sealKey, kinds: KINDS, load, dockerPaths });
  for (const epoch of [3, 4]) {
    const answer = await computerForClaim({ runId: "run-1", epoch, computer: { kind: "sandbox", provider: "docker" } }, store, { ...computerDeps, mode: 1, workspace: localWorkspace(root), sealKey });
    await answer.release();
  }
  assert.deepEqual(record.loaded.map(([id, options]) => [id, options.volume, options.daemonCache]), [
    ["docker", { name: "agentrun_agentrun-data", root: "/data" }, "/data/.agentrun/computerd"],
    ["docker", { name: "agentrun_agentrun-data", root: "/data" }, "/data/.agentrun/computerd"],
  ]);
  assert.equal(read, 1, "where the Docker has the data is read once");
  // On a host: no volume and no daemon copy's place is given; the provider keeps its own.
  const host = computerDepsFrom({ env: ENV, store, sealKey, kinds: KINDS, load, dockerPaths: async () => ({ here: true }) });
  const answer = await host.computerForClaim({ runId: "run-2", epoch: 1, computer: { kind: "sandbox", provider: "docker" } }, store, { ...host.computerDeps, mode: 1, workspace: localWorkspace(root), sealKey });
  await answer.release();
  assert.deepEqual([record.loaded[2][1].volume, record.loaded[2][1].daemonCache], [undefined, undefined]);
});

// On a named data volume the Docker provider isn't on the Docker host, so its egress proxy needs the host's own
// addresses: the union of the read through the socket and AGENTRUN_DOCKER_HOST_ADDRESSES. A failed read leaves the
// operator's; with neither, none is given (the provider refuses an allow-list there, and the server's start says so).
// On a host no read is made: the provider reads its own interfaces.
test("on a named data volume the Docker provider's host addresses are the read's and the operator's, unioned; a failed read leaves the operator's; on a host nothing is read", async () => {
  const compose = async () => ({ paths: { at: "/data", volume: "agentrun_agentrun-data" } });
  // `runAllow`: the claim's own launch's box_allow (the server's default list unless given); `envAllow`: this process's
  // AGENTRUN_BOX_ALLOW now, which may differ after a restart.
  const claimWith = async ({ dockerPaths, read, named, envAllow, runAllow = [...DEFAULT_BOX_ALLOW], unstamped = false }) => {
    const root = scratch();
    const sealKey = randomBytes(32);
    const store = await savedKeysStore(sealKey);
    const record = { created: [], released: [], loaded: [] };
    let reads = 0;
    const load = async (id, options) => (record.loaded.push([id, options]), fakeSandbox(root, record));
    const env = { ...ENV, ...(named ? { AGENTRUN_DOCKER_HOST_ADDRESSES: named } : {}), ...(envAllow ? { AGENTRUN_BOX_ALLOW: envAllow } : {}) };
    const { computerForClaim, computerDeps } = computerDepsFrom({ env, store, sealKey, kinds: KINDS, load, dockerPaths, hostAddresses: async () => (reads++, read) });
    const launch = { runId: "run-1", epoch: 1, computer: { kind: "sandbox", provider: "docker" }, ...(unstamped ? {} : { boxAllow: runAllow }) };
    const answer = await computerForClaim(launch, store, { ...computerDeps, mode: 1, workspace: localWorkspace(root), sealKey });
    await answer.release();
    return { egress: record.loaded[0][1].egress, reads };
  };
  assert.deepEqual(await claimWith({ dockerPaths: compose, read: { addresses: ["203.0.113.7", "172.17.0.1"] }, named: "198.51.100.9,203.0.113.7" }), { egress: { hostAddresses: ["203.0.113.7", "172.17.0.1", "198.51.100.9"] }, reads: 1 });
  assert.deepEqual(await claimWith({ dockerPaths: compose, read: { why: "it failed" }, named: "198.51.100.9" }), { egress: { hostAddresses: ["198.51.100.9"] }, reads: 1 });
  assert.deepEqual(await claimWith({ dockerPaths: compose, read: { why: "it failed" } }), { egress: undefined, reads: 1 }, "none made up");
  assert.deepEqual(await claimWith({ dockerPaths: async () => ({ here: true }), read: { addresses: ["203.0.113.7"] } }), { egress: undefined, reads: 0 }, "no read on a host");
  // The read follows the claim's own box_allow, not this process's setting now: a run launched under a list, claimed
  // after a restart under none, still gets the host's addresses for its list; a run launched under none reads nothing,
  // whatever the setting is now, and is given the operator's alone.
  assert.deepEqual(await claimWith({ dockerPaths: compose, read: { addresses: ["203.0.113.7"] }, envAllow: "none" }), { egress: { hostAddresses: ["203.0.113.7"] }, reads: 1 }, "a run's list under a process's none");
  assert.deepEqual(await claimWith({ dockerPaths: compose, read: { addresses: ["203.0.113.7"] }, runAllow: "none" }), { egress: undefined, reads: 0 }, "a run's none under a process's list");
  assert.deepEqual(await claimWith({ dockerPaths: compose, read: { addresses: ["203.0.113.7"] }, named: "198.51.100.9", runAllow: "none" }), { egress: { hostAddresses: ["198.51.100.9"] }, reads: 0 });
  // A launch row from before every launch was stamped names no box_allow: its computer gets this server's setting now,
  // so the provider's options read the host's addresses under a list, and nothing under none.
  assert.deepEqual(await claimWith({ dockerPaths: compose, read: { addresses: ["203.0.113.7"] }, unstamped: true }), { egress: { hostAddresses: ["203.0.113.7"] }, reads: 1 }, "an unstamped launch under the server's list");
  assert.deepEqual(await claimWith({ dockerPaths: compose, read: { addresses: ["203.0.113.7"] }, envAllow: "none", unstamped: true }), { egress: undefined, reads: 0 }, "an unstamped launch under the server's none");
});

// The whole of compose's path through the computer package's own Docker provider, over its fake docker (no daemon): a
// server in a container (its host root shows /.dockerenv), its data on a named volume. With the Docker host's addresses
// found, the run's first tool call makes the claim's default allow-list's Docker computer: the run's folder, the daemon's directory and the
// egress proxy's code all mount as the volume's subpaths, nothing is bound from this process's paths, and the proxy
// refuses the host's addresses. With none found, the provider refuses the allow-list in its words, and nothing is made.
test("on compose, the default allow-list's Docker computer is made with every mount the data volume's subpath and the proxy refusing the host's addresses; with none found, it is refused", async () => {
  const VOLUME = "agentrun_agentrun-data";
  const { fakeDocker, valuesOf } = await import("../../computer/test/fake-docker.mjs");
  for (const found of [true, false]) {
    const root = ownedDirectory();
    const work = join(root, "work");
    mkdirSync(work, { mode: 0o700 });
    const hostRoot = join(root, "host-root");
    mkdirSync(hostRoot);
    writeFileSync(join(hostRoot, ".dockerenv"), "");
    let calls = () => [];
    const load = async (id, options) => {
      assert.equal(id, "docker");
      const made = fakeDocker({ daemonCache: options.daemonCache, volume: options.volume, volumeRoots: { [VOLUME]: root }, egressOptions: { ...(options.egress ?? {}), hostRoot } });
      calls = made.calls;
      // The computer's image is the one the owner named (AGENTRUN_DOCKER_IMAGE), on the fake's host: its readiness (the
      // provider's prepareImage(), a pull) is not this test's, so it answers the name, as a pull that found it does.
      const prepareImage = async () => ({ ok: true, value: "debian:bookworm-slim" });
      return new Proxy(made.provider, { get: (target, key) => (key === "prepareImage" ? prepareImage : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
    };
    const sealKey = randomBytes(32);
    const store = await savedKeysStore(sealKey);
    const { computerForClaim, computerDeps } = computerDepsFrom({
      env: { ...ENV, AGENTRUN_DOCKER_IMAGE: "debian:bookworm-slim" }, store, sealKey, kinds: KINDS, load,
      dockerPaths: async () => ({ paths: { at: root, volume: VOLUME } }),
      hostAddresses: async () => (found ? { addresses: ["203.0.113.7"] } : { why: "the read through Docker's socket failed (exit 125: no image)" }),
    });
    const claimed = await computerForClaim({ runId: "run-1", epoch: 1, computer: { kind: "sandbox", provider: "docker" }, boxAllow: [...DEFAULT_BOX_ALLOW] }, store, { ...computerDeps, mode: 1, workspace: localWorkspace(work), sealKey });
    assert.deepEqual(calls().filter((args) => args[0] === "run"), [], "the claim ran nothing: the run's first tool call makes the sandbox");
    const claim = firstCall(claimed).then(() => claimed);
    if (!found) {
      // The provider's refusal (code refused) reaches the run in serve's sentence; its words, which name the fix, go to
      // the runner log, and Settings → Computers says the fix before any run (place-offers.ts).
      await assert.rejects(claim, { code: "computer_unavailable", message: "computer_unavailable: Docker could not start a sandbox computer: Docker refused the sandbox, or no longer has it. Try again, and a new one starts." });
      assert.deepEqual(calls().filter((args) => args[0] === "run"), [], "nothing is made");
      continue;
    }
    const answer = await claim;
    assert.equal(answer.computer?.kind, "sandbox");
    const runs = calls().filter((args) => args[0] === "run");
    const mounts = runs.flatMap((args) => valuesOf(args, "--mount"));
    assert.ok(mounts.length >= 4, JSON.stringify(mounts));
    assert.deepEqual(mounts.filter((mount) => !mount.startsWith("type=volume,")), [], "no bind of this process's paths");
    const computer = runs.find((args) => args[args.indexOf("--entrypoint") + 1] === "/opt/agentrun/computerd");
    assert.ok(valuesOf(computer, "--mount").includes(`type=volume,src=${VOLUME},dst=/workspace,volume-subpath=work,volume-nocopy`), JSON.stringify(valuesOf(computer, "--mount")));
    const proxy = runs.find((args) => args[args.indexOf("--entrypoint") + 1] === "node");
    assert.ok(valuesOf(proxy, "--local")[0]?.split(",").includes("203.0.113.7"), `the proxy refuses the host's address: ${JSON.stringify(valuesOf(proxy, "--local"))}`);
    assert.equal(valuesOf(proxy, "--allow")[0], DEFAULT_BOX_ALLOW.join(","));
    await answer.release();
  }
});

// AGENTRUN_BOX_CPUS, AGENTRUN_BOX_MEMORY and AGENTRUN_BOX_PIDS size a Docker computer, a sandbox or a desktop, and no other:
// at the claim they are on its spec as the Docker provider takes them (cpus, memoryMb, pids, which it runs the container
// with as --cpu-quota, --memory and --pids-limit); unset, none is, so the provider's own defaults hold. A vendor's
// computer (Daytona, Modal, E2B, a phone, a hosted browser) sizes itself and is never given them.
const LIMITS = Object.freeze({ AGENTRUN_BOX_CPUS: "1.5", AGENTRUN_BOX_MEMORY: "2g", AGENTRUN_BOX_PIDS: "256" });
const SIZED = Object.freeze({ cpus: 1.5, memoryMb: 2048, pids: 256 });
const sizeOf = (spec) => Object.fromEntries(["cpus", "memoryMb", "pids"].filter((field) => Object.hasOwn(spec, field)).map((field) => [field, spec[field]]));

test("the claim puts AGENTRUN_BOX_CPUS, AGENTRUN_BOX_MEMORY and AGENTRUN_BOX_PIDS on a Docker sandbox's spec, and none of them when unset", async () => {
  const sized = await placeClaim({ mode: "sandbox", box: "docker" }, "none", {}, { ...ENV, ...LIMITS });
  assert.deepEqual(sized.record.loaded.map(([id]) => id), ["docker"]);
  assert.deepEqual(sizeOf(sized.record.created[0]), SIZED, "the operator's limits, on the spec the Docker provider is asked to make");
  await sized.answer.release();
  const plain = await placeClaim({ mode: "sandbox", box: "docker" }, "none");
  assert.deepEqual(sizeOf(plain.record.created[0]), {}, "unset: none on the spec, so the provider's defaults hold");
  await plain.answer.release();
});

test("a Docker desktop's spec carries the limits as a Docker sandbox's does; no vendor's computer's spec carries any", () => {
  const named = "example.org/desktop@sha256:" + "c".repeat(64);
  const spec = computerSpecOf({ ...LIMITS, AGENTRUN_DOCKER_IMAGE: named });
  for (const kind of ["sandbox", "desktop"]) assert.deepEqual(sizeOf(spec(entryOf("docker"), kind, { boxAllow: "none" })), SIZED, `a Docker ${kind}`);
  const vendors = PROVIDERS.flatMap((entry) => (entry.id === "docker" ? [] : Object.keys(entry.defaultImage ?? {}).map((kind) => [entry.id, kind])));
  assert.ok(vendors.length >= 6, `the registry declares the vendors' computers: ${JSON.stringify(vendors)}`);
  for (const [id, kind] of vendors) assert.deepEqual(sizeOf(spec(entryOf(id), kind, {})), {}, `${id} ${kind} sizes itself`);
});

// A value the Docker provider would refuse at every claim stops the server's start instead, in the provider's own words
// (its check()), naming the setting and what it takes.
const REFUSED = [
  ["AGENTRUN_BOX_CPUS", "0", "cpus must be a number of CPUs of at least 0.01", "a number of CPUs, such as 2 or 1.5"],
  ["AGENTRUN_BOX_MEMORY", "4m", "memoryMb must be a whole number of MiB, at least 6", "a size with its unit (b, k, m or g), such as 512m or 4g"],
  ["AGENTRUN_BOX_PIDS", "0", "pids must be a whole number from 1 to 4194304", "a whole number of processes and threads, such as 1024"],
];

test("a server whose AGENTRUN_BOX_CPUS, AGENTRUN_BOX_MEMORY or AGENTRUN_BOX_PIDS the Docker provider refuses doesn't start, in the provider's words", async (t) => {
  for (const [name, value, words, form] of REFUSED) {
    await t.test(name, async (t) => {
      withEnv(t, { [name]: value }, Object.keys(LIMITS));
      const data = join(scratch(), "agents");
      await assert.rejects(startServe({ data, port: 0, faux: new URL("./fixtures/faux-probe.mjs", import.meta.url).pathname }), { message: `${name} ${JSON.stringify(value)} is refused by the Docker provider: ${words} (${name} is ${form})` });
    });
  }
});

test("a server whose AGENTRUN_DOCKER_IMAGES has an entry the Docker provider refuses doesn't start, naming the entry", async (t) => {
  withEnv(t, { AGENTRUN_DOCKER_IMAGES: "ghcr.io/acme/box:1 memory=4m" }, ["AGENTRUN_DOCKER_IMAGES", ...Object.keys(LIMITS)]);
  const data = join(scratch(), "agents");
  await assert.rejects(startServe({ data, port: 0, faux: new URL("./fixtures/faux-probe.mjs", import.meta.url).pathname }), /AGENTRUN_DOCKER_IMAGES's memory=4m for ghcr\.io\/acme\/box:1 is refused by the Docker provider/);
});

// The forms each setting takes, read once at the start: a number of CPUs, a size with its unit (MiB, the fraction dropped,
// as Docker reads it), a whole number of processes. Anything else is one the provider refuses, never a guess.
test("dockerLimitsOf reads each setting's form, and refuses what the Docker provider would", async () => {
  const { dockerLimitsOf } = await import("../dist/workspace/computer-deps.js");
  assert.deepEqual(dockerLimitsOf({}), {}, "none set: none");
  assert.deepEqual(dockerLimitsOf({ AGENTRUN_BOX_CPUS: " ", AGENTRUN_BOX_MEMORY: "" }), {}, "empty is unset");
  assert.deepEqual(dockerLimitsOf({ AGENTRUN_BOX_CPUS: "1.5" }), { cpus: 1.5 }, "only the ones set");
  for (const [memory, mb] of [["2g", 2048], ["0.5g", 512], ["6.5m", 6], ["512M", 512], ["1048576k", 1024], [`${7 * 1024 * 1024}b`, 7]]) {
    assert.deepEqual(dockerLimitsOf({ AGENTRUN_BOX_MEMORY: memory }), { memoryMb: mb }, memory);
  }
  assert.deepEqual(dockerLimitsOf({ AGENTRUN_BOX_PIDS: " 256 " }), { pids: 256 }, "trimmed");
  const refusedBy = (name, value) => (error) => error.message.startsWith(`${name} ${JSON.stringify(value)} is refused by the Docker provider: `);
  for (const [name, value] of [["AGENTRUN_BOX_CPUS", "two"], ["AGENTRUN_BOX_CPUS", "1000000000000000000"],["AGENTRUN_BOX_CPUS", "1e3"], ["AGENTRUN_BOX_CPUS", "-1"], ["AGENTRUN_BOX_MEMORY", "4gb"], ["AGENTRUN_BOX_MEMORY", "4096"], ["AGENTRUN_BOX_PIDS", "1.5"], ["AGENTRUN_BOX_PIDS", "4194305"]]) {
    assert.throws(() => dockerLimitsOf({ [name]: value }), refusedBy(name, value), `${name}=${value}`);
  }
});
