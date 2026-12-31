// A runner's stop to the next runner over a real store (SQLite, or Postgres with `npm run test:pg`): the row that keeps the
// run's computer is written, taken, moved on and taken off as that store gives it back, under the claims the store gives
// out. Every other case of a kept computer is in workspace-computer-kept.test.mjs, on a store in memory.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { END_LEFT, readBackOf } from "@parcha/agentrun-computer";
import { bookedIn } from "../dist/paid-calls.js";
import { placeMessageFiles } from "../dist/runner/message-files.js";
import { putSealedKey } from "../dist/server-keys.js";
import { RunnerClosing } from "../dist/workspace/archil-claim.js";
import { KEEP_MS, readKept, SAVE_KEPT_MS, UNSAVED_KEEPS, unsavedKeepKeyOf } from "../dist/workspace/computer-kept.js";
import { archilWorkspace, attachedWorkspace, computerForClaim, runKey, serverIdOf } from "../dist/workspace/index.js";
import { runnerCloseOf } from "../dist/workspace/open-commands.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { queued, storeOn } from "./store-helpers.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";
import { besideRun, LEASE_MS, unsavedRun, vendor } from "./workspace-unsaved-run.mjs";

const ROOT = runKey("acme", "r1");
const FILES = Array.from({ length: 30 }, (_, i) => `f${String(i).padStart(3, "0")}.txt`);
const MINUTE = 60_000;
test("a stopping runner's kept computer, over the store: ended in its last copy, the next claim marks the row saving, moves its end on, saves every file, takes the row off and at its own release deletes the computer once", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentrun-kept-store-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "work"));
  const { store, clock } = await storeOn(t);
  await queued(store);
  const sealKey = randomBytes(32);
  await putSealedKey(store, sealKey, "DAYTONA_API_KEY", "fake-test-key");
  const account = vendor(join(root, "work"));
  const disk = new FakeArchilDisk();
  const server = await serverIdOf(store);
  const row = () => readKept(store.settings, "run-1");
  /** `runner`'s claim of the run, as the store gives it out, and its computer. */
  const claimed = async (runner, more = {}) => {
    const { epoch } = await store.claim("run-1", runner, { leaseMs: LEASE_MS });
    const { startedAt } = await store.runs.get("run-1");
    return computerForClaim({ runId: "run-1", epoch, server, startedAt, computer: { kind: "sandbox", provider: "daytona" }, holder: { runner, incarnation: `${runner}-1` } }, store, {
      mode: 2, kinds: KINDS, sealKey, providers: { daytona: () => account.provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: MINUTE, network: "none" }),
      workspace: archilWorkspace(disk, ROOT), check: { readBackOf, epoch }, revokeMount: async () => {}, inheritMount: () => {}, startNow: false, now: () => clock.now, ...more,
    });
  };

  // Runner A's way to the disk: no write of its last copy is ever answered, however late it is asked.
  let asked;
  const copying = new Promise((resolve) => (asked = resolve));
  const silent = new Proxy(disk, { get: (to, name) => (name === "putObject" ? () => (asked(), new Promise(() => {})) : typeof to[name] === "function" ? to[name].bind(to) : to[name]) });
  const stops = new AbortController();
  const first = await claimed("runner-a", { close: runnerCloseOf(stops.signal), workspace: archilWorkspace(silent, ROOT) });
  // A sandbox starts at the run's first tool call that uses it.
  await bookedIn({ call: "toolu_0", pause: async () => {} }, () => first.computer.lazy.make());
  for (const path of FILES) account.plant.file(`/workspace/${path}`, `made up ${path}\n`);
  // Runner A stops, and is ended while no file of its last copy has landed: nothing of it runs after this.
  stops.abort(new RunnerClosing());
  await first.endCommands();
  void first.finalSync.sync();
  await copying;
  const kept = await row();
  assert.deepEqual([kept?.id, kept?.taking, kept?.taker], ["c1", undefined, undefined], "kept before the copy");

  // Its lease runs out. 6 minutes go by in the middle of runner B's save, past the end the keep had.
  clock.now += LEASE_MS + 1;
  const seen = [];
  const put = disk.putObject;
  const sent = [];
  disk.putObject = async (...args) => {
    sent.push(args[0]);
    if (sent.length === 1) seen.push(await row());
    if (sent.length === 10) clock.now += 6 * MINUTE;
    if (sent.length === FILES.length - 1) {
      for (let i = 0; i < 500 && (await row()).until === seen[0].until; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      seen.push(await row());
    }
    return put.apply(disk, args);
  };
  const next = await claimed("runner-b", { hadComputer: async () => true });
  assert.equal(next.savedWhole, "c1");
  assert.deepEqual(sent.filter((key) => key.startsWith(`${ROOT}/`)).sort(), FILES.map((path) => `${ROOT}/${path}`), "every file sent by runner B, once");
  assert.deepEqual(account.calls, [["create", "c1"]], "the same computer, never let go");
  assert.deepEqual(seen.map((one) => [one.id, one.taker.saving, one.taker.by.runner]), [["c1", true, "runner-b"], ["c1", true, "runner-b"]]);
  assert.ok(clock.now > kept.until, "the end the keep had is over");
  assert.deepEqual(seen.map((one) => one.until - clock.now), [SAVE_KEPT_MS - 6 * MINUTE, SAVE_KEPT_MS], "its end moved on once");
  for (const path of FILES) assert.equal(Buffer.from(disk.files.get(`${ROOT}/${path}`)).toString(), `made up ${path}\n`, path);
  assert.equal(await row(), undefined, "the row is off once the folder is saved");

  await next.release();
  await next.release();
  assert.deepEqual(account.calls, [["create", "c1"], ["delete", "c1"]]);
  assert.equal(await row(), undefined);
});

