// A run's computer whose provider could not be reached at its start (computer-for-claim.ts providerLaunch): a create that
// timed out or answered a 5xx, or a computer that did not connect for the same reason, is tried again (LAUNCH_RETRY), each
// try a new request (retryRequestId), and the run starts on the try that works. A refused key, quota, capacity or any
// other 4xx is never tried again, nor a try whose computer is still up (listed under the claim's labels, or not
// deleted); and the tries stop at their count and at the bound on their time. Every provider here is a loopback stand-in; the kind registry is the
// agreed one (workspace-kinds-fixture.mjs).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readBackOf } from "@parcha/agentrun-computer";
import { bookedIn } from "../dist/paid-calls.js";
import { putSealedKey } from "../dist/server-keys.js";
import { computerForClaim, localWorkspace } from "../dist/workspace/index.js";
import { LAUNCH_RETRY, launchMachineGone, launchUnreached, retryRequestId } from "../dist/workspace/computer-for-claim.js";
import { errorOfRow } from "../dist/run-failure.js";
import { memoryIntervals } from "./memory-intervals.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

// The adapter's timers and AbortSignal.timeout are unref'd, as a server's are: a test whose only wait is one of them would
// end with the event loop empty (Node 22's runner cancels it). A server's own loop holds them; here a ref'd timer does.
const keepAlive = setInterval(() => {}, 1_000);
after(() => clearInterval(keepAlive));
const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const HERE = "0123456789ab";
const THERE = "fedcba987654";
const STARTED = 1_764_547_200_000;
const REQUEST = `${HERE}:${STARTED}:run-1#3`;
const FAST = { pausesMs: [1, 1], leastMs: 1, totalMs: 60_000 };
const TIMEOUT = { code: "timeout", message: "Groundbox's create did not answer within 120 s" };
const BAD_GATEWAY = { code: "vendor", vendor: "groundbox", message: "POST /sandboxes answered 502 internal: upstream error" };

/** A provider whose creates answer `creates` in turn (then ok), and whose connects answer `connects` in turn (then ok).
 *  `tripwires`: network none's tripwire of each computer made, in turn (CreatedComputer.tripwire; none past the list). */
function scripted(root, { creates = [], connects = [], releaseOk = true, listed = [], listFails = false, holdSecond = false, slowRelease = 0, tripwires = [], slowCreates = [], releaseFails = 0 } = {}) {
  const computer = fakeComputer(root);
  const record = { requests: [], connects: 0, released: [], cutAt: [] };
  let made = 0;
  const provider = {
    id: "fake",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    async list(labels) {
      (record.listed ??= []).push(labels);
      if (listFails && record.requests.length > 0) return { ok: false, error: { code: "timeout", message: "GET /sandboxes did not answer within 30 s" } };
      return { ok: true, value: listed };
    },
    async create(_spec, context) {
      record.requests.push(context.requestId);
      const slowMs = slowCreates.shift();
      if (slowMs) await new Promise((resolve) => setTimeout(resolve, slowMs));
      if (holdSecond && record.requests.length === 2) {
        await new Promise((resolve) => context.signal.addEventListener("abort", resolve, { once: true }));
        record.cutAt.push(context.requestId);
        return { ok: false, error: { code: "aborted", message: "create was aborted; a machine it makes after this is deleted as it lands" } };
      }
      const answer = creates.shift();
      if (answer) return { ok: false, error: answer };
      made += 1;
      const tripwire = tripwires.shift();
      return { ok: true, value: { id: `c${made}`, name: `c${made}`, ...(tripwire ? { tripwire: Promise.resolve(tripwire) } : {}) } };
    },
    async connect() {
      record.connects += 1;
      const answer = connects.shift();
      if (answer) return { ok: false, error: answer };
      return { ok: true, value: { client: computer.client, hello: { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] }, close: async () => {} } };
    },
    async attach() {
      const read = await computer.readBack();
      return { ok: true, value: { id: "c1", name: "c1", spec: { image: "i", user: "1000:1000", network: "none", ...(read.ok ? { mount: read.value } : {}) } } };
    },
    async release(ref, how) {
      record.released.push([ref.id, how]);
      if (slowRelease > 0) await new Promise((resolve) => setTimeout(resolve, slowRelease));
      if (releaseFails > 0) {
        releaseFails -= 1;
        return { ok: false, error: { code: "vendor", vendor: "daytona", message: "DELETE /api/sandbox/s1 answered 409: Sandbox state change in progress" } };
      }
      return releaseOk ? { ok: true, value: undefined } : { ok: false, error: { code: "timeout", message: "the delete did not answer" } };
    },
  };
  return { provider, record };
}

