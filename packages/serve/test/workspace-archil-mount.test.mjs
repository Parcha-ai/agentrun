// An Archil Workspace in a computer: mountSpec() names exactly the disk, region and run folder (runKey) that the
// computer module's read-back gives back for it, held exclusively under the claim's epoch, so the two compare equal.
// attach() goes through the shared attach path (attach.ts checkReadBack and attachedWorkspace) with the check the claim
// builds, { readBackOf, epoch: claim.epoch }: only that exact read-back is taken, held exclusively and under the claim's
// own epoch. The disk token is never asked for by attach and never in an error.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readBackOf as copyReadBackOf } from "@parcha/agentrun-computer";
import { archilWorkspace, openRunWorkspace, runKey, WorkspaceError } from "../dist/workspace/index.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { readBackOf } from "./fixtures/archil-readback.mjs";
/** A redactor that holds no value: what the Mode 2 Workspace writes goes as it is (held-files.ts). */
const KEEP_FILES = Object.defineProperty((text) => text, "heldValues", { value: () => [] });

const AGENT = "acme";
const RUN = "r1";
const REGION = "aws-us-east-1";
const TOKEN = "fake-test-key-disk-token-0001";
const EPOCH = 7;
/** The check the claim builds: the computer module's read-back, and the claim's epoch. */
const CHECK = { readBackOf, epoch: EPOCH };

const mounted = (disk, extra = {}) => {
  let asked = 0;
  const workspace = archilWorkspace(disk, runKey(AGENT, RUN), { region: REGION, mountToken: async () => { asked++; return TOKEN; }, ...extra });
  return { workspace, asked: () => asked };
};

/** A computer whose read-back is `back` (the computer module's answer for what it mounts at /workspace). */
const computerWith = (back) => {
  const methods = [];
  return {
    id: "computer-1",
    client: { call: async (method) => { methods.push(method); return { ok: false, error: { message: "not used" } }; } },
    readBack: async () => { methods.push("readBack"); return { ok: true, value: back }; },
    methods,
  };
};

test("archil mountSpec: the disk's id, its region, the run's folder as runKey, and the token from its function, asked once", async () => {
  const disk = new FakeArchilDisk();
  const { workspace, asked } = mounted(disk);
  assert.deepEqual(await workspace.mountSpec(), { kind: "archil", disk: disk.id, region: REGION, folder: runKey(AGENT, RUN), token: TOKEN });
  assert.equal(asked(), 1);
});

test("archil mountSpec: the computer module's read-back of it is exactly { disk, region, folder: runKey, exclusive, epoch }", async () => {
  const disk = new FakeArchilDisk();
  const { workspace } = mounted(disk);
  assert.deepEqual(readBackOf(await workspace.mountSpec(), EPOCH), { kind: "archil", disk: disk.id, region: REGION, folder: runKey(AGENT, RUN), exclusive: true, epoch: EPOCH });
});

