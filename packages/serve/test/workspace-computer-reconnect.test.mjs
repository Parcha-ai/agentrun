// A sandbox whose connection died (computer-reconnect.ts, computer-for-claim.ts lostAware): the claim connects to the
// same one again within a fixed time, and gives it up only then, or once its vendor says so. Its time is metered on a
// real run ledger; the vendor is a fake whose connection, machine and answers each test sets.
import { AsyncLocalStorage } from "node:async_hooks";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { PHONE_GROUPS, readBackOf } from "@parcha/agentrun-computer";
import { create as createPhones, memoryLedger } from "../../computer/dist/phone-harness.js";
import { fakePhoneHarness, KEY as PHONE_KEY, PHONED_JAR } from "../../computer/test/fake-phone-harness.mjs";
import { runCap, TOOL_SESSION } from "../../run-adapters/dist/kernel/cap/index.js";
import { bookedIn, callExecution, carriedLedger, paidCallId, paidRequest, withinCarried } from "../dist/paid-calls.js";
import { parallelSearchFee } from "@parcha/agentrun-web/server";
import { loopComputerOf, runChannelCall } from "../dist/runner/computer-channel.js";
import { Channel } from "../dist/runner/run-channel.js";
import { computerHere } from "../dist/runner/run-child-deps.js";
import { journalSessions } from "../dist/runner/sessions.js";
import { archilWorkspace, computerForClaim, localWorkspace, runKey } from "../dist/workspace/index.js";
import { attachedWorkspace } from "../dist/workspace/attach.js";
import { heldFilesWorkspace } from "../dist/workspace/held-files.js";
import { heldRedactorOf } from "../dist/runner/redact.js";
import { lineOf } from "../dist/workspace/computer-reconnect.js";
import { FINAL_SYNC_MS } from "../dist/workspace/synced-folder.js";
import { finalSyncRelease } from "../dist/runner/final-sync.js";
import { subagentTool } from "../dist/runner/subagent.js";
import { capRun, quiet } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { holdChecks } from "./fixtures/checks-held.mjs";
import { queued, storeOn, T0 } from "./store-helpers.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

after(closeOpenSessions);

const ok = (value) => ({ ok: true, value });
const err = (code, more = {}) => ({ ok: false, error: { code, message: "SECRET vendor words", ...more } });
const HELLO = { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] };
const BOUNDS = { withinMs: 400, pausesMs: [10], sayMs: 40, pingMs: 40, deleteAgainMs: 60_000 };
const STAT = ["files.stat", { path: "/workspace" }];
const RUN = ["exec.run", { argv: ["true"], timeoutMs: 1_000 }];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (done) => { for (let n = 0; n < 200; n++) { if (done()) return; await pause(5); } assert.fail("not reached"); };

/** What is booked comes to be `want`: a meter's tick books on its own, asking the computer first. */
const bookedAs = async (booked, want, why) => { for (let n = 0; n < 400 && JSON.stringify(await booked()) !== JSON.stringify(want); n++) await pause(5); assert.deepEqual(await booked(), want, why); };

/** Where a desktop's folder is on its fake disk. */
const SYNCED = runKey("acme", "run-1");

/** A fake computer whose folder at `root` is a synced one's: a push into it is extracted for real. */
function syncedComputer(root, epoch) {
  mkdirSync(root);
  const computer = fakeComputer(root, { readBack: { kind: "sync", epoch } });
  const tar = [];
  computer.overrides["tar.push.begin"] = () => ({ id: "push-1" });
  computer.overrides["tar.push.write"] = ({ data }) => (tar.push(Buffer.from(data, "base64")), {});
  computer.overrides["tar.push.end"] = () => {
    assert.equal(spawnSync("tar", ["-x", "-C", root], { input: Buffer.concat(tar.splice(0)) }).status, 0);
    return { entries: readdirSync(root).length };
  };
  return computer;
}

/** A claim of one Modal sandbox, or a Daytona one or desktop with the run's folder synced into it (`synced`), at $0.002 a second, its
 *  clock moved by hand (`pass`). `machine`: the first computer's. */
async function claim(t, { signal, reconnect = BOUNDS, kind = "sandbox", synced = kind === "desktop", capUsd = 100, parks, listed = false, deps = {}, before, gone, making } = {}) {
  const { store, dir, clock } = await storeOn(t);
  await queued(store);
  const held = await store.claim("run-1", "runner", { leaseMs: 3_600_000 });
  const harness = await Harness.open(store.journal(held), { models: createModels(), registry: createRegistry(), onReport() {} }, ctx);
  t.after(() => harness.close(ctx));
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const pass = (ms) => { clock.now += ms; t.mock.timers.tick(ms); };
  const sessions = journalSessions(harness, ctx, store);
  const paid = await runCap({ sessions, capUsd: () => capUsd, now: () => clock.now, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  const vendor = kind === "phone" ? "phone-harness" : synced ? "daytona" : "modal";
  const disk = new FakeArchilDisk();
  const seen = { created: [], released: [], hows: [], attaches: 0, sent: [], notes: [], lines: [], connects: 0, closed: 0, ticks: [], paused: [], watched: [], views: [], renewed: [] };
  const machines = new Map();
  const newMachine = (id) => {
    const machine = { id, root: join(dir, id), computer: synced ? syncedComputer(join(dir, id), held.epoch) : fakeComputer(dir), up: true, live: new Set(), attach: undefined, connect: undefined, connecting: undefined, releaseFails: false, dials: false, socket: 1, reading: undefined,
      /** The connection dies; the machine runs on. `up` false: it takes no new one either. `dials`: a machine that dials
       *  in, on a `socket` of its own each time, as the hub gives it (packages/computer attach.ts): a client refuses one
       *  call after a redial and sends the later ones over the new socket, or, told to stay, sends none there. `reading`:
       *  awaited before a refusal is answered, as a hosted one's read of its vendor is. */
      cut(up = false) { this.up = up; this.socket += 1; for (const end of [...this.live]) end(); } };
    machines.set(id, machine);
    if (kind === "phone") Object.assign(machine.computer.overrides, { "screen.shot": () => ({ size: 1, data: "", eof: true }) });
    before?.({ seen, store, pass, machine });
    return machine;
  };
  const provider = {
    id: vendor, version: "0",
    ...(kind === "desktop" ? { watch: async (_ref, _handlers, options) => (seen.watched.push(options), ok)({ input: async () => ok({ done: 0 }), close: async () => {} }) } : {}),
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000, ...(parks ? { parks } : {}) }),
    check: () => [], prepareImage: async () => ok("prepared"),
    // Those of an earlier claim its runner never let go: read only where a test asks for it (`listed`).
    list: async () => ok(listed ? [...machines.values()].filter((one) => !seen.released.includes(one.id)).map((one) => ({ ref: { id: one.id, name: one.id }, labels: one.labels })) : []),
    // Whether its vendor says a computer let go is gone (`gone`): only a provider that can say it has it.
    ...(gone ? { gone: async ({ id }) => (seen.asked = (seen.asked ?? 0) + 1, gone(id, seen)) } : {}),
    async create(spec) { const id = `c${seen.created.length + 1}`; seen.created.push(id); const refused = making?.(id); if (refused) return refused; newMachine(id).labels = spec.labels; return ok({ id, name: id }); },
    async connect({ id }) {
      seen.connects += 1;
      const machine = machines.get(id);
      await machine.connecting;
      if (machine.connect) return machine.connect;
      if (!machine.up) return err("gone", { goneReason: "not_connected" });
      let dead = false;
      let stays = false;
      const live = machine.socket;
      // Which connection this is, from 1: `hold` may keep back the calls of one alone.
      const nth = seen.connects;
      let using = live;
      const pending = new Set();
      let why = {};
      const end = () => { dead ||= !machine.dials; why = machine.unasked ? { unasked: true } : machine.sent ? { unaskedSent: { lines: machine.sent, bytes: 0 } } : {}; for (const one of pending) one(err("gone", why)); pending.clear(); };
      const refuse = async () => (await machine.reading, err("gone", { goneReason: "not_connected", ...why }));
      machine.live.add(end);
      const client = {
        async call(method, params, options) {
          if (dead || !machine.up) return refuse();
          if (machine.socket !== (stays ? live : using)) { using = machine.socket; return refuse(); }
          seen.sent.push([id, method, params]);
          // `mumbles`: a machine that answers whether it started again with nothing to read (`"age"`: that alone).
          if (machine.mumbles && method === "exec.run" && (machine.mumbles === true || params.argv[1] === "-c")) return ok({ exitCode: 0, stdout: "", stderr: "" });
          return new Promise((resolve) => {
            pending.add(resolve);
            options?.signal?.addEventListener("abort", () => resolve(err("aborted")), { once: true });
            Promise.resolve(machine.hold?.(method, nth)).then(() => machine.computer.client.call(method, params)).then(resolve);
          });
        },
        close() {},
        // As a package client counts them: lines sent on this connection, before its end too.
        brought: () => (machine.sent ? { lines: machine.sent, bytes: 0 } : undefined),
      };
      return ok({ client, hello: kind === "phone" ? { ...HELLO, os: "android", kind: "android", groups: [...PHONE_GROUPS] } : kind === "desktop" ? { ...HELLO, kind, groups: [...HELLO.groups, "screen", "input.pointer", "input.keys"] } : HELLO, close: async () => { seen.closed += 1; dead = true; machine.live.delete(end); end(); }, stay: () => void (stays = true), ...(kind === "phone" ? { endedBy: () => (dead ? machine.endedBy : undefined) } : {}) });
    },
    /** A new way in to the computer: `renew` of its machine says what came of it. */
    async renewLine({ id }, { signal } = {}) {
      seen.renewed.push(id);
      return (await machines.get(id).renew?.(signal)) ?? err("vendor");
    },
    async attach({ id }) {
      seen.attaches += 1;
      const machine = machines.get(id);
      if (machine.attach) return typeof machine.attach === "function" ? machine.attach() : machine.attach;
      return ok({ id, name: id, spec: { image: "prepared", network: "none", mount: (await machine.computer.readBack()).value } });
    },
    async release({ id }, how) {
      seen.hows.push(how);
      if (how === "stop") return ok();
      seen.released.push(id);
      assert.equal(how, "delete");
      const machine = machines.get(id);
      return machine.releasing ?? (machine.releaseFails ? err("vendor") : ok());
    },
  };
  /** The run's claim at `epoch`, by the same runner: a later one takes back what the one before kept or left. */
  const claimAt = (epoch, more = {}) => computerForClaim({ runId: "run-1", server: "0123456789ab", startedAt: T0, epoch, computer: { kind, provider: vendor }, holder: { runner: "runner", incarnation: "one" } }, store, {
    mode: 2, kinds: KINDS, startNow: true, now: () => clock.now, reconnect,
    keyOf: async (name) => (name === "DAYTONA_ARCHIL_EGRESS" ? undefined : "fixture"), providers: { [vendor]: () => provider },
    spec: () => ({ image: "prepared", lifetimeMs: 60_000, network: "open", cpus: 2, memoryMb: 4096 }),
    workspace: synced ? archilWorkspace(disk, SYNCED) : localWorkspace(dir), check: { readBackOf, epoch }, revokeMount: async () => {},
    compute: { env: { [`AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_${vendor.toUpperCase().replaceAll("-", "_")}`]: "0.001" }, ledger: { paid, pause: async (refusal) => void seen.paused.push(refusal) }, every: (tick) => (seen.ticks.push(tick), () => {}) },
    openComputerView: async (view) => (seen.views.push(view), { ok: true, view: { close() {} } }),
    onComputerNote: (words) => void seen.notes.push(words), log: (line) => void seen.lines.push(line), ...(signal ? { signal } : {}), ...deps, ...more,
  });
  const answer = await claimAt(held.epoch);
  const client = answer.computer.computer.client;
  /** `work` inside the run's one tool call `id`, whose steps are all of one execution; `again`, a call of its own that has
   *  that id too; `call`, one computer call inside a tool call of its own unless `id` names one. */
  const within = new Map();
  const again = (id, work) => bookedIn({ call: id, pause: async () => {} }, work);
  const as = async (id, work) => {
    if (!within.has(id)) await again(id, async () => within.set(id, AsyncLocalStorage.snapshot()));
    return within.get(id)(work);
  };
  let calls = 0;
  const call = (method, params, options, id = `tool-${++calls}`) => as(id, () => client.call(method, params, options));
  const booked = async () => Object.fromEntries((await store.computerIntervals.forRun("run-1")).map((one) => [one.providerId, one.bookedMs]));
  const charges = async () => (await sessions.read(TOOL_SESSION)).filter((row) => row.data.ref).map((row) => [row.data.charged_by, row.data.ref.replace(`compute:${vendor}:`, "").replaceAll(String(T0).slice(0, -6), "")]);
  const asked = () => seen.lines.filter((line) => line.includes("computer_reconnect"));
  const tick = async (n = 0) => { seen.ticks[n](); await pause(80); };
  return { seen, answer, call, as, again, root: dir, client, pass, machine: machines.get("c1"), machines, booked, charges, asked, paid, tick, store, disk, held, epoch: held.epoch, claimAt };
}

test("a connection that dies while a command runs: the command says it was cut and is never sent again, the next waits for the same computer, nothing is deleted, and the wait is charged once", async (t) => {
  const { seen, answer, call, client, pass, machine, booked, charges, asked, paid } = await claim(t);
  pass(10_000);
  machine.hold = () => new Promise(() => {});
  const cut = call(...RUN);
  await until(() => seen.sent.some(([, method]) => method === "exec.run"));
  machine.cut();
  const said = await cut;
  assert.equal(said.error.code, "gone");
  assert.match(said.error.message, /^The connection to the computer was cut while this call ran\. The call may have run in part, and it was not run again\. The next call goes on once the connection is back\. Check what was done before you run it again\.$/);
  machine.hold = undefined;
  assert.match((await client.call(...STAT)).error.message, /is not back yet$/, "a call outside the run's tool calls answers at once");
  const waiting = [call(...STAT), call("exec.run", { argv: ["date"], timeoutMs: 1_234 })];
  let answered = false;
  void waiting[0].then(() => (answered = true));
  await pause(60);
  assert.equal(answered, false, "it waits");
  pass(20_000);
  machine.up = true;
  assert.deepEqual((await Promise.all(waiting)).map((one) => one.ok), [true, true]);
  assert.deepEqual(seen.sent.filter(([, , params]) => params.argv?.[0] === "true").length, 1, "the cut command was sent once");
  assert.equal(seen.sent.find(([, , params]) => params.argv?.[0] === "date")[2].timeoutMs, 1_234, "a call that waited keeps its whole time limit");
  assert.deepEqual([seen.created, seen.released], [["c1"], []]);
  assert.ok(seen.notes.some((words) => words.startsWith("Its computer is connected again.")));
  assert.ok(!seen.notes.join().includes("Modal"), "the Timeline does not blame the vendor");
  assert.ok(asked().length > 1 && asked().at(-1).includes("found=back"));
  assert.ok(asked().every((line) => line.includes("run=run-1") && !line.includes("SECRET")), "each question is logged with no vendor words");
  pass(5_000);
  await answer.settle();
  assert.deepEqual(await booked(), { c1: 35_000 });
  assert.equal((await charges()).length, 1, "one charge, the wait in it once");
  assert.ok(Math.abs(paid.spentUsd() - 0.07) < 1e-9);
  assert.equal(paid.heldUsd(), 0);
  await answer.release();
});

/** A computer with this run's folder mounted, whose first program its user can't see, taken by the claim: `kernel` is what it
 *  reads as its kernel's start and mount table, changed by a test as a start would. */
async function mountedClaim(t, options) {
  const kernel = { boot: "boot-1", init: "7000", entry: "91", mounted: true, read: 0 };
  const table = () => ["25 1 0:21 / /proc rw - proc proc rw,hidepid=2", ...(kernel.mounted ? [`${kernel.entry} 1 0:47 / /workspace rw,relatime shared:9 - fuse.archil disk-1:/runs/run-1 rw`] : [])].join("\n");
  const one = await claim(t, { ...options, before: ({ machine }) => {
    if (machine.id !== "c1") return;
    machine.computer.overrides["files.read"] = ({ path }) => {
      const text = path === "/proc/sys/kernel/random/boot_id" ? kernel.boot : path === "/proc/self/stat" ? `12 (a (b) c) S ${"0 ".repeat(18)}${kernel.init} 0 0` : path === "/proc/self/mountinfo" ? table() : undefined;
      if (text === undefined) throw new Error(`not read here: ${path}`);
      kernel.read += 1;
      return { data: Buffer.from(`${text}\n`).toString("base64"), size: text.length + 1, eof: true };
    };
  } });
  const { machine, answer } = one;
  machine.mumbles = "age";
  machine.attach = ok({ id: "c1", name: "c1", spec: { image: "prepared", network: "none", mount: { kind: "archil", disk: "disk-1", region: "aws-us-east-1", folder: "runs/run-1", epoch: 1, exclusive: true } } });
  assert.equal((await answer.computer.computer.readBack()).ok, true, "as the run's folder is read back at its attach");
  await until(() => kernel.read === 3);
  await pause(0);
  // One line says whether what it is known by again could be read.
  assert.deepEqual(one.seen.lines.filter((line) => line.includes("computer_marked")).map((line) => / read=(\w+)/.exec(line)[1]), ["yes"]);
  return { ...one, kernel };
}

for (const [how, change, same] of [
  ["runs on, as after a pause", () => {}, true],
  ["started again, its folder no longer mounted", (kernel) => Object.assign(kernel, { boot: "boot-2", mounted: false }), false],
  ["started again, the same folder mounted anew", (kernel) => (kernel.boot = "boot-2"), false],
  ["is a container started again on the same host, its folder no longer mounted", (kernel) => (kernel.mounted = false), false],
  ["is a container started again on the same host, the same folder mounted anew", (kernel) => (kernel.entry = "140"), false],
  ["is a container started again on the same host, the same folder mounted anew under the same number", (kernel) => (kernel.init = "9000"), false],
  ["doesn't say when its kernel started", (kernel) => (kernel.boot = ""), false],
]) {
  test(`a dead connection to a computer with a mounted folder that ${how}: ${same ? "the run goes on with it" : "it never passes for the same one"}`, async (t) => {
    const { seen, answer, call, machine, asked, kernel } = await mountedClaim(t);
    change(kernel);
    machine.cut(true);
    const cut = await call(...RUN);
    assert.equal((await call(...STAT)).ok, true);
    if (!same) assert.match(cut.error.message, /Check your files\. What lay outside your folder or ran in the background is gone\./);
    assert.deepEqual([seen.created, seen.released], same ? [["c1"], []] : [["c1", "c2"], ["c1"]]);
    assert.equal(asked().at(-1).includes("found=back"), same, asked().at(-1));
    assert.equal(asked().some((line) => line.includes("unsaid=started_again")), !same, "the log says what the computer did not");
    await answer.release();
  });
}

