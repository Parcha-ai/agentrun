// A run's scratch folder (its CLI's working directory) swept on the real store's word, under the scratch's hold
// (runner/cli-run-spec.ts sweepScratch and sweepAtStart, store/scratch-hold.ts, runner/scratch-sweep.ts). The store moves
// a run's epoch on by one when the run ends or parks, before the claim's release sweeps, so an epoch above the claim's says
// no later claim holds the scratch: only a runner on the row at that epoch, with its folder laid, does. Rows S1, S1b, S2,
// S3 and S4 were first written in this sweep's security review; they are kept as written there, but for recorded() reading
// the run's row (its epoch and its runner) and the hold each sweep now takes. Every planted file is inert text.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import fsPromises, { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import * as spec from "../dist/runner/cli-run-spec.js";
import { sweepEndedScratch } from "../dist/runner/scratch-sweep.js";
import { queued, storeOn } from "./store-helpers.mjs";

// Read by name, so the file loads and each row fails on its own on a build before the hold (the rows' red run on main).
const { sweepAtStart, sweepScratch } = spec;
const scratchHold = (await import("../dist/store/scratch-hold.js").catch(() => ({ scratchHold: () => undefined }))).scratchHold;

async function laid(t) {
  const top = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "scratch-records-"));
  // A sweep that failed leaves read-only folders: opened again before the rig removes them.
  t.after(async () => {
    execFileSync("chmod", ["-R", "u+rwx", top]);
    await rm(top, { recursive: true, force: true });
  });
  const data = join(top, "data");
  const scratch = join(data, "scratch", "agent-1", "run-1");
  const harnesses = join(scratch, "harness");
  return { top, data, scratch, harnesses, parents: [harnesses, scratch, dirname(scratch)], hold: scratchHold(data, "run-1") };
}

async function plant(scratch) {
  await mkdir(scratch, { recursive: true });
  await writeFile(join(scratch, "opencode.json"), '{"plugin":["./plug.js"]}');
  await writeFile(join(scratch, "plug.js"), "// not-a-secret-canary-1: inert\n");
}

const recordedOf = (store) => () => store.runs.get("run-1");

/** A claim of run-1 with its own folder laid, as a claim's start leaves it. */
async function claimed(store, harnesses, runner = "runner-a") {
  const claim = await store.claim("run-1", runner, { leaseMs: 60_000 });
  await mkdir(join(harnesses, String(claim.epoch), "home"), { recursive: true });
  return claim;
}

// S1: what the loop does. writeEnd (runs.update to a final state) commits before closeSession runs the spec's release,
// so at the sweep the store records E+1 with no runner. harness/<E+1> is no claim's folder: a follow-up claims E+2.
test("S1: a harness/<E+1> planted before the claim's end, the run ended through the real store, keeps nothing: the scratch goes whole", async (t) => {
  const { store } = await storeOn(t);
  const { scratch, harnesses, parents, hold } = await laid(t);
  await queued(store, "run-1");
  const claim = await claimed(store, harnesses);
  const E = claim.epoch;
  await plant(scratch);
  await mkdir(join(harnesses, String(E + 1)), { recursive: true });
  await store.runs.update(claim, { state: "ended", summary: "done" });
  const now = await recordedOf(store)();
  assert.deepEqual([now.epoch, now.runner], [E + 1, null], "the store records E+1 and no runner at the sweep");
  await sweepScratch(harnesses, E, parents, recordedOf(store), hold);
  assert.equal(existsSync(join(scratch, "opencode.json")), false, "the planted opencode.json is swept");
  assert.equal(existsSync(scratch), false, "and the whole scratch with it");
});

// S1b: the same through the release path (a park moves the epoch too).
test("S1b: the same through runs.release (a park), not a final update", async (t) => {
  const { store } = await storeOn(t);
  const { scratch, harnesses, parents, hold } = await laid(t);
  await queued(store, "run-1");
  const claim = await claimed(store, harnesses);
  await plant(scratch);
  await mkdir(join(harnesses, String(claim.epoch + 1)), { recursive: true });
  await store.release(claim, { state: "parked" });
  await sweepScratch(harnesses, claim.epoch, parents, recordedOf(store), hold);
  assert.equal(existsSync(join(scratch, "opencode.json")), false, "the planted opencode.json is swept");
  assert.equal(existsSync(scratch), false, "and the whole scratch with it");
});

