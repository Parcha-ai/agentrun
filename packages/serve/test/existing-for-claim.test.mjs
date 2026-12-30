// A claim whose run works on a machine somebody else made (serve/src/workspace/existing-for-claim.ts), through the
// composer the runner takes a claim's computer from, on the real store. The machine is its owner's, who may pause it while
// nobody works on it and pays for it when it wakes: so every call that reaches its provider but the one that opens it is
// kept and fails the test, every open is counted, and so is what is sent over each connection. What a person reads when
// the run can't have it must hold neither the machine's id nor a word of the vendor's.
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { errorOfRow } from "../dist/run-failure.js";
import { launchBody, readLaunchBody } from "../dist/run-launch.js";
import { computerDepsFrom } from "../dist/workspace/computer-deps.js";
import { existingComputerKey } from "../dist/workspace/existing-computer.js";
import { storeOn, T0 } from "./store-helpers.mjs";
import { API_KEY, FAILED, ID, machineOf, REPO, VENDOR_WORDS } from "./existing-machine.mjs";

const NAMED = { provider: "archil", id: ID, region: "aws-us-east-1", folder: REPO };
const until = async (ready) => {
  for (const end = Date.now() + 5_000; !(await ready()) && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(await ready(), "it came in 5 s");
};

/** A store with a run per id whose launch names the machine, and a claim's computer as the runner asks for it.
 *  `host`: what the server's host answers of a machine that does not run, in turn, the last again and again. `env`: the
 *  runner's settings; `said.made`: the region and the account key each provider was made with. */
async function world(t, { machine = machineOf(), body = {}, ids = ["run-1"], host = ["waiting"], bounds = {}, revision = { tools: ["bash"] }, env = { ARCHIL_API_KEY: API_KEY } } = {}) {
  const { store } = await storeOn(t, { clock: { now: Date.now() } });
  await store.agents.create({ id: "agent-1", name: "agent-1" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", ...revision } });
  const launch = launchBody({ input: "Look.", title: "t", place: { mode: "runner" }, existingComputer: NAMED });
  for (const id of ids) await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1", labels: { team: "red" } }, { body: { ...launch, ...body } });
  const said = { notes: [], asked: [], stops: [], log: [], sandbox: [], made: [] };
  const { computerForClaim, computerDeps } = computerDepsFrom({ env, store, sealKey: undefined, load: async (id, { region, apiKey }) => (assert.equal(id, "archil"), said.made.push([region, apiKey]), machine.provider) });
  const claimed = async (id = "run-1", runner = "runner-1", more = {}) => {
    const claim = (await store.claim(id, runner, { leaseMs: 60_000 })) ?? assert.fail(`${id} was not claimed`);
    const computer = () => computerForClaim({ runId: id, epoch: claim.epoch, claim, agentId: "agent-1", revisionId: "rev-1", place: { mode: "runner" } }, store, {
      ...computerDeps, settings: { archilRegion: "aws-us-east-1" }, mode: 1, sealKey: undefined, workspace: undefined, check: undefined,
      askComputer: async (question) => (said.asked.push(question), host.length > 1 ? host.shift() : host[0]),
      onComputerNote: (words) => said.notes.push(words), onSandbox: (event) => said.sandbox.push(event), stopRun: async (words) => void said.stops.push(words), log: (line) => said.log.push(line),
      existingBounds: { everyMs: 5, forMs: 60, ...bounds }, ...more,
    });
    return { claim, computer };
  };
  const row = () => store.settings.get(existingComputerKey("archil", ID));
  return { store, machine, said, claimed, row };
}
const listing = { path: REPO };
/** The words a claim that can't have the machine throws, as the run they end is served. */
async function refusedWith(work, said) {
  const error = await work.then(() => assert.fail("the claim got a computer"), (thrown) => thrown);
  assert.equal(error.code, "computer_unavailable", error.stack);
  for (const secret of [ID, API_KEY, "host-7.internal"]) assert.equal(error.message.includes(secret), false, error.message);
  assert.equal(said.log.join("\n").includes(API_KEY), false, "the log line has the key cut");
  const served = errorOfRow(error.message);
  assert.deepEqual([served.code, served.retryable], ["computer_unavailable", true]);
  assert.equal(error.message, `computer_unavailable: ${served.message}`);
  assert.match(served.message, /^the machine this run was given /);
  return served.message;
}

test("a claim opens the machine its run's launch names, works in its owner's folder and one of the run's own, and lets go of it as it is", async (t) => {
  let before;
  const machine = machineOf({ onOpen: async () => { before ??= await row(); } });
  const { said, claimed, row } = await world(t, { machine });
  const { claim, computer } = await claimed();
  const got = await computer();
  assert.deepEqual([before.run, before.in_use, before.answered_at], ["run-1", true, undefined], "its owner is told before anything is sent there");
  assert.deepEqual(got.computer.machine, { folder: REPO, files: "/tmp/agentrun-run-1" });
  assert.equal(statSync(join(machine.dir, "tmp", "agentrun-run-1")).mode & 0o777, 0o700);
  assert.deepEqual([got.outlives, got.reach, got.keeps, got.fresh, got.hold, got.port], [true, "none", undefined, undefined, undefined, undefined]);
  assert.equal(got.offload, undefined, "no second computer is made beside it");
  assert.equal((await got.computer.computer.client.call("files.list", listing)).ok, true);
  const during = await row();
  assert.deepEqual([during.in_use, Date.parse(during.answered_at) > T0, machine.opens], [true, true, [{ holder: during.holder, folder: REPO }]]);
  assert.deepEqual([said.asked, said.notes, said.sandbox.map(({ provider, enforced }) => [provider, enforced])], [[], [], [["archil", "none"]]]);
  await Promise.all([got.release("ended"), got.release("ended")]);
  assert.deepEqual([machine.closed, (await row()).in_use, (await row()).run, claim.runId], [1, false, "run-1", "run-1"]);
  assert.deepEqual(await got.computer.computer.client.call("files.list", listing), { ok: false, error: { code: "gone", goneReason: "not_connected", message: "the run let go of its machine: this call did not run" } });
  assert.deepEqual([machine.opens.length, machine.touched], [1, []]);
});

test("a park and a lost claim let go of the machine and keep none of it; the run's next claim opens it with a higher number", async (t) => {
  const { store, machine, claimed, row } = await world(t);
  const first = await claimed();
  const one = await first.computer();
  assert.equal(await one.park({}), false);
  assert.deepEqual([machine.closed, (await row()).in_use], [1, false]);
  await store.release(first.claim, { state: "parked", wakeAt: T0 });
  const two = await (await claimed("run-1", "runner-2")).computer();
  assert.ok(machine.opens[1].holder > machine.opens[0].holder);
  assert.equal(await two.leave(), false);
  assert.deepEqual([machine.closed, (await row()).in_use, machine.touched], [2, false, []]);
});

test("a second run that names the machine is refused while the first has not ended, and nothing is sent to the machine for it", async (t) => {
  const { store, machine, said, claimed } = await world(t, { ids: ["run-1", "run-2"] });
  const first = await claimed();
  const got = await first.computer();
  const second = await claimed("run-2", "runner-2");
  assert.match(await refusedWith(second.computer(), said), /in use by another run/);
  assert.equal(machine.opens.length, 1);
  await got.release("ended");
  await store.runs.update(first.claim, { state: "ended", outcome: "completed", summary: "over" });
  await (await second.computer()).release("ended");
  assert.equal(machine.opens.length, 2);
});

test("a machine that does not run is asked of the server's host and opened once it is ready; the Timeline says so once each way", async (t) => {
  const machine = machineOf();
  machine.state = "paused";
  const { said, claimed } = await world(t, { machine, host: ["waiting", "no_answer", "ready"], bounds: { forMs: 5_000 } });
  const { computer } = await claimed();
  const getting = computer();
  await until(() => said.asked.length === 3);
  machine.state = "running";
  await (await getting).release("ended");
  assert.deepEqual(said.asked[0], { kind: "computer_needed", agent_id: "agent-1", run_id: "run-1", labels: { team: "red" }, provider: "archil", computer_id: ID, state: "paused" });
  assert.deepEqual(said.notes, ["The run's machine is paused. This server's host was asked for it, and the run waits for up to 10 minutes.", "The run's machine is ready."]);
  assert.deepEqual(machine.touched, []);
});

test("one that is not ready in time ends the run in words that name its state and the host", async (t) => {
  for (const state of ["paused", "stopped"]) {
    const machine = machineOf();
    machine.state = state;
    const { said, claimed, row } = await world(t, { machine });
    const words = await refusedWith((await claimed()).computer(), said);
    assert.match(words, new RegExp(`is ${state}, and this server's host did not have it ready within`));
    assert.deepEqual([machine.sent, (await row()).in_use], [[], false], "nothing was sent to it, and nobody works on it");
  }
});

test("a claim that is stopped while it waits stops at once, with its own reason, and opens nothing after it", async (t) => {
  const machine = machineOf();
  machine.state = "paused";
  const { said, claimed, row } = await world(t, { machine, bounds: { everyMs: 60_000, forMs: 600_000 } });
  const stop = new AbortController();
  const { computer } = await claimed("run-1", "runner-1", { signal: stop.signal });
  const getting = computer();
  await until(() => said.asked.length === 1);
  const [why, at] = [new Error("a person stopped the run"), Date.now()];
  stop.abort(why);
  await assert.rejects(getting, why);
  assert.ok(Date.now() - at < 1_000);
  assert.deepEqual([machine.opens.length, (await row()).in_use, said.asked.length], [1, false, 1]);
});

test("why the machine can't be had is said in this server's words, the vendor's go to the log with the key cut", async (t) => {
  for (const [failure, words] of [
    [{ code: "vendor", message: VENDOR_WORDS }, /could not be opened: Archil answered with an error/],
    [{ code: "unreachable", message: VENDOR_WORDS }, /could not be opened: Archil couldn't be reached\. Continue this run/],
    [{ code: "unauthorized", message: VENDOR_WORDS }, /could not be opened: Archil refused its key/],
    [{ code: "gone", message: VENDOR_WORDS }, /could not be opened: the connection to it broke each time/],
    [{ code: "refused", standing: "other", message: VENDOR_WORDS }, /was taken by a later caller/],
    [{ code: "invalid", message: `the machine has no folder "/work/repo" that its programs' user can reach` }, /can't be worked on: the machine has no folder "\/work\/repo"/],
  ]) {
    const machine = machineOf();
    machine.state = { ok: false, error: failure };
    const { said, claimed } = await world(t, { machine });
    assert.match(await refusedWith((await claimed()).computer(), said), words);
    assert.equal(said.log.length, failure.standing ? 0 : 1);
  }
});

test("a call that was cut is answered as cut and never sent again; the next goes over a new connection under the same number", async (t) => {
  const { machine, said, claimed } = await world(t);
  const got = await (await claimed()).computer();
  const { client } = got.computer.computer;
  machine.hang = "exec.run";
  const running = client.call("exec.run", { argv: ["make"], timeoutMs: 1_000 });
  await until(() => machine.sent.includes("exec.run"));
  machine.drop();
  const cut = await running;
  assert.equal(cut.error.code, "gone");
  assert.match(cut.error.message, /may have run in part, and it was not run again/);
  const both = await Promise.all([client.call("files.list", listing), client.call("files.stat", listing)]);
  assert.deepEqual(both.map((one) => one.ok), [true, true]);
  assert.deepEqual([machine.sent.filter((one) => one === "exec.run").length, machine.opens.length], [1, 2], "one new connection for both");
  assert.equal(machine.opens[1].holder, machine.opens[0].holder, "the same number, so the run's programs there run on");
  // Broken between two calls: the next one was never taken by the dead one, so it is sent, once.
  machine.drop();
  machine.sent.length = 0;
  assert.equal((await client.call("files.list", listing)).ok, true);
  assert.deepEqual(machine.sent, ["files.mkdir", "files.list"]);
  await got.release("ended");
  assert.deepEqual([said.stops, machine.touched], [[], []]);
});

test("a machine paused under a run is asked for again at the next call, which then runs", async (t) => {
  const { machine, said, claimed } = await world(t, { host: ["waiting", "ready"], bounds: { forMs: 5_000 } });
  const got = await (await claimed()).computer();
  machine.state = "paused";
  machine.drop();
  const calling = got.computer.computer.client.call("files.list", listing);
  await until(() => said.asked.length === 2);
  machine.state = "running";
  assert.equal((await calling).ok, true);
  assert.deepEqual([said.stops, said.notes.length], [[], 2]);
  await got.release("ended");
});

test("a call given up while its machine is waited for answers at once; the machine is waited for all the same", async (t) => {
  const { machine, said, claimed } = await world(t, { host: ["waiting"], bounds: { forMs: 60_000 } });
  const got = await (await claimed()).computer();
  machine.state = "paused";
  machine.drop();
  const cut = new AbortController();
  const calling = got.computer.computer.client.call("files.list", listing, { signal: cut.signal });
  await until(() => said.asked.length === 1);
  cut.abort();
  assert.equal((await calling).error.code, "aborted");
  const other = got.computer.computer.client.call("files.list", listing);
  await got.release("ended");
  assert.equal((await other).error.code, "gone", "the claim's end ends the wait");
  assert.deepEqual([said.stops, machine.sent.includes("files.list")], [[], false]);
});

test("a machine that can't be opened again, and one a later caller took, end the run in words, once, and get nothing more", async (t) => {
  for (const [lose, words] of [
    [(machine) => { machine.state = "stopped"; machine.drop(); }, /^computer_unavailable: the machine this run was given is stopped, and this server's host/],
    [(machine) => { machine.holder += 1_000_000_000_000; }, /^computer_unavailable: the machine this run was given was taken by a later caller/],
  ]) {
    const { machine, said, claimed } = await world(t);
    const got = await (await claimed()).computer();
    lose(machine);
    machine.sent.length = 0;
    const answers = await Promise.all([1, 2].map(() => got.computer.computer.client.call("files.list", listing)));
    answers.push(await got.computer.computer.client.call("files.list", listing));
    assert.equal(answers.some((one) => one.ok), false);
    assert.match(answers[2].error.message, /^the machine this run was given /);
    assert.equal(said.stops.length, 1);
    assert.match(said.stops[0], words);
    assert.equal(errorOfRow(said.stops[0]).code, "computer_unavailable");
    assert.deepEqual(machine.sent, []);
    await got.release("ended");
  }
});

test("while the claim works on the machine its row says when it last answered: from the run's calls, and from a ping where there are none, never over a new connection", async (t) => {
  const { machine, claimed, row } = await world(t, { bounds: { beatMs: 15 } });
  const got = await (await claimed()).computer();
  const answered = async () => Date.parse((await row()).answered_at);
  const first = await answered();
  await until(async () => (await answered()) > first);
  assert.ok(machine.sent.includes("ping"), "a quiet machine is pinged");
  machine.state = "paused";
  machine.drop();
  const [last, pings] = [await answered(), machine.sent.length];
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual([machine.opens.length, machine.sent.length, (await row()).in_use], [1, pings, true]);
  assert.ok((await answered()) - last < 50, "one that does not answer has no newer time");
  await got.release("ended");
  const over = await row();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual([over.in_use, await row()], [false, over], "nothing is said once the claim let go");
});

test("a run whose shell and file tools are all denied, or whose computer an earlier claim turned off, opens no machine and holds none", async (t) => {
  const deny = Object.fromEntries(["read", "write", "edit", "bash"].map((tool) => [tool, { permission: "deny" }]));
  for (const [options, more] of [[{ revision: { tools: ["bash", "read"], toolSettings: deny } }, {}], [{}, { turnedOff: "sandbox" }]]) {
    const { machine, claimed, row, said } = await world(t, options);
    const got = await (await claimed("run-1", "runner-1", more)).computer();
    await got.release("ended");
    assert.deepEqual([got.computer, got.off, machine.opens, await row(), said.notes.length], [undefined, true, [], undefined, 1]);
  }
});

test("a launch keeps the machine as it named it; one whose machine can't be read is no launch, and its run gets no computer", async (t) => {
  const kept = launchBody({ input: "Look.", title: "t", place: { mode: "runner" }, existingComputer: NAMED });
  assert.deepEqual(readLaunchBody(kept).existingComputer, NAMED);
  for (const damaged of [null, "machine", { ...NAMED, id: "" }, { ...NAMED, region: undefined }, { provider: "archil", id: ID }]) {
    const body = { existing_computer: damaged };
    assert.equal(readLaunchBody({ ...kept, ...body }), undefined, JSON.stringify(damaged));
    const { machine, claimed } = await world(t, { body });
    await assert.rejects((await claimed()).computer(), { code: "computer_unavailable" });
    assert.deepEqual(machine.opens, []);
  }
});

/** A server whose runs' folders are on Archil disks, in a region with no sandboxes and in another: one account key each. */
const DISKS = { AGENTRUN_ARCHIL_REGION: "gcp-us-central1", AGENTRUN_ARCHIL_PLACEMENT: "workspace=aws-us-east-1,agent=aws-us-east-1", ARCHIL_API_KEY: API_KEY, ARCHIL_API_KEY_AWS_US_EAST_1: "the-east-key" };

test("the machine is opened in the region its run's launch names, with that region's account key, wherever the run's own folder is and whatever the server is set to now", async (t) => {
  for (const [what, env, settings, made] of [
    ["the run's folder in the server's region", DISKS, {}, "the-east-key"],
    ["the run's folder in the machine's region", DISKS, { archilRegion: "aws-us-east-1" }, "the-east-key"],
    ["the run's folder in a third region", DISKS, { archilRegion: "aws-us-west-2" }, "the-east-key"],
    ["computers in another region since the run's start", { ...DISKS, AGENTRUN_COMPUTER_ARCHIL_REGION: "aws-eu-west-1", ARCHIL_API_KEY_AWS_EU_WEST_1: "the-eu-key" }, { archilRegion: "aws-eu-west-1" }, "the-east-key"],
    ["the server's disks in the machine's region", { ...DISKS, AGENTRUN_ARCHIL_REGION: "aws-us-east-1" }, { archilRegion: "aws-us-east-1" }, API_KEY],
    ["no disks on Archil", { ARCHIL_API_KEY: API_KEY, AGENTRUN_COMPUTER_ARCHIL_REGION: "aws-us-east-1" }, {}, API_KEY],
  ]) {
    const { said, claimed } = await world(t, { env });
    await (await (await claimed("run-1", "runner-1", { settings })).computer()).release("ended");
    assert.deepEqual(said.made, [["aws-us-east-1", made]], what);
  }
});

test("with no key for the machine's region the run ends before the machine is held or opened, and the log alone names the key", async (t) => {
  const { machine, said, claimed, row } = await world(t, { env: { ...DISKS, ARCHIL_API_KEY_AWS_US_EAST_1: undefined } });
  const words = await refusedWith((await claimed()).computer(), said);
  assert.match(words, /can't be opened with what this server is set up with, and its log says what is missing/);
  assert.doesNotMatch(words, /ARCHIL|east/i);
  assert.equal(said.log.length, 1);
  assert.match(said.log[0], /^run run-1's machine could not be opened: Set ARCHIL_API_KEY_AWS_US_EAST_1 /);
  assert.deepEqual([said.made, machine.opens, await row()], [[], [], undefined]);
});

test("a folder that is the run's own on the machine, or the disk's root, is refused before the machine is held or opened", async (t) => {
  for (const folder of ["/", "/tmp", "/tmp/agentrun-run-1/x", "work"]) {
    const { machine, said, claimed, row } = await world(t, { body: { existing_computer: { ...NAMED, folder } } });
    assert.match(await refusedWith((await claimed()).computer(), said), /can't be worked on/);
    assert.deepEqual([machine.opens, await row()], [[], undefined]);
  }
});

test("a run that asks for what it can't have on such a machine is told so before the machine is held or opened", async (t) => {
  const { machine, said, claimed, row } = await world(t, { revision: { tools: ["bash", "browser"], harness: "pi" } });
  assert.match(await refusedWith((await claimed()).computer(), said), /was not opened: a run on a computer that exists already can't have browser/);
  assert.deepEqual([machine.opens, await row()], [[], undefined]);
  const codex = await world(t, { revision: { tools: ["bash"], harness: "codex" } });
  assert.match(await refusedWith((await codex.claimed()).computer(), codex.said), /was not opened: only a run on the pi harness/);
  assert.deepEqual([codex.machine.opens, await codex.row()], [[], undefined]);
});
