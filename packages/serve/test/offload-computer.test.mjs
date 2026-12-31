// A run's second computer (workspace/offload-computer.ts): made beside the run's own for one heavy command, under the
// same run's rows, ledger and cap, and let go whatever ends the command, the claim, the runner or the run. A vendor's
// account and a ledger are fakes; the store is real.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { claimOf, computersOf, heldBy, ledgerOf, PRICES, ROLE, started, stretches, until, usd, vendor } from "./offload-support.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { storeOn, T0 } from "./store-helpers.mjs";

const { apartFromOffload, letGoLeft, OFFLOAD_LAND_MS, OFFLOAD_LEFT_MS, OFFLOAD_LIFE_MS, sweepOffload } = await import("../dist/workspace/offload-computer.js");
const { startJanitor } = await import("../dist/workspace/computer-janitor.js");
const { computeMeter } = await import("../dist/compute-cost.js");
const { intervalWrites } = await import("../dist/workspace/computer-intervals.js");
const { runEndComputers } = await import("../dist/workspace/run-end-computers.js");
const { computeLinesOf, runUsageOverStore, usageLinesOf } = await import("../dist/run-usage.js");
const { archilWorkspace, serverIdOf } = await import("../dist/workspace/index.js");
const { boxDevImageRef, releaseOlder, runLabels } = await import("@parcha/agentrun-computer");

const { toolsView } = await import("../dist/tools.js");

const MINUTE = 60_000;
/** What main served for these reads (the last digit too) before a run could have a second computer. */
const SERVED_BEFORE = {
  over: ['["modal","vcpu",9703.2209,0,"estimate",0.097032209]', '["modal","memory",16722.00293,0,"estimate",0.033444005859]'],
  unbooked: [
    '["modal","vcpu",2098.7639,2098.7639,"unpriced",null,0]', '["modal","memory",3616.895508,3616.895508,"unpriced",null,0]',
    '["modal","vcpu",7604.457,7604.457,"unpriced",null,0]', '["modal","memory",13105.107422,13105.107422,"unpriced",null,0]',
  ],
  part: [
    '["modal","vcpu",2098.7639,873.089006,"unpriced",null,0]', '["modal","memory",3616.895508,1504.634087,"unpriced",null,0]',
    '["modal","vcpu",7604.457,3163.465794,"unpriced",null,0]', '["modal","memory",13105.107422,5451.744819,"unpriced",null,0]',
    '["daytona","vcpu",2098.7639,2098.760052,"unpriced",null,0]', '["daytona","memory",3616.895508,3616.888877,"unpriced",null,0]',
    '["daytona","vcpu",8101.2582,8101.243348,"unpriced",null,1]', '["daytona","memory",13961.267578,13961.241983,"unpriced",null,1]',
  ],
  rounded: 1631.492187,
};
/** A store with one run held by a runner at epoch 1 (`holds`: moved by a test), a clock, a vendor and a ledger. */
async function setUp(t, { cap, on, epoch = 1 } = {}) {
  const { store: real } = await storeOn(t);
  await started(real);
  const holds = { "run-1": { epoch, runner: `runner-${epoch}` } };
  const clock = { at: T0 };
  const account = vendor(on);
  const run = ledgerOf(cap);
  const lines = [];
  const time = stretches();
  const store = heldBy(real, holds);
  const claim = (options = {}) => claimOf(store, account, { epoch: holds["run-1"].epoch, ledger: run.ledger, clock, lines, ...options, env: { ...PRICES, ...options.env }, more: { ...(options.more ?? {}), compute: { ledger: run.ledger, env: { ...PRICES, ...options.env }, every: time.every } } });
  const rows = () => store.computerIntervals.forRun("run-1");
  const left = (more = {}) => ({ store, computers: computersOf(account), env: {}, sealKey: randomBytes(32), now: () => clock.at, log: (line) => lines.push(line), ...more });
  return { store, real, holds, clock, account, run, lines, time, claim, rows, left };
}
/** Once `check` holds, with setTimeout stopped: 10 s of the real clock, never a number of turns, which are over in
 *  milliseconds, before a database apart from this process has answered. */
const turns = async (check) => {
  for (const from = performance.now(); performance.now() - from < 10_000 && !(await check()); ) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(await check());
};
const gone = (one) => turns(async () => one.account.machines.size === 0 && (await one.rows()).every((row) => row.endedAt !== null));
const taken = async (claim, size = 4) => {
  const got = await claim.offload.take(size);
  assert.equal(got.ok, true, got.words);
  return got.computer;
};

test("it is made with its size, the provider's own longest life of 60 minutes and a label of its own, and its row stands before the create", async (t) => {
  const seen = [];
  const one = await setUp(t, { on: { create: async (make) => (seen.push(...(await one.rows())), make({ cpus: 16, memoryMb: 65_536 })) } });
  const claim = await one.claim();
  await taken(claim, 16);
  assert.equal(seen.length, 1, "a row says one is being made");
  assert.match(seen[0].providerId, /^making:.*#1#offload-1$/);
  const [spec] = one.account.specs();
  assert.deepEqual([spec.cpus, spec.memoryMb, spec.lifetimeMs, spec.network], [16, 65_536, 60 * MINUTE, "none"]);
  assert.deepEqual(spec.labels, { ...runLabels("run-1", 1, await serverIdOf(one.store), (await one.store.runs.get("run-1")).startedAt), [ROLE]: "offload" });
  assert.deepEqual((await one.rows()).map((row) => [row.provider, row.providerId, row.kind, row.cpus, row.endedAt]), [["modal", "sb-1", "offload", 16, null]], "then the row is its computer's");
  assert.deepEqual(await claim.offload.take(4), { ok: false, words: "The run has a second computer already: one at a time." });
  one.clock.at += MINUTE;
  assert.equal(await claim.offload.letGo("done"), true);
  assert.equal(one.account.machines.size, 0);
  assert.equal((await one.rows())[0].endedAt, T0 + MINUTE);
  assert.equal((await claim.offload.take(4)).ok, true, "another may follow it");
  await claim.release();
  assert.equal(one.account.machines.size, 0, "the claim's release lets it go");
});

test("it reaches what the run's launch says, or nothing: never this server's setting of the moment", async (t) => {
  const one = await setUp(t);
  const { computerSpecOf } = await import("../dist/workspace/index.js");
  const spec = computerSpecOf({ AGENTRUN_BOX_ALLOW: "now.example" });
  const listed = await one.claim({ boxAllow: ["then.example"], more: { spec } });
  await taken(listed);
  await listed.release();
  const unsaid = await one.claim({ boxAllow: undefined, more: { spec } });
  await taken(unsaid);
  await unsaid.release();
  assert.deepEqual(one.account.specs().map((made) => made.network), [{ allow: ["then.example"] }, "none"]);
});

test("a run with a network rule: its second computer has the same one, or none is made where its provider can't hold it", async (t) => {
  const forms = { now: ["none", "open", "allow"] };
  const one = await setUp(t);
  const can = one.account.provider.capabilities;
  one.account.provider.capabilities = () => ({ ...can(), network: forms.now });
  const { computerSpecOf } = await import("../dist/workspace/index.js");
  const spec = computerSpecOf({ AGENTRUN_BOX_ALLOW: "now.example" });
  const rules = [[{ boxAllow: ["then.example"] }, { allow: ["then.example"] }], [{ boxAllow: "none" }, "none"], [{ boxAllow: ["then.example"], launch: { egress: "open" } }, "open"], [{ boxAllow: "none", launch: { egress: "open" } }, "none"]];
  for (const [rule] of rules) {
    const claim = await one.claim({ ...rule, more: { spec } });
    await taken(claim);
    await claim.release();
  }
  assert.deepEqual(one.account.specs().map((made) => made.network), rules.map(([, network]) => network));
  // An open network alone holds neither a list of hosts nor none at all.
  forms.now = ["open"];
  for (const boxAllow of [["then.example"], "none"]) {
    const got = await (await one.claim({ boxAllow, more: { spec } })).offload.take(4);
    assert.deepEqual(got, { ok: false, words: "No second computer could be made." }, String(boxAllow));
  }
  assert.equal(creates(one), rules.length, "none is asked of the provider");
  assert.equal((await one.rows()).length, rules.length);
});

test("the run's own computer and its second one at once: both billed whole, and the usage lines are the charge", async (t) => {
  const one = await setUp(t);
  const written = intervalWrites(one.store, () => {}, () => one.clock.at);
  const own = computeMeter({ env: PRICES, ledger: one.run.ledger, booked: written.booked, owed: written.owed, now: () => one.clock.at, every: one.time.every, log: () => {} });
  const small = { cpus: 2, memoryMb: 4096, gpuType: null, gpuCount: null, diskGb: null };
  await written.opened("daytona", "own-1", "run-1", "sandbox", small);
  own.start("daytona", "own-1", small);
  one.clock.at += MINUTE;
  const claim = await one.claim();
  await taken(claim, 8);
  await until(() => one.run.holds.size === 2, "both hold their next stretch");
  assert.ok(Math.abs(one.run.held() - usd(2, 4, 300) - usd(8, 32, 300)) < 1e-6, "the cap counts both, each at its own size and price");
  one.clock.at += 2 * MINUTE;
  await claim.offload.letGo("done");
  one.clock.at += MINUTE;
  await own.stop("daytona", "own-1");
  await written.ended("daytona", "own-1");
  assert.ok(Math.abs(one.run.spent() - usd(2, 4, 240) - usd(8, 32, 120)) < 1e-9, `both whole: ${one.run.spent()}`);
  assert.equal(one.run.holds.size, 0, "nothing stays held");
  const at = { attempt: null, billable: null };
  const lines = computeLinesOf(await one.rows(), one.clock.at, new Map(), (from, to) => [{ at, ms: to - from }]);
  const rate = { vcpu: 0.00001, memory: 0.000002 };
  const priced = lines.reduce((sum, line) => sum + line.quantity * rate[line.resource], 0);
  assert.ok(Math.abs(priced - one.run.spent()) < 1e-9, "the lines' quantities at their prices are what the ledger booked");
  assert.deepEqual(lines.map((line) => [line.provider, line.resource, line.quantity, line.unheld_quantity]).sort(), [["daytona", "memory", 960, 0], ["daytona", "vcpu", 480, 0], ["modal", "memory", 3840, 0], ["modal", "vcpu", 960, 0]]);
});

test("a run with no cap: an hour of 16 processors goes through, its whole time booked", async (t) => {
  const one = await setUp(t, { cap: Infinity });
  const claim = await one.claim();
  const computer = await taken(claim, 16);
  for (let at = 0; at < 12; at++) {
    one.clock.at += 5 * MINUTE;
    const booked = one.run.booked.length;
    if (at < 11) {
      one.time.tick();
      await until(() => one.run.booked.length > booked, "the stretch is booked");
    }
  }
  assert.equal(computer.gone.aborted, false);
  await claim.offload.letGo("done");
  assert.ok(Math.abs(one.run.spent() - usd(16, 64, 3600)) < 1e-6, `${one.run.spent()}`);
});

test("a program that takes all it can get for the whole hour costs no more than its host was asked to allow, though the provider gave more; one given less is billed less", async (t) => {
  const disk = { AGENTRUN_COMPUTE_USD_PER_DISK_GB_MONTH_MODAL: "10" };
  for (const [given, billed] of [[{ cpus: 32, memoryMb: 131_072, diskGb: 512 }, [16, 64]], [{ cpus: 8, memoryMb: 32_768 }, [8, 32]]]) {
    const one = await setUp(t, { cap: Infinity, on: { create: async (make) => make(given) } });
    let asked;
    const claim = await one.claim({ env: disk });
    assert.equal((await claim.offload.take(16, undefined, { ask: async (of) => void (asked = of), ended() {} })).ok, true);
    for (let at = 1; at <= 13; at++) {
      one.clock.at = T0 + at * 5 * MINUTE;
      one.time.tick();
      await until(async () => (await one.rows())[0].bookedMs === Math.min(at * 5, 60) * MINUTE, "the stretch is booked");
    }
    await claim.offload.letGo("done");
    assert.ok(one.run.spent() <= usd(asked.cpus, asked.memory_mb / 1024, asked.max_seconds) + 1e-9, `${one.run.spent()}`);
    assert.ok(Math.abs(one.run.spent() - usd(...billed, 3600)) < 1e-6, `${one.run.spent()}`);
    assert.deepEqual((await usageOf(one)).map((line) => line.slice(1, 3)), [["vcpu", billed[0] * 3600], ["memory", billed[1] * 3600]]);
    await claim.release();
  }
});

test("no time past its 60 minutes is billed: a silent step from minute 58 on books 2 minutes, and its dollars are its quantity's", async (t) => {
  const one = await setUp(t, { cap: Infinity });
  const claim = await one.claim();
  await taken(claim, 16);
  for (const [at, minutes] of [[58, 58], [63, 60]]) {
    one.clock.at = T0 + at * MINUTE;
    one.time.tick();
    await until(async () => (await one.rows())[0].bookedMs === minutes * MINUTE, `${minutes} minutes are booked`);
  }
  await until(() => one.run.held() === 0, "nothing is held for a stretch past them");
  one.clock.at = T0 + 65 * MINUTE;
  await claim.offload.letGo("done");
  assert.deepEqual((await one.rows()).map((row) => [row.endedAt, row.bookedMs]), [[T0 + 60 * MINUTE, 60 * MINUTE]]);
  const lines = await usageOf(one);
  assert.deepEqual(lines.map((line) => line.slice(1, 4)), [["vcpu", 16 * 3600, 0], ["memory", 64 * 3600, 0]]);
  for (const [n, price] of [usd(1, 0, 1), usd(0, 1, 1)].entries()) assert.ok(Math.abs(lines[n][5] - lines[n][2] * price) < 1e-6);
});

test("a next stretch the cap has no room for lets the second computer go, and the run is not paused", async (t) => {
  const one = await setUp(t, { cap: usd(4, 16, 300) + 1e-6 });
  const claim = await one.claim();
  const second = await taken(claim);
  one.clock.at += 5 * MINUTE;
  one.time.tick();
  await until(() => one.account.machines.size === 0, "it is let go");
  assert.equal(second.gone.aborted, true);
  assert.match(second.gone.reason.message, /spend cap has no room/);
  assert.deepEqual(one.run.paused, [], "the run goes on");
  assert.ok(Math.abs(one.run.spent() - usd(4, 16, 300)) < 1e-9);
});

test("let go at the cap, its end waits for no time to pass: its last time is booked, its row closed and the host told its billed seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const one = await setUp(t, { cap: usd(4, 16, 300) + 1e-6 });
  const claim = await one.claim();
  const told = [];
  assert.equal((await claim.offload.take(4, undefined, { ask: async () => undefined, ended: (...said) => told.push(said) })).ok, true);
  one.clock.at += 5 * MINUTE;
  one.time.tick();
  // The timers never move: an end that waited for its own meter's step would never come.
  await turns(() => told.length > 0);
  assert.deepEqual(told, [["modal", 300]]);
  assert.deepEqual((await one.rows()).map((row) => [row.bookedMs, row.endedAt]), [[5 * MINUTE, T0 + 5 * MINUTE]]);
  assert.deepEqual([one.account.machines.size, one.run.held()], [0, 0]);
  assert.ok(Math.abs(one.run.spent() - usd(4, 16, 300)) < 1e-9);
});

