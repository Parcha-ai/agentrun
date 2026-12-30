// An agent's folder copied from another disk onto the workspace's own (POST /v2/workspace/disk/import,
// workspace/disk-import.ts): every file at any depth, dot-names too, a large one in parts; each file's size, etag and MD5
// on both sides; of runs/ only the listed runs' folders; the disk read from never written; the refusals, provenance among
// them (the listed runs the agent's, in this workspace or none, on the disk; no run of the agent another workspace's);
// and the agent id reserved for a reference, which two imports at once share and the reference's first run takes.
// Then the copy itself over stub disks: every write under the agent's folder, the read-back, a short read, an abort.
// Over the fake control plane and fake disks.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { agentDiskKey, launchDiskKey, saveArchilSettings } from "../dist/archil-settings.js";
import { copyAgentFolder, importAgentKey, readOnly } from "../dist/workspace/disk-import.js";
import { agentFolderKey } from "../dist/workspace/workspace-disk.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { serve, withEnv } from "./support.mjs";

const KEY = "fake-archil-account-key-0007";
const REGION = "aws-us-east-1";
const SCOPED = randomBytes(24).toString("hex");
const OPERATOR = randomBytes(24).toString("hex");
const W1 = "org:acme.one_1";
const W2 = "org:other-2";
const SOURCE = "dsk-00000000000000a1";
const WRITES = new Set(["putObject", "createObject", "appendObject", "createUpload", "uploadPart", "completeUpload", "abortUpload", "deleteObject", "deleteObjects", "exec"]);
const md5 = (bytes) => createHash("md5").update(bytes).digest("hex");

