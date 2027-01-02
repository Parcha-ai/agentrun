// The team tool: who is offered it and which half, what a lead may start and how much, what it reads and is told, how a
// message travels both ways, and that a person's stop of the lead ends every worker, a restart in between too.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { givePlace, holdsPlace } from "../dist/given-place.js";
import { givenUntold } from "../dist/given-untold.js";
import { offlineBrowserbase } from "./fixtures/offline-browserbase.mjs";
import { calls as vendorCalls } from "./fixtures/faux-vendor-api.mjs";
import { pointerHash, savedSignIns, saveSignIn } from "../dist/sign-ins-store.js";
import { saidIn, teamCall } from "../dist/runner/team-rows.js";
import { sendCommand } from "../dist/runner/commands.js";
import { OFF_BY_PERSON, WAKE_KEPT_PAST_MS, WAKE_KEPT_TOO_LONG, WAKE_RESTS, wakeTarget } from "../dist/run-wakes.js";
import { sealRunLaunch } from "../dist/store/seal.js";
import { fromAgent, startRowId, TEAM_STOPPED, stoppedByTeam } from "../dist/team.js";
import { ensureTeamWake, teamWakeId } from "../dist/team-workers.js";
import { saved } from "../dist/team-tool.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { sourceSnapshotsFolder } from "../dist/workspace/paths.js";
import { isMessageRow } from "../dist/timeline/index.js";
import { fakeDesktopProvider } from "./computer-live-support.mjs";
import { connect, deliver, fakeGitHub, PUBLIC } from "./github-support.mjs";
import { agentOf, box } from "./revision-move-support.mjs";
import { onPostgres, raw, serverStoreOnTarget } from "./store-target.mjs";
import { personText } from "./fixtures/faux-model.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { runEntries } from "./goes-on-support.mjs";
import { agent, follow, scratch, serve, withEnv, wholeLines } from "./support.mjs";
import { mintSecret } from "../dist/standard-webhooks.js";
import { openStore } from "../dist/store/index.js";
import { TOLD_AT_NEXT_OPENING } from "../dist/store/store.js";
import { moneyOf } from "../dist/host-cap.js";
import { readLaunchBody } from "../dist/run-launch.js";
import { revisionMoveOf } from "../dist/run-revision-move.js";
import { TurnSince } from "../dist/runs-over-store.js";
import { Triggers } from "../dist/triggers.js";
import { stopMarkerOf } from "../dist/webhooks.js";
import { armed, fakeClock, hookServer, looked, until } from "./trigger-support.mjs";

const FAUX_TEAM = new URL("./fixtures/faux-team.mjs", import.meta.url).pathname;
const calls = (list, more = "") => `Calls ${JSON.stringify(list)}${more ? `\n${more}` : ""}`;
const team = (args) => ["team", args];

/** A server with teams on, whose agent `lead` lists w1 to w4, on a clock the test moves. */
async function teamed(t, { env = {}, options: more = {}, agents: own = {} } = {}) {
  const dir = await scratch(t);
  const log = join(dir, "team-log.ndjson");
  writeFileSync(log, "");
  const sealKey = randomBytes(32);
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_TEAMS: "1", AGENTRUN_TEST_TEAM_LOG: log, AGENTRUN_SEAL_KEY: sealKey.toString("base64"), ...env });
  await serverStoreOnTarget();
  const clock = fakeClock(new Date().toISOString());
  const options = { data: join(dir, "agents"), triggerClock: clock, faux: FAUX_TEAM, childRuns: {}, ...more };
  let server = await serve(t, options);
  const api = (...args) => server.api(...args);
  for (const [id, tools, agents] of [["w1", ["wake", "ask_person"]], ["w2", ["ask_person"]], ["w3", ["write"]], ["w4", ["write", "ask_person"]], ["other", []], ["lead", ["team", "wake", "ask_person", "write"], ["w1", "w2", "w3", "w4"]]]) {
    const made = await api("POST", "/agents", agent(id, { tools, ...own[id], ...(agents ? { tool_settings: { team: { agents } } } : {}) }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
  }
  const start = async (id, content = "Hello.", extra = {}) => {
    const run = await api("POST", `/agents/${id}/runs`, { input: { content }, ...extra });
    assert.ok(run.status < 300, JSON.stringify(run.body));
    return run.body.run_id;
  };
  const is = (run, status = "completed") => follow(api, run, [status], { deadlineMs: 60_000 });
  const lead = await start("lead");
  await is(lead);
  /** Moves the clock past what is due soon, and only then: rows are written on the real clock, and one far behind the
   *  test's would be missed. */
  const tick = async () => {
    await sleep(300);
    const rows = await server.store.triggers.all();
    const due = [];
    for (const row of rows) {
      if (row.enabled && row.nextAt !== null) due.push(row.nextAt);
      for (const firing of await server.store.triggers.pending(row.id)) if (firing.status === "due") due.push(firing.retryAt ?? firing.nominalAt);
    }
    if (!due.some((time) => time <= clock.now() + 120_000)) return;
    const at = Math.max(clock.now(), Date.now()) + 31_000;
    await armed(clock, at, 30_000);
    clock.to(new Date(at).toISOString());
  };
  const workers = async (of = lead) => (await server.store.runs.list({ labels: { started_by: of } }));
  const one = {
    api, lead, start, is, tick, dir, clock, sealKey,
    store: () => server.store,
    get server() { return server; },
    workers,
    /** The tool, called for run `run` as its runner calls it. */
    call: async (args, { run = lead, cap, money = { ...(cap ? { most: cap } : {}), rate: 1 }, callId = randomBytes(8).toString("hex"), deps = {} } = {}) => {
      const row = await server.store.runs.get(run);
      const answer = await teamCall({ store: server.store, env: process.env, data: options.data, sealKey, ...deps }, { runId: run, agentId: row.agentId, labels: row.labels, money }, args, callId, Math.max(clock.now(), Date.now()));
      const text = answer.output.map((part) => part.text).join("");
      return answer.isError ? text : JSON.parse(text);
    },
    /** Starts worker `name` and waits for its run. */
    worker: async (name, content = "Hello.", { agentId = "w1", cap, run } = {}) => {
      const said = await one.call({ action: "start", agent_id: agentId, name, content, ...(cap ? { max_cost_usd: cap } : {}) }, { run, cap: cap ? 100 : undefined });
      assert.equal(said.name, name, JSON.stringify(said));
      return one.started(name, run);
    },
    started: (name, of = lead) => until(async () => {
      await tick();
      return (await workers(of)).find((row) => row.labels.worker === name)?.id;
    }, 60_000, `worker ${name}`),
    state: async (name) => (await one.call({ action: "list" })).workers.find((worker) => worker.name === name)?.state,
    stands: (name, state) => until(async () => (await one.state(name)) === state, 60_000, `${name} ${state}`),
    /** The person's messages of run `run`, as its timeline shows them. */
    messages: async (run) => (await api("GET", `/runs/${run}/timeline`)).body.rows.filter(isMessageRow).map((row) => row.text ?? row.summary),
    log: () => wholeLines(readFileSync(log, "utf8")).map(JSON.parse),
    say: async (content, run = lead) => {
      const sent = await api("POST", `/runs/${run}/messages`, { content });
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
    },
    stop: async (run = lead) => {
      const sent = await api("POST", `/runs/${run}/cancel`);
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
    },
    restart: async (next = {}) => {
      // The server and its runner, both.
      await server.stop();
      Object.assign(options, next);
      server = await serve(t, options);
    },
  };
  return one;
}

const senderLine = `${fromAgent("lead")}\n\n`;
const atLimit = "😀" + "x".repeat(20_000 - senderLine.length - 2);

test("a message to a worker delivers exactly 20000 characters including the sender", { timeout: 180_000 }, async (t) => {
  const one = await teamed(t);
  const run = await one.worker("reader");
  await one.is(run);
  assert.deepEqual(await one.call({ action: "message", name: "reader", content: atLimit }), { sent: "reader" });
  await until(async () => {
    await one.tick();
    const entries = await runEntries(one.store(), run);
    return entries.some(({ model }) => model?.some((part) => part.role === "user" && personText(part).includes(senderLine + atLimit)));
  }, 60_000, "the worker receives the whole text");
});

test("a message to a worker refuses 20001 characters before counting the message", async (t) => {
  const one = await teamed(t);
  await one.is(await one.worker("reader"));
  const snapshot = async () => {
    const rows = await one.store().triggers.all();
    return {
      ids: rows.map((row) => row.id).sort(),
      starts: rows.filter((row) => row.target.kind === "start_run").length,
      messages: rows.filter((row) => row.target.kind === "message_run").length,
      workers: (await one.workers()).length,
    };
  };
  const before = await snapshot();
  const error = await one.call({ action: "message", name: "reader", content: atLimit + " " });
  assert.match(error, /20000/);
  assert.match(error, /20001/);
  assert.match(error, /shorter|two messages/i);
  assert.deepEqual(await snapshot(), before);
});

test("a worker's letter to its lead arrives whole above 20000 characters", async (t) => {
  const one = await teamed(t);
  const content = `Report: ${"x".repeat(20_000)} done.`;
  const worker = await one.worker("writer", calls([team({ action: "message", to: "lead", content })]));
  await one.is(worker);
  // The lead reads successful letters from the journal before bounding the preview in its tool answer.
  assert.deepEqual(saidIn(await runEntries(one.store(), worker)).letters, [content]);
  const read = await one.call({ action: "read", name: "writer" });
  assert.match(read.letters[0], /^Report: /);
});

// The server's two numbers: AGENTRUN_TEAM_OPEN and AGENTRUN_TEAM_STARTS.

/** The sha256 of the tool's summary and description under the usual numbers. */
const USUAL_SUMMARY = "ea84ef1f8e2f450cbdc26a4500e1d7faf329dcf0ed79698516c0c0231ad8e369";
const USUAL_DESCRIPTION = "e01a0478c2b72f63c3647881cd9c2a4e5b73e9947292ff4274e7ac1aab14d54e";
const sha = (text) => createHash("sha256").update(text).digest("hex");
const set = (open, starts) => ({ AGENTRUN_TEAM_OPEN: open, AGENTRUN_TEAM_STARTS: starts });
const summaryOf = async (one) => (await one.api("GET", "/capabilities")).body.tools.find((tool) => tool.name === "team").summary;
/** The description of the tool that run `run`'s model is offered at its next turn. */
const describedTo = async (one, run = one.lead) => {
  const wrote = async () => (await runEntries(one.store(), run)).length;
  const before = await wrote();
  await one.say("Say team's text.", run);
  return until(async () => {
    const { words } = saidIn(await runEntries(one.store(), run));
    return (await wrote()) > before && words.startsWith("Lead a team") && (await one.api("GET", `/runs/${run}`)).body.status === "completed" && words;
  }, 60_000, "the description");
};
const starts = (one, run = one.lead) => (name) => one.call({ action: "start", agent_id: "w1", name, content: "c" }, { run });

test("a server set to 7 open and 9 starts holds a lead to them, in its refusals and its tool's text, and the lead keeps them when the setting changes", { timeout: 300_000 }, async (t) => {
  const one = await teamed(t, { env: set("7", "9"), options: { runner: true } });
  const start = starts(one);
  const summary = await summaryOf(one);
  assert.match(summary, /At most 7 at once, 9 in all and 90 messages\.$/);
  const text = await describedTo(one);
  assert.match(text, /At most 7 open at once and 9 starts in all\./);
  assert.equal(text.match(/20000/g)?.length, 1, "one limit for messages to workers");
  // The next starts wait for no runner, so each stays "starting", which is open.
  await one.restart({ runner: false });
  for (let n = 1; n <= 7; n++) assert.equal((await start(`n${n}`)).name, `n${n}`);
  assert.match(await start("n8"), /: 7 workers are open, the most at once: stop one/);
  // The setting changes while the lead is at work.
  Object.assign(process.env, set("2", "3"));
  await one.restart({ runner: true });
  assert.match(await summaryOf(one), /At most 2 at once, 3 in all and 30 messages\.$/);
  assert.equal(await describedTo(one), text);
  for (const name of ["n1", "n2", "n3", "n4", "n5", "n6", "n7"]) await one.call({ action: "stop", name });
  for (const name of ["n8", "n9"]) assert.equal((await start(name)).name, name);
  assert.match(await start("n10"), /you have started 9 workers, the most one run may/);
});

test("with neither setting, or an empty one, the summary and the description are the usual ones byte for byte, and the launch holds no number", { timeout: 240_000 }, async (t) => {
  for (const given of [undefined, ""]) await t.test(`set to ${JSON.stringify(given) ?? "nothing"}`, async (t) => {
    const one = await teamed(t, { env: set(given ?? "", given ?? "") });
    if (given === undefined) for (const name of ["AGENTRUN_TEAM_OPEN", "AGENTRUN_TEAM_STARTS"]) delete process.env[name];
    assert.equal(sha(await summaryOf(one)), USUAL_SUMMARY);
    assert.equal(sha(await describedTo(one)), USUAL_DESCRIPTION);
    assert.ok(!("team_bounds" in (await one.store().runs.launch(one.lead)).body));
  });
});

test("a value out of bounds starts the server with the usual number, and one line in its log says so", { timeout: 240_000 }, async (t) => {
  const written = [];
  const write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, "write", (chunk, ...rest) => (String(chunk).includes("event=team_setting") ? (written.push(String(chunk)), true) : write(chunk, ...rest)));
  const lines = () => written.splice(0).map((line) => line.replace(/^at=\S+ /, ""));
  const said = (name, top, usual) => `event=team_setting level=warn setting=${name} min=1 max=${top} using=${usual} reason=invalid meaning="a whole number from 1 to ${top}"\n`;
  const [open, all] = [said("AGENTRUN_TEAM_OPEN", 30, 5), said("AGENTRUN_TEAM_STARTS", 60, 20)];
  const one = await teamed(t, { env: set("0", "61") });
  assert.equal(sha(await summaryOf(one)), USUAL_SUMMARY);
  await summaryOf(one);
  assert.equal(sha(await describedTo(one)), USUAL_DESCRIPTION);
  assert.deepEqual(lines().sort(), [open, all]);
  for (const [value, wrong] of [["31", [open]], ["2.5", [open, all]], ["many", [open, all]]]) {
    Object.assign(process.env, set(value, value === "31" ? "31" : value));
    await one.restart();
    const summary = await summaryOf(one);
    assert.match(summary, value === "31" ? /At most 5 at once, 31 in all and 310 messages\.$/ : /At most 5 at once, 20 in all and 200 messages\.$/, value);
    assert.deepEqual(lines().sort(), wrong, value);
  }
  Object.assign(process.env, set("30", "60"));
  await one.restart();
  assert.match(await summaryOf(one), /At most 30 at once, 60 in all and 600 messages\.$/);
  assert.deepEqual(lines(), []);
});

test("a run whose launch holds no number has 5, 20 and 200 after the setting changes, in its text and its refusals", { timeout: 300_000 }, async (t) => {
  const one = await teamed(t, { env: set("", "") });
  const start = starts(one);
  const asker = await one.worker("asker", calls([["ask_person", { question: "Which?" }]]));
  await one.is(asker, "input_required");
  Object.assign(process.env, set("7", "9"));
  await one.restart();
  assert.equal(sha(await describedTo(one)), USUAL_DESCRIPTION);
  await one.restart({ runner: false });
  for (const name of ["a", "b", "c", "d"]) assert.equal((await start(name)).name, name);
  assert.match(await start("e"), /: 5 workers are open/);
  for (const name of ["a", "b", "c", "d"]) await one.call({ action: "stop", name });
  for (let n = 6; n <= 20; n++) {
    assert.equal((await start(`n${n}`)).name, `n${n}`);
    await one.call({ action: "stop", name: `n${n}` });
  }
  assert.match(await start("one-more"), /you have started 20 workers/);
  for (let n = 0; n < 200; n++) assert.deepEqual(await one.call({ action: "message", name: "asker", content: `note ${n}` }), { sent: "asker" });
  assert.match(await one.call({ action: "message", name: "asker", content: "one more" }), /has sent 200 messages/);
});

test("with one start allowed a team sends ten messages, a worker's among them, and the eleventh is refused", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t, { env: set("", "1") });
  const asker = await one.worker("asker", calls([["ask_person", { question: "Which?" }]]));
  await one.is(asker, "input_required");
  assert.match(await one.call({ action: "start", agent_id: "w1", name: "b", content: "c" }), /you have started 1 worker, the most one run may/);
  for (let n = 0; n < 9; n++) assert.deepEqual(await one.call({ action: "message", name: "asker", content: `note ${n}` }), { sent: "asker" });
  assert.equal((await one.call({ action: "message", to: "lead", content: "tenth" }, { run: asker })).sent, "lead");
  assert.match(await one.call({ action: "message", name: "asker", content: "eleventh" }), /has sent 10 messages, the most one may/);
  assert.match(await one.call({ action: "message", to: "lead", content: "eleventh" }, { run: asker }), /has sent 10 messages/);
});

test("two starts at the same moment with one place left start one worker, of those open at once and of all starts", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t, { env: set("2", "3") });
  const start = starts(one);
  await one.restart({ runner: false });
  assert.equal((await start("a")).name, "a");
  const both = async (names, refusal) => {
    const said = await Promise.all(names.map(start));
    assert.equal(said.filter((answer) => answer.run_id === "starting").length, 1, JSON.stringify(said));
    assert.match(said.find((answer) => typeof answer === "string"), refusal);
    return said.find((answer) => answer.name).name;
  };
  const second = await both(["b", "c"], /2 workers are open/);
  for (const name of ["a", second]) await one.call({ action: "stop", name });
  await both(["d", "e"], /you have started 3 workers/);
});

