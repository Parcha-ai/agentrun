// Workspace disk import through the operator route and local exec mounts.
import { join } from "node:path";
import { readFileSync, readdirSync, existsSync, symlinkSync, readlinkSync, lstatSync, chmodSync, mkdirSync, truncateSync, writeFileSync, utimesSync, statSync, rmSync } from "node:fs";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { agentDiskKey, launchDiskKey, runDiskKey, saveArchilSettings, workspaceDiskKey, regionS3Url } from "../dist/archil-settings.js";
import { ArchilDiskMissing } from "../dist/workspace/archil-disk.js";
import { importCommand } from "../dist/workspace/import-command.js";
import { archilWorkspace } from "../dist/workspace/archil.js";
import { holdSynced, pullFolder, storedFolder } from "../dist/workspace/synced-folder.js";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { copyAgentFolder, importAgentKey } from "../dist/workspace/disk-import.js";
import { openCopyPage } from "../dist/workspace/run-copies.js";
import { pointerHash, saveSignIn } from "../dist/sign-ins-store.js";
import { agentFolderKey } from "../dist/workspace/workspace-disk.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { ImportDisk, localOwner } from "./fixtures/import-disk.mjs";
import { volumeDisk } from "./fixtures/server-files-volume.mjs";
import { takeServerFiles } from "../dist/workspace/server-files.js";
import { serverFilesKey, DiskBusy } from "../dist/store/server-files.js";
import { serverStoreOnTarget } from "./store-target.mjs";
import { openRunWorkspace } from "../dist/workspace/run-workspace.js";
import { readLaunchBody } from "../dist/run-launch.js";
import { armed, fakeClock, until } from "./trigger-support.mjs";
import { serve, withEnv } from "./support.mjs";

const smallLimit = 8 * 1024 * 1024;
const KEY = "fake-archil-account-key-0007";
const REGION = "aws-us-east-1";
const SCOPED = randomBytes(24).toString("hex");
const OPERATOR = randomBytes(24).toString("hex");
const W1 = "org:acme.one_1";
const W2 = "org:other-2";
const SOURCE = "dsk-00000000000000a1";
const WRITES = new Set(["putObject", "createObject", "appendObject", "createUpload", "uploadPart", "completeUpload", "abortUpload", "deleteObject", "deleteObjects", "exec"]);
const md5 = (bytes) => createHash("md5").update(bytes).digest("hex");

async function setup(t, { archil = true, deleteAt, triggerClock } = {}) {
  withEnv(t, { ARCHIL_API_KEY: KEY }, ["ARCHIL_API_KEY", "AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE", "AGENTRUN_ARCHIL_PLACEMENT"]);
  const control = archilControlFetch({ region: REGION, strict: true });
  const disks = new Map();
  const made = [];
  const makeDisk = (options) => {
    made.push(options);
    if (!disks.has(options.disk)) disks.set(options.disk, new ImportDisk(t, disks, options.disk));
    return disks.get(options.disk);
  };
  const server = await serve(t, { runner: false, apiOnly: true, triggerClock, tokens: [{ id: "v2", token: SCOPED }, { id: "ops", token: OPERATOR }], workspaceTokens: ["v2"], ...(deleteAt ? { agentDeleteAt: deleteAt } : {}),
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
  /** An agent (in `workspace`, or none), with one run whose launch named disk `disk`, in workspace `ran` (null: none;
   *  `{ fetchGroup }`: none, and its start named that account). */
  const agentWithRunOn = async (disk, workspace, ran = workspace ?? W1) => {
    const id = randomUUID(), revisionId = `rev-${randomUUID()}`;
    await server.store.agents.create({ id, name: "Old", ...(workspace === undefined ? {} : { workspace }) }, { id: revisionId, kind: "agentic", body: { version: 1, name: "Old", instructions: "Answer.", skills: [], tools: [] } });
    await runOn(disk, id, revisionId, ran);
    return id;
  };
  const runOn = async (disk, agentId, revisionId, ran, withheld = false) => {
    const id = `run-${randomUUID()}`;
    await server.store.runs.create({ id, agentId, revisionId, ...(typeof ran === "string" ? { workspace: ran } : ran) },
      { body: { place: { mode: "runner" }, input: { content: "Hi" }, ...(disk ? { archil_disk: { disk_id: disk, kind: "launch", region: REGION } } : {}) } });
    const claim = await server.store.claim(id, "runner", { leaseMs: 60_000 });
    if (withheld === "working") return id;
    if (withheld) await server.store.runs.update(claim, { signInHanded: ["a".repeat(64)] });
    await server.store.runs.update(claim, { state: "ended", endedAt: Date.now() });
    return id;
  };
  const source = (id = SOURCE) => {
    if (!disks.has(id)) makeDisk({ disk: id, region: REGION });
    return disks.get(id);
  };
  /** The ids of agent `agentId`'s runs, those that named `disk` when given. */
  const runsOf = async (agentId, disk) => (await server.store.runs.list({ agentId, purged: true })).filter((run) => disk === undefined || run.disk === disk).map((run) => run.id);
  /** An import; with no `runs`, it lists the agent's runs on the disk (else its runs, else one no agent has). */
  const importInto = async (workspace, body, options = {}) => {
    const runs = body.runs ?? [(await runsOf(body.from_agent_id, body.from_disk)), (await runsOf(body.from_agent_id))].find((ids) => ids.length) ?? ["run-none"];
    return send("POST", "/v2/workspace/disk/import", { workspace, body: { part: "home", move_id: "move", ...body, runs }, ...options });
  };
  return { ...server, control, disks, made, send, diskOf, agentWithRunOn, runOn, runsOf, source, importInto };
}

const modeOf = (path) => (statSync(path).mode & 0o7777).toString(8);

/** The source disk's files and the calls that change a disk, to compare before and after. */
const snapshot = (disk) => ({ files: [...disk.files.entries()].map(([key, bytes]) => [key, md5(bytes)]).sort(), writes: disk.calls.filter((call) => WRITES.has(call.op)).length });

test("each part copies only its own files including a large file and leaves the old disk untouched", { timeout: 120_000 }, async (t) => {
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

  const body = { from_disk: SOURCE, from_agent_id: old, external: { source: "crm", kind: "agent", id: "billing" } };
  const to = env.disks.get(target);
  for (const part of ["home", "workspace", "run"]) {
    const request = { ...body, part, ...(part === "run" ? { run_id: run } : {}) };
    const reply = await env.importInto(W1, request);
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.body.disk_id, target);
    assert.equal(reply.body.done, true);
    assert.equal(reply.body.same, true);
    const dest = join(to.root, agentFolderKey(reply.body.agent_id));
    for (const [path, bytes] of Object.entries(files)) {
      if (path.startsWith(part + "/") || (part === "run" && path.startsWith("runs/"))) {
        assert.ok(readFileSync(join(dest, path)).equals(bytes), path);
      } else if (part === "home") assert.equal(existsSync(join(dest, path)), false);
    }
    assert.equal(existsSync(join(dest, "notes.md")), false);
    assert.equal(existsSync(join(dest, "runs/run-unlisted")), false);
    assert.equal(reply.body.left_out["notes.md"], 1);
    assert.equal(reply.body.left_out.unlisted, 1);
    const again = await env.importInto(W1, request);
    assert.equal(again.status, 200, again.text);
    assert.equal(again.body.agent_id, reply.body.agent_id);
    assert.equal(again.body.same, true);
    assert.equal(again.body.written, 0);
    assert.deepEqual(snapshot(disk), before);
    for (const req of to.requests) {
      if (!req.disks.target) {
        assert.deepEqual(req.disks, { source: { disk: SOURCE, subdirectory: agentFolderKey(old), readOnly: true } });
        continue;
      }
      assert.deepEqual(req.disks, {
        source: { disk: SOURCE, subdirectory: agentFolderKey(old), readOnly: true },
        target: { disk: target, subdirectory: agentFolderKey(reply.body.agent_id), readOnly: false, queueMs: 10000 },
      });
      assert.ok(!JSON.stringify(req).includes(KEY) && !JSON.stringify(req).includes("://"));
    }
  }
  assert.ok(to.requests.length);
  const doc = (await env.send("GET", "/v2/openapi.json", { workspace: W1 })).body;
  assert.ok(doc.paths["/workspace/disk/import"].post, "documented");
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
  assert.equal(readFileSync(join(to.root, agentFolderKey(allowed.body.agent_id), "home/AGENTS.md"), "utf8"), old + "\n");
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
  assert.equal(vouched.body.same, true);
  const vouchedRun = await env.importInto(W1, { ...await body("c2", unscoped), part: "run", run_id: unscopedRun });
  assert.equal(vouchedRun.body.same, true, vouchedRun.text);
  assert.equal(readFileSync(join(to.root, agentFolderKey(vouched.body.agent_id), `runs/${unscopedRun}/work/out.txt`), "utf8"), unscopedRun + "\n");
  await ownedBy(disk("c7"), W1);
  const ours = await env.agentWithRunOn(disk("c7"), undefined, W1);
  await filed(disk("c7"), ours);
  const allowed = await env.importInto(W1, await body("c7", ours));
  assert.equal(allowed.status, 200, allowed.text);
  assert.equal(allowed.body.same, true);
  const allowedRun = await env.importInto(W1, { ...await body("c7", ours), part: "run", run_id: (await env.runsOf(ours))[0] });
  assert.equal(allowedRun.body.same, true, allowedRun.text);
  assert.equal(readFileSync(join(to.root, agentFolderKey(allowed.body.agent_id), `runs/${(await env.runsOf(ours))[0]}/work/out.txt`), "utf8"), (await env.runsOf(ours))[0] + "\n");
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
  assert.deepEqual(env.disks.get(into[loser]).requests, []);
});

async function folders(t, agentId = randomUUID(), options = {}) {
  const env = await setup(t, options);
  const to = env.disks.get(await env.diskOf(W1));
  const old = await env.agentWithRunOn(SOURCE, undefined);
  const [run] = await env.runsOf(old);
  const ref = "crm:agent:move";
  const reserve = () => env.store.settings.put(importAgentKey(ref), { agentId, workspace: W1 });
  const src = join(env.source().root, agentFolderKey(old));
  const dest = join(to.root, agentFolderKey(agentId));
  const put = (root, path, content) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const send = (options) => env.importInto(W1, { from_disk: SOURCE, from_agent_id: old, external: { source: "crm", kind: "agent", id: "move" }, ...options });
  return { ...env, call: env.send, old, to, run, ref, reserve, src, dest, put, send };
}

test("links, executable modes, times, empty folders and unusual names survive and the run user can edit the files", async (t) => {
  const { src, dest, put, send, reserve } = await folders(t);
  await reserve();
  put(src, "home/bin/a\nb", "private contents");
  chmodSync(join(src, "home/bin/a\nb"), 0o6750);
  utimesSync(join(src, "home/bin/a\nb"), 100000, 100000);
  mkdirSync(join(src, "home/empty"), { mode: 0o700 });
  const targets = ["bin/a\nb", "missing", "/absent", "../../outside"];
  for (const [i, target] of targets.entries()) symlinkSync(target, join(src, "home/link" + i));
  const reply = await send({});
  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.body.same, true);
  assert.equal(reply.body.counts.link.count, targets.length);
  assert.equal(reply.body.programs, 1);
  assert.ok(!reply.text.includes("private contents"));
  for (const [i, target] of targets.entries()) assert.equal(readlinkSync(join(dest, "home/link" + i)), target);
  const path = join(dest, "home/bin/a\nb");
  assert.equal(statSync(path).mode & 0o7777, 0o750);
  assert.equal(statSync(path).mtimeMs, 100000000);
  assert.equal(statSync(path).uid, localOwner);
  assert.equal(statSync(join(dest, "home/empty")).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(join(dest, "home/empty")), []);
  assert.equal(readFileSync(path, "utf8"), "private contents");
  writeFileSync(path, "edited");
  writeFileSync(join(dest, "home/empty/new"), "ok");
});

for (const [source, destination] of [["755", "700"], ["700", "755"]]) {
  test(`folder mode: an import by id keeps ${destination} when the source is ${source}`, async t => {
    const { disk, path, put, source: oldDisk, copy } = await byId(t);
    const folder = "home/docs";
    const dest = join(disk.root, path, folder);
    await put(folder + "/note", "copy");
    chmodSync(join(oldDisk().root, path, folder), parseInt(source, 8));
    mkdirSync(dest, { recursive: true });
    chmodSync(dest, parseInt(destination, 8));
    const result = await copy();
    assert.equal(result.status, 200, result.text);
    assert.equal(readFileSync(join(dest, "note"), "utf8"), "copy");
    assert.deepEqual([modeOf(dest), result.body.different], [destination, ['"home/docs"']]);
    utimesSync(dest, 100000, 100000);
    for (const options of [{ dry: true }, { move_id: "compare" }]) {
      const page = await copy(options);
      assert.equal(page.status, 200, page.text);
      assert.equal(page.body.same, false);
      assert.deepEqual(page.body.different, ['"home/docs"']);
      assert.equal(page.body.written, 0);
      assert.equal(modeOf(dest), destination);
      assert.equal(statSync(dest).mtimeMs, 100000000);
    }
  });
}

test("folder mode: a later page keeps an existing private parent of a copied file", async t => {
  await serverStoreOnTarget();
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  const folder = join(dest, "home/docs");
  for (const name of ["a", "b"]) put(src, "home/docs/" + name, name);
  truncateSync(join(src, "home/docs/b"), smallLimit + 1);
  chmodSync(join(src, "home/docs"), 0o755);
  mkdirSync(folder, { recursive: true });
  chmodSync(folder, 0o700);
  to.beforeRun = command => command.replace("import base64,", `import subprocess
run = subprocess.run
def stop_at_b(argv, **kw):
    if argv[-2].endswith("/docs/b"):
        raise subprocess.TimeoutExpired("cp", kw["timeout"])
    return run(argv, **kw)
subprocess.run = stop_at_b
import base64,`);
  const first = await send({});
  assert.equal(first.body.next, "home/docs/a", first.text);
  const afterFirst = modeOf(folder);
  to.beforeRun = undefined;
  const second = await send({ cursor: first.body.next });
  assert.equal(second.body.done, true, second.text);
  assert.deepEqual(readdirSync(folder).sort(), ["a", "b"]);
  assert.deepEqual([afterFirst, modeOf(folder)], ["700", "700"]);
  assert.deepEqual(second.body.different, ['"home/docs"']);
});

test("folder mode: a continuation creates each missing ancestor with its source mode", async t => {
  await serverStoreOnTarget();
  const { src, dest, put, send, reserve } = await folders(t);
  await reserve();
  put(src, "home/docs/sub/a", "first");
  put(src, "home/docs/sub/b", "next");
  chmodSync(join(src, "home/docs"), 0o750);
  chmodSync(join(src, "home/docs/sub"), 0o755);
  const page = await send({ cursor: "home/docs/sub/a" });
  assert.equal(page.status, 200, page.text);
  assert.deepEqual(readdirSync(join(dest, "home/docs/sub")), ["b"]);
  assert.deepEqual(["home/docs", "home/docs/sub"].map(path => modeOf(join(dest, path))), ["750", "755"]);
  assert.deepEqual(page.body.different, []);
  const again = await send({});
  assert.equal(again.body.same, true, again.text);
  assert.equal(again.body.written, 1);
});

test("folder mode: matching setgid folders compare equal on every pass", async t => {
  await serverStoreOnTarget();
  const { src, dest, send, reserve } = await folders(t);
  await reserve();
  for (const root of [src, dest]) {
    mkdirSync(join(root, "home/docs"), { recursive: true });
    chmodSync(join(root, "home/docs"), 0o2775);
  }
  for (const options of [{ dry: true }, {}, { move_id: "compare" }]) {
    const page = await send(options);
    assert.equal(page.status, 200, page.text);
    assert.deepEqual(page.body.different, []);
    assert.equal(page.body.same, true);
    assert.deepEqual(page.body.overlap, { count: 2, same: true });
    assert.equal(modeOf(join(dest, "home/docs")), "2775");
  }
});

test("folder mode: a new folder inheriting setgid matches its source", async t => {
  await serverStoreOnTarget();
  const { src, dest, put, send, reserve } = await folders(t);
  await reserve();
  put(src, "home/docs/item", "copy");
  chmodSync(join(src, "home/docs"), 0o750);
  mkdirSync(join(dest, "home"), { recursive: true });
  chmodSync(join(dest, "home"), 0o2755);
  const page = await send({ cursor: "home" });
  assert.equal(page.status, 200, page.text);
  assert.equal(readFileSync(join(dest, "home/docs/item"), "utf8"), "copy");
  assert.equal(modeOf(join(dest, "home/docs")), "2750");
  assert.deepEqual(page.body.different, []);
  const again = await send({ dry: true });
  assert.equal(again.body.same, true, again.text);
  assert.equal(again.body.overlap.same, true);
});

for (const mode of ["700", "555"]) {
  test(`folder mode: a new ${mode} folder receives its files and exact permissions`, async t => {
    await serverStoreOnTarget();
    const { src, dest, put, send, reserve } = await folders(t);
    await reserve();
    const folder = "home/docs";
    put(src, folder + "/file", "data");
    chmodSync(join(src, folder), parseInt(mode, 8));
    try {
      const reply = await send({});
      assert.equal(reply.body.same, true, reply.text);
      assert.equal(readFileSync(join(dest, folder, "file"), "utf8"), "data");
      assert.equal(modeOf(join(dest, folder)), mode);
      assert.equal(statSync(join(dest, folder)).uid, localOwner);
    } finally {
      for (const root of [src, dest]) if (existsSync(join(root, folder))) chmodSync(join(root, folder), 0o700);
    }
  });
}

for (const mode of ["700", "755", "555"]) {
  test(`folder mode: a cut immediately after mkdir of a ${mode} folder and a retry`, async t => {
    await serverStoreOnTarget();
    const { src, dest, put, send, reserve, to } = await folders(t);
    await reserve();
    const folder = "home/docs";
    put(src, folder + "/file", "data");
    chmodSync(join(src, folder), parseInt(mode, 8));
    to.beforeRun = command => command.replace("import base64,", `import os
os.umask(${mode === "755" ? "0o077" : "0o022"})
mkdir = os.mkdir
def cut(path, *args, **kw):
    mkdir(path, *args, **kw)
    if path.endswith("/home/docs"):
        os._exit(1)
os.mkdir = cut
import base64,`);
    try {
      assert.equal((await send({})).status, 424);
      const temporary = mode === "555" && process.getuid() !== 0;
      const made = temporary ? "755" : mode;
      assert.equal(modeOf(join(dest, folder)), made, "permissions at mkdir");
      to.beforeRun = undefined;
      const retry = await send({});
      assert.equal(retry.status, 200, retry.text);
      assert.deepEqual(retry.body.different, temporary ? ['"home/docs"'] : []);
      assert.equal(modeOf(join(dest, folder)), made);
      assert.equal(statSync(join(dest, folder)).uid, localOwner);
      assert.equal(readFileSync(join(dest, folder, "file"), "utf8"), "data");
    } finally {
      for (const root of [src, dest]) if (existsSync(join(root, folder))) chmodSync(join(root, folder), 0o700);
    }
  });
}

test("folder mode: matching permissions give a clean second pass", async t => {
  await serverStoreOnTarget();
  const { src, dest, put, send, reserve } = await folders(t);
  await reserve();
  put(src, "home/docs/item", "copy");
  mkdirSync(join(dest, "home/docs"), { recursive: true });
  for (const root of [src, dest]) chmodSync(join(root, "home/docs"), 0o700);
  for (const written of [1, 0]) {
    const page = await send({});
    assert.equal(page.body.same, true, page.text);
    assert.deepEqual(page.body.different, []);
    assert.equal(page.body.written, written);
    assert.equal(modeOf(join(dest, "home/docs")), "700");
  }
});

test("folder mode: a refused parent is made private when its child is copied", async t => {
  await serverStoreOnTarget();
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  put(src, "home/docs/item", "copy");
  to.beforeRun = command => command.replace("import base64,", `import os
mkdir = os.mkdir
def refuse_once(path, *args, **kw):
    if path.endswith("/home/docs"):
        os.mkdir = mkdir
        raise OSError()
    mkdir(path, *args, **kw)
os.mkdir = refuse_once
import base64,`);
  const page = await send({});
  assert.deepEqual(page.body.refused.paths, ['"home/docs"'], page.text);
  assert.equal(readFileSync(join(dest, "home/docs/item"), "utf8"), "copy");
  assert.equal(modeOf(join(dest, "home/docs")), "700");
});

test("dry checks SHA-256 and conflicts without reserving or writing, same bytes stay in place", async (t) => {
  const { store, ref, src, dest, put, send, reserve } = await folders(t);
  put(src, "home/a", "aaa");
  const dry = await send({ dry: true });
  assert.equal(dry.status, 200, dry.text);
  assert.equal(await store.settings.get(importAgentKey(ref)), undefined);
  assert.equal(dry.body.counts.file.bytes, 3);
  assert.deepEqual(dry.body.overlap, { count: 0, same: true });
  await reserve();
  put(dest, "home/a", "aaa");
  put(dest, "home/extra", "other");
  const inode = lstatSync(join(dest, "home/a")).ino;
  for (let n = 0; n < 23; n++) {
    put(src, "home/b\n" + n, "first");
    put(dest, "home/b\n" + n, "other");
  }
  for (const preview of [true, false]) {
    const reply = await send({ dry: preview });
    assert.equal(reply.body.same, false, reply.text);
    assert.equal(reply.body.extra, 1);
    assert.deepEqual(reply.body.overlap, { count: 25, same: false });
    assert.equal(reply.body.refused.count, 23);
    assert.equal(reply.body.refused.paths.length, 20);
    assert.equal(reply.body.different.length, 20);
    assert.match(reply.body.refused.paths[0], /^"home\/b\\n/);
    assert.equal(lstatSync(join(dest, "home/a")).ino, inode);
    assert.equal(readFileSync(join(dest, "home/b\n0"), "utf8"), "other");
  }
  put(src, "home/a", "bbb");
  assert.equal((await send({})).body.refused.count, 24, "a match never authorizes replacement");
});

test("a target link on the way or in place of a file is never followed", async (t) => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  put(src, "home/sub/a", "new");
  put(src, "home/b", "new");
  put(to.root, "outside/b", "old");
  mkdirSync(join(dest, "home"), { recursive: true });
  symlinkSync(join(to.root, "outside"), join(dest, "home/sub"));
  symlinkSync(join(to.root, "outside/b"), join(dest, "home/b"));
  const reply = await send({});
  assert.equal(reply.body.same, false, reply.text);
  assert.ok(reply.body.refused.count >= 2);
  assert.deepEqual(readdirSync(join(to.root, "outside")), ["b"]);
  assert.equal(readFileSync(join(to.root, "outside/b"), "utf8"), "old");
  assert.ok(lstatSync(join(dest, "home/b")).isSymbolicLink());
});

test("a lost write answer, changed source, retry, outside edits and closing the move", async (t) => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  put(src, "home/file", "first");
  const exec = to.importExec.bind(to);
  to.importExec = async (req) => {
    const answer = await exec(req);
    return existsSync(join(dest, "home/file")) ? { exitCode: 0, stdout: "", stderr: "" } : answer;
  };
  const cut = await send({});
  assert.equal(cut.status, 424, cut.text);
  assert.match(cut.body.error.message, /not known/);
  assert.equal(readFileSync(join(dest, "home/file"), "utf8"), "first");
  to.importExec = exec;
  put(src, "home/file", "other");
  assert.equal((await send({ move_id: "another" })).body.refused.count, 1);
  assert.equal((await send({})).body.same, true);
  assert.equal(readFileSync(join(dest, "home/file"), "utf8"), "other");
  put(dest, "home/file", "third");
  assert.equal((await send({})).body.refused.count, 1);
  put(dest, "home/file", "other");
  assert.equal((await send({ close: true })).body.done, true);
  put(src, "home/file", "first");
  assert.equal((await send({})).body.refused.count, 1);
});

test("the allow list counts special files, home logins, run siblings and runs withheld by export", async (t) => {
  const { src, dest, put, send, reserve, run, store } = await folders(t);
  await reserve();
  const left = ["source-control", "exec-out", "source-snapshots", "recordings", ".model-logins", "new-kind"];
  for (const path of left) put(src, `runs/${run}/${path}/a`, "held");
  put(src, `runs/${run}/work/ok`, "ok");
  for (const path of [".codex/auth.json", ".claude/.credentials.json", ".claude.json", ".config/cursor/auth.json"]) put(src, "home/" + path, "held");
  const { execFileSync } = await import("node:child_process");
  execFileSync("mkfifo", [join(src, "home/pipe")]);
  execFileSync("python3", ["-c", "import socket, sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])", "s"], { cwd: join(src, "home") });
  const home = await send({});
  assert.equal(home.body.left_out.sign_in, 4, home.text);
  assert.equal(home.body.left_out.pipe, 1);
  assert.equal(home.body.left_out.socket, 1);
  assert.equal(existsSync(join(dest, "home/.codex/auth.json")), false);
  const request = { part: "run", run_id: run };
  const preview = await send({ ...request, dry: true });
  for (const kind of left) assert.equal(preview.body.left_out[kind], 1, kind);
  assert.equal(existsSync(join(dest, "runs")), false);
  await store.settings.put("run_holds_place:" + run, true);
  const held = (await send(request)).body;
  assert.equal(held.left_out.unexportable, 1);
  assert.equal(held.same, false);
  assert.deepEqual(held.run_reason, { kind: "for_good", reason: "holds_place" });
  assert.equal(existsSync(join(dest, "runs")), false);
  assert.equal((await send({ ...request, run_id: "stranger" })).status, 422);
});

test("different regions and providers without two mounts refuse before a write", async (t) => {
  const { send, to, store, ref } = await folders(t);
  assert.equal((await send({ from_region: "gcp-us-central1" })).status, 412);
  to.importExec = undefined;
  assert.equal((await send({})).status, 412);
  assert.equal(await store.settings.get(importAgentKey(ref)), undefined);
  assert.deepEqual(to.requests, []);
});

test("an unfinished earlier folder and an unreadable export check both leave the run out", async (t) => {
  const { send, run, store, to, reserve, runOn } = await folders(t);
  await reserve();
  const part = { part: "run", run_id: run };
  await store.settings.put("run_folder_from:" + run, { done: false });
  const saving = (await send(part)).body;
  assert.equal(saving.left_out.unexportable, 1);
  assert.equal(saving.same, false);
  assert.deepEqual(saving.run_reason, { kind: "for_now", reason: "saving" });
  await store.settings.remove("run_folder_from:" + run);
  const { agentId, revisionId } = await store.runs.get(run);
  const unreadable = await runOn(SOURCE, agentId, revisionId, W1, true);
  const withheld = (await send({ part: "run", run_id: unreadable })).body;
  assert.equal(withheld.left_out.unexportable, 1);
  assert.equal(withheld.same, false);
  assert.deepEqual(withheld.run_reason, { kind: "for_now", reason: "unreadable" });
  const working = await runOn(SOURCE, agentId, revisionId, W1, "working");
  const active = (await send({ part: "run", run_id: working })).body;
  assert.equal(active.same, false);
  assert.deepEqual(active.run_reason, { kind: "for_now", reason: "working" });
  assert.deepEqual(to.requests, []);
});