test("the run's own next stretch goes before the second computer's: with room for one, the second goes and the run stays", async (t) => {
  const one = await setUp(t, { cap: usd(4, 16, 300) + usd(2, 4, 300) + usd(2, 4, 100) });
  // The claim's own meter, as computerForClaim gets its ledger.
  const { besideOffload } = await import("../dist/workspace/offload-computer.js");
  const claim = await one.claim();
  const deps = besideOffload({ providers: {}, compute: { ledger: one.run.ledger, env: PRICES } }, () => claim.offload);
  const ownTime = stretches();
  const meter = computeMeter({ env: PRICES, ledger: deps.compute.ledger, now: () => one.clock.at, every: ownTime.every, log: () => {} });
  meter.start("daytona", "own-1", { cpus: 2, memoryMb: 4096, gpuType: null, gpuCount: null, diskGb: null });
  await until(() => one.run.holds.size === 1, "its own stretch is held");
  one.clock.at += 4 * MINUTE;
  await taken(claim);
  one.clock.at += MINUTE;
  ownTime.tick();
  await until(() => one.account.machines.size === 0, "the second computer is let go");
  await until(() => one.run.holds.size === 1, "the own next stretch is held");
  assert.deepEqual(one.run.paused, [], "the run was not paused for want of room the second computer held");
  one.run.state.cap = 0;
  one.clock.at += 5 * MINUTE;
  ownTime.tick();
  await until(() => one.run.paused.length === 1, "with no second computer to let go, a refusal pauses the run as ever");
  await meter.stopAll();
});