test("without a launch hook a lead with browser send limits starts nobody", async (t) => {
  const one = await teamed(t);
  const { body, status } = await one.api("POST", "/agents/lead/runs", { input: { content: "Hello." } }, { "agentrun-browser-sends": "run=3" });
  assert.equal(status, 202, JSON.stringify(body));
  await one.is(body.run_id);
  assert.match(await one.call({ action: "start", agent_id: "w1", name: "a", content: "x" }, { run: body.run_id }), /holds limits a worker would not/);
  assert.ok(!(await one.store().triggers.get(startRowId(body.run_id, "a"))));
});

test("a worker ends while its lead rests for want of a computer: the lead is told of it once, with its person's next message", { timeout: 240_000 }, async (t) => {
  const desktop = fakeDesktopProvider({ resources: { cpus: 2, memoryMb: 4096 } });
  const computer = { kind: "desktop", provider: "e2b" };
  const provider = await desktop.load();
  let none = false;
  let refused = 0;
  const made = [];
  const create = async (spec, context) => {
    if (none) return (refused++, { ok: false, error: { code: "limit", message: "none free" } });
    const got = await provider.create(spec, context);
    made.push(context.requestId);
    return got;
  };
  const one = await teamed(t, {
    env: { E2B_API_KEY: "fake-test-key" }, agents: { lead: { computer }, w1: { computer } },
    options: { computers: { load: async () => ({ ...provider, create }) }, runnerTiming: { computerBackoffMs: 5 } },
  });
  const hold = join(one.dir, "worker-goes-on");
  await one.say(calls([["wake", { action: "set", reason: "look again", in_s: 86_400 }], team({ action: "start", agent_id: "w1", name: "a", content: calls([team({ action: "list" })], `Hold until ${hold}.`) })]));
  const worker = await one.started("a");
  await one.is(one.lead);
  await until(() => made.some((request) => request.includes(worker)), 60_000, "the worker has its computer");
  none = true;
  writeFileSync(hold, "");
  await one.is(worker);
  const firings = async () => (await one.store().triggers.firings(teamWakeId(one.lead))).map(({ status, reason }) => [status, reason]);
  await until(async () => (await one.tick(), (await firings()).some(([status]) => status === "skipped")), 60_000, "the lead rests, its news kept");
  const rests = (await one.api("GET", `/runs/${one.lead}`)).body;
  assert.deepEqual([rests.status, rests.pending.broke_off, refused >= 4], ["input_required", true, true]);
  assert.deepEqual(await firings(), [["skipped", TOLD_AT_NEXT_OPENING]]);
  const ends = async () => (await one.messages(one.lead)).filter((text) => text.includes(`Run ${worker} ended`)).length;
  assert.equal(await ends(), 0, "not told yet");
  none = false;
  await one.say("How is it going?");
  await one.is(one.lead);
  await until(async () => (await ends()) > 0, 60_000, "the lead is told");
  for (let n = 0; n < 3; n++) await one.tick();
  await one.is(one.lead);
  assert.equal(await ends(), 1);
  assert.equal((await one.messages(one.lead)).filter((text) => text.includes("How is it going?")).length, 1);
  assert.deepEqual(await firings(), [["sent", null]]);
});

test("a worker that has worked rests as its next computer is refused: its lead is told once that it waits, and its next message goes on", { timeout: 240_000 }, async (t) => {
  const desktop = fakeDesktopProvider({ resources: { cpus: 2, memoryMb: 4096 } });
  const computer = { kind: "desktop", provider: "e2b" };
  const provider = await desktop.load();
  let none;
  const create = async (spec, context) => (none && context.requestId.includes(none) ? { ok: false, error: { code: "limit", message: "none free" } } : await provider.create(spec, context));
  const one = await teamed(t, {
    env: { E2B_API_KEY: "fake-test-key" }, agents: { lead: { computer }, w1: { computer } },
    options: { computers: { load: async () => ({ ...provider, create }) }, runnerTiming: { computerBackoffMs: 5 } },
  });
  const work = calls([team({ action: "list" })]);
  await one.say(calls([team({ action: "start", agent_id: "w1", name: "a", content: work })]));
  const worker = await one.started("a");
  await one.is(worker);
  const heard = async (words) => (await one.messages(one.lead)).filter((text) => text.includes(`Run ${worker} ${words}`)).length;
  await until(async () => (await one.tick(), (await heard("ended")) > 0), 60_000, "the lead is told of its first end");
  await one.is(one.lead);
  none = worker;
  await one.say(calls([team({ action: "message", name: "a", content: `Once more. ${work}` })]));
  await until(async () => (await one.tick(), (await heard("waits: stopped")) > 0), 90_000, "the lead is told that it waits");
  const { status, pending } = (await one.api("GET", `/runs/${worker}`)).body;
  assert.deepEqual([status, pending.broke_off, pending.computer_unavailable], ["input_required", true, { reason: "capacity" }]);
  for (let n = 0; n < 3; n++) await one.tick();
  await one.is(one.lead);
  assert.equal(await heard("waits: stopped"), 1);
  none = undefined;
  await one.say(calls([team({ action: "message", name: "a", content: `And again. ${work}` })]));
  await until(async () => (await one.tick(), (await heard("ended")) > 1), 90_000, "it went on, and ended");
  const all = (await one.messages(worker)).join("\n");
  assert.deepEqual(["Once more.", "And again."].map((words) => all.split(words).length - 1), [1, 1], "both of its lead's messages are told, once");
});

test("a worker's end kept while its lead rests for want of a computer is told once, also when another worker's end opens the lead", { timeout: 240_000 }, async (t) => {
  const desktop = fakeDesktopProvider({ resources: { cpus: 2, memoryMb: 4096 } });
  const computer = { kind: "desktop", provider: "e2b" };
  const provider = await desktop.load();
  let none = false;
  let refused = 0;
  const made = [];
  const create = async (spec, context) => {
    if (none) return (refused++, { ok: false, error: { code: "limit", message: "none free" } });
    const got = await provider.create(spec, context);
    made.push(context.requestId);
    return got;
  };
  const one = await teamed(t, {
    env: { E2B_API_KEY: "fake-test-key" }, agents: { lead: { computer }, w1: { computer } },
    options: { computers: { load: async () => ({ ...provider, create }) }, runnerTiming: { computerBackoffMs: 5 } },
  });
  const hold = join(one.dir, "worker-goes-on"), holdB = join(one.dir, "b-goes-on");
  const task = (file) => calls([team({ action: "list" })], `Hold until ${file}.`);
  await one.say(calls([["wake", { action: "set", reason: "look again", in_s: 86_400 }], team({ action: "start", agent_id: "w1", name: "a", content: task(hold) }), team({ action: "start", agent_id: "w1", name: "b", content: task(holdB) })]));
  const worker = await one.started("a"), b = await one.started("b");
  await one.is(one.lead);
  await until(() => [worker, b].every((id) => made.some((request) => request.includes(id))), 60_000, "both have their computer");
  none = true;
  writeFileSync(hold, "");
  await one.is(worker);
  const firings = async () => (await one.store().triggers.firings(teamWakeId(one.lead))).map(({ status, reason }) => [status, reason]);
  await until(async () => (await one.tick(), (await firings()).some(([status]) => status === "skipped")), 60_000, "the lead rests, its news kept");
  const rests = (await one.api("GET", `/runs/${one.lead}`)).body;
  assert.deepEqual([rests.status, rests.pending.broke_off, refused >= 4], ["input_required", true, true]);
  assert.deepEqual(await firings(), [["skipped", TOLD_AT_NEXT_OPENING]]);
  const ends = async () => (await one.messages(one.lead)).filter((text) => text.includes(`Run ${worker} ended`)).length;
  assert.equal(await ends(), 0, "not told yet");
  none = false;
  writeFileSync(holdB, "");
  await one.is(b);
  const endsOf = async (id) => (await one.messages(one.lead)).join("\n").split(`Run ${id} ended`).length - 1;
  await until(async () => (await one.tick(), (await endsOf(b)) > 0), 60_000, "the lead is told of b");
  for (let n = 0; n < 3; n++) await one.tick();
  await one.is(one.lead);
  assert.deepEqual([await endsOf(worker), await endsOf(b)], [1, 1]);
});

test("a lead starts a worker, is told of its end and its message by id alone, and reads both", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const task = `Tag w.\n${calls([team({ action: "list" }), team({ action: "start", agent_id: "w1", name: "deeper", content: "x" }), team({ action: "message", to: "lead", content: "the secret letter" })])}`;
  await one.say(`Tag l.\n${calls([team({ action: "start", agent_id: "w1", name: "a", content: task }), team({ action: "start", agent_id: "w2", name: "a", content: "another" })])}`);
  const worker = await one.started("a");
  await one.is(worker);
  await until(async () => {
    await one.tick();
    return (await one.messages(one.lead)).some((text) => text.includes(`Run ${worker}`));
  }, 60_000, "the lead is woken");
  const told = (await one.messages(one.lead)).filter((text) => text.includes(`Run ${worker}`)).join("\n");
  assert.ok(!told.includes("secret letter"), told);
  // Two starts of one name are one worker, and it runs with its labels and the lead's words.
  assert.equal((await one.workers()).length, 1);
  assert.deepEqual((await one.store().runs.get(worker)).labels, { started_by: one.lead, worker: "a" });
  // The worker was offered the tool by its label alone, and only its half works.
  const said = one.log().filter((line) => line.tag === "w");
  assert.match(said[0].said, /"name":"lead"/);
  assert.match(said[1].said, /another run started you/);
  assert.match(said[2].said, /"sent":"lead"/);
  await until(async () => {
    await one.tick();
    return (await one.messages(one.lead)).some((text) => text.includes(`Run ${worker} wrote to you.`));
  }, 60_000, "told of the letter");
  const read = await one.call({ action: "read", name: "a" });
  assert.deepEqual([read.letters, read.last_words, read.run_id], [["the secret letter"], "Done.", worker]);
  const [listed] = (await one.call({ action: "list" })).workers;
  assert.deepEqual([listed.name, listed.agent, listed.state, listed.last_words], ["a", "w1", "ended: completed", "Done."]);
  assert.equal(typeof listed.cost_usd, "number");
});

// A worker's computer is its own agent's, on the server's list: a lead with no network (egress "none", run-egress.ts)
// starts none, so nothing it was handed reaches one with network.
test("a lead whose computer has no network starts no worker", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const lead = await one.start("lead", "Hello.", { egress: "none" });
  await one.is(lead);
  assert.equal(await one.call({ action: "start", agent_id: "w1", name: "a", content: "x" }, { run: lead }), "team: your run's computer has no network and a worker's would, so it starts none.");
  assert.deepEqual(await one.workers(lead), []);
});

test("a read of a worker says its state in list's words: at work, ended, stopped by its lead; a file's part says none", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const done = await one.worker("done", calls([["write", { path: "out/notes.txt", content: "notes" }]]), { agentId: "w3" });
  await one.is(done);
  const hold = join(one.dir, "never");
  const held = calls([team({ action: "list" })], `Hold until ${hold}.`);
  const [busy, halted] = [await one.worker("busy", held), await one.worker("halted", held)];
  for (const run of [busy, halted]) await follow(one.api, run, ["working"], { deadlineMs: 60_000 });
  await one.call({ action: "stop", name: "halted" });
  await one.stands("halted", "ended: stopped");
  const said = {};
  for (const name of ["busy", "done", "halted"]) {
    const read = await one.call({ action: "read", name });
    said[name] = { fields: Object.keys(read).slice(0, 3), read: read.state, list: await one.state(name) };
  }
  const as = (state) => ({ fields: ["name", "run_id", "state"], read: state, list: state });
  assert.deepEqual(said, { busy: as("working"), done: as("ended: completed"), halted: as("ended: stopped") });
  const part = await one.call({ action: "read", name: "done", path: "out/notes.txt" });
  assert.deepEqual([part.text, "state" in part], ["notes", false]);
  await writeFile(hold, "");
});

test("a worker whose turn broke off sleeps while a wake of its own is to open it: its lead hears of it once, when that wake is taken away", { timeout: 240_000 }, async (t) => {
  const instructions = `${calls([["wake", { action: "set", reason: "Look again.", in_s: 36_000 }]])}\nEnd interrupted.`;
  const one = await teamed(t, { options: { harnessTable: fauxTable(new URL("./fixtures/faux-goes-on.mjs", import.meta.url).pathname) }, agents: { lead: { harness: "claude-agent" }, w1: { harness: "claude-agent" }, w2: { harness: "claude-agent", tools: ["wake"], instructions } } });
  const run = await one.worker("a", "Hello.", { agentId: "w2" });
  await stoppedOf(one, run);
  const told = async (of) => (await one.messages(one.lead)).filter((text) => text.includes(`Run ${of}`)).length;
  // One that ends after it is told, so this one's end would be by now.
  const other = await one.worker("b");
  await until(async () => (await one.tick(), (await told(other)) > 0), 60_000, "the lead hears of the other");
  assert.equal(await told(run), 0);
  assert.match(await one.state("a"), /^sleeps until /);
  const [wake] = (await one.store().triggers.list("w2")).filter(({ target }) => target.run_id === run && target.wake);
  assert.equal((await one.api("DELETE", `/triggers/${wake.id}`)).status, 204);
  await until(async () => (await one.tick(), (await told(run)) > 0), 60_000, "the lead hears of it");
  for (let n = 0; n < 2; n++) await one.tick();
  assert.equal(await told(run), 1);
  assert.ok((await one.messages(one.lead)).some((text) => text.includes(`Run ${run} waits: stopped.`)), "in the words of any stopped worker");
  assert.doesNotMatch(await one.state("a"), /^sleeps/);
  // A server that starts reads every stopped run again: that is the same news.
  await one.restart();
  const last = await one.worker("c");
  await until(async () => (await one.tick(), (await told(last)) > 0), 60_000, "the lead hears of one more");
  for (let n = 0; n < 2; n++) await one.tick();
  assert.equal(await told(run), 1, "once, over a restart");
});

/** A call of the wake tool that sets `when`; a time far off where none is given. */
const setWake = (when = { in_s: 36_000 }) => ["wake", { action: "set", reason: "Look again.", ...when }];
const onPull = (number) => setWake({ pull_request: { repository: "acme/widgets", number } });
/** Worker `name`, whose turn completed with the wakes `wakes` set: its run. */
const asleep = async (one, name, wakes = [setWake()], from = {}) => {
  const run = await one.worker(name, calls(wakes), from);
  await one.is(run);
  return run;
};
/** The wakes of worker run `run`, of agent `agentId`. */
const wakesOn = async (one, run, agentId = "w1") => (await one.store().triggers.list(agentId)).filter(({ target }) => target.wake && target.run_id === run);
const turnedOff = async (one, wake) => assert.equal((await one.api("PATCH", `/triggers/${wake.id}`, { enabled: false })).status, 200);
const archived = async (one, agentId = "w1") => assert.equal((await one.api("POST", `/agents/${agentId}/archive`)).status, 200);
/** How often lead `lead` was told that run `run` ended. */
const endsTold = async (one, run, lead = one.lead) => (await one.messages(lead)).join("\n").split(`Run ${run} ended`).length - 1;
/** Lead `lead` heard of `run`'s end: `times` in all, and no more after a few more looks. */
const hears = async (one, run, times = 1, lead = one.lead) => {
  await until(async () => (await one.tick(), (await endsTold(one, run, lead)) >= times), 60_000, "the lead hears of it");
  for (let n = 0; n < 2; n++) await one.tick();
  await one.is(lead);
  assert.equal(await endsTold(one, run, lead), times);
};
/** A later worker's end told to the lead: the server has read every end before it, with the wakes as they stood. */
const endsRead = async (one) => {
  const later = await one.worker("later", "Hello.", { agentId: "w2" });
  await until(async () => (await one.tick(), (await endsTold(one, later)) > 0), 60_000, "the lead hears of a later one");
  await one.is(one.lead);
};
/** The news written for lead `lead` by its team's wake, whether told yet or not. */
const newsFor = async (one, lead = one.lead) => (await one.store().triggers.firings(teamWakeId(lead))).length;

/** A team on a server with a GitHub App connected, whose workers can wait for a pull request. `gone`: the App's
 *  installation deleted on GitHub, which turns every github trigger off. */
async function teamedOnGitHub(t, more = {}) {
  const github = await fakeGitHub(t);
  const lines = [];
  const one = await teamed(t, { options: { publicUrl: PUBLIC, githubApi: github.url, log: (line) => lines.push(line), ...more } });
  await connect(one.server);
  const send = async (event, payload) => {
    const answer = await deliver(one.server.baseUrl, github.app.webhook_secret, event, payload);
    assert.ok(answer.status < 300, answer.body_text?.toString());
  };
  const gone = async () => {
    github.installations.delete(777);
    await send("installation", { action: "deleted", installation: { id: 777, account: { login: "acme" }, app_id: 4242 } });
  };
  return { one, lines, send, gone };
}