// S2: the chain to the next claim. After the claim's end sweep, a follow-up claim's start finds nothing in its cwd.
test("S2: after the claim's end sweep, a follow-up claim's start finds only its own folder in its working directory", async (t) => {
  const { store } = await storeOn(t);
  const { scratch, harnesses, parents, hold } = await laid(t);
  await queued(store, "run-1");
  const claim = await claimed(store, harnesses);
  await plant(scratch);
  await mkdir(join(harnesses, String(claim.epoch + 1)), { recursive: true });
  await store.runs.update(claim, { state: "ended", summary: "done" });
  await sweepScratch(harnesses, claim.epoch, parents, recordedOf(store), hold);
  await store.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
  const next = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  await sweepAtStart(harnesses, next.epoch, recordedOf(store), hold);
  assert.deepEqual(await readdir(scratch), ["harness"], "the follow-up claim's cwd carries nothing planted");
  assert.deepEqual(await readdir(harnesses), [String(next.epoch), "run"], "only its own folders");
  assert.deepEqual(await readdir(join(harnesses, "run")), [], "laid empty");
});

/** Each claim of the run as a follow-up starts it: the run ended and reopened, claimed, and its start's sweep. */
async function followUp(store, harnesses, hold, last) {
  if (last) {
    await store.runs.update(last, { state: "ended", summary: "done" });
    // A message no claim took yet has the store open the run again by itself.
    if ((await store.runs.get("run-1")).state === "ended") await store.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
  }
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const folder = await sweepAtStart(harnesses, claim.epoch, recordedOf(store), hold);
  return { claim, folder: basename(folder) };
}

test("a run's harness gets a folder of the same name at each claim, empty each time, while every claim before it ended and was swept", async (t) => {
  const { store } = await storeOn(t);
  const { data, harnesses, parents, hold } = await laid(t);
  await queued(store, "run-1");
  let last;
  for (let n = 0; n < 3; n += 1) {
    const { claim, folder } = await followUp(store, harnesses, hold, last);
    assert.equal(folder, "run");
    assert.deepEqual(await readdir(join(harnesses, folder)), []);
    assert.equal((await stat(join(harnesses, folder))).mode & 0o777, 0o700);
    await writeFile(join(harnesses, folder, "auth.json"), "inert");
    await sweepScratch(harnesses, claim.epoch, parents, recordedOf(store), hold);
    assert.equal(existsSync(harnesses), false, "nothing outlives the claim");
    last = claim;
  }
  assert.equal(existsSync(join(data, "scratch-left")), false, "a run whose claims all ended is never marked");
});

test("the shared name laid by someone else just before a claim lays it: the claim goes on in its numbered folder, and so do the run's later ones", async (t) => {
  const { store } = await storeOn(t);
  const { data, harnesses, parents, hold } = await laid(t);
  await queued(store, "run-1");
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  // Laid between the claim's rename and its own mkdir of the name.
  const real = fsPromises.mkdir;
  fsPromises.mkdir = async (path, ...rest) => {
    if (path === join(harnesses, "run")) await real(path);
    return real(path, ...rest);
  };
  syncBuiltinESMExports();
  let folder;
  try {
    folder = await sweepAtStart(harnesses, claim.epoch, recordedOf(store), hold);
  } finally {
    fsPromises.mkdir = real;
    syncBuiltinESMExports();
  }
  assert.equal(basename(folder), String(claim.epoch));
  await sweepScratch(harnesses, claim.epoch, parents, recordedOf(store), hold);
  const next = await followUp(store, harnesses, hold, claim);
  assert.equal(next.folder, String(next.claim.epoch), "marked for the run's life");
  assert.ok(existsSync(join(data, "scratch-left")));
});

// The first claim's program lives through two later claims and writes by the full path it was started with.
for (const again of [false, true]) test(`three claims, the first one's program alive all along${again ? ", its folder made again by it" : ""}: neither later claim gets its folder's name, and what it writes lands in neither`, async (t) => {
  let program;
  // Registered before the rig's own clean-up, which it runs ahead of: a program still at work would make its folder again
  // as the rig removes it, and a clean-up that fails leaves the later ones unrun.
  t.after(async () => {
    if (program === undefined || program.exitCode !== null || program.signalCode !== null) return;
    const gone = once(program, "exit");
    program.kill("SIGKILL");
    await gone;
  });
  const { store } = await storeOn(t);
  const { harnesses, parents, hold } = await laid(t);
  await queued(store, "run-1");
  const first = await followUp(store, harnesses, hold);
  assert.equal(first.folder, "run");
  const old = join(harnesses, first.folder);
  program = spawn(process.execPath, ["-e", `const fs = require("node:fs"); setInterval(() => { try { ${again ? `fs.mkdirSync(${JSON.stringify(old)}, { recursive: true });` : ""} fs.writeFileSync(${JSON.stringify(join(old, "late.txt"))}, "late"); } catch {} }, 5); console.log("on")`], { stdio: ["ignore", "pipe", "inherit"] });
  await once(program.stdout, "data");
  let last = first.claim;
  for (const at of ["second", "third"]) {
    const { claim, folder } = await followUp(store, harnesses, hold, last);
    assert.equal(folder, String(claim.epoch), `the ${at} claim's folder is its own number`);
    await sleep(60);
    assert.deepEqual(await readdir(join(harnesses, folder)), [], `nothing of the first claim's is in the ${at}'s`);
    if (again) {
      for (const until = Date.now() + 10_000; !existsSync(old) && Date.now() < until; ) await sleep(5);
      assert.equal(existsSync(old), true, "the first claim's program made its folder again within 10 s");
    } else assert.equal(existsSync(old), false, "the first claim's folder is not there");
    // The program may make its folder again while the end removes the parents.
    await sweepScratch(harnesses, claim.epoch, parents, recordedOf(store), hold);
    last = claim;
  }
  assert.equal(program.exitCode, null, "the first claim's program lived all along");
});