test("a cut leaves a journaled temporary file, removed on retry without disturbing a neighbour", async (t) => {
  const { src, dest, put, send, reserve, to, store } = await folders(t);
  await reserve();
  put(src, "home/file", "whole");
  put(dest, "home/.import-keep", "other");
  const exec = to.importExec.bind(to);
  let temporary;
  to.importExec = async (request) => {
    if (!to.requests.length) return exec(request);
    const [row] = await store.settings.all({ prefix: "archil.import-move." });
    const [digest, old, name] = row.value.pending["home/file"];
    assert.equal(digest, "file:" + modeOf(join(src, "home/file")) + ":" + createHash("sha256").update("whole").digest("hex"));
    assert.equal(old, null);
    temporary = "home/" + name;
    put(dest, temporary, "wh");
    return { exitCode: 137, stdout: "{", stderr: "cut" };
  };
  const cut = await send({});
  assert.equal(cut.status, 424);
  assert.ok(temporary);
  assert.equal(existsSync(join(dest, "home/file")), false);
  assert.equal(readFileSync(join(dest, temporary), "utf8"), "wh");
  put(src, "home/file", "changed");
  to.importExec = exec;
  const retry = await send({});
  assert.equal(retry.body.same, true, retry.text);
  assert.equal(existsSync(join(dest, temporary)), false);
  assert.equal(readFileSync(join(dest, "home/.import-keep"), "utf8"), "other");
  assert.equal(readFileSync(join(dest, "home/file"), "utf8"), "changed");
  await send({ close: true });
  assert.deepEqual(await store.settings.all({ prefix: "archil.import-move." }), []);
});

test("continuations finish the selected part and recheck a destination changed after planning", async (t) => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  mkdirSync(dest, { recursive: true });
  for (let i = 0; i < 600; i++) put(src, "workspace/file-" + i, "payload");
  const exec = to.importExec.bind(to);
  to.importExec = async (request) => {
    if (to.requests.length === 1) put(dest, "workspace/file-0", "outside");
    return exec(request);
  };
  to.beforeRun = expireAt("file-4");
  let page = await send({ part: "workspace" });
  assert.equal(page.body.done, false, page.text);
  assert.equal(typeof page.body.next, "string");
  assert.match(page.body.next, /^workspace\/file-/);
  assert.ok(page.body.counts.file.count > 64);
  assert.equal(page.body.refused.count, 1);
  assert.equal(page.body.same, false);
  assert.equal(readFileSync(join(dest, "workspace/file-0"), "utf8"), "outside");
  while (!page.body.done) {
    const cursor = page.body.next;
    page = await send({ part: "workspace", cursor });
    assert.equal(page.body.same, true, page.text);
    assert.ok(page.body.done || page.body.next > cursor);
  }
  assert.equal(readdirSync(join(dest, "workspace")).length, 600);
  for (const request of to.requests) assert.ok(Buffer.byteLength(request.command) < 80_000);
});

test("preview of an absent destination is empty and creates no folder or journal", async (t) => {
  const { src, dest, put, send, reserve, to, store } = await folders(t);
  await reserve();
  put(src, "home/entry", "one");
  const preview = await send({ dry: true });
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.body.overlap.count, 0);
  assert.equal(preview.body.counts.file.count, 1);
  assert.equal(preview.body.written, 0);
  assert.equal(existsSync(dest), false);
  assert.equal(to.requests.at(-1).disks.target, undefined);
  assert.deepEqual(await store.settings.all({ prefix: "archil.import-move." }), []);
});

// The local exec may run without root. Show the marker as root-owned until its first chown.
function rootOwnedMarker(to, dest) {
  const trace = join(to.root, "root-owner");
  to.beforeRun = (command) => command.replace("import base64,", `import os, stat, sys
lstat = os.lstat
def owner(path, **kwargs):
    s = lstat(path, **kwargs)
    if path == "${dest}" and not os.path.exists("${trace}"):
        fields = list(s)
        fields[stat.ST_UID] = 0
        return os.stat_result(fields)
    return s
os.lstat = owner
def record(event, args):
    if event == "os.chown" and args[0] == "${dest}":
        with open("${trace}", "a") as out:
            print(*args[1:3], file=out)
sys.addaudithook(record)
import base64,`);
  return trace;
}

test("the server creates an empty folder marker and the write hands only that root to the run user", async (t) => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  put(src, "home/entry", "one");
  const trace = rootOwnedMarker(to, dest);
  const reply = await send({});
  assert.equal(reply.status, 200, reply.text);
  assert.ok(to.calls.some(({ key, size }) => key === agentFolderKey(reply.body.agent_id) + "/" && size === 0));
  assert.equal(statSync(dest).mode & 0o777, 0o755);
  assert.equal(statSync(dest).uid, localOwner);
  assert.equal(readFileSync(join(dest, "home/entry"), "utf8"), "one");
  assert.equal((await send({ move_id: "second" })).status, 200);
  assert.equal(readFileSync(trace, "utf8").trim(), localOwner + " " + localOwner);
});

test("only the engine locations are excluded, including coding program sign-ins in home", async (t) => {
  const { src, dest, put, send, reserve } = await folders(t);
  await reserve();
  const keep = [".env", "a.pem", "b.key", ".npmrc", ".netrc", ".ssh/config", ".aws/credentials",
    "app/auth.json", "app/.credentials.json", "app/.claude.json", ".codex/other", "auth.json"];
  for (const name of keep) put(src, "home/" + name, "keep");
  put(src, "home/.model-logins/one", "omit");
  put(src, "source-snapshots/one", "omit");
  const home = await send({});
  assert.equal(home.body.left_out[".model-logins"], 1);
  assert.equal(home.body.left_out["source-snapshots"], 1);
  assert.equal(existsSync(join(dest, "home/.model-logins")), false);
  for (const name of keep) assert.equal(readFileSync(join(dest, "home", name), "utf8"), "keep");
  const names = ["recordings", "source-control", "exec-out", "source-snapshots"];
  for (const name of names) put(src, "workspace/project/" + name + "/a.wav", "audio");
  assert.equal((await send({ part: "workspace" })).body.same, true);
  for (const name of names) assert.equal(readFileSync(join(dest, "workspace/project", name, "a.wav"), "utf8"), "audio");
});

test("a path cursor skips previous subtrees even after earlier entries change", async (t) => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  for (const path of ["before/added", "middle/a", "middle/c", "next/a"]) put(src, "workspace/" + path, "x");
  to.beforeRun = (command) => command.replace("import base64,", `import sys
def guard(event, args):
    if event == "os.listdir" and args[0].endswith("/before"):
        raise RuntimeError()
sys.addaudithook(guard)
import base64,`);
  const page = await send({ part: "workspace", cursor: "workspace/middle/b" });
  assert.equal(page.status, 200, page.text);
  assert.equal(page.body.counts.file.count, 2);
  assert.equal(existsSync(join(dest, "workspace/before")), false);
  assert.equal(existsSync(join(dest, "workspace/middle/a")), false);
  assert.equal(readFileSync(join(dest, "workspace/middle/c"), "utf8"), "x");
  assert.equal(readFileSync(join(dest, "workspace/next/a"), "utf8"), "x");
});

test("a failed file and an expired copy are refused individually while later files land", async (t) => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  for (const path of ["large", "malformed", "ok"]) put(src, "home/" + path, "abc");
  for (const name of ["large", "malformed"]) truncateSync(join(src, "home", name), smallLimit + 1);
  to.beforeRun = (command) => command.replace("import base64,", `import subprocess
run = subprocess.run
def limited(argv, **kwargs):
    if argv[-2].endswith("/malformed"):
        raise subprocess.CalledProcessError(1, "cp")
    if argv[-2].endswith("/large"):
        assert 0 < kwargs["timeout"] < 120
        raise subprocess.TimeoutExpired("cp", kwargs["timeout"])
    return run(argv, **kwargs)
subprocess.run = limited
import base64,`);
  const first = await send({});
  assert.equal(first.body.next, "home", first.text);
  assert.equal(first.body.refused.count, 0);
  const page = await send({ cursor: first.body.next });
  assert.equal(page.status, 200, page.text);
  assert.equal(page.body.done, true);
  assert.equal(page.body.same, false);
  assert.equal(page.body.refused.count, 2);
  assert.match(page.body.refused.paths[1], /home\/malformed/);
  assert.match(page.body.refused.paths[0], /home\/large.*this file is too large to move in one call/);
  assert.deepEqual(readdirSync(join(dest, "home")), ["ok"]);
});

test("invalid UTF-8 filenames are refused before the SQLite or Postgres move journal stores a path", async (t) => {
  await serverStoreOnTarget();
  const { src, dest, put, send, reserve, store } = await folders(t);
  await reserve();
  put(src, "home/ok", "x");
  writeFileSync(Buffer.concat([Buffer.from(join(src, "home/old-")), Buffer.from([255])]), "y");
  const page = await send({});
  assert.equal(page.status, 200, page.text);
  assert.equal(page.body.refused.count, 1);
  assert.match(page.body.refused.paths[0], /old-/);
  assert.equal(page.body.same, false);
  assert.deepEqual(readdirSync(join(dest, "home")), ["ok"]);
  const [journal] = await store.settings.all({ prefix: "archil.import-move." });
  assert.deepEqual(Object.keys(journal.value.held), [createHash("sha256").update("home/ok").digest("hex").slice(0, 16)]);
  assert.ok(!JSON.stringify(journal.value).includes("old-"));
});

test("an active agent wake is counted separately and removed folders are permanent omissions", async (t) => {
  const { store, send, src, put, old, run } = await folders(t);
  put(src, "home/a", "x");
  const nextAt = Date.now() + 3_600_000;
  await store.triggers.create({ id: "later", agentId: old, name: "Later", enabled: true,
    source: { kind: "schedule", at: new Date(nextAt).toISOString() }, nextAt, catchupWindowS: null,
    target: { kind: "message_run", run_id: run, input: { content: "Wake." }, wake: { by: "run", reason: "Check." } } });
  assert.equal((await send({ dry: true })).body.left_out.wake_set, 1);
  await store.settings.put("run_folder_going:" + run, true);
  const gone = await send({ part: "run", run_id: run });
  assert.equal(gone.body.same, false);
  assert.equal(gone.body.left_out.wake_set, 1);
  assert.deepEqual(gone.body.run_reason, { kind: "for_good", reason: "removed" });
});

test("a busy delegation, other disk failures and explicitly unsupported exec have distinct answers", async (t) => {
  const { to, send, dest, reserve } = await folders(t);
  await reserve();
  for (const [message, status, words] of [
    ["queued for the root delegation", 424, /in use, try again/i],
    ["another failure", 424, /try again/i],
    ["exec temporarily not available", 424, /try again/i],
    ["multiple mounts are not supported", 412, /two folder mounts/i],
  ]) {
    to.importExec = async () => { throw Object.assign(new Error(message), { status: 400 }); };
    const reply = await send({});
    assert.equal(reply.status, status, reply.text);
    assert.match(reply.body.error.message, words);
    assert.equal(existsSync(dest), false);
  }
});

test("closing a move acknowledges each source and clears only that source's journal", async (t) => {
  const { src, put, send, reserve, store, agentWithRunOn, source } = await folders(t);
  await reserve();
  put(src, "home/a", "one");
  const second = await agentWithRunOn(SOURCE, undefined);
  await source().putObject(agentFolderKey(second) + "/home/b", Buffer.from("two"));
  const journals = () => store.settings.all({ prefix: "archil.import-move." });
  assert.equal((await send({})).body.same, true);
  assert.equal((await send({ from_agent_id: second })).body.same, true);
  assert.equal((await journals()).length, 2);
  assert.equal((await send({ close: true, part: undefined })).body.closed, true);
  assert.equal((await journals()).length, 1);
  assert.equal((await send({ close: true, from_agent_id: second })).body.closed, true);
  assert.equal((await journals()).length, 0);
});

test("record and verify the caller's workspace import answers", async (t) => {
  const { url, to, old, runOn, src, dest, put, send, reserve, store, run } = await folders(t, "import-target");
  await reserve();
  const request = async (body) => {
    const reply = await send(body);
    assert.equal(reply.status, 200, reply.text);
    return reply.body;
  };
  const absent = await request({ dry: true });
  assert.equal(absent.source_absent, true);
  put(src, "home/file", "one");
  const dry = await request({ dry: true });
  assert.equal(dry.written, 0);
  assert.equal(dry.counts.file.count, 1);
  for (let i = 0; i < 250; i++) put(src, "workspace/item-" + String(i).padStart(3, "0"), "x");
  to.beforeRun = expireAt("item-183");
  const page = await request({ part: "workspace" });
  assert.equal(page.done, false);
  assert.match(page.next, /^workspace\/item-/);
  put(dest, "home/file", "two");
  const refused = await request({ part: "home" });
  assert.deepEqual(refused.refused, { count: 1, paths: ['"home/file"'] });
  await store.settings.put("run_holds_place:" + run, true);
  const unavailable = await request({ part: "run", run_id: run });
  assert.equal(unavailable.same, false);
  assert.equal(unavailable.overlap.same, false);
  assert.equal(unavailable.run_reason.kind, "for_good");
  const last = await request({ part: "workspace", cursor: page.next });
  assert.equal(last.done, true);
  assert.equal(last.next, null);
  assert.equal(page.written + last.written, 250);
  const close = await request({ close: true, part: undefined });
  assert.equal(close.closed, true);
  assert.equal(Object.hasOwn(dry, "sources"), false);
  const discovered = await request({ from_disk: undefined, dry: true });
  assert.equal(discovered.sources[0].disk_id, SOURCE);
  await store.settings.put(launchDiskKey(SOURCE), { workspace: W1 });
  const revision = (await store.agents.get(old)).currentRevision;
  const [listed, , deleted] = [await runOn(SOURCE, old, revision, null), await runOn(SOURCE, old, revision, null), await runOn(SOURCE, old, revision, null)];
  assert.ok((await fetch(`${url}/v2/runs/${deleted}`, { method: "DELETE", headers: { authorization: `Bearer ${OPERATOR}` } })).ok);
  const unnamed = await request({ from_disk: undefined, runs: [run, listed], dry: true });
  assert.deepEqual(unnamed.left_out, { unnamed: 1, unnamed_unlisted: 1, unnamed_purged: 1 });
  const unnamedClose = await request({ from_disk: undefined, part: undefined, runs: [run, listed], close: true });
  assert.deepEqual(unnamedClose.left_out, {});
  const record = { dry, page, refused, unavailable, last, close, absent, discovered, unnamed, unnamedClose };
  const fixture = new URL("./imr-answers.json", import.meta.url);
  if (process.env.WRITE_IMPORT_ANSWERS === "1") writeFileSync(fixture, JSON.stringify(record, null, 2) + "\n");
  assert.deepEqual(record, JSON.parse(readFileSync(fixture, "utf8")));
});

test("a retry takes ownership after marker creation was interrupted before the journal write", async (t) => {
  const { src, dest, put, send, reserve, to, store } = await folders(t);
  await reserve();
  put(src, "home/file", "one");
  const trace = rootOwnedMarker(to, dest);
  const create = to.createObject.bind(to);
  to.createObject = async (...args) => {
    await create(...args);
    throw new Error("interrupted");
  };
  assert.equal((await send({})).status, 424);
  assert.ok(existsSync(dest));
  assert.deepEqual(await store.settings.all({ prefix: "archil.import-move." }), []);
  assert.equal((await send({ dry: true })).status, 200);
  assert.equal(existsSync(trace), false);
  const retry = await send({});
  assert.equal(retry.body.same, true, retry.text);
  assert.equal(readFileSync(trace, "utf8").trim(), localOwner + " " + localOwner);
  assert.equal(statSync(dest).uid, localOwner);
  assert.equal(readFileSync(join(dest, "home/file"), "utf8"), "one");
});

test("a missing source folder is a completed empty page for previews and writes", async (t) => {
  const { src, dest, to, send, reserve, store } = await folders(t);
  await reserve();
  for (const dry of [true, false]) {
    const reply = await send({ dry });
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.body.done, true);
    assert.equal(reply.body.next, null);
    assert.equal(reply.body.closed, undefined);
    assert.equal(reply.body.source_absent, true);
    assert.equal(reply.body.same, true);
    assert.equal(reply.body.written, 0);
    assert.equal(reply.body.refused.count, 0);
    for (const kind of ["file", "link", "folder"]) assert.deepEqual(reply.body.counts[kind], { count: 0, bytes: 0 });
    assert.equal(to.requests.at(-1).disks.target, undefined);
    assert.equal(existsSync(src), false);
    assert.equal(existsSync(dest), false);
  }
  assert.deepEqual(await store.settings.all({ prefix: "archil.import-move." }), []);
});

for (const pass of ["planning", "writing"]) {
  test(`a late file gets a fresh page after time runs out during ${pass}`, async (t) => {
    const { src, dest, put, send, reserve, to } = await folders(t);
    await reserve();
    put(src, "home/a", "first");
    put(src, "home/b", "second");
    chmodSync(join(src, "home/b"), 0o755);
    // Advance the clock on the first file. The next file needs more time than remains.
    to.beforeRun = (command) => command.replace("import base64,", `import os, shutil, signal, time
open_file, copy_file = os.open, shutil.copyfileobj
def slow_read(path, *a, **kw):
    if not apply and "${pass}" == "planning":
        if path.endswith("/a"):
            time.monotonic = lambda: deadline - 5
        if path.endswith("/b") and remaining() < 10:
            raise TimeoutError()
    return open_file(path, *a, **kw)
def slow_copy(*a, **kw):
    if "${pass}" == "writing":
        if signal.getitimer(signal.ITIMER_REAL)[0] < 10:
            raise TimeoutError()
        time.monotonic = lambda: deadline - 5
    return copy_file(*a, **kw)
os.open = slow_read
shutil.copyfileobj = slow_copy
import base64,`);
    const first = await send({});
    assert.equal(first.status, 200, first.text);
    assert.equal(first.body.next, "home/a", first.text);
    assert.equal(first.body.done, false);
    assert.equal(first.body.programs, 0);
    assert.deepEqual(first.body.counts.file, { count: 1, bytes: 5 });
    assert.equal(readFileSync(join(dest, "home/a"), "utf8"), "first");
    assert.deepEqual(readdirSync(join(dest, "home")), ["a"]);
    const last = await send({ cursor: first.body.next });
    assert.equal(last.body.done, true, last.text);
    assert.equal(last.body.next, null);
    assert.equal(last.body.programs, 1);
    assert.deepEqual(last.body.counts.file, { count: 1, bytes: 6 });
    assert.equal(readFileSync(join(dest, "home/b"), "utf8"), "second");
    for (const { body } of [first, last]) {
      assert.equal(body.written, 1);
      assert.equal(body.same, true);
      assert.deepEqual(body.different, []);
      assert.deepEqual(body.refused, { count: 0, paths: [] });
    }
  });
}

test("finished pages keep only short hashes and the journal for 20000 files fits under one megabyte", async (t) => {
  const { src, put, send, reserve, store } = await folders(t);
  await reserve();
  for (let i = 0; i < 20_000; i++) put(src, "home/document-" + i, String(i));
  let cursor, written = 0;
  do {
    const page = await send({ cursor });
    assert.equal(page.status, 200, page.text);
    assert.equal(page.body.same, true, page.text);
    assert.ok(page.body.written > 0);
    written += page.body.written;
    assert.ok(written <= 20_000);
    const [journal] = await store.settings.all({ prefix: "archil.import-move." });
    const text = JSON.stringify(journal.value);
    assert.ok(!text.includes("home/") && !text.includes(".import-"));
    assert.ok(Buffer.byteLength(text) < 1_000_000);
    assert.equal(Object.keys(journal.value.held).length, written);
    if (page.body.done) {
      for (const [path, content] of Object.entries(journal.value.held)) {
        assert.match(path, /^[0-9a-f]{16}$/);
        assert.match(content, /^[0-9a-f]{16}$/);
      }
    }
    cursor = page.body.next;
  } while (cursor);
  assert.equal(written, 20_000);
});

test("an existing empty source has no absence flag in previews or writes", async (t) => {
  const { src, send, reserve } = await folders(t);
  await reserve();
  mkdirSync(src, { recursive: true });
  for (const dry of [true, false]) {
    const reply = await send({ dry });
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.body.done, true);
    assert.equal(reply.body.same, true);
    assert.equal(reply.body.counts.file.count, 0);
    assert.ok(!Object.hasOwn(reply.body, "source_absent"));
  }
});

test("restarting at the first page retains both possible contents of an interrupted later page", async (t) => {
  const { src, dest, put, send, reserve, to, store } = await folders(t);
  await reserve();
  const files = ["home/z-installed", "home/z-staged"];
  for (const file of files) put(src, file, "original");
  assert.equal((await send({})).body.written, 2);
  for (let i = 0; i < 220; i++) mkdirSync(join(src, "home", "folder-" + i));
  for (const file of files) put(src, file, "replacement");
  to.beforeRun = expireAt("folder-9");
  const first = await send({});
  assert.match(first.body.next, /^home\/folder-/);

  // Stop after the first rename and before the server receives the write report.
  to.beforeRun = (command) => command.replace("import base64,", `import os
rename = os.replace
def interrupted(src, dst):
    rename(src, dst)
    if dst.endswith("/z-installed"):
        os._exit(1)
os.replace = interrupted
import base64,`);
  const cut = await send({ cursor: first.body.next });
  assert.equal(cut.status, 424, cut.text);
  assert.equal(readFileSync(join(dest, files[0]), "utf8"), "replacement");
  assert.equal(readFileSync(join(dest, files[1]), "utf8"), "original");
  to.beforeRun = expireAt("folder-9");
  for (const file of files) put(src, file, "latest");
  const restart = await send({});
  assert.equal(restart.body.done, false);
  const [journal] = await store.settings.all({ prefix: "archil.import-move." });
  assert.ok(!JSON.stringify(journal.value).includes("home/"));
  const resumed = await send({ cursor: restart.body.next });
  assert.equal(resumed.body.same, true, resumed.text);
  assert.equal(resumed.body.done, true);
  assert.equal(resumed.body.refused.count, 0);
  assert.equal(resumed.body.written, 2);
  for (const file of files) assert.equal(readFileSync(join(dest, file), "utf8"), "latest");

  // A confirmed write supersedes both possibilities.
  put(dest, files[0], "replacement");
  put(dest, files[1], "original");
  const edited = await send({ cursor: restart.body.next });
  assert.equal(edited.body.refused.count, 2);
});

for (const pass of ["planning", "writing"]) {
  test(`folders consume the page before the first file times out during ${pass}`, async (t) => {
    const { src, dest, put, send, reserve, to } = await folders(t);
    await reserve();
    put(src, "home/z", "payload");
    mkdirSync(join(src, "home/a/b"), { recursive: true });
    to.beforeRun = (command) => command.replace("import base64,", `import os, time
list_dir = os.listdir
open_file = os.open
def slow_folders(path):
    if not cursor and apply == ("${pass}" == "writing") and path.endswith("/a/b"):
        time.monotonic = lambda: deadline - 5
    return list_dir(path)
def timed_read(path, *a, **kw):
    if path.endswith("/z") and remaining() < 10:
        raise TimeoutError()
    return open_file(path, *a, **kw)
os.listdir = slow_folders
os.open = timed_read
import base64,`);
    const first = await send({});
    assert.equal(first.status, 200, first.text);
    assert.equal(first.body.next, "home/a/b", first.text);
    assert.equal(first.body.done, false);
    assert.equal(first.body.counts.folder.count, 3);
    assert.equal(first.body.counts.file.count, 0);
    assert.equal(first.body.refused.count, 0);
    assert.equal(first.body.same, true);
    assert.equal(existsSync(join(dest, "home/z")), false);
    const last = await send({ cursor: first.body.next });
    assert.equal(last.body.done, true, last.text);
    assert.equal(last.body.same, true);
    assert.equal(last.body.written, 1);
    assert.equal(last.body.refused.count, 0);
    assert.equal(readFileSync(join(dest, "home/z"), "utf8"), "payload");
  });
}

test("sync metadata restores a copied run's program and link on a fresh computer and is unchanged on retry", async (t) => {
  const { src, dest, put, send, reserve, old, run, source, to } = await folders(t);
  await reserve();
  const part = `runs/${run}/work`, meta = `runs/${run}/sync.json`;
  const request = { part: "run", run_id: run };
  const before = join(source().root, "before");
  put(before, "tool", "program");
  chmodSync(join(before, "tool"), 0o750);
  symlinkSync("tool", join(before, "go"));
  const from = archilWorkspace(source(), agentFolderKey(old) + "/" + part).syncStore();
  assert.equal((await pullFolder(from, fakeComputer(before).client)).whole, true);
  assert.deepEqual(await from.readMeta(), { modes: { tool: 0o750 }, links: { go: "tool" } });
  assert.equal(existsSync(join(src, part, "go")), false);
  assert.equal(statSync(join(src, part, "tool")).mode & 0o111, 0);

  const moved = await send(request);
  assert.equal(moved.body.same, true, moved.text);
  assert.equal(moved.body.left_out["sync.json"], undefined);
  assert.equal(moved.body.counts.file.count, 1);
  const file = join(dest, meta);
  assert.deepEqual(readFileSync(file), readFileSync(join(src, meta)));
  const inode = statSync(file).ino;
  const again = await send(request);
  assert.equal(again.body.same, true, again.text);
  assert.equal(again.body.written, 0);
  assert.equal(statSync(file).ino, inode);

  // Expose the files written through the local mounts to the fake disk's file API.
  const agent = agentFolderKey(moved.body.agent_id);
  for (const path of [part + "/tool", meta]) to.files.set(agent + "/" + path, readFileSync(join(dest, path)));
  const restored = archilWorkspace(to, agent + "/" + part).syncStore();
  const after = join(to.root, "after");
  mkdirSync(after);
  await holdSynced(restored, fakeComputer(after).client, await storedFolder(restored));
  assert.equal(statSync(join(after, "tool")).mode & 0o777, 0o750);
  assert.equal(readlinkSync(join(after, "go")), "tool");
  assert.equal(readFileSync(join(after, "go"), "utf8"), "program");
});

