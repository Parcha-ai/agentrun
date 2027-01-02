// A run whose computer mounts its workspace's whole disk: a server on a fake Archil disk, its runs' computers the fake
// ones that mount that disk themselves (fixtures/shared-disk-computer.mjs), started, read and continued over the API.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { RUN_LABEL } from "@parcha/agentrun-computer";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { readLaunchBody } from "../dist/run-launch.js";
import { noteOwnRunner } from "../dist/runner/presence.js";
import { saveArchilSettings, storeAgentDisk } from "../dist/archil-settings.js";
import { claimKinds } from "../dist/workspace/computer-deps.js";
import { lostUsersTaker, sweepKeptComputers, sweepServerComputers } from "../dist/workspace/computer-janitor.js";
import { sweepLostComputers } from "../dist/workspace/lost-sweep.js";
import { withFolderRelease } from "../dist/workspace/release-folder.js";
import { serverIdOf } from "../dist/workspace/agent-computer.js";
import { olderComputerKeyOf } from "../dist/store/older-computer-key.js";
import { keptKeyOf } from "../dist/workspace/computer-kept.js";
import { serverFilesKey } from "../dist/store/server-files.js";
import { atOnceKey } from "../dist/store/store.js";
import { agentKey, runKey } from "../dist/workspace/paths.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { seen } from "./fixtures/faux-steps.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { sharedDiskComputers } from "./fixtures/shared-disk-computer.mjs";
import { holdChecks } from "./fixtures/checks-held.mjs";
import { WAKE_EARLIER_RUNNER } from "../dist/run-wakes.js";
import { reachedNow } from "../dist/workspace/outsiders.js";
import { raw } from "./store-target.mjs";
import { armed, fakeClock, LOOK_MS, until } from "./trigger-support.mjs";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";

const STEPS = fileURLToPath(new URL("./fixtures/faux-steps.mjs", import.meta.url));
const REGION = "aws-us-east-1";
const DISK = "dsk-00000000000fa4e0";
const SETTINGS = { diskId: DISK, region: REGION, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" };
const doing = (...steps) => ({ content: `Do: ${JSON.stringify(steps)}` });
const bash = (command) => ["bash", { command }];
const COMPUTER = { kind: "sandbox", provider: "daytona" };

/** A server whose agents `one` and `two` work on computers of their own, their folders on one disk laid out for the
 *  whole of it to be mounted (`layout`: false for a disk that still has the server's files among the agents'). */
async function world(t, { agents = ["one", "two"], computer = COMPUTER, layout = true, tools = ["bash", "read", "write"], env = {}, harness, mountLookMs, ...options } = {}) {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENTRUN_ARCHIL_REGION: REGION, ARCHIL_API_KEY: "not-a-secret", DAYTONA_API_KEY: "not-a-secret", DAYTONA_ARCHIL_EGRESS: "1", AGENTRUN_DAYTONA_SNAPSHOT: "agentrun/computer:test", ...env }, ["AGENTRUN_RUN_WAKES"]);
  const dir = await scratch(t);
  const control = archilControlFetch({ region: REGION });
  const disk = new FakeArchilDisk();
  disk.pageSize = 1000;
  const makeDisk = ({ disk: id }) => (id === undefined ? disk : Object.assign(disk, { id }));
  const computers = sharedDiskComputers(disk, dir);
  // The end of a computer kept from an earlier turn removes its disk user at Archil's control plane by its region's own
  // address: answered by the fake here too, so nothing leaves this machine.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => (/^https:\/\/[a-z0-9.-]*archil\.com\//.test(String(url?.url ?? url)) ? control.fetch(url, init) : realFetch(url, init));
  t.after(() => { globalThis.fetch = realFetch; });
  const lines = [];
  const server = await serve(t, { runnerTiming: { computerBackoffMs: 200 }, faux: STEPS, runLog: (line) => lines.push(line), archilControl: { fetch: control.fetch, makeDisk }, archil: { makeDisk, control: { fetch: control.fetch } }, computers: { load: computers.load, ...(mountLookMs ? { mountLookMs } : {}) }, computerLoad: computers.load, ...options });
  computers.hooks.accepts = (token) => control.accepts(DISK, token);
  t.after(computers.close);
  await saveArchilSettings(server.store, SETTINGS);
  if (layout) await server.store.settings.put(serverFilesKey(DISK), { switched: true, done: true });
  for (const id of agents) {
    assert.equal((await server.api("POST", "/agents", agent(id, { tools, computer, ...(harness ? { harness } : {}) }))).status, 201);
    await storeAgentDisk(server.store, id, { diskId: DISK });
  }
  const launchOf = async (runId) => readLaunchBody((await server.store.runs.launch(runId)).body);
  const read = async (runId) => (await server.api("GET", `/runs/${runId}`)).body;
  const told = () => lines.join("\n");
  /** The run at rest after a turn: its read. */
  const turned = async (runId, states = ["completed"]) => {
    await follow(server.api, runId, states);
    return read(runId);
  };
  const start = async (id, body) => {
    const made = await server.api("POST", `/agents/${id}/runs`, body);
    assert.equal(made.status, 202, JSON.stringify(made.body));
    return made.body.run_id;
  };
  const send = async (runId, input) => {
    const sent = await server.api("POST", `/runs/${runId}/messages`, input);
    assert.equal(sent.status, 202, `${JSON.stringify(sent.body)}\n${told()}`);
  };
  const onDisk = (path) => (disk.files.has(path) ? Buffer.from(disk.files.get(path)).toString() : undefined);
  /** The janitor's pass over what was left for later: kept computers and disk users still to be removed. */
  const sweep = (ahead = 0) => sweepKeptComputers({
    store: { computerLedger: server.store.computerLedger, settings: server.store.settings, runs: server.store.runs, sealedKeys: { ...server.store.sealedKeys, clock: async () => (await server.store.sealedKeys.clock()) + ahead } },
    computers: { kinds: claimKinds({}), providers: { daytona: () => computers.provider }, keyOf: async (name) => process.env[name] },
    env: process.env, sealKey: Buffer.from(process.env.AGENTRUN_SEAL_KEY, "base64"), leftStart: {},
  });
  const holds = (computer) => control.accepts(DISK, computer.mount.token);
  /** The server's pass over the lost computers, `ahead` of the store's clock; `over`: what a row gives in place of it. */
  const askLost = ({ ahead = 0, clock = () => server.store.sealedKeys.clock(), ...over } = {}) => {
    const { runs, settings, commands, computerIntervals, sealedKeys } = server.store;
    const takeUsers = lostUsersTaker?.({ settings, sealedKeys, env: process.env, sealKey: Buffer.from(process.env.AGENTRUN_SEAL_KEY, "base64") });
    return sweepLostComputers({ store: { runs, settings, commands, computerIntervals, sealedKeys: { ...sealedKeys, clock: async () => (await clock()) + ahead } }, providerOf: async () => computers.provider, takeUsers, server: () => serverIdOf(server.store), saveMs: 5_000, ...over });
  };
  const lostRows = async () => (await server.store.settings.all({ prefix: "lost_computer:" })).map((row) => row.value);
  return { ...server, disk, computers, lines, told, launchOf, read, turned, start, send, onDisk, sweep, holds, askLost, lostRows };
}

const WHOLE = { one_file_system: "workspace" };
const answer = (run) => run.result?.final_answer ?? "";

