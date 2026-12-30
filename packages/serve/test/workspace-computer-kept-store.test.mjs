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
import { launchBody } from "../dist/run-launch.js";
import { placeMessageFiles } from "../dist/runner/message-files.js";
import { cancel } from "../dist/runs-over-store.js";
import { putSealedKey } from "../dist/server-keys.js";
import { RunnerClosing } from "../dist/workspace/archil-claim.js";
import { KEEP_MS, readKept, SAVE_KEPT_MS, sweepKept, UNSAVED_KEEPS, unsavedKeepKeyOf } from "../dist/workspace/computer-kept.js";
import { archilWorkspace, attachedWorkspace, computerForClaim, runKey, serverIdOf } from "../dist/workspace/index.js";
import { runnerCloseOf } from "../dist/workspace/open-commands.js";
import { runEndComputers } from "../dist/workspace/run-end-computers.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { queued, storeOn } from "./store-helpers.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const ROOT = runKey("acme", "r1");
const FILES = Array.from({ length: 30 }, (_, i) => `f${String(i).padStart(3, "0")}.txt`);
const MINUTE = 60_000;
/** Shorter than a keep's 10 minutes: the row still stands when the lease of the runner that is gone has run out. */
const LEASE_MS = 8 * MINUTE;

/** A vendor's account with one kind of sandbox, whose folder is `root`; `calls` holds each create and delete. */
function vendor(root, more) {
  const computer = fakeComputer(root, more);
  const held = new Map();
  const calls = [];
  // The fake has no tar: a push into a new computer is taken as landed, and a new folder is read by this host's.
  let tar;
  computer.overrides["tar.pull.begin"] = ({ path }) => ((tar = execFileSync("tar", ["-cf", "-", "-C", join(root, relative("/workspace", path)), "."])), { id: "pull-1" });
  computer.overrides["tar.pull.read"] = () => ({ data: tar.toString("base64"), eof: true });
  computer.overrides["tar.pull.end"] = () => ({});
  const call = (method, params, options) => (method.startsWith("tar.push.") ? Promise.resolve({ ok: true, value: method === "tar.push.begin" ? { id: "push-1" } : {} }) : computer.client.call(method, params, options));
  const client = Object.assign(Object.create(computer.client), { call });
  const provider = {
    id: "fake", version: "0", check: () => [],
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    list: async () => ({ ok: true, value: [...held].map(([id, { labels }]) => ({ ref: { id, name: id }, labels })) }),
    async create(spec) {
      const id = `c${calls.filter(([what]) => what === "create").length + 1}`;
      calls.push(["create", id]);
      held.set(id, spec);
      return { ok: true, value: { id, name: id } };
    },
    async connect({ id }) {
      if (!held.has(id)) return { ok: false, error: { code: "gone", message: `no computer ${id}` } };
      return { ok: true, value: { client, hello: { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] }, close: async () => {} } };
    },
    attach: async ({ id }) => (held.has(id) ? { ok: true, value: { id, name: id, spec: { image: "i", user: "1000:1000", network: "none" } } } : { ok: false, error: { code: "not_found", message: `no computer ${id}` } }),
    async release({ id }, how) {
      if (how === "delete" && held.delete(id)) calls.push(["delete", id]);
      return { ok: true, value: undefined };
    },
  };
  return { provider, calls, plant: computer.plant };
}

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

