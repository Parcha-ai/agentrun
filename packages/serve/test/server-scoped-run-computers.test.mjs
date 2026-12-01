// A run's computer is one server's, and one incarnation's of its run id. Two servers (two stores, each with its own
// server id) on one vendor account, each with a run of the same id started at the same store time: the claims
// (workspace/computer-deps.ts claimComputer), a takeover's release of the earlier claims' computers, the run's end
// (run-end-computers.ts) and the computer janitor (computer-janitor.ts) each hold to their own server's computers; the one
// exception is a computer whose deadline has passed, which any server's janitor ends. And a run id freed and made again
// (its row removed, a new run of the same id) never gets the old run's computer back at its first claim. The vendor is a
// stand-in for one account, in the providers' own create rule (computerNameFor): a computer is named after its create's
// request, so a create by a request that made one already is answered with that computer while its labels are the
// same, and refused as exists otherwise. Everything runs on the real SQLite store; no vendor, no network.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { computerNameFor, readBackOf } from "@parcha/agentrun-computer";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { claimComputer, localWorkspace, serverIdOf } = await import("../dist/workspace/index.js");
const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");
const { sweepServerComputers } = await import("../dist/workspace/computer-janitor.js");

const RUN = "run-1";
/** The label a run's computer carries its run's start in (the run row's started_at). */
const START = "agentrun.run.start";
const T0 = 1_800_000_000_000;
const LIFETIME_MS = 60 * 60_000;
const SEAL_KEY = Buffer.alloc(32, 7);

/** One vendor account (a Docker host shared by two servers): the computers it holds by name, each with its labels and
 *  deadline. Each server makes its own provider over it (`provider()`). `failing.releases` makes every delete fail. */
function account(clock) {
  const held = new Map();
  const made = [];
  const failing = { releases: false };
  const same = (a, b) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
  const provider = () => ({
    id: "docker",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    async list(labels) {
      const listed = [...held.values()].filter((one) => Object.entries(labels).every(([name, value]) => one.labels[name] === value));
      return { ok: true, value: listed.map((one) => ({ ref: one.ref, labels: one.labels, deadline: one.deadline, state: "running", network: "none" })) };
    },
    async create(spec, context) {
      const name = computerNameFor(context.requestId);
      const there = held.get(name);
      // The request made one already: the same computer while its labels are the same (a retry), else exists.
      if (there) return same(there.labels, spec.labels) ? { ok: true, value: there.ref } : { ok: false, error: { code: "exists", message: `${name} exists with other labels` } };
      const ref = { id: `m${made.length + 1}`, name };
      made.push({ ...ref, labels: { ...spec.labels } });
      held.set(name, { ref, labels: { ...spec.labels }, deadline: new Date(clock.now + spec.lifetimeMs), computer: fakeComputer(spec.mount.path) });
      return { ok: true, value: ref };
    },
    async connect(ref) {
      return { ok: true, value: { client: held.get(ref.name).computer.client, hello: { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] }, close: async () => {} } };
    },
    async attach(ref) {
      const read = await held.get(ref.name).computer.readBack();
      return { ok: true, value: { ...ref, spec: { image: "i", user: "1000:1000", network: "none", ...(read.ok ? { mount: read.value } : {}) } } };
    },
    async release(ref) {
      if (failing.releases) return { ok: false, error: { code: "unreachable", message: "the vendor did not answer the delete" } };
      held.delete(ref.name);
      return { ok: true, value: undefined };
    },
  });
  /** The ids of the computers the account holds now. */
  const live = () => [...held.values()].map((one) => one.ref.id).sort();
  /** Each held computer's id and deadline. */
  const deadlines = () => new Map([...held.values()].map((one) => [one.ref.id, one.deadline.getTime()]));
  return { provider, made, live, deadlines, failing };
}

/** A server: its own store (on the shared `clock`), with an agent whose computer is a Docker sandbox on `vendor`; `run()`
 *  makes run RUN, `claim(leaseMs)` takes it (the next epoch) and `computer(claim)` starts its computer as the runner's claim
 *  does; `end(claim)` ends the run; `runEnd(epoch)` is the run's end for its computers; `sweep()` the computer janitor's
 *  pass over its providers. */