test("a worker's wake that a person turns off ends it for its lead, which hears of that once, over a restart too; turned on again, its next end is news", { timeout: 280_000 }, async (t) => {
  const one = await teamed(t);
  const run = await asleep(one, "a");
  const [wake] = await wakesOn(one, run);
  await endsRead(one);
  assert.equal(await endsTold(one, run), 0, "it sleeps");
  await turnedOff(one, wake);
  await hears(one, run);
  await one.restart();
  const other = await one.worker("b");
  await hears(one, other);
  assert.equal(await endsTold(one, run), 1, "once, over a restart");
  assert.equal((await one.api("PATCH", `/triggers/${wake.id}`, { enabled: true })).status, 200);
  const at = (await one.store().triggers.get(wake.id)).nextAt + 1_000;
  await armed(one.clock, at, 30_000);
  one.clock.to(new Date(at).toISOString());
  await hears(one, run, 2);
});

test("a worker whose agent is archived waits on no wake: its lead hears once that it ended", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const run = await asleep(one, "a", [setWake(), setWake({ in_s: 40_000 })]);
  await endsRead(one);
  assert.equal(await endsTold(one, run), 0, "it sleeps");
  await archived(one);
  await hears(one, run);
});

test("a wake of one time is due as its worker's agent is archived: the lead hears once, as the firing is skipped", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const run = await asleep(one, "a");
  const [wake] = await wakesOn(one, run);
  await endsRead(one);
  const { triggers } = one.store();
  // As its time came: the wake off, its firing due and gathering.
  await triggers.record(wake.id, [{ key: "fir_due", by: "schedule", nominalAt: Math.floor(Date.now() / 1000) * 1000, status: "due" }]);
  await triggers.settle(wake.id, "fir_due", { retryAt: Math.max(one.clock.now(), Date.now()) + 20_000 });
  await triggers.update(wake.id, { enabled: false, nextAt: null });
  await archived(one);
  await hears(one, run);
  assert.equal((await triggers.firing(wake.id, "fir_due")).status, "skipped");
});

test("a worker with two wakes, one turned off, still waits; once the other is off too its lead hears once that it ended", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const run = await asleep(one, "a", [setWake(), setWake({ in_s: 40_000 })]);
  const [first, second] = await wakesOn(one, run);
  await turnedOff(one, first);
  await endsRead(one);
  assert.equal(await endsTold(one, run), 0, "it waits on the other");
  await turnedOff(one, second);
  await hears(one, run);
});

test("a worker whose wake's source no longer reads waits on none: its lead hears once that it ended", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const run = await asleep(one, "a");
  const [wake] = await wakesOn(one, run);
  await endsRead(one);
  await one.store().triggers.update(wake.id, { source: { kind: "schedule", cron: "no longer a cron line", timezone: "UTC" }, nextAt: one.clock.now() });
  await hears(one, run);
  assert.equal((await one.store().triggers.get(wake.id)).disabled.reason, "source_unreadable");
});

test("a worker whose wake's connection goes waits on none: its lead hears once that it ended", { timeout: 240_000 }, async (t) => {
  const { one, gone } = await teamedOnGitHub(t);
  const run = await asleep(one, "a", [onPull(12)]);
  await endsRead(one);
  assert.equal(await endsTold(one, run), 0, "it sleeps");
  await gone();
  await hears(one, run);
});

test("news of a pull request that came before the connection went still wakes the worker, and its lead hears once, after that turn, over a restart too", { timeout: 280_000 }, async (t) => {
  const { one, send, gone } = await teamedOnGitHub(t);
  const run = await asleep(one, "a", [onPull(12)]);
  await endsRead(one);
  const page = "https://github.com/acme/widgets/pull/12";
  await send("pull_request_review", { action: "submitted", repository: { full_name: "acme/widgets" }, installation: { id: 777 }, sender: { login: "ada" }, pull_request: { number: 12, html_url: page, head: { sha: "a".repeat(40) } }, review: { id: 1, state: "approved", html_url: `${page}#pullrequestreview-1`, author_association: "MEMBER", user: { login: "ada", type: "User" } } });
  await gone();
  assert.equal(await endsTold(one, run), 0, "its turn is still to come");
  // A server that starts reads every ended run again.
  await one.restart();
  await sleep(2_000);
  assert.equal(await newsFor(one), 1, "the later one alone: its turn is still to come after a restart");
  await hears(one, run);
  assert.equal((await one.messages(run)).length, 2, "it had its turn");
});

test("the connection of three workers goes at once and telling of one fails: the lead hears of the other two, each once", { timeout: 280_000 }, async (t) => {
  let engine;
  const { one, lines, gone } = await teamedOnGitHub(t, { openStore: async (options) => (engine = await openStore(options)) });
  const runs = [];
  for (const [i, name] of ["a", "b", "c"].entries()) runs.push(await asleep(one, name, [onPull(12 + i)]));
  await endsRead(one);
  // The store the server's engine holds, not the test's own.
  const { runs: rows } = engine;
  const get = rows.get.bind(rows);
  let failed = false;
  const broken = t.mock.method(rows, "get", async (id) => {
    if (id === runs[0] && !failed) {
      failed = true;
      throw new Error("the store is away");
    }
    return get(id);
  });
  await gone();
  broken.mock.restore();
  assert.ok(failed, "one telling met the failure");
  const told = async () => Promise.all(runs.map((run) => endsTold(one, run)));
  await until(async () => (await one.tick(), (await told()).filter(Boolean).length === 2), 60_000, "the lead hears of two");
  for (let n = 0; n < 2; n++) await one.tick();
  assert.deepEqual((await told()).sort(), [0, 1, 1]);
  assert.ok(lines.some((line) => line.includes("triggers_unwritable") && line.includes("the store is away")), lines.join("\n"));
});

test("wakes turned off, cut off from their connection and archived write no news to a lead whose team's wake a person turned off, and do not turn it on; another lead hears of its worker", { timeout: 280_000 }, async (t) => {
  const { one, gone } = await teamedOnGitHub(t);
  const quiet = await one.start("lead");
  await one.is(quiet);
  const from = { run: quiet };
  const runs = [await asleep(one, "patched", [setWake()], from), await asleep(one, "cut", [onPull(12)], from), await asleep(one, "shelved", [setWake()], from)];
  const heard = await asleep(one, "heard");
  await endsRead(one);
  await turnedOff(one, { id: teamWakeId(quiet) });
  const off = await one.store().triggers.get(teamWakeId(quiet));
  await turnedOff(one, (await wakesOn(one, runs[0]))[0]);
  await gone();
  await archived(one);
  await hears(one, heard);
  const now = await one.store().triggers.get(teamWakeId(quiet));
  assert.deepEqual([now.enabled, now.disabled, await newsFor(one, quiet)], [false, off.disabled, 0]);
  for (const run of runs) assert.equal(await endsTold(one, run, quiet), 0);
});

test("an edit tells a lead only where it turned a wake off: a wake that was off already tells nothing, however often the edit is sent", { timeout: 280_000 }, async (t) => {
  const one = await teamed(t);
  const runs = [await asleep(one, "a"), await asleep(one, "b")];
  const [off, on] = [(await wakesOn(one, runs[0]))[0], (await wakesOn(one, runs[1]))[0]];
  await endsRead(one);
  const { triggers } = one.store();
  assert.ok(await triggers.update(off.id, { enabled: false, nextAt: null, disabled: { at: new Date().toISOString(), reason: OFF_BY_PERSON } }));
  // The lead's wake set again: both ends came before it.
  await triggers.remove(teamWakeId(one.lead));
  await sleep(5);
  await ensureTeamWake(one.store(), { runId: one.lead, agentId: "lead" });
  for (let n = 0; n < 2; n++) await turnedOff(one, off);
  assert.equal(await newsFor(one), 0, "it was off already");
  await turnedOff(one, on);
  await hears(one, runs[1]);
  await turnedOff(one, on);
  for (let n = 0; n < 2; n++) await one.tick();
  await one.is(one.lead);
  assert.deepEqual([await endsTold(one, runs[1]), await endsTold(one, runs[0]), await newsFor(one)], [1, 0, 1]);
});

for (const stopped of [false, true]) test(`a lead whose turn broke off ${stopped ? "and that a person stopped then is opened by no news of its worker" : "is opened by its worker's end, once"}`, { timeout: 240_000 }, async (t) => {
  const hold = join(await scratch(t), "gate");
  // Every turn of this lead breaks off; it can start a worker of one name once.
  const instructions = `${calls([team({ action: "start", agent_id: "w1", name: "a", content: "Hello." })])}\nEnd interrupted.\nEvery turn so.`;
  const one = await teamed(t, { options: { harnessTable: fauxTable(new URL("./fixtures/faux-goes-on.mjs", import.meta.url).pathname) }, agents: {
    other: { harness: "claude-agent", tools: ["team", "wake", "ask_person"], tool_settings: { team: { agents: ["w1"] } }, instructions },
    w1: { harness: "claude-agent", instructions: `Wait for ${hold}` },
  } });
  const lead = await one.start("other");
  await stoppedOf(one, lead);
  assert.deepEqual(await pendingOf(one, lead), { kind: "stopped", broke_off: true });
  const worker = await one.started("a", lead);
  const opensBy = async () => (await one.api("GET", `/runs/${lead}`)).body.wake?.trigger_id;
  assert.equal(await opensBy(), teamWakeId(lead), "while the worker is at work the run says what is to open it");
  if (stopped) assert.equal((await one.api("POST", `/runs/${lead}/stop`)).body.stopped, true);
  const told = async () => (await one.messages(lead)).filter((text) => text.includes(`Run ${worker}`)).length;
  await writeFile(hold, "");
  await (stopped ? stoppedOf(one, worker) : one.is(worker));
  if (!stopped) await until(async () => (await one.tick(), (await told()) > 0), 60_000, "the lead hears of it");
  for (let n = 0; n < 3; n++) await one.tick();
  // The last worker is told, so the turn that broke off again waits for the person, as any run's.
  await stoppedOf(one, lead);
  assert.deepEqual([await told(), (await one.workers(lead)).length, await opensBy()], [stopped ? 0 : 1, 1, undefined]);
  if (stopped) assert.deepEqual(await pendingOf(one, lead), { kind: "stopped" });
});

test("a worker whose turn broke off is cancelled as it sleeps: its lead hears that once, and not that it waits", { timeout: 240_000 }, async (t) => {
  const instructions = `${calls([["wake", { action: "set", reason: "Look again.", in_s: 36_000 }]])}\nEnd interrupted.`;
  const one = await teamed(t, { options: { harnessTable: fauxTable(new URL("./fixtures/faux-goes-on.mjs", import.meta.url).pathname) }, agents: { lead: { harness: "claude-agent" }, w2: { harness: "claude-agent", tools: ["wake"], instructions } } });
  const run = await one.worker("a", "Hello.", { agentId: "w2" });
  await stoppedOf(one, run);
  await one.stop(run);
  const told = async () => (await one.messages(one.lead)).filter((text) => text.includes(`Run ${run}`)).map((text) => text.split("\n").filter((line) => line.includes(`Run ${run}`)));
  await until(async () => (await one.tick(), (await told()).length > 0), 60_000, "the lead hears of it");
  for (let n = 0; n < 3; n++) await one.tick();
  assert.deepEqual(await told(), [[`Run ${run} ended: cancelled.`]]);
});

test("a worker its own wakes opened three times with no answer waits for its person: its lead hears of it once, at that end", { timeout: 280_000 }, async (t) => {
  const instructions = `${calls([["wake", { action: "set", reason: "Look again.", in_s: 60 }]])}\nEvery turn so.\nEnd interrupted.`;
  const one = await teamed(t, { options: { harnessTable: fauxTable(new URL("./fixtures/faux-goes-on.mjs", import.meta.url).pathname) }, agents: { lead: { harness: "claude-agent" }, w2: { harness: "claude-agent", tools: ["wake"], instructions } } });
  const run = await one.worker("a", "Hello.", { agentId: "w2" });
  const told = async () => (await one.messages(one.lead)).filter((text) => text.includes(`Run ${run}`)).length;
  const ends = async () => (await runEntries(one.store(), run)).filter(({ kind }) => kind === "agentrun.end").map(({ data }) => data.brokeOff === true);
  for (let over = false; !over; await one.tick()) {
    const heard = await told();
    over = (await ends()).length > 3;
    if (!over) assert.equal(heard, 0);
  }
  await until(async () => (await one.tick(), (await told()) > 0), 60_000, "the lead hears of it");
  // The wake its last turn set comes due, opens nothing, and is no second news.
  await until(async () => (await one.tick(), (await one.store().triggers.list("w2")).every(({ target, enabled }) => target.run_id !== run || !enabled)), 60_000, "its last wake is over");
  for (let n = 0; n < 2; n++) await one.tick();
  assert.deepEqual([await told(), await ends()], [1, [true, true, true, false]]);
  assert.doesNotMatch(await one.state("a"), /^sleeps/);
});

test("a held worker's repeating wake waits for its person, and its lead hears of the worker once, however often that wake's time comes", { timeout: 280_000 }, async (t) => {
  const instructions = `${calls([["wake", { action: "set", reason: "Look again.", in_s: 60 }]])}\nEvery turn so.\nEnd interrupted.`;
  const one = await teamed(t, { options: { harnessTable: fauxTable(new URL("./fixtures/faux-goes-on.mjs", import.meta.url).pathname) }, agents: { lead: { harness: "claude-agent" }, w2: { harness: "claude-agent", tools: ["wake"], instructions } } });
  const run = await one.worker("a", "Hello.", { agentId: "w2" });
  const told = async () => (await one.messages(one.lead)).filter((text) => text.includes(`Run ${run}`)).length;
  const ends = async () => (await runEntries(one.store(), run)).filter(({ kind }) => kind === "agentrun.end").length;
  await until(async () => (await one.tick(), (await ends()) > 3 && (await told()) > 0), 180_000, "held, and the lead hears of it");
  const due = one.clock.now() + 1_000;
  await one.store().triggers.create({ id: "again", agentId: "w2", name: "again", enabled: true, source: { kind: "schedule", every_s: 60, start_at: new Date(due).toISOString() }, target: wakeTarget(run, { by: "run", reason: "Look again." }), nextAt: due, catchupWindowS: 3600 });
  const fired = async () => (await one.store().triggers.firings("again")).map(({ status }) => status);
  await until(async () => (await one.tick(), (await fired()).length > 2), 60_000, "its time comes three times");
  for (let n = 0; n < 2; n++) await one.tick();
  assert.deepEqual([[...new Set(await fired())], (await one.store().triggers.get("again")).enabled], [["due"], true], "it waits");
  assert.deepEqual([await told(), await ends()], [1, 4]);
});

test("a worker with a model key of its own whose turn broke off is not opened by its wake, which brings none: its lead hears of the stop, once", { timeout: 240_000 }, async (t) => {
  const instructions = `${calls([["wake", { action: "set", reason: "Look again.", in_s: 60 }]])}\nEvery turn so.\nEnd interrupted.`;
  const one = await teamed(t, { options: { harnessTable: fauxTable(new URL("./fixtures/faux-goes-on.mjs", import.meta.url).pathname) }, agents: { lead: { harness: "claude-agent" }, w2: { harness: "claude-agent", tools: ["wake"], instructions } } });
  const run = await one.worker("a", "Hello.", { agentId: "w2" });
  await stoppedOf(one, run);
  const ends = async () => (await runEntries(one.store(), run)).filter(({ kind }) => kind === "agentrun.end").map(({ data }) => data.brokeOff === true);
  assert.deepEqual(await ends(), [true]);
  // A person's message as the server keeps one that brought a key: a scripted model has no gateway to take the key itself.
  await one.store().runs.reopen(run, { kind: "steer", body: { text: "And now?", message_id: "with-a-key", goal: { host_key: false } } });
  await until(async () => (await ends()).length === 2, 60_000, "that turn breaks off too");
  await stoppedOf(one, run);
  assert.deepEqual(await ends(), [true, true]);
  const told = async () => (await one.messages(one.lead)).filter((text) => text.includes(`Run ${run}`));
  assert.deepEqual(await told(), []);
  const { epoch } = await one.store().runs.get(run);
  const before = (await one.store().commands(run, 0)).length;
  await until(async () => (await one.tick(), (await told()).length > 0), 60_000, "the lead hears of it");
  for (let n = 0; n < 3; n++) await one.tick();
  assert.equal((await told()).length, 1);
  assert.match((await told())[0], new RegExp(`Run ${run} waits: stopped\\.`));
  const wakes = (await one.store().triggers.list("w2")).filter(({ target }) => target.run_id === run && target.wake);
  const firings = (await Promise.all(wakes.map(({ id }) => one.store().triggers.firings(id)))).flat();
  assert.ok(firings.length > 0 && firings.every(({ status, reason }) => status === "skipped" && /has a model key of its own/.test(reason)), JSON.stringify(firings));
  assert.deepEqual([(await one.store().runs.get(run)).epoch, (await one.store().commands(run, 0)).length, (await ends()).length], [epoch, before, 2], "no turn began, so no model was asked");
});

