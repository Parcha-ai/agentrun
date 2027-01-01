// A workspace's own Archil disk (workspace/workspace-disk.ts, GET and POST /v2/workspace/disk through archil-routes.ts):
// made on request, named for the server and the workspace, stored on the workspace, and laid out as wt/ repos/ desk/
// agents/<agent>/, each instruction file made only where none is, so an ensure asked again keeps what people wrote. Over
// the fake control plane (archil-control-fake.mjs, a fetch with no port) and the fake disk (fixtures/archil-fake.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentDiskOf, launchDiskHolder, saveArchilSettings, serverIdOf, workspaceOfDisk } from "../dist/archil-settings.js";
import { ArchilClaimRefused } from "../dist/workspace/archil-claim.js";
import { runDiskOf } from "../dist/workspace/run-disk.js";
import { archilRoute, createArchilRoutes } from "../dist/archil-routes.js";
import { ApiError } from "../dist/errors.js";
import { launchBody } from "../dist/run-launch.js";
import { paneDiskOf } from "../dist/workspace/pane-folder.js";
import { agentFolderKey, agentInstructionsKey, DESK_INSTRUCTIONS, DESK_SEED, ensureWorkspaceDisk, workspaceDiskKey, workspaceDiskNameOf, workspaceDiskOf } from "../dist/workspace/workspace-disk.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { storeOn } from "./store-helpers.mjs";

const API = "fake-archil-account-key-0002";
const DEFAULT_KEY = "fake-default-account";
const REGION = "aws-us-east-1";
const SETTINGS = { region: REGION, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };

/** The store in Archil mode, the fake control plane, and one fake disk per disk id the routes open. */
async function setup(t, fakeOptions = {}, { archil = true } = {}) {
  const { store } = await storeOn(t);
  if (archil) await saveArchilSettings(store, SETTINGS);
  const control = archilControlFetch({ region: REGION, strict: true, ...fakeOptions });
  const disks = new Map();
  const makeDisk = (options) => {
    if (!disks.has(options.disk)) disks.set(options.disk, Object.assign(new FakeArchilDisk(), { id: options.disk }));
    return disks.get(options.disk);
  };
  const routes = createArchilRoutes({ store, sealKey: Buffer.alloc(32), env: { ARCHIL_API_KEY: API }, control: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk, goneMs: 40 } });
  const call = (name, workspace, agents = []) => archilRoute(routes, name, { workspace: { name: workspace, agents: async () => agents } });
  return { store, control, disks, routes, call };
}

const text = (disk, key) => Buffer.from(disk.files.get(key)).toString("utf8");

test("legacy disk rows read in the default region with the scope of their row, without a migration", async (t) => {
  const { store } = await storeOn(t);
  const region = "gcp-us-central1";
  const diskId = "dsk-1234567890abcdef";
  const agent = { diskId, pending: true, removing: true };
  const workspace = { diskId, pending: true };
  await store.settings.put("archil.agent.notes", agent);
  await store.settings.put("archil.workspace-disk", workspace);
  assert.deepEqual(await agentDiskOf(store, "notes", region), { ...agent, region, scope: { kind: "agent", id: "notes" } });
  assert.deepEqual(await workspaceDiskOf(store, null, region), { ...workspace, region, scope: { kind: "workspace", id: null } });
  assert.deepEqual(await store.settings.get("archil.agent.notes"), agent);
  assert.deepEqual(await store.settings.get("archil.workspace-disk"), workspace);
  await store.settings.put("archil.workspace-disk", { diskId, region, scope: { kind: "workspace", id: "other" } });
  await assert.rejects(workspaceDiskOf(store, null, region, true), (error) =>
    error instanceof ApiError && error.status === 503 && /archil\.workspace-disk/.test(error.message) && /different scope/.test(error.message));
  await store.settings.put("archil.agent.notes", { diskId, region: "" });
  await assert.rejects(agentDiskOf(store, "notes", region, true), (error) =>
    error instanceof ApiError && error.status === 503 && /archil\.agent\.notes/.test(error.message) && /no usable region/.test(error.message));
});

test("placement creates the workspace disk in its own account, and retries and files keep using that account", async (t) => {
  const { store } = await storeOn(t);
  const env = {
    AGENTRUN_ARCHIL_REGION: "gcp-us-central1", ARCHIL_API_KEY: DEFAULT_KEY,
    AGENTRUN_ARCHIL_PLACEMENT: "workspace=aws-us-east-1",
  };
  // The launcher supplies regional keys as non-enumerable properties.
  Object.defineProperty(env, "ARCHIL_API_KEY_AWS_US_EAST_1", { value: API, configurable: true });
  const fake = archilControlFetch({ region: REGION, strict: true });
  const disk = new FakeArchilDisk();
  const hosts = [], files = [];
  const routes = createArchilRoutes({ store, sealKey: Buffer.alloc(32), env, control: {
    fetch: (url, init) => { hosts.push(new URL(url).host); return fake.fetch(url, init); },
    makeDisk: (options) => { files.push([options.region, options.s3BaseUrl, options.key()]); return disk; },
  } });
  const first = await routes.ensureWorkspaceDisk("team-a", []);
  const diskId = first.workspace_disk.disk_id;
  assert.equal(first.workspace_disk.region, REGION);
  assert.deepEqual(await store.settings.get("archil.workspace-disk.team-a"), { diskId, region: REGION, scope: { kind: "workspace", id: "team-a" } });
  // The server can stop between publishing the disk and seeing it become available.
  await store.settings.put("archil.workspace-disk.team-a", { diskId, region: REGION, scope: { kind: "workspace", id: "team-a" }, pending: true });
  delete env.AGENTRUN_ARCHIL_PLACEMENT;
  assert.ok(!Object.hasOwn((await routes.workspaceDiskView("team-a")).workspace_disk, "region"), "a regional key alone does not opt in to the placement view");
  const again = await routes.ensureWorkspaceDisk("team-a", []);
  assert.equal(again.made, false);
  assert.equal(again.workspace_disk.disk_id, diskId);
  assert.deepEqual(await store.settings.get("archil.workspace-disk.team-a"), { diskId, region: REGION, scope: { kind: "workspace", id: "team-a" } });
  assert.ok(!Object.hasOwn(again.workspace_disk, "region"));
  env.AGENTRUN_ARCHIL_PLACEMENT = "workspace=gcp-us-central1";
  const region = await routes.checkLaunchDisk(diskId, { launch: { workspace: "team-a" } });
  assert.equal(region, REGION, "a named workspace disk pins its region for the claim and cleanup");
  const note = `${agentFolderKey("notes")}/learning/notes.md`;
  await disk.putObject(note, Buffer.from("keep"));
  await routes.removeRunFolder("notes", "run-a", { diskId, region });
  assert.equal(text(disk, note), "keep", "the workspace's learning directory is user content");
  const folder = (await routes.workspaceDiskFiles("team-a"))("desk");
  assert.equal(Buffer.from(await folder.read("AGENTS.md")).toString(), DESK_SEED);
  assert.deepEqual([...new Set(hosts)], ["control.green.us-east-1.aws.prod.archil.com"]);
  assert.deepEqual([...new Set(fake.requests.map((request) => request.authorization))], [`Bearer ${API}`]);
  assert.deepEqual(files, Array(4).fill([REGION, SETTINGS.s3Url, API]));
  delete env.ARCHIL_API_KEY_AWS_US_EAST_1;
  const before = hosts.length;
  await assert.rejects(routes.ensureWorkspaceDisk("team-a", []), (error) => error.code === "unavailable" && /ARCHIL_API_KEY_AWS_US_EAST_1/.test(error.message));
  assert.equal(hosts.length, before, "a missing regional key never sends the default key");
});

