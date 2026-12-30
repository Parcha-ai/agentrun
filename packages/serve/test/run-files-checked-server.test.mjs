// The same over the server itself.
import assert from "node:assert/strict";
import { test } from "node:test";
import { saveArchilSettings } from "../dist/archil-settings.js";
import { markAgentFolder } from "../dist/workspace/folder-mounted.js";
import { agentDirName, recordingsKey, runKey } from "../dist/workspace/paths.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { serve, withEnv } from "./support.mjs";

const KEY = "fake-archil-account-key-0004";

test("files checked as read, 17", { timeout: 120_000 }, async (t) => {
  withEnv(t, { ARCHIL_API_KEY: KEY }, ["ARCHIL_API_KEY", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"]);
  const control = archilControlFetch({ region: "aws-us-east-1", strict: true });
  const disks = new Map();
  const makeDisk = (options) => {
    if (!disks.has(options.disk)) disks.set(options.disk, Object.assign(new FakeArchilDisk(), { id: options.disk }));
    return disks.get(options.disk);
  };
  const server = await serve(t, { runner: false, archilControl: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk } });
  const { store } = server;
  await saveArchilSettings(store, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  const agent = await server.api("POST", "/agents", { definition: { version: 1, name: "Files", instructions: "Answer.", skills: [], tools: [] } });
  const agentId = agent.body.agent_id;
  assert.equal((await server.api("POST", "/workspace/disk")).status, 200);
  const [diskId, disk] = [...disks][0];
  const revisionId = (await store.agents.get(agentId)).currentRevision;
  const text = `it says ${KEY} here\n`;
  const png = Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(KEY)]);
  const clean = Buffer.from([0, 1, 2, 3, 4]);
  for (const [id, provider, by] of [["run-mounted", "e2b", "computer"], ["run-exec", undefined, "exec"], ["run-copied", "modal", "none"], ["run-before", "e2b"], ["run-none", undefined]]) {
    if (by) await store.settings.put(`run-folder:${id}`, { by });
    await store.runs.create({ id, agentId, revisionId }, { body: { input: { content: "go" }, place: { mode: "runner" }, archil_disk: { disk_id: diskId, kind: "workspace", region: "aws-us-east-1" } } });
    if (provider) await store.computerIntervals.opened({ runId: id, provider, providerId: `made-${id}`, kind: "sandbox", gpuType: null, gpuCount: null, cpus: null, memoryMb: null, diskGb: null, startedAt: 1 });
    const parts = runKey(agentId, id).split("/");
    for (let at = 1; at <= parts.length; at++) disk.dirs.add(parts.slice(0, at).join("/"));
    for (const [name, bytes] of Object.entries({ "a.txt": Buffer.from(text), "a.png": png, "b.png": clean })) disk.files.set(`${runKey(agentId, id)}/${name}`, bytes);
  }
  const get = async (path) => {
    const res = await fetch(`${server.baseUrl}${path}`, { headers: { authorization: `Bearer ${server.token}` } });
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()) };
  };
  const roads = (id) => [`/runs/${id}/files/`, `/workspace/disk/files/${runKey(agentId, id)}/`];
  for (const road of ["run-mounted", "run-exec", "run-before"].flatMap(roads)) {
    assert.equal((await get(`${road}a.txt`)).body.toString(), "it says [redacted] here\n", road);
    const refused = await get(`${road}a.png`);
    assert.equal(refused.status, 403, road);
    assert.ok(!refused.body.includes(KEY));
    assert.ok((await get(`${road}b.png`)).body.equals(clean), road);
  }
  for (const id of ["run-copied", "run-none"]) {
    for (const road of roads(id)) {
      assert.equal((await get(`${road}a.txt`)).body.toString(), text, road);
      assert.ok((await get(`${road}a.png`)).body.equals(png), road);
    }
  }

  const own = runKey(agentId, "run-mounted");
  const home = `agents/${agentDirName(agentId)}`;
  const other = await server.api("POST", "/agents", { definition: { version: 1, name: "Other", instructions: "Answer.", skills: [], tools: [] } });
  const strays = [runKey(agentId, "run-gone"), runKey(other.body.agent_id, "run-mounted"), `${home}/runs/run-mounted/spill`, `${home}/runs`, `${home}/runs/run-mounted/WORK`];
  for (const folder of strays) {
    const parts = folder.split("/");
    for (let at = 1; at <= parts.length; at++) disk.dirs.add(parts.slice(0, at).join("/"));
    disk.files.set(`${folder}/a.txt`, Buffer.from(text));
    const got = await get(`/workspace/disk/files/${folder}/a.txt`);
    assert.equal(got.status, 404, folder);
    assert.ok(!got.body.includes(KEY));
  }
  for (const spelled of [own.replace("/runs/", "//runs/"), own.replace("/runs/", "/runs//"), own.replace("/runs/", "/x/%2e%2e/runs/"), own.replace("/runs/", "/./runs/"), own.replace("/runs/", "/runs%2f"), `x/%2e%2e/${own}`, own.replace("agents/", "agents//")]) {
    const got = await get(`/workspace/disk/files/${spelled}/a.txt`);
    if (got.status !== 200) assert.ok([400, 404].includes(got.status), `${spelled}: ${got.status}`);
    else assert.equal(got.body.toString(), "it says [redacted] here\n", spelled);
    assert.ok(!got.body.includes(KEY), spelled);
  }

  disk.dirs.add(recordingsKey(agentId, "run-mounted"));
  disk.files.set(`${recordingsKey(agentId, "run-mounted")}/r.json`, clean);
  assert.ok((await get(`/workspace/disk/files/${recordingsKey(agentId, "run-mounted")}/r.json`)).body.equals(clean));

  const spills = [`${home}/runs/run-mounted/exec-out`, `${home}/workspace.exec-out`];
  for (const folder of spills) {
    disk.dirs.add(folder);
    disk.files.set(`${folder}/x.out`, Buffer.from(text));
    disk.files.set(`${folder}/x.bin`, png);
  }
  const spilled = async () => Promise.all(spills.flatMap((folder) => ["x.out", "x.bin"].map((name) => get(`/workspace/disk/files/${folder}/${name}`))));
  assert.deepEqual((await spilled()).map(({ status }) => status), [404, 404, 403, 403]);
  for (const path of ["../exec-out/x.out", "%2e%2e/exec-out/x.out", "..%2fexec-out%2fx.out", "exec-out/x.out"]) {
    const got = await get(`/runs/run-mounted/files/${path}`);
    assert.ok(got.status >= 400 && !got.body.includes(KEY), path);
  }
  for (const road of ["/runs/run-mounted/files", "/runs/run-mounted/export"]) assert.ok(!(await get(road)).body.includes("x.out"), road);

  const HANDED = "fake-handed-value-0123456789";
  const shared = async (id, census) => {
    const sealed = census && Uint8Array.from([1, 2, 3]);
    await store.settings.put(`run-folder:${id}`, { by: "computer" });
    await store.runs.create({ id, agentId, revisionId }, { body: { input: { content: "go" }, place: { mode: "runner" }, archil_disk: { disk_id: diskId, kind: "workspace", region: "aws-us-east-1" } }, ...(sealed ? { sealed } : {}) });
    const claim = await store.claim(id, "by-hand");
    await store.runs.update(claim, { state: "ended", ...(census ? { census: { json: JSON.stringify({ v: 1, files: {}, partial: true, ...census }), sealed } } : {}) });
    for (const folder of [runKey(agentId, id), `${home}/runs/${id}/exec-out`]) {
      const parts = folder.split("/");
      for (let at = 1; at <= parts.length; at++) disk.dirs.add(parts.slice(0, at).join("/"));
    }
    for (const [name, bytes] of Object.entries({ "a.txt": Buffer.from(`${text}${HANDED}\n`), "a.png": png, "b.png": clean })) disk.files.set(`${runKey(agentId, id)}/${name}`, bytes);
    disk.files.set(`${home}/runs/${id}/exec-out/x.out`, Buffer.from(text));
    const got = await get(`/runs/${id}/export`);
    assert.equal(got.status, 200, got.body.toString());
    assert.ok(!got.body.includes(KEY) && !got.body.includes("x.out"), id);
    return got.body.toString();
  };
  const plain = JSON.parse(await shared("run-shared"));
  assert.deepEqual(plain.files.map(({ path, content }) => [path, content.split("\n")[0]]), [["a.txt", "it says [redacted] here"]]);
  assert.deepEqual(plain.omitted.filter(({ what }) => what === "file").map(({ path }) => path), ["a.png", "b.png"]);
  for (const [id, more] of [["run-shared-counted", {}], ["run-shared-counting", { later: Date.now() + 60_000 }]]) {
    const body = await shared(id, more);
    assert.deepEqual(JSON.parse(body).files, [], id);
    assert.ok(!body.includes(HANDED) && !body.includes("a.txt") && !body.includes("a.png"), id);
  }

  const workspace = `/workspace/disk/files/${home}/workspace/`;
  disk.dirs.add(`${home}/workspace`);
  disk.files.set(`${home}/workspace/a.txt`, Buffer.from(text));
  disk.files.set(`${home}/workspace/a.png`, png);
  assert.equal((await get(`${workspace}a.txt`)).body.toString(), text);
  await markAgentFolder(store.settings, agentId);
  assert.equal((await get(`${workspace}a.txt`)).body.toString(), "it says [redacted] here\n");
  assert.equal((await get(`${workspace}a.png`)).status, 403);
  const after = await spilled();
  assert.deepEqual(after.map(({ status }) => status), [404, 404, 200, 403]);
  assert.equal(after[2].body.toString(), "it says [redacted] here\n");
});
