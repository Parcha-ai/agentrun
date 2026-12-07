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
import { computerNameFor, readBackOf, releaseOlder, runLabels } from "@parcha/agentrun-computer";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { claimComputer, localWorkspace, serverIdOf } = await import("../dist/workspace/index.js");
const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");
const { sweepServerComputers } = await import("../dist/workspace/computer-janitor.js");
const { releaseOlderBrowsers } = await import("../dist/browser-computer.js");

const RUN = "run-1";
/** The label a run's computer carries its run's start in (the run row's started_at). */
const START = "agentrun.run.start";
const T0 = 1_800_000_000_000;
const LIFETIME_MS = 60 * 60_000;
const SEAL_KEY = Buffer.alloc(32, 7);
/** How far past its deadline another server's computer, or one with no server label, is left before a janitor ends it
 *  (computer-janitor.ts DEADLINE_SKEW_MS): its deadline is on its maker's clock, the sweep reads its own. */
const SKEW_MS = 15 * 60_000;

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

/** A server: its own store (on the shared `clock`), with an agent whose computer is `computer` (a Docker sandbox, by
 *  default) on `vendor`; `run()` makes run RUN, `claim(leaseMs)` takes it (the next epoch) and `computer(claim)` starts
 *  its computer as the runner's claim does; `end(claim)` ends the run; `runEnd(epoch)` is the run's end for its
 *  computers; `sweep()` the computer janitor's pass over its providers. */
