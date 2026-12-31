import assert from "node:assert/strict";
import { test } from "node:test";
import { unsavedRun } from "./workspace-unsaved-run.mjs";
import { heldRedactorOf } from "../dist/runner/redact.js";
import { standing } from "../dist/team-workers.js";

const id = "run-1", agent = "agent-1", key = "held-in-the-runner-12345";
async function world(t, { seconds = 1200, count = 1, marker = "agentrun-background", result = "ended", crash, worker, extra = [] } = {}) {
  const list = Array.from({ length: count }, (_, n) => ({ id: "p" + n, argv: ["bash", "-c", "script", marker, String(n + 1), "report " + key], startedAt: 100 + n, running: true, exitCode: null }));
  const reads = [], signals = [];
  const output = Buffer.from("report " + key + " ready");
  const programs = { overrides: {
    "process.list": () => ({ processes: list, truncated: false, next: 0 }),
    "process.signal": ({ id }) => { signals.push(id); list.find(one => one.id === id).running = false; return {}; },
    "process.read": ({ offset }) => {
      reads.push(offset);
      return { data: output.subarray(offset).toString("base64"), size: output.length, exited: true };
    },
  } };
  const one = await unsavedRun(t, { programs, worker, commandSeconds: seconds, redact: heldRedactorOf([], [key]), prices: null });
  const turn = await one.turn("runner-a");
  const { store, clock } = one;
  async function finish({ got, claim }) {
    await got.finalSync.sync({ last: true });
    const kept = result === "ended" && await got.keepCommands?.(extra);
    if (crash) return;
    const waiting = (await store.commandsOf([{ runId: id, after: 0 }])).get(id) ?? [];
    await store.runs.update(claim, { state: result, ...(result === "ended" ? { outcome: "completed" } : {}) }, { take: waiting.map(row => row.id) });
    await got.release("ended");
    await store.release(claim);
    return Boolean(kept);
  }
  const kept = await finish(turn);
  const look = async (ms = 5000, by) => {
    clock.now += ms;
    const { lookCommands } = await import("../dist/workspace/command-watch.js");
    await lookCommands(store.settings, id, by);
  };
  const wakes = () => store.triggers.list(agent);
  const end = () => list.forEach(p => Object.assign(p, { running: false, exitCode: 0 }));
  const write = () => one.account.plant.file("/workspace/report.txt", "last report");
  const gone = () => assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
  return { ...one, first: turn, finish, list, kept, look, signals, reads, wakes, end, write, gone };
}

for (const [name, options] of [["absent", { seconds: null }], ["failed", { result: "failed" }], ["a shell child", { marker: "bash" }]]) {
  test(name + " leaves no kept computer", async t => {
    const one = await world(t, options);
    assert.equal(one.kept, false);
    one.gone();
  });
}

test("completed at once, saved and told once after ten minutes with the held text covered", async t => {
  const one = await world(t);
  assert.equal((await one.store.runs.get(id)).state, "ended");
  assert.equal(one.kept, true);
  for (let i = 1; i < 120; i++) await one.look();
  assert.deepEqual(await one.wakes(), []);
  one.write();
  one.end();
  await one.look();
  await one.look();
  one.gone();
  assert.equal(one.text("report.txt"), "last report");
  const wakes = await one.wakes();
  assert.equal(wakes.length, 1);
  const words = wakes[0].target.wake.reason;
  assert.match(words, /Background process 1 ended: exited with code 0/);
  assert.match(words, /report .* ready/);
  assert.ok(!words.includes(key));
});

test("two exits at one look open one turn", async t => {
  const one = await world(t, { count: 2 });
  assert.ok(one.kept);
  one.end();
  await one.look();
  const wakes = await one.wakes();
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].target.wake.reason, /process 1 ended.*process 2 ended/s);
});

test("time runs from the original turn and the last save follows the kill", async t => {
  const one = await world(t, { seconds: 60 });
  assert.ok(one.kept);
  for (let n = 0; n < 11; n++) await one.look();
  one.write();
  await one.look();
  assert.deepEqual(one.signals, ["p0"]);
  assert.equal(one.text("report.txt"), "last report");
  assert.match((await one.wakes())[0].target.wake.reason, /time limit/);
  one.gone();
});