/** A Docker sandbox claimed on `script`'s provider, made as the run's first tool call of it makes it. */
async function claim(script, { retry = FAST, provider: id = "docker", mode = 1, keys = {}, serverId = HERE, startNow, compute, signal, notes, intervals, spec = { image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" } } = {}) {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-launch-retry-")));
  dirs.push(dir);
  const root = join(dir, "work");
  mkdirSync(root);
  const { provider, record } = scripted(root, script);
  const sealed = new Map();
  const store = {
    agents: { revision: async () => undefined },
    sealedKeys: { get: async (name) => sealed.get(name), put: async (name, value) => void sealed.set(name, value), remove: async (name) => void sealed.delete(name), all: async () => [...sealed.keys()].map((name) => ({ name })) },
    computerLedger: { put: async () => {}, get: async () => undefined, list: async () => [], remove: async () => {} },
    ...(intervals ? { computerIntervals: intervals } : {}),
  };
  const sealKey = randomBytes(32);
  for (const [name, value] of Object.entries(keys)) await putSealedKey(store, sealKey, name, value);
  const lines = [];
  const answer = await computerForClaim(
    { runId: "run-1", epoch: 3, server: serverId, startedAt: STARTED, computer: { kind: "sandbox", provider: id } },
    store,
    { mode, kinds: KINDS, sealKey, providers: { [id]: () => provider }, spec: () => ({ ...spec }), workspace: localWorkspace(root), check: { readBackOf, epoch: 3 }, revokeMount: async () => {}, log: (line) => void lines.push(line), launchRetry: retry, ...(startNow ? { startNow } : {}), ...(compute ? { compute } : {}), ...(signal ? { signal } : {}), ...(notes ? { onComputerNote: (words) => void notes.push(words) } : {}) },
  );
  const made = answer.computer?.lazy ? bookedIn({ call: "toolu_0", pause: async () => {} }, () => answer.computer.lazy.make()) : Promise.resolve();
  return { answer, made, record, lines };
}

test("the default: two tries more, 3 s then 10 s, the whole launch held to 240 s, none begun with less than 30 s of it left; a sandbox not started 60 s after its create is given up for a second", () => {
  assert.deepEqual(LAUNCH_RETRY, { pausesMs: [3_000, 10_000], leastMs: 30_000, totalMs: 240_000, secondAfterMs: 60_000 });
  assert.equal(retryRequestId({ runId: "run-1", epoch: 3, server: HERE, startedAt: STARTED }, 1), `${REQUEST}#retry-1`);
});

test("only a provider not reached is tried again: a timeout, unreachable, a 5xx or a socket not opened; never a 4xx, key, quota or capacity", () => {
  for (const error of [TIMEOUT, BAD_GATEWAY, { code: "unreachable", message: "no route" }, { code: "vendor", message: "POST /sandboxes: connect ECONNREFUSED 10.0.0.1:443" }, { code: "vendor", message: "GET /sandboxes/x answered 503" }]) {
    assert.equal(launchUnreached(error), true, JSON.stringify(error));
  }
  for (const error of [
    { code: "denied", message: "POST /sandboxes answered 401 unauthorized" },
    { code: "limit", message: "POST /sandboxes answered 429 rate_limited" },
    { code: "limit", message: "POST /sandboxes answered 402 insufficient_balance" },
    { code: "invalid", message: "POST /sandboxes answered 400 bad_request: the service timed out reading the body" },
    { code: "refused", message: "POST /sandboxes answered 409 conflict" },
    { code: "not_found", message: "POST /sandboxes answered 404" },
    { code: "aborted", message: "create was aborted" },
    { code: "vendor", message: "POST /sandboxes answered 413: too large" },
    { code: "gone", message: "the machine is gone" },
    { code: "refused", message: "it did not match its spec: mount: declared exclusive, read back not exclusive" },
    { code: "not_ready", message: "the folder's helper did not answer", left: true },
  ]) {
    assert.equal(launchUnreached(error), false, JSON.stringify(error));
  }
});

test("a create that timed out and then answered a 502 is tried again, each try a new request, and the run starts on the third", async () => {
  const { answer, made, record, lines } = await claim({ creates: [TIMEOUT, BAD_GATEWAY] });
  await made;
  assert.deepEqual(record.requests, [REQUEST, `${REQUEST}#retry-1`, `${REQUEST}#retry-2`]);
  assert.equal(record.connects, 1, "only the made one is connected");
  const tries = lines.filter((line) => line.includes("computer start, try"));
  assert.equal(tries.length, 2);
  assert.equal(tries[0], "run run-1: docker's computer start, try 1 of 3, was not reached (timeout); trying again in 0 s: Groundbox's create did not answer within 120 s");
  assert.match(tries[1], /try 2 of 3, was not reached \(vendor\); trying again in 0 s: POST \/sandboxes answered 502/);
  await answer.release();
  assert.deepEqual(record.released, [["c1", "delete"]], "one computer made, released once");
});

const shared = (id, epoch, server) => ({
  ref: { id, name: id },
  labels: { "agentrun.run": "run-1", "agentrun.epoch": String(epoch), ...(server ? { "agentrun.run.server": server, "agentrun.run.start": String(STARTED) } : {}) },
});

test("server-scoped failed create cleanup leaves computers outside the run scope", async () => {
  const listed = [shared("local", 3, HERE), shared("foreign", 3, THERE), shared("legacy", 3)];
  const { answer, made, record } = await claim({ creates: [TIMEOUT], listed }, { serverId: HERE });
  await made;
  assert.deepEqual(record.requests, [REQUEST, `${REQUEST}#retry-1`]);
  assert.deepEqual(record.released, [["local", "delete"]]);
  await answer.release();
});

for (const startNow of [true, false]) {
  test(`server-scoped ${startNow ? "eager" : "lazy"} claim cleanup leaves earlier claims outside the run scope`, async () => {
    const listed = [shared("local", 2, HERE), shared("foreign", 2, THERE), shared("legacy", 2)];
    const { answer, made, record } = await claim({ listed }, { serverId: HERE, startNow });
    await made;
    assert.deepEqual(record.released, [["local", "delete"]]);
    await answer.release();
  });
}

const NOT_READY = { code: "not_ready", message: "the folder's helper in c1 did not answer a sync within 30s" };