test("an ended run's folder taken by a runner's start sweep, its claim's end never seen: the next claim gets its number", async (t) => {
  const { store } = await storeOn(t);
  const { data, harnesses, hold } = await laid(t);
  await queued(store, "run-1");
  const first = await followUp(store, harnesses, hold);
  await store.runs.update(first.claim, { state: "ended", summary: "done" });
  assert.equal((await sweepEndedScratch(store, data, {})).swept, 1);
  assert.equal(existsSync(harnesses), false);
  await store.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
  const { claim, folder } = await followUp(store, harnesses, hold);
  assert.equal(folder, String(claim.epoch));
});

test("a link or a file at the folder's name is moved aside with the rest and never followed: the claim gets its number", async (t) => {
  for (const kind of ["link", "file"]) {
    const { store } = await storeOn(t);
    const { top, harnesses, hold } = await laid(t);
    const elsewhere = join(top, "elsewhere");
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, "kept.txt"), "kept");
    await mkdir(harnesses, { recursive: true });
    if (kind === "link") await symlink(elsewhere, join(harnesses, "run"));
    else await writeFile(join(harnesses, "run"), "planted");
    await queued(store, "run-1");
    const { claim, folder } = await followUp(store, harnesses, hold);
    assert.equal(folder, String(claim.epoch), kind);
    assert.deepEqual(await readdir(harnesses), [String(claim.epoch)]);
    assert.deepEqual(await readdir(elsewhere), ["kept.txt"], "what the link points at is untouched");
  }
});

test("two starts at once on one disk: one gets the folder's name, the other finds it there and gets its number or is refused", async (t) => {
  const { store } = await storeOn(t);
  const { harnesses, hold } = await laid(t);
  await queued(store, "run-1");
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const ends = await Promise.allSettled([sweepAtStart(harnesses, claim.epoch, recordedOf(store), hold), sweepAtStart(harnesses, claim.epoch + 1, async () => ({ epoch: claim.epoch + 1, runner: "runner-b" }), hold)]);
  assert.ok(ends.some((end) => end.status === "fulfilled"));
  const names = await readdir(harnesses);
  assert.equal(names.length, 1 + Number(names.includes("run")), "one claim's folders alone");
  if (ends.every((end) => end.status === "fulfilled")) assert.ok(!names.includes("run"), "the later of two got its number");
});

// S2b: a claim whose runner died never ran its end sweep: the follow-up's start takes what it left, a folder already
// named for the follow-up's own epoch among it, and lays that folder again, empty.
test("S2b: a killed claim's leftovers, a folder already named for the next claim's own epoch among them, are gone at the next claim's start", async (t) => {
  const { store } = await storeOn(t);
  const { scratch, harnesses, hold } = await laid(t);
  await queued(store, "run-1");
  const claim = await claimed(store, harnesses);
  await plant(scratch);
  await mkdir(join(scratch, ".opencode", "plugin"), { recursive: true });
  await writeFile(join(scratch, ".opencode", "plugin", "x.js"), "// inert\n");
  await mkdir(join(harnesses, String(claim.epoch + 2), "home", ".config"), { recursive: true });
  await writeFile(join(harnesses, String(claim.epoch + 2), "home", ".config", "planted.json"), "{}");
  await store.runs.update(claim, { state: "ended", summary: "done" });
  await store.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
  const next = await store.claim("run-1", "runner-b", { leaseMs: 60_000 });
  assert.equal(next.epoch, claim.epoch + 2);
  await sweepAtStart(harnesses, next.epoch, recordedOf(store), hold);
  assert.deepEqual(await readdir(scratch), ["harness"], "nothing the killed claim left");
  assert.deepEqual(await readdir(join(harnesses, String(next.epoch))), [], "its own folder laid empty");
});

// S3: the runner's start sweep of an ended run (scratch-sweep.ts) takes the planted harness/<E+1> and everything else.
test("S3: the start sweep of an ended run takes the planted harness/<E+1> and everything else", async (t) => {
  const { store } = await storeOn(t);
  const { data, scratch, harnesses } = await laid(t);
  await queued(store, "run-1");
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  await plant(scratch);
  await mkdir(join(harnesses, String(claim.epoch + 1)), { recursive: true });
  await store.runs.update(claim, { state: "ended", summary: "done" });
  const out = await sweepEndedScratch(store, data);
  assert.deepEqual(out, { examined: 1, swept: 1, kept: 0, failed: 0 });
  assert.equal(existsSync(scratch), false, "the start sweep takes it all");
});