test("a run that says workspace has the whole disk mounted in its computer, starts in its agent's folder, and nothing is copied in or out", async (t) => {
  const at = await world(t);
  await at.disk.putObject(`${agentKey("two")}/theirs.txt`, Buffer.from("of the other agent\n"));
  await at.disk.putObject("server/secret.txt", Buffer.from("of the server\n"));
  const run = await at.start("one", { input: doing(bash(`pwd; cat ../../${agentKey("two")}/theirs.txt ../${agentKey("two").slice("agents/".length)}/theirs.txt; ls ../../server 2>/dev/null; echo mine > mine.txt`)), ...WHOLE });
  const done = await at.turned(run);
  assert.equal((await at.api("GET", "/capabilities")).body.features.whole_disk, true, at.told());
  assert.equal(done.one_file_system, "workspace", at.told());
  assert.equal((await at.launchOf(run)).oneFileSystem, "workspace");
  const [computer, ...more] = at.computers.computers;
  assert.equal(more.length, 0);
  assert.equal(computer.options.sharedMount, true, "its provider's shared mount is on");
  assert.deepEqual({ shared: computer.mount.shared, disk: computer.mount.disk, cwd: computer.mount.cwd, hidden: computer.mount.hidden, alone: computer.mount.alone }, { shared: true, disk: DISK, cwd: agentKey("one"), hidden: ["server"], alone: undefined });
  // The computer's /workspace is a folder of this machine here.
  assert.match(answer(done), new RegExp(`^Done:\\n.*/box-\\w+/${agentKey("one")}$`, "m"), at.told());
  assert.match(answer(done), /of the other agent/);
  assert.doesNotMatch(answer(done), /secret\.txt/, "the server's own folder is not there");
  assert.equal(at.onDisk(`${agentKey("one")}/mine.txt`), "mine\n", "written to the disk itself");
  assert.equal(computer.calls.some(([method]) => method.startsWith("tar.")), false, "nothing is copied in or out");
  assert.equal(done.folder_sync_failed, undefined);
});

test("two runs side by side on one disk each work in their own agent's folder, and an agent's next run sees the last one's files", async (t) => {
  const at = await world(t);
  const [first, other] = await Promise.all([
    at.start("one", { input: doing(bash("echo one > kept.txt; pwd")), ...WHOLE }),
    at.start("two", { input: doing(bash("echo two > kept.txt; pwd")), ...WHOLE }),
  ]);
  await at.turned(first);
  await at.turned(other);
  assert.equal(at.onDisk(`${agentKey("one")}/kept.txt`), "one\n", at.told());
  assert.equal(at.onDisk(`${agentKey("two")}/kept.txt`), "two\n");
  const next = await at.start("one", { input: doing(["read", { path: "kept.txt" }]), ...WHOLE });
  assert.match(answer(await at.turned(next)), /\bone\b/, at.told());
});

/** Everything the model was given when it was last asked about the message `asked` ends in: its system prompt and notes. */
const givenFor = (asked) => JSON.stringify(seen.findLast((context) => JSON.stringify(context.messages.findLast((message) => message.role === "user")).includes(asked)));
const HOOK = { name: "from-outside", source: { kind: "webhook" }, target: { kind: "start_run", agent_id: "one", input: { content: "Hello." } } };
const LOOK = "echo \"at $(pwd)\"; cat kept.txt; echo \"beside: $(ls ..)\"; echo \"above: $(ls ../..)\"";
const where = (text) => /\bat \/.*\/(agents\/\S+)$/m.exec(text)?.[1];
const beside = (text) => /^beside: ([\s\S]*?)\nabove: /m.exec(text)?.[1].split("\n");

test("a run with the whole disk rests and goes on at another computer: the same session, the same folder, its files there", async (t) => {
  const at = await world(t);
  const run = await at.start("one", { input: doing(bash("echo first > kept.txt; pwd")), ...WHOLE });
  await at.turned(run);
  await at.send(run, doing(bash(LOOK)));
  const done = await at.turned(run);
  assert.equal(at.computers.computers.length, 2, at.told());
  assert.equal(at.computers.computers[1].mount.alone, undefined);
  assert.equal(where(answer(done)), agentKey("one"), answer(done));
  assert.match(answer(done), /^first$/m);
  assert.match(givenFor("beside"), /echo first > kept\.txt/, "the session is the same one");
  assert.match(givenFor("beside"), /computer mounts the whole workspace|whole workspace/);
});

test("a run with the whole disk whose agent gets a trigger from outside goes on with its agent's folder alone, and with the whole disk once the trigger is gone", async (t) => {
  const at = await world(t);
  await at.disk.putObject(`${agentKey("two")}/theirs.txt`, Buffer.from("of the other agent\n"));
  const run = await at.start("one", { input: doing(bash("echo first > kept.txt")), ...WHOLE });
  await at.turned(run);
  const hook = await at.api("POST", "/triggers", HOOK);
  assert.equal(hook.status, 201, JSON.stringify(hook.body));

  await at.send(run, doing(bash(`${LOOK}; echo second > second.txt`)));
  const alone = await at.turned(run);
  const second = at.computers.computers[1];
  assert.deepEqual({ alone: second.mount.alone, cwd: second.mount.cwd, hidden: second.mount.hidden }, { alone: true, cwd: agentKey("one"), hidden: undefined }, at.told());
  assert.equal(where(answer(alone)), agentKey("one"), "at the same path");
  assert.match(answer(alone), /^first$/m, "its own files are there");
  assert.deepEqual(beside(answer(alone)), [agentKey("one").slice("agents/".length)], "no other agent's folder");
  assert.equal(at.onDisk(`${agentKey("one")}/second.txt`), "second\n");
  assert.match(givenFor("second.txt"), /has that folder alone mounted/);
  assert.equal((await at.read(run)).one_file_system, "workspace", "the run keeps what it began with");

  assert.equal((await at.api("DELETE", `/triggers/${hook.body.id}`)).status, 204);
  await at.send(run, doing(bash(`${LOOK}; cat second.txt`)));
  const whole = await at.turned(run);
  assert.equal(at.computers.computers[2].mount.alone, undefined, at.told());
  assert.match(answer(whole), /^second$/m);
  assert.equal(beside(answer(whole)).length, 2, answer(whole));
});

test("a start on a disk that still has the server's files among the agents' is refused, and nothing is written", async (t) => {
  const at = await world(t, { layout: false });
  const refused = await at.api("POST", "/agents/one/runs", { input: doing(), ...WHOLE });
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error.fields.map(({ field, reason }) => [field, reason]), [["one_file_system", "not_allowed"]]);
  assert.match(refused.body.error.fields[0].message, /no disk yet that is laid out/, "it names the disk, not the computer");
  assert.equal((await at.api("GET", "/runs")).body.runs.length, 0);
  assert.equal(at.computers.computers.length, 0);
});

test("a file held for a check is not written to the mounted disk before it is let through", async (t) => {
  const at = await world(t);
  holdChecks(t, (size) => size > 100 * 1024);
  const run = await at.start("one", { input: doing(["write", { path: "big.txt", content: { $repeat: ["x\n", 100 * 1024] } }], ["write", { path: "small.txt", content: "fine\n" }]), ...WHOLE });
  const done = await at.turned(run, ["completed", "failed"]);
  assert.equal(done.status, "completed", JSON.stringify(done.error));
  assert.equal(at.onDisk(`${agentKey("one")}/big.txt`), undefined, answer(done).slice(0, 400));
  assert.equal(at.computers.computers[0].calls.some(([method, params]) => method === "files.write" && params.path.endsWith("/big.txt")), false, "not one byte of it was sent to the computer");
  assert.equal(at.onDisk(`${agentKey("one")}/small.txt`), "fine\n");
});

test("a command still running in a computer with the whole disk does not hold up a turn that gets its agent's folder alone: it is ended, what it wrote is saved, and the model is told once that it was cut off", async (t) => {
  const at = await world(t, { tools: ["bash", "bash_background", "bash_output"] });
  const run = await at.start("one", { input: doing(["bash_background", { command: "echo written > cmd.txt; sleep 600" }], bash("until [ -s cmd.txt ]; do sleep 0.05; done")), command_seconds: 120, ...WHOLE });
  const began = await at.turned(run, ["completed", "failed"]);
  assert.equal(began.status, "completed", `${JSON.stringify(began.error)}\n${at.told()}`);
  assert.equal(at.computers.live().length, 1, `the computer is kept with its command\n${at.told()}`);
  assert.equal((await at.api("POST", "/triggers", HOOK)).status, 201);

  await at.send(run, doing(bash("cat cmd.txt")));
  const done = await at.turned(run, ["completed", "failed"]);
  assert.equal(done.status, "completed", `${JSON.stringify(done.error)}\n${at.told()}`);
  const [first, second] = at.computers.computers;
  assert.deepEqual([first.ended, first.released, second.mount.alone], [true, "delete", true], at.told());
  assert.match(answer(done), /^written$/m);
  const told = () => givenFor("cat cmd.txt").match(/background process \d+ ended: its computer was lost/g)?.length ?? 0;
  assert.equal(told(), 1, givenFor("cat cmd.txt").slice(-3000));
  await at.send(run, doing(bash("echo again")));
  await at.turned(run);
  assert.equal(givenFor("echo again").match(/background process \d+ ended: its computer was lost/g)?.length, 1, "told once, and kept in the session as told");
});