test("no room under the cap, no price here, or no ledger: refused in words, and nothing is asked of the provider", async (t) => {
  const one = await setUp(t, { cap: 0.0001 });
  const poor = await (await one.claim()).offload.take(16);
  assert.match(poor.words, /No second computer was made: the run's cap has no room.*\nneeds_usd=0.0864 spent_usd=0 least_cap_usd=0.0864$/, "with what was missing");
  one.run.state.cap = 100;
  const unpriced = await (await one.claim({ env: { AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_MODAL: "" } })).offload.take(16);
  assert.equal(unpriced.words, "This server has no price for a second computer of 16 processors, so none was made.");
  const unbilled = await (await claimOf(one.store, one.account, { clock: one.clock })).offload.take(4);
  assert.match(unbilled.words, /could not be billed here/);
  assert.deepEqual(one.account.names(), []);
  assert.deepEqual([await one.rows(), one.run.held()], [[], 0]);
});

test("a refused create leaves no row, no hold and no computer; one whose answer was lost keeps its row until it is known", async (t) => {
  const answers = [{ ok: false, error: { code: "limit", message: "no more" } }, { ok: false, error: { code: "timeout", message: "no answer" } }];
  const one = await setUp(t, { on: { create: async () => answers.shift() } });
  const claim = await one.claim();
  assert.deepEqual(await claim.offload.take(4), { ok: false, words: "The provider could not start a second computer." });
  assert.deepEqual([await one.rows(), one.run.held()], [[], 0]);
  assert.equal((await claim.offload.take(4)).ok, false);
  assert.deepEqual([(await one.rows()).length, one.run.held()], [1, 0]);
});

test("it starts from the dev box image of this version", async (t) => {
  const one = await setUp(t);
  const claim = await one.claim();
  await taken(claim, 4);
  assert.equal(one.account.specs()[0].image, boxDevImageRef());
  await claim.release();
});

const NO_IMAGE = { ok: false, error: { code: "vendor", message: "the image could not be made", noImage: true } };

test("the dev box image can't be had: it starts from the provider's plain one, in the same row and with the same hold, and its answer says what is missing", async (t) => {
  const answers = [NO_IMAGE];
  const seen = [];
  const one = await setUp(t, { on: { create: async (make) => (seen.push([(await one.rows()).length, one.run.held()]), answers.shift() ?? make()) } });
  const claim = await one.claim();
  const computer = await taken(claim, 4);
  assert.match(computer.note, /started from the plain one: .* no compilers, Go, pnpm/);
  assert.deepEqual(one.account.specs().map((spec) => spec.image), [boxDevImageRef(), "agentrun/computer:prepared"]);
  const [first, second] = one.account.calls.filter(([name]) => name === "create").map(([, , context]) => context.requestId);
  assert.equal(first, second);
  assert.equal(seen[0][0], 1);
  assert.ok(seen[0][1] > 0);
  assert.deepEqual(seen[1], seen[0]);
  assert.deepEqual((await one.rows()).map((row) => [row.providerId, row.endedAt]), [["sb-1", null]]);
  await claim.release();
  assert.deepEqual([one.account.machines.size, one.run.held()], [0, 0]);
  const next = await one.claim();
  assert.equal((await taken(next, 4)).note, undefined);
  await next.release();
});

test("the run is stopped, or its host's yes is too old, once the dev box image could not be had: no second try", async (t) => {
  for (const [then, words] of [["stopped", /^The run was stopped/], ["late", /^The provider could not get the image/]]) {
    const stop = new AbortController();
    const one = await setUp(t, { on: { create: async () => (then === "stopped" ? stop.abort() : (one.clock.at += MINUTE), NO_IMAGE) } });
    const claim = await one.claim();
    assert.match((await claim.offload.take(4, stop.signal)).words, words);
    assert.deepEqual([one.account.specs().length, await one.rows(), one.run.held()], [1, [], 0]);
    await claim.release();
  }
});

test("the run is stopped while the provider never answers what its plain image is: refused in words at once, with no second try and nothing held", async (t) => {
  const stop = new AbortController();
  const one = await setUp(t, { on: { create: async () => NO_IMAGE } });
  let heldThen;
  one.account.provider.prepareImage = () => {
    heldThen = one.run.held();
    setImmediate(() => stop.abort());
    return new Promise(() => {});
  };
  const claim = await one.claim();
  let late;
  const said = await Promise.race([claim.offload.take(4, stop.signal), new Promise((resolve) => (late = setTimeout(resolve, 10_000, "still waiting")))]);
  clearTimeout(late);
  assert.deepEqual(said, { ok: false, words: "The run was stopped before its second computer was made." });
  assert.ok(heldThen > 0);
  assert.deepEqual([one.account.specs().length, await one.rows(), one.run.held()], [1, [], 0]);
  await claim.release();
});

test("no image can be had: refused in words of its own, with no row, no hold and nothing in the way of the next try", async (t) => {
  const answers = [NO_IMAGE, NO_IMAGE];
  const one = await setUp(t, { on: { create: async (make) => answers.shift() ?? make() } });
  const claim = await one.claim();
  assert.deepEqual(await claim.offload.take(4), { ok: false, words: "The provider could not get the image a second computer starts from, so none was made." });
  assert.deepEqual([await one.rows(), one.run.held()], [[], 0]);
  assert.equal((await claim.offload.take(4)).ok, true, "the next try goes through at once");
  await claim.release();
});

/** A claim whose runner is gone in the middle of its create: the machine lands, its answer never comes. */
async function cutInCreate(t) {
  let landed;
  const lands = new Promise((resolve) => (landed = resolve));
  const one = await setUp(t, { on: { create: (make) => (make(), landed(), new Promise(() => {})) } });
  void (await one.claim()).offload.take(4);
  await lands;
  assert.match((await one.rows())[0].providerId, /^making:/);
  assert.equal(one.account.machines.size, 1);
  return one;
}

test("runner lost in the middle of the create, the run's own computer on another provider: the next claim, which only answers, finds it by the provider's list and ends it", async (t) => {
  const one = await cutInCreate(t);
  one.holds["run-1"] = { epoch: 2, runner: "runner-2" };
  const workspace = archilWorkspace(new FakeArchilDisk(), "agents/agent-1/runs/run-1/work", { region: "aws-us-east-1", mountToken: async () => "not-a-token" });
  const claim = await one.claim({ computer: { kind: "sandbox", provider: "archil" }, providers: { archil: async () => vendor().provider }, more: { mode: 2, workspace, settings: { archilRegion: "aws-us-east-1" } } });
  assert.ok(claim.computer.lazy, "the run's own computer starts at its first call of it, which never comes");
  await until(() => one.account.machines.size === 0, "it is let go");
  await until(async () => (await one.rows())[0].endedAt !== null, "its row is ended");
  assert.equal((await one.rows())[0].providerId, "sb-1", "under its provider's own id");
  assert.equal(one.account.calls.find(([name]) => name === "list")[1][ROLE], "offload");
  await claim.release();
});

test("the next claim of a run whose own computer and second one are on the same provider, the second one's delete never answered: it gets its computer and its folder and waits for no answer; the second one's row stays open", async (t) => {
  const isSecond = (id) => one.account.machines.get(id)?.labels[ROLE] === "offload";
  const one = await setUp(t, { on: {
    release: (ref, machines) => (isSecond(ref.id) ? new Promise(() => {}) : (machines.delete(ref.id), { ok: true, value: undefined })),
    // As the provider takes the run's folder over in its create: the run's computers of earlier claims let go first.
    create: async (make, { labels, mount }) => {
      if (!mount) return make();
      const older = await releaseOlder(one.account.provider, "run-1", Number(labels["agentrun.epoch"]), { serverId: await serverIdOf(one.store), leaveStarting: true });
      return older.ok ? make() : older;
    },
  } });
  const workspace = archilWorkspace(new FakeArchilDisk(), "agents/agent-1/runs/run-1/work", { region: "aws-us-east-1", mountToken: async () => "not-a-token" });
  const own = { computer: { kind: "sandbox", provider: "modal" }, more: { mode: 2, workspace, startNow: true, settings: { archilRegion: "aws-us-east-1" } } };
  const first = await one.claim(own);
  await taken(first);
  assert.equal(one.account.machines.size, 2);
  // Its runner is lost here. Nothing moves a timer from now on: what waited for the delete's answer would never come.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  one.holds["run-1"] = { epoch: 2, runner: "runner-2" };
  let next;
  void one.claim(own).then((claim) => (next = claim), (error) => (next = error));
  await turns(() => next !== undefined);
  assert.ok(next.computer, next.message);
  await turns(() => one.account.calls.some(([name, id]) => name === "release" && isSecond(id)));
  const made = one.account.specs().filter((spec) => spec.mount);
  assert.deepEqual(made.map((spec) => spec.labels["agentrun.epoch"]), ["1", "2"]);
  assert.deepEqual(made[1].mount, made[0].mount, "the run's own folder, as the first claim had it");
  const own2 = [...one.account.machines.values()].filter((machine) => machine.labels[ROLE] === undefined);
  assert.deepEqual(own2.map((machine) => machine.labels["agentrun.epoch"]), ["2"], "its own earlier computer is gone, its new one stands");
  assert.equal(one.account.calls.findLast(([name]) => name === "connect")[1], own2[0].id);
  assert.deepEqual((await one.rows()).filter((row) => row.kind === "offload").map((row) => row.endedAt), [null]);
});

test("the run's end lets go of one a lost runner left, on whichever provider the run's own computer is", async (t) => {
  const one = await cutInCreate(t);
  const run = await one.real.runs.get("run-1");
  one.holds["run-1"] = { epoch: 2, runner: null };
  await runEndComputers({ ...one.left(), timeoutMs: 500, retryMs: 5 })({ runId: "run-1", epoch: 1, startedAt: run.startedAt });
  assert.equal(one.account.machines.size, 0);
  assert.notEqual((await one.rows())[0].endedAt, null);
});

test("a run whose runner and whose next claim never come: the janitor ends it once the run is over", async (t) => {
  const one = await cutInCreate(t);
  await sweepOffload(one.left());
  assert.equal(one.account.machines.size, 1, "a run still going keeps its own");
  one.holds["run-1"] = { epoch: 1, runner: null, state: "ended" };
  await sweepOffload(one.left());
  assert.equal(one.account.machines.size, 0);
  assert.notEqual((await one.rows())[0].endedAt, null, "so the run's bill waits for it no longer");

  const other = await cutInCreate(t);
  other.holds["run-1"] = { epoch: 1, runner: null, state: "ended" };
  const janitor = startJanitor(other.left({ log: () => {} }));
  await janitor.first;
  await janitor.close();
  assert.equal(other.account.machines.size, 0, "the server's own janitor does it on its pass");
});

test("a row with no end holds the bill at most 70 minutes, whatever the provider says; what no claim booked is nobody's to pay", async (t) => {
  const one = await setUp(t, { on: { list: async () => ({ ok: false, error: { code: "unreachable", message: "down" } }), release: async () => ({ ok: false, error: { code: "unreachable", message: "down" } }) } });
  const claim = await one.claim();
  await taken(claim);
  one.clock.at += MINUTE;
  await claim.release();
  assert.equal((await one.rows())[0].endedAt, null, "a delete with no answer is no end");
  assert.ok(Math.abs(one.run.spent() - usd(4, 16, 60)) < 1e-9, "billed to the claim's last sign of it");
  one.holds["run-1"] = { epoch: 2, runner: null, state: "ended" };
  one.clock.at = T0 + OFFLOAD_LEFT_MS - 1;
  await sweepOffload(one.left());
  assert.equal((await one.rows())[0].endedAt, null);
  one.clock.at = T0 + OFFLOAD_LEFT_MS;
  await sweepOffload(one.left());
  assert.equal(OFFLOAD_LEFT_MS, 70 * MINUTE);
  assert.deepEqual((await one.rows()).map((row) => [row.endedAt, row.bookedMs]), [[T0 + OFFLOAD_LIFE_MS, MINUTE]]);
  assert.ok(Math.abs(one.run.spent() - usd(4, 16, 60)) < 1e-9, "and nothing more is billed");
});

test("a claim that lost the run sends nothing more, not even an end; the claim that has it does", async (t) => {
  const one = await setUp(t);
  const lost = await one.claim();
  await taken(lost);
  one.holds["run-1"] = { epoch: 2, runner: "runner-2" };
  const before = one.account.calls.length;
  await lost.release();
  assert.deepEqual(one.account.calls.slice(before), [], "nothing sent");
  assert.equal(await letGoLeft(one.left(), { runId: "run-1", below: 2, may: async () => false }), 1);
  assert.deepEqual(one.account.calls.slice(before), [], "nor by a step that may not");
  assert.equal(one.account.machines.size, 1);
  await one.claim();
  await until(() => one.account.machines.size === 0, "the next claim lets it go");
});

test("a claim leaves its own epoch's and another run's alone, and asks nothing where the run has no open row", async (t) => {
  const one = await setUp(t, { epoch: 3 });
  const claim = await one.claim();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(one.account.names(), [], "no row, no question");
  await taken(claim);
  one.account.machines.set("theirs", { id: "theirs", labels: { "agentrun.run": "run-2", [ROLE]: "offload", "agentrun.epoch": "1" } });
  assert.equal(await letGoLeft(one.left(), { runId: "run-1", below: 3, may: async () => true }), 1);
  assert.deepEqual([...one.account.machines.keys()], ["sb-1", "theirs"]);
  await claim.release();
});

test("stopped while it is being made: what lands is let go, and the run's release waits for neither", async (t) => {
  let land;
  const one = await setUp(t, { on: { create: (make) => new Promise((resolve) => (land = () => resolve(make()))) } });
  const claim = await one.claim();
  const taking = claim.offload.take(4);
  await until(() => land !== undefined, "the create is asked");
  const released = claim.release();
  land();
  assert.deepEqual(await taking, { ok: false, words: "The second computer was let go: the run ended or was stopped." });
  await released;
  assert.equal(one.account.machines.size, 0);
  assert.notEqual((await one.rows())[0].endedAt, null);
});

test("letting it go is begun before the run's own save and never holds it up; the park keeps the run's own computer", async (t) => {
  let answer;
  const one = await setUp(t, { on: { release: (ref, machines) => new Promise((resolve) => (answer = () => (machines.delete(ref.id), resolve({ ok: true, value: undefined })))) } });
  const [held] = await one.real.runs.claimMany("runner-1", 1, { leaseMs: 60_000 });
  const own = vendor();
  own.provider.id = "e2b";
  own.provider.attach = async ({ id }) => ({ ok: true, value: { id, name: id, spec: { image: "i", user: "1000:1000", network: "none" } } });
  const claim = await one.claim({ computer: { kind: "desktop", provider: "e2b" }, providers: { e2b: async () => own.provider }, launch: { claim: held } });
  assert.equal(claim.keeps, "desktop");
  await taken(claim);
  const parked = claim.park("shutdown");
  await until(async () => (await one.store.settings.get("computer_kept:run-1")) !== undefined, "the own computer is kept while the second one's end has no answer yet");
  const kept = await one.store.settings.get("computer_kept:run-1");
  assert.deepEqual([kept.provider, kept.kind, kept.id], ["e2b", "desktop", "sb-1"]);
  await until(() => answer !== undefined, "the second one's end is asked");
  answer();
  assert.equal(await parked, true);
  assert.deepEqual([one.account.machines.size, own.machines.size], [0, 1]);
});

test("the run's own computer on the same provider is never taken for the second one, nor the second one for it", async () => {
  const account = vendor();
  const labels = runLabels("run-1", 1);
  await account.provider.create({ labels });
  await account.provider.create({ labels: { ...labels, [ROLE]: "offload" } });
  const ids = async (provider, by) => (await provider.list(by)).value.map((one) => one.ref.id);
  assert.deepEqual(await ids(apartFromOffload(account.provider), labels), ["sb-1"]);
  assert.deepEqual(await ids(account.provider, { ...labels, [ROLE]: "offload" }), ["sb-2"]);
});

test("two on the same provider at once stay two intervals, each with its own size, time and end", async (t) => {
  const one = await setUp(t);
  const written = intervalWrites(one.store, () => {}, () => one.clock.at);
  const own = computeMeter({ env: PRICES, ledger: one.run.ledger, booked: written.booked, owed: written.owed, now: () => one.clock.at, every: one.time.every, log: () => {} });
  const small = { cpus: 2, memoryMb: 4096, gpuType: null, gpuCount: null, diskGb: null };
  await written.opened("modal", "own-1", "run-1", "sandbox", small);
  own.start("modal", "own-1", small);
  const claim = await one.claim();
  await taken(claim, 8);
  one.clock.at += MINUTE;
  await claim.offload.letGo("done");
  one.clock.at += MINUTE;
  await own.stop("modal", "own-1");
  await written.ended("modal", "own-1");
  assert.deepEqual((await one.rows()).map((row) => [row.providerId, row.kind, row.cpus, row.bookedMs, row.endedAt - T0]).sort(), [["own-1", "sandbox", 2, 2 * MINUTE, 2 * MINUTE], ["sb-1", "offload", 8, MINUTE, MINUTE]]);
  assert.ok(Math.abs(one.run.spent() - usd(2, 4, 120) - usd(8, 32, 60)) < 1e-9);
});

const creates = (one) => one.account.names().filter((name) => name === "create").length;

test("a create that timed out and then lands is let go by the same claim, and no second one is made until it is gone", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let land;
  const one = await setUp(t, { on: { create: async (make) => ((land ??= make), { ok: false, error: { code: "timeout", message: "no answer" } }) } });
  const claim = await one.claim();
  assert.equal((await claim.offload.take(4)).ok, false);
  for (let n = 0; n < 2; n++) assert.match((await claim.offload.take(4)).words, /not known to be gone yet/);
  assert.equal(creates(one), 1, "no second create is sent");
  assert.deepEqual((await one.rows()).map((row) => row.endedAt), [null], "one row alone waits");
  land();
  one.clock.at += MINUTE;
  t.mock.timers.tick(MINUTE);
  await gone(one);
  assert.deepEqual((await one.rows()).map((row) => [row.providerId, row.endedAt, row.bookedMs]), [["sb-1", T0 + MINUTE, 0]], "its time is closed; the run never had it, so none is billed");
  assert.equal(one.run.held() + one.run.spent(), 0);
  assert.equal((await claim.offload.take(4)).ok, false);
  assert.equal(creates(one), 2, "the next one is asked for again");
  // This one never lands: its row stands until it no longer can.
  one.clock.at += OFFLOAD_LAND_MS;
  await claim.offload.take(4);
  assert.equal(creates(one), 2, "one list without it is no proof");
  one.clock.at += MINUTE;
  await claim.offload.take(4);
  assert.equal(creates(one), 3);
});