test("sync metadata belongs to the selected root and leaves a preexisting sidecar alone", async (t) => {
  const { src, dest, put, send, reserve } = await folders(t);
  await reserve();
  const incoming = JSON.stringify({ modes: { tool: 0o755 }, links: {} });
  const existing = JSON.stringify({ modes: { tool: 0o700 }, links: {} });
  for (const part of ["home", "workspace"]) {
    put(src, part + "/tool", "program");
    put(src, part + ".sync.json", incoming);
  }
  put(dest, "workspace.sync.json", existing);
  const home = await send({});
  assert.equal(home.body.same, true, home.text);
  assert.equal(home.body.left_out["home.sync.json"], undefined);
  assert.equal(home.body.left_out["workspace.sync.json"], undefined);
  assert.equal(readFileSync(join(dest, "home.sync.json"), "utf8"), incoming);
  for (const dry of [true, false]) {
    const reply = await send({ part: "workspace", dry });
    assert.equal(reply.body.same, false, reply.text);
    assert.deepEqual(reply.body.refused, { count: 1, paths: ['"workspace.sync.json"'] });
    assert.ok(reply.body.different.includes('"workspace.sync.json"'));
    assert.equal(readFileSync(join(dest, "workspace.sync.json"), "utf8"), existing);
  }
  assert.equal(readFileSync(join(dest, "workspace/tool"), "utf8"), "program");
});

test("sync metadata preserves absolute and parent link targets verbatim", async (t) => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  const links = { "bin/python3": "/usr/local/bin/python3", elsewhere: "../../elsewhere" };
  put(src, "workspace.sync.json", JSON.stringify({ links, modes: {} }));
  const reply = await send({ part: "workspace" });
  assert.equal(reply.body.same, true, reply.text);
  assert.equal(reply.body.refused.count, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(dest, "workspace.sync.json"), "utf8")).links, links);
  assert.ok(!reply.text.includes("/usr/local/bin/python3"));

  const root = agentFolderKey(reply.body.agent_id) + "/workspace";
  to.files.set(root + ".sync.json", readFileSync(join(dest, "workspace.sync.json")));
  const restored = archilWorkspace(to, root).syncStore();
  const after = join(to.root, "after");
  mkdirSync(after);
  await holdSynced(restored, fakeComputer(after).client, await storedFolder(restored));
  for (const [name, target] of Object.entries(links)) assert.equal(readlinkSync(join(after, name)), target);
});

test("sync metadata refuses names below recorded links and invalid names while retaining other entries", async (t) => {
  const { src, dest, put, send, reserve } = await folders(t);
  await reserve();
  put(src, "home/tool", "program");
  put(src, "home.sync.json", JSON.stringify({
    modes: { tool: 0o6755, "go/sub/file": 0o600, ".codex/auth.json": 0o600 },
    links: { "go/child": "tool", go: "tool", "bin/use": "../tool", "../bad": "tool", ".model-logins/a": "tool" },
  }));
  for (const dry of [true, false]) {
    const reply = await send({ dry });
    assert.equal(reply.body.same, false, reply.text);
    assert.equal(reply.body.refused.count, 3);
    for (const name of ["go/sub/file", "go/child", "../bad"]) {
      assert.ok(reply.body.refused.paths.includes(JSON.stringify("home/" + name)), reply.text);
    }
    if (dry) assert.equal(existsSync(dest), false);
  }
  assert.equal(readFileSync(join(dest, "home/tool"), "utf8"), "program");
  assert.deepEqual(JSON.parse(readFileSync(join(dest, "home.sync.json"), "utf8")),
    { modes: { tool: 0o755 }, links: { go: "tool", "bin/use": "../tool" } });
});

for (const problem of ["oversized", "malformed", "symlink"]) {
  test(`sync metadata that is ${problem} is refused while the files arrive`, async (t) => {
    const { src, dest, put, send, reserve } = await folders(t);
    await reserve();
    put(src, "home/tool", "program");
    const meta = join(src, "home.sync.json");
    if (problem === "symlink") symlinkSync("home/tool", meta);
    else if (problem === "malformed") writeFileSync(meta, "invalid metadata");
    else {
      writeFileSync(meta, "{}");
      truncateSync(meta, 32 * 1024 * 1024 + 1);
    }
    const reply = await send({});
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.body.same, false, reply.text);
    assert.deepEqual(reply.body.refused, { count: 1, paths: ['"home.sync.json"'] });
    assert.ok(reply.body.different.includes('"home.sync.json"'));
    assert.equal(existsSync(join(dest, "home.sync.json")), false);
    assert.equal(readFileSync(join(dest, "home/tool"), "utf8"), "program");
  });
}

test("sync metadata follows the last page of a run and never becomes a cursor", async (t) => {
  const { src, dest, to, put, send, reserve, run } = await folders(t);
  await reserve();
  const root = `runs/${run}/work`, meta = `runs/${run}/sync.json`;
  for (let i = 0; i < 230; i++) mkdirSync(join(src, root, "folder-" + i), { recursive: true });
  const bytes = JSON.stringify({ links: { go: "folder-1" }, modes: {} });
  put(src, meta, bytes);
  const request = { part: "run", run_id: run };
  to.beforeRun = expireAt("folder-9");
  const first = await send(request);
  assert.equal(first.body.done, false, first.text);
  assert.ok(first.body.next.startsWith(root + "/"));
  assert.equal(existsSync(join(dest, meta)), false);
  const last = await send({ ...request, cursor: first.body.next });
  assert.equal(last.body.done, true, last.text);
  assert.equal(last.body.same, true);
  assert.equal(last.body.counts.file.count, 0);
  assert.equal(readFileSync(join(dest, meta), "utf8"), bytes);
});

test("sync metadata never follows or replaces a destination link", async (t) => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  put(src, "workspace.sync.json", JSON.stringify({ links: { go: "missing" }, modes: {} }));
  put(src, "workspace/file", "ordinary");
  mkdirSync(dest, { recursive: true });
  const outside = join(to.root, "outside");
  writeFileSync(outside, "untouched");
  symlinkSync(outside, join(dest, "workspace.sync.json"));
  const reply = await send({ part: "workspace" });
  assert.deepEqual(reply.body.refused, { count: 1, paths: ['"workspace.sync.json"'] });
  assert.equal(readlinkSync(join(dest, "workspace.sync.json")), outside);
  assert.equal(readFileSync(outside, "utf8"), "untouched");
  assert.equal(readFileSync(join(dest, "workspace/file"), "utf8"), "ordinary");
});

test("sync metadata written by the move follows a source change without adding to page totals", async (t) => {
  const { src, dest, put, send, reserve } = await folders(t);
  await reserve();
  const path = "home.sync.json";
  const first = JSON.stringify({ links: { go: "first" } });
  const second = JSON.stringify({ links: { go: "second" } });
  put(src, path, first);
  const initial = await send({});
  assert.equal(initial.body.same, true, initial.text);
  assert.equal(initial.body.written, 0);
  put(src, path, second);
  assert.equal((await send({ move_id: "other" })).body.refused.count, 1);
  const preview = await send({ dry: true });
  assert.equal(preview.body.refused.count, 0, preview.text);
  assert.equal(preview.body.same, false);
  assert.equal(readFileSync(join(dest, path), "utf8"), first);
  const changed = await send({});
  assert.equal(changed.body.same, true, changed.text);
  assert.equal(changed.body.written, 0);
  assert.equal(changed.body.overlap.count, 0);
  assert.deepEqual(changed.body.counts, initial.body.counts);
  assert.equal(readFileSync(join(dest, path), "utf8"), second);
});

test("sync metadata edited at the destination is refused even by the original move", async (t) => {
  const { src, dest, put, send, reserve, run } = await folders(t);
  await reserve();
  const path = `runs/${run}/sync.json`;
  const request = { part: "run", run_id: run };
  put(src, path, JSON.stringify({ modes: { tool: 0o755 } }));
  assert.equal((await send(request)).body.same, true);
  const edited = JSON.stringify({ modes: { tool: 0o700 } });
  put(dest, path, edited);
  const reply = await send(request);
  assert.equal(reply.body.same, false);
  assert.deepEqual(reply.body.refused, { count: 1, paths: [JSON.stringify(path)] });
  assert.equal(readFileSync(join(dest, path), "utf8"), edited);
});

test("a run handed a sign-in is imported once its pointer reads back, and is left out for now while it doesn't", async (t) => {
  const sealKey = randomBytes(32);
  withEnv(t, { AGENTRUN_SEAL_KEY: sealKey.toString("base64") });
  const { src, dest, put, send, reserve, old, store } = await folders(t);
  await reserve();
  const { currentRevision } = await store.agents.get(old);
  const pointer = "context-" + randomBytes(12).toString("hex");
  const id = `run-${randomUUID()}`;
  await store.runs.create({ id, agentId: old, revisionId: currentRevision, workspace: W1 },
    { body: { place: { mode: "runner" }, input: { content: "Browse." }, plane: { browser: "browserbase" }, archil_disk: { disk_id: SOURCE, kind: "launch", region: REGION } } });
  const claim = await store.claim(id, "runner", { leaseMs: 60_000 });
  await store.runs.update(claim, { signInHanded: [pointerHash(pointer)] });
  await store.runs.update(claim, { state: "ended", endedAt: Date.now() });
  put(src, `runs/${id}/work/out`, "kept");
  const request = { part: "run", run_id: id };
  const unread = (await send(request)).body;
  assert.deepEqual(unread.run_reason, { kind: "for_now", reason: "unreadable" });
  assert.equal(existsSync(join(dest, "runs")), false);
  await saveSignIn(store, sealKey, { agentId: old, provider: "browserbase", pointer });
  const read = await send(request);
  assert.equal(read.body.run_reason, undefined, read.text);
  assert.equal(read.body.same, true);
  assert.equal(readFileSync(join(dest, `runs/${id}/work/out`), "utf8"), "kept");
});

test("closing an interrupted move removes its partial file first, and is refused while it can't", async (t) => {
  const { src, dest, put, send, reserve, to, store } = await folders(t);
  await reserve();
  put(src, "home/file", "whole");
  put(dest, "home/.import-keep", "other");
  const exec = to.importExec.bind(to);
  const journals = () => store.settings.all({ prefix: "archil.import-move." });
  const interrupt = async () => {
    const before = to.requests.length;
    to.importExec = async (request) => {
      if (to.requests.length === before) return exec(request);
      const [row] = await journals();
      put(dest, "home/" + row.value.pending["home/file"][2], "wh");
      return { exitCode: 137, stdout: "", stderr: "" };
    };
    assert.equal((await send({})).status, 424);
    assert.equal(readdirSync(join(dest, "home")).length, 2);
  };
  await interrupt();
  to.importExec = async () => { throw new Error("queued for the root delegation"); };
  const busy = await send({ close: true });
  assert.equal(busy.status, 424, busy.text);
  assert.equal((await journals()).length, 1);
  to.importExec = exec;
  rmSync(src, { recursive: true });
  const closed = await send({ close: true });
  assert.equal(closed.body.closed, true, closed.text);
  assert.deepEqual(readdirSync(join(dest, "home")), [".import-keep"]);
  assert.deepEqual(await journals(), []);
  // Without a destination folder there is nothing to remove.
  put(src, "home/file", "whole");
  await interrupt();
  to.importExec = exec;
  rmSync(dest, { recursive: true });
  assert.equal((await send({ close: true })).body.closed, true);
  assert.deepEqual(await journals(), []);
});

test("an entry only the destination has is counted and kept, and the source's entries still match", async (t) => {
  const { src, dest, put, send, reserve } = await folders(t);
  await reserve();
  put(src, "home/a", "one");
  put(dest, "home/own", "two");
  for (const dry of [false, true]) {
    const reply = await send({ dry });
    assert.equal(reply.body.same, true, reply.text);
    assert.equal(reply.body.extra, 1);
    assert.deepEqual(reply.body.different, []);
  }
  assert.equal(readFileSync(join(dest, "home/own"), "utf8"), "two");
});

for (const [file, place] of [["home/a", "first"], ["home/b", "last"]]) {
  test(`the ${place} file installed but not read back in time isn't counted as written, and the move can still replace it`, async (t) => {
    const { src, dest, put, send, reserve, to } = await folders(t);
    await reserve();
    put(src, "home/a", "one");
    put(src, "home/b", "two");
    to.beforeRun = (command) => command.replace("import base64,", `import os
rename, open_file, done = os.replace, os.open, []
def renamed(a, b):
    rename(a, b)
    done.append(b)
def timed_read(path, *a, **kw):
    if done and done[-1].endswith("/${file}") and path.endswith("/${file}"):
        raise TimeoutError()
    return open_file(path, *a, **kw)
os.replace, os.open = renamed, timed_read
import base64,`);
    const cut = await send({ cursor: file === "home/a" ? "home" : "" });
    assert.equal(cut.status, 200, cut.text);
    assert.equal(cut.body.written, 1);
    assert.equal(cut.body.same && cut.body.done, false);
    assert.equal(readFileSync(join(dest, file), "utf8"), readFileSync(join(src, file), "utf8"));
    to.beforeRun = undefined;
    put(src, file, "three");
    const next = await send({});
    assert.equal(next.body.refused.count, 0, next.text);
    assert.equal(next.body.same, true);
    assert.equal(next.body.written, 1);
    assert.equal(readFileSync(join(dest, file), "utf8"), "three");
  });
}

test("a mode changed at the destination between two passes is kept, and one changed at the source follows", async (t) => {
  const { src, dest, put, send, reserve } = await folders(t);
  await reserve();
  for (const file of ["home/mine", "home/theirs"]) {
    put(src, file, "one");
    chmodSync(join(src, file), 0o644);
  }
  assert.equal((await send({})).body.written, 2);
  chmodSync(join(dest, "home/mine"), 0o600);
  put(src, "home/mine", "two");
  chmodSync(join(src, "home/theirs"), 0o755);
  const reply = await send({});
  assert.deepEqual(reply.body.refused, { count: 1, paths: ['"home/mine"'] }, reply.text);
  assert.equal(reply.body.same, false);
  assert.equal(reply.body.written, 1);
  assert.equal(modeOf(join(dest, "home/mine")), "600");
  assert.equal(readFileSync(join(dest, "home/mine"), "utf8"), "one");
  assert.equal(modeOf(join(dest, "home/theirs")), "755");
});

test("automatic import counts the agent's runs with no workspace on record and copies the listed ones", async (t) => {
  const { url, send, to, old, revision, store, runOn, put, src, run } = await splitAgent(t);
  const listed = await runOn(SOURCE, old, revision, null);
  const unlisted = await runOn(SOURCE, old, revision, null);
  const deleted = await runOn(undefined, old, revision, null);
  const gone = await fetch(`${url}/v2/runs/${deleted}`, { method: "DELETE", headers: { authorization: `Bearer ${OPERATOR}` } });
  assert.ok(gone.ok, await gone.text());
  assert.notEqual((await store.runs.get(deleted)).purgedAt, null);
  for (const id of [run, listed, unlisted]) put(src, `runs/${id}/work/out`, id);
  const reply = await send({ ...automatic, runs: [run, listed] });
  assert.equal(reply.status, 200, reply.text);
  assert.deepEqual(reply.body.left_out, { unlisted: 1, unnamed: 1, unnamed_unlisted: 1, unnamed_purged: 1 }, reply.text);
  assert.equal(reply.body.same, true);
  const dest = join(to.root, agentFolderKey(reply.body.agent_id));
  assert.equal(readFileSync(join(dest, `runs/${run}/work/out`), "utf8"), run);
  assert.equal(readFileSync(join(dest, `runs/${listed}/work/out`), "utf8"), listed);
  assert.equal(existsSync(join(dest, `runs/${unlisted}`)), false);
  const closed = await send({ ...automatic, runs: [run, listed], close: true });
  assert.equal(closed.body.closed, true, closed.text);
  assert.deepEqual(closed.body.left_out, {});
});

test("a run of another workspace stops the whole agent, listed or not, beside runs with none on record", async (t) => {
  const { send, to, old, revision, store, runOn } = await splitAgent(t);
  const listed = await runOn(SOURCE, old, revision, null);
  const other = await runOn(SOURCE, old, revision, W2);
  for (const runs of [[listed], [listed, other]]) {
    const reply = await send({ ...automatic, runs });
    assert.deepEqual(reply.body.left_out, { foreign_run: 1 }, reply.text);
    assert.equal(reply.body.same, false);
  }
  assert.deepEqual(to.requests, []);
  assert.equal(await store.settings.get(importAgentKey("crm:agent:move")), undefined);
});

test("a disk with no owner on record is foreign while one of its runs has no workspace on record", async (t) => {
  const { send, to, old, store, runOn } = await folders(t);
  const unnamed = await runOn(SOURCE, old, (await store.agents.get(old)).currentRevision, null);
  const reply = await send({ ...automatic, runs: [unnamed] });
  assert.deepEqual(reply.body.left_out, { foreign_disk: 1, unnamed: 1 }, reply.text);
  assert.equal(reply.body.same, false);
  assert.deepEqual(to.requests, []);
});

const ACCOUNT = { fetchGroup: W1 };
for (const [what, given, left] of [
  ["whose runs name the account is this workspace's", {}, undefined],
  ["bound to another workspace stays foreign", { bound: W2 }, "foreign_disk"],
  ["with a run of the agent of another account stops the agent", { own: { fetchGroup: W2 } }, "foreign_run"],
  ["marked shared stays foreign", { shared: true }, "foreign_disk"],
  ["with another agent's run of the same account is this workspace's", { others: ACCOUNT }, undefined],
  ["with another agent's run that names nobody is this workspace's", { others: null }, undefined],
]) {
  test(`automatic import: a disk ${what}`, async (t) => {
    const env = await setup(t);
    const to = env.disks.get(await env.diskOf(W1));
    const old = await env.agentWithRunOn(SOURCE, undefined, ACCOUNT);
    const [run] = await env.runsOf(old);
    const root = env.source().root, src = join(root, agentFolderKey(old));
    mkdirSync(join(src, "home"), { recursive: true });
    writeFileSync(join(src, "home/file"), "mine");
    if (given.bound || given.shared) await env.store.settings.put(launchDiskKey(SOURCE), given.shared ? { shared: true } : { workspace: given.bound });
    if (given.own) await env.runOn(SOURCE, old, (await env.store.agents.get(old)).currentRevision, given.own);
    if ("others" in given) {
      const other = agentFolderKey(await env.agentWithRunOn(SOURCE, undefined, given.others));
      mkdirSync(join(root, other, "home"), { recursive: true });
      writeFileSync(join(root, other, "home/file"), "theirs");
      symlinkSync(join("../../..", other, "home/file"), join(src, "home/link"));
      assert.equal(readFileSync(join(src, "home/link"), "utf8"), "theirs");
    }
    const reply = await env.importInto(W1, { ...automatic, from_agent_id: old, runs: [run], external: { source: "crm", kind: "agent", id: "disk" } });
    assert.equal(reply.status, 200, reply.text);
    if (left) {
      assert.deepEqual(reply.body.left_out, { [left]: 1 }, reply.text);
      assert.deepEqual(to.requests, []);
      return;
    }
    assert.deepEqual(reply.body.left_out, {}, reply.text);
    const dest = join(to.root, agentFolderKey(reply.body.agent_id));
    assert.equal(readFileSync(join(dest, "home/file"), "utf8"), "mine");
    assert.ok(!reply.text.includes("theirs"));
    if ("others" in given) {
      assert.equal(reply.body.counts.link.count, 1);
      assert.ok(lstatSync(join(dest, "home/link")).isSymbolicLink());
    }
  });
}

test("automatic import: two agents of one disk go each to the workspace its own runs name, and neither answer tells of the other", async (t) => {
  const env = await setup(t);
  const agents = [];
  for (const workspace of [W1, W2]) {
    const to = env.disks.get(await env.diskOf(workspace));
    const id = await env.agentWithRunOn(SOURCE, undefined, { fetchGroup: workspace });
    const [run] = await env.runsOf(id);
    const src = join(env.source().root, agentFolderKey(id));
    for (const path of ["home", `runs/${run}/work`]) mkdirSync(join(src, path), { recursive: true });
    writeFileSync(join(src, "home/file"), workspace);
    writeFileSync(join(src, `runs/${run}/work/out`), workspace);
    agents.push({ workspace, to, id, run });
  }
  for (const [i, { workspace, to, id, run }] of agents.entries()) {
    const other = agents[1 - i];
    const send = (options) => env.importInto(workspace, { ...automatic, from_agent_id: id, runs: [run], external: { source: "crm", kind: "agent", id: `pair-${i}` }, ...options });
    for (const dry of [true, false]) {
      const reply = await send({ dry });
      assert.equal(reply.status, 200, reply.text);
      assert.deepEqual(reply.body.left_out, {}, reply.text);
      assert.equal(reply.body.counts.file.count, 2);
      assert.ok(!reply.text.includes(other.id) && !reply.text.includes(other.run));
      if (dry) continue;
      const dest = join(to.root, agentFolderKey(reply.body.agent_id));
      assert.equal(readFileSync(join(dest, "home/file"), "utf8"), workspace);
      assert.deepEqual(readdirSync(join(dest, "runs")), [run]);
    }
    assert.equal(await env.store.settings.get(launchDiskKey(SOURCE)), undefined);
    await env.runOn(SOURCE, id, (await env.store.agents.get(id)).currentRevision, null);
    assert.equal((await send({ dry: true })).body.left_out.foreign_disk, 1);
  }
});

const journalLimit = 1024 * 1024;
const journalParts = 16;
const journalFile = "home/café";
async function sizedJournal(t, excess = 0, parts) {
  await serverStoreOnTarget();
  const agent = randomUUID();
  const env = await folders(t, agent);
  await env.reserve();
  env.put(env.src, journalFile, "data");
  const hash = (text) => createHash("sha256").update(text).digest("hex");
  const key = "archil.import-move." + hash(JSON.stringify([W1, env.to.id, agent, SOURCE, env.old, "move"]));
  const pending = { [journalFile]: ["file:" + modeOf(join(env.src, journalFile)) + ":" + hash("data"), null, ".import-" + randomUUID()] };
  // Pad an unrelated entry to size the serialized page without materializing a large tree.
  const held = { unrelated: "" };
  const bytes = Buffer.byteLength(JSON.stringify({ held, parts, pending, cleanup: [] }));
  held.unrelated = "a".repeat(journalLimit + excess - bytes);
  for (let n = 1; n <= (parts ?? 0); n++) await env.store.settings.put(key + "." + n, { held: { ["part-" + n]: "a" } });
  await env.store.settings.put(key, { held, parts });
  return { ...env, key, pending };
}

test("move journal accepts a pending page exactly at the serialized byte limit", async (t) => {
  const { send, to, store, key } = await sizedJournal(t);
  const exec = to.importExec.bind(to);
  let size;
  to.importExec = async (request) => {
    const row = await store.settings.get(key);
    if (row.pending) size = Buffer.byteLength(JSON.stringify(row));
    return exec(request);
  };
  const reply = await send({});
  assert.equal(reply.body.same, true, reply.text);
  assert.equal(size, journalLimit);
  assert.equal((await store.settings.get(key)).parts, undefined);
});

test("move journal over the limit puts the full list into a new part before the page's own row", async (t) => {
  const { send, store, key } = await sizedJournal(t, 1);
  const { held } = await store.settings.get(key);
  assert.equal((await send({})).body.same, true);
  const current = await store.settings.get(key);
  assert.equal(current.parts, 1);
  assert.deepEqual(Object.keys(current.held), [shortHash(journalFile)]);
  assert.deepEqual(await store.settings.get(key + ".1"), { held });
});

test("move journal with every part in use refuses a full current row before writing and allows close and continuation", async (t) => {
  const { send, dest, store, key } = await sizedJournal(t, 1, journalParts);
  const cursor = "home";
  const original = JSON.stringify(await moveRows(store));
  assert.equal((await send({ cursor, dry: true })).status, 200);
  const reply = await send({ cursor });
  assert.equal(reply.status, 412, reply.text);
  assert.equal(reply.body.error.details.reason, "import_move_full");
  assert.match(reply.body.error.message, /close this move.*new move_id.*same cursor/i);
  assert.equal(existsSync(dest), false);
  assert.ok(JSON.stringify(await moveRows(store)) === original);
  assert.equal((await send({ close: true })).body.closed, true);
  assert.deepEqual(await moveRows(store), []);
  const resumed = await send({ cursor, move_id: "next" });
  assert.equal(resumed.body.same, true, resumed.text);
  assert.equal(readFileSync(join(dest, journalFile), "utf8"), "data");
});

test("move journal takes its last part, and a page with nothing to install is not refused after that", async (t) => {
  const { send, put, src, store, key } = await sizedJournal(t, 1, journalParts - 1);
  assert.equal((await send({})).body.same, true);
  assert.equal((await store.settings.get(key)).parts, journalParts);
  assert.ok(await store.settings.get(key + "." + journalParts));
  await padRecord(store, journalLimit + 100);
  const before = JSON.stringify(await moveRows(store));
  const equal = await send({});
  assert.equal(equal.status, 200, equal.text);
  assert.equal(equal.body.same, true);
  put(src, "home/new", "new");
  assert.equal((await send({})).status, 412);
  assert.ok(JSON.stringify(await moveRows(store)) === before);
});

test("move journal lets an interrupted page retry over the limit and remove its staging file", async (t) => {
  const { send, put, dest, to, store, key } = await sizedJournal(t);
  const exec = to.importExec.bind(to);
  let staged, retrySize;
  to.importExec = async (request) => {
    const row = await store.settings.get(key);
    if (row.pending && !staged) {
      staged = "home/" + row.pending[journalFile][2];
      put(dest, staged, "da");
      return { exitCode: 137, stdout: "", stderr: "" };
    }
    if (row.cleanup?.includes(staged)) retrySize = Buffer.byteLength(JSON.stringify(row));
    return exec(request);
  };
  assert.equal((await send({})).status, 424);
  assert.ok(existsSync(join(dest, staged)));
  const retry = await send({});
  assert.equal(retry.body.same, true, retry.text);
  assert.ok(retrySize > journalLimit);
  assert.equal(existsSync(join(dest, staged)), false);
  assert.equal(readFileSync(join(dest, journalFile), "utf8"), "data");
});