test("a stop that is told once the worker stands at another one is no news: its lead hears of the stop it stands at, once", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const run = await one.worker("a", calls([team({ action: "list" })], `Hold until ${join(one.dir, "never")}.`));
  await follow(one.api, run, ["working"], { deadlineMs: 60_000 });
  assert.equal((await one.api("POST", `/runs/${run}/stop`)).status, 200);
  await stoppedOf(one, run);
  const heard = async () => (await one.store().triggers.firings(teamWakeId(one.lead))).length;
  await until(async () => (await heard()) === 1, 60_000, "the lead hears of it");
  const { endedAt, agentId } = await one.store().runs.get(run);
  const late = new Triggers({ store: one.store(), clock: fakeClock(new Date(one.clock.now()).toISOString()), wakes: true, settings: () => undefined, targetIssues: async () => [], say: () => {} });
  t.after(() => late.close());
  for (const at of [endedAt - 60_000, endedAt]) await late.ranNews({ run_id: run, agent_id: agentId, agent_name: "", status: "input_required", title: "" }, stopMarkerOf(at), "stopped");
  assert.equal(await heard(), 1);
});

test("a worker its lead stopped wakes nobody, one its person stopped does", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const hold = join(one.dir, "never");
  const held = calls([team({ action: "list" })], `Hold until ${hold}.`);
  const [a, b] = [await one.worker("a", held), await one.worker("b", held)];
  for (const run of [a, b]) await follow(one.api, run, ["working"], { deadlineMs: 60_000 });
  await one.call({ action: "stop", name: "a" });
  assert.equal((await one.api("POST", `/runs/${b}/stop`)).status, 200);
  for (const run of [a, b]) await until(async () => (await one.store().runs.get(run)).state === "stopped", 60_000, "stopped");
  const told = await until(async () => {
    await one.tick();
    return (await one.messages(one.lead)).find((text) => text.includes(`Run ${b}`));
  }, 60_000, "the lead is woken");
  assert.ok(!told.includes(a), told);
  for (let n = 0; n < 2; n++) await one.tick();
  assert.ok(!(await one.messages(one.lead)).some((text) => text.includes(`Run ${a}`)));
  await writeFile(hold, "");
});

test("a worker whose wake came and is not told yet is asleep, not ended", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const run = await one.worker("a", calls([["wake", { action: "set", reason: "Look again.", in_s: 36_000 }]]));
  await one.is(run);
  const { triggers } = one.store();
  const wake = (await triggers.list("w1")).find((row) => row.target.wake && row.target.run_id === run);
  await triggers.record(wake.id, [{ key: "fir_due", by: "schedule", nominalAt: Math.floor(Date.now() / 1000) * 1000, status: "due" }]);
  await triggers.update(wake.id, { enabled: false });
  assert.match(await one.state("a"), /^sleeps/);
});

test("a worker's last wake comes due while its turn goes on for longer than a wake is kept: its lead hears once that it ended", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const go = join(one.dir, "go");
  // Its last day is over before a second time of it: one for a single time is kept for as long as it takes.
  const lastDay = new Date(one.clock.now() + 1_100_000).toISOString();
  const run = await one.worker("a", calls([["wake", { action: "set", reason: "Look again.", every_s: 600, until: lastDay }]], `Hold until ${go}.`));
  const heard = async () => (await one.store().triggers.firings(teamWakeId(one.lead))).length;
  const wake = await until(async () => (await one.store().triggers.list("w1")).find(({ target }) => target.wake && target.run_id === run), 60_000, "its wake");
  const firing = async () => (await one.store().triggers.firings(wake.id))[0];
  await until(async () => {
    const at = Math.max(one.clock.now() + 31_000, wake.nextAt + 1_000);
    await armed(one.clock, at, 30_000);
    one.clock.to(new Date(at).toISOString());
    await sleep(300);
    return (await firing())?.status === "due";
  }, 60_000, "its time has come");
  one.clock.to(new Date(Date.parse(lastDay) + WAKE_KEPT_PAST_MS + 120_000).toISOString());
  writeFileSync(go, "");
  await one.is(run);
  await until(async () => (await one.tick(), (await firing()).status === "skipped"), 60_000, "it was kept too long");
  await until(async () => (await heard()) > 0, 30_000, "the lead hears of it");
  for (let n = 0; n < 2; n++) await one.tick();
  assert.deepEqual([(await firing()).reason, await heard()], [WAKE_KEPT_TOO_LONG, 1]);
});

test("a run with a budget for each turn, which no wake opens, starts no worker", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const { runs } = one.store();
  // What a host's start with such a budget keeps in the launch.
  const budget = { host_scope: { source: "example", kind: "session", id: "scope-42", version: "1" }, turn_id: "one", turn_rates: { "*": 1 }, features: { turn_budget_v1: true } };
  const launch = async (id) => { const row = await runs.launch(id); return { ...row, body: { ...row.body, ...budget } }; };
  const store = Object.create(one.store(), { runs: { value: Object.create(runs, { launch: { value: launch } }) } });
  assert.match(await one.call({ action: "start", agent_id: "w1", name: "a", content: "x" }, { deps: { store } }), /a budget for each turn/);
  assert.equal((await one.store().triggers.all(one.lead)).length, 0);
});

test("a lead that is denied the wake tool, by its agent or by its start, starts no worker", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const deny = { wake: { permission: "deny" } };
  const team = { agents: ["w1"] };
  assert.equal((await one.api("POST", "/agents", agent("asleep", { tools: ["team", "wake"], tool_settings: { team, ...deny } }))).status, 201);
  const byAgent = await one.start("asleep");
  const { runs } = one.store();
  const launch = async (id) => { const row = await runs.launch(id); return { ...row, body: { ...row.body, tool_settings: deny } }; };
  const byStart = Object.create(one.store(), { runs: { value: Object.create(runs, { launch: { value: launch } }) } });
  for (const [run, deps] of [[byAgent, {}], [one.lead, { store: byStart }]]) {
    assert.match(await one.call({ action: "start", agent_id: "w1", name: "a", content: "x" }, { run, deps }), /may not wake again/);
    assert.equal((await one.store().triggers.all(run)).length, 0);
  }
});

test("a lead with a model key of its own starts no worker, unless the server has a host that can bring the key again", { timeout: 240_000 }, async (t) => {
  const hook = await hookServer(t);
  const one = await teamed(t);
  // What a start with a key of its own keeps in the launch (own-key-wakes.test.mjs).
  const starts = () => {
    // The store itself but for what `own` names, each method called on the store it is of.
    const over = (of, own) => new Proxy(of, { get: (it, name) => own[name] ?? (typeof it[name] === "function" ? it[name].bind(it) : it[name]) });
    const { runs } = one.store();
    const launch = async (id) => { const row = await runs.launch(id); return { ...row, body: { ...row.body, own_key: true } }; };
    const store = over(one.store(), { runs: over(runs, { launch }) });
    return one.call({ action: "start", agent_id: "w1", name: "a", content: "x" }, { deps: { store } });
  };
  assert.match(await starts(), /a model key of its own/);
  assert.equal((await one.store().triggers.all(one.lead)).length, 0);
  await one.restart({ launchHook: { url: hook.url, secret: mintSecret() } });
  assert.equal((await starts()).name, "a");
});

test("only the setting's agents, only its leads, only own workers, and no label by the API", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const no = async (agentId) => one.call({ action: "start", agent_id: agentId, name: "x", content: "c" });
  assert.match(await no("other"), /not an agent you may start/);
  assert.equal(await no("no-such-agent"), await no("other"));
  assert.equal(await no("lead"), await no("other"));
  // A run of an agent that leads nothing is not offered the tool, whatever its agent names.
  const stranger = await one.start("w1", `Tag s.\n${calls([team({ action: "list" })])}`);
  await one.is(stranger);
  assert.ok(!one.log().some((line) => line.tag === "s" && !line.error));
  const forged = await one.api("POST", "/agents/w1/runs", { input: { content: "x" }, labels: { started_by: one.lead } });
  assert.deepEqual([forged.status, forged.body.fields?.[0]?.field ?? forged.body.error?.fields?.[0]?.field], [422, "labels.started_by"], JSON.stringify(forged.body));
  for (const name of ["lead", "Lead", "your lead"]) assert.match(await one.call({ action: "start", agent_id: "w1", name, content: "c" }), /not "lead" or "your lead"/, name);
  const mine = await one.worker("a");
  const lead2 = await one.start("lead");
  await one.is(lead2);
  for (const action of ["read", "stop", "message"]) {
    const args = { action, name: "a", ...(action === "message" ? { content: "c" } : {}) };
    assert.match(await one.call(args, { run: lead2 }), /not one of your workers/, action);
    assert.match(await one.call({ ...args, name: "nobody" }), /not one of your workers/, action);
  }
  for (const action of ["start", "read", "stop"]) assert.match(await one.call({ action, name: "a" }, { run: mine }), /another run started you/);
  assert.match(await one.call({ action: "message", to: "a", content: "to myself" }, { run: mine }), /not one of your workers/);
});

test("five open at once, twenty starts in all, and no worker past what the lead's cap leaves", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const start = (name, more = {}, cap) => one.call({ action: "start", agent_id: "w1", name, content: "c", ...more }, { cap });
  assert.match(await start("a", {}, 1), /give max_cost_usd.*your cap is \$1,/);
  assert.match(await start("a", { max_cost_usd: 2 }, 1), /is left, and this start asks \$2/);
  assert.equal((await start("a", { max_cost_usd: 0.6 }, 1)).run_id, "starting");
  assert.match(await start("b", { max_cost_usd: 0.6 }, 1), /open workers may spend \$0\.6.*asks \$0\.6/);
  for (const name of ["b", "c", "d", "e"]) assert.equal((await start(name)).name, name);
  assert.match(await start("f"), /5 workers are open/);
  for (const name of ["a", "b", "c", "d", "e"]) await one.call({ action: "stop", name });
  assert.equal(await one.state("a"), "ended: stopped before it started");
  for (let n = 6; n <= 20; n++) {
    assert.equal((await start(`n${n}`)).name, `n${n}`);
    await one.call({ action: "stop", name: `n${n}` });
  }
  assert.match(await start("one-more"), /you have started 20 workers/);
  // A person's Stop of the lead, as its Cancel, calls off a start still waiting.
  const other = await one.start("lead");
  await one.is(other);
  await one.call({ action: "start", agent_id: "w1", name: "z", content: "c" }, { run: other });
  assert.equal((await one.api("POST", `/runs/${other}/stop`)).status, 200);
  assert.equal((await one.store().triggers.get(startRowId(other, "z"))).disabled.reason, TEAM_STOPPED);
  // Nothing of the stopped starts runs.
  await looked.atRows(one.store(), (row) => row.target.team, one.tick);
  assert.equal((await one.workers()).length, 0);
  // An agent with a cap of its own gives a capped lead's start its number.
  assert.equal((await one.api("POST", "/agents", agent("w5", { tools: [], max_cost_usd: 0.4 }))).status, 201);
  assert.equal((await one.api("POST", "/agents", agent("lead5", { tools: ["team", "wake"], tool_settings: { team: { agents: ["w5"] } } }))).status, 201);
  const third = await one.start("lead5");
  await one.is(third);
  assert.equal((await one.call({ action: "start", agent_id: "w5", name: "own", content: "c" }, { run: third, cap: 1 })).name, "own");
  assert.equal((await one.store().triggers.get(startRowId(third, "own"))).target.max_cost_usd, 0.4);
});

test("a lead's cap is told and counted in the dollars its person reads, a raise included", { timeout: 300_000 }, async (t) => {
  const one = await teamed(t);
  const store = one.store();
  // As its runner reads it (run-child-host.ts).
  const money = async (run) => moneyOf(readLaunchBody((await store.runs.launch(run)).body), await store.commands(run, 0));
  const spend = async (run, usd) => {
    const db = await raw(process.env.AGENTRUN_STORE_SCHEMA ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(one.dir, "agents", "store.sqlite"), { timeout: 30_000 });
    try { await db.run("UPDATE runs SET cost_usd = ? WHERE id = ?", usd, run); } finally { await db.close(); }
  };
  const raised = async (run, body) => {
    // A raise lands on a run that has not ended: its command is written as the server writes it.
    const db = await raw(process.env.AGENTRUN_STORE_SCHEMA ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(one.dir, "agents", "store.sqlite"), { timeout: 30_000 });
    try { await db.run("INSERT INTO commands (run_id, kind, body, created_at) VALUES (?, 'raise', ?, ?)", run, JSON.stringify(body), Date.now()); } finally { await db.close(); }
  };
  const leads = async (extra, usd) => {
    const run = await one.start("lead", "Hello.", extra);
    await one.is(run);
    await spend(run, usd);
    const start = async (name, max) => one.call({ action: "start", agent_id: "w1", name, content: "c", ...(max ? { max_cost_usd: max } : {}) }, { run, money: await money(run) });
    const raise = (body) => raised(run, body);
    return { run, start, raise, list: async () => one.call({ action: "list" }, { run, money: await money(run) }) };
  };
  // The cap named is 12, the server's own 6; one dollar here is two of the host's.
  const lead = await leads({ max_cost_usd: 6, host_cap: { usd: 12, rate: 2 } }, 1);
  assert.equal(await lead.start("a", 10.01), "team: not started: your cap is $12, you are counted as at most $2 spent, open workers may spend $0 and ended ones are counted as at most $0: $10 is left, and this start asks $10.01.");
  assert.equal((await lead.start("a", 10)).name, "a");
  assert.match(await lead.start("b", 0.01), /open workers may spend \$10 .*\$0 is left/);
  // Raised to 20 in the host's dollars. The server's own cap is 11 by then, which is not 20 / 2.
  await lead.raise({ capUsd: 11, host_cap: { usd: 20, rate: 1.5 } });
  assert.match(await lead.start("b", 8.01), /your cap is \$20, you are counted as at most \$2 spent.*\$8 is left/);
  assert.equal((await lead.start("b", 8)).name, "b");

  // A sum of cents that no binary fraction holds: the words' own sum starts, one cent more does not.
  const odd = await leads({ max_cost_usd: 11.428571, host_cap: { usd: 12, rate: 1.05 } }, 1.904761);
  assert.match(await odd.start("a", 10.01), /at most \$2 spent.*\$10 is left/);
  assert.equal((await odd.start("a", 10)).name, "a");
  const three = await leads({ max_cost_usd: 6, host_cap: { usd: 12, rate: 2 } }, 0.9);
  for (const name of ["a", "b"]) assert.equal((await three.start(name, 5)).name, name);
  assert.match(await three.start("c", 5), /\$0\.2 is left/);

  // No cap was named: the server's own is no bound of the lead's, and is not told as one.
  const free = await leads({ max_cost_usd: 1, host_cap: { usd: "none", rate: 2 } }, 0.5);
  assert.equal((await free.start("a", 50)).name, "a");
  assert.equal((await free.start("b")).name, "b");
  assert.match((await free.list()).your_cap, /^none: /);
  await free.raise({ capUsd: 3 });
  assert.equal((await free.start("c", 50)).name, "c");

  // A run whose host says nothing of its dollars: the server's own, its raise counted.
  const plain = await leads({ max_cost_usd: 1 }, 0.25);
  assert.match(await plain.start("a", 2), /your cap is \$1, you have spent \$0\.25,.*\$0\.75 is left/);
  assert.equal((await plain.list()).your_cap, undefined);
  await plain.raise({ capUsd: 3 });
  assert.match(await plain.start("a", 2.8), /your cap is \$3,/);
  assert.equal((await plain.start("a", 2.75)).name, "a");

  // An ended worker counts, and is listed, in the host's dollars; it is opened again under its own named cap.
  const last = await leads({ max_cost_usd: 6, host_cap: { usd: 12, rate: 2 } }, 1);
  assert.equal((await last.start("a", 5)).name, "a");
  const worker = await one.started("a", last.run);
  await one.is(worker);
  await spend(worker, 0.501);
  assert.equal((await last.list()).workers[0].cost_usd, 1.01);
  assert.match(await last.start("b", 9), /ended ones are counted as at most \$1\.01: \$8\.99 is left/);
  // An open worker, asleep here, whose last request passed its limit counts what it spent.
  const past = await leads({ max_cost_usd: 6, host_cap: { usd: 12, rate: 2 } }, 1);
  const sleeps = calls([["wake", { action: "set", reason: "Look again.", in_s: 36_000 }]]);
  assert.equal((await one.call({ action: "start", agent_id: "w1", name: "a", content: sleeps, max_cost_usd: 5 }, { run: past.run, money: await money(past.run) })).name, "a");
  const open = await one.started("a", past.run);
  await one.is(open);
  assert.match(await past.start("b", 5.01), /open workers may spend \$5 .*\$5 is left/);
  await spend(open, 2.6);
  assert.match(await past.start("b", 5), /open workers may spend \$5\.2 .*\$4\.8 is left/);
  // Started by this server, a worker is held to the sum its lead named, in the server's own dollars, and counts as that sum.
  const { maxCostUsd, hostCap } = readLaunchBody((await store.runs.launch(open)).body);
  assert.deepEqual([maxCostUsd, hostCap, (await money(open)).most], [2.5, { usd: 5, rate: 2 }, 5]);
  // Raised here with no word of the host's dollars, it counts as what its cap now lets it spend in them.
  await raised(open, { capUsd: 4 });
  assert.match(await past.start("b", 2.01), /open workers may spend \$8 .*\$2 is left/);
  // An agent's own cap is in the server's dollars: its worker is held to that, and counts as twice that.
  assert.equal((await one.api("POST", "/agents", agent("w5", { tools: [], max_cost_usd: 2 }))).status, 201);
  assert.equal((await one.api("POST", "/agents", agent("lead5", { tools: ["team", "wake"], tool_settings: { team: { agents: ["w5"] } } }))).status, 201);
  const five = await one.start("lead5", "Hello.", { max_cost_usd: 6, host_cap: { usd: 7, rate: 2 } });
  await one.is(five);
  const own = async (name) => one.call({ action: "start", agent_id: "w5", name, content: "c" }, { run: five, money: await money(five) });
  assert.equal((await own("own")).name, "own");
  assert.match(await own("more"), /open workers may spend \$4 .*\$3 is left, and this start asks \$4/);
  const byAgent = readLaunchBody((await store.runs.launch(await one.started("own", five))).body);
  assert.deepEqual([byAgent.maxCostUsd, byAgent.hostCap], [2, { usd: 4, rate: 2 }]);
  assert.equal((await one.call({ action: "start", agent_id: "w1", name: "p", content: "c", max_cost_usd: 1 }, { run: plain.run, money: { rate: 1 } })).name, "p");
  const same = readLaunchBody((await store.runs.launch(await one.started("p", plain.run))).body);
  assert.deepEqual([same.maxCostUsd, same.hostCap], [1, undefined]);
  // The team's words tell no rate.
  assert.doesNotMatch(JSON.stringify([await last.list(), await last.start("b", 9)]), /rate|host_cap/);
});