test("a create whose answer was lost: one list without its computer closes nothing, and one seen after it starts the count again; two in a row close its row", async (t) => {
  let land;
  let hidden = true;
  const one = await setUp(t, { on: { create: async (make) => ((land = make), { ok: false, error: { code: "timeout", message: "no answer" } }) } });
  const list = one.account.provider.list;
  one.account.provider.list = async (labels) => (hidden ? (await list(labels), { ok: true, value: [] }) : list(labels));
  assert.equal((await (await one.claim()).offload.take(4)).ok, false);
  const look = async (more = {}) => letGoLeft(one.left(more), { runId: "run-1", startedAt: (await one.real.runs.get("run-1")).startedAt, below: 2, may: async () => true });
  one.clock.at += OFFLOAD_LAND_MS;
  assert.equal(await look(), 1, "the first list that misses it closes nothing");
  assert.equal(await look(), 1, "nor does one a moment later");
  land();
  hidden = false;
  one.account.provider.releaseById = async () => ({ ok: false, error: { code: "timeout", message: "no answer" } });
  one.clock.at += MINUTE;
  assert.equal(await look(), 1, "seen, and its delete not answered");
  hidden = true;
  one.clock.at += MINUTE;
  assert.equal(await look(), 1, "the count starts again: a first miss");
  assert.deepEqual((await one.rows()).map((row) => row.endedAt), [null]);
  one.clock.at += MINUTE;
  assert.equal(await look(), 0, "the second in a row closes it");
  assert.deepEqual(await one.rows(), []);
});

test("a create whose answer was lost: two looks whose lists were asked for at one moment are one miss, however late the second list comes", async (t) => {
  const answers = [];
  const one = await setUp(t, { on: { create: async () => ({ ok: false, error: { code: "timeout", message: "no answer" } }), list: () => new Promise((resolve) => answers.push(() => resolve({ ok: true, value: [] }))) } });
  const taking = (await one.claim()).offload.take(4);
  await until(() => answers.length === 1, "the claim's own look asks for its list");
  answers.shift()();
  assert.equal((await taking).ok, false);
  one.clock.at += OFFLOAD_LAND_MS;
  const looks = [lookAt(one), lookAt(one)];
  await until(() => answers.length === 2, "both ask for their lists");
  answers[0]();
  assert.equal(await looks[0], 1, "the first miss");
  one.clock.at += MINUTE;
  answers[1]();
  assert.equal(await looks[1], 1, "its list is as old as the first one: no second miss");
  const last = lookAt(one);
  await until(() => answers.length === 3, "a later look asks for its own");
  answers[2]();
  assert.equal(await last, 0, "a list asked for a minute after the first closes the row");
  assert.deepEqual(await one.rows(), []);
});

test("a create whose answer was lost: a list asked for before the one that saw its computer counts nothing, however late it comes", async (t) => {
  const computers = [];
  const answers = [];
  const one = await setUp(t, { on: { create: async (make) => (computers.push(make), { ok: false, error: { code: "timeout", message: "no answer" } }) } });
  const list = one.account.provider.list;
  one.account.provider.list = (labels) => new Promise((resolve) => answers.push(async (seen) => resolve(seen ? await list(labels) : { ok: true, value: [] })));
  one.account.provider.releaseById = async () => ({ ok: false, error: { code: "timeout", message: "no answer" } });
  const look = async () => {
    const nth = answers.length;
    const said = lookAt(one);
    await until(() => answers.length > nth, "it asks for its list");
    return async (seen) => (answers[nth](seen), said);
  };
  const taking = (await one.claim()).offload.take(4);
  await until(() => answers.length === 1, "the claim's own look asks for its list");
  answers[0](false);
  assert.equal((await taking).ok, false);
  computers[0]();
  one.clock.at += OFFLOAD_LAND_MS;
  const a = await look();
  one.clock.at += 1_000;
  const b = await look();
  one.clock.at += 1_000;
  assert.equal(await b(true), 1, "seen, and its delete not answered");
  assert.equal(await a(false), 1, "older than the one that saw it");
  one.clock.at += MINUTE;
  assert.equal(await (await look())(false), 1, "the first miss since it was seen");
  one.clock.at += 10_000;
  assert.equal(await (await look())(false), 0, "the second closes its row");
  assert.deepEqual(await one.rows(), []);
});

