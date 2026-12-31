// The person at a paired computer presses Stop there (spec/computer/attach.md, close code 4410): the server stops the run
// that holds it as a Stop on the run's page does, with no further model call, whether its runner is beside the server or in
// a process of its own, and whether the line was up or cut when they pressed it. A driver that closes with 1001, as one with
// no such word does, leaves its run going. A run stopped so reads `at_computer` on its `stopped`, in every read.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { agent, client, follow, journalOf, printed, scratch, withEnv } from "./support.mjs";
import { ofType, receiver } from "./webhook-support.mjs";
import { server as scripted } from "./goes-on-support.mjs";
import { serverStoreOnTarget } from "./store-target.mjs";
import { stop as stopRun } from "../dist/runs-over-store.js";
import { sendCommand } from "../dist/runner/commands.js";
import { stoppedAtComputer } from "../dist/team.js";
import { serveWithRunner } from "../dist/runner/beside.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { attachDriver, pairDriver } from "./fixtures/attach-driver.mjs";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const FAUX = fileURLToPath(new URL("./fixtures/faux-attach-stop.mjs", import.meta.url));
const TOKEN = `ar_test_${"d".repeat(40)}`;
/** How long a Stop may take from the press to the run's end, on a slow machine too. */
const STOP_WITHIN_MS = 10_000;

async function until(read, done, what, ms = 60_000) {
  for (const end = Date.now() + ms; ; await sleep(100)) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() >= end) assert.fail(`${what}: last ${JSON.stringify(value)}`);
  }
}

function cli(t, args, env) {
  const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, AGENTRUN_TELEMETRY: "0", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const said = { out: "", err: "" };
  child.stdout.on("data", (chunk) => void (said.out += chunk));
  child.stderr.on("data", (chunk) => void (said.err += chunk));
  const exited = new Promise((resolve) => child.once("exit", resolve));
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await Promise.race([exited, sleep(10_000).then(() => child.kill("SIGKILL"))]);
  });
  return { child, said };
}

/** A server with its runner beside it, or `apart` in a process of its own; a paired computer attached to it; and a run on it
 *  given `content`: by default it types, and the typing is never answered (`types`). `triggerClock`: the server and its
 *  runner are in this process, on that clock. */