for (const what of ["stop", "cancel", "run archive", "run remove", "run purge", "agent archive", "agent remove", "agent purge"]) {
  test(what + " ends the computer without a turn", async t => {
    const one = await world(t);
    assert.ok(one.kept);
    one.write();
    if (what.includes(" ")) {
      const [kind, action] = what.split(" ");
      if (kind === "agent" && action === "purge") await one.store.agents.archive(agent, true);
      if (kind === "agent" && action !== "archive") await one.store.runs[action](id);
      await one.store[kind + "s"][action](kind === "agent" ? agent : id, ...(action === "archive" ? [true] : []));
    } else {
      const { stopCommands } = await import("../dist/workspace/command-watch.js");
      await stopCommands(one.store, id, what);
    }
    await one.look();
    one.gone();
    assert.equal((await one.wakes()).length, 0);
    assert.equal(one.text("report.txt"), what === "stop" || what.endsWith("archive") ? "last report" : undefined);
  });
}

for (const late of [false, true]) test("shutdown cuts off the command and " + (late ? "bounds a stuck save" : "saves the file"), async t => {
  const one = await world(t);
  assert.ok(one.kept);
  one.write();
  let land;
  if (late) one.disk.held = new Promise(resolve => { land = resolve; });
  try {
    await one.look(0, Date.now() + (late ? 400 : 3000));
    one.gone();
    assert.ok(one.signals.length);
    const wakes = await one.wakes();
    assert.equal(wakes.length, 1);
    assert.match(wakes[0].target.wake.reason, /cut off/);
    if (late) assert.match(wakes[0].target.wake.reason, /may be missing/);
    else assert.equal(one.text("report.txt"), "last report");
  } finally { land?.(); }
});

test("a stalled watcher does nothing, two sweepers recover once with no reads or save", async t => {
  const one = await world(t);
  assert.ok(one.kept);
  one.write();
  one.clock.now = (await one.row()).until + 1;
  await one.look(0);
  assert.equal(one.account.calls.length, 1);
  assert.deepEqual(await one.wakes(), []);
  one.store.runs.launch = () => assert.fail("no opening the launch");
  await Promise.all([one.sweep(), one.sweep()]);
  one.gone();
  assert.deepEqual(one.reads, []);
  assert.equal(one.text("report.txt"), undefined);
  const wakes = await one.wakes();
  assert.equal(wakes.length, 1);
  const words = wakes[0].target.wake.reason;
  assert.match(words, /process 1.*cut off.*may be missing/s);
  assert.doesNotMatch(words, /report/);
});

test("a crash before the run end leaves the same computer to its next claim", async t => {
  const one = await world(t, { crash: true });
  assert.ok(await one.row());
  await one.store.release(one.first.claim);
  const next = await one.turn("runner-a");
  assert.equal(one.account.calls.length, 1);
  assert.ok(one.list[0].running);
  await next.got.release();
});

test("a message takes the same computer and never renews the first command's time", async t => {
  const one = await world(t, { seconds: 60 });
  assert.ok(one.kept);
  for (let n = 0; n < 6; n++) await one.look();
  await one.store.runs.reopen(id, { kind: "steer", body: { text: "go on" } });
  const next = await one.turn("runner-a");
  assert.equal(one.account.calls.length, 1);
  assert.ok(one.list[0].running);
  assert.ok(await one.finish(next));
  for (let n = 0; n < 6; n++) await one.look();
  assert.ok(one.signals.length);
  assert.equal((await one.wakes()).length, 1);
});

test("a worker stays open while a command runs", async t => {
  const one = await world(t);
  const run = await one.store.runs.get(id);
  assert.equal((await standing(one.store, { run }, one.clock.now)).open, true);
  one.end();
  await one.look();
  assert.equal((await one.wakes()).length, 1);
});

test("an exit reaches the same run once even when scheduled wakes are off", async t => {
  const { serve, withEnv, follow } = await import("./support.mjs");
  const { fakeClock, armed, made, until } = await import("./trigger-support.mjs");
  const { isMessageRow } = await import("../dist/timeline/index.js");
  withEnv(t, { AGENTRUN_RUN_WAKES: "0" });
  const clock = fakeClock("2026-12-01T12:00:00Z");
  const { api, store } = await serve(t, { triggerClock: clock });
  await made(api, "chat");
  const opened = await api("POST", "/agents/chat/runs", { input: { content: "Start." }, max_cost_usd: 1 });
  const run = opened.body.run_id;
  await follow(api, run, ["completed"]);
  const one = await world(t);
  one.end();
  await one.look();
  const [wake] = await one.wakes();
  const nextAt = clock.now();
  await store.triggers.create({ id: wake.id, agentId: "chat", name: wake.name, enabled: true,
    source: { kind: "schedule", at: new Date(nextAt).toISOString() }, target: { ...wake.target, run_id: run }, nextAt, catchupWindowS: 3600 });
  await armed(clock, nextAt + 75000);
  clock.to(new Date(nextAt + 75000).toISOString());
  await until(async () => (await store.commands(run, 0)).length, 8000, "a new message");
  const { rows } = await follow(api, run, ["completed"], { done: rows => rows.filter(isMessageRow).length >= 2 });
  assert.equal(rows.filter(isMessageRow).length, 2);
  assert.match(JSON.stringify(rows.filter(isMessageRow)[1]), /Background process 1 ended/);
});