test("a move continues across two full journals and finishes equal to its source", async t => {
  const { src, dest, put, send, reserve, to, store } = await folders(t);
  await reserve();
  for (const name of ["a", "b", "c"]) put(src, "home/" + name, name);
  symlinkSync("a", join(src, "home/link"));
  let cursor = "";
  for (const [move_id, last, next] of [["first", "a", "b"], ["second", "b", "c"]]) {
    to.beforeRun = expireAt(next, undefined, cursor);
    const page = await send({ move_id, cursor });
    assert.equal(page.body.next, "home/" + last, page.text);
    assert.equal(page.body.written, 1);
    cursor = page.body.next;
    to.beforeRun = undefined;

    // Stand in for earlier completed pages, leaving too little room for the next permit.
    const [{ key, value }] = await store.settings.all({ prefix: "archil.import-move." });
    value.parts = journalParts;
    value.held.unrelated = "";
    value.held.unrelated = "a".repeat(journalLimit - Buffer.byteLength(JSON.stringify(value)));
    await store.settings.put(key, value);
    const full = await send({ move_id, cursor });
    assert.equal(full.status, 412, full.text);
    assert.equal(full.body.error.details.reason, "import_move_full");
    assert.equal(existsSync(join(dest, "home", next)), false);
    assert.equal((await send({ move_id, close: true })).body.closed, true);
    assert.equal(await store.settings.get(key), undefined);
  }
  const last = await send({ move_id: "third", cursor });
  assert.equal(last.body.done, true, last.text);
  assert.equal(last.body.written, 2);
  const check = await send({ move_id: "third", dry: true });
  assert.equal(check.body.same, true, check.text);
  assert.equal(check.body.extra, 0);
  assert.deepEqual(check.body.overlap, { count: 5, same: true });
});

test("an older move journal above the limit finishes its interrupted page before close and continuation", async t => {
  const { send, src, dest, put, store, key, pending, to } = await sizedJournal(t, 1024, journalParts);
  const interrupted = { ...await store.settings.get(key), pending, cleanup: [] };
  assert.ok(Buffer.byteLength(JSON.stringify(interrupted)) > journalLimit);
  await store.settings.put(key, interrupted);
  const staged = join("home", pending[journalFile][2]);
  put(dest, staged, "da");
  put(src, "home/next", "more");
  to.beforeRun = expireAt("next");
  const retry = await send({});
  assert.equal(retry.body.next, journalFile, retry.text);
  assert.equal(retry.body.written, 1);
  assert.equal(existsSync(join(dest, staged)), false);
  assert.equal(readFileSync(join(dest, journalFile), "utf8"), "data");
  assert.equal((await store.settings.get(key)).pending, undefined);
  to.beforeRun = undefined;
  const cursor = retry.body.next;
  const full = await send({ cursor });
  assert.equal(full.status, 412, full.text);
  assert.equal(full.body.error.details.reason, "import_move_full");
  assert.equal((await send({ close: true })).body.closed, true);
  assert.equal(await store.settings.get(key), undefined);
  const last = await send({ move_id: "next", cursor });
  assert.equal(last.body.done, true, last.text);
  assert.equal(last.body.written, 1);
  assert.equal(readFileSync(join(dest, "home/next"), "utf8"), "more");
  assert.equal((await send({ move_id: "next", dry: true })).body.same, true);
});

const shortHash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** The move's rows, the current one first and then its parts in their order. */
const moveRows = async (store) => (await store.settings.all({ prefix: "archil.import-move." }))
  .sort((a, b) => a.key.length - b.key.length || a.key.localeCompare(b.key));

/** The current row filled up with an unrelated entry, in place of a large tree. */
async function padRecord(store, bytes = journalLimit - 40) {
  const [{ key, value }] = await moveRows(store);
  const name = "unrelated-" + randomUUID();
  value.held[name] = "";
  value.held[name] = "a".repeat(bytes - Buffer.byteLength(JSON.stringify(value)));
  await store.settings.put(key, value);
}

/** One page of the move as `env.send` asks for it, without the server's turn for the destination, on `settings`: a second
 *  server's page, or one whose writes of the record are watched. */
const pageOn = (env, settings, options) => copyAgentFolder({ disk: env.to, region: REGION, fromDisk: SOURCE, fromAgent: env.old,
  agentId: env.agentId, workspace: W1, settings, part: "home", runs: [env.run], move: "move", cursor: "", dry: false, close: false,
  reserve: async () => {}, runReason: async () => undefined, ...options });

/** A handle on the store that notes every write of a move's rows. `cut` may throw in place of one. */
function watchRows(store, cut = () => {}) {
  const writes = [];
  const watched = (name, rowsOf) => async (...args) => {
    const rows = rowsOf(...args).filter(({ key }) => key.startsWith("archil.import-move."));
    if (rows.length) {
      await cut(rows);
      writes.push(...rows);
    }
    return store.settings[name](...args);
  };
  return { writes, settings: { ...store.settings,
    replaceManyIf: watched("replaceManyIf", (changes) => changes),
    replaceIf: watched("replaceIf", (key, was, value) => [{ key, value }]),
    removeIf: watched("removeIf", (key) => [{ key, removed: true }]),
  } };
}

const stagedIn = (root) => readdirSync(root, { recursive: true }).filter((path) => path.includes(".import-"));

/** A folder whose move has written `home/a`, and `fill` to put what the record holds so far into a new part. */
async function movedInParts(t) {
  await serverStoreOnTarget();
  const agentId = randomUUID();
  const env = { ...await folders(t, agentId), agentId };
  await env.reserve();
  env.put(env.src, "home/a", "first");
  assert.equal((await env.send({})).body.written, 1);
  let filled = 0;
  const fill = async (request = {}, base = "home") => {
    await padRecord(env.store);
    env.put(env.src, `${base}/fill-${++filled}`, "x");
    const page = await env.send(request);
    assert.equal(page.body.same, true, page.text);
    const [current] = await moveRows(env.store);
    assert.equal(current.value.parts, filled);
  };
  return { ...env, fill };
}

test("a move whose record goes into parts twice ends equal, compares equal and saves no row over the limit by more than a page", async (t) => {
  const env = await movedInParts(t);
  const { src, dest, put, send, store } = env;
  const { writes, settings } = watchRows(store);
  for (const name of ["b", "c"]) {
    await padRecord(store);
    put(src, "home/" + name, name);
    assert.equal((await pageOn(env, settings)).same, true);
  }
  const [current, ...parts] = await moveRows(store);
  assert.deepEqual(parts.map(({ key }) => key), [current.key + ".1", current.key + ".2"]);
  assert.ok(writes.length > 0);
  for (const { value } of writes) assert.ok(Buffer.byteLength(JSON.stringify(value)) < journalLimit + 1000);
  const compare = await send({ dry: true });
  assert.equal(compare.body.same, true, compare.text);
  assert.equal(compare.body.refused.count, 0);
  assert.deepEqual(readdirSync(join(dest, "home")).sort(), readdirSync(join(src, "home")).sort());
});

for (const part of ["home", "run"]) {
  test(`a file of ${part === "run" ? "a run's folder" : "home"} whose entry lies in a part follows its source, again and again`, async (t) => {
    await serverStoreOnTarget();
    const { src, dest, put, send, reserve, run, store } = await folders(t);
    await reserve();
    const base = part === "run" ? `runs/${run}/work` : "home";
    const request = part === "run" ? { part, run_id: run } : {};
    const file = base + "/a";
    const fill = async (name) => {
      await padRecord(store);
      put(src, `${base}/${name}`, name);
      assert.equal((await send(request)).body.same, true);
    };
    const follows = async (content) => {
      put(src, file, content);
      const before = await moveRows(store);
      const compare = await send({ ...request, dry: true });
      assert.equal(compare.body.refused.count, 0, compare.text);
      assert.deepEqual(compare.body.different, [JSON.stringify(file)]);
      assert.deepEqual(await moveRows(store), before);
      const page = await send(request);
      assert.equal(page.body.same, true, page.text);
      assert.equal(page.body.written, 1);
      assert.equal(readFileSync(join(dest, file), "utf8"), content);
    };
    put(src, file, "first");
    assert.equal((await send(request)).body.same, true);
    await fill("fill-1");
    assert.ok(!Object.hasOwn((await moveRows(store))[0].value.held, shortHash(file)));
    await follows("second");
    await follows("third");
    await fill("fill-2");
    assert.equal((await moveRows(store))[0].value.parts, 2);
    await follows("fourth");
  });
}

test("a file the move didn't write, or that changed since the move wrote it, is refused when the record is in parts", async (t) => {
  const { src, dest, put, send, fill } = await movedInParts(t);
  put(src, "home/b", "first");
  assert.equal((await send({})).body.written, 1);
  await fill();
  // The newer entry of "b" wins over the one in the part.
  put(src, "home/b", "second");
  assert.equal((await send({})).body.written, 1);
  await fill();
  put(dest, "home/a", "somebody's");
  put(dest, "home/b", "first");
  put(dest, "home/c", "somebody's");
  for (const name of ["a", "b", "c"]) put(src, "home/" + name, "latest");
  const page = await send({});
  assert.deepEqual(page.body.refused, { count: 3, paths: ['"home/a"', '"home/b"', '"home/c"'] }, page.text);
  assert.equal(page.body.written, 0);
  assert.equal(readFileSync(join(dest, "home/a"), "utf8"), "somebody's");
  assert.equal(readFileSync(join(dest, "home/b"), "utf8"), "first");
  assert.equal(readFileSync(join(dest, "home/c"), "utf8"), "somebody's");
});

test("a page of equal files leaves every row of the record as it was, and a new file is on record before it is written", async (t) => {
  const env = await movedInParts(t);
  const { src, dest, put, send, to, store, fill } = env;
  await fill();
  const before = await moveRows(store);
  const { writes, settings } = watchRows(store);
  for (const move of ["move", "another"]) {
    const page = await pageOn(env, settings, { move });
    assert.equal(page.same, true);
    assert.equal(page.written, 0);
  }
  assert.deepEqual(writes, []);
  assert.equal((await send({})).body.written, 0);
  assert.deepEqual(await moveRows(store), before);
  put(src, "home/new", "new");
  const exec = to.importExec.bind(to);
  const seen = [];
  to.importExec = async (request) => {
    const [current] = await moveRows(store);
    if (current.value.pending) seen.push([Object.keys(current.value.pending), existsSync(join(dest, "home/new"))]);
    return exec(request);
  };
  assert.equal((await send({})).body.written, 1);
  assert.deepEqual(seen, [[["home/new"], false]]);
});

for (const cut of ["before the pending row", "with the page pending", "with the program's answer lost"]) {
  test(`a move cut right after a new part of its record, ${cut}, ends equal with the next order`, async (t) => {
    const env = await movedInParts(t);
    const { src, dest, put, send, to, store } = env;
    await padRecord(store);
    put(src, "home/a", "second");
    const exec = to.importExec.bind(to);
    const pending = async () => (await moveRows(store))[0].value.pending;
    if (cut !== "before the pending row") {
      to.importExec = async (request) => {
        const page = await pending();
        if (!page) return exec(request);
        if (cut === "with the page pending") put(dest, "home/" + page["home/a"][2], "se");
        else await exec(request);
        return { exitCode: 137, stdout: "", stderr: "" };
      };
    }
    if (cut === "before the pending row") {
      const { settings } = watchRows(store, (rows) => { if (rows.some(({ value }) => value?.pending)) throw new Error("cut"); });
      await assert.rejects(pageOn(env, settings), /cut/);
    } else assert.equal((await send({})).status, 424);
    const [current] = await moveRows(store);
    assert.equal(current.value.parts, 1);
    assert.equal(!!current.value.pending, cut !== "before the pending row");
    assert.equal(readFileSync(join(dest, "home/a"), "utf8"), cut === "with the program's answer lost" ? "second" : "first");
    to.importExec = exec;
    put(src, "home/a", "third");
    const next = await send({});
    assert.equal(next.body.same, true, next.text);
    assert.equal(next.body.refused.count, 0);
    assert.equal(readFileSync(join(dest, "home/a"), "utf8"), "third");
    assert.deepEqual(stagedIn(dest), []);
  });
}

for (const when of ["once both have read the record", "between the other's new part and its pending row"]) {
  test(`of two pages of one move, one is refused as busy ${when}, and no entry is lost`, async (t) => {
    const env = await movedInParts(t);
    const { src, dest, put, send, to, run, store } = env;
    const work = `runs/${run}/work`;
    const requests = [{}, { part: "run", run_id: run }];
    put(src, work + "/a", "first");
    assert.equal((await send(requests[1])).body.written, 1);
    await padRecord(store);
    put(src, "home/b", "first");
    put(src, work + "/b", "first");
    const exec = to.importExec.bind(to);
    const home = (settings) => pageOn(env, settings);
    const inRun = () => pageOn(env, store.settings, { part: work });
    let pages;
    if (when === "once both have read the record") {
      let arrived = 0, open;
      const both = new Promise((resolve) => open = resolve);
      to.importExec = async (request) => {
        const answer = await exec(request);
        if (++arrived <= 2) {
          if (arrived === 2) open();
          await both;
        }
        return answer;
      };
      pages = await Promise.allSettled([home(store.settings), inRun()]);
    } else {
      let other;
      const { settings } = watchRows(store, async (rows) => {
        if (!other && rows.some(({ value }) => value?.pending)) [other] = await Promise.allSettled([inRun()]);
      });
      const [first] = await Promise.allSettled([home(settings)]);
      pages = [first, other];
    }
    assert.deepEqual(pages.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
    assert.match(pages.find(({ status }) => status === "rejected").reason.message, /in use/);
    assert.equal((await moveRows(store))[0].value.parts, 1);
    to.importExec = exec;
    for (const request of requests) assert.equal((await send(request)).body.same, true);
    for (const base of ["home", work]) for (const name of ["a", "b"]) put(src, `${base}/${name}`, "second");
    for (const request of requests) {
      const page = await send(request);
      assert.equal(page.body.refused.count, 0, page.text);
      assert.equal(page.body.same, true);
    }
    for (const base of ["home", work]) for (const name of ["a", "b"]) assert.equal(readFileSync(join(dest, base, name), "utf8"), "second");
  });
}

test("a large record left open without parts goes into one with the next page, and its rights still hold", async (t) => {
  const { src, dest, put, send, store } = await movedInParts(t);
  await padRecord(store, 7 * 1024 * 1024);
  const [{ value }] = await moveRows(store);
  put(src, "home/a", "second");
  const page = await send({});
  assert.equal(page.body.same, true, page.text);
  assert.equal(page.body.written, 1);
  assert.equal(readFileSync(join(dest, "home/a"), "utf8"), "second");
  const [current, part] = await moveRows(store);
  assert.equal(current.value.parts, 1);
  assert.deepEqual(part.value, value);
});

for (const [when, gone] of [["before a part is gone", ".1"], ["between its parts", ".2"], ["before the current row is gone", ""], ["nowhere", undefined]]) {
  test(`a close of a record in parts, cut ${when}, leaves no row once it is done`, async (t) => {
    const env = await movedInParts(t);
    const { src, dest, put, send, to, store, fill } = env;
    await fill();
    await fill();
    put(src, "home/a", "second");
    const exec = to.importExec.bind(to);
    to.importExec = async (request) => {
      const [current] = await moveRows(store);
      if (!current.value.pending) return exec(request);
      put(dest, "home/" + current.value.pending["home/a"][2], "se");
      return { exitCode: 137, stdout: "", stderr: "" };
    };
    assert.equal((await send({})).status, 424);
    to.importExec = exec;
    assert.equal(stagedIn(dest).length, 1);
    const [{ key }] = await moveRows(store);
    if (gone !== undefined) {
      const { settings } = watchRows(store, (rows) => { if (rows.some((row) => row.removed && row.key === key + gone)) throw new Error("cut"); });
      await assert.rejects(pageOn(env, settings, { close: true }), /cut/);
      // The staged files go before any row does.
      assert.deepEqual(stagedIn(dest), []);
      const left = (await moveRows(store)).map((row) => [row.key.slice(key.length), row.value]);
      assert.deepEqual(left[0], ["", { held: {}, parts: 2 }]);
      assert.deepEqual(left.slice(1), (gone === ".2" ? [".2"] : gone ? [".1", ".2"] : []).map((n) => [n, { held: {} }]));
    }
    assert.equal((await send({ close: true })).body.closed, true);
    assert.deepEqual(await moveRows(store), []);
    assert.deepEqual(stagedIn(dest), []);
  });
}

for (const written of ["before", "after"]) {
  test(`with server files, a record's identity after the switch counts when its entry went into a part ${written} the switch`, async (t) => {
    await serverStoreOnTarget();
    const env = await folders(t, "recipient");
    const { src, dest, put, send, reserve, to, store } = env;
    await reserve();
    const sync = "home.sync.json";
    const later = JSON.stringify({ links: { go: "later" } });
    const fill = async (name) => {
      await padRecord(store);
      put(src, "home/" + name, name);
      assert.equal((await send({})).body.same, true);
    };
    const take = () => takeRecords(env);
    put(src, sync, record);
    assert.equal((await send({})).body.same, true);
    if (written === "before") {
      await fill("fill-1");
      await take();
    } else {
      await take();
      put(src, "home/b", "b");
      assert.equal((await send({})).body.same, true);
      await fill("fill-1");
    }
    const [current, part] = await moveRows(store);
    assert.equal(current.value.parts, 1);
    assert.ok(!Object.hasOwn(current.value.held, shortHash(sync)));
    assert.ok(Object.hasOwn(part.value.held, shortHash(sync)));
    assert.equal(readFileSync(join(serverFolder(to, "recipient"), sync), "utf8"), record);
    put(src, sync, later);
    const page = await send({});
    assert.equal(page.body.refused.count, 0, page.text);
    assert.equal(page.body.same, true);
    assert.equal(readFileSync(join(serverFolder(to, "recipient"), sync), "utf8"), later);
    assert.equal(existsSync(join(dest, sync)), false);
  });
}

/** One page that installs `file` and runs out of time reading it back: the record keeps both contents. */
async function unconfirmed(env, file, request = {}) {
  env.to.beforeRun = (command) => command.replace("import base64,", `import os
rename, open_file, done = os.replace, os.open, []
def renamed(a, b):
    rename(a, b)
    done.append(b)
def timed_read(path, *a, **kw):
    if done and done[-1].endswith("/${file}") and path.endswith("/${file}"):
        raise TimeoutError()
    return open_file(path, *a, **kw)
os.replace, os.open = renamed, timed_read
import base64,`);
  const page = await env.send(request);
  env.to.beforeRun = undefined;
  assert.equal(page.status, 200, page.text);
  assert.equal(page.body.same && page.body.done, false);
  assert.ok(Array.isArray((await moveRows(env.store))[0].value.held[shortHash(file)]));
}

/** The destination's server files taken, its agent on record, and something copied. */
async function takeRecords({ store, to }) {
  await store.agents.create({ id: "recipient", name: "Old", workspace: W1 },
    { id: `rev-${randomUUID()}`, kind: "agentic", body: { version: 1, name: "Old", instructions: "Answer.", skills: [], tools: [] } });
  const taken = await takeServerFiles(store, volumeDisk(to.root, to.id), 30_000);
  assert.ok(taken.done && taken.copied > 0, JSON.stringify(taken));
}

for (const where of ["in the current row", "in a full part"]) {
  test(`a content put back at the destination is refused once a page has found the newer one there, the entry ${where}`, async (t) => {
    const env = await movedInParts(t);
    const { src, dest, put, send, store } = env;
    const file = "home/a";
    put(src, file, "second");
    await unconfirmed(env, file);
    if (where === "in a full part") {
      // A page of the workspace leaves home's entries unread.
      await padRecord(store);
      put(src, "workspace/w", "w");
      assert.equal((await send({ part: "workspace" })).body.same, true);
      assert.equal((await moveRows(store))[0].value.parts, 1);
    }
    const before = await moveRows(store);
    assert.equal((await send({ dry: true })).body.same, true);
    assert.deepEqual(await moveRows(store), before);
    const equal = await send({});
    assert.equal(equal.body.same, true, equal.text);
    assert.equal(equal.body.written, 0);
    put(dest, file, "first");
    put(src, file, "third");
    const page = await send({});
    assert.deepEqual(page.body.refused, { count: 1, paths: [JSON.stringify(file)] }, page.text);
    assert.equal(page.body.written, 0);
    assert.equal(readFileSync(join(dest, file), "utf8"), "first");
    const [current, part] = await moveRows(store);
    assert.equal(typeof current.value.held[shortHash(file)], "string");
    if (where === "in a full part") assert.ok(Array.isArray(part.value.held[shortHash(file)]));
  });
}

for (const old of ["in the row that goes into the part", "in an older part"]) {
  test(`a page that only narrows and finds the current row over its size puts the row into a part, and its entry decides over the one ${old}`, async (t) => {
    const env = await movedInParts(t);
    const { src, dest, put, send, store } = env;
    const file = "home/a";
    put(src, file, "second");
    await unconfirmed(env, file);
    const older = old === "in an older part";
    if (older) {
      await padRecord(store);
      put(src, "workspace/w", "w");
      assert.equal((await send({ part: "workspace" })).body.same, true);
      // The narrowed entry is what takes this row over.
      await padRecord(store, journalLimit - 10);
    } else await padRecord(store, journalLimit + 100);
    const equal = await send({});
    assert.equal(equal.body.same, true, equal.text);
    assert.equal(equal.body.written, 0);
    const [current, first] = await moveRows(store);
    assert.equal(current.value.parts, older ? 2 : 1);
    assert.deepEqual(Object.keys(current.value.held), [shortHash(file)]);
    assert.equal(typeof current.value.held[shortHash(file)], "string");
    assert.ok(Array.isArray(first.value.held[shortHash(file)]));
    put(dest, file, "first");
    put(src, file, "third");
    const page = await send({});
    assert.deepEqual(page.body.refused, { count: 1, paths: [JSON.stringify(file)] }, page.text);
    assert.equal(readFileSync(join(dest, file), "utf8"), "first");
  });
}

test("with every part in use and a full current row, a page that only narrows answers import_move_full and writes nothing, and a page with nothing to install and nothing new to note is not refused", async (t) => {
  const env = await movedInParts(t);
  const { src, dest, put, send, store } = env;
  put(src, "workspace/w", "w");
  assert.equal((await send({ part: "workspace" })).body.written, 1);
  put(src, "home/a", "second");
  await unconfirmed(env, "home/a");
  const [{ key, value }] = await moveRows(store);
  await store.settings.put(key, { ...value, parts: journalParts });
  await padRecord(store, journalLimit + 100);
  const before = JSON.stringify(await moveRows(store));
  const nothingNew = await send({ part: "workspace" });
  assert.equal(nothingNew.status, 200, nothingNew.text);
  assert.equal(nothingNew.body.same, true);
  assert.equal((await send({ dry: true })).status, 200);
  const narrows = await send({});
  assert.equal(narrows.status, 412, narrows.text);
  assert.equal(narrows.body.error.details.reason, "import_move_full");
  assert.ok(JSON.stringify(await moveRows(store)) === before);
  assert.equal(readFileSync(join(dest, "home/a"), "utf8"), "second");
});

test("a page that installs nothing and changes only what the record says for after a switch writes that down", async (t) => {
  await serverStoreOnTarget();
  const env = await folders(t, "recipient");
  const { src, dest, put, send, reserve, to, store } = env;
  await reserve();
  const sync = "home.sync.json";
  const later = JSON.stringify({ links: { go: "later" } });
  put(src, sync, record);
  assert.equal((await send({})).body.same, true);
  // A record with no entries for after a switch, as an earlier version left it.
  const [{ key, value }] = await moveRows(store);
  const { afterSwitch, ...without } = value;
  assert.ok(afterSwitch);
  await store.settings.put(key, without);
  const equal = await send({});
  assert.equal(equal.body.same, true, equal.text);
  assert.equal(equal.body.written, 0);
  assert.deepEqual((await moveRows(store))[0].value, value);
  await takeRecords(env);
  put(src, sync, later);
  const page = await send({});
  assert.equal(page.body.refused.count, 0, page.text);
  assert.equal(readFileSync(join(serverFolder(to, "recipient"), sync), "utf8"), later);
  assert.equal(existsSync(join(dest, sync)), false);
});

test("a folder's sync record: after a page that installs nothing has found the newer content, only that one counts once the disk switches", async (t) => {
  await serverStoreOnTarget();
  const env = await folders(t, "recipient");
  const { src, put, send, reserve, to, store } = env;
  await reserve();
  const sync = "home.sync.json";
  const [first, second, third] = ["first", "second", "third"].map((go) => JSON.stringify({ links: { go } }));
  put(src, sync, first);
  assert.equal((await send({})).body.same, true);
  put(src, sync, second);
  await unconfirmed(env, sync);
  const equal = await send({});
  assert.equal(equal.body.same, true, equal.text);
  await takeRecords(env);
  const server = serverFolder(to, "recipient");
  assert.equal(readFileSync(join(server, sync), "utf8"), second);
  put(server, sync, first);
  put(src, sync, third);
  const edited = await send({});
  assert.deepEqual(edited.body.refused, { count: 1, paths: [JSON.stringify(sync)] }, edited.text);
  assert.equal(readFileSync(join(server, sync), "utf8"), first);
  put(server, sync, second);
  const counted = await send({});
  assert.equal(counted.body.refused.count, 0, counted.text);
  assert.equal(readFileSync(join(server, sync), "utf8"), third);
});

for (const switches of ["never", "before the first page", "between the unconfirmed write and the equal page", "between the equal page and the edit"]) {
  test(`a run's sync record put back after a page has found the newer content is refused, the disk switching ${switches}`, async (t) => {
    await serverStoreOnTarget();
    const env = await folders(t, "recipient");
    const { src, dest, put, send, reserve, run, to, store } = env;
    await reserve();
    const sync = `runs/${run}/sync.json`;
    const request = { part: "run", run_id: run };
    const [first, second, third] = [0o755, 0o700, 0o750].map((tool) => JSON.stringify({ modes: { tool } }));
    let root = dest;
    const take = async () => {
      await takeRecords(env);
      root = serverFolder(to, "recipient");
    };
    if (switches === "before the first page") {
      await switched(store, to.id);
      root = serverFolder(to, "recipient");
    }
    put(src, sync, first);
    assert.equal((await send(request)).body.same, true);
    put(src, sync, second);
    await unconfirmed(env, sync, request);
    if (switches === "between the unconfirmed write and the equal page") await take();
    const before = await moveRows(store);
    assert.equal((await send({ ...request, dry: true })).status, 200);
    assert.deepEqual(await moveRows(store), before);
    const equal = await send(request);
    assert.equal(equal.body.same, true, equal.text);
    if (switches === "between the equal page and the edit") await take();
    assert.equal(readFileSync(join(root, sync), "utf8"), second);
    put(root, sync, first);
    put(src, sync, third);
    const page = await send(request);
    assert.deepEqual(page.body.refused, { count: 1, paths: [JSON.stringify(sync)] }, page.text);
    assert.equal(readFileSync(join(root, sync), "utf8"), first);
  });
}

test("a page with nothing new writes no row, also on a switched disk once its first page there has written the entries kept for after the switch", async (t) => {
  await serverStoreOnTarget();
  const env = await folders(t, "recipient");
  const { src, put, send, reserve, store } = env;
  await reserve();
  put(src, "home.sync.json", record);
  assert.equal((await send({})).body.same, true);
  put(src, "workspace/w", "w");
  const workspace = async (options) => {
    const page = await send({ part: "workspace", ...options });
    assert.equal(page.status, 200, page.text);
    assert.equal(page.body.same, true);
    return page.body;
  };
  assert.equal((await workspace()).written, 1);
  await takeRecords(env);
  const [{ value }] = await moveRows(store);
  assert.equal((await workspace()).written, 0);
  const written = await moveRows(store);
  const entry = shortHash("home.sync.json");
  assert.equal(written[0].value.held[entry], value.afterSwitch[entry]);
  assert.equal(written[0].value.afterSwitch, undefined);
  assert.equal((await workspace()).written, 0);
  await workspace({ dry: true });
  assert.deepEqual(await moveRows(store), written);
});

const OWN = "dsk-00000000000000e1";
const automatic = { from_disk: undefined, part: undefined };

async function splitAgent(t) {
  const env = await folders(t);
  const { old, store, runOn, source, run } = env;
  const revision = (await store.agents.get(old)).currentRevision;
  await store.settings.put(launchDiskKey(SOURCE), { workspace: W1 });
  await store.settings.put(agentDiskKey(old), { diskId: OWN, region: REGION });
  const pinned = await runOn(undefined, old, revision, W1);
  await store.settings.put(runDiskKey(pinned), { diskId: OWN, region: REGION });
  const own = join(source(OWN).root, agentFolderKey(old));
  return { ...env, revision, own, pinned, request: { ...automatic, runs: [run, pinned] } };
}

test("the import command keeps its exact text", () => {
  assert.equal(createHash("sha256").update(importCommand({})).digest("hex"), "9f81b5fa16680cf30b2d76dad0a9255de9f364faddac20fec0729cb255135fe3");
});

async function preview(t) {
  const env = await setup(t);
  const old = await env.agentWithRunOn(SOURCE, W1);
  const [run] = await env.runsOf(old);
  const disk = env.source(), base = agentFolderKey(old) + "/";
  const put = (path, content = "") => disk.putObject(base + path, Buffer.from(content));
  const send = (args = {}) => env.importInto(W1, { dry: true, from_disk: SOURCE, from_agent_id: old,
    external: { source: "crm", kind: "agent", id: "preview" }, ...args });
  return { ...env, old, run, disk, base, put, send };
}

test("a preview without a workspace disk lists home, workspace and the selected run without making anything", async (t) => {
  const { store, disks, disk, run, put, send } = await preview(t);
  for (const path of ["home/a", "workspace/dir/b", `runs/${run}/work/out`, `runs/${run}x/work/other`]) await put(path, "abc");
  const settings = await store.settings.all(), before = snapshot(disk);
  const reply = await send(automatic);
  assert.equal(reply.status, 200, reply.text);
  const page = reply.body;
  assert.deepEqual(page.why, ["no_workspace_disk"]);
  assert.deepEqual([page.compared, page.same, page.written, page.different], [false, false, 0, []]);
  assert.deepEqual([page.disk_id, page.agent_id], [null, null]);
  assert.deepEqual(page.counts.file, { count: 3, bytes: 9 });
  assert.deepEqual(page.counts.folder, { count: 4, bytes: 0 });
  assert.deepEqual(page.sources[0].parts.map(p => p.run_id ?? p.part), ["home", "workspace", run]);
  assert.equal(page.left_out.unlisted, 1);
  assert.equal(page.left_out.no_link_record, 3);
  assert.deepEqual(await store.settings.all(), settings);
  assert.equal(await store.agents.byExternal("crm:agent:preview"), undefined);
  assert.deepEqual([...disks.keys()], [SOURCE]);
  assert.deepEqual(snapshot(disk), before);
  assert.deepEqual(disk.requests, []);
});

const otherRegion = "aws-us-west-2";
test("a preview across regions uses the source account and endpoint without exec", async (t) => {
  withEnv(t, { ARCHIL_API_KEY_AWS_US_WEST_2: KEY + "-other" });
  const { send, reserve, put, src, to, made, source } = await folders(t, "existing");
  await reserve();
  put(src, "home/a", "abc");
  const reply = await send({ dry: true, from_region: otherRegion });
  assert.equal(reply.status, 200, reply.text);
  assert.deepEqual(reply.body.why, ["other_region"]);
  assert.deepEqual([reply.body.compared, reply.body.disk_id, reply.body.agent_id], [false, to.id, "existing"]);
  const opened = made.at(-1);
  assert.equal(opened.region, otherRegion);
  assert.equal(opened.singleStreamAttempt, true);
  assert.equal(opened.s3BaseUrl, regionS3Url(otherRegion));
  assert.ok(opened.key() === KEY + "-other");
  assert.deepEqual([...to.requests, ...source().requests], []);
});

for (const reachable of [true, false]) {
  test(`a preview of two disks in different regions counts ${reachable ? "both disks" : "a disk with no regional key as unreachable"}`, async (t) => {
    withEnv(t, reachable ? { ARCHIL_API_KEY_AWS_US_WEST_2: KEY + "-other" } : {}, ["ARCHIL_API_KEY_AWS_US_WEST_2"]);
    const { send, request, put, src, own, run, pinned, store, made, to } = await splitAgent(t);
    await store.settings.put(runDiskKey(pinned), { diskId: OWN, region: otherRegion });
    put(src, `runs/${run}/work/a`, "one");
    put(own, `runs/${pinned}/work/b`, "two");
    made.length = 0;
    const reply = await send({ ...request, runs: [pinned, run], dry: true });
    assert.equal(reply.status, 200, reply.text);
    assert.deepEqual(made.map(d => d.region), reachable ? [otherRegion, REGION] : [REGION]);
    assert.equal(reply.body.counts.file.count, reachable ? 2 : 1);
    assert.equal(reply.body.left_out.not_reachable, reachable ? undefined : 1);
    assert.ok(!reply.body.source_absent);
    assert.deepEqual(to.requests, []);
  });
}

for (const status of [401, 403, 404, 200]) {
  test(`a preview counts ${status === 200 ? "an absent folder" : "an unreachable disk on " + status}`, async (t) => {
    const { disk, send } = await preview(t);
    if (status !== 200) disk.listPage = async () => {
      if (status === 404) throw new ArchilDiskMissing(SOURCE, REGION, "gone");
      throw Object.assign(new Error("private provider details"), { status });
    };
    const reply = await send(automatic);
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.body.left_out.not_reachable, status === 200 ? undefined : 1);
    assert.equal(reply.body.source_absent, status === 200 ? true : undefined);
    assert.ok(!reply.text.includes("private provider details"));
  });
}

