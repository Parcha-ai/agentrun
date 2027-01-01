// A run of a synced sandbox over a real store, whose last save can be made to fail: what the tests of a computer kept for
// a run's unsaved files share (workspace-computer-kept-store.test.mjs, workspace-kept-save.test.mjs).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { readBackOf } from "@parcha/agentrun-computer";
import { wakeTarget } from "../dist/run-wakes.js";
import { serverFilesOn } from "../dist/store/server-files.js";
import { launchBody } from "../dist/run-launch.js";
import { launchValuesOf } from "../dist/handed-values.js";
import { heldRedactorOf } from "../dist/runner/redact.js";
import { putSealedKey } from "../dist/server-keys.js";
import { sealRunLaunch } from "../dist/store/seal.js";
import { archilMount } from "../dist/workspace/archil-claim.js";
import { intervalWrites } from "../dist/workspace/computer-intervals.js";
import { readKept, sweepKept } from "../dist/workspace/computer-kept.js";
import { archilWorkspace, computerForClaim, runKey, serverIdOf } from "../dist/workspace/index.js";
import { openRunWorkspace } from "../dist/workspace/run-workspace.js";
import { runnerCloseOf } from "../dist/workspace/open-commands.js";
import { runEndComputers } from "../dist/workspace/run-end-computers.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { storeOn } from "./store-helpers.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

import { commitWrites } from "@earendil-works/pi-durable/testing";
import { journalEntries } from "../dist/runner/journal-reader.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { lostNote } from "../dist/runner/final-sync.js";
import { FOLDER_SYNC_FAILED } from "../dist/timeline/index.js";

export const scheduleWake = (store, nextAt, agentId) => store.triggers.create({ id: "alarm", name: "alarm", agentId, enabled: true, nextAt, catchupWindowS: 3600,
  source: { kind: "schedule", at: new Date(nextAt).toISOString() }, target: wakeTarget("run-1", { by: "run", reason: "Continue." }) });
export function holding(t, one) {
  const { promise, resolve } = Promise.withResolvers();
  one.disk.held = promise;
  t.after(() => resolve());
  return resolve;
}
const MINUTE = 60_000;
/** Shorter than a keep's 10 minutes: the row still stands when the lease of the runner that is gone has run out. */
export const LEASE_MS = 8 * MINUTE;

/** A vendor's account with one kind of sandbox, whose folder is `root`; `calls` holds each create and delete. */
export function vendor(root, more, copy = false) {
  const computer = fakeComputer(root, more);
  Object.assign(computer.overrides, more?.overrides);
  const held = new Map();
  const calls = [];
  let tar;
  computer.overrides["tar.pull.begin"] = ({ path }) => ((tar = execFileSync("tar", ["-cf", "-", "-C", join(root, relative("/workspace", path)), "."])), { id: "pull-1" });
  computer.overrides["tar.pull.read"] = () => ({ data: tar.toString("base64"), eof: true });
  computer.overrides["tar.pull.end"] = () => ({});
  const call = (method, params, options) => (!copy && method.startsWith("tar.push.") ? Promise.resolve({ ok: true, value: method === "tar.push.begin" ? { id: "push-1" } : {} }) : computer.client.call(method, params, options));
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
    attach: async ({ id }) => (held.has(id) ? { ok: true, value: { id, name: id, spec: { image: "i", user: "1000:1000", network: "none", ...(held.get(id).mount ? { mount: readBackOf(held.get(id).mount, Number(held.get(id).labels["agentrun.epoch"])) } : {}) } } } : { ok: false, error: { code: "not_found", message: `no computer ${id}` } }),
    async release({ id }, how, context) {
      if (how === "delete" && held.get(id)?.mount?.kind === "archil") {
        await more?.checkin?.();
        await context?.afterCheckin?.();
      }
      if (how === "delete" && held.delete(id)) calls.push(["delete", id]);
      return { ok: true, value: undefined };
    },
  };
  return { provider, calls, plant: computer.plant, client, overrides: computer.overrides };
}

/** A ledger that takes every booking, and a price for one of the sandbox's resources. */
const ledgerOf = (admitted) => ({ paid: { admit: async ({ id }) => (admitted.push(id), {}), settle: async (_id, usd) => usd }, pause: async () => {} });
export const PRICES = { AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.000002" };

/** What the run's root says of a last save that failed (final-sync.ts), in a commit under `claim`. */
export async function sayLost(store, claim, computer = "c1") {
  const journal = store.journal(claim);
  const root = await journal.conversation(1, BACKGROUND_CONTEXT);
  await commitWrites(journal, [...(root ? [] : [{ type: "conversation", value: { id: 1 } }]), { type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: FOLDER_SYNC_FAILED, data: lostNote({ code: "failed" }, "daytona", 45_000, (text) => text, computer) } }], BACKGROUND_CONTEXT);
}