test("workspace placement alone shows the stored GCP region even when new disks go to AWS", async (t) => {
  const { store } = await storeOn(t);
  const region = "gcp-us-central1", diskId = "dsk-1234567890abcdef";
  const env = { AGENTRUN_ARCHIL_REGION: region, ARCHIL_API_KEY: DEFAULT_KEY, AGENTRUN_ARCHIL_PLACEMENT: "workspace=aws-us-east-1" };
  const control = archilControlFetch({ region, strict: true, disks: [{ id: diskId }] });
  const routes = createArchilRoutes({ store, sealKey: Buffer.alloc(32), env, control: { fetch: control.fetch, makeDisk: () => new FakeArchilDisk() } });
  await store.settings.put(workspaceDiskKey(null), { diskId, region, scope: { kind: "workspace", id: null } });
  const read = await routes.workspaceDiskView(null);
  assert.equal(read.workspace_disk.region, region);
  assert.equal(control.requests.length, 0);
  const again = await routes.ensureWorkspaceDisk(null, []);
  assert.equal(again.made, false);
  assert.deepEqual(again.workspace_disk, read.workspace_disk);
});

test("a concurrent first ensure in another region cannot replace the first workspace disk record", async (t) => {
  const { store, control } = await setup(t);
  const first = { diskId: "dsk-1234567890abcdef", region: "gcp-us-central1", scope: { kind: "workspace", id: "team-a" } };
  const fetch = async (url, init) => {
    const response = await control.fetch(url, init);
    if (init.method === "POST" && new URL(url).pathname === "/api/disks") await store.settings.put(workspaceDiskKey("team-a"), first);
    return response;
  };
  await assert.rejects(ensureWorkspaceDisk({ placement: true, store, workspace: "team-a", agents: [],
    control: { region: REGION, key: () => API, fetch }, disk: () => new FakeArchilDisk(),
  }), /another disk/);
  assert.deepEqual(await workspaceDiskOf(store, "team-a"), first);
  assert.equal(control.disks.size, 0, "the losing account gets its disk slot back");
});

for (const [status, same] of [[200, false], [409, false], [409, true]]) {
  test(`a workspace ensure that loses placement after an interrupted create (${status}, ${same ? "matching" : "different"} id)`, async (t) => {
    let winner;
    const { store, control } = await setup(t, { answer: ({ method, path }) => {
      if (!winner && method === "DELETE" && path.endsWith("/users/token")) return { status: 503, body: { error: "try later" } };
      if (winner && method === "POST" && status === 409) return { status, body: {} };
    } });
    const fetch = async (url, init) => {
      const response = await control.fetch(url, init);
      if (winner && init.method === "POST") {
        assert.equal(response.status, status);
        await store.settings.put(workspaceDiskKey("team-a"), winner);
      }
      return response;
    };
    const ensure = () => ensureWorkspaceDisk({ placement: true, store, workspace: "team-a", agents: [], defaultRegion: REGION,
      control: { region: REGION, key: () => API, fetch }, disk: () => new FakeArchilDisk(),
    });
    await assert.rejects(ensure(), /try later/);
    const [id] = control.disks.keys();
    assert.ok(id);
    assert.equal(await workspaceDiskOf(store, "team-a"), undefined);
    winner = { diskId: same ? id : "dsk-abcdef1234567890", region: "aws-us-west-2", scope: { kind: "workspace", id: "team-a" } };
    await assert.rejects(ensure(), /another disk/);
    assert.deepEqual(await workspaceDiskOf(store, "team-a"), winner);
    assert.equal(control.disks.has(id), same);
    assert.equal(control.requests.some(r => r.method === "DELETE" && r.path === `/api/disks/${id}`), !same);
  });
}

test("a workspace ensure leaves a losing disk that another workspace has bound for launches", async t => {
  const { store, control } = await setup(t);
  let bound;
  const fetch = async (url, init) => {
    const response = await control.fetch(url, init);
    if (init.method === "POST" && new URL(url).pathname === "/api/disks") {
      bound = (await response.clone().json()).data.diskId;
      assert.equal(await launchDiskHolder(store, bound, "team-b"), "yours");
      await store.settings.put(workspaceDiskKey("team-a"), { diskId: "dsk-1234567890abcdef" });
    }
    return response;
  };
  await assert.rejects(ensureWorkspaceDisk({ placement: true, store, workspace: "team-a", agents: [], defaultRegion: REGION,
    control: { region: REGION, key: () => API, fetch }, disk: () => new FakeArchilDisk(),
  }), /another disk/);
  assert.ok(control.disks.has(bound));
  assert.deepEqual(await store.settings.all({ prefix: "archil.unused-disk." }), []);
});

test("immediate cleanup reports an error if the workspace publishes the disk during its deletion", async t => {
  const { store, control } = await setup(t);
  const key = workspaceDiskKey("team-a");
  const log = [];
  t.mock.method(console, "error", line => log.push(line));
  let id;
  const fetch = async (url, init) => {
    if (init.method === "DELETE" && url.endsWith(`/disks/${id}`)) await store.settings.put(key, { diskId: id, pending: true });
    const response = await control.fetch(url, init);
    if (init.method === "POST" && new URL(url).pathname === "/api/disks") {
      id = (await response.clone().json()).data.diskId;
      await store.settings.put(key, { diskId: "dsk-1234567890abcdef" });
    }
    return response;
  };
  await assert.rejects(ensureWorkspaceDisk({ placement: true, store, workspace: "team-a", agents: [], defaultRegion: REGION,
    control: { region: REGION, key: () => API, fetch }, disk: () => new FakeArchilDisk(),
  }), /another disk/);
  assert.equal(control.disks.size, 0);
  assert.deepEqual(await store.settings.get(key), { diskId: id, pending: true });
  assert.deepEqual(log.map(line => line.replace(/^at=\S+ /, "")), [`event=archil_published_disk_deleted diskId=${id} region=${REGION} level=error`]);
});