test("a preview counts recorded links and empty files and probes each other zero-byte object once", async (t) => {
  const { send, put, disk, base } = await preview(t);
  await put("home.sync.json", JSON.stringify({ links: { recorded: "file", virtual: "é" }, modes: { file: 0o755 } }));
  await put("home/file", "data");
  for (const name of ["recorded", "empty", "short", "link", "bad", "changed"]) await put("home/" + name);
  for (let i = 0; i < 35; i++) await put("home/zero-" + i);
  // A link answers 501, an empty file 416 or an empty 200, a failed read 500 and a changed file one byte.
  const seen = [];
  let pending = 0, peak = 0;
  disk.getRangeStream = async function* (key, range) {
    seen.push([key.slice(base.length), range]);
    peak = Math.max(peak, ++pending);
    await new Promise(resolve => setImmediate(resolve));
    pending--;
    const status = { link: 501, empty: 416, bad: 500 }[key.split("/").at(-1)];
    if (status) throw Object.assign(new Error("read failed"), { status });
    if (key.endsWith("/changed")) yield Buffer.from("x");
  };
  const reply = await send();
  assert.equal(reply.status, 200, reply.text);
  assert.deepEqual(reply.body.counts.link, { count: 2, bytes: 6 });
  assert.deepEqual(reply.body.counts.file, { count: 38, bytes: 4 });
  assert.equal(reply.body.programs, 1);
  assert.deepEqual(reply.body.left_out, { link_unrecorded: 1, unreadable: 2 });
  assert.ok(peak > 0 && peak <= 32);
  assert.equal(seen.length, 40);
  assert.equal(new Set(seen.map(([path]) => path)).size, 40);
  assert.ok(seen.every(([path, range]) => path !== "home/recorded" && path !== "home/file" && range === "bytes=0-0"));
});

for (const folder of [false, true]) {
  test(`a preview counts a listed ${folder ? "folder" : "file"} in place of a stale recorded link`, async (t) => {
    const { send, put } = await preview(t);
    await put("home.sync.json", JSON.stringify({ links: { name: "old" } }));
    await put(folder ? "home/name/child" : "home/name", "hello");
    const reply = await send();
    assert.equal(reply.status, 200, reply.text);
    assert.deepEqual(reply.body.counts.file, { count: 1, bytes: 5 });
    assert.equal(reply.body.counts.folder.count, folder ? 2 : 1);
    assert.deepEqual(reply.body.counts.link, { count: 0, bytes: 0 });
  });
}

for (const empty of [false, true]) {
  test(`a preview counts one missing link record for a folder with ${empty ? "empty" : "no"} sync metadata`, async (t) => {
    const { send, put } = await preview(t);
    await put("home/a", "a");
    await put("home/b", "b");
    if (empty) await put("home.sync.json");
    const reply = await send();
    assert.equal(reply.status, 200, reply.text);
    assert.deepEqual(reply.body.left_out, { no_link_record: 1 });
    assert.equal(reply.body.counts.file.count, 2);
  });
}

function failHomeRecord(t, disk, base) {
  const read = disk.getRange.bind(disk);
  return t.mock.method(disk, "getRange", async (key, ...args) => {
    if (key === base + "home.sync.json") throw Object.assign(new Error("read failed"), { status: 500 });
    return read(key, ...args);
  });
}

for (const failure of ["invalid JSON", "HTTP 500"]) {
  for (const files of [true, false]) {
    test(`a preview counts one unreadable sync record on ${failure} ${files ? "with" : "without"} plain files`, async (t) => {
      const { disk, base, send, put } = await preview(t);
      await put("home/");
      if (files) {
        await put("home/a", "a");
        await put("home/b", "b");
      }
      await put("home.sync.json", failure === "invalid JSON" ? "{" : "{}");
      if (failure === "HTTP 500") failHomeRecord(t, disk, base);
      const reply = await send();
      assert.equal(reply.status, 200, reply.text);
      assert.deepEqual(reply.body.left_out, { unreadable: 1 });
      assert.equal(reply.body.counts.folder.count, 1);
      assert.equal(reply.body.counts.file.count, files ? 2 : 0);
    });
  }
}

for (const both of [false, true]) {
  test(`a preview counts an unreadable sync record on ${both ? "both pages" : "the second page alone"} before a metadata-only link`, async (t) => {
    const { disk, base, send, put } = await preview(t);
    fillEmpty(disk, base + "home/file-", 201);
    await put("home.sync.json", JSON.stringify({ links: { virtual: "target" } }));
    let failure = both ? failHomeRecord(t, disk, base) : undefined;
    const first = await send();
    assert.equal(first.body.done, false, first.text);
    assert.equal(first.body.next, "home/file-199");
    assert.equal(first.body.counts.file.count, 200);
    assert.equal(first.body.counts.link.count, 0);
    assert.deepEqual(first.body.left_out, both ? { unreadable: 1 } : {});
    failure ??= failHomeRecord(t, disk, base);
    const last = await send({ cursor: first.body.next });
    assert.equal(last.body.done, true, last.text);
    assert.equal(last.body.counts.file.count, 1);
    assert.equal(last.body.counts.link.count, 0);
    assert.deepEqual(last.body.left_out, { unreadable: 1 });
    failure.mock.restore();
    const retry = await send({ cursor: first.body.next });
    assert.equal(retry.body.done, true, retry.text);
    assert.deepEqual(retry.body.left_out, {});
    assert.deepEqual(retry.body.counts.link, { count: 1, bytes: 6 });
  });
}

test("a preview leaves out sign-in files before reading any of them", async (t) => {
  const { send, put, disk, base } = await preview(t);
  const names = [".codex/auth.json", ".claude/.credentials.json", ".claude.json", ".config/cursor/auth.json", ".model-logins/a"];
  for (const name of names) await put("home/" + name);
  await put("home.sync.json", JSON.stringify({ links: { ".claude.json": "x" } }));
  const reply = await send();
  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.body.counts.file.count + reply.body.counts.link.count, 0);
  assert.deepEqual(reply.body.left_out, { sign_in: 4, ".model-logins": 1 });
  assert.ok(!disk.calls.some(c => c.op.startsWith("get") && c.key.startsWith(base + "home/")));
});

test("two preview pages count every selected entry and omission once across parts", async (t) => {
  const { send, disk, base, run, store } = await preview(t);
  disk.pageSize = 37;
  for (let i = 0; i < 230; i++) disk.files.set(base + "home/file-" + i, Buffer.alloc(i < 207 ? 0 : 10));
  disk.files.set(base + "workspace/file", Buffer.from("ab"));
  disk.files.set(base + `runs/${run}/work/out`, Buffer.from("abc"));
  const before = await store.settings.all();
  const first = await send(automatic);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.body.done, false);
  assert.match(first.body.next, /^home\//);
  const last = await send({ ...automatic, cursor: first.body.next });
  assert.equal(last.body.done, true, last.text);
  assert.equal(last.body.next, null);
  const sum = get => get(first.body) + get(last.body);
  assert.equal(sum(p => p.counts.file.count), 232);
  assert.equal(sum(p => p.counts.file.bytes), 235);
  assert.equal(sum(p => p.counts.folder.count), 3);
  assert.equal(sum(p => p.left_out.no_link_record ?? 0), 3);
  assert.deepEqual(await store.settings.all(), before);
  assert.equal((await send({ ...automatic, cursor: "runs/other/work" })).status, 400);
});

function fillEmpty(disk, prefix, n) {
  disk.pageSize = 2000;
  for (let i = 0; i < n; i++) disk.files.set(prefix + String(i).padStart(3, "0"), Buffer.alloc(0));
}

test("a preview limits only zero-byte reads to 200 per page across parts", async (t) => {
  const { disk, base, send } = await preview(t);
  for (let i = 0; i < 1000; i++) disk.files.set(base + "home/file-" + i, Buffer.from("x"));
  fillEmpty(disk, base + "home/empty-", 10);
  const single = await send();
  assert.equal(single.body.done, true, single.text);
  assert.deepEqual(single.body.counts.file, { count: 1010, bytes: 1000 });
  disk.files.clear();
  fillEmpty(disk, base + "home/file-", 150);
  fillEmpty(disk, base + "workspace/file-", 300);
  let cursor;
  for (const [count, next] of [[200, "workspace/file-049"], [200, "workspace/file-249"], [50, null]]) {
    const reply = await send({ ...automatic, cursor });
    assert.equal(reply.status, 200, reply.text);
    assert.deepEqual(reply.body.counts.file, { count, bytes: 0 });
    assert.equal(reply.body.next, next);
    assert.equal(reply.body.done, next === null);
    cursor = next;
  }
});

test("a preview finishes the current group of reads and resumes after its last path when time runs out", async (t) => {
  const { disk, base, send } = await preview(t);
  for (const part of ["home", "workspace"]) fillEmpty(disk, base + part + "/file-", 32);
  const now = Date.now, seen = [];
  let elapsed = 0;
  t.mock.method(Date, "now", () => now() + elapsed);
  disk.getRangeStream = async function* (key) {
    seen.push(key);
    if (seen.length === 32) elapsed = 111_000;
    await new Promise(resolve => setImmediate(resolve));
  };
  const first = await send(automatic);
  elapsed = 0;
  assert.equal(first.body.done, false, first.text);
  assert.equal(first.body.next, "home/file-031");
  assert.equal(first.body.counts.file.count, 32);
  assert.equal(seen.length, 32);
  const last = await send({ ...automatic, cursor: first.body.next });
  assert.equal(last.body.done, true, last.text);
  assert.equal(last.body.counts.file.count, 32);
  assert.equal(first.body.counts.folder.count + last.body.counts.folder.count, 2);
  assert.equal(seen.length, 64);
  assert.deepEqual(new Set(seen), new Set(disk.files.keys()));
});

function retryablePreview(reply) {
  assert.deepEqual([reply.status, reply.body.error?.code, reply.body.error?.retryable], [424, "upstream_failed", true], reply.text);
}

test("a preview retries a page when time runs out before the first new path", async (t) => {
  const { disk, base, send } = await preview(t);
  fillEmpty(disk, base + "home/file-", 201);
  const first = await send(automatic);
  assert.equal(first.body.done, false, first.text);
  const now = Date.now, list = disk.listPage.bind(disk);
  let elapsed = 0;
  t.mock.method(Date, "now", () => now() + elapsed);
  disk.listPage = async (...args) => {
    elapsed = 111_000;
    return list(...args);
  };
  retryablePreview(await send({ ...automatic, cursor: first.body.next }));
});

async function splitPreview(t) {
  withEnv(t, { ARCHIL_API_KEY_AWS_US_WEST_2: KEY + "-other" });
  const env = await splitAgent(t);
  const { source, old, pinned, store } = env;
  await store.settings.put(runDiskKey(pinned), { diskId: OWN, region: otherRegion });
  fillEmpty(source(), agentFolderKey(old) + "/home/f", 220);
  return env;
}

for (const [failure, outcome] of [
  ["later", "counts a later disk that becomes unreachable after the first page"],
  ["run", "retries a resumed disk that becomes unreachable at a run"],
  ["cursor", "retries when the disk holding the cursor becomes unreachable"],
]) {
  test("a preview " + outcome, async (t) => {
    const { send, request, source, put, src, own, run } = await splitPreview(t);
    put(src, `runs/${run}/work/file`, "a");
    put(own, "workspace/file", "b");
    const first = await send({ ...request, dry: true });
    assert.equal(first.body.done, false, first.text);
    assert.match(first.body.next, /^home\//);
    const disk = failure === "later" ? source(OWN) : source();
    const list = disk.listPage.bind(disk);
    disk.listPage = async (prefix, options) => {
      if (failure === "run" && !prefix.endsWith(`/runs/${run}/`)) return list(prefix, options);
      throw Object.assign(new Error("unreachable"), { status: 403 });
    };
    const last = await send({ ...request, dry: true, cursor: first.body.next });
    if (failure !== "later") return retryablePreview(last);
    assert.equal(last.body.done, true, last.text);
    assert.equal(last.body.left_out.not_reachable, 1);
    assert.equal(last.body.counts.file.count, 21);
    assert.deepEqual(last.body.sources.map(s => s.disk_id), [SOURCE]);
  });
}

async function threeDiskPreview(t, lastFiles = 1) {
  const { store, old, runOn, source, run, base, disk, send } = await preview(t);
  const revision = (await store.agents.get(old)).currentRevision;
  const third = "dsk-00000000000000e2";
  const secondRun = await runOn(OWN, old, revision, W1);
  const thirdRun = await runOn(third, old, revision, W1);
  const middle = source(OWN), last = source(third);
  const part = `runs/${secondRun}/work`;
  fillEmpty(disk, base + "home/f", 220);
  middle.files.set(base + part + "/file", Buffer.from("middle"));
  fillEmpty(last, base + `runs/${thirdRun}/work/f`, lastFiles);
  const page = cursor => send({ ...automatic, runs: [run, secondRun, thirdRun], cursor });
  return { page, disk, middle, last, base, part, record: base + `runs/${secondRun}/sync.json` };
}

function denyRead(t, disk, method, key) {
  const read = disk[method].bind(disk);
  return t.mock.method(disk, method, async (path, ...args) => {
    if (path === key) throw Object.assign(new Error("unreachable"), { status: 403 });
    return read(path, ...args);
  });
}

test("a preview skips an unreachable run list after finding the cursor on an earlier disk", async (t) => {
  const { page, middle, base } = await threeDiskPreview(t);
  const first = await page();
  assert.equal(first.body.next, "home/f199");
  denyRead(t, middle, "listPage", base + "runs/");
  const last = await page(first.body.next);
  assert.equal(last.status, 200, last.text);
  assert.equal(last.body.done, true);
  assert.equal(last.body.left_out.not_reachable, 1);
  assert.deepEqual(last.body.counts.file, { count: 21, bytes: 0 });
});

test("a preview skips an unreachable disk at the start cursor for its first path", async (t) => {
  const { page, middle, part, record } = await threeDiskPreview(t);
  denyRead(t, middle, "getRange", record);
  const reply = await page("start:" + part);
  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.body.done, true);
  assert.equal(reply.body.left_out.not_reachable, 1);
  assert.deepEqual(reply.body.counts.file, { count: 1, bytes: 0 });
});

test("a preview retries an unreachable cursor disk and skips a later failure after recovery", async (t) => {
  const { page, disk, middle, base, record } = await threeDiskPreview(t);
  const first = await page();
  assert.equal(first.body.next, "home/f199");
  const missing = denyRead(t, disk, "listPage", base);
  retryablePreview(await page(first.body.next));
  missing.mock.restore();
  const inside = denyRead(t, disk, "getRange", base + "home.sync.json");
  retryablePreview(await page(first.body.next));
  inside.mock.restore();
  denyRead(t, middle, "getRange", record);
  const retry = await page(first.body.next);
  assert.equal(retry.status, 200, retry.text);
  assert.equal(retry.body.left_out.not_reachable, 1);
  assert.deepEqual(retry.body.counts.file, { count: 21, bytes: 0 });
});

test("a preview counts an unreachable middle disk once across three pages and reads each other file once", async (t) => {
  const { page, disk, middle, last, base, record } = await threeDiskPreview(t, 210);
  middle.files.set(base + "workspace/file", Buffer.from("discard"));
  const pages = [await page()];
  assert.equal(pages[0].body.next, "home/f199");
  denyRead(t, middle, "getRange", record);
  for (let i = 0; i < 2; i++) {
    const reply = await page(pages[i].body.next);
    assert.equal(reply.status, 200, reply.text);
    pages.push(reply);
  }
  assert.deepEqual(pages.map(p => p.body.done), [false, false, true]);
  assert.deepEqual(pages.map(p => p.body.left_out.not_reachable ?? 0), [0, 1, 0]);
  assert.deepEqual(pages.map(p => p.body.counts.file.count), [200, 200, 30]);
  assert.equal(pages.reduce((sum, p) => sum + p.body.counts.file.bytes, 0), 0);
  assert.equal(pages.reduce((sum, p) => sum + p.body.counts.folder.count, 0), 2);
  for (const readable of [disk, last]) {
    const reads = readable.calls.filter(c => c.op === "getRangeStream").map(c => c.key);
    assert.deepEqual(reads.sort(), [...readable.files.keys()].sort());
  }
});

test("a preview spanning two disks counts the second disk's omissions once", async (t) => {
  const { send, request, put, own } = await splitPreview(t);
  put(own, "notes", "omitted");
  put(own, "workspace/file", "one");
  const first = await send({ ...request, dry: true });
  assert.equal(first.body.done, false, first.text);
  const last = await send({ ...request, dry: true, cursor: first.body.next });
  assert.equal(last.body.done, true, last.text);
  assert.equal(first.body.counts.file.count + last.body.counts.file.count, 221);
  assert.equal((first.body.left_out.notes ?? 0) + (last.body.left_out.notes ?? 0), 1);
});

test("a packed run is left out of the preview and both disk imports", async (t) => {
  await serverStoreOnTarget();
  const { send, store, run, put, diskOf, disks } = await preview(t);
  const part = { part: "run", run_id: run };
  await put(`runs/${run}/work/old`, "stale");
  await store.settings.put("run_pack:" + run, { disk: SOURCE });
  const seen = await send(part);
  assert.equal(seen.status, 200, seen.text);
  assert.equal(seen.body.left_out.unexportable, 1);
  assert.equal(seen.body.counts.file.count, 0);
  const target = disks.get(await diskOf(W1));
  for (const from_disk of [SOURCE, undefined]) {
    const reply = await send({ ...part, from_disk, dry: false });
    assert.equal(reply.status, 200, reply.text);
    const page = from_disk ? reply.body : reply.body.sources[0].parts[0];
    assert.deepEqual(page.run_reason, { kind: "for_now", reason: "unreadable" });
    assert.equal(reply.body.left_out.unexportable, 1);
    assert.equal(reply.body.written, 0);
    assert.equal(existsSync(join(target.root, agentFolderKey(reply.body.agent_id), "runs", run)), false);
  }
});

test("a preview refuses foreign agents, runs and disks and leaves unavailable runs unread", async (t) => {
  const { send, store, run, made, agentWithRunOn, runsOf } = await preview(t);
  const other = await agentWithRunOn(OWN, W2);
  const [foreign] = await runsOf(other);
  made.length = 0;
  for (const [args, why] of [[{ from_agent_id: other, from_disk: OWN }, "foreign_agent"], [{ runs: [foreign] }, "foreign_run"], [{}, "foreign_disk"]]) {
    if (why === "foreign_disk") await store.settings.put(launchDiskKey(SOURCE), { workspace: W2 });
    assert.equal((await send(args)).status, 403);
    assert.equal((await send({ ...args, ...automatic })).body.left_out[why], 1);
  }
  await store.settings.remove(launchDiskKey(SOURCE));
  await store.settings.put("run_holds_place:" + run, true);
  const held = await send({ part: "run", run_id: run });
  assert.deepEqual(held.body.run_reason, { kind: "for_good", reason: "holds_place" });
  assert.deepEqual(made, []);
});

for (const flag of ["pending", "removing"]) {
  test(`a preview refuses a workspace disk marked ${flag}`, async (t) => {
    const { store, send } = await preview(t);
    await store.settings.put(workspaceDiskKey(W1), { diskId: OWN, [flag]: true });
    const reply = await send();
    assert.equal(reply.status, flag === "pending" ? 404 : 412);
    assert.match(reply.body.error.message, flag === "pending" ? /no disk yet/ : /being deleted/);
  });
}

test("a write or close still needs a ready workspace disk in the same region", async (t) => {
  const { send, diskOf } = await preview(t);
  for (const close of [true, false]) assert.equal((await send({ dry: false, close })).status, 404);
  await diskOf(W1);
  for (const close of [true, false]) {
    const reply = await send({ dry: false, close, from_region: otherRegion });
    assert.equal(reply.status, 412);
    assert.equal(reply.body.error.message, "Import requires disks in the same region.");
  }
});

test("a same-region preview still requires import exec", async (t) => {
  const { send, to } = await folders(t);
  to.importExec = undefined;
  assert.equal((await send({ dry: true })).status, 412);
});