/** A run on a synced sandbox over the store, handed `key` for its tools where given, whose disk refuses every write while `disk.away`. `turn(runner)`: a claim of
 *  the run and its computer, with `run` its row's changes; `end(turn, patch)`: its last save, what a run's end does next
 *  where that failed (final-sync.ts, spec-holds.ts), the end's commit, and the runner's work after it. */
export async function unsavedRun(t, { programs, shared, releaseCopy, commandSeconds, redact, worker, keepsUnsaved = true, watchMs, prices = PRICES, key, gpu, target, liveUsage, ledger, mount, copies } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentrun-unsaved-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "work"));
  const { store, clock, file } = shared ?? target ?? await storeOn(t);
  const sealKey = shared?.sealKey ?? randomBytes(32);
  const provider = mount?.workspace ? "modal" : "daytona";
  if (mount?.workspace) {
    for (const name of ["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"]) await putSealedKey(store, sealKey, name, "fake-test-key");
  } else if (!shared) {
    await putSealedKey(store, sealKey, "DAYTONA_API_KEY", "fake-test-key");
    if (mount) {
      await putSealedKey(store, sealKey, "DAYTONA_ARCHIL_EGRESS", "192.0.2.40:18100:42050");
      await putSealedKey(store, sealKey, "AGENTRUN_DAYTONA_SNAPSHOT", "agentrun-box-archil");
    }
  }
  const account = vendor(join(root, "work"), programs, copies);
  const disk = mount?.workspace ? new FakeArchilDisk() : mount ?? target?.disk ?? new FakeArchilDisk();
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
  const providers = { [provider]: () => account.provider };
  const turn = async (runner, runId = "run-1", agentId = "agent-1", keep = keepsUnsaved) => {
    const nextProvider = typeof keep === "string" ? keep : provider;
    if (nextProvider !== provider) {
      await putSealedKey(store, sealKey, "MORPH_API_KEY", "fake-test-key");
      providers[nextProvider] = () => account.provider;
    }
    if (!(await store.agents.get(agentId))) await store.agents.create({ id: agentId, name: agentId }, { id: `${agentId}-rev`, kind: "agentic", body: { instructions: "Answer.", computer: { kind: "sandbox", provider } } });
    if (!(await store.runs.get(runId))) await store.runs.create({ id: runId, agentId, revisionId: `${agentId}-rev`, ...worker }, { body: launchBody({ input: { content: "Answer." }, title: "Answer", place: { mode: "runner" }, ...(copies && { oneFileSystem: "agent" }), ...(commandSeconds ? { commandSeconds } : {}), ...(liveUsage ? { hostScope: { source: "fixture", kind: "run", id: runId, version: "1" }, features: { live_usage_v1: true } } : {}) }), ...(key ? { sealed: sealRunLaunch(sealKey, runId, { keys: { TOOL_KEY: key } }) } : {}) });
    const claim = await store.claim(runId, runner, { leaseMs: LEASE_MS });
    const { startedAt } = await store.runs.get(runId);
    const got = await computerForClaim({ runId, agentId, claim, epoch: claim.epoch, server, startedAt, commandSeconds, computer: { kind: "sandbox", provider: nextProvider }, holder: { runner, incarnation: `${runner}-1` } }, store, {
      mode: 2, kinds: KINDS, sealKey, providers, redact, releaseCopy, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: MINUTE, network: "none" }),
      workspace: copies ? (await openRunWorkspace({ mode: 2, copies, agentId, runId, redact: heldRedactorOf([], []), archil: { disk, serverFiles: await serverFilesOn(store, disk.id), region: "aws-us-east-1" }, log: line => log.push(line) })).workspace
        : archilWorkspace(disk, runKey("acme", runId), mount?.workspace ?? (mount && { region: "aws-us-east-1", mountToken: () => "fake-mount" })),
      ...(mount?.workspace ? { ...archilMount({ disk }), archilCleanup: mount.cleanup } : mount && { mountDisk: () => disk.id }), check: { readBackOf, epoch: claim.epoch }, revokeMount: async () => { revoked.push(runId); await mount?.revoke?.(); }, inheritMount: () => {}, startNow: true, now: () => clock.now, log: (line) => log.push(line), hadComputer: async () => claim.epoch > 1, close: runnerCloseOf(new AbortController().signal), keepsUnsaved: typeof keep === "string" ? keepsUnsaved : keep,
      ...(prices ? { spec: () => ({ image: "agentrun/computer:test", lifetimeMs: MINUTE, network: "none", cpus: 2, memoryMb: 4096, ...(gpu ? { gpu } : {}) }), compute: { ledger: ledger ?? ledgerOf(admitted), env: prices } } : {}),
    });
    return { claim, got, startedAt };
  };
  const ended = runEndComputers({ store, computers: { providers, kinds: KINDS, keyOf: async () => "fake-test-key", launch() {}, launches: () => false }, env: {}, sealKey, log: (line) => log.push(line), timeoutMs: 500, retryMs: 5, watchMs });
  const end = async ({ claim, got, startedAt }, patch = { state: "ended", outcome: "completed" }, { said = false } = {}) => {
    account.plant.file("/workspace/last.txt", "made up, last\n");
    const saved = await got.finalSync.sync({ last: true });
    const kept = saved.ok ? false : (await got.finalSync.keepUnsaved?.()) ?? false;
    if (said && !saved.ok) await sayLost(store, claim);
    const waiting = (await store.commandsOf([{ runId: claim.runId, after: 0 }])).get(claim.runId) ?? [];
    await store.runs.update(claim, patch, { take: waiting.map(({ id }) => id) });
    // As the claim's holder asks them: the release comes after a keep too.
    await got.parkUnsaved?.();
    await got.release("ended");
    await store.release(claim);
    await ended({ runId: claim.runId, epoch: claim.epoch, startedAt });
    return kept;
  };
  const writes = intervalWrites(store, line => log.push(line), () => clock.now);
  const sweep = () => sweepKept({ store, deleted: (provider, id) => writes.ended(provider, id), settings: store.settings, runs: store.runs, now: clock.now, providerOf: async () => account.provider, log: (line) => log.push(line) });
  /** The time of its computers that its turns booked, as `[from, to]`, a stretch each. */
  const booked = () => admitted.flatMap((id) => { const at = /@(\d+)-(\d+)#\d+$/.exec(id); return at ? [[Number(at[1]), Number(at[2])]] : []; });
  /** What a save out of a kept computer has of `runner` (kept-save.ts). */
  const saves = (runner) => ({
    store, log: (line) => log.push(line), revokeMount: async () => {}, sweep, ...(runner ? { self: { runner, incarnation: `${runner}-1` } } : {}),
    providerOf: async (id) => (id === "daytona" ? account.provider : undefined),
    folderOf: async (run) => archilWorkspace(disk, runKey("acme", run.id)).syncStore(),
    redactFor: async (runId, sealed) => { const values = launchValuesOf(sealKey, runId, sealed); return values === "unreadable" ? undefined : heldRedactorOf([], values); },
  });
  /** The log's lines of the event `name`, each its fields. */
  const lines = (name) => log.map((line) => Object.fromEntries([...line.matchAll(/([a-z_]+)=(\S+)/g)].map(([, key, value]) => [key, value]))).filter((line) => line.event === name);
  const entries = async (runId = "run-1") => (await journalEntries(store.readJournal(runId), BACKGROUND_CONTEXT)).slice().sort((a, b) => Number(a.id) - Number(b.id));
  const text = (path, runId = "run-1") => { const at = disk.files.get(`${runKey("acme", runId)}/${path}`); return at && Buffer.from(at).toString(); };
  const notes = async () => (await store.settings.all({ prefix: "computer_unsaved" })).map(({ key }) => key);
  const pickup = async ({ agent, runner = "runner-b", keep, edited, reopen } = {}) => {
    if (reopen) await store.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
    const next = await turn(runner, "run-1", agent, keep);
    assert.equal(edited ? next.got.savedWhole : next.got.savedBeside, "c1");
    await next.got.finalSync.open();
    return next;
  };
  return { sealKey, file, account, booked, notes, pickup, saves, text, clock, disk, end, entries, lines, log, revoked, row: (runId = "run-1") => readKept(store.settings, runId), store, sweep, turn };
}

/** A run kept for its files, its next message's claim begun while the disk answers no write: `land()` lets them through. */
export async function besideRun(t) {
  const one = await unsavedRun(t);
  one.disk.away = true;
  assert.equal(await one.end(await one.turn("runner-a")), true, one.log.join("\n"));
  one.disk.away = false;
  let land;
  one.disk.held = new Promise((resolve) => (land = resolve));
  await one.store.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
  return { one, next: await one.turn("runner-b"), land };
}
