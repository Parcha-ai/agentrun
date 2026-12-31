// A disk per agent in Archil mode (#2261): each agent's runs keep their folders on its own disk, made on its first run
// that uses it (agentrun-<server id>-i-<agent id>, idempotent by that name), unless the run's launch names another disk (a
// customer's: run-launch.ts archilDisk), which is read at Archil at the launch (a 422 before any run is made) and again
// at the claim. The run's mount credential is minted, revoked and reclaimed on that one disk, so Archil refuses it on any
// other: no path logic of ours. There is no server-wide disk and no fallback to one. Over the fake control plane
// (archil-control-fake.mjs, a fetch with no port), which holds several disks, a per-region limit and the region each disk
// is in, and says which disk a token is accepted on (`accepts`), as Archil decides it. Nothing leaves this process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentDiskOf, ARCHIL_SETTINGS_KEY, diskNameOf, forgetAgentDisk, keepPaneDisk, loadArchilSettings, runDiskKey, saveArchilSettings, serverIdOf, storeAgentDisk } from "../dist/archil-settings.js";
import { Fenced } from "../dist/store/index.js";
import { archilRoute, createArchilRoutes, liveRunsOnDisk } from "../dist/archil-routes.js";
import { ApiError } from "../dist/errors.js";
import { launchBody, readLaunchBody } from "../dist/run-launch.js";
import { ArchilClaimRefused, archilClaim } from "../dist/workspace/index.js";
import { limitOf } from "../dist/workspace/archil-disks.js";
import { runDiskOf } from "../dist/workspace/run-disk.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { queued, storeOn } from "./store-helpers.mjs";
import { agent, serve, withEnv } from "./support.mjs";