/** A ledger that takes every booking, and a price for one of the sandbox's resources. */
const ledgerOf = (admitted) => ({ paid: { admit: async ({ id }) => (admitted.push(id), {}), settle: async (_id, usd) => usd }, pause: async () => {} });
const PRICES = { AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.000002" };

/** A run on a synced sandbox over the store, whose disk refuses every write while `disk.away`. `turn(runner)`: a claim of
 *  the run and its computer, with `run` its row's changes; `end(turn, patch)`: its last save, what a run's end does next
 *  where that failed (final-sync.ts, spec-holds.ts), the end's commit, and the runner's work after it. */
async function unsavedRun(t, { programs, keepsUnsaved = true, watchMs, prices = PRICES } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentrun-unsaved-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "work"));
  const { store, clock } = await storeOn(t);
  const sealKey = randomBytes(32);
  await putSealedKey(store, sealKey, "DAYTONA_API_KEY", "fake-test-key");
  const account = vendor(join(root, "work"), programs);
  const disk = new FakeArchilDisk();
  const put = disk.putObject;
  disk.putObject = async (...args) => {
    if (disk.away) throw new Error("the disk is away");
    await disk.held;
    // One asked before the disk went away, too.
    if (disk.away) throw new Error("the disk is away");
    return put.apply(disk, args);
  };
  const server = await serverIdOf(store);
  const log = [];
  const revoked = [];
  const admitted = [];
  const providers = { daytona: () => account.provider };
  const turn = async (runner, runId = "run-1") => {
    if (!(await store.agents.get("agent-1"))) await store.agents.create({ id: "agent-1", name: "agent-1" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", computer: { kind: "sandbox", provider: "daytona" } } });
    if (!(await store.runs.get(runId))) await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody({ input: { content: "Answer." }, title: "Answer", place: { mode: "runner" } }) });
    const claim = await store.claim(runId, runner, { leaseMs: LEASE_MS });
    const { startedAt } = await store.runs.get(runId);
    const got = await computerForClaim({ runId, agentId: "agent-1", claim, epoch: claim.epoch, server, startedAt, computer: { kind: "sandbox", provider: "daytona" }, holder: { runner, incarnation: `${runner}-1` } }, store, {
      mode: 2, kinds: KINDS, sealKey, providers, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: MINUTE, network: "none" }),
      workspace: archilWorkspace(disk, runKey("acme", runId)), check: { readBackOf, epoch: claim.epoch }, revokeMount: async () => void revoked.push(runId), inheritMount: () => {}, startNow: true, now: () => clock.now, log: (line) => log.push(line), hadComputer: async () => claim.epoch > 1, close: runnerCloseOf(new AbortController().signal), ...(keepsUnsaved ? { keepsUnsaved } : {}), ...(prices ? { spec: () => ({ image: "agentrun/computer:test", lifetimeMs: MINUTE, network: "none", cpus: 2, memoryMb: 4096 }), compute: { ledger: ledgerOf(admitted), env: prices } } : {}),
    });
    return { claim, got, startedAt };
  };
  const ended = runEndComputers({ store, computers: { providers, kinds: KINDS, keyOf: async () => "fake-test-key", launch() {}, launches: () => false }, env: {}, sealKey, log: (line) => log.push(line), timeoutMs: 500, retryMs: 5, watchMs });
  const end = async ({ claim, got, startedAt }, patch = { state: "ended", outcome: "completed" }) => {
    account.plant.file("/workspace/last.txt", "made up, last\n");
    const saved = await got.finalSync.sync({ last: true });
    const kept = saved.ok ? false : (await got.finalSync.keepUnsaved?.()) ?? false;
    const waiting = (await store.commandsOf([{ runId: claim.runId, after: 0 }])).get(claim.runId) ?? [];
    await store.runs.update(claim, patch, { take: waiting.map(({ id }) => id) });
    // As the claim's holder asks them: the release comes after a keep too.
    await got.parkUnsaved?.();
    await got.release("ended");
    await store.release(claim);
    await ended({ runId: claim.runId, epoch: claim.epoch, startedAt });
    return kept;
  };
  const sweep = () => sweepKept({ settings: store.settings, runs: store.runs, now: clock.now, providerOf: async () => account.provider, log: (line) => log.push(line) });
  /** The log's lines of the event `name`, each its fields. */
  const lines = (name) => log.map((line) => Object.fromEntries([...line.matchAll(/([a-z_]+)=(\S+)/g)].map(([, key, value]) => [key, value]))).filter((line) => line.event === name);
  /** The time of its computers that its turns booked, as `[from, to]`, a stretch each. */
  const booked = () => admitted.flatMap((id) => { const at = /@(\d+)-(\d+)#\d+$/.exec(id); return at ? [[Number(at[1]), Number(at[2])]] : []; });
  return { account, booked, clock, disk, end, lines, log, revoked, row: (runId = "run-1") => readKept(store.settings, runId), store, sweep, turn };
}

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

for (const [why, outcome, given, patch] of [
  ["its programs could not all be ended", "programs_not_ended", { programs: { exec: ({ argv }) => ({ exitCode: argv.at(-1) === END_LEFT ? 1 : 0, stdout: new Uint8Array(0), stderr: new Uint8Array(0), timedOut: false, truncated: false }) } }],
  ["it was cancelled", "kept", {}, { state: "stopped", outcome: "cancelled" }],
  ["it failed", "kept", {}, { state: "failed" }],
])
  test(`a run whose last save failed keeps no computer past its end where ${why}`, async (t) => {
    const one = await unsavedRun(t, given);
    one.disk.away = true;
    await one.end(await one.turn("runner-a"), patch);
    assert.deepEqual(one.lines(KEPT).map((line) => line.outcome), [outcome]);
    assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
    assert.equal(await one.store.settings.get(unsavedKeepKeyOf("agent-1", "run-1")), undefined, "and no note of a keep is left");
  });

/** A cancel of the run as the API sends one to a run whose turn is over. */
const cancelOver = (one, terminal = true) => cancel(one.store, { id: "run-1", terminal });
const offMarks = async (one) => (await one.store.settings.all({ prefix: "computer_unsaved_" })).map(({ key }) => key);

for (const [how, patch, requested] of [["completed", { state: "ended", outcome: "completed" }, false], ["was stopped by a person", { state: "stopped", outcome: "stopped" }, true]])
  for (const by of ["its runner", "the next sweep"])
    test(`a cancel of a run that ${how} ends the computer kept for its files, by ${by}`, async (t) => {
      const one = await unsavedRun(t, by === "its runner" ? { watchMs: 10 } : {});
      one.disk.away = true;
      assert.equal(await one.end(await one.turn("runner-a"), patch), true, one.log.join("\n"));
      const before = await one.store.runs.get("run-1");
      assert.deepEqual(one.account.calls, [["create", "c1"]]);
      // A stopped run rests, so the API reads it as not over: its cancel is the store's.
      const sent = await cancel(one.store, { id: "run-1", terminal: !requested });
      assert.equal(sent.requested, requested);
      if (by === "its runner") for (let i = 0; i < 500 && one.account.calls.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      else await one.sweep();
      assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]], one.log.join("\n"));
      const { state, outcome } = await one.store.runs.get("run-1");
      assert.deepEqual([state, outcome], requested ? ["stopped", "cancelled"] : [before.state, before.outcome], "a run that completed stays as it ended");
      // Sent again, as a host does until it is answered: nothing more happens.
      assert.equal((await cancelOver(one)).requested, false);
      await one.sweep();
      assert.equal(one.account.calls.length, 2);
      assert.deepEqual(await offMarks(one), []);
      assert.equal(await one.row(), undefined);
    });

