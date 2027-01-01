// Workspace disk import through the operator route and local exec mounts.
import { join } from "node:path";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { agentDiskKey, launchDiskHolder, launchDiskKey, saveArchilSettings } from "../dist/archil-settings.js";
import { importAgentKey } from "../dist/workspace/disk-import.js";
import { agentFolderKey } from "../dist/workspace/workspace-disk.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { ImportDisk } from "./fixtures/import-disk.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { serve, withEnv } from "./support.mjs";

const KEY = "fake-archil-account-key-0007";
const REGION = "aws-us-east-1";
const SCOPED = randomBytes(24).toString("hex");
const W1 = "org:tenant-one";
const W2 = "org:tenant-two";
const SOURCE = "dsk-00000000000000d1";
const WRITES = new Set(["putObject", "createObject", "appendObject", "createUpload", "uploadPart", "completeUpload", "abortUpload", "deleteObject", "deleteObjects", "exec"]);
const md5 = (bytes) => createHash("md5").update(bytes).digest("hex");
const ext = (id) => ({ source: "crm", kind: "agent", id });

async function setup(t) {
  withEnv(t, { ARCHIL_API_KEY: KEY }, ["ARCHIL_API_KEY", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE", "AGENTRUN_ARCHIL_PLACEMENT"]);
  const control = archilControlFetch({ region: REGION, strict: true });
  const disks = new Map();
  const makeDisk = (options) => {
    if (!disks.has(options.disk)) disks.set(options.disk, new ImportDisk(t, disks, options.disk));
    return disks.get(options.disk);
  };
  const server = await serve(t, { runner: false, apiOnly: true, tokens: [{ id: "v2", token: SCOPED }], workspaceTokens: ["v2"],
    archilControl: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk } });
  await saveArchilSettings(server.store, { region: REGION, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  const send = async (method, path, { workspace, body } = {}) => {
    const res = await fetch(`${server.url}${path}`, { method, headers: { authorization: `Bearer ${SCOPED}`, ...(workspace === undefined ? {} : { "agentrun-workspace": workspace }), ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, text, body: json };
  };
  const diskOf = async (workspace) => {
    const reply = await send("POST", "/v2/workspace/disk", { workspace });
    assert.equal(reply.status, 200, reply.text);
    return reply.body.workspace_disk.disk_id;
  };
  /** An agent (in `workspace`, or none) and its runs: each `{ id?, disk, workspace?, fetchGroup? }`. */
  const agentWith = async (workspace, runs) => {
    const id = randomUUID(), revisionId = `rev-${randomUUID()}`;
    await server.store.agents.create({ id, name: "Old", ...(workspace ? { workspace } : {}) }, { id: revisionId, kind: "agentic", body: { version: 1, name: "Old", instructions: "Answer.", skills: [], tools: [] } });
    const ids = [];
    for (const run of runs) {
      const runId = run.id ?? `run-${randomUUID()}`;
      await server.store.runs.create({ id: runId, agentId: id, revisionId, ...(run.workspace ? { workspace: run.workspace } : {}), ...(run.fetchGroup ? { fetchGroup: run.fetchGroup } : {}) },
        { body: { place: { mode: "runner" }, input: { content: "Hi" }, archil_disk: { disk_id: run.disk, kind: "launch", region: REGION } } });
      await server.store.runs.update(await server.store.claim(runId, "runner", { leaseMs: 60_000 }), { state: "ended", endedAt: Date.now() });
      ids.push(runId);
    }
    return { id, revisionId, runs: ids };
  };
  const source = (id = SOURCE) => makeDisk({ disk: id, region: REGION });
  const importInto = (workspace, body) => send("POST", "/v2/workspace/disk/import", { workspace, body: { move_id: "move", part: "home", ...body } });
  return { ...server, disks, send, diskOf, agentWith, source, importInto };
}
const snapshot = (disk) => ({ files: [...disk.files.entries()].map(([key, bytes]) => [key, md5(bytes)]).sort(), writes: disk.calls.filter((call) => WRITES.has(call.op)).length });
const put = (disk, key, words) => disk.putObject(key, Buffer.from(words));

test("only home/, workspace/ and the exact listed run folders are copied; nothing of another run, folder, agent, case or prefix", { timeout: 60_000 }, async (t) => {
  const env = await setup(t);
  const target = await env.diskOf(W1);
  const base = `run-${randomBytes(4).toString("hex")}ab`;
  const A = await env.agentWith(W1, [{ id: base, disk: SOURCE, workspace: W1 }, { id: `${base}c`, disk: SOURCE, workspace: W1 }]);
  const other = await env.agentWith(W2, [{ disk: "dsk-00000000000000d9", workspace: W2 }]);
  const folder = `${agentFolderKey(A.id)}/`;
  const src = env.source();
  const want = ["home/ok.txt", "home/.hidden", "workspace/repo/ok.txt", `runs/${base}/work/ok.txt`];
  const left = [`runs/${base}/recordings/r.json`, `runs/${base}c/work/longer.txt`, `runs/${base.slice(0, -1)}/work/shorter.txt`, `runs/${base.toUpperCase()}/work/upper.txt`,
    `RUNS/${base}/work/caps.txt`, `Runs/${base}/work/caps.txt`, "HOME/x.txt", "Workspace/x.txt", "AGENTS.md", "source-snapshots/s.tar", "learning/n.md",
    `runs/%2e%2e/${base}/x.txt`, "homework/x.txt", "runs.txt"];
  for (const path of [...want, ...left]) await put(src, `${folder}${path}`, path);
  await put(src, `${agentFolderKey(other.id)}/home/other-tenant-file.txt`, "W2's\n");
  await put(src, "desk/AGENTS.md", "desk\n");
  const body = { from_disk: SOURCE, from_agent_id: A.id, runs: [base], external: ext("paths") };
  for (const part of ["home", "workspace", "run"]) {
    const reply = await env.importInto(W1, { ...body, part, ...(part === "run" ? { run_id: base } : {}) });
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.body.same, true);
    assert.ok(!reply.text.includes(other.id) && !reply.text.includes("other-tenant-file"));
    const dest = join(env.disks.get(target).root, agentFolderKey(reply.body.agent_id));
    const paths = readdirSync(dest, { recursive: true }).filter((path) => path.endsWith(".txt") || path.endsWith(".json") || path.endsWith(".md") || path.endsWith(".tar") || path.endsWith(".hidden"));
    const taken = want.filter((path) => part === "run" || (!path.startsWith("runs/") && (part === "workspace" || path.startsWith("home/"))));
    assert.deepEqual(paths.sort(), taken.sort());
    for (const path of taken) assert.equal(readFileSync(join(dest, path), "utf8"), path);
    for (const path of left) assert.equal(existsSync(join(dest, path)), false);
  }
});

test("another workspace's agent's own disk is refused, for a run in that workspace and for one in none", { timeout: 60_000 }, async (t) => {
  const env = await setup(t);
  await env.diskOf(W1);
  const B = randomUUID();
  await env.store.agents.create({ id: B, name: "B", workspace: W2 }, { id: `rev-${randomUUID()}`, kind: "agentic", body: { version: 1, name: "B", instructions: "Answer.", skills: [], tools: [] } });
  await env.store.settings.put(agentDiskKey(B), { diskId: SOURCE });
  for (const [tag, ran] of [["w2", W2], ["none", undefined]]) {
    const S = await env.agentWith(undefined, [{ disk: SOURCE, workspace: ran }]);
    await put(env.source(), `${agentFolderKey(S.id)}/runs/${S.runs[0]}/work/w.txt`, "work on another workspace's agent's disk\n");
    const reply = await env.importInto(W1, { from_disk: SOURCE, from_agent_id: S.id, runs: S.runs, external: ext(`own-disk-${tag}`) });
    assert.equal(reply.status, 403, `${tag}: ${reply.text.slice(0, 300)}`);
  }
});

test("an agent in no workspace whose runs were started for two tenants (fetch groups) on one disk: listing only this tenant's run is refused, nothing written", { timeout: 60_000 }, async (t) => {
  const env = await setup(t);
  const target = await env.diskOf(W1);
  const before = snapshot(env.disks.get(target));
  const shared = await env.agentWith(undefined, [{ disk: SOURCE, fetchGroup: W2 }, { disk: SOURCE, fetchGroup: W1 }]);
  const [theirs, mine] = shared.runs;
  const folder = `${agentFolderKey(shared.id)}/`;
  await put(env.source(), `${folder}home/their-notes.txt`, "written by the other tenant's run\n");
  await put(env.source(), `${folder}runs/${theirs}/work/their-plan.txt`, "the other tenant's run\n");
  await put(env.source(), `${folder}runs/${mine}/work/mine.txt`, "mine\n");
  const reply = await env.importInto(W1, { from_disk: SOURCE, from_agent_id: shared.id, runs: [mine], external: ext("two-tenants") });
  assert.equal(reply.status, 403, `a run of the agent was started for another tenant, so its home/ is not this workspace's alone: ${reply.text.slice(0, 300)}`);
  assert.equal(await env.store.settings.get(importAgentKey("crm:agent:two-tenants")), undefined, "nothing reserved");
  assert.deepEqual(snapshot(env.disks.get(target)), before, "nothing written");
});

test("listing a run of no workspace that was started for another tenant (fetch group) is refused", { timeout: 60_000 }, async (t) => {
  const env = await setup(t);
  await env.diskOf(W1);
  const shared = await env.agentWith(undefined, [{ disk: SOURCE, fetchGroup: W2 }]);
  await put(env.source(), `${agentFolderKey(shared.id)}/runs/${shared.runs[0]}/work/plan.txt`, "the other tenant's run\n");
  const reply = await env.importInto(W1, { from_disk: SOURCE, from_agent_id: shared.id, runs: shared.runs, external: ext("their-run") });
  assert.equal(reply.status, 403, reply.text.slice(0, 300));
});

test("left_out names no run or file of another tenant", { timeout: 60_000 }, async (t) => {
  const env = await setup(t);
  await env.diskOf(W1);
  const shared = await env.agentWith(undefined, [{ disk: SOURCE, fetchGroup: W2 }, { disk: SOURCE, fetchGroup: W1 }]);
  const [theirs, mine] = shared.runs;
  await put(env.source(), `${agentFolderKey(shared.id)}/runs/${theirs}/work/their-sheet.xlsx`, "x");
  await put(env.source(), `${agentFolderKey(shared.id)}/runs/${mine}/work/mine.txt`, "mine\n");
  const reply = await env.importInto(W1, { from_disk: SOURCE, from_agent_id: shared.id, runs: [mine], external: ext("names") });
  assert.ok(reply.status === 403 || !JSON.stringify(reply.body?.left_out ?? []).includes(theirs), `another tenant's run id reached the caller: ${reply.text.slice(0, 300)}`);
  assert.ok(!reply.text.includes("their-sheet"), "another tenant's file name reached the caller");
});

test("a legacy agent and run in no workspace and no fetch group still import on the caller's word", { timeout: 60_000 }, async (t) => {
  const env = await setup(t);
  await env.diskOf(W1);
  const legacy = await env.agentWith(undefined, [{ disk: SOURCE }]);
  await put(env.source(), `${agentFolderKey(legacy.id)}/runs/${legacy.runs[0]}/work/w.txt`, "legacy\n");
  const reply = await env.importInto(W1, { from_disk: SOURCE, from_agent_id: legacy.id, runs: legacy.runs, external: ext("legacy") });
  assert.equal(reply.status, 200, reply.text);
});

test("runs missing, empty, over 1000, or holding a non-id is 422 on field runs, before any disk is read or id reserved", { timeout: 60_000 }, async (t) => {
  const env = await setup(t);
  await env.diskOf(W1);
  const A = await env.agentWith(W1, [{ disk: SOURCE, workspace: W1 }]);
  await put(env.source(), `${agentFolderKey(A.id)}/home/a.txt`, "a");
  const calls = env.source().calls.length;
  const cases = { missing: undefined, empty: [], over: Array.from({ length: 1001 }, (_, n) => `run-${n}`), blank: [""], slash: ["run-1/x"], dotdot: [".."], dot: ["."], lead: ["../x"], number: [1], nil: [null], string: A.runs[0], object: { 0: A.runs[0] }, nested: [[A.runs[0]]], long: ["r".repeat(129)], space: [" run"], nul: ["run\u0000"] };
  for (const [tag, runs] of Object.entries(cases)) {
    const body = { from_disk: SOURCE, from_agent_id: A.id, ...(runs === undefined ? {} : { runs }), external: ext(`v422-${tag}`) };
    const reply = await env.importInto(W1, body);
    assert.equal(reply.status, 422, `${tag}: ${reply.text.slice(0, 200)}`);
    assert.ok((reply.body.error.fields ?? []).some((f) => f.field === "runs" && f.reason === "invalid"), `${tag}: ${reply.text.slice(0, 300)}`);
    assert.equal(await env.store.settings.get(importAgentKey(`crm:agent:v422-${tag}`)), undefined, tag);
  }
  assert.equal(env.source().calls.length, calls, "the source is never read");
  const ok = await env.importInto(W1, { from_disk: SOURCE, from_agent_id: A.id, runs: Array.from({ length: 1000 }, () => A.runs[0]), external: ext("v422-max") });
  assert.equal(ok.status, 200, `1000 entries (duplicates) is in range: ${ok.text.slice(0, 200)}`);
});

test("each listed-run refusal comes before the source is listed, the target written or an id reserved", { timeout: 60_000 }, async (t) => {
  const env = await setup(t);
  const target = await env.diskOf(W1);
  const before = snapshot(env.disks.get(target));
  const A = await env.agentWith(undefined, [{ disk: SOURCE, workspace: W1 }, { disk: "dsk-00000000000000d2", workspace: W1 }]);
  const B = await env.agentWith(W1, [{ disk: SOURCE, workspace: W1 }]);
  const C = await env.agentWith(W2, [{ disk: SOURCE, workspace: W2 }]);
  await put(env.source(), `${agentFolderKey(A.id)}/home/a.txt`, "a");
  const listed = () => env.source().calls.filter((call) => call.op === "listPage").length;
  const lists = listed();
  const cases = { "not-of-agent": [A.runs[0], B.runs[0]], "other-workspace-agent-run": [C.runs[0]], "other-disk": [A.runs[0], A.runs[1]], "no-such-run": ["run-nobody"], "last-of-1000-bogus": [...Array.from({ length: 999 }, () => A.runs[0]), "run-nobody-2"] };
  for (const [tag, runs] of Object.entries(cases)) {
    const reply = await env.importInto(W1, { from_disk: SOURCE, from_agent_id: A.id, runs, external: ext(`ref-${tag}`) });
    assert.equal(reply.status, 403, `${tag}: ${reply.text.slice(0, 200)}`);
    assert.equal(await env.store.settings.get(importAgentKey(`crm:agent:ref-${tag}`)), undefined, tag);
  }
  assert.equal(listed(), lists, "the source was never listed");
  assert.deepEqual(snapshot(env.disks.get(target)), before);
});

test("a disk only this workspace's runs named can't be taken by another workspace's run, or one of no workspace, between the check and the copy", { timeout: 60_000 }, async (t) => {
  const env = await setup(t);
  await env.diskOf(W1);
  await env.agentWith(undefined, [{ disk: SOURCE, workspace: W1 }]);
  assert.equal(await env.store.settings.get(launchDiskKey(SOURCE)), undefined, "no row yet");
  assert.equal(await launchDiskHolder(env.store, SOURCE, W2), "theirs");
  assert.equal(await launchDiskHolder(env.store, SOURCE, null), "theirs");
});

test("an import destination needs exactly one reference or valid agent id", async t => {
  await serverStoreOnTarget();
  const env = await setup(t);
  const disk = env.source(await env.diskOf(W1));
  const { id, runs } = await env.agentWith(W1, [{ disk: SOURCE, workspace: W1 }]);
  await put(env.source(), agentFolderKey(id) + "/home/file", "source");
  const before = snapshot(disk);
  for (const target of [{}, { external: ext("both"), to_agent_id: id }, ...[null, "", 1, "../other", "x".repeat(129)].map(to_agent_id => ({ to_agent_id }))]) {
    const res = await env.importInto(W1, { from_agent_id: id, runs, ...target });
    assert.equal(res.status, 400, res.text);
    assert.equal(res.body.error.code, "bad_request");
    assert.ok(res.body.error.fields.some(issue => issue.field === "to_agent_id"));
  }
  assert.deepEqual(snapshot(disk), before);
  assert.equal(disk.requests.length, 0);
  assert.deepEqual(await env.store.settings.all({ prefix: "archil.import-agent." }), []);
});

test("an import destination outside the workspace, archived, purged or missing has one answer", async t => {
  await serverStoreOnTarget();
  const env = await setup(t);
  const disk = env.source(await env.diskOf(W1));
  const { id, runs } = await env.agentWith(W1, [{ disk: SOURCE, workspace: W1 }]);
  await put(env.source(), agentFolderKey(id) + "/home/file", "source");
  const archived = await env.agentWith(W1, []);
  const deleted = await env.agentWith(W1, []);
  for (const agent of [archived, deleted]) await env.store.agents.archive(agent.id, true);
  await env.store.agents.purge(deleted.id);
  const before = snapshot(disk);
  for (const to_agent_id of [(await env.agentWith(W2, [])).id, (await env.agentWith(undefined, [])).id, archived.id, deleted.id, randomUUID()]) {
    for (const dry of [true, false]) {
      const res = await env.importInto(W1, { from_agent_id: id, runs, to_agent_id, dry });
      assert.deepEqual([res.status, res.body.error?.code, res.body.error?.message], [404, "not_found", "no agent for this external reference"], res.text);
    }
  }
  assert.deepEqual(snapshot(disk), before);
  assert.equal(disk.requests.length, 0);
});
