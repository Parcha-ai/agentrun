// The starts of a new sandbox in place of a lost one that fail (computer-for-claim.ts remake, lost-starts.ts), with the
// folder mounted and with it copied: which request and which mount credential each next one is asked for under, how long
// it waits, how many there are in one turn, and what of them the run is billed. The provider answers a request by the
// package's own rule (CreateRequests): one whose computer has ended is refused for good. The mount credential is the
// real claim's (archil-claim.ts) at a loopback control plane.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { computerNameFor, readBackOf } from "@parcha/agentrun-computer";
import { CreateRequests } from "../../computer/dist/create-requests.js";
import { ARCHIL_API_KEY_ROW, archilClaim, archilWorkspace, computerForClaim, localWorkspace, runKey } from "../dist/workspace/index.js";
import { archilMount } from "../dist/workspace/archil-claim.js";
import { lostStartsKeyOf } from "../dist/store/lost-starts-key.js";
import { lostStarts } from "../dist/workspace/lost-starts.js";
import { sweepMountRevokes } from "../dist/workspace/mount-revoke-left.js";
import { SpecHolds } from "../dist/runner/spec-holds.js";
import { removeRunMountTokens } from "../dist/workspace/archil-mount-credential.js";
import { sealColumn, sealedAt } from "../dist/store/seal.js";
import { bookedIn } from "../dist/paid-calls.js";
import { agentDiskStore, archilControlFake } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { RECONNECT } from "../dist/workspace/computer-reconnect.js";
import { memoryIntervals } from "./memory-intervals.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const T0 = 1_764_547_200_000;
const REQUEST = `0123456789ab:${T0}:run-1`;
const HELLO = { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] };
const DISK = "dsk-0000000000000001";
const STAT = ["files.stat", { path: "/workspace" }];
const ok = (value) => ({ ok: true, value });
const no = (code, message, more = {}) => ({ ok: false, error: { code, message, ...more } });

function settingsOf() {
  const rows = new Map();
  const same = (key, was) => rows.has(key) && JSON.stringify(rows.get(key)) === JSON.stringify(was);
  return {
    rows,
    get: async (key) => structuredClone(rows.get(key)),
    put: async (key, value) => void rows.set(key, structuredClone(value)),
    putIfAbsent: async (key, value) => structuredClone(rows.has(key) ? rows.get(key) : (rows.set(key, structuredClone(value)), value)),
    replaceIf: async (key, was, value) => same(key, was) && (rows.set(key, structuredClone(value)), true),
    removeIf: async (key, was) => same(key, was) && rows.delete(key),
    remove: async (key) => void rows.delete(key),
    all: async (filter) => [...rows].filter(([key]) => !filter?.prefix || key.startsWith(filter.prefix)).map(([key, value]) => ({ key, value: structuredClone(value) })),
  };
}