const EARLIER = () => ({ runner: "old", incarnation: "old-1", refused: null, host: null, port: null, seenAt: Date.now(), version: "0.1.0-beta.1999", slots: 1 });

test("with a runner of an earlier release there, what would open a turn with the whole disk is refused with nothing written, and the run's wake is kept and handed over once that runner is gone", async (t) => {
  const clock = fakeClock(new Date().toISOString());
  const at = await world(t, { triggerClock: clock, env: { AGENTRUN_RUN_WAKES: "1" } });
  const run = await at.start("one", { input: doing(bash("echo begun")), ...WHOLE });
  await at.turned(run);
  // The run's one wake, as its own `wake` tool writes it.
  const due = clock.now() + 3_600_000;
  await at.store.triggers.create({ id: "look", agentId: "one", name: "wake look", enabled: true, source: { kind: "schedule", at: new Date(due).toISOString() }, nextAt: due, catchupWindowS: 3_600, target: { kind: "message_run", run_id: run, input: { content: "Wake." }, wake: { by: "run", reason: "look again", until: new Date(due + 86_400_000).toISOString() } } });
  await at.store.runners.put(EARLIER());
  assert.equal((await at.api("GET", "/capabilities")).body.features.whole_disk, false, "a start with the field would be refused");

  const runs = (await at.api("GET", "/runs")).body.runs.length;
  const refused = await at.api("POST", "/agents/one/runs", { input: doing(), ...WHOLE });
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.equal(refused.body.error.retryable, true);
  assert.equal((await at.api("GET", "/runs")).body.runs.length, runs, "nothing is written");
  const message = await at.api("POST", `/runs/${run}/messages`, doing(bash("pwd")));
  assert.equal(message.status, 503, JSON.stringify(message.body));
  const plain = await at.api("POST", "/agents/two/runs", { input: doing() });
  assert.equal(plain.status, 202, `a start without the field is taken: ${JSON.stringify(plain.body)}`);

  const turns = at.computers.computers.length;
  await armed(clock, due);
  clock.to(new Date(due + 1_000).toISOString());
  const firing = async () => (await at.api("GET", "/triggers/look")).body.last_firing;
  await until(async () => (await firing())?.reason === WAKE_EARLIER_RUNNER, 10_000, "the wake is kept, saying what it waits for");
  assert.equal((await firing()).status, "due", "neither missed nor done");
  const waiting = await at.read(run);
  assert.equal(waiting.status, "completed", "it opened no turn");
  assert.equal(waiting.wake.trigger_id, "look");
  assert.equal(waiting.wake_missed, undefined);
  assert.equal(at.computers.computers.length, turns);

  await at.store.runners.remove("old", "old-1");
  await armed(clock, clock.now() + LOOK_MS);
  clock.to(new Date(clock.now() + LOOK_MS + 1_000).toISOString());
  await until(async () => (await at.store.commands(run, 0)).some((row) => row.body?.message_id?.startsWith("fir_")), 10_000, "the wake is handed over");
  assert.equal((await at.read(run)).one_file_system, "workspace");
});

test("a computer kept from the turn before with the whole disk is saved and read back as ended before one with the agent's folder alone is started", async (t) => {
  const at = await world(t, { tools: ["bash", "ask_person"] });
  const run = await at.start("one", { input: doing(bash("echo first > kept.txt"), ["ask_person", { question: "Go on?" }]), ...WHOLE });
  await follow(at.api, run, ["input_required"]);
  await until(async () => (await at.read(run)).claim === null, 10_000, "the run rests");
  assert.equal(at.computers.live().length, 1, `the computer is kept for the answer\n${at.told()}`);
  assert.equal((await at.api("POST", "/triggers", HOOK)).status, 201);
  const [first] = at.computers.computers;
  // What a program wrote there since, which only the save at its end takes to the disk.
  await first.client.call("files.write", { path: `/workspace/${agentKey("one")}/late.txt`, data: Buffer.from("late\n").toString("base64") });
  await at.send(run, { content: "Yes." });
  const done = await at.turned(run, ["completed", "failed"]);
  assert.equal(done.status, "completed", `${JSON.stringify(done.error)}\n${at.told()}`);
  assert.deepEqual([first.ended, first.released], [true, "delete"], at.told());
  assert.equal(at.onDisk(`${agentKey("one")}/late.txt`), "late\n");
});

test("triggers that can't be read count as a way in from outside, after the read was tried as the claim's other reads are", async () => {
  const launch = {};
  const failing = (times, rows = []) => {
    let asked = 0;
    return { asked: () => asked, store: { triggers: { list: async () => { if (++asked <= times) throw new Error("not read"); return rows; } } } };
  };
  const once = failing(1);
  assert.equal(await reachedNow(once.store, "one", launch), false, "a read that fails once and then works");
  assert.equal(once.asked(), 2);
  const never = failing(Infinity);
  assert.equal(await reachedNow(never.store, "one", launch), true);
  assert.equal(never.asked(), 3);
  assert.equal(await reachedNow(failing(0, [{ enabled: true, source: { kind: "from-a-later-version" } }]).store, "one", launch), true, "a kind this server does not know counts at once");
});

test("a run with the whole disk whose agent has a trigger row that can't be read goes on with its agent's folder alone", async (t) => {
  const at = await world(t);
  const run = await at.start("one", { input: doing(bash("echo first > kept.txt")), ...WHOLE });
  await at.turned(run);
  const set = await at.api("POST", "/triggers", { name: "on", source: { kind: "schedule", every_s: 3_600 }, target: { kind: "start_run", agent_id: "one", input: { content: "Go." } } });
  assert.equal(set.status, 201, JSON.stringify(set.body));
  const db = await raw(join(at.data, "store.sqlite"));
  try {
    assert.equal((await db.run("UPDATE triggers SET source = ? WHERE id = ?", "{}", set.body.id)).changes, 1);
  } finally {
    await db.close();
  }
  await at.send(run, doing(bash(LOOK)));
  const done = await at.turned(run);
  assert.equal(at.computers.computers[1].mount.alone, true, at.told());
  assert.equal(beside(answer(done)).length, 1);
});

test("the runner changes in the middle of a turn after a trigger from outside was set: the turn goes on in a new computer with the agent's folder alone", async (t) => {
  // The runner that takes over is this build's, as the first is: a switched disk's runs go to no other.
  const own = { runner: "a-runner-that-changes", incarnation: "one" };
  noteOwnRunner(own);
  const at = await world(t, { runnerTiming: { name: own.runner, incarnation: own.incarnation, leaseMs: 2_000, renewEveryMs: 200, stopMarginMs: 500, pollMs: 50, commandPollMs: 50, interruptBackoffMs: 50 } });
  const run = await at.start("one", { input: doing(bash("echo first > kept.txt; touch up; sleep 60"), bash(LOOK)), ...WHOLE });
  await until(() => at.onDisk(`${agentKey("one")}/up`) !== undefined || at.computers.computers.some((one) => (one.sync(), at.onDisk(`${agentKey("one")}/up`) !== undefined)), 20_000, "its command is at work");
  assert.equal((await at.api("POST", "/triggers", HOOK)).status, 201);
  await at.crashRunner();
  await follow(at.api, run, ["completed", "failed"], { deadlineMs: 60_000 });
  const done = await at.read(run);
  assert.equal(done.status, "completed", `${JSON.stringify(done.error)}\n${at.told()}`);
  const [first, second] = at.computers.computers;
  assert.deepEqual([first.ended, first.released, second.mount.alone], [true, "delete", true], at.told());
  assert.equal(where(answer(done)), agentKey("one"), answer(done));
  assert.match(answer(done), /^first$/m);
  assert.equal(beside(answer(done)).length, 1);
});