test("when Archil refuses to remove a losing disk the store keeps its account and scope for cleanup", async (t) => {
  const { store, control } = await setup(t, { answer: ({ method, path }) =>
    method === "DELETE" && /^\/api\/disks\/dsk-[a-f0-9]+$/.test(path) ? { status: 503, body: { error: "try later" } } : undefined });
  const scope = { kind: "workspace", id: "team-a" };
  const winner = { diskId: "dsk-1234567890abcdef", region: "aws-us-west-2", scope };
  const fetch = async (url, init) => {
    const response = await control.fetch(url, init);
    if (init.method === "POST") await store.settings.put(workspaceDiskKey(scope.id), winner);
    return response;
  };
  await assert.rejects(ensureWorkspaceDisk({ placement: true, store, workspace: scope.id, agents: [], defaultRegion: REGION,
    control: { region: REGION, key: () => API, fetch }, disk: () => new FakeArchilDisk(),
  }), /try later/);
  assert.deepEqual(await workspaceDiskOf(store, scope.id), winner);
  const [diskId] = control.disks.keys();
  assert.ok(diskId);
  assert.deepEqual(await store.settings.get(`archil.unused-disk.${REGION}.${diskId}`), { diskId, region: REGION, scope });
});

test("a failed cleanup record preserves the original Archil delete error", async (t) => {
  const { store, control } = await setup(t, { answer: ({ method, path }) =>
    method === "DELETE" && /^\/api\/disks\/dsk-[a-f0-9]+$/.test(path) ? { status: 503, body: { error: "try later" } } : undefined });
  const settings = { ...store.settings, putIfAbsent: async (name, value) => {
    if (name.startsWith("archil.unused-disk.")) throw new Error("store offline");
    if (name === workspaceDiskKey(null)) await store.settings.put(name, { diskId: "dsk-1234567890abcdef" });
    return store.settings.putIfAbsent(name, value);
  } };
  await assert.rejects(ensureWorkspaceDisk({ placement: true, store: { settings, runs: store.runs }, workspace: null, agents: [],
    control: { region: REGION, key: () => API, fetch: control.fetch }, disk: () => new FakeArchilDisk(),
  }), (error) => {
    assert.match(error.message, /store offline/);
    assert.equal(error.cause.cause?.status, 503);
    assert.match(error.cause.cause.message, /try later/);
    return true;
  });
});

test("losing the reply to the workspace disk write leaves the published disk available for retry", async (t) => {
  const { store, control, routes } = await setup(t);
  const key = workspaceDiskKey("team-a");
  const settings = { ...store.settings, putIfAbsent: async (name, value) => {
    const result = await store.settings.putIfAbsent(name, value);
    if (name === key) throw new Error("lost the reply");
    return result;
  } };
  await assert.rejects(ensureWorkspaceDisk({ placement: true, store: { settings }, workspace: "team-a", agents: [], defaultRegion: REGION,
    control: { region: REGION, key: () => API, fetch: control.fetch }, disk: () => new FakeArchilDisk(),
  }), /lost the reply/);
  const { diskId } = await store.settings.get(key);
  assert.ok(control.disks.has(diskId));
  assert.equal((await routes.ensureWorkspaceDisk("team-a", [])).workspace_disk.disk_id, diskId);
});

test("a concurrent legacy workspace writer can finish its published disk when the other writer has a different default region", async (t) => {
  const { store, control, routes: original } = await setup(t);
  const key = workspaceDiskKey(null);
  let first;
  const fetch = async (url, init) => {
    const response = await control.fetch(url, init);
    if (init.method === "POST" && new URL(url).pathname === "/api/disks") {
      const { data } = await response.clone().json();
      first = { diskId: data.diskId, pending: true };
      await store.settings.put(key, first);
    }
    return response;
  };
  const routes = createArchilRoutes({ store, sealKey: Buffer.alloc(32), control: { fetch, makeDisk: () => new FakeArchilDisk() },
    env: { AGENTRUN_ARCHIL_REGION: "gcp-us-central1", AGENTRUN_ARCHIL_PLACEMENT: "workspace=aws-us-east-1", ARCHIL_API_KEY_AWS_US_EAST_1: API } });
  await assert.rejects(routes.ensureWorkspaceDisk(null, []), /another disk/);
  assert.deepEqual(await store.settings.get(key), first);
  assert.ok(control.disks.has(first.diskId), "the legacy writer already published this disk in its own default region");
  assert.deepEqual(await store.settings.all({ prefix: "archil.unused-disk." }), []);
  assert.equal((await original.ensureWorkspaceDisk(null, [])).workspace_disk.disk_id, first.diskId);
});