/** `how`: "mounted" (Modal's sandbox, the folder mounted from the disk) or "copied" (Daytona's, the folder copied). */
async function world(t, how, { control: controlOptions } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "lost-starts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = settingsOf();
  const intervals = memoryIntervals();
  const clock = { now: T0 };
  const store = { settings, computerIntervals: intervals, agents: { revision: async () => undefined } };
  const said = { requests: [], made: [], ended: [], keys: [], most: 0, notes: [], log: [], fails: () => undefined, refuses: () => undefined, lose: (id) => id === "c1", releases: () => undefined };
  const control = await archilControlFake(controlOptions);
  t.after(() => control.close());
  const live = new Map();
  /** The meter's holds on the run's ledger that stand. */
  const held = new Set();
  const creates = new CreateRequests();
  const vendor = how === "mounted" ? "modal" : "daytona";
  const machine = () => fakeComputer(dir, how === "copied" ? { readBack: { kind: "sync", epoch: 3 } } : {});
  const provider = {
    id: vendor, version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [], prepareImage: async () => ok("prepared"), 
    list: async () => ok(said.lists ? [...live.values()].map(({ id, name, labels }) => ({ ref: { id, name }, labels, state: "running" })) : []),
    create(spec, context) {
      said.requests.push(context.requestId.slice(REQUEST.length));
      said.keys.push(control.users.size);
      return creates.create(spec, context, {
        refuse: no,
        make: async (name) => {
          const refused = said.refuses(said.made.length);
          if (refused) return refused;
          const there = [...live.values()].find((one) => one.name === name);
          if (there) return ok({ id: there.id, name });
          const id = `c${said.made.length + 1}`;
          said.made.push(id);
          live.set(id, { id, name, labels: spec.labels, computer: machine() });
          return ok({ id, name });
        },
      });
    },
    async connect(ref) {
      const cut = said.fails(ref.id, "connect");
      if (cut) return cut;
      return ok({
        hello: HELLO, close: async () => {},
        client: {
          async call(method, params) {
            const one = live.get(ref.id);
            if (!one) return no("gone", "gone", { goneReason: "provider_deleted" });
            if (said.lose(ref.id) && method === "files.stat") {
              live.delete(ref.id);
              creates.end(one.name);
              return no("gone", "gone", { goneReason: "provider_deleted" });
            }
            return said.fails(ref.id, method) ?? one.computer.client.call(method, params);
          },
          close() {},
        },
      });
    },
    async attach({ id }) {
      const cut = await said.fails(id, "attach");
      if (cut) return cut;
      const one = live.get(id);
      if (!one) return no("not_found", `no computer ${id}`);
      return ok({ id, name: one.name, spec: { image: "prepared", network: "none", mount: (await one.computer.readBack()).value } });
    },
    async release({ id }) {
      const cut = said.releases(id);
      if (cut) return cut;
      const one = live.get(id);
      if (one) creates.end(one.name);
      live.delete(id);
      said.ended.push(id);
      return ok(undefined);
    },
  };
  const local = localWorkspace(dir);
  /** The run's claim `epoch`; `attempt` 1 begins a turn, a later one takes up the turn before it; `turn`: which one. */
  const claim = async (epoch = 3, attempt = 1, { turn = 1, ...more } = {}) => {
    const signal = new AbortController();
    const seal = randomBytes(32);
    const archil = await archilClaim({
      settings: { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" },
      keys: { get: async (name) => (name === ARCHIL_API_KEY_ROW ? sealColumn(seal, sealedAt.sealedKey(name), "made-up-key") : undefined), clock: async () => clock.now },
      sealKey: seal, signal: signal.signal, makeDisk: ({ disk }) => ({ id: disk }),
      run: { agentId: "agent-1", launch: { diskId: DISK, kind: "agent" }, store: { settings: { ...agentDiskStore("agent-1", DISK).settings, putIfAbsent: settings.putIfAbsent, removeIf: settings.removeIf, all: settings.all, replaceIf: settings.replaceIf } } },
      control: { baseUrl: control.baseUrl }, mount: { runId: "run-1", epoch, ttlMs: 86_400_000 }, log: (line) => said.log.push(line),
    });
    const mounted = new Proxy(local, { get: (target, key) => (key === "mountSpec" ? async () => ({ kind: "archil", disk: DISK, region: "aws-us-east-1", folder: "agents/agent-1/runs/run-1/work", token: await archil.token() }) : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
    const answer = await computerForClaim({ runId: "run-1", epoch, server: "0123456789ab", startedAt: T0, computer: { kind: "sandbox", provider: vendor }, claim: { from: "running", attempt, turn } }, store, {
      mode: 2, kinds: KINDS, startNow: true, recreates: 2, now: () => clock.now, keyOf: async (name) => (/API_KEY|MODAL_TOKEN/.test(name) ? "fixture" : undefined), providers: { [vendor]: () => provider },
      spec: () => ({ image: "prepared", lifetimeMs: 60_000, network: "none", cpus: 2, memoryMb: 4096 }),
      workspace: how === "mounted" ? mounted : archilWorkspace(said.disk ??= new FakeArchilDisk(), runKey("acme", "r1")), check: { readBackOf, epoch },
      ...(how === "mounted" ? { revokeMount: () => archil.revoke(), ...archilMount(archil) } : {}),
      signal: signal.signal, onComputerNote: (words) => said.notes.push(words), log: (line) => said.log.push(line),
      compute: {
        env: { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_MODAL: "0.001" }, every: () => () => {},
        ledger: { paid: { admit: async ({ id, hold }) => void (hold && held.add(id)), settle: async (id) => void held.delete(id) } },
      },
      ...more,
    });
    let calls = 0;
    const call = (options) => bookedIn({ call: `call-${++calls}`, pause: async () => {} }, () => answer.computer.computer.client.call(...STAT, options));
    return { answer, archil, call };
  };
  return { said, held, control, live, store, settings, clock, claim, intervals };
}
const broken = (id) => (id === "c1" ? undefined : no("vendor", "the mount failed"));

for (const how of ["mounted", "copied"]) {
  test(`${how}: a new sandbox that was made and ended again is not asked for under its request again, so the next one starts`, async (t) => {
    const w = await world(t, how);
    const { answer, call } = await w.claim();
    w.said.fails = (id, step) => (id === "c2" && step === (how === "mounted" ? "attach" : "connect") ? no("vendor", "it did not answer") : undefined);
    assert.equal((await call()).ok, false, "the call the loss cut");
    assert.match((await call()).error.message, /a new one could not be started/);
    assert.equal((await call()).ok, true, "the next call has a new sandbox");
    assert.deepEqual(w.said.requests, ["#3", "#3#lost-1", "#3#lost-1.1"]);
    assert.deepEqual(w.said.ended, ["c1", "c2"]);
    await answer.release();
    assert.equal(w.live.size, 0);
  });
}

test("a sandbox made for a request whose answer was lost, and ended since: the provider says so, and the next one is asked for under another request", async (t) => {
  const w = await world(t, "copied");
  const { call } = await w.claim();
  let answered = false;
  w.said.refuses = (made) => (made === 1 && !answered ? ((answered = true), no("unreachable", "no answer")) : undefined);
  await call();
  await call();
  // The one the lost answer spoke of has ended.
  const { requestId } = { requestId: `${REQUEST}#3#lost-1` };
  assert.equal(w.said.requests.at(-1), "#3#lost-1");
  w.said.refuses = () => (answered === true ? ((answered = "said"), no("exists", `${computerNameFor(requestId)} was made for this request and has ended: create with a new request id`)) : undefined);
  await call();
  w.clock.now += 1_000;
  assert.equal((await call()).ok, true);
  assert.deepEqual(w.said.requests, ["#3", "#3#lost-1", "#3#lost-1", "#3#lost-1.1"]);
});

test("a start with no answer, one with no room and one of another computer's request keep the request and the mount credential", async (t) => {
  const w = await world(t, "mounted");
  const { call } = await w.claim();
  const refusals = [no("unreachable", "no answer"), no("limit", "no room"), no("exists", "computer-x was made for this request with another spec, so it is not returned: image; create with a new request id")];
  w.said.refuses = (made) => (made === 1 ? refusals.shift() : undefined);
  await call();
  for (let i = 0; i < 3; i += 1) assert.equal((await call()).ok, false);
  w.clock.now += 5_000;
  assert.equal((await call()).ok, true);
  assert.deepEqual(w.said.requests.slice(1), ["#3#lost-1", "#3#lost-1", "#3#lost-1", "#3#lost-1"]);
  assert.equal(w.control.requests.filter((one) => one.method === "POST").length, 2, "one credential for the lost one, one for the new one");
});

test("three starts fail and the fourth stands: never more than two of the run's mount credentials at once, one at the end, and none after the run", async (t) => {
  const w = await world(t, "mounted");
  const { answer, archil, call } = await w.claim();
  w.said.fails = (id, step) => (step === "attach" && ["c2", "c3", "c4"].includes(id) ? broken(id) : undefined);
  await call();
  for (let i = 0; i < 3; i += 1) assert.equal((await call()).ok, false);
  w.clock.now += 5_000;
  assert.equal((await call()).ok, true);
  assert.ok(Math.max(...w.said.keys) <= 2, `${w.said.keys}`);
  for (let i = 0; i < 400 && w.control.users.size > 1; i += 1) await new Promise((done) => setTimeout(done, 5));
  assert.equal(w.control.users.size, 1);
  await answer.release();
  await archil.revoke();
  assert.equal(w.control.users.size, 0);
});

test("a mount credential that is not taken back: no new one and no start, tried again after the wait, and it stays to be taken back", async (t) => {
  let refuse = false;
  const w = await world(t, "mounted", { control: { answer: ({ method }) => (refuse && method === "DELETE" ? { status: 500, body: { error: "down" } } : undefined) } });
  const { answer, call } = await w.claim();
  w.said.fails = (id, step) => (step === "attach" && id === "c2" ? broken(id) : undefined);
  await call();
  await call();
  refuse = true;
  const [users, asked] = [w.control.users.size, w.said.requests.length];
  for (let i = 0; i < 6; i += 1) assert.equal((await call()).ok, false);
  assert.equal(w.said.requests.length, asked, "no start");
  assert.equal(w.control.users.size, users, "no new credential");
  refuse = false;
  w.clock.now += 5_000;
  assert.equal((await call()).ok, true);
  await answer.release();
  assert.equal(w.control.users.size, 0);
});

test("the run ends after failed starts: none of its mount credentials is left", async (t) => {
  const w = await world(t, "mounted");
  const { answer, call } = await w.claim();
  w.said.fails = (id, step) => (step === "attach" ? broken(id) : undefined);
  await call();
  for (let i = 0; i < 3; i += 1) await call();
  assert.ok(w.control.users.size > 0);
  await answer.release();
  assert.equal(w.control.users.size, 0);
  assert.equal(w.settings.rows.has(lostStartsKeyOf("run-1")), false, "the turn's count goes with it");
});

test("a runner gone between two starts: the janitor takes the run's mount credentials back, with no later claim", async (t) => {
  const w = await world(t, "mounted");
  const { call } = await w.claim();
  w.said.fails = (id, step) => (step === "attach" ? broken(id) : undefined);
  await call();
  await call();
  await call();
  assert.ok(w.control.users.size > 0);
  const swept = await sweepMountRevokes({
    settings: w.settings, start: {}, now: w.clock.now + 600_000,
    revoke: (run, left) => removeRunMountTokens({ baseUrl: w.control.baseUrl, disk: left.disk, region: "aws-us-east-1", key: async () => "made-up-key" }, run, left.epoch).then(() => undefined),
  });
  assert.deepEqual(swept.failed, []);
  assert.equal(w.control.users.size, 0);
});

test("mounted: no new sandbox before the lost one's delete answered ok; copied: one starts", async (t) => {
  for (const how of ["mounted", "copied"]) {
    const w = await world(t, how);
    const { call } = await w.claim(3, 1, { reconnect: { ...RECONNECT, stays: { pausesMs: [10], answerMs: 60_000, longMs: 60_000 } } });
    let down = true;
    w.said.releases = (id) => (id === "c1" && down ? no("vendor", "busy") : undefined);
    await call();
    const next = await call();
    assert.equal(next.ok, how === "copied");
    if (how === "copied") continue;
    assert.match(next.error.message, /has not ended yet/);
    assert.equal(w.control.users.size, 1, "the lost one's credential stands, and no other");
    down = false;
    assert.equal((await call()).ok, true);
    assert.deepEqual(w.said.requests, ["#3", "#3#lost-1"]);
  }
});

/** The first sandbox's connection is cut once, and `attach` says what each look at it finds then. */
function cutOnce(said, attach) {
  let cut = false;
  const looks = [];
  said.lose = () => false;
  said.fails = (id, method) => {
    if (id !== "c1") return undefined;
    if (method === "files.stat" && !cut) return (cut = true), no("gone", "cut", { goneReason: "not_connected" });
    if (method !== "attach" || !cut) return undefined;
    looks.push(said.ended.length);
    return attach(looks.length);
  };
  return looks;
}
const UNREAD = no("refused", "mount: not there", { standing: "other", folderOnly: true });
const SHORT = { reconnect: { withinMs: 300, pausesMs: [20], sayMs: 200, stepMs: 200, quietMs: 60_000, pingMs: 50, stays: { pausesMs: [10], answerMs: 60_000, longMs: 60_000 } } };

test("mounted: a sandbox that comes back with its folder unreadable is asked for the whole wait, then ended by its own run, and only then a new one starts", async (t) => {
  const w = await world(t, "mounted");
  const looks = cutOnce(w.said, () => UNREAD);
  const { archil, call } = await w.claim(3, 1, SHORT);
  const first = await call();
  assert.match(first.error.message, /the run's folder could not be read in it/);
  assert.ok(looks.length > 1, "asked again");
  assert.equal((await call()).ok, true);
  assert.deepEqual([w.said.made, w.said.ended], [["c1", "c2"], ["c1"]]);
  await archil.revoke();
  assert.equal(w.control.users.size, 0);
});

test("mounted: a sandbox whose folder is unreadable for a moment goes on, and none is ended or made", async (t) => {
  const w = await world(t, "mounted");
  cutOnce(w.said, (nth) => (nth < 3 ? UNREAD : undefined));
  const { call } = await w.claim(3, 1, SHORT);
  await call();
  assert.equal((await call()).ok, true);
  assert.deepEqual([w.said.made, w.said.ended], [["c1"], []]);
});

test("mounted: a sandbox with its folder unreadable whose delete is not confirmed: no second one, and the call says so until it is", async (t) => {
  const w = await world(t, "mounted");
  cutOnce(w.said, () => UNREAD);
  let down = true;
  w.said.releases = (id) => (id === "c1" && down ? no("vendor", "busy") : undefined);
  const { call } = await w.claim(3, 1, SHORT);
  await call();
  assert.match((await call()).error.message, /has not ended yet/);
  assert.deepEqual([w.said.made, w.control.users.size], [["c1"], 1]);
  down = false;
  assert.equal((await call()).ok, true);
  assert.deepEqual([w.said.made, w.said.ended], [["c1", "c2"], ["c1"]]);
});

/** A claim whose first sandbox is lost and whose delete gets no answer while `down`; `stays`: how long its calls wait. */
async function stuck(t, stays) {
  const w = await world(t, "mounted");
  const at = { down: true, asked: 0 };
  w.said.releases = (id) => (id === "c1" && at.down ? ((at.asked += 1), no("vendor", "busy")) : undefined);
  const stop = new AbortController();
  const claimed = await w.claim(3, 1, { reconnect: { ...RECONNECT, stays }, signal: stop.signal });
  await claimed.call();
  /** One call: its answer, how long it took and how often it asked for the delete. */
  const timed = async (options) => {
    const [from, before] = [performance.now(), at.asked];
    const answer = await claimed.call(options);
    return { answer, ms: performance.now() - from, asked: at.asked - before };
  };
  return { ...w, ...claimed, at, stop, timed };
}

test("mounted: while the lost sandbox has not ended each call waits longer than the one before, the last pause repeats, and after a while the answer says how long it has been", async (t) => {
  const w = await stuck(t, { pausesMs: [100, 300], answerMs: 60_000, longMs: 600 });
  const booked = JSON.stringify(await w.intervals.forRun("run-1"));
  const calls = [];
  for (let n = 0; n < 4; n++) calls.push(await w.timed());
  for (const [n, least] of [99, 299, 299, 299].entries()) assert.ok(calls[n].ms >= least, `call ${n + 1} took ${calls[n].ms} ms`);
  assert.deepEqual(calls.map((one) => one.asked), [2, 2, 2, 2]);
  for (const { answer } of calls) assert.match(answer.error.message, /This call did not run\./);
  assert.match(calls[0].answer.error.message, /has not ended yet.*Try again shortly/);
  assert.match(calls[3].answer.error.message, /has not ended for more than five minutes.*Don't keep trying now/);
  assert.deepEqual(w.said.made, ["c1"]);
  assert.equal(JSON.stringify(await w.intervals.forRun("run-1")), booked, "no computer's time is booked meanwhile");
});

test("mounted: calls made together share one wait, and go on in one new sandbox where the lost one ends meanwhile", async (t) => {
  const w = await stuck(t, { pausesMs: [200], answerMs: 60_000, longMs: 60_000 });
  const calls = [w.timed(), w.timed(), w.timed()];
  setTimeout(() => (w.at.down = false), 50);
  assert.deepEqual((await Promise.all(calls)).map((one) => one.answer.ok), [true, true, true]);
  assert.deepEqual([w.said.made, w.said.ended], [["c1", "c2"], ["c1"]]);
});

test("mounted: a stop ends a call's wait for the lost sandbox at once", async (t) => {
  const w = await stuck(t, { pausesMs: [30_000], answerMs: 60_000, longMs: 60_000 });
  setTimeout(() => w.stop.abort(), 50);
  const { answer, ms } = await w.timed();
  assert.equal(answer.ok, false);
  assert.ok(ms < 5_000, `it took ${ms} ms`);
  assert.deepEqual(w.said.made, ["c1"]);
});

test("mounted: a claim that lets go while a call waits ends the wait at once and starts nothing, though the lost sandbox ends then", async (t) => {
  const w = await stuck(t, { pausesMs: [30_000], answerMs: 60_000, longMs: 60_000 });
  let released;
  setTimeout(() => {
    w.at.down = false;
    released = w.answer.release();
  }, 50);
  const { answer, ms } = await w.timed();
  assert.equal(answer.ok, false);
  assert.ok(ms < 5_000, `it took ${ms} ms`);
  await released;
  assert.deepEqual([w.said.made, w.said.ended], [["c1"], ["c1"]]);
});

test("mounted: a delete that never answers: each call answers in its time all the same, a stop ends one at once, and the delete is asked once", async (t) => {
  const w = await stuck(t, { pausesMs: [20], answerMs: 300, longMs: 60_000 });
  let asked = 0;
  w.said.releases = () => ((asked += 1), new Promise(() => {}));
  for (let n = 0; n < 2; n++) {
    const { answer, ms } = await w.timed();
    assert.match(answer.error.message, /This call did not run\..*has not ended yet/);
    assert.ok(ms >= 299 && ms < 5_000, `it took ${ms} ms`);
  }
  assert.deepEqual([asked, w.said.made], [1, ["c1"]]);
  const long = await stuck(t, { pausesMs: [20], answerMs: 30_000, longMs: 60_000 });
  long.said.releases = () => new Promise(() => {});
  setTimeout(() => long.stop.abort(), 50);
  const { answer, ms } = await long.timed();
  assert.equal(answer.ok, false);
  assert.ok(ms < 5_000, `it took ${ms} ms`);
});

test("mounted: a call stopped while it waits answers at once, and the wait goes on for the others", async (t) => {
  const w = await stuck(t, { pausesMs: [500], answerMs: 60_000, longMs: 60_000 });
  const own = new AbortController();
  const [stopped, other] = [w.timed({ signal: own.signal }), w.timed()];
  setTimeout(() => own.abort(), 50);
  setTimeout(() => (w.at.down = false), 100);
  const { answer, ms } = await stopped;
  assert.deepEqual([answer.ok, answer.error.code], [false, "aborted"]);
  assert.ok(ms < 400, `it took ${ms} ms`);
  assert.equal((await other).answer.ok, true);
  assert.deepEqual(w.said.made, ["c1", "c2"]);
});

test("mounted: a stop as the lost sandbox ends starts nothing for the call that waited", async (t) => {
  const w = await stuck(t, { pausesMs: [20], answerMs: 60_000, longMs: 60_000 });
  const before = w.at.asked;
  // The delete after the wait is answered, and the stop comes with it.
  w.said.releases = () => ((w.at.asked += 1) > before + 1 ? void w.stop.abort() : no("vendor", "busy"));
  const { answer } = await w.timed();
  assert.equal(answer.ok, false);
  assert.deepEqual([w.said.made, w.said.ended], [["c1"], ["c1"]]);
});

for (const [whose, found, runs] of [
  ["somebody else's", no("refused", "labels", { standing: "other" })],
  ["the run's, and a later claim holds the run", UNREAD, { get: async () => ({ epoch: 4, runner: "another" }) }],
  ["the run's, and whether the claim holds the run can't be read", UNREAD, { get: async () => { throw new Error("offline"); } }],
]) test(`mounted: a sandbox that is ${whose}: left as it is, no new one in this turn, and each call says so`, async (t) => {
  const w = await world(t, "mounted");
  cutOnce(w.said, () => found);
  if (runs) w.store.runs = runs;
  const { answer, call } = await w.claim(3, 1, SHORT);
  const first = (await call()).error.message;
  assert.match(first, /no longer this run's, so it was left as it is\. The folder is used by one computer at a time, so no new one starts in this turn/);
  assert.doesNotMatch(first, /gets a new computer|a new one starts\.$|is gone/);
  for (let i = 0; i < 2; i++) assert.match((await call()).error.message, /no longer this run's, so it was left as it is\. .*no new one starts in this turn/);
  await answer.release().catch(() => undefined);
  assert.deepEqual([w.said.made, w.said.ended], [["c1"], []]);
});

/** The claim's own row, a later claim's, and the row after the run's own end. */
const HOLDER = { own: { epoch: 3, runner: "this" }, later: { epoch: 4, runner: "another" }, ended: { epoch: 4, runner: null } };
/** The first look at the sandbox finds its folder unread, every later one no answer. */
const unreadThenSilent = (nth) => (nth === 1 ? UNREAD : no("timeout", "no answer"));
for (const [whose, row, ended] of [["a later claim holds the run", HOLDER.later, []], ["the claim holds the run", HOLDER.own, ["c1"]]]) {
  test(`mounted: a sandbox whose folder did not read back once and that gives no answer after, and ${whose}: ${ended.length ? "ended once" : "left as it is"}`, async (t) => {
    const w = await world(t, "mounted");
    const looks = cutOnce(w.said, unreadThenSilent);
    w.store.runs = { get: async () => row };
    const { answer, call } = await w.claim(3, 1, SHORT);
    assert.equal((await call()).ok, false);
    assert.ok(looks.length > 1, "asked again");
    await answer.release().catch(() => undefined);
    assert.deepEqual([w.said.made, w.said.ended], [["c1"], ended]);
  });
}

for (const [whose, row, ended] of [["a later claim holds the run", HOLDER.later, []], ["the claim holds the run", HOLDER.own, ["c1"]], ["the run has ended by itself", HOLDER.ended, ["c1"]]]) {
  for (const [last, attach] of [["its folder unread", () => UNREAD], ["no answer", unreadThenSilent]]) {
    test(`mounted: the claim released while it waits for a sandbox whose folder did not read back, ${last} at the last look, and ${whose}: ${ended.length ? "ended once" : "left as it is"}`, async (t) => {
      const w = await world(t, "mounted");
      let looked;
      const twice = new Promise((resolve) => (looked = resolve));
      cutOnce(w.said, (nth) => (nth === 3 && looked(), attach(nth)));
      w.store.runs = { get: async () => row };
      const { answer, call } = await w.claim(3, 1, { reconnect: { ...SHORT.reconnect, withinMs: 20_000 } });
      const cut = call();
      await twice;
      await answer.release();
      assert.equal((await cut).ok, false);
      assert.deepEqual([w.said.made, w.said.ended], [["c1"], ended]);
    });
  }
}

test("mounted: a delete that failed is asked for again only while the claim holds the run", async (t) => {
  for (const [row, ended] of [[HOLDER.later, []], [HOLDER.own, ["c1"]]]) {
    const w = await world(t, "mounted");
    cutOnce(w.said, () => UNREAD);
    let down = true;
    w.said.releases = (id) => (id === "c1" && down ? no("vendor", "busy") : undefined);
    let now = HOLDER.own;
    w.store.runs = { get: async () => now };
    const { answer, call } = await w.claim(3, 1, SHORT);
    await call();
    assert.match((await call()).error.message, /has not ended yet/);
    [down, now] = [false, row];
    await answer.release().catch(() => undefined);
    assert.deepEqual([w.said.made, w.said.ended], [["c1"], ended]);
  }
});

test("mounted: a tool call that had sent something to a sandbox that is somebody else's by then is told that it may have run in part, and that no new one starts", async (t) => {
  const w = await world(t, "mounted");
  cutOnce(w.said, () => no("refused", "labels", { standing: "other" }));
  const { answer } = await w.claim(3, 1, SHORT);
  const { client } = answer.computer.computer;
  const { error } = await bookedIn({ call: "both", pause: async () => {} }, async () => {
    await client.call("files.list", { path: "/workspace" });
    await client.call(...STAT);
    return client.call(...STAT);
  });
  assert.equal(error.message, "The computer was lost while this call ran. The call may have run in part, and it was not run again. Check what was done before you run it again. The lost computer is no longer this run's, so it was left as it is. The folder is used by one computer at a time, so no new one starts in this turn.");
});

/** What a shared disk that can't save answers an attach. */
const LEFT = no("refused", "The shared disk save failed (archil sync exited 17).", { left: true });
const UNSAVED = /[Ff]iles in (it|the lost computer) are not saved yet, so it was left running until its time is up\. The folder is used by one computer at a time, so no new one starts in this turn\. The next message tries again\./;
for (const [last, attach] of [["at every look", () => LEFT], ["at the first look, and no answer after", (nth) => (nth === 1 ? LEFT : no("timeout", "no answer"))]]) {
  test(`mounted: a sandbox that can't save its files ${last}: asked for the whole wait, then left running, never ended by this claim, with no second one and words that say so; the next claim's delete ends it`, async (t) => {
    const w = await world(t, "mounted");
    w.said.lists = true;
    const looks = cutOnce(w.said, attach);
    const { answer, call } = await w.claim(3, 1, SHORT);
    assert.match((await call()).error.message, UNSAVED);
    assert.ok(looks.length > 1, "asked again");
    assert.ok(w.said.notes.some((note) => UNSAVED.test(note)), JSON.stringify(w.said.notes));
    for (let i = 0; i < 2; i++) assert.match((await call()).error.message, UNSAVED);
    await answer.release();
    assert.deepEqual([w.said.made, w.said.ended], [["c1"], []]);
    // Still not saved: the next claim's own delete of it is refused, and nothing is made beside it.
    w.said.releases = () => LEFT;
    const { olderComputerKeyOf } = await import("../dist/store/older-computer-key.js");
    await assert.rejects(w.claim(4, 1, SHORT), { message: "computer_unavailable: The computer from before has not ended yet. The run goes on as soon as it has." });
    assert.deepEqual(await w.settings.get(olderComputerKeyOf("run-1")), { since: w.clock.now, turn: 1, unsaved: true });
    assert.ok(w.said.log.some((line) => /shared disk save failed/.test(line)), "its provider's words are in the log");
    assert.deepEqual([w.said.made, w.said.ended], [["c1"], []]);
    w.said.releases = () => undefined;
    const next = await w.claim(5, 1, SHORT);
    assert.equal(await w.settings.get(olderComputerKeyOf("run-1")), undefined);
    assert.equal((await next.call()).ok, true);
    assert.deepEqual([w.said.made, w.said.ended], [["c1", "c2"], ["c1"]]);
  });
}

test("mounted: a sandbox that can't save its files for a moment goes on, and is ended with its claim", async (t) => {
  const w = await world(t, "mounted");
  cutOnce(w.said, (nth) => (nth < 3 ? LEFT : undefined));
  const { answer, call } = await w.claim(3, 1, SHORT);
  await call();
  assert.equal((await call()).ok, true);
  assert.deepEqual([w.said.made, w.said.ended], [["c1"], []]);
  await answer.release();
  assert.deepEqual(w.said.ended, ["c1"]);
});

for (const [what, found] of [["its provider no longer has it", no("not_found", "no computer c1")], ["another disk is mounted in it", no("stale", "mount: read back another")]]) {
  test(`mounted: a sandbox that couldn't save its files, and then ${what}: given up at once, and a new one starts`, async (t) => {
    const w = await world(t, "mounted");
    const looks = cutOnce(w.said, (nth) => (nth === 1 ? LEFT : found));
    const { call } = await w.claim(3, 1, { reconnect: { ...SHORT.reconnect, withinMs: 20_000 } });
    assert.equal((await call()).ok, false);
    assert.equal(looks.length, 2, "not asked again");
    assert.equal((await call()).ok, true);
    assert.deepEqual([w.said.made, w.said.ended], [["c1", "c2"], ["c1"]]);
  });
}

test("mounted: a sandbox that couldn't save its files and is somebody else's by then is said to be", async (t) => {
  const w = await world(t, "mounted");
  cutOnce(w.said, (nth) => (nth === 1 ? LEFT : no("refused", "labels", { standing: "other" })));
  const { call } = await w.claim(3, 1, SHORT);
  assert.match((await call()).error.message, /no longer this run's, so it was left as it is/);
});

test("mounted: the claim released while it waits for a sandbox that can't save its files: left as it is", async (t) => {
  const w = await world(t, "mounted");
  let looked;
  const twice = new Promise((resolve) => (looked = resolve));
  cutOnce(w.said, (nth) => (nth === 3 && looked(), LEFT));
  const { answer, call } = await w.claim(3, 1, { reconnect: { ...SHORT.reconnect, withinMs: 20_000 } });
  const cut = call();
  await twice;
  await answer.release();
  assert.equal((await cut).ok, false);
  assert.deepEqual([w.said.made, w.said.ended], [["c1"], []]);
});

test("mounted: a lost sandbox whose delete is held back for files that are not saved: no second one, and the call says so until it is ended", async (t) => {
  const w = await world(t, "mounted");
  cutOnce(w.said, () => UNREAD);
  w.said.releases = (id) => (id === "c1" ? LEFT : undefined);
  const { call } = await w.claim(3, 1, SHORT);
  await call();
  assert.match((await call()).error.message, /Files in the lost computer are not saved yet, so it has not been ended, .*Try again shortly/);
  assert.deepEqual(w.said.made, ["c1"]);
  w.said.releases = () => undefined;
  assert.equal((await call()).ok, true);
  assert.deepEqual([w.said.made, w.said.ended], [["c1", "c2"], ["c1"]]);
});

test("mounted: the disk refuses every write under the folder once its sandbox is somebody else's: the claim ends all the same, and takes its mount credential back", async (t) => {
  const w = await world(t, "mounted");
  cutOnce(w.said, () => no("refused", "labels", { standing: "other" }));
  const { answer, archil, call } = await w.claim(3, 1, SHORT);
  await call();
  const disk = new FakeArchilDisk();
  const folder = "agents/agent-1/runs/run-1/work";
  disk.delegate(folder);
  const tries = [];
  const files = archilWorkspace(disk, folder, { queueMs: 300 });
  const write = (name) => files.write(name, "last").catch((error) => void tries.push([name, error.message]));
  const lines = [];
  const holds = new SpecHolds();
  holds.logTo((line) => lines.push(line));
  holds.hold({ computer: answer, archil, checkout: { end: () => write("checkout") }, ws: { end: () => write("end") } });
  assert.equal(w.control.users.size, 1);
  const from = Date.now();
  await holds.release();
  assert.ok(Date.now() - from < 5_000, `${Date.now() - from} ms`);
  assert.deepEqual(tries.map(([name]) => name), ["checkout", "end"]);
  assert.match(tries[0][1], /held by another client/);
  assert.equal(w.control.users.size, 0);
  assert.deepEqual([w.said.made, w.said.ended], [["c1"], []]);
});

test("mounted: a lost sandbox whose delete answered ok is followed by a new one, also where its end could not be written", async (t) => {
  const w = await world(t, "mounted");
  w.intervals.ended = async () => { throw new Error("offline"); };
  const { call } = await w.claim();
  await call();
  assert.equal((await call()).ok, true);
  assert.deepEqual(w.said.requests, ["#3", "#3#lost-1"]);
});

test("starts that fail in a row wait longer each time and end at seven in one turn, over a change of runners; a turn begun by a message or a wake starts again", async (t) => {
  const w = await world(t, "copied");
  const { call } = await w.claim();
  w.said.fails = (id, step) => (step === "connect" ? broken(id) : undefined);
  await call();
  const starts = () => w.said.made.length - 1;
  const at = [];
  for (let second = 0; second < 60; second += 1) {
    const before = starts();
    const answer = await call();
    assert.equal(answer.ok, false);
    if (starts() > before) at.push(second);
    w.clock.now += 1_000;
  }
  assert.deepEqual(at, [0, 1, 2, 7, 22], "two more at once, then after 5, 15 and 45 s");
  assert.match((await call()).error.message, /^The computer was lost, and a new one could not be started\. This call did not run\. Why: 5 starts in a row failed\. The next one may begin in \d+ s, and a call before then starts none\.$/);

  // Another runner takes the turn up: its own computer stands, is lost, and the count goes on.
  const more = async (epoch, attempt) => {
    const next = `c${w.said.made.length + 1}`;
    w.said.fails = (id, step) => (step === "connect" && id !== next ? broken(id) : undefined);
    w.said.lose = (id) => id === next;
    const claimed = await w.claim(epoch, attempt);
    await claimed.call();
    const from = w.said.made.length;
    for (let i = 0; i < 20; i += 1) {
      await claimed.call();
      w.clock.now += 120_000;
    }
    return { failed: w.said.made.length - from, last: (await claimed.call()).error.message };
  };
  const resumed = await more(4, 2);
  assert.equal(resumed.failed, 2, "five before it, two here");
  assert.match(resumed.last, /7 starts in a row failed, so no more are tried in this turn\. The next message or wake tries again\.$/);
  assert.equal((await more(5, 1)).failed, 7);
});

test("a sandbox that ended before it served a call is booked by nothing; the one that stands is, from when it was made", async (t) => {
  const w = await world(t, "mounted");
  const { answer, call } = await w.claim();
  w.said.fails = (id, step) => (step === "attach" && id === "c2" ? ((w.clock.now += 7_000), broken(id)) : undefined);
  w.clock.now += 3_000;
  await call();
  w.clock.now += 60_000;
  await call();
  assert.equal(w.held.size, 0, "a failed start's hold is given back at once");
  assert.equal((await call()).ok, true);
  w.clock.now += 10_000;
  await answer.release();
  await answer.settle?.();
  const booked = (id) => w.intervals.rows.get(`modal\u0000${id}`)?.bookedMs;
  assert.ok(Math.abs(booked("c1") - 3_000) < 100, `the lost one until its loss, though its replacement failed: ${booked("c1")}`);
  assert.deepEqual([booked("c2"), booked("c3")], [0, 10_000]);
  assert.notEqual(w.intervals.rows.get("modal\u0000c2").endedAt, null);
});

test("a new sandbox that stands only once the claim has let go is booked by nothing, so what no claim held never grows less after the run's end", async (t) => {
  const w = await world(t, "mounted");
  const { answer, call } = await w.claim();
  await call();
  const entered = Promise.withResolvers();
  const go = Promise.withResolvers();
  w.said.fails = (id, step) => (step === "attach" && id === "c2" ? (entered.resolve(), go.promise) : undefined);
  const starting = call();
  await entered.promise;
  w.clock.now += 5_000;
  await answer.release();
  go.resolve(undefined);
  await starting;
  assert.deepEqual([w.live.size, w.held.size, w.intervals.rows.get("modal\u0000c2").bookedMs], [0, 0, 0]);
  assert.equal(w.control.users.size, 0);
});

test("the wait after a failed start goes on over a change of runners, and begins again with none", async () => {
  const kept = new Map();
  const settings = { get: async (key) => kept.get(key), put: async (key, value) => void kept.set(key, value), remove: async (key) => void kept.delete(key) };
  const clock = { now: 1_000_000 };
  const runner = () => lostStarts({ settings, runId: "run-1", resumed: true, turn: 1, pausesMs: [0, 45_000], now: () => clock.now });
  const first = runner();
  await first.failed();
  await first.failed();
  clock.now += 30_000;
  await assert.rejects(runner().may(), /may begin in 15 s/);
  clock.now += 15_000;
  await runner().may();
  // A runner whose clock is behind waits no longer than the one wait.
  clock.now -= 3_600_000;
  await assert.rejects(runner().may(), /may begin in 45 s/);
});

test("a turn whose first runner is gone has all its starts, whatever the turn before it had counted", async (t) => {
  const w = await world(t, "copied");
  // Every sandbox but the claim's own first one fails; the claim's own is lost at its first call.
  const spend = async (claimed, own) => {
    w.said.fails = (id, step) => (step === "connect" && id !== own ? broken(id) : undefined);
    w.said.lose = (id) => id === own;
    const from = w.said.made.length;
    for (let i = 0; i < 20; i += 1) {
      await claimed.call();
      w.clock.now += 120_000;
    }
    return w.said.made.length - from;
  };
  const own = () => `c${w.said.made.length + 1}`;
  const claimed = async (...which) => {
    const id = own();
    w.said.fails = () => undefined;
    w.said.lose = () => false;
    const one = await w.claim(...which);
    assert.equal((await one.call()).ok, true);
    return [one, id];
  };
  assert.equal(await spend(...(await claimed(3, 1, { turn: 1 }))), 7, "the first turn's, and its runner is gone");
  await claimed(4, 1, { turn: 2 });
  assert.equal(await spend(...(await claimed(5, 2, { turn: 2 }))), 7, "the second turn's own, on its second runner");
});
