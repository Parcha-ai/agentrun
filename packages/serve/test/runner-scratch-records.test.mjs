// A run's scratch folder (its CLI's working directory) swept on the real store's word, under the scratch's hold
// (runner/cli-run-spec.ts sweepScratch and sweepAtStart, runner/scratch-hold.ts, runner/scratch-sweep.ts). The store moves
// a run's epoch on by one when the run ends or parks, before the claim's release sweeps, so an epoch above the claim's says
// no later claim holds the scratch: only a runner on the row at that epoch, with its folder laid, does. Rows S1, S1b, S2,
// S3 and S4 were first written in this sweep's security review; they are kept as written there, but for recorded() reading
// the run's row (its epoch and its runner) and the hold each sweep now takes. Every planted file is inert text.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import * as spec from "../dist/runner/cli-run-spec.js";
import { sweepEndedScratch } from "../dist/runner/scratch-sweep.js";
import { queued, storeOn } from "./store-helpers.mjs";

// Read by name, so the file loads and each row fails on its own on a build before the hold (the rows' red run on main).
const { sweepAtStart, sweepScratch } = spec;
const scratchHold = (await import("../dist/runner/scratch-hold.js").catch(() => ({ scratchHold: () => undefined }))).scratchHold;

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
  assert.deepEqual(await readdir(harnesses), [String(next.epoch)], "only its own folder");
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