test("a sweep and a run's end reach a kept computer with a shared disk through its provider's shared mount, which saves what it wrote", async (t) => {
  const at = await world(t, { tools: ["bash", "ask_person"] });
  const rest = async () => {
    const run = await at.start("one", { input: doing(bash("true"), ["ask_person", { question: "Go on?" }]), ...WHOLE });
    await follow(at.api, run, ["input_required"]);
    await until(async () => (await at.read(run)).claim === null, 10_000, "the run rests");
    return run;
  };
  const write = (computer, name) => computer.client.call("files.write", { path: `/workspace/${agentKey("one")}/${name}`, data: Buffer.from(`${name}\n`).toString("base64") });

  const swept = await rest();
  await until(async () => at.computers.live().length === 1, 10_000, `a computer is kept\n${at.told()}`);
  const [first] = at.computers.live();
  await write(first, "swept.txt");
  const kept = await at.store.settings.get(keptKeyOf(swept));
  assert.equal(kept.sharedMount, true, "the kept row says what its computer mounts");
  const loaded = [];
  const sealKey = Buffer.from(process.env.AGENTRUN_SEAL_KEY, "base64");
  await sweepKeptComputers({
    store: { computerLedger: at.store.computerLedger, settings: at.store.settings, runs: at.store.runs, sealedKeys: { ...at.store.sealedKeys, clock: async () => kept.until + 1 } },
    computers: { kinds: claimKinds({}), providers: { daytona: (options) => { loaded.push(options); return at.computers.provider; } }, keyOf: async (name) => process.env[name] },
    env: process.env, sealKey, leftStart: {},
  });
  assert.equal(loaded.at(-1)?.sharedMount, true, "its provider's shared mount is on");
  assert.deepEqual([first.ended, first.released], [true, "delete"], at.told());
  assert.equal(at.onDisk(`${agentKey("one")}/swept.txt`), "swept.txt\n");

  const cancelled = await rest();
  await until(async () => at.computers.live().length === 1, 10_000, `a computer is kept\n${at.told()}`);
  const [second] = at.computers.live();
  await write(second, "ended.txt");
  assert.equal((await at.api("POST", `/runs/${cancelled}/cancel`)).status, 202);
  await follow(at.api, cancelled, ["cancelled"]);
  await until(() => second.ended, 20_000, `the run's end lets its computer go\n${at.told()}`);
  assert.equal(second.options.sharedMount, true);
  assert.equal(at.onDisk(`${agentKey("one")}/ended.txt`), "ended.txt\n");
});

/** The text of a model request's content, whatever its shape. */
const textIn = (content) => (typeof content === "string" ? content : (content ?? []).map((part) => (part.type === "text" ? part.text : part.type === "tool_result" ? textIn(part.content) : "")).join(""));