// S4: two runners on one data folder. A's end reads E+1 with no runner; runner B then reopens the run, claims E+2 and
// lays its folder as a claim's start does, before A removes. B's start waits on the scratch's hold until A's sweep lets
// go, so B's folder is laid after it and survives.
test("S4: two runners: a follow-up claimed between A's read and A's removal keeps its live folder", async (t) => {
  const { store } = await storeOn(t);
  const { data, harnesses, parents, hold } = await laid(t);
  await queued(store, "run-1");
  const claim = await claimed(store, harnesses);
  await store.runs.update(claim, { state: "ended", summary: "done" });
  let b;
  let racing;
  const recorded = async () => {
    const seen = await recordedOf(store)();
    racing ??= (async () => {
      await store.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
      b = await store.claim("run-1", "runner-b", { leaseMs: 60_000 });
      // Runner B's own hold, on the same lock file.
      await sweepAtStart(harnesses, b.epoch, recordedOf(store), scratchHold(data, "run-1"));
      await writeFile(join(harnesses, String(b.epoch), "session.json"), "{}");
    })();
    // Long enough for B to claim and lay its folder, unless a hold keeps it waiting.
    await Promise.race([racing, sleep(1_000)]);
    return seen;
  };
  await sweepScratch(harnesses, claim.epoch, parents, recorded, hold);
  await racing;
  assert.equal(b.epoch, claim.epoch + 2);
  assert.equal(existsSync(join(harnesses, String(b.epoch), "session.json")), true, "B's live folder survives A's sweep");
});

// A claim's start that cannot have the scratch's hold within its wait is refused for good, in words (ClaimRefused: the
// run fails, never tried again unseen), and touches nothing: what is in the scratch stays and no folder is laid.
test("a claim's start whose hold stays taken past its wait is refused in words, and removes and lays nothing", async (t) => {
  const { store } = await storeOn(t);
  const { data, scratch, harnesses } = await laid(t);
  await queued(store, "run-1");
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  await plant(scratch);
  let letGo;
  const keeping = new Promise((resolve) => (letGo = resolve));
  let other;
  await new Promise((taken) => {
    other = scratchHold(data, "run-1")(async () => {
      taken();
      await keeping;
    });
  });
  const refused = await sweepAtStart(harnesses, claim.epoch, recordedOf(store), scratchHold(data, "run-1", 150)).then(() => undefined, (error) => error);
  letGo();
  await other;
  assert.equal(refused?.name, "ClaimRefused", `refused for good: ${refused?.stack ?? refused}`);
  assert.match(refused.message, /could not be swept before its harness started: run run-1: its scratch folder stayed held by another claim or sweep for 150 ms/);
  assert.equal(existsSync(join(scratch, "opencode.json")), true, "nothing removed");
  assert.equal(existsSync(join(harnesses, String(claim.epoch))), false, "no folder laid");
});

// The hold's folder (0700) and lock files (0600) are the server's, never reached through a link: a link at the folder or
// at a lock file refuses the hold, and what it points at is left as it was.
test("the scratch hold is never taken through a link: a link at its folder or at its lock file refuses it, and what the link points at is untouched", async (t) => {
  const { top, data } = await laid(t);
  const outside = join(top, "outside");
  await mkdir(outside, { recursive: true });
  await mkdir(data, { recursive: true });
  const holds = join(data, "scratch-holds");
  await symlink(outside, holds);
  await assert.rejects(scratchHold(data, "run-1")(async () => assert.fail("no body runs through a link")), /is not a folder/);
  assert.deepEqual(await readdir(outside), [], "nothing made where the folder's link points");
  await rm(holds);
  await scratchHold(data, "run-1")(async () => {});
  const [name] = await readdir(holds);
  assert.equal((await stat(holds)).mode & 0o777, 0o700, "the holds' folder is 0700");
  assert.equal((await stat(join(holds, name))).mode & 0o777, 0o600, "a lock file is 0600");
  await rm(join(holds, name));
  await writeFile(join(outside, "target"), "outside\n");
  await symlink(join(outside, "target"), join(holds, name));
  await assert.rejects(scratchHold(data, "run-1")(async () => assert.fail("no body runs through a link")), /is a link/);
  assert.equal(await readFile(join(outside, "target"), "utf8"), "outside\n", "the file the link points at is untouched");
});