test("archil mountSpec: with no epoch (or one that is not an epoch) the computer module reads it back as { other }, and attach refuses it", async () => {
  const disk = new FakeArchilDisk();
  const { workspace } = mounted(disk);
  const spec = await workspace.mountSpec();
  for (const epoch of [undefined, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const back = readBackOf(spec, epoch);
    assert.deepEqual(Object.keys(back), ["other"], String(epoch));
    assert.match(back.other, new RegExp(`^an Archil mount of ${disk.id}:/${runKey(AGENT, RUN)} with no epoch to read it back under \\(an epoch must be a whole number`));
    assert.ok(!back.other.includes(TOKEN));
  }
  const exact = { kind: "archil", disk: disk.id, region: REGION, folder: runKey(AGENT, RUN), exclusive: true, epoch: EPOCH };
  await assert.rejects(workspace.attach(computerWith(exact), { readBackOf }), (error) => error instanceof WorkspaceError && error.code === "REFUSED" && !error.message.includes(TOKEN));
});

test("archil attach: through the shared path, the exact read-back is accepted without asking for the token", async () => {
  const disk = new FakeArchilDisk();
  const { workspace, asked } = mounted(disk);
  const computer = computerWith({ kind: "archil", disk: disk.id, region: REGION, folder: runKey(AGENT, RUN), exclusive: true, epoch: EPOCH });
  const attached = await workspace.attach(computer, CHECK);
  assert.equal(typeof attached.read, "function");
  assert.deepEqual(computer.methods, ["readBack"], "only the read-back was asked for");
  assert.equal(asked(), 0, "attach needs no token: the read-back never holds one");
});

test("archil attach: a read-back of another folder, region or disk, or a mount it never makes, is refused without the token", async () => {
  const disk = new FakeArchilDisk();
  const { workspace } = mounted(disk);
  const exact = { kind: "archil", disk: disk.id, region: REGION, folder: runKey(AGENT, RUN), exclusive: true, epoch: EPOCH };
  const cases = [
    { ...exact, folder: `/${runKey(AGENT, RUN)}` },
    { ...exact, folder: `agents/${AGENT}/home` },
    { ...exact, folder: runKey(AGENT, "r2") },
    { ...exact, region: "aws-us-west-2" },
    { ...exact, disk: "dsk-0000000000000002" },
    { other: "a mount the computer module never makes" },
  ];
  for (const back of cases) {
    await assert.rejects(
      workspace.attach(computerWith(back), CHECK),
      (error) => error instanceof WorkspaceError && error.code === "REFUSED" && !error.message.includes(TOKEN),
      JSON.stringify(back),
    );
  }
});

test("archil attach: a read-back not held exclusively, under any other epoch than the claim's, or with no hold or epoch, is refused in words without the token", async () => {
  const disk = new FakeArchilDisk();
  const { workspace } = mounted(disk);
  const exact = { kind: "archil", disk: disk.id, region: REGION, folder: runKey(AGENT, RUN), exclusive: true, epoch: EPOCH };
  const { exclusive: _exclusive, epoch: _epoch, ...bare } = exact;
  const cases = [
    [{ ...exact, exclusive: false }, /not exclusive/],
    [{ ...exact, epoch: EPOCH - 1 }, new RegExp(`under epoch ${EPOCH - 1}`)],
    [{ ...exact, epoch: EPOCH + 1 }, new RegExp(`under epoch ${EPOCH + 1}`)],
    [bare, new RegExp(`not ${disk.id}:/${runKey(AGENT, RUN)} in ${REGION}, exclusive under epoch ${EPOCH}`)],
  ];
  for (const [back, words] of cases) {
    await assert.rejects(
      workspace.attach(computerWith(back), CHECK),
      (error) => error instanceof WorkspaceError && error.code === "REFUSED" && words.test(error.message) && !error.message.includes(TOKEN),
      JSON.stringify(back),
    );
  }
});

test("archil mountSpec and attach: a workspace made without a region or a token function is refused in words", async () => {
  const disk = new FakeArchilDisk();
  for (const options of [{}, { region: REGION }, { mountToken: async () => TOKEN }]) {
    const workspace = archilWorkspace(disk, runKey(AGENT, RUN), options);
    await assert.rejects(workspace.mountSpec(), (error) => error instanceof WorkspaceError && error.code === "REFUSED" && /region and its disk token/.test(error.message));
    await assert.rejects(workspace.attach(computerWith({ other: "x" }), CHECK), (error) => error instanceof WorkspaceError && error.code === "REFUSED");
  }
});

test("archil mountSpec through the run's Workspace: the region from the claim and the run's minted mount credential; none kept, none minted, no mount", async () => {
  const disk = new FakeArchilDisk();
  const claim = { disk, region: REGION, image: undefined, secrets: new Set(), release() {} };
  const run = await openRunWorkspace({ mode: 2, redact: KEEP_FILES, agentId: AGENT, runId: RUN, archil: { ...claim, token: async () => TOKEN }, log: () => {} });
  assert.deepEqual(await run.workspace.mountSpec(), { kind: "archil", disk: disk.id, region: REGION, folder: runKey(AGENT, RUN), token: TOKEN });
  const unminted = await openRunWorkspace({ mode: 2, redact: KEEP_FILES, agentId: AGENT, runId: RUN, archil: claim, log: () => {} });
  // It fails closed: still the Archil Workspace (never a fallback to a local run folder), and its mount refused in its own
  // words, with no token from anywhere (no disk token is kept to fall back on).
  await unminted.workspace.write("probe.txt", "on the disk");
  assert.equal(Buffer.from(disk.files.get(`${runKey(AGENT, RUN)}/probe.txt`) ?? []).toString("utf8"), "on the disk", "no local run folder in its place: it writes to the disk");
  await assert.rejects(unminted.workspace.mountSpec(), (error) => error instanceof WorkspaceError && error.code === "REFUSED" && /an Archil Workspace goes in a computer only when/.test(error.message));
});

test("archil attach across the run channel: the run's process hands its check to the runner's Workspace, whose readBackOf answers there as a promise, and the exact read-back is still accepted", async () => {
  // A run's own process (run-child.ts) attaches the runner's Workspace (held.ts archil) to its computer with the check
  // it made (computerHere: { readBackOf, epoch }). Over the channel the check's readBackOf is a handle, so on the
  // runner's side calling it gives a promise: the expected read-back must be awaited, or it reads as
  // "undefined:/undefined in undefined" and every Mode 2 run is refused (v0.1.0-beta.46).
  const { duplexPair } = await import("node:stream");
  const { Channel } = await import("../dist/runner/run-channel.js");
  const [a, b] = duplexPair();
  const runner = new Channel(a);
  const child = new Channel(b);
  try {
    const disk = new FakeArchilDisk();
    const { workspace } = mounted(disk);
    runner.expose("held", (method) => {
      if (method === "archil") return { workspace };
      throw new Error(`no ${method}`);
    });
    const { workspace: there } = await child.call("held", "archil", []);
    const exact = { kind: "archil", disk: disk.id, region: REGION, folder: runKey(AGENT, RUN), exclusive: true, epoch: EPOCH };
    const attached = await there.attach(computerWith(exact), CHECK);
    assert.equal(typeof attached.read, "function", "the attached Workspace comes back");
    await assert.rejects(there.attach(computerWith({ ...exact, epoch: EPOCH + 1 }), CHECK), (error) => error.code === "REFUSED" && /not .*runs.* in aws-us-east-1, exclusive under epoch 7/.test(error.message) && !error.message.includes("undefined"), "another epoch is still refused, in words naming the expected folder");
  } finally {
    runner.close();
    child.close();
  }
});

test("archil attach: only a copied folder's command past its limit answers before its end is seen; a mounted folder's waits for it", { timeout: 60_000 }, async () => {
  /** A command with a limit of 500 ms whose end the computer says 8 seconds after its start; a wait for it asked before
   *  that fails. */
  const run = async (back, check) => {
    const disk = new FakeArchilDisk();
    const lines = [];
    const { workspace } = mounted(disk, { tell: { runId: RUN, log: (line) => void lines.push(line) } });
    let over = false;
    let end;
    const ended = new Promise((resolve) => { end = () => { over = true; resolve(); }; });
    const ok = (value) => ({ ok: true, value });
    const answers = {
      "process.start": async () => ok({ id: "p1", pid: 42 }),
      "process.signal": async () => ok({}),
      "process.read": async () => (await ended, ok({ data: "", nextOffset: 0, dropped: 0, exited: true, size: 0 })),
      "process.list": async () => ok({ processes: [], truncated: false, next: 0 }),
      "process.wait": async () => (over ? ok({ running: false, exitCode: null, signal: "KILL" }) : { ok: false, error: { code: "gone", message: "the computer went away" } }),
    };
    const client = { call: (method) => answers[method](), close: () => {} };
    const attached = await workspace.attach({ id: "computer-1", client, readBack: async () => ok(back(disk)) }, check);
    const from = Date.now();
    const timer = setTimeout(end, 8_000);
    const done = await attached.exec(["sleep", "300"], { env: {}, timeoutMs: 500 });
    const took = Date.now() - from;
    await new Promise((resolve) => setTimeout(resolve, 100));
    clearTimeout(timer);
    end();
    return { took, signal: done.signal, timedOut: done.timedOut, note: done.note, lines };
  };
  const [copy, mount] = await Promise.all([
    run(() => ({ kind: "sync", epoch: EPOCH }), { readBackOf: copyReadBackOf, epoch: EPOCH, sync: true }),
    run((disk) => ({ kind: "archil", disk: disk.id, region: REGION, folder: runKey(AGENT, RUN), exclusive: true, epoch: EPOCH }), CHECK),
  ]);
  assert.ok(mount.took >= 7_900, `a mounted folder answered after ${mount.took} ms, before the command's end`);
  assert.deepEqual([mount.signal, mount.timedOut, mount.note, mount.lines], ["SIGKILL", true, undefined, []]);
  assert.ok(copy.took < 7_500, `a copied folder answered after ${copy.took} ms`);
  assert.deepEqual([copy.signal, copy.timedOut], [null, true]);
  assert.match(copy.note, /has not confirmed that it ended/);
  assert.equal(copy.lines.length, 1, "what the wait behind the answer met is said on the run's log");
  assert.match(copy.lines[0], new RegExp(` event=command_end_sync_failed run=${RUN} code=gone level=warn$`));
});