test("one made and never reached is not billed: nothing booked, held or owed, its usage lines at $0 and the host told 0 s; one that worked is billed from its create's answer, its connecting too", async (t) => {
  let reached = false;
  const ended = [];
  const check = { ask: async () => undefined, ended: (provider, seconds) => ended.push([provider, seconds]) };
  const one = await setUp(t);
  const connect = one.account.provider.connect;
  one.account.provider.connect = async (ref) => {
    one.clock.at += 2 * MINUTE;
    one.time.tick();
    await new Promise((resolve) => setImmediate(resolve));
    return reached ? connect(ref) : { ok: false, error: { code: "unreachable", message: "no answer" } };
  };
  const claim = await one.claim();
  const none = await claim.offload.take(4, undefined, check);
  assert.equal(none.ok, false);
  assert.match(none.words, /could not be reached, so the command was not run\. Its time is not billed to this run\./);
  assert.deepEqual([one.run.spent(), one.run.held(), one.account.machines.size], [0, 0, 0]);
  assert.deepEqual((await one.rows()).map((row) => [row.bookedMs, row.endedAt - row.startedAt]), [[0, 2 * MINUTE]]);
  assert.deepEqual(await usageOf(one), [["modal", "vcpu", 480, 480, "estimate", 0], ["modal", "memory", 1920, 1920, "estimate", 0]]);
  assert.deepEqual(ended, [["modal", 0]]);
  reached = true;
  assert.equal((await claim.offload.take(4, undefined, check)).ok, true);
  one.clock.at += MINUTE;
  await claim.offload.letGo("its command is over");
  assert.ok(Math.abs(one.run.spent() - usd(4, 16, 180)) < 1e-9, `connecting and all: ${one.run.spent()}`);
  assert.equal(one.run.held(), 0);
  assert.deepEqual(ended[1], ["modal", 180]);
});

test("let go while it is being reached: what was held for it goes back at once, and none of its time is billed", async (t) => {
  let answer;
  const one = await setUp(t);
  const connect = one.account.provider.connect;
  one.account.provider.connect = (ref) => new Promise((resolve) => (answer = () => resolve(connect(ref))));
  const claim = await one.claim();
  const taking = claim.offload.take(4);
  await until(() => answer !== undefined, "it is being reached");
  assert.ok(one.run.held() > 0, "its first stretch is held meanwhile");
  one.clock.at += MINUTE;
  await claim.offload.pay("the run is ending");
  assert.equal(one.run.held(), 0);
  answer();
  assert.equal((await taking).ok, false);
  assert.deepEqual([one.run.spent(), one.run.held(), one.account.machines.size], [0, 0, 0]);
  assert.deepEqual((await one.rows()).map((row) => [row.bookedMs, row.endedAt === null]), [[0, false]]);
});

const unreached = (one) => one.lines.filter((line) => line.includes("event=second_computer_unreached")).map((line) => line.replace(/^at=\S+ event=\S+ /, ""));
/** How often each hold that was taken was given back. */
const givenBack = (ledger) => {
  const { admit, settle } = ledger.paid;
  const back = new Map();
  ledger.paid.admit = async (request) => (request.hold === true && back.set(request.id, 0), admit(request));
  ledger.paid.settle = async (id, ...more) => (back.has(id) && back.set(id, back.get(id) + 1), settle(id, ...more));
  return () => [...back.values()];
};
const lookAt = async (one, below = 2) => letGoLeft(one.left(), { runId: "run-1", startedAt: (await one.real.runs.get("run-1")).startedAt, below, may: async () => true });

test("a create whose answer was lost: a list that fails, or never comes whole, is no miss; only a whole list without its computer is", async (t) => {
  const lists = [];
  const whole = { ok: true, value: [] };
  const cut = { ok: false, error: { code: "timeout", message: "list read 3 sandboxes, and did not finish within 30 s" } };
  const failed = { ok: false, error: { code: "unreachable", message: "no answer" } };
  const one = await setUp(t, { on: { create: async () => ({ ok: false, error: { code: "timeout", message: "no answer" } }), list: async () => lists.shift() } });
  const claim = await one.claim();
  assert.equal((await claim.offload.take(4)).ok, false);
  assert.equal((await claim.offload.take(4)).ok, false, "refused once the claim's own look is over");
  one.clock.at += OFFLOAD_LAND_MS;
  const open = [];
  for (const answer of [failed, cut, failed, whole, failed, cut, whole]) {
    lists.push(answer);
    open.push(await lookAt(one));
    one.clock.at += MINUTE;
  }
  assert.deepEqual(open, [1, 1, 1, 1, 1, 1, 0], "the second whole list that misses it closes its row, and no other");
  assert.deepEqual([await one.rows(), unreached(one)], [[], []], "nothing was made: no line of one never reached");
});

test("a create whose answer was lost: the first list misses its computer and the second has it: it is deleted, its row ended, and a later one's count begins anew", async (t) => {
  let land;
  let hidden = true;
  const one = await setUp(t, { on: { create: async (make) => ((land = make), { ok: false, error: { code: "timeout", message: "no answer" } }) } });
  const list = one.account.provider.list;
  one.account.provider.list = async (labels) => (hidden ? { ok: true, value: [] } : list(labels));
  const claim = await one.claim();
  assert.equal((await claim.offload.take(4)).ok, false);
  assert.equal((await claim.offload.take(4)).ok, false, "refused once the claim's own look is over");
  land();
  one.clock.at += OFFLOAD_LAND_MS;
  assert.equal(await lookAt(one), 1);
  hidden = false;
  one.clock.at += MINUTE;
  assert.equal(await lookAt(one), 0);
  assert.deepEqual([one.account.machines.size, one.run.spent(), one.run.held()], [0, 0, 0]);
  assert.deepEqual((await one.rows()).map((row) => [row.providerId, row.bookedMs, row.endedAt - T0]), [["sb-1", 0, OFFLOAD_LAND_MS + MINUTE]]);
  assert.deepEqual(unreached(one), ["run=run-1 workspace=ws-1 provider=modal computer=sb-1 seconds=660 why=create_unanswered"]);
  hidden = true;
  assert.equal((await claim.offload.take(4)).ok, false);
  one.clock.at += OFFLOAD_LAND_MS;
  assert.equal(await lookAt(one), 1, "one miss is not enough for the next either");
});

test("let go while its meters still wait for their start to be written: its time is booked once, before the settle goes on, on the run's ledger and on the runner's, and its start's record is closed", async (t) => {
  for (const both of [false, true]) {
    const one = await setUp(t);
    const custody = [];
    let write;
    one.store.computerIntervals.custody = (claim, provider, id, from, to) => (custody.push([id, from, to]), to === undefined ? new Promise((resolve) => (write = () => resolve(true))) : Promise.resolve(true));
    const runner = ledgerOf();
    const compute = { ledger: one.run.ledger, ...(both ? { runner: runner.ledger } : {}), env: PRICES, every: one.time.every };
    const claim = await claimOf(one.store, one.account, { ledger: one.run.ledger, clock: one.clock, lines: one.lines, more: { compute } });
    const taking = claim.offload.take(4);
    await until(() => write !== undefined, "the start is being written");
    one.clock.at += MINUTE;
    await claim.offload.pay("the run is ending");
    const ledgers = both ? [one.run, runner] : [one.run];
    for (const ledger of ledgers) {
      assert.ok(Math.abs(ledger.spent() - usd(4, 16, 60)) < 1e-9, `booked by the time the settle goes on: ${ledger.spent()}`);
      assert.equal(ledger.held(), 0);
    }
    write();
    assert.equal((await taking).ok, false);
    await claim.offload.letGo("the run is ending");
    await until(() => custody.length === 2, "the record is closed");
    assert.deepEqual(custody, [["sb-1", T0, undefined], ["sb-1", T0, T0 + MINUTE]]);
    for (const ledger of ledgers) assert.equal(ledger.booked.length, 2, "one booking for each resource");
    assert.deepEqual((await one.rows()).map((row) => [row.bookedMs, row.endedAt]), [[MINUTE, T0 + MINUTE]]);
    assert.deepEqual(unreached(one), []);
  }
});

test("a runner that died while it reached its second computer: the next claim deletes it, closes its row with nothing booked, and says so once", async (t) => {
  let reaching = false;
  const one = await setUp(t);
  one.account.provider.connect = () => ((reaching = true), new Promise(() => {}));
  void (await one.claim()).offload.take(4);
  await until(() => reaching, "it is being reached");
  one.clock.at += 2 * MINUTE;
  one.holds["run-1"] = { epoch: 2, runner: "runner-2" };
  await one.claim();
  // Said after its row is closed: the line is what to wait for.
  await until(() => unreached(one).length > 0, "its line is said");
  assert.deepEqual([one.account.machines.size, one.run.spent(), one.run.booked.length], [0, 0, 0]);
  assert.deepEqual((await one.rows()).map((row) => [row.bookedMs, row.endedAt]), [[0, T0 + 2 * MINUTE]]);
  assert.equal(await lookAt(one, 3), 0);
  assert.deepEqual(unreached(one), ["run=run-1 workspace=ws-1 provider=modal computer=sb-1 seconds=120 why=unknown"]);
});

test("one that was reached is counted from its create's answer, once: the wait for that answer is not in it, its connecting is", async (t) => {
  const one = await setUp(t, { on: { create: async (make) => ((one.clock.at += MINUTE), make()) } });
  const connect = one.account.provider.connect;
  one.account.provider.connect = async (ref) => ((one.clock.at += 2 * MINUTE), connect(ref));
  const claim = await one.claim();
  await taken(claim);
  one.clock.at += MINUTE;
  await claim.offload.pay("the run is ending");
  await claim.offload.letGo("the run is ending");
  await claim.release();
  assert.ok(Math.abs(one.run.spent() - usd(4, 16, 180)) < 1e-9, `${one.run.spent()}`);
  assert.equal(one.run.booked.length, 2, "one booking for each resource");
  assert.deepEqual((await one.rows()).map((row) => [row.bookedMs, row.endedAt - row.startedAt]), [[3 * MINUTE, 4 * MINUTE]]);
  assert.deepEqual(unreached(one), []);
});