test("automatic import groups a person's launch disk and the agent pin and copies each unique root", async (t) => {
  const { send, put, src, own, to, run, pinned, store, request } = await splitAgent(t);
  await store.settings.put(runDiskKey(run), { diskId: OWN, region: "aws-us-west-2" });
  const a = `runs/${run}/work/out`, b = `runs/${pinned}/work/out`;
  put(src, a, "first");
  put(own, b, "second");
  put(src, b, "wrong");
  put(own, a, "wrong");
  put(src, "home/file", "home");
  put(own, "workspace/file", "workspace");
  const preview = await send({ ...request, dry: true });
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.body.written, 0);
  assert.equal(await store.settings.get(importAgentKey("crm:agent:move")), undefined);
  const reply = await send(request);
  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.body.same, true);
  assert.equal(reply.body.written, 4);
  assert.deepEqual(reply.body.sources.map(s => [s.disk_id, s.parts.map(p => p.run_id ?? p.part)]),
    [[SOURCE, ["home", run]], [OWN, ["workspace", pinned]]]);
  const dest = join(to.root, agentFolderKey(reply.body.agent_id));
  for (const [path, text] of [[a, "first"], [b, "second"], ["home/file", "home"], ["workspace/file", "workspace"]]) {
    assert.equal(readFileSync(join(dest, path), "utf8"), text);
  }
  assert.equal((await store.settings.all({ prefix: "archil.import-move." })).length, 2);
  assert.equal((await send({ ...request, close: true })).body.closed, true);
  assert.equal((await store.settings.all({ prefix: "archil.import-move." })).length, 0);
});

for (const part of ["home", "workspace"]) {
  test(`automatic import refuses two ${part} roots before reserving or copying any part`, async (t) => {
    const { send, put, src, own, run, store, to, request } = await splitAgent(t);
    put(src, part + "/file", "one");
    put(own, part + "/file", "two");
    put(src, `runs/${run}/work/out`, "run");
    for (const dry of [true, false]) {
      const reply = await send({ ...request, runs: [run], dry });
      assert.equal(reply.status, 200, reply.text);
      assert.equal(reply.body.left_out["ambiguous_" + part], 1);
      assert.equal(reply.body.same, false);
      assert.equal(reply.body.written, 0);
      assert.equal(existsSync(join(to.root, agentFolderKey(reply.body.agent_id))), false);
    }
    assert.equal(await store.settings.get(importAgentKey("crm:agent:move")), undefined);
    assert.equal(readFileSync(join(src, part, "file"), "utf8"), "one");
    assert.equal(readFileSync(join(own, part, "file"), "utf8"), "two");
  });
}

test("automatic import counts foreign disks and runs before any disk read", async (t) => {
  const { send, to, run, store, agentWithRunOn, runsOf } = await folders(t);
  const other = await agentWithRunOn(OWN, W2);
  const [stranger] = await runsOf(other);
  await store.settings.put(launchDiskKey(SOURCE), { workspace: W2 });
  for (const [id, reason] of [[run, "foreign_disk"], [stranger, "foreign_run"]]) {
    const reply = await send({ ...automatic, runs: [id] });
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.body.left_out[reason], 1);
    assert.equal(reply.body.same, false);
    assert.deepEqual(reply.body.sources, []);
    assert.deepEqual(to.requests, []);
    assert.equal(await store.settings.get(importAgentKey("crm:agent:move")), undefined);
  }
});

test("automatic import uses the agent fallback only for a run found there", async (t) => {
  const { send, put, own, runOn, old, revision, to } = await splitAgent(t);
  const found = await runOn(undefined, old, revision, W1);
  const absent = await runOn(undefined, old, revision, W1);
  const path = `runs/${found}/work/file`;
  put(own, path, "found");
  put(own, `runs/${absent}/recordings/file`, "ignored");
  const reply = await send({ ...automatic, part: "run", runs: [found, absent] });
  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.body.left_out.fallback_missing, 1);
  assert.equal(reply.body.same, false);
  assert.equal(reply.body.written, 1);
  assert.equal(readFileSync(join(to.root, agentFolderKey(reply.body.agent_id), path), "utf8"), "found");
  assert.equal(reply.body.sources[0].parts.find(p => p.run_id === absent).same, false);
});

test("automatic import counts a run without any disk without opening a mount", async (t) => {
  const { send, old, store, runOn, to } = await folders(t);
  const run = await runOn(undefined, old, (await store.agents.get(old)).currentRevision, W1);
  const reply = await send({ ...automatic, runs: [run], part: "run" });
  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.body.left_out.no_disk, 1);
  assert.equal(reply.body.same, false);
  assert.deepEqual(to.requests, []);
});

test("automatic import keeps the pin's region and refuses a cross-region move before reading", async (t) => {
  const { send, pinned, store, request, to } = await splitAgent(t);
  await store.settings.put(runDiskKey(pinned), { diskId: OWN, region: "aws-us-west-2" });
  const reply = await send(request);
  assert.equal(reply.status, 412, reply.text);
  assert.match(reply.body.error.message, /same region/);
  assert.deepEqual(to.requests, []);
});

for (const part of ["home", "workspace"]) {
  test(`automatic import of ${part} from a disk whose agent folder has none is complete with no part`, async (t) => {
    const { send, put, src, run, store } = await folders(t);
    put(src, `runs/${run}/work/out`, "run");
    for (const dry of [true, false]) {
      const reply = await send({ ...automatic, runs: [run], part, dry });
      assert.equal(reply.status, 200, reply.text);
      assert.equal(reply.body.done, true);
      assert.equal(reply.body.next, null);
      assert.equal(reply.body.same, true);
      assert.equal(reply.body.written, 0);
      assert.deepEqual(reply.body.left_out, {});
      assert.deepEqual(reply.body.sources, [{ disk_id: SOURCE, parts: [] }]);
      for (const key of ["source_absent", "run_reason"]) assert.equal(Object.hasOwn(reply.body, key), false, key);
    }
    assert.equal(await store.settings.get(importAgentKey("crm:agent:move")), undefined);
  });
}

test("automatic import of a named run whose folder is absent beside its agent's is complete and counts nothing", async (t) => {
  const { send, put, src, run } = await folders(t);
  put(src, "home/file", "home");
  for (const dry of [true, false]) {
    const reply = await send({ ...automatic, runs: [run], part: "run", run_id: run, dry });
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.body.done, true);
    assert.equal(reply.body.next, null);
    assert.equal(reply.body.same, true);
    assert.equal(reply.body.written, 0);
    for (const kind of ["file", "link", "folder"]) assert.deepEqual(reply.body.counts[kind], { count: 0, bytes: 0 });
    assert.deepEqual(reply.body.sources.map(source => [source.disk_id, source.parts.map(one => one.run_id)]), [[SOURCE, [run]]]);
    assert.equal(reply.body.sources[0].parts[0].same, true);
  }
});

test("automatic import resumes in a run and continues to the next disk", async (t) => {
  const { to, send, put, src, own, run, pinned, request } = await splitAgent(t);
  for (let i = 0; i < 210; i++) mkdirSync(join(src, `runs/${run}/work/dir-${i}`), { recursive: true });
  put(own, `runs/${pinned}/work/later`, "second");
  to.beforeRun = expireAt("dir-9");
  const first = await send({ ...request, part: "run" });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.body.done, false);
  assert.ok(first.body.next.startsWith(`runs/${run}/work/`));
  const last = await send({ ...request, part: "run", cursor: first.body.next });
  assert.equal(last.body.done, true, last.text);
  assert.equal(last.body.same, true);
  assert.equal(first.body.counts.folder.count + last.body.counts.folder.count, 212);
  assert.equal(last.body.written, 1);
});

test("automatic import copies a workspace-owned source into a separate agent folder", async (t) => {
  const { old, store, to, runOn, put, send } = await folders(t);
  const run = await runOn(to.id, old, (await store.agents.get(old)).currentRevision, W1);
  const path = `runs/${run}/work/file`;
  const original = join(to.root, agentFolderKey(old));
  put(original, path, "workspace");
  const reply = await send({ ...automatic, part: "run", runs: [run] });
  assert.equal(reply.body.same, true, reply.text);
  assert.equal(reply.body.sources.find(source => source.disk_id === to.id).parts[0].run_id, run);
  assert.equal(readFileSync(join(original, path), "utf8"), "workspace");
  assert.equal(readFileSync(join(to.root, agentFolderKey(reply.body.agent_id), path), "utf8"), "workspace");
});

test("automatic import counts an empty fallback work folder without binding a destination", async (t) => {
  const { send, own, runOn, old, revision, store } = await splitAgent(t);
  const id = await runOn(undefined, old, revision, W1);
  mkdirSync(join(own, `runs/${id}/work`), { recursive: true });
  const reply = await send({ ...automatic, part: "run", runs: [id] });
  assert.equal(reply.body.left_out.fallback_missing, 1, reply.text);
  assert.equal(reply.body.same, false);
  assert.equal(await store.settings.get(importAgentKey("crm:agent:move")), undefined);
});

const copiesOf = async (store, run) => (await store.settings.all({ prefix: `run_folder_copy:${run}:` })).map(({ value }) => value);

/** One agent with two runs, `run` and `neighbour`, each run's folder copied to the workspace's disk. */
async function copied(t) {
  const env = await folders(t);
  const { old, store, runOn, reserve, put, src, dest, send, run } = env;
  await reserve();
  const neighbour = await runOn(SOURCE, old, (await store.agents.get(old)).currentRevision, W1);
  const copy = async (id, options = {}) => send({ part: "run", run_id: id, runs: [run, neighbour], ...options });
  for (const id of [run, neighbour]) {
    put(src, `runs/${id}/work/a/out.txt`, id);
    symlinkSync("a/out.txt", join(src, `runs/${id}/work/link`));
    const reply = await copy(id);
    assert.equal(reply.status, 200, reply.text);
    assert.equal(readFileSync(join(dest, `runs/${id}/work/a/out.txt`), "utf8"), id);
  }
  const remove = (path, said = "?copies=delete") => env.call("DELETE", path + said, { token: OPERATOR });
  const again = (reply) => {
    assert.deepEqual([reply.status, reply.body?.error?.code, reply.body?.error?.retryable], [503, "unavailable", true], reply.text);
    assert.match(reply.body.error.message, /send the DELETE again/);
  };
  const noFolder = (id, ...roots) => { for (const root of [src, dest, ...roots]) assert.equal(existsSync(join(root, "runs", id)), false, root); };
  return { ...env, neighbour, copy, remove, again, noFolder };
}

test("a deleted run leaves no copy, and its neighbour's stay", async (t) => {
  const { run, neighbour, store, src, dest, put, remove, noFolder, copy } = await copied(t);
  put(dest, `runs/${run}/work/later.txt`, "made on the copy");
  const [row] = await copiesOf(store, run);
  assert.equal(row.until, 0, "no page is under way");
  const reply = await remove(`/v2/runs/${run}`);
  assert.equal(reply.status, 204, reply.text);
  noFolder(run);
  for (const root of [src, dest]) assert.equal(readFileSync(join(root, `runs/${neighbour}/work/a/out.txt`), "utf8"), neighbour);
  assert.deepEqual(await copiesOf(store, run), []);
  assert.equal((await copiesOf(store, neighbour)).length, 1);
  // The same move goes on, and takes the run no more.
  const later = await copy(run);
  assert.deepEqual(later.body.run_reason, { kind: "for_good", reason: "removed" }, later.text);
  noFolder(run);
  assert.deepEqual(await copiesOf(store, run), []);
});

const refusedFor = (reply, id) => assert.deepEqual([reply.status, reply.body?.error?.code, reply.body?.error?.details], [409, "run_has_copies", { runs: [id] }], reply.text);

for (const whole of [false, true]) {
  test(`${whole ? "an agent" : "a run"} with a copy is deleted once the DELETE says that the copies go too`, async (t) => {
    const { old, run, neighbour, store, src, dest, call, remove, noFolder } = await copied(t);
    const path = whole ? `/v2/agents/${old}` : `/v2/runs/${run}`;
    if (whole) assert.equal((await call("POST", `/v2/agents/${old}/archive`, { token: OPERATOR })).status, 200);
    const reply = await remove(path, "");
    refusedFor(reply, reply.body?.error?.details?.runs?.[0] === neighbour && whole ? neighbour : run);
    assert.equal((await remove(path, "?copies=keep")).status, 400);
    for (const id of [run, neighbour]) {
      for (const root of [src, dest]) assert.equal(readFileSync(join(root, `runs/${id}/work/a/out.txt`), "utf8"), id);
      assert.equal((await store.runs.get(id)).purgedAt, null);
      assert.equal((await copiesOf(store, id)).length, 1);
      assert.equal(await store.settings.get(`run_folder_going:${id}`), undefined);
    }
    assert.equal((await store.agents.get(old)).purgedAt, null);
    const done = await remove(path);
    assert.equal(done.status, 204, done.text);
    noFolder(run);
    assert.equal((await remove(path, "")).status, 204, "deleted before");
  });
}

test("a run with no copy is deleted with no word of copies", async (t) => {
  const { run, src, put, call } = await folders(t);
  put(src, `runs/${run}/work/a`, "x");
  assert.equal((await call("DELETE", `/v2/runs/${run}`, { token: OPERATOR })).status, 204);
  assert.equal(existsSync(join(src, "runs", run)), false);
});

for (const written of [true, false]) test(`a run ${written ? "copied" : "whose copy began"} after its delete looked keeps its folder and its computer`, async (t) => {
  const { run, store, src, put, call } = await folders(t, undefined, { deleteAt: async (step, id) => {
    if (step !== "run_made_from_gone") return;
    const page = await openCopyPage(store.settings, id, { diskId: SOURCE, region: REGION, agentId: "a" }, Date.now());
    if (written) await page.over();
  } });
  put(src, `runs/${run}/work/a`, "x");
  const until = Date.now() + 600_000;
  const kept = { id: `keep_${"c".repeat(26)}`, run, name: "preview", because: "Test the page.", workspace: null, made_at: Date.now(), state: "living", latest: until, paid_to: until, until, computer: "second", provider: "modal" };
  await store.settings.putIfAbsent(`offload_keep:${run}`, kept);
  refusedFor(await call("DELETE", `/v2/runs/${run}`, { token: OPERATOR }), run);
  assert.equal(readFileSync(join(src, `runs/${run}/work/a`), "utf8"), "x");
  assert.deepEqual(await store.settings.get(`offload_keep:${run}`), kept);
  assert.equal((await store.runs.get(run)).purgedAt, null);
  assert.equal(await store.settings.get(`run_folder_going:${run}`), undefined);
});

for (const again of ["move", "another"]) {
  test(`a run's copy with no row is on record once the import runs again as ${again === "move" ? "the same move" : "a new one"}, which writes no file, and the run's delete then removes both copies`, async (t) => {
    const { run, neighbour, store, dest, remove, noFolder, copy } = await copied(t);
    const [{ key, value: before }] = await store.settings.all({ prefix: `run_folder_copy:${run}:` });
    await store.settings.remove(key);
    assert.deepEqual(await copiesOf(store, run), []);
    const file = join(dest, `runs/${run}/work/a/out.txt`);
    const { ino, ctimeMs } = lstatSync(file);
    const reply = await copy(run, { move_id: again });
    assert.equal(reply.status, 200, reply.text);
    assert.deepEqual([reply.body.written, reply.body.done, reply.body.same], [0, true, true], reply.text);
    assert.deepEqual([lstatSync(file).ino, lstatSync(file).ctimeMs], [ino, ctimeMs]);
    assert.deepEqual((await copiesOf(store, run)).map((row) => ({ ...row, page: "" })), [{ ...before, page: "" }]);
    const done = await remove(`/v2/runs/${run}`);
    assert.equal(done.status, 204, done.text);
    noFolder(run);
    assert.deepEqual(await copiesOf(store, run), []);
    assert.equal(existsSync(join(dest, `runs/${neighbour}/work/a/out.txt`)), true);
  });
}

test("a preview and a part that is no run keep no row of a copy", async (t) => {
  const { store, run, put, src, send, reserve } = await folders(t);
  await reserve();
  put(src, "home/a", "x");
  put(src, `runs/${run}/work/a`, "x");
  assert.equal((await send({})).body.written, 1);
  assert.equal((await send({ part: "run", run_id: run, dry: true })).status, 200);
  assert.deepEqual(await store.settings.all({ prefix: "run_folder_copy:" }), []);
});

test("a run's delete is not done while the copy's disk doesn't answer, and is done once that disk is gone", async (t) => {
  const { run, neighbour, store, to, dest, remove, again, noFolder, control, copy } = await copied(t);
  const { listPage } = to;
  to.listPage = async () => { throw new Error("no answer"); };
  again(await remove(`/v2/runs/${run}`));
  assert.equal((await store.runs.get(run)).purgedAt, null);
  assert.equal((await copiesOf(store, run)).length, 1);
  assert.equal(existsSync(join(dest, "runs", run)), true);
  // Begun and not done: no page writes the run again.
  assert.deepEqual((await copy(run)).body.run_reason, { kind: "for_good", reason: "removed" });
  to.listPage = listPage;
  const done = await remove(`/v2/runs/${run}`);
  assert.equal(done.status, 204, done.text);
  noFolder(run);

  to.listPage = async () => { throw new Error("no such disk"); };
  again(await remove(`/v2/runs/${neighbour}`));
  assert.equal((await control.fetch(`${control.baseUrl}/api/disks/${to.id}`, { method: "DELETE", headers: { authorization: `key-${KEY}` } })).status, 200);
  const gone = await remove(`/v2/runs/${neighbour}`);
  assert.equal(gone.status, 204, gone.text);
  assert.deepEqual(await store.settings.all({ prefix: "run_folder_copy:" }), []);
});

for (const whole of [false, true]) {
  test(`${whole ? "an agent" : "a run"} deleted in the middle of a page is not done until the page has ended, and then leaves no copy`, async (t) => {
    const { old, run, neighbour, store, call, to, src, put, remove, again, noFolder, copy } = await copied(t);
    put(src, `runs/${run}/work/new.txt`, "new");
    const path = whole ? `/v2/agents/${old}` : `/v2/runs/${run}`;
    if (whole) assert.equal((await call("POST", `/v2/agents/${old}/archive`, { token: OPERATOR })).status, 200);
    const { importExec } = ImportDisk.prototype;
    let calls = 0;
    to.importExec = async function (request) {
      // The plan is the first call, the write the second.
      if (++calls === 2) again(await remove(path));
      return importExec.call(this, request);
    };
    const page = await copy(run);
    assert.equal(page.status, 200, page.text);
    assert.equal(calls, 2);
    assert.equal(existsSync(join(to.root, to.requests.at(-1).disks.target.subdirectory, `runs/${run}/work/new.txt`)), true);
    const done = await remove(path);
    assert.equal(done.status, 204, done.text);
    noFolder(run);
    if (whole) noFolder(neighbour);
    assert.equal((await store.settings.all({ prefix: "run_folder_copy:" })).length, whole ? 0 : 1);
  });
}

test("a page whose run's delete begins as it opens writes nothing and leaves the row as it was", async (t) => {
  const { old, run, store, to, src, dest, put } = await folders(t);
  put(src, `runs/${run}/work/a`, "x");
  const removed = { kind: "for_good", reason: "removed" };
  const agentId = dest.split("/").at(-1);
  const page = async () => {
    let asked = 0;
    return copyAgentFolder({ disk: to, region: REGION, fromDisk: SOURCE, fromAgent: old, agentId, workspace: W1, settings: store.settings, part: `runs/${run}/work`,
      runs: [run], move: "move", cursor: "", dry: false, close: false, reserve: async () => {},
      runReason: async () => {
        if (++asked < 3) return undefined;
        assert.ok((await copiesOf(store, run))[0].until > Date.now(), "asked once the row is there");
        return removed;
      } });
  };
  assert.deepEqual((await page()).run_reason, removed);
  assert.deepEqual(await copiesOf(store, run), []);
  await (await openCopyPage(store.settings, run, { diskId: to.id, region: REGION, agentId }, Date.now())).over();
  const before = await copiesOf(store, run);
  assert.deepEqual((await page()).run_reason, removed);
  assert.deepEqual(await copiesOf(store, run), before);
  assert.equal(existsSync(dest), false);
});

test("a page no server waits for any more still holds the delete until its time has passed", async (t) => {
  const { run, store, to, remove, again, noFolder, copy, put, src } = await copied(t);
  // The answer of a write is lost: its program may still be at work.
  const { importExec } = ImportDisk.prototype;
  put(src, `runs/${run}/work/new.txt`, "new");
  let calls = 0;
  to.importExec = async function (request) {
    if (++calls === 2) throw new Error("connection lost");
    return importExec.call(this, request);
  };
  assert.equal((await copy(run)).status, 424);
  again(await remove(`/v2/runs/${run}`));
  // The time is in the row alone, written here by a second handle on the store.
  const [{ key, value }] = await store.settings.all({ prefix: `run_folder_copy:${run}:` });
  assert.ok(value.until > Date.now() + 60_000 && value.until <= Date.now() + 125_000);
  await store.settings.put(key, { ...value, until: Date.now() - 1 });
  const done = await remove(`/v2/runs/${run}`);
  assert.equal(done.status, 204, done.text);
  noFolder(run);
});

test("of two pages on one copy, the end of one does not end the other's time", async (t) => {
  const { run, store } = await folders(t);
  const place = { diskId: SOURCE, region: REGION, agentId: "a" };
  const at = Date.now();
  const first = await openCopyPage(store.settings, run, place, at + 60_000);
  const second = await openCopyPage(store.settings, run, place, at + 1_000);
  await first.over();
  await second.over();
  assert.equal((await copiesOf(store, run))[0].until, at + 70_000);
});

test("a run copied to two disks is deleted from both", async (t) => {
  const env = await setup(t);
  const old = await env.agentWithRunOn(SOURCE, undefined, null);
  const [run] = await env.runsOf(old);
  await env.source().putObject(`${agentFolderKey(old)}/runs/${run}/work/a`, Buffer.from("x"));
  const copies = [];
  for (const workspace of [W1, W2]) {
    const to = env.disks.get(await env.diskOf(workspace)) ?? env.source(await env.diskOf(workspace));
    const reply = await env.importInto(workspace, { from_disk: SOURCE, from_agent_id: old, part: "run", run_id: run, external: { source: "crm", kind: "agent", id: workspace } });
    assert.equal(reply.status, 200, reply.text);
    copies.push(join(to.root, agentFolderKey(reply.body.agent_id), "runs", run));
  }
  for (const path of copies) assert.equal(existsSync(join(path, "work/a")), true);
  assert.equal((await copiesOf(env.store, run)).length, 2);
  const done = await env.send("DELETE", `/v2/runs/${run}?copies=delete`, { token: OPERATOR });
  assert.equal(done.status, 204, done.text);
  for (const path of copies) assert.equal(existsSync(path), false);
  assert.deepEqual(await copiesOf(env.store, run), []);
});

for (const external of [false, true]) {
  test(`every ${external ? "external " : ""}agent of a workspace deleted: not done while the copies' disk doesn't answer, then no copy is left`, async (t) => {
    const env = await setup(t);
    const { store, runOn, send, source } = env;
    const to = env.disks.get(await env.diskOf(W1)) ?? source(await env.diskOf(W1));
    const agents = [];
    for (const n of [1, 2]) {
      const id = `old-${n}`, revisionId = `rev-${n}`;
      if (external) {
        await store.runs.createInline({ agent: { id, name: id, ref: `host:expert:${id}`, workspace: W1 }, revision: { id: revisionId, version: "1", kind: "agentic", body: { instructions: "Answer." } },
          run: { id: `first-${n}`, workspace: W1 }, launch: { body: { input: { content: "Hi" } } } });
        const claim = await store.claim(`first-${n}`, "runner", { leaseMs: 60_000 });
        await store.runs.update(claim, { state: "ended", endedAt: Date.now() });
      } else {
        await store.agents.create({ id, name: id, workspace: W1 }, { id: revisionId, kind: "agentic", body: { version: 1, name: id, instructions: "Answer.", skills: [], tools: [] } });
        assert.equal((await send("POST", `/v2/agents/${id}/archive`, { token: OPERATOR })).status, 200);
      }
      const run = await runOn(SOURCE, id, revisionId, W1);
      await source().putObject(`${agentFolderKey(id)}/runs/${run}/work/a`, Buffer.from("x"));
      const reply = await env.importInto(W1, { from_disk: SOURCE, from_agent_id: id, part: "run", run_id: run, runs: [run], external: { source: "crm", kind: "agent", id } });
      assert.equal(reply.status, 200, reply.text);
      agents.push({ id, run, copy: join(to.root, agentFolderKey(reply.body.agent_id), "runs", run) });
    }
    const { listPage } = to;
    to.listPage = async () => { throw new Error("no answer"); };
    for (const { id, run, copy } of agents) {
      const refused = await send("DELETE", `/v2/agents/${id}?copies=delete`, { token: OPERATOR });
      assert.deepEqual([refused.status, refused.body?.error?.code], [503, "unavailable"], refused.text);
      assert.ok(await store.agents.get(id));
      assert.equal((await store.runs.get(run)).purgedAt, null);
      assert.equal(existsSync(copy), true);
      assert.notEqual(await store.settings.get(`run_folder_going:${run}`), undefined);
    }
    to.listPage = listPage;
    for (const { id, run, copy } of agents) {
      const done = await send("DELETE", `/v2/agents/${id}?copies=delete`, { token: OPERATOR });
      assert.equal(done.status, 204, done.text);
      assert.equal(existsSync(copy), false);
      assert.equal(await store.settings.get(`run_folder_going:${run}`), undefined);
    }
    assert.deepEqual(await store.settings.all({ prefix: "run_folder_copy:" }), []);
  });
}

test("a run's delete is done where the agent its copy went to was deleted first, with its folder", async (t) => {
  withEnv(t, { AGENTRUN_WORKSPACE_DISK_DELETE_AGENT_FOLDERS: "1" });
  const { run, neighbour, store, to, ref, src, dest, call, remove } = await copied(t);
  const { agentId } = await store.settings.get(importAgentKey(ref));
  await store.agents.create({ id: agentId, name: "New", workspace: W1 }, { id: "rev-new", kind: "agentic", body: { version: 1, name: "New", instructions: "Answer.", skills: [], tools: [] } });
  assert.equal((await call("POST", `/v2/agents/${agentId}/archive`, { token: OPERATOR })).status, 200);
  const first = await remove(`/v2/agents/${agentId}`);
  assert.equal(first.status, 204, first.text);
  assert.equal(existsSync(dest), false);
  assert.equal(existsSync(join(src, "runs", run)), true);
  for (const id of [run, neighbour]) {
    const done = await remove(`/v2/runs/${id}`);
    assert.equal(done.status, 204, done.text);
    assert.equal(existsSync(join(src, "runs", id)), false);
    assert.deepEqual(await copiesOf(store, id), []);
  }
  assert.equal(existsSync(dest), false);
  assert.equal(existsSync(to.root), true);
});

