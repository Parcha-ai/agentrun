// A runner's stop to the next runner over a real store (SQLite, or Postgres with `npm run test:pg`): the row that keeps the
// run's computer is written, taken, moved on and taken off as that store gives it back, under the claims the store gives
// out. Every other case of a kept computer is in workspace-computer-kept.test.mjs, on a store in memory.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { bookedIn } from "../dist/paid-calls.js";
import { putSealedKey } from "../dist/server-keys.js";
import { RunnerClosing } from "../dist/workspace/archil-claim.js";
import { readKept, SAVE_KEPT_MS } from "../dist/workspace/computer-kept.js";
import { archilWorkspace, computerForClaim, runKey, serverIdOf } from "../dist/workspace/index.js";
import { runnerCloseOf } from "../dist/workspace/open-commands.js";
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
function vendor(root) {
  const computer = fakeComputer(root);
  const held = new Map();
  const calls = [];
  // The fake has no tar: a push into a new computer is taken as landed.
  const call = (method, params, options) => (method.startsWith("tar.push.") ? Promise.resolve({ ok: true, value: method === "tar.push.begin" ? { id: "push-1" } : {} }) : computer.client.call(method, params, options));
  const client = Object.assign(Object.create(computer.client), { call });
  const provider = {
    id: "fake", version: "0", check: () => [],
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    list: async () => ({ ok: true, value: [] }),
    async create(spec) {
      const id = `c${held.size + 1}`;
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
      if (how === "delete") calls.push(["delete", id]);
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