async function server(t, clock, vendor) {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "server-scoped-run-")));
  const store = await openSqliteStore({ dataDir: dir, role: "server", now: () => clock.now });
  t.after(async () => {
    await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  const root = join(dir, "work");
  mkdirSync(root);
  await store.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", computer: { kind: "sandbox", provider: "docker" } } });
  const computers = { kinds: KINDS, providers: { docker: () => vendor.provider() } };
  const deps = { ...computers, mode: 1, sealKey: SEAL_KEY, workspace: localWorkspace(root), spec: () => ({ image: "agentrun/computer:test", lifetimeMs: LIFETIME_MS, network: "none" }), check: { readBackOf } };
  const said = [];
  return {
    store,
    id: await serverIdOf(store),
    said,
    run: () => store.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Work." }, title: "t", place: { mode: "runner" }, harness: "pi" } }),
    async claim(leaseMs = 1_000) {
      const [claim] = await store.runs.claimMany("runner-a", 1, { leaseMs });
      assert.ok(claim, "the run is claimed");
      return claim;
    },
    computer: (claim) => claimComputer({ runId: RUN, epoch: claim.epoch, computer: { kind: "sandbox", provider: "docker" } }, store, deps),
    end: (claim) => store.runs.update(claim, { state: "ended", outcome: "completed", endedAt: clock.now }),
    runEnd: (epoch) => runEndComputers({ store, computers, log: (line) => void said.push(line), retryMs: 20, timeoutMs: 2_000 })({ runId: RUN, epoch }),
    sweep: () => sweepServerComputers({ store, computers, now: () => clock.now, log: (line) => void said.push(line) }),
  };
}

test("two servers' runs of one id on one vendor account, started at the same store time: neither claim gets the other's computer, and neither server's takeover, run end or janitor ends the other's; any server's janitor ends one past its deadline", async (t) => {
  const clock = { now: T0 };
  const vendor = account(clock);
  const [a, b, c] = [await server(t, clock, vendor), await server(t, clock, vendor), await server(t, clock, vendor)];
  assert.notEqual(a.id, b.id, "two servers, two ids");
  await a.run();
  await b.run();
  assert.equal((await a.store.runs.get(RUN)).startedAt, (await b.store.runs.get(RUN)).startedAt, "the same run id, started at the same store time: only the server tells them apart");

  // B's claim makes B's computer; A's first claim makes one of its own, never answered with B's.
  const b1 = await b.computer(await b.claim());
  const [madeB] = vendor.made;
  const a1 = await a.computer(await a.claim());
  assert.equal(vendor.made.length, 2, `A's claim made a computer of its own: ${JSON.stringify(vendor.made)}`);
  const [, madeA1] = vendor.made;
  assert.notEqual(madeA1.name, madeB.name);
  assert.equal(madeB.labels["agentrun.server"], b.id);
  assert.equal(madeA1.labels["agentrun.server"], a.id);
  assert.deepEqual(vendor.live(), [madeB.id, madeA1.id].sort());

  // A's runner is lost; its next claim (epoch 2) releases A's earlier computer first, never B's of the same run id.
  clock.now += 2_000;
  const second = await a.claim();
  assert.equal(second.epoch, 2);
  const a2 = await a.computer(second);
  const madeA2 = vendor.made[2];
  assert.deepEqual(vendor.live(), [madeB.id, madeA2.id].sort(), "A's takeover released A's epoch-1 computer alone: B's runs on");

  // A's run ends at that claim: its run's end lets go of A's computers, never B's.
  await a.end(second);
  await a.runEnd(2);
  assert.deepEqual(vendor.live(), [madeB.id], `A's run's end let go of A's computers alone: ${JSON.stringify(a.said)}`);

  // A's janitor: A's run is over, and B's computer of that run id is B's to end until its deadline.
  const swept = await a.sweep();
  assert.deepEqual(swept, [{ provider: "docker", swept: { ok: true, value: { deleted: [], kept: 0 } } }]);
  assert.deepEqual(vendor.live(), [madeB.id], "A's janitor leaves B's computer before its deadline");

  // Past its deadline, any server's janitor ends it: C's, whose store has no run of that id at all.
  clock.now = vendor.deadlines().get(madeB.id) + 1;
  const late = await c.sweep();
  assert.deepEqual(late, [{ provider: "docker", swept: { ok: true, value: { deleted: [madeB.name], kept: 0 } } }]);
  assert.deepEqual(vendor.live(), []);
  for (const answer of [a1, a2, b1]) await answer.release().catch(() => {});
});

test("a run id freed and made again: the new run's first claim never gets the old run's computer, though its delete failed and it runs on under the same run id, epoch and server", async (t) => {
  const clock = { now: T0 };
  const vendor = account(clock);
  const a = await server(t, clock, vendor);
  await a.run();
  const first = await a.claim();
  const old = await a.computer(first);
  const [madeOld] = vendor.made;
  // Its release fails at the vendor: the computer runs on.
  vendor.failing.releases = true;
  await old.release().catch(() => {});
  vendor.failing.releases = false;
  assert.deepEqual(vendor.live(), [madeOld.id], "the old run's computer runs on");

  // The run ends and is removed; a new run of the same id is made later.
  await a.end(first);
  await a.store.runs.remove(RUN);
  assert.equal(await a.store.runs.get(RUN), undefined, "the run's row is gone");
  clock.now += 1_000;
  await a.run();
  const again = await a.claim();
  assert.equal(again.epoch, 1, "the new run's first claim is epoch 1, as the old run's was");
  const fresh = await a.computer(again);
  assert.equal(vendor.made.length, 2, `the new run's claim made a computer of its own: ${JSON.stringify(vendor.made)}`);
  const [, madeNew] = vendor.made;
  assert.notEqual(madeNew.id, madeOld.id, "never the old run's computer");
  assert.notEqual(madeNew.name, madeOld.name, "nor made under its name");
  const { [START]: newStart, ...newLabels } = madeNew.labels;
  const { [START]: oldStart, ...oldLabels } = madeOld.labels;
  assert.deepEqual(newLabels, oldLabels, "its run, its epoch and its server are the old one's");
  assert.equal(oldStart, String(T0), "the old one carries its run's start");
  assert.equal(newStart, String(T0 + 1_000), "the new one its own");
  await fresh.release();
  assert.deepEqual(vendor.live(), [madeOld.id], "the new run's release lets go of its own");
});

/** A run made at T0 whose tenth claim's computer outlived it (its delete failed), the run's row removed, then a run of
 *  the same id made again a second later: the server, the vendor, the clock, and the old computer as the vendor made it. */
async function remade(t) {
  const clock = { now: T0 };
  const vendor = account(clock);
  const a = await server(t, clock, vendor);
  await a.run();
  // Nine claims lost before they got to a computer (each lease runs out), then the tenth makes one.
  for (let lost = 1; lost <= 9; lost += 1) {
    await a.claim();
    clock.now += 2_000;
  }
  const tenth = await a.claim();
  assert.equal(tenth.epoch, 10);
  const old = await a.computer(tenth);
  const [madeOld] = vendor.made;
  assert.equal(madeOld.labels["agentrun.epoch"], "10");
  vendor.failing.releases = true;
  await old.release().catch(() => {});
  vendor.failing.releases = false;
  await a.end(tenth);
  await a.store.runs.remove(RUN);
  clock.now += 1_000;
  await a.run();
  assert.equal((await a.store.runs.get(RUN)).startedAt, clock.now, "the new run's start is a later one");
  return { a, vendor, clock, madeOld };
}

/** The new run's claims at epochs 1 and 2, each starting a computer: the epoch-2 one, and both as the vendor made them. */
async function claimsOneAndTwo(a, vendor, clock) {
  const first = await a.claim();
  assert.equal(first.epoch, 1);
  const one = await a.computer(first);
  clock.now += 2_000;
  const second = await a.claim();
  assert.equal(second.epoch, 2);
  const two = await a.computer(second);
  const [, madeOne, madeTwo] = vendor.made;
  return { one, two, madeOne, madeTwo };
}

test("a run made again under a freed id: the old run's computer left at a later epoch (epoch 10, its delete failed) is never adopted and never fences the new run's claims at epochs 1 and 2, nor its end", async (t) => {
  const { a, vendor, clock, madeOld } = await remade(t);
  const { one, two, madeOne, madeTwo } = await claimsOneAndTwo(a, vendor, clock);
  assert.equal(vendor.made.length, 3, `each claim of the new run made a computer of its own: ${JSON.stringify(vendor.made)}`);
  assert.ok(![madeOne.id, madeTwo.id].includes(madeOld.id), "never the old run's computer");
  assert.deepEqual([madeOne.labels[START], madeTwo.labels[START]], [String(clock.now - 2_000), String(clock.now - 2_000)], "both carry the new run's start");
  assert.deepEqual(vendor.live(), [madeOld.id, madeTwo.id].sort(), "the epoch-2 claim let go of the new run's epoch-1 computer, and left the old run's");

  // The new run ends at its epoch-2 claim: its end lets go of its own computers, and is not fenced by the old one's epoch.
  clock.now += 2_000;
  const third = await a.claim();
  await a.end(third);
  await a.runEnd(third.epoch);
  assert.deepEqual(vendor.live(), [madeOld.id], `the run's end let go of its own computers alone: ${JSON.stringify(a.said)}`);
  assert.deepEqual(a.said.filter((line) => /could not be let go/.test(line)), [], "and said no failure");
  for (const answer of [one, two]) await answer.release().catch(() => {});
});

test("a run made again under a freed id: while the new run is claimed, the computer janitor leaves the old run's leftover until its deadline, then ends it, and leaves the new run's", async (t) => {
  const { a, vendor, clock, madeOld } = await remade(t);
  const { one, two, madeTwo } = await claimsOneAndTwo(a, vendor, clock);
  // A claim that holds the run past the old computer's deadline: a claim's own epoch's computer is never swept, and the
  // old one's epoch (10) is above it.
  clock.now += 2_000;
  const held = await a.claim(2 * LIFETIME_MS);
  assert.equal(held.epoch, 3);
  assert.deepEqual(await a.sweep(), [{ provider: "docker", swept: { ok: true, value: { deleted: [], kept: 1 } } }], "before its deadline the old one is left (and the new run's epoch-2 one is not past its own)");
  clock.now = vendor.deadlines().get(madeOld.id) + 1;
  assert.deepEqual(await a.sweep(), [{ provider: "docker", swept: { ok: true, value: { deleted: [madeOld.name], kept: 1 } } }], "past its deadline the janitor ends the old run's computer, its epoch above the claim's notwithstanding");
  assert.deepEqual(vendor.live(), [madeTwo.id]);
  for (const answer of [one, two]) await answer.release().catch(() => {});
});