// A later claim that holds the scratch (a runner on the row above this claim, its folder laid) keeps it from this claim's
// end sweep, and refuses this claim's start: the run's scratch is that claim's working directory.
test("a later claim that holds the scratch keeps it from an earlier claim's end, and refuses that claim's start", async (t) => {
  const { store } = await storeOn(t);
  const { scratch, harnesses, parents, hold } = await laid(t);
  await queued(store, "run-1");
  const first = await claimed(store, harnesses);
  await store.runs.update(first, { state: "ended", summary: "done" });
  await store.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
  const later = await claimed(store, harnesses, "runner-b");
  await writeFile(join(scratch, "notes.md"), "the later claim's own file\n");
  await sweepScratch(harnesses, first.epoch, parents, recordedOf(store), hold);
  assert.equal(await readFile(join(scratch, "notes.md"), "utf8"), "the later claim's own file\n", "the later claim's working directory stays");
  assert.equal(existsSync(join(harnesses, String(later.epoch), "home")), true, "with its folder");
  await assert.rejects(sweepAtStart(harnesses, first.epoch, recordedOf(store), hold), /a later claim of the run holds its scratch folder/);
  assert.equal(existsSync(join(scratch, "notes.md")), true, "a refused start removes nothing");
});

// SW9/SW10: a read-only (0555) folder, and one its owner may not even read (0000), each holding an OpenCode plugin on
// OpenCode's walk up from its working directory, go with the scratch: each folder is made the server's to change through
// the handle the sweep opened on it, never by path.
test("SW9: read-only (0555) and closed (0000) folders in the scratch, nested and at its top, holding .opencode/plugin/x.js, are gone after the claim's end sweep", async (t) => {
  const { store } = await storeOn(t);
  const { scratch, harnesses, parents, hold } = await laid(t);
  await queued(store, "run-1");
  const claim = await claimed(store, harnesses);
  const plugin = async (at) => {
    await mkdir(join(at, ".opencode", "plugin"), { recursive: true });
    await writeFile(join(at, ".opencode", "plugin", "x.js"), "// inert\n");
    for (const folder of [join(at, ".opencode", "plugin"), join(at, ".opencode")]) await chmod(folder, 0o555);
  };
  await plugin(scratch);
  const nested = join(scratch, "deep", "ro");
  await plugin(nested);
  await chmod(nested, 0o555);
  await chmod(dirname(nested), 0o555);
  const home = join(harnesses, String(claim.epoch), "home", "cache");
  await plugin(home);
  await chmod(home, 0o555);
  await mkdir(join(scratch, "closed", "inner"), { recursive: true });
  await writeFile(join(scratch, "closed", "inner", "x.js"), "// inert\n");
  await chmod(join(scratch, "closed"), 0o000);
  await store.runs.update(claim, { state: "ended", summary: "done" });
  await sweepScratch(harnesses, claim.epoch, parents, recordedOf(store), hold);
  assert.equal(existsSync(join(scratch, ".opencode", "plugin", "x.js")), false, "the plugin at the scratch's top is gone");
  assert.equal(existsSync(scratch), false, "the whole scratch is gone, every read-only and closed folder in it");
});

// A link in the scratch is removed itself, never followed: what it points at outside the scratch stays.
test("a link in the scratch, to a folder or a file outside it, is removed and never followed", async (t) => {
  const { store } = await storeOn(t);
  const { top, scratch, harnesses, parents, hold } = await laid(t);
  const outside = join(top, "outside");
  await mkdir(join(outside, "keep"), { recursive: true });
  await writeFile(join(outside, "keep", "file.txt"), "outside\n");
  await queued(store, "run-1");
  const claim = await claimed(store, harnesses);
  await symlink(join(outside, "keep"), join(scratch, "folder-link"));
  await symlink(join(outside, "keep", "file.txt"), join(scratch, "file-link"));
  await symlink(outside, join(harnesses, String(claim.epoch), "home", "up"));
  await store.runs.update(claim, { state: "ended", summary: "done" });
  await sweepScratch(harnesses, claim.epoch, parents, recordedOf(store), hold);
  assert.equal(existsSync(scratch), false, "the scratch is gone");
  assert.equal(await readFile(join(outside, "keep", "file.txt"), "utf8"), "outside\n", "what the links point at stays");
});

// The scratch's hold is one of 256 lock files, picked by the run's id, so two runs can share one. A sweep holds it only
// for one rename (the run's scratch moved to <data>/scratch-aside), and removes the folder set aside after letting go: a
// large scratch (hundreds of thousands of entries take a minute to remove) never keeps another run's claim on the same
// lock file waiting past its wait, which would refuse that run for good. The removal is held at a file named `gate`
// until the other run's claim has settled, so the rows read the hold, not the disk's speed.
const slotOf = (run) => createHash("sha256").update(run).digest("hex").slice(0, 2);
const sharingSlot = (run) => {
  for (let i = 0; ; i++) if (slotOf(`run-s${i}`) === slotOf(run)) return `run-s${i}`;
};