test("what was held is given back exactly once: for one never reached, for one stopped while it is reached, and for one that worked; the first two say so on one line each", async (t) => {
  for (const how of ["no_connection", "stopped", "worked"]) {
    const one = await setUp(t);
    const back = givenBack(one.run.ledger);
    const connect = one.account.provider.connect;
    let answer;
    if (how === "no_connection") one.account.provider.connect = async () => ((one.clock.at += MINUTE), { ok: false, error: { code: "unreachable", message: "no answer" } });
    if (how === "stopped") one.account.provider.connect = (ref) => new Promise((resolve) => (answer = () => resolve(connect(ref))));
    const claim = await one.claim();
    const taking = claim.offload.take(4);
    if (how === "stopped") {
      await until(() => answer !== undefined, "it is being reached");
      one.clock.at += MINUTE;
      const ending = claim.release();
      answer();
      await ending;
    }
    assert.equal((await taking).ok, how === "worked");
    one.clock.at += MINUTE;
    await claim.offload.letGo("done");
    await claim.release();
    assert.deepEqual(back(), how === "worked" ? [1, 1] : [1], how);
    assert.equal(one.run.held(), 0);
    const said = { no_connection: ["why=no_connection"], stopped: ['why=stopped said="the run ended or was stopped"'], worked: [] }[how];
    assert.deepEqual(unreached(one), said.map((why) => `run=run-1 workspace=ws-1 provider=modal computer=sb-1 seconds=60 ${why}`));
  }
});

test("a delete that fails once is asked again by the same claim: gone, closed and billed once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fails = 2;
  const one = await setUp(t, { on: { release: async (ref, machines) => (fails-- > 0 ? { ok: false, error: { code: "unreachable", message: "down" } } : (machines.delete(ref.id), { ok: true, value: undefined })) } });
  const claim = await one.claim();
  await taken(claim);
  one.clock.at += MINUTE;
  await claim.offload.letGo("done");
  await turns(() => fails === 0);
  assert.equal((await one.rows())[0].endedAt, null);
  t.mock.timers.tick(MINUTE);
  await gone(one);
  assert.deepEqual((await one.rows()).map((row) => row.bookedMs), [MINUTE]);
  assert.ok(Math.abs(one.run.spent() - usd(4, 16, 60)) < 1e-9);
});

/** A provider whose first `misses` looks don't find a computer that runs: its plain delete then answers ok and sends
 *  nothing, and its delete by id says it is no proof. */
const missing = (misses) => {
  const looks = { left: misses };
  const missed = () => looks.left > 0 && (looks.left -= 1, true);
  const ok = { ok: true, value: undefined };
  return { looks, on: {
    release: async (ref, machines) => (missed() || machines.delete(ref.id), ok),
    releaseById: async (id, machines) => (missed() ? { ok: false, error: { code: "not_ready", message: "not found once, and then was" } } : (machines.delete(id), ok)),
  } };
};

test("a look that misses a running computer is no proof that it is gone: the claim's own end keeps its row open, tells the host nothing and asks again until it is", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { looks, on } = missing(2);
  const one = await setUp(t, { on });
  const claim = await one.claim();
  const told = [];
  assert.equal((await claim.offload.take(4, undefined, { ask: async () => undefined, ended: (...said) => told.push(said) })).ok, true);
  one.clock.at += MINUTE;
  await claim.offload.letGo("done");
  // Its own end's look, then the one it asks again by itself, both missed.
  await turns(() => looks.left === 0);
  assert.deepEqual([one.account.machines.size, (await one.rows())[0].endedAt, told], [1, null, []], "it still runs, so its row stands");
  t.mock.timers.tick(MINUTE);
  await gone(one);
  await turns(() => told.length > 0);
  assert.deepEqual(told, [["modal", 60]]);
});

test("a look that misses a computer an earlier claim left, listed a moment before, closes nothing: the janitor's next pass deletes it", async (t) => {
  const { on } = missing(1);
  const one = await setUp(t, { on });
  await taken(await one.claim());
  one.holds["run-1"] = { epoch: 1, runner: null };
  await sweepOffload(one.left());
  assert.deepEqual([one.account.machines.size, (await one.rows())[0].endedAt], [1, null]);
  await sweepOffload(one.left());
  assert.equal(one.account.machines.size, 0);
  assert.notEqual((await one.rows())[0].endedAt, null);
});

test("one let-go has one wait, counted from its first call, whoever asks", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const one = await setUp(t, { on: { create: () => new Promise(() => {}) } });
  const claim = await one.claim();
  void claim.offload.take(4);
  await turns(() => creates(one) === 1);
  const over = [];
  void claim.offload.letGo("first").then(() => over.push("first"));
  t.mock.timers.tick(10_000);
  void claim.offload.letGo("second").then(() => over.push("second"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(over, []);
  t.mock.timers.tick(5_000);
  await turns(() => over.length === 2);
});

test("a person's stop while its end waits for the provider: the stop waits for that same end alone and sends no delete of its own, and its time is booked once, to its command's end", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const one = await setUp(t, { on: { release: () => new Promise(() => {}) } });
  const claim = await one.claim();
  const stop = new AbortController();
  assert.equal((await claim.offload.take(4, stop.signal)).ok, true);
  one.clock.at += MINUTE;
  const over = [];
  void claim.offload.letGo("its command is over").then(() => over.push("its end"));
  await turns(() => one.account.names().includes("release"));
  await turns(() => one.run.spent() > 0);
  t.mock.timers.tick(10_000);
  one.clock.at += 10_000;
  stop.abort(new Error("a person stopped the run"));
  void claim.release().then(() => over.push("the stop"));
  for (let n = 0; n < 50; n++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(over, []);
  assert.equal(one.account.names().filter((name) => name === "release").length, 1);
  assert.equal((await claim.offload.take(4)).ok, false, "no other is made meanwhile");
  t.mock.timers.tick(5_000);
  await turns(() => over.length === 2);
  assert.deepEqual((await one.rows()).map((row) => [row.bookedMs, row.endedAt]), [[MINUTE, null]], "its row stays open: it is asked for again until it is gone");
  assert.ok(Math.abs(one.run.spent() - usd(4, 16, 60)) < 1e-9);
});

test("a runner closes while the provider never answers the second one's delete: the own computer's time is booked, its row kept and its park begun with no wait for it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const one = await setUp(t, { on: { release: () => new Promise(() => {}) } });
  const steps = [];
  const step = (name, answer) => async () => (steps.push([name, one.run.spent() > 0]), answer);
  const claim = await one.claim();
  await taken(claim);
  one.clock.at += MINUTE;
  const { withOffload } = await import("../dist/workspace/offload-computer.js");
  const closing = withOffload({ settle: step("settle"), ending() {}, keepRow: step("keepRow", true), park: step("park", true), release: step("release") }, claim.offload);
  // The timers never move: anything that waited for the delete's bound would never come.
  const closed = closing.settle().then(() => closing.keepRow()).then((kept) => (assert.equal(kept, true), closing.park("shutdown")));
  await turns(() => steps.length === 3);
  assert.deepEqual(steps.map(([name]) => name), ["settle", "keepRow", "park"]);
  assert.equal(steps[1][1], true, "the second one's time is booked before the row is kept");
  assert.ok(Math.abs(one.run.spent() - usd(4, 16, 60)) < 1e-9);
  let over = false;
  void closed.then(() => (over = true));
  await turns(() => one.account.names().includes("release"));
  t.mock.timers.tick(15_000);
  await turns(() => over);
});

for (const [what, isReached] of [["up", true], ["still being reached", false]]) test(`a run ends with files not saved while its second computer is ${what}: the own one is kept and its kept minutes are its alone, the second goes at once and is billed ${isReached ? "once" : "nothing"}`, async (t) => {
  const one = await setUp(t);
  const connect = one.account.provider.connect;
  let answer;
  if (!isReached) one.account.provider.connect = (ref) => new Promise((resolve) => (answer = () => resolve(connect(ref))));
  const written = intervalWrites(one.store, () => {}, () => one.clock.at);
  const own = computeMeter({ env: PRICES, ledger: one.run.ledger, booked: written.booked, owed: written.owed, now: () => one.clock.at, every: one.time.every, log: () => {} });
  const small = { cpus: 2, memoryMb: 4096, gpuType: null, gpuCount: null, diskGb: null };
  await written.opened("daytona", "own-1", "run-1", "sandbox", small);
  await own.start("daytona", "own-1", small);
  one.clock.at += MINUTE;
  const claim = await one.claim();
  const taking = claim.offload.take(4);
  if (isReached) assert.equal((await taking).ok, true);
  else await until(() => answer !== undefined, "it is being reached");
  one.clock.at += MINUTE;
  const { withOffload } = await import("../dist/workspace/offload-computer.js");
  const closing = withOffload({ settle: () => own.stop("daytona", "own-1"), ending() {}, parkUnsaved: async () => true, release: async () => {} }, claim.offload);
  await closing.settle();
  answer?.();
  assert.equal(await closing.parkUnsaved(), true, "kept");
  assert.equal((await taking).ok, isReached);
  assert.equal(one.account.machines.size, 0, "the second one is gone");
  await closing.release();
  one.clock.at += 10 * MINUTE;
  await written.ended("daytona", "own-1");
  assert.equal(one.account.names().filter((name) => name === "release").length, 1);
  assert.deepEqual((await one.rows()).map((row) => [row.provider, row.bookedMs, row.endedAt]).sort(), [["daytona", 2 * MINUTE, T0 + 12 * MINUTE], ["modal", isReached ? MINUTE : 0, T0 + 2 * MINUTE]]);
  assert.ok(Math.abs(one.run.spent() - usd(2, 4, 120) - (isReached ? usd(4, 16, 60) : 0)) < 1e-9, `${one.run.spent()}`);
  assert.equal(one.run.held(), 0, "nothing stays held");
  const at = { attempt: null, billable: null };
  const lines = computeLinesOf(await one.rows(), one.clock.at, new Map(), (from, to) => [{ at, ms: to - from }]);
  const second = isReached ? 0 : 1;
  assert.deepEqual(lines.map((line) => [line.provider, line.resource, line.quantity, line.unheld_quantity]).sort(), [["daytona", "memory", 2880, 2400], ["daytona", "vcpu", 1440, 1200], ["modal", "memory", 960, 960 * second], ["modal", "vcpu", 240, 240 * second]]);
});