const API = "fake-archil-account-key-0001";
const DEFAULT_KEY = "fake-default-account";
const REGION = "aws-us-east-1";
const agentA = (diskId) => ({ diskId, region: REGION, scope: { kind: "agent", id: "agent-a" } });
const SETTINGS = { region: REGION, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
/** A customer's disk a launch names, in the key's region, and one in another region. */
const CUSTOMER = "dsk-c0570000000000c1";
const ELSEWHERE = "dsk-e15e0000000000e1";
const MISSING = "dsk-0000000000000bad";
const SEEDED = [{ id: CUSTOMER, name: "customer-1" }, { id: ELSEWHERE, name: "customer-eu", region: "aws-eu-west-1" }];

/** The store in Archil mode, and the fake control plane holding `disks` (the customer's, by default). */
async function setup(t, fakeOptions = {}) {
  const { store } = await storeOn(t);
  await saveArchilSettings(store, SETTINGS);
  const control = archilControlFetch({ region: REGION, strict: true, disks: SEEDED, ...fakeOptions });
  return { store, control };
}

/** A claim of run `runId` of agent `agentId`, epoch `epoch`, with the disk its launch names (if any); the disk the claim
 *  makes is captured, not made. */
async function claimOf({ store, control, placement }, { agentId, runId = `run-${agentId}`, epoch = 1, launch, untold, signal = new AbortController().signal }) {
  const made = [];
  const claim = await archilClaim({
    settings: await loadArchilSettings(store),
    keys: store.sealedKeys,
    sealKey: undefined,
    env: { ARCHIL_API_KEY: API, ...(placement ? { AGENTRUN_ARCHIL_PLACEMENT: `agent=${REGION}` } : {}) },
    signal,
    makeDisk: (options) => { made.push(options); return { id: options.disk }; },
    mount: { runId, epoch, ttlMs: 3_600_000 }, control: { baseUrl: control.baseUrl, fetch: control.fetch },
    run: { agentId, ...(launch ? { launch } : {}), ...(untold ? { untold } : {}), store },
  });
  return { claim, disk: made[0].disk };
}

const posts = (control, path) => control.requests.filter((one) => one.method === "POST" && one.path === path);

test("without placement the workspace, agent and run use unconditional id-only writes and the original disk view", async t => {
  const { store: db, control } = await setup(t);
  const writes = [];
  const settings = { ...db.settings };
  for (const method of ["put", "putIfAbsent", "replaceIf"]) {
    settings[method] = (key, ...args) => {
      if (key.startsWith("archil.")) writes.push([method, key, ...args]);
      return db.settings[method](key, ...args);
    };
  }
  const store = { ...db, settings };
  const routes = createArchilRoutes({ store, sealKey: Buffer.alloc(32), env: { ARCHIL_API_KEY: API },
    control: { fetch: control.fetch, makeDisk: () => new FakeArchilDisk() } });
  const made = await routes.ensureWorkspaceDisk(null, []);
  const diskId = made.workspace_disk.disk_id;
  const view = { disk_id: diskId, pending: false, folders: ["wt/", "repos/", "desk/", "agents/"], desk: "desk/AGENTS.md", agents: [] };
  assert.deepEqual(made.workspace_disk, view);
  assert.deepEqual(await routes.workspaceDiskView(null), { on: true, workspace_disk: view });
  const { disk, claim } = await claimOf({ store, control }, { agentId: "notes", runId: "run-notes" });
  claim.release();
  assert.deepEqual(writes, [
    ["put", "archil.workspace-disk", { diskId, pending: true }],
    ["put", "archil.workspace-disk", { diskId }],
    ["put", "archil.agent.notes", { diskId: disk, pending: true }],
    ["put", "archil.agent.notes", { diskId: disk }],
    ["put", "archil.run.run-notes", { diskId: disk }],
  ]);
});

test("without placement a launch skips managed disk lookups, and a saved scope naming another agent is refused", async t => {
  const { store: db, control } = await setup(t);
  const reads = [];
  const settings = { ...db.settings, get: async key => { reads.push(key); return db.settings.get(key); } };
  const routes = createArchilRoutes({ store: { ...db, settings }, sealKey: Buffer.alloc(32), env: { ARCHIL_API_KEY: API }, control: { fetch: control.fetch } });
  await routes.checkLaunchDisk(CUSTOMER, { owner: "notes" });
  await routes.checkLaunchDisk(CUSTOMER, { launch: { workspace: undefined } });
  assert.deepEqual(reads.filter(key => key === "archil.agent.notes" || key === "archil.workspace-disk"), []);
  await settings.put("archil.agent.notes", { diskId: CUSTOMER, scope: { kind: "agent", id: "notes" } });
  assert.deepEqual(await routes.agentView("notes"), { on: true, archil_disk: { disk_id: CUSTOMER } }, "its own scope serves");
  await settings.put("archil.agent.notes", { diskId: CUSTOMER, scope: { kind: "agent", id: "other" } });
  await assert.rejects(routes.agentView("notes"), (error) => error.code === "unavailable" && /archil\.agent\.notes/.test(error.message), "another agent's scope is refused");
});

test("a disk saved under the wrong agent refuses reads, starts and deletion with the settings row to fix", async (t) => {
  withEnv(t, { ARCHIL_API_KEY: API, AGENTRUN_ARCHIL_PLACEMENT: `agent=${REGION}` });
  const control = archilControlFetch({ region: REGION, strict: true });
  const { api, store } = await serve(t, { runner: false, archilControl: { fetch: control.fetch } });
  assert.equal((await api("POST", "/agents", agent("notes"))).status, 201);
  await saveArchilSettings(store, SETTINGS);
  await store.settings.put("archil.agent.notes", agentA(CUSTOMER));
  const refused = ({ status, body }) => {
    assert.deepEqual([status, body.error?.code], [503, "unavailable"], JSON.stringify(body));
    assert.match(body.error.message, /archil\.agent\.notes/);
  };
  refused(await api("GET", "/agents/notes/archil"));
  refused(await api("POST", "/agents/notes/runs", { input: { content: "hi" } }));
  assert.equal((await api("POST", "/agents/notes/archive")).status, 200);
  refused(await api("DELETE", "/agents/notes"));
  assert.deepEqual(control.requests, []);
});

test("an agent placement survives a new placement rule, a refused deletion and a later successful deletion", async (t) => {
  const { store } = await storeOn(t);
  const settings = { region: "gcp-us-central1", s3Url: "https://s3.default.example", image: `example/exec@sha256:${"c".repeat(64)}` };
  await saveArchilSettings(store, settings);
  const env = { ARCHIL_API_KEY: DEFAULT_KEY, ARCHIL_API_KEY_AWS_US_EAST_1: API, AGENTRUN_ARCHIL_PLACEMENT: "agent=aws-us-east-1" };
  const fake = archilControlFetch({ region: REGION, strict: true });
  const hosts = [];
  const control = { fetch: (url, init) => { hosts.push(new URL(url).host); return fake.fetch(url, init); } };
  const agentId = "notes";
  const claim = (runId, image = settings.image) => archilClaim({
    settings: { ...settings, image }, keys: store.sealedKeys, sealKey: undefined, env, control, signal: new AbortController().signal,
    makeDisk: (options) => ({ id: options.disk, s3: options.s3BaseUrl, key: options.key }),
    mount: { runId, epoch: 1, ttlMs: 60_000 }, run: { agentId, store },
  });
  await assert.rejects(claim("bad-image", "example/exec:latest"), (error) => error instanceof ArchilClaimRefused && /pinned by digest/.test(error.message));
  assert.equal(fake.requests.length, 0);
  const first = await claim("run-a");
  assert.deepEqual(first.image, { baseImage: settings.image });
  const diskId = first.disk.id;
  const record = { diskId, region: REGION, scope: { kind: "agent", id: agentId } };
  assert.deepEqual(await store.settings.get("archil.agent.notes"), record);
  assert.deepEqual(await store.settings.get("archil.run.run-a"), { diskId, region: REGION });
  assert.deepEqual([first.region, first.disk.s3, first.disk.key()], [REGION, SETTINGS.s3Url, API]);
  first.release();
  env.AGENTRUN_ARCHIL_PLACEMENT = "agent=gcp-us-central1";
  const second = await claim("run-b");
  assert.equal(second.disk.id, diskId);
  second.release();
  const routes = createArchilRoutes({ store, env, control, sealKey: Buffer.alloc(32) });
  const agent = { id: agentId, archived: true, external: false, liveOn: async () => 1 };
  await assert.rejects(routes.removeAgentDisk(agent), (error) => error.code === "precondition_failed");
  assert.deepEqual(await store.settings.get("archil.agent.notes"), record);
  await routes.removeAgentDisk({ ...agent, liveOn: async () => 0 });
  assert.equal(await agentDiskOf(store, agentId), undefined);
  assert.deepEqual([...new Set(hosts)], ["control.green.us-east-1.aws.prod.archil.com"]);
  assert.deepEqual([...new Set(fake.requests.map((request) => request.authorization))], [`Bearer ${API}`]);
});

test("after placement is turned off a live run blocks deletion without losing the agent disk's account", async t => {
  const { store, control } = await setup(t);
  const env = { AGENTRUN_ARCHIL_REGION: "gcp-us-central1", ARCHIL_API_KEY: DEFAULT_KEY, ARCHIL_API_KEY_AWS_US_EAST_1: API };
  const home = archilControlFetch({ region: env.AGENTRUN_ARCHIL_REGION, strict: true });
  const fetch = (url, init) => (new URL(url).host.includes("us-east-1") ? control : home).fetch(url, init);
  const routes = createArchilRoutes({ store, env, sealKey: Buffer.alloc(32), control: { fetch } });
  const key = "archil.agent.agent-a";
  const record = agentA(CUSTOMER);
  await store.settings.put(key, record);
  let during;
  const agent = { id: "agent-a", archived: true, external: false, liveOn: async () => {
    during = await store.settings.get(key);
    return 1;
  } };
  await assert.rejects(routes.removeAgentDisk(agent), error => error instanceof ApiError && error.status === 412);
  assert.deepEqual(during, { ...record, removing: true });
  assert.deepEqual(await store.settings.get(key), record);
  const claim = await archilClaim({
    settings: await loadArchilSettings(store, env), keys: store.sealedKeys, sealKey: undefined, env, control: { fetch },
    signal: new AbortController().signal, run: { agentId: agent.id, store }, makeDisk: options => ({ id: options.disk }),
  });
  assert.equal(claim.region, REGION);
  claim.release();
  delete env.ARCHIL_API_KEY_AWS_US_EAST_1;
  await assert.rejects(routes.removeAgentDisk({ ...agent, liveOn: async () => 0 }), error => error.status === 503);
  assert.deepEqual(await store.settings.get(key), record, "a missing regional key must leave a retryable row");
  env.ARCHIL_API_KEY_AWS_US_EAST_1 = API;
  await routes.removeAgentDisk({ ...agent, liveOn: async () => 0 });
  assert.deepEqual(home.requests, [], "a 404 in the default account cannot confirm the deletion");
  assert.equal(control.disks.has(CUSTOMER), false);
  assert.equal(await store.settings.get(key), undefined);
});

test("clearing pending after placement is turned off keeps the agent disk's region and scope", async t => {
  const { store, control } = await setup(t);
  const record = agentA(CUSTOMER);
  await store.settings.put("archil.agent.agent-a", { ...record, pending: true });
  await runDiskOf({ store, agentId: "agent-a", defaultRegion: "gcp-us-central1",
    control: { region: REGION, key: () => API, fetch: control.fetch } });
  assert.deepEqual(await store.settings.get("archil.agent.agent-a"), record);
});

test("a 404 for the removed disk cannot forget a same-id replacement in the default account", async t => {
  const { store, control } = await setup(t, { disks: [] });
  const key = "archil.agent.agent-a";
  await store.settings.put(key, agentA(CUSTOMER));
  const replacement = { diskId: CUSTOMER };
  const env = { AGENTRUN_ARCHIL_REGION: "gcp-us-central1", ARCHIL_API_KEY: DEFAULT_KEY, ARCHIL_API_KEY_AWS_US_EAST_1: API };
  const fetch = async (url, init) => {
    const response = await control.fetch(url, init);
    assert.equal(response.status, 404);
    await store.settings.put(key, replacement);
    return response;
  };
  const routes = createArchilRoutes({ store, env, sealKey: Buffer.alloc(32), control: { fetch } });
  await routes.removeAgentDisk(agentOf("agent-a", { archived: true }));
  assert.deepEqual(await store.settings.get(key), replacement);
  assert.deepEqual(control.requests.map(r => [r.method, r.authorization]), [["DELETE", `Bearer ${API}`]]);
});

test("a replacement after the last agent disk read survives the old account's 404", async t => {
  const { store, control } = await setup(t, { disks: [] });
  const key = "archil.agent.agent-a";
  await store.settings.put(key, agentA(CUSTOMER));
  const replacement = { diskId: CUSTOMER, region: "gcp-us-central1", scope: { kind: "agent", id: "agent-a" } };
  const settings = { ...store.settings, get: async name => {
    const row = await store.settings.get(name);
    if (name === key && row?.removing && control.requests.length) await store.settings.put(key, replacement);
    return row;
  } };
  const env = { AGENTRUN_ARCHIL_REGION: "gcp-us-central1", ARCHIL_API_KEY: DEFAULT_KEY, ARCHIL_API_KEY_AWS_US_EAST_1: API };
  const routes = createArchilRoutes({ store: { ...store, settings }, env, sealKey: Buffer.alloc(32), control: { fetch: control.fetch } });
  await routes.removeAgentDisk(agentOf("agent-a", { archived: true }));
  assert.deepEqual(await store.settings.get(key), replacement);
});

test("with regional keys alone an archived agent keeps its disk after a 412 and new runs pin the saved region", async t => {
  withEnv(t, { AGENTRUN_ARCHIL_REGION: "gcp-us-central1", ARCHIL_API_KEY: DEFAULT_KEY, ARCHIL_API_KEY_AWS_US_EAST_1: API },
    ["AGENTRUN_ARCHIL_PLACEMENT"]);
  const home = archilControlFetch({ region: "gcp-us-central1", strict: true });
  const east = archilControlFetch({ region: REGION, strict: true, disks: [{ id: CUSTOMER }] });
  const fetch = (url, init) => (new URL(url).host.includes("us-east-1") ? east : home).fetch(url, init);
  const { api, store } = await serve(t, { runner: false, archilControl: { fetch } });
  assert.equal((await api("POST", "/agents", agent("agent-a"))).status, 201);
  await store.settings.put("archil.agent.agent-a", agentA(CUSTOMER));
  const start = await api("POST", "/agents/agent-a/runs", { input: { content: "Hi" } });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  assert.equal((await api("POST", "/agents/agent-a/archive")).status, 200);
  const refused = await api("DELETE", "/agents/agent-a/archil");
  assert.equal(refused.status, 412, JSON.stringify(refused.body));
  assert.deepEqual(await store.settings.get("archil.agent.agent-a"), agentA(CUSTOMER));
  const run = start.body.run_id;
  assert.deepEqual((await store.runs.launch(run)).body.archil_disk, { disk_id: CUSTOMER, kind: "agent", region: REGION });
  await store.runs.update(await store.claim(run, "test", { leaseMs: 60_000 }), { state: "ended" });
  assert.equal((await api("DELETE", "/agents/agent-a/archil")).status, 200);
  assert.deepEqual(home.requests, []);
  assert.equal(east.disks.has(CUSTOMER), false);
});

test("a competing workspace pin refuses the live agent disk claim in words", async t => {
  const { store } = await storeOn(t);
  await queued(store);
  await store.settings.put("archil.agent.agent-1", { diskId: CUSTOMER });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  const workspace = { diskId: ELSEWHERE, region: "aws-us-west-2", scope: { kind: "workspace", id: null } };
  const fake = archilControlFetch({ region: REGION, strict: true, disks: [{ id: CUSTOMER }] });
  const fetch = async (url, init) => {
    const response = await fake.fetch(url, init);
    // A pin appeared during the read, but this claim still holds its lease.
    await keepPaneDisk(store.settings, claim, workspace);
    return response;
  };
  await assert.rejects(archilClaim({
    settings: SETTINGS, keys: store.sealedKeys, sealKey: undefined, control: { fetch },
    env: { ARCHIL_API_KEY: API, ARCHIL_API_KEY_AWS_US_WEST_2: DEFAULT_KEY },
    signal: new AbortController().signal, mount: { runId: claim.runId, epoch: claim.epoch, ttlMs: 60_000 },
    run: { agentId: "agent-1", store, claim }, makeDisk: () => new FakeArchilDisk(),
  }), error => error instanceof ArchilClaimRefused && /disk changed before its agent disk was ready/.test(error.message));
  assert.deepEqual(await store.settings.get(runDiskKey(claim.runId)),
    { diskId: workspace.diskId, region: workspace.region, kind: "workspace" });
});

test("a slow agent disk claim that lost its lease cannot create a pin before its successor gets there", async t => {
  const { store, clock } = await storeOn(t);
  await queued(store);
  await store.settings.put("archil.agent.agent-1", { diskId: CUSTOMER });
  const first = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
  const fake = archilControlFetch({ region: REGION, strict: true, disks: [{ id: CUSTOMER }] });
  const resolve = claim => runDiskOf({ store, claim, runId: claim.runId, agentId: "agent-1", placement: true,
    defaultRegion: REGION, control: { region: REGION, key: () => API, fetch: fake.fetch } });
  clock.now = first.until + 1;
  await assert.rejects(resolve(first), Fenced);
  assert.equal(await store.settings.get(runDiskKey(first.runId)), undefined);
  const second = await store.claim(first.runId, "runner-b", { leaseMs: 30_000 });
  await resolve(second);
  assert.deepEqual(await store.settings.get(runDiskKey(first.runId)), { diskId: CUSTOMER, region: REGION });
});

for (const placement of [true, false]) {
  test(`a slow agent disk claim cannot replace the next pane claim's workspace pin with ${placement ? "placement" : "regional keys alone"}`, async t => {
    const { store, clock } = await storeOn(t);
    await queued(store);
    await store.settings.put("archil.agent.agent-1", { diskId: CUSTOMER });
    const first = await store.claim("run-1", "runner-a", { leaseMs: 30_000 });
    const workspace = { diskId: ELSEWHERE, region: "aws-us-west-2", scope: { kind: "workspace", id: null } };
    const fake = archilControlFetch({ region: REGION, strict: true, disks: [{ id: CUSTOMER }] });
    const env = { ARCHIL_API_KEY: API, ARCHIL_API_KEY_AWS_US_WEST_2: DEFAULT_KEY,
      ...(placement ? { AGENTRUN_ARCHIL_PLACEMENT: "workspace=aws-us-west-2" } : {}) };
    const fetch = async (url, init) => {
      const response = await fake.fetch(url, init);
      // The first claim saw no pin. While it waits for Archil, a new runner takes the pane.
      clock.now = first.until + 1;
      const second = await store.claim(first.runId, "runner-b", { leaseMs: 30_000 });
      await keepPaneDisk(store.settings, second, workspace);
      return response;
    };
    await assert.rejects(archilClaim({
      settings: SETTINGS, keys: store.sealedKeys, sealKey: undefined, env, control: { fetch },
      signal: new AbortController().signal, mount: { runId: first.runId, epoch: first.epoch, ttlMs: 60_000 },
      run: { agentId: "agent-1", store, claim: first }, makeDisk: () => new FakeArchilDisk(),
    }), Fenced);
    assert.deepEqual(await store.settings.get(runDiskKey(first.runId)),
      { diskId: workspace.diskId, region: workspace.region, kind: "workspace" });
  });
}

test("two agents get two disks, each made on its agent's first run and named for the server and the agent; no default token stands", async (t) => {
  const env = await setup(t);
  const a = await claimOf(env, { agentId: "agent-a" });
  const b = await claimOf(env, { agentId: "agent-b" });
  assert.notEqual(a.disk, b.disk, "one disk per agent");
  const server = await serverIdOf(env.store);
  assert.deepEqual([...env.control.disks.values()].filter((disk) => disk.name.startsWith("agentrun-")).map((disk) => disk.name).sort(), [diskNameOf(server, "agent-a"), diskNameOf(server, "agent-b")]);
  assert.deepEqual(await agentDiskOf(env.store, "agent-a"), agentA(a.disk), "stored on the agent");
  assert.deepEqual([a.claim.diskKind, b.claim.diskKind], ["agent", "agent"]);
  assert.deepEqual([...env.control.users.values()].filter((user) => user.nickname === "default"), [], "Archil's default token user of each made disk is removed at once");
  // A second run of agent A uses the disk it has: nothing is made.
  const again = await claimOf(env, { agentId: "agent-a", runId: "run-a-2" });
  assert.equal(again.disk, a.disk);
  assert.equal(posts(env.control, "/api/disks").length, 2, "one make per agent");
});

test("agent A's run token is minted on A's disk and refused on B's disk and on any other", async (t) => {
  const env = await setup(t);
  const b = await claimOf(env, { agentId: "agent-b" });
  const a = await claimOf(env, { agentId: "agent-a" });
  const token = await a.claim.token();
  assert.deepEqual(posts(env.control, `/api/disks/${a.disk}/users`).map((one) => one.body.nickname), ["agentrun:run-agent-a:1"], "minted on A's disk");
  assert.equal(env.control.accepts(a.disk, token), true, "A's disk takes it");
  assert.equal(env.control.accepts(b.disk, token), false, "B's disk refuses it");
  assert.equal(env.control.accepts(CUSTOMER, token), false, "any other disk refuses it");
  await a.claim.revoke();
  assert.equal(env.control.accepts(a.disk, token), false, "revoked on A's disk");
});

test("a launch's disk wins over the agent's: the token is minted there, and the agent's disk is neither made nor used", async (t) => {
  const env = await setup(t);
  const run = await claimOf(env, { agentId: "agent-a", launch: { diskId: CUSTOMER, kind: "launch" } });
  assert.deepEqual([run.disk, run.claim.diskKind], [CUSTOMER, "launch"]);
  const token = await run.claim.token();
  assert.equal(env.control.accepts(CUSTOMER, token), true);
  assert.equal(posts(env.control, "/api/disks").length, 0, "an agent whose runs name a disk has none made");
  assert.equal(await agentDiskOf(env.store, "agent-a"), undefined);
  // An agent with its own disk: a launch's still wins.
  const own = await claimOf(env, { agentId: "agent-b" });
  const named = await claimOf(env, { agentId: "agent-b", runId: "run-b-2", launch: { diskId: CUSTOMER, kind: "launch" } });
  assert.notEqual(own.disk, CUSTOMER);
  assert.equal(named.disk, CUSTOMER);
});

test("the plan's disk limit refuses the run in words, with Archil's number or without one; nothing is shared instead", async (t) => {
  // The region holds the customer's disk; a limit of 2 takes one agent's disk more.
  const counted = await setup(t, { limit: 2 });
  await claimOf(counted, { agentId: "agent-a" });
  await assert.rejects(claimOf(counted, { agentId: "agent-c" }), (error) => error instanceof ArchilClaimRefused && error.message === "This agent's Archil disk can't be made: your Archil plan allows 2 disks; upgrade or delete an agent.");
  assert.equal(await agentDiskOf(counted.store, "agent-c"), undefined, "no disk stored, none shared");
  const unnumbered = await setup(t, { limit: 1, limitWords: "Disk limit reached for this account" });
  await assert.rejects(claimOf(unnumbered, { agentId: "agent-c" }), (error) => error instanceof ArchilClaimRefused && /your Archil plan's disk limit is reached; upgrade or delete an agent/.test(error.message));
  assert.equal(limitOf("free accounts may have at most 5 disks per region"), 5);
});

test("the claim's backstop: a launch's disk in another region, or one removed since the launch, refuses the run in words naming the region", async (t) => {
  const env = await setup(t);
  await assert.rejects(claimOf(env, { agentId: "agent-a", launch: { diskId: ELSEWHERE, kind: "launch" } }), (error) => error instanceof ArchilClaimRefused && error.message === `The disk ${ELSEWHERE} is in region aws-eu-west-1, and this server's Archil key is for region ${REGION}: name a disk in ${REGION}.`);
  await assert.rejects(claimOf(env, { agentId: "agent-a", launch: { diskId: MISSING, kind: "launch" } }), (error) => error instanceof ArchilClaimRefused && error.message.includes(`no disk ${MISSING} in region ${REGION}`));
  assert.equal(posts(env.control, `/api/disks/${ELSEWHERE}/users`).length, 0, "nothing minted");
});

test("a claim checks its launch disk's workspace: a queued run of W2 on W1's disk is refused before any mount credential, W1's run claims it, and a disk runs of two workspaces used is refused to both", async (t) => {
  const SHARED = "dsk-5a4ed00000000001";
  const env = await setup(t, { disks: [...SEEDED, { id: SHARED, name: "customer-shared" }] });
  for (const [agent, workspace] of [["agent-w1", "w1"], ["agent-w2", "w2"]]) await env.store.agents.create({ id: agent, name: agent, workspace }, { id: `rev-${agent}`, kind: "agentic", body: { instructions: "Answer." } });
  /** Run `id` of `agent` queued on launch disk `disk`, its launch record as the server writes it. */
  const queuedOn = async (id, agent, disk) => {
    const launch = { diskId: disk, kind: "launch" };
    await env.store.runs.create({ id, agentId: agent, revisionId: `rev-${agent}` }, { body: launchBody({ input: {}, title: "t", place: { mode: "runner" }, archilDisk: launch }) });
    return { agentId: agent, runId: id, launch };
  };
  // A run of each workspace queued on CUSTOMER, and the disk bound to W1 (its run named it first).
  const w1 = await queuedOn("run-w1", "agent-w1", CUSTOMER);
  const w2 = await queuedOn("run-w2", "agent-w2", CUSTOMER);
  await env.store.settings.put(`${ARCHIL_SETTINGS_KEY}.launch.${CUSTOMER}`, { workspace: "w1" });
  await assert.rejects(claimOf(env, w2), (error) => error instanceof ArchilClaimRefused && error.message.includes(`no disk ${CUSTOMER} in region ${REGION}`) && !error.message.includes("w1"), "W2's queued run is refused at its claim, in a missing disk's words");
  const ok = await claimOf(env, w1);
  assert.equal(ok.disk, CUSTOMER, "W1's run claims it");
  await ok.claim.token();
  assert.deepEqual(posts(env.control, `/api/disks/${CUSTOMER}/users`).map((one) => one.body.nickname), ["agentrun:run-w1:1"], "only W1's run is minted a credential on it");
  // Runs of both workspaces queued on a disk with no binding row (a store from before it was kept): refused to both.
  const both = [await queuedOn("run-w1-s", "agent-w1", SHARED), await queuedOn("run-w2-s", "agent-w2", SHARED)];
  for (const run of both) await assert.rejects(claimOf(env, run), (error) => error instanceof ArchilClaimRefused && /runs of more than one workspace/.test(error.message), run.runId);
  assert.equal(posts(env.control, `/api/disks/${SHARED}/users`).length, 0, "nothing minted on the shared disk");
});

test("an agent's own disk a run names is no workspace's launch disk: a workspace run claims it and binds nothing, and a run of an agent in no workspace still claims it after", async (t) => {
  const env = await setup(t);
  await env.store.agents.create({ id: "agent-w1", name: "agent-w1", workspace: "w1" }, { id: "rev-agent-w1", kind: "agentic", body: { instructions: "Answer." } });
  await env.store.agents.create({ id: "agent-none", name: "agent-none" }, { id: "rev-agent-none", kind: "agentic", body: { instructions: "Answer." } });
  // agent-w1's own disk, made by its first run that uses it.
  const own = (await claimOf(env, { agentId: "agent-w1", runId: "run-own" })).disk;
  assert.equal((await agentDiskOf(env.store, "agent-w1"))?.diskId, own);
  /** Run `id` of `agent` queued naming `disk`, its launch record as the server writes it. */
  const queuedOn = async (id, agent, disk) => {
    const launch = { diskId: disk, kind: "launch" };
    await env.store.runs.create({ id, agentId: agent, revisionId: `rev-${agent}` }, { body: launchBody({ input: {}, title: "t", place: { mode: "runner" }, archilDisk: launch }) });
    return { agentId: agent, runId: id, launch };
  };
  const inW1 = await claimOf(env, await queuedOn("run-w1-named", "agent-w1", own));
  assert.equal(inW1.disk, own, "a workspace run that names its agent's disk claims it");
  assert.equal(await env.store.settings.get(`${ARCHIL_SETTINGS_KEY}.launch.${own}`), undefined, "and binds no launch disk row");
  const inNone = await claimOf(env, await queuedOn("run-none-named", "agent-none", own));
  assert.equal(inNone.disk, own, "a run in no workspace that admission let name the disk still claims it");
  assert.equal(await env.store.settings.get(`${ARCHIL_SETTINGS_KEY}.launch.${own}`), undefined, "no row is written for it either");
});

test("a restart keeps the run's disk: its launch record names it, and the reclaim and revoke act on it", async (t) => {
  const env = await setup(t);
  // The launch record as the server writes it and a runner reads it back.
  const record = readLaunchBody(launchBody({ input: {}, title: "t", place: { mode: "runner" }, archilDisk: { diskId: CUSTOMER, kind: "launch" } }));
  assert.deepEqual(record.archilDisk, { diskId: CUSTOMER, kind: "launch" });
  const first = await claimOf(env, { agentId: "agent-a", runId: "run-r", epoch: 1, launch: record.archilDisk });
  const old = await first.claim.token();
  // The runner dies: epoch 1 is neither revoked nor released. A new runner claims epoch 2 from the same record.
  const second = await claimOf(env, { agentId: "agent-a", runId: "run-r", epoch: 2, launch: record.archilDisk });
  assert.equal(second.disk, CUSTOMER, "the same disk after the restart");
  const fresh = await second.claim.token();
  assert.equal(env.control.accepts(CUSTOMER, old), true, "epoch 1's computer can still save the folder until epoch 2's has it mounted");
  second.claim.mounted();
  for (const until = Date.now() + 5_000; env.control.accepts(CUSTOMER, old) && Date.now() < until; ) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(env.control.accepts(CUSTOMER, old), false, "the reclaim removed epoch 1's token on that disk");
  assert.equal(env.control.accepts(CUSTOMER, fresh), true);
  await second.claim.revoke();
  assert.deepEqual([...env.control.users.values()].filter((user) => user.disk === CUSTOMER), [], "revoked on that disk");
  assert.ok(env.control.requests.filter((one) => one.method === "DELETE").every((one) => one.path.startsWith(`/api/disks/${CUSTOMER}/`)), "every remove went to the run's disk");
});

test("making an agent's disk is idempotent: two first runs at once, a 200 for the name, or a 409 resolved by listing it", async (t) => {
  const env = await setup(t);
  const [one, two] = await Promise.all([claimOf(env, { agentId: "agent-a", runId: "r1" }), claimOf(env, { agentId: "agent-a", runId: "r2" })]);
  assert.equal(one.disk, two.disk, "one disk");
  assert.equal([...env.control.disks.values()].filter((disk) => disk.name.startsWith("agentrun-")).length, 1);
  // The agent's stored disk forgotten (a store restored from before): the make answers the one of its name.
  await env.store.settings.remove("archil.agent.agent-a");
  const again = await claimOf(env, { agentId: "agent-a", runId: "r3" });
  assert.equal(again.disk, one.disk, "Archil's 200 names the disk already there");
  // Archil's 409 (the name is there with another configuration): found by its name.
  let conflicts = 0;
  const conflicted = await setup(t, { answer: ({ method, path }) => (method === "POST" && path === "/api/disks" && conflicts++ === 1 ? { status: 409, body: { success: false, error: "disk exists with different configuration" } } : undefined) });
  const first = await claimOf(conflicted, { agentId: "agent-a" });
  await conflicted.store.settings.remove("archil.agent.agent-a");
  const resolved = await claimOf(conflicted, { agentId: "agent-a", runId: "r9" });
  assert.equal(resolved.disk, first.disk);
  assert.ok(conflicted.control.requests.some((one) => one.method === "GET" && one.path === "/api/disks" && one.query.name), "listed by its name");
});

/** An agent as the dispatch hands it to an agent's Archil route, with `live` runs on any disk asked about. */
const agentOf = (id, { archived = false, external = false, live = 0 } = {}) => ({ id, archived, external, liveOn: async () => live });

test("removing an agent's disk deletes it at Archil, only once the agent is archived with no live run on it; a launch's disk is never touched", async (t) => {
  const env = await setup(t);
  const routes = createArchilRoutes({ store: env.store, sealKey: Buffer.alloc(32), env: { ARCHIL_API_KEY: API }, control: { baseUrl: env.control.baseUrl, fetch: env.control.fetch } });
  const own = await claimOf(env, { agentId: "agent-a" });
  await claimOf(env, { agentId: "agent-a", runId: "run-customer", launch: { diskId: CUSTOMER, kind: "launch" } });
  const call = (name, agent) => archilRoute(routes, name, { agent });
  assert.deepEqual(await call("getAgentArchil", agentOf("agent-a")), { on: true, archil_disk: { disk_id: own.disk } });
  assert.ok(!JSON.stringify(await call("getAgentArchil", agentOf("agent-a"))).includes(API), "never a key");
  await assert.rejects(call("deleteAgentArchil", agentOf("agent-a")), (error) => error instanceof ApiError && error.code === "precondition_failed" && /archive it first/.test(error.message));
  const asked = [];
  const busy = { ...agentOf("agent-a", { archived: true }), liveOn: async (disk) => (asked.push(disk), 1) };
  await assert.rejects(call("deleteAgentArchil", busy), (error) => error instanceof ApiError && error.code === "precondition_failed" && /1 live run is on the agent agent-a's disk/.test(error.message));
  assert.deepEqual(asked, [own.disk], "the live runs counted are those on its disk");
  assert.ok(env.control.disks.has(own.disk), "nothing removed on a refusal");
  const removed = await call("deleteAgentArchil", agentOf("agent-a", { archived: true }));
  assert.deepEqual(removed, { on: true, archil_disk: null, removed: { disk_id: own.disk } });
  assert.equal(env.control.disks.has(own.disk), false, "its disk deleted at Archil");
  assert.equal(env.control.disks.has(CUSTOMER), true, "the customer's disk its run named is left alone");
  assert.deepEqual(env.control.requests.filter((one) => one.method === "DELETE" && /^\/api\/disks\/[^/]+$/.test(one.path)).map((one) => one.path), [`/api/disks/${own.disk}`]);
});

test("an agent its source manages (an inline run's, never archived here) has its disk removed with no archive, once no live run is on it", async (t) => {
  const env = await setup(t);
  const routes = createArchilRoutes({ store: env.store, sealKey: Buffer.alloc(32), env: { ARCHIL_API_KEY: API }, control: { baseUrl: env.control.baseUrl, fetch: env.control.fetch } });
  const own = await claimOf(env, { agentId: "agent-inline" });
  const call = (agent) => archilRoute(routes, "deleteAgentArchil", { agent });
  await assert.rejects(call(agentOf("agent-inline", { external: true, live: 2 })), (error) => error instanceof ApiError && error.code === "precondition_failed" && /2 live runs are on/.test(error.message));
  assert.ok(env.control.disks.has(own.disk));
  assert.deepEqual(await call(agentOf("agent-inline", { external: true })), { on: true, archil_disk: null, removed: { disk_id: own.disk } });
  assert.equal(env.control.disks.has(own.disk), false);
});

test("the live runs on an agent's disk are any agent's: a run whose launch names the disk, a run of the agent whose launch names none, and a run whose launch can't be read", async () => {
  const DISK = "dsk-a000000000000001";
  const runs = [
    { id: "b-names-a", agentId: "agent-b", state: "running", disk: { diskId: DISK, kind: "launch" } },
    { id: "a-plain", agentId: "agent-a", state: "queued" },
    { id: "a-own", agentId: "agent-a", state: "parked", disk: { diskId: DISK, kind: "agent" } },
    { id: "b-plain", agentId: "agent-b", state: "running" },
    { id: "c-other", agentId: "agent-c", state: "running", disk: { diskId: CUSTOMER, kind: "launch" } },
    { id: "a-elsewhere", agentId: "agent-a", state: "running", disk: { diskId: CUSTOMER, kind: "launch" } },
    { id: "unreadable", agentId: "agent-c", state: "running", unreadable: true },
    { id: "b-ended", agentId: "agent-b", state: "ended", disk: { diskId: DISK, kind: "launch" } },
  ];
  const store = {
    list: async ({ state }) => runs.filter((run) => state === undefined || run.state === state),
    launch: async (id) => {
      const run = runs.find((one) => one.id === id);
      if (run.unreadable) throw new Error("no launch");
      return { runId: id, body: launchBody({ input: {}, title: "t", place: { mode: "runner" }, ...(run.disk ? { archilDisk: run.disk } : {}) }) };
    },
  };
  assert.equal(await liveRunsOnDisk(store, "agent-a", DISK), 4, "b-names-a, a-plain, a-own and unreadable");
});

test("a disk found there already (Archil's 200 or 409) loses a default token an earlier make failed to remove; a run's token on it stays", async (t) => {
  let failOnce = true;
  const env = await setup(t, { answer: ({ method, path }) => (method === "DELETE" && /\/users\/token$/.test(path) && failOnce ? ((failOnce = false), { status: 500, body: { success: false, error: "try again" } }) : undefined) });
  await assert.rejects(claimOf(env, { agentId: "agent-a" }), (error) => error instanceof ArchilClaimRefused && /default token/.test(error.message));
  assert.equal([...env.control.users.values()].filter((user) => user.nickname === "default").length, 1, "the failed removal left it");
  assert.equal(await agentDiskOf(env.store, "agent-a"), undefined, "no disk stored");
  // A run's token on that disk (a run of another first claim), which is the run's to revoke.
  const made = [...env.control.disks.values()].find((disk) => disk.name.startsWith("agentrun-"));
  env.control.users.set("run-token", { type: "token", token: "run-held", identifier: "run-token", nickname: "agentrun:run-x:1", disk: made.id });
  const again = await claimOf(env, { agentId: "agent-a", runId: "run-a-2" });
  assert.equal(again.disk, made.id, "Archil's 200 names it");
  assert.deepEqual([...env.control.users.values()].filter((user) => user.disk === made.id).map((user) => user.nickname), ["agentrun:run-x:1"], "the default token is gone, the run's stays");
});

test("disk names: an id Archil takes is i-<id>, any other h-<its safe characters>-<24 hex>; no id's name is another's", () => {
  const server = "0123456789ab";
  assert.equal(diskNameOf(server, "agent-a"), "agentrun-0123456789ab-i-agent-a");
  const dotted = diskNameOf(server, "a.b");
  assert.match(dotted, /^agentrun-0123456789ab-h-a_b-[0-9a-f]{24}$/);
  const lookalike = dotted.slice("agentrun-0123456789ab-".length);
  assert.notEqual(diskNameOf(server, lookalike), dotted, "an id spelled as another's hashed part names another disk");
  assert.notEqual(diskNameOf(server, "a_b"), dotted);
  const long = "x".repeat(47);
  assert.match(diskNameOf(server, long), /^agentrun-0123456789ab-h-x{21}-[0-9a-f]{24}$/);
  assert.equal(diskNameOf(server, "x".repeat(46)), `agentrun-0123456789ab-i-${"x".repeat(46)}`);
  for (const id of ["agent-a", "a.b", long]) assert.ok(diskNameOf(server, id).length - "agentrun-0123456789ab-".length <= 48, id);
});

test("no migration: an old row's server-wide diskId is dropped, and an existing agent gets its own disk on its first run, as a new one does", async (t) => {
  const env = await setup(t);
  const OLD = "dsk-0000000000000001";
  await env.store.settings.put(ARCHIL_SETTINGS_KEY, { ...SETTINGS, diskId: OLD });
  assert.deepEqual(await loadArchilSettings(env.store), SETTINGS, "the old disk is no setting");
  assert.equal(await agentDiskOf(env.store, "agent-old"), undefined, "no agent is given it");
  const run = await claimOf(env, { agentId: "agent-old" });
  assert.notEqual(run.disk, OLD, "its own disk, made now");
  assert.ok(!env.control.requests.some((one) => one.path.includes(OLD)), "nothing asked of the old disk");
});

test("the launch names a disk on POST /runs (inline) and POST /agents/{id}/runs: read at Archil first, kept in its record; a missing or other-region disk, or Mode 1, is a 422 with no run made", { timeout: 120_000 }, async (t) => {
  withEnv(t, { ARCHIL_API_KEY: API });
  const control = archilControlFetch({ region: REGION, strict: true, disks: SEEDED });
  const { api, store } = await serve(t, { runner: false, archilControl: { baseUrl: control.baseUrl, fetch: control.fetch } });
  const inline = (extra = {}) => ({ external: { source: "grep", kind: "expert", id: "7", version: 1 }, definition: { name: "Expert 7", instructions: "Answer.", skills: [], tools: [] }, input: { content: "Hi" }, ...extra });
  const runs = async () => (await store.runs.list({})).length;
  const off = await api("POST", "/runs", inline({ archil_disk: { disk_id: CUSTOMER } }));
  assert.deepEqual([off.status, off.body.error?.fields?.[0]?.field], [422, "archil_disk"], JSON.stringify(off.body));
  await saveArchilSettings(store, SETTINGS);
  // Refused at the launch, before any run is made, in the claim's words.
  for (const [disk, words] of [[MISSING, `Archil has no disk ${MISSING} in region ${REGION}`], [ELSEWHERE, `The disk ${ELSEWHERE} is in region aws-eu-west-1, and this server's Archil key is for region ${REGION}`]]) {
    const refused = await api("POST", "/runs", inline({ archil_disk: { disk_id: disk } }));
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.equal(refused.body.error.fields[0].field, "archil_disk.disk_id");
    assert.ok(refused.body.error.fields[0].message.startsWith(words), refused.body.error.fields[0].message);
    assert.ok(!JSON.stringify(refused.body).includes(API), "never the key");
  }
  assert.equal(await runs(), 0, "no run made");
  const recordOf = async (runId) => readLaunchBody((await store.runs.launch(runId)).body).archilDisk;
  const named = await api("POST", "/runs", inline({ archil_disk: { disk_id: CUSTOMER } }));
  assert.equal(named.status, 202, JSON.stringify(named.body));
  assert.deepEqual(await recordOf(named.body.run_id), { diskId: CUSTOMER, kind: "launch" }, "the inline launch carries the customer's disk");
  assert.deepEqual(control.requests.filter((one) => one.method === "GET").map((one) => one.path), [`/api/disks/${MISSING}`, `/api/disks/${ELSEWHERE}`, `/api/disks/${CUSTOMER}`], "one read of the disk per launch that names one");
  const agentId = named.body.agent_id;
  const refusedAgentRun = await api("POST", `/agents/${agentId}/runs`, { input: { content: "Hi" }, archil_disk: { disk_id: MISSING } });
  assert.equal(refusedAgentRun.status, 422, JSON.stringify(refusedAgentRun.body));
  assert.equal(await runs(), 1, "still the one run");
  const plain = await api("POST", `/agents/${agentId}/runs`, { input: { content: "Hi" } });
  assert.equal(plain.status, 202, JSON.stringify(plain.body));
  assert.equal(await recordOf(plain.body.run_id), undefined, "no disk yet: the claim makes the agent's");
  await storeAgentDisk(store, agentId, { diskId: "dsk-000000000000aaaa" });
  const later = await api("POST", `/agents/${agentId}/runs`, { input: { content: "Hi" } });
  assert.deepEqual(await recordOf(later.body.run_id), { diskId: "dsk-000000000000aaaa", kind: "agent" }, "the agent's disk, kept as the agent's");
  for (const bad of [{ disk_id: "nope" }, { disk_id: "acme/customer-1" }, { disk_id: CUSTOMER, region: "aws-eu-west-1" }, { disk_id: CUSTOMER, key: API }]) {
    const refused = await api("POST", `/agents/${agentId}/runs`, { input: { content: "Hi" }, archil_disk: bad });
    assert.equal(refused.status, 422, JSON.stringify(bad));
  }
  const view = await api("GET", `/agents/${agentId}/archil`);
  assert.deepEqual([view.status, view.body], [200, { on: true, archil_disk: { disk_id: "dsk-000000000000aaaa" } }]);
  // While the agent's disk is being removed, no run of it starts on that disk; one naming a customer's disk still does.
  await storeAgentDisk(store, agentId, { diskId: "dsk-000000000000aaaa", removing: true });
  const before = await runs();
  const removing = await api("POST", `/agents/${agentId}/runs`, { input: { content: "Hi" } });
  assert.equal(removing.status, 409, JSON.stringify(removing.body));
  assert.equal(removing.body.error.code, "agent_not_runnable");
  assert.match(removing.body.error.message, /disk dsk-000000000000aaaa is being removed/);
  assert.equal(await runs(), before, "no run made");
  const customer = await api("POST", `/agents/${agentId}/runs`, { input: { content: "Hi" }, archil_disk: { disk_id: CUSTOMER } });
  assert.equal(customer.status, 202, JSON.stringify(customer.body));
});

test("a removal marks the disk removing before it counts the live runs, and a refusal gives the disk back; a claim never mounts an agent's disk being removed or removed", async (t) => {
  const env = await setup(t);
  const routes = createArchilRoutes({ store: env.store, sealKey: Buffer.alloc(32), env: { ARCHIL_API_KEY: API }, control: { baseUrl: env.control.baseUrl, fetch: env.control.fetch } });
  const own = await claimOf(env, { agentId: "agent-a" });
  const seen = [];
  const counting = { ...agentOf("agent-a", { archived: true }), liveOn: async () => (seen.push(await agentDiskOf(env.store, "agent-a")), 1) };
  await assert.rejects(archilRoute(routes, "deleteAgentArchil", { agent: counting }), (error) => error instanceof ApiError && error.code === "precondition_failed");
  assert.deepEqual(seen, [{ ...agentA(own.disk), removing: true }], "marked removing while the runs are counted");
  assert.deepEqual(await agentDiskOf(env.store, "agent-a"), agentA(own.disk), "the refusal gives it back");

  // A removal under way (or one whose server stopped mid-way): a claim of a run whose launch recorded the agent's disk,
  // or of one that recorded none, is refused.
  await storeAgentDisk(env.store, "agent-a", { diskId: own.disk, removing: true });
  await assert.rejects(claimOf(env, { agentId: "agent-a", runId: "run-recorded", launch: { diskId: own.disk, kind: "agent" } }), (error) => error instanceof ArchilClaimRefused && /was its agent's, and it is being removed/.test(error.message));
  await assert.rejects(claimOf(env, { agentId: "agent-a", runId: "run-plain" }), (error) => error instanceof ArchilClaimRefused && /is being removed/.test(error.message));
  // The removal called again finishes it. A run whose launch recorded the disk is then refused; one that recorded none
  // makes a new disk.
  assert.deepEqual(await archilRoute(routes, "deleteAgentArchil", { agent: agentOf("agent-a", { archived: true }) }), { on: true, archil_disk: null, removed: { disk_id: own.disk } });
  await assert.rejects(claimOf(env, { agentId: "agent-a", runId: "run-late", launch: { diskId: own.disk, kind: "agent" } }), (error) => error instanceof ArchilClaimRefused && /has been removed/.test(error.message));
  assert.equal(posts(env.control, `/api/disks/${own.disk}/users`).length, 0, "nothing minted on it");
  const fresh = await claimOf(env, { agentId: "agent-a", runId: "run-new" });
  assert.notEqual(fresh.disk, own.disk, "a new disk");
});

test("one agent's disk removals are taken in turn, and each touches the stored row only while it names its own disk: a disk stored since is never forgotten or overwritten", async (t) => {
  const env = await setup(t);
  const routes = createArchilRoutes({ store: env.store, sealKey: Buffer.alloc(32), env: { ARCHIL_API_KEY: API }, control: { baseUrl: env.control.baseUrl, fetch: env.control.fetch } });
  const own = await claimOf(env, { agentId: "agent-a" });
  const NEWER = "dsk-000000000000beef";
  // Two removals at once: the second counts nothing until the first is done.
  let release;
  const gate = new Promise((done) => { release = done; });
  const counted = [];
  const first = archilRoute(routes, "deleteAgentArchil", { agent: { ...agentOf("agent-a", { archived: true }), liveOn: async (disk) => (counted.push(`first ${disk}`), await gate, 0) } });
  const second = archilRoute(routes, "deleteAgentArchil", { agent: { ...agentOf("agent-a", { archived: true }), liveOn: async (disk) => (counted.push(`second ${disk}`), 0) } });
  // The first counts once its store calls are done (slower on Postgres); then the second has time it would use if it did not wait.
  for (const end = Date.now() + 5_000; counted.length === 0 && Date.now() < end; ) await new Promise((done) => setTimeout(done, 10));
  await new Promise((done) => setTimeout(done, 100));
  assert.deepEqual(counted, [`first ${own.disk}`], "the second waits for the first");
  release();
  assert.deepEqual((await first).removed, { disk_id: own.disk });
  assert.deepEqual(await second, { on: true, archil_disk: null, removed: null }, "the second finds the disk gone, and nothing to remove");
  assert.deepEqual(counted, [`first ${own.disk}`]);

  // A disk stored while a removal ran (a run's, after the old row went): the removal's refusal does not put its own back.
  const again = await claimOf(env, { agentId: "agent-a", runId: "run-2" });
  const replacing = { ...agentOf("agent-a", { archived: true }), liveOn: async () => (await storeAgentDisk(env.store, "agent-a", { diskId: NEWER }), 1) };
  await assert.rejects(archilRoute(routes, "deleteAgentArchil", { agent: replacing }), (error) => error instanceof ApiError && error.code === "precondition_failed");
  assert.deepEqual(await agentDiskOf(env.store, "agent-a"), agentA(NEWER), "the newer disk kept, not overwritten");
  assert.ok(env.control.disks.has(again.disk), "nothing deleted on the refusal");
  // forgetAgentDisk forgets only the disk it names.
  await forgetAgentDisk(env.store, "agent-a", again.disk);
  assert.deepEqual(await agentDiskOf(env.store, "agent-a"), agentA(NEWER));
  await forgetAgentDisk(env.store, "agent-a", NEWER);
  assert.equal(await agentDiskOf(env.store, "agent-a"), undefined);
});

/** runDiskOf for run `runId` of `agentId` over the fake control plane (no mount: only the disk the claim resolves). */
const diskFor = ({ store, control, placement }, { agentId, runId, launch, availableMs = 5_000 }) =>
  runDiskOf({ store, agentId, runId, placement, defaultRegion: REGION, ...(launch ? { launch } : {}), availableMs, control: { region: REGION, key: () => API, baseUrl: control.baseUrl, fetch: control.fetch } });

/** An `answer` for the fake that reads every disk as `creating` for its next `state.left` reads. */
const creatingFor = (state) => ({ method, path }) => {
  if (method !== "GET" || !/^\/api\/disks\/dsk-/.test(path) || state.left <= 0) return undefined;
  state.left -= 1;
  return { status: 200, body: { success: true, data: { id: path.split("/").pop(), name: "n", region: REGION, status: "creating" } } };
};

for (const same of [true, false]) test(`first claims in two regions ${same ? "keep both disks with matching ids" : "delete only the losing agent disk with a different id"}`, async (t) => {
  const { store, control } = await setup(t, { disks: [] });
  const region = "aws-us-west-2";
  const winner = archilControlFetch({ region, strict: true });
  const west = { region, key: () => "fake-west", fetch: winner.fetch };
  if (!same) await runDiskOf({ store, agentId: "agent-b", control: west });
  let kept;
  const fetch = async (url, init) => {
    const response = await control.fetch(url, init);
    if (init.method === "POST" && new URL(url).pathname === "/api/disks") {
      kept = await runDiskOf({ store, agentId: "agent-a", runId: "run-west", defaultRegion: REGION, placement: true, control: west });
      assert.equal(control.disks.has(kept.diskId), same);
    }
    return response;
  };
  await assert.rejects(claimOf({ store, placement: true, control: { ...control, fetch } }, { agentId: "agent-a" }), /another disk/);
  assert.deepEqual(await agentDiskOf(store, "agent-a"), { ...agentA(kept.diskId), region });
  assert.ok(winner.disks.has(kept.diskId));
  assert.equal(control.disks.size, same ? 1 : 0);
  assert.deepEqual(await store.settings.all({ prefix: "archil.unused-disk." }), []);
});

test("a first claim accepts the same pending disk from an older runner and records its scope before waiting", async (t) => {
  const { store, control } = await setup(t);
  const key = "archil.agent.agent-a";
  let waiting;
  const fetch = async (url, init) => {
    const response = await control.fetch(url, init);
    if (init.method === "POST" && new URL(url).pathname === "/api/disks") {
      const { data } = await response.clone().json();
      await store.settings.put(key, { diskId: data.diskId, pending: true });
    }
    if (init.method === "GET") waiting = await store.settings.get(key);
    return response;
  };
  const { disk } = await claimOf({ store, placement: true, control: { ...control, fetch } }, { agentId: "agent-a" });
  assert.deepEqual(waiting, { ...agentA(disk), pending: true });
  assert.deepEqual(await store.settings.get(key), agentA(disk));
  assert.equal(posts(control, "/api/disks").length, 1);
});

test("a disk already published by an older runner is never discarded on a later metadata conflict", async (t) => {
  const { store, control } = await setup(t, { disks: [] });
  const key = "archil.agent.agent-a";
  let published;
  const fetch = async (url, init) => {
    const response = await control.fetch(url, init);
    if (init.method === "POST") {
      published = (await response.clone().json()).data.diskId;
      await store.settings.put(key, { diskId: published, pending: true });
    }
    return response;
  };
  const replacement = { ...agentA(CUSTOMER), region: "aws-us-west-2" };
  const settings = { ...store.settings, replaceIf: async (name, ...args) => {
    if (name === key) await store.settings.put(key, replacement);
    return store.settings.replaceIf(name, ...args);
  } };
  await assert.rejects(diskFor({ store: { ...store, settings }, placement: true, control: { ...control, fetch } }, { agentId: "agent-a" }), /another disk/);
  assert.deepEqual(await store.settings.get(key), replacement);
  assert.ok(control.disks.has(published), "the first writer could already have used this disk");
});

test("a disk just made is stored on the agent as pending before the wait for it, so a wait that fails leaves it findable; a claim that finds it waits, then clears the mark", async (t) => {
  const state = { left: 1000 };
  const env = await setup(t, { answer: creatingFor(state) });
  await assert.rejects(diskFor(env, { agentId: "agent-a", runId: "run-1", availableMs: 200 }), (error) => error instanceof ArchilClaimRefused && /can't be made/.test(error.message));
  const left = await agentDiskOf(env.store, "agent-a");
  assert.equal(left?.pending, true, "stored as pending though its wait failed");
  assert.equal(posts(env.control, "/api/disks").length, 1);
  // The next claim finds it pending: it reads the disk (still creating once), waits, then the mark is cleared.
  state.left = 1;
  const reads = () => env.control.requests.filter((one) => one.method === "GET" && one.path === `/api/disks/${left.diskId}`).length;
  const before = reads();
  assert.deepEqual(await diskFor(env, { agentId: "agent-a", runId: "run-2" }), { diskId: left.diskId, kind: "agent" });
  assert.ok(reads() - before >= 2, "it waited: the creating read, then an available one");
  assert.deepEqual(await agentDiskOf(env.store, "agent-a"), agentA(left.diskId), "pending cleared");
  assert.equal(posts(env.control, "/api/disks").length, 1, "no second disk");
  // A ready disk costs one read per claim: is it still there.
  const settled = reads();
  await diskFor(env, { agentId: "agent-a", runId: "run-3" });
  assert.equal(reads(), settled + 1, "a disk not pending costs one read");
  assert.deepEqual(await agentDiskOf(env.store, "agent-a"), agentA(left.diskId), "and no write");
});

test("a stored agent disk Archil no longer has refuses the claim before any file call, naming the disk, its region and the way out; no disk is made in its place", async (t) => {
  const env = await setup(t);
  await storeAgentDisk(env.store, "agent-a", { diskId: MISSING });
  const gone = (error) => error instanceof ArchilClaimRefused && error.message.includes(`Archil has no disk ${MISSING} in region ${REGION}`) && error.message.includes("DELETE /v2/agents/agent-a/archil");
  await assert.rejects(diskFor(env, { agentId: "agent-a", runId: "run-1" }), gone);
  // A run whose launch recorded that disk as its agent's is refused the same way.
  await assert.rejects(diskFor(env, { agentId: "agent-a", runId: "run-2", launch: { diskId: MISSING, kind: "agent" } }), gone);
  // The whole claim: refused before its disk's client is made, so no file call is ever sent to the disk.
  await assert.rejects(claimOf(env, { agentId: "agent-a" }), gone);
  assert.equal(posts(env.control, "/api/disks").length, 0, "no disk made in its place: what was on it is not silently lost");
  assert.deepEqual(await agentDiskOf(env.store, "agent-a"), agentA(MISSING), "the agent keeps its disk row until its owner drops it");
});

test("a stored agent disk in another region than the server's key refuses the claim naming both regions", async (t) => {
  const env = await setup(t);
  await storeAgentDisk(env.store, "agent-a", { diskId: ELSEWHERE });
  await assert.rejects(diskFor(env, { agentId: "agent-a", runId: "run-1" }), (error) => error instanceof ArchilClaimRefused && error.message.includes(`${ELSEWHERE} is in region aws-eu-west-1`) && error.message.includes(`region ${REGION}`));
});

test("a run with no launch disk keeps its agent's disk on its first claim: a reopened run mounts that disk, or is refused once it was removed, never another", async (t) => {
  const env = await setup(t);
  const routes = createArchilRoutes({ store: env.store, sealKey: Buffer.alloc(32), env: { ARCHIL_API_KEY: API }, control: { baseUrl: env.control.baseUrl, fetch: env.control.fetch } });
  const first = await diskFor(env, { agentId: "agent-a", runId: "run-r" });
  assert.deepEqual(await env.store.settings.get(`${ARCHIL_SETTINGS_KEY}.run.run-r`), { diskId: first.diskId }, "kept for the run");
  assert.deepEqual(await diskFor(env, { agentId: "agent-a", runId: "run-r" }), first, "the reopened run mounts it");
  // The disk is removed and the agent's next run makes another; the reopened run is refused, the new run mounts the new one.
  await archilRoute(routes, "deleteAgentArchil", { agent: agentOf("agent-a", { archived: true }) });
  const other = await diskFor(env, { agentId: "agent-a", runId: "run-s" });
  assert.notEqual(other.diskId, first.diskId);
  await assert.rejects(diskFor(env, { agentId: "agent-a", runId: "run-r" }), (error) => error instanceof ArchilClaimRefused && /has been removed/.test(error.message));
  assert.deepEqual(await diskFor(env, { agentId: "agent-a", runId: "run-s" }), other);
});

test("a run given something its giver was not told may stay in files is put on no first disk, and none is made for it", async (t) => {
  const env = await setup(t), asked = [];
  const untold = (answer) => async () => (asked.push(answer), answer);
  await assert.rejects(claimOf(env, { agentId: "agent-a", runId: "run-g", untold: untold(true) }), (error) => error instanceof ArchilClaimRefused && /not told that it may stay there: start a new run/.test(error.message));
  assert.deepEqual([posts(env.control, "/api/disks"), await env.store.settings.get(`${ARCHIL_SETTINGS_KEY}.run.run-g`)], [[], undefined]);
  await claimOf(env, { agentId: "agent-a", runId: "run-h", untold: untold(false) });
  // On its disk already, it goes on there.
  await claimOf(env, { agentId: "agent-a", runId: "run-h", untold: untold(true) });
  assert.deepEqual(asked, [true, false]);
});

test("the remove route keeps a pending disk's mark while it counts the live runs, and a refused removal restores it", async (t) => {
  const env = await setup(t);
  const routes = createArchilRoutes({ store: env.store, sealKey: Buffer.alloc(32), env: { ARCHIL_API_KEY: API }, control: { baseUrl: env.control.baseUrl, fetch: env.control.fetch } });
  await storeAgentDisk(env.store, "agent-a", { diskId: CUSTOMER, pending: true });
  const seen = [];
  const counting = { ...agentOf("agent-a", { archived: true }), liveOn: async () => (seen.push(await agentDiskOf(env.store, "agent-a")), 1) };
  await assert.rejects(archilRoute(routes, "deleteAgentArchil", { agent: counting }), (error) => error instanceof ApiError && error.code === "precondition_failed");
  assert.deepEqual(seen, [{ ...agentA(CUSTOMER), removing: true, pending: true }], "removing, still pending");
  assert.deepEqual(await agentDiskOf(env.store, "agent-a"), { ...agentA(CUSTOMER), pending: true }, "restored with its mark");
});
