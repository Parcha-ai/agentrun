// A runner hold given up with the caller (teeMeter's signal): a hold that landed is the caller's whatever the signal
// does after; a signal aborted before the hold is asked rejects at once; and a stop while a lost computer's remake
// waits on the run's process gives every hold back once and creates nothing more. Each hold is counted per id: none is
// given back twice, none kept.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { bookedIn } from "../dist/paid-calls.js";
import { computeMeter, teeMeter } from "../dist/compute-cost.js";
import { computerForClaim, localWorkspace } from "../dist/workspace/index.js";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const keepAlive = setInterval(() => {}, 1_000);
after(() => clearInterval(keepAlive));
const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const PRICES = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.00001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.000005" };
const FIGURES = { cpus: 2, memoryMb: 4096, gpuType: null, gpuCount: null, diskGb: null };
const turns = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve)); };

/** A ledger recording admits and settles; `stall(request)` true makes that admit wait for `answer()`; `refuse(request)` throws a cap refusal. */
function ledgerOf({ stall = () => false, refuse = () => false } = {}) {
  const rec = { admitted: [], settled: [] };
  let answer;
  const answered = new Promise((resolve) => (answer = resolve));
  const paid = {
    admit: async (request) => {
      rec.admitted.push(request);
      if (stall(request)) await answered;
      if (refuse(request)) throw Object.assign(new Error("the run's spend cap has no room"), { code: "spend_cap_reached" });
      return {};
    },
    settle: async (id, usd, options) => { rec.settled.push({ id, usd, givenBack: options?.givenBack === true }); return usd; },
  };
  return { rec, ledger: { paid, judges: () => true }, answer: () => answer() };
}
const meterOn = (ledger) => computeMeter({ env: PRICES, ledger, now: () => 0, every: () => () => {}, log: () => {} });
const settlesPerId = (rec) => { const n = new Map(); for (const s of rec.settled) n.set(s.id, (n.get(s.id) ?? 0) + 1); return [...n.values()]; };
const beforeHolds = (rec) => rec.admitted.filter((r) => r.hold && !r.owed).map((r) => r.id);

test("a hold that lands before the signal aborts is the caller's: a later abort gives nothing back", async () => {
  const own = ledgerOf(), run = ledgerOf();
  const meter = teeMeter(meterOn(own.ledger), meterOn(run.ledger));
  const stop = new AbortController();
  const hold = await meter.before("daytona", FIGURES, stop.signal);
  assert.ok(hold, "held on both");
  stop.abort(new Error("stopped after the hold landed"));
  await turns();
  assert.deepEqual(own.rec.settled, [], "the runner's hold, handed to the caller, is not given back by the abort");
  assert.deepEqual(run.rec.settled, [], "nor the process's");
  await hold.drop();
  assert.deepEqual([settlesPerId(own.rec), settlesPerId(run.rec)], [[1], [1]], "the caller's drop gives each back once");
});

test("a signal aborted before before() is asked rejects at once; the runner's hold and the process's late hold are each given back once", async () => {
  const own = ledgerOf(), run = ledgerOf({ stall: () => true });
  const meter = teeMeter(meterOn(own.ledger), meterOn(run.ledger));
  const stop = new AbortController();
  const reason = new Error("stopped before the hold");
  stop.abort(reason);
  let outcome = "pending";
  void meter.before("daytona", FIGURES, stop.signal).then(() => (outcome = "held"), (error) => (outcome = error));
  await turns();
  assert.equal(outcome, reason, "rejected with the signal's reason, not left waiting on the process");
  assert.deepEqual(own.rec.settled.map((s) => s.givenBack), [true], "the runner's hold given back once");
  run.answer();
  await turns();
  assert.deepEqual(run.rec.settled.map((s) => s.givenBack), [true], "the process's late hold given back once as it lands");
});

// The claim: a fake e2b provider behind computerForClaim, priced, with the two ledgers a runner hands it.
const HERE = "0123456789ab";
const STARTED = 1_764_547_200_000;
const PRICED_KEY = "opaque0key0for0the0priced0rows";
const groups = ["exec", "files", "processes"];

/** The two ledgers as a runner hands them; the process's before-holds from the `stallFrom`th on wait for `answer()`. */
function stalledPair({ stallFrom = 1 } = {}) {
  let asked = 0;
  const own = ledgerOf();
  const run = ledgerOf({ stall: (r) => r.hold && !r.owed && (asked += 1) >= stallFrom });
  const compute = { ledger: { paid: run.ledger.paid, judges: () => true }, runner: { paid: own.ledger.paid, judges: () => true }, env: { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_E2B: "0.0001" }, every: () => () => {} };
  return { own: own.rec, run: run.rec, compute, answer: run.answer };
}