test("one listing is no proof: a row whose computer is missing from it is deleted by its id where its labels fit, and only that answer closes the row", async (t) => {
  const answers = [];
  const one = await setUp(t, { on: { list: async () => ({ ok: true, value: [] }), release: async (ref, machines) => answers.shift() ?? (machines.delete(ref.id) ? { ok: true, value: undefined } : { ok: false, error: { code: "not_found", message: "none" } }) } });
  const down = { ok: false, error: { code: "unreachable", message: "down" } };
  // The claim's own delete, then the one it asks for again by itself.
  answers.push(down, down);
  const claim = await one.claim();
  await taken(claim);
  await claim.release();
  await until(() => answers.length === 0, "asked again by the claim, the listing without it");
  one.holds["run-1"] = { epoch: 1, runner: null };
  answers.push(down);
  await sweepOffload(one.left());
  assert.deepEqual([one.account.machines.size, (await one.rows())[0].endedAt], [1, null], "a delete that failed leaves the row");
  await sweepOffload(one.left());
  assert.equal(one.account.machines.size, 0, "deleted by the id its row holds");
  assert.notEqual((await one.rows())[0].endedAt, null);

  // A row that holds the id of the run's own computer: refused, that computer left alone, the row open and said.
  const other = await setUp(t);
  other.account.machines.set("own-1", { id: "own-1", labels: runLabels("run-1", 1) });
  await other.store.computerIntervals.opened({ runId: "run-1", provider: "modal", providerId: "own-1", kind: "offload", cpus: 4, memoryMb: 16384, gpuType: null, gpuCount: null, diskGb: null, startedAt: T0 });
  other.holds["run-1"] = { epoch: 1, runner: null };
  await sweepOffload(other.left());
  assert.deepEqual([[...other.account.machines.keys()], (await other.rows())[0].endedAt], [["own-1"], null]);
  assert.match(other.lines.join("\n"), /own-1 is in no list and could not be let go/);
  const [, id, asked] = other.account.calls.find(([name]) => name === "releaseById");
  assert.deepEqual([id, asked["agentrun.run"], asked[ROLE], asked["agentrun.run.server"]], ["own-1", "run-1", "offload", await serverIdOf(other.store)]);
  other.account.machines.delete("own-1");
  await sweepOffload(other.left());
  assert.notEqual((await other.rows())[0].endedAt, null, "none found is the proof");
});

/** GET /runs/{id}/usage's compute lines, over the run's rows and what its ledger booked. */
async function usageOf(one) {
  let id = 0;
  const e = (conversationId, kind, data) => ({ id: String(++id), conversationId, kind, data });
  const entries = [e(1, "agentrun.session.key", { key: "paid-tools", conversation: 9 }), ...one.run.booked.flatMap(({ usd: cost, tag, ref, by }, turn) => [e(9, "runner.request", { turn, model: "paid:compute", paid: true, charged_by: by, tool: "compute", tag, ref, owed: true }), e(9, "runner.turn", { turn, usd: cost, bookedUsd: cost, rule: "answered" })])];
  const rows = await one.rows();
  const inside = {
    runs: { get: async () => ({ id: "run-1", state: "ended", endedAt: one.clock.at, importedFrom: null }), launch: async () => { throw new Error("no launch"); } },
    learning: { proposal: async () => undefined },
    readJournal: () => ({ scanConversations: async () => ({ items: [{ id: 1 }, { id: 9 }] }), scanEntries: async ({ conversationId }) => ({ items: entries.filter((entry) => entry.conversationId === conversationId) }), scanTasks: async () => ({ items: [] }), scanSubmissions: async () => ({ items: [] }) }),
    computerIntervals: { forRun: async () => rows },
  };
  const read = await runUsageOverStore({ snapshot: (reading) => reading(inside), origin: {} }, "run-1");
  return read.lines.filter((line) => line.meter === "compute_time").map((line) => [line.provider, line.resource, line.quantity, line.unheld_quantity, line.basis, line.usd]);
}

test("the run's usage lines for one that landed after its create timed out: all of its time unheld, at $0, never unpriced", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let land;
  const one = await setUp(t, { on: { create: async (make) => ((land ??= make), { ok: false, error: { code: "timeout", message: "no answer" } }) } });
  await (await one.claim()).offload.take(4);
  land();
  one.clock.at += MINUTE;
  t.mock.timers.tick(MINUTE);
  await gone(one);
  assert.deepEqual(await usageOf(one), [["modal", "vcpu", 240, 240, "estimate", 0], ["modal", "memory", 960, 960, "estimate", 0]]);
});

test("the run's usage lines after a delete that failed: its time up to its real end, unheld from the first try on, never unpriced", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fails = 2;
  const one = await setUp(t, { on: { release: async (ref, machines) => ((one.clock.at += MINUTE / 2), fails-- > 0 ? { ok: false, error: { code: "unreachable", message: "down" } } : (machines.delete(ref.id), { ok: true, value: undefined })) } });
  const claim = await one.claim();
  const told = [];
  assert.equal((await claim.offload.take(4, undefined, { ask: async () => undefined, ended: (...said) => told.push(said) })).ok, true);
  one.clock.at += MINUTE;
  await claim.offload.letGo("done");
  await turns(() => fails === 0);
  one.clock.at += MINUTE / 2;
  t.mock.timers.tick(MINUTE);
  await gone(one);
  await turns(() => told.length > 0);
  assert.deepEqual(told, [["modal", 60]], "the host hears it once, with its billed time and not the time until it was gone");
  const lines = await usageOf(one);
  assert.deepEqual(lines.map((line) => line.slice(0, 5)), [["modal", "vcpu", 720, 480, "estimate"], ["modal", "memory", 2880, 1920, "estimate"]]);
  assert.equal(told[0][1] * 4, lines[0][2] - lines[0][3], "the time the host hears is the held part of its line");
  assert.ok(Math.abs(lines[0][5] + lines[1][5] - usd(4, 16, 60)) < 1e-9);
});

test("an own computer nobody booked stays unpriced, alone or on one line with a second one; a second one alone is at $0, open or ended", () => {
  const row = (kind, more = {}) => ({ runId: "run-1", provider: "modal", providerId: kind, kind, gpuType: null, gpuCount: null, cpus: 4, memoryMb: 4096, diskGb: null, startedAt: T0, endedAt: T0 + MINUTE, kept: false, bookedMs: 0, ...more });
  const basis = (...rows) => computeLinesOf(rows, T0 + MINUTE, new Map(), (from, to) => [{ at: { attempt: null, billable: true }, ms: to - from }])[0].basis;
  assert.deepEqual([basis(row("sandbox")), basis(row("sandbox"), row("offload")), basis(row("offload"), row("sandbox")), basis(row("offload", { endedAt: null })), basis(row("offload"))], ["unpriced", "unpriced", "unpriced", "estimate", "estimate"]);
  const [open] = computeLinesOf([row("offload", { endedAt: null })], T0 + MINUTE, new Map(), (from, to) => [{ at: { attempt: null, billable: true }, ms: to - from }]);
  assert.deepEqual([open.usd, open.quantity, open.unheld_quantity, open.open_computers], [0, 240, 240, 1], "one still open: all of its time unheld");
});

/** The compute lines of a run of two attempts, the first cut by a drain and the second from its fifth minute, read at
 *  minute `read`: `rows` as [id, kind, processors, from, to (null: open)] in minutes, with 4 GiB a processor, or 2 for the
 *  run's own; `booked` as [id, from, to, the attempt that booked it, whether in its end-of-run turn]. */