/** Claude's model for a run: `Do:` lists the commands, run one by one with its shell, then `Done:` and what each answered. */
async function claudeModel(t) {
  const requests = [];
  const asked = ({ body }) => {
    const messages = body.messages ?? [];
    const at = messages.findLastIndex((message) => message.role === "user" && /Do: \[/.test(textIn(message.content)));
    if (at < 0) return {};
    const steps = JSON.parse(/Do: (\[.*\])/.exec(textIn(messages[at].content))[1]);
    const results = messages.slice(at + 1).flatMap((message) => (message.role === "user" && Array.isArray(message.content) ? message.content.filter((part) => part.type === "tool_result") : []));
    return { step: steps[results.length], results };
  };
  const gateway = await startFauxGateway({
    call: (request) => {
      requests.push(request.body);
      const { step } = asked(request);
      return step ? { id: `toolu_${requests.length}`, name: `mcp__hands__${step[0]}`, input: step[1] } : undefined;
    },
    text: (request) => `Done:\n${(asked(request).results ?? []).map((result) => textIn(result.content)).join("\n---\n")}`,
  });
  t.after(() => gateway.close());
  return { gateway, requests };
}

/** What each harness needs of the server, and how a message asks its model for one shell command. */
const HARNESSES = {
  pi: async () => ({ options: {}, env: {}, say: (command) => doing(bash(command)) }),
  "claude-agent": async (t) => {
    const { gateway, requests } = await claudeModel(t);
    return {
      options: { faux: undefined },
      env: { ANTHROPIC_BASE_URL: gateway.url, ANTHROPIC_API_KEY: "not-a-secret" },
      say: (command) => doing(bash(command)),
      // The request of the turn asked with `command` holds the turns before it: the session is the same one.
      remembers: (command, earlier) => assert.ok(requests.some((body) => JSON.stringify(body.messages).includes(command) && JSON.stringify(body.messages).includes(earlier)), "the session is the same one"),
    };
  },
  codex: async (t) => {
    const dir = await scratch(t);
    const standIn = join(dir, "codex-stand-in.mjs");
    await copyStandIn(standIn);
    const log = join(dir, "methods.log");
    // The stand-in sends its model what it is about to say, the call's answer among it: said back as it is.
    const gateway = await startFauxGateway({ text: ({ body }) => textIn(body.input?.at(-1)?.content?.map((part) => ({ type: "text", text: part.text }))) });
    t.after(() => gateway.close());
    return {
      options: { faux: undefined },
      env: {
        AGENTRUN_CODEX_STANDIN: "1",
        AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote", FAKE_CODEX_LOG: log } }),
        AGENT_MODEL_BASE_URL: `${gateway.url}/v1`, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: "not-a-secret", AGENT_MODEL_PRICE: "1,2,0.5",
      },
      say: (command) => ({ content: `call bash ${JSON.stringify({ command })}` }),
      // The thread is taken up again on the computer the run goes on at, never started anew.
      remembers: async () => {
        const methods = (await readFile(log, "utf8")).split("\n");
        assert.deepEqual([methods.filter((method) => method.includes("thread/start")).length, methods.some((method) => method.includes("thread/resume"))], [1, true], methods.join(" "));
      },
    };
  },
};

for (const [harness, prepare] of Object.entries(HARNESSES)) {
  test(`${harness}: a run with the whole disk goes on at other computers with the same session and folder, and with its agent's folder alone while somebody outside can reach it`, { timeout: 180_000 }, async (t) => {
    const { options, env, say, remembers } = await prepare(t);
    const at = await world(t, { ...options, env, computer: { kind: "sandbox", provider: "daytona" }, harness });
    await at.disk.putObject(`${agentKey("two")}/theirs.txt`, Buffer.from("of the other agent\n"));
    const done = async (run) => {
      await follow(at.api, run, ["completed", "failed"], { deadlineMs: 120_000 });
      const read = await at.read(run);
      assert.equal(read.status, "completed", `${JSON.stringify(read.error)}\n${at.told().slice(-3000)}`);
      return answer(read);
    };
    const run = await at.start("one", { input: say("echo first > kept.txt"), ...WHOLE });
    await done(run);

    await at.send(run, say(LOOK));
    const second = await done(run);
    assert.equal(at.computers.computers.length, 2, at.told());
    assert.equal(at.computers.computers[1].mount.alone, undefined);
    assert.equal(where(second), agentKey("one"), second);
    assert.match(second, /^first$/m);
    assert.equal(beside(second).length, 2, second);
    await remembers?.("beside:", "echo first > kept.txt");

    const hook = await at.api("POST", "/triggers", HOOK);
    assert.equal(hook.status, 201, JSON.stringify(hook.body));
    await at.send(run, say(LOOK));
    const third = await done(run);
    assert.equal(at.computers.computers[2].mount.alone, true, at.told());
    assert.equal(where(third), agentKey("one"), third);
    assert.match(third, /^first$/m);
    assert.deepEqual(beside(third), [agentKey("one").slice("agents/".length)], "no other agent's folder");

    assert.equal((await at.api("DELETE", `/triggers/${hook.body.id}`)).status, 204);
    await at.send(run, say(LOOK));
    const fourth = await done(run);
    assert.equal(at.computers.computers[3].mount.alone, undefined, at.told());
    assert.equal(beside(fourth).length, 2, fourth);
  });
}

const FAILS = async () => ({ exitCode: 1 });
const folderOf = (at, run) => [...at.disk.files.keys()].filter((key) => key.startsWith(`${runKey("one", run).replace(/\/work$/, "")}/`));

/** A completed run of `one` whose computer stands, its save having failed, with `late.txt` written in its agent's folder
 *  since. `disk`: the disk is well again. */
async function standing(t, { well = true, ...options } = {}) {
  const at = await world(t, options);
  at.computers.hooks.saving = FAILS;
  const run = await at.start("one", { input: doing(bash("echo early > early.txt; echo of the run > $AGENTRUN_RUN_FOLDER/own.txt")), ...WHOLE });
  await at.turned(run);
  await until(async () => (await at.read(run)).claim === null, 10_000, "the run is let go");
  const [computer] = at.computers.live();
  assert.ok(computer, `it stands\n${at.told()}`);
  if (well) at.computers.hooks.saving = undefined;
  // Written in the computer alone: only its save takes it to the disk.
  await writeFile(join(computer.root, agentKey("one"), "late.txt"), "late\n");
  const asked = computer.asked.length;
  return { ...at, run, computer, asked: () => computer.asked.slice(asked) };
}

test("a run deleted by itself: what its computer had not saved is on the disk, the computer is gone, and then the run's own folder, for good", async (t) => {
  const at = await standing(t);
  assert.ok(folderOf(at, at.run).length > 0, "the run has a folder of its own");
  const deleted = await at.api("DELETE", `/runs/${at.run}`);
  assert.equal(deleted.status, 204, `${JSON.stringify(deleted.body)}\n${at.told()}`);
  assert.deepEqual([at.computer.ended, at.asked()], [true, ["save"]]);
  assert.equal(at.onDisk(`${agentKey("one")}/late.txt`), "late\n");
  at.computer.sync();
  assert.deepEqual(folderOf(at, at.run), []);
});

test("a run deleted by itself whose save fails is deleted all the same, its computer ended without one", async (t) => {
  const at = await standing(t, { well: false });
  const deleted = await at.api("DELETE", `/runs/${at.run}`);
  assert.equal(deleted.status, 204, `${JSON.stringify(deleted.body)}\n${at.told()}`);
  assert.deepEqual([at.computer.ended, at.asked()], [true, ["save", "no save"]]);
  assert.equal(at.onDisk(`${agentKey("one")}/late.txt`), undefined);
  assert.deepEqual(folderOf(at, at.run), []);
});

test("a deletion stops, the folder untouched, while the run's computer can't be read back as ended, and goes through when sent again", async (t) => {
  const at = await standing(t);
  const before = folderOf(at, at.run);
  at.computer.lost = true;
  const refused = await at.api("DELETE", `/runs/${at.run}`);
  assert.equal(refused.status, 503, `${JSON.stringify(refused.body)}\n${at.told()}`);
  assert.match(refused.body.error.message, /send the DELETE again/i);
  assert.deepEqual(folderOf(at, at.run), before);
  assert.equal((await at.api("GET", `/runs/${at.run}`)).status, 200);
  at.computer.lost = false;
  assert.equal((await at.api("DELETE", `/runs/${at.run}`)).status, 204, at.told());
  assert.equal(at.computer.ended, true);
  assert.deepEqual(folderOf(at, at.run), []);
});

test("no save is tried for a run stopped at once before, nor for a run deleted with its agent", async (t) => {
  const stopped = await standing(t);
  const row = await stopped.store.runs.get(stopped.run);
  await stopped.store.settings.put(atOnceKey(stopped.run), { started: row.startedAt, asked: true });
  assert.equal((await stopped.api("DELETE", `/runs/${stopped.run}`)).status, 204, stopped.told());
  assert.deepEqual([stopped.computer.ended, stopped.asked()], [true, ["no save"]]);

  const whole = await standing(t);
  assert.equal((await whole.api("POST", "/agents/one/archive")).status < 300, true);
  assert.equal((await whole.api("DELETE", "/agents/one")).status, 204, whole.told());
  assert.deepEqual(whole.asked().filter((one) => one === "save"), []);
});

test("a refused deletion changes nothing: the run's computer and its files are as before", async (t) => {
  const at = await world(t, { tools: ["bash", "ask_person"] });
  const run = await at.start("one", { input: doing(bash("echo kept > kept.txt"), ["ask_person", { question: "Go on?" }]), ...WHOLE });
  await follow(at.api, run, ["input_required"]);
  await until(async () => (await at.read(run)).claim === null && at.computers.live().length === 1, 10_000, "the run rests with its computer");
  const [computer] = at.computers.live();
  const asked = computer.asked.length;
  assert.equal((await at.api("DELETE", `/runs/${run}`)).status, 409);
  assert.deepEqual([computer.ended, computer.asked.length, at.onDisk(`${agentKey("one")}/kept.txt`)], [false, asked, "kept\n"]);
});

for (const unread of [false, true]) {
  test(`a computer that stands for its failed save keeps its disk's user, and the next release saves, after which the user is gone${unread ? ", also where the read of what stands failed once" : ""}`, async (t) => {
    let reads = 0;
    const watchRunnerStore = ({ settings }) => { const all = settings.all.bind(settings); settings.all = async (query) => { if (/^standing_computer:[^:]+:$/.test(query?.prefix) && ++reads === 1 && unread) throw new Error("not read"); return all(query); }; };
    const at = await standing(t, { watchRunnerStore });
    await at.sweep();
    assert.equal(at.holds(at.computer), true, `the disk still takes its user\n${at.told()}`);
    assert.equal(await at.computer.running(), 0, "every program in it has ended");
    await at.send(at.run, doing(bash("cat late.txt 2>/dev/null; echo again")));
    const done = await at.turned(at.run);
    assert.equal(at.computer.ended, true, at.told());
    assert.equal(at.onDisk(`${agentKey("one")}/late.txt`), "late\n");
    assert.match(answer(done), /^again$/m);
    assert.equal(done.folder_sync_failed, undefined);
    await at.sweep();
    assert.equal(at.holds(at.computer), false, "and its user is gone");
    assert.ok(reads > 0);
  });
}

test("a computer that stands is reached no longer once its deadline has passed", async (t) => {
  const at = await standing(t);
  await at.sweep();
  assert.equal(at.holds(at.computer), true, at.told());
  await at.sweep(3_700_000);
  assert.equal(at.holds(at.computer), false, at.told());
});

test("a cancel has one try to save: where it fails the computer is ended, its disk user gone and the run says so", async (t) => {
  const at = await world(t);
  at.computers.hooks.saving = FAILS;
  const run = await at.start("one", { input: doing(bash("echo unsaved > up.txt; sleep 60")), ...WHOLE });
  await until(async () => at.computers.computers.length === 1 && (await at.computers.computers[0].running()) === 1, 20_000, "its command is at work");
  const [computer] = at.computers.computers;
  assert.equal((await at.api("POST", `/runs/${run}/cancel`)).status, 202);
  await follow(at.api, run, ["cancelled"], { deadlineMs: 60_000 });
  await until(() => computer.ended, 20_000, `it does not stand\n${at.told()}`);
  assert.deepEqual(computer.asked.slice(-2), ["save", "no save"]);
  await until(async () => (await at.read(run)).claim === null, 10_000, "the run is let go");
  await until(async () => (await at.sweep(), !at.holds(computer)), 20_000, `its disk user is gone\n${at.told()}`);
  const read = await at.read(run);
  assert.ok(read.folder_sync_failed, JSON.stringify(read));
});

test("a stop at once on a computer that stands ends it with no save, takes its user back, and nothing says saved", async (t) => {
  const at = await standing(t);
  assert.equal((await at.api("POST", `/runs/${at.run}/cancel?at_once=true`)).status, 202);
  await sweepServerComputers({
    store: at.store, computers: { kinds: claimKinds({}), providers: { daytona: () => at.computers.provider }, keyOf: async (name) => process.env[name] },
    env: process.env, sealKey: Buffer.from(process.env.AGENTRUN_SEAL_KEY, "base64"),
  });
  assert.deepEqual([at.computer.ended, at.asked()], [true, ["no save"]], at.told());
  await at.sweep();
  assert.equal(at.holds(at.computer), false, at.told());
  assert.notEqual((await at.read(at.run)).result?.folder_saved, true);
  assert.doesNotMatch(JSON.stringify(await at.read(at.run)), /folder is saved/);
  assert.equal(at.onDisk(`${agentKey("one")}/late.txt`), undefined);
});

/** A completed run of `one` whose computer stopped answering as it was let go. */
async function lost(t, options = {}) {
  const at = await world(t, options);
  at.computers.hooks.lost = true;
  const first = await at.start("one", { input: doing(bash("echo early > early.txt")), ...WHOLE });
  await at.turned(first);
  await until(async () => (await at.read(first)).claim === null, 10_000, "the run is let go");
  const [computer] = at.computers.live();
  assert.deepEqual((await at.lostRows()).map((row) => [row.agentId, row.id]), [["one", computer?.id]], at.told());
  // That one alone goes on not answering.
  computer.lost = true;
  at.computers.hooks.lost = false;
  // Written in the computer alone: only its save takes it to the disk.
  await writeFile(join(computer.root, agentKey("one"), "late.txt"), "late\n");
  return { ...at, first, computer, answers: () => void (computer.lost = false) };
}

const waiting = async (at, run) => until(async () => JSON.stringify((await at.api("GET", `/runs/${run}/timeline`)).body).includes("The computer from before has not ended yet"), 20_000, `it says what it waits for\n${at.told()}`);

test("a save that answers after a stop at once was asked is never recorded as saved: the run still says its files may be missing", async (t) => {
  const at = await standing(t);
  let pressed;
  // The stop at once comes while the save is out, and the save then answers that it worked.
  at.computers.hooks.saving = async () => { pressed ??= (await at.api("POST", `/runs/${at.run}/cancel?at_once=true`)).status; };
  await at.send(at.run, doing(bash("echo again")));
  await until(() => at.computer.ended, 30_000, at.told());
  await until(async () => (await at.sweep(), !at.holds(at.computer)), 20_000, "its user is gone");
  assert.equal(pressed, 202);
  const read = await at.read(at.run);
  assert.match(read.folder_sync_failed?.message ?? "", /may be missing/, JSON.stringify(read));
  assert.doesNotMatch(JSON.stringify(read), /folder is saved/);
});

test("a stop at once on a run whose computer is lost takes its disk user back at once", async (t) => {
  const at = await lost(t);
  await at.askLost();
  await at.sweep();
  assert.equal(at.holds(at.computer), true, `kept for the save it may still make\n${at.told()}`);
  assert.equal((await at.api("POST", `/runs/${at.first}/cancel?at_once=true`)).status, 202);
  await at.askLost();
  await until(async () => (await at.sweep(), !at.holds(at.computer)), 20_000, `its disk user is gone\n${at.told()}`);
  assert.equal((await at.lostRows()).length, 1, "and it is still on record until it is read back as ended");
  at.answers();
  await at.askLost();
  assert.deepEqual([at.computer.ended, await at.lostRows(), at.onDisk(`${agentKey("one")}/late.txt`)], [true, [], undefined], at.told());
});

test("a run deleted by itself whose computer is lost: the deletion stops, the folder untouched, and goes through once it answers", async (t) => {
  const at = await lost(t);
  const folder = () => [...at.disk.files.keys()].filter((key) => key.startsWith(`${runKey("one", at.first).replace(/\/work$/, "")}/`));
  await at.disk.putObject(`${runKey("one", at.first)}/own.txt`, Buffer.from("of the run\n"));
  const before = folder();
  const stopped = await at.api("DELETE", `/runs/${at.first}`);
  assert.equal(stopped.status, 503, `${JSON.stringify(stopped.body)}\n${at.told()}`);
  assert.deepEqual([folder(), at.computer.ended], [before, false]);
  at.answers();
  assert.ok((await at.api("DELETE", `/runs/${at.first}`)).status < 300, at.told());
  assert.deepEqual([at.computer.ended, at.onDisk(`${agentKey("one")}/late.txt`), folder(), await at.lostRows()], [true, "late\n", [], []], at.told());
});

test("a lost computer: another run of its agent waits until it is read back as ended, then goes on; a run of another agent isn't held up; one that answers again is saved first", async (t) => {
  const at = await lost(t);
  const held = await at.start("one", { input: doing(bash("cat late.txt; echo went on")), ...WHOLE });
  await waiting(at, held);
  await until(async () => (await at.read(held)).computer_wait?.reason === "unreached", 20_000, "its read says what it waits for");
  const other = await at.start("two", { input: doing(bash("echo two")), ...WHOLE });
  await at.turned(other);
  await at.askLost();
  assert.equal((await at.lostRows()).length, 1, "it still does not answer");
  assert.equal(at.computers.computers.filter((one) => one.mount.cwd === agentKey("one")).length, 1, "no other computer of the agent's started");
  at.answers();
  await at.askLost();
  assert.deepEqual([at.computer.ended, await at.lostRows()], [true, []], at.told());
  assert.equal(at.onDisk(`${agentKey("one")}/late.txt`), "late\n");
  const done = await at.turned(held);
  assert.match(answer(done), /^late\nwent on$/m, at.told());
});

test("past the set time a run that never worked rests and says so, and its next message starts it", async (t) => {
  const at = await lost(t);
  const held = await at.start("one", { input: doing(bash("echo went on")), ...WHOLE });
  await waiting(at, held);
  const row = await at.store.settings.get(olderComputerKeyOf(held));
  assert.ok(row, "the wait that is there for an older computer");
  await at.store.settings.put(olderComputerKeyOf(held), { ...row, since: Date.now() - 11 * 60_000 });
  await follow(at.api, held, ["input_required", "stopped", "failed", "completed"], { deadlineMs: 60_000 });
  const rested = await at.read(held);
  assert.deepEqual([rested.status, rested.state, rested.pending?.computer_unavailable !== undefined], ["input_required", "idle", true], `${JSON.stringify(rested)}\n${at.told()}`);
  assert.equal(at.computers.computers.length, 1);
  at.answers();
  await at.askLost();
  await at.send(held, { content: "Try again." });
  assert.match(answer(await at.turned(held)), /^went on$/m, at.told());
});

test("a run that rests past the set time tries again at its next wake, and never beside a computer that is not read back as ended", async (t) => {
  const clock = fakeClock(new Date().toISOString());
  // The run sets its wake itself, with its own tool: on Claude Code, whose model is a gateway here.
  const { options, env } = await HARNESSES["claude-agent"](t);
  const at = await world(t, { ...options, env: { ...env, AGENTRUN_RUN_WAKES: "1" }, harness: "claude-agent", triggerClock: clock, tools: ["bash", "wake"], childRuns: { log: () => {} } });
  const held = await at.start("one", { input: doing(["wake", { action: "set", reason: "Look again.", every_s: 3_600 }], bash("echo begun")), ...WHOLE });
  await at.turned(held);
  await until(async () => (await at.read(held)).claim === null, 10_000, "the run is let go");
  const { wake } = await at.read(held);
  assert.ok(wake?.trigger_id, JSON.stringify(await at.read(held)));
  at.computers.hooks.lost = true;
  const other = await at.start("one", { input: doing(bash("true")), ...WHOLE });
  await at.turned(other);
  await until(async () => (await at.lostRows()).length === 1, 20_000, `it is on record\n${at.told()}`);
  const [row] = await at.lostRows();
  const gone = at.computers.computers.find((one) => one.id === row.id);
  gone.lost = true;
  at.computers.hooks.lost = false;
  const fire = async () => {
    const { next_at: next } = (await at.api("GET", `/triggers/${wake.trigger_id}`)).body;
    await armed(clock, Date.parse(next));
    clock.to(new Date(Date.parse(next) + 1_000).toISOString());
  };
  await fire();
  await waiting(at, held);
  await at.store.settings.put(olderComputerKeyOf(held), { ...(await at.store.settings.get(olderComputerKeyOf(held))), since: Date.now() - 11 * 60_000 });
  await until(async () => (await at.read(held)).pending?.computer_unavailable !== undefined, 60_000, `it rests\n${at.told()}`);
  assert.equal(at.computers.computers.length, 2, "no computer was started for it beside the lost one");
  gone.lost = false;
  await at.askLost();
  await fire();
  await until(async () => (await at.read(held)).status === "completed", 60_000, `the wake tries again, and the run goes on\n${at.told()}`);
});

test("the lost computer's own run is cancelled: the sweep reads the computer as ended, and the agent's other run goes on", async (t) => {
  const at = await world(t);
  const first = await at.start("one", { input: doing(bash("sleep 60")), ...WHOLE });
  await until(async () => at.computers.computers.length === 1 && (await at.computers.computers[0].running()) === 1, 20_000, "its command is at work");
  at.computers.computers[0].lost = true;
  assert.equal((await at.api("POST", `/runs/${first}/cancel`)).status, 202);
  await follow(at.api, first, ["cancelled"], { deadlineMs: 60_000 });
  await until(async () => (await at.lostRows()).length === 1, 20_000, `it is on record\n${at.told()}`);
  const held = await at.start("one", { input: doing(bash("echo went on")), ...WHOLE });
  await waiting(at, held);
  at.computers.computers[0].lost = false;
  await at.askLost();
  assert.match(answer(await at.turned(held)), /^went on$/m, at.told());
});

test("a computer that stands for its failed save holds up its own run alone", async (t) => {
  const at = await standing(t, { well: false });
  assert.deepEqual(await at.lostRows(), []);
  at.computers.hooks.saving = undefined;
  const other = await at.start("one", { input: doing(bash("echo beside")), ...WHOLE });
  assert.match(answer(await at.turned(other)), /^beside$/m, at.told());
});

test("a shared mount that goes away in the middle of a turn: two looks find it gone, its disk user is taken back and it is ended with no save; another agent's run goes on", async (t) => {
  const at = await world(t, { mountLookMs: 300 });
  const run = await at.start("one", { input: doing(bash("sleep 4"), bash("echo after")), ...WHOLE });
  await until(async () => at.computers.computers.length === 1 && (await at.computers.computers[0].running()) === 1, 20_000, "its command is at work");
  const [computer] = at.computers.computers;
  const other = await at.start("two", { input: doing(bash("echo two")), ...WHOLE });
  computer.unmounted = true;
  await until(async () => computer.ended && (await at.lostRows()).length === 0, 10_000, "it is ended and its record taken away");
  assert.deepEqual([computer.asked, at.holds(computer), await at.lostRows()], [["no save"], false, []], at.told());
  await at.turned(other);
  const done = await at.turned(run);
  assert.match(answer(done), /^after$/m, at.told());
  assert.equal(at.computers.computers.filter((one) => one.mount.cwd === agentKey("one")).length, 2, "the turn went on in a new computer");
});

for (const unwritten of [false, true]) {
  test(`the watch goes on after it said a mount is gone: the turn's new computer that loses its mount is ended too${unwritten ? ", and a report that fails at its first write is made again" : ""}`, async (t) => {
    let writes = 0;
    const watchRunnerStore = ({ settings }) => { const put = settings.putIfAbsent.bind(settings); settings.putIfAbsent = async (key, ...rest) => { if (key.startsWith("lost_computer:") && ++writes === 1 && unwritten) throw new Error("not written"); return put(key, ...rest); }; };
    const at = await world(t, { mountLookMs: 300, watchRunnerStore });
    const run = await at.start("one", { input: doing(bash("sleep 4"), bash("sleep 4"), bash("echo after")), ...WHOLE });
    for (const nth of [0, 1]) {
      await until(async () => (await at.computers.computers[nth]?.running()) === 1, 30_000, at.told());
      at.computers.computers[nth].unmounted = true;
      await until(async () => at.computers.computers[nth].ended && (await at.lostRows()).length === 0, 10_000, `computer ${nth} is ended\n${at.told()}`);
    }
    assert.match(answer(await at.turned(run)), /^after$/m, at.told());
    assert.ok(writes > 1, "both were reported");
  });
}
test("a mount that looks gone while the server can't reach the disk either: nothing is replaced and no disk user taken back", async (t) => {
  const at = await world(t, { mountLookMs: 300 });
  const run = await at.start("one", { input: doing(bash("sleep 4"), bash("echo after")), ...WHOLE });
  await until(async () => at.computers.computers.length === 1 && (await at.computers.computers[0].running()) === 1, 20_000, "its command is at work");
  const [computer] = at.computers.computers;
  const listPage = at.disk.listPage;
  at.disk.listPage = async () => { throw new Error("the disk does not answer"); };
  computer.unmounted = true;
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.deepEqual([computer.ended, at.holds(computer), at.computers.computers.length], [false, true, 1], at.told());
  computer.unmounted = false;
  at.disk.listPage = listPage;
  await follow(at.api, run, ["completed", "failed"], { deadlineMs: 60_000 });
});

test("while its agent's computer is lost, a run's wake is kept, nothing is charged and its page says what it waits for; a run that was at work goes on, and once the computer is read back as ended the wake is handed over, once", async (t) => {
  const clock = fakeClock(new Date().toISOString());
  const at = await world(t, { triggerClock: clock, env: { AGENTRUN_RUN_WAKES: "1" } });
  const sleeper = await at.start("one", { input: doing(bash("echo slept")), ...WHOLE });
  await at.turned(sleeper);
  await until(async () => (await at.read(sleeper)).claim === null, 10_000, "the run is let go");
  const working = await at.start("one", { input: doing(bash("sleep 6; echo worked")), ...WHOLE });
  await until(async () => at.computers.live().length === 1 && (await at.computers.live()[0].running()) === 1, 20_000, "its command is at work");
  at.computers.hooks.lost = true;
  const first = await at.start("one", { input: doing(bash("true")), ...WHOLE });
  await at.turned(first);
  await until(async () => (await at.lostRows()).length === 1, 20_000, `it is on record\n${at.told()}`);
  const [row] = await at.lostRows();
  const gone = at.computers.computers.find((one) => one.id === row.id);
  gone.lost = true;
  at.computers.hooks.lost = false;
  assert.equal(row.runId, first);

  const due = clock.now() + 3_600_000;
  await at.store.triggers.create({ id: "look", agentId: "one", name: "wake look", enabled: true, source: { kind: "schedule", at: new Date(due).toISOString() }, nextAt: due, catchupWindowS: 3_600, target: { kind: "message_run", run_id: sleeper, input: doing(bash("echo woken")), wake: { by: "run", reason: "look again", until: new Date(due + 86_400_000).toISOString() } } });
  const paid = async () => (({ usd, billable_usd, tokens }) => ({ usd, billable_usd, tokens }))((await at.read(sleeper)).cost);
  const before = await paid();
  assert.ok(before.tokens.requests > 0, JSON.stringify(before));
  const made = at.computers.computers.length;
  await armed(clock, due);
  clock.to(new Date(due + 1_000).toISOString());
  await waiting(at, sleeper);
  await until(async () => (await at.read(sleeper)).computer_wait?.reason === "unreached", 20_000, "its read says what it waits for");
  assert.match(answer(await at.turned(working)), /^worked$/m, `the run at work was not stopped\n${at.told()}`);
  const held = await at.read(sleeper);
  assert.equal(held.wake_missed, undefined, JSON.stringify(held));
  assert.deepEqual(await paid(), before, "nothing was charged");
  assert.notEqual(answer(held), "ok", "the wake has had no turn yet: it is neither missed nor done");
  assert.equal(at.computers.computers.length, made, "no computer is started beside the lost one");

  gone.lost = false;
  const during = [];
  gone.saving = async () => void during.push([answer(await at.read(sleeper)) === "ok", at.computers.computers.length]);
  await at.askLost();
  assert.deepEqual(during, [[false, made]], "while the computer that answers again is saved, the wake is still kept");
  await until(async () => answer(await at.read(sleeper)) === "ok", 60_000, `the wake is handed over\n${at.told()}`);
  assert.match(givenFor("You are awake again"), /look again/);
  assert.equal((await at.store.commands(sleeper, 0)).filter((command) => command.body?.message_id?.startsWith("fir_")).length, 1, "once");
});

test("a run that rests while a command of its own still runs keeps its mount and its user: a wake goes on at the same computer and reads what the command wrote, and the end comes after the command", async (t) => {
  const clock = fakeClock(new Date().toISOString());
  const at = await world(t, { triggerClock: clock, env: { AGENTRUN_RUN_WAKES: "1" }, tools: ["bash", "bash_background", "bash_output"] });
  const run = await at.start("one", { input: doing(["bash_background", { command: "sleep 2; echo written > cmd.txt; sleep 8" }]), command_seconds: 120, ...WHOLE });
  await at.turned(run);
  const [computer] = at.computers.computers;
  assert.deepEqual([computer.ended, computer.asked, at.holds(computer), await computer.running()], [false, [], true, 1], at.told());
  await at.sweep();
  assert.equal(at.holds(computer), true);
  const due = clock.now() + 3_600_000;
  await at.store.triggers.create({ id: "look", agentId: "one", name: "wake look", enabled: true, source: { kind: "schedule", at: new Date(due).toISOString() }, nextAt: due, catchupWindowS: 3_600, target: { kind: "message_run", run_id: run, input: { content: "Wake." }, wake: { by: "run", reason: `Read the file.\n${doing(bash("until [ -s cmd.txt ]; do sleep 0.05; done; cat cmd.txt")).content}`, until: new Date(due + 86_400_000).toISOString() } }, createdAt: due - 1 });
  await armed(clock, due);
  clock.to(new Date(due + 1_000).toISOString());
  await until(async () => /^written$/m.test(answer(await at.read(run))), 30_000, at.told());
  assert.equal(at.computers.computers.length, 1, "the same computer");
  const atSave = [];
  at.computers.hooks.saving = async () => void atSave.push([await computer.running(), at.holds(computer)]);
  await until(() => computer.ended, 30_000, `it is ended once the command has\n${at.told()}`);
  assert.deepEqual(atSave.at(-1), [0, true], "saved with every program ended and its user still there");
  await until(async () => (await at.sweep(), !at.holds(computer)), 20_000, "and then its user is gone");
});

test("a program that runs on by itself has ended before the last save begins, and the disk user goes after", async (t) => {
  const at = await world(t, { tools: ["bash", "bash_background"] });
  const atSave = [];
  at.computers.hooks.saving = async () => void atSave.push([await at.computers.computers[0].running(), at.holds(at.computers.computers[0])]);
  const run = await at.start("one", { input: doing(["bash_background", { command: "sleep 600" }]), command_seconds: 60, ...WHOLE });
  await at.turned(run);
  await until(async () => (await at.read(run)).claim === null, 10_000, "the run is let go");
  const [computer] = at.computers.computers;
  assert.deepEqual([computer.ended, await computer.running()], [false, 1], at.told());
  // It never ends by itself: the end's order begins when its time is up.
  await until(() => computer.ended, 120_000, `it is ended\n${at.told()}`);
  assert.deepEqual(atSave.at(-1), [0, true], at.told());
  await until(async () => (await at.sweep(), !at.holds(computer)), 20_000, "and then its user is gone");
});

const standsRow = async (at) => (await at.store.settings.all({ prefix: "archil_revoke_after:" })).find((one) => one.key.endsWith(":stands"));
/** The time of the put-off remove is up: the next pass asks it. */
const timeUp = async (at) => {
  const { key, value } = await standsRow(at);
  await at.store.settings.put(key, { ...value, until: Date.now() - 1 });
};

test("a disk user kept for a computer that stands is not forgotten when its time is up: a later time is written, and the user goes once none stands", async (t) => {
  const at = await standing(t, { well: false });
  await timeUp(at);
  for (const pass of [1, 2]) {
    await at.sweep();
    assert.ok((await standsRow(at))?.value.until > Date.now(), `pass ${pass}: the row is there\n${at.told()}`);
    assert.equal(at.holds(at.computer), true);
  }
  // The computer goes: its provider ended it, and the next list of the run's computers reads that.
  at.computer.ended = true;
  const [{ value: row }] = await at.store.settings.all({ prefix: `standing_computer:${at.run}:` });
  await withFolderRelease(at.computers.provider, "daytona", at.store, { runId: at.run, startedAt: row.startedAt }).list({ [RUN_LABEL]: at.run }, { starting: true });
  await at.sweep();
  assert.deepEqual([at.holds(at.computer), await standsRow(at)], [false, undefined], at.told());
});

for (const mountLost of [true, false]) {
  test(`a standing row with no deadline ${mountLost ? "of a computer that lost its mount is none that stands" : "counts from when it began to stand, and no longer than 24 h"}`, async (t) => {
    const at = await standing(t, { well: false });
    const [{ key, value }] = await at.store.settings.all({ prefix: `standing_computer:${at.run}:` });
    const { deadline: _, ...row } = value;
    await at.store.settings.put(key, { ...row, ...(mountLost ? { mountLost: true } : {}) });
    await timeUp(at);
    await at.sweep();
    assert.equal(at.holds(at.computer), !mountLost, at.told());
    await at.sweep(86_400_000);
    assert.equal(at.holds(at.computer), false, "older than 24 h, its user goes at the next pass");
  });
}

const AWAY = { providerOf: async () => undefined };
const MINUTE = 60_000;

test("a lost computer whose provider this server can't make: said once, and after an hour the run's disk users are taken away and read back, its run says files may be missing, and the agent's next run starts", async (t) => {
  const at = await lost(t);
  const said = [], away = { ...AWAY, log: (line) => said.push(line) };
  const next = await at.start("one", { input: doing(bash("echo next")), ...WHOLE });
  await waiting(at, next);
  await at.askLost(away);
  await at.askLost({ ...away, ahead: 59 * MINUTE });
  assert.deepEqual([(await at.lostRows()).length, at.holds(at.computer)], [1, true], "within the hour nothing is taken");
  assert.equal(said.length, 1, said.join("\n"));
  assert.match(said[0], new RegExp(`run ${at.first}\\b.*provider daytona`));
  await at.askLost({ ...away, ahead: 61 * MINUTE });
  assert.deepEqual([await at.lostRows(), at.holds(at.computer), at.computer.ended], [[], false, false], `${said.join("\n")}\n${at.told()}`);
  assert.match((await at.read(at.first)).folder_sync_failed?.message ?? "", /may be missing/);
  assert.match(answer(await at.turned(next)), /^next$/m);
});

for (const how of ["is refused", "can't be read back"]) {
  test(`where the removal of a lost computer's disk users ${how}, its record stays and is tried again`, async (t) => {
    const at = await lost(t);
    const control = globalThis.fetch;
    let removed = false;
    globalThis.fetch = async (url, init) => {
      if (init?.method === "DELETE") {
        if (how === "is refused") return new Response("no", { status: 500 });
        removed = true;
      } else if (removed) return new Response("no", { status: 500 });
      return control(url, init);
    };
    await at.askLost(AWAY);
    await at.askLost({ ...AWAY, ahead: 61 * MINUTE });
    assert.equal((await at.lostRows()).length, 1, at.told());
    globalThis.fetch = control;
    await at.askLost({ ...AWAY, ahead: 62 * MINUTE });
    assert.deepEqual([await at.lostRows(), at.holds(at.computer)], [[], false], at.told());
  });
}

test("a provider made again within the hour: the usual way holds, saved first and then ended, and no disk user is taken away for being away", async (t) => {
  const at = await lost(t);
  let taken = 0;
  const takeUsers = async () => void taken++;
  await at.askLost({ ...AWAY, takeUsers });
  await at.askLost({ ahead: 30 * MINUTE, takeUsers });
  await at.askLost({ ...AWAY, takeUsers, ahead: 61 * MINUTE });
  assert.deepEqual([(await at.lostRows()).length, taken], [1, 0], "away again, it has an hour of its own");
  at.answers();
  await at.askLost({ ahead: 62 * MINUTE, takeUsers });
  assert.deepEqual([at.computer.ended, await at.lostRows(), taken], [true, [], 0], at.told());
  assert.equal(at.onDisk(`${agentKey("one")}/late.txt`), "late\n");
});

test("the lost sweep's times are the store's: with the process's clock an hour off it does the same", async (t) => {
  const at = await lost(t);
  const right = Date.now.bind(Date), clock = async () => right();
  await at.askLost({ ...AWAY, clock });
  const off = t.mock.method(Date, "now", () => right() + 61 * MINUTE);
  await at.askLost({ ...AWAY, clock });
  assert.deepEqual([(await at.lostRows()).length, at.holds(at.computer)], [1, true], "no hour has passed");
  at.answers();
  await at.askLost({ clock });
  off.mock.restore();
  assert.deepEqual([at.computer.ended, await at.lostRows()], [true, []], at.told());
  await at.sweep();
  assert.equal(at.holds(at.computer), false, "its user goes at the next pass, not an hour later");
});