async function runOnComputer(t, { apart, content = "Type.", types = content === "Type.", more = {}, tools = ["ask_person"], settings = {}, before, args = [], triggerClock }) {
  const folder = await scratch(t);
  const data = join(folder, "agents");
  const counted = join(folder, "asked");
  writeFileSync(counted, "");
  const env = { AGENTRUN_ACCOUNTS: "0", AGENTRUN_TOKEN: TOKEN, AGENTRUN_PUBLIC_URL: "", AGENTRUN_TEST_ASKED: counted, ...more };
  const serve = async (port) => {
    const server = cli(t, ["--data", data, "--port", port, "--faux", FAUX, ...(apart ? ["--no-runner"] : []), ...args], env);
    return { server, port: /^agentrun-serve on http:\/\/127\.0\.0\.1:(\d+)\/v2 /m.exec(await printed(server.child, /^Open /m))[1] };
  };
  const local = async () => {
    withEnv(t, env);
    const { serve: server, close } = await serveWithRunner({ data, port: 0, faux: FAUX, token: TOKEN, triggerClock, log: () => undefined });
    t.after(close);
    return { server: { said: { out: "", err: "" } }, port: new URL(server.baseUrl).port };
  };
  const { server, port } = triggerClock ? await local() : await serve("0");
  const address = `http://127.0.0.1:${port}`;
  const api = client(`${address}/v2`, TOKEN);
  /** The server killed, and another started on its store and its port. */
  const restart = async () => {
    const gone = new Promise((resolve) => server.child.once("exit", resolve));
    server.child.kill("SIGKILL");
    await gone;
    await serve(port);
  };
  let runner;
  let startRunner;
  const listed = () => api("GET", "/computers");
  if (apart) {
    startRunner = () => (runner = cli(t, ["runner", "--data", data, "--faux", FAUX], { ...env, AGENTRUN_PUBLIC_URL: address }).child);
    startRunner();
    await until(listed, (res) => res.body.kinds.flatMap((kind) => kind.providers).find((one) => one.id === "faux-dial")?.runs_refused === null, "a runner apart relays");
  }
  const pairing = await api("POST", "/computers/pairings", {});
  const paired = await pairDriver({ address, code: pairing.body.code, name: "desk-1" });
  assert.equal(paired.status, 201, JSON.stringify(paired.body));
  let began;
  const typing = new Promise((resolve) => (began = resolve));
  let finishTyping;
  const typed = new Promise((resolve) => (finishTyping = resolve));
  const driver = attachDriver({ address, token: paired.body.token, scale: 0.05, onActions: () => (began(), typed) });
  t.after(() => driver.stop());
  driver.start();
  const row = async () => (await listed()).body.paired.find((one) => one.id === paired.body.computer);
  await until(row, (one) => one?.online === true, "the computer is attached");
  if (before) assert.equal((await before(api, paired.body.computer)).status, 201);
  assert.equal((await api("POST", "/agents", agent("typist", { tools, ...settings, computer: { kind: "desktop", provider: paired.body.computer } }))).status, 201);
  const run = await api("POST", "/agents/typist/runs", { input: { content } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  if (types) await Promise.race([typing, sleep(60_000).then(() => assert.fail(`the run never typed: ${server.said.err.slice(-2_000)}`))]);
  return { api, data, driver, finishTyping, run: run.body.run_id, row, server, runner, startRunner, restart, asked: () => readFileSync(counted, "utf8").split("\n").length - 1 };
}

/** The run ended as a Stop on its page ends one, soon after `pressed`, with no model call since. */
async function stoppedByPerson({ api, run, row, server, asked }, before, pressed) {
  await until(async () => (await api("GET", `/runs/${run}`)).body, (one) => one.state === "idle" && one.pending?.kind === "stopped", `the run is stopped, as from its page: ${server.said.err.slice(-1_000)}`);
  const took = Date.now() - pressed;
  assert.ok(took < STOP_WITHIN_MS, `the run ended ${took} ms after the press`);
  await until(row, (one) => one.held_by_run === null, "the run let the computer go");
  assert.equal(asked(), before, "no model call after the press");
  assert.match(`${server.said.out}${server.said.err}`, new RegExp(`computer_stopped_by_person .*run=${run}`));
}

for (const apart of [false, true]) {
  const where = apart ? "its runner in a process of its own" : "its runner beside the server";
  test(`Stop pressed at the computer while the run types, ${where}: the run is stopped by a person, with no further model call`, { timeout: 180_000 }, async (t) => {
    await serverStoreOnTarget();
    const on = await runOnComputer(t, { apart });
    const before = on.asked();
    const pressed = Date.now();
    on.driver.pressStop();
    await stoppedByPerson(on, before, pressed);
    const at = await pressedAt(on, pressed);
    assert.deepEqual(await reads(on), [PRESSED(at), PRESSED(at)]);
  });
}

test("Stop pressed with the line cut, its runner in a process of its own: told at the next contact, before anything else, the run is stopped by a person", { timeout: 180_000 }, async (t) => {
  const on = await runOnComputer(t, { apart: true });
  // The Stop is told by a second dial while the server still holds the first socket, as when no close came over the line.
  const before = on.asked();
  const pressed = Date.now();
  assert.equal(await on.driver.tellStop(), 4410);
  await stoppedByPerson(on, before, pressed);
});

test("a driver that closes with 1001, as one with no Stop does, leaves its run going", { timeout: 180_000 }, async (t) => {
  const on = await runOnComputer(t, { apart: false });
  on.driver.stop();
  const { last } = await follow(on.api, on.run, ["completed", "failed", "cancelled"], { deadlineMs: 120_000 });
  const read = await on.api("GET", `/runs/${on.run}`);
  assert.equal(last.status, "completed", JSON.stringify(read.body).slice(0, 1_500));
  assert.equal(read.body.pending, null);
  assert.doesNotMatch(on.server.said.err, /computer_stopped_by_person/);
});

const PAGE = { kind: "stopped" };
const PRESSED = (at) => ({ kind: "stopped", at_computer: true, at });
/** When the run says it was stopped at its computer, held to a time since `from`. */
async function pressedAt({ api, run }, from) {
  const { pending } = await until(async () => (await api("GET", `/runs/${run}`)).body, (one) => one.pending?.kind === "stopped", "the run reads stopped");
  const at = Date.parse(pending.at);
  assert.ok(at >= from && at <= Date.now(), `${pending.at} is when the Stop was pressed, from ${new Date(from).toISOString()}`);
  return pending.at;
}

/** The run's `pending` as the run and the list say it now. */
async function reads({ api, run }) {
  const one = await api("GET", `/runs/${run}`);
  const all = await api("GET", "/runs");
  return [one.body.pending, all.body.runs.find((row) => row.run_id === run).pending];
}
/** Stops the runner's process where it stands, holding no write lock on the store: paused with it, no Stop is written. */
async function paused({ data, runner }) {
  for (;;) {
    runner.kill("SIGSTOP");
    const db = new DatabaseSync(join(data, "store.sqlite"), { timeout: 500 });
    try {
      db.exec("BEGIN IMMEDIATE");
      db.exec("ROLLBACK");
      return;
    } catch {
      runner.kill("SIGCONT");
      await sleep(100);
    } finally {
      db.close();
    }
  }
}

/** The runner's process killed, and gone. */
async function killed(runner) {
  const gone = new Promise((resolve) => runner.once("exit", resolve));
  runner.kill("SIGKILL");
  await gone;
}

/** Reads the run and the list over and over until `done`, and holds each `stopped` they show to `says`. */
async function everyStopped(on, says, done, what) {
  return await until(async () => {
    const now = await reads(on);
    for (const pending of now) if (pending?.kind === "stopped") assert.deepEqual(pending, says, what);
    return now;
  }, (now) => now.every((pending) => pending?.kind === "stopped") && done(), what);
}
/** The turn's ends the runner has written. */
const ended = async ({ data, run }) => journalOf(data, run).filter(({ kind }) => kind === "agentrun.end");
const status = async ({ api, run }) => (await api("GET", `/runs/${run}`)).body.status;
const webhook = async (t) => {
  const hook = await receiver(t);
  /** The `pending` of each event told of a stop. */
  const stops = () => ofType(hook.got, "run.needs_input").map((one) => JSON.parse(one.body).data.pending).filter((pending) => pending?.kind === "stopped");
  return { env: { AGENTRUN_WEBHOOK_URL: hook.url, AGENTRUN_WEBHOOK_SECRET: mintSecret(), AGENTRUN_WEBHOOK_PRIVATE_TARGETS: "1" }, stops };
};

test("a run stopped at its computer reads at_computer on its stopped, on the run, the list and the event, before and after its runner writes the end; a Stop on the page too changes nothing; a message while agents are not let back is taken and runs nothing there; let back, the next one goes on without the word", { timeout: 600_000 }, async (t) => {
  const hook = await webhook(t);
  const on = await runOnComputer(t, { apart: true, content: "Hand over.", more: { ...hook.env, AGENTRUN_TEST_PAIRED_BRING_MS: "3000" } });
  await until(() => status(on), (now) => now === "input_required", "the run waits for the person on its computer");
  await paused(on);
  const from = Date.now();
  on.driver.pressStop();
  const at = await pressedAt(on, from);
  await everyStopped(on, PRESSED(at), () => true, "before the runner writes the end");
  assert.equal((await on.api("POST", `/runs/${on.run}/stop`)).status, 200);
  assert.deepEqual(await reads(on), [PRESSED(at), PRESSED(at)], "with a Stop on the page too");
  on.runner.kill("SIGCONT");
  await everyStopped(on, PRESSED(at), () => true, "as the runner writes the end");
  await until(() => ended(on), (rows) => rows.length > 0, "the end is written");
  assert.equal((await ended(on)).length, 1, "one stop");
  assert.equal((await on.api("POST", `/runs/${on.run}/stop`)).status, 200);
  assert.deepEqual(await reads(on), [PRESSED(at), PRESSED(at)], "after the end, and a Stop on the page then");
  await until(async () => hook.stops(), (told) => told.length > 0, "the event");
  for (const pending of hook.stops()) assert.deepEqual(pending, PRESSED(at));

  // Agents are not let back on the computer yet.
  const calls = steps(on.driver);
  assert.equal((await on.api("POST", `/runs/${on.run}/messages`, { content: "Look." })).status, 202);
  const said = async () => (await on.api("GET", `/runs/${on.run}/timeline`)).body.rows.map((row) => row.summary ?? row.text ?? "").join("\n");
  await until(said, (words) => /could not start a desktop computer: desk-1 is not attached now: open its driver/.test(words), "the run says why", 420_000);
  assert.equal(steps(on.driver), calls, "nothing ran on the computer");
  for (const pending of await reads(on)) assert.equal(pending?.at_computer, undefined);

  on.driver.start();
  await until(on.row, (one) => one?.online === true, "agents are let back");
  claimNow(on);
  await until(() => status(on), (now) => now === "completed", "the message runs, its claim having waited", 180_000);
  assert.deepEqual(await reads(on), [null, null]);
  assert.ok(steps(on.driver) > calls, "it looked at the computer again");
});

test("the server killed right after a Stop at the computer and started anew: no read shows stopped without at_computer, and once agents are let back the next message goes on in the same run without it", { timeout: 300_000 }, async (t) => {
  const on = await runOnComputer(t, { apart: false });
  const from = Date.now();
  on.driver.pressStop();
  const at = await pressedAt(on, from);
  await on.restart();
  await everyStopped(on, PRESSED(at), () => true, "from the server started anew");
  await until(() => ended(on), (rows) => rows.length > 0, "the end is written", 120_000);
  assert.deepEqual(await reads(on), [PRESSED(at), PRESSED(at)]);

  on.driver.start();
  await until(on.row, (one) => one?.online === true, "agents are let back");
  assert.equal((await on.api("POST", `/runs/${on.run}/messages`, { content: "Look." })).status, 202);
  await until(() => status(on), (now) => now === "completed", "the run goes on", 120_000);
  assert.deepEqual(await reads(on), [null, null]);
});

test("a Stop on the page alone, which no request can turn into one at the computer, reads no at_computer", { timeout: 300_000 }, async (t) => {
  const on = await runOnComputer(t, { apart: false });
  assert.equal((await on.api("POST", `/runs/${on.run}/messages`, { content: "Go on.", at_computer: true })).status, 422);
  assert.equal((await on.api("POST", `/runs/${on.run}/messages`, { content: "Go on.", at: new Date().toISOString() })).status, 422);
  assert.equal((await on.api("POST", `/runs/${on.run}/stop?at_computer=true`, { at_computer: true, pressed_at: 1, goal: { at_computer: true } })).body.stopped, true);
  await everyStopped(on, PAGE, () => true, "a Stop on the page");
});

// The run let the computer go when it asked, so the Stop there finds no turn at work to stop.
test("a Stop at the computer while the run waits at a question, no command at work, leaves the question open; the Stop on the page takes it away, with no at_computer", { timeout: 180_000 }, async (t) => {
  const on = await runOnComputer(t, { apart: false, content: "Ask." });
  await until(() => status(on), (now) => now === "input_required", "the question");
  await until(on.row, (one) => one.held_by_run === null, "the run let the computer go");
  on.driver.pressStop();
  await until(async () => on.server.said.out + on.server.said.err, (lines) => /computer_stopped_by_person/.test(lines), "the server took the Stop");
  for (const pending of await reads(on)) assert.equal(pending.kind, "question");
  assert.equal((await on.api("POST", `/runs/${on.run}/stop`)).body.stopped, true);
  await everyStopped(on, PAGE, () => true, "the Stop on the page");
});

// A turn breaks off by itself on a command line harness. The scripted one presses no Stop at a computer, so the stop is
// written as the server writes that one (routes/run-commands.ts stopAtComputer).
test("a turn that breaks off by itself after a run stopped at its computer went on carries no at_computer", { timeout: 280_000 }, async (t) => {
  await serverStoreOnTarget();
  const hold = join(await scratch(t), "go");
  const { api, store, start } = await scripted(t);
  const run = await start("keeper", { harness: "claude-agent", more: `\nWait for ${hold}\nEnd interrupted.` });
  const read = async () => (await api("GET", `/runs/${run}`)).body;
  await until(read, (now) => now.status === "working" && now.claim !== null, "the turn is at work");
  await sleep(3_000);
  const from = Date.now();
  await stopRun(store, { id: run, terminal: false }, { pressedAt: from });
  await until(read, (now) => now.pending?.kind === "stopped", "stopped");
  assert.deepEqual((await read()).pending, PRESSED(new Date(from).toISOString()));
  assert.ok((await api("POST", `/runs/${run}/messages`, { content: "Go on." })).status < 300);
  writeFileSync(hold, "");
  await until(read, (now) => now.pending?.broke_off === true, "the next turn breaks off");
  assert.deepEqual((await read()).pending, { kind: "stopped", broke_off: true });
  // A Stop there that finds that turn over takes `broke_off` away, as one on the page does, and adds no word.
  await stopRun(store, { id: run, terminal: false }, { pressedAt: Date.now() });
  assert.deepEqual((await read()).pending, { kind: "stopped" });
});

/** What the server asked the computer to do: a dial's `hello` is no step. */
const steps = (driver) => driver.calls.filter((call) => call.method !== "hello").length;

/** Agents let back on the computer: nothing of the run starts by itself until `over`. */
async function nothingStarts(on, over) {
  const asked = on.asked();
  const calls = steps(on.driver);
  on.driver.start();
  await until(on.row, (one) => one?.online === true, "agents are let back");
  await sleep(over - Date.now());
  assert.deepEqual([on.asked(), steps(on.driver)], [asked, calls], "no model call and no step on the computer");
}

// The worker has the lead's own computer, so it waits to start while the lead is at work.
test("a lead stopped at its computer: its worker is stopped with it as at a Stop on the lead's run, and nothing of theirs starts when agents are let back", { timeout: 300_000 }, async (t) => {
  const on = await runOnComputer(t, { apart: false, content: "Lead.", types: true, args: ["--max-runs", "1"], tools: ["team"], settings: { tool_settings: { team: { agents: ["hand"] } } }, more: { AGENTRUN_RUN_TEAMS: "1", AGENTRUN_RUN_WAKES: "1" }, before: (api, computer) => api("POST", "/agents", agent("hand", { computer: { kind: "desktop", provider: computer }, tool_settings: { browser: { permission: "deny" } } })) });
  const worker = async () => (await on.api("GET", "/runs")).body.runs.find((one) => one.run_id !== on.run);
  await until(worker, (one) => one?.status === "queued", "the worker waits to start");
  const from = Date.now();
  on.driver.pressStop();
  const at = await pressedAt(on, from);
  await until(worker, (one) => one.pending?.kind === "stopped", "the worker is stopped");
  assert.deepEqual((await worker()).pending, { kind: "stopped", by_team: true });
  await nothingStarts(on, Date.now() + 20_000);
  assert.deepEqual([(await reads(on))[0], (await worker()).pending], [PRESSED(at), { kind: "stopped", by_team: true }]);
});

/** A run that has set a wake on itself, and types. `ahead` puts the triggers' clock past the wake's first time and its
 *  last one, 90 s after it was set, without waiting for them. */
async function watching(t) {
  let by = 0;
  const triggerClock = { now: () => Date.now() + by, arm: (fire, ms) => { const timer = setTimeout(fire, Math.min(ms, 100)); return { clear: () => clearTimeout(timer) }; } };
  const on = await runOnComputer(t, { apart: false, content: "Watch.", types: true, tools: ["wake"], more: { AGENTRUN_RUN_WAKES: "1" }, triggerClock });
  const read = async () => (await on.api("GET", `/runs/${on.run}`)).body;
  const wake = async () => (await on.api("GET", "/triggers")).body.triggers.find((one) => one.target.run_id === on.run);
  assert.equal((await wake())?.enabled, true, "the wake is set");
  return { on, read, wake, ahead: () => void (by = 100_000) };
}
/** The messages the run's wake has sent it. */
const woken = (on) => messages(on).filter((row) => row.trigger !== undefined);

// A wake with a last time comes once more at that time: that one is put to rest with the rest.
test("a run with a wake of its own stopped at its computer: the wake is put to rest, and neither it nor its last time starts anything once agents are let back", { timeout: 300_000 }, async (t) => {
  const { on, read, wake, ahead } = await watching(t);
  const from = Date.now();
  on.driver.pressStop();
  const at = await pressedAt(on, from);
  assert.deepEqual([(await wake())?.enabled, (await wake())?.next_at ?? null, (await read()).wake], [false, null, undefined], "the wake is put to rest");
  // Past the wake's first time and its last one, 90 s after it was set.
  ahead();
  await nothingStarts(on, Date.now() + 5_000);
  assert.deepEqual(await reads(on), [PRESSED(at), PRESSED(at)]);
  assert.deepEqual(woken(on), []);
});

// The row above is green because nothing starts: the same run with no Stop, its clock put ahead the same way. The wake that
// comes due while the turn is at work is told once that turn is over.
test("a run with a wake of its own and no Stop, its triggers' clock put ahead the same way: the wake comes once the turn is over", { timeout: 300_000 }, async (t) => {
  const { on, ahead } = await watching(t);
  assert.deepEqual(woken(on), []);
  ahead();
  const asked = on.asked();
  on.finishTyping();
  await until(async () => woken(on), (rows) => rows.length > 0, "the wake's message reaches the run");
  // The turn's last request, and then one for the wake's message.
  await until(async () => on.asked(), (now) => now >= asked + 2, "the model is asked about the wake");
});

/** Ends the pause before the run's next claim, so a row need not wait it out. */
function claimNow({ data, run }) {
  const db = new DatabaseSync(join(data, "store.sqlite"), { timeout: 5_000 });
  try {
    db.prepare("UPDATE runs SET backoff_until = NULL WHERE id = ?").run(run);
  } finally {
    db.close();
  }
}

/** The run's message rows, as the store keeps them. */
function messages({ data, run }) {
  const db = new DatabaseSync(join(data, "store.sqlite"), { readOnly: true, timeout: 5_000 });
  try {
    return db.prepare("SELECT taken_at, refused, body FROM commands WHERE run_id = ? AND kind = 'steer' ORDER BY id").all(run).map((row) => ({ id: JSON.parse(row.body).message_id, trigger: JSON.parse(row.body).origin?.trigger_id, taken: row.taken_at !== null, refused: row.refused }));
  } finally {
    db.close();
  }
}

/** A run that waits for its person on its computer, its runner paused: a Stop pressed there is written, and its end is
 *  not. Killed then, no runner ends it until another takes the run. */
async function waitingPaused(t) {
  const on = await runOnComputer(t, { apart: true, content: "Hand over." });
  await until(() => status(on), (now) => now === "input_required", "the run waits for the person on its computer");
  await paused(on);
  return on;
}
/** A steer alone: refused with 503 while the killed runner's row still says one is there. */
const steer = async (on) => await until(() => on.api("POST", `/runs/${on.run}/messages`, { content: "And this.", expect_mode: "steer" }), (res) => res.status !== 503, "the steer is taken", 120_000);

// A message sent as a steer alone never opens the run (`reopens: false`, runs-over-store.ts message): one accepted before the
// Stop is left out of what is still to come (run-patch.ts opensAfterStop), and the store takes none while the Stop waits.
test("a steer alone accepted before the Stop at the computer leaves the run stopped with at_computer and is withdrawn under refused_messages; a message after the end reads working from its 202, with no runner too", { timeout: 400_000 }, async (t) => {
  const on = await waitingPaused(t);
  const sent = await steer(on);
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const from = Date.now();
  on.driver.pressStop();
  const at = await pressedAt(on, from);
  const read = async () => (await on.api("GET", `/runs/${on.run}`)).body;
  assert.equal((await read()).after_message_id, sent.body.message_id);
  assert.deepEqual(await reads(on), [PRESSED(at), PRESSED(at)]);
  const late = await steer(on);
  assert.deepEqual([late.status, late.body.error?.details?.reason], [412, "mode_not_expected"], JSON.stringify(late.body));
  await killed(on.runner);
  const runner = on.startRunner();
  await everyStopped(on, PRESSED(at), () => true, "as the runner writes the end");
  await until(async () => messages(on)[0], (row) => row.refused !== null, "the end refuses it", 120_000);
  assert.match(messages(on)[0].refused, /stopped before this message was taken, so it did not run/);
  assert.deepEqual((await read()).refused_messages.map((one) => one.message_id), [sent.body.message_id]);
  assert.deepEqual(await reads(on), [PRESSED(at), PRESSED(at)]);

  await killed(runner);
  assert.equal((await on.api("POST", `/runs/${on.run}/messages`, { content: "Look." })).status, 202);
  for (const later of [0, 30_000]) {
    await sleep(later);
    const now = await read();
    assert.deepEqual([["queued", "working"].includes(now.status), now.pending, messages(on)[1].taken], [true, null, false], `${later} ms on: ${now.status}`);
    assert.deepEqual(await reads(on), [null, null]);
  }
});

// A message that opens the run, accepted before the Stop and still to come: the steer alone joins it.
test("a run stopped at its computer never reads stopped while a message accepted before the Stop is still to come, and a steer alone accepted before it then runs too", { timeout: 400_000 }, async (t) => {
  const on = await waitingPaused(t);
  assert.equal((await on.api("POST", `/runs/${on.run}/messages`, { content: "Look." })).status, 202);
  assert.equal((await steer(on)).status, 202);
  on.driver.pressStop();
  await until(async () => on.server.said.out + on.server.said.err, (lines) => /computer_stopped_by_person/.test(lines), "the Stop is written");
  assert.deepEqual(await reads(on), [null, null]);
  await killed(on.runner);
  on.driver.start();
  await until(on.row, (one) => one?.online === true, "agents are let back");
  on.startRunner();
  await until(async () => {
    for (const pending of await reads(on)) assert.notEqual(pending?.kind, "stopped");
    return await status(on);
  }, (now) => now === "completed", "the run goes on", 180_000);
  assert.deepEqual(messages(on).map((row) => [row.taken, row.refused]), [[true, null], [true, null]]);
});

// The turn before broke off by itself, and no runner takes the next: the Stop comes before the message's turn begins.
test("the read never carries broke_off beside at_computer", { timeout: 280_000 }, async (t) => {
  await serverStoreOnTarget();
  const { api, store, start, closeRunner } = await scripted(t);
  const run = await start("keeper", { harness: "claude-agent", more: "\nEnd interrupted." });
  const read = async () => (await api("GET", `/runs/${run}`)).body;
  await until(read, (now) => now.pending?.broke_off === true, "the turn broke off");
  await closeRunner();
  assert.ok((await api("POST", `/runs/${run}/messages`, { content: "Go on." })).status < 300);
  assert.equal((await read()).pending, null);
  const from = Date.now();
  await stopRun(store, { id: run, terminal: false }, { pressedAt: from });
  assert.deepEqual((await read()).pending, PRESSED(new Date(from).toISOString()));
});

test("without NODE_TEST_CONTEXT, AGENTRUN_TEST_PAIRED_BRING_MS changes nothing: the bring of a paired computer keeps its 81 s", () => {
  const route = new URL("../dist/workspace/paired-route.js", import.meta.url).href;
  const bring = (env) => Number(execFileSync(process.execPath, ["-e", `import(${JSON.stringify(route)}).then((m) => console.log(m.PAIRED_BRING_MS))`], { env: { ...process.env, NODE_TEST_CONTEXT: "", ...env }, encoding: "utf8" }));
  assert.equal(bring({ AGENTRUN_TEST_PAIRED_BRING_MS: "3000" }), 81_000);
  assert.equal(bring({ AGENTRUN_TEST_PAIRED_BRING_MS: "3000", NODE_TEST_CONTEXT: "child-v8" }), 3_000);
  for (const value of ["0", "-1", "soon", ""]) assert.equal(bring({ AGENTRUN_TEST_PAIRED_BRING_MS: value, NODE_TEST_CONTEXT: "child-v8" }), 81_000, value);
});

const stop = (id, body, refused = null) => ({ id, kind: "stop", body, refused });
const AT = { at_computer: true, pressed_at: 5 };
for (const [what, commands, says] of [
  ["one at the computer", [stop(1, AT)], 5],
  ["two at the computer", [stop(1, AT), stop(2, { ...AT, pressed_at: 9 }, "over")], 5],
  ["one at the computer, and one on the page it beat", [stop(1, AT), stop(2, {}, "over")], 5],
  ["one on the page, and one at the computer while the turn still worked", [stop(1, {}), stop(2, AT, "over")], 5],
  ["one at the computer that found the turn over", [stop(1, AT, "over")], undefined],
  ["one at the computer that a message went on after", [stop(1, AT), { id: 2, kind: "steer", body: {}, refused: null }], undefined],
  ["one at the computer that a waiting message went on after", [stop(1, { ...AT, went_on: true })], undefined],
  ["one on the page", [stop(1, {})], undefined],
  ["its team's", [stop(1, { by_team: true })], undefined],
  ["a host's pause", [stop(1, { pause: "question" })], undefined],
  ["none", [], undefined],
]) test(`what stopped the run, ${what}: ${says === undefined ? "not " : ""}at its computer`, () => assert.equal(stoppedAtComputer(commands), says));