test("a computer made and not ready in time is tried again on a new one, only once the listing shows nothing of the old one", async () => {
  assert.equal(launchUnreached(NOT_READY), true);
  const { answer, made, record, lines } = await claim({ creates: [NOT_READY], listed: [shared("slow", 3, HERE)] });
  await made;
  assert.deepEqual(record.requests, [REQUEST, `${REQUEST}#retry-1`]);
  assert.deepEqual(record.released, [["slow", "delete"]], "what the first left is deleted before the second is made");
  assert.ok(lines.some((line) => /try 1 of 3, was not ready in time \(not_ready\); trying again/.test(line)), JSON.stringify(lines));
  await answer.release();
});

test("a computer not ready in time whose delete is not proven is never tried again: never two writers of one folder", async () => {
  const { made, record } = await claim({ creates: [{ ...NOT_READY, left: true }] });
  await assert.rejects(made, /did not get ready in time\. Try again\./);
  assert.deepEqual(record.requests, [REQUEST]);
  const stuck = await claim({ creates: [NOT_READY], listed: [shared("slow", 3, HERE)], releaseOk: false });
  await assert.rejects(stuck.made, /did not get ready in time/);
  assert.deepEqual(stuck.record.requests, [REQUEST]);
});

test("past its tries, a computer never ready in time ends the start in those words, not as the provider's error", async () => {
  const { made, record } = await claim({ creates: [NOT_READY, NOT_READY, NOT_READY] });
  await assert.rejects(made, (error) => /the sandbox did not get ready in time\. Try again\./.test(error.message) && !/answered with an error|refused/.test(error.message));
  assert.equal(record.requests.length, 3);
});

test("a computer that did not connect for a timeout is deleted, then a new one is made in its place", async () => {
  const { answer, made, record } = await claim({ connects: [{ code: "timeout", message: "the daemon in c1 did not answer hello within 30 s" }] });
  await made;
  assert.deepEqual(record.requests, [REQUEST, `${REQUEST}#retry-1`]);
  assert.deepEqual(record.released, [["c1", "delete"]], "the first deleted before the second is made");
  await answer.release();
  assert.deepEqual(record.released, [["c1", "delete"], ["c2", "delete"]]);
});

test("each try's computer keeps its own first connection: the one that never connected has none, the one made in its place has its time", async () => {
  const intervals = memoryIntervals();
  const { answer, made } = await claim({ connects: [{ code: "timeout", message: "the daemon in c1 did not answer hello within 30 s" }] }, { intervals });
  await made;
  await answer.release();
  const rows = await intervals.forRun("run-1");
  assert.deepEqual(rows.map((row) => [row.providerId, row.endedAt !== null, row.connectedAt === null]).sort(), [["c1", true, true], ["c2", true, false]]);
  const second = rows.find((row) => row.providerId === "c2");
  assert.ok(second.connectedAt >= second.startedAt && second.connectedAt <= second.endedAt, JSON.stringify(second));
});

test("a computer that did not connect for a timeout but whose network none tripwire passed is tried again, the new one watched by its own tripwire", async () => {
  const { answer, made, record } = await claim({ connects: [{ code: "timeout", message: "the daemon in c1 did not answer hello within 30 s" }], tripwires: [{ ok: true, value: undefined }, { ok: true, value: undefined }] });
  await made;
  assert.deepEqual(record.requests, [REQUEST, `${REQUEST}#retry-1`]);
  assert.deepEqual(record.released, [["c1", "delete"]]);
  await answer.release();
  assert.deepEqual(record.released, [["c1", "delete"], ["c2", "delete"]]);
});