const recordTitle = "An import reads and writes a folder's modes and links where the disk keeps them.";
const record = JSON.stringify({ modes: { tool: 0o755 }, links: { go: "tool" } });
const switched = (store, id) => store.settings.put(serverFilesKey(id), { owned: true, switched: true, done: true });
const serverFolder = (disk, agent) => join(disk.root, "server", agentFolderKey(agent));
const busyPage = reply => {
  assert.equal(reply.status, 503, reply.text);
  assert.equal(reply.body.error.code, "unavailable");
  assert.ok(reply.body.error.retry_after_ms > 0);
};

for (const [part, fromServer, toServer] of [
  ["home", false, true], ["home", true, false], ["workspace", true, false],
  ["workspace", true, true], ["run", true, true],
]) test(recordTitle, async t => {
  const { src, dest, put, send, reserve, old, run, source, to, store } = await folders(t);
  await reserve();
  const path = part === "run" ? `runs/${run}/work` : part;
  const sync = part === "run" ? `runs/${run}/sync.json` : part + ".sync.json";
  const request = part === "run" ? { part, run_id: run } : { part };
  put(src, path + "/tool", "program");
  if (fromServer) {
    await switched(store, SOURCE);
    put(src, sync, '{"links":{"other":"wrong"}}');
  }
  put(fromServer ? serverFolder(source(), old) : src, sync, record);
  if (toServer) await switched(store, to.id);
  // The home row starts with no server folder at all, the run row beside another agent's record.
  const beside = part === "run" && serverFolder(to, "another");
  if (beside) put(beside, "home.sync.json", "{}");
  const dry = await send({ ...request, dry: true });
  assert.equal(dry.status, 200, dry.text);
  assert.equal(existsSync(dest), false);
  assert.equal(existsSync(join(to.root, "server")), !!beside);
  const moved = await send(request);
  assert.equal(moved.status, 200, moved.text);
  assert.equal(moved.body.same, true);
  assert.equal(moved.body.written, 1);
  const agent = agentFolderKey(moved.body.agent_id);
  const root = toServer ? serverFolder(to, moved.body.agent_id) : dest;
  assert.equal(readFileSync(join(root, sync), "utf8"), record);
  if (toServer) assert.equal(existsSync(join(dest, sync)), false);
  if (beside) assert.equal(readFileSync(join(beside, "home.sync.json"), "utf8"), "{}");
  const mounts = to.requests.at(-1).disks;
  if (fromServer) assert.deepEqual(mounts.record_source, { ...mounts.source, subdirectory: "server/" + agentFolderKey(old) });
  if (toServer) assert.deepEqual(mounts.record_target, { ...mounts.target, subdirectory: "server/" + agent });
  const again = await send(request);
  assert.equal(again.body.same, true, again.text);
  assert.equal(again.body.written, 0);
  await to.listPage(agent + "/", { recursive: true });
  const restored = archilWorkspace(to, agent + "/" + path, { serverFiles: toServer }).syncStore();
  const after = join(to.root, "after");
  mkdirSync(after);
  await holdSynced(restored, fakeComputer(after).client, await storedFolder(restored));
  assert.equal(modeOf(join(after, "tool")), "755");
  assert.equal(readlinkSync(join(after, "go")), "tool");
  assert.equal(readFileSync(join(after, "go"), "utf8"), "program");
});

for (const part of ["home", "workspace"]) test(recordTitle, async t => {
  const { store, src, dest, send, put, to, reserve } = await folders(t, "recipient");
  await reserve();
  await store.agents.create({ id: "recipient", workspace: W1, name: "Recipient" },
    { id: "rev", kind: "agentic", body: { version: 1, name: "Recipient", instructions: "Answer.", skills: [], tools: [] } });
  const sync = part + ".sync.json";
  put(src, sync, "{}");
  put(src, part + "/tool", "program");
  assert.equal((await send({ part })).body.same, true);
  put(src, sync, record);
  for (let i = 0; i < 210; i++) mkdirSync(join(src, part, String(i)));
  to.beforeRun = expireAt("9");
  const first = await send({ part });
  assert.ok(first.body.next, first.text);
  assert.ok((await takeServerFiles(store, volumeDisk(to.root, to.id), 30_000)).done);
  const next = await send({ part, cursor: first.body.next });
  assert.equal(next.body.done, true, next.text);
  assert.equal(next.body.same, true);
  assert.equal(existsSync(join(dest, sync)), false);
  assert.equal(readFileSync(join(serverFolder(to, "recipient"), sync), "utf8"), record);
});

test(recordTitle, async t => {
  const { store, src, put, send, dest, to, reserve } = await folders(t);
  await reserve();
  put(src, "home/tool", "program");
  const step = (disk, name) => store.runs.diskStep(disk, "move", name, 60_000);
  for (const id of [SOURCE, to.id]) {
    await step(id, "begin");
    busyPage(await send({}));
    busyPage(await send({ dry: true }));
    assert.equal(existsSync(dest), false);
    assert.equal(to.requests.length, 0);
    await step(id, "release");
  }
  const exec = to.importExec.bind(to);
  let checked = false;
  to.importExec = async request => {
    if (request.disks.target && existsSync(dest)) {
      for (const id of [SOURCE, to.id]) await assert.rejects(step(id, "begin"), DiskBusy);
      checked = true;
    }
    return exec(request);
  };
  const moved = await send({});
  assert.equal(moved.body.same, true, moved.text);
  assert.ok(checked);
  for (const id of [SOURCE, to.id]) await step(id, "begin");
});

test(recordTitle, async t => {
  const { store, run, to, dest, remove, noFolder, put } = await copied(t);
  await switched(store, to.id);
  const root = join(to.root, "server", dest.slice(to.root.length + 1));
  put(root, `runs/${run}/sync.json`, record);
  for (let i = 0; i < 2; i++) {
    const reply = await remove("/v2/runs/" + run);
    assert.equal(reply.status, 204, reply.text);
    noFolder(run, root);
  }
});

for (const on of [false, true]) test(recordTitle, async t => {
  const { store, src, dest, send, put, to, reserve } = await folders(t, "recipient");
  await reserve();
  if (on) await switched(store, to.id);
  const root = on ? serverFolder(to, "recipient") : dest;
  put(src, "home.sync.json", record);
  put(root, "home.sync.json", "{}");
  mkdirSync(dest, { recursive: true });
  const moved = await send({});
  assert.equal(moved.body.refused.count, 1, moved.text);
  assert.equal(readFileSync(join(root, "home.sync.json"), "utf8"), "{}");
  if (on) assert.equal(existsSync(join(dest, "home.sync.json")), false);
});

for (const between of [false, true]) for (const close of [false, true]) test(recordTitle, async t => {
  const { store, src, dest, send, put, to, reserve, run } = await folders(t, "recipient");
  await reserve();
  const server = serverFolder(to, "recipient");
  const request = close ? { part: "run", run_id: run } : { part: "home" };
  const sync = close ? `runs/${run}/sync.json` : "home.sync.json";
  if (!between) await switched(store, to.id);
  put(src, sync, record);
  to.beforeRun = command => command.replace("import base64,", `import os
rename = os.replace
def interrupt(a, b):
    if b.endswith("/${sync}"):
        os._exit(1)
    rename(a, b)
os.replace = interrupt
import base64,`);
  assert.equal((await send(request)).status, 424);
  to.beforeRun = undefined;
  const staged = root => existsSync(root) ? readdirSync(root, { recursive: true }).filter(p => p.includes(".import-")) : [];
  assert.equal(staged(between ? dest : server).length, 1);
  assert.deepEqual(staged(between ? server : dest), []);
  if (between) assert.ok((await takeServerFiles(store, volumeDisk(to.root, to.id), 30_000)).done);
  const reply = await send(close ? { close } : request);
  assert.equal(reply.status, 200, reply.text);
  assert.deepEqual([...staged(dest), ...staged(server)], []);
  if (!close) assert.equal(readFileSync(join(server, sync), "utf8"), record);
});

test(recordTitle, async t => {
  const { src, dest, send, put, to, store, reserve } = await folders(t);
  await reserve();
  put(src, "home.sync.json", record);
  to.beforeRun = cmd => cmd.replace("os.replace(tmp, final)", "os._exit(1)");
  assert.equal((await send({})).status, 424);
  to.beforeRun = undefined;
  const staged = readdirSync(dest).find(name => name.startsWith(".import-"));
  assert.ok(staged);
  await store.runs.diskStep(to.id, "move", "begin", 60_000);
  busyPage(await send({ close: true }));
  assert.equal(readFileSync(join(dest, staged), "utf8"), record);
  await store.runs.diskStep(to.id, "move", "release");
  assert.equal((await send({ close: true })).body.closed, true);
  assert.equal(existsSync(join(dest, staged)), false);
});

test(recordTitle, async t => {
  const { old, store, send, runOn, source, put, own, revision, to } = await splitAgent(t);
  const id = await runOn(undefined, old, revision, W1);
  await switched(store, OWN);
  mkdirSync(own, { recursive: true });
  const records = serverFolder(source(OWN), old);
  put(records, "home.sync.json", record);
  put(records, `runs/${id}/sync.json`, "{}");
  const reply = await send({ ...automatic, runs: [id] });
  assert.equal(reply.body.left_out.fallback_missing, undefined, reply.text);
  const dest = join(to.root, agentFolderKey(reply.body.agent_id));
  assert.equal(readFileSync(join(dest, "home.sync.json"), "utf8"), record);
  assert.equal(readFileSync(join(dest, `runs/${id}/sync.json`), "utf8"), "{}");
});

test(recordTitle, async t => {
  const { old, store, send, put, src, to, source } = await folders(t);
  put(src, "home/tool", "program");
  put(src, "home.sync.json", record);
  await switched(store, SOURCE);
  const reply = await send({});
  assert.equal(reply.body.same, true, reply.text);
  assert.equal(existsSync(serverFolder(source(), old)), false);
  assert.equal(existsSync(join(to.root, agentFolderKey(reply.body.agent_id), "home.sync.json")), false);
});

test(recordTitle, async t => {
  const { send, old, store, runOn, put } = await preview(t);
  await store.settings.put(agentDiskKey(old), { diskId: SOURCE, region: REGION });
  const id = await runOn(undefined, old, (await store.agents.get(old)).currentRevision, W1);
  await put(`runs/${id}/sync.json`, "");
  const request = { ...automatic, part: "run", runs: [id] };
  const reply = await send(request);
  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.body.left_out.fallback_missing, undefined, reply.text);
  await store.runs.diskStep(SOURCE, "move", "begin", 60_000);
  busyPage(await send(request));
});

test(recordTitle, async t => {
  const { send, old, store, disk, put, base, run } = await preview(t);
  await switched(store, SOURCE);
  await put("workspace.sync.json", record);
  await disk.putObject("server/" + base + "home.sync.json", Buffer.from(record));
  const reply = await send({ ...automatic, runs: [run] });
  assert.equal(reply.status, 200, reply.text);
  assert.deepEqual(reply.body.sources[0].parts.map(p => p.part), ["home", "run"]);
  assert.equal(reply.body.counts.link.count, 1);
  assert.equal(existsSync(serverFolder(disk, old)), true);
});

test(recordTitle, async t => {
  const { store, src, dest, send, put, to, reserve } = await folders(t, "recipient");
  await reserve();
  await switched(store, to.id);
  const root = serverFolder(to, "recipient");
  put(src, "home.sync.json", record);
  put(root, "home.sync.json", "{}");
  const reply = await send({ dry: true });
  assert.equal(reply.body.refused.count, 1, reply.text);
  assert.equal(existsSync(dest), false);
  assert.equal(readFileSync(join(root, "home.sync.json"), "utf8"), "{}");
});

test(recordTitle, async t => {
  const { store, run, to, remove, noFolder, copy, src, put } = await copied(t);
  put(src, `runs/${run}/sync.json`, record);
  assert.equal((await copy(run)).body.same, true);
  const [{ agentId }] = await copiesOf(store, run);
  const sync = `${agentFolderKey(agentId)}/runs/${run}/sync.json`;
  const drop = to.deleteObject.bind(to);
  let owned = false;
  to.deleteObject = async key => {
    if (key === sync) {
      await store.runs.diskStep(to.id, "move", "begin", 60_000);
      await store.runs.diskStep(to.id, "move", "own");
      await to.putObject("server/" + sync, readFileSync(join(to.root, sync)));
      owned = true;
    }
    await drop(key);
  };
  const reply = await remove("/v2/runs/" + run);
  assert.equal(reply.status, 204, reply.text);
  assert.ok(owned);
  noFolder(run, serverFolder(to, agentId));
});

async function byId(t, options) {
  await serverStoreOnTarget();
  const env = await setup(t, options);
  const disk = env.source(await env.diskOf(W1));
  const id = await env.agentWithRunOn(SOURCE, W1);
  const [run] = await env.runsOf(id);
  const revision = (await env.store.agents.get(id)).currentRevision;
  const path = agentFolderKey(id);
  const put = (file, text) => env.source().putObject(path + "/" + file, Buffer.from(text));
  const copy = options => env.importInto(W1, { part: undefined, from_agent_id: id, to_agent_id: id, ...options });
  return { ...env, disk, id, run, revision, path, put, copy };
}

test("an import by id keeps the folder for the agent's next launch on the workspace disk", async t => {
  const { disk, id, run, path, put, copy, send, store, disks } = await byId(t);
  const files = { "home/notes": "notes", "workspace/doc": "draft", [`runs/${run}/work/out`]: "result" };
  for (const [file, text] of Object.entries(files)) await put(file, text);
  const page = await copy();
  assert.equal(page.status, 200, page.text);
  assert.equal(page.body.agent_id, id);
  assert.equal(page.body.written, 3);
  for (const [file, text] of Object.entries(files)) assert.equal(readFileSync(join(disk.root, path, file), "utf8"), text);

  const start = await send("POST", `/v2/agents/${id}/runs`, { workspace: W1, body: { input: { content: "Read doc." }, archil_disk: { disk_id: disk.id } } });
  assert.equal(start.status, 202, start.text);
  const runId = start.body.run_id;
  const { archilDisk } = readLaunchBody((await store.runs.launch(runId)).body);
  assert.equal(archilDisk.diskId, disk.id);
  await disk.listPage(path + "/", { recursive: true });
  const opened = await openRunWorkspace({ mode: 2, folder: "agent", agentId: start.body.agent_id, runId,
    archil: { disk: disks.get(archilDisk.diskId), region: REGION }, log() {}, redact: value => value });
  t.after(() => opened.end());
  assert.equal(Buffer.from(await opened.workspace.read("doc")).toString(), "draft");
});

test("an import by id leaves listed workspace runs out of discovery, retries, comparison and preview", async t => {
  const { disk, id, path, run, revision, runOn, put, copy } = await byId(t);
  const current = await runOn(disk.id, id, revision, W1);
  await disk.putObject(path + "/runs/" + current + "/work/new", Buffer.from("new"));
  await put("home/note", "old");
  await put("runs/" + run + "/work/old", "result");
  for (const options of [{}, {}, { move_id: "compare", dry: true }, { dry: true }]) {
    const page = await copy(options);
    assert.equal(page.status, 200, page.text);
    assert.deepEqual(page.body.sources.map(s => s.disk_id), [SOURCE]);
    assert.equal(page.body.left_out.workspace_disk, 1);
    assert.equal(page.body.same, true);
    assert.equal(page.body.counts.file.count, 2);
    assert.equal(readFileSync(join(disk.root, path, "home/note"), "utf8"), "old");
  }
  assert.ok(disk.requests.every(r => r.disks.source?.disk !== disk.id));
  assert.equal((await copy({ close: true })).body.closed, true);
});

test("an import by id preserves the workspace run's edit and reports the difference", async t => {
  const { disk, id, revision, runOn, path, put, copy } = await byId(t);
  await put("workspace/doc", "old");
  assert.equal((await copy()).status, 200);
  await runOn(disk.id, id, revision, W1);
  const file = join(disk.root, path, "workspace/doc");
  writeFileSync(file, "new");
  for (const dry of [false, true]) {
    const res = await copy({ dry });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.same, false);
    assert.equal(res.body.different.length, 1);
    assert.equal(res.body.written, 0);
    assert.equal(readFileSync(file, "utf8"), "new");
  }
});

test("an import by id needs a disk other than its own workspace disk", async t => {
  await serverStoreOnTarget();
  const env = await setup(t);
  const disk = env.source(await env.diskOf(W1));
  const id = await env.agentWithRunOn(disk.id, W1);
  const before = snapshot(disk);
  for (const dry of [false, true]) for (const from_disk of [undefined, disk.id]) {
    const res = await env.importInto(W1, { from_agent_id: id, to_agent_id: id, dry, from_disk });
    assert.equal(res.status, 400, res.text);
    assert.equal(res.body.error.code, "bad_request");
  }
  assert.equal(disk.requests.length, 0);
  assert.deepEqual(snapshot(disk), before);
});

test("an import by id into a second agent previews and writes without reserving or changing agents", async t => {
  const { store, disk, put, copy, agentWithRunOn } = await byId(t);
  const other = await agentWithRunOn(SOURCE, W1);
  await store.learning.seed(other);
  const rows = async () => Promise.all([store.agents.list({ archived: "any" }), store.agents.revisions(other),
    store.triggers.list(other), store.learning.newest(other), store.learning.kept(other), store.settings.all({ prefix: "archil.import-agent." })]);
  const before = await rows();
  await put("home/item", "hello");
  const dest = join(disk.root, agentFolderKey(other));
  for (const dry of [true, false]) {
    const page = await copy({ from_disk: SOURCE, part: "home", to_agent_id: other, dry });
    assert.equal(page.status, 200, page.text);
    assert.equal(page.body.agent_id, other);
    assert.equal(page.body.written, dry ? 0 : 1);
    assert.deepEqual(await rows(), before);
    if (dry) assert.ok(!existsSync(dest));
    else assert.equal(readFileSync(join(dest, "home/item"), "utf8"), "hello");
  }
});

test("an import by id rechecks the destination after planning and before creating its folder", async t => {
  const { disk, id, path, put, copy, store } = await byId(t);
  await put("home/file", "one");
  const exec = disk.importExec.bind(disk);
  disk.importExec = async request => {
    const plan = await exec(request);
    if (!request.disks.target) await store.agents.archive(id, true);
    return plan;
  };
  const res = await copy({ part: "home", from_disk: SOURCE });
  assert.equal(res.status, 404, res.text);
  assert.ok(!existsSync(join(disk.root, path)));
});

test("an import by id accepts a cursor only for its destination", async t => {
  const { disk, id, put, copy, agentWithRunOn } = await byId(t);
  const other = await agentWithRunOn(SOURCE, W1);
  for (let n = 0; n < 600; n++) await put("home/file-" + n, "data");
  disk.beforeRun = expireAt("file-4");
  const first = await copy();
  assert.equal(first.status, 200, first.text);
  assert.equal(first.body.done, false);
  for (const cursor of [first.body.next, first.body.sources[0].parts[0].next]) {
    assert.ok(cursor);
    for (const target of [{ to_agent_id: other }, { to_agent_id: undefined, external: { source: "crm", kind: "agent", id: "other" } }]) {
      const res = await copy({ cursor, ...target });
      assert.equal(res.status, 400, res.text);
    }
  }
  assert.ok(!existsSync(join(disk.root, agentFolderKey(other))));
  let page = first, written = first.body.written;
  while (!page.body.done) {
    const cursor = page.body.next;
    page = await copy({ cursor });
    assert.equal(page.status, 200, page.text);
    assert.equal(page.body.agent_id, id);
    assert.ok(page.body.done || page.body.next > cursor);
    written += page.body.written;
  }
  assert.equal(written, 600);
  assert.equal(readdirSync(join(disk.root, agentFolderKey(id), "home")).length, 600);
});

async function pausedImport(env, options = {}) {
  const { disk, put, copy } = env;
  await put("home/note", "copy");
  const exec = disk.importExec.bind(disk);
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let paused = false;
  disk.importExec = async request => {
    if (!paused && request.disks.target && existsSync(join(disk.root, request.disks.target.subdirectory))) {
      paused = true;
      entered.resolve();
      await resume.promise;
    }
    return exec(request);
  };
  const page = copy({ from_disk: SOURCE, part: "home", ...options });
  const early = await Promise.race([entered.promise, page]);
  assert.equal(early, undefined, early?.text);
  return { page, resume: resume.resolve };
}

test("an import by id holds off deletion until the last write, then the whole folder goes", { timeout: 20000 }, async t => {
  withEnv(t, { AGENTRUN_WORKSPACE_DISK_DELETE_AGENT_FOLDERS: "1" });
  const env = await byId(t);
  const { disk, id, path, send } = env;
  const remove = () => send("DELETE", "/v2/agents/" + id, { token: OPERATOR });
  const { page, resume } = await pausedImport(env);
  try {
    assert.equal((await send("POST", `/v2/agents/${id}/archive`, { token: OPERATOR })).status, 200);
    const busy = await remove();
    assert.equal(busy.status, 503, busy.text);
    assert.equal(busy.body.error.retryable, true);
  } finally {
    resume();
  }
  assert.equal((await page).body.written, 1);
  assert.equal(readFileSync(join(disk.root, path, "home/note"), "utf8"), "copy");
  const done = await remove();
  assert.equal(done.status, 204, done.text);
  assert.ok(!existsSync(join(disk.root, path)));
});

test("an import by id leaves a run free to take a message during a write", { timeout: 20000 }, async t => {
  const env = await byId(t);
  const { page, resume } = await pausedImport(env);
  try {
    const message = await env.send("POST", `/v2/runs/${env.run}/messages`, { workspace: W1, body: { content: "Continue." } });
    assert.equal(message.status, 202, message.text);
  } finally {
    resume();
  }
  assert.equal((await page).body.written, 1);
});

test("an import by id takes turns with an external reference to the same agent", async t => {
  const env = await byId(t);
  const { store, disk, copy } = env;
  const external = { source: "crm", kind: "agent", id: "shared" };
  await store.runs.createInline({ agent: { id: "shared", name: "Shared", ref: "crm:agent:shared", workspace: W1 },
    revision: { id: "first", version: "1", kind: "agentic", body: { instructions: "Answer." } },
    run: { id: "initial", workspace: W1 }, launch: { body: { input: { content: "Hi" } } } });
  const { page, resume } = await pausedImport(env, { to_agent_id: undefined, external });
  const before = disk.requests.length;
  const second = copy({ part: "home", from_disk: SOURCE, to_agent_id: "shared" });
  try {
    assert.equal(await until(() => disk.requests.length !== before, 250), false);
  } finally {
    resume();
  }
  const replies = await Promise.all([page, second]);
  for (const res of replies) assert.equal(res.status, 200, res.text);
  assert.deepEqual(replies.map(res => res.body.written), [1, 0]);
});

test("an import by id reports a wake on preview and write and the resting run wakes once", async t => {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
  const clock = fakeClock(new Date().toISOString());
  const { id, run, store, put, copy } = await byId(t, { triggerClock: clock });
  await put("home/note", "copy");
  const nextAt = clock.now() + 3600000;
  await store.triggers.create({ id: "later", agentId: id, name: "Later", enabled: true,
    source: { kind: "schedule", at: new Date(nextAt).toISOString() }, nextAt, catchupWindowS: null,
    target: { kind: "message_run", run_id: run, input: { content: "Wake." }, wake: { by: "run", reason: "Check." } } });
  const before = await store.triggers.list(id);
  for (const dry of [true, false]) {
    const res = await copy({ dry });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.left_out.wake_set, 1);
    assert.deepEqual(await store.triggers.list(id), before);
  }
  await armed(clock, nextAt);
  clock.to(new Date(nextAt).toISOString());
  const firings = () => store.triggers.firings("later");
  await until(async () => (await firings()).some(row => row.status !== "due"), 10000);
  clock.to(new Date(nextAt + 3600000).toISOString());
  assert.deepEqual((await firings()).map(row => [row.status, row.runId]), [["sent", run]]);
});

test("an import by id with an explicit source leaves out workspace runs before selecting a part", async t => {
  const { id, disk, path, run, revision, runOn, put, copy } = await byId(t);
  const current = await runOn(disk.id, id, revision, W1);
  await put("home/item", "text");
  await put(`runs/${current}/work/stale`, "never copy");
  const request = { from_disk: SOURCE, runs: [run, current] };
  for (const dry of [true, false]) {
    const home = await copy({ ...request, dry, part: "home" });
    assert.equal(home.status, 200, home.text);
    assert.equal(home.body.left_out.workspace_disk, 1);
    assert.equal(home.body.written, dry ? 0 : 1);
    const skipped = await copy({ ...request, dry, part: "run", run_id: current });
    assert.equal(skipped.status, 200, skipped.text);
    assert.equal(skipped.body.left_out.workspace_disk, 1);
    assert.equal(skipped.body.written, 0);
    assert.ok(!existsSync(join(disk.root, path, "runs", current)));
  }
});

test("an import by id binds a source listing cursor even without a workspace disk", async t => {
  await serverStoreOnTarget();
  const { old, disk, base, send, store, agentWithRunOn } = await preview(t);
  const other = await agentWithRunOn(SOURCE, W1);
  fillEmpty(disk, base + "home/file-", 201);
  const before = await store.settings.all();
  const request = { ...automatic, external: undefined, to_agent_id: old };
  const first = await send(request);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.body.agent_id, old);
  assert.equal(first.body.disk_id, null);
  assert.equal(first.body.compared, false);
  assert.equal(first.body.counts.file.count, 200);
  const cursor = first.body.next;
  assert.equal((await send({ ...request, to_agent_id: other, cursor })).status, 400);
  const next = await send({ ...request, cursor });
  assert.equal(next.body.counts.file.count, 1);
  assert.equal(next.body.done, true);
  assert.deepEqual(await store.settings.all(), before);
});

// Advance the mount's clock while listing an entry, before it is counted.
const expireAt = (name, seconds, after = "") => command => command.replace("import base64,", `import os, time
lstat = os.lstat
def slow(path, *a, **kw):
    if not apply and cursor == "${after}" and path.endswith("/${name}"):
        time.monotonic = lambda: ${seconds ? "start + " + seconds : "deadline"}
    return lstat(path, *a, **kw)
os.lstat = slow
import base64,`);

// Record both built-in and descriptor opens, and every cp the mounted program starts.
function auditImport(to) {
  const events = [];
  const exec = to.importExec.bind(to);
  to.importExec = async request => {
    const result = await exec(request);
    events.push(...JSON.parse(result.stdout).events);
    return result;
  };
  to.beforeRun = command => command.replace("def answer(**fields):", `events = []
def audit(event, args):
    if event == "open" and isinstance(args[0], str) and args[0].startswith(src + "/"):
        events.append(["open", os.path.relpath(args[0], src)])
    if event == "subprocess.Popen" and args[0] == "cp":
        events.append(args[1])
sys.addaudithook(audit)

def answer(**fields):
    fields["events"] = events`);
  return events;
}

