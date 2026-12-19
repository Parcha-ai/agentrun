// An agent's folder copied from another disk onto the workspace's own (POST /v2/workspace/disk/import,
// workspace/disk-import.ts): every file at any depth, dot-names too, a large one in parts; each file's size, etag and MD5
// on both sides; the disk read from never written; the refusals; and the agent id reserved for a reference, which two
// imports at once share and the reference's first run takes. Over the fake control plane and fake disks.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { launchDiskKey, saveArchilSettings } from "../dist/archil-settings.js";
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

async function setup(t) {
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
  await saveArchilSettings(server.store, { region: REGION, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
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
  /** An agent (in `workspace`, or none), with one run whose launch named disk `disk`. */
  const agentWithRunOn = async (disk, workspace) => {
    const id = randomUUID(), revisionId = `rev-${randomUUID()}`;
    await server.store.agents.create({ id, name: "Old", ...(workspace === undefined ? {} : { workspace }) }, { id: revisionId, kind: "agentic", body: { version: 1, name: "Old", instructions: "Answer.", skills: [], tools: [] } });
    await server.store.runs.create({ id: `run-${randomUUID()}`, agentId: id, revisionId }, { body: { input: { content: "Hi" }, archil_disk: { disk_id: disk, kind: "launch", region: REGION } } });
    return id;
  };
  const source = () => {
    if (!disks.has(SOURCE)) makeDisk({ disk: SOURCE, region: REGION });
    return disks.get(SOURCE);
  };
  const importInto = (workspace, body, options = {}) => send("POST", "/v2/workspace/disk/import", { workspace, body, ...options });
  return { ...server, disks, made, send, diskOf, agentWithRunOn, source, importInto };
}

/** The source disk's files and the calls that change a disk, to compare before and after. */
const snapshot = (disk) => ({ files: [...disk.files.entries()].map(([key, bytes]) => [key, md5(bytes)]).sort(), writes: disk.calls.filter((call) => WRITES.has(call.op)).length });

test("an agent's folder is copied whole onto the workspace's disk, each file with its size, etag and MD5 on both sides; the disk read from is untouched", { timeout: 120_000 }, async (t) => {
  const env = await setup(t);
  const target = await env.diskOf(W1);
  const old = await env.agentWithRunOn(SOURCE, undefined);
  const disk = env.source();
  const big = randomBytes(16 * 1024 * 1024 + 1234);
  const files = {
    "AGENTS.md": Buffer.from("You own billing.\n"),
    ".config/settings.json": Buffer.from("{\"a\":1}\n"),
    "a/b/c/d/e/f/deep.txt": Buffer.from("deep\n"),
    "empty.txt": Buffer.alloc(0),
    "big.bin": big,
  };
  for (const [path, bytes] of Object.entries(files)) await disk.putObject(`${agentFolderKey(old)}/${path}`, bytes);
  await disk.putObject(`${agentFolderKey(randomUUID())}/other.txt`, Buffer.from("another agent's\n"));
  await disk.putObject("desk/AGENTS.md", Buffer.from("not an agent's\n"));
  const before = snapshot(disk);

  const reply = await env.importInto(W1, { from_disk: SOURCE, from_agent_id: old, external: { source: "crm", kind: "agent", id: "billing" } });
  assert.equal(reply.status, 200, reply.text);
  assert.deepEqual(snapshot(disk), before, "nothing written to the disk read from");
  assert.equal(reply.body.disk_id, target);
  assert.deepEqual(reply.body.not_copied, []);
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
  const theirs = await env.agentWithRunOn(SOURCE, W2);
  const elsewhere = await env.agentWithRunOn("dsk-00000000000000b2", undefined);
  const disk = env.source();
  for (const agent of [old, theirs, elsewhere]) await disk.putObject(`${agentFolderKey(agent)}/AGENTS.md`, Buffer.from(`${agent}\n`));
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
  // The disk is a workspace's own: another's, or this one's.
  await refused(await env.importInto(W1, { ...body, from_disk: otherDisk }), /a workspace's own disk/);
  await refused(await env.importInto(W1, { ...body, from_disk: target }), /own disk/, 400);
  // A launch disk another workspace holds.
  await env.store.settings.put(launchDiskKey(SOURCE), { workspace: W2 });
  await refused(await env.importInto(W1, body), /held by another workspace/);
  await env.store.settings.remove(launchDiskKey(SOURCE));
  // No such agent, and another workspace's agent (one of whose runs did use the disk).
  await refused(await env.importInto(W1, { ...body, from_agent_id: randomUUID() }), /no such agent/);
  await refused(await env.importInto(W1, { ...body, from_agent_id: theirs }), /another workspace's/);
  // No run of the agent ever named the disk.
  await refused(await env.importInto(W1, { ...body, from_agent_id: elsewhere }), /no run of the agent used that disk/);
  // A body this route does not take.
  await refused(await env.importInto(W1, { ...body, to_disk: target }), undefined, 422);

  assert.deepEqual([...to.files.keys()].sort(), held, "nothing copied");
  assert.equal(await env.store.settings.get("archil.import-agent.crm:agent:refused"), undefined, "no id reserved");
  assert.deepEqual(snapshot(disk), before, "nothing written to the disk read from");
  // The same request, allowed, copies.
  const allowed = await env.importInto(W1, body);
  assert.equal(allowed.status, 200, allowed.text);
  assert.deepEqual(allowed.body.files.map((file) => file.path), ["AGENTS.md"]);
});

test("two imports of one reference at once copy to one agent id, and the reference's first run takes it", { timeout: 120_000 }, async (t) => {
  const env = await setup(t);
  await env.diskOf(W1);
  const old = await env.agentWithRunOn(SOURCE, undefined);
  await env.source().putObject(`${agentFolderKey(old)}/AGENTS.md`, Buffer.from("x\n"));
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
  const crossed = await env.importInto(W2, { from_disk: SOURCE, from_agent_id: old, external });
  assert.equal(crossed.status, 404, crossed.text);
  const reserved = { source: "crm", kind: "agent", id: "reserved-in-w1" };
  const mine = await env.importInto(W1, { from_disk: SOURCE, from_agent_id: old, external: reserved });
  assert.equal(mine.status, 200, mine.text);
  const theirs = await run(W2, reserved);
  assert.equal(theirs.status, 202, theirs.text);
  assert.notEqual(theirs.body.agent_id, mine.body.agent_id);
});