test("a computer with a mounted folder that answers nothing on the connection it has: a second one takes its place, and a command at work is told as one that may still run, started once", { timeout: 20_000 }, async (t) => {
  const { seen, answer, call, pass, machine, asked } = await mountedClaim(t, { reconnect: { ...BOUNDS, quietMs: 30, pingMs: 20 } });
  const free = hush(machine);
  const look = call(...STAT);
  const change = call(...RUN);
  pass(5_000);
  assert.equal((await look).ok, true);
  assert.match((await change).error.message, /may have run to its end, it may still be running, and it was not run again/);
  assert.ok(asked().at(-1).includes("found=back"), asked().at(-1));
  assert.deepEqual([sentAs(seen, "true"), seen.connects, seen.created, seen.released], [1, 2, ["c1"], []]);
  free();
  await answer.release();
});

test("a computer with a mounted folder whose claim ends while its second connection is asked whether it is the same one: that connection is closed, and nothing of the run is sent on it", async (t) => {
  const { seen, answer, call, machine, asked } = await mountedClaim(t);
  const asks = [];
  const free = Promise.withResolvers();
  machine.hold = (method, nth) => (nth > 1 && method === "files.read" ? (asks.push(method), free.promise) : undefined);
  machine.cut(true);
  const waiting = call(...STAT);
  await until(() => asks.length === 3);
  const ended = answer.release();
  await pause(20);
  free.resolve();
  await ended;
  assert.equal((await waiting).ok, false);
  await until(() => seen.closed === seen.connects);
  assert.ok(!asked().some((line) => line.includes("found=back")), asked().join("\n"));
  assert.deepEqual([sentAs(seen, "files.stat"), seen.created], [0, ["c1"]]);
});

test("two calls cut together share one wait: one connect at a time, one new connection", async (t) => {
  const { seen, answer, call, machine } = await claim(t);
  machine.hold = () => new Promise(() => {});
  const both = [call(...RUN), call(...RUN)];
  await until(() => seen.sent.filter(([, method]) => method === "exec.run").length === 2);
  const before = seen.connects;
  let letConnect;
  machine.connecting = new Promise((resolve) => (letConnect = resolve));
  machine.cut(true);
  assert.deepEqual((await Promise.all(both)).map((one) => /was cut while/.test(one.error.message)), [true, true]);
  assert.equal(seen.connects, before + 1);
  machine.hold = undefined;
  letConnect();
  assert.equal((await call(...STAT)).ok, true);
  assert.equal(seen.connects, before + 1);
  await answer.release();
});

test("never back: given up at the end of its time, deleted, then a new one; the old one is charged up to its last answer, the new one from its start, and no second twice", async (t) => {
  const { seen, answer, call, pass, machine, booked, charges } = await claim(t);
  pass(10_000);
  assert.equal((await call(...STAT)).ok, true);
  pass(3_000);
  machine.cut();
  const first = await call(...STAT);
  assert.equal(first.ok, false);
  assert.match(first.error.message, /lost before this call ran\. It did not run\. .* Why: its connection was cut and did not come back within/, "a call never sent says so");
  pass(60_000);
  await until(() => seen.released.length === 1);
  assert.deepEqual([seen.created, seen.released], [["c1"], ["c1"]], "deleted at once, before any new one is made");
  assert.equal((await call(...STAT)).ok, true);
  assert.deepEqual(seen.created, ["c1", "c2"]);
  assert.ok(seen.notes.some((words) => words.startsWith("Its computer was given up: its connection was cut")));
  assert.ok(!seen.notes.join().includes("Modal") && !first.error.message.includes("Modal"), "nobody said the vendor did it");
  pass(4_000);
  await answer.settle();
  assert.deepEqual(await booked(), { c1: 10_000, c2: 4_000 });
  assert.equal((await charges()).length, 2);
  await answer.release();
  assert.deepEqual(seen.released, ["c1", "c2"]);
});

test("never back and its delete fails: charged up to its last answer only, and the delete is tried again before a new one and at the end", async (t) => {
  const { seen, answer, call, pass, machine, booked } = await claim(t);
  pass(10_000);
  await call(...STAT);
  machine.releaseFails = true;
  machine.cut();
  await call(...STAT);
  await until(() => seen.released.length === 1);
  pass(100_000);
  assert.equal((await call(...STAT)).ok, true);
  const tried = seen.released.length;
  assert.ok(tried >= 2, "tried again");
  machine.releaseFails = false;
  pass(1_000);
  await answer.settle();
  assert.deepEqual(await booked(), { c1: 10_000, c2: 1_000 });
  await answer.release();
  assert.deepEqual(seen.released.slice(tried).sort(), ["c1", "c2"], "and once more as the claim ends");
});

const AGAIN = { ...BOUNDS, deleteAgainMs: 40 };
/** The sandbox c1 given up with its delete failing, `tries` of them made and no call of the run's between them. */
async function leftOn(t, tries, more = {}) {
  const one = await claim(t, { reconnect: AGAIN, ...more });
  one.pass(10_000);
  await one.call(...STAT);
  one.machine.releaseFails = true;
  one.machine.cut();
  await one.call(...STAT);
  await until(() => one.seen.released.length >= tries);
  return one;
}

test("given up and its delete fails: asked again while the run goes on, with no call of the run's, until its vendor took it, and never after; its time stays as it was", async (t) => {
  const { seen, answer, call, pass, machine, booked, charges } = await leftOn(t, 3);
  pass(600_000);
  assert.deepEqual([seen.created, [...new Set(seen.released)]], [["c1"], ["c1"]], "the same one, and no new one made for it");
  machine.releaseFails = false;
  const tried = seen.released.length;
  await until(() => seen.released.length === tried + 1);
  await pause(150);
  assert.equal(seen.released.length, tried + 1, "deleted, so asked no more");
  assert.deepEqual(await booked(), { c1: 10_000 }, "no wait for its delete is booked");
  assert.equal((await call(...STAT)).ok, true);
  pass(4_000);
  await answer.settle();
  assert.deepEqual(await booked(), { c1: 10_000, c2: 4_000 });
  assert.equal((await charges()).length, 2);
  await answer.release();
  assert.deepEqual(seen.released.slice(tried), ["c1", "c2"], "each deleted once");
});

test("given up and its delete still failing beside the new one: asked again while the new one works, which nothing deletes", async (t) => {
  const { seen, answer, call, pass, machine, booked } = await leftOn(t, 1);
  assert.equal((await call(...STAT)).ok, true);
  assert.deepEqual(seen.created, ["c1", "c2"]);
  const beside = seen.released.length;
  await until(() => seen.released.length >= beside + 2);
  machine.releaseFails = false;
  const tried = seen.released.length;
  await until(() => seen.released.length === tried + 1);
  await pause(150);
  assert.deepEqual([...new Set(seen.released)], ["c1"], "never the one in use");
  assert.equal(seen.released.length, tried + 1);
  assert.equal((await call(...STAT)).ok, true);
  assert.deepEqual(seen.created, ["c1", "c2"]);
  pass(2_000);
  await answer.settle();
  assert.deepEqual(await booked(), { c1: 10_000, c2: 2_000 });
  await answer.release();
  assert.deepEqual(seen.released.slice(tried), ["c1", "c2"]);
});

test("a delete that fails to the end is asked once more as the claim ends, and by this claim never again", async (t) => {
  const { seen, answer } = await leftOn(t, 2);
  const tried = seen.released.length;
  await answer.release().catch(() => undefined);
  const ended = seen.released.length;
  assert.ok(ended > tried, "asked at the end");
  await pause(200);
  assert.equal(seen.released.length, ended);
});

test("the claim's end never waits for a delete asked again of an older computer that hangs: it sends its own, and ends", async (t) => {
  const { seen, answer, call, machine, booked } = await leftOn(t, 1);
  assert.equal((await call(...STAT)).ok, true);
  let give;
  machine.releasing = new Promise((resolve) => (give = resolve));
  const tried = seen.released.length;
  await until(() => seen.released.length === tried + 1);
  machine.releasing = undefined;
  machine.releaseFails = false;
  assert.equal(await Promise.race([answer.release().then(() => "ended"), pause(2_000)]), "ended");
  assert.deepEqual(seen.released.slice(tried).sort(), ["c1", "c1", "c2"]);
  assert.equal((await booked()).c1, 10_000);
  give(err("vendor"));
  await pause(150);
  assert.equal(seen.released.length, tried + 3, "and the late answer starts no other");
});

test("the claim's end never waits for a delete of its last computer that hangs: it sends its own, and ends", async (t) => {
  const { seen, answer, machine, booked } = await leftOn(t, 1);
  let give;
  machine.releasing = new Promise((resolve) => (give = resolve));
  const tried = seen.released.length;
  await until(() => seen.released.length === tried + 1);
  machine.releasing = undefined;
  machine.releaseFails = false;
  await answer.release();
  assert.equal(seen.released.length, tried + 2);
  assert.deepEqual(await booked(), { c1: 10_000 });
  give(err("vendor"));
  await pause(150);
  assert.equal(seen.released.length, tried + 2, "and the late answer starts no other");
});

test("a connection that comes after its time is closed and never used", async (t) => {
  const { seen, answer, call, machine } = await claim(t);
  let letConnect;
  machine.connecting = new Promise((resolve) => (letConnect = resolve));
  machine.cut(true);
  assert.match((await call(...STAT)).error.message, /did not come back/);
  const [closed, sent] = [seen.closed, seen.sent.length];
  letConnect();
  await until(() => seen.closed > closed);
  assert.deepEqual(seen.sent.slice(sent), [], "nothing was sent on it");
  await answer.release();
});