test("a workspace's disk is none until it is asked for, then made once, named for the server and the workspace, and laid out", async (t) => {
  const env = await setup(t);
  assert.deepEqual(await env.call("getWorkspaceDisk", "team-a"), { on: true, workspace_disk: null });
  assert.equal(env.control.requests.length, 0, "a read makes nothing and asks Archil nothing");

  const ensured = await env.call("ensureWorkspaceDisk", "team-a", ["agent-a", "agent-b"]);
  const name = workspaceDiskNameOf(await serverIdOf(env.store), "team-a");
  assert.match(name, /^agentrun-[0-9a-f]{12}-w-team-a$/);
  const [made] = [...env.control.disks.values()].filter((disk) => disk.name === name);
  assert.ok(made, "the disk is made under the workspace's name");
  assert.deepEqual(ensured, {
    on: true,
    workspace_disk: { disk_id: made.id, pending: false, folders: ["wt/", "repos/", "desk/", "agents/"], desk: DESK_INSTRUCTIONS, agents: ["agent-a", "agent-b"].map((agent_id) => ({ agent_id, folder: `${agentFolderKey(agent_id)}/`, instructions: agentInstructionsKey(agent_id) })) },
    made: true,
    created: [DESK_INSTRUCTIONS, agentInstructionsKey("agent-a"), agentInstructionsKey("agent-b")],
  });
  assert.ok(!JSON.stringify(ensured).includes(API), "never a key");
  assert.deepEqual(await workspaceDiskOf(env.store, "team-a"), { diskId: made.id, region: REGION, scope: { kind: "workspace", id: "team-a" } });

  const disk = env.disks.get(made.id);
  for (const folder of ["wt", "repos", "desk", "agents", agentFolderKey("agent-a"), agentFolderKey("agent-b")]) assert.ok(disk.dirs.has(folder), `${folder}/ is there`);
  assert.equal(text(disk, DESK_INSTRUCTIONS), DESK_SEED);
  assert.match(text(disk, agentInstructionsKey("agent-a")), /^# Instructions for agent-a\n/);
  assert.deepEqual(await env.call("getWorkspaceDisk", "team-a", ["agent-b", "agent-a"]), { on: true, workspace_disk: ensured.workspace_disk });
});

test("asked again, the ensure makes no new disk and replaces no file people edited; an agent made since gets its folder", async (t) => {
  const env = await setup(t);
  const first = await env.call("ensureWorkspaceDisk", "team-a", ["agent-a"]);
  const disk = env.disks.get(first.workspace_disk.disk_id);
  await disk.putObject(DESK_INSTRUCTIONS, Buffer.from("Use pnpm.\n"));
  await disk.putObject(agentInstructionsKey("agent-a"), Buffer.from("You own billing.\n"));
  const makes = () => env.control.requests.filter((one) => one.method === "POST" && one.path === "/api/disks").length;
  const before = makes();

  const again = await env.call("ensureWorkspaceDisk", "team-a", ["agent-a", "agent-c"]);
  assert.equal(makes(), before, "no disk is made again: the stored one is used");
  assert.equal(again.made, false);
  assert.equal(again.workspace_disk.disk_id, first.workspace_disk.disk_id);
  assert.deepEqual(again.created, [agentInstructionsKey("agent-c")]);
  assert.equal(text(disk, DESK_INSTRUCTIONS), "Use pnpm.\n");
  assert.equal(text(disk, agentInstructionsKey("agent-a")), "You own billing.\n");
});

test("two workspaces get two disks, and the requests with no workspace a third; no name is another's or an agent's", async (t) => {
  const env = await setup(t);
  const a = await env.call("ensureWorkspaceDisk", "team-a");
  const b = await env.call("ensureWorkspaceDisk", "team-b");
  const none = await env.call("ensureWorkspaceDisk", null);
  assert.equal(new Set([a, b, none].map((one) => one.workspace_disk.disk_id)).size, 3);
  assert.equal(workspaceDiskKey(null), "archil.workspace-disk");
  assert.equal(workspaceDiskKey("team-a"), "archil.workspace-disk.team-a");
  const id = "0123456789ab";
  assert.equal(workspaceDiskNameOf(id, null), `agentrun-${id}-ws`);
  assert.match(workspaceDiskNameOf(id, "acme:prod.eu"), new RegExp(`^agentrun-${id}-x-acme_prod_eu-[0-9a-f]{24}$`));
  assert.notEqual(workspaceDiskNameOf(id, "acme:prod"), workspaceDiskNameOf(id, "acme_prod"), "a workspace with a colon is hashed, never the one with an underscore");
});

test("an ensure cut off while it waits for the disk leaves it stored as pending, and the next one finishes it with no new make", async (t) => {
  const env = await setup(t);
  // Archil reads the new disk as `creating` until `ready`.
  let ready = false;
  const slow = async (url, init) => {
    const answer = await env.control.fetch(url, init);
    const path = new URL(url).pathname;
    if (ready || init?.method !== "GET" || !/^\/api\/disks\/dsk-[0-9a-f]{16}$/.test(path)) return answer;
    const body = await answer.json();
    return Response.json({ ...body, data: { ...body.data, status: "creating" } }, { status: answer.status });
  };
  const control = { region: REGION, key: () => API, baseUrl: env.control.baseUrl, fetch: slow };
  const disk = (id) => Object.assign(new FakeArchilDisk(), { id });
  await assert.rejects(ensureWorkspaceDisk({ store: env.store, workspace: "team-a", agents: [], control, disk, availableMs: 50 }), /can't be made or read in region aws-us-east-1/);
  const stored = await workspaceDiskOf(env.store, "team-a");
  assert.equal(stored?.pending, true, "stored as pending while Archil reads it creating");
  assert.deepEqual(await env.call("getWorkspaceDisk", "team-a"), { on: true, workspace_disk: { disk_id: stored.diskId, pending: true, folders: ["wt/", "repos/", "desk/", "agents/"], desk: DESK_INSTRUCTIONS, agents: [] } });
  const makes = () => env.control.requests.filter((one) => one.method === "POST" && one.path === "/api/disks").length;
  assert.equal(makes(), 1);
  ready = true;
  const again = await ensureWorkspaceDisk({ store: env.store, workspace: "team-a", agents: [], control, disk });
  assert.equal(again.diskId, stored.diskId);
  assert.equal(makes(), 1, "the stored disk is waited for, never made again");
  assert.deepEqual(await workspaceDiskOf(env.store, "team-a"), { diskId: stored.diskId, region: REGION, scope: { kind: "workspace", id: "team-a" } }, "pending cleared once Archil reads it available");
});

test("a workspace's disk is its own: another workspace, or a request with none, that names it in archil_disk is refused at the launch check and the claim", async (t) => {
  const env = await setup(t);
  const ours = (await env.call("ensureWorkspaceDisk", "team-a")).workspace_disk.disk_id;
  const theirs = (await env.call("ensureWorkspaceDisk", null)).workspace_disk.disk_id;
  assert.equal(await workspaceOfDisk(env.store, ours), "team-a");
  assert.equal(await workspaceOfDisk(env.store, theirs), null);
  assert.equal(await workspaceOfDisk(env.store, "dsk-0000000000000bad"), undefined);
  assert.equal(await launchDiskHolder(env.store, ours, "team-a"), "yours");
  assert.equal(await launchDiskHolder(env.store, ours, "team-b"), "theirs", "naming it first binds nothing");
  assert.equal(await launchDiskHolder(env.store, ours, null), "theirs");
  assert.equal(await launchDiskHolder(env.store, theirs, null), "yours");
  assert.equal(await launchDiskHolder(env.store, theirs, "team-b"), "theirs");
  assert.equal(await launchDiskHolder(env.store, ours, "team-b"), "theirs", "and still not, asked again");

  await assert.rejects(env.routes.checkLaunchDisk(ours, { launch: { workspace: "team-b" } }), (error) => error instanceof ApiError && error.code === "input_invalid" && /Archil has no disk/.test(JSON.stringify(error.extra)));
  await env.routes.checkLaunchDisk(ours, { launch: { workspace: "team-a" } });

  const control = { region: REGION, key: () => API, baseUrl: env.control.baseUrl, fetch: env.control.fetch };
  const claimStore = { settings: env.store.settings, runs: { list: async () => [], workspace: async () => "team-b" }, agents: { workspace: async () => "team-b" } };
  await assert.rejects(runDiskOf({ store: claimStore, agentId: "agent-b", runId: "run-b", launch: { diskId: ours, kind: "launch" }, control }), (error) => error instanceof ArchilClaimRefused && /Archil has no disk/.test(error.message));
});

test("an ensure whose layout fails keeps the disk the workspace's, and the next one lays it out", async (t) => {
  const env = await setup(t);
  const control = { region: REGION, key: () => API, baseUrl: env.control.baseUrl, fetch: env.control.fetch };
  const failing = Object.assign(new FakeArchilDisk(), { putObject: async () => { throw Object.assign(new Error("the disk's endpoint was not reached"), { status: 503 }); } });
  await assert.rejects(ensureWorkspaceDisk({ store: env.store, workspace: "team-a", agents: [], control, disk: () => failing }), /could not be laid out: the disk's endpoint was not reached\. Ask again: what is there is kept\./);
  const stored = await workspaceDiskOf(env.store, "team-a");
  assert.ok(stored, "the made disk is the workspace's even though its layout failed");
  const again = await env.call("ensureWorkspaceDisk", "team-a");
  assert.equal(again.workspace_disk.disk_id, stored.diskId);
  assert.deepEqual(again.created, [DESK_INSTRUCTIONS]);
});

test("Archil off, and the plan's disk limit, are 412 in words; nothing is stored", async (t) => {
  const off = await setup(t, {}, { archil: false });
  assert.deepEqual(await off.call("getWorkspaceDisk", "team-a"), { on: false, workspace_disk: null });
  await assert.rejects(off.call("ensureWorkspaceDisk", "team-a"), (error) => error instanceof ApiError && error.code === "precondition_failed" && /Archil is off on this server/.test(error.message));

  const full = await setup(t, { limit: 0, limitWords: "Your plan allows 3 disks per region" });
  await assert.rejects(full.call("ensureWorkspaceDisk", "team-a"), (error) => error instanceof ApiError && error.code === "precondition_failed" && /plan allows 3 disks/.test(error.message) && !error.message.includes(API));
  assert.equal(await workspaceDiskOf(full.store, "team-a"), undefined);
});

test("the route needs the workspace the dispatch names", async (t) => {
  const env = await setup(t);
  await assert.rejects(archilRoute(env.routes, "getWorkspaceDisk", {}), (error) => error instanceof ApiError && error.code === "not_found");
});

// DELETE /v2/workspace/disk.

/** The delete as the dispatch calls it: the workspace, and its agents (archived ones too when asked for all). */
const remove = (env, workspace, { agents = [], archived = [], routes = env.routes } = {}) =>
  archilRoute(routes, "deleteWorkspaceDisk", { workspace: { name: workspace, agents: async (all) => (all ? [...agents, ...archived] : agents) } });
const failsAs = (code, words) => (error) => error instanceof ApiError && error.code === code && words.test(error.message) && !error.message.includes(API);
const deletes = (env) => env.control.requests.filter((one) => one.method === "DELETE" && /^\/api\/disks\/[^/]+$/.test(one.path)).length;
/** The routes over `store` and `fetch`, for a test that watches or breaks one of them. */
const routesOver = (env, { store = env.store, fetch = env.control.fetch, runs, answerMs, settingsEnv = { ARCHIL_API_KEY: API } } = {}) =>
  createArchilRoutes({ store: runs ? { ...store, runs } : store, sealKey: Buffer.alloc(32), env: settingsEnv, control: { baseUrl: env.control.baseUrl, fetch, goneMs: 40, answerMs, makeDisk: () => new FakeArchilDisk() } });
/** A workspace whose disk is made. */
const made = async (t, workspace = "team-a", fakeOptions = {}) => {
  const env = await setup(t, fakeOptions);
  const diskId = (await env.call("ensureWorkspaceDisk", workspace)).workspace_disk.disk_id;
  return { ...env, diskId, key: workspaceDiskKey(workspace) };
};
/** An `answer` for the fake: Archil takes the delete and keeps the disk while `held.on`. */
const keepsDisk = (held) => ({ method, path }) => (held.on && method === "DELETE" && /^\/api\/disks\/[^/]+$/.test(path) ? { status: 200, body: { success: true } } : undefined);

test("delete: the workspace's disk is deleted at Archil and forgotten; a workspace with no disk answers removed null, again and again", async (t) => {
  const env = await setup(t);
  assert.deepEqual(await remove(env, "team-a"), { on: true, workspace_disk: null, removed: null });
  const diskId = (await env.call("ensureWorkspaceDisk", "team-a")).workspace_disk.disk_id;
  assert.deepEqual(await remove(env, "team-a"), { on: true, workspace_disk: null, removed: { disk_id: diskId } });
  assert.equal(env.control.disks.size, 0);
  assert.equal(await env.store.settings.get(workspaceDiskKey("team-a")), undefined);
  assert.deepEqual(await remove(env, "team-a"), { on: true, workspace_disk: null, removed: null });
});

test("delete: a disk whose create was cut off before its row was stored is found by its name; a refusal leaves no row", async (t) => {
  const env = await setup(t);
  const name = workspaceDiskNameOf(await serverIdOf(env.store), "team-a");
  env.control.disks.set("dsk-00000000000000c0", { id: "dsk-00000000000000c0", name, region: REGION, status: "available" });
  await assert.rejects(remove(env, "team-a", { agents: ["agent-a"] }), failsAs("precondition_failed", /agent/));
  assert.equal(await env.store.settings.get(workspaceDiskKey("team-a")), undefined, "changing nothing");
  assert.deepEqual((await remove(env, "team-a")).removed, { disk_id: "dsk-00000000000000c0" });
  assert.equal(env.control.disks.size, 0);
});

test("delete: 412 while the workspace has any agent, archived ones too, a live run on the disk, or a computer holding a folder; nothing changes", async (t) => {
  const env = await made(t);
  const row = await env.store.settings.get(env.key);
  const live = routesOver(env, { runs: {
    list: async () => [{ id: "run-1", state: "parked", agentId: "agent-gone" }],
    launch: async () => ({ body: launchBody({ input: {}, title: "t", place: { mode: "runner" }, archilDisk: { diskId: env.diskId, kind: "launch" } }) }),
  } });
  const unchanged = async (promise, words) => {
    await assert.rejects(promise, failsAs("precondition_failed", words));
    assert.deepEqual(await env.store.settings.get(env.key), row);
    assert.equal(deletes(env), 0);
  };
  await unchanged(remove(env, "team-a", { agents: ["agent-a"] }), /has 1 agent/);
  await unchanged(remove(env, "team-a", { archived: ["agent-old"] }), /has 1 agent/);
  await unchanged(remove(env, "team-a", { routes: live }), /1 live run is on/);
  env.control.disks.get(env.diskId).delegations = [{ clientId: "c1", inodeId: 2, path: "wt/pane-a", isPending: false, isOrphaned: false }];
  await unchanged(remove(env, "team-a"), /holds a folder/);
  env.control.disks.get(env.diskId).delegations[0].isOrphaned = true;
  assert.deepEqual((await remove(env, "team-a")).removed, { disk_id: env.diskId }, "a dead client's hold keeps no disk");
});

test("delete: a delegation list that can't be read is 424, never nobody holds it", async (t) => {
  for (const body of [{ error: "try later" }, { success: true, data: {} }]) {
    const env = await made(t, "team-a", { answer: ({ path }) => (path.endsWith("/delegations") ? { status: body.error ? 503 : 200, body } : undefined) });
    const row = await env.store.settings.get(env.key);
    await assert.rejects(remove(env, "team-a"), failsAs("upstream_failed", /delegations/));
    assert.deepEqual(await env.store.settings.get(env.key), row);
    assert.equal(deletes(env), 0);
  }
});

test("delete: Archil off with no disk stored answers 200, on false and removed null", async (t) => {
  const off = await setup(t, {}, { archil: false });
  assert.deepEqual(await remove(off, "team-a", { agents: ["agent-a"] }), { on: false, workspace_disk: null, removed: null });
  assert.equal(off.control.requests.length, 0);
});

test("delete: Archil off with a disk stored is 412, and no key is 503; the row is left as it is", async (t) => {
  const off = await setup(t, {}, { archil: false });
  const kept = { diskId: "dsk-1234567890abcdef" };
  await off.store.settings.put(workspaceDiskKey("team-a"), kept);
  await assert.rejects(remove(off, "team-a"), failsAs("precondition_failed", /Archil is off/));
  assert.deepEqual(await off.store.settings.get(workspaceDiskKey("team-a")), kept);
  assert.equal(off.control.requests.length, 0);
  const env = await made(t);
  const row = await env.store.settings.get(env.key);
  await assert.rejects(remove(env, "team-a", { routes: routesOver(env, { settingsEnv: {} }) }), failsAs("unavailable", /disk/));
  assert.deepEqual(await env.store.settings.get(env.key), row);
});

test("delete: answers within its limit when Archil does not answer, or another call holds the workspace's turn", { timeout: 20_000 }, async (t) => {
  const env = await made(t);
  const row = await env.store.settings.get(env.key);
  const hangs = (which) => routesOver(env, { answerMs: 200, fetch: async (url, init) => (which(init.method, new URL(url).pathname)
    ? new Promise((_, reject) => (init.signal.aborted ? reject(init.signal.reason) : init.signal.addEventListener("abort", () => reject(init.signal.reason))))
    : env.control.fetch(url, init)) });
  await assert.rejects(remove(env, "team-a", { routes: hangs((method, path) => path.endsWith("/delegations") || /\/api\/disks\/dsk-[0-9a-f]+$/.test(path)) }), failsAs("upstream_failed", /delegations/));
  assert.deepEqual(await env.store.settings.get(env.key), row, "nothing sent, so the mark is off");
  await assert.rejects(remove(env, "team-a", { routes: hangs((method, path) => method !== "GET" || /\/api\/disks\/dsk-[0-9a-f]+$/.test(path)) }), failsAs("upstream_failed", /not confirmed/));
  assert.equal((await env.store.settings.get(env.key)).removing, true);
  const busy = routesOver(env, { answerMs: 200 });
  let release;
  const waits = new Promise((done) => { release = done; });
  const holding = archilRoute(busy, "deleteWorkspaceDisk", { workspace: { name: "team-a", agents: async () => { await waits; return []; } } });
  await assert.rejects(remove(env, "team-a", { routes: busy }), failsAs("unavailable", /still running/));
  release();
  await holding.catch(() => {});
});

test("delete: while the disk is marked, no ensure, launch, claim, pane or file route uses it or takes the mark off", async (t) => {
  const env = await made(t);
  const row = { ...await env.store.settings.get(env.key), removing: true };
  await env.store.settings.put(env.key, row);
  const words = /is being deleted/;
  const control = { region: REGION, key: () => API, baseUrl: env.control.baseUrl, fetch: env.control.fetch };
  for (const placement of [false, true]) {
    await assert.rejects(ensureWorkspaceDisk({ placement, store: env.store, workspace: "team-a", agents: [], defaultRegion: REGION, control, disk: () => new FakeArchilDisk() }), words);
  }
  await assert.rejects(env.call("ensureWorkspaceDisk", "team-a"), failsAs("precondition_failed", words));
  await assert.rejects(env.routes.checkLaunchDisk(env.diskId, { launch: { workspace: "team-a" } }), failsAs("agent_not_runnable", words));
  await assert.rejects(env.routes.checkLaunchDisk(env.diskId, { launch: { workspace: "team-b" } }), (error) => error.code === "input_invalid" && !words.test(JSON.stringify(error.extra)), "another workspace learns nothing");
  const claimStore = { settings: env.store.settings, runs: { list: async () => [], workspace: async () => "team-a" }, agents: { workspace: async () => "team-a" } };
  for (const kind of ["launch", "workspace"]) {
    await assert.rejects(runDiskOf({ store: claimStore, agentId: "agent-a", runId: "run-a", launch: { diskId: env.diskId, kind }, control }), (error) => error instanceof ArchilClaimRefused && words.test(error.message));
  }
  await assert.rejects(paneDiskOf(claimStore, "run-a", "agent-a", REGION), words);
  await assert.rejects(env.routes.workspaceDiskFiles("team-a"), failsAs("unavailable", words));
  await assert.rejects(env.routes.importAgentFolder("team-a", { from_disk: "dsk-00000000000000f0", from_agent_id: "agent-a", runs: ["run-a"], external: { source: "s", kind: "k", id: "1" } }), failsAs("precondition_failed", words));
  assert.deepEqual(await env.store.settings.get(env.key), row);
});

test("delete: an ensure that started before the mark neither clears it nor lays the disk out, on both write paths", async (t) => {
  for (const placement of [false, true]) {
    for (const at of ["create", "wait"]) {
      const env = await setup(t);
      const key = workspaceDiskKey("team-a");
      let marked;
      const fetch = async (url, init) => {
        const response = await env.control.fetch(url, init);
        const path = new URL(url).pathname;
        if (!marked && (at === "create" ? init.method === "POST" && path === "/api/disks" : init.method === "GET" && /^\/api\/disks\/dsk-[0-9a-f]+$/.test(path))) {
          const [diskId] = env.control.disks.keys();
          marked = { ...await env.store.settings.get(key) ?? { diskId }, removing: true };
          await env.store.settings.put(key, marked);
        }
        return response;
      };
      const disk = new FakeArchilDisk();
      await assert.rejects(ensureWorkspaceDisk({ placement, store: env.store, workspace: "team-a", agents: [], defaultRegion: REGION,
        control: { region: REGION, key: () => API, fetch }, disk: () => disk }), /is being deleted/, `${placement} ${at}`);
      assert.deepEqual(await env.store.settings.get(key), marked, `${placement} ${at}`);
      assert.equal(disk.files.size, 0, "nothing written on it");
    }
  }
});

test("delete: marked before the checks; a refusal takes the mark off only while the row still names the same disk", async (t) => {
  const env = await made(t);
  const row = await env.store.settings.get(env.key);
  const other = { diskId: "dsk-1234567890abcdef", removing: true };
  let seen;
  const asking = (then) => archilRoute(env.routes, "deleteWorkspaceDisk", { workspace: { name: "team-a", agents: async () => {
    seen = await env.store.settings.get(env.key);
    await then();
    return ["agent-a"];
  } } });
  await assert.rejects(asking(async () => {}), failsAs("precondition_failed", /agent/));
  assert.deepEqual(seen, { ...row, removing: true }, "marked while the checks run");
  assert.deepEqual(await env.store.settings.get(env.key), row);
  await assert.rejects(asking(() => env.store.settings.put(env.key, other)), failsAs("precondition_failed", /agent/));
  assert.deepEqual(await env.store.settings.get(env.key), other);
});

test("delete: an agent made after the count puts nothing on the disk being deleted, and gets its folder on the next one", async (t) => {
  const env = await made(t);
  const control = { region: REGION, key: () => API, baseUrl: env.control.baseUrl, fetch: env.control.fetch };
  const old = new FakeArchilDisk();
  const claimStore = { settings: env.store.settings, runs: { list: async () => [], workspace: async () => "team-a" }, agents: { workspace: async () => "team-a" } };
  const answer = await archilRoute(env.routes, "deleteWorkspaceDisk", { workspace: { name: "team-a", agents: async () => {
    // Counted: none. The agent is made now, on another server of the same store, before Archil is asked to delete.
    for (const placement of [false, true]) {
      await assert.rejects(ensureWorkspaceDisk({ placement, store: env.store, workspace: "team-a", agents: ["agent-new"], defaultRegion: REGION, control, disk: () => old }), /is being deleted/);
    }
    await assert.rejects(runDiskOf({ store: claimStore, agentId: "agent-new", runId: "run-new", launch: { diskId: env.diskId, kind: "workspace" }, control }), (error) => error instanceof ArchilClaimRefused && /is being deleted/.test(error.message));
    return [];
  } } });
  assert.deepEqual(answer.removed, { disk_id: env.diskId });
  assert.equal(deletes(env), 1);
  const next = await env.call("ensureWorkspaceDisk", "team-a", ["agent-new"]);
  assert.notEqual(next.workspace_disk.disk_id, env.diskId, "a disk of its own, never the deleted one");
});

test("delete: the row goes only once Archil answers the disk is gone; unconfirmed is 424 and stays marked, and the next delete goes on", async (t) => {
  const held = { on: true };
  const env = await made(t, "team-a", { answer: keepsDisk(held) });
  await assert.rejects(remove(env, "team-a"), failsAs("upstream_failed", /not confirmed/));
  assert.equal((await env.store.settings.get(env.key)).removing, true);
  // A delete was sent: nothing after it gives the disk back, a refusal neither.
  await assert.rejects(remove(env, "team-a", { agents: ["agent-new"] }), failsAs("precondition_failed", /agent/));
  assert.equal((await env.store.settings.get(env.key)).removing, true);
  held.on = false;
  assert.deepEqual((await remove(env, "team-a")).removed, { disk_id: env.diskId });
  assert.equal(await env.store.settings.get(env.key), undefined);
});

test("delete: every try that leaves the disk says so in the log, with the workspace, the disk and when the first was sent", async (t) => {
  const held = { on: true };
  const env = await made(t, "team-a", { answer: keepsDisk(held) });
  const lines = [];
  t.mock.method(console, "error", (line) => lines.push(line));
  await assert.rejects(remove(env, "team-a"), failsAs("upstream_failed", /not confirmed/));
  const since = (await env.store.settings.get(env.key)).deleteSentAt;
  assert.ok(Date.now() - Date.parse(since) < 60_000);
  await assert.rejects(remove(env, "team-a"), failsAs("upstream_failed", /not confirmed/));
  held.on = false;
  await remove(env, "team-a");
  assert.equal(lines.length, 2, "one for each unconfirmed try, none for the delete that is done");
  for (const line of lines) for (const part of ["workspace_disk_delete_unconfirmed", "team-a", env.diskId, since]) assert.ok(line.includes(part), `${part} in ${line}`);
});

test("delete: a computer that mounted only a folder many share holds nothing Archil lists, so with no agent and no run the disk goes", async (t) => {
  const env = await made(t);
  env.control.disks.get(env.diskId).delegations = [];
  assert.deepEqual((await remove(env, "team-a")).removed, { disk_id: env.diskId });
});

test("delete: a delete Archil refuses or does not answer is 424 and stays marked; one Archil did though its reply was lost is done", async (t) => {
  const env = await made(t, "team-a", { answer: ({ method, path }) =>
    method === "DELETE" && /^\/api\/disks\/[^/]+$/.test(path) ? { status: 500, body: { error: `refused ${API}` } } : undefined });
  await assert.rejects(remove(env, "team-a"), failsAs("upstream_failed", /refused/));
  assert.equal((await env.store.settings.get(env.key)).removing, true);
  const lost = await made(t);
  const fetch = async (url, init) => {
    const response = await lost.control.fetch(url, init);
    if (init.method === "DELETE") throw new Error("the reply was lost");
    return response;
  };
  assert.deepEqual((await remove(lost, "team-a", { routes: routesOver(lost, { fetch }) })).removed, { disk_id: lost.diskId });
});

test("delete: a disk that reads deleting is not gone, one that reads deleted is; a disk gone after an unconfirmed delete is forgotten", async (t) => {
  let status = "deleting";
  const held = { on: true };
  const env = await made(t, "team-a", { answer: keepsDisk(held) });
  env.control.disks.get(env.diskId).status = status;
  await assert.rejects(remove(env, "team-a"), failsAs("upstream_failed", /not confirmed/));
  env.control.disks.get(env.diskId).status = "deleted";
  assert.deepEqual((await remove(env, "team-a", { agents: ["agent-new"] })).removed, { disk_id: env.diskId }, "Archil has no disk left to keep");
  assert.equal(await env.store.settings.get(env.key), undefined);
});

test("delete: the row is removed only while it still names the deleted disk", async (t) => {
  const env = await made(t);
  const other = { diskId: "dsk-1234567890abcdef" };
  const fetch = async (url, init) => {
    const response = await env.control.fetch(url, init);
    if (init.method === "DELETE") await env.store.settings.put(env.key, other);
    return response;
  };
  await remove(env, "team-a", { routes: routesOver(env, { fetch }) });
  assert.deepEqual(await env.store.settings.get(env.key), other);
});

test("delete: calls for one workspace take turns, with each other and with the ensure", async (t) => {
  const env = await made(t);
  const [first, second, ensured] = await Promise.all([remove(env, "team-a"), remove(env, "team-a"), env.call("ensureWorkspaceDisk", "team-a")]);
  assert.deepEqual(first.removed, { disk_id: env.diskId });
  assert.equal(second.removed, null);
  assert.equal(deletes(env), 1);
  assert.equal(ensured.made, true, "a new disk, made after");
});

test("delete: a workspace deletes its own disk alone, and a request with no workspace the server's own alone", async (t) => {
  const env = await setup(t);
  const disk = {};
  for (const workspace of ["team-a", "team-b", null]) disk[workspace] = (await env.call("ensureWorkspaceDisk", workspace)).workspace_disk.disk_id;
  await remove(env, "team-a");
  assert.deepEqual([...env.control.disks.keys()], [disk["team-b"], disk.null]);
  await assert.rejects(remove(env, null, { agents: ["agent-of-none"] }), failsAs("precondition_failed", /agent/));
  await remove(env, null);
  assert.deepEqual([...env.control.disks.keys()], [disk["team-b"]]);
  assert.equal((await env.store.settings.get(workspaceDiskKey("team-b"))).diskId, disk["team-b"]);
});

for (const agent of [false, true]) test("What the server keeps for an agent lies in a folder of its own.", async t => {
  const { store, control, disks, routes } = await setup(t);
  const { disk_id: diskId } = (await routes.ensureWorkspaceDisk("team", ["one"])).workspace_disk;
  const disk = disks.get(diskId);
  const folder = agentFolderKey("one");
  const name = folder + (agent ? "/source-snapshots/blob" : "/runs/run/sync.json");
  for (const prefix of ["", "server/"]) await disk.putObject(prefix + name, Buffer.from("data"));
  const removing = createArchilRoutes({ store, sealKey: Buffer.alloc(32), env: { ARCHIL_API_KEY: API, AGENTRUN_WORKSPACE_DISK_DELETE_AGENT_FOLDERS: "1" },
    control: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk: () => disk } });
  const remove = () => agent ? removing.removeAgentFolder("one", { diskId }) : removing.removeRunFolder("one", "run", { diskId }, "workspace");
  await store.settings.put("archil.server-files." + diskId, { owned: true });
  const release = disk.delegate("server/" + folder);
  await assert.rejects(remove(), { code: "upstream_failed" });
  release();
  await remove();
  assert.equal(disk.files.has(name), false);
  assert.equal(disk.files.has("server/" + name), false);
});

for (const kind of ["run", "agent", "learning"]) test("What the server keeps for an agent lies in a folder of its own.", async t => {
  const { store, control } = await setup(t);
  const disk = new FakeArchilDisk(), diskId = "dsk-1111111111111111";
  const routes = createArchilRoutes({ store, sealKey: Buffer.alloc(32), env: { ARCHIL_API_KEY: API, AGENTRUN_WORKSPACE_DISK_DELETE_AGENT_FOLDERS: "1" },
    control: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk: () => disk } });
  const dir = agentFolderKey("one");
  const mine = "server/" + dir + "/" + ({ run: "runs/run/recordings/file", agent: "left/file", learning: "learning.exec-out/file" })[kind];
  await disk.putObject(mine, Buffer.from("mine"));
  if (kind === "agent") await store.settings.put("archil.server-files." + diskId, { owner: "attempt" });
  const before = disk.calls.length;
  if (kind === "agent") await routes.removeAgentFolder("one", { diskId });
  else await routes.removeRunFolder("one", "run", { diskId }, kind === "learning" ? "launch" : "agent");
  assert.equal(text(disk, mine), "mine");
  assert.ok(!disk.calls.slice(before).some(c => (c.key ?? c.prefix)?.startsWith("server/")));
});

for (const regional of [true, false]) test("What the server keeps for an agent lies in a folder of its own.", async t => {
  const { store, control, disks, routes } = await setup(t);
  const { disk_id: diskId } = (await routes.ensureWorkspaceDisk("team", ["one"])).workspace_disk;
  const disk = disks.get(diskId), dir = agentFolderKey("one");
  const removing = createArchilRoutes({ store, sealKey: Buffer.alloc(32),
    env: { ARCHIL_API_KEY: API, ...(regional ? { AGENTRUN_ARCHIL_PLACEMENT: "agent=aws-us-east-1" } : {}) },
    control: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk: () => disk } });
  const names = ["source-snapshots/file", "source-snapshots.sync.json", "workspace.exec-out/file", "learning.exec-out/file", "learning/file"];
  for (const name of names) await disk.putObject(dir + "/" + name, Buffer.from("mine"));
  await disk.putObject(dir + "/runs/run/work/file", Buffer.from("work"));
  await removing.removeRunFolder("one", "run", { diskId }, "launch", true);
  assert.equal(disk.files.has(dir + "/runs/run/work/file"), false);
  for (const name of names) assert.equal(text(disk, dir + "/" + name), "mine");
});