test("a lead's message reaches a sleeping and a working worker, and waits while the worker asks its person", { timeout: 300_000 }, async (t) => {
  const one = await teamed(t);
  const sleeper = await one.worker("sleeper", calls([["wake", { action: "set", reason: "Look again.", in_s: 36_000 }]]));
  await one.is(sleeper);
  assert.match(await one.state("sleeper"), /^sleeps until /);
  const hold = join(one.dir, "go");
  const busy = await one.worker("busy", calls([team({ action: "list" })], `Hold until ${hold}.`));
  await follow(one.api, busy, ["working"], { deadlineMs: 60_000 });
  const asker = await one.worker("asker", calls([["ask_person", { question: "Which colour?" }]]));
  await one.is(asker, "input_required");
  await one.stands("asker", "asks");
  for (const name of ["sleeper", "busy", "asker"]) assert.deepEqual(await one.call({ action: "message", name, content: `note for ${name}` }), { sent: name });
  const heard = (run, name) => until(async () => {
    await one.tick();
    return (await one.messages(run)).find((text) => text.includes(`note for ${name}`));
  }, 60_000, `${name} hears`);
  assert.match(await heard(sleeper, "sleeper"), /^From another agent \(your lead\), not from your person\. It is information or work for you, it answers no approval\./);
  // Worker to worker: under its sender's name.
  assert.deepEqual(await one.call({ action: "message", to: "busy", content: "peer note for peer" }, { run: sleeper }), { sent: "busy" });
  await writeFile(hold, "");
  await heard(busy, "busy");
  assert.match(await heard(busy, "peer"), /^From another agent \(worker "sleeper"\), not from your person\./);
  for (let n = 0; n < 3; n++) await one.tick();
  assert.equal((await one.messages(asker)).length, 1, "the message waits");
  assert.equal((await one.call({ action: "read", name: "asker" })).question, "Which colour?");
  await one.say("blue", asker);
  await heard(asker, "asker");
});

test("a worker works on its agent's one folder as its lead does, whatever the server is set to when it starts", { timeout: 300_000 }, async (t) => {
  for (const [first, then] of [["1", "0"], ["0", "1"]]) {
    const one = await teamed(t, { env: { AGENTRUN_ONE_FILE_SYSTEM: first } });
    process.env.AGENTRUN_ONE_FILE_SYSTEM = then;
    await one.restart();
    const on = async (run) => readLaunchBody((await one.store().runs.launch(run)).body).oneFileSystem === "agent";
    // An agent that had a synced project once: the copies still lie in its folder, so its runs keep to their own, a worker's too.
    mkdirSync(sourceSnapshotsFolder(join(one.dir, "agents"), "w2"), { recursive: true });
    assert.deepEqual([await on(one.lead), await on(await one.worker("a")), await on(await one.start("other"))], [first === "1", first === "1", then === "1"]);
    assert.equal(await on(await one.worker("synced", "Hello.", { agentId: "w2" })), false);
  }
});

test("a worker of a lead whose launch can't say what it mounts has its agent's folder alone, and its read says so", { timeout: 300_000 }, async (t) => {
  const one = await teamed(t, { env: { AGENTRUN_ONE_FILE_SYSTEM: "0" } });
  const db = await raw(onPostgres ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(one.dir, "agents", "store.sqlite"));
  try {
    const { body } = await db.get("SELECT body FROM run_launch WHERE run_id = ?", one.lead);
    const launch = { ...(typeof body === "string" ? JSON.parse(body) : body), one_file_system: "from-a-later-version" };
    assert.equal((await db.run("UPDATE run_launch SET body = ? WHERE run_id = ?", JSON.stringify(launch), one.lead)).changes, 1);
  } finally {
    await db.close();
  }
  const worker = await one.worker("a");
  assert.equal(readLaunchBody((await one.store().runs.launch(worker)).body).oneFileSystem, "agent");
  assert.equal((await one.api("GET", `/runs/${worker}`)).body.one_file_system, "agent");
});

test("a person's stop of the lead ends its open workers and its waiting start, a restart too", { timeout: 300_000 }, async (t) => {
  const one = await teamed(t);
  const hold = join(one.dir, "never");
  const held = calls([team({ action: "list" })], `Hold until ${hold}.`);
  const [a, b] = [await one.worker("a", held), await one.worker("b", held)];
  for (const run of [a, b]) await follow(one.api, run, ["working"], { deadlineMs: 60_000 });
  // The lead's own stop of one worker: a running one, and one asleep on a wake, which then never wakes.
  const c = await one.worker("c", held);
  await follow(one.api, c, ["working"], { deadlineMs: 60_000 });
  assert.deepEqual(await one.call({ action: "stop", name: "c" }), { stopped: "c" });
  await one.stands("c", "ended: stopped");
  const d = await one.worker("d", calls([["wake", { action: "set", reason: "Look again.", in_s: 36_000 }]]));
  await one.is(d);
  await one.call({ action: "stop", name: "d" });
  assert.equal(await one.state("d"), "ended: completed");
  assert.equal((await one.api("GET", `/runs/${d}`)).body.wake, undefined);
  assert.equal((await one.call({ action: "start", agent_id: "w1", name: "waiting", content: "c" })).run_id, "starting");
  await one.stop();
  await one.restart();
  for (let n = 0; n < 3; n++) await one.tick();
  await until(async () => (await one.workers()).every((row) => row.state === "stopped" || row.state === "ended"), 60_000, "all ended");
  assert.equal((await one.workers()).length, 4);
  for (const run of [a, b]) assert.equal((await one.store().runs.get(run)).state, "stopped");
  assert.equal((await one.store().triggers.get(startRowId(one.lead, "waiting"))).disabled.reason, TEAM_STOPPED);
  await writeFile(hold, "");
});

/** What `run` waits on, as its read says it. */
const pendingOf = async (one, run) => (await one.api("GET", `/runs/${run}`)).body.pending;
const stoppedOf = (one, run) => until(async () => (await one.store().runs.get(run)).state === "stopped", 60_000, `${run} stopped`);

test("a worker its team stopped says so, from the stop's answer on; one its person stopped, or stopped too, does not", { timeout: 300_000 }, async (t) => {
  const one = await teamed(t);
  const hold = join(one.dir, "never");
  const held = calls([team({ action: "list" })], `Hold until ${hold}.`);
  const ask = calls([["ask_person", { question: "Which?" }]]);
  const run = {};
  for (const [name, words, status] of [["a", held, "working"], ["asks", ask, "input_required"], ["own", held, "working"], ["both", held, "working"], ["with", held, "working"]]) await one.is(run[name] = await one.worker(name, words), status);
  const TEAM = { kind: "stopped", by_team: true };
  const PERSON = { kind: "stopped" };
  // No caller can say it: a stop's body is not read, and a message takes no such field.
  assert.equal((await one.api("POST", `/runs/${run.own}/messages`, { content: "Go on.", by_team: true })).status, 422);
  assert.equal((await one.api("POST", `/runs/${run.own}/stop?by_team=true`, { by_team: true, goal: { by_team: true } })).body.stopped, true);
  await one.call({ action: "stop", name: "asks" });
  assert.deepEqual(await pendingOf(one, run.asks), TEAM, "at the first read");
  await one.call({ action: "stop", name: "a" });
  await Promise.all([one.call({ action: "stop", name: "both" }), one.api("POST", `/runs/${run.both}/stop`)]);
  await one.stop();
  for (const [name, says] of [["a", TEAM], ["asks", TEAM], ["with", TEAM], ["own", PERSON], ["both", PERSON]]) {
    await stoppedOf(one, run[name]);
    assert.deepEqual(await pendingOf(one, run[name]), says, name);
  }
  await writeFile(hold, "");
});

test("a worker its lead stopped before its first turn says so once a runner took the stop, and its lead is not woken by it", { timeout: 200_000 }, async (t) => {
  const one = await teamed(t);
  await one.restart({ runner: false });
  const early = await one.worker("early");
  await one.call({ action: "stop", name: "early" });
  await one.restart({ runner: true });
  await stoppedOf(one, early);
  const { status, state, pending } = (await one.api("GET", `/runs/${early}`)).body;
  assert.deepEqual([status, state, pending], ["input_required", "idle", { kind: "stopped", by_team: true }]);
  assert.equal(await one.state("early"), "ended: stopped");
  for (let n = 0; n < 3; n++) await one.tick();
  assert.equal((await one.store().triggers.firings(teamWakeId(one.lead))).length, 0);
});

const TEAMS = ["stop", { by_team: true }];
const LATE = [...TEAMS, "the run ended before it was taken"];
for (const [what, says, ...commands] of [
  ["the team's, taken", true, TEAMS],
  ["the team's that found the turn over", false, LATE],
  ["the team's, and a later one of the team's that found the turn over", true, TEAMS, LATE],
  ["the team's and a person's", false, TEAMS, ["stop", {}]],
  ["the team's, and a person's that found the turn over", false, TEAMS, ["stop", {}, "the run ended before it was taken"]],
  ["a person's that says it is the team's in some other way", false, ["stop", { by_team: "true", goal: { by_team: true } }]],
  ["the team's before a message that went on", false, TEAMS, ["steer", {}]],
  ["the team's before a message that went on, then the team's that found the turn over", false, TEAMS, ["steer", {}], LATE],
  ["the team's before a message that was refused", true, TEAMS, ["steer", {}, "the run is over"]],
  ["the team's, and a message that waited at it and went on", false, ["steer", {}], ["stop", { by_team: true, went_on: true }]],
  ["a person's, a message that waited at it and went on, then the team's", true, ["steer", {}], ["stop", { went_on: true }], TEAMS],
  ["the team's, a message that waited at it and went on, then a person's", false, ["steer", {}], ["stop", { by_team: true, went_on: true }], ["stop", {}]],
  ["the team's, after a message its turn took", true, ["steer", {}], TEAMS],
  ["none", false],
]) test(`what stopped a worker: ${what}: ${says ? "its team" : "not its team"}`, () => {
  assert.equal(stoppedByTeam(commands.map(([kind, body, refused = null], n) => ({ id: n + 1, kind, body, refused }))), says);
});

test("a worker's turn that ended by itself is not its team's stop: with its lead's stop just behind it, or after one, once its person went on", { timeout: 300_000 }, async (t) => {
  const one = await teamed(t, { options: { harnessTable: fauxTable(new URL("./fixtures/faux-goes-on.mjs", import.meta.url).pathname) }, agents: { lead: { harness: "claude-agent" }, w2: { harness: "claude-agent", instructions: "End interrupted." } } });
  const ended = await one.worker("ended", "Hello.", { agentId: "w2" });
  await stoppedOf(one, ended);
  assert.equal((await pendingOf(one, ended))?.by_team, undefined);
  await one.call({ action: "stop", name: "ended" });
  assert.equal((await one.store().triggers.get(startRowId(one.lead, "ended"))).disabled.reason, TEAM_STOPPED);
  assert.equal((await pendingOf(one, ended))?.by_team, undefined, "its lead's stop came after its end");
  // One called off on its way, which its person then goes on with.
  await one.restart({ runner: false });
  const late = await one.worker("late", "Hello.", { agentId: "w2" });
  await one.store().triggers.update(startRowId(one.lead, "late"), { enabled: false, nextAt: null, disabled: { at: new Date().toISOString(), reason: TEAM_STOPPED, detail: "" } });
  await one.restart({ runner: true });
  await stoppedOf(one, late);
  assert.deepEqual((await one.store().commands(late, 0)).map(({ kind, body, refused }) => [kind, body, refused]), [["stop", { by_team: true }, null]]);
  const before = (await one.store().runs.get(late)).epoch;
  await one.say("Go on.", late);
  await until(async () => ((row) => row.state === "stopped" && row.epoch > before)(await one.store().runs.get(late)), 60_000, "its next turn ended");
  assert.equal((await pendingOf(one, late))?.by_team, undefined);
});

test("a person's message that waits as a stop ends the turn is a turn of its own: who stopped the turn before it is not who stopped that one", { timeout: 300_000 }, async (t) => {
  const dir = await scratch(t);
  const file = (id) => join(dir, id);
  const waits = (id) => ({ harness: "claude-agent", instructions: `End interrupted.\nWait for ${file(id)}` });
  const one = await teamed(t, { options: { harnessTable: fauxTable(new URL("./fixtures/faux-goes-on.mjs", import.meta.url).pathname) }, agents: { lead: { harness: "claude-agent" }, w3: waits("w3"), w4: waits("w4") } });
  const run = {};
  for (const id of ["w3", "w4"]) {
    run[id] = await one.worker(id, "Hello.", { agentId: id });
    await one.is(run[id], "working");
    await until(async () => (await one.messages(run[id])).length === 1, 60_000, "its turn has begun");
  }
  // With no runner there, the message and the stop behind it both wait for the next one.
  await one.restart({ runner: false });
  for (const id of ["w3", "w4"]) await one.say("Go on.", run[id]);
  await one.call({ action: "stop", name: "w3" });
  assert.equal((await one.api("POST", `/runs/${run.w4}/stop`)).body.stopped, true);
  await one.restart({ runner: true });
  const rows = async (id) => (await one.store().commands(run[id], 0)).map(({ kind, body, refused }) => [kind, body.by_team, body.went_on, refused]);
  for (const id of ["w3", "w4"]) await until(async () => {
    const [steer, stop] = await one.store().commands(run[id], 0);
    return steer.takenAt !== null && stop.takenAt !== null;
  }, 60_000, "the message's turn is at work");
  assert.deepEqual([await rows("w3"), await rows("w4")], [[["steer", undefined, undefined, null], ["stop", true, true, null]], [["steer", undefined, undefined, null], ["stop", undefined, true, null]]]);
  // Each of the two turns waits for its file. The one its team had stopped now ends by itself; the one its person had stopped is stopped by its team.
  await writeFile(file("w3"), "");
  await one.call({ action: "stop", name: "w4" });
  for (const [id, says] of [["w3", { kind: "stopped", broke_off: true }], ["w4", { kind: "stopped", by_team: true }]]) {
    await stoppedOf(one, run[id]);
    assert.deepEqual(await pendingOf(one, run[id]), says, id);
  }
  assert.deepEqual((await rows("w4")).slice(2), [["stop", true, undefined, null]], "the team's stop ended the turn, which waited for it");
});

test("a wake left between the two halves of its lead's stop opens no worker: at rest, or its turn stopped where it had opened one", { timeout: 300_000 }, async (t) => {
  const one = await teamed(t);
  const wake = (id, run) => one.store().triggers.create({ id, agentId: "w1", name: id, enabled: true, source: { kind: "schedule", at: new Date().toISOString() }, target: wakeTarget(run, { by: "run", reason: "Look again." }), nextAt: Date.now(), catchupWindowS: 3600 });
  /** The lead's stop of `name`, over a store that does `between` once the wakes were first read, `again` before they are read next. */
  const stopped = async (name, between, again = async () => {}) => {
    let reads = 0;
    const over = (real, changed) => new Proxy(real, { get: (of, key) => changed[key] ?? (typeof of[key] === "function" ? of[key].bind(of) : of[key]) });
    const triggers = over(one.store().triggers, { list: async (agentId) => {
      if (++reads === 2) await again();
      const rows = await one.store().triggers.list(agentId);
      if (reads === 1) await between();
      return rows;
    } });
    assert.deepEqual(await one.call({ action: "stop", name }, { deps: { store: over(one.store(), { triggers }) } }), { stopped: name });
    // Twice for the stop itself, once for its answer: which others wait for their person.
    assert.equal(reads, 3);
  };
  const [a, b] = [await one.worker("a"), await one.worker("b")];
  for (const run of [a, b]) await one.is(run);
  await one.restart({ runner: false });
  const sent = async (run) => (await one.store().commands(run, 0)).map(({ kind }) => kind);
  await stopped("a", () => wake("trg_a", a));
  assert.equal((await one.store().triggers.get("trg_a")).disabled?.reason, WAKE_RESTS);
  await stopped("b", () => wake("trg_b", b), () => until(async () => (await one.tick(), (await sent(b)).includes("steer")), 60_000, "the wake's message is sent"));
  assert.deepEqual([(await sent(a)).filter((kind) => kind === "steer"), (await sent(b)).slice(-2)], [[], ["steer", "stop"]]);
  await one.restart({ runner: true });
  await until(async () => (await one.store().commands(b, 0)).every((row) => row.takenAt !== null), 60_000, "the stop is taken");
  for (let n = 0; n < 2; n++) await one.tick();
  assert.deepEqual([(await one.messages(a)).length, (await one.messages(b)).length], [1, 1]);
});