const KEPT = "unsaved_files_keep";
const OVER = "unsaved_files_keep_over";

for (const [how, patch] of [["completed", { state: "ended", outcome: "completed" }], ["was stopped by a person", { state: "stopped", outcome: "stopped" }]]) {
  test(`a run that ${how} and whose last save failed keeps its sandbox: its next message takes the same one back, saves its files and has it go at its end`, async (t) => {
    const one = await unsavedRun(t);
    const first = await one.turn("runner-a");
    one.disk.away = true;
    assert.equal(await one.end(first, patch), true, one.log.join("\n"));
    const kept = await one.row();
    assert.deepEqual([kept.id, one.account.calls, one.revoked], ["c1", [["create", "c1"]], []], "kept, its mount credential with it");
    assert.equal(kept.until - one.clock.now, KEEP_MS);
    assert.deepEqual(one.lines(KEPT).map((line) => line.outcome), ["kept"]);

    one.disk.away = false;
    one.clock.now += 6 * MINUTE;
    await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
    const next = await one.turn("runner-b");
    assert.deepEqual([next.got.savedBeside, next.got.savedWhole], ["c1", undefined], "its files are saved while the turn goes on");
    await next.got.finalSync.open();
    assert.equal(await one.row(), undefined, "saved: the row is off");
    assert.equal(Buffer.from(one.disk.files.get(`${runKey("acme", "run-1")}/last.txt`)).toString(), "made up, last\n");
    assert.deepEqual(one.lines(OVER).map(({ how: over, seconds }) => [over, seconds]), [["taken_back", "360"]]);
    assert.equal(await one.store.settings.get(unsavedKeepKeyOf("agent-1", "run-1")), undefined);
    await one.end(next);
    assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]], "one computer, let go at the end whose save landed");
    assert.equal(await one.row(), undefined);
  });
}

