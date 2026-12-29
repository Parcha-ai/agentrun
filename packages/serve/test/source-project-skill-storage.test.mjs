// A definition edit must read and save the moved project on the same disk, even without a local copy.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { test } from "node:test";
import { ARCHIL_API_KEY_ROW, ARCHIL_SETTINGS_KEY, storeAgentDisk } from "../dist/archil-settings.js";
import { sourceSnapshotDigest } from "../dist/native/source-snapshot-types.js";
import { commitSourceSnapshot, readSourceSnapshot } from "../dist/source-sync/snapshots.js";
import { sealColumn, sealedAt } from "../dist/store/seal.js";
import { archilWorkspace } from "../dist/workspace/archil.js";
import { sourceSnapshotsFolder, sourceSnapshotsKey } from "../dist/workspace/paths.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { agent, call, serve, withEnv } from "./support.mjs";

const skill = "guide/SKILL.md";
const original = "Original guidance.";
const edited = "New guidance.";
const companion = "Work already saved.";

function project() {
  const blobs = {};
  function file(path, role, text) {
    const bytes = Buffer.from(text);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    blobs[sha256] = bytes.toString("base64");
    return { path, role, type: "file", mode: 0o640, bytes: bytes.length, sha256 };
  }
  const value = {
    version: 1, complete: true,
    source: { runtime: "codex", machine_id: "fixture", project: "/fixture/project", selector: { kind: "project" } },
    entries: [
      { path: "project", role: "project", type: "directory", mode: 0o750, bytes: 0 },
      file("project/notes.txt", "project", companion),
      { path: "skills/source/guide", role: "skill", type: "directory", mode: 0o750, bytes: 0 },
      file("skills/source/" + skill, "skill", original),
    ],
    blobs, instructions: { text: "", layers: [] },
    skills: [{ name: "guide", path: "skills/source/guide", source: "project" }],
    configuration: { model: null, tools: [], permissions: {}, credentials: [] },
    project: { git: null }, blockers: [],
  };
  return { ...value, digest: sourceSnapshotDigest(value) };
}

function text(snapshot, path) {
  const file = snapshot.entries.find(entry => entry.path === path);
  assert.ok(file, path);
  return Buffer.from(snapshot.blobs[file.sha256], "base64").toString();
}

test("a skill edit uses the configured region and saved key to update the retained project disk", { timeout: 30_000 }, async t => {
  // Only the environment selects the disk backend. Only the sealed row supplies the account key.
  const seal = randomBytes(32), account = randomBytes(32).toString("hex");
  const region = "aws-us-east-1", endpoint = "https://s3.storage.example", diskId = "dsk-1111111111111111";
  withEnv(t, {
    AGENTRUN_SEAL_KEY: seal.toString("base64"), AGENTRUN_ARCHIL_REGION: region,
    AGENTRUN_ARCHIL_S3_URL: endpoint,
  }, ["ARCHIL_API_KEY", "AGENTRUN_ARCHIL_IMAGE"]);
  const disk = new FakeArchilDisk(), opened = [];
  const control = archilControlFetch({ strict: true, region, disks: [{ id: diskId }] });
  const archilControl = { ...control, makeDisk: options => {
    opened.push([options.disk, options.region, options.s3BaseUrl, options.key() === account]);
    return disk;
  } };
  const { store, data, api, port, token } = await serve(t, { runner: false, archilControl });
  assert.equal(await store.settings.get(ARCHIL_SETTINGS_KEY), undefined);
  await store.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(seal, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), account));

  const id = "skill-storage", skills = { [skill]: original };
  const definition = { instructions: "Answer.", tools: ["read"], skills: ["guide"] };
  const created = await api("POST", "/agents", { ...agent(id, definition), skills });
  assert.equal(created.status, 201);
  const first = await store.agents.revision(created.body.revision);
  const source = project();
  const binding = { id: "a".repeat(64), snapshot: source.digest, project: source.digest, configuration: "b".repeat(64) };
  const before = "imported-project";
  await store.agents.addRevision({ agentId: id, id: before, kind: first.kind, ifCurrent: first.id, skills,
    body: { ...first.body, sourceSync: binding } });
  await storeAgentDisk(store, id, { diskId });
  // Seed and verify directly on the disk, independently of how the edit opens it.
  const cache = archilWorkspace(disk, sourceSnapshotsKey(id));
  await commitSourceSnapshot(cache, source);
  opened.length = 0;
  control.requests.length = 0;
  const outside = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected external request"); });
  const next = { [skill]: edited };
  const saved = await call(port, {
    method: "PUT", path: `/v2/agents/${id}/definition`,
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: { definition, skills: next },
  });
  const current = await store.agents.revision((await store.agents.get(id)).currentRevision);
  const history = await store.agents.revisions(id);
  assert.equal(outside.mock.callCount(), 0, "the edit must use the supplied disk control");
  assert.equal(saved.status, 200, "the edit must open the retained project and save its successor");
  assert.deepEqual(opened, [[diskId, region, endpoint, true], [diskId, region, endpoint, true]]);
  const lookup = ["GET", "/api/disks/" + diskId, true];
  assert.deepEqual(control.requests.map(r => [r.method, r.path, r.authorization === "Bearer " + account]), [lookup, lookup]);
  assert.deepEqual([history.length, current.parent, current.id], [3, before, saved.json.revision]);
  assert.deepEqual(current.skills, next);
  const digest = current.body.sourceSync.project;
  assert.notEqual(digest, source.digest);
  assert.deepEqual(current.body.sourceSync, { ...binding, project: digest });
  const successor = await readSourceSnapshot(cache, digest);
  assert.equal(text(successor, "skills/source/" + skill), edited);
  assert.equal(text(successor, "project/notes.txt"), companion);
  assert.equal(text(await readSourceSnapshot(cache, source.digest), "skills/source/" + skill), original);
  await assert.rejects(stat(sourceSnapshotsFolder(data, id)), { code: "ENOENT" });
});