test("a worker whose start was on its way when its lead stopped ends before its first turn", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  await one.restart({ runner: false });
  const worker = await one.worker("late", `Tag late.\n${calls([["ask_person", { question: "?" }]])}`);
  // The stop's own walk did not see the run: the row alone says it.
  await one.store().triggers.update(startRowId(one.lead, "late"), { enabled: false, nextAt: null, disabled: { at: new Date().toISOString(), reason: TEAM_STOPPED, detail: "" } });
  await one.restart({ runner: true });
  await until(async () => (await one.store().runs.get(worker)).state === "stopped", 60_000, "stopped");
  assert.deepEqual(one.log().filter((line) => line.tag === "late"), []);
});

test("on a hosted server a start and a message are handed to the host, never delivered here", { timeout: 240_000 }, async (t) => {
  const hook = await hookServer(t);
  const one = await teamed(t);
  const worker = await one.worker("a");
  await one.is(worker);
  await one.restart({ launchHook: { url: hook.url, secret: mintSecret() } });
  await one.call({ action: "message", name: "a", content: "more work" });
  await one.call({ action: "start", agent_id: "w2", name: "b", content: "c" });
  await until(async () => {
    await one.tick();
    return hook.got.length >= 2;
  }, 60_000, "both handed");
  const sent = JSON.stringify(hook.got.map((got) => got.sent));
  assert.ok(sent.includes("more work") && sent.includes('"w2"'), sent);
  assert.equal((await one.workers()).length, 1);
  assert.equal((await one.messages(worker)).length, 1);
});

test("a worker's words the result check refuses don't reach the lead", { timeout: 240_000 }, async (t) => {
  const asked = [];
  const hook = await hookServer(t, (res, sent) => {
    if (sent.kind === "connector_result") asked.push(sent);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ verdict: sent.kind === "connector_result" ? "refuse" : "allow" }));
  });
  const one = await teamed(t);
  const worker = await one.worker("a", `Tag w.\n${calls([team({ action: "message", to: "lead", content: "PLANTED-letter" })])}`);
  await one.is(worker);
  process.env.AGENTRUN_RESULT_GUARD = "gate";
  t.after(() => delete process.env.AGENTRUN_RESULT_GUARD);
  await one.restart({ launchHook: { url: hook.url, secret: mintSecret() } });
  await one.say(`Tag l.\n${calls([team({ action: "read", name: "a" }), team({ action: "list" })])}`);
  await until(() => one.log().filter((line) => line.tag !== "w").length >= 2, 60_000, "both read");
  const lines = one.log().filter((line) => line.tag !== "w");
  assert.ok(asked.some((question) => question.result_text.includes("PLANTED-letter")), "the check saw it");
  assert.ok(lines.every((line) => !line.said.includes("PLANTED-letter")), JSON.stringify(lines));
});

test("a lead reads a worker's file in parts, and a person can't turn a team's row into another", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const text = `${"a".repeat(48_000)}the end`;
  const worker = await one.worker("a", calls([["write", { path: "out/notes.txt", content: text }]]), { agentId: "w3" });
  await one.is(worker);
  assert.ok((await one.call({ action: "read", name: "a" })).files.includes("out/notes.txt"));
  const first = await one.call({ action: "read", name: "a", path: "out/notes.txt" });
  assert.deepEqual([first.text.length, first.next_from], [48_000, 48_000]);
  const rest = await one.call({ action: "read", name: "a", path: "out/notes.txt", from: first.next_from });
  assert.deepEqual([rest.text, rest.next_from], ["the end", undefined]);
  assert.match(await one.call({ action: "read", name: "a", path: "../../etc/passwd" }), /path is one of its files|no such file/);
  assert.match(await one.call({ action: "read", name: "a", path: "none.txt" }), /no such file/);
  const row = startRowId(one.lead, "a");
  const changed = await one.api("PATCH", `/triggers/${row}`, { target: { kind: "start_run", agent_id: "other", input: { content: "x" } } });
  assert.equal(changed.status, 422, JSON.stringify(changed.body));
});

test("a label alone gives no right, and with the setting off the label is the caller's as before", { timeout: 300_000 }, async (t) => {
  const one = await teamed(t);
  // With no team set, a caller's own started_by is taken, as on a server without the tool.
  await one.restart();
  process.env.AGENTRUN_RUN_TEAMS = "0";
  await one.restart();
  const forged = await one.start("w1", "Hello.", { labels: { started_by: one.lead, worker: "a" } });
  await one.is(forged);
  process.env.AGENTRUN_RUN_TEAMS = "1";
  await one.restart();
  // It is no worker: not of the lead's list, and nothing of the lead's team is its to reach.
  assert.deepEqual((await one.call({ action: "list" })).workers, []);
  assert.match(await one.call({ action: "message", to: "lead", content: "c" }, { run: forged }), /not one of your workers/);
  const teamsOfList = async () => (await one.api("GET", `/runs?label=started_by:${one.lead}`)).body.runs.map((run) => [run.run_id, run.team]);
  assert.deepEqual(await teamsOfList(), [[forged, undefined]]);
  for (const run of [forged, one.lead]) assert.ok(!("team" in (await one.api("GET", `/runs/${run}`)).body));
  // Nor beside a real worker of the same name.
  assert.equal((await one.call({ action: "start", agent_id: "w1", name: "a", content: "Hello." })).name, "a");
  const real = await until(async () => {
    await one.tick();
    return (await one.workers()).find((row) => row.id !== forged)?.id;
  }, 60_000, "the real worker");
  await one.is(real);
  assert.equal((await one.call({ action: "list" })).workers[0].run_id, real);
  assert.deepEqual((await one.call({ action: "list" }, { run: forged })).workers, []);
  assert.deepEqual(new Map(await teamsOfList()), new Map([[real, { lead: one.lead, name: "a" }], [forged, undefined]]));
  assert.deepEqual((await one.api("GET", `/runs/${one.lead}`)).body.team, { workers: 1 });
  // Nor does a caller write a start row of its own: a trigger's target takes no team, as it is made or changed.
  const at = new Date(Date.now() + 3_600_000).toISOString();
  const target = { kind: "start_run", agent_id: "w1", input: { content: "Hello." } };
  const claims = { ...target, team: { lead: one.lead, name: "forged" } };
  const plain = await one.api("POST", "/triggers", { name: "mine", source: { kind: "schedule", at }, target });
  assert.equal(plain.status, 201, JSON.stringify(plain.body));
  for (const refused of [await one.api("POST", "/triggers", { name: "claims", source: { kind: "schedule", at }, target: claims }), await one.api("PATCH", `/triggers/${plain.body.id}`, { target: claims })]) {
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.ok(JSON.stringify(refused.body).includes("target.team"), JSON.stringify(refused.body));
  }
  await one.say(`Tag f.\n${calls([team({ action: "message", to: "lead", content: "c" })])}`, forged);
  await until(async () => (await one.messages(forged)).length >= 2, 30_000, "said");
  await one.is(forged);
  assert.ok(one.log().filter((line) => line.tag === "f" || line.said.includes('"sent":"lead"')).every((line) => line.error), JSON.stringify(one.log()));
  // A person who removes a worker's start row hides it, and the lead keeps its worker.
  assert.ok((await one.api("DELETE", `/triggers/${startRowId(one.lead, "a")}`)).status < 300);
  assert.ok(!(await one.api("GET", "/triggers")).body.triggers.some((row) => row.id === startRowId(one.lead, "a")));
  assert.equal((await one.call({ action: "list" })).workers[0].run_id, real);
});

test("a team sends at most 200 messages, and no list of triggers shows them", { timeout: 300_000 }, async (t) => {
  const one = await teamed(t);
  const asker = await one.worker("asker", calls([["ask_person", { question: "Which?" }]]));
  await one.is(asker, "input_required");
  for (let n = 0; n < 200; n++) assert.deepEqual(await one.call({ action: "message", name: "asker", content: `note ${n}` }), { sent: "asker" });
  assert.match(await one.call({ action: "message", name: "asker", content: "one more" }), /has sent 200 messages, the most one may/);
  assert.match(await one.call({ action: "message", to: "lead", content: "one more" }, { run: asker }), /has sent 200 messages/);
  assert.deepEqual((await one.call({ action: "list" })).workers.map((row) => row.name), ["asker"]);
  const listed = (await one.api("GET", "/triggers")).body.triggers;
  assert.ok(!listed.some((row) => row.target.kind === "message_run" && row.target.run_id === asker), "hidden");
  await one.stop();
});

test("two workers that write to their lead at the same time, at the last message a team has, send one", { timeout: 300_000 }, async (t) => {
  const one = await teamed(t);
  const [a, b] = [await one.worker("a", calls([["ask_person", { question: "Which?" }]])), await one.worker("b", calls([["ask_person", { question: "Which?" }]]))];
  for (const run of [a, b]) await one.is(run, "input_required");
  for (let n = 0; n < 198; n++) assert.deepEqual(await one.call({ action: "message", name: "a", content: `note ${n}` }), { sent: "a" });
  // Its own record does not hold this call yet: it counts all the same.
  assert.equal((await one.call({ action: "message", to: "lead", content: "first" }, { run: a })).sent, "lead");
  const both = await Promise.all([a, b].map((run) => one.call({ action: "message", to: "lead", content: "last" }, { run })));
  assert.equal(both.filter((said) => said.sent === "lead").length, 1, JSON.stringify(both));
  assert.match(both.find((said) => typeof said === "string"), /has sent 200 messages/);
  const { workers } = await one.call({ action: "list" });
  assert.deepEqual(workers.map((row) => [row.name, row.messages_not_delivered]).sort(), [["a", undefined], ["b", undefined]], "no worker called lead, and nothing to deliver");
  assert.ok(!(await one.api("GET", "/triggers")).body.triggers.some((row) => row.name.startsWith("message ")), "hidden");
  await one.stop();
});

test("read with save copies a worker's file into the lead's folder, under team/ alone and over nothing", { timeout: 300_000 }, async (t) => {
  const one = await teamed(t);
  assert.equal((await one.api("POST", "/agents", agent("boss", { tools: ["team", "read", "write"], tool_settings: { team: { agents: ["w3"] } } }))).status, 201);
  const boss = await one.start("boss", "Tag b.");
  await one.is(boss);
  const patch = `${Array.from({ length: 30 }, (_, n) => `line ${n}`).join("\n")}\n${"x y ".repeat(15_000)}\n`;
  const said = await one.call({ action: "start", agent_id: "w3", name: "a", content: calls([["write", { path: "fix.patch", content: patch }]]) }, { run: boss });
  assert.equal(said.name, "a", JSON.stringify(said));
  const worker = await one.started("a", boss);
  await one.is(worker);
  const save = team({ action: "read", name: "a", path: "fix.patch", save: true });
  await one.say(`${calls([save, ["write", { path: "team/a/fix-2.patch", content: "mine" }], ["read", { path: "team/a/fix.patch" }], save])}`, boss);
  const bossSaid = () => one.log().filter((line) => line.tag === "b");
  await until(() => bossSaid().length >= 4, 60_000, "all answered");
  const [saved, , read, again] = bossSaid();
  const answer = JSON.parse(saved.said);
  assert.deepEqual([answer.saved, answer.bytes, answer.sha256], ["team/a/fix.patch", patch.length, createHash("sha256").update(patch).digest("hex")]);
  assert.equal(answer.first_lines, patch.split("\n").slice(0, 20).join("\n"));
  assert.equal(answer.changed, undefined);
  assert.ok(!saved.said.includes("x y x y"), "not the whole text");
  assert.ok(!read.error && read.said.includes("line 29"), read.said.slice(0, 200));
  assert.equal(JSON.parse(again.said).saved, "team/a/fix.patch", "the same bytes there are the answer");
  assert.match(await one.call({ action: "read", name: "a", path: "../x", save: true }, { run: boss }), /path is one of its files/);
});

const HANDED = `not-a-secret-${"team-worker-handed-value"}-7c41e9`;
const FILE_REFUSED = /This file can't be read here\. Reading it again won't change that\. Ask the worker for its branch or pull request, or for the change in words\./;

/** A lead that writes no file of its own, and its worker `a`, held in its first turn until `end`. `put`: a file of the
 *  worker's folder; `hand`: a key sealed with a message, as the worker's caller hands one; `read`, `saved`: what the
 *  lead reads of a file, and what lies in its folder once it saved it, undefined when nothing does. */
async function handedWorker(t) {
  const one = await teamed(t);
  const go = join(one.dir, "go");
  const run = await one.worker("a", `Hold second until ${go}.\n${calls([["write", { path: "first.txt", content: "x" }], ["write", { path: "second.txt", content: "x" }]])}`, { agentId: "w3" });
  const folder = (agentId) => `${agentId}-${createHash("sha256").update(agentId).digest("hex").slice(0, 16)}`;
  const work = (of) => join(one.dir, "agents", "disk", "agents", folder(of === one.lead ? "lead" : "w3"), "runs", of, "work");
  await until(() => existsSync(join(work(run), "first.txt")), 60_000, "it works");
  const put = (path, content) => writeFile(join(work(run), path), content);
  const hand = (key = HANDED) => sendCommand(one.store(), run, { kind: "steer", body: { text: "Go on." } }, { launchSealed: () => sealRunLaunch(one.sealKey, run, { keys: { TOOL_KEY: key } }) });
  const ended = async () => {
    await one.is(run);
    await until(async () => (await one.store().runs.launch(run)).sealed === null, 60_000, "its end erased what it was handed");
  };
  const read = async (path, more = {}) => {
    const said = await one.call({ action: "read", name: "a", path }, more);
    return typeof said === "string" ? said : said.text;
  };
  let asked = 0;
  const saved = async (path) => {
    const tag = `s${++asked}`;
    await one.is(one.lead);
    await one.say(`Tag l.\nAsk ${tag}.\n${calls([team({ action: "read", name: "a", path, save: true })])}`);
    await until(() => one.log().filter((line) => line.tag !== "w" && line.n === 1).length >= asked, 60_000, `${path} answered`);
    await one.is(one.lead);
    const to = join(work(one.lead), "team", "a", path);
    return existsSync(to) ? readFileSync(to, "utf8") : undefined;
  };
  /** One raw write to the server's store. */
  const row = async (sql, ...params) => {
    const db = await raw(process.env.AGENTRUN_STORE_SCHEMA ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(one.dir, "agents", "store.sqlite"), { timeout: 30_000 });
    try {
      assert.equal((await db.run(sql, ...params)).changes, 1);
    } finally {
      await db.close();
    }
  };
  return { ...one, run, put, hand, row, end: () => writeFileSync(go, ""), ended, read, saved };
}

test("a worker's name never holds a value its lead's run holds: refused before anything is written, and another name starts", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const go = join(one.dir, "go");
  const boss = await one.start("lead", `Hold second until ${go}.\n${calls([["write", { path: "first.txt", content: "x" }], ["write", { path: "second.txt", content: "x" }]])}`);
  await until(async () => (await one.store().runs.get(boss)).state === "running", 60_000, "it works");
  const start = (name) => one.call({ action: "start", agent_id: "w1", name, content: "Hello." }, { run: boss });
  const before = (await one.store().triggers.all()).length;
  await sendCommand(one.store(), boss, { kind: "steer", body: { text: "Go on." } }, { launchSealed: () => sealRunLaunch(one.sealKey, boss, { keys: { TOOL_KEY: HANDED } }) });
  for (const name of [HANDED, `fix ${HANDED}`]) {
    const said = await start(name);
    assert.match(said, /not started: that name holds a value that is kept secret/);
    assert.ok(!said.includes(HANDED), "nor is it said again");
  }
  assert.equal((await one.store().triggers.all()).length, before, "no start, and no wake of the team");
  assert.deepEqual((await one.call({ action: "list" }, { run: boss })).workers, []);
  assert.equal((await start("fix the key")).name, "fix the key");
  writeFileSync(go, "");
});

test("a lead that was handed a browser sign-in starts a worker, by any name that does not hold it", { timeout: 120_000 }, async (t) => {
  const one = await teamed(t);
  const pointer = "ctx-the-lead-was-handed-1";
  const store = one.store();
  await saveSignIn(store, one.sealKey, { agentId: "lead", name: "site", provider: "browserbase", pointer });
  const over = (of, own) => new Proxy(of, { get: (_, key) => own[key] ?? (typeof of[key] === "function" ? of[key].bind(of) : of[key]) });
  const runs = over(store.runs, {
    get: async (id) => ({ ...(await store.runs.get(id)), ...(id === one.lead ? { signInHanded: [pointerHash(pointer)] } : {}) }),
    launchWithCensusDigest: async (id) => { const row = await store.runs.launchWithCensusDigest(id); return { ...row, body: { ...row.body, plane: { ...row.body.plane, browser: "browserbase" } } }; },
  });
  const start = (name) => one.call({ action: "start", agent_id: "w1", name, content: "Hello." }, { deps: { store: over(store, { runs }) } });
  assert.match(await start(`use ${pointer}`), /not started: that name holds a value that is kept secret/);
  assert.equal((await start("look it up")).name, "look it up");
});