async function server(t, clock, vendor, computer = { kind: "sandbox", provider: "docker" }) {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "server-scoped-run-")));
  const store = await openSqliteStore({ dataDir: dir, role: "server", now: () => clock.now });
  t.after(async () => {
    await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  const root = join(dir, "work");
  mkdirSync(root);
  await store.agents.create({ id: "agent-1", name: "Box" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", computer } });
  const computers = { kinds: KINDS, providers: { [computer.provider]: () => vendor.provider() } };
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
    computer: (claim) => claimComputer({ runId: RUN, epoch: claim.epoch, computer }, store, deps),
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
  assert.equal(madeB.labels["agentrun.run.server"], b.id);
  assert.equal(madeA1.labels["agentrun.run.server"], a.id);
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

  // Past its deadline by more than the clocks' skew, any server's janitor ends it: C's, whose store has no run of that id
  // at all. Within the skew, C's clock may be ahead of B's: it leaves it.
  clock.now = vendor.deadlines().get(madeB.id) + 1;
  assert.deepEqual(await c.sweep(), [{ provider: "docker", swept: { ok: true, value: { deleted: [], kept: 0 } } }], "just past its deadline, within the skew, another server's janitor leaves it");
  clock.now = vendor.deadlines().get(madeB.id) + SKEW_MS;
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

/** A run made at T0 whose `epoch`th claim's computer (the tenth, by default) outlived it (its delete failed), the run's
 *  row removed, then a run of the same id made again a second later: the server, the vendor, the clock, and the old
 *  computer as the vendor made it. */
async function remade(t, epoch = 10) {
  const clock = { now: T0 };
  const vendor = account(clock);
  const a = await server(t, clock, vendor);
  await a.run();
  // The claims before it lost before they got to a computer (each lease runs out), then the last makes one.
  for (let lost = 1; lost < epoch; lost += 1) {
    await a.claim();
    clock.now += 2_000;
  }
  const tenth = await a.claim();
  assert.equal(tenth.epoch, epoch);
  const old = await a.computer(tenth);
  const [madeOld] = vendor.made;
  assert.equal(madeOld.labels["agentrun.epoch"], String(epoch));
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
  // The new run's claims come a skew's length later, so its own computers' deadlines fall after the old one's and the skew.
  clock.now += SKEW_MS;
  const { one, two, madeTwo } = await claimsOneAndTwo(a, vendor, clock);
  // A claim that holds the run past the old computer's deadline: a claim's own epoch's computer is never swept, and the
  // old one's epoch (10) is above it.
  clock.now += 2_000;
  const held = await a.claim(2 * LIFETIME_MS);
  assert.equal(held.epoch, 3);
  assert.deepEqual(await a.sweep(), [{ provider: "docker", swept: { ok: true, value: { deleted: [], kept: 1 } } }], "before its deadline the old one is left (and the new run's epoch-2 one is not past its own)");
  clock.now = vendor.deadlines().get(madeOld.id) + 1;
  assert.deepEqual(await a.sweep(), [{ provider: "docker", swept: { ok: true, value: { deleted: [], kept: 1 } } }], "just past its deadline, within the skew, it is left: it is no run's of this store");
  clock.now = vendor.deadlines().get(madeOld.id) + SKEW_MS;
  assert.deepEqual(await a.sweep(), [{ provider: "docker", swept: { ok: true, value: { deleted: [madeOld.name], kept: 1 } } }], "past its deadline and the skew the janitor ends the old run's computer, its epoch above the claim's notwithstanding");
  assert.deepEqual(vendor.live(), [madeTwo.id]);
  for (const answer of [one, two]) await answer.release().catch(() => {});
});

test("a run made again under a freed id: the old run's computer left at the new run's own claim epoch (2) is never kept or let go as that claim's: the new run's epoch-2 claim makes its own, and its next claim and its end leave the old one", async (t) => {
  const { a, vendor, clock, madeOld } = await remade(t, 2);
  const { one, two, madeTwo } = await claimsOneAndTwo(a, vendor, clock);
  assert.equal(vendor.made.length, 3, `each claim of the new run made a computer of its own: ${JSON.stringify(vendor.made)}`);
  assert.notEqual(madeTwo.id, madeOld.id, "the epoch-2 claim's computer is its own, never the old run's of that epoch");
  assert.deepEqual(vendor.live(), [madeOld.id, madeTwo.id].sort(), "the epoch-2 claim let go of the new run's epoch-1 computer, and left the old run's");
  // The run's third claim, and the run's end there: the new run's epoch-2 computer is let go, the old run's never.
  clock.now += 2_000;
  const third = await a.claim();
  await a.end(third);
  await a.runEnd(third.epoch);
  assert.deepEqual(vendor.live(), [madeOld.id], `the run's end let go of its own computers alone: ${JSON.stringify(a.said)}`);
  for (const answer of [one, two]) await answer.release().catch(() => {});
});

// ---------------- The red team's attacks on this change (rt4440-serve.test.mjs), each a test here. ----------------

test("rt4440 claim 2: a run id freed and made again: the old run's leaked computer at a higher epoch fences the new run's takeover", async (t) => {
  const clock = { now: T0 };
  const vendor = account(clock);
  const a = await server(t, clock, vendor);
  await a.run();
  // The old run is claimed three times (runners lost): epoch 3 holds a computer whose delete fails.
  let claim;
  for (let i = 0; i < 3; i++) { clock.now += 2_000; claim = await a.claim(); }
  assert.equal(claim.epoch, 3);
  await a.computer(claim);
  const leaked = vendor.made.at(-1);
  vendor.failing.releases = true;
  await a.end(claim);
  await a.runEnd(3).catch(() => {});
  vendor.failing.releases = false;
  await a.store.runs.remove(RUN);
  assert.ok(vendor.live().includes(leaked.id), "the old run's epoch-3 computer runs on");

  clock.now += 1_000;
  await a.run();
  const first = await a.claim();
  assert.equal(first.epoch, 1);
  await a.computer(first); // made fresh: holds (request carries the new start)
  assert.notEqual(vendor.made.at(-1).id, leaked.id, "the new run's first claim never gets the old computer");
  // The red team's receipt here read that the two incarnations' labels differ by epoch alone; they now differ by the
  // run's start too, which is what lets every listing tell them apart.
  assert.deepEqual(vendor.made.at(-1).labels, { ...leaked.labels, "agentrun.epoch": "1", [START]: String(clock.now) }, "the two incarnations' labels differ by epoch and by the run's start");

  clock.now += 2_000;
  const second = await a.claim();
  assert.equal(second.epoch, 2);
  let fenced;
  try { await a.computer(second); } catch (error) { fenced = error; }
  const direct = await releaseOlder(vendor.provider(), RUN, 2, { labels: { "agentrun.run.server": a.id, [START]: String(clock.now - 2_000) } });
  assert.equal(direct.ok, true, `the claim's releaseOlder at epoch 2, by run, server and start: ${direct.ok ? "" : direct.error.message}`);
  // The new run ends at epoch 2 (releaseOlder at 3): the deleted run's epoch-3 computer is never taken as this run's own.
  await a.end(second);
  await a.runEnd(2);
  assert.equal(fenced, undefined, `the new run's takeover is refused by the deleted run's computer: ${fenced?.message}`);
  assert.deepEqual(vendor.live(), [leaked.id], `the new run's end let go of its own alone, and left the leaked one: ${JSON.stringify(a.said)}`);
});

test("rt4440 claim 4: a third server whose clock runs ahead ends another server's held computer before its deadline", async (t) => {
  const clock = { now: T0 };
  const vendor = account(clock);
  const [b, c] = [await server(t, clock, vendor), await server(t, clock, vendor)];
  await b.run();
  const claimB = await b.claim();
  await b.computer(claimB);
  const [madeB] = vendor.made;
  const due = vendor.deadlines().get(madeB.id);
  // Real time is 5 minutes before B's computer's deadline; C's process clock reads 10 minutes ahead.
  clock.now = due - 5 * 60_000;
  const skewed = sweepServerComputers({ store: c.store, computers: { kinds: KINDS, providers: { docker: () => vendor.provider() } }, now: () => clock.now + 10 * 60_000, log: () => {} });
  const ownB = await b.sweep();
  assert.deepEqual(ownB[0].swept.value.deleted, [], "B's own janitor leaves it");
  await skewed;
  assert.deepEqual(vendor.live(), [madeB.id], "C's janitor ended B's computer, held by B's claim, 5 minutes before its deadline");
});

test("rt4440 claim 1 (browser kind): two servers' run-1 browser sessions carry no server label: B's claim at epoch 2 releases A's live session", async () => {
  // A browser provider on one vendor account (Browserbase's sessions keyed by userMetadata).
  const sessions = new Map();
  const provider = {
    id: "browserbase", version: "0",
    capabilities: () => ({ lifetime: "vendor", maxLifetimeMs: 3_600_000, browser: {} }),
    async list(labels) { return { ok: true, value: [...sessions.values()].filter((s) => Object.entries(labels).every(([k, v]) => s.labels[k] === v)).map((s) => ({ ref: s.ref, labels: s.labels, state: "running", network: "open" })) }; },
    async release(ref) { sessions.delete(ref.id); return { ok: true, value: undefined }; },
  };
  const [SA, SB] = ["0123456789ab", "ba9876543210"];
  // Server A's run-1 at epoch 1 opened a session, labelled as planeBrowser labels it: runLabels(run, epoch, server, start).
  sessions.set("bs-A", { ref: { id: "bs-A", name: "bs-A" }, labels: runLabels(RUN, 1, SA, T0) });
  // And B's own run-1's at epoch 1, which B's sweep does release.
  sessions.set("bs-B", { ref: { id: "bs-B", name: "bs-B" }, labels: runLabels(RUN, 1, SB, T0) });
  // Server B's run-1, its second claim, opens the plane browser: its sweep of older sessions.
  const swept = await releaseOlderBrowsers(provider, { runId: RUN, epoch: 2, server: SB, startedAt: T0 }, { sleep: async () => {} });
  assert.ok(sessions.has("bs-A"), "B's claim released server A's live browser session of the same run id");
  assert.deepEqual([...swept.keys()], ["bs-B"], "B's own earlier session alone");
});

/** A browser vendor's one account (Browserbase's sessions, say) that servers share: each session under its labels. */
function browserAccount() {
  const sessions = new Map();
  const provider = () => ({
    id: "local-chrome",
    version: "0",
    capabilities: () => ({ lifetime: "vendor", maxLifetimeMs: 3_600_000, network: ["open"], groups: ["cdp"] }),
    check: () => [],
    async list(labels) {
      return { ok: true, value: [...sessions].filter(([, one]) => Object.entries(labels).every(([name, value]) => one.labels[name] === value)).map(([id, one]) => ({ ref: { id, name: id }, labels: one.labels, state: "running", network: "open" })) };
    },
    async create(spec) {
      const id = `bs-${sessions.size + 1}`;
      sessions.set(id, { labels: { ...spec.labels } });
      return { ok: true, value: { id, name: id } };
    },
    async release(ref) {
      sessions.delete(ref.id);
      return { ok: true, value: undefined };
    },
  });
  return { provider, sessions, live: () => [...sessions.keys()].sort() };
}

/** A session's labels without custody's tag. */
const untagged = ({ "agentrun.session": _tag, ...labels }) => labels;

test("two servers' runs of one id whose agent's computer is a browser: each session carries its server and its run's start, and B's claim and B's run's end let go of B's own sessions alone, never A's of the same run id nor one of B's earlier run of the id", async (t) => {
  const clock = { now: T0 };
  const vendor = browserAccount();
  const computer = { kind: "browser", provider: "local-chrome" };
  const [a, b] = [await server(t, clock, vendor, computer), await server(t, clock, vendor, computer)];
  await a.run();
  await b.run();
  // Each server's run-1 at epoch 1 opens a session through its claim's browser.
  const a1 = await a.computer(await a.claim());
  const sessionA = await a1.computer.browser.open("ar-run-1-1", 60);
  const b1 = await b.computer(await b.claim());
  const sessionB1 = await b1.computer.browser.open("ar-run-1-1", 60);
  assert.deepEqual(untagged(vendor.sessions.get(sessionA).labels), runLabels(RUN, 1, a.id, T0), "A's session carries A's server and its run's start");
  assert.deepEqual(untagged(vendor.sessions.get(sessionB1).labels), runLabels(RUN, 1, b.id, T0));
  // A session of B's earlier run of the id (removed, then made again), left at a later epoch.
  vendor.sessions.set("bs-earlier", { labels: { ...runLabels(RUN, 5, b.id, T0 - 60_000), "agentrun.session": "ar-run-1-5" } });

  // B's runner is lost; its next claim (epoch 2) releases B's epoch-1 session alone, unfenced by the earlier run's epoch 5.
  clock.now += 2_000;
  const second = await b.claim();
  assert.equal(second.epoch, 2);
  const b2 = await b.computer(second);
  assert.deepEqual([...(b2.computer.browser.sweptOlder ?? new Map()).keys()], [sessionB1], "B's earlier claim's session alone");
  assert.deepEqual(vendor.live(), [sessionA, "bs-earlier"].sort(), "A's session and B's earlier run's run on");
  const sessionB2 = await b2.computer.browser.open("ar-run-1-2", 60);
  assert.deepEqual(untagged(vendor.sessions.get(sessionB2).labels), runLabels(RUN, 2, b.id, T0));

  // B's run ends at that claim: its end lets go of B's sessions alone.
  await b.end(second);
  await b.runEnd(2);
  assert.deepEqual(vendor.live(), [sessionA, "bs-earlier"].sort(), `B's run's end let go of B's own sessions alone: ${JSON.stringify(b.said)}`);
  assert.deepEqual(b.said.filter((line) => /could not be let go/.test(line)), [], "and said no failure");
  for (const answer of [a1, b1, b2]) await answer.release().catch(() => {});
});