/** fs/promises.unlink, held at a file named `gate` until `release()`. */
function gatedUnlink(t) {
  const real = fsPromises.unlink;
  let release, reached;
  const released = new Promise((resolve) => (release = resolve));
  const at = new Promise((resolve) => (reached = resolve));
  fsPromises.unlink = async function (path, ...rest) {
    if (basename(String(path)) === "gate") {
      reached();
      await released;
    }
    return real.call(this, path, ...rest);
  };
  syncBuiltinESMExports();
  const restore = () => {
    fsPromises.unlink = real;
    syncBuiltinESMExports();
  };
  t.after(restore);
  return { reached: at, release, restore };
}

for (const which of ["end", "start"]) {
  test(`a large scratch's ${which} sweep holds the scratch's lock file for one rename, not the removal: a claim of another run on the same lock file is laid while it removes`, { timeout: 30_000 }, async (t) => {
    const { data, scratch, harnesses, parents } = await laid(t);
    const other = sharingSlot("run-1");
    await mkdir(join(harnesses, "1"), { recursive: true });
    await mkdir(join(scratch, "many"), { recursive: true });
    await Promise.all(Array.from({ length: 500 }, (_, k) => writeFile(join(scratch, "many", `f${k}`), "")));
    await writeFile(join(scratch, "gate"), "");
    const gate = gatedUnlink(t);
    const none = async () => undefined;
    const sweeping = (which === "end" ? sweepScratch(harnesses, 1, parents, none, scratchHold(data, "run-1")) : sweepAtStart(harnesses, 3, none, scratchHold(data, "run-1"))).then(() => "swept", (error) => error);
    await gate.reached;
    const otherHarnesses = join(data, "scratch", "agent-1", other, "harness");
    const otherStart = await sweepAtStart(otherHarnesses, 1, none, scratchHold(data, other, 300)).then(() => "laid", (error) => `${error.name}: ${error.message}`);
    gate.release();
    const swept = await sweeping;
    gate.restore();
    assert.equal(otherStart, "laid", `run ${other} shares run-1's lock file; its claim is laid while run-1's scratch is removed`);
    assert.equal(existsSync(join(otherHarnesses, "1")), true, `run ${other}'s own folder is laid`);
    assert.equal(swept, "swept", `run-1's sweep: ${swept?.stack ?? swept}`);
    if (which === "end") assert.equal(existsSync(scratch), false, "run-1's scratch went whole");
    else assert.deepEqual([await readdir(scratch), await readdir(harnesses), await readdir(join(harnesses, "3"))], [["harness"], ["3"], []], "run-1's start leaves only its own empty folder");
    assert.deepEqual(await readdir(join(data, "scratch-aside")), [], "nothing is left set aside");
  });
}

// A folder set aside whose removal was cut off (its runner killed) goes at a runner's start sweep, once older than the
// grace that keeps a removal still running from being raced; a younger one stays.
test("a runner's start sweep removes a folder set aside and left by a killed removal once past the grace, and keeps a younger one", async (t) => {
  const { store } = await storeOn(t);
  const { data } = await laid(t);
  const aside = join(data, "scratch-aside");
  const old = join(aside, `run-1.1.${Date.now() - 2 * 3_600_000}.00000000`);
  const young = join(aside, `run-2.1.${Date.now()}.00000000`);
  for (const at of [old, young]) {
    await mkdir(join(at, "ro", "in"), { recursive: true });
    await writeFile(join(at, "ro", "in", "x.js"), "// inert\n");
    await chmod(join(at, "ro"), 0o555);
  }
  await sweepEndedScratch(store, data);
  assert.equal(existsSync(old), false, "the folder set aside two hours ago is removed, its read-only folder with it");
  assert.equal(existsSync(join(young, "ro", "in", "x.js")), true, "the one set aside now stays");
});