for (const [name, at, answer_, deleted] of [
  ["its vendor says it failed", "connect", err("gone", { standing: "failed" }), true],
  ["its vendor stopped it", "connect", err("refused", { standing: "stopped" }), true],
  ["its vendor no longer has it", "attach", err("not_found"), true],
  ["its vendor is still deleting it", "connect", err("gone", { goneReason: "provider_deleted" }), true],
  ["it is not this run's", "connect", err("not_found", { standing: "other" }), false],
  ["another claim holds it", "attach", err("refused", { standing: "other" }), false],
]) {
  test(`a dead connection and ${name}: ${deleted ? "lost at once, deleted, then a new one" : "left alone, never deleted, not even as the claim ends, and a new one made"}`, async (t) => {
    const { seen, answer, call, machine, asked } = await claim(t);
    machine[at] = answer_;
    machine.cut(true);
    const from = performance.now();
    assert.match((await call(...STAT)).error.message, deleted ? /Modal refused the sandbox, or no longer has it/ : /no longer this run's, so it was left as it is/);
    assert.ok(performance.now() - from < BOUNDS.withinMs, "no wait");
    assert.equal((await call(...STAT)).ok, true);
    assert.deepEqual(seen.created, ["c1", "c2"]);
    assert.ok(asked()[0].includes(`code=${answer_.error.code}`) && (!answer_.error.standing || asked()[0].includes(`standing=${answer_.error.standing}`)), asked()[0]);
    await answer.release();
    assert.deepEqual(seen.released, deleted ? ["c1", "c2"] : ["c2"]);
  });
}

test("a refusal with no reason all through the wait: left alone, never deleted", async (t) => {
  const { seen, answer, call, machine } = await claim(t);
  machine.connect = err("refused");
  machine.cut(true);
  await call(...STAT);
  await answer.release();
  assert.deepEqual(seen.released, []);
});

test("a vendor that fails for a moment, and a machine still starting, are waited for; a paused one is run again, once", async (t) => {
  const { seen, answer, call, machine } = await claim(t);
  for (const failure of [err("vendor"), err("timeout"), err("refused", { standing: "starting" })]) {
    machine.connect = failure;
    machine.cut(true);
    setTimeout(() => (machine.connect = undefined), 60);
    assert.equal((await call(...STAT)).ok, true, JSON.stringify(failure));
  }
  machine.connect = err("refused", { standing: "paused" });
  let resumed = 0;
  machine.attach = () => { resumed += 1; machine.connect = undefined; machine.attach = undefined; return ok({}); };
  machine.cut(true);
  assert.equal((await call(...STAT)).ok, true);
  assert.equal(resumed, 1);
  assert.deepEqual([seen.created, seen.released], [["c1"], []]);
  await answer.release();
});

test("a machine still starting when its time is up is this run's own: given up, deleted once, its time ended, and one new one", async (t) => {
  const { seen, answer, call, pass, machine, booked } = await claim(t);
  pass(10_000);
  assert.equal((await call(...STAT)).ok, true);
  machine.connect = err("refused", { standing: "starting" });
  machine.cut(true);
  assert.match((await call(...STAT)).error.message, /did not come back within/);
  pass(60_000);
  await until(() => seen.released.length === 1);
  assert.equal((await call(...STAT)).ok, true);
  pass(2_000);
  await answer.settle();
  assert.deepEqual(await booked(), { c1: 10_000, c2: 2_000 });
  assert.deepEqual([seen.created, seen.released], [["c1", "c2"], ["c1"]]);
  await answer.release();
  assert.deepEqual(seen.released, ["c1", "c2"]);
});

/** A paused machine whose attach answers each of `answers` in turn, the last one from then on; `run` it answers as it did. */
const pausedWith = (machine, answers) => {
  const asked = { attaches: 0 };
  machine.connect = err("refused", { standing: "paused" });
  machine.attach = () => {
    const answer = answers[Math.min(asked.attaches++, answers.length - 1)];
    if (answer.ok) machine.connect = machine.attach = undefined;
    return answer;
  };
  machine.cut(true);
  return asked;
};

test("a paused machine whose resume fails for the moment is asked again: back, nothing deleted, no second one", async (t) => {
  for (const failure of [err("vendor"), err("timeout"), err("refused", { standing: "starting" }), err("refused")]) {
    const { seen, answer, call, machine } = await claim(t);
    const asked = pausedWith(machine, [failure, failure, ok({})]);
    assert.equal((await call(...STAT)).ok, true, JSON.stringify(failure));
    assert.equal(asked.attaches, 3);
    assert.deepEqual([seen.created, seen.released], [["c1"], []]);
    await answer.release();
    t.mock.timers.reset();
  }
});

test("a paused machine that reads paused a while after its resume is waited for, not lost", async (t) => {
  const { seen, answer, call, machine } = await claim(t);
  machine.connect = err("refused", { standing: "paused" });
  machine.attach = () => ok({});
  machine.cut(true);
  setTimeout(() => (machine.connect = machine.attach = undefined), 80);
  assert.equal((await call(...STAT)).ok, true);
  assert.deepEqual([seen.created, seen.released], [["c1"], []]);
  await answer.release();
});

for (const [name, answer_, deleted] of [
  ["says another claim holds it", err("refused", { standing: "other" }), false],
  ["says its vendor no longer has it", err("not_found"), true],
  ["fails until its time is up", err("vendor"), true],
  ["is refused with no reason until its time is up", err("refused"), false],
]) {
  test(`a paused machine whose resume ${name}: ${deleted ? "lost, deleted once, and one new one" : "left alone, never deleted"}`, async (t) => {
    const { seen, answer, call, machine } = await claim(t);
    pausedWith(machine, [answer_]);
    assert.equal((await call(...STAT)).ok, false);
    assert.equal((await call(...STAT)).ok, true);
    assert.deepEqual([seen.created, seen.released], [["c1", "c2"], deleted ? ["c1"] : []]);
    await answer.release();
    assert.deepEqual(seen.released, deleted ? ["c1", "c2"] : ["c2"]);
  });
}

test("a machine that started again, or whose folder reads back otherwise never passes for the same one", async (t) => {
  for (const change of [
    (machine) => (machine.computer.upMs = 1_000),
    (machine) => (machine.attach = ok({ id: "c1", name: "c1", spec: { image: "prepared", network: "none", mount: { kind: "bind", path: "/elsewhere" } } })),
  ]) {
    await t.test(String(change), async (t) => {
      const { seen, answer, call, pass, machine } = await claim(t);
      assert.equal((await answer.computer.computer.readBack()).ok, true, "as the run's folder is read back at its attach");
      pass(5_000);
      change(machine);
      machine.cut(true);
      assert.match((await call(...STAT)).error.message, /the computer had started again, so its files are not the run's any more/);
      assert.equal((await call(...STAT)).ok, true);
      assert.deepEqual(seen.created, ["c1", "c2"]);
      await answer.release();
    });
  }
});

test("a quiet connection that is alive is booked up to now, asked with a call of its own, also while a long command runs", async (t) => {
  const { seen, answer, call, pass, machine, booked, tick } = await claim(t);
  let finish;
  machine.hold = (method) => (method === "exec.run" ? new Promise((resolve) => (finish = resolve)) : undefined);
  const long = call(...RUN);
  await until(() => finish);
  pass(300_000);
  await tick();
  await bookedAs(booked, { c1: 300_000 });
  assert.ok(seen.sent.some(([, method]) => method === "ping"));
  assert.equal(seen.connects, 1, "nothing read as dead");
  finish();
  assert.equal((await long).ok, true);
  await answer.release();
});

test("a connection that died unnoticed and is found minutes later: booked up to its last answer, whether it is found by the meter or at the end; one that comes back is booked whole, once", async (t) => {
  await t.test("found by the meter, never back", async (t) => {
    const { seen, answer, call, pass, machine, booked, tick } = await claim(t);
    pass(10_000);
    await call(...STAT);
    machine.cut();
    pass(290_000);
    await tick();
    await bookedAs(booked, { c1: 10_000 }, "what a runner that dies now has booked, and nothing books the rest later");
    await until(() => seen.released.length === 1);
    assert.match((await call(...STAT)).error.message, /lost before this call ran/, "the next call is told, before anything runs on a new one");
    assert.equal((await call(...STAT)).ok, true);
    await answer.release();
    assert.equal((await booked()).c1, 10_000);
  });
  await t.test("found by the meter, then back", async (t) => {
    const { answer, call, pass, machine, booked, charges, tick } = await claim(t);
    pass(10_000);
    await call(...STAT);
    machine.cut();
    pass(290_000);
    await tick();
    machine.up = true;
    assert.equal((await call(...STAT)).ok, true);
    pass(300_000);
    await tick();
    await bookedAs(booked, { c1: 600_000 });
    assert.equal((await charges()).length, 2);
    await answer.release();
  });
  await t.test("found at the end", async (t) => {
    const { seen, answer, call, pass, machine, booked } = await claim(t);
    pass(10_000);
    await call(...STAT);
    machine.cut();
    pass(200_000);
    await answer.settle();
    assert.deepEqual(await booked(), { c1: 10_000 }, "the amount is decided before the end is written");
    await answer.release();
    assert.deepEqual(seen.released, ["c1"]);
    assert.equal((await booked()).c1, 10_000);
  });
});

test("a connection that hangs is asked for a sign of life once at the run's end, not at each step of it: booked up to its last answer, and deleted", async (t) => {
  const { seen, answer, call, pass, machine, booked } = await claim(t);
  pass(10_000);
  await call(...STAT);
  machine.hold = () => new Promise(() => {});
  pass(20_000);
  await answer.settle();
  assert.deepEqual(await booked(), { c1: 10_000 });
  await answer.release();
  assert.equal(seen.sent.filter(([, method]) => method === "ping").length, 1);
  assert.deepEqual(seen.released, ["c1"]);
});

/** Bounds under which a call unanswered for 30 ms has its computer asked for a sign of life. */
const SILENT = { ...BOUNDS, quietMs: 30, pingMs: 20 };
/** A first connection that stands and answers nothing `but` these methods, until `free`; every later one answers. */
function hush(machine, ...but) {
  let free;
  const never = new Promise((resolve) => (free = resolve));
  machine.hold = (method, nth) => (nth === 1 && !but.includes(method) ? never : undefined);
  return free;
}
const sentAs = (seen, name) => seen.sent.filter(([, method, params]) => method === name || params.argv?.[0] === name).length;

for (const [kind, claimed] of [["a connection", claim], ["a connection to a computer with a mounted folder", mountedClaim]])
for (const [when, step, ...before] of [["while a command runs", "process.read", "process.start"], ["as a finished command's exit code is asked for", "process.wait", "process.start", "process.read"]])
test(`${kind} that stands and answers nothing ${when}: a second one takes its place, the command's output and end come over it once, and it is never run a second time`, { timeout: 20_000 }, async (t) => {
  const { seen, answer, as, client, root, pass, machine } = await claimed(t, { reconnect: SILENT });
  const free = hush(machine, ...before);
  const command = as("command", () => attachedWorkspace(localWorkspace(root), { id: "c", client, readBack: async () => ok({}) }).exec(["sh", "-c", "build secret-name"], { timeoutMs: 15_000 }));
  await until(() => sentAs(seen, step) > 0);
  pass(5_000);
  const ran = await command;
  assert.equal(Buffer.from(ran.stdout).toString(), "out", "its output once");
  assert.equal(ran.code, 0);
  // What the first one still answers now is nobody's.
  free();
  await pause(40);
  assert.equal(sentAs(seen, "process.start"), 1, "started once");
  assert.deepEqual([seen.connects, seen.closed, seen.created, seen.released], [2, 1, ["c1"], []], "the first one closed, the computer the same");
  assert.ok(seen.lines.some((line) => /computer_silent /.test(line) && line.includes("box=silent")), seen.lines.join("\n"));
  assert.ok(seen.lines.some((line) => /computer_silent_over /.test(line) && line.includes("then=reconnected")));
  assert.ok(!seen.lines.join().includes("secret-name"), "never the command's words");
  await answer.release();
});

test("two calls on a connection that answers nothing, one that looks and one that changes: the look is asked again on the second one, the change is not, and says that it may have run", { timeout: 20_000 }, async (t) => {
  const { seen, answer, call, pass, machine } = await claim(t, { reconnect: SILENT });
  hush(machine);
  const [look, change, start] = [call(...STAT), call(...RUN), call("process.start", { argv: ["begun"] })];
  await until(() => seen.sent.length >= 3);
  pass(5_000);
  assert.equal((await look).ok, true);
  for (const one of [await change, await start]) assert.match(one.error.message, /^No answer to this call came back .* may have run to its end, it may still be running, and it was not run again/);
  assert.deepEqual([sentAs(seen, "true"), sentAs(seen, "begun"), sentAs(seen, "files.stat")], [1, 1, 2]);
  assert.deepEqual([seen.connects, seen.created, seen.released], [2, ["c1"], []]);
  assert.equal((await call(...RUN)).ok, true, "the next call goes on");
  await answer.release();
});

test("a computer that answers on no second connection either is not given up for its silence: nothing is lost or deleted, and the call has its answer when it comes", { timeout: 20_000 }, async (t) => {
  const silent = [];
  const { seen, answer, call, pass, machine } = await claim(t, { reconnect: SILENT, deps: { onComputerSilent: (since) => silent.push(since) } });
  let free;
  const never = new Promise((resolve) => (free = resolve));
  machine.hold = () => never;
  const long = call(...RUN);
  await until(() => sentAs(seen, "true") === 1);
  pass(3_000);
  await until(() => seen.connects >= 2);
  assert.deepEqual(silent, [], "not said before a minute without a sign of life");
  pass(400_000);
  await until(() => seen.connects >= 3 && silent.length > 0);
  assert.deepEqual([seen.created, seen.released, seen.notes], [["c1"], [], []]);
  assert.equal(silent.length, 1, "said once, however often it is tried again");
  assert.ok(Date.now() - silent[0] >= 400_000, "since its last answer");
  machine.hold = undefined;
  free();
  const said = await long;
  assert.ok(said.ok || /may have run to its end/.test(said.error.message), said.error?.message);
  assert.equal(sentAs(seen, "true"), 1);
  assert.deepEqual([seen.created, seen.released], [["c1"], []]);
  await until(() => silent.length === 2);
  assert.equal(silent[1], undefined, "over once it answers");
  await answer.release();
});

test("a computer told as silent is told no more once the claim lets go of it", { timeout: 20_000 }, async (t) => {
  const silent = [];
  const { answer, call, pass, machine } = await claim(t, { reconnect: SILENT, deps: { onComputerSilent: (since) => silent.push(since) } });
  machine.hold = () => new Promise(() => {});
  void call(...RUN);
  pass(400_000);
  await until(() => silent.length > 0);
  await answer.release();
  assert.deepEqual(silent.slice(1), [undefined]);
});

test("a computer under heavy load that answers each ask too late is left alone: no second connection, and the command ends as it would", { timeout: 20_000 }, async (t) => {
  const { seen, answer, call, pass, machine } = await claim(t, { reconnect: { ...SILENT, quietMs: 80 } });
  let finish;
  machine.hold = (method) => (method === "ping" ? pause(45) : method === "exec.run" ? new Promise((resolve) => (finish = resolve)) : undefined);
  const long = call(...RUN);
  await until(() => finish);
  const time = setInterval(() => pass(3_000), 10);
  t.after(() => clearInterval(time));
  await until(() => sentAs(seen, "ping") >= 5);
  assert.equal(seen.connects, 1, seen.lines.join("\n") + JSON.stringify(seen.sent.map(([, m]) => m)));
  finish();
  assert.equal((await long).ok, true);
  clearInterval(time);
  await answer.release();
});

test("the time of a connection that answered nothing: whole and charged once where a second one brought the computer back, up to the last answer where none did", { timeout: 20_000 }, async (t) => {
  await t.test("back", async (t) => {
    const { answer, call, pass, machine, booked, charges, paid } = await claim(t, { reconnect: SILENT });
    pass(10_000);
    await call("files.list", { path: "/workspace" });
    hush(machine);
    const look = call(...STAT);
    pass(290_000);
    assert.equal((await look).ok, true);
    pass(5_000);
    await answer.settle();
    assert.deepEqual(await booked(), { c1: 305_000 });
    assert.equal((await charges()).length, 1);
    assert.ok(Math.abs(paid.spentUsd() - 0.61) < 1e-9, String(paid.spentUsd()));
    await answer.release();
  });
  await t.test("not back", async (t) => {
    const { seen, answer, call, pass, machine, booked } = await claim(t, { reconnect: SILENT });
    pass(10_000);
    await call(...STAT);
    machine.hold = () => new Promise(() => {});
    void call(...RUN);
    pass(290_000);
    await until(() => seen.connects >= 2);
    await answer.settle();
    assert.deepEqual(await booked(), { c1: 10_000 });
    await answer.release();
  });
});

test("a claim that is ending makes no second connection for a silent computer", { timeout: 20_000 }, async (t) => {
  const { seen, answer, call, pass, machine } = await claim(t, { reconnect: SILENT });
  machine.hold = () => new Promise(() => {});
  void call(...RUN);
  await until(() => sentAs(seen, "true") === 1);
  pass(5_000);
  await answer.release();
  await pause(150);
  assert.equal(seen.connects, 1);
});

test("a stop ends a waiting call at once, and time not yet charged counts against the run's limit", async (t) => {
  const stop = new AbortController();
  // A stretch is $0.60: room for one held ahead, and none for one more with 290 s waiting to be charged.
  const { seen, answer, call, pass, machine, tick, paid } = await claim(t, { signal: stop.signal, capUsd: 1, reconnect: { ...BOUNDS, withinMs: 5_000 } });
  pass(10_000);
  await call(...STAT);
  machine.cut();
  pass(290_000);
  await tick();
  assert.equal(seen.paused.length, 1, "the run pauses at its limit during the wait");
  assert.ok(paid.spentUsd() < 0.03);
  const own = new AbortController();
  const [one, two] = [call(...STAT, { signal: own.signal }), call(...STAT)];
  own.abort();
  assert.equal((await one).error.code, "aborted");
  stop.abort();
  assert.equal((await two).error.code, "aborted");
  const [from, connects] = [performance.now(), seen.connects];
  await answer.release();
  assert.ok(performance.now() - from < 1_000, "the claim's end does not wait for the computer");
  await pause(50);
  assert.ok(seen.connects <= connects + 1, "nothing connects to it again");
  assert.deepEqual(seen.released, ["c1"]);
});

/** The connection of `machine` ended over lines nobody asked for, as a computer package client says it. */
const flood = (machine) => { machine.unasked = true; machine.cut(true); };
const KEPT_SENDING = /^The computer was lost: it kept sending lines nobody asked for, so its connection was ended for good\. No new one starts in this run\.$/;

test("a connection ended over lines nobody asked for is made again once; the second time every call fails in words, the computer is deleted, no new one is made, and the run goes on", async (t) => {
  const { seen, answer, call, machine } = await claim(t);
  const connects = seen.connects;
  flood(machine);
  assert.equal((await call(...STAT)).ok, true, "the call was never sent, so it waits for the one new connection");
  assert.equal(seen.connects, connects + 1);
  flood(machine);
  for (let n = 0; n < 4; n++) assert.match((await call(...STAT)).error.message, KEPT_SENDING);
  await until(() => seen.released.length === 1);
  assert.deepEqual([seen.connects, seen.created], [connects + 1, ["c1"]]);
  assert.ok(seen.notes.some((words) => words.startsWith("Its computer was given up: it kept sending lines nobody asked for")), JSON.stringify(seen.notes));
  assert.deepEqual(seen.paused, [], "the run is not stopped");
  await pause(80);
  await answer.settle();
  await answer.release();
  assert.deepEqual([seen.created, seen.released], [["c1"], ["c1"]], "deleted once: the run's end asks for no second delete");
});

test("the first connection that ends so while an ordinary cut is waited out is the first time: the computer comes back, and only the next one is its loss", async (t) => {
  const { seen, answer, call, machine } = await claim(t);
  const connects = seen.connects;
  machine.connect = err("gone", { unasked: true });
  machine.cut();
  const waits = call(...STAT);
  await until(() => seen.connects > connects);
  machine.connect = undefined;
  machine.up = true;
  assert.equal((await waits).ok, true);
  assert.deepEqual([seen.created, seen.released], [["c1"], []]);
  flood(machine);
  assert.match((await call(...STAT)).error.message, /kept sending lines nobody asked for/);
  await until(() => seen.released.length === 1);
  assert.deepEqual(seen.created, ["c1"]);
  await answer.release();
});

for (const sent of [900, 0]) test(sent ? "a computer whose connections each hang up after 900 lines nobody asked for is given up at the third" : "a computer that only drops its line, three times, is connected to again each time", async (t) => {
  const { seen, answer, call, machine } = await claim(t);
  const connects = seen.connects;
  machine.sent = sent;
  for (let n = 1; n <= 2; n++) {
    machine.cut(true);
    assert.equal((await call(...STAT)).ok, true, `connection ${n}`);
  }
  machine.cut(true);
  const third = await call(...STAT);
  if (sent) {
    assert.match(third.error.message, KEPT_SENDING);
    await until(() => seen.released.length === 1);
    assert.deepEqual([seen.connects, seen.created], [connects + 2, ["c1"]]);
  } else {
    assert.equal(third.ok, true);
    assert.deepEqual([seen.connects, seen.created, seen.released], [connects + 3, ["c1"], []]);
  }
  await answer.release();
});

test("a connection left while it is still up counts what it brought: a computer that says at none whether it started again, 900 lines on each, is given up at the third", async (t) => {
  const { seen, answer, call, machine } = await claim(t);
  const connects = seen.connects;
  machine.cut(true);
  machine.sent = 900;
  machine.mumbles = true;
  assert.match((await call(...STAT)).error.message, /kept sending lines nobody asked for/);
  await until(() => seen.released.length === 1);
  assert.deepEqual([seen.connects, seen.created], [connects + 3, ["c1"]]);
  await answer.release();
});

test("connections that never come up add their lines to the others'", async (t) => {
  const { seen, answer, call, machine } = await claim(t);
  const connects = seen.connects;
  machine.connect = err("gone", { unaskedSent: { lines: 900, bytes: 0 } });
  machine.cut();
  assert.match((await call(...STAT)).error.message, /kept sending lines nobody asked for/);
  assert.deepEqual([seen.connects, seen.created], [connects + 3, ["c1"]]);
  await answer.release();
});

test("a computer whose connections are taken no more is lost at the first try, not at the end of the wait", async (t) => {
  const { seen, answer, call, machine } = await claim(t, { reconnect: { withinMs: 60_000, pausesMs: [5], sayMs: 200, pingMs: 200, deleteAgainMs: 60_000 } });
  const connects = seen.connects;
  machine.connect = err("gone", { goneReason: "not_connected", standing: "failed", unasked: true });
  machine.cut();
  assert.equal((await call(...STAT)).ok, false);
  await until(() => seen.released.length === 1);
  assert.deepEqual([seen.connects, seen.created], [connects + 1, ["c1"]]);
  await answer.release();
});

test("the one new connection that ends the same way before it is up is the second time: no third, and no new computer", async (t) => {
  const { seen, answer, call, machine } = await claim(t);
  const connects = seen.connects;
  machine.connect = err("gone", { unasked: true });
  flood(machine);
  assert.match((await call(...STAT)).error.message, /kept sending lines nobody asked for/);
  assert.match((await call(...STAT)).error.message, KEPT_SENDING);
  assert.deepEqual([seen.connects, seen.created], [connects + 1, ["c1"]]);
  await answer.release();
});

test("a loss past the most new ones ends the run, in words that say what happened", async (t) => {
  const { seen, answer, call, machines } = await claim(t);
  for (const id of ["c1", "c2"]) {
    machines.get(id).cut();
    assert.match((await call(...STAT)).error.message, /did not come back/);
    assert.equal((await call(...STAT)).ok, true);
  }
  machines.get("c3").cut();
  assert.match((await call(...STAT)).error.message, /^computer_unavailable: the run's sandbox was lost 3 times.*did not come back within/);
  assert.equal(seen.created.length, 3);
  await answer.release();
});

const CLICK = ["input.pointer", { actions: [{ type: "click", x: 1, y: 1 }] }];
const SHOT = ["screen.shot", {}];
/** A claim of one desktop, whose clicks and screenshots answer. */
async function desktop(t, more = {}) {
  const one = await claim(t, { kind: "desktop", ...more });
  Object.assign(one.machine.computer.overrides, { "input.pointer": () => ({ done: 1 }), "screen.shot": () => ({ png: "" }) });
  return one;
}
const clicks = (seen) => seen.sent.filter(([, method]) => method === "input.pointer").length;

test("a desktop's connection that dies: a click on its way is never sent again and may have happened, a screenshot waits and runs once, a click made meanwhile is not run, and the same desktop goes on", async (t) => {
  const { seen, answer, call, pass, machine, booked, charges } = await desktop(t);
  pass(10_000);
  machine.hold = () => new Promise(() => {});
  const cut = call(...CLICK);
  await until(() => clicks(seen) === 1);
  machine.cut();
  assert.match((await cut).error.message, /may have run in part, and it was not run again\..*It is not known whether it happened: look at the screen again first\.$/);
  machine.hold = undefined;
  const waiting = [call(...SHOT), call(...CLICK)];
  await pause(60);
  pass(20_000);
  machine.up = true;
  const [shot, click] = await Promise.all(waiting);
  assert.equal(shot.ok, true, JSON.stringify(shot));
  assert.match(click.error.message, /^the connection to the computer c1 was cut and is back\. This call did not run: look at the screen again, then go on\.$/);
  assert.equal(seen.sent.filter(([, method]) => method === "screen.shot").length, 1);
  assert.equal(clicks(seen), 1);
  assert.equal((await call(...CLICK)).ok, true);
  assert.deepEqual([seen.created, seen.released], [["c1"], []]);
  await answer.settle();
  assert.deepEqual(await booked(), { c1: 30_000 });
  assert.equal((await charges()).length, 1);
  await answer.release();
  assert.deepEqual(seen.released, ["c1"]);
});

test("a desktop that never comes back: said plainly, charged up to its last answer, deleted, and no new one, however many calls follow; the run goes on", async (t) => {
  const { seen, answer, call, pass, machine, booked } = await desktop(t);
  pass(10_000);
  assert.equal((await call(...SHOT)).ok, true);
  pass(5_000);
  machine.cut();
  for (let n = 0; n < 4; n++) assert.match((await call(...SHOT)).error.message, /lost before this call ran\. It did not run\. Why: its connection was cut and did not come back within .* Its windows and logins are gone with it, and no new one starts in this run\. Files written in it since the run's folder was last saved may be missing\.$/);
  await until(() => seen.released.length === 1);
  pass(60_000);
  await answer.settle();
  assert.deepEqual(await booked(), { c1: 10_000 });
  await assert.rejects(answer.release(), /the final sync failed/);
  assert.deepEqual([seen.created, [...new Set(seen.released)]], [["c1"], ["c1"]]);
});

test("a desktop's end while its connection is dead, with no loss found yet: charged up to its last answer", async (t) => {
  const { seen, answer, call, pass, machine, booked } = await desktop(t, { reconnect: { ...BOUNDS, withinMs: 3_000 } });
  pass(10_000);
  await call(...SHOT);
  pass(1_000);
  machine.cut();
  pass(7_000);
  await answer.settle();
  await assert.rejects(answer.release(), /the final sync failed/);
  assert.deepEqual(await booked(), { c1: 10_000 });
  assert.deepEqual([...new Set(seen.released)], ["c1"]);
});

test("a desktop its provider says stopped is given up at the first try and deleted at once, charged once up to its last answer", async (t) => {
  const { seen, answer, call, pass, machine, asked, booked } = await desktop(t);
  pass(10_000);
  assert.equal((await call(...SHOT)).ok, true);
  pass(5_000);
  machine.connect = err("gone", { standing: "stopped" });
  machine.cut();
  assert.equal((await call(...SHOT)).error.code, "gone");
  assert.equal(asked().length, 1);
  await until(() => seen.released.length === 1);
  await answer.settle();
  await assert.rejects(answer.release(), /the final sync failed/);
  assert.deepEqual([[...new Set(seen.released)], seen.hows[0], seen.created], [["c1"], "delete", ["c1"]]);
  assert.deepEqual(await booked(), { c1: 10_000 });
});

test("a desktop that is another's is lost to the run and never deleted, at once or at the run's end", async (t) => {
  const { seen, answer, call, machine } = await desktop(t);
  assert.equal((await call(...SHOT)).ok, true);
  machine.connect = err("refused", { standing: "other" });
  machine.cut();
  assert.equal((await call(...SHOT)).error.code, "gone");
  await pause(60);
  await answer.settle();
  await assert.rejects(answer.release(), /the final sync failed/);
  assert.deepEqual([seen.released, seen.created], [[], ["c1"]]);
});

test("a stop ends a desktop's wait at once", async (t) => {
  const stop = new AbortController();
  const { answer, call, machine } = await desktop(t, { signal: stop.signal, reconnect: { ...BOUNDS, withinMs: 3_000 } });
  machine.cut();
  const waiting = call(...SHOT);
  await pause(60);
  const from = performance.now();
  stop.abort();
  assert.equal((await waiting).error.code, "aborted");
  assert.ok(performance.now() - from < 1_000);
  await assert.rejects(answer.release(), /the final sync failed/);
});

test("a desktop's last copy at the run's end, its connection dead: it connects again within the copy's bound, and the file lands", async (t) => {
  const { seen, answer, machine, disk } = await desktop(t, { reconnect: { ...BOUNDS, withinMs: 3_000 } });
  writeFileSync(join(machine.root, "last.txt"), "made at the end");
  machine.cut();
  setTimeout(() => (machine.up = true), 60);
  assert.equal((await answer.finalSync.sync()).ok, true);
  assert.ok(disk.files.has(`${SYNCED}/last.txt`));
  assert.deepEqual([seen.created, seen.released], [["c1"], []]);
  await answer.release();
  assert.deepEqual(seen.released, ["c1"]);
});

/** The pings the claim's one computer was sent, and the fields its saves' lines end with. */
const pingsOf = (seen) => sentAs(seen, "ping");
const pingSaid = (seen) => seen.lines.map((line) => /step=computer\.sync .*\bping_ms=(\S+)/.exec(line)?.[1]).filter(Boolean);

// Given up once its own time is over while the save goes on, or as the save ends with the ping still out.
for (const [given, readMs] of [["after its own time", 8_400], ["as the save ends", 4_000]]) test(`a save whose ping is never answered, given up ${given}, ends well: the computer is neither silent nor lost for it, nothing is connected again and nothing new is made`, { timeout: 40_000 }, async (t) => {
  const { seen, answer, call, machine, disk } = await claim(t, { synced: true });
  writeFileSync(join(machine.root, "slow.txt"), "read slowly");
  machine.hold = (method) => (method === "ping" ? new Promise(() => {}) : method === "files.read" ? pause(readMs) : undefined);
  const connects = seen.connects;
  assert.equal((await answer.finalSync.sync()).ok, true);
  assert.ok(disk.files.has(`${SYNCED}/slow.txt`));
  assert.deepEqual([pingsOf(seen), pingSaid(seen)], [1, ["none"]], "one ping, given up");
  machine.hold = undefined;
  assert.equal((await call(...STAT)).ok, true);
  assert.deepEqual([seen.connects, seen.created, seen.released, seen.notes], [connects, ["c1"], [], []]);
  assert.ok(!seen.lines.some((line) => /computer_(?:quiet|silent|reconnect|lost)/.test(line)), seen.lines.join("\n"));
  await answer.release();
});

test("a loss that a save's ping finds is still told to the tool call that finds it next, and only then is a new computer made", { timeout: 40_000 }, async (t) => {
  const { seen, answer, call, as, machine, disk } = await claim(t, { synced: true });
  assert.equal((await call(...STAT)).ok, true);
  writeFileSync(join(machine.root, "a.txt"), "a file");
  const store = gate();
  disk.hold = store.shut;
  const save = as("saves", () => answer.finalSync.sync());
  await pause(1_000);
  machine.cut();
  await pause(3_400);
  assert.deepEqual(seen.created, ["c1"], "the ping makes no new one");
  disk.hold = undefined;
  store.open();
  await save;
  const next = await call(...STAT);
  assert.equal(next.ok, false);
  assert.match(next.error.message, /lost before this call ran/);
  assert.equal((await call(...STAT)).ok, true);
  assert.deepEqual(seen.created, ["c1", "c2"]);
  await answer.release();
});

test("a desktop that is gone at the run's end: its last copy fails, so the run says files may be missing, and it is deleted", async (t) => {
  const { seen, answer, machine } = await desktop(t);
  writeFileSync(join(machine.root, "last.txt"), "made at the end");
  machine.cut();
  assert.equal((await answer.finalSync.sync()).ok, false);
  await answer.release();
  assert.deepEqual([seen.created, [...new Set(seen.released)]], [["c1"], ["c1"]]);
});

const TAP = ["input.touch", { actions: [{ type: "tap", x: 1, y: 1 }] }];
/** A claim of one phone, whose taps and screenshots answer. */
async function phone(t, more = {}) {
  const one = await claim(t, { kind: "phone", ...more });
  Object.assign(one.machine.computer.overrides, { "input.touch": () => ({ done: 1 }), "screen.shot": () => ({ png: "" }) });
  one.seen.sent.length = 0;
  /** How long each phone's interval says it lived: a phone's price needs no size, so this is what it is billed by. */
  const lived = async () => Object.fromEntries((await one.store.computerIntervals.forRun("run-1")).map((row) => [row.providerId, row.endedAt === null ? null : row.endedAt - row.startedAt]));
  return { ...one, lived };
}
/** The looks a start had at its new phone's screen. */
const looks = (seen) => seen.sent.filter(([, method, params]) => method === "screen.shot" && params.region !== undefined).length;
const LOOK = { withinMs: 200, pauseMs: 5 };
/** A phone's start whose looks answer `shots` in turn (past them, a picture): "cut" ends the connection, "none" is an
 *  error, "empty" a picture of no bytes, "silent" never answers. */
async function started(t, shots, { releases = [], gone, signal, making, connecting } = {}) {
  let given;
  const take = (one) => {
    given = one;
    one.machine.connect = connecting?.(one.machine.id);
    one.machine.hold = (method) => {
      if (method !== "screen.shot") return undefined;
      const shot = shots.shift();
      one.pass(2_000);
      if (shot === "cut") one.machine.cut(true);
      if (shot === "silent" || shot === "cut") return new Promise(() => {});
      one.machine.computer.overrides["screen.shot"] = shot === "none" || shot === "denied" ? { result: { ok: false, error: { code: shot === "none" ? "vendor" : "denied", message: "SECRET no mapper" } } } : () => ({ size: shot === "empty" ? 0 : 1, data: "", eof: true });
      return undefined;
    };
    Object.defineProperty(one.machine, "releasing", { get: () => (releases.shift() === "fails" ? err("vendor") : ok()) });
  };
  const outcome = await claim(t, { kind: "phone", before: take, ...(gone ? { gone } : {}), ...(making ? { making } : {}), ...(signal ? { signal } : {}), deps: { screenLook: LOOK } }).then((one) => ({ one }), (error) => ({ error }));
  const rows = await given.store.computerIntervals.forRun("run-1");
  return { ...outcome, ...given, rows, line: given.seen.lines.find((words) => words.includes("phone_no_picture")) };
}

for (const shots of [["cut", "cut"], ["none", "none"], ["empty", "empty"], ["silent", "cut"]]) {
  test(`a new phone that shows no screen twice (${shots.join(", ")}) is deleted, was never connected to as its interval says, and its start ends in words with no other phone made`, async (t) => {
    const { error, seen, rows, line } = await started(t, shots);
    assert.equal(error?.message, "computer_unavailable: Phone harness could not start a phone computer: the phone could not show its screen, so the run did not use it. Start again for another one");
    assert.deepEqual([seen.created, seen.released, seen.connects, looks(seen)], [["c1"], ["c1"], 2, 2]);
    assert.deepEqual(rows.map((row) => [row.providerId, row.connectedAt ?? null, row.endedAt !== null]), [["c1", null, true]]);
    assert.match(line, /phone_no_picture .*run=run-1 .*seconds=4 .*ended=true/);
    assert.ok(!seen.lines.concat(seen.notes).join().includes("SECRET"));
  });
}

test("a new phone that shows no screen is given back and one other is made once its vendor says it is gone; the second is an ordinary phone, and only it was ever connected to", async (t) => {
  const says = [ok(false), err("vendor"), ok(true)];
  const { one, seen, rows, line } = await started(t, ["cut", "none"], { gone: () => says.shift() });
  assert.deepEqual([seen.created, seen.released, seen.asked, looks(seen)], [["c1", "c2"], ["c1"], 3, 3]);
  assert.deepEqual(rows.map((row) => [row.providerId, row.connectedAt != null, row.endedAt !== null]), [["c1", false, true], ["c2", true, false]]);
  assert.match(line, /phone_no_picture .*ended=true/);
  await one.answer.release();
  assert.deepEqual(seen.released, ["c1", "c2"]);
});

test("a second phone that shows no screen either is given back too, and no third is made", async (t) => {
  const { error, seen, rows } = await started(t, ["none", "none", "none", "none"], { gone: () => ok(true) });
  assert.match(error?.message, /the phone could not show its screen, so the run did not use it\. Start again for another one$/);
  assert.deepEqual([seen.created, seen.released, looks(seen)], [["c1", "c2"], ["c1", "c2"], 4]);
  assert.deepEqual(rows.map((row) => [row.connectedAt ?? null, row.endedAt !== null]), [[null, true], [null, true]]);
});

// What the ordinary start tries again (launchUnreached), never does so past the one phone made for a black one.
const LATE = () => err("not_ready");
for (const [how, options] of [["is not made in time", { making: (id) => (id === "c2" ? LATE() : undefined) }], ["can't be connected to in time", { connecting: (id) => (id === "c2" ? LATE() : undefined) }]]) {
  test(`a second phone that ${how} is the start's failure: no third is asked for`, async (t) => {
    const { error, seen } = await started(t, ["none", "none", "none", "none"], { gone: () => ok(true), ...options });
    assert.ok(error);
    assert.deepEqual(seen.created, ["c1", "c2"]);
  });
}

test("a phone with no picture that is itself the second made, after one that could not be connected to, is the last", async (t) => {
  const { error, seen } = await started(t, ["none", "none", "none", "none"], { gone: () => ok(true), connecting: (id) => (id === "c1" ? LATE() : undefined) });
  assert.match(error?.message, /could not show its screen/);
  assert.deepEqual([seen.created, seen.asked], [["c1", "c2"], undefined]);
});

for (const [how, says] of [["still says it is there", () => ok(false)], ["never answers right", () => err("vendor")], ["throws", () => { throw new Error("SECRET"); }]]) {
  test(`no second phone beside a first one whose vendor ${how}, asked a few times and no more`, async (t) => {
    const { error, seen } = await started(t, ["none", "none"], { gone: says });
    assert.match(error?.message, /could not show its screen/);
    assert.deepEqual([seen.created, seen.asked], [["c1"], 6]);
    assert.ok(!seen.lines.concat(seen.notes).join().includes("SECRET"));
  });
}

test("no second phone where the first one's delete never answered ok: its vendor is not even asked", async (t) => {
  const { error, seen } = await started(t, ["none", "none"], { gone: () => ok(true), releases: ["fails", "fails", "fails", "fails", "fails", "fails"] });
  assert.match(error?.message, /did not use it, and its provider has not ended it yet$/);
  assert.deepEqual([seen.created, seen.asked], [["c1"], undefined]);
});

test("a stop while the first phone is given back ends the start: no second is made", async (t) => {
  const stopped = new AbortController();
  const { error, seen } = await started(t, ["none", "none"], { gone: () => (stopped.abort(), ok(true)), signal: stopped.signal });
  assert.ok(error);
  assert.deepEqual([seen.created, seen.asked], [["c1"], 1]);
});

test("a new phone that shows its screen at the second look is an ordinary phone, on the connection that look was made on, and is not looked at again when its connection comes back", async (t) => {
  const { one, seen, rows, line, machine } = await started(t, ["cut"]);
  assert.deepEqual([seen.created, seen.released, seen.connects, looks(seen), line], [["c1"], [], 2, 2, undefined]);
  assert.ok(rows[0].connectedAt > rows[0].startedAt);
  machine.cut(true);
  assert.equal((await one.call("screen.shot", {})).ok, true);
  assert.deepEqual([seen.connects, looks(seen)], [3, 2]);
  await one.answer.release();
});

test("a new phone whose screen refuses a picture, for a window that forbids one, is an ordinary phone: what is on it never decides", async (t) => {
  const { one, seen, rows, line } = await started(t, ["denied"]);
  assert.deepEqual([seen.created, seen.released, seen.connects, looks(seen), line], [["c1"], [], 1, 1, undefined]);
  assert.ok(rows[0].connectedAt > rows[0].startedAt);
  await one.answer.release();
});

test("a phone with no picture whose delete fails is asked to end again, up to twice more", async (t) => {
  const twice = await started(t, ["none", "none"], { releases: ["fails", "fails"] });
  assert.deepEqual([twice.seen.released, twice.rows[0].endedAt !== null], [["c1", "c1", "c1"], true]);
  assert.match(twice.line, /ended=true/);
});

test("one whose delete never answers ok is said so on the log, its interval left open for the janitor", async (t) => {
  const never = await started(t, ["none", "none"], { releases: ["fails", "fails", "fails", "fails", "fails", "fails"] });
  assert.deepEqual([never.seen.released.length, never.rows[0].endedAt], [3, null]);
  assert.match(never.line, /ended=false/);
});

const taps = (seen) => seen.sent.filter(([, method]) => method === "input.touch").length;

test("a phone's connection that dies: a tap on its way is never sent again and may have happened, a screenshot waits and runs once, a tap made meanwhile is not run, and the same phone goes on, charged once", async (t) => {
  const { seen, answer, call, pass, machine, lived } = await phone(t);
  pass(10_000);
  machine.hold = () => new Promise(() => {});
  const cut = call(...TAP);
  await until(() => taps(seen) === 1);
  machine.cut();
  const cutTap = (await cut).error.message;
  assert.match(cutTap, /^The connection to the computer was cut while this call ran\. The call may have run in part, and it was not run again\..*It is not known whether it happened: look at the screen again first\.$/);
  assert.doesNotMatch(cutTap, /try again/i, "a tap that may have landed is never told to be tried again");
  machine.hold = undefined;
  const waiting = [call(...SHOT), call(...TAP)];
  await pause(60);
  pass(20_000);
  machine.up = true;
  const [shot, tap] = await Promise.all(waiting);
  assert.equal(shot.ok, true, JSON.stringify(shot));
  assert.match(tap.error.message, /was cut and is back\. This call did not run: look at the screen again, then go on\.$/);
  assert.equal(taps(seen), 1);
  assert.equal((await call(...TAP)).ok, true);
  assert.deepEqual([seen.created, seen.released], [["c1"], []]);
  await answer.settle();
  await answer.release();
  assert.deepEqual(seen.released, ["c1"]);
  assert.deepEqual(await lived(), { c1: 30_000 });
});

test("each try's line says which end of a phone's connection broke, the first try after it is back as well", async (t) => {
  const { seen, answer, call, machine, asked } = await phone(t);
  for (const which of ["connection", "program"]) {
    machine.endedBy = which;
    machine.cut(true);
    assert.equal((await call(...SHOT)).ok, true, "a screenshot waits for it");
  }
  assert.deepEqual(asked().map((line) => / (found=.*) ms=/.exec(line)[1]), ["found=back ended=connection", "found=back ended=program"]);
  assert.deepEqual(seen.created, ["c1"]);
  await answer.release();
});

/** A phone cut while it worked, whose way in turns every connect away as its provider says (`refusal`). */
const turnedAway = (machine, refusal = "connection") => {
  machine.connect = err("vendor", { refusal });
  machine.cut();
};
const renewals = (seen) => seen.lines.filter((line) => line.includes("computer_line_renewed"));

test("a phone that turns three connects in a row away gets a new way in, once: the same phone goes on, the tap that was cut is not run again, its time is whole, and the log names the refusal alone", async (t) => {
  const { seen, answer, call, pass, machine, asked, lived } = await phone(t);
  pass(10_000);
  machine.hold = () => new Promise(() => {});
  const cut = call(...TAP);
  await until(() => taps(seen) === 1);
  let before;
  machine.renew = () => ((before = seen.connects), (machine.connect = undefined), (machine.up = true), ok());
  const from = seen.connects;
  turnedAway(machine);
  machine.hold = undefined;
  assert.match((await cut).error.message, /may have run in part, and it was not run again/);
  pass(20_000);
  assert.equal((await call(...SHOT)).ok, true);
  assert.deepEqual([seen.renewed, before - from, taps(seen)], [["c1"], 3, 1]);
  assert.deepEqual([seen.created, seen.released], [["c1"], []], "no second phone");
  assert.deepEqual(asked().map((line) => / (found=.*) ms=/.exec(line)[1]), [...Array(3).fill("found=again code=vendor refusal=connection"), "found=back"]);
  assert.deepEqual(renewals(seen).map((line) => line.replace(/ms=\d+/, "ms=0").replace(/^.*event=/, "event=").trim()), ["event=computer_line_renewed run=run-1 provider=phone-harness computer=c1 line=on ms=0"]);
  await answer.settle();
  await answer.release();
  assert.deepEqual(await lived(), { c1: 30_000 });
  assert.deepEqual(seen.released, ["c1"]);
});

test("a new way in that turns connects away as well: not asked for twice, the wait no longer than without it, the phone let go once and its time ended at its last answer", async (t) => {
  const { seen, answer, call, pass, machine, lived } = await phone(t);
  pass(10_000);
  assert.equal((await call(...SHOT)).ok, true);
  pass(5_000);
  machine.renew = () => ok();
  const at = performance.now();
  turnedAway(machine);
  assert.match((await call(...SHOT)).error.message, /its connection was cut and did not come back within .* no new one starts in this run\./);
  assert.ok(performance.now() - at < BOUNDS.withinMs * 2);
  assert.deepEqual(seen.renewed, ["c1"]);
  await until(() => seen.released.length === 1);
  pass(60_000);
  await answer.settle();
  await answer.release();
  assert.deepEqual([await lived(), seen.created, [...new Set(seen.released)]], [{ c1: 10_000 }, ["c1"], ["c1"]]);
});

test("a phone whose old way in is off and that got no new one is lost at once: let go, its time ended at its last answer, no connect after it", async (t) => {
  const { seen, answer, call, pass, machine, lived } = await phone(t, { reconnect: { ...BOUNDS, withinMs: 60_000 } });
  pass(10_000);
  assert.equal((await call(...SHOT)).ok, true);
  pass(5_000);
  let connects;
  machine.renew = () => ((connects = seen.connects), err("vendor", { standing: "failed" }));
  turnedAway(machine);
  assert.match((await call(...SHOT)).error.message, /no new one starts in this run\./);
  await until(() => seen.released.length === 1);
  assert.deepEqual([seen.renewed, seen.connects - connects], [["c1"], 0]);
  assert.match(renewals(seen).join(), /line=none /);
  pass(60_000);
  await answer.settle();
  await answer.release();
  assert.deepEqual([await lived(), [...new Set(seen.released)]], [{ c1: 10_000 }, ["c1"]]);
});

test("a new way in whose asking failed, by an answer or a throw, changes nothing: not asked for again, and the phone still comes back by itself", async (t) => {
  for (const failing of [() => err("vendor"), () => { throw new Error("SECRET"); }]) {
    await t.test(String(failing), async (t) => {
      const { seen, answer, call, machine } = await phone(t);
      machine.renew = failing;
      turnedAway(machine);
      const waiting = call(...SHOT);
      await until(() => seen.renewed.length === 1);
      const from = seen.connects;
      await until(() => seen.connects >= from + 4);
      Object.assign(machine, { connect: undefined, up: true });
      assert.equal((await waiting).ok, true);
      assert.deepEqual([seen.renewed, seen.released], [["c1"], []]);
      assert.match(renewals(seen).join(), /line=failed /);
      assert.ok(!seen.lines.join().includes("SECRET"));
      await answer.release();
      t.mock.timers.reset();
    });
  }
});

test("no new way in for a phone that turns away otherwise, or not three times in a row", async (t) => {
  for (const turns of [["device"], ["locked"], [undefined], ["connection", "connection", "device"]]) {
    await t.test(turns.join(), async (t) => {
      const { seen, answer, call, machine } = await phone(t);
      let n = 0;
      Object.defineProperty(machine, "connect", { get: () => err("vendor", { refusal: turns[n++ % turns.length] }) });
      machine.cut();
      assert.equal((await call(...SHOT)).ok, false);
      assert.ok(n > 5, String(n));
      assert.deepEqual(seen.renewed, []);
      await answer.release();
    });
  }
});

test("a phone let go while its new way in is asked for: the asking is told to end, and no connect follows it", async (t) => {
  const { seen, answer, machine, call } = await phone(t, { reconnect: { ...BOUNDS, withinMs: 60_000 } });
  let told;
  let done;
  machine.renew = (signal) => ((told = signal), new Promise((resolve) => (done = () => resolve(ok()))));
  turnedAway(machine);
  const waiting = call(...SHOT);
  await until(() => seen.renewed.length === 1);
  const from = seen.connects;
  await answer.release();
  assert.equal(told.aborted, true);
  done();
  await pause(60);
  assert.equal((await waiting).ok, false);
  assert.deepEqual([seen.connects, seen.renewed, seen.released], [from, ["c1"], ["c1"]]);
});

test("the phone provider itself, over its vendor's fake: an ended phone is lost at the first try, one closing or failed too, one still starting is tried again", async () => {
  const fake = fakePhoneHarness();
  const provider = await createPhones({ apiKey: PHONE_KEY, fetch: fake.fetch, adb: fake.adb, ledger: memoryLedger(), now: fake.clock.now, sleep: fake.clock.sleep, phoned: PHONED_JAR });
  const { value: ref } = await provider.create({ image: "android", lifetimeMs: 600_000, network: "open" }, { requestId: "one" });
  const line = lineOf(provider, ref, (await provider.connect(ref)).value, fake.clock.now);
  const session = fake.sessions.get(ref.id);
  const tried = async () => (({ is, error }) => [is, error.goneReason ?? error.standing])(await line.reconnect(AbortSignal.timeout(20_000)));
  for (const [state, said] of [["provisioning", ["again", "starting"]], ["error", ["lost", "failed"]], ["closing", ["lost", "stopped"]]]) {
    Object.assign(session, { state, gets: -99, closingReads: 99 });
    assert.deepEqual(await tried(), said, state);
  }
  fake.sessions.delete(ref.id);
  assert.deepEqual(await tried(), ["lost", "provider_deleted"]);
  await line.close();
});

test("a ping of the phone provider's own is no sign of use: a command's phone was last heard before it, and once it answers no ping it is connected to again as the same phone", async () => {
  const fake = fakePhoneHarness();
  const provider = await createPhones({ apiKey: PHONE_KEY, fetch: fake.fetch, adb: fake.adb, ledger: memoryLedger(), now: fake.clock.now, sleep: fake.clock.sleep, phoned: PHONED_JAR, silence: { afterMs: 30, pingMs: 60 } });
  const { value: ref } = await provider.create({ image: "android", lifetimeMs: 600_000, network: "open" }, { requestId: "one" });
  const line = lineOf(provider, ref, (await provider.connect(ref)).value, () => performance.now());
  const pings = () => fake.phone.calls.filter((call) => call.method === "ping").length;
  assert.equal((await line.client.call("apps.list", {})).ok, true);
  const heard = line.answeredAt();
  const running = line.client.call("exec.run", { argv: ["sleep"], timeoutMs: 60_000 });
  await until(() => pings() >= 2);
  assert.equal(line.answeredAt(), heard, "answered pings move nothing it is billed by");
  fake.phone.silent.add(0);
  const cut = await running;
  assert.deepEqual([cut.error.code, cut.error.goneReason], ["gone", undefined], "it was sent, so it may have run");
  assert.equal(line.answeredAt(), heard);
  const again = await provider.connect(ref);
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(fake.phone.calls.filter((call) => call.method === "exec.run").length, 1, "and it is not sent again");
  assert.equal(fake.sessions.size, 1);
  await again.value.close();
  await line.close();
});

test("a phone that never comes back: said plainly, let go, its time ends at its last answer, and no new one starts, however many calls follow", async (t) => {
  const { seen, answer, call, pass, machine, lived } = await phone(t);
  pass(10_000);
  assert.equal((await call(...SHOT)).ok, true);
  pass(5_000);
  machine.cut();
  for (let n = 0; n < 4; n++) assert.match((await call(...SHOT)).error.message, /its connection was cut and did not come back within .* no new one starts in this run\./);
  await until(() => seen.released.length === 1);
  pass(60_000);
  await answer.settle();
  await answer.release();
  assert.deepEqual(await lived(), { c1: 10_000 });
  assert.deepEqual([seen.created, [...new Set(seen.released)]], [["c1"], ["c1"]]);
});

test("while a phone is waited for, the owner's calls answer timeout and never gone, the one that was cut included; gone is said only once it is lost", async (t) => {
  const { answer, machine } = await phone(t, { reconnect: { ...BOUNDS, sayMs: 40, withinMs: 1_500 } });
  const loop = loopComputerOf(answer.computer, answer.held);
  const ask = async (method = "ping", params = {}) => (await runChannelCall(loop, { method, params }, AbortSignal.timeout(20_000))).answer;
  assert.equal((await ask()).ok, true);
  machine.hold = () => new Promise(() => {});
  const running = ask("exec.run", { argv: ["true"] });
  await pause(20);
  machine.cut();
  assert.equal((await running).error.code, "timeout");
  machine.hold = undefined;
  const during = await ask();
  assert.deepEqual([during.error.code, /was cut, and it is not back yet$/.test(during.error.message)], ["timeout", true], JSON.stringify(during));
  let last = during;
  for (let n = 0; n < 400 && last.error.code === "timeout"; n++) {
    await pause(10);
    last = await ask();
  }
  assert.equal(last.error.code, "gone", JSON.stringify(last));
  await answer.release();
});

test("the same from the run's own process, the phone its runner's over their channel: a call cut on the way answers timeout, and gone only once the phone is lost", async (t) => {
  const { answer, machine } = await phone(t, { reconnect: { ...BOUNDS, sayMs: 40, withinMs: 1_500 } });
  const [runnerEnd, childEnd] = duplexPair();
  const runner = new Channel(runnerEnd);
  const child = new Channel(childEnd);
  t.after(() => { child.close(); runner.close(); });
  runner.expose("held", () => ({ computer: answer.computer }));
  const there = await computerHere(await child.remote("held").computer());
  const loop = loopComputerOf(there.computer, undefined);
  const ask = async () => (await runChannelCall(loop, { method: "ping", params: {} }, AbortSignal.timeout(20_000))).answer;
  assert.equal((await ask()).ok, true);
  machine.cut();
  let last = await ask();
  assert.equal(last.error.code, "timeout", JSON.stringify(last));
  for (let n = 0; n < 400 && last.error.code === "timeout"; n++) {
    await pause(10);
    last = await ask();
  }
  assert.equal(last.error.code, "gone", JSON.stringify(last));
  await answer.release();
});

test("a phone whose check for a restart never answers is asked again to the end of the wait, then let go once, its time ended once at its last answer", async (t) => {
  const { seen, answer, call, pass, machine, asked, lived } = await phone(t);
  pass(10_000);
  assert.equal((await call(...SHOT)).ok, true);
  pass(5_000);
  machine.computer.overrides["exec.run"] = () => ({ exitCode: 1, stdout: "", stderr: "", timedOut: false, truncated: false });
  machine.cut(true);
  for (let n = 0; n < 3; n++) assert.match((await call(...SHOT)).error.message, /its connection was cut and did not come back within .* no new one starts in this run\./);
  assert.ok(asked().length > 1, `asked ${asked().length} times`);
  await until(() => seen.released.length === 1);
  pass(60_000);
  await answer.settle();
  await answer.release();
  assert.deepEqual(await lived(), { c1: 10_000 });
  assert.deepEqual([seen.created, [...new Set(seen.released)]], [["c1"], ["c1"]]);
});

test("a phone whose check for a restart does not answer at first, then does: the same phone, its time whole and in one piece", async (t) => {
  const { seen, answer, call, pass, machine, lived } = await phone(t);
  pass(10_000);
  assert.equal((await call(...SHOT)).ok, true);
  let silent = 3;
  const { call: real } = machine.computer.client;
  machine.computer.client.call = async (method, params, options) =>
    method === "exec.run" && params.argv[2]?.includes("/proc/1/stat") && silent-- > 0 ? ok({ exitCode: 127, stdout: "", stderr: "", timedOut: false, truncated: false }) : real.call(machine.computer.client, method, params, options);
  machine.cut(true);
  assert.equal((await call(...SHOT)).ok, true);
  assert.ok(silent < 0, "asked until it answered");
  assert.deepEqual(seen.released, []);
  pass(5_000);
  assert.equal((await call(...SHOT)).ok, true);
  await answer.release();
  assert.deepEqual(await lived(), { c1: 15_000 });
  assert.deepEqual([seen.created, seen.released], [["c1"], ["c1"]]);
});

for (const [name, lost] of [["fails every time", () => Promise.reject(new Error("the channel is closed"))], ["never comes", () => new Promise(() => {})]])
  test(`whether a phone is lost, asked from the run's own process, ${name}: the owner's call answers timeout, never gone, and the runner still lets the phone go once, its time ended once`, async (t) => {
    const { seen, answer, call, pass, machine, lived } = await phone(t);
    pass(10_000);
    assert.equal((await call(...SHOT)).ok, true);
    pass(5_000);
    const loop = { ...loopComputerOf(answer.computer, answer.held), lost };
    const ask = async () => (await runChannelCall(loop, { method: "ping", params: {} }, AbortSignal.timeout(100))).answer;
    machine.cut();
    for (let n = 0; n < 8; n++) assert.equal((await ask()).error.code, "timeout");
    await until(() => seen.released.length === 1);
    assert.equal((await ask()).error.code, "timeout");
    pass(60_000);
    await answer.settle();
    await answer.release();
    assert.deepEqual(await lived(), { c1: 10_000 });
    assert.deepEqual([seen.created, [...new Set(seen.released)]], [["c1"], ["c1"]]);
  });

for (const [what, make, shell, ask] of [["a phone", (t) => phone(t), "/system/bin/sh", SHOT], ["a sandbox", (t) => claim(t), "/bin/sh", STAT]])
  test(`whether ${what} started again is asked with its own system's shell, ${shell}`, async (t) => {
    const { seen, answer, call, machine, asked } = await make(t);
    assert.equal((await call(...ask)).ok, true);
    machine.cut(true);
    for (let n = 0; n < 50 && asked().length === 0; n++) await call(...ask);
    const shells = seen.sent.filter(([, method, params]) => method === "exec.run" && params.argv[2]?.includes("/proc/1/stat")).map(([, , params]) => params.argv[0]);
    assert.deepEqual([...new Set(shells)], [shell]);
    await answer.release();
  });

test("a phone whose connection is back at once: the owner's call that was cut answers timeout, not gone, and the next one runs", async (t) => {
  const { answer, machine, seen } = await phone(t);
  const loop = loopComputerOf(answer.computer, answer.held);
  const ask = async (method, params) => (await runChannelCall(loop, { method, params }, AbortSignal.timeout(20_000))).answer;
  machine.hold = () => new Promise(() => {});
  const running = ask("exec.run", { argv: ["true"] });
  await pause(20);
  machine.cut(true);
  machine.hold = undefined;
  assert.equal((await running).error.code, "timeout");
  assert.equal((await ask("ping", {})).ok, true);
  assert.deepEqual(seen.created, ["c1"]);
  await answer.release();
});

test("a runner lost while it waits for a phone: the next claim deletes that phone, whose time ends once, and the old wait's end moves nothing", async (t) => {
  const one = await phone(t, { listed: true, reconnect: { ...BOUNDS, withinMs: 1_500 } });
  const { seen, call, pass, machine, machines, store, epoch, claimAt, lived } = one;
  pass(10_000);
  assert.equal((await call(...SHOT)).ok, true);
  machine.cut();
  const old = call(...SHOT);
  await until(() => seen.connects > 2);
  // Its lease ran out: another runner claims the run.
  pass(4_000_000);
  const taken = await store.claim("run-1", "runner-2", { leaseMs: 3_600_000 });
  assert.equal(taken.epoch, epoch + 1);
  const next = await claimAt(taken.epoch, { holder: { runner: "runner-2", incarnation: "two" } });
  assert.deepEqual([seen.created, seen.released], [["c1", "c2"], ["c1"]]);
  const { c1 } = await lived();
  pass(30_000);
  assert.equal((await old).ok, false);
  await pause(100);
  assert.equal((await lived()).c1, c1, "ended once");
  assert.equal(machines.size, 2, "the old claim starts none");
  await next.release();
  assert.deepEqual([...new Set(seen.released)], ["c1", "c2"]);
  assert.deepEqual(await lived(), { c1, c2: 30_000 });
});

test("a phone left while it is waited for and taken back by the runner's next claim: the same phone, one interval, ended once at its delete", async (t) => {
  const one = await phone(t, { reconnect: { ...BOUNDS, withinMs: 60_000 } });
  const { seen, answer, call, pass, machine, epoch, claimAt, lived } = one;
  pass(10_000);
  assert.equal((await call(...SHOT)).ok, true);
  machine.cut();
  const waiting = call(...SHOT);
  await until(() => seen.connects > 2);
  assert.equal(await answer.leave(), true);
  assert.equal((await waiting).ok, false);
  machine.up = true;
  pass(5_000);
  const next = await claimAt(epoch + 1);
  assert.deepEqual([seen.created, seen.released], [["c1"], []]);
  pass(5_000);
  await next.release();
  assert.deepEqual([seen.released, await lived()], [["c1"], { c1: 20_000 }]);
});

test("a phone its vendor has ended is not connected to again: lost at once, and no new one", async (t) => {
  const { seen, answer, call, machine, pass, lived } = await phone(t);
  pass(10_000);
  assert.equal((await call(...SHOT)).ok, true);
  machine.connect = err("gone", { goneReason: "provider_deleted" });
  machine.cut();
  assert.equal((await call(...SHOT)).error.code, "gone");
  const tries = seen.connects;
  assert.equal((await call(...SHOT)).error.code, "gone");
  assert.deepEqual([seen.connects, seen.created], [tries, ["c1"]]);
  pass(60_000);
  await answer.settle();
  await answer.release();
  assert.deepEqual(await lived(), { c1: 10_000 });
});

for (const standing of ["failed", "stopped"]) {
  test(`a phone its vendor says ${standing} is given up at the first try and still ended at the vendor, its time up to its last answer`, async (t) => {
    const { seen, answer, call, pass, machine, asked, lived } = await phone(t);
    pass(10_000);
    assert.equal((await call(...SHOT)).ok, true);
    pass(5_000);
    machine.connect = err("gone", { standing });
    machine.cut();
    assert.equal((await call(...SHOT)).error.code, "gone");
    assert.equal(asked().length, 1);
    await until(() => seen.released.length === 1);
    assert.deepEqual([seen.released, seen.hows.at(-1), seen.created], [["c1"], "delete", ["c1"]]);
    await answer.settle();
    await answer.release();
    assert.deepEqual(await lived(), { c1: 10_000 });
  });
}

test("a stop ends a phone's wait at once", async (t) => {
  const stop = new AbortController();
  const { answer, call, machine } = await phone(t, { signal: stop.signal, reconnect: { ...BOUNDS, withinMs: 3_000 } });
  machine.cut();
  const waiting = call(...SHOT);
  await pause(60);
  const from = performance.now();
  stop.abort();
  assert.equal((await waiting).error.code, "aborted");
  assert.ok(performance.now() - from < 1_000);
  await answer.release();
});

/** The machine dials in again having started anew a second ago, its folder empty. */
const restartEmpty = ({ machine, pass }) => {
  pass(5_000);
  for (const name of readdirSync(machine.root)) rmSync(join(machine.root, name), { recursive: true });
  machine.computer.upMs = 1_000;
  machine.cut(true);
};
/** The files of the run's folder on its disk. */
const onDisk = (disk) => [...disk.files.keys()].filter((key) => /\.txt$/.test(key)).map((key) => key.slice(SYNCED.length + 1)).sort();

/** The kinds of computer that hold a synced folder: one that is replaced once lost, and one that never is. */
const SYNCS = [["sandbox", (t) => claim(t, { synced: true })], ["desktop", (t) => desktop(t)]];
/** A claim of one that dials in, two files of its folder saved by the copy after a command. */
async function savedOnce(t, open) {
  const one = await open(t);
  one.machine.dials = true;
  for (const file of ["a.txt", "b.txt"]) writeFileSync(join(one.machine.root, file), file);
  assert.equal((await one.call(...RUN)).ok, true);
  assert.deepEqual(onDisk(one.disk), ["a.txt", "b.txt"], "saved before anything happens");
  return one;
}

for (const [name, open] of SYNCS) for (const found of ["the last copy", "a call before it"]) {
  test(`a ${name} that dials in again with an empty folder, found by ${found}: lost, and no later copy reads that folder, so every file saved before stays`, async (t) => {
    const one = await savedOnce(t, open);
    const { seen, answer, client, disk } = one;
    restartEmpty(one);
    const sent = seen.sent.length;
    // Outside the run's tool calls: it finds the loss, and starts no new one.
    if (found !== "the last copy") {
      assert.equal((await client.call(...STAT)).ok, false);
      await until(() => seen.notes.some((words) => words.includes("may be missing")));
    }
    assert.equal((await answer.finalSync.sync()).ok, false, "the last copy says it failed");
    await answer.release().catch(() => undefined);
    assert.deepEqual(onDisk(disk), ["a.txt", "b.txt"], "nothing was removed");
    assert.deepEqual(seen.sent.slice(sent).filter(([, method]) => /^(files|tar)\./.test(method)), [], "nothing of its folder was read");
    assert.deepEqual([seen.created, [...new Set(seen.released)]], [["c1"], ["c1"]]);
  });
}

/** The calls sent to the first computer since `from` that read or change its folder. */
const folderCalls = (seen, from) => seen.sent.slice(from).filter(([id, method]) => id === "c1" && /^(files|tar)\./.test(method));
/** `argv`'s command, and how often it was sent. */
const command = (argv) => ["exec.run", { argv: [argv], timeoutMs: 1_000 }];
const timesSent = (seen, argv) => seen.sent.filter(([, , params]) => params.argv?.[0] === argv).length;
/** A promise and its end: what a vendor's slow read waits for. */
const gate = () => { let open; const shut = new Promise((resolve) => (open = resolve)); return { shut, open }; };

for (const [name, open] of SYNCS) {
  test(`a ${name} that dials in again with an empty folder, two calls and the last copy made at once: none is sent on the new socket, it is lost, and every file saved before stays`, async (t) => {
    const one = await savedOnce(t, open);
    const { seen, answer, call, machine, disk } = one;
    restartEmpty(one);
    const vendor = gate();
    machine.reading = vendor.shut;
    const sent = seen.sent.length;
    const both = [call(...command("one")), call(...command("two"))];
    const copy = answer.finalSync.sync();
    await pause(30);
    assert.deepEqual(seen.sent.slice(sent).map(([, method]) => method), [], "nothing before the machine was checked");
    vendor.open();
    const said = await Promise.all(both);
    assert.ok(said.some((one) => !one.ok), "the loss is said");
    await copy;
    await answer.finalSync.sync();
    await answer.release().catch(() => undefined);
    assert.deepEqual(folderCalls(seen, sent), [], "nothing of its folder was read");
    assert.deepEqual(seen.sent.slice(sent).filter(([id, , params]) => id === "c1" && ["one", "two"].includes(params.argv?.[0])), [], "no command ran on it");
    assert.deepEqual(onDisk(disk), ["a.txt", "b.txt"], "nothing was removed");
    assert.ok(seen.released.includes("c1"));
  });

  test(`a ${name} that dials in again as it was, two calls made at once: both run on it, each once, with one computer and one interval`, async (t) => {
    const { seen, answer, call, pass, machine, booked } = await savedOnce(t, open);
    pass(5_000);
    machine.cut(true);
    const vendor = gate();
    machine.reading = vendor.shut;
    const both = [call(...command("one")), call(...command("two"))];
    await pause(30);
    assert.deepEqual([timesSent(seen, "one"), timesSent(seen, "two")], [0, 0], "neither before the machine was checked");
    vendor.open();
    assert.deepEqual((await Promise.all(both)).map((one) => one.ok), [true, true]);
    assert.deepEqual([timesSent(seen, "one"), timesSent(seen, "two")], [1, 1], "each was sent once");
    assert.deepEqual([seen.created, seen.released], [["c1"], []]);
    await answer.settle();
    assert.deepEqual(await booked(), { c1: 5_000 });
    await answer.release();
  });

  test(`a ${name} that dials in twice before it is reached, and once more while it is checked: every call waits for a check on the socket it is sent on, and it is the same computer`, async (t) => {
    const { seen, answer, call, machine, booked, pass } = await savedOnce(t, open);
    pass(5_000);
    machine.cut(true);
    machine.cut(true);
    const read = gate();
    const [real, checks] = [machine.computer.readBack, seen.connects];
    machine.attach = async () => (await read.shut, ok({ id: "c1", name: "c1", spec: { image: "prepared", network: "none", mount: (await real.call(machine.computer)).value } }));
    const both = [call(...command("one")), call(...command("two"))];
    await until(() => seen.connects === checks + 1);
    await pause(30);
    machine.cut(true);
    read.open();
    const said = await Promise.all(both);
    assert.deepEqual(said.map((one) => one.ok), [true, true], JSON.stringify([said, seen.lines, seen.connects - checks]));
    assert.ok(seen.connects >= checks + 2, "the socket it dialed in on meanwhile was checked too");
    assert.deepEqual([timesSent(seen, "one"), timesSent(seen, "two")], [1, 1], "each was sent once");
    assert.deepEqual([seen.created, seen.released], [["c1"], []]);
    await answer.settle();
    assert.deepEqual(await booked(), { c1: 5_000 });
    await answer.release();
  });

  test(`a ${name} that starts again with an empty folder after it answered the check, while its provider is still read: found by the next check, so nothing of that folder is read`, async (t) => {
    const one = await savedOnce(t, open);
    const { seen, answer, client, machine, pass, disk } = one;
    pass(60_000);
    machine.computer.upMs = 10_000_000;
    machine.cut(true);
    const read = gate();
    const [real, checks] = [machine.computer.readBack, seen.connects];
    machine.attach = async () => (await read.shut, ok({ id: "c1", name: "c1", spec: { image: "prepared", network: "none", mount: (await real.call(machine.computer)).value } }));
    const sent = seen.sent.length;
    const asked = client.call(...STAT);
    await until(() => seen.connects === checks + 1 && seen.sent.length > sent);
    await pause(30);
    restartEmpty(one);
    read.open();
    await asked;
    for (let n = 0; n < 200 && !seen.notes.some((words) => words.includes("may be missing")); n++) { await client.call(...STAT); await pause(5); }
    assert.equal((await answer.finalSync.sync()).ok, false);
    await answer.release().catch(() => undefined);
    assert.deepEqual(folderCalls(seen, sent), []);
    assert.deepEqual(onDisk(disk), ["a.txt", "b.txt"], "nothing was removed");
    assert.deepEqual(seen.created, ["c1"]);
  });
}

test("a call whose machine dials in again before every try is never sent, and says so, never that it may have run", async (t) => {
  const { seen, answer, call, client, machine } = await claim(t);
  machine.dials = true;
  // It dials in again each time its check has read it.
  const spec = { image: "prepared", network: "none", mount: (await machine.computer.readBack()).value };
  machine.attach = async () => { await pause(10); machine.cut(true); return ok({ id: "c1", name: "c1", spec }); };
  machine.cut(true);
  for (const one of [client.call(...command("one")), call(...command("one"))]) {
    const { ok, error } = await one;
    assert.equal(ok, false);
    assert.deepEqual([error.code, error.goneReason], ["gone", "not_connected"]);
    assert.match(error.message, /is not back yet$/);
  }
  assert.equal(timesSent(seen, "one"), 0);
  assert.deepEqual([seen.created, seen.released], [["c1"], []]);
  machine.attach = undefined;
  assert.equal((await call(...command("one"))).ok, true, "once it stays, the next one runs");
  await answer.release();
});

test("a desktop's live view stays on the connection it was made on", async (t) => {
  const { seen, answer } = await desktop(t);
  await until(() => seen.views.length === 1);
  assert.equal((await seen.views[0].watch({}, { maxWidth: 640 })).ok, true);
  assert.deepEqual(seen.watched, [{ maxWidth: 640, stay: true }]);
  await answer.release();
});

for (const [name, open] of SYNCS) {
  test(`a ${name} that dials in again with its folder whole: the last copy lands, a file made and one removed since included`, async (t) => {
    const { seen, answer, machine, disk } = await savedOnce(t, open);
    writeFileSync(join(machine.root, "c.txt"), "c.txt");
    rmSync(join(machine.root, "a.txt"));
    machine.cut(true);
    assert.equal((await answer.finalSync.sync()).ok, true);
    assert.deepEqual(onDisk(disk), ["b.txt", "c.txt"]);
    await answer.release();
    assert.deepEqual([seen.created, seen.released], [["c1"], ["c1"]]);
  });
}

/** The run's end making its last copy of `files` slow files (runner/final-sync.ts: `stillMs` without a movement, and at
 *  most `spareMs` more while it moves), the connection cut once the copy is well under way. `back`: ms until the machine
 *  takes a new one. How long the copy was waited for, and what was said of it. */
async function cutWhileCopying(one, { files, stillMs, spareMs, back }) {
  const { answer, machine, disk } = one;
  for (let n = 0; n < files; n++) writeFileSync(join(machine.root, `f${n}.txt`), `${n}`);
  machine.hold = () => pause(20);
  const [lines, spare] = [[], { ms: spareMs }];
  let extended = 0;
  const from = performance.now();
  const hook = finalSyncRelease(answer.finalSync, { runId: "run-1", log: (line) => void lines.push(line), deadlineMs: stillMs }, spare)({ commit: async () => {} }, { extend: (ms) => void (extended += ms) });
  const moves = answer.finalSync.moves();
  await until(() => answer.finalSync.moves() > moves + 4);
  machine.cut();
  const atCut = performance.now() - from;
  if (back !== undefined) setTimeout(() => (machine.up = true), back);
  await hook;
  return { took: performance.now() - from, atCut, extended, lines, landed: [...disk.files.keys()].filter((key) => /\/f\d+\.txt$/.test(key)).length };
}

test("a last copy cut while it moves, the connection back: the same copy goes on over the new one, every file lands, and nothing is said", async (t) => {
  const one = await desktop(t, { reconnect: { ...BOUNDS, withinMs: 60_000 } });
  const { took, lines, landed } = await cutWhileCopying(one, { files: 30, stillMs: 2_000, spareMs: 4_000, back: 60 });
  assert.deepEqual([landed, lines, one.seen.created, one.seen.released], [30, [], ["c1"], []]);
  assert.ok(took < 6_000, `${took}`);
  await one.answer.release();
  assert.deepEqual(one.seen.released, ["c1"]);
});

for (const step of ["files.list", "files.read"])
  test(`a save whose connection goes silent at ${step}: a second connection takes its place, the save never counts as done with a file missing, and the next one holds every file`, { timeout: 20_000 }, async (t) => {
    const { seen, answer, machine, disk, pass } = await desktop(t, { reconnect: { ...SILENT, withinMs: 60_000 } });
    const names = Array.from({ length: 12 }, (_, n) => `f${n}.txt`);
    for (const name of names) writeFileSync(join(machine.root, name), name);
    const landed = () => [...disk.files.keys()].filter((key) => /\/f\d+\.txt$/.test(key)).length;
    let hung = false;
    machine.hold = (method, nth) => (nth === 1 && (hung ||= method === step) ? new Promise(() => {}) : undefined);
    const save = answer.finalSync.sync();
    await until(() => hung);
    pass(5_000);
    const first = await save;
    assert.ok(!first.ok || landed() === names.length, `said done with ${landed()} of ${names.length}`);
    assert.equal((await answer.finalSync.sync()).ok, true);
    assert.equal(landed(), names.length);
    assert.deepEqual([seen.connects, seen.created, seen.released], [2, ["c1"], []]);
    await answer.release();
  });

test("a last copy cut while it moves, the connection never back: given up once it stood still for the copy's own time, never held for a call's longer wait, said once, and the computer goes", async (t) => {
  const one = await desktop(t, { reconnect: { ...BOUNDS, withinMs: 600_000 } });
  const { took, atCut, lines } = await cutWhileCopying(one, { files: 30, stillMs: 500, spareMs: 60_000 });
  assert.ok(took >= 500 && took < atCut + 500 + 2_500, `cut at ${atCut}, given up at ${took}`);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /event=final_sync_failed .*code=timeout/);
  await one.answer.release();
  assert.deepEqual([one.seen.created, [...new Set(one.seen.released)]], [["c1"], ["c1"]]);
});

test("a last copy cut while it moves, the connection back, and still moving at the most it may take: given up there, the wait for the connection inside that time and not on top of it", async (t) => {
  const one = await desktop(t, { reconnect: { ...BOUNDS, withinMs: 600_000 } });
  const { took, extended, lines } = await cutWhileCopying(one, { files: 2_000, stillMs: 1_000, spareMs: 1_500, back: 600 });
  assert.ok(took >= 2_400 && took < 2_500 + 900, `${took}`);
  assert.ok(extended <= 1_500, `the release's bound moved by ${extended}`);
  assert.equal(lines.filter((line) => /event=final_sync_failed .*code=timeout/.test(line)).length, 1);
  await one.answer.release();
  assert.deepEqual([one.seen.created, [...new Set(one.seen.released)]], [["c1"], ["c1"]]);
});

test("a release that makes the last copy itself, the connection dead: held for that copy's bound, not for a call's whole wait", async (t) => {
  const { seen, answer, call, machine } = await desktop(t, { reconnect: { ...BOUNDS, withinMs: 600_000 } });
  machine.cut();
  void call(...SHOT);
  await until(() => seen.connects > 2);
  const from = performance.now();
  await assert.rejects(answer.release(), /the final sync failed \(the connection to the computer did not come back in time\)/);
  assert.ok(performance.now() - from < FINAL_SYNC_MS + 5_000);
  assert.deepEqual(seen.released, ["c1"]);
});

/** What a release's own last copy is told to, and its limits (computer-for-claim.ts releaseCopy, onCopyLost). */
function copyLimits(limits) {
  const told = { lost: [], held: 0 };
  return { told, deps: { releaseCopy: { ...limits, held: (ms) => void (told.held += ms) }, onCopyLost: (...lost) => void told.lost.push(lost) } };
}
const textOf = (bytes) => Buffer.from(bytes).toString();
const syncFailed = (seen) => seen.lines.filter((line) => line.includes("event=final_sync_failed"));

for (const [what, hangs, billed] of [
  ["the rest of the computer answering: its time booked to there", (method) => /^(files|tar)\./.test(method), 10_000],
  ["nothing of the computer answering: its time booked to its last answer, as for any silent one", () => true, 0],
]) test(`a release's own last copy that never answers, the connection alive: given up once it stood still for its limit, the computer let go, the saved folder as it was, and said; ${what}`, async (t) => {
  const { told, deps } = copyLimits({ stillMs: 300, maxMs: 5_000 });
  const { seen, answer, machine, disk, pass, booked, store } = await desktop(t, { deps });
  writeFileSync(join(machine.root, "a.txt"), "first");
  assert.equal((await answer.finalSync.copy()).ok, true);
  writeFileSync(join(machine.root, "a.txt"), "second, longer");
  machine.hold = (method) => (hangs(method) ? new Promise(() => {}) : undefined);
  pass(10_000);
  const from = performance.now();
  await assert.rejects(answer.release(), /the final sync failed \(it did not finish in time\)/);
  const took = performance.now() - from;
  assert.ok(took >= 290 && took < 3_000, `${took}`);
  assert.deepEqual(seen.released, ["c1"]);
  assert.equal(textOf(disk.files.get(`${SYNCED}/a.txt`)), "first", "the copy saved before stays whole");
  assert.equal(syncFailed(seen).length, 1);
  assert.match(syncFailed(seen)[0], /level=error code=timeout deadline_ms=\d+/);
  assert.deepEqual(told.lost.map(([lost, provider, ms]) => [lost, provider, ms >= 290]), [[{ code: "timeout", late: true }, "daytona", true]]);
  assert.equal(told.held < 100, true, "a copy that stands still takes no more of a stop's grace");
  const [interval] = await store.computerIntervals.forRun("run-1");
  assert.ok(interval.endedAt !== null, "its interval ended");
  pass(60_000);
  await pause(50);
  assert.deepEqual(await booked(), { c1: billed }, "nothing is booked after it went");
});

test("a release's own last copy that is slow and still moves past the time it may stand still: waited for, every file lands, nothing is said, and a stop's grace is told what it took", async (t) => {
  const { told, deps } = copyLimits({ stillMs: 250, maxMs: 20_000 });
  const { seen, answer, machine, disk } = await desktop(t, { deps });
  for (let n = 0; n < 60; n++) writeFileSync(join(machine.root, `f${n}.txt`), `${n}`);
  machine.hold = () => pause(100);
  const from = performance.now();
  await answer.release();
  const took = performance.now() - from;
  assert.ok(took > 500, `slower than it may stand still: ${took}`);
  assert.equal([...disk.files.keys()].filter((key) => /\/f\d+\.txt$/.test(key)).length, 60);
  assert.deepEqual([seen.released, syncFailed(seen), told.lost], [["c1"], [], []]);
  assert.ok(told.held > 0 && told.held <= took, `${told.held}`);
});

for (const [what, stands] of [["fails", false], ["stands still", true]]) test(`a release's own last copy whose try of a file not saved ${what}: the computer goes once, within one stand-still, and its time is booked to there`, async (t) => {
  const { told, deps } = copyLimits({ stillMs: 300, maxMs: 20_000, last: () => true });
  holdChecks(t, (size) => size > 128 * 1024);
  const saved = new FakeArchilDisk();
  const { seen, answer, machine, pass, booked, store } = await desktop(t, { deps: { ...deps, workspace: heldFilesWorkspace(archilWorkspace(saved, SYNCED), heldRedactorOf(["not-a-secret-canary-release-1"], [])) } });
  writeFileSync(join(machine.root, "big.log"), "a line of a log\n".repeat(20_000));
  assert.equal((await answer.finalSync.copy()).ok, false);
  if (stands) machine.hold = (method) => (method === "files.read" || method.startsWith("tar.") ? new Promise(() => {}) : undefined);
  pass(10_000);
  const from = performance.now();
  await assert.rejects(answer.release(), stands ? /it did not finish in time/ : /big\.log is not saved/);
  assert.ok(performance.now() - from < 3_000);
  assert.deepEqual([seen.released, told.lost.length, syncFailed(seen).length], [["c1"], 1, 1]);
  const intervals = await store.computerIntervals.forRun("run-1");
  assert.deepEqual(intervals.map((one) => one.endedAt !== null), [true]);
  pass(60_000);
  await pause(50);
  assert.deepEqual(await booked(), { c1: 10_000 }, "nothing is booked after it went");
});

test("a release's own last copy still moving at the most it may take: given up there, the computer let go, every file saved is whole, and said", async (t) => {
  const { told, deps } = copyLimits({ stillMs: 400, maxMs: 900 });
  const { seen, answer, machine, disk } = await desktop(t, { deps });
  const body = "x".repeat(2_000);
  for (let n = 0; n < 2_000; n++) writeFileSync(join(machine.root, `f${n}.txt`), body);
  machine.hold = () => pause(20);
  const from = performance.now();
  await assert.rejects(answer.release(), /it did not finish in time/);
  const took = performance.now() - from;
  assert.ok(took >= 890 && took < 4_000, `${took}`);
  assert.deepEqual([seen.released, syncFailed(seen).length, told.lost.length], [["c1"], 1, 1]);
  assert.ok(told.held <= 500 + 1, `never more than the most less the stand-still: ${told.held}`);
  for (const [key, bytes] of disk.files) if (/\/f\d+\.txt$/.test(key)) assert.equal(textOf(bytes), body, `${key} is whole`);
});

test("a run told of a last copy that did not land, its write never answering: the computer is let go first and the release still ends", { timeout: 20_000 }, async (t) => {
  const { deps } = copyLimits({ stillMs: 100, maxMs: 1_000, sayMs: 100 });
  const { seen, answer, machine } = await desktop(t, { deps: { ...deps, onCopyLost: () => new Promise(() => {}) } });
  machine.hold = () => new Promise(() => {});
  const release = assert.rejects(answer.release(), /it did not finish in time/);
  await until(() => seen.released.length === 1);
  await release;
});

test("a runner lost while its release waits on a last copy: the next claim works on the last whole copy, on one computer, and nothing the old copy reads later is saved", async (t) => {
  const { deps } = copyLimits({ stillMs: 10_000, maxMs: 10_000 });
  const one = await desktop(t, { deps });
  const { seen, answer, machine, machines, disk, store, epoch, claimAt } = one;
  writeFileSync(join(machine.root, "a.txt"), "whole");
  assert.equal((await answer.finalSync.copy()).ok, true);
  writeFileSync(join(machine.root, "a.txt"), "written after it");
  let answers;
  const held = new Promise((resolve) => (answers = resolve));
  machine.hold = () => held;
  const old = answer.release().then(() => "ended", () => "ended");
  await pause(50);
  assert.deepEqual(seen.released, [], "the old release still waits");
  // Its lease ran out: another runner claims the run.
  one.pass(4_000_000);
  const taken = await store.claim("run-1", "runner-2", { leaseMs: 3_600_000 });
  assert.equal(taken.epoch, epoch + 1);
  const next = await claimAt(taken.epoch, { compute: undefined });
  const id = seen.created.at(-1);
  assert.deepEqual(readdirSync(machines.get(id).root).includes("a.txt"), true);
  assert.equal(textOf(disk.files.get(`${SYNCED}/a.txt`)), "whole");
  answers();
  await old;
  assert.equal(textOf(disk.files.get(`${SYNCED}/a.txt`)), "whole", "a later claim holds the run, so the old copy's write is refused");
  assert.deepEqual([seen.created.length, new Set(seen.released).has(id)], [id === "c1" ? 1 : 2, false], `${JSON.stringify([seen.created, seen.released])}`);
  if (id !== "c1") assert.ok(seen.released.includes("c1"), "the old computer is gone");
  await next.release();
  assert.ok(seen.released.includes(id));
});

/** A claim that lets go of its computer and keeps it: `leave` for this runner's next claim, `park` for the run's resume. */
const letGo = (one, how) => one.answer[how](how === "park" ? "person" : undefined);
/** Nothing of a kept computer was touched since it had `connects` and `attaches`: past the whole wait, and a delete's turn. */
const untouched = async ({ seen, answer }, { connects, attaches }) => {
  await pause(BOUNDS.withinMs + 200);
  assert.deepEqual({ connects: seen.connects, attaches: seen.attaches, released: seen.released, notes: seen.notes, asked: seen.lines.filter((line) => line.includes("computer_reconnect")) }, { connects, attaches, released: [], notes: [], asked: [] });
  void answer;
};

for (const kind of ["sandbox", "desktop"]) for (const how of ["leave", "park"]) {
  test(`a ${kind} kept by a ${how}: a call in flight then, and one that comes after, start no wait for it, and it is never called lost or deleted`, async (t) => {
    const one = kind === "desktop" ? await desktop(t) : await claim(t);
    const { seen, answer, call, client, pass, machine, booked } = one;
    pass(10_000);
    assert.equal((await call(...STAT)).ok, true);
    await answer.settle();
    if (how === "park" && answer.finalSync) assert.equal((await answer.finalSync.sync()).ok, true);
    machine.hold = (method) => (method === "exec.run" ? new Promise(() => {}) : undefined);
    const flying = client.call("exec.run", { argv: ["true"], timeoutMs: 1_000 });
    await until(() => seen.sent.some(([, method, params]) => method === "exec.run" && params.argv[0] === "true"));
    const before = { connects: seen.connects, attaches: seen.attaches };
    assert.equal(await letGo(one, how), true, "it is kept");
    assert.match((await flying).error.message, /let go of the computer c1 and it is kept, so this call has no answer/);
    for (const late of [client.call(...STAT), call(...STAT), call(...RUN)]) assert.equal((await late).error.code, "gone");
    await untouched(one, before);
    assert.deepEqual(await booked(), { c1: 10_000 });
  });
}

test("a sandbox whose connection dies while the claim is about to leave it: the wait ends with the claim, and it is left, not deleted", async (t) => {
  const one = await claim(t, { reconnect: { ...BOUNDS, sayMs: 60_000 } });
  const { seen, answer, call, machine } = one;
  machine.cut();
  const waiting = call(...STAT);
  await until(() => seen.connects > 2);
  assert.equal(await answer.leave(), true);
  assert.equal((await waiting).ok, false);
  const { connects } = seen;
  await pause(BOUNDS.withinMs + 200);
  assert.deepEqual([seen.connects, seen.released], [connects, []]);
});

test("a sandbox parked by a pause: a late call does not run it again", async (t) => {
  const one = await claim(t, { parks: "pause" });
  const { seen, call, answer, machine } = one;
  await call(...STAT);
  await answer.settle();
  assert.equal(await answer.park("person"), true);
  assert.deepEqual(seen.hows, ["stop"]);
  machine.connect = err("gone", { standing: "paused" });
  const before = { connects: seen.connects, attaches: seen.attaches };
  assert.equal((await call(...STAT)).error.code, "gone");
  await untouched(one, before);
});

test("a sandbox left and taken back by the runner's next claim: a late call of the old claim touches nothing, and the next claim's go on", async (t) => {
  const one = await claim(t);
  const { seen, answer, call, epoch, claimAt } = one;
  await call(...STAT);
  await answer.settle();
  assert.equal(await answer.leave(), true);
  const next = await claimAt(epoch + 1);
  assert.deepEqual(seen.created, ["c1"], "the same one, taken back");
  const nextCall = () => bookedIn({ call: "tool", pause: async () => {} }, () => next.computer.computer.client.call(...STAT));
  assert.equal((await nextCall()).ok, true);
  const before = { connects: seen.connects, attaches: seen.attaches };
  assert.equal((await call(...STAT)).error.code, "gone");
  await untouched(one, before);
  assert.equal((await nextCall()).ok, true);
  await next.release();
  assert.deepEqual(seen.released, ["c1"]);
});

// What each tool call is told of a lost computer. A tool call has an id of its own, which its steps and its cleaning up run
// under; the sentence "It did not run" is for one that had nothing sent, and a loss is told to a call whose answer is read.
const RAN = /^The computer was lost while this call ran\. The call may have run in part, and it was not run again\. The next call gets a new computer\. Check what was done before you run it again\. Check your files\. What lay outside your folder or ran in the background is gone\.$/;
const NOT_RUN = /^The computer was lost before this call ran\. It did not run\. Check your files\. What lay outside your folder or ran in the background is gone\. Why: /;
const WAS_CUT = /^The connection to the computer was cut while this call ran\. The call may have run in part/;
const START = ["process.start", { argv: ["sh", "-c", "send"], cwd: "/workspace", env: {} }];
const readOf = (one) => [one.ok, one.ok ? "" : one.error.message];
const startsOn = (seen, id) => seen.sent.filter(([on, method]) => on === id && method === "process.start").length;
const tells = async (one, words) => { const [ran, said] = readOf(await one); assert.equal(ran, false); assert.match(said, words); };
/** A shell command through the workspace, as the run's tools send it: its start, its reads, and its KILL if a read fails. */
const shell = (one, id, more = {}) => one.as(id, () => attachedWorkspace(localWorkspace(one.root), { id: "c", client: one.client, readBack: async () => ok({}) }).exec(["sh", "-c", "send"], { timeoutMs: 30_000, ...more }));

test("a shell command cut, its computer then lost: its own KILL takes no sentence, the next call is told and does not run, and the same call sent once more runs once, on the new computer", async (t) => {
  const one = await claim(t);
  const { seen, answer, call, machine } = one;
  machine.hold = (method) => (method === "process.read" ? new Promise(() => {}) : undefined);
  const command = shell(one, "command");
  await until(() => seen.sent.some(([, method]) => method === "process.read"));
  machine.cut();
  await assert.rejects(command, /connection to the computer was cut while this call ran/);
  await until(() => seen.released.length === 1);
  await pause(60);
  assert.deepEqual(seen.created, ["c1"], "its KILL starts no new computer");
  await tells(call(...START), NOT_RUN);
  assert.deepEqual([seen.created, startsOn(seen, "c2")], [["c1"], 0], "told first");
  assert.equal((await call(...START)).ok, true);
  assert.deepEqual([seen.created, startsOn(seen, "c2")], [["c1", "c2"], 1], "then run once");
  assert.equal((await call(...STAT)).ok, true, "and not told again");
  assert.ok(!seen.sent.some(([, method]) => method === "process.signal"), "the KILL was sent to neither");
  await answer.release();
});

for (const [what, first, left] of [
  ["a file written", ["files.write", { path: "/workspace/.tmp-1", data: "" }], ["files.remove", { path: "/workspace/.tmp-1" }]],
  ["a program's input", ["process.write", { id: "p1", data: "" }], ["process.write", { id: "p1", close: true }]],
  ["a tar pushed", ["tar.push.write", { id: "push-1", data: "" }], ["tar.push.end", { id: "push-1" }]],
]) for (const when of ["while it is waited for", "once it is lost"]) test(`${what}, cut, and what its call still sends ${when}: the next call is told all the same`, async (t) => {
  const { seen, answer, call, machine } = await claim(t);
  machine.hold = () => new Promise(() => {});
  const cut = call(...first, undefined, "one");
  await until(() => seen.sent.length === 1);
  machine.cut();
  await tells(cut, WAS_CUT);
  if (when === "once it is lost") await until(() => seen.released.length === 1);
  assert.equal((await call(...left, undefined, "one")).ok, false);
  await tells(call(...STAT), NOT_RUN);
  assert.deepEqual(seen.created, ["c1"]);
  assert.equal((await call(...STAT)).ok, true);
  assert.equal((await call(...STAT)).ok, true);
  assert.equal(seen.sent.filter(([, method]) => method === left[0] && left[0] !== first[0]).length, 0);
  await answer.release();
});

test("a command begun, its connection dead before its next read, then lost: it may have run in part, never that it did not run, and the next call goes on in a new computer", async (t) => {
  const { seen, answer, call, machine } = await claim(t);
  assert.equal((await call(...START, undefined, "command")).ok, true);
  machine.cut();
  await tells(call("process.read", { id: "p1", stream: "stdout", offset: 0 }, undefined, "command"), RAN);
  assert.equal((await call(...STAT)).ok, true, "told already");
  assert.deepEqual(seen.created, ["c1", "c2"]);
  await answer.release();
});

for (const lost of ["at once", "later"]) test(`a start sent whose answer never came, its computer lost ${lost}: it may have run in part, and its next step never hears that it did not run`, async (t) => {
  const { seen, answer, call, machine } = await claim(t);
  machine.hold = () => new Promise(() => {});
  // At once: the answer itself is that its provider deleted it.
  if (lost === "at once") {
    machine.hold = undefined;
    machine.computer.overrides["process.start"] = { get result() { machine.up = false; return err("gone", { goneReason: "provider_deleted" }); } };
  }
  const start = call(...START, undefined, "step");
  await until(() => startsOn(seen, "c1") === 1);
  if (lost === "later") machine.cut();
  await tells(start, lost === "at once" ? RAN : WAS_CUT);
  if (lost === "later") {
    await tells(call(...START, undefined, "step"), RAN);
    assert.deepEqual(seen.created, ["c1"], "nothing sent for it");
    await tells(call(...STAT), NOT_RUN);
  } else {
    await tells(call(...START, undefined, "step"), RAN);
    assert.deepEqual(seen.created, ["c1"], "nothing sent for it");
  }
  assert.equal((await call(...STAT)).ok, true);
  await answer.release();
});

const outside = AsyncLocalStorage.snapshot();
/** The claim's client as a run's own process has it: over the channel, each call with the ledger it is made in. */
async function acrossChannel(t, answer) {
  const [runnerEnd, childEnd] = duplexPair();
  // What comes from another process comes in no context of its caller's.
  for (const end of [runnerEnd, childEnd]) {
    const emit = end.emit.bind(end);
    end.emit = (...event) => outside(() => emit(...event));
  }
  const runner = new Channel(runnerEnd, { within: (carried, run) => withinCarried(carried, run, { over: (child) => child }) });
  const child = new Channel(childEnd, { context: carriedLedger, reenters: true });
  t.after(() => { child.close(); runner.close(); });
  runner.expose("held", () => ({ computer: answer.computer }));
  return loopComputerOf((await computerHere(await child.remote("held").computer())).computer, undefined).client;
}
/** A shell command in a folder the computer keeps a copy of, as call `id`. */
const copiedShell = (one, id, client, options) => one.as(id, () => attachedWorkspace(localWorkspace(one.root), { id: "c", client, readBack: async () => ok({}) }, { copied: { runId: "run-1", log: () => {}, behind: () => undefined } }).exec(["sh", "-c", "send"], options));

for (const [where, clientOf] of [["in the runner", async (_t, one) => one.client], ["from the run's own process", (t, one) => acrossChannel(t, one.answer)]])
  for (const [what, method] of [["the wait for its end", "process.wait"], ["its last read", "process.read"]]) test(`a command answered at its limit, its computer then found lost by ${what}, ${where}: the next call is told, once, and the one after it runs in the new computer`, { timeout: 60_000 }, async (t) => {
    const one = await claim(t);
    const { seen, answer, call, machine } = one;
    const client = await clientOf(t, one);
    const late = gate();
    let held = true;
    machine.hold = (asked) => (!held || !["process.read", "process.wait", "process.signal"].includes(asked) ? undefined : asked === method ? late.shut : new Promise(() => {}));
    machine.computer.overrides[method] = { get result() { machine.up = false; return err("gone", { goneReason: "provider_deleted" }); } };
    const ran = await copiedShell(one, "command", client, { timeoutMs: 100 });
    assert.equal(ran.timedOut, true);
    assert.deepEqual(seen.released, [], "answered before the loss is known");
    held = false;
    late.open();
    await until(() => !machine.up);
    await pause(60);
    await tells(call(...START), NOT_RUN);
    assert.deepEqual([seen.created, startsOn(seen, "c2")], [["c1"], 0]);
    assert.equal((await call(...START)).ok, true);
    assert.equal((await call(...STAT)).ok, true);
    assert.deepEqual([seen.created, startsOn(seen, "c1"), startsOn(seen, "c2")], [["c1", "c2"], 1, 1]);
    await answer.release();
  });

/** What `method` answers from now on: its computer is gone, and reached no more. */
const goneAt = (machine, method) => void (machine.computer.overrides[method] = { get result() { machine.up = false; return err("gone", { goneReason: "provider_deleted" }); } });

test("an append to a command's kept output answered once its bytes are there, its computer then found lost by the folder's sync behind it: the next call is told, once", async (t) => {
  const one = await claim(t);
  const { seen, answer, call, machine } = one;
  const late = gate();
  const lines = [];
  // The folder's sync after a write, as a synced folder's client makes it: the write lands, then answers.
  const client = { close() {}, async call(method, params, options) {
    const wrote = await one.client.call(method, params);
    if (method !== "files.write" || !options?.landed) return wrote;
    options.landed(wrote);
    await late.shut;
    const synced = await one.client.call("files.list", { path: "/workspace", depth: 1, offset: 0 });
    return synced.ok ? wrote : synced;
  } };
  goneAt(machine, "files.list");
  await one.as("command", () => attachedWorkspace(localWorkspace(one.root), { id: "c", client, readBack: async () => ok({}) }, { copied: { runId: "run-1", log: (line) => void lines.push(line), behind: () => undefined } }).append(".agentrun/output/one.log", "text"));
  late.open();
  await until(() => lines.length === 1);
  assert.match(lines[0], /command_output_sync_failed/);
  await tells(call(...START), NOT_RUN);
  assert.equal((await call(...START)).ok, true);
  assert.deepEqual(seen.created, ["c1", "c2"]);
  await answer.release();
});

/** A command its limit ends, whose computer is found gone only by the list of what it left running. */
const endedByItsLimit = (one, copied) => {
  const { seen, client, machine } = one;
  Object.assign(machine.computer.overrides, {
    "process.wait": { result: ok({ running: false, exitCode: 137, signal: null }) },
    "process.read": { get result() { const ended = seen.sent.some(([, method]) => method === "process.signal"); return ok({ data: "", nextOffset: 0, size: 0, dropped: 0, exited: ended }); } },
  });
  machine.hold = (method) => (method === "process.read" ? pause(10) : undefined);
  goneAt(machine, "process.list");
  const run = attachedWorkspace(localWorkspace(one.root), { id: "c", client, readBack: async () => ok({}) }, copied ? { copied: { runId: "run-1", log: () => {}, behind: () => undefined } } : {});
  return one.as("command", () => run.exec(["sh", "-c", "send"], { timeoutMs: 100 }));
};

for (const copied of [true, false]) test(`a command its limit ended, its computer found lost only by the list of what ran, in a folder ${copied ? "the computer keeps a copy of" : "it mounts"}: it answers as it ended, and the next call is told, once`, async (t) => {
  const one = await claim(t);
  const { seen, answer, call, machine } = one;
  const ran = await endedByItsLimit(one, copied);
  assert.deepEqual([ran.timedOut, ran.signal, machine.up], [true, "SIGKILL", false]);
  await tells(call(...START), NOT_RUN);
  assert.equal((await call(...START)).ok, true);
  assert.deepEqual(seen.created, ["c1", "c2"]);
  await answer.release();
});

test("a command that finds its computer lost before it is answered says so itself, and the next call is not told again", async (t) => {
  const one = await claim(t);
  const { seen, answer, call, client, machine } = one;
  machine.computer.overrides["process.read"] = { get result() { machine.up = false; return err("gone", { goneReason: "provider_deleted" }); } };
  await assert.rejects(copiedShell(one, "command", client, { timeoutMs: 30_000 }), /The computer was lost while this call ran\. The call may have run in part/);
  assert.equal((await call(...START)).ok, true);
  assert.deepEqual(seen.created, ["c1", "c2"]);
  await answer.release();
});

for (const [what, method] of [["its KILL", "process.signal"], ["the read at its limit", "process.read"]]) test(`a command answered at its limit while its output is still read, its computer found lost by ${what} before that: it answers as timed out, and the next call is told, once`, { timeout: 60_000 }, async (t) => {
  const one = await claim(t);
  const { seen, answer, call, client, machine } = one;
  let reads = 0;
  // Its two reads of the output never answer, nor does the other step at its limit.
  machine.hold = (asked) => ((asked === "process.read" && (reads += 1) <= 2) || (["process.read", "process.signal"].includes(asked) && asked !== method) ? new Promise(() => {}) : undefined);
  goneAt(machine, method);
  const ran = await copiedShell(one, "command", client, { timeoutMs: 100 });
  assert.deepEqual([ran.timedOut, machine.up], [true, false]);
  await tells(call(...START), NOT_RUN);
  assert.equal((await call(...START)).ok, true);
  assert.deepEqual(seen.created, ["c1", "c2"]);
  await answer.release();
});

test("a command whose KILL finds its computer lost, its output's read then failing by the same loss: the command says so itself, and the next call is not told again", async (t) => {
  const one = await claim(t);
  const { seen, answer, call, client, machine } = one;
  const late = gate();
  machine.hold = (method) => (method === "process.read" ? late.shut : undefined);
  goneAt(machine, "process.signal");
  goneAt(machine, "process.read");
  const ran = copiedShell(one, "command", client, { timeoutMs: 100 });
  ran.catch(() => {});
  await until(() => !machine.up);
  await pause(20);
  late.open();
  await assert.rejects(ran, /The computer was lost while this call ran\. The call may have run in part/);
  assert.equal((await call(...START)).ok, true);
  assert.deepEqual(seen.created, ["c1", "c2"]);
  await answer.release();
});

test("a command answered at its limit, its KILL the first to find its computer lost, and each of its reads failing by the same loss, before its answer or after: none of them counts as telling it, and the next call is told, once", { timeout: 60_000 }, async (t) => {
  const one = await claim(t);
  const { seen, answer, call, client, machine } = one;
  const [atLimit, output] = [gate(), gate()];
  let reads = 0;
  let failed = 0;
  machine.hold = (method) => (method === "process.read" ? ((reads += 1) <= 2 ? output.shut : atLimit.shut).then(() => void (failed += 1)) : undefined);
  goneAt(machine, "process.signal");
  goneAt(machine, "process.read");
  const command = copiedShell(one, "command", client, { timeoutMs: 100 });
  await until(() => !machine.up);
  await pause(20);
  atLimit.open();
  await until(() => failed === 2);
  assert.equal((await command).timedOut, true);
  output.open();
  await until(() => failed === 4);
  await pause(20);
  await tells(call(...START), NOT_RUN);
  assert.equal((await call(...START)).ok, true);
  assert.deepEqual(seen.created, ["c1", "c2"]);
  await answer.release();
});

test("a command answered at its limit, its KILL the first to find its computer lost, and a write of its input failing by the same loss before its answer: the write does not count as telling it, and the next call is told, once", { timeout: 60_000 }, async (t) => {
  const one = await claim(t);
  const { seen, answer, call, client, machine } = one;
  const input = gate();
  let failed = 0;
  machine.hold = (method) => (method === "process.read" ? new Promise(() => {}) : method === "process.write" ? input.shut.then(() => void (failed += 1)) : undefined);
  goneAt(machine, "process.signal");
  goneAt(machine, "process.write");
  const command = copiedShell(one, "command", client, { timeoutMs: 100, stdin: Buffer.from("text") });
  await until(() => !machine.up);
  await pause(20);
  input.open();
  await until(() => failed === 1);
  assert.equal((await command).timedOut, true);
  await tells(call(...START), NOT_RUN);
  assert.equal((await call(...START)).ok, true);
  assert.deepEqual(seen.created, ["c1", "c2"]);
  await answer.release();
});

for (const [what, refused, write] of [["a write that failed", ["files.write", "invalid"], (files) => assert.rejects(files.write("one.txt", "text"), (error) => !/lost/.test(error.message))], ["a new file found there already", ["files.move", "exists"], async (files) => assert.equal(await files.writeNew("one.txt", "text"), false)]]) test(`${what}, its computer found lost only by the removal of its temporary file: it answers as it would, and the next call is told, once`, async (t) => {
  const one = await claim(t);
  const { seen, answer, call, client, machine } = one;
  machine.computer.overrides[refused[0]] = { result: err(refused[1]) };
  goneAt(machine, "files.remove");
  await one.as("command", () => write(attachedWorkspace(localWorkspace(one.root), { id: "c", client, readBack: async () => ok({}) })));
  assert.equal(machine.up, false);
  await tells(call(...START), NOT_RUN);
  assert.equal((await call(...START)).ok, true);
  assert.deepEqual(seen.created, ["c1", "c2"]);
  await answer.release();
});

test("two steps of one call at once, one never sent: the call still counts as one that sent something", async (t) => {
  const { answer, call, machine } = await claim(t);
  const [start] = await Promise.all([call(...START, undefined, "command")]);
  assert.equal(start.ok, true);
  machine.cut();
  const both = [call("process.read", { id: "p1", stream: "stdout", offset: 0 }, undefined, "command"), call("process.read", { id: "p1", stream: "stderr", offset: 0 }, undefined, "command")];
  for (const one of both) await tells(one, RAN);
  await answer.release();
});

test("a shell command whose computer is lost under it: nothing more of it is sent to the new computer, where another command runs to its end", async (t) => {
  const one = await claim(t);
  const { seen, answer, call, machine } = one;
  machine.computer.overrides["process.read"] = { get result() { machine.up = false; return err("gone", { goneReason: "provider_deleted" }); } };
  const command = shell(one, "command");
  void command.catch(() => {});
  await until(() => seen.sent.some(([, method]) => method === "process.read"));
  for (let n = 0; n < 3 && seen.created.length === 1; n++) await call(...STAT);
  // The other command is still at work when anything more of the lost one would arrive.
  one.machines.get("c2").hold = (method) => (method === "process.read" ? pause(80) : undefined);
  const other = await shell(one, "other");
  assert.deepEqual([other.code, other.stdout.toString()], [0, "out"]);
  await assert.rejects(command, /The call may have run in part, and it was not run again/);
  const sent = seen.sent.filter(([on, method]) => on === "c2" && method.startsWith("process."));
  assert.deepEqual([sent.filter(([, method]) => method === "process.start").length, sent.filter(([, method]) => method === "process.signal")], [1, []]);
  await answer.release();
});

for (const lost of ["at once", "later"]) test(`a second call that the model gave the id of one whose computer was lost ${lost}: it is not that call, and is served like any other`, async (t) => {
  const { seen, answer, again, client, machine } = await claim(t);
  const send = () => again("call_0", () => client.call(...START));
  machine.hold = () => new Promise(() => {});
  if (lost === "at once") {
    machine.hold = undefined;
    machine.computer.overrides["process.start"] = { get result() { machine.up = false; return err("gone", { goneReason: "provider_deleted" }); } };
  }
  const first = send();
  await until(() => startsOn(seen, "c1") === 1);
  if (lost === "later") machine.cut();
  await tells(first, lost === "at once" ? RAN : WAS_CUT);
  // Its id sent something, so where it is the one to be told, it does not hear that it did not run.
  if (lost === "later") await tells(send(), RAN);
  assert.deepEqual(seen.created, ["c1"]);
  assert.equal((await send()).ok, true);
  assert.deepEqual([seen.created, startsOn(seen, "c2")], [["c1", "c2"], 1]);
  await answer.release();
});

for (const [what, inFlight] of [["is cut", true], ["finds the connection dead", false]]) test(`two calls under one id, the first answered whole, the second ${what}, its computer lost: none hears that it did not run, and the next one runs once`, async (t) => {
  const { seen, answer, again, client, machine } = await claim(t);
  const send = () => again("call_0", () => client.call(...START));
  assert.equal((await send()).ok, true);
  if (inFlight) {
    machine.hold = () => new Promise(() => {});
    const second = send();
    await until(() => startsOn(seen, "c1") === 2);
    machine.cut();
    await tells(second, WAS_CUT);
    await until(() => seen.released.length === 1);
  } else machine.cut();
  // This one sent nothing itself, but its id did: in doubt, it may have run.
  await tells(send(), RAN);
  assert.deepEqual([seen.created, startsOn(seen, "c1")], [["c1"], inFlight ? 2 : 1]);
  assert.equal((await send()).ok, true);
  assert.deepEqual([seen.created, startsOn(seen, "c2")], [["c1", "c2"], 1]);
  await answer.release();
});

test("two calls that come after a loss, at once: one is told that it did not run, the other runs in the new computer", async (t) => {
  const { seen, answer, call, machine } = await claim(t);
  machine.hold = () => new Promise(() => {});
  const cut = call(...RUN);
  await until(() => seen.sent.length === 1);
  machine.cut();
  await tells(cut, WAS_CUT);
  await until(() => seen.released.length === 1);
  const both = await Promise.all([call(...START), call(...START)]);
  assert.deepEqual(both.map((one) => one.ok).sort(), [false, true]);
  assert.match(both.find((one) => !one.ok).error.message, NOT_RUN);
  assert.equal(startsOn(seen, "c2"), 1);
  await answer.release();
});

for (const [where, inside] of [["in the run's own process", (work) => work()], ["behind the ledger it carried to its runner", (work) => withinCarried(carriedLedger(), work, { over: (child) => child })]]) {
  /** One call of the main conversation's (`whose` undefined) or of a sub-agent's. */
  const callsOf = (client) => {
    let calls = 0;
    return (whose, method = STAT) => bookedIn({ call: `call-${++calls}`, ...(whose === undefined ? {} : { conversation: whose }), pause: async () => {} }, () => inside(() => client.call(...method)));
  };
  const sentTo = (seen, id) => seen.sent.filter(([on]) => on === id).length;

  test(`a computer lost and replaced, ${where}: each conversation that worked on it is told before anything of its own runs on the new one, once; one that never did is not`, async (t) => {
    const { seen, answer, client, machine } = await claim(t);
    const call = callsOf(client);
    for (const whose of [undefined, "a", "b"]) assert.equal((await call(whose)).ok, true);
    const before = seen.sent.length;
    machine.hold = () => new Promise(() => {});
    const cut = call("a", RUN);
    await until(() => seen.sent.length === before + 1);
    machine.cut();
    await tells(cut, WAS_CUT);
    await until(() => seen.released.length === 1);
    const told = await call(undefined);
    await tells(told, NOT_RUN);
    assert.equal((await call(undefined)).ok, true, "the main conversation goes on");
    for (const whose of ["a", "b"]) {
      const sent = sentTo(seen, "c2");
      const said = await call(whose, START);
      assert.deepEqual([said, sentTo(seen, "c2") - sent], [told, 0], `${whose}: told as the first was, and nothing sent`);
      assert.equal((await call(whose, START)).ok, true, `${whose}: once`);
    }
    assert.equal((await call("c", START)).ok, true, "one that starts on the new computer");
    for (const whose of [undefined, "a", "b", "c"]) assert.equal((await call(whose)).ok, true);
    assert.deepEqual(seen.created, ["c1", "c2"]);
    await answer.release();
  });

  test(`two conversations' calls at work on a computer as it is lost, ${where}: each is told by its own call, and goes on with its next`, async (t) => {
    const { seen, answer, client, machine } = await claim(t);
    const call = callsOf(client);
    machine.hold = () => new Promise(() => {});
    const both = [call(undefined, RUN), call("a", RUN)];
    await until(() => seen.sent.length === 2);
    machine.connect = err("gone", { goneReason: "provider_deleted" });
    machine.cut();
    for (const one of both) await tells(one, RAN);
    for (const whose of ["a", undefined]) assert.equal((await call(whose)).ok, true, "told already");
    assert.deepEqual(seen.created, ["c1", "c2"]);
    await answer.release();
  });
}

for (const how of ["park", "leave"]) test(`a computer lost and replaced, then kept for the next claim (${how}): there too each conversation that was not told yet is told first, once, however many claims later`, async (t) => {
  const one = await claim(t);
  const { seen, store, claimAt, machine } = one;
  let calls = 0;
  let { held } = one;
  const callOn = ({ computer: { computer: { client } } }) => (whose, method = STAT) => bookedIn({ call: `call-${++calls}`, ...(whose === undefined ? {} : { conversation: whose }), pause: async () => {} }, () => client.call(...method));
  const nextAfter = async (answer) => {
    await answer.settle();
    assert.equal(await answer[how](how === "park" ? "person" : undefined), true);
    await store.release(held);
    held = await store.claim("run-1", "runner", { leaseMs: 3_600_000 });
    return claimAt(held.epoch);
  };
  const first = callOn(one.answer);
  for (const whose of [undefined, "a", "b", "c"]) assert.equal((await first(whose)).ok, true);
  machine.connect = err("gone", { goneReason: "provider_deleted" });
  machine.cut();
  await tells(first("a"), NOT_RUN);
  assert.equal((await first("a", START)).ok, true, "it goes on, on the new one");

  const second = await nextAfter(one.answer);
  const next = callOn(second);
  assert.deepEqual(seen.created, ["c1", "c2"], "the new one, taken back");
  for (const whose of [undefined, "b"]) {
    const sent = seen.sent.length;
    await tells(next(whose, START), NOT_RUN);
    assert.equal(seen.sent.length, sent, "nothing sent");
    assert.equal((await next(whose, START)).ok, true, "once");
  }
  for (const whose of ["a", "d"]) assert.equal((await next(whose)).ok, true, "told already, or never on the one before");

  const third = await nextAfter(second);
  const last = callOn(third);
  for (const whose of [undefined, "a", "b", "d"]) assert.equal((await last(whose)).ok, true);
  await tells(last("c"), NOT_RUN);
  assert.equal((await last("c")).ok, true);
  assert.deepEqual([seen.created, seen.released], [["c1", "c2"], ["c1"]]);
  await third.release();
});

for (const [where, inside] of [["in the run's own process", (work) => work()], ["behind the ledger it carried to its runner", (work) => withinCarried(carriedLedger(), work, { over: (child) => child })]])
  for (const lost of [true, false]) test(`a paid request of a tool call whose computer is then ${lost ? "lost" : "cut off"}, ${where}: held once and settled once, and nothing the call still sends books it again`, async (t) => {
    const { seen, answer, call, client, machine } = await claim(t);
    const [held, settled] = [[], []];
    const paid = { admit: async (request) => void held.push(request.call), settle: async (_id, usd) => void settled.push(usd) };
    const fee = parallelSearchFee(10);
    if (lost) machine.computer.overrides["process.start"] = { get result() { machine.up = false; return err("gone", { goneReason: "provider_deleted" }); } };
    else machine.hold = () => new Promise(() => {});
    const command = bookedIn({ call: "command", paid, pause: async () => {} }, () => inside(async () => {
      await paidRequest(fee, async () => ({ billed: true }));
      const began = await client.call(...START);
      await client.call("process.signal", { id: "p1", signal: "KILL" });
      return began;
    }));
    await until(() => startsOn(seen, "c1") === 1);
    if (!lost) machine.cut();
    await tells(command, lost ? RAN : WAS_CUT);
    if (!lost) await tells(call(...STAT), NOT_RUN);
    assert.equal((await call(...STAT)).ok, true);
    assert.deepEqual([held, settled, seen.created], [["command"], [fee.usd], ["c1", "c2"]]);
    await answer.release();
  });

for (const [where, inside] of [["in the run's own process", (work) => work()], ["behind the ledger it carried to its runner", (work) => withinCarried(carriedLedger(), work, { over: (child) => child })]])
  for (const found of ["by a call it cut", "after the call before it was answered"]) test(`a tool call that is the one told of a loss, found ${found}, ${where}: it did not run, and the call after it does`, async (t) => {
    const one = await claim(t);
    const { seen, answer, call, client, machine } = one;
    const [asked, held, settled] = [[], [], []];
    const paid = { admit: async (request) => void held.push(request.call), settle: async (_id, usd) => void settled.push(usd) };
    const fee = parallelSearchFee(10);
    // A tool that needs a file of the computer's first, and sends its request only once it has it.
    const paidTool = (id) => bookedIn({ call: id, paid, pause: async () => {} }, () => inside(async () => {
      const file = await client.call(...STAT);
      if (file.ok) await paidRequest(fee, async () => (asked.push(id), { billed: true }));
      return file;
    }));
    if (found === "by a call it cut") {
      machine.hold = () => new Promise(() => {});
      const cut = call(...RUN);
      await until(() => seen.sent.length === 1);
      machine.cut();
      await tells(cut, WAS_CUT);
      await until(() => seen.released.length === 1);
    } else {
      const ran = await endedByItsLimit(one, true);
      assert.deepEqual([ran.timedOut, machine.up], [true, false]);
    }
    await tells(paidTool("told"), NOT_RUN);
    assert.deepEqual([asked, held, settled, seen.created], [[], [], [], ["c1"]]);
    assert.equal((await paidTool("after")).ok, true);
    assert.deepEqual([asked, held, settled, seen.created], [["after"], ["after"], [fee.usd], ["c1", "c2"]]);
    await answer.release();
  });

test("a call outside the run's tool calls takes nothing, a script's next step is told, and the one after it runs", async (t) => {
  const { seen, answer, call, client, machine } = await claim(t);
  machine.hold = () => new Promise(() => {});
  const cut = call(...RUN, undefined, "script/1");
  await until(() => seen.sent.length === 1);
  machine.cut();
  await tells(cut, WAS_CUT);
  await until(() => seen.released.length === 1);
  assert.equal((await client.call("process.list", {})).ok, false, "the run's end");
  assert.deepEqual(seen.created, ["c1"]);
  await tells(call(...STAT, undefined, "script/2"), NOT_RUN);
  assert.equal((await call(...STAT, undefined, "script/3")).ok, true);
  await answer.release();
});

for (const [who, script, inner] of [
  ["a script", [{ call: "codemode", args: { script: "for (let n = 0; n < 3; n++) await tools.command({}); return 'done';" } }, { say: "done" }], []],
  ["a subagent", [{ call: "subagent", args: { prompt: "Run it three times.", tools: ["command"] } }, { say: "done" }], [{ call: "command" }, { call: "command" }, { call: "command" }, { say: "done" }]],
]) for (const lost of ["at once", "later"]) test(`${who} whose first command loses the computer ${lost} goes on: its commands are calls of their own, the loss is told once and the next command runs in the new computer`, { timeout: 60_000 }, async (t) => {
  const { seen, answer, client, machine } = await claim(t);
  if (lost === "at once") machine.computer.overrides["process.start"] = { get result() { machine.up = false; return err("gone", { goneReason: "provider_deleted" }); } };
  else machine.hold = () => (setImmediate(() => machine.cut()), new Promise(() => {}));
  const [said, calls, executions] = [[], new Set(), new Set()];
  const command = { name: "command", replaySafe: false, run: async () => {
    calls.add(paidCallId());
    executions.add(callExecution());
    const one = await client.call(...START);
    said.push(one.ok ? "ran" : one.error.message);
    return said.at(-1);
  } };
  const [own, child] = [scriptedOrigin(script), scriptedOrigin(inner)];
  const fetch = (url, init) => (JSON.stringify(JSON.parse(String(init.body)).system ?? "").includes("You are a subagent.") ? child : own)(url, init);
  const native = [subagentTool({ granted: ["command"], sessionNames: () => ["command"], tier: () => ({ why: "none here" }) })];
  const { row } = await capRun(t, { script, specOf: () => piAdapterSpec({ script, tools: { command }, hooks: quiet }, { fetch, native }), runCap: { capUsd: () => undefined, modelOf: () => undefined } });
  assert.equal(row.state, "ended", JSON.stringify(row.summary));
  assert.equal(said.length, 3, JSON.stringify(said));
  assert.match(said[0], lost === "at once" ? RAN : WAS_CUT);
  if (lost === "at once") assert.equal(said[1], "ran");
  else assert.match(said[1], NOT_RUN);
  assert.equal(said[2], "ran");
  assert.deepEqual([calls.size, executions.size, executions.has(undefined), seen.created], [3, 3, false, ["c1", "c2"]]);
  await answer.release();
});

test("a shell command cut whose connection comes back: its KILL goes out, once, and the next call hears of no loss", async (t) => {
  const one = await claim(t);
  const { seen, answer, call, machine } = one;
  machine.hold = (method) => (method === "process.read" ? new Promise(() => {}) : undefined);
  const command = shell(one, "command");
  await until(() => seen.sent.some(([, method]) => method === "process.read"));
  machine.cut();
  await assert.rejects(command, /connection to the computer was cut while this call ran/);
  machine.hold = undefined;
  machine.up = true;
  assert.equal((await call(...STAT)).ok, true);
  await until(() => seen.sent.some(([, method]) => method === "process.signal"));
  assert.equal(seen.sent.filter(([, method]) => method === "process.signal").length, 1);
  assert.deepEqual([seen.created, seen.released], [["c1"], []]);
  await answer.release();
});

for (const [what, goneReason, words] of [["there was no connection", "not_connected", NOT_RUN], ["gone, and no more", undefined, WAS_CUT]])
  test(`a start whose connection answers ${what}: ${goneReason ? "nothing was sent, so it did not run" : "it may have been sent, so it may have run in part"}`, async (t) => {
    const { seen, answer, call, machine } = await claim(t);
    // The machine is out of reach from that answer on.
    machine.computer.overrides["process.start"] = { get result() { machine.up = false; return err("gone", goneReason ? { goneReason } : {}); } };
    await tells(call(...START, undefined, "command"), words);
    assert.equal(startsOn(seen, "c1"), 1);
    if (!goneReason) await tells(call(...STAT, undefined, "command"), RAN);
    assert.deepEqual(seen.created, ["c1"]);
    await answer.release();
  });