test("a computer kept for files its run's last save left ends at its time, by the janitor's next sweep, though its runner is gone", async (t) => {
  const one = await unsavedRun(t);
  one.disk.away = true;
  assert.equal(await one.end(await one.turn("runner-a")), true, one.log.join("\n"));
  one.clock.now += KEEP_MS - 1_000;
  await one.sweep();
  assert.deepEqual(one.account.calls, [["create", "c1"]], "its time is not over");
  one.clock.now += 2_000;
  await one.sweep();
  assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
  assert.deepEqual(one.lines(OVER).map(({ how, seconds }) => [how, seconds]), [["gone", "601"]]);
  assert.equal(await one.store.settings.get(unsavedKeepKeyOf("agent-1", "run-1")), undefined);
});

for (const how of ["purge", "remove"])
  test(`a run ${how === "purge" ? "purged" : "deleted outright"} while its computer is kept for its files has the computer ended by the next sweep, whatever is left of its time, and no note names it`, async (t) => {
    const one = await unsavedRun(t);
    one.disk.away = true;
    assert.equal(await one.end(await one.turn("runner-a")), true, one.log.join("\n"));
    await one.store.runs[how]("run-1");
    await one.sweep();
    assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
    assert.deepEqual((await one.store.settings.all({ prefix: "computer_" })).filter(({ key }) => key.includes("run-1")), []);
  });

for (const [why, outcome, given] of [
  ["its programs could not all be ended", "programs_not_ended", { programs: { exec: ({ argv }) => ({ exitCode: argv.at(-1) === END_LEFT ? 1 : 0, stdout: new Uint8Array(0), stderr: new Uint8Array(0), timedOut: false, truncated: false }) } }],
  ["the run uses live usage", "live_usage", { liveUsage: true }],
  ["its provider has no price", "no_price", { prices: {} }],
  ["its time is booked by no claim", "no_price", { prices: null }],
])
  test(`a run whose last save failed keeps no computer past its end where ${why}`, async (t) => {
    const one = await unsavedRun(t, given);
    one.disk.away = true;
    await one.end(await one.turn("runner-a"));
    assert.deepEqual(one.lines(KEPT).map((line) => line.outcome), [outcome]);
    assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
    assert.equal(await one.store.settings.get(unsavedKeepKeyOf("agent-1", "run-1")), undefined, "and no note of a keep is left");
  });

const LAST = `${runKey("acme", "run-1")}/last.txt`;

test("a turn in a computer kept for its files begins at once: its first command is answered while they are still being saved, and its end waits for them", async (t) => {
  const { one, next, land } = await besideRun(t);
  const made = await next.got.computer.computer.client.call("files.mkdir", { path: "/workspace/next" });
  assert.equal(made.ok, true);
  assert.equal(one.disk.files.has(LAST), false, "answered before the files were saved");
  assert.equal((await one.row()).taker.saving, true, "and the computer is still kept for them");
  let open = false;
  const waits = next.got.finalSync.open().then(() => (open = true));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(open, false, "the turn's end waits");
  land();
  await waits;
  assert.equal(Buffer.from(one.disk.files.get(LAST)).toString(), "made up, last\n");
  assert.equal(await one.row(), undefined);
  await one.end(next);
  assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
});