test("a worker's file is read and saved cut of a key the worker was handed, while it works and once its end erased the key", { timeout: 240_000 }, async (t) => {
  const one = await handedWorker(t);
  await one.put("notes.txt", `# ñandú\nseen ${HANDED} here\n`);
  await one.put("mark.txt", `\uFEFF${HANDED}, then more\n`);
  await one.put("clean.txt", "nothing held\n");
  await one.hand();
  assert.equal(await one.read("notes.txt"), "# ñandú\nseen [redacted] here\n", "at work");
  one.end();
  await one.ended();
  assert.equal(await one.read("notes.txt"), "# ñandú\nseen [redacted] here\n", "ended");
  assert.equal(await one.saved("notes.txt"), "# ñandú\nseen [redacted] here\n");
  assert.equal(await one.read("mark.txt"), "\uFEFF[redacted], then more\n", "a file that begins with a byte order mark, at the right place");
  assert.equal(await one.saved("mark.txt"), "\uFEFF[redacted], then more\n");
  assert.equal(await one.read("clean.txt"), "nothing held\n");
});

test("a worker's file its end did not count as it is now is neither read nor saved: changed since, written by a later turn, or counted by no end", { timeout: 240_000 }, async (t) => {
  const one = await handedWorker(t);
  await one.put("notes.txt", `seen ${HANDED} here\n`);
  await one.put("clean.txt", "nothing held\n");
  await one.hand();
  one.end();
  await one.ended();
  await one.put("notes.txt", `seen ${HANDED} here, and more\n`);
  assert.match(await one.read("notes.txt"), FILE_REFUSED);
  assert.equal(await one.saved("notes.txt"), undefined, "nothing lies in the lead's folder");
  // Opened again, handed another key and ended again: that end counts no file written since the first.
  const again = join(one.dir, "again");
  await one.say(`Hold second until ${again}.\n${calls([["write", { path: "later.txt", content: `copied ${HANDED}` }], ["write", { path: "last.txt", content: "x" }]])}`, one.run);
  await until(async () => (await one.call({ action: "read", name: "a" })).files.includes("later.txt"), 60_000, "written in its second turn");
  await one.hand(`${HANDED}-2`);
  writeFileSync(again, "");
  await one.ended();
  assert.match(await one.read("later.txt"), FILE_REFUSED);
  assert.equal(await one.saved("later.txt"), undefined);
  assert.equal(await one.read("clean.txt"), "nothing held\n", "one the first end counted, unchanged");
  await one.row("UPDATE run_launch SET census = ? WHERE run_id = ?", JSON.stringify("unscanned"), one.run);
  assert.match(await one.read("clean.txt"), FILE_REFUSED, "a run no end counted");
  assert.equal(await one.saved("clean.txt"), undefined);
});

test("a worker whose handed key can't be read back here shows and saves no file, and one handed while a file is read is cut from it", { timeout: 240_000 }, async (t) => {
  const one = await handedWorker(t);
  await one.put("notes.txt", `seen ${HANDED} here\n`);
  // The key arrives after the read took the run's cut and before it answers.
  const store = one.store();
  let reads = 0;
  const bound = (of, more = {}) => new Proxy(of, { get: (target, name) => more[name] ?? (typeof target[name] === "function" ? target[name].bind(target) : target[name]) });
  const runs = bound(store.runs, {
    launchWithCensusDigest: async (id) => {
      const row = await store.runs.launchWithCensusDigest(id);
      if (id === one.run && ++reads === 1) await one.hand();
      return row;
    },
  });
  assert.equal(await one.read("notes.txt", { deps: { store: bound(store, { runs }) } }), "seen [redacted] here\n");
  assert.ok(reads >= 2, "the cut was read again");
  await one.row("UPDATE run_launch SET sealed = ? WHERE run_id = ?", new Uint8Array(64).fill(9), one.run);
  assert.match(await one.read("notes.txt"), FILE_REFUSED);
  assert.equal(await one.saved("notes.txt"), undefined);
  one.end();
});

test("a worker that was handed no key: its files are read and saved as written, one of a later turn too", { timeout: 240_000 }, async (t) => {
  const one = await handedWorker(t);
  await one.put("notes.txt", "as written\n");
  one.end();
  await one.is(one.run);
  assert.equal(await one.read("notes.txt"), "as written\n");
  assert.equal(await one.saved("notes.txt"), "as written\n");
  await one.say(calls([["write", { path: "later.txt", content: "written later" }]]), one.run);
  await until(async () => (await one.call({ action: "read", name: "a" })).files.includes("later.txt"), 60_000, "its second turn");
  await one.is(one.run);
  assert.equal(await one.read("later.txt"), "written later");
  assert.equal(await one.saved("later.txt"), "written later");
});

test("a message is read at the worker's next step; one that may ask its person reads it once its turn ends", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const files = async (run) => (await one.api("GET", `/runs/${run}/files`)).body.files.map((file) => file.path);
  const working = async (agentId, name) => {
    const go = join(one.dir, `go-${name}`);
    const writes = Array.from({ length: 12 }, (_, n) => ["write", { path: `out/${n}.txt`, content: "x" }]);
    const run = await one.worker(name, `Hold second until ${go}.\n${calls(writes)}`, { agentId });
    await until(async () => (await files(run)).includes("out/0.txt"), 60_000, `${name} works`);
    assert.deepEqual(await one.call({ action: "message", name, content: "Leave the rest." }), { sent: name });
    await until(async () => {
      await one.tick();
      return (await one.store().commands(run, 0)).some((row) => row.kind === "steer");
    }, 60_000, `the message to ${name} is on its way`);
    await looked.atCommands(one.store(), run);
    writeFileSync(go, "");
    await one.is(run);
    await until(async () => (await one.messages(run)).some((text) => text.includes("Leave the rest.")), 60_000, `${name} read it`);
    return (await files(run)).filter((path) => path.startsWith("out/")).length;
  };
  assert.ok((await working("w3", "plain")) < 12, "the turn read it before its last call");
  assert.equal(await working("w4", "asks"), 12, "the turn ended first");
});

test("after a stop no message opens a worker again: one it had not read, one on its way, one to a worker that had ended", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const go = join(one.dir, "go");
  const busy = await one.worker("busy", `Hold second until ${go}.\n${calls([["write", { path: "out/0.txt", content: "x" }], ["write", { path: "out/1.txt", content: "x" }]])}`, { agentId: "w4" });
  const ended = await one.worker("ended");
  await one.is(ended);
  await one.call({ action: "message", name: "busy", content: "Unread." });
  const unread = async () => (await one.store().commands(busy, 0)).find((row) => row.kind === "steer");
  await until(async () => (await one.tick(), await unread()), 60_000, "the message waits for the turn's end");
  await one.call({ action: "message", name: "ended", content: "On its way." });
  await one.stop();
  await until(async () => (await one.store().runs.get(busy)).state === "stopped", 60_000, "stopped");
  assert.notEqual((await unread()).refused, null);
  assert.match(await one.call({ action: "message", name: "ended", content: "Go on." }), /was stopped: start another one/);
  // One written as the stop came, past the tool's own check.
  const at = Date.now();
  await one.store().triggers.create({ id: "trg_late", agentId: "w1", name: "late", enabled: true, source: { kind: "schedule", at: new Date(at).toISOString() }, target: { kind: "message_run", run_id: ended, input: { content: "Late." }, team: { lead: one.lead, name: "ended" } }, nextAt: at, catchupWindowS: 3600 });
  await until(async () => (await one.tick(), (await one.store().triggers.firings("trg_late"))[0]?.status === "skipped"), 60_000, "the late one is skipped");
  writeFileSync(go, "");
  await looked.atRows(one.store(), (row) => row.target.team, one.tick);
  assert.deepEqual([(await one.store().runs.get(busy)).state, (await one.store().runs.get(ended)).state], ["stopped", "ended"]);
  assert.equal((await one.messages(ended)).length, 1);
});

test("a worker's words are read from a CLI's record as from pi's", () => {
  const entry = (kind, data) => ({ kind, conversationId: 1, data });
  const call = (callId, tool, input, status = "done") => [entry("agentrun.call.start", { callId, tool, input }), entry("agentrun.call.end", { callId, status, output: "{}" })];
  const said = saidIn([
    entry("agentrun.message", { role: "model", text: "First words." }),
    ...call("c1", "team", { action: "message", to: "lead", content: "the letter" }),
    ...call("c2", "team", { action: "message", to: "lead", content: "never sent" }, "failed"),
    ...call("c3", "team", { action: "message", to: "other", content: "not the lead's" }),
    ...call("c4", "ask_person", { question: "Which?" }),
    entry("agentrun.message", { role: "steer", text: "Not its own words." }),
    entry("agentrun.message", { role: "model", text: "Last words." }),
    entry("agentrun.end-of-run.turn", { role: "model", text: "What it learned." }),
  ]);
  assert.deepEqual(said, { words: "Last words.", question: "Which?", letters: ["the letter"] });
});

test("a message the host already has is refused once the lead stopped, to an ended worker and to one the stop ends", { timeout: 300_000 }, async (t) => {
  const hook = await hookServer(t);
  const one = await teamed(t);
  const hold = join(one.dir, "never");
  const ended = await one.worker("a", "Hello.", { cap: 1 });
  await one.is(ended);
  const stopped = await one.worker("b", calls([team({ action: "list" })], `Hold until ${hold}.`), { cap: 1 });
  await follow(one.api, stopped, ["working"], { deadlineMs: 60_000 });
  await one.restart({ launchHook: { url: hook.url, secret: mintSecret() } });
  for (const name of ["a", "b"]) assert.deepEqual(await one.call({ action: "message", name, content: `late ${name}` }), { sent: name });
  await until(async () => {
    await one.tick();
    return hook.got.filter((got) => got.sent.kind === "message").length >= 2;
  }, 60_000, "both handed");
  const before = [await one.messages(ended), await one.messages(stopped)];
  await one.stop();
  // The ended worker's first.
  const handed = hook.got.filter((got) => got.sent.kind === "message").sort((x, y) => Number(y.sent.run_id === ended) - Number(x.sent.run_id === ended));
  for (const { sent } of handed) {
    const delivered = await one.api("POST", `/runs/${sent.run_id}/messages`, { ...sent.input, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } });
    assert.match(delivered.body.error?.message ?? "", /its team was stopped/, `${delivered.status} ${JSON.stringify(delivered.body)}`);
  }
  assert.deepEqual([await one.messages(ended), await one.messages(stopped)], before);
  await writeFile(hold, "");
});

test("a stop is still seen on a later claim of a start whose first read of it failed", { timeout: 240_000 }, async (t) => {
  let fail;
  const one = await teamed(t, { options: { watchRunnerStore: (store) => {
    const get = store.triggers.get.bind(store.triggers);
    store.triggers.get = async (id, ...rest) => {
      if (id === fail) {
        fail = undefined;
        throw new Error("the store is away once");
      }
      return get(id, ...rest);
    };
  } } });
  await one.restart({ runner: false });
  const worker = await one.worker("late", `Tag late.\n${calls([["ask_person", { question: "?" }]])}`);
  const row = startRowId(one.lead, "late");
  await one.store().triggers.update(row, { enabled: false, nextAt: null, disabled: { at: new Date().toISOString(), reason: TEAM_STOPPED, detail: "" } });
  fail = row;
  await one.restart({ runner: true });
  await until(async () => (await one.store().runs.get(worker)).state === "stopped", 60_000, "stopped");
  assert.equal(fail, undefined, "the read failed once");
  assert.deepEqual(one.log().filter((line) => line.tag === "late"), []);
  // A person's later message to it still opens it.
  await one.say("Hello again.", worker);
  await until(async () => (await one.api("GET", `/runs/${worker}`)).body.pending?.kind === "question", 60_000, "opened again, at its question");
});

test("a message that would open an ended worker is held to what is left of the cap and to five open", { timeout: 300_000 }, async (t) => {
  const hook = await hookServer(t);
  const one = await teamed(t);
  const hold = join(one.dir, "never");
  const held = calls([team({ action: "list" })], `Hold until ${hold}.`);
  const lead = await one.start("lead", "Hello.", { max_cost_usd: 10 });
  await one.is(lead);
  const start = async (name, max, content) => {
    assert.equal((await one.call({ action: "start", agent_id: "w1", name, content, max_cost_usd: max }, { run: lead, cap: 10 })).name, name);
    return one.started(name, lead);
  };
  const a = await start("a", 5, "Hello.");
  await one.is(a);
  const b = await start("b", 9, held);
  await follow(one.api, b, ["working"], { deadlineMs: 60_000 });
  await one.restart({ launchHook: { url: hook.url, secret: mintSecret() } });
  const message = (name, run = lead) => one.call({ action: "message", ...(run === lead ? { name } : { to: name }), content: "again" }, { run, cap: run === lead ? 10 : undefined });
  assert.match(await message("a"), /not sent: .*cap/);
  assert.match(await message("a", b), /not sent: .*cap/);
  for (let n = 0; n < 3; n++) await one.tick();
  assert.equal(hook.got.length, 0, "the host was never asked");
  // Five open: one more may not be opened by a message, and one on its way counts.
  await one.restart({ launchHook: undefined });
  const ended = [await one.worker("e1"), await one.worker("e2"), await one.worker("e3")];
  for (const run of ended) await one.is(run);
  for (const name of ["h1", "h2", "h3", "h4"]) await follow(one.api, await one.worker(name, held), ["working"], { deadlineMs: 60_000 });
  await one.restart({ launchHook: { url: hook.url, secret: mintSecret() } });
  assert.deepEqual(await one.call({ action: "message", name: "e1", content: "again" }), { sent: "e1" });
  assert.match(await one.call({ action: "message", name: "e2", content: "again" }), /5 workers are open/);
  // Two at the same moment, the lead's and a worker's: one is written, the other counts it.
  await one.call({ action: "stop", name: "e1" });
  const [h1] = (await one.workers()).filter((run) => run.labels.worker === "h1");
  const both = await Promise.all([one.call({ action: "message", name: "e2", content: "one" }), one.call({ action: "message", to: "e3", content: "two" }, { run: h1.id })]);
  assert.equal(both.filter((said) => said.sent).length, 1, JSON.stringify(both));
  assert.match(both.find((said) => !said.sent), /5 workers are open/);
  await writeFile(hold, "");
});

test("two workers with the same call id both reach a third", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const hold = join(one.dir, "never");
  const held = calls([team({ action: "list" })], `Hold until ${hold}.`);
  const [a, b, c] = [await one.worker("a", held), await one.worker("b", held), await one.worker("c", held)];
  for (const run of [a, b]) assert.deepEqual(await one.call({ action: "message", to: "c", content: "mine" }, { run, callId: "call_1" }), { sent: "c" });
  assert.equal((await one.store().triggers.all()).filter((row) => row.target.kind === "message_run" && row.target.run_id === c).length, 2);
  await one.stop();
  await writeFile(hold, "");
});

test("a run says how many workers it started, and a worker whose it is, on its own read and in a list read once for the page: proven workers alone, in its workspace; none, a shared run and a server without teams say nothing", { timeout: 240_000 }, async (t) => {
  // Each read of a team, as the server's own store is asked for it.
  const asked = [];
  const counting = async (...args) => {
    const store = await openStore(...args);
    for (const name of ["workersOf", "leadsOf", "mayWait"]) {
      const read = store.triggers[name];
      store.triggers[name] = (...of) => (asked.push(name), read.apply(store.triggers, of));
    }
    return store;
  };
  const one = await teamed(t, { options: { openStore: counting } });
  const alone = await one.start("other");
  await one.is(alone);
  const read = async (run) => (await one.api("GET", `/runs/${run}`)).body;
  const listed = async () => new Map((await one.api("GET", "/runs?limit=100")).body.runs.map((run) => [run.run_id, run.team]));
  // The ended lead is read before its first worker: what is kept of that read says nothing of a later one.
  assert.ok(!("team" in (await read(one.lead))));
  const [a, b] = [await one.worker("a"), await one.worker("b", "Hello.", { agentId: "w2" })];
  await Promise.all([one.is(a), one.is(b)]);
  await one.call({ action: "message", name: "a", content: "One more thing." });
  assert.deepEqual((await read(one.lead)).team, { workers: 2 });
  // Another team's start row whose text one of the databases can't read as JSON (a NUL, half a character) fails no list.
  await one.store().triggers.create({ id: startRowId("another-run", "odd"), agentId: "w1", name: "odd", enabled: false, source: { kind: "schedule", at: "2030-01-01T00:00:00.000Z" }, target: { kind: "start_run", agent_id: "w1", input: { content: "a\u0000b\ud800c" }, team: { lead: "another-run", name: "odd" } }, nextAt: null, catchupWindowS: 3600 });
  asked.length = 0;
  const page = await listed();
  assert.deepEqual([page.size, asked.sort()], [4, ["leadsOf", "mayWait", "workersOf"]], "each read once for the page");
  assert.deepEqual([one.lead, a, b, alone].map((run) => page.get(run)), [{ workers: 2 }, { lead: one.lead, name: "a" }, { lead: one.lead, name: "b" }, undefined]);
  assert.deepEqual([(await read(a)).team, (await read(b)).team], [{ lead: one.lead, name: "a" }, { lead: one.lead, name: "b" }]);
  assert.ok(!("team" in (await read(alone))));
  // The number goes by the workers' own start rows: the wake that brings the lead their news may be gone.
  await one.store().triggers.remove(teamWakeId(one.lead));
  assert.deepEqual([(await read(one.lead)).team, (await listed()).get(one.lead)], [{ workers: 2 }, { workers: 2 }]);
  // Each exports once it has ended: news or a message may have opened it again.
  const exported = async (run) => {
    let sent;
    await until(async () => (sent = await one.api("GET", `/runs/${run}/export`)).status !== 409, 60_000, "it has ended");
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    return sent;
  };
  const [shared, sharedWorker] = [await exported(one.lead), await exported(a)];
  for (const { body } of [shared, sharedWorker]) assert.deepEqual([typeof body.run, "team" in body.run, "team" in body], ["object", false, false]);
  const db = await raw(process.env.AGENTRUN_STORE_SCHEMA ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(one.dir, "agents", "store.sqlite"), { timeout: 30_000 });
  try {
    // A run of another workspace is no worker of it.
    await db.run("UPDATE runs SET workspace = ? WHERE id = ?", "elsewhere", b);
    assert.deepEqual([(await read(one.lead)).team, (await listed()).get(one.lead)], [{ workers: 1 }, { workers: 1 }]);
    assert.deepEqual([(await read(b)).team, (await listed()).get(b)], [undefined, undefined], "nor is its lead named");
    await db.run("UPDATE runs SET workspace = NULL WHERE id = ?", b);
    // One that was purged is not there.
    await db.run("UPDATE runs SET purged_at = ? WHERE id = ?", Date.now(), b);
    assert.deepEqual((await read(one.lead)).team, { workers: 1 });
  } finally {
    await db.close();
  }
  process.env.AGENTRUN_RUN_TEAMS = "";
  await one.restart();
  assert.ok(!("team" in (await read(one.lead))));
  assert.ok(!("team" in (await read(a))));
  assert.deepEqual([...(await listed()).values()].filter(Boolean), []);
});