test("the last save covers a held value in a late file", async t => {
  const one = await world(t);
  one.account.plant.file("/workspace/report.txt", "result " + key);
  one.end();
  await one.look();
  assert.equal(one.text("report.txt"), "result [redacted]");
});

test("stop racing an exit opens at most one turn and saves only once", async t => {
  const one = await world(t);
  const { stopCommands } = await import("../dist/workspace/command-watch.js");
  one.write();
  one.end();
  await Promise.all([one.look(), stopCommands(one.store, id, "stop")]);
  one.gone();
  assert.equal(one.text("report.txt"), "last report");
  assert.ok((await one.wakes()).length <= 1);
});

test("a crash after taking the row leaves cleanup and a single safe wake to the next pass", async t => {
  const one = await world(t);
  const release = one.account.provider.release;
  one.account.provider.release = async () => { throw new Error("interrupted"); };
  one.end();
  await one.look();
  assert.ok((await one.row()).commands.finishing);
  assert.deepEqual(await one.wakes(), []);
  one.account.provider.release = release;
  one.clock.now = (await one.row()).until + 1;
  await one.sweep();
  await one.sweep();
  one.gone();
  assert.equal((await one.wakes()).length, 1);
  assert.match((await one.wakes())[0].target.wake.reason, /cut off/);
});

test("while a save is in progress the read says so and a newer claim fences the copy", async t => {
  const one = await world(t);
  const { commandState } = await import("../dist/workspace/command-watch.js");
  const { runKey } = await import("../dist/workspace/index.js");
  one.write();
  one.end();
  const get = one.store.settings.get.bind(one.store.settings);
  let claim;
  one.store.settings.get = async name => {
    const row = await get(name);
    if (row?.commands?.finishing && !claim) {
      claim = true;
      assert.deepEqual(await commandState(one.store.settings, id), { files_writing: true });
      await one.store.runs.reopen(id, { kind: "steer", body: { text: "continue" } });
      claim = await one.store.claim(id, "runner-b", { leaseMs: 60000 });
      one.disk.files.set(runKey("acme", id) + "/report.txt", Buffer.from("newer"));
    }
    return row;
  };
  await one.look();
  assert.equal(claim.runId, id);
  assert.equal(one.text("report.txt"), "newer");
  await one.store.release(claim);
});

test("another reason keeps the computer until it too expires", async t => {
  const one = await world(t);
  const { noteReason, reasonsFor } = await import("../dist/workspace/command-watch.js");
  const until = one.clock.now + 70000;
  await noteReason(one.store.settings, id, await one.row(), "message", until);
  one.end();
  await one.look();
  assert.deepEqual(await reasonsFor(one.store.settings, id, await one.row()), { message: until });
  assert.equal(one.account.calls.length, 1);
  one.clock.now = until;
  await one.sweep();
  one.gone();
});

test("a stop drops unknown reasons with the command", async t => {
  const one = await world(t);
  const { noteReason, stopCommands } = await import("../dist/workspace/command-watch.js");
  await noteReason(one.store.settings, id, await one.row(), "later", one.clock.now + 70000);
  await stopCommands(one.store, id, "stop");
  one.gone();
});

test("a later exit cannot repeat the first one", async t => {
  const one = await world(t, { count: 2 });
  Object.assign(one.list[0], { running: false, exitCode: 0 });
  await one.look();
  assert.equal((await one.wakes()).length, 1);
  assert.equal(one.account.calls.length, 1);
  one.end();
  await one.look();
  const all = (await one.wakes()).map(w => w.target.wake.reason).join(" ");
  for (const n of [1, 2]) assert.equal(all.split("process " + n + " ended").length, 2);
  one.gone();
});