test("a computer that did not connect for a timeout whose network none tripwire failed is never tried again: the start fails in the tripwire's words", async () => {
  const words = "network none: an outside address answered from inside the computer c1; it was deleted";
  const { made, record } = await claim({ connects: [{ code: "timeout", message: "the daemon in c1 did not answer hello within 30 s" }], tripwires: [{ ok: false, error: { code: "refused", message: words } }] });
  await assert.rejects(made, (error) => error.message.includes(words) && !/couldn't be reached/.test(error.message));
  assert.deepEqual(record.requests, [REQUEST], "a tripwire's refusal is no provider not reached");
  assert.deepEqual(record.released, [["c1", "delete"]]);
});

test("a computer that did not connect whose delete failed is not tried again: never two up at once", async () => {
  const { made, record } = await claim({ connects: [{ code: "timeout", message: "the daemon in c1 did not answer hello within 30 s" }], releaseOk: false });
  await assert.rejects(made, /couldn't be reached/);
  assert.deepEqual(record.requests, [REQUEST]);
});

test("a refused key, quota or 4xx is never tried again", async () => {
  for (const error of [
    { code: "denied", message: "POST /sandboxes answered 401 unauthorized" },
    { code: "invalid", message: "POST /sandboxes answered 400 bad_request" },
  ]) {
    const { made, record } = await claim({ creates: [error] });
    await assert.rejects(made);
    assert.deepEqual(record.requests, [REQUEST], JSON.stringify(error));
  }
  const capacity = await claim({ creates: [{ code: "limit", message: "POST /sandboxes answered 429 concurrency_limit" }] });
  await assert.rejects(capacity.made, /at capacity/);
  assert.deepEqual(capacity.record.requests, [REQUEST]);
});

test("past its tries, the run fails in the words it failed in before, the provider's on the log", async () => {
  const { made, record, lines } = await claim({ creates: [TIMEOUT, TIMEOUT, TIMEOUT] });
  await assert.rejects(made, (error) => error.message === "computer_unavailable: Docker could not start a sandbox computer: Docker couldn't be reached. Try again, or pick another place in Settings.");
  assert.deepEqual(record.requests, [REQUEST, `${REQUEST}#retry-1`, `${REQUEST}#retry-2`]);
  assert.equal(lines.filter((line) => line.includes("computer start, try")).length, 2, "a line for each try tried again");
  assert.deepEqual(lines.filter((line) => line.startsWith("run run-1 claim: ")), ["run run-1 claim: down: Groundbox's create did not answer within 120 s"], "the last try's failure on the one line the start says it on");
});

test("a start its provider refused is said on the run's timeline; one the run's own stop cut is not, before its create or during it", async () => {
  const refused = [];
  await assert.rejects((await claim({ creates: [BAD_GATEWAY] }, { retry: { ...FAST, pausesMs: [] }, notes: refused, signal: new AbortController().signal })).made);
  assert.equal(refused.length, 1, "the provider's refusal is said once");
  assert.match(refused[0], /^Docker could not start a sandbox computer: /);

  const before = [];
  const stopped = new AbortController();
  stopped.abort(new Error("the run was stopped"));
  // Refused at the claim itself, before any tool call of the run.
  await assert.rejects(claim({ creates: [{ code: "aborted", message: "create was aborted" }] }, { notes: before, signal: stopped.signal }));
  assert.deepEqual(before, [], "stopped before its create");

  const during = [];
  const stop = new AbortController();
  const { made, record } = await claim({ creates: [BAD_GATEWAY], holdSecond: true }, { notes: during, signal: stop.signal });
  setTimeout(() => stop.abort(new Error("the run was stopped")), 100);
  await assert.rejects(made);
  assert.equal(record.cutAt.length, 1, "the create under way was cut");
  assert.deepEqual(during, [], "stopped during its create");
});

test("no try begins with less of the launch's budget left than leastMs", async () => {
  const { made, record } = await claim({ creates: [TIMEOUT, TIMEOUT] }, { retry: { pausesMs: [1, 1], leastMs: 60_000, totalMs: 60_000 } });
  await assert.rejects(made, /couldn't be reached/);
  assert.deepEqual(record.requests, [REQUEST]);
});

test("a computer a failed create left under the claim's labels is deleted before the next try: never two up at once", async () => {
  const { answer, made, record } = await claim({ creates: [BAD_GATEWAY], listed: [{ ref: { id: "late", name: "late" }, labels: shared("late", 3, HERE).labels, state: "running" }] });
  await made;
  assert.deepEqual(record.listed.at(-1), shared("late", 3, HERE).labels, "listed within the claim's server, run start and epoch");
  assert.deepEqual(record.released, [["late", "delete"]], "the failed try's computer deleted before the next create");
  assert.deepEqual(record.requests, [REQUEST, `${REQUEST}#retry-1`]);
  await answer.release();
});

test("a failed create whose leftover computer can't be deleted is not tried again: its delete is tried while the budget has room, then the start fails", async () => {
  const { made, record } = await claim({ creates: [BAD_GATEWAY], releaseOk: false, listed: [{ ref: { id: "late", name: "late" }, labels: shared("late", 3, HERE).labels, state: "running" }] }, { retry: { pausesMs: [1, 1], leastMs: 100, totalMs: 400, clearPauseMs: 40 } });
  await assert.rejects(made, /couldn't be reached/);
  assert.deepEqual(record.requests, [REQUEST], "never a second computer while the first may be up");
  assert.ok(record.released.length >= 3, `the delete tried again while there was room: ${record.released.length}`);
  assert.ok(record.released.length <= 9, `and stopped once there was none: ${record.released.length}`);
});

// Prod, 12-08: the sandbox a timed-out Daytona create left answered its delete 409 "Sandbox state change in progress",
// so the start failed with no second try. A delete Daytona refuses for now is tried again while a new try could begin.
test("a leftover whose delete is refused for a while (409, a state change in progress) is deleted on a later try, then the start is tried again", async () => {
  const { answer, made, record } = await claim({ creates: [TIMEOUT], releaseFails: 2, listed: [{ ref: { id: "late", name: "late" }, labels: shared("late", 3, HERE).labels, state: "starting" }] }, { retry: { pausesMs: [1, 1], leastMs: 1, totalMs: 60_000, clearPauseMs: 1 } });
  await made;
  assert.deepEqual(record.released.slice(0, 3), [["late", "delete"], ["late", "delete"], ["late", "delete"]], "deleted again until it answered ok");
  assert.deepEqual(record.requests, [REQUEST, `${REQUEST}#retry-1`]);
  await answer.release();
});

test("a failed create is not tried again when the listing does not answer: a computer it could not list may be up", async () => {
  const { made, record } = await claim({ creates: [BAD_GATEWAY], listFails: true });
  await assert.rejects(made, /couldn't be reached/);
  assert.deepEqual(record.requests, [REQUEST]);
});

test("a retry's log line cuts the provider's saved keys from the provider's words", async () => {
  const KEY = "opaque0key0with0no0known0shape";
  const { made, lines } = await claim({ creates: [{ code: "vendor", vendor: "e2b", message: `POST /sandboxes answered 503: upstream refused ${KEY}` }] }, { provider: "e2b", mode: 2, keys: { E2B_API_KEY: KEY } });
  await made;
  const tried = lines.filter((line) => line.includes("computer start, try"));
  assert.equal(tried.length, 1);
  assert.ok(!tried[0].includes(KEY), tried[0]);
  assert.match(tried[0], /answered 503: upstream refused /);
});

test("a later try's create is cut where the launch's budget ends, and the run fails as not reached", async () => {
  const { made, record, cuts } = await claim({ creates: [TIMEOUT], holdSecond: true }, { retry: { pausesMs: [1], leastMs: 1, totalMs: 200 } });
  await assert.rejects(made, (error) => /couldn't be reached/.test(error.message));
  assert.deepEqual(record.requests, [REQUEST, `${REQUEST}#retry-1`]);
  assert.equal(record.cutAt.length, 1, "the second create was cut by its signal");
  void cuts;
});

test("no try begins when the cleanup before it left less of the budget than leastMs", async () => {
  const leftover = [{ ref: { id: "late", name: "late" }, labels: shared("late", 3, HERE).labels, state: "running" }];
  const { made, record } = await claim({ creates: [BAD_GATEWAY], listed: leftover, slowRelease: 300 }, { retry: { pausesMs: [1, 1], leastMs: 59_800, totalMs: 60_000 } });
  await assert.rejects(made, /couldn't be reached/);
  assert.deepEqual(record.released, [["late", "delete"]], "the leftover still deleted");
  assert.deepEqual(record.requests, [REQUEST], "no create after the bound");
});

// Prod, 12-08: a Daytona sandbox read "starting" to the adapter's 120 s bound, and the create (its delete's wait on top)
// answered timeout 182 s into a 240 s launch. A fixed "no try past 150 s" left that run with no second try, though the
// next sandbox started in seconds. Here at 1/600 of the time: a first try that answers past 150/240 of the budget.
test("a first try that hung past most of the budget still gets one more while the budget has room, and the run starts on it", async () => {
  const { answer, made, record } = await claim({ creates: [TIMEOUT], slowCreates: [304] }, { retry: { pausesMs: [1, 1], leastMs: 50, totalMs: 400 } });
  await made;
  assert.deepEqual(record.requests, [REQUEST, `${REQUEST}#retry-1`], "one more try, under a new request");
  await answer.release();
});

test("a second hung try is not followed by a third once less than leastMs of the budget is left", async () => {
  const { made, record } = await claim({ creates: [TIMEOUT, TIMEOUT], slowCreates: [150, 150] }, { retry: { pausesMs: [1, 1], leastMs: 150, totalMs: 400 } });
  await assert.rejects(made, /couldn't be reached/);
  assert.deepEqual(record.requests, [REQUEST, `${REQUEST}#retry-1`], "no third try with under leastMs left");
});

test("a leftover's delete that answers past the budget is not waited on: the start fails inside its budget, and never makes a second computer", async () => {
  const leftover = [{ ref: { id: "late", name: "late" }, labels: shared("late", 3, HERE).labels, state: "starting" }];
  const began = Date.now();
  const { made, record } = await claim({ creates: [BAD_GATEWAY], listed: leftover, slowRelease: 5_000 }, { retry: { pausesMs: [1, 1], leastMs: 100, totalMs: 400, clearPauseMs: 20 } });
  await assert.rejects(made, /couldn't be reached/);
  const took = Date.now() - began;
  assert.ok(took < 1_500, `the start ended inside its budget, not after the 5 s delete: ${took} ms`);
  assert.deepEqual(record.requests, [REQUEST], "no create while the leftover may be up");
  assert.deepEqual(record.released, [["late", "delete"]], "the delete was asked once, and left to finish");
});

const LABELS_OVER = "mount: a Fakebox computer keeps its labels packed, and its labels pack into 2 labels of 517 bytes in all, past the 10 labels and 512 bytes it keeps: give a shorter image, mount folder, network list or labels";

test("a machine its vendor answered gone or refused is tried once more; a refusal of the spec itself, or of this server's setup, never is", () => {
  for (const error of [
    { code: "gone", message: "the machine is gone" },
    { code: "not_found", message: "POST /sandboxes answered 404", status: 404 },
    { code: "stale", message: "the machine's state moved on" },
    { code: "refused", message: "POST /sandboxes answered 409: sandbox refused", status: 409 },
  ]) {
    assert.equal(launchMachineGone(error), true, JSON.stringify(error));
  }
  for (const error of [
    { code: "refused", message: LABELS_OVER, spec: true },
    { code: "refused", message: "the server has no public https address", serverLacks: "public_url" },
    { code: "refused", message: "refused with no answer of the vendor's" },
    { code: "denied", message: "POST /sandboxes answered 401 unauthorized", status: 401 },
    { code: "limit", message: "POST /sandboxes answered 429 concurrency_limit", status: 429 },
    TIMEOUT,
  ]) {
    assert.equal(launchMachineGone(error), false, JSON.stringify(error));
  }
});

test("a create its vendor answered with the machine gone is tried exactly once more, on a new request, and the run starts on it", async () => {
  const { answer, made, record, lines } = await claim({ creates: [{ code: "not_found", message: "POST /sandboxes answered 404: sandbox not found", status: 404 }] });
  await made;
  assert.deepEqual(record.requests, [REQUEST, `${REQUEST}#retry-1`]);
  assert.equal(lines.filter((line) => line.includes("trying once more on a new one")).length, 1);
  await answer.release();
});

test("a second gone machine ends the start: one more try, never two", async () => {
  const gone = { code: "gone", message: "the machine is gone" };
  const { made, record } = await claim({ creates: [gone, gone, gone] });
  await assert.rejects(made, /computer_unavailable: Docker could not start a sandbox computer: /);
  assert.deepEqual(record.requests, [REQUEST, `${REQUEST}#retry-1`]);
});

// The budget at 1/600 of the time: a first create that answers gone 300 of 400 ms in, with 150 ms the least a try
// begins with. The one more try is owed under the first create's deadline, which has no room for it.
test("a slow first create answered gone near the start's deadline gets no second create past it, and the run ends with the refusal in words", async () => {
  const gone = { code: "not_found", message: "POST /sandboxes answered 404: sandbox not found", status: 404 };
  const startedAt = Date.now();
  const { made, record, lines } = await claim({ creates: [gone], slowCreates: [300] }, { retry: { pausesMs: [1, 1], leastMs: 150, totalMs: 400 } });
  let thrown;
  await assert.rejects(made, (error) => ((thrown = error), true));
  assert.deepEqual(record.requests, [REQUEST], "no second create: less than leastMs of the first create's budget was left");
  assert.equal(lines.filter((line) => line.includes("trying once more on a new one")).length, 0);
  assert.equal(thrown.code, "computer_unavailable");
  assert.match(thrown.message, /^computer_unavailable: Docker could not start a sandbox computer: \S/);
  assert.ok(Date.now() - startedAt < 400 + 1_000, "the start ends near its deadline, never held past it");
});

test("a create refused for its spec is never tried again, says what to change and invites no retry, and its run's error carries details.spec", async () => {
  const { made, record, lines } = await claim({ creates: [{ code: "refused", message: LABELS_OVER, spec: true }] });
  let thrown;
  await assert.rejects(made, (error) => ((thrown = error), true));
  assert.deepEqual(record.requests, [REQUEST], "one create: the same spec is refused the same way");
  assert.equal(record.connects, 0);
  assert.equal(thrown.code, "computer_unavailable");
  assert.equal(thrown.message, `computer_unavailable: Docker could not start a sandbox computer: the run's computer settings were refused before Docker was called (${LABELS_OVER}). Change the agent's computer settings: starting the run again gets the same answer.`);
  assert.doesNotMatch(thrown.message, /try again|a new one starts/i);
  assert.deepEqual(lines.filter((line) => line.includes("refused its computer's spec")), [`run run-1: docker refused its computer's spec before any call to its vendor: ${LABELS_OVER}`]);
  assert.deepEqual(errorOfRow(thrown.message), { code: "computer_unavailable", message: thrown.message.slice("computer_unavailable: ".length), retryable: false, details: { reason: "start_refused", spec: true } });
  // A provider's own refusal keeps its reason, without the mark.
  const other = errorOfRow("computer_unavailable: Docker could not start a sandbox computer: Docker refused its key. Check the Docker key in Settings.");
  assert.deepEqual(other.details, { reason: "start_refused" });
});

/** A run's ledger with room under its cap for one held stretch at a time: a hold admitted while another is held is
 *  refused at the cap (`room` 0: every hold is). A hold given back leaves the ledger `settleMs` after it is asked (never,
 *  with `settleMs` Infinity). A stretch owed (a made computer's first) is never refused. */
function oneStretchLedger({ room = 1, settleMs = 60, laterAdmitMs = 0 } = {}) {
  const held = new Set();
  const record = { admitted: [], refused: [], givenBack: [] };
  const paid = {
    admit: async (request) => {
      // A hold after the first is admitted laterAdmitMs late (Infinity: it never answers).
      if (request.hold && !request.owed && record.admitted.length + record.refused.length > 0 && laterAdmitMs > 0) {
        if (laterAdmitMs === Number.POSITIVE_INFINITY) return new Promise(() => {});
        await new Promise((resolve) => setTimeout(resolve, laterAdmitMs));
      }
      if (request.hold && !request.owed && held.size >= room) {
        record.refused.push(request.id);
        throw Object.assign(new Error("This run reached its spend cap of $0.05."), { code: "spend_cap_reached", forGood: true });
      }
      if (request.hold) held.add(request.id);
      record.admitted.push(request.id);
      return {};
    },
    settle: async (id, usd, options) => {
      if (options?.givenBack) {
        if (settleMs === Number.POSITIVE_INFINITY) return new Promise(() => {});
        await new Promise((resolve) => setTimeout(resolve, settleMs));
        record.givenBack.push(id);
      }
      held.delete(id);
      return usd;
    },
  };
  return { record, compute: { ledger: { paid }, env: { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_E2B: "0.0001" }, every: () => () => {} } };
}

const PRICED_KEY = "opaque0key0for0the0priced0rows";
const PRICED = { provider: "e2b", mode: 2, keys: { E2B_API_KEY: PRICED_KEY }, spec: { image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none", cpus: 2, memoryMb: 2048 } };
const GONE_404 = { code: "not_found", message: "POST /sandboxes answered 404: sandbox not found", status: 404 };

test("a run with room under its cap for one stretch: the retry after a failed create holds its stretch once the failed one's is given back, and the run starts", async () => {
  const { record: ledger, compute } = oneStretchLedger();
  const { answer, made, record } = await claim({ creates: [GONE_404] }, { ...PRICED, compute });
  await made;
  assert.deepEqual(record.requests, [REQUEST, `${REQUEST}#retry-1`], "one more try");
  assert.deepEqual(ledger.refused, [], "the retry's hold is never refused for the failed try's");
  assert.equal(ledger.givenBack[0], "compute:e2b#hold-1", "the failed try's hold given back first");
  assert.ok(ledger.admitted.indexOf("compute:e2b#hold-2") > -1, "the retry held its own stretch");
  await answer.release();
});

test("a run with no room under its cap is still refused at it, before any create", async () => {
  const { record: ledger, compute } = oneStretchLedger({ room: 0 });
  const { made, record } = await claim({ creates: [GONE_404] }, { ...PRICED, compute });
  await assert.rejects(made, /spend cap/);
  assert.deepEqual(record.requests, [], "nothing is made");
  assert.deepEqual(ledger.refused, ["compute:e2b#hold-1"]);
});

test("a failed try's hold that is never given back ends the start at its budget, in words, with no other create", async () => {
  const { compute } = oneStretchLedger({ settleMs: Number.POSITIVE_INFINITY });
  const startedAt = Date.now();
  const { made, record } = await claim({ creates: [GONE_404] }, { ...PRICED, compute, retry: { pausesMs: [1, 1], leastMs: 1, totalMs: 400 } });
  let thrown;
  await assert.rejects(made, (error) => ((thrown = error), true));
  assert.deepEqual(record.requests, [REQUEST], "no other create");
  assert.equal(thrown.code, "computer_unavailable");
  assert.match(thrown.message, /^computer_unavailable: E2B could not start a sandbox computer: the run's spend held for its computer's try that failed was not given back in time for another try within the start's budget, so no other computer was started/);
  assert.ok(Date.now() - startedAt < 400 + 1_000, "ends at the budget, never held past it");
});

const NO_HOLD_BACK = "was not given back in time for another try within the start's budget";

// The budget at 1/600 of the time: a hold given back 300 of 400 ms in, with 150 ms the least a try begins with.
test("a failed try's hold given back too late for a try to begin with leastMs left starts no other computer, and the start ends in words", async () => {
  const { record: ledger, compute } = oneStretchLedger({ settleMs: 300 });
  const { made, record } = await claim({ creates: [GONE_404] }, { ...PRICED, compute, retry: { pausesMs: [1, 1], leastMs: 150, totalMs: 400 } });
  let thrown;
  await assert.rejects(made, (error) => ((thrown = error), true));
  assert.deepEqual(record.requests, [REQUEST], "no create with less than leastMs of the budget left");
  assert.equal(ledger.admitted.includes("compute:e2b#hold-2"), false, "no other stretch held");
  assert.equal(thrown.code, "computer_unavailable");
  assert.ok(thrown.message.includes(NO_HOLD_BACK), thrown.message);
});

test("a stop while a failed try's hold is given back ends the wait at once: no other hold, no other create, the failed try's refusal", async () => {
  const { record: ledger, compute } = oneStretchLedger({ settleMs: Number.POSITIVE_INFINITY });
  const stop = new AbortController();
  const startedAt = Date.now();
  const { made, record } = await claim({ creates: [GONE_404] }, { ...PRICED, compute, signal: stop.signal });
  setTimeout(() => stop.abort(new Error("the run was stopped")), 100);
  let thrown;
  await assert.rejects(made, (error) => ((thrown = error), true));
  assert.ok(Date.now() - startedAt < 5_000, "ended by the stop, never by the 60 s budget");
  assert.deepEqual(record.requests, [REQUEST]);
  assert.equal(ledger.admitted.includes("compute:e2b#hold-2"), false, "no other stretch held");
  assert.equal(thrown.message.includes(NO_HOLD_BACK), false, thrown.message);
});

test("a retry's hold the ledger admits too late for a try to begin with leastMs left starts no other computer, the late hold is given back, and the start ends in words", async () => {
  const { record: ledger, compute } = oneStretchLedger({ settleMs: 1, laterAdmitMs: 300 });
  const { made, record } = await claim({ creates: [GONE_404] }, { ...PRICED, compute, retry: { pausesMs: [1, 1], leastMs: 150, totalMs: 400 } });
  let thrown;
  await assert.rejects(made, (error) => ((thrown = error), true));
  assert.deepEqual(record.requests, [REQUEST], "no create past the room a try begins with");
  assert.equal(thrown.code, "computer_unavailable");
  assert.ok(thrown.message.includes("was not held in time within the start's budget, so no other computer was started"), thrown.message);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.ok(ledger.givenBack.includes("compute:e2b#hold-2"), "the hold admitted after the start ended is given back");
});

test("a stop while a retry's hold is admitted ends the start at once: no other create, the failed try's refusal", async () => {
  const { compute } = oneStretchLedger({ settleMs: 1, laterAdmitMs: Number.POSITIVE_INFINITY });
  const stop = new AbortController();
  const startedAt = Date.now();
  const { made, record } = await claim({ creates: [GONE_404] }, { ...PRICED, compute, signal: stop.signal });
  setTimeout(() => stop.abort(new Error("the run was stopped")), 100);
  let thrown;
  await assert.rejects(made, (error) => ((thrown = error), true));
  assert.ok(Date.now() - startedAt < 5_000, "ended by the stop, never by the 60 s budget");
  assert.deepEqual(record.requests, [REQUEST]);
  assert.equal(/not (given back|held) in time/.test(thrown.message), false, thrown.message);
});

test("a retry's computer.meter step is the hold alone, not the failed create, its cleanup or its pause before it", async () => {
  const { answer, made, lines } = await claim({ creates: [GONE_404], slowCreates: [300] }, { ...PRICED, compute: oneStretchLedger({ settleMs: 1 }).compute });
  await made;
  const meters = lines.filter((line) => / step=computer\.meter /.test(line)).map((line) => Number(/ ms=(\d+)/.exec(line)[1]));
  assert.equal(meters.length, 2, lines.join("\n"));
  assert.ok(meters[1] < 200, `the retry's meter step took ${meters[1]} ms`);
  await answer.release();
});

/** The claim's two ledgers as a runner hands them (run-child-host.ts heldComputeLedgers): the runner's own, which answers
 *  at once and records what it holds, and the run's process's, whose holds from the `stallFrom`th on never answer until
 *  `answer` is called (a process whose channel stalled, or that is gone). */
function stalledProcessLedgers({ stallFrom = 1 } = {}) {
  const runner = { held: new Set(), admitted: [], givenBack: [] };
  const process = { asked: 0, givenBack: [] };
  let answer;
  const answered = new Promise((resolve) => (answer = resolve));
  const own = {
    admit: async (request) => {
      if (request.hold) runner.held.add(request.id);
      runner.admitted.push(request.id);
      return {};
    },
    settle: async (id, usd, options) => {
      if (options?.givenBack) runner.givenBack.push(id);
      runner.held.delete(id);
      return usd;
    },
  };
  const theirs = {
    admit: async (request) => {
      if (request.hold && !request.owed && (process.asked += 1) >= stallFrom) await answered;
      return {};
    },
    settle: async (id, usd, options) => {
      if (options?.givenBack) process.givenBack.push(id);
      return usd;
    },
  };
  const compute = { ledger: { paid: theirs, judges: () => true }, runner: { paid: own, judges: () => true }, env: { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_E2B: "0.0001" }, every: () => () => {} };
  return { runner, process, compute, answer: () => answer() };
}

test("a stop while the run's process never answers the first try's hold ends the start: no create, and the runner's own hold is let go, not left counted against its cap", async () => {
  const { runner, process, compute, answer } = stalledProcessLedgers();
  const stop = new AbortController();
  const { made, record } = await claim({}, { ...PRICED, compute, signal: stop.signal });
  let outcome = "pending";
  void made.then(() => (outcome = "made"), (error) => (outcome = error));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(outcome, "pending", "the start waits on the process's hold until the stop");
  stop.abort(new Error("the run was stopped"));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(outcome instanceof Error, `the stop ends the start, not left waiting on the process (${outcome})`);
  assert.deepEqual(record.requests, [], "no create");
  assert.equal(runner.admitted.length, 1, "the runner held the first try's stretch");
  assert.deepEqual([...runner.held], [], "and let it go with the stop");
  answer();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(process.givenBack.length, 1, "the process's hold, landing after the stop, is given back");
});

test("a retry's hold the run's process never answers within the start's budget starts no other computer, and the runner's own hold for it is let go", async () => {
  const { runner, compute } = stalledProcessLedgers({ stallFrom: 2 });
  const { made, record } = await claim({ creates: [GONE_404] }, { ...PRICED, compute, retry: { pausesMs: [1, 1], leastMs: 150, totalMs: 400 } });
  let thrown;
  await assert.rejects(made, (error) => ((thrown = error), true));
  assert.deepEqual(record.requests, [REQUEST], "no create past the room a try begins with");
  assert.ok(thrown.message.includes("was not held in time within the start's budget, so no other computer was started"), thrown.message);
  assert.equal(runner.admitted.length, 2, "the runner held the retry's stretch");
  // The runner's hold is let go as the meter gives up, which the start's end does not wait for: given a few turns.
  for (let i = 0; i < 20 && runner.held.size > 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual([...runner.held], [], "and let it go when the start ran out of room: nothing stays counted against its cap");
});

test("a create whose machine its provider could not delete (left) is never tried again, gone or not reached: the first may still run, and a second would run and bill beside it", async () => {
  for (const error of [
    { code: "not_found", message: "POST /sandboxes answered 404: sandbox not found; the computer computer-0 could not be deleted (503); it ends at its deadline", status: 404, left: true },
    { code: "gone", message: "the machine is gone; the computer computer-0 could not be deleted (503); it ends at its deadline", left: true },
    { ...TIMEOUT, left: true },
    { ...BAD_GATEWAY, left: true },
  ]) {
    assert.equal(launchMachineGone(error), false, `gone: ${JSON.stringify(error)}`);
    assert.equal(launchUnreached(error), false, `not reached: ${JSON.stringify(error)}`);
    const { made, record, lines } = await claim({ creates: [error] });
    await assert.rejects(made, /computer_unavailable: /, JSON.stringify(error));
    assert.deepEqual(record.requests, [REQUEST], `one create only: ${JSON.stringify(error)}`);
    assert.equal(lines.filter((line) => line.includes("computer start, try") || line.includes("trying once more")).length, 0, lines.join("\n"));
  }
});

test("a capacity refusal's log line cuts the provider's saved keys from the provider's words", async () => {
  const KEY = "opaque0key0with0no0known0shape";
  const { made, lines } = await claim({ creates: [{ code: "limit", message: `POST /sandboxes answered 429: team over its sandbox quota ${KEY}`, status: 429 }] }, { provider: "e2b", mode: 2, keys: { E2B_API_KEY: KEY } });
  await assert.rejects(made);
  const said = lines.filter((line) => line.includes("refused its computer's create for capacity"));
  assert.equal(said.length, 1, lines.join("\n"));
  assert.ok(!said[0].includes(KEY), said[0]);
  assert.match(said[0], /team over its sandbox quota /);
});
// Played once more on this commit.