function linesOf(rows, booked, read = 10) {
  const minute = (n) => T0 + n * MINUTE;
  const claimed = (epoch, journalFrom, at) => ({ runId: "run-1", epoch, turn: 1, attempt: epoch, cause: epoch > 1 ? "drain" : null, cut: epoch === 1 ? "drain" : null, runner: "r", from: epoch === 1 ? "queued" : "running", journalFrom, claimedAt: at });
  const gib = ([, kind, cpus]) => cpus * (kind === "offload" ? 4 : 2);
  const intervals = rows.map((row) => {
    const [providerId, kind, cpus, from, to] = row;
    const bookedMs = booked.filter(([id]) => id === providerId).reduce((sum, [, a, b]) => sum + (b - a) * MINUTE, 0);
    return { runId: "run-1", provider: "modal", providerId, kind, gpuType: null, gpuCount: null, cpus, memoryMb: gib(row) * 1024, diskGb: null, startedAt: minute(from), endedAt: to === null ? null : minute(to), kept: false, bookedMs };
  });
  const entries = [{ id: "1", conversationId: 1, kind: "agentrun.session.key", data: { key: "paid-tools", conversation: 9 } }];
  const next = { 1: 2, 2: 100 };
  let turn = 0;
  const learned = new Set();
  for (const [id, from, to, attempt, learning] of booked) {
    const row = rows.find(([one]) => one === id);
    for (const [tag, cost] of [["vcpu", usd(row[2], 0, (to - from) * 60)], ["memory", usd(0, gib(row), (to - from) * 60)]]) {
      turn += 1;
      const add = (kind, data) => {
        const entry = { id: String(next[attempt]++), conversationId: 9, kind, data: { turn, ...data } };
        entries.push(entry);
        if (learning) learned.add(entry);
      };
      add("runner.request", { model: "paid:compute", paid: true, charged_by: "modal", tool: "compute", tag, ref: `compute:modal:${id}:${tag}@${minute(from)}-${minute(to)}`, owed: true });
      add("runner.turn", { usd: cost, bookedUsd: cost, rule: "answered" });
    }
  }
  entries.sort((a, b) => Number(a.id) - Number(b.id));
  return usageLinesOf(entries.filter((entry) => !learned.has(entry)), undefined, new Map(), { rows: intervals, at: minute(read) }, [claimed(1, 1, T0), claimed(2, 100, minute(5))], entries).lines.filter((line) => line.meter === "compute_time");
}
test("with the switch unset the tool is not offered, and a run's computer lines are the ones served before there was a second computer, to the last digit", async (t) => {
  assert.equal(toolsView({}).find((tool) => tool.name === "offload").available, false);
  const one = await setUp(t, { cap: Infinity, on: { create: async (make) => make({ cpus: 1.7, memoryMb: 3000 }) } });
  const claim = await one.claim({ computer: { kind: "desktop", provider: "modal" } });
  for (const at of [5 * MINUTE + 7, 63 * MINUTE + 1]) {
    const before = one.run.booked.length;
    one.clock.at = T0 + at;
    one.time.tick();
    await until(() => one.run.booked.length > before, "its stretch is booked");
  }
  one.clock.at = T0 + 95 * MINUTE + 7_777;
  await claim.release();
  const over = (await usageOf(one)).map((line) => JSON.stringify(line));
  // An hour is no limit of the run's own computer, one nobody booked is of unknown cost, and one still open counts on.
  const row = (more) => ({ runId: "run-1", provider: "modal", providerId: "own", kind: "sandbox", gpuType: null, gpuCount: null, cpus: 1.7, memoryMb: 3000, diskGb: null, startedAt: T0, endedAt: T0 + 95 * MINUTE + 7_777, kept: false, bookedMs: 0, ...more });
  const spans = (from, to) => [{ at: { attempt: 1, billable: true }, ms: 1_234_567 }, { at: { attempt: 2, billable: true }, ms: to - from - 1_234_567 }];
  const [rounded] = computeLinesOf([row({ cpus: null, memoryMb: 1000, endedAt: T0 + 4_078_615, bookedMs: 2_407_967 })], T0 + 100 * MINUTE, new Map(), (from, to) => [{ at: { attempt: 1, billable: true }, ms: to - from }]).filter((line) => line.resource === "memory").map((line) => line.unheld_quantity);
  const read = (...rows) => computeLinesOf(rows, T0 + 100 * MINUTE + 13, new Map(), spans).map((line) => JSON.stringify([line.provider, line.resource, line.quantity, line.unheld_quantity, line.basis, line.usd, line.open_computers]));
  assert.deepEqual({ over, unbooked: read(row()), part: read(row({ bookedMs: 3_333_333 }), row({ provider: "daytona", endedAt: null, bookedMs: 11 })), rounded }, SERVED_BEFORE);
});

/** All attempts' unheld part of a resource, and the held one, as whoever bills by them adds them up. */
const sumsOf = (lines, resource = "vcpu") => lines.filter((line) => line.resource === resource).reduce(([unheld, held], line) => [unheld + line.unheld_quantity, held + line.quantity - line.unheld_quantity], [0, 0]).map((sum) => Math.round(sum * 1e3) / 1e3);

const SECOND = [["lost", "offload", 4, 1, 8], ["paid", "offload", 16, 6, 9], ["open", "offload", 8, 9, null]];
const OWN = ["own", "sandbox", 2, 0, 10];
for (const [name, rows, booked, sums] of [
  ["one second computer never booked over both attempts, a larger one booked in part, and one still open", SECOND, [["paid", 6, 8, 2]], [3120, 1920]],
  ["the same beside the run's own at that provider, a minute of it booked by nobody", [OWN, ...SECOND], [["own", 0, 4, 1], ["own", 5, 10, 2], ["paid", 6, 8, 2]], [3240, 3000]],
  ["the same with that minute booked by the attempt after it", [OWN, ...SECOND], [["own", 0, 4, 1], ["own", 4, 5, 2], ["own", 5, 10, 2], ["paid", 6, 8, 2]], [3120, 3120]],
  ["the run's own alone, that minute booked by nobody", [OWN], [["own", 0, 4, 1], ["own", 5, 10, 2]], [120, 1080]],
  ...[4, 8, 16].map((cpus) => [`a second computer of ${cpus} processors, six of its seven minutes booked over both attempts`, [["paid", "offload", cpus, 1, 8]], [["paid", 2, 5, 1], ["paid", 5, 8, 2]], [cpus * 60, cpus * 360]]),
]) test(`all attempts together, the time held is what the dollars are for: ${name}`, () => {
  const lines = linesOf(rows, booked);
  assert.deepEqual(sumsOf(lines), sums);
  assert.deepEqual([...new Set(lines.map((line) => line.basis))], ["estimate"]);
  for (const resource of ["vcpu", "memory"]) {
    const [, held] = sumsOf(lines, resource);
    const dollars = lines.filter((line) => line.resource === resource).reduce((sum, line) => sum + line.usd, 0);
    assert.ok(Math.abs((resource === "vcpu" ? usd(held, 0, 1) : usd(0, held, 1)) - dollars) < 1e-9, `${resource}: ${held} held, the lines say ${dollars}`);
  }
});

test("a cut attempt's second computer stays on that attempt's line, and the next attempt's line has its own time alone; both are billable", () => {
  const lines = linesOf([OWN, ["first", "offload", 16, 1, 4]], [["own", 0, 5, 1], ["own", 5, 10, 2], ["first", 1, 3, 1]]);
  assert.deepEqual(lines.map((line) => [line.resource, line.attempt, line.billable, line.quantity, line.unheld_quantity]), [
    ["vcpu", 1, true, 3480, 960], ["vcpu", 2, true, 600, 0], ["memory", 1, true, 12_720, 3840], ["memory", 2, true, 1200, 0],
  ]);
  for (const line of lines) {
    const held = line.quantity - line.unheld_quantity;
    assert.ok(Math.abs((line.resource === "vcpu" ? usd(held, 0, 1) : usd(0, held, 1)) - line.usd) < 1e-9);
  }
  // Were an attempt marked not billable, its time would be on a line of its own all the same.
  const row = { runId: "run-1", provider: "modal", providerId: "first", kind: "offload", gpuType: null, gpuCount: null, cpus: 4, memoryMb: 16_384, diskGb: null, startedAt: T0, endedAt: T0 + MINUTE, kept: false, bookedMs: 0 };
  const split = computeLinesOf([row], T0 + MINUTE, new Map(), () => [{ at: { attempt: 1, billable: false }, ms: MINUTE / 2 }, { at: { attempt: 2, billable: true }, ms: MINUTE / 2 }]);
  assert.deepEqual(split.filter((line) => line.resource === "vcpu").map((line) => [line.attempt, line.billable, line.quantity, line.unheld_quantity, line.usd]), [[1, false, 120, 120, 0], [2, true, 120, 120, 0]]);
});

test("from one read to a later one a second computer's unheld part never goes down: never named, past its longest life, or its minutes on another attempt's line", () => {
  const own = [["own", 0, 5, 1], ["own", 5, 10, 2]];
  const without = sumsOf(linesOf([OWN], own));
  const making = ["making:run-1#2#offload-1", "offload", 8, 6, null];
  assert.deepEqual(sumsOf(linesOf([OWN, making], own)), without, "one that may never have been is on no line, so its row's end takes nothing away");
  const reads = [
    linesOf([OWN, ["second", "offload", 8, 6, null]], own, 65), linesOf([OWN, ["second", "offload", 8, 6, null]], own, 75), linesOf([OWN, ["second", "offload", 8, 6, 66]], own, 80),
  ].map((lines) => sumsOf(lines));
  assert.deepEqual(reads, [[8 * 59 * 60, 1200], [8 * 3600, 1200], [8 * 3600, 1200]], "counted to its longest life, as its row is closed at");
  const moved = (attempt) => sumsOf(linesOf([OWN, ["second", "offload", 8, 6, 9]], [["own", 0, 4, 1], ["own", 4, 5, attempt], ["own", 5, 10, 2]]));
  assert.deepEqual(moved(1), moved(2), "a minute on another attempt's line changes no sum");
});

test("a stretch booked only after a read takes its time out of the unheld part, in any run; the held part never goes down", () => {
  for (const rows of [[OWN], [OWN, ["second", "offload", 8, 6, 9]]]) {
    const [before, after] = [[["own", 0, 4, 1], ["own", 5, 10, 2]], [["own", 0, 4, 1], ["own", 5, 10, 2], ["own", 4, 5, 2]]].map((booked) => sumsOf(linesOf(rows, booked)));
    assert.deepEqual([after[0] - before[0], after[1] - before[1]], [-120, 120]);
  }
});

test("time the end-of-run turn booked is held in a run with a second computer as in one without, though no line has its money", () => {
  const booked = [["own", 0, 5, 1], ["own", 5, 8, 2], ["own", 8, 10, 2, true]];
  assert.deepEqual(sumsOf(linesOf([OWN], booked)), [0, 1200]);
  assert.deepEqual(sumsOf(linesOf([OWN, ["second", "offload", 8, 6, 7]], booked)), [480, 1200], "the second one's minute, booked by nobody, is all that is unheld");
});

test("a run at rest with one left: gone at the janitor's next pass; one a claim holds, or takes up meanwhile, keeps its own", async (t) => {
  const one = await cutInCreate(t);
  one.holds["run-1"] = { epoch: 2, runner: null };
  const get = one.real.runs.get;
  let reads = 0;
  // A claim starts between the pass's look at the run and its delete.
  one.real.runs.get = async (id) => ((reads += 1) === 3 && (one.holds["run-1"] = { epoch: 3, runner: "runner-3" }), get.call(one.real.runs, id));
  await sweepOffload(one.left());
  assert.equal(one.account.machines.size, 1);
  assert.equal(one.account.names().includes("release"), false);
  one.real.runs.get = get;
  one.holds["run-1"] = { epoch: 4, runner: null };
  await sweepOffload(one.left());
  assert.equal(one.account.machines.size, 0);
  assert.notEqual((await one.rows())[0].endedAt, null);
});