for (const taken of [true, false])
  test(`a cancel that comes while a finished turn's last save is still open leaves the computer that end keeps: ${taken ? "the next message takes it with its files" : "it goes at its time"}, and no turn books the time it was kept`, async (t) => {
    const one = await unsavedRun(t);
    const first = await one.turn("runner-a");
    one.disk.away = true;
    one.clock.now += MINUTE;
    assert.equal((await cancelOver(one)).requested, false);
    assert.equal(await one.end(first), true, one.log.join("\n"));
    const keptAt = one.clock.now;
    const worked = one.booked();
    assert.equal(worked.reduce((sum, [from, to]) => sum + to - from, 0), MINUTE);
    if (taken) {
      one.disk.away = false;
      one.clock.now += 6 * MINUTE;
      await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
      const takenAt = one.clock.now;
      const next = await one.turn("runner-b");
      await next.got.finalSync.open();
      assert.equal(Buffer.from(one.disk.files.get(`${runKey("acme", "run-1")}/last.txt`)).toString(), "made up, last\n");
      one.clock.now += MINUTE;
      await one.end(next);
      const later = one.booked().slice(worked.length);
      assert.ok(later.every(([from]) => from >= takenAt), JSON.stringify({ keptAt, takenAt, later }));
      assert.equal(later.reduce((sum, [from, to]) => sum + to - from, 0), MINUTE);
    } else {
      one.clock.now += KEEP_MS + 1_000;
      await one.sweep();
      // The row that says it is gone comes off at the next one.
      await one.sweep();
      assert.deepEqual(one.booked(), worked);
    }
    assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
    assert.deepEqual([await offMarks(one), await one.row()], [[], undefined]);
  });