test("a file that comes with the message that takes the computer back is there during the turn and after it, whether the save beside it lands or is made again", async (t) => {
  for (const fails of [false, true]) {
    const { one, next, land } = await besideRun(t);
    const at = `${runKey("acme", "run-1")}/inputs/m1/attached.txt`;
    const text = () => one.disk.files.has(at) && Buffer.from(one.disk.files.get(at)).toString();
    // Laid as the runner lays a message's files: through the computer that holds the run's folder.
    const { computer } = next.got.computer;
    const { client } = computer;
    const bytes = Buffer.from("made up, attached\n");
    const from = { list: async () => ({ value: [{ file_id: "f1", path: "attached.txt", size_bytes: bytes.length }] }), read: async (command, file, offset) => ({ value: bytes.subarray(offset) }) };
    const placed = await placeMessageFiles(from, attachedWorkspace({}, computer), { id: 1, kind: "steer", body: { text: "Read it.", message_id: "m1", file_ids: ["f1"] } }, true, () => {});
    assert.match(placed.body.text, /^Read it\.\n\n.*inputs\/m1\/attached\.txt/s);
    one.disk.away = fails;
    land();
    await next.got.finalSync.open();
    if (fails) {
      assert.equal(text(), false);
      one.disk.away = false;
      await client.call("files.mkdir", { path: "/workspace/later" });
      await next.got.finalSync.open();
    }
    assert.equal(text(), "made up, attached\n", "during the turn");
    assert.equal(await one.end(next), false);
    assert.equal(text(), "made up, attached\n", "after it");
    assert.equal(Buffer.from(one.disk.files.get(LAST)).toString(), "made up, last\n");
  }
});

test("a last save asked while the files of the turn before are still being saved waits for them: never two saves at once", async (t) => {
  const { one, next, land } = await besideRun(t);
  let [now, most] = [0, 0];
  const put = one.disk.putObject;
  one.disk.putObject = async (...args) => {
    if (args[0] !== LAST) return put(...args);
    most = Math.max(most, ++now);
    try {
      return await put(...args);
    } finally {
      now--;
    }
  };
  let answered;
  const final = next.got.finalSync.sync({ last: true }).then((synced) => (answered = synced.ok));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(answered, undefined);
  land();
  await final;
  assert.equal(answered, true);
  assert.ok(most <= 1);
  assert.equal(Buffer.from(one.disk.files.get(LAST)).toString(), "made up, last\n");
});

test("a save beside the turn that fails is made again at the turn's end, and where that fails too the computer is kept once more", async (t) => {
  const { one, next, land } = await besideRun(t);
  one.disk.away = true;
  land();
  await next.got.finalSync.open();
  assert.equal(one.disk.files.has(LAST), false);
  assert.equal(await one.end(next), true, one.log.join("\n"));
  assert.equal((await one.row()).id, "c1");
  assert.deepEqual(one.account.calls, [["create", "c1"]]);
});

test("a server that keeps no computer for unsaved files ends the run as ever: its computer goes, no row and no note of a keep", async (t) => {
  const one = await unsavedRun(t, { keepsUnsaved: false });
  const first = await one.turn("runner-a");
  assert.deepEqual(["keepUnsaved" in first.got.finalSync, "parkUnsaved" in first.got], [false, false]);
  one.disk.away = true;
  assert.equal(await one.end(first), false);
  assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
  assert.deepEqual([await one.row(), await one.store.settings.get(unsavedKeepKeyOf("agent-1", "run-1")), one.lines(KEPT)], [undefined, undefined, []]);
});

test("a run whose last save landed keeps nothing", async (t) => {
  const one = await unsavedRun(t);
  assert.equal(await one.end(await one.turn("runner-a")), false);
  assert.deepEqual([one.account.calls, one.log.filter((line) => line.includes(KEPT))], [[["create", "c1"], ["delete", "c1"]], []]);
});

test("an agent's ended runs keep three computers at once for files that were not saved, and one more once one of them is over", async (t) => {
  assert.equal(UNSAVED_KEEPS, 3);
  const one = await unsavedRun(t);
  one.disk.away = true;
  const kept = [];
  for (const run of ["run-1", "run-2", "run-3", "run-4"]) kept.push(await one.end(await one.turn("runner-a", run)));
  assert.deepEqual(kept, [true, true, true, false]);
  assert.deepEqual(one.lines(KEPT).at(-1).outcome, "too_many");
  assert.deepEqual(one.account.calls.filter(([what]) => what === "delete"), [["delete", "c4"]]);
  assert.equal(await one.row("run-4"), undefined);
  one.clock.now += KEEP_MS + 1_000;
  assert.equal(await one.end(await one.turn("runner-a", "run-5")), true);
});