/** An e2b sandbox claimed with `compute`; `lostFirst`: the first computer answers every call `gone`, so a call remakes it. */
async function claimed({ compute, signal, creates = [], retry = { pausesMs: [1, 1], leastMs: 1, totalMs: 60_000 }, lostFirst = false, startNow = false }) {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "hold-given-up-")));
  dirs.push(dir);
  const root = join(dir, "work");
  mkdirSync(root);
  const machine = fakeComputer(root);
  const record = { creates: 0 };
  let made = 0;
  const provider = {
    id: "fake", version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [], prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    list: async () => ({ ok: true, value: [] }),
    async create() {
      record.creates += 1;
      const answer = creates.shift();
      if (answer) return { ok: false, error: answer };
      made += 1;
      return { ok: true, value: { id: `c${made}`, name: `c${made}` } };
    },
    async connect() {
      const generation = made;
      const client = {
        call(method, params) {
          if (lostFirst && generation === 1) return { ok: false, error: { code: "gone", goneReason: "provider_deleted", message: "gone" } };
          return machine.client.call(method, params);
        },
        close() {},
      };
      return { ok: true, value: { client, hello: { version: "0", os: "linux", kind: "linux", arch: "amd64", groups }, close: async () => {} } };
    },
    async attach() {
      const read = await machine.readBack();
      return { ok: true, value: { id: "c1", name: "c1", spec: { image: "i", user: "1000:1000", network: "none", ...(read.ok ? { mount: read.value } : {}) } } };
    },
    release: async () => ({ ok: true, value: undefined }),
  };
  const sealed = new Map();
  const store = {
    agents: { revision: async () => undefined },
    sealedKeys: { get: async (name) => sealed.get(name), put: async (name, value) => void sealed.set(name, value), remove: async (name) => void sealed.delete(name), all: async () => [...sealed.keys()].map((name) => ({ name })) },
    computerLedger: { put: async () => {}, get: async () => undefined, list: async () => [], remove: async () => {} },
  };
  const { randomBytes } = await import("node:crypto");
  const { putSealedKey } = await import("../dist/server-keys.js");
  const sealKey = randomBytes(32);
  await putSealedKey(store, sealKey, "E2B_API_KEY", PRICED_KEY);
  const lines = [];
  const answer = await computerForClaim(
    { runId: "run-1", epoch: 3, server: HERE, startedAt: STARTED, computer: { kind: "sandbox", provider: "e2b" } },
    store,
    { mode: 2, kinds: KINDS, sealKey, providers: { e2b: () => provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none", cpus: 2, memoryMb: 2048 }), workspace: localWorkspace(root), check: { readBackOf, epoch: 3 }, revokeMount: async () => {}, log: (line) => void lines.push(line), launchRetry: retry, recreates: 1, compute, ...(startNow ? { startNow } : {}), ...(signal ? { signal } : {}) },
  );
  const madeP = answer.computer?.lazy ? bookedIn({ call: "toolu_0", pause: async () => {} }, () => answer.computer.lazy.make()) : Promise.resolve();
  return { answer, made: madeP, record, lines };
}

test("a stop while the first try's hold is out ends the start; when the process answers later, still no create and no stretch held owed or booked", async () => {
  const pair = stalledPair();
  const stop = new AbortController();
  const { made, record } = await claimed({ compute: pair.compute, signal: stop.signal });
  let outcome = "pending";
  void made.then(() => (outcome = "made"), (error) => (outcome = error));
  for (let i = 0; i < 50 && beforeHolds(pair.run).length < 1; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(beforeHolds(pair.run).length, 1, "the first try asked the process for its hold");
  stop.abort(new Error("the run was stopped"));
  for (let i = 0; i < 50 && outcome === "pending"; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(outcome instanceof Error, String(outcome));
  assert.ok(!/teeMeter|unlessGivenUp|ledger|runner|signal|AbortError|budget left no room/i.test(outcome.message), outcome.message);
  pair.answer();
  for (let i = 0; i < 50 && beforeHolds(pair.run).some((id) => !pair.run.settled.some((s) => s.id === id)); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(record.creates, 0, "no create after the give-up");
  assert.deepEqual([...pair.own.admitted, ...pair.run.admitted].filter((r) => r.owed || r.ref), [], "nothing started, owed or booked unheld");
  assert.deepEqual(beforeHolds(pair.own).filter((id) => !pair.own.settled.some((s) => s.id === id && s.givenBack)), [], "every runner before-hold given back");
  assert.deepEqual(beforeHolds(pair.run).filter((id) => !pair.run.settled.some((s) => s.id === id && s.givenBack)), [], "every process before-hold given back");
  assert.ok([...settlesPerId(pair.own), ...settlesPerId(pair.run)].every((n) => n === 1), "each hold given back once");
});

test("a stop while a lost computer's remake hold is out: no second create, the runner's remake hold given back, and the process's late one too", async () => {
  const pair = stalledPair({ stallFrom: 2 });
  const stop = new AbortController();
  const { answer, made, record } = await claimed({ compute: pair.compute, signal: stop.signal, lostFirst: true });
  await made;
  assert.equal(record.creates, 1);
  const call = () => bookedIn({ call: "toolu_1", pause: async () => {} }, () => answer.computer.computer.client.call("files.stat", { path: "/workspace" }));
  const first = await call();
  let second = "pending";
  void Promise.resolve(call()).then((value) => (second = value), (error) => (second = error));
  for (let i = 0; i < 50 && beforeHolds(pair.run).length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(beforeHolds(pair.run).length, 2, `the remake asked the process for its hold (first call: ${JSON.stringify(first)})`);
  assert.equal(beforeHolds(pair.own).length, 2, "and the runner held the remake's stretch");
  const remakeHold = beforeHolds(pair.own)[1];
  assert.ok(!pair.own.settled.some((s) => s.id === remakeHold), "held while the process is out");
  stop.abort(new Error("the run was stopped"));
  for (let i = 0; i < 30 && !pair.own.settled.some((s) => s.id === remakeHold); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(pair.own.settled.some((s) => s.id === remakeHold && s.givenBack), "the runner's remake hold given back with the stop");
  pair.answer();
  const lateRun = beforeHolds(pair.run)[1];
  for (let i = 0; i < 50 && !pair.run.settled.some((s) => s.id === lateRun); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(record.creates, 1, "no second create");
  assert.ok(pair.run.settled.some((s) => s.id === lateRun && s.givenBack), "the process's late remake hold given back as it lands");
  assert.ok([...settlesPerId(pair.own), ...settlesPerId(pair.run)].every((n) => n === 1), "each hold given back once");
  await answer.release?.().catch?.(() => undefined);
});