for (const agent of [false, true]) test(`A removed ${agent ? "agent" : "run"} folder leaves nothing the server keeps for it.`, async t => {
  const { store, control } = await setup(t);
  const disk = new FakeArchilDisk(), diskId = "dsk-1111111111111111";
  const routes = createArchilRoutes({ store, sealKey: Buffer.alloc(32),
    env: { ARCHIL_API_KEY: API, AGENTRUN_ARCHIL_PLACEMENT: "agent=" + REGION, AGENTRUN_WORKSPACE_DISK_DELETE_AGENT_FOLDERS: "1" },
    control: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk: () => disk } });
  const folder = agentFolderKey("one");
  const name = folder + (agent ? "/home.sync.json" : "/runs/run/sync.json");
  const learning = folder + "/learning/notes";
  const spill = "server/" + folder + "/learning.exec-out/out";
  await disk.putObject(name, Buffer.from("{}"));
  if (!agent) await disk.putObject(learning, Buffer.from("keep"));
  const drop = disk.deleteObject.bind(disk);
  let marked = false;
  disk.deleteObject = async key => {
    if (key === name) {
      await store.runs.diskStep(diskId, "move", "begin", 60_000);
      await store.runs.diskStep(diskId, "move", "own");
      await disk.putObject("server/" + name, disk.files.get(name));
      if (!agent) await disk.putObject(spill, Buffer.from("output"));
      await store.runs.diskStep(diskId, "move", "switch");
      marked = true;
    }
    await drop(key);
  };
  if (agent) await routes.removeAgentFolder("one", { diskId, region: REGION });
  else await routes.removeRunFolder("one", "run", { diskId, region: REGION }, "launch");
  assert.ok(marked);
  assert.equal(disk.files.has(name), false);
  assert.equal(disk.files.has("server/" + name), false);
  if (!agent) {
    assert.equal(disk.files.has(spill), false);
    assert.equal(text(disk, learning), "keep");
  }
});
