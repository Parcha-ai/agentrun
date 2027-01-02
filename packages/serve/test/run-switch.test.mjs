import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes, createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { join } from "node:path";
import { chmodSync, existsSync, lstatSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { API_ONLY_ROUTES, WORKSPACE_ROUTES } from "../dist/api-only.js";
import { AUDIENCE } from "../dist/audience.js";
import { ApiKeys } from "../dist/api-keys.js";
import { readLaunchBody } from "../dist/run-launch.js";
import { takeEarlierFolder } from "../dist/runner/earlier-folder.js";
import { archilClaim } from "../dist/workspace/archil-claim.js";
import { openRunWorkspace } from "../dist/workspace/run-workspace.js";
import { loadArchilSettings, runDiskRegion, agentDiskKey, runDiskKey, saveArchilSettings } from "../dist/archil-settings.js";
import { recordingsKey, runKey, agentKey, serverKey } from "../dist/workspace/paths.js";
import { syncMetaOf } from "../dist/workspace/archil.js";
import { serverFilesKey } from "../dist/store/server-files.js";
import { PgConnection } from "../dist/store/postgres/connection.js";
import { serverStoreOnTarget, postgresOnly } from "./store-target.mjs";
import { ImportDisk } from "./fixtures/import-disk.mjs";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { serve, withEnv } from "./support.mjs";

const region = "aws-us-east-1", old = "dsk-00000000000000a1", agentId = "notes", workspace = "one";
const path = "/v2/workspace/disk/runs/switch";
const request = { agent_id: agentId, run_ids: ["first"] };

test("only the switch joins the two route lists and the operator audience", () => {
  const name = "switchWorkspaceDiskRuns";
  for (const [list, before] of [
    [API_ONLY_ROUTES, "cf9bb648028fd305bcd79a9cdaca5887f6bfafa326e646a955832f3cc7714366"],
    [WORKSPACE_ROUTES, "af945dc0e44671480b63b3e22d6f48f8c2abc46dabb868ee2da3451338b393c8"],
    [Object.keys(AUDIENCE).filter(key => AUDIENCE[key] === "operator"), "96b0b20a994437f8534e71619c5eb90c5e2dc04cf675adc3d5b87bcd41ae659e"],
  ]) {
    assert.ok([...list].includes(name));
    assert.equal(createHash("sha256").update(JSON.stringify([...list].filter(key => key !== name))).digest("hex"), before);
  }
});

async function fixture(t) {
  await serverStoreOnTarget();
  withEnv(t, { ARCHIL_API_KEY: "fake-test-key" }, ["ARCHIL_API_KEY", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_PLACEMENT"]);
  const control = archilControlFetch({ region, strict: true, disks: [{ id: old }] });
  const disks = new Map();
  function disk(id) {
    if (!disks.has(id)) disks.set(id, new ImportDisk(t, disks, id));
    return disks.get(id);
  }
  const scoped = randomBytes(24).toString("hex"), operator = randomBytes(24).toString("hex");
  const server = await serve(t, { runner: false, apiOnly: true, tokens: [{ id: "v2", token: scoped }, { id: "ops", token: operator }],
    workspaceTokens: ["v2"], archilControl: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk: options => disk(options.disk) } });
  const { store } = server;
  await saveArchilSettings(store, { region, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  async function send(url, body, { token = scoped, scope = workspace, caller, method = "POST" } = {}) {
    const res = await fetch(server.url + url, { method, headers: { authorization: "Bearer " + token, "content-type": "application/json",
      ...(scope && { "agentrun-workspace": scope }), ...(caller && { "agentrun-caller": caller }) },
      body: typeof body === "string" ? body : JSON.stringify(body) });
    const text = await res.text();
    let result;
    try { result = JSON.parse(text); } catch { result = text; }
    return { status: res.status, body: result };
  }
  const dst = (await send("/v2/workspace/disk", {})).body.workspace_disk.disk_id;
  const source = disk(old), target = disk(dst);
  await store.agents.create({ id: agentId, name: agentId, workspace }, { id: "rev", kind: "agentic", body: { version: 1, name: "Notes", instructions: "Answer.", skills: [], tools: [] } });
  await store.settings.put(agentDiskKey(agentId), { diskId: old, region });
  async function add(id = "first", external, prepare) {
    await store.runs.create({ id, agentId, revisionId: "rev", workspace }, { body: { input: { content: "Hi" }, place: { mode: "runner" },
      archil_disk: { kind: "agent", disk_id: old, region } } });
    const claim = await store.claim(id, "worker", { leaseMs: 60000 });
    await store.runs.update(claim, { state: "ended", endedAt: Date.now() });
    await store.settings.put(runDiskKey(id), { diskId: old, region });
    await source.putObject(runKey(agentId, id) + "/note", Buffer.from("before"));
    if (prepare) await prepare(source, runKey(agentId, id));
    const reply = await send("/v2/workspace/disk/import", { from_agent_id: agentId, runs: [id], move_id: "move", part: "run", run_id: id,
      ...(external ? { external } : { to_agent_id: agentId }) });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.ok(reply.body.same, JSON.stringify(reply.body));
  }
  async function change(extra) {
    const reply = await send(path, { ...request, ...extra });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    return reply.body.runs[0].status;
  }
  return { store, send, add, source, target, dst, operator, change, control, disk, data: server.data };
}

test("an equal copy becomes the run folder and back restores every record", async t => {
  const { store, add, dst, change } = await fixture(t);
  await add();
  const snapshot = async () => [(await store.runs.launch("first")).body, await store.settings.get(runDiskKey("first")), await store.settings.all({ prefix: "run_folder_copy:first:" })];
  const before = await snapshot();
  assert.equal(await change({ dry: true }), "would_switch");
  assert.deepEqual(await snapshot(), before);
  assert.equal(await change(), "switched");
  assert.deepEqual((await snapshot())[0].archil_disk, { disk_id: dst, kind: "workspace", region });
  assert.equal(await change({ back: true }), "switched");
  assert.deepEqual(await snapshot(), before);
});

const recordings = recordingsKey(agentId, "first");
for (const [name, switched, status, interrupt] of [
  ["beside work", false, "unsupported"],
  ["under server files", true, "unsupported"],
  ["with a failed listing", false, "unreadable", () => { throw new Error("listing failed"); }],
  ["with a repeated listing token", false, "unreadable", token => ({ objects: [], commonPrefixes: [], next: token })],
]) test("recordings " + name + " prevent a switch and its preview", async t => {
  const { store, add, source, target, change } = await fixture(t);
  const folder = serverKey(recordings, switched);
  source.pageSize = 1;
  await add("first", undefined, async () => {
    if (switched) await store.settings.put(serverFilesKey(old), { owned: true, switched: true, done: true });
    await source.putObject(folder + "/empty/", Buffer.alloc(0));
    await source.putObject(folder + "/video/clip.mp4", Buffer.from("clip"));
  });
  assert.equal(existsSync(join(target.root, recordings, "video/clip.mp4")), false);
  if (interrupt) {
    const list = source.listPage.bind(source);
    t.mock.method(source, "listPage", async (prefix, options) => {
      if (prefix === folder + "/" && options.token) return interrupt(options.token);
      return list(prefix, options);
    });
  }
  const records = async () => [await store.runs.launch("first"), await store.settings.get(runDiskKey("first")),
    await store.settings.all({ prefix: "run_folder_copy:first:" })];
  const before = await records();
  for (const options of [{ dry: true }, {}]) {
    assert.equal(await change(options), status);
    assert.deepEqual(await records(), before);
  }
});

test("empty recordings folders allow switching and back ignores recordings", async t => {
  const { add, source, change } = await fixture(t);
  await add();
  await source.putObject(recordings + "/empty/", Buffer.alloc(0));
  assert.equal(await change({ dry: true }), "would_switch");
  assert.equal(await change(), "switched");
  await source.putObject(recordings + "/clip.mp4", Buffer.from("clip"));
  assert.equal(await change({ back: true }), "switched");
});

test("a recording made after a new claim leaves back at worked_since", async t => {
  const { store, add, target, change, dst } = await fixture(t);
  await add();
  assert.equal(await change(), "switched");
  const message = await store.runs.reopen("first", { kind: "steer", body: {} });
  const claim = await store.claim("first", "worker", { leaseMs: 60000 });
  await store.take(claim, message.id);
  await target.putObject(recordings + "/clip.mp4", Buffer.from("clip"));
  await store.runs.update(claim, { state: "ended", endedAt: Date.now() });
  assert.equal(await change({ back: true }), "worked_since");
  assert.equal((await store.runs.launch("first")).body.archil_disk.disk_id, dst);
});

test("the import and switch refuse the same credentials before parsing a malformed body", async t => {
  const { store, send, operator } = await fixture(t);
  const key = await new ApiKeys(store, randomBytes(32)).create({ name: "reader" });
  for (const options of [{ caller: "reader" }, { token: operator, scope: null }, { token: key.api_key }]) {
    const expected = await send("/v2/workspace/disk/import", "{", options);
    assert.equal(expected.status, options.token === key.api_key ? 400 : 403, JSON.stringify(expected.body));
    for (const body of ["{", { ...request, since: new Date().toISOString() }]) {
      const reply = await send(path, body, options);
      assert.equal(reply.status, expected.status);
      assert.equal(reply.body.error.code, expected.body.error.code);
      assert.equal(reply.body.error.message, expected.body.error.message);
    }
  }
  for (const extra of [{ dry: false }, { back: "yes" }, { since: "later" }, { surprise: 1 }, { run_ids: [] }, { run_ids: Array(51).fill("first") }]) {
    assert.equal((await send(path, { ...request, ...extra })).status, 422);
  }
});

test("another workspace's agent and run read as absent", async t => {
  const { store, send, add } = await fixture(t);
  await add();
  await store.agents.create({ id: "other", name: "other", workspace: "two" }, { id: "rev2", kind: "agentic", body: {} });
  await store.runs.create({ id: "away", agentId: "other", revisionId: "rev2", workspace: "two" });
  for (const agent_id of ["other", "absent", agentId]) {
    const result = await send(path, { agent_id, run_ids: ["away", "missing"] });
    assert.deepEqual(result.body.runs.map(r => r.status), ["not_found", "not_found"]);
  }
});

test("an external import reserves another agent and cannot switch the source", async t => {
  const { add, change, store } = await fixture(t);
  await add("first", { source: "example", kind: "agent", id: "fresh" });
  assert.equal(await change(), "copied_to_another_agent");
  assert.equal((await store.runs.launch("first")).body.archil_disk.disk_id, old);
});

const work = runKey(agentId, "first");
test("a byte, mode, link target, name, extra entry or modes record alone prevents a switch", async t => {
  const { add, source, target, change, store } = await fixture(t);
  await add();
  const from = join(source.root, work), to = join(target.root, work);
  const note = join(to, "note");
  const mode = lstatSync(note).mode & 0o777;
  const difference = async () => {
    assert.equal(await change(), "difference");
    assert.equal((await store.runs.launch("first")).body.archil_disk.disk_id, old);
  };
  writeFileSync(note, "beforz");
  await difference();
  writeFileSync(note, "before");
  chmodSync(note, mode ^ 0o100);
  await difference();
  chmodSync(note, mode);
  symlinkSync("note", join(from, "link"));
  symlinkSync("other", join(to, "link"));
  await difference();
  rmSync(join(to, "link"));
  symlinkSync("note", join(to, "link"));
  renameSync(note, note + "2");
  await difference();
  renameSync(note + "2", note);
  writeFileSync(note + "2", "extra");
  await difference();
  rmSync(note + "2");
  const record = syncMetaOf(work);
  await target.putObject(record, Buffer.from('{"modes":{"note":420}}'));
  await difference();
  await source.putObject(record, Buffer.from('{"modes":{"note":384}}'));
  await difference();
  await target.putObject(record, Buffer.from('{"modes":{"note":384}}'));
  assert.equal(await change(), "switched");
});

test("a shared change requires equality unless the source stayed idle since import", async t => {
  const { source, target, add, change, send } = await fixture(t);
  const home = agentKey(agentId) + "/home";
  await source.putObject(home + "/note", Buffer.from("old"));
  await add();
  await source.putObject(home + "/note", Buffer.from("new"));
  await target.putObject(home + "/note", Buffer.from("old"));
  assert.equal(await change(), "home_differs");
  assert.equal(await change({ since: "2020-01-01T00:00:00Z" }), "home_differs");
  await target.putObject(home + "/note", Buffer.from("new"));
  await source.putObject(home + "/.codex/auth.json", Buffer.from("omitted"));
  await target.putObject(home + "/.codex/", Buffer.alloc(0));
  const result = await send(path, request);
  assert.deepEqual(result.body.runs[0], { run_id: "first", status: "switched", left_out: { sign_in: 1 } });
  assert.equal(await change({ back: true }), "switched");
  const since = new Date().toISOString();
  await target.putObject(home + "/note", Buffer.from("newer"));
  assert.equal(await change(), "home_differs");
  assert.equal(await change({ since }), "switched");
  assert.equal(readFileSync(join(target.root, home, "note"), "utf8"), "newer");
});

test("a message or peer claim between comparison and commit prevents a switch", async t => {
  const { add, change, store, target, send } = await fixture(t);
  await add();
  await add("peer");
  const call = target.importExec.bind(target);
  let interrupt;
  t.mock.method(target, "importExec", async req => {
    const result = await call(req);
    if (req.disks.target.readOnly && JSON.parse(result.stdout).counts.file.count) await interrupt();
    return result;
  });
  interrupt = async () => {
    const message = await store.runs.reopen("peer", { kind: "steer", body: {} });
    const claim = await store.claim("peer", "worker", { leaseMs: 60000 });
    await store.take(claim, message.id);
    await store.runs.update(claim, { state: "ended", endedAt: Date.now() });
  };
  const result = await send(path, { ...request, run_ids: ["first", "peer"] });
  assert.deepEqual(result.body.runs.map(row => row.status), ["home_differs", "home_differs"]);
  interrupt = () => store.runs.reopen("first", { kind: "steer", body: {} });
  assert.equal(await change(), "busy");
  assert.equal((await store.runs.launch("first")).body.archil_disk.disk_id, old);
});

for (const back of [false, true]) test((back ? "a restored" : "a switched") + " run answers already while a message waits and while at work", async t => {
  const { store, change, add } = await fixture(t);
  await add();
  assert.equal(await change(), "switched");
  if (back) assert.equal(await change({ back }), "switched");
  await store.runs.reopen("first", { kind: "steer", body: {} });
  const snapshot = async () => [await store.runs.launch("first"), await store.settings.all({ prefix: "run_folder_copy:" }), await store.settings.get(runDiskKey("first"))];
  const before = await snapshot();
  assert.equal(await change(back ? { back } : {}), "already");
  await store.claim("first", "worker", { leaseMs: 60000 });
  assert.equal(await change(back ? { back } : {}), "already");
  if (!back) assert.equal(await change({ back: true }), "worked_since");
  assert.deepEqual(await snapshot(), before);
});

test("a message after switching gets a fresh workspace mount and keeps modes and links", async t => {
  const { add, store, change, source, target, disk, dst, control, send } = await fixture(t);
  await add("first", undefined, async (from, key) => {
    chmodSync(join(from.root, key, "note"), 0o750);
    symlinkSync("note", join(from.root, key, "link"));
    await from.putObject(syncMetaOf(key), Buffer.from('{"modes":{"note":488},"links":{"link":"note"}}'));
  });
  const original = () => [readFileSync(join(source.root, work, "note")), lstatSync(join(source.root, work, "note")).mode,
    readlinkSync(join(source.root, work, "link")), readFileSync(join(source.root, syncMetaOf(work)))];
  const before = original();
  assert.equal(await change(), "switched");
  const next = await send("/v2/runs/first/messages", { content: "Continue." });
  assert.equal(next.status, 202, JSON.stringify(next.body));
  const start = await send("/v2/agents/notes/runs", { input: { content: "Read." }, archil_disk: { disk_id: dst } });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  const freshId = start.body.run_id;
  const freshBody = (await store.runs.launch(freshId)).body;
  const resolved = await runDiskRegion(store, agentId, readLaunchBody(freshBody).archilDisk, await loadArchilSettings(store), process.env);
  assert.deepEqual((await store.runs.launch("first")).body.archil_disk, { ...freshBody.archil_disk, region: resolved });
  async function mount(id) {
    const claim = await store.claim(id, "worker", { leaseMs: 60000 });
    const launch = readLaunchBody((await store.runs.launch(id)).body);
    const archil = await archilClaim({ settings: await loadArchilSettings(store), keys: store.sealedKeys, signal: new AbortController().signal,
      run: { store, agentId, claim, launch: launch.archilDisk }, mount: { runId: id, epoch: claim.epoch, ttlMs: 60000 },
      env: process.env, control, makeDisk: options => disk(options.disk) });
    const opened = await openRunWorkspace({ mode: 2, archil, agentId, runId: id, log() {}, redact: s => s });
    t.after(async () => { await opened.end(); await archil.revoke(); archil.release(); });
    const { token, folder, ...fields } = await opened.workspace.mountSpec();
    assert.equal(folder, runKey(agentId, id));
    assert.ok(control.accepts(dst, token));
    assert.ok(!control.accepts(old, token));
    const user = [...control.users.values()].find(row => row.token === token);
    return { fields: { ...fields, ttl: user.ttl, readOnly: user.readOnly }, files: opened.workspace };
  }
  const resumed = await mount("first");
  const fresh = await mount(freshId);
  assert.deepEqual(resumed.fields, fresh.fields);
  assert.equal(Buffer.from(await resumed.files.read("note")).toString(), "before");
  await resumed.files.write("after", Buffer.from("new"));
  assert.equal(readFileSync(join(target.root, work, "after"), "utf8"), "new");
  assert.equal(existsSync(join(source.root, work, "after")), false);
  assert.deepEqual(original(), before);
  assert.equal(lstatSync(join(target.root, work, "note")).mode & 0o777, 0o750);
  assert.equal(readlinkSync(join(target.root, work, "link")), "note");
  assert.deepEqual(readFileSync(join(target.root, syncMetaOf(work))), before[3]);
});

test("listing, download, export, a start from files, usage and diskAgents follow the selected disk", async t => {
  const { add, store, change, disk, source, target, dst, send, data } = await fixture(t);
  await add();
  for (const selected of [old, dst]) {
    if (selected === dst) assert.equal(await change(), "switched");
    for (const id of [old, dst]) assert.equal((await store.runs.diskAgents(id)).find(row => row.id === agentId).placed, id === selected);
    const other = selected === old ? target : source;
    const before = other.calls.length;
    const get = async suffix => {
      const result = await send("/v2/runs/first/" + suffix, undefined, { method: "GET" });
      assert.equal(result.status, 200, JSON.stringify(result.body).slice(0, 300));
      return result.body;
    };
    assert.ok((await get("files")).files.some(row => row.path === "note"));
    assert.equal(await get("files/note"), "before");
    assert.equal((await get("export")).files.find(row => row.path === "note").content, "before");
    assert.equal((await get("usage")).run_id, "first");
    const id = "start-" + selected;
    await store.runs.create({ id, agentId, revisionId: "rev", workspace }, { body: { input: {}, place: { mode: "runner" } } });
    const claim = await store.claim(id, "worker", { leaseMs: 60000 });
    const copy = disk("dsk-00000000000000f1");
    await takeEarlierFolder({ store, data, env: process.env, makeArchilDisk: options => disk(options.disk) }, claim, agentId,
      { filesFromRun: { run: "first", epoch: (await store.runs.get("first")).epoch } }, { disk: copy, region });
    assert.equal(readFileSync(join(copy.root, runKey(agentId, id), "note"), "utf8"), "before");
    assert.equal(other.calls.length, before);
    await store.runs.update(claim, { state: "ended", endedAt: Date.now() });
  }
});

for (const whole of [false, true]) test((whole ? "agent" : "run") + " deletion removes both folders and can be repeated", async t => {
  const { add, change, send, source, target, control, store } = await fixture(t);
  await add();
  assert.equal(await change(), "switched");
  const url = whole ? "/v2/agents/notes" : "/v2/runs/first";
  if (whole) assert.equal((await send(url + "/archive", {})).status, 200);
  const remove = suffix => send(url + suffix, undefined, { method: "DELETE" });
  assert.equal((await remove("")).body.error.code, "run_has_copies");
  let diskRemoved = false, seenUndo = false;
  if (whole) {
    const removeDisk = control.disks.delete.bind(control.disks);
    t.mock.method(control.disks, "delete", id => {
      if (id === old) diskRemoved = true;
      return removeDisk(id);
    });
    const get = target.deleteObject.bind(target);
    t.mock.method(target, "deleteObject", async key => {
      if (key.startsWith(work + "/")) {
        assert.ok(diskRemoved);
        const [copy] = await store.settings.all({ prefix: "run_folder_copy:first:" });
        assert.equal(copy.value.diskId, old);
        assert.ok(copy.value.undo);
        seenUndo = true;
      }
      return get(key);
    });
  }
  const done = await remove("?copies=delete");
  assert.equal(done.status, 204, JSON.stringify(done.body));
  if (whole) {
    assert.equal(control.disks.has(old), false);
    assert.ok(seenUndo);
  }
  assert.deepEqual(await store.settings.all({ prefix: "run_folder_copy:first:" }), []);
  assert.ok(!existsSync(join(target.root, work)));
  assert.ok(!control.disks.has(old) || !existsSync(join(source.root, work)));
  assert.equal((await remove("?copies=delete")).status, 204);
});

test("a request for fifty runs switches each equal copy and leaves a difference alone", { timeout: 180000 }, async t => {
  const { add, store, send, target, dst } = await fixture(t);
  const run_ids = Array.from({ length: 50 }, (_, i) => "run-" + i);
  for (const id of run_ids) await add(id);
  writeFileSync(join(target.root, runKey(agentId, run_ids[24]), "note"), "different");
  const result = await send(path, { ...request, run_ids, since: new Date().toISOString() });
  assert.equal(result.status, 200);
  assert.equal(result.body.runs.length, 50);
  for (const [i, id] of run_ids.entries()) {
    assert.equal(result.body.runs[i].status, i === 24 ? "difference" : "switched");
    assert.equal((await store.runs.launch(id)).body.archil_disk.disk_id, i === 24 ? old : dst);
  }
});

test("a claim protects its first launch read and the disk prepared before admission", async t => {
  const { add, change, store, control, disk, dst } = await fixture(t);
  await add();
  const message = await store.runs.reopen("first", { kind: "steer", body: {} });
  const claim = await store.claim("first", "worker", { leaseMs: 60000 });
  await store.take(claim, message.id);
  assert.equal(await change(), "working");
  const launch = readLaunchBody((await store.runs.launch("first")).body);
  assert.equal(await change(), "working");
  const archil = await archilClaim({ settings: await loadArchilSettings(store), keys: store.sealedKeys, signal: new AbortController().signal,
    run: { store, agentId, claim, launch: launch.archilDisk }, mount: { runId: "first", epoch: claim.epoch, ttlMs: 60000 },
    beforeDiskUse: async () => { assert.equal(await change(), "working"); },
    env: process.env, control, makeDisk: options => disk(options.disk) });
  assert.equal(archil.disk.id, old);
  assert.equal(await change(), "working");
  archil.release();
  await store.runs.update(claim, { state: "ended", endedAt: Date.now() });
  assert.equal(await change(), "switched");
  await store.runs.reopen("first", { kind: "steer", body: {} });
  const next = await store.claim("first", "worker", { leaseMs: 60000 });
  assert.ok(next.epoch > claim.epoch);
  assert.equal(readLaunchBody((await store.runs.launch("first")).body).archilDisk.diskId, dst);
});

test("workspace and home records are read from their selected layout", async t => {
  const { add, source, target, store, dst, change } = await fixture(t);
  await add();
  await store.settings.put("archil.server-files." + dst, { switched: true, done: true });
  for (const part of ["workspace", "home"]) {
    const key = agentKey(agentId) + "/" + part;
    await source.putObject(key + "/note", Buffer.from("old"));
    await target.putObject(key + "/note", Buffer.from("other"));
    assert.equal(await change(), "home_differs");
    await target.putObject(key + "/note", Buffer.from("old"));
    const record = syncMetaOf(key);
    await source.putObject(record, Buffer.from('{"links":{"link":"note"}}'));
    await target.putObject(record, Buffer.from('{"links":{"link":"note"}}'));
    assert.equal(await change(), "home_differs");
    await target.putObject("server/" + record, Buffer.from('{"links":{"link":"note"}}'));
  }
  assert.equal(await change(), "switched");
});

test("deleting all the account's runs removes their folders on both disks", async t => {
  const { add, send, source, target } = await fixture(t);
  const run_ids = ["first", "second"];
  for (const id of run_ids) await add(id);
  const result = await send(path, { ...request, run_ids });
  assert.deepEqual(result.body.runs.map(row => row.status), ["switched", "switched"]);
  const listed = await send("/v2/agents/notes/runs", undefined, { method: "GET" });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.runs.length, 2);
  for (const id of run_ids) {
    assert.equal((await send("/v2/runs/" + id + "?copies=delete", undefined, { method: "DELETE" })).status, 204);
    for (const disk of [source, target]) assert.equal(existsSync(join(disk.root, runKey(agentId, id))), false);
  }
});

test("the import start precedes a peer's claim and the run's own copy", async t => {
  const { add, change, source, target } = await fixture(t);
  const home = agentKey(agentId) + "/home/note";
  await source.putObject(home, Buffer.from("before"));
  const since = new Date().toISOString();
  await target.putObject(home, Buffer.from("before"));
  await add("peer");
  await source.putObject(home, Buffer.from("after"));
  await add();
  assert.equal(await change({ since }), "home_differs");
  await target.putObject(home, Buffer.from("after"));
  assert.equal(await change({ since }), "switched");
});

test("a failed disk read leaves this run on its original disk and checks the next run", async t => {
  const { add, store, send, target } = await fixture(t);
  await add();
  await add("peer");
  const call = target.importExec.bind(target);
  let first = true;
  t.mock.method(target, "importExec", async req => {
    assert.ok(Object.values(req.disks).every(mount => mount.readOnly));
    if (first) {
      first = false;
      return { exitCode: 1 };
    }
    return call(req);
  });
  const response = await send(path, { ...request, run_ids: ["first", "peer"] });
  assert.deepEqual(response.body.runs.map(row => row.status), ["unreadable", "switched"]);
  assert.equal((await store.runs.launch("first")).body.archil_disk.disk_id, old);
});

test("a shared computer copy keeps the home modes and workspace links in its agent record", async t => {
  const { add, source, target, change } = await fixture(t);
  await add();
  const key = agentKey(agentId) + "/agent.sync.json";
  const record = (mode, link, sibling) => Buffer.from(JSON.stringify({
    modes: { "home/note": mode, "runs/other/work/note": sibling }, links: { "workspace/link": link },
  }));
  await source.putObject(key, record(420, "note", 420));
  await target.putObject(key, record(384, "note", 420));
  assert.equal(await change(), "home_differs");
  await target.putObject(key, record(420, "other", 420));
  assert.equal(await change(), "home_differs");
  await target.putObject(key, record(420, "note", 384));
  assert.equal(await change(), "switched");
});

test("a run started through its agent inherits the workspace when switched", async t => {
  const { store, source, send, dst, change } = await fixture(t);
  const started = await send("/v2/agents/notes/runs", { input: { content: "Read." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const id = started.body.run_id;
  const claim = await store.claim(id, "worker", { leaseMs: 60000 });
  await store.runs.update(claim, { state: "ended", endedAt: Date.now() });
  assert.equal(await store.runs.workspace(id), workspace);
  await source.putObject(runKey(agentId, id) + "/note", Buffer.from("before"));
  const copied = await send("/v2/workspace/disk/import", { from_agent_id: agentId, to_agent_id: agentId, runs: [id],
    move_id: "move", part: "run", run_id: id });
  assert.equal(copied.status, 200, JSON.stringify(copied.body));
  assert.equal(copied.body.same, true);
  assert.equal(await change({ run_ids: [id] }), "switched");
  assert.equal((await store.runs.launch(id)).body.archil_disk.disk_id, dst);
});

test("a run naming another workspace stays missing to its agent's workspace", async t => {
  const { store, change } = await fixture(t);
  await store.runs.create({ id: "first", agentId, revisionId: "rev", workspace: "two" });
  assert.equal(await store.runs.workspace("first"), "two");
  assert.equal(await change(), "not_found");
  assert.equal(await change({ back: true }), "not_found");
});

test("only sync records can change mode when server files move", async t => {
  const { add, change, source, target, store, dst } = await fixture(t);
  await add();
  await store.settings.put("archil.server-files." + dst, { switched: true, done: true });
  for (const key of [work, agentKey(agentId) + "/home", agentKey(agentId) + "/workspace"]) {
    const record = syncMetaOf(key);
    const data = Buffer.from('{"modes":{"note":420}}');
    await source.putObject(record, data);
    await target.putObject("server/" + record, data);
    chmodSync(join(source.root, record), 0o644);
    chmodSync(join(target.root, "server", record), 0o600);
  }
  const note = join(target.root, work, "note");
  const mode = lstatSync(note).mode & 0o777;
  chmodSync(note, mode ^ 0o100);
  assert.equal(await change(), "difference");
  chmodSync(note, mode);
  assert.equal(await change(), "switched");
});

test("a file that times out on a fresh page is unreadable and the next run switches", async t => {
  const { add, target, send, store } = await fixture(t);
  await add();
  await add("peer");
  target.beforeRun = command => command.replace("def copy(path, s):",
    'def copy(path, s):\n    if part == "runs/first/work" and path.endswith("/note"):\n        raise TimeoutError()');
  const result = await send(path, { ...request, run_ids: ["first", "peer"] });
  assert.deepEqual(result.body.runs.map(r => r.status), ["unreadable", "switched"]);
  assert.equal((await store.runs.launch("first")).body.archil_disk.disk_id, old);
});

test("a comparison renews the page deadline and layout but stops before a short page", async t => {
  const { add, store, source, target, send, dst, change } = await fixture(t);
  await add();
  await add("peer");
  const wall = Date.now, mono = performance.now.bind(performance);
  let elapsed = 0;
  t.mock.method(Date, "now", () => wall() + elapsed);
  t.mock.method(performance, "now", () => mono() + elapsed);
  const exec = target.importExec.bind(target);
  const pages = [];
  const key = "archil.server-files." + dst;
  const record = syncMetaOf(work);
  await source.putObject(record, Buffer.from("{}"));
  await target.putObject(record, Buffer.from("{}"));
  await target.putObject("server/" + record, Buffer.from("{}"));
  t.mock.method(target, "importExec", async req => {
    const args = JSON.parse(inflateSync(Buffer.from(req.command.split(" ").at(-2), "base64")));
    if (args.part !== "runs/first/work") return exec(req);
    pages.push({ cursor: args.cursor, budget: args.budget, separate: !!req.disks.record_target });
    const answer = await exec(req);
    if (pages.length > 2) return answer;
    if (pages.length === 1) await store.settings.put(key, { switched: true });
    elapsed += 70000;
    const report = JSON.parse(answer.stdout);
    return { ...answer, stdout: JSON.stringify({ ...report, done: false, next: args.part + (args.cursor ? "/note" : "") }) };
  });
  const result = await send(path, { ...request, run_ids: ["first", "peer"] });
  assert.deepEqual(result.body.runs.map(r => r.status), ["unreadable", "switched"]);
  assert.equal((await store.runs.launch("first")).body.archil_disk.disk_id, old);
  assert.deepEqual(pages.map(p => p.separate), [false, true]);
  assert.ok(pages.every(p => p.budget > 110000 && p.budget <= 115000));
  assert.equal(await change(), "switched");
  assert.equal(pages[2].cursor, "");
});

for (const back of [false, true]) for (const deleteFirst of [false, true]) {
  test("Postgres serializes deletion and " + (back ? "back" : "switch") + " with " + (deleteFirst ? "deletion" : "placement") + " first",
    { ...postgresOnly("competing row inserts"), timeout: 30000 }, async t => {
      const { add, store, change, send, source, target, dst } = await fixture(t);
      await add();
      if (back) assert.equal(await change(), "switched");
      const prefix = "run_folder_copy:first:", mark = "run_folder_going:first";
      const original = await store.runs.launch("first");
      const copies = await store.settings.all({ prefix });
      const waiting = Promise.withResolvers(), admit = Promise.withResolvers(), inserting = Promise.withResolvers();
      const listed = Promise.withResolvers(), finish = Promise.withResolvers();
      let captured = false;
      const { transaction, all } = PgConnection.prototype;
      // Stop DELETE at its insert. Let it read the copies before the switch writes, or let its
      // insert contend with the switch's mark while the switch still has its transaction open.
      t.mock.method(PgConnection.prototype, "transaction", function (fn, options) {
        return transaction.call(this, tx => fn({ ...tx,
          async runCounted(sql, ...params) {
            if (params[0] !== mark || !sql.includes("connector_id")) return tx.runCounted(sql, ...params);
            waiting.resolve();
            await admit.promise;
            const writing = tx.runCounted(sql, ...params);
            inserting.resolve();
            return writing;
          },
          async all(sql, ...params) {
            const rows = await tx.all(sql, ...params);
            if (deleteFirst && params.includes(mark) && sql.includes("FOR UPDATE")) {
              admit.resolve();
              await listed.promise;
            }
            return rows;
          },
          async run(sql, ...params) {
            if (!deleteFirst && sql.startsWith("UPDATE run_launch")) {
              admit.resolve();
              await inserting.promise;
            }
            return tx.run(sql, ...params);
          },
        }), options);
      });
      t.mock.method(PgConnection.prototype, "all", async function (sql, ...params) {
        const rows = await all.call(this, sql, ...params);
        if (params[0] === prefix && !captured) {
          captured = true;
          listed.resolve(rows);
          await finish.promise;
        }
        return rows;
      });
      const removal = send("/v2/runs/first?copies=delete", undefined, { method: "DELETE" });
      try {
        await waiting.promise;
        const status = await change(back ? { back } : {});
        assert.equal(status, deleteFirst ? "deleting" : "switched");
        const rows = await listed.promise;
        assert.equal(JSON.parse(rows[0].value).diskId, deleteFirst !== back ? dst : old);
        if (deleteFirst) {
          assert.deepEqual(await store.runs.launch("first"), original);
          assert.deepEqual(await store.settings.all({ prefix }), copies);
        }
      } finally {
        admit.resolve();
        finish.resolve();
      }
      assert.equal((await removal).status, 204);
      assert.deepEqual(await store.settings.all({ prefix }), []);
      for (const disk of [source, target]) assert.equal(existsSync(join(disk.root, work)), false);
    });
}

test("an equal final page after the run deadline is unreadable and does not delay the next switch", async t => {
  const { add, target, store, send } = await fixture(t);
  await add();
  await add("peer");
  const before = await store.settings.all({ prefix: "run_folder_copy:first:" });
  const now = performance.now.bind(performance);
  let elapsed = 0;
  t.mock.method(performance, "now", () => now() + elapsed);
  const exec = target.importExec.bind(target);
  t.mock.method(target, "importExec", async req => {
    const result = await exec(req);
    if (!elapsed && JSON.parse(result.stdout).counts.file.count) elapsed = 240001;
    return result;
  });
  const result = await send(path, { ...request, run_ids: ["first", "peer"] });
  assert.deepEqual(result.body.runs.map(row => row.status), ["unreadable", "switched"]);
  assert.equal((await store.runs.launch("first")).body.archil_disk.disk_id, old);
  assert.deepEqual(await store.settings.all({ prefix: "run_folder_copy:first:" }), before);
});

for (const [name, before, expected] of [
  ["missing from the workspace disk", (from, to) => rmSync(to), ["source"]],
  ["missing from the agent disk", from => rmSync(from), ["target"]],
  ["different at the same size", (from, to) => writeFileSync(to, "beforz"), ["source", "target"]],
]) test("a small file " + name + " is read and gives difference", async t => {
  const { add, change, source, target, store } = await fixture(t);
  await add();
  before(join(source.root, work, "note"), join(target.root, work, "note"));
  const opened = [];
  const exec = target.importExec.bind(target);
  target.beforeRun = command => command.replace("def answer(**fields):", `opened = []
def audit(event, values):
    if event == "open" and isinstance(values[0], str):
        for side, root in (("source", src), ("target", dst)):
            if values[0] == root + "/runs/first/work/note":
                opened.append(side)
sys.addaudithook(audit)

def answer(**fields):
    fields["opened"] = opened`);
  t.mock.method(target, "importExec", async req => {
    const result = await exec(req);
    opened.push(...JSON.parse(result.stdout).opened);
    return result;
  });
  assert.equal(await change(), "difference");
  assert.deepEqual(opened.sort(), expected);
  assert.equal((await store.runs.launch("first")).body.archil_disk.disk_id, old);
});