test("a dry page counts missing small files without opening them and gives the same page as a full read", async t => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  mkdirSync(dest, { recursive: true });
  put(src, "home/empty", "");
  put(src, "home/program", "run");
  chmodSync(join(src, "home/program"), 0o750);
  put(src, "home/full", Buffer.alloc(smallLimit));
  symlinkSync("program", join(src, "home/link"));
  put(src, "home.sync.json", "{}");
  const events = auditImport(to);
  const audit = to.beforeRun;
  to.beforeRun = command => audit(command).replace(/^SMALL_FILE = .+$/m, "SMALL_FILE = -1");
  const reference = await send({ dry: true });
  assert.equal(reference.status, 200, reference.text);
  assert.deepEqual(events.splice(0), ["home/empty", "home/full", "home/program", "home.sync.json"].map(path => ["open", path]));
  to.beforeRun = audit;
  const page = await send({ dry: true });
  assert.equal(page.status, 200, page.text);
  assert.deepEqual(events, [["open", "home.sync.json"]]);
  const { not_read, ...rest } = page.body;
  assert.equal(not_read, 3);
  assert.deepEqual(rest, reference.body);
});

test("a dry page sums not_read across parts and resumes the count on the next page", async t => {
  const { src, dest, put, send, reserve, to, request } = await splitAgent(t);
  await reserve();
  put(dest, "home/same", "same");
  put(src, "home/same", "same");
  for (const path of ["home/a", "workspace/a", "workspace/b", "workspace/c"]) put(src, path, path);
  to.beforeRun = expireAt("c");
  const first = await send({ ...request, dry: true });
  assert.equal(first.body.next, "workspace/b", first.text);
  assert.deepEqual(first.body.sources[0].parts.map(p => [p.part, p.not_read]), [["home", 1], ["workspace", 2]]);
  assert.equal(first.body.not_read, 3);
  const last = await send({ ...request, dry: true, cursor: first.body.next });
  assert.equal(last.body.done, true, last.text);
  assert.equal(last.body.sources[0].parts[0].not_read, 1);
  assert.equal(first.body.not_read + last.body.not_read, 4);
  to.beforeRun = undefined;
  for (const dry of [false, true]) {
    const page = await send({ ...request, dry });
    assert.equal(page.body.written, dry ? 0 : 4, page.text);
    assert.ok(!("not_read" in page.body));
    for (const part of page.body.sources.flatMap(source => source.parts)) assert.ok(!("not_read" in part));
  }
});

test("a dry page refuses a broken sync record even with no destination", async t => {
  const { src, put, send } = await folders(t);
  put(src, "home.sync.json", "{");
  const page = await send({ dry: true });
  assert.deepEqual(page.body.refused, { count: 1, paths: ['"home.sync.json"'] }, page.text);
  assert.ok(!("not_read" in page.body));
});

test("a dry page detects one changed byte despite matching size and time", async t => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  for (const root of [src, dest]) {
    put(root, "home/file", root === src ? "abc" : "abd");
    utimesSync(join(root, "home/file"), 100000, 100000);
  }
  const page = await send({ dry: true });
  assert.deepEqual(page.body.different, ['"home/file"'], page.text);
  assert.deepEqual(page.body.refused.paths, ['"home/file"']);
  assert.equal(to.requests.length, 2);
  assert.ok(!("not_read" in page.body));
});

test("a move copies small files and links without cp and preserves contents, modes and times", async t => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  put(src, "home/empty", "");
  put(src, "home/run me", "program");
  chmodSync(join(src, "home/run me"), 0o751);
  put(src, "home/full", randomBytes(smallLimit));
  for (const name of ["empty", "run me", "full"]) utimesSync(join(src, "home", name), 100000, 100000);
  symlinkSync("run me", join(src, "home/link"));
  symlinkSync("missing", join(src, "home/dangling"));
  const events = auditImport(to);
  const page = await send({});
  assert.equal(page.body.written, 5, page.text);
  assert.ok(page.body.same);
  for (const name of readdirSync(join(src, "home"))) {
    const from = join(src, "home", name), to = join(dest, "home", name);
    const a = lstatSync(from, { bigint: true }), b = lstatSync(to, { bigint: true });
    assert.equal(b.mode, a.mode);
    assert.equal(b.mtimeNs, a.mtimeNs);
    if (a.isSymbolicLink()) assert.equal(readlinkSync(to), readlinkSync(from));
    else assert.deepEqual(readFileSync(to), readFileSync(from));
  }
  assert.deepEqual(events.filter(([op]) => op === "cp"), []);
});

test("a move uses cp above the small file limit and a dry page reads the file", async t => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  put(src, "home/large", randomBytes(smallLimit + 1));
  const events = auditImport(to);
  const dry = await send({ dry: true });
  assert.equal(dry.status, 200, dry.text);
  assert.ok(!("not_read" in dry.body));
  assert.deepEqual(events.splice(0), [["open", "home/large"]]);
  const page = await send({});
  assert.equal(page.body.written, 1, page.text);
  const copies = events.filter(([op]) => op === "cp");
  assert.equal(copies.length, 1);
  assert.deepEqual(copies[0].slice(0, -1), ["cp", "-a", "--no-preserve=ownership,mode,xattr", "--", join(src, "home/large")]);
  assert.deepEqual(readFileSync(join(dest, "home/large")), readFileSync(join(src, "home/large")));
});

test("a dry page and a writing page refuse a non-UTF-8 name", async t => {
  const { src, put, send } = await folders(t);
  put(src, "home/ok", "ok");
  writeFileSync(Buffer.concat([Buffer.from(join(src, "home/bad-")), Buffer.of(255)]), "bad");
  for (const dry of [true, false]) {
    const page = await send({ dry });
    assert.equal(page.body.refused.count, 1, page.text);
    assert.match(page.body.refused.paths[0], /home\/bad-/);
    assert.equal(page.body.written, dry ? 0 : 1);
  }
});

test("a move refuses a small source changed after planning and leaves no staged copy", async t => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  put(src, "home/file", "one");
  mkdirSync(dest, { recursive: true });
  const exec = to.importExec.bind(to);
  to.importExec = request => {
    if (to.requests.length === 1) put(src, "home/file", "two");
    return exec(request);
  };
  const page = await send({});
  assert.deepEqual(page.body.refused.paths, ['"home/file"'], page.text);
  assert.equal(page.body.written, 0);
  assert.deepEqual(readdirSync(join(dest, "home")), []);
});

test("a page alarm during a small copy leaves the old file until the next page", async t => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  put(src, "home/file", "original");
  assert.equal((await send({})).body.written, 1);
  put(src, "home/file", randomBytes(smallLimit));
  to.beforeRun = command => command.replace("import base64,", `import shutil, signal
def interrupted(source, target, *a, **kw):
    target.write(source.read(1024))
    target.flush()
    assert signal.getitimer(signal.ITIMER_REAL)[0] > 0
    signal.raise_signal(signal.SIGALRM)
shutil.copyfileobj = interrupted
import base64,`);
  const cut = await send({});
  assert.equal(cut.body.next, "home", cut.text);
  assert.equal(cut.body.written, 0);
  assert.deepEqual(readdirSync(join(dest, "home")), ["file"]);
  assert.equal(readFileSync(join(dest, "home/file"), "utf8"), "original");
  to.beforeRun = undefined;
  const last = await send({ cursor: cut.body.next });
  assert.equal(last.body.done, true, last.text);
  assert.equal(last.body.written, 1);
  assert.deepEqual(readFileSync(join(dest, "home/file")), readFileSync(join(src, "home/file")));
});

test("a move refuses an occupied staging name and keeps its contents", async t => {
  const { src, dest, put, send, reserve, to, store } = await folders(t);
  await reserve();
  put(src, "home/file", "new");
  mkdirSync(join(dest, "home"), { recursive: true });
  const exec = to.importExec.bind(to);
  let name;
  to.importExec = async request => {
    if (to.requests.length === 1) {
      const [row] = await store.settings.all({ prefix: "archil.import-move." });
      name = row.value.pending["home/file"][2];
      put(dest, "home/" + name, "existing");
    }
    return exec(request);
  };
  const page = await send({});
  assert.equal(page.body.written, 0, page.text);
  assert.deepEqual(page.body.refused.paths, ['"home/file"']);
  assert.deepEqual(readdirSync(join(dest, "home")), [name]);
  assert.equal(readFileSync(join(dest, "home", name), "utf8"), "existing");
});

test("a writing page copies 500 long names with their contents and modes", async t => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  mkdirSync(dest, { recursive: true });
  const names = Array.from({ length: 500 }, (_, i) => String(i).padStart(80, "x"));
  for (const name of names) {
    put(src, "home/" + name, name);
    chmodSync(join(src, "home", name), 0o751);
  }
  const page = await send({});
  assert.equal(page.status, 200, page.text);
  assert.equal(page.body.written, 500);
  assert.equal(page.body.done, true);
  assert.equal(to.requests.length, 2);
  for (const name of names) {
    const path = join(dest, "home", name);
    assert.equal(readFileSync(path, "utf8"), name);
    assert.equal(modeOf(path), "751");
  }
});

test("a dry page uses one program for absent or equal entries and two for a conflict", async t => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  mkdirSync(dest, { recursive: true });
  put(src, "home/file", "one");
  const dry = async (programs, refused) => {
    const before = to.requests.length;
    const page = await send({ dry: true });
    assert.equal(page.status, 200, page.text);
    assert.equal(to.requests.length - before, programs);
    assert.equal(page.body.refused.count, refused);
    if (programs === 1) assert.equal(page.body.counts.file.count, 1);
    assert.equal(page.body.written, 0);
    return page.body;
  };
  assert.deepEqual((await dry(1, 0)).different, ['"home"', '"home/file"']);
  put(dest, "home/file", "outside");
  assert.deepEqual((await dry(2, 1)).refused.paths, ['"home/file"']);
  rmSync(join(dest, "home/file"));
  put(src, "home/file", "two");
  assert.equal((await send({})).body.written, 1);
  assert.equal(readFileSync(join(dest, "home/file"), "utf8"), "two");
  // Count opens on the mount so a second comparison in one process fails too.
  to.beforeRun = command => command.replace("import base64,", `import os
opened = set()
open_file = os.open
def once(path, *a, **kw):
    if path in opened:
        raise RuntimeError()
    opened.add(path)
    return open_file(path, *a, **kw)
os.open = once
import base64,`);
  assert.equal((await dry(1, 0)).same, true);
  to.beforeRun = undefined;
  put(src, "home/file", "three");
  assert.deepEqual((await dry(2, 0)).different, ['"home/file"']);
  put(dest, "home/file", "outside");
  assert.deepEqual((await dry(2, 1)).refused.paths, ['"home/file"']);
  assert.equal(readFileSync(join(dest, "home/file"), "utf8"), "outside");
});

test("a dry page stops after 25 seconds and continues after the last counted file", async t => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  mkdirSync(dest, { recursive: true });
  for (const name of ["a", "b", "c"]) put(src, "home/" + name, name);
  to.beforeRun = expireAt("b", 25);
  const first = await send({ dry: true });
  assert.equal(first.body.next, "home/a", first.text);
  assert.equal(first.body.counts.file.count, 1);
  const last = await send({ dry: true, cursor: first.body.next });
  assert.equal(last.body.done, true);
  assert.deepEqual(last.body.counts.file, { count: 2, bytes: 2 });
  assert.equal(to.requests.length, 2);
});

test("a run starting during the dry program discards all counts", async t => {
  const { old, run, store, to, src, dest, put } = await folders(t, "recipient");
  const part = `runs/${run}/work`;
  put(src, part + "/a", "changed");
  mkdirSync(dest, { recursive: true });
  const working = { kind: "for_now", reason: "working" };
  const page = await copyAgentFolder({ disk: to, region: REGION, fromDisk: SOURCE, fromAgent: old,
    agentId: "recipient", workspace: W1, settings: store.settings, part,
    runs: [run], move: "move", cursor: "", dry: true, close: false, reserve: async () => assert.fail(),
    runReason: async () => to.requests.length ? working : undefined });
  assert.deepEqual(page.run_reason, working);
  assert.deepEqual(page.left_out, { unexportable: 1 });
  assert.equal(page.counts.file.count + page.counts.folder.count, 0);
  assert.equal(to.requests.length, 1);
});

test("dry totals match across page boundaries for missing, matching and extra entries", async t => {
  const { execFileSync } = await import("node:child_process");
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  mkdirSync(dest, { recursive: true });
  put(src, "home/a", "abc");
  chmodSync(join(src, "home/a"), 0o755);
  symlinkSync("a", join(src, "home/b"));
  execFileSync("mkfifo", [join(src, "home/pipe")]);
  put(src, "home/.claude.json", "ignored");
  put(src, "home.sync.json", "{");
  writeFileSync(Buffer.concat([Buffer.from(join(src, "home/z")), Buffer.of(255)]), "bad");
  for (const state of ["empty", "equal", "extra"]) {
    if (state === "equal") {
      put(dest, "home/a", "abc");
      chmodSync(join(dest, "home/a"), 0o755);
      symlinkSync("a", join(dest, "home/b"));
    }
    if (state === "extra") put(dest, "home/other", "extra");
    for (const split of [false, true]) {
      to.beforeRun = split ? expireAt("b") : undefined;
      const first = await send({ dry: true });
      assert.equal(first.status, 200, first.text);
      assert.equal(first.body.done, !split);
      const pages = [first.body];
      if (split) {
        assert.equal(first.body.next, "home/a");
        const last = await send({ dry: true, cursor: first.body.next });
        assert.equal(last.body.done, true, last.text);
        pages.push(last.body);
      }
      const sum = read => pages.reduce((total, p) => total + read(p), 0);
      for (const [kind, bytes] of [["file", 3], ["link", 1], ["folder", 0]]) {
        assert.equal(sum(p => p.counts[kind].count), 1);
        assert.equal(sum(p => p.counts[kind].bytes), bytes);
      }
      assert.equal(sum(p => p.programs), 1);
      assert.equal(sum(p => p.left_out.pipe ?? 0), 1);
      assert.equal(sum(p => p.left_out.sign_in ?? 0), 1);
      assert.equal(sum(p => p.refused.count), 2);
      assert.equal(sum(p => p.overlap.count), state === "empty" ? 0 : 3);
      assert.ok(pages.every(p => p.overlap.same));
      assert.equal(sum(p => p.extra), state === "extra" ? 1 : 0);
    }
  }
});

async function writePages(send) {
  const pages = [];
  let cursor;
  do {
    const page = await send({ cursor });
    assert.equal(page.status, 200, page.text);
    assert.equal(page.body.refused.count, 0);
    assert.ok(page.body.done || (page.body.next && page.body.next !== cursor));
    pages.push(page.body);
    cursor = page.body.next;
  } while (cursor);
  return pages;
}

test("the server trims an overestimate and resumes behind the last permitted random name", async t => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  mkdirSync(dest, { recursive: true });
  const names = Array.from({ length: 650 }, () => randomBytes(96).toString("hex")).sort();
  // Even an estimate that lets the entire tree through cannot exceed the command limit.
  to.beforeRun = command => command.replace("used >= 40000", "False");
  const exec = to.importExec.bind(to);
  const plans = [];
  to.importExec = async request => {
    const result = await exec(request);
    const reply = JSON.parse(result.stdout);
    if (reply.plan) plans.push(reply.plan.length);
    return result;
  };
  for (const version of ["first", "replacement"]) {
    for (const name of names) put(src, "home/" + name, version + name);
    plans.length = 0;
    const pages = await writePages(send);
    assert.equal(plans[0], 650);
    assert.ok(pages.length > 1);
    let copied = 0;
    for (const page of pages) {
      assert.equal(page.written, page.counts.file.count);
      assert.ok(page.written > 0);
      copied += page.written;
      if (!page.done) assert.equal(page.next, "home/" + names[copied - 1]);
    }
    assert.equal(copied, 650);
    assert.deepEqual(readdirSync(join(dest, "home")).sort(), names);
    for (const name of names) assert.equal(readFileSync(join(dest, "home", name), "utf8"), version + name);
  }
  for (const request of to.requests) assert.ok(Buffer.byteLength(request.command) < 80_000);
});

test("a full pending page stays invisible on preview and is cleaned on retry", async t => {
  const { src, dest, put, send, reserve, to, store } = await folders(t);
  await reserve();
  mkdirSync(join(dest, "home"), { recursive: true });
  for (let i = 0; i < 500; i++) put(src, "home/file-" + i, String(i));
  to.beforeRun = command => command.replace("os.replace(tmp, final)", "os._exit(1)");
  assert.equal((await send({})).status, 424);
  const journal = async () => (await store.settings.all({ prefix: "archil.import-move." }))[0].value;
  const pending = await journal();
  assert.equal(Object.keys(pending.pending).length, 500);
  const [staged] = readdirSync(join(dest, "home"));
  assert.match(staged, /^\.import-/);
  to.beforeRun = undefined;
  const dry = await send({ dry: true });
  assert.equal(dry.body.extra, 0, dry.text);
  assert.equal(dry.body.counts.file.count, 500);
  assert.deepEqual(dry.body.overlap, { count: 1, same: true });
  assert.ok(dry.body.different.every(path => !path.includes(staged)));
  assert.ok(existsSync(join(dest, "home", staged)));
  assert.deepEqual(await journal(), pending);
  const pages = await writePages(send);
  assert.equal(pages.reduce((n, page) => n + page.written, 0), 500);
  assert.equal(readdirSync(join(dest, "home")).length, 500);
  for (let i = 0; i < 500; i++) assert.equal(readFileSync(join(dest, "home/file-" + i), "utf8"), String(i));
});

test("three interrupted pages retain earlier staging names until a complete retry", async t => {
  const { src, dest, put, send, reserve, to, store } = await folders(t);
  await reserve();
  mkdirSync(join(dest, "home"), { recursive: true });
  const names = Array.from({ length: 1800 }, () => randomBytes(60).toString("hex")).sort();
  for (const name of names) put(src, "home/" + name, name);
  const exec = to.importExec.bind(to);
  const staged = [];
  let cursor;
  for (let cut = 0; cut < 3; cut++) {
    let planned = false;
    to.importExec = async request => {
      if (!planned) {
        planned = true;
        return exec(request);
      }
      const [{ value }] = await store.settings.all({ prefix: "archil.import-move." });
      const pending = Object.keys(value.pending);
      assert.ok(pending.length > 100);
      for (const name of staged) assert.ok(value.cleanup.includes(name));
      cursor = pending.sort().at(-1);
      const name = "home/" + value.pending[cursor][2];
      staged.push(name);
      put(dest, name, "partial");
      return { exitCode: 137, stdout: "", stderr: "" };
    };
    const reply = await send({ cursor });
    assert.equal(reply.status, 424, reply.text);
    assert.equal(staged.length, cut + 1);
  }
  to.importExec = exec;
  const pages = await writePages(send);
  assert.equal(pages.reduce((n, page) => n + page.written, 0), 1800);
  assert.deepEqual(readdirSync(join(dest, "home")).sort(), names);
  for (const name of names) assert.equal(readFileSync(join(dest, "home", name), "utf8"), name);
  for (const request of to.requests) assert.ok(Buffer.byteLength(request.command) < 80_000);
});

test("large staging records are read without deletes and removed in bounded batches", async t => {
  const { src, dest, put, send, reserve, to, store } = await folders(t);
  await reserve();
  put(src, "home/a", "one");
  assert.equal((await send({})).body.written, 1);
  const [{ key, value }] = await store.settings.all({ prefix: "archil.import-move." });
  const cleanup = Array.from({ length: 2200 }, () => "home/.import-" + randomUUID());
  for (const close of [false, true]) {
    for (const name of cleanup) put(dest, name, "partial");
    await store.settings.put(key, { ...value, cleanup });
    const dry = await send({ dry: true });
    assert.equal(dry.body.extra, 0, dry.text);
    assert.equal(dry.body.same, true);
    assert.equal(readdirSync(join(dest, "home")).length, 2201);
    const before = to.requests.length;
    const result = await send({ close });
    assert.equal(result.status, 200, result.text);
    assert.ok(to.requests.slice(before).filter(r => !r.disks.source).length >= 2);
    assert.deepEqual(readdirSync(join(dest, "home")), ["a"]);
    assert.deepEqual(await store.settings.get(key), close ? undefined : value);
  }
  for (const request of to.requests) assert.ok(Buffer.byteLength(request.command) < 80_000);
});

test("equal long paths fill the plan reply without taking permit space", async t => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  const prefix = "home/" + ("d".repeat(200) + "/").repeat(6);
  for (let i = 0; i < 3000; i++) {
    for (const root of [src, dest]) put(root, prefix + i, "x");
  }
  const sizes = [];
  const exec = to.importExec.bind(to);
  to.importExec = async request => {
    const result = await exec(request);
    if (JSON.parse(result.stdout).plan) sizes.push(Buffer.byteLength(result.stdout));
    return result;
  };
  const pages = await writePages(send);
  assert.equal(pages.length, 2);
  assert.ok(sizes[0] >= 3 * 1024 * 1024 && sizes[0] < 4 * 1024 * 1024);
  assert.equal(pages.reduce((n, page) => n + page.counts.file.count, 0), 3000);
  assert.equal(pages.reduce((n, page) => n + page.overlap.count, 0), 3007);
  assert.ok(pages.every(page => page.same && page.written === 0));
});

test("a first file too slow for planning is refused on a dry page too", async t => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  mkdirSync(dest, { recursive: true });
  put(src, "home/slow", "abc");
  truncateSync(join(src, "home/slow"), smallLimit + 1);
  to.beforeRun = command => command.replace("import base64,", `import os, signal
open_file = os.open
def slow(path, *a, **kw):
    if path.endswith("/slow") and signal.getitimer(signal.ITIMER_REAL)[0] <= 35:
        raise TimeoutError()
    return open_file(path, *a, **kw)
os.open = slow
import base64,`);
  for (const dry of [true, false]) {
    const page = await send({ cursor: "home", dry });
    assert.equal(page.status, 200, page.text);
    assert.equal(page.body.done, true);
    assert.equal(page.body.written, 0);
    assert.deepEqual(page.body.refused, { count: 1, paths: ['"home/slow" this file is too large to move in one call'] });
  }
});

test("a dry page plans a conflict with the full time of a plan", async t => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  put(src, "home/a", "same"); put(dest, "home/a", "same");
  put(src, "home/b", "one"); put(dest, "home/b", "outside");
  // Each open of "a" takes ten seconds of the page's clock.
  to.beforeRun = command => command.replace("import base64,", `import os, time
real = time.monotonic
spent = [0]
time.monotonic = lambda: real() + spent[0]
open_file = os.open
def slow(path, *a, **kw):
    if str(path).endswith("/home/a"):
        spent[0] += 10
        if time.monotonic() >= deadline:
            raise TimeoutError()
    return open_file(path, *a, **kw)
os.open = slow
import base64,`);
  const page = await send({ cursor: "home", dry: true });
  assert.equal(page.status, 200, page.text);
  assert.equal(page.body.done, true);
  assert.deepEqual(page.body.refused, { count: 1, paths: ['"home/b"'] });
  assert.deepEqual(page.body.overlap, { count: 2, same: false });
  assert.equal(page.body.counts.file.count, 2);
  assert.equal(to.requests.length, 2);
});

test("a dry conflict gives the plan a fresh first-file budget for a replacement", async t => {
  const { src, dest, put, send, reserve, to } = await folders(t);
  await reserve();
  put(src, "home/large", "original");
  assert.equal((await send({})).body.written, 1);
  put(src, "home/large", "replacement");
  const before = to.requests.length;
  // Run the page clocks and real alarms twenty times faster. Reading both
  // sides takes twenty page seconds, within one plan's budget but not twice.
  to.beforeRun = command => command.replace("import base64,", `import os, signal, time
monotonic, wall, timer, open_file = time.monotonic, time.time, signal.setitimer, os.open
origin, epoch = monotonic(), wall()
time.monotonic = lambda: origin + 20 * (monotonic() - origin)
time.time = lambda: epoch + 20 * (monotonic() - origin)
signal.setitimer = lambda kind, seconds: timer(kind, seconds / 20)
def large(path, *a, **kw):
    if path.endswith("/home/large"):
        time.sleep(10 / 20)
    return open_file(path, *a, **kw)
os.open = large
import base64,`);
  const page = await send({ dry: true, cursor: "home" });
  assert.equal(page.status, 200, page.text);
  assert.equal(page.body.done, true, page.text);
  assert.deepEqual(page.body.refused, { count: 0, paths: [] });
  assert.deepEqual(page.body.different, ['"home/large"']);
  assert.deepEqual(page.body.overlap, { count: 1, same: false });
  assert.equal(to.requests.length - before, 2);
  assert.equal(readFileSync(join(dest, "home/large"), "utf8"), "original");
});

test("automatic import reports an unreadable launch even when its disk is readable", async t => {
  const { send, old, revision, store } = await splitAgent(t);
  const id = "unreadable-run";
  const body = { place: { mode: "runner" }, input: { content: "Hi" }, files_from_run: false,
    archil_disk: { disk_id: SOURCE, kind: "launch", region: REGION } };
  assert.equal(readLaunchBody(body), undefined);
  await store.runs.create({ id, agentId: old, revisionId: revision, workspace: W1 }, { body });
  const claim = await store.claim(id, "runner", { leaseMs: 60_000 });
  await store.runs.update(claim, { state: "ended", endedAt: Date.now() });
  const reply = await send({ ...automatic, part: "run", runs: [id] });
  assert.equal(reply.status, 200, reply.text);
  const part = reply.body.sources.flatMap(source => source.parts).find(part => part.run_id === id);
  assert.deepEqual(part.run_reason, { kind: "for_now", reason: "unreadable" });
  assert.equal(part.same, false);
  assert.equal(reply.body.written, 0);
});

test("automatic import reports a missing launch separately from a diskless launch", async t => {
  const { send, old, revision, store, runOn } = await splitAgent(t);
  const id = "missing-launch";
  await store.runs.create({ id, agentId: old, revisionId: revision, workspace: W1 });
  const claim = await store.claim(id, "runner", { leaseMs: 60_000 });
  await store.runs.update(claim, { state: "ended", endedAt: Date.now() });
  const empty = await runOn(undefined, old, revision, W1);
  const reply = await send({ ...automatic, part: "run", runs: [id, empty] });
  assert.equal(reply.status, 200, reply.text);
  const parts = reply.body.sources.flatMap(source => source.parts);
  assert.deepEqual(parts.find(part => part.run_id === id).run_reason, { kind: "for_now", reason: "unreadable" });
  assert.equal(parts.find(part => part.run_id === empty).run_reason, undefined);
  assert.equal(reply.body.left_out.unexportable, 1);
  assert.equal(reply.body.left_out.fallback_missing, 1);
});
