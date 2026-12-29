// A run's first sandbox that hangs in starting (LaunchRetry.secondAfterMs), through the real hosted adapter over the
// computer package's fake host: it is given up for good with nothing of the run in it, one second is made beside it and
// is the one worked on and metered, and the first is deleted however often its provider refuses at first. Never a third.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { HostedProvider, readBackOf } from "@parcha/agentrun-computer";
import { putSealedKey } from "../dist/server-keys.js";
import { computerForClaim, localWorkspace } from "../dist/workspace/index.js";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const { fakeHost } = await import("../../computer/test/fake-host.mjs");
const { HostError } = await import("../../computer/dist/host.js");

const keepAlive = setInterval(() => {}, 1_000);
after(() => clearInterval(keepAlive));
const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "second-computer-")));
  dirs.push(dir);
  return dir;
};
const HERE = "0123456789ab";
const STARTED = 1_764_547_200_000;
const TIMEOUTS = { requestMs: 2_000, createMs: 3_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 200, listedStableMs: 0, mountMs: 2_000 };
const RETRY = { pausesMs: [1, 1], leastMs: 1, totalMs: 60_000, clearPauseMs: 20, secondAfterMs: 150, letGoMs: 10_000 };
const NOT_OF_THE_RUN = new Set(["get", "delete", "list", "create"]);
const until = async (done, what, ms = 8_000) => {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

/** A host whose machines, by the order they are made, hang in starting where `hangs` says so. `refusals`: how many
 *  deletes of the first are answered 409. `noAnswer`: the first create makes its machine and its answer never comes.
 *  `sent`: each machine's steps but reads and its delete, which is all that puts anything in it. */
function hosted({ hangs = [true], refusals = 0, noAnswer = false, facts = {} } = {}) {
  const order = [];
  const sent = new Map();
  const deletes = [];
  const fake = fakeHost({
    facts: { uniqueNames: true, startsInSeconds: true, ...facts },
    onStep: (step, m) => {
      if (m !== undefined && !NOT_OF_THE_RUN.has(step)) sent.set(m.id, [...(sent.get(m.id) ?? []), step]);
      return undefined;
    },
  });
  const host = Object.create(fake.host);
  let left = refusals;
  Object.assign(host, {
    async create(req, ctx) {
      const at = order.length;
      order.push(undefined);
      const made = await fake.host.create(req, ctx);
      order[at] = made.id;
      if (hangs[at]) Object.assign(fake.machines.get(made.id), { state: "starting", startingReads: Number.MAX_SAFE_INTEGER });
      if (at === 0 && noAnswer) throw new HostError("timeout", "the answer never came back");
      return { id: made.id };
    },
    async delete(id, ctx) {
      deletes.push(id);
      if (id === order[0] && left > 0) {
        left -= 1;
        throw new HostError("vendor", "409: Sandbox state change in progress");
      }
      return fake.host.delete(id, ctx);
    },
  });
  const daemonPath = join(scratch(), "computerd");
  writeFileSync(daemonPath, "a stand-in for computerd, linux/amd64\n");
  const provider = () => {
    const made = new HostedProvider(host, { daemonPath, timeouts: TIMEOUTS });
    made.prepareImage = async () => ({ ok: true, value: "agentrun/computer:test" });
    return made;
  };
  return { fake, provider, order, sent, deletes, takesDeletes: () => (left = 0), comesUp: (id) => Object.assign(fake.machines.get(id), { state: "running", startingReads: 0 }) };
}

/** One claim's sandbox: `made` answers with the claim once it is up. `intervals` and `holds` are what the run is billed by. */
async function claim(provider, { retry = RETRY, epoch = 1, signal, intervals = new Map(), ends = [], runs } = {}) {
  const root = join(scratch(), "work");
  mkdirSync(root);
  const sealed = new Map();
  const holds = { admitted: [], givenBack: [] };
  const store = {
    ...(runs ? { runs } : {}),
    agents: { revision: async () => undefined },
    sealedKeys: { get: async (name) => sealed.get(name), put: async (name, value) => void sealed.set(name, value), remove: async (name) => void sealed.delete(name), all: async () => [...sealed.keys()].map((name) => ({ name })) },
    computerLedger: { put: async () => {}, get: async () => undefined, list: async () => [], remove: async () => {} },
    computerIntervals: {
      opened: async (row) => void intervals.set(row.providerId, { ...row, at: Date.now(), endedAt: null }),
      kept: async () => {},
      ended: async (_provider, id, at) => { ends.push(id); const row = intervals.get(id); if (row && row.endedAt === null) row.endedAt = at; },
      booked: async () => {},
      forRun: async () => [...intervals.values()],
    },
  };
  const sealKey = randomBytes(32);
  await putSealedKey(store, sealKey, "E2B_API_KEY", "fake-test-key");
  const paid = {
    admit: async (request) => { if (request.hold) holds.admitted.push(request.id); return {}; },
    settle: async (id, usd, options) => { if (options?.givenBack) holds.givenBack.push(id); return usd; },
  };
  const compute = { ledger: { paid }, env: { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_E2B: "0.0001" }, every: () => () => {} };
  const lines = [];
  const made = computerForClaim(
    { runId: "run-1", epoch, server: HERE, startedAt: STARTED, computer: { kind: "sandbox", provider: "e2b" } },
    store,
    { mode: 2, kinds: KINDS, sealKey, providers: { e2b: provider }, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none", cpus: 2, memoryMb: 2048 }), workspace: localWorkspace(root), check: { readBackOf, epoch }, revokeMount: async () => {}, log: (line) => void lines.push(line), launchRetry: retry, compute, noFolder: true, ...(signal ? { signal } : {}) },
  );
  made.catch(() => {});
  return { made, lines, intervals, holds };
}
/** The run's row, held by the claim of `epoch` until `moves` hands it to another; `asked`: how often it was read. */
function row(epoch) {
  const at = { epoch, runner: "runner-1", asked: 0 };
  return { at, moves: (to) => (at.epoch = to), runs: { get: async () => { at.asked += 1; return { epoch: at.epoch, runner: at.runner }; }, workspace: async () => null, launch: async () => ({ body: {} }) } };
}
/** A run whose first claim worked on a computer, left by a lost runner and now read as starting (one kept and being woken). */
async function woken(host) {
  const { fake, provider, order } = host;
  const intervals = new Map();
  const lost = await claim(provider, { intervals });
  await lost.made;
  Object.assign(fake.machines.get(order[0]), { state: "starting", startingReads: Number.MAX_SAFE_INTEGER });
  return { intervals, ends: [] };
}
const event = (lines, name) => lines.filter((line) => line.includes(`event=${name} `));
const up = (fake) => fake.live().map((m) => m.id);

test("the first hangs, the second comes up: the second is worked on and billed, the first is deleted, both waits on the log", { timeout: 30_000 }, async () => {
  const { fake, provider, order, sent } = hosted();
  const { made, lines, intervals, holds } = await claim(provider);
  const claimed = await made;
  await until(() => up(fake).length === 1, "the first is deleted");
  assert.equal(order.length, 2);
  assert.deepEqual(up(fake), [order[1]], "the younger one stays");
  assert.deepEqual([...intervals.keys()], [order[1]], "one interval, the second's: the first never had one");
  assert.equal(holds.admitted.length - holds.givenBack.length, 1, `one hold left, the second's: ${JSON.stringify(holds)}`);
  assert.equal(sent.get(order[0]), undefined, "nothing was put in the first");
  assert.match(event(lines, "second_computer_asked")[0], new RegExp(`run=run-1 provider=e2b first=${order[0]} first_waited_ms=\\d+`));
  assert.match(event(lines, "second_computer")[0], new RegExp(`run=run-1 .*first_waited_ms=\\d+ second_took_ms=\\d+ up=${order[1]}$`));
  await claimed.release();
  await until(() => up(fake).length === 0, "the run's release leaves none");
});

test("the first comes up after the second was asked for: nothing of the run reaches it, and it is deleted, not the second", { timeout: 30_000 }, async () => {
  const { fake, provider, order, sent, comesUp, takesDeletes } = hosted({ refusals: Number.MAX_SAFE_INTEGER });
  const { made, intervals } = await claim(provider);
  const claimed = await made;
  comesUp(order[0]);
  assert.deepEqual(up(fake), [order[0], order[1]], "both are up for a moment");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(sent.get(order[0]), undefined, "nothing was put in the first, up beside the second");
  assert.ok(sent.get(order[1]).length > 0, "the second was set up");
  takesDeletes();
  await until(() => up(fake).length === 1, "the first is deleted");
  assert.deepEqual(up(fake), [order[1]]);
  assert.deepEqual([...intervals.keys()], [order[1]]);
  await claimed.release();
});

test("both hang: the start fails in words, with no third, no interval, every hold given back", { timeout: 30_000 }, async () => {
  const { fake, provider, order } = hosted({ hangs: [true, true, true] });
  const { made, lines, intervals, holds } = await claim(provider);
  await assert.rejects(made, /computer|start/i);
  assert.equal(order.length, 2, "never a third");
  assert.deepEqual([...intervals.keys()], []);
  await until(() => holds.givenBack.length === holds.admitted.length, "every hold given back");
  assert.match(event(lines, "second_computer")[0], /up=none code=timeout$/);
  await until(() => up(fake).length === 0, "both are deleted");
});

test("the first's delete is refused with 409 three times, then taken: asked until it is gone, with no line of one left", { timeout: 30_000 }, async () => {
  const { fake, provider, order, deletes } = hosted({ refusals: 3 });
  const { made, lines } = await claim(provider);
  const claimed = await made;
  await until(() => up(fake).length === 1, "the first is deleted");
  assert.equal(deletes.filter((id) => id === order[0]).length, 4);
  assert.deepEqual(event(lines, "starting_computer_left"), []);
  await claimed.release();
});

test("the first's delete is refused for good: one line with its id once the time is over, and the run goes on with the second", { timeout: 30_000 }, async () => {
  const { fake, provider, order } = hosted({ refusals: Number.MAX_SAFE_INTEGER });
  const { made, lines } = await claim(provider, { retry: { ...RETRY, letGoMs: 120 } });
  const claimed = await made;
  await until(() => event(lines, "starting_computer_left").length > 0, "the line of the one left");
  assert.match(event(lines, "starting_computer_left")[0], new RegExp(`run=run-1 provider=e2b computer=${order[0]} asked_ms=120 code=vendor level=warn$`));
  assert.equal(event(lines, "starting_computer_left").length, 1);
  assert.deepEqual(up(fake), [order[0], order[1]], "the second is left to its work");
  await claimed.release();
  assert.deepEqual(up(fake), [order[0]]);
});

test("a runner lost between the two creates: the run's next claim deletes the first by the run's labels and works on one of its own", { timeout: 30_000 }, async () => {
  const { fake, provider, order, takesDeletes } = hosted({ refusals: Number.MAX_SAFE_INTEGER });
  // The first claim's start ends as the second would be asked for, its delete refused: what a lost runner leaves.
  const lost = await claim(provider, { retry: { ...RETRY, leastMs: 60_000, letGoMs: 1 } });
  await assert.rejects(lost.made);
  assert.deepEqual(up(fake), [order[0]]);
  takesDeletes();
  const next = await claim(provider, { epoch: 2 });
  const claimed = await next.made;
  assert.equal(order.length, 2);
  assert.deepEqual(up(fake), [order[1]], "one computer, the next claim's");
  assert.deepEqual([...next.intervals.keys()], [order[1]]);
  await claimed.release();
});

test("the next claim finds the first still refusing its delete: it goes on with a computer of its own and asks again until the first is gone", { timeout: 30_000 }, async () => {
  const { fake, provider, order, takesDeletes } = hosted({ refusals: Number.MAX_SAFE_INTEGER });
  const lost = await claim(provider, { retry: { ...RETRY, leastMs: 60_000, letGoMs: 1 } });
  await assert.rejects(lost.made);
  const next = await claim(provider, { epoch: 2, runs: row(2).runs });
  const claimed = await next.made;
  assert.deepEqual(up(fake), [order[0], order[1]]);
  assert.deepEqual([...next.intervals.keys()], [order[1]], "the first is never billed");
  takesDeletes();
  await until(() => up(fake).length === 1, "the first is deleted", 12_000);
  assert.deepEqual(up(fake), [order[1]]);
  await claimed.release();
});

test("a create with no answer at all: the machine it made is found by the run's labels and deleted before another is made", { timeout: 30_000 }, async () => {
  const { fake, provider, order, deletes } = hosted({ noAnswer: true });
  const { made, lines, intervals } = await claim(provider);
  const claimed = await made;
  assert.equal(order.length, 2);
  assert.ok(deletes.includes(order[0]));
  assert.deepEqual(up(fake), [order[1]]);
  assert.deepEqual([...intervals.keys()], [order[1]]);
  assert.deepEqual(event(lines, "second_computer_asked"), [], "the ordinary try again, never two up");
  await claimed.release();
});

test("a create with no answer whose machine can't be deleted: no other is made", { timeout: 30_000 }, async () => {
  const { fake, provider, order } = hosted({ noAnswer: true, refusals: Number.MAX_SAFE_INTEGER });
  const { made } = await claim(provider, { retry: { ...RETRY, totalMs: 1_500 } });
  await assert.rejects(made);
  assert.equal(order.length, 1);
  assert.deepEqual(up(fake), [order[0]]);
});

test("a host whose machines may start slowly: the first is waited for as long as ever, and no second is made", { timeout: 30_000 }, async () => {
  const { provider, order, comesUp } = hosted({ facts: { startsInSeconds: undefined } });
  const { made } = await claim(provider);
  await new Promise((resolve) => setTimeout(resolve, 500));
  comesUp(order[0]);
  const claimed = await made;
  assert.equal(order.length, 1);
  await claimed.release();
});

test("a run stopped while its first hangs gets no second", { timeout: 30_000 }, async () => {
  const { fake, provider, order } = hosted();
  const stop = new AbortController();
  const { made } = await claim(provider, { signal: stop.signal });
  await until(() => order[0] !== undefined, "the first is made");
  stop.abort(new Error("stopped"));
  await assert.rejects(made);
  await until(() => up(fake).length === 0, "the first is deleted");
  assert.equal(order.length, 1);
});

test("a claim that loses its run while it asks an older starting computer to go asks no more, and leaves it to the next claim", { timeout: 30_000 }, async () => {
  const host = hosted({ hangs: [false], refusals: Number.MAX_SAFE_INTEGER });
  const { intervals, ends } = await woken(host);
  const run = row(2);
  const { made, lines } = await claim(host.provider, { epoch: 2, intervals, ends, runs: run.runs });
  await made;
  const asked = () => host.deletes.filter((id) => id === host.order[0]).length;
  const before = asked();
  await until(() => asked() > before + 2, "it is asked again beside the run's work");
  run.moves(3);
  await new Promise((resolve) => setTimeout(resolve, 100));
  // The next claim holds it now: its delete would go through, and is never sent.
  host.takesDeletes();
  const [sent, read] = [asked(), run.at.asked];
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(asked(), sent);
  assert.equal(run.at.asked, read, "nothing asks for it any more");
  assert.ok(up(host.fake).includes(host.order[0]));
  assert.equal(intervals.get(host.order[0]).endedAt, null);
  assert.deepEqual(event(lines, "starting_computer_left"), []);
});

test("an older starting computer that had an interval, refused and then gone: its interval ends once, at the delete that answered", { timeout: 30_000 }, async () => {
  const host = hosted({ hangs: [false], refusals: 2 });
  const { intervals, ends } = await woken(host);
  const { made, lines } = await claim(host.provider, { epoch: 2, intervals, ends, runs: row(2).runs });
  const claimed = await made;
  await until(() => ends.includes(host.order[0]), "its interval ends");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(host.deletes.filter((id) => id === host.order[0]).length, 3);
  assert.deepEqual(ends.filter((id) => id === host.order[0]), [host.order[0]]);
  assert.notEqual(intervals.get(host.order[0]).endedAt, null);
  assert.deepEqual(up(host.fake), [host.order[1]]);
  assert.deepEqual(event(lines, "starting_computer_left"), []);
  await claimed.release();
});

test("an older starting computer that had an interval, refused for good: its interval stays open and one line names it", { timeout: 30_000 }, async () => {
  const host = hosted({ hangs: [false], refusals: Number.MAX_SAFE_INTEGER });
  const { intervals, ends } = await woken(host);
  const { made, lines } = await claim(host.provider, { epoch: 2, intervals, ends, runs: row(2).runs, retry: { ...RETRY, letGoMs: 200 } });
  await made;
  await until(() => event(lines, "starting_computer_left").length > 0, "the line");
  const [line, ...more] = event(lines, "starting_computer_left");
  assert.deepEqual(more, []);
  assert.match(line, new RegExp(host.order[0]));
  assert.deepEqual(ends.filter((id) => id === host.order[0]), []);
  assert.equal(intervals.get(host.order[0]).endedAt, null);
});

test("an agent's own computer still starting under the claim's labels is left alone by the clean-up between two tries", { timeout: 30_000 }, async () => {
  const host = hosted({ noAnswer: true });
  let own;
  const starts = host.fake.host.create.bind(host.fake.host);
  host.fake.host.create = async (...args) => {
    const made = await starts(...args);
    if (own === undefined) {
      const first = host.fake.machines.get(made.id);
      own = "m-own";
      host.fake.machines.set(own, { ...first, id: own, labels: { ...first.labels, "agentrun.computer.name": "computer-aaaaaaaaaaaa", "agentrun.owner": "agent:one" }, state: "starting", startingReads: Number.MAX_SAFE_INTEGER });
    }
    return made;
  };
  const { made } = await claim(host.provider);
  const claimed = await made;
  assert.ok(host.deletes.includes(host.order[0]));
  assert.ok(!host.deletes.includes(own));
  assert.ok(up(host.fake).includes(own));
  await claimed.release();
});