test("no saved file takes a name a harness reads as instructions", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t);
  const worker = await one.worker("a");
  await one.is(worker);
  const saving = (path) => one.call({ action: "read", name: "a", path, save: true });
  for (const path of ["CLAUDE.md", "claude.local.md", "sub/agents.md", "AGENTS.override.md", "Agent.md", "a/b/GEMINI.MD", "mcp.json"])
    assert.match(await saving(path), /not saved: a harness may read that name as instructions/, path);
  // No name that starts with a dot is one of a worker's files at all.
  for (const path of [".claude/x.txt", "a/.Codex/y", ".mcp.json", ".agents/skills/x/SKILL.md", "a/.pi/x", ".cursorrules"])
    assert.match(await saving(path), /path is one of its files, as read lists them/, path);
  assert.match(await saving("notes/claude.txt"), /no such file/);
});

test("a saved file goes through no link and no further than the count", async (t) => {
  const dir = await scratch(t);
  const work = localWorkspace(dir);
  const answer = (to) => ({ output: [{ type: "text", text: JSON.stringify({ save_to: to, chars: 3 }) }, { type: "text", text: "new" }] });
  const said = async (to) => (await saved(work, answer(to))).output[0].text;
  mkdirSync(join(dir, "team"));
  symlinkSync("/tmp", join(dir, "team/b"));
  assert.match(await said("team/b/x"), /a link on the way/);
  writeFileSync(join(dir, "team/taken.txt"), "old");
  assert.match(await said("team/taken.txt"), /"saved":"team\/taken-2\.txt"/);
  assert.equal(readFileSync(join(dir, "team/taken.txt"), "utf8"), "old");
  for (let n = 0; n < 200; n++) writeFileSync(join(dir, `team/f${n}`), "old");
  assert.match(await said("team/a/x"), /holds 200 files/);
});

test("where a person is, given to one run of a team, keeps every run of it from being exported, and no other", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t, { options: { deviceAnswers: "location" } });
  const [asks, beside] = [await one.worker("asks", `Tag a.\n${calls([["ask_person", { questions: [{ question: "Where are you?", wants: "location" }] }]])}`, { agentId: "w2" }), await one.worker("beside", "Hello.", { agentId: "w3" })];
  await Promise.all([one.is(asks, "input_required"), one.is(beside)]);
  const holds = async (run) => (await one.api("GET", `/runs/${run}`)).body.not_exportable;
  assert.deepEqual(await Promise.all([asks, beside, one.lead].map(holds)), [undefined, undefined, undefined]);
  const { pending } = (await one.api("GET", `/runs/${asks}`)).body;
  const sent = await one.api("POST", `/runs/${asks}/messages`, { answers: [{ question: 0, given: { latitude: 52.52, longitude: 13.4, accuracy_m: 1000, at: "2026-12-28T14:03:00Z" } }], question_asked_at: pending.asked_at });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await one.is(asks);
  assert.deepEqual(await Promise.all([asks, beside, one.lead].map(holds)), ["location", "location", "location"]);
  assert.equal((await one.api("GET", `/runs/${beside}/export`)).body.error?.code, "not_exportable");
  // The message that gave it goes with its run. What the others read of it does not.
  assert.equal((await one.api("DELETE", `/runs/${asks}`)).status, 204);
  assert.deepEqual(await Promise.all([beside, one.lead].map(holds)), ["location", "location"]);
  for (const run of [beside, one.lead]) assert.equal((await one.api("GET", `/runs/${run}/export`)).body.error?.code, "not_exportable");
  const other = await one.start("other");
  await one.is(other);
  assert.equal(await holds(other), undefined);
  assert.equal((await one.api("GET", `/runs/${other}/export`)).status, 200);
});

test("a contact a person chose, given to one run of a team, keeps every run of it from being exported, by its own name", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t, { options: { deviceAnswers: "location,contact" } });
  const [asks, beside] = [await one.worker("asks", `Tag a.\n${calls([["ask_person", { questions: [{ question: "Whom do I write to?", wants: "contact", fields: ["email"] }] }]])}`, { agentId: "w2" }), await one.worker("beside", "Hello.", { agentId: "w3" })];
  await Promise.all([one.is(asks, "input_required"), one.is(beside)]);
  const { pending } = (await one.api("GET", `/runs/${asks}`)).body;
  const sent = await one.api("POST", `/runs/${asks}/messages`, { answers: [{ question: 0, given: { name: "Ada Example", mails: ["ada@example.com"] } }], question_asked_at: pending.asked_at });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await one.is(asks);
  const holds = async (run) => (await one.api("GET", `/runs/${run}`)).body.not_exportable;
  assert.deepEqual(await Promise.all([asks, beside, one.lead].map(holds)), ["contact", "contact", "contact"]);
  // The message that gave it goes with its run; what the others hold keeps its name.
  assert.equal((await one.api("DELETE", `/runs/${asks}`)).status, 204);
  assert.deepEqual(await Promise.all([beside, one.lead].map(holds)), ["contact", "contact"]);
  for (const run of [beside, one.lead]) {
    const { error } = (await one.api("GET", `/runs/${run}/export`)).body;
    assert.deepEqual([error?.code, error?.details?.reason], ["not_exportable", "contact"]);
    assert.match(error.message, /was given a contact a person chose/);
  }
});

test("a place given to a worker stays with its team, a worker started later too, whoever is deleted", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t, { options: { deviceAnswers: "location" } });
  const asks = await one.worker("asks", `Tag a.\n${calls([["ask_person", { questions: [{ question: "Where are you?", wants: "location" }] }]])}`, { agentId: "w2" });
  await one.is(asks, "input_required");
  // An answer refused as it is written gave nothing: the team is as it was.
  const holds = async (run) => (await one.api("GET", `/runs/${run}`)).body.not_exportable;
  const refused = (run) => assert.rejects(givePlace(one.store(), run, "location", () => Promise.reject(new Error("refused"))), /refused/);
  await refused(asks);
  assert.deepEqual(await Promise.all([asks, one.lead].map(holds)), [undefined, undefined]);
  const { pending } = (await one.api("GET", `/runs/${asks}`)).body;
  const sent = await one.api("POST", `/runs/${asks}/messages`, { answers: [{ question: 0, given: { latitude: 52.52, longitude: 13.4, accuracy_m: 1000, at: "2026-12-28T14:03:00Z" } }], question_asked_at: pending.asked_at });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await one.is(asks);
  const later = await one.worker("later", "Hello.", { agentId: "w3" });
  await one.is(later);
  const closed = async (...runs) => {
    // The lead is woken by its workers' ends, and settles again.
    for (const run of runs) assert.equal(await until(async () => {
      const { code } = (await one.api("GET", `/runs/${run}/export`)).body.error ?? { code: "none" };
      return code !== "run_not_final" && code;
    }, 60_000, run), "not_exportable", run);
  };
  await closed(asks, one.lead, later);
  // The whole agent of the run that was given it, then the lead, which joined the two.
  assert.equal((await one.api("POST", "/agents/w2/archive")).status, 200);
  assert.equal((await one.api("DELETE", "/agents/w2")).status, 204);
  await closed(one.lead, later);
  assert.equal((await one.api("DELETE", `/runs/${one.lead}`)).status, 204);
  await closed(later);
  // Marked before, it stays marked.
  await refused(later);
  await closed(later);
  // A mark that can't be read closes the run as well.
  t.mock.method(one.store().settings, "get", async (key) => { if (key.startsWith("run_holds_place:")) throw new Error("unreadable"); });
  assert.ok((await one.api("GET", `/runs/${later}/export`)).status >= 400);
});

/** Writes what lead `run`'s launch says it was offered, `undefined` for one from before launches said so. */
async function offered(one, run, offers, told) {
  const db = await raw(onPostgres ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(one.dir, "agents", "store.sqlite"));
  const { device_answers: _, device_answers_told: _told, ...body } = JSON.parse((await db.get("SELECT body FROM run_launch WHERE run_id = ?", run)).body);
  await db.run("UPDATE run_launch SET body = ? WHERE run_id = ?", JSON.stringify({ ...body, ...(offers ? { device_answers: offers } : {}), ...(told ? { device_answers_told: told } : {}) }), run);
  await db.close();
}

test("a worker is offered nothing that stays with a run unless its lead was, and nothing of it where its lead's launch does not say", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t, { options: { deviceAnswers: "location,contact,confirm" } });
  const offers = async (run) => (await one.store().runs.launch(run)).body.device_answers;
  await offered(one, one.lead, ["location", "confirm"]);
  assert.deepEqual(await offers(await one.worker("some", "Hello.", { agentId: "w2" })), ["location", "confirm"]);
  await offered(one, one.lead, undefined);
  assert.deepEqual(await offers(await one.worker("none", "Hello.", { agentId: "w3" })), ["confirm"]);
});

test("a worker whose own files end with it asks with the word on files where its lead's may stay, for the lead reads what it answers", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t, { options: { deviceAnswers: "location,contact,confirm" } });
  await offered(one, one.lead, ["confirm"], ["location"]);
  const { device_answers, device_answers_told } = (await one.store().runs.launch(await one.worker("told", "Hello.", { agentId: "w2" }))).body;
  assert.deepEqual([device_answers, device_answers_told], [["confirm"], ["location"]]);
});

test("a lead offered nothing that stays with it is not moved to a computer that outlasts it once a worker was given a place; one whose team holds nothing moves", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t, { options: { deviceAnswers: "location,confirm" } });
  const free = await one.start("lead");
  await one.is(free);
  const asks = await one.worker("asks", `Tag a.\n${calls([["ask_person", { questions: [{ question: "Where are you?", wants: "location" }] }]])}`, { agentId: "w2" });
  await one.is(asks, "input_required");
  const { pending } = (await one.api("GET", `/runs/${asks}`)).body;
  assert.equal((await one.api("POST", `/runs/${asks}/messages`, { answers: [{ question: 0, given: { latitude: 52.52, longitude: 13.38, accuracy_m: 1000, at: "2026-12-28T14:03:00Z" } }], question_asked_at: pending.asked_at })).status, 202);
  await one.is(asks);
  // As a lead started while the server offered no place has it: its workers were offered one after the setting changed.
  for (const run of [one.lead, free]) await offered(one, run, ["confirm"]);
  // Given in the worker's question, by somebody who was not told of files: it counts at the claim of any other member too.
  assert.deepEqual(await Promise.all([one.lead, asks, free].map((run) => givenUntold(one.store(), run))), [true, true, false]);
  const { deps, entry, revision } = agentOf({ computer: box });
  const next = agentOf({ computer: { ...box, volumes: { "/data": "shared" } } }, "r2").revision;
  const move = async (id, to = next) => {
    const [row, { body }] = [await one.store().runs.get(id), await one.store().runs.launch(id)];
    const moved = await revisionMoveOf(deps, entry, row, readLaunchBody(body), revision, { revision: to, version: 2 }, { asked: "r2", content: "Go on.", keys: [], ownModelKey: false, holds: () => holdsPlace(one.store(), id) });
    return (afterTurn = `${row.epoch}.${row.endedAt}`) => moved.relaunch(body, { messageId: "m", afterTurn, at: Date.now() }).device_answers;
  };
  await assert.rejects(move(one.lead), (error) => error.code === "not_continuable" && /keeps files after a run/.test(error.message));
  const moved = await move(free);
  assert.deepEqual(moved(), ["confirm"], "what it may ask for is as it was");
  // A turn since that was read may have given a worker one.
  assert.throws(() => moved("9999.1"), TurnSince);
  // To a computer that ends with the run it moves whatever its team holds.
  assert.deepEqual((await move(one.lead, agentOf({ computer: box, instructions: "Ask again." }, "r2").revision))("9999.1"), ["confirm"]);
});

test("a worker is never offered a place shared while it works, and takes none", { timeout: 240_000 }, async (t) => {
  const one = await teamed(t, { options: { deviceAnswers: "location", liveLocation: "1" } });
  const asks = await one.worker("asks", `Tag a.\n${calls([["ask_person", { questions: [{ question: "Where are you?", wants: "location", live: true }] }]])}`, { agentId: "w2" });
  await one.is(asks, "input_required");
  const offers = async (run) => (await one.store().runs.launch(run)).body.device_answers;
  assert.deepEqual([await offers(one.lead), await offers(asks)], [["location", "live_location"], ["location"]]);
  const { pending } = (await one.api("GET", `/runs/${asks}`)).body;
  const given = { latitude: 52.52, longitude: 13.38, accuracy_m: 1000, at: "2026-12-28T14:03:00Z" };
  const answer = (more) => one.api("POST", `/runs/${asks}/messages`, { answers: [{ question: 0, given: { ...given, ...more } }], question_asked_at: pending.asked_at });
  const refused = await answer({ live: true });
  // Its question is one for a single place, for that is all it was offered.
  assert.deepEqual([refused.status, refused.body.error?.fields?.[0]?.field], [422, "answers[0].given"], JSON.stringify(refused.body));
  assert.equal((await answer({})).status, 202);
  await one.is(asks);
  assert.equal((await one.store().settings.all({ prefix: "run_live_" })).length, 0);
});

test("model downloads let a lead read a worker's OBJ under the worker's cut", { timeout: 240_000 }, async (t) => {
  const one = await handedWorker(t);
  await one.put("mesh.obj", `# ${HANDED}\nv 1 2 3\n`);
  await one.hand();
  one.end();
  await one.ended();
  assert.equal(await one.read("mesh.obj"), "# [redacted]\nv 1 2 3\n");
});

test("a worker's browser starts signed out at every turn: nothing is saved for its agent, and a second lead starts that agent", { timeout: 300_000 }, async (t) => {
  offlineBrowserbase();
  vendorCalls.length = 0;
  const fixture = (name) => new URL(`./fixtures/${name}`, import.meta.url).pathname;
  const one = await teamed(t, { env: { BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "test-project" }, options: { fauxBrowser: fixture("faux-browser.mjs"), fauxVendorApi: fixture("faux-vendor-api.mjs") } });
  const saved = () => savedSignIns(one.store(), one.sealKey, "w1");
  const handed = async (run) => (await one.store().runs.get(run)).signInHanded ?? [];
  const made = vendorCalls.length;
  assert.ok(made > 0, "the lead, started by its person, had its agent's first one made");

  const first = await one.worker("a");
  await one.is(first);
  assert.ok((await one.store().runs.launch(first)).body.default_tools.includes("browser"), "the worker has the browser");
  assert.deepEqual(await saved(), []);
  assert.equal(vendorCalls.length, made, "the vendor is asked for none");
  assert.deepEqual(await handed(first), []);
  const second = await one.start("lead");
  await one.is(second);
  const again = await one.worker("b", "Hello.", { run: second });
  await one.is(again);
  assert.deepEqual(await saved(), []);

  // A sign-in saved for the agent since, a message from the worker's person, and another runner.
  await saveSignIn(one.store(), one.sealKey, { agentId: "w1", provider: "browserbase", pointer: "ctx-of-w1" });
  await one.restart();
  const was = (await one.store().runs.get(first)).epoch;
  await one.say("Go on.", first);
  await until(async () => {
    const row = await one.store().runs.get(first);
    return row.epoch > was && row.state === "ended";
  }, 60_000, "its second turn");
  assert.deepEqual(await handed(first), []);
  const own = await one.start("w1");
  await one.is(own);
  assert.deepEqual(await handed(own), [pointerHash("ctx-of-w1")], "its person's run is handed it");
});