async function setup(t, { archil = true } = {}) {
  withEnv(t, { ARCHIL_API_KEY: KEY }, ["ARCHIL_API_KEY", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE", "AGENTRUN_ARCHIL_PLACEMENT"]);
  const control = archilControlFetch({ region: REGION, strict: true });
  const disks = new Map();
  const made = [];
  const makeDisk = (options) => {
    made.push({ disk: options.disk, region: options.region });
    if (!disks.has(options.disk)) disks.set(options.disk, Object.assign(new FakeArchilDisk(), { id: options.disk }));
    return disks.get(options.disk);
  };
  const server = await serve(t, { runner: false, apiOnly: true, tokens: [{ id: "v2", token: SCOPED }, { id: "ops", token: OPERATOR }], workspaceTokens: ["v2"],
    archilControl: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk } });
  if (archil) await saveArchilSettings(server.store, { region: REGION, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  const send = async (method, path, { workspace, token = SCOPED, body, headers = {} } = {}) => {
    const res = await fetch(`${server.url}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(workspace === undefined ? {} : { "agentrun-workspace": workspace }), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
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
  /** An agent (in `workspace`, or none), with one run whose launch named disk `disk`, in workspace `ran` (null: none). */
  const agentWithRunOn = async (disk, workspace, ran = workspace ?? W1) => {
    const id = randomUUID(), revisionId = `rev-${randomUUID()}`;
    await server.store.agents.create({ id, name: "Old", ...(workspace === undefined ? {} : { workspace }) }, { id: revisionId, kind: "agentic", body: { version: 1, name: "Old", instructions: "Answer.", skills: [], tools: [] } });
    await runOn(disk, id, revisionId, ran);
    return id;
  };
  const runOn = (disk, agentId, revisionId, ran) => server.store.runs.create({ id: `run-${randomUUID()}`, agentId, revisionId, ...(ran === null ? {} : { workspace: ran }) }, { body: { input: { content: "Hi" }, archil_disk: { disk_id: disk, kind: "launch", region: REGION } } });
  const source = (id = SOURCE) => {
    if (!disks.has(id)) makeDisk({ disk: id, region: REGION });
    return disks.get(id);
  };
  /** The ids of agent `agentId`'s runs, those that named `disk` when given. */
  const runsOf = async (agentId, disk) => (await server.store.runs.list({ agentId, purged: true })).filter((run) => disk === undefined || run.disk === disk).map((run) => run.id);
  /** An import; with no `runs`, it lists the agent's runs on the disk (else its runs, else one no agent has). */
  const importInto = async (workspace, body, options = {}) => {
    const runs = body.runs ?? [(await runsOf(body.from_agent_id, body.from_disk)), (await runsOf(body.from_agent_id))].find((ids) => ids.length) ?? ["run-none"];
    return send("POST", "/v2/workspace/disk/import", { workspace, body: { ...body, runs }, ...options });
  };
  return { ...server, disks, made, send, diskOf, agentWithRunOn, runOn, runsOf, source, importInto };
}

/** The source disk's files and the calls that change a disk, to compare before and after. */
const snapshot = (disk) => ({ files: [...disk.files.entries()].map(([key, bytes]) => [key, md5(bytes)]).sort(), writes: disk.calls.filter((call) => WRITES.has(call.op)).length });

test("an agent's folder is copied whole onto the workspace's disk, each file with its size, etag and MD5 on both sides; the disk read from is untouched", { timeout: 120_000 }, async (t) => {
  const env = await setup(t);
  const target = await env.diskOf(W1);
  const old = await env.agentWithRunOn(SOURCE, undefined);
  const [run] = await env.runsOf(old);
  const disk = env.source();
  const big = randomBytes(16 * 1024 * 1024 + 1234);
  const files = {
    "home/AGENTS.md": Buffer.from("You own billing.\n"),
    "home/.config/settings.json": Buffer.from("{\"a\":1}\n"),
    "workspace/a/b/c/d/e/deep.txt": Buffer.from("deep\n"),
    [`runs/${run}/work/empty.txt`]: Buffer.alloc(0),
    [`runs/${run}/work/big.bin`]: big,
  };
  for (const [path, bytes] of Object.entries(files)) await disk.putObject(`${agentFolderKey(old)}/${path}`, bytes);
  // Not taken: a run the caller does not list, and a file outside home/, workspace/ and runs/.
  await disk.putObject(`${agentFolderKey(old)}/runs/run-unlisted/work/x.txt`, Buffer.from("not listed\n"));
  await disk.putObject(`${agentFolderKey(old)}/notes.md`, Buffer.from("loose\n"));
  await disk.putObject(`${agentFolderKey(randomUUID())}/other.txt`, Buffer.from("another agent's\n"));
  await disk.putObject("desk/AGENTS.md", Buffer.from("not an agent's\n"));
  const before = snapshot(disk);

  const reply = await env.importInto(W1, { from_disk: SOURCE, from_agent_id: old, external: { source: "crm", kind: "agent", id: "billing" } });
  assert.equal(reply.status, 200, reply.text);
  assert.deepEqual(snapshot(disk), before, "nothing written to the disk read from");
  assert.equal(reply.body.disk_id, target);
  assert.deepEqual(reply.body.not_copied, [{ path: "notes.md", reason: "not under home/, workspace/ or a listed run" }, { path: "runs/run-unlisted/work/x.txt", reason: "not a listed run" }]);
  assert.deepEqual(reply.body.files.map((file) => file.path).sort(), Object.keys(files).sort());
  const to = env.disks.get(target);
  for (const file of reply.body.files) {
    const bytes = files[file.path];
    assert.deepEqual(file, { path: file.path, size: bytes.length, source_etag: md5(bytes), md5: md5(bytes), written: { size: bytes.length, etag: md5(bytes), md5: md5(bytes) } }, file.path);
    assert.ok(Buffer.from(to.files.get(`${agentFolderKey(reply.body.agent_id)}/${file.path}`)).equals(bytes), file.path);
  }
  assert.ok(to.calls.some((call) => call.op === "completeUpload" && call.parts === 2), "the large file in two parts");
  assert.deepEqual([...env.made.filter((one) => one.disk === SOURCE).map((one) => one.region)].at(-1), REGION);
  const doc = (await env.send("GET", "/v2/openapi.json", { workspace: W1 })).body;
  assert.ok(doc.paths["/workspace/disk/import"].post, "documented");

  // Again: the same agent, the same files, the source still untouched.
  const again = await env.importInto(W1, { from_disk: SOURCE, from_agent_id: old, external: { source: "crm", kind: "agent", id: "billing" } });
  assert.equal(again.status, 200, again.text);
  assert.equal(again.body.agent_id, reply.body.agent_id);
  assert.deepEqual(again.body.files, reply.body.files);
  assert.deepEqual(snapshot(disk), before);
});

test("an import is refused unless it is the server's token in a workspace, from a disk one of the agent's runs used that is no workspace's own and no other workspace's, for an agent of no workspace or this one", { timeout: 120_000 }, async (t) => {
  const env = await setup(t);
  const target = await env.diskOf(W1);
  const otherDisk = await env.diskOf(W2);
  const old = await env.agentWithRunOn(SOURCE, undefined);
  const theirs = await env.agentWithRunOn("dsk-00000000000000b3", W2);
  const elsewhere = await env.agentWithRunOn("dsk-00000000000000b2", undefined);
  const disk = env.source();
  for (const agent of [old, elsewhere]) await disk.putObject(`${agentFolderKey(agent)}/home/AGENTS.md`, Buffer.from(`${agent}\n`));
  await env.source("dsk-00000000000000b3").putObject(`${agentFolderKey(theirs)}/home/AGENTS.md`, Buffer.from("theirs\n"));
  const before = snapshot(disk);
  const to = env.disks.get(target);
  const held = [...to.files.keys()].sort();
  const body = { from_disk: SOURCE, from_agent_id: old, external: { source: "crm", kind: "agent", id: "refused" } };
  const refused = async (reply, words, status = 403) => {
    assert.equal(reply.status, status, reply.text);
    if (words) assert.match(reply.body.error.message, words);
  };

  // Not the server's token in a workspace.
  await refused(await env.importInto(undefined, body, { token: OPERATOR }), /AgentRun-Workspace/);
  await refused(await env.importInto(W1, body, { headers: { "agentrun-caller": "person-1" } }), /no person/);
  await refused(await env.importInto(W1, body, { headers: { "agentrun-caller": "" } }), undefined, 400);
  // The disk is a workspace's own: another's, or this one's.
  await refused(await env.importInto(W1, { ...body, from_disk: otherDisk }), /a workspace's own disk/);
  await refused(await env.importInto(W1, { ...body, from_disk: target }), /own disk/, 400);
  // A launch disk another workspace holds.
  await env.store.settings.put(launchDiskKey(SOURCE), { workspace: W2 });
  await refused(await env.importInto(W1, body), /held by another workspace/);
  await env.store.settings.put(launchDiskKey(SOURCE), { shared: true });
  await refused(await env.importInto(W1, body), /held by another workspace/);
  await env.store.settings.remove(launchDiskKey(SOURCE));
  // No such agent, and another workspace's agent (one of whose runs did use the disk).
  await refused(await env.importInto(W1, { ...body, from_agent_id: randomUUID() }), /no such agent/);
  await refused(await env.importInto(W1, { ...body, from_disk: "dsk-00000000000000b3", from_agent_id: theirs }), /the agent is another workspace's/);
  // No run of the agent ever named the disk.
  await refused(await env.importInto(W1, { ...body, from_agent_id: elsewhere }), /no run of the agent used that disk/);
  // A body this route does not take: another field, or no run listed.
  await refused(await env.importInto(W1, { ...body, to_disk: target }), undefined, 422);
  await refused(await env.importInto(W1, { ...body, runs: [] }), undefined, 422);

  assert.deepEqual([...to.files.keys()].sort(), held, "nothing copied");
  assert.equal(await env.store.settings.get(importAgentKey("crm:agent:refused")), undefined, "no id reserved");
  assert.deepEqual(snapshot(disk), before, "nothing written to the disk read from");
  // The same request, allowed, copies.
  const allowed = await env.importInto(W1, body);
  assert.equal(allowed.status, 200, allowed.text);
  assert.deepEqual(allowed.body.files.map((file) => file.path), ["home/AGENTS.md"]);
});

test("two imports of one reference at once copy to one agent id, and the reference's first run takes it", { timeout: 120_000 }, async (t) => {
  const env = await setup(t);
  await env.diskOf(W1);
  const old = await env.agentWithRunOn(SOURCE, undefined);
  await env.source().putObject(`${agentFolderKey(old)}/home/AGENTS.md`, Buffer.from("x\n"));
  const external = { source: "crm", kind: "agent", id: "raced" };
  const both = await Promise.all([0, 1].map(() => env.importInto(W1, { from_disk: SOURCE, from_agent_id: old, external })));
  for (const reply of both) assert.equal(reply.status, 200, reply.text);
  const [{ body: { agent_id: id } }] = both;
  assert.equal(both[1].body.agent_id, id);
  assert.equal(await env.store.agents.byExternal("crm:agent:raced"), undefined, "no agent is made by an import");

  const run = (workspace, ref) => env.send("POST", "/v2/runs", { workspace, body: { external: { ...ref, version: "1" }, definition: { name: "Raced", instructions: "Answer.", skills: [], tools: [] }, input: { content: "Hello." } } });
  const first = await run(W1, external);
  assert.equal(first.status, 202, first.text);
  assert.equal(first.body.agent_id, id, "the first run takes the reserved id");
  assert.equal(await env.store.agents.workspace(id), W1);
  // An id reserved in W1 is W1's alone: an import into W2 for the reference is refused, and W2's first run of a reference
  // W1 reserved makes an agent of its own.
  await env.diskOf(W2);
  const theirsOld = await env.agentWithRunOn("dsk-00000000000000b4", undefined, W2);
  const crossed = await env.importInto(W2, { from_disk: "dsk-00000000000000b4", from_agent_id: theirsOld, external });
  assert.equal(crossed.status, 404, crossed.text);
  const reserved = { source: "crm", kind: "agent", id: "reserved-in-w1" };
  const mine = await env.importInto(W1, { from_disk: SOURCE, from_agent_id: old, external: reserved });
  assert.equal(mine.status, 200, mine.text);
  const theirs = await run(W2, reserved);
  assert.equal(theirs.status, 202, theirs.text);
  assert.notEqual(theirs.body.agent_id, mine.body.agent_id);
});

test("the runs listed must be the agent's, in this workspace or none, on the disk; no run of the agent may be another workspace's; another workspace's agent's own disk refuses", { timeout: 120_000 }, async (t) => {
  const env = await setup(t);
  const target = await env.diskOf(W1);
  const to = env.disks.get(target);
  const held = [...to.files.keys()].sort();
  const disk = (n) => `dsk-00000000000000${n}`;
  const ext = (id) => ({ source: "crm", kind: "agent", id });
  const refused = async (reply, words) => {
    assert.equal(reply.status, 403, reply.text);
    assert.match(reply.body.error.message, words);
  };
  const ownedBy = async (diskId, workspace) => {
    const id = randomUUID();
    await env.store.agents.create({ id, name: "Owner", workspace }, { id: `rev-${randomUUID()}`, kind: "agentic", body: { version: 1, name: "Owner", instructions: "Answer.", skills: [], tools: [] } });
    await env.store.settings.put(agentDiskKey(id), { diskId });
    return id;
  };
  /** A second run of `agentId` on `diskId`, in `ran`. */
  const another = async (diskId, agentId, ran) => {
    const before = await env.runsOf(agentId);
    await env.runOn(diskId, agentId, (await env.store.agents.get(agentId)).currentRevision, ran);
    return (await env.runsOf(agentId)).find((id) => !before.includes(id));
  };
  const sources = [];
  const filed = async (diskId, agentId) => {
    const source = env.source(diskId);
    await source.putObject(`${agentFolderKey(agentId)}/home/AGENTS.md`, Buffer.from(`${diskId}\n`));
    for (const run of await env.runsOf(agentId, diskId)) await source.putObject(`${agentFolderKey(agentId)}/runs/${run}/work/out.txt`, Buffer.from(`${run}\n`));
    sources.push([source, snapshot(source)]);
  };
  const body = async (n, agentId, runs) => ({ from_disk: disk(n), from_agent_id: agentId, runs: runs ?? await env.runsOf(agentId, disk(n)), external: ext(n) });

  // An agent in no workspace, its W1 run listed: another run of it was W2's, on this disk or any.
  const shared = await env.agentWithRunOn(disk("c1"), undefined, W1);
  const [mineOnShared] = await env.runsOf(shared);
  await another(disk("c1"), shared, W2);
  await filed(disk("c1"), shared);
  assert.equal(await env.store.settings.get(launchDiskKey(disk("c1"))), undefined);
  await refused(await env.importInto(W1, await body("c1", shared, [mineOnShared])), /a run of the agent is another workspace's/);
  const roaming = await env.agentWithRunOn(disk("c8"), undefined, W1);
  await env.agentWithRunOn(disk("c9"), undefined, W1);
  await env.runOn(disk("cc"), roaming, (await env.store.agents.get(roaming)).currentRevision, W2);
  await filed(disk("c8"), roaming);
  await refused(await env.importInto(W1, await body("c8", roaming)), /a run of the agent is another workspace's/);
  // A listed run of another workspace, of another agent, or one that never named the disk.
  const split = await env.agentWithRunOn(disk("c4"), undefined, W1);
  const theirs = await another(disk("c4"), split, W2);
  await filed(disk("c4"), split);
  await refused(await env.importInto(W1, await body("c4", split, [...await env.runsOf(split, disk("c4"))])), new RegExp(`listed run ${theirs} is another workspace's`));
  const one = await env.agentWithRunOn(disk("c9"), undefined, W1);
  const other = (await env.runsOf(await env.agentWithRunOn(disk("c9"), undefined, W1)))[0];
  await filed(disk("c9"), one);
  await refused(await env.importInto(W1, await body("c9", one, [...await env.runsOf(one, disk("c9")), other])), new RegExp(`listed run ${other} is not a run of the agent`));
  const twice = await env.agentWithRunOn(disk("ca"), undefined, W1);
  const elsewhere = await another(disk("cb"), twice, W1);
  await filed(disk("ca"), twice);
  await refused(await env.importInto(W1, await body("ca", twice, [...await env.runsOf(twice, disk("ca")), elsewhere])), new RegExp(`listed run ${elsewhere} never named the disk`));
  // Another workspace's agent's own disk, named by a run in that workspace of an agent in no workspace; and when only
  // this workspace's runs named it.
  await ownedBy(disk("c5"), W2);
  const visitor = await env.agentWithRunOn(disk("c5"), undefined, W2);
  await filed(disk("c5"), visitor);
  await refused(await env.importInto(W1, await body("c5", visitor)), /another workspace's agent's own disk/);
  await ownedBy(disk("c6"), W2);
  const named = await env.agentWithRunOn(disk("c6"), undefined, W1);
  await filed(disk("c6"), named);
  await refused(await env.importInto(W1, await body("c6", named)), /another workspace's agent's own disk/);

  assert.deepEqual([...to.files.keys()].sort(), held, "nothing copied");
  for (const id of ["c1", "c8", "c4", "c9", "ca", "c5", "c6"]) assert.equal(await env.store.settings.get(importAgentKey(`crm:agent:${id}`)), undefined, id);
  for (const [source, before] of sources) assert.deepEqual(snapshot(source), before);

  // A run in no workspace, listed by the caller, is copied; so is this workspace's agent's own disk's.
  const unscoped = await env.agentWithRunOn(disk("c2"), undefined, null);
  const [unscopedRun] = await env.runsOf(unscoped);
  await filed(disk("c2"), unscoped);
  const vouched = await env.importInto(W1, await body("c2", unscoped));
  assert.equal(vouched.status, 200, vouched.text);
  assert.deepEqual(vouched.body.files.map((file) => file.path), ["home/AGENTS.md", `runs/${unscopedRun}/work/out.txt`]);
  await ownedBy(disk("c7"), W1);
  const ours = await env.agentWithRunOn(disk("c7"), undefined, W1);
  await filed(disk("c7"), ours);
  const allowed = await env.importInto(W1, await body("c7", ours));
  assert.equal(allowed.status, 200, allowed.text);
  assert.deepEqual(allowed.body.files.map((file) => file.path), ["home/AGENTS.md", `runs/${(await env.runsOf(ours))[0]}/work/out.txt`]);
});

test("in Mode 1 an import is 412 before any disk is opened or any id reserved", { timeout: 60_000 }, async (t) => {
  const env = await setup(t, { archil: false });
  const old = await env.agentWithRunOn(SOURCE, undefined);
  const reply = await env.importInto(W1, { from_disk: SOURCE, from_agent_id: old, external: { source: "crm", kind: "agent", id: "mode-1" } });
  assert.equal(reply.status, 412, reply.text);
  assert.equal(await env.store.settings.get(importAgentKey("crm:agent:mode-1")), undefined);
  assert.equal(env.disks.size, 0, "no disk opened");
});

test("two workspaces importing one reference at once: one copies, the reservation names it, the other's disk is untouched", { timeout: 60_000 }, async (t) => {
  const env = await setup(t);
  const into = { [W1]: await env.diskOf(W1), [W2]: await env.diskOf(W2) };
  const from = { [W1]: "dsk-00000000000000d1", [W2]: "dsk-00000000000000d2" };
  const agents = {};
  for (const workspace of [W1, W2]) {
    agents[workspace] = await env.agentWithRunOn(from[workspace], undefined, workspace);
    await env.source(from[workspace]).putObject(`${agentFolderKey(agents[workspace])}/home/a.txt`, Buffer.from(workspace));
  }
  const before = Object.fromEntries([W1, W2].map((workspace) => [workspace, [...env.disks.get(into[workspace]).files.keys()].sort()]));
  const external = { source: "crm", kind: "agent", id: "contested" };
  const replies = await Promise.all([W1, W2].map((workspace) => env.importInto(workspace, { from_disk: from[workspace], from_agent_id: agents[workspace], external })));
  assert.deepEqual(replies.map((reply) => reply.status).sort(), [200, 404], replies.map((reply) => reply.text).join("\n"));
  const winner = replies[0].status === 200 ? W1 : W2;
  const loser = winner === W1 ? W2 : W1;
  assert.equal((await env.store.settings.get(importAgentKey("crm:agent:contested"))).workspace, winner);
  assert.deepEqual([...env.disks.get(into[loser]).files.keys()].sort(), before[loser]);
});

test("a link in the agent's folder is named in not_copied and its target never read", { timeout: 60_000 }, async (t) => {
  const env = await setup(t);
  await env.diskOf(W1);
  const old = await env.agentWithRunOn(SOURCE, undefined);
  const disk = env.source();
  await disk.putObject(`${agentFolderKey(old)}/home/a.txt`, Buffer.from("a"));
  await disk.putObject("desk/notes.txt", Buffer.from("not the agent's\n"));
  disk.links.set(`${agentFolderKey(old)}/home/escape`, "../../../desk/notes.txt");
  const before = snapshot(disk);
  const reply = await env.importInto(W1, { from_disk: SOURCE, from_agent_id: old, external: { source: "crm", kind: "agent", id: "linked" } });
  assert.equal(reply.status, 200, reply.text);
  assert.deepEqual(reply.body.files.map((file) => file.path), ["home/a.txt"]);
  assert.deepEqual(reply.body.not_copied.map((file) => file.path), ["home/escape"]);
  assert.deepEqual(snapshot(disk), before);
  assert.ok(!disk.calls.some((call) => call.op === "getRangeStream" && call.key === "desk/notes.txt"), "the link's target is never read");
});

test("a file the destination refuses is named in not_copied with nothing left at its path, and the rest are copied", { timeout: 60_000 }, async (t) => {
  const env = await setup(t);
  const target = await env.diskOf(W1);
  const old = await env.agentWithRunOn(SOURCE, undefined);
  const disk = env.source();
  await disk.putObject(`${agentFolderKey(old)}/home/ok.txt`, Buffer.from("ok"));
  await disk.putObject(`${agentFolderKey(old)}/workspace/sub/blocked.txt`, Buffer.from("blocked"));
  const external = { source: "crm", kind: "agent", id: "blocked" };
  const first = await env.importInto(W1, { from_disk: SOURCE, from_agent_id: old, external });
  assert.equal(first.status, 200, first.text);
  const to = env.disks.get(target);
  const folder = agentFolderKey(first.body.agent_id);
  await to.deleteObject(`${folder}/workspace/sub/blocked.txt`);
  const release = to.delegate(`${folder}/workspace/sub`);
  const again = await env.importInto(W1, { from_disk: SOURCE, from_agent_id: old, external });
  release();
  assert.equal(again.status, 200, again.text);
  assert.deepEqual(again.body.files.map((file) => file.path), ["home/ok.txt"]);
  assert.deepEqual(again.body.not_copied.map((file) => file.path), ["workspace/sub/blocked.txt"]);
  assert.equal(to.files.has(`${folder}/workspace/sub/blocked.txt`), false);
});

// The copy over stub disks (copyAgentFolder).

const FROM = "0f0e0d0c-0000-4000-8000-00000000000a";
const TO = "0f0e0d0c-0000-4000-8000-00000000000b";
const RUNS = new Set(["run-1"]);

/** A list-and-read disk whose listing gives `entries` ([key, bytes]) as they are, whatever the prefix. */
const listing = (entries) => ({
  id: "dsk-0000000000000f01",
  calls: [],
  async listPage(prefix) { this.calls.push({ op: "listPage", prefix }); return { objects: entries.map(([key, bytes]) => ({ key, size: bytes.length })), commonPrefixes: [] }; },
  async *getRangeStream(key) {
    this.calls.push({ op: "getRangeStream", key });
    const bytes = entries.find(([one]) => one === key)[1];
    for (let at = 0; at < bytes.length; at += 1 << 20) yield bytes.subarray(at, at + (1 << 20));
  },
});

/** A disk that keeps what is written, and lists and reads it back (read back through `change`). */
const keeping = (change = (bytes) => bytes) => {
  const files = new Map();
  return {
    files, calls: [], parts: [], failPart: undefined,
    async putObject(key, body) { this.calls.push({ op: "putObject", key }); files.set(key, Buffer.from(body)); },
    async createUpload(key) { this.calls.push({ op: "createUpload", key }); return "upload-1"; },
    async uploadPart(key, id, n, body) {
      this.calls.push({ op: "uploadPart", key, n });
      if (this.failPart === n) throw new Error("part refused");
      this.parts.push(Buffer.from(body));
      return { partNumber: n, etag: `e${n}` };
    },
    async completeUpload(key) { this.calls.push({ op: "completeUpload", key }); files.set(key, Buffer.concat(this.parts)); },
    async abortUpload(key, id) { this.calls.push({ op: "abortUpload", key, id }); },
    async listPage(prefix) { return { objects: [...files].filter(([key]) => key.startsWith(prefix)).map(([key, bytes]) => ({ key, size: bytes.length, etag: md5(bytes) })), commonPrefixes: [] }; },
    async *getRangeStream(key) { yield change(files.get(key)); },
  };
};

test("the disk read from is seen through a view that can list and read and nothing else", () => {
  const view = readOnly(new FakeArchilDisk());
  assert.deepEqual(Object.keys(view).sort(), ["getRangeStream", "id", "listPage"]);
  for (const name of WRITES) assert.equal(view[name], undefined, name);
  assert.equal(Object.getPrototypeOf(view), Object.prototype);
});

test("every write stays under the destination agent's folder: a listed key outside the source folder, or with a '..', '.' or empty segment, is not copied", async () => {
  const source = `${agentFolderKey(FROM)}/`, folder = `${agentFolderKey(TO)}/`;
  const from = listing([
    [`${source}home/ok.txt`, Buffer.from("ok")],
    [`${source}../../desk/AGENTS.md`, Buffer.from("planted")],
    [`${source}home/./b.txt`, Buffer.from("dot")],
    [`${source}home//b.txt`, Buffer.from("empty")],
    ["agents/someone-else/x.txt", Buffer.from("other")],
  ]);
  const to = keeping();
  const answer = await copyAgentFolder(from, FROM, to, TO, RUNS);
  assert.deepEqual([...to.files.keys()], [`${folder}home/ok.txt`]);
  assert.deepEqual(answer.files.map((file) => file.path), ["home/ok.txt"]);
  assert.deepEqual(answer.not_copied, [
    { path: "../../desk/AGENTS.md", reason: "outside the agent's folder" },
    { path: "home/./b.txt", reason: "outside the agent's folder" },
    { path: "home//b.txt", reason: "outside the agent's folder" },
    { path: "agents/someone-else/x.txt", reason: "outside the agent's folder" },
  ]);
  assert.ok(!from.calls.some((call) => call.op === "getRangeStream" && call.key !== `${source}home/ok.txt`), "no refused key is read");
});

test("a multipart write that fails part-way is aborted on the destination and never completed; the source is only listed and read", async () => {
  const source = `${agentFolderKey(FROM)}/`;
  const from = listing([[`${source}home/big.bin`, randomBytes(16 * 1024 * 1024 * 2 + 10)], [`${source}home/small.txt`, Buffer.from("s")]]);
  const to = keeping();
  to.failPart = 2;
  const answer = await copyAgentFolder(from, FROM, to, TO, RUNS);
  assert.deepEqual(answer.not_copied.map((file) => file.path), ["home/big.bin"]);
  assert.deepEqual(answer.files.map((file) => file.path), ["home/small.txt"]);
  assert.ok(to.calls.some((call) => call.op === "abortUpload" && call.id === "upload-1"), "aborted");
  assert.ok(!to.calls.some((call) => call.op === "completeUpload"), "never completed");
  assert.deepEqual([...new Set(from.calls.map((call) => call.op))].sort(), ["getRangeStream", "listPage"]);
  assert.equal(to.files.has(`${agentFolderKey(TO)}/home/big.bin`), false);
});

test("the destination's MD5 is of the bytes read back, not of the bytes sent", async () => {
  const bytes = Buffer.from("the bytes sent\n");
  const flipped = (body) => Buffer.from(body.map((byte) => byte ^ 1));
  const answer = await copyAgentFolder(listing([[`${agentFolderKey(FROM)}/home/f.txt`, bytes]]), FROM, keeping(flipped), TO, RUNS);
  assert.equal(answer.files.length, 1);
  assert.equal(answer.files[0].md5, md5(bytes));
  assert.equal(answer.files[0].written.md5, md5(flipped(bytes)));
});

test("a source that streams fewer bytes than it listed is not copied, and nothing is left at its path", async () => {
  const from = {
    id: "dsk-0000000000000f02",
    async listPage() { return { objects: [{ key: `${agentFolderKey(FROM)}/home/short.txt`, size: 100 }], commonPrefixes: [] }; },
    async *getRangeStream() { yield Buffer.from("forty bytes of the hundred it listed...."); },
  };
  const to = keeping();
  const answer = await copyAgentFolder(from, FROM, to, TO, RUNS);
  assert.deepEqual(answer.files, []);
  assert.deepEqual(answer.not_copied.map((file) => file.path), ["home/short.txt"]);
  assert.equal(to.files.size, 0);
});

test("of runs/, only the folders of the runs listed are copied; home/ and workspace/ are, and nothing else", async () => {
  const source = `${agentFolderKey(FROM)}/`;
  const keys = ["home/h.txt", "workspace/repo/w.txt", "runs/run-1/work/a.txt", "runs/run-2/work/b.txt", "runs/run-1", "runs/run-10/work/c.txt", "home", "learning/note.md", "AGENTS.md"];
  const to = keeping();
  const answer = await copyAgentFolder(listing(keys.map((key) => [`${source}${key}`, Buffer.from(key)])), FROM, to, TO, RUNS);
  assert.deepEqual(answer.files.map((file) => file.path), ["home/h.txt", "workspace/repo/w.txt", "runs/run-1/work/a.txt"]);
  assert.deepEqual(answer.not_copied, [
    { path: "runs/run-2/work/b.txt", reason: "not a listed run" },
    { path: "runs/run-1", reason: "not a listed run" },
    { path: "runs/run-10/work/c.txt", reason: "not a listed run" },
    { path: "home", reason: "not under home/, workspace/ or a listed run" },
    { path: "learning/note.md", reason: "not under home/, workspace/ or a listed run" },
    { path: "AGENTS.md", reason: "not under home/, workspace/ or a listed run" },
  ]);
  assert.deepEqual([...to.files.keys()].sort(), answer.files.map((file) => `${agentFolderKey(TO)}/${file.path}`).sort());
});

test("a listed run's folder a computer mounted is not copied", async () => {
  const source = `${agentFolderKey(FROM)}/`;
  const to = keeping();
  const answer = await copyAgentFolder(listing(["runs/run-1/work/a.txt", "runs/run-1/mounted", "home/mounted", "home/h.txt"].map((key) => [`${source}${key}`, Buffer.from(key)])), FROM, to, TO, RUNS);
  assert.deepEqual(answer.files.map((file) => file.path), ["home/mounted", "home/h.txt"]);
  assert.deepEqual(answer.not_copied.map((file) => file.path), ["runs/run-1/work/a.txt", "runs/run-1/mounted"]);
  assert.match(answer.not_copied[0].reason, /read through the run/);
});