/** `then` happens right after the run's row was read next. */
const afterNextRead = (one, then) => {
  const { runs } = one.store;
  const get = runs.get.bind(runs);
  runs.get = async (id) => {
    const row = await get(id);
    runs.get = get;
    await then();
    return row;
  };
};

test("a cancel whose turn ends by itself while it is written ends the computer that end keeps", async (t) => {
  const one = await unsavedRun(t);
  const first = await one.turn("runner-a");
  one.disk.away = true;
  afterNextRead(one, async () => assert.equal(await one.end(first), true, one.log.join("\n")));
  assert.equal((await cancelOver(one, false)).requested, false);
  await one.sweep();
  assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
  assert.deepEqual([await offMarks(one), await one.row()], [[], undefined]);
});

for (const [when, claimed] of [["waits for a runner", false], ["is with a runner", true]])
  for (const [since, before] of [["since the cancel read the run", false], ["before that", true]])
    test(`a cancel of a turn that is over leaves its computer to a message that ${when}, come ${since}`, async (t) => {
      const one = await unsavedRun(t);
      one.disk.away = true;
      assert.equal(await one.end(await one.turn("runner-a")), true, one.log.join("\n"));
      const message = async () => {
        await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
        if (claimed) await one.turn("runner-b");
      };
      if (before) await message();
      else afterNextRead(one, message);
      assert.equal((await cancelOver(one)).requested, false);
      await one.sweep();
      assert.deepEqual(one.account.calls, [["create", "c1"]]);
      assert.equal((await one.row())?.id, claimed ? undefined : "c1", "it stands for the message until a runner has taken it");
    });

test("a cancel of a run that ended with nothing kept changes nothing", async (t) => {
  const one = await unsavedRun(t);
  await one.end(await one.turn("runner-a"));
  const before = await one.store.runs.get("run-1");
  assert.equal((await cancelOver(one)).requested, false);
  assert.deepEqual(await one.store.runs.get("run-1"), before);
  assert.deepEqual([await offMarks(one), one.account.calls], [[], [["create", "c1"], ["delete", "c1"]]]);
});

for (const [what, prices, kept] of [
  ["a price for one of its resources alone", PRICES, true],
  ["no price", {}, false],
  ["time that no claim books", null, false],
])
  test(`a computer whose provider has ${what} ${kept ? "is kept for its files" : "goes at its run's end, though files are not saved"}`, async (t) => {
    const one = await unsavedRun(t, { prices });
    one.disk.away = true;
    assert.equal(await one.end(await one.turn("runner-a")), kept, one.log.join("\n"));
    assert.deepEqual(one.lines(KEPT).map((line) => line.outcome), [kept ? "kept" : "no_price"]);
    assert.deepEqual(one.account.calls, kept ? [["create", "c1"]] : [["create", "c1"], ["delete", "c1"]]);
    assert.equal((await one.row())?.id, kept ? "c1" : undefined);
  });

/** A run kept for its files, its next message's claim begun while the disk answers no write: `land()` lets them through. */
async function besideRun(t) {
  const one = await unsavedRun(t);
  one.disk.away = true;
  assert.equal(await one.end(await one.turn("runner-a")), true, one.log.join("\n"));
  one.disk.away = false;
  let land;
  one.disk.held = new Promise((resolve) => (land = resolve));
  await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
  return { one, next: await one.turn("runner-b"), land };
}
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