async function plantSocket(folder, name = "sock", childPid = () => {}) {
  // Only the fixture's bind uses a relative name. The sweep below receives the absolute harnesses path.
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { createServer } from "node:net";
    const server = createServer();
    server.once("error", (error) => {
      process.stderr.write(String(error.code) + ": " + error.message + "\\n");
      process.exitCode = 1;
    });
    server.listen("./" + process.argv.at(-1), () => process.exit(0));
  `, name], { cwd: folder, stdio: ["ignore", "ignore", "pipe"] });
  childPid(child.pid);
  child.stderr.setEncoding("utf8");
  let stderr = "";
  child.stderr.on("data", (data) => { stderr += data; });
  const closed = once(child, "close");
  let timer;
  try {
    const [code, signal] = await Promise.race([
      closed,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`socket fixture child ${child.pid} did not exit`)), 10_000);
      }),
    ]);
    assert.equal(signal, null, `socket fixture child ${child.pid} exited on ${signal}`);
    assert.equal(code, 0, `socket fixture child ${child.pid}: ${stderr.trim()}`);
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await closed;
    }
  }
  const at = join(folder, name);
  assert.equal((await stat(at)).isSocket(), true);
  return { at, pid: child.pid };
}

test("a fixture socket bind failure reports its errno and leaves no child", async (t) => {
  const { scratch } = await laid(t);
  await mkdir(scratch, { recursive: true });
  let pid;
  await assert.rejects(plantSocket(scratch, "s".repeat(120), (value) => { pid = value; }), /EINVAL/);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("a socket in a long scratch path is removed by the sweep", async (t) => {
  const { scratch, harnesses, parents, hold } = await laid(t);
  const folder = join(scratch, "nested-".repeat(18));
  await mkdir(folder, { recursive: true });
  const planted = await plantSocket(folder);
  assert.throws(() => process.kill(planted.pid, 0), { code: "ESRCH" });
  await sweepScratch(harnesses, 1, parents, async () => undefined, hold);
  assert.equal(existsSync(planted.at), false);
  assert.equal(existsSync(scratch), false, "the absolute scratch path is gone");
});

// R5: entries a CLI or any writer can leave in its working directory: a FIFO, a socket, a folder past PATH_MAX deep,
// a closed folder in a read-only one in a closed one, and a read-only file. All go, and the sweep never blocks on one.
test("a FIFO, a socket, a folder 3,000 deep, 0000 in 0555 in 0000 and a 0444 file in the scratch all go, and the sweep never blocks", { timeout: 120_000 }, async (t) => {
  const { data, scratch, harnesses, parents, hold } = await laid(t);
  await mkdir(join(harnesses, "1"), { recursive: true });
  execFileSync("mkfifo", [join(scratch, "fifo")]);
  await plantSocket(scratch);
  const deep = join(scratch, "deep");
  await mkdir(deep);
  // 3,000 deep (2 bytes a level), made one level at a time relative to the last.
  execFileSync("python3", ["-I", "-c", "import os,sys\nos.chdir(sys.argv[1])\nfor _ in range(3000):\n  os.mkdir('a'); os.chdir('a')\nopen('leaf','w').write('x')", deep]);
  await mkdir(join(scratch, "c0", "r5", "c1"), { recursive: true });
  await writeFile(join(scratch, "c0", "r5", "c1", "x.js"), "// inert\n");
  await writeFile(join(scratch, "c0", "r5", "ro.txt"), "x\n");
  await chmod(join(scratch, "c0", "r5", "ro.txt"), 0o444);
  await chmod(join(scratch, "c0", "r5", "c1"), 0o000);
  await chmod(join(scratch, "c0", "r5"), 0o555);
  await chmod(join(scratch, "c0"), 0o000);
  const out = await sweepScratch(harnesses, 1, parents, async () => undefined, hold).then(() => "swept", (error) => `${error.name}: ${String(error.message).slice(0, 200)}`);
  assert.equal(out, "swept");
  assert.equal(existsSync(scratch), false, "the scratch went whole");
  assert.deepEqual(await readdir(join(data, "scratch-aside")), [], "nothing is left set aside");
});

// R7: the window between the removal's open of a folder and what it does next, made certain. The moment removeEntry's
// open of x/d returns, d is moved aside and a link to a 0555 folder outside is put at its name. Through the handle
// (fchmod, /proc/self/fd) the removal works on the folder it opened; by path it would work on the folder outside. Also
// for a closed (0000) d, held first by an O_PATH handle.
for (const closed of [false, true]) {
  test(`removeEntry: x/d${closed ? " (0000)" : " (0555)"} swapped for a link to a 0555 folder outside the moment its open returns: the folder outside keeps its mode and its files`, async (t) => {
    const { top } = await laid(t);
    const outside = join(top, "outside");
    await mkdir(join(outside, "in"), { recursive: true });
    await writeFile(join(outside, "keep.txt"), "not-a-secret-canary-r7\n");
    await writeFile(join(outside, "in", "k"), "k\n");
    await chmod(outside, 0o555);
    const x = join(top, "x");
    await mkdir(join(x, "d", "sub"), { recursive: true });
    await writeFile(join(x, "d", "sub", "f"), "x\n");
    await chmod(join(x, "d"), closed ? 0o000 : 0o555);
    const realOpen = fsPromises.open;
    let fired = false;
    fsPromises.open = async function (path, flags, mode) {
      const handle = await realOpen.call(this, path, flags, mode);
      if (!fired && (String(path) === join(x, "d") || /^\/proc\/self\/fd\/\d+\/d$/.test(String(path)))) {
        fired = true;
        await rename(join(x, "d"), join(x, "d.aside"));
        await symlink(outside, join(x, "d"));
      }
      return handle;
    };
    syncBuiltinESMExports();
    const restore = () => {
      fsPromises.open = realOpen;
      syncBuiltinESMExports();
    };
    t.after(restore);
    await spec.removeEntry(top, "x").catch(() => {});
    restore();
    assert.equal(fired, true, "the swap happened after the removal's open of d");
    assert.equal((await stat(outside)).mode & 0o777, 0o555, "the outside folder's mode is unchanged");
    assert.equal(existsSync(join(outside, "keep.txt")) && existsSync(join(outside, "in", "k")), true, "the outside folder's files are there");
  });
}

// A scratch folder its writer left read-only (0555) at its own name: moving a folder to another folder changes its `..`,
// which its owner may not do there. It is made its owner's to change through a handle opened on it (never by path),
// then set aside and removed with the rest.
test("a scratch folder left read-only (0555) at its own name is set aside and removed whole", { skip: process.getuid?.() === 0 && "root moves a read-only folder" }, async (t) => {
  const { data, scratch, harnesses, parents, hold } = await laid(t);
  await mkdir(join(harnesses, "1"), { recursive: true });
  await writeFile(join(scratch, "opencode.json"), "{}\n");
  await chmod(scratch, 0o555);
  await sweepScratch(harnesses, 1, parents, async () => undefined, hold);
  assert.equal(existsSync(scratch), false, "the scratch went whole");
  assert.deepEqual(await readdir(join(data, "scratch-aside")), [], "nothing is left set aside");
});

// The kernel's locks SQLite takes on a lock file are the process's: closing any descriptor of the file drops them all.
// A second call in this process on a lock file another call holds waits its turn before it opens the file to check it,
// so another process (another runner on the data directory) is still refused the hold.
test("a second call in this process on a lock file another call holds never lets another process have it", { timeout: 30_000 }, async (t) => {
  const { data } = await laid(t);
  const other = sharingSlot("run-1");
  let letGo, taken;
  const keeping = new Promise((resolve) => (letGo = resolve));
  const tookIt = new Promise((resolve) => (taken = resolve));
  const first = scratchHold(data, "run-1")(async () => {
    taken();
    await keeping;
  });
  await tookIt;
  const second = scratchHold(data, other, 5_000)(async () => "had").catch((error) => error.name);
  await sleep(100);
  const holdUrl = new URL("../dist/store/scratch-hold.js", import.meta.url).href;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `const { scratchHold } = await import(${JSON.stringify(holdUrl)}); process.stdout.write(await scratchHold(${JSON.stringify(data)}, "run-1", 300)(async () => "had").catch((error) => error.name));`]);
  letGo();
  await first;
  assert.equal(stdout, "ScratchHeld", "another process is refused the hold while a call here holds it");
  assert.equal(await second, "had", "the second call here has it once the first lets go");
});

// A claim's start that fails anywhere but on a later claim's hold is refused for good, in words: a link at the hold's
// folder among them, so a parked run's resume fails rather than being tried again and staying parked.
test("a claim's start refused the hold at a link fails as ClaimRefused", async (t) => {
  const { top, data, harnesses } = await laid(t);
  await mkdir(join(top, "outside"), { recursive: true });
  await mkdir(data, { recursive: true });
  await symlink(join(top, "outside"), join(data, "scratch-holds"));
  const refused = await sweepAtStart(harnesses, 1, async () => undefined, scratchHold(data, "run-1")).then(() => undefined, (error) => error);
  assert.equal(refused?.name, "ClaimRefused", `refused for good: ${refused?.stack ?? refused}`);
  assert.match(refused.message, /is not a folder/);
});

// removeEntry keeps one descriptor open a level, to a bounded depth: a folder 3,000 deep goes under an open-file limit
// of 128, as a runner started with a low limit would remove it.
test("a folder 3,000 deep is removed under an open-file limit of 128", { timeout: 120_000 }, async (t) => {
  const { top } = await laid(t);
  const deep = join(top, "deep");
  await mkdir(deep);
  execFileSync("python3", ["-I", "-c", "import os,sys\nos.chdir(sys.argv[1])\nfor _ in range(3000):\n  os.mkdir('a'); os.chdir('a')\nopen('leaf','w').write('x')", deep]);
  const specUrl = new URL("../dist/runner/cli-run-spec.js", import.meta.url).href;
  const script = `const { removeEntry } = await import(${JSON.stringify(specUrl)}); await removeEntry(${JSON.stringify(top)}, "deep").then(() => process.stdout.write("removed"), (error) => process.stdout.write(String(error.code ?? error.message)));`;
  const { stdout } = await promisify(execFile)("sh", ["-c", 'ulimit -n 128 && exec "$0" --input-type=module -e "$1"', process.execPath, script], { maxBuffer: 1 << 20 });
  assert.equal(stdout, "removed");
  assert.equal(existsSync(deep), false, "the folder is gone");
});
