// A Mode 2 claim opens its run's Archil Workspace once (run-child-host.ts heldFor): the inputs the runner places before the
// run's process starts, the archil answer the process holds by handle, the computer answer and the MCP's filing all use
// the one Workspace, opened at the first of them. So a claim makes one ensureRoot (the run's folder, a list and perhaps a
// put) and one start sweep of the exec spill folder before the run's first message, and one end sweep at its release.
// The start sweep is what clears the spill of a lost earlier claim: each claim opens its own Workspace and sweeps at its
// own start. A Mode 1 claim makes no Archil call at all.
//
// Counted on ArchilWorkspace's own ensureRoot and sweep, over the in-memory disk and the control fake: no call leaves
// this machine.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { archilControlFetch } from "./archil-control-fake.mjs";

const host = await import("../dist/runner/run-child-host.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { saveArchilSettings, storeAgentDisk } = await import("../dist/archil-settings.js");
const { ARCHIL_API_KEY_ROW, archilWorkspace } = await import("../dist/workspace/index.js");
const { runKey } = await import("../dist/workspace/paths.js");
const { keptKeyOf } = await import("../dist/workspace/computer-kept.js");
const { sealColumn, sealedAt } = await import("../dist/store/seal.js");

const KEY = randomBytes(32);
const AGENT = "agent-once";
const RUN = "run-once";
const DISK = { diskId: "dsk-0000000000000002", region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
const SPILL = `${runKey(AGENT, RUN).slice(0, -"/work".length)}/exec-out`;

/** Every ensureRoot and sweep an ArchilWorkspace makes while the test runs, with the Workspace that made it. */
function countOpens(t) {
  const proto = Object.getPrototypeOf(archilWorkspace(new FakeArchilDisk(), "count/work"));
  const seen = [];
  for (const op of ["ensureRoot", "sweep"]) {
    const own = proto[op];
    proto[op] = function (...args) {
      seen.push({ op, ws: this });
      return own.apply(this, args);
    };
    t.after(() => { proto[op] = own; });
  }
  const count = (op) => seen.filter((one) => one.op === op).length;
  return { seen, count, handles: () => new Set(seen.map((one) => one.ws)).size };
}

/** A runner's store and deps; Mode 2 (`archil`) with the agent's disk on the in-memory fake, else Mode 1. */
async function runnerOn(t, { archil = true } = {}) {
  const { store } = await storeOn(t);
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "archil-once-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const disk = new FakeArchilDisk();
  disk.id = DISK.diskId;
  const control = archilControlFetch();
  let disks = 0;
  if (archil) {
    await saveArchilSettings(store, DISK);
    await storeAgentDisk(store, AGENT, { diskId: DISK.diskId });
    await store.sealedKeys.put(ARCHIL_API_KEY_ROW, sealColumn(KEY, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), "fake-test-key-api-0002"));
  }
  const given = [];
  const asked = [];
  const deps = {
    store, sealKey: KEY, env: {}, data,
    makeArchilDisk: () => (disks += 1, disk),
    mountControl: { baseUrl: control.baseUrl, fetch: control.fetch },
    computerForClaim: async (_claim, _store, computerDeps) => (given.push(computerDeps.workspace), asked.push(computerDeps), { release: async () => {} }),
  };
  const claimOf = (epoch, launch = { input: { content: "Hello." } }, startedAt = undefined) => {
    const reads = { claim: { runId: RUN, epoch }, run: { agentId: AGENT, revisionId: "rev-once", signInHanded: null, startedAt }, launch, revision: { kind: "agentic", body: {} }, claimed: {} };
    return host.heldFor(deps, reads, heldRedactor((text) => text), () => {});
  };
  return { store, disk, control, data, claimOf, given, asked, disks: () => disks };
}

/** What a claim does before its run's first message: the inputs, then its process's archil and computer asks. */
async function toFirstMessage(side) {
  await side.inputs();
  const archil = await side.held.archil();
  await side.held.computer({ hadComputer: async () => false });
  return archil;
}

test("a Mode 2 claim opens its run's Archil Workspace once: one ensureRoot and one sweep before the first message, one end sweep at its release", async (t) => {
  const counted = countOpens(t);
  const runner = await runnerOn(t);
  const side = runner.claimOf(1);
  await toFirstMessage(side);
  // The run's folder ensured once per claim, its exec spill folder swept once at the claim's start, by one Workspace for
  // the inputs, the archil answer and the computer answer.
  assert.deepEqual({ ensureRoot: counted.count("ensureRoot"), sweep: counted.count("sweep"), handles: counted.handles() }, { ensureRoot: 1, sweep: 1, handles: 1 });
  await side.release();
  // The release ensures nothing and sweeps once, at the run's end.
  assert.deepEqual({ ensureRoot: counted.count("ensureRoot"), sweep: counted.count("sweep") }, { ensureRoot: 1, sweep: 2 });
  await side.release();
  assert.equal(counted.count("sweep"), 2, "a second release sweeps nothing");
});

test("one Workspace, two holders: the run's process's handle refuses the mount credential, the computer's mints the run's", async (t) => {
  const runner = await runnerOn(t);
  const side = runner.claimOf(1);
  t.after(() => side.release());
  const archil = await toFirstMessage(side);
  const own = await archil.workspace.mountSpec().then((spec) => ({ spec }), (error) => ({ error }));
  assert.equal(own.error?.code, "REFUSED", `the run's process got a mount spec${own.spec?.token ? " with a token" : ""}`);
  assert.equal(runner.given.length, 1, "the computer answer was asked once");
  const mount = await runner.given[0].mountSpec();
  assert.equal(mount.kind, "archil");
  assert.equal(mount.folder, runKey(AGENT, RUN));
  assert.ok(runner.control.accepts(DISK.diskId, mount.token), "the computer's mount holds the run's minted credential");
  await archil.workspace.write("notes/a.txt", "from the run's process");
  assert.equal(Buffer.from(await runner.given[0].read("notes/a.txt")).toString(), "from the run's process", "the two holders see the one folder");
});

test("a Mode 1 claim makes no Archil call", async (t) => {
  const counted = countOpens(t);
  const runner = await runnerOn(t, { archil: false });
  const side = runner.claimOf(1);
  const archil = await toFirstMessage(side);
  await side.release();
  assert.equal(archil, undefined, "no archil answer");
  assert.equal(counted.seen.length, 0, "no ensureRoot, no sweep");
  assert.equal(runner.disks(), 0, "no disk made");
  assert.deepEqual(runner.disk.calls, [], "no call on the disk");
  assert.deepEqual(runner.control.requests, [], "no call on Archil's control API");
});

test("a computer held with no agent on a Mode 2 server claims no Archil disk, yet its computer is handed the server's Archil region (an Archil sandbox needs it)", async (t) => {
  const { NO_AGENT } = await import("../dist/computer-held.js");
  const counted = countOpens(t);
  const runner = await runnerOn(t);
  const side = runner.claimOf(1, { input: { content: "hold it" }, hold: { minutes: 30, refused: NO_AGENT, agent: false } });
  const archil = await toFirstMessage(side);
  await side.release();
  assert.equal(archil, undefined, "no archil answer");
  assert.equal(runner.disks(), 0, "no disk made");
  assert.deepEqual(runner.control.requests, [], "no call on Archil's control API");
  assert.equal(counted.seen.length, 0, "no Archil Workspace opened");
  assert.equal(runner.asked.length, 1);
  const [computerDeps] = runner.asked;
  assert.deepEqual([computerDeps.mode, computerDeps.noFolder, computerDeps.settings?.archilRegion, "mountDisk" in computerDeps], [1, true, DISK.region, false], "Mode 1, no folder, the server's Archil region, no disk");
});

test("a lost claim's spill is swept at the next claim's start, and each claim opens its own Workspace", async (t) => {
  const counted = countOpens(t);
  const runner = await runnerOn(t);
  const lost = runner.claimOf(1);
  t.after(() => lost.release());
  const first = await toFirstMessage(lost);
  // An exec of the lost claim's that never cleaned up; the claim is lost, so it never releases.
  runner.disk.files.set(`${SPILL}/killed.out`, Buffer.from("left by the lost claim"));
  runner.disk.dirs.add(SPILL);
  const next = runner.claimOf(2);
  t.after(() => next.release());
  const second = await toFirstMessage(next);
  // Each claim ensures the run's folder once and sweeps once at its start, each on its own Workspace.
  assert.deepEqual({ ensureRoot: counted.count("ensureRoot"), sweep: counted.count("sweep"), handles: counted.handles() }, { ensureRoot: 2, sweep: 2, handles: 2 });
  assert.notEqual(counted.seen.find((one) => one.op === "sweep").ws, counted.seen.findLast((one) => one.op === "sweep").ws, "the next claim's sweep is its own Workspace's");
  assert.deepEqual([...runner.disk.files.keys()].filter((key) => key.startsWith(`${SPILL}/`)), [], "the lost claim's spill is gone");
  assert.notEqual(first.workspace, second.workspace, "the run's process of each claim holds its own claim's handle");
  assert.notEqual(runner.given[0], runner.given[1], "and so does each claim's computer");
});

test("a fresh run's inputs, on a disk that makes no parent for a put: the folder its open made is not looked in, and a later claim looks before it writes", async (t) => {
  const runner = await runnerOn(t);
  runner.disk.parentless = true;
  runner.disk.pageSize = 1_000;
  const WORK = runKey(AGENT, RUN);
  for (let cut = WORK.indexOf("/"); cut !== -1; cut = WORK.indexOf("/", cut + 1)) if (WORK.slice(0, cut).split("/").length <= 3) runner.disk.dirs.add(WORK.slice(0, cut));
  const message = `${WORK}/inputs/message.md`;
  const first = runner.claimOf(1);
  t.after(() => first.release());
  await first.inputs();
  const ops = (calls) => calls.map(({ op, key, prefix }) => `${op} ${key ?? prefix}`);
  const fresh = ops(runner.disk.calls);
  assert.equal(Buffer.from(runner.disk.files.get(message)).toString(), "Hello.");
  assert.deepEqual(fresh.filter((call) => call.includes("/inputs")), [`putObject ${WORK}/inputs/`, `putObject ${message}`], fresh.join("\n"));
  assert.equal(fresh.length, 6, fresh.join("\n"));
  runner.disk.files.set(message, Buffer.from("the first claim's"));
  runner.disk.calls.length = 0;
  const next = runner.claimOf(2);
  t.after(() => next.release());
  await next.inputs();
  assert.ok(ops(runner.disk.calls).includes(`listPage ${WORK}/inputs/`), "the later claim looks for the message");
  assert.equal(Buffer.from(runner.disk.files.get(message)).toString(), "the first claim's", "and leaves it as it is");
});

for (const [what, kept, placed] of [["places no inputs: its mount would refuse the write, and they are placed", 1000, false], ["places them where the row is an earlier run's of the same id", 999, true], ["places them where the row says no start", undefined, true]]) {
  test(`a claim of a run whose computer was kept ${what}`, async (t) => {
    const runner = await runnerOn(t);
    const message = `${runKey(AGENT, RUN)}/inputs/message.md`;
    await runner.store.settings.put(keptKeyOf(RUN), { provider: "e2b", kind: "sandbox", id: "c1", name: "c1", epoch: 1, until: Date.now() + 60_000, folder: "archil", ...(kept === undefined ? {} : { started: kept }) });
    const next = runner.claimOf(2, undefined, 1000);
    t.after(() => next.release());
    await next.inputs();
    assert.equal(runner.disk.files.has(message), placed);
  });
}

test("What the server keeps for an agent lies in a folder of its own.", async t => {
  const runner = await runnerOn(t);
  await runner.store.settings.put("archil.server-files." + DISK.diskId, { switched: true });
  const old = SPILL + "/left";
  const next = "server/" + old;
  for (const path of [old, next]) await runner.disk.putObject(path, Buffer.from("data"));
  const side = runner.claimOf(1);
  t.after(() => side.release());
  await toFirstMessage(side);
  assert.ok(runner.disk.files.has(old));
  assert.ok(!runner.disk.files.has(next));
  assert.equal((await runner.given[0].mountSpec()).folder, runKey(AGENT, RUN));
});
