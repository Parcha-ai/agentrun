// A Mode 2 run's MCP files its answers in the run's own files, on its Archil disk, never in a folder of this machine.
// Every place a claim makes its MCP is tested: pi's spec (adapter-run-spec.ts), the CLI spec (cli-run-spec.ts), and a
// run's own process, whose MCP is its runner's (run-child-host.ts heldFor). Where the run's computer mounts the folder
// (a sandbox, once the run's first tool call that uses it has made it),
// its mount holds the disk's write delegation and a write over the disk's file API is refused (409): the gateway files
// through the computer then, and a fal job's result is filed at evidence/fal/<request_id>.json (the attached Workspace
// makes a file without the chance of replacing one). Where nothing mounts the folder, the gateway files over the disk's
// file API, and a fal result is filed there by the disk's create that never replaces, a conditional PUT (every claim
// path, with no computer, below). An answer too long for the model is filed whole at evidence/mcp in both. The answer
// the model reads is fal's, byte for byte.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { AGENT, firstToolCall, KEY as RUN_KEY, mode2Run, RUN } from "./fixtures/mode2-mounted-run.mjs";
import { storeOn } from "./store-helpers.mjs";

const { sealMcpCredential } = await import("../dist/store/index.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const host = await import("../dist/runner/run-child-host.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { runFolder, runKey } = await import("../dist/workspace/paths.js");
const { bookedIn } = await import("../dist/paid-calls.js");
const { saveArchilSettings, storeAgentDisk } = await import("../dist/archil-settings.js");
const { ARCHIL_API_KEY_ROW } = await import("../dist/workspace/index.js");
const { sealColumn, sealedAt } = await import("../dist/store/seal.js");
const { FakeArchilDisk } = await import("./fixtures/archil-fake.mjs");
const { archilControlFetch } = await import("./archil-control-fake.mjs");
const { toolLedger } = await import("./support.mjs");
const { spillFolderOf } = await import("../dist/workspace/archil.js");

const SEAL_KEY = Buffer.alloc(32, 7);
const TOKEN = `not-a-secret-${"mode2-mcp-evidence-bearer"}`;
const WAIT = { name: "wait_for_jobs", description: "Wait for fal jobs.", inputSchema: { type: "object", properties: {} } };
const GRANTS = ["mcp:fal/wait_for_jobs"];
/** Set to allow: a run's own process calls it with no person asked, and its runner holds each call to its setting. */
const ALLOWED = Object.fromEntries(GRANTS.map((name) => [name, { permission: "allow" }]));
const PIN = (url) => ({ fal: { url, tools: [WAIT], meter: "fal" } });
const ID = "01a1fb43-5e6f-7a8b-9c0d-1e2f3a4b5c6d";
const RESULT = { audio: { url: "https://v3.fal.media/files/voice.mp3", content_type: "audio/mpeg" }, timestamps: [{ text: "Hi ", start: 0.1, end: 0.4 }] };
const JOB = { all_terminal: true, jobs: [{ index: 0, endpoint_id: "fal-ai/elevenlabs/tts/eleven-v3", request_id: ID, status: "completed", terminal: true, queue_status: "COMPLETED", result: RESULT }] };
/** An answer past the gateway's clip (MCP_CLIP, 60,000 characters), in lines. */
const LONG = Array.from({ length: 2_000 }, (_, i) => `line ${i} of a long fal answer`).join("\n");

/** A fake fal MCP whose wait_for_jobs answers `answers` in turn: the first a completed job as text, the next past the
 *  gateway's clip (which it files whole at evidence/mcp/fal/). */
async function fakeFal(t, answers = [{ content: [{ type: "text", text: JSON.stringify(JOB) }] }, { content: [{ type: "text", text: LONG }] }]) {
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  fake.tools.wait_for_jobs = { description: WAIT.description, input: WAIT.inputSchema, run: () => answers.shift() };
  const register = (server) => server.mcp.put({ name: "fal", url: fake.url, auth: "bearer", tools: [{ name: WAIT.name, description: WAIT.description, input_schema: WAIT.inputSchema }], sealed: sealMcpCredential(SEAL_KEY, "fal", { type: "headers", headers: { authorization: `Bearer ${TOKEN}` } }, fake.url) });
  return { fake, register };
}

/** Both calls through `tool` (the claim's wait_for_jobs, as a harness calls it), each on the run's ledger. */
async function callTwice(tool) {
  const paid = await toolLedger(5);
  const call = (id) => bookedIn({ call: id, paid }, () => tool.call({}, { callId: id, signal: new AbortController().signal, attempt: 0 }));
  return [await call("c1"), await call("c2")];
}

/** The runner's own folder for a Mode 2 run, made as a run's own process's runner lays it for every run, Mode 2 too
 *  (run-child-host.ts layRunFolders): a folder the gateway could file in, which is not the run's files. */
function strayFolder(data, agentId, runId) {
  mkdirSync(runFolder(data, agentId, runId), { recursive: true, mode: 0o700 });
}

/** Nothing in the runner's own folder for the run, and what both answers say. */
function assertAnswered({ data, agentId, runId, first, second }) {
  const local = runFolder(data, agentId, runId);
  assert.deepEqual(readdirSync(local), [], `nothing is filed in the runner's own folder for the run (${local})`);
  assert.equal(first.isError, undefined, first.text);
  assert.equal(first.text, JSON.stringify(JOB), "the model reads fal's answer byte for byte");
  assert.match(second.text, /the whole answer is in the run's files at evidence\/mcp\/fal\//);
}

/** Filed through the computer that mounts the run's folder (`scratch`, its /workspace): no write refused by the mount's
 *  delegation, the whole long answer at evidence/mcp, fal's result at evidence/fal/<request_id>.json. */
function assertFiledThroughTheComputer({ scratch, disk, ...answered }) {
  assertAnswered(answered);
  assert.deepEqual(disk.refusedByDelegation, [], "nothing is written over the disk's file API while the computer's mount holds it");
  const mcp = readdirSync(join(scratch, "evidence", "mcp", "fal"));
  assert.equal(mcp.length, 1, JSON.stringify(mcp));
  assert.equal(readFileSync(join(scratch, "evidence", "mcp", "fal", mcp[0]), "utf8"), LONG, "the whole answer");
  assert.deepEqual(JSON.parse(readFileSync(join(scratch, "evidence", "fal", `${ID}.json`), "utf8")), RESULT, "fal's completed result, filed");
}

/** Filed over the disk's file API (no computer mounts the folder): the long answer's put under the run's key, and fal's
 *  completed result by the disk's create that never replaces (a conditional PUT), once: the second call finds it there. */
function assertFiledOverTheDisk({ disk, key, ...answered }) {
  assertAnswered(answered);
  const puts = disk.calls.filter((call) => call.op === "putObject").map((call) => call.key);
  assert.ok(puts.some((at) => at.startsWith(`${key}/evidence/mcp/fal/`)), `the whole answer is on the run's disk: ${JSON.stringify(puts)}`);
  assert.deepEqual(puts.filter((at) => at.includes("/evidence/fal/")), [], "never a put that could replace a fal result");
  const created = disk.calls.filter((call) => call.op === "createObject").map((call) => call.key);
  assert.deepEqual(created, [`${key}/evidence/fal/${ID}.json`], "fal's result made once, by the disk's create");
  assert.deepEqual(JSON.parse(Buffer.from(disk.files.get(`${key}/evidence/fal/${ID}.json`)).toString("utf8")), RESULT, "fal's completed result, filed on the run's disk");
}

const MCP = (fake, register) => ({ grants: GRANTS, pin: PIN(fake.url), before: register, deps: { mcpLoopback: true } });

for (const [name, harness, build] of [["pi's spec", undefined, adapterRunSpecFromLaunch], ["the CLI spec (opencode)", "opencode", cliRunSpecFromLaunch]]) {
  test(`Mode 2, ${name}, its computer mounting the run's folder: the MCP files through the computer, a fal result at evidence/fal, nothing in this machine's folder`, { timeout: 120_000 }, async (t) => {
    const { fake, register } = await fakeFal(t);
    const disk = new FakeArchilDisk();
    const run = await mode2Run(t, { harness, disk, mcp: MCP(fake, register) });
    strayFolder(run.data, AGENT, RUN);
    const { spec } = await run.claimNext(build);
    assert.equal(run.mounts.length, 0, "the claim mounted nothing: the sandbox starts at the run's first tool call that uses it");
    await firstToolCall(spec);
    assert.equal(run.mounts.length, 1, "the run's computer mounts its folder");
    const tool = spec.mcp.tools.find((one) => spec.mcp.catalogOf(one.name) === "mcp:fal/wait_for_jobs");
    assert.ok(tool, "the run's wait_for_jobs");
    const [first, second] = await callTwice(tool);
    assertFiledThroughTheComputer({ data: run.data, agentId: AGENT, runId: RUN, scratch: run.scratch, disk, first, second });
  });
}

for (const [name, harness, build] of [["pi's spec", undefined, adapterRunSpecFromLaunch], ["the CLI spec (opencode)", "opencode", cliRunSpecFromLaunch]]) {
  test(`Mode 2, ${name}, no computer: the MCP files over the disk's file API, a fal result by its create, nothing in this machine's folder`, { timeout: 120_000 }, async (t) => {
    const { fake, register } = await fakeFal(t);
    const disk = new FakeArchilDisk();
    const run = await mode2Run(t, { harness, disk, mcp: MCP(fake, register), computer: false });
    strayFolder(run.data, AGENT, RUN);
    const { spec } = await run.claimNext(build);
    assert.equal(run.mounts.length, 0, "nothing mounts the run's folder");
    const tool = spec.mcp.tools.find((one) => spec.mcp.catalogOf(one.name) === "mcp:fal/wait_for_jobs");
    assert.ok(tool, "the run's wait_for_jobs");
    const [first, second] = await callTwice(tool);
    assertFiledOverTheDisk({ data: run.data, agentId: AGENT, runId: RUN, disk, key: RUN_KEY, first, second });
  });
}

test("Mode 2, a run's own process (its runner's MCP, heldFor), its computer mounting the run's folder: the same, through the computer", { timeout: 120_000 }, async (t) => {
  const { fake, register } = await fakeFal(t);
  const disk = new FakeArchilDisk();
  const run = await mode2Run(t, { disk, mcp: MCP(fake, register) });
  strayFolder(run.data, AGENT, RUN);
  const revision = { kind: "agentic", body: { instructions: "Answer.", tools: ["read", "write", ...GRANTS], computers: [{ kind: "sandbox", provider: "e2b" }], toolSettings: ALLOWED }, mcpPin: PIN(fake.url) };
  const reads = { claim: { runId: RUN, epoch: 1 }, run: { agentId: AGENT, revisionId: "rev-1", signInHanded: null }, launch: { input: { content: "Do the thing." } }, revision, claimed: {} };
  const side = host.heldFor(run.deps, reads, heldRedactor((text) => text), () => {});
  t.after(() => side.release());
  const mcp = await side.held.mcp({ appendRoot: async () => {} });
  const got = await side.held.computer({ hadComputer: async () => false });
  assert.equal(got?.computer?.kind, "sandbox", "the runner claimed the run's computer");
  assert.equal(run.mounts.length, 0, "the claim mounted nothing: the sandbox starts at the run's first tool call that uses it");
  // The run's first tool call that uses it, in the run's process, makes it through its runner.
  await bookedIn({ call: "toolu_first", pause: async () => {} }, () => got.computer.lazy.make());
  assert.equal(run.mounts.length, 1, "it mounts the run's folder");
  const tool = mcp?.tools.find((one) => one.catalog === "mcp:fal/wait_for_jobs");
  assert.ok(tool, "the run's wait_for_jobs");
  const [first, second] = await callTwice(tool);
  assertFiledThroughTheComputer({ data: run.data, agentId: AGENT, runId: RUN, scratch: run.scratch, disk, first, second });
});

test("Mode 2, a run's own process (its runner's MCP, heldFor), no computer: the MCP files over the disk's file API, a fal result by its create, nothing in this machine's folder", { timeout: 120_000 }, async (t) => {
  const { fake, register } = await fakeFal(t);
  const { store } = await storeOn(t);
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "mode2-mcp-evidence-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const DISK = { diskId: "dsk-0000000000000001", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
  await saveArchilSettings(store, DISK);
  await storeAgentDisk(store, "agent-own", { diskId: DISK.diskId });
  await store.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-api-0001"));
  await register(store);
  const revision = { kind: "agentic", body: { instructions: "Answer.", tools: GRANTS, toolSettings: ALLOWED }, mcpPin: PIN(fake.url) };
  await store.agents.create({ id: "agent-own", name: "Own" }, { id: "rev-own", ...revision });
  await store.runs.create({ id: "run-own", agentId: "agent-own", revisionId: "rev-own" });
  const disk = new FakeArchilDisk();
  const control = archilControlFetch();
  strayFolder(data, "agent-own", "run-own");
  const deps = { store, sealKey: SEAL_KEY, env: {}, data, mcpLoopback: true, makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch } };
  const reads = { claim: { runId: "run-own", epoch: 1 }, run: { agentId: "agent-own", revisionId: "rev-own", signInHanded: null }, launch: { input: { content: "Hello." } }, revision, claimed: {} };
  const side = host.heldFor(deps, reads, heldRedactor((text) => text), () => {});
  t.after(() => side.release());
  const mcp = await side.held.mcp({ appendRoot: async () => {} });
  const tool = mcp?.tools.find((one) => one.catalog === "mcp:fal/wait_for_jobs");
  assert.ok(tool, "the run's wait_for_jobs");
  const [first, second] = await callTwice(tool);
  assertFiledOverTheDisk({ data, agentId: "agent-own", runId: "run-own", disk, key: runKey("agent-own", "run-own"), first, second });
});

test("Mode 1, a run's own process (its runner's MCP, heldFor): the MCP files in the run's folder on this machine, as it did before, a fal result included", { timeout: 120_000 }, async (t) => {
  const { fake, register } = await fakeFal(t);
  const { store } = await storeOn(t);
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "mode1-mcp-evidence-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  await register(store);
  const revision = { kind: "agentic", body: { instructions: "Answer.", tools: GRANTS, toolSettings: ALLOWED }, mcpPin: PIN(fake.url) };
  await store.agents.create({ id: "agent-own", name: "Own" }, { id: "rev-own", ...revision });
  await store.runs.create({ id: "run-own", agentId: "agent-own", revisionId: "rev-own" });
  const deps = { store, sealKey: SEAL_KEY, env: {}, data, mcpLoopback: true };
  const reads = { claim: { runId: "run-own", epoch: 1 }, run: { agentId: "agent-own", revisionId: "rev-own", signInHanded: null }, launch: { input: { content: "Hello." } }, revision, claimed: {} };
  // The run's folder, as the run's process makes it when it opens its Mode 1 Workspace (run-workspace.ts).
  mkdirSync(runFolder(data, "agent-own", "run-own"), { recursive: true, mode: 0o700 });
  const side = host.heldFor(deps, reads, heldRedactor((text) => text), () => {});
  t.after(() => side.release());
  const mcp = await side.held.mcp({ appendRoot: async () => {} });
  const tool = mcp?.tools.find((one) => one.catalog === "mcp:fal/wait_for_jobs");
  assert.ok(tool, "the run's wait_for_jobs");
  const [first, second] = await callTwice(tool);
  assert.equal(first.text, JSON.stringify(JOB), "the model reads fal's answer byte for byte");
  assert.match(second.text, /the whole answer is in the run's files at evidence\/mcp\/fal\//);
  const local = runFolder(data, "agent-own", "run-own");
  const filed = readdirSync(join(local, "evidence", "mcp", "fal"));
  assert.equal(filed.length, 1, JSON.stringify(filed));
  assert.equal(readFileSync(join(local, "evidence", "mcp", "fal", filed[0]), "utf8"), LONG, "the whole answer, in the run's folder");
  assert.deepEqual(JSON.parse(readFileSync(join(local, "evidence", "fal", `${ID}.json`), "utf8")), RESULT, "fal's result, in the run's folder");
});

test("Mode 2, a run's own process, no computer: its MCP opens the run's disk Workspace at the first answer that files something, once, and a claim whose MCP files nothing opens none", { timeout: 120_000 }, async (t) => {
  const { fake, register } = await fakeFal(t);
  const { store } = await storeOn(t);
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "mode2-mcp-lazy-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const DISK = { diskId: "dsk-0000000000000001", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
  await saveArchilSettings(store, DISK);
  await storeAgentDisk(store, "agent-own", { diskId: DISK.diskId });
  await store.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-api-0001"));
  await register(store);
  const revision = { kind: "agentic", body: { instructions: "Answer.", tools: GRANTS, toolSettings: ALLOWED }, mcpPin: PIN(fake.url) };
  await store.agents.create({ id: "agent-own", name: "Own" }, { id: "rev-own", ...revision });
  await store.runs.create({ id: "run-own", agentId: "agent-own", revisionId: "rev-own" });
  const key = runKey("agent-own", "run-own");
  strayFolder(data, "agent-own", "run-own");
  const control = archilControlFetch();
  const claimOn = (disk) => {
    const deps = { store, sealKey: SEAL_KEY, env: {}, data, mcpLoopback: true, makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch } };
    const reads = { claim: { runId: "run-own", epoch: 1 }, run: { agentId: "agent-own", revisionId: "rev-own", signInHanded: null }, launch: { input: { content: "Hello." } }, revision, claimed: {} };
    return host.heldFor(deps, reads, heldRedactor((text) => text), () => {});
  };
  /** The disk's calls under the run's folder, and how many times its Workspace was opened (each open lists its root). */
  const underTheRun = (disk) => disk.calls.filter((call) => [call.key, call.prefix].some((at) => typeof at === "string" && (at === key || at.startsWith(`${key}/`))));
  const opens = (disk) => disk.calls.filter((call) => call.op === "listPage" && call.prefix === key && call.recursive === false && call.token === undefined).length;

  // A claim whose MCP is made and let go with no call: nothing on the run's disk is touched for it.
  const idle = new FakeArchilDisk();
  const quiet = claimOn(idle);
  assert.ok(await quiet.held.mcp({ appendRoot: async () => {} }), "the claim's MCP is made");
  await quiet.release();
  assert.deepEqual(underTheRun(idle), [], "a claim whose MCP files nothing opens no Workspace on the run's disk");

  // A claim whose MCP files twice (a fal result it can't file there, then a long answer): opened at the first, once.
  const disk = new FakeArchilDisk();
  const side = claimOn(disk);
  t.after(() => side.release());
  const mcp = await side.held.mcp({ appendRoot: async () => {} });
  assert.deepEqual(underTheRun(disk), [], "nothing is opened before a call");
  const tool = mcp?.tools.find((one) => one.catalog === "mcp:fal/wait_for_jobs");
  assert.ok(tool, "the run's wait_for_jobs");
  const [first, second] = await callTwice(tool);
  assert.equal(opens(disk), 1, "the run's disk Workspace is opened once for both answers");
  assertFiledOverTheDisk({ data, agentId: "agent-own", runId: "run-own", disk, key, first, second });
});

/** A Mode 2 run's own process with no computer, over a fresh store whose fal MCP answers `answers`: `claimOn(disk)` makes
 *  its runner's side (heldFor) over the Archil fake `disk`. */
async function ownMode2(t, answers) {
  const { fake, register } = await fakeFal(t, answers);
  const { store } = await storeOn(t);
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "mode2-mcp-release-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const DISK = { diskId: "dsk-0000000000000001", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
  await saveArchilSettings(store, DISK);
  await storeAgentDisk(store, "agent-own", { diskId: DISK.diskId });
  await store.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(SEAL_KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-api-0001"));
  await register(store);
  const revision = { kind: "agentic", body: { instructions: "Answer.", tools: GRANTS, toolSettings: ALLOWED }, mcpPin: PIN(fake.url) };
  await store.agents.create({ id: "agent-own", name: "Own" }, { id: "rev-own", ...revision });
  await store.runs.create({ id: "run-own", agentId: "agent-own", revisionId: "rev-own" });
  strayFolder(data, "agent-own", "run-own");
  const control = archilControlFetch();
  const claimOn = (disk) => host.heldFor(
    { store, sealKey: SEAL_KEY, env: {}, data, mcpLoopback: true, makeArchilDisk: () => disk, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch } },
    { claim: { runId: "run-own", epoch: 1 }, run: { agentId: "agent-own", revisionId: "rev-own", signInHanded: null }, launch: { input: { content: "Hello." } }, revision, claimed: {} },
    heldRedactor((text) => text),
    () => {},
  );
  return { claimOn, key: runKey("agent-own", "run-own"), data };
}

/** A disk whose first listing of `key` (the open's root check) waits until `open()`; `reached` settles when it is asked. */
function gatedDisk(key) {
  const disk = new FakeArchilDisk();
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  let reach;
  const reached = new Promise((resolve) => (reach = resolve));
  const list = disk.listPage.bind(disk);
  let held = false;
  disk.listPage = async (prefix, options = {}) => {
    if (!held && prefix === key && !options.recursive) {
      held = true;
      reach();
      await gate;
    }
    return list(prefix, options);
  };
  return { disk, open: () => open(), reached };
}

/** The claim's disk Workspace's spill sweeps: one at its open, one at its end. */
const sweepsOf = (disk, key) => disk.calls.filter((call) => call.op === "listPage" && call.recursive === true && call.prefix === `${spillFolderOf(key)}/`).length;
/** What was put under the run's evidence folder. */
const evidencePuts = (disk, key) => disk.calls.filter((call) => call.op === "putObject" && call.key.startsWith(`${key}/evidence/`)).map((call) => call.key);
const LONG_ONLY = [{ content: [{ type: "text", text: LONG }] }];

test("Mode 2, a run's own process: a disk Workspace whose open is still running when the claim lets go is let go with it, and the filing that opened it writes nothing", { timeout: 120_000 }, async (t) => {
  const { claimOn, key } = await ownMode2(t, LONG_ONLY);
  const { disk, open, reached } = gatedDisk(key);
  const side = claimOn(disk);
  const mcp = await side.held.mcp({ appendRoot: async () => {} });
  const tool = mcp?.tools.find((one) => one.catalog === "mcp:fal/wait_for_jobs");
  assert.ok(tool, "the run's wait_for_jobs");
  const paid = await toolLedger(5);
  const call = bookedIn({ call: "c1", paid }, () => tool.call({}, { callId: "c1", signal: new AbortController().signal, attempt: 0 })).catch((error) => ({ error }));
  await reached;
  const released = side.release();
  open();
  await released;
  const answer = await call;
  assert.equal(sweepsOf(disk, key), 2, `the claim's Workspace, its open still running at the release, is ended with it: its open's sweep, then its end's: ${JSON.stringify(disk.calls.map((c) => [c.op, c.prefix ?? c.key]))}`);
  assert.deepEqual(evidencePuts(disk, key), [], "the filing whose open outlived the claim writes nothing on the run's disk");
  if (!answer.error) assert.doesNotMatch(answer.text, /the whole answer is in the run's files/, "and says nothing was saved");
});

test("Mode 2, a run's own process, no computer: the MCP files mid-run on the claim's one Workspace, opened at its inputs, so it sweeps no spill folder and an exec of the run's keeps its spill files", { timeout: 120_000 }, async (t) => {
  const { claimOn, key, data } = await ownMode2(t);
  const disk = new FakeArchilDisk();
  const side = claimOn(disk);
  t.after(() => side.release());
  // The claim's Workspace opened at its inputs, before the run's process starts: its one start sweep.
  await side.inputs();
  assert.equal(sweepsOf(disk, key), 1, "the claim's start sweep");
  // A command the run's process is running on the claim's Workspace (the archil answer's): its output spill file, still
  // to be read back.
  const inFlight = `${spillFolderOf(key)}/exec-in-flight.out`;
  await disk.putObject(inFlight, Buffer.from("the command's output"));
  const mcp = await side.held.mcp({ appendRoot: async () => {} });
  const tool = mcp?.tools.find((one) => one.catalog === "mcp:fal/wait_for_jobs");
  assert.ok(tool, "the run's wait_for_jobs");
  const [first, second] = await callTwice(tool);
  assertFiledOverTheDisk({ data, agentId: "agent-own", runId: "run-own", disk, key, first, second });
  assert.equal(Buffer.from(disk.files.get(inFlight) ?? []).toString("utf8"), "the command's output", "the in-flight command's spill file is still there");
  assert.equal(sweepsOf(disk, key), 1, `no sweep of the run's spill folder at the filing: ${JSON.stringify(disk.calls.map((c) => [c.op, c.prefix ?? c.key]))}`);
  assert.equal(disk.calls.filter((call) => call.op === "listPage" && call.prefix === key && call.recursive === false && call.token === undefined).length, 1, "and no second open of the run's folder");
});

// The claim's release lets its MCP go first, which stops a call that comes after it, so this pins the whole path; the
// Workspace's own refusal after its release is pinned in run-workspace-on-use.test.mjs, where the open is held by hand.
test("Mode 2, a run's own process: once the claim has let go, its MCP's call opens no disk Workspace", { timeout: 120_000 }, async (t) => {
  const { claimOn, key } = await ownMode2(t, LONG_ONLY);
  const disk = new FakeArchilDisk();
  const side = claimOn(disk);
  const mcp = await side.held.mcp({ appendRoot: async () => {} });
  const tool = mcp?.tools.find((one) => one.catalog === "mcp:fal/wait_for_jobs");
  assert.ok(tool, "the run's wait_for_jobs");
  await side.release();
  const paid = await toolLedger(5);
  const answer = await bookedIn({ call: "c1", paid }, () => tool.call({}, { callId: "c1", signal: new AbortController().signal, attempt: 0 })).catch((error) => ({ error }));
  assert.ok(answer.error || !/the whole answer is in the run's files/.test(answer.text), "and nothing is said to be saved");
  assert.equal(disk.calls.filter((call) => call.op === "listPage" && call.prefix === key).length, 0, `nothing is opened on the run's disk after the claim let go: ${JSON.stringify(disk.calls.map((c) => [c.op, c.prefix ?? c.key]))}`);
  assert.deepEqual(evidencePuts(disk, key), [], "nothing is written there");
});