test("a command keeps its original deadline during a new claim", async t => {
  const one = await world(t, { seconds: 60 });
  for (let n = 0; n < 11; n++) await one.look();
  one.clock.now += 4900;
  await one.store.runs.reopen(id, { kind: "steer", body: { text: "go on" } });
  const next = await one.turn("runner-a");
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(one.signals, ["p0"]);
  assert.deepEqual((await next.got.carriedCommands()).expired, ["1@100"]);
  await next.got.release();
});

test("a worker's lead gets its end once, after the turn that the command opens", async t => {
  const { ensureTeamWake, teamWakeId } = await import("../dist/team-workers.js");
  const { Triggers } = await import("../dist/triggers.js");
  const { startRowId } = await import("../dist/team.js");
  const { fakeClock } = await import("./trigger-support.mjs");
  const lead = "leader", name = "report", origin = "fir_worker";
  const one = await world(t, { worker: { labels: { started_by: lead, worker: name }, origin: { key: origin } } });
  const { store } = one;
  await store.runs.create({ id: lead, agentId: agent, revisionId: agent + "-rev" }, { body: {} });
  const now = one.clock.now, clock = fakeClock(new Date(now).toISOString());
  const start = startRowId(lead, name);
  await store.triggers.create({ id: start, agentId: agent, name: "start report", enabled: true,
    source: { kind: "schedule", at: new Date(now).toISOString() }, nextAt: now, catchupWindowS: 3600,
    target: { kind: "start_run", agent_id: agent, team: { lead, name }, input: { content: "report" } } });
  await store.triggers.record(start, [{ key: origin, by: "schedule", nominalAt: now, status: "due" }]);
  await store.triggers.settle(start, origin, { status: "sent", runId: id });
  await ensureTeamWake(store, { runId: lead, agentId: agent });
  const triggers = new Triggers({ store, clock, wakes: true, say: () => {} });
  const report = at => triggers.ranNews({ run_id: id, agent_id: agent, status: "completed" }, new Date(at).toISOString());
  const sent = () => store.triggers.firings(teamWakeId(lead));
  await report(now);
  assert.equal((await sent()).length, 0);
  one.end();
  await one.look();
  const wake = (await one.wakes()).find(row => row.target.wake?.commands);
  await store.triggers.update(wake.id, { enabled: false, nextAt: null });
  await report(one.clock.now);
  await report(one.clock.now);
  assert.equal((await sent()).length, 1);
});

test("a failed first save and a live command share a row until the last save succeeds", async t => {
  const { reasonsFor, lookCommands } = await import("../dist/workspace/command-watch.js");
  const program = { id: "p", startedAt: 42, running: true, argv: ["bash", "-c", "script", "agentrun-background", "1", "report"] };
  const programs = { overrides: {
    "process.list": () => ({ processes: [program], truncated: false, next: 0 }),
    "process.read": () => ({ data: "", size: 0, exited: true }),
  } };
  const one = await unsavedRun(t, { programs, commandSeconds: 90, redact: heldRedactorOf([], []), prices: null });
  const { claim, got } = await one.turn("runner-a");
  one.account.plant.file("/workspace/report.txt", "before");
  one.disk.away = true;
  assert.equal((await got.finalSync.sync({ last: true })).ok, false);
  assert.equal(await got.finalSync.keepUnsaved(), true);
  assert.equal(await got.keepCommands([]), true);
  const { settings } = one.store;
  const row = await one.row();
  assert.deepEqual(await reasonsFor(settings, id, row), { files: one.clock.now + 600000, command: one.clock.now + 90000 });
  await one.store.runs.update(claim, { state: "ended", outcome: "completed" });
  await got.parkUnsaved();
  await one.store.release(claim);
  one.disk.away = false;
  one.account.plant.file("/workspace/report.txt", "after");
  program.running = false;
  await lookCommands(settings, id);
  assert.equal(one.text("report.txt"), "after");
  assert.deepEqual(await one.notes(), []);
  assert.deepEqual(one.account.calls.at(-1), ["delete", "c1"]);
});

test("files never read complete during the watch or after an interrupted last save", async t => {
  const { listRunFiles } = await import("../dist/run-reads-over-store.js");
  const one = await world(t);
  const read = () => listRunFiles(one.store, id, { withheld: async () => false, runWorkspace: async () => null });
  assert.equal((await read()).complete, false);
  one.write();
  one.disk.away = true;
  one.end();
  await one.look();
  const after = await read();
  assert.equal(after.complete, false);
  assert.match(after.folder_sync_failed.message, /may be missing/);
});
