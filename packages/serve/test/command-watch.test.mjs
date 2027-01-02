import assert from "node:assert/strict";
import { test } from "node:test";
import { PRICES, unsavedRun } from "./workspace-unsaved-run.mjs";
import { heldRedactorOf } from "../dist/runner/redact.js";
import { standing } from "../dist/team-workers.js";
// Named so the Postgres job runs this file too (scripts/test-pg-files.mjs).
import {} from "./store-target.mjs";

const id = "run-1", agent = "agent-1", key = "held-in-the-runner-12345";
async function world(t, { metered, shared, id = "run-1", mount, releaseCopy, seconds = 1200, count = 1, marker = "agentrun-background", result = "ended", crash, worker, extra = [] } = {}) {
  const list = Array.from({ length: count }, (_, n) => ({ id: "p" + n, argv: ["bash", "-c", "script", marker, String(n + 1), "report " + key], startedAt: 100 + n, running: true, exitCode: null }));
  const reads = [], signals = [];
  const output = Buffer.from("report " + key + " ready");
  const programs = { checkin: mount?.checkin, overrides: {
    "mount.sync": () => mount.sync(),
    "process.list": () => ({ processes: list, truncated: false, next: 0 }),
    "process.signal": ({ id }) => { signals.push(id); list.find(one => one.id === id).running = false; return {}; },
    "process.read": ({ offset }) => {
      reads.push(offset);
      return { data: output.subarray(offset).toString("base64"), size: output.length, exited: true };
    },
  } };
  const one = await unsavedRun(t, { programs, shared, mount, releaseCopy, worker, commandSeconds: seconds, redact: heldRedactorOf([], [key]), prices: metered ? PRICES : null });
  const turn = await one.turn("runner-a", id);
  const { store, clock } = one;
  async function finish({ got, claim }) {
    await got.finalSync.sync({ last: true });
    const kept = result === "ended" && await got.keepCommands?.(extra);
    if (crash) return;
    await got.settle?.();
    const waiting = (await store.commandsOf([{ runId: id, after: 0 }])).get(id) ?? [];
    await store.runs.update(claim, { state: result, ...(result === "ended" ? { outcome: "completed" } : {}) }, { take: waiting.map(row => row.id) });
    await got.release("ended");
    await store.release(claim);
    return Boolean(kept);
  }
  if (metered) clock.now += 3000;
  if (mount?.noDisk) one.disk.id = undefined;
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

for (const unread of [false, true]) test("the last save follows the kill and the deadline report " + (unread ? "names both processes when listing fails" : "preserves an independent exit"), async t => {
  const one = await world(t, { seconds: 60, count: 2 });
  assert.ok(one.kept);
  for (let n = 0; n < 11; n++) await one.look();
  one.write();
  let looks = 0, list = one.account.overrides["process.list"];
  one.account.overrides["process.list"] = () => {
    if (++looks === 1) setTimeout(() => Object.assign(one.list[1], { running: false, exitCode: 7 }), 50);
    if (unread && looks === 3) throw new Error("report list unavailable");
    return list();
  };
  await one.look(4800);
  assert.deepEqual(one.signals, ["p0", "p1"]);
  assert.equal(one.text("report.txt"), "last report");
  const words = (await one.wakes())[0].target.wake.reason;
  assert.match(words, unread ? /process 1 stopped at its time limit/ : /process 1 ended: stopped at its time limit/);
  assert.match(words, unread ? /process 2 was cut off/ : /process 2 ended: exited with code 7/);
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
    if ((row?.commands?.saving || row?.commands?.finishing) && !claim) {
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

for (const race of ["a message taking the computer", "a failed wake write"]) {
  test("the first of two exits survives " + race, async t => {
    const one = await world(t, { count: 2 });
    const { settings, triggers } = one.store;
    let turn, hit = false;
    if (race.startsWith("a message")) {
      const replace = settings.replaceIf.bind(settings);
      settings.replaceIf = async (key, was, next, ...args) => {
        const ok = await replace(key, was, next, ...args);
        if (ok && was.commands?.items.length === 2 && next.commands?.items.length === 1) {
          hit = true;
          turn = await message(one);
        }
        return ok;
      };
    } else {
      const create = triggers.create.bind(triggers);
      triggers.create = async (...args) => {
        if (!hit) { hit = true; throw new Error("wake write interrupted"); }
        return create(...args);
      };
    }
    Object.assign(one.list[0], { running: false, exitCode: 7 });
    await one.look();
    assert.ok(hit);
    assert.equal(!!turn, race.startsWith("a message"));
    if (turn) {
      assert.equal(one.account.calls.length, 1);
      assert.deepEqual((await turn.got.carriedCommands()).told, ["1@100"]);
      assert.ok(await one.finish(turn));
    }
    await one.look();
    one.end();
    await one.look();
    const words = [...(await one.wakes()).map(w => w.target.wake.reason), ...(turn?.got.missed ?? []).map(n => n.words)].join("\n");
    for (const [n, code] of [[1, 7], [2, 0]]) assert.equal(words.split("process " + n + " ended: exited with code " + code).length, 2, words);
    one.gone();
  });
}

for (const carried of [false, true]) {
  test("the first timer saves the last write " + (carried ? "with three seconds left on a carried command" : "on a five second grant"), async t => {
    const one = await world(t, { seconds: carried ? 60 : 5 });
    if (carried) {
      for (let i = 0; i < 11; i++) await one.look();
      one.clock.now += 2000;
      assert.ok(await one.finish(await message(one)));
    }
    const deadline = (await one.row()).until;
    const left = deadline - one.clock.now;
    assert.equal(left, carried ? 3000 : 5000);
    const signal = one.account.overrides["process.signal"];
    let stopped;
    one.account.overrides["process.signal"] = args => {
      stopped = one.clock.now;
      one.write();
      return signal(args);
    };
    // Let the first timer itself run, including a little dispatch delay.
    const start = Date.now(), at = one.clock.now;
    Object.defineProperty(one.clock, "now", { get: () => at + Date.now() - start + 30 });
    while (Date.now() - start < left + 1200 && !(await one.wakes()).length) await pause(25);
    assert.deepEqual(one.signals, ["p0"]);
    assert.ok(stopped >= deadline);
    assert.equal(one.text("report.txt"), "last report");
    one.gone();
    const wakes = await one.wakes();
    assert.equal(wakes.length, 1);
    assert.match(wakes[0].target.wake.reason, /process 1 .*time limit/);
  });
}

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

async function owed(t) {
  const { reasonsFor, lookCommands } = await import("../dist/workspace/command-watch.js");
  const program = { id: "p", startedAt: 42, running: true, argv: ["bash", "-c", "script", "agentrun-background", "1", "report"] };
  const programs = { overrides: {
    "process.list": () => ({ processes: [program], truncated: false, next: 0 }),
    "process.signal": () => { program.running = false; return {}; },
    "process.read": () => ({ data: "", size: 0, exited: true }),
  } };
  const one = await unsavedRun(t, { programs, key, commandSeconds: 90, redact: heldRedactorOf([], [key]), prices: PRICES });
  const { claim, got } = await one.turn("runner-a");
  one.account.plant.file("/workspace/report.txt", "before");
  one.disk.away = true;
  assert.equal((await got.finalSync.sync({ last: true })).ok, false);
  const { sayLost } = await import("./workspace-unsaved-run.mjs");
  const { viewOverStore } = await import("../dist/store-view.js");
  const view = () => viewOverStore(one.store, id, { origin: "https://run.test", serverSecrets: () => [] });
  await sayLost(one.store, claim);
  assert.equal(await got.finalSync.keepUnsaved(), true);
  assert.equal(await got.keepCommands([]), true);
  const { settings } = one.store;
  const row = await one.row();
  assert.deepEqual(await reasonsFor(settings, id, row), { files: one.clock.now + 600000, command: one.clock.now + 90000 });
  await one.store.runs.update(claim, { state: "ended", outcome: "completed" });
  await got.parkUnsaved();
  await one.store.release(claim);
  const { saveKeptNow } = await import("../dist/workspace/kept-save.js");
  assert.equal(await saveKeptNow(one.saves("runner-a"), id), "none");
  assert.match((await view()).folder_sync_failed.message, /may be missing/);
  one.disk.away = false;
  one.account.plant.file("/workspace/report.txt", "after");
  const { unsavedKeepKeyOf, unsavedSealed } = await import("../dist/workspace/computer-kept.js");
  const sealed = async () => (await unsavedSealed(settings, unsavedKeepKeyOf(agent, id))) !== undefined;
  assert.ok(await sealed());
  return { one, program, view, row, sealed, look: () => lookCommands(settings, id) };
}

test("a failed first save and a live command share a row until the last save succeeds", async t => {
  const { one, program, view, look } = await owed(t);
  program.running = false;
  await look();
  assert.equal(one.text("report.txt"), "after");
  assert.equal((await view()).folder_sync_failed, undefined);
  assert.deepEqual(await one.notes(), []);
  assert.deepEqual(one.account.calls.at(-1), ["delete", "c1"]);
});

test("a failed first save and a live command share a row past the lost watch lease", async t => {
  const { saveKeptNow } = await import("../dist/workspace/kept-save.js");
  const { one, row, sealed, look } = await owed(t);
  one.clock.now = row.until + 1;
  await look();
  const swept = await one.sweep();
  const held = await sealed();
  const result = await saveKeptNow(one.saves("runner-b"), id);
  assert.deepEqual([held, result, one.text("report.txt")], [true, "saved", "after"]);
  assert.deepEqual(swept.ended, []);
  assert.deepEqual(swept.failed, []);
  const wakes = await one.store.triggers.list(agent);
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].target.wake.reason, /process 1.*cut off/);
  assert.deepEqual(await one.notes(), []);
  assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
});

async function cancelAtOnce(t, one) {
  const { storeOn } = await import("./store-helpers.mjs");
  const { cancel } = await import("../dist/runs-over-store.js");
  const { stopCommands } = await import("../dist/workspace/command-watch.js?server");
  const { store } = await storeOn(t, { file: one.file, clock: one.clock, role: "runner" });
  await cancel(store, { id, terminal: true, commandSeconds: 90 }, { atOnce: "asked" });
  await stopCommands(store, id, "cancel");
}

for (const lost of [true, false]) {
  test("an immediate cancel with files owed and a " + (lost ? "lost" : "remote") + " watcher ends within the lease", async t => {
    const { one, row, sealed, look, program } = await owed(t);
    if (lost) {
      one.account.overrides["process.list"] = () => { throw new Error("runner lost"); };
      await look();
    }
    await cancelAtOnce(t, one);
    if (lost) one.clock.now = row.until;
    else await look();
    const swept = await one.sweep();
    assert.deepEqual(swept.failed, []);
    assert.ok(one.clock.now <= row.until);
    if (!lost) assert.equal(program.running, false);
    assert.equal(one.text("report.txt"), undefined);
    assert.deepEqual(await one.store.triggers.list(agent), []);
    assert.equal(await sealed(), false);
    assert.deepEqual(await one.notes(), []);
    assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
  });
}

for (const source of ["command", "run"]) test("a cancel from the " + source + " ends the keep, also where the provider answers later", async t => {
  const { sweepKept } = await import("../dist/workspace/computer-kept.js");
  const { one, row, sealed, look } = await owed(t);
  one.account.overrides["process.list"] = () => { throw new Error("runner lost"); };
  await look();
  const { store, clock } = one;
  if (source === "command") await cancelAtOnce(t, one);
  else {
    await store.runs.reopen(id, { kind: "steer", body: { text: "continue" } });
    const claim = await store.claim(id, "runner-b", { leaseMs: 60000 });
    await store.runs.update(claim, { state: "stopped", outcome: "cancelled" });
    await store.release(claim);
    assert.equal((await store.runs.get(id)).outcome, "cancelled");
  }
  const sweep = () => sweepKept({ store, settings: store.settings, runs: store.runs, now: clock.now, providerOf: async () => undefined });
  assert.ok(clock.now < row.until);
  await sweep();
  const retained = await sealed();
  clock.now = row.until;
  const result = await sweep();
  assert.equal(result.failed.length, 1);
  assert.deepEqual(result.ended, []);
  assert.equal((await one.row()).id, row.id);
  assert.deepEqual([retained, await sealed()], [false, false]);
  await one.sweep();
  assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
});

test("files never read complete during the watch or after an interrupted last save", async t => {
  const { listRunFiles } = await import("../dist/run-reads-over-store.js");
  const one = await world(t);
  const { withheldOverStore } = await import("../dist/store-view.js");
  const reads = [];
  const view = { origin: "", serverSecrets: () => [], sealKey: undefined };
  const store = { runs: one.store.runs, settings: { get: (key) => { reads.push(key); return one.store.settings.get(key); } } };
  const read = (seconds = true) => listRunFiles(store, id, { withheld: (_store, run, seen) => withheldOverStore(one.store, run, view, seconds ? seen : undefined), runWorkspace: async () => null });
  assert.equal((await read()).complete, false);
  reads.length = 0;
  assert.equal((await read(false)).complete, true);
  assert.deepEqual(reads, ["folder_unsaved:" + id, "folder_unsaved:" + id]);
  one.write();
  one.disk.away = true;
  one.end();
  await one.look();
  const after = await read();
  assert.equal(after.complete, false);
  assert.match(after.folder_sync_failed.message, /may be missing/);
});
async function teamWorker(t, name, shared, count) {
  const { startRowId } = await import("../dist/team.js");
  const { ensureTeamWake } = await import("../dist/team-workers.js");
  const lead = "leader", run = shared ? "run-2" : id, origin = "fir_" + name;
  const one = await world(t, { id: run, shared, count, worker: { labels: { started_by: lead, worker: name }, origin: { key: origin } } });
  const { store, clock: { now } } = one;
  if (!shared) {
    await store.runs.create({ id: lead, agentId: agent, revisionId: agent + "-rev" }, { body: {} });
    await ensureTeamWake(store, { runId: lead, agentId: agent });
  }
  const start = startRowId(lead, name);
  await store.triggers.create({ id: start, agentId: agent, name: "start " + name, enabled: true,
    source: { kind: "schedule", at: new Date(now).toISOString() }, nextAt: now, catchupWindowS: 3600,
    target: { kind: "start_run", agent_id: agent, team: { lead, name }, input: { content: name } } });
  await store.triggers.record(start, [{ key: origin, by: "schedule", nominalAt: now, status: "due" }]);
  await store.triggers.settle(start, origin, { status: "sent", runId: run });
  return one;
}

for (const by of ["person", "tool"]) for (const count of [1, 0]) {
  test(by + (count ? " stops a worker's command before resting wakes" : " stops a resting worker without news"), async t => {
    const { endTeam } = await import("../dist/team-stop.js");
    const { teamCall } = await import("../dist/runner/team-rows.js");
    const { teamWakeId } = await import("../dist/team-workers.js");
    const { startRowId, TEAM_STOPPED } = await import("../dist/team.js");
    const one = await teamWorker(t, "report", undefined, count);
    const { store, sealKey, clock } = one;
    const other = by === "tool" && count ? await teamWorker(t, "stock", one, 1) : undefined;
    if (count) one.write();
    else {
      const { wakeTarget } = await import("../dist/run-wakes.js");
      await store.triggers.create({ id: "trg_nap", agentId: agent, name: "later", enabled: true,
        source: { kind: "schedule", at: new Date(clock.now + 60000).toISOString() }, nextAt: clock.now + 60000, catchupWindowS: 3600,
        target: wakeTarget(id, { by: "run", reason: "later" }) });
    }
    if (by === "person") await endTeam(store, "leader", clock.now, sealKey);
    else {
      const answer = await teamCall({ store, sealKey, env: {} }, { runId: "leader", agentId: agent, money: { rate: 1 } }, { action: "stop", name: "report" }, "call", clock.now);
      assert.equal(JSON.parse(answer.output[0].text).stopped, "report");
    }
    assert.equal((await store.triggers.get(startRowId("leader", "report"))).disabled.reason, TEAM_STOPPED);
    assert.deepEqual(one.signals, count ? ["p0"] : []);
    one.gone();
    if (count) assert.equal(one.text("report.txt"), "last report");
    else assert.equal((await store.triggers.get("trg_nap")).enabled, false);
    one.end();
    await one.look();
    assert.equal((await one.wakes()).some(row => row.target.wake?.commands), false);
    assert.equal((await store.runs.get(id)).state, "ended");
    assert.deepEqual(await store.triggers.firings(teamWakeId("leader")), []);
    if (other) {
      await other.look();
      assert.equal(other.list[0].running, true);
      assert.deepEqual(other.account.calls, [["create", "c1"]]);
      other.end();
      await other.look();
      other.gone();
      assert.deepEqual((await one.wakes()).filter(row => row.target.wake?.commands).map(row => row.target.run_id), ["run-2"]);
    }
  });
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function message(one) {
  await one.store.runs.reopen(id, { kind: "steer", body: { text: "go on" } });
  return one.turn("runner-b");
}

test("a moving twenty second copy lands before deletion and wakes once", async t => {
  const one = await world(t);
  one.write();
  one.end();
  const put = one.disk.putObject.bind(one.disk);
  for (let n = 1; n < 40; n++) one.account.plant.file("/workspace/part-" + n, "file " + n);
  let queue = Promise.resolve(), written = 0;
  one.disk.putObject = (...args) => queue = queue.then(async () => {
    await pause(500);
    one.clock.now += 500;
    written++;
    return put(...args);
  });
  await one.look();
  assert.ok(written >= 40);
  assert.equal(one.text("report.txt"), "last report");
  one.gone();
  const wakes = await one.wakes();
  assert.equal(wakes.length, 1);
  assert.doesNotMatch(wakes[0].target.wake.reason, /missing/);
});

test("a stalled command copy gives up at the release copy bound", async t => {
  const one = await world(t, { releaseCopy: { stillMs: 180, maxMs: 1000 } });
  one.write();
  one.end();
  const gate = Promise.withResolvers();
  one.disk.held = gate.promise;
  const began = Date.now();
  try {
    await one.look();
    one.gone();
    assert.ok(Date.now() - began < 3000);
    assert.match((await one.wakes())[0].target.wake.reason, /may be missing/);
  } finally { gate.resolve(); }
});

test("a message during a slow copy takes the same computer with the exit still untold", async t => {
  const { armBackground, lookBackground } = await import("@parcha/agentrun-kernel/kernel");
  const { processesOf } = await import("../dist/workspace/hands.js");
  const one = await world(t);
  one.write();
  one.end();
  const gate = Promise.withResolvers(), began = Promise.withResolvers();
  const original = one.disk.putObject.bind(one.disk);
  one.disk.putObject = async (...args) => {
    one.disk.putObject = original;
    began.resolve();
    await gate.promise;
    return original(...args);
  };
  const copy = one.look();
  try {
    await began.promise;
    const row = await one.row();
    assert.equal(row.commands.finishing, undefined);
    await pause(10000);
    const next = await message(one);
    one.account.plant.file("/workspace/more.txt", "new turn");
    gate.resolve();
    await copy;
    assert.deepEqual(one.account.calls, [["create", "c1"]]);
    const hands = { processes: processesOf({ list: p => one.account.client.call("process.list", p), read: p => one.account.client.call("process.read", p) }) };
    const told = new Set((await next.got.carriedCommands()).told);
    armBackground(hands);
    const ends = await lookBackground(hands, told);
    assert.equal(ends.length, 1);
    assert.equal(ends[0].id, "1");
    told.add(ends[0].key);
    assert.equal((await lookBackground(hands, told))?.length ?? 0, 0);
    await one.finish(next);
    assert.equal(one.text("report.txt"), "last report");
    assert.equal(one.text("more.txt"), "new turn");
    assert.deepEqual(await one.wakes(), []);
    one.gone();
  } finally { gate.resolve(); await copy; }
});

async function messageDuringDeletion(t) {
  const one = await world(t);
  one.write();
  one.end();
  const release = one.account.provider.release;
  const gate = Promise.withResolvers(), began = Promise.withResolvers();
  one.account.provider.release = async (...args) => {
    began.resolve();
    await gate.promise;
    return release(...args);
  };
  const copy = one.look();
  try {
    await began.promise;
    assert.ok((await one.row()).commands.finishing);
    assert.equal(one.text("report.txt"), "last report");
    const turn = message(one);
    await pause(100);
    assert.deepEqual(one.account.calls, [["create", "c1"]]);
    gate.resolve();
    const next = await turn;
    await copy;
    assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"], ["create", "c2"]]);
    assert.equal(one.text("report.txt"), "last report");
    assert.deepEqual(await one.wakes(), []);
    return { one, next };
  } finally { gate.resolve(); }
}

test("a message during deletion waits and starts on the saved folder", async t => {
  const { next } = await messageDuringDeletion(t);
  await next.got.release();
});

test("a person's message during computer deletion gets the command result once in its own turn", async t => {
  const { dueComputerNotes, piComputerNote } = await import("../dist/runner/loop/computer-notes.js");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { one, next } = await messageDuringDeletion(t);
  const [steer] = (await one.store.commandsOf([{ runId: id, after: 0 }])).get(id);
  assert.equal(steer.kind, "steer");
  assert.equal(steer.body.text, "go on");
  const notes = dueComputerNotes(next.got, await one.entries());
  assert.equal(notes.length, 1);
  const entry = piComputerNote(notes[0], one.clock.now);
  const text = entry.model[0].content[0].text;
  assert.match(text, /Background process 1 ended: exited with code 0/);
  assert.match(text, /report .* ready/);
  assert.ok(!text.includes(key));
  const journal = one.store.journal(next.claim);
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } },
    { type: "entry", value: { id: await journal.mintId(), conversationId: 1, ...entry } },
  ], BACKGROUND_CONTEXT);
  await one.finish(next);
  await one.look();
  await one.sweep();
  assert.deepEqual(dueComputerNotes(next.got, await one.entries()), []);
  assert.equal((await one.store.runs.get(id)).state, "ended");
  assert.deepEqual(await one.wakes(), []);
});

test("a runner lost during the copy leaves one interruption and no saved claim", async t => {
  const one = await world(t);
  one.end();
  one.write();
  const held = Promise.withResolvers(), began = Promise.withResolvers();
  one.disk.putObject = async () => { began.resolve(); await held.promise; throw new Error("lost"); };
  const copy = one.look();
  try {
    await began.promise;
    const row = await one.row();
    assert.equal(row.commands.finishing, undefined);
    one.clock.now = row.until + 1;
    await one.sweep();
    held.resolve();
    await copy;
    one.gone();
    assert.equal(one.text("report.txt"), undefined);
    const wakes = await one.wakes();
    assert.equal(wakes.length, 1);
    assert.match(wakes[0].target.wake.reason, /cut off.*may be missing/s);
  } finally { held.resolve(); await copy; }
});
async function mounted(t, { fail = false, checkin, noDisk } = {}) {
  const { saveArchilSettings } = await import("../dist/archil-settings.js");
  const { archilControlFetch } = await import("./archil-control-fake.mjs");
  const steps = [];
  const region = "aws-us-east-1";
  const control = archilControlFetch({ existing: [{ type: "token", nickname: "agentrun:run-1:1", identifier: "fake-user" }],
    answer: ({ method }) => { steps.push(method); } });
  const mount = {
    noDisk,
    workspace: { region, mountToken: async () => { steps.push("mount"); return "fake-mount"; } },
    cleanup: () => ({ env: { ARCHIL_API_KEY: "fake-test-key" }, mountControl: { baseUrl: control.baseUrl, fetch: control.fetch } }),
    sync: () => { steps.push("sync"); return { exitCode: fail && steps.includes("write") ? 1 : 0 }; },
    checkin: async () => { steps.push("checkin"); await checkin?.(); },
    revoke: async () => { steps.push("revoke"); },
  };
  const one = await world(t, { mount });
  if (noDisk) return one;
  await saveArchilSettings(one.store, { region, s3Url: "https://s3.example.com" });
  assert.equal((await one.row()).folder, "archil");
  const release = one.account.provider.release;
  one.account.provider.release = async (...args) => {
    const done = await release(...args);
    steps.push("delete");
    return done;
  };
  assert.ok(steps.includes("sync"));
  steps.length = 0;
  one.write();
  steps.push("write");
  return { ...one, steps, cleanup: mount.cleanup };
}

test("a lost follow-up releases its mounted command after the claim expires", async t => {
  const { takeKept, sweepKept } = await import("../dist/workspace/computer-kept.js");
  const { keptMountRevoke } = await import("../dist/workspace/computer-janitor.js");
  const one = await mounted(t);
  const { store, clock, steps } = one;
  const revokeMount = keptMountRevoke({ ...one.cleanup(), settings: store.settings, sealedKeys: store.sealedKeys, sealKey: one.sealKey }, async () => clock.now);
  const sweep = () => sweepKept({ store, settings: store.settings, runs: store.runs, now: clock.now, providerOf: async () => one.account.provider, revokeMount });
  await store.runs.reopen(id, { kind: "steer", body: { text: "continue" } });
  const claim = await store.claim(id, "runner-b", { leaseMs: 60000 });
  const taking = await takeKept(store.settings, id, await one.row(), claim.epoch, claim);
  clock.now = taking.until + 1;
  await one.look(0);
  await sweep();
  assert.deepEqual(steps, ["write"]);
  clock.now = (await store.runs.get(id)).claimedUntil + 1;
  await Promise.all([sweep(), sweep()]);
  await sweep();
  one.gone();
  assert.equal(await one.row(), undefined);
  assert.deepEqual(one.signals, ["p0"]);
  assert.deepEqual(steps.slice(0, 3), ["write", "sync", "checkin"]);
  assert.ok(steps.indexOf("DELETE") > steps.indexOf("checkin"));
  assert.ok(steps.lastIndexOf("GET") > steps.indexOf("DELETE"));
  assert.equal(steps.at(-1), "delete");
  const next = await one.turn("runner-c");
  assert.deepEqual(await one.wakes(), []);
  assert.equal(next.got.missed.length, 1);
  assert.match(next.got.missed[0].words, /process 1 was cut off/);
  assert.doesNotMatch(next.got.missed[0].words, /missing/);
  const { dueComputerNotes, piComputerNote } = await import("../dist/runner/loop/computer-notes.js");
  const notes = dueComputerNotes({ missed: next.got.missed }, []);
  assert.equal(notes.length, 1);
  assert.deepEqual(dueComputerNotes(next.got, [piComputerNote(notes[0], clock.now)]).filter(n => n.commands), []);
  await next.got.release();
});

for (const fail of [false, true]) test("a mounted command syncs late bytes before deletion " + (fail ? "and reports a failed sync" : "and saves them"), async t => {
  const one = await mounted(t, { fail });
  one.end();
  await one.look();
  one.gone();
  assert.deepEqual(one.steps.slice(0, 3), ["write", "sync", "checkin"]);
  assert.ok(one.steps.indexOf("DELETE") > one.steps.indexOf("checkin"), one.steps.join());
  assert.ok(one.steps.lastIndexOf("GET") > one.steps.indexOf("DELETE"), one.steps.join());
  assert.equal(one.steps.at(-1), "delete");
  const [wake] = await one.wakes();
  assert.equal(wake.target.wake.reason.includes("may be missing"), fail);
});

test("a mounted command reuses its writer and a new mount waits for checkin, revocation and delete", async t => {
  const gate = Promise.withResolvers(), began = Promise.withResolvers();
  const one = await mounted(t, { checkin: () => { began.resolve(); return gate.promise; } });
  const next = await message(one);
  assert.deepEqual(one.account.calls, [["create", "c1"]]);
  assert.equal(one.list[0].running, true);
  assert.ok(await one.finish(next));
  one.end();
  const copy = one.look();
  try {
    await began.promise;
    const turn = message(one);
    await pause(100);
    assert.deepEqual(one.account.calls, [["create", "c1"]]);
    gate.resolve();
    const last = await turn;
    await copy;
    assert.ok(one.steps.indexOf("DELETE") > one.steps.indexOf("checkin"), one.steps.join());
    assert.ok(one.steps.lastIndexOf("GET") > one.steps.indexOf("DELETE"), one.steps.join());
    assert.ok(one.steps.indexOf("delete") > one.steps.lastIndexOf("GET"), one.steps.join());
    assert.ok(one.steps.indexOf("mount") > one.steps.indexOf("delete"), one.steps.join());
    await last.got.release();
  } finally { gate.resolve(); }
});
for (const failed of [false, true]) test("a message unable to reconnect waits for " + (failed ? "the copy warning" : "the saved folder"), async t => {
  const one = await world(t, { releaseCopy: { stillMs: 1500, maxMs: 3000 } });
  one.write();
  one.end();
  const gate = Promise.withResolvers(), began = Promise.withResolvers();
  const put = one.disk.putObject.bind(one.disk);
  one.disk.putObject = async (...args) => {
    began.resolve();
    await gate.promise;
    return put(...args);
  };
  const copy = one.look();
  try {
    await began.promise;
    const connect = one.account.provider.connect;
    one.account.provider.connect = ref => ref.id === "c1" ? { ok: false, error: { code: "gone", message: "not reachable" } } : connect(ref);
    const turn = message(one);
    await pause(200);
    assert.deepEqual(one.account.calls, [["create", "c1"]]);
    if (!failed) gate.resolve();
    const next = await turn;
    await copy;
    assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"], ["create", "c2"]]);
    assert.equal(one.text("report.txt"), failed ? undefined : "last report");
    assert.equal(next.got.missed.length, 1);
    assert.equal(next.got.missed[0].words.includes("Files written since the last save may be missing."), failed);
    assert.deepEqual(await one.wakes(), []);
    gate.resolve();
    await next.got.release();
  } finally { gate.resolve(); }
});

test("a message during a mounted save takes the only writer", async t => {
  const one = await mounted(t);
  const began = Promise.withResolvers(), gate = Promise.withResolvers();
  const sync = one.account.overrides["mount.sync"];
  one.account.overrides["mount.sync"] = async () => {
    began.resolve();
    await gate.promise;
    return sync();
  };
  one.end();
  const copy = one.look();
  try {
    await began.promise;
    const next = await message(one);
    gate.resolve();
    await copy;
    assert.deepEqual(one.account.calls, [["create", "c1"]]);
    assert.deepEqual(one.revoked, []);
    assert.deepEqual(await one.wakes(), []);
    assert.equal(one.steps.includes("mount"), false);
    await next.got.release();
  } finally { gate.resolve(); }
});

test("a successful disk sync with a failed metadata write still warns of missing files", async t => {
  const one = await mounted(t);
  one.account.plant.link("/workspace/latest", "report.txt");
  one.disk.away = true;
  one.end();
  await one.look();
  one.gone();
  assert.equal(one.steps[1], "sync");
  assert.match((await one.wakes())[0].target.wake.reason, /may be missing/);
});
test("a mounted command that cannot be attached ends and loses its credential before a new mount", async t => {
  const one = await mounted(t);
  const attach = one.account.provider.attach;
  one.account.provider.attach = ref => ref.id === "c1" ? { ok: false, error: { code: "refused", message: "not reachable" } } : attach(ref);
  const next = await message(one);
  assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"], ["create", "c2"]]);
  assert.ok(one.steps.indexOf("DELETE") > one.steps.indexOf("checkin"), one.steps.join());
  assert.ok(one.steps.lastIndexOf("GET") > one.steps.indexOf("DELETE"), one.steps.join());
  assert.ok(one.steps.indexOf("delete") > one.steps.lastIndexOf("GET"), one.steps.join());
  assert.ok(one.steps.indexOf("mount") > one.steps.indexOf("delete"), one.steps.join());
  await next.got.release();
});

for (const end of ["exit", "message", "shutdown", "lost runner"]) {
  test("one interval records watch time through " + end, async t => {
    const one = await world(t, { metered: true });
    const start = one.clock.now - 3000;
    const intervals = () => one.store.computerIntervals.forRun(id);
    assert.ok(one.kept);
    await one.look();
    const [active] = await intervals();
    assert.equal(active.endedAt, null);
    assert.equal(active.bookedMs, 3000);
    if (end === "message") {
      await one.store.runs.reopen(id, { kind: "steer", body: { text: "continue" } });
      const next = await one.turn("runner-a");
      one.clock.now += 2000;
      assert.ok(await one.finish(next));
    }
    if (end === "lost runner") {
      one.clock.now = (await one.row()).until + 1;
      await one.sweep();
    } else if (end === "shutdown") await one.look(5000, Date.now() + 3000);
    else {
      one.end();
      await one.look();
    }
    one.gone();
    const rows = await intervals();
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.equal(row.providerId, "c1");
    assert.equal(row.startedAt, start);
    assert.equal(row.kept, true);
    assert.equal(row.endedAt, one.clock.now);
    const watchMs = row.endedAt - row.startedAt - row.bookedMs;
    assert.equal(watchMs, end === "lost runner" ? one.clock.now - start - 3000 : 10000);
  });
}

test("the two turns book only their own time on either side of the watch", async t => {
  const one = await world(t, { metered: true });
  const firstEnd = one.clock.now;
  await one.look();
  await one.look();
  await one.store.runs.reopen(id, { kind: "steer", body: { text: "continue" } });
  const next = await one.turn("runner-a");
  one.end();
  one.clock.now += 4000;
  await one.finish(next);
  one.gone();
  assert.deepEqual(one.booked(), [[firstEnd - 3000, firstEnd], [firstEnd + 10000, firstEnd + 14000]]);
  assert.equal(one.booked().reduce((sum, [from, to]) => sum + to - from, 0), 7000);
  assert.deepEqual(await one.store.computerIntervals.owedForRun(id), []);
});

test("a mounted command without a disk id ends with its turn", async t => {
  const one = await mounted(t, { noDisk: true });
  assert.equal(one.kept, false);
  assert.equal(await one.row(), undefined);
  one.gone();
  assert.equal((await one.account.provider.connect({ id: "c1" })).error.code, "gone");
  assert.deepEqual(await one.wakes(), []);
});

test("a mounted command records its disk on the original and resumed keep", async t => {
  const one = await mounted(t);
  assert.ok(one.disk.id);
  assert.equal((await one.row()).disk, one.disk.id);
  const next = await message(one);
  assert.ok(await one.finish(next));
  assert.equal((await one.row()).disk, one.disk.id);
  one.end();
  await one.look();
  one.gone();
  assert.ok(one.steps.lastIndexOf("GET") > one.steps.indexOf("DELETE"));
});

test("a provider change during a live command warns the next turn about the uncopied folder", async t => {
  const one = await world(t);
  one.write();
  const kept = await one.row();
  assert.equal(kept.folder, "sync");
  assert.equal(kept.commands.saving, undefined);
  await one.store.runs.reopen(id, { kind: "steer", body: { text: "continue" } });
  const next = await one.turn("runner-b", id, agent, "morph");
  try {
    assert.equal(one.text("report.txt"), undefined);
    assert.match(next.got.missed?.[0]?.words ?? "", /process 1 was cut off.*Files written since the last save may be missing/s);
    assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"], ["create", "c2"]]);
    await one.look();
    assert.deepEqual(await one.wakes(), []);
  } finally { await next.got.release(); }
});

for (const writer of ["a waiting claim", "another server's stop"]) for (const point of ["pulse", "take"]) {
  test(writer + " between read and write of the save " + point, { timeout: 20000 }, async t => {
    const { storeOn } = await import("./store-helpers.mjs");
    const { stopCommands } = await import("../dist/workspace/command-watch.js?server");
    const one = await world(t);
    const waiting = writer === "a waiting claim";
    const other = !waiting && await storeOn(t, { file: one.file, clock: one.clock, role: "runner" });
    one.write();
    one.end();
    const gate = Promise.withResolvers();
    if (point === "pulse") one.disk.held = gate.promise;
    const { settings } = one.store;
    const replace = settings.replaceIf.bind(settings);
    const marked = Promise.withResolvers();
    let turn, waitingEpoch, collided = false, retried = false;
    settings.replaceIf = async (key, was, next, ...args) => {
      const save = was.commands?.saving && next.commands?.saving;
      const match = save && (point === "pulse" ? !next.commands.finishing : !!next.commands.finishing);
      if (next.commands?.waiting && !was.commands?.waiting) {
        const ok = await replace(key, was, next, ...args);
        if (ok) {
          waitingEpoch = next.commands.waiting;
          marked.resolve();
        }
        return ok;
      }
      if (match && !collided && !next.commands.stop) {
        collided = true;
        if (waiting) {
          const connect = one.account.provider.connect;
          one.account.provider.connect = ref => ref.id === "c1" ? { ok: false, error: { code: "gone", message: "unreachable" } } : connect(ref);
          turn = message(one);
          await Promise.race([marked.promise, turn]);
        } else await stopCommands(other.store, id, "stop");
        const ok = await replace(key, was, next, ...args);
        gate.resolve();
        assert.equal(ok, false);
        return ok;
      }
      const ok = await replace(key, was, next, ...args);
      if (match && ok && (waiting ? waitingEpoch !== undefined && next.commands.waiting === waitingEpoch : next.commands.stop === "stop")) retried = true;
      return ok;
    };
    try {
      await one.look();
      assert.ok(collided);
      assert.ok(retried, "the watcher kept the concurrent mark");
      assert.equal(one.text("report.txt"), "last report");
      if (turn) {
        const next = await turn;
        assert.equal(waitingEpoch, next.claim.epoch);
        assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"], ["create", "c2"]]);
        assert.equal(next.got.missed.length, 1);
        assert.doesNotMatch(next.got.missed[0].words, /missing/);
        await next.got.release();
      } else one.gone();
      assert.deepEqual(await one.wakes(), []);
    } finally {
      gate.resolve();
      settings.replaceIf = replace;
      if (turn && !retried) {
        one.clock.now += 60000;
        await one.sweep();
        await turn.catch(() => {});
      }
    }
  });
}

for (const point of ["renew", "saving", "more"]) {
  test("a concurrent stop at " + point + " ends the remaining command without a wake", async t => {
    const { storeOn } = await import("./store-helpers.mjs");
    const { stopCommands } = await import("../dist/workspace/command-watch.js?server");
    const one = await world(t, { count: 2 });
    one.write();
    one.list[0].running = false;
    const other = await storeOn(t, { file: one.file, clock: one.clock, role: "runner" });
    const { settings } = one.store;
    const replace = settings.replaceIf.bind(settings);
    let collided = false;
    settings.replaceIf = async (key, was, next, ...args) => {
      if (!collided && next.commands && (point === "renew" || (point === "saving" ? next.commands.saving : next.commands.items.length === 1))) {
        collided = true;
        await stopCommands(other.store, id, "stop");
      }
      return replace(key, was, next, ...args);
    };
    await one.look();
    assert.ok(collided);
    assert.deepEqual(one.signals, ["p1"]);
    one.gone();
    assert.equal(one.text("report.txt"), "last report");
    assert.deepEqual(await one.wakes(), []);
  });
}

for (const action of ["stop", "waiting claim", "waiting claim without time", "cancel"]) {
  test(action + " during a copy with a second command writing", { timeout: 10000 }, async t => {
    const { stopCommands } = await import("../dist/workspace/command-watch.js?server");
    const late = action.endsWith("without time");
    const one = await world(t, { count: 2, releaseCopy: { maxMs: late ? 700 : 5000 } });
    one.write();
    Object.assign(one.list[0], { running: false, exitCode: 0 });
    const put = one.disk.putObject.bind(one.disk);
    const copied = Promise.withResolvers(), go = Promise.withResolvers();
    one.disk.putObject = async (...args) => {
      const result = await put(...args);
      if (one.text("report.txt") === "last report") {
        copied.resolve();
        await go.promise;
      }
      return result;
    };
    const copy = one.look();
    let turn;
    try {
      await copied.promise;
      one.account.plant.file("/workspace/report.txt", "later bytes from process two");
      if (action.startsWith("waiting")) {
        const connect = one.account.provider.connect;
        one.account.provider.connect = ref => ref.id === "c1" ? { ok: false, error: { code: "gone", message: "unreachable" } } : connect(ref);
        turn = message(one);
        for (let i = 0; i < 100 && !(await one.row())?.commands?.waiting; i++) await pause(5);
        assert.ok((await one.row()).commands.waiting);
      } else await stopCommands(one.store, id, action);
      if (!late) go.resolve();
      await copy;
      assert.deepEqual(one.signals, ["p1"]);
      if (turn) {
        const next = await turn;
        await next.got.release();
        const words = next.got.missed[0].words;
        assert.match(words, /process 2 was cut off/);
        assert.equal(words.includes("may be missing"), late);
      } else one.gone();
      assert.equal(one.text("report.txt"), late || action === "cancel" ? "last report" : "later bytes from process two");
      assert.deepEqual(await one.wakes(), []);
    } finally { go.resolve(); }
  });
}

for (const second of [false, true]) for (const stalled of [false, true]) {
  test("close during the " + (second ? "second" : "first") + " kill " + (stalled ? "bounds the copy" : "allows a short copy"), async t => {
    const { closeCommands } = await import("../dist/workspace/command-watch.js");
    const one = await world(t, { count: second ? 2 : 1, seconds: 60, releaseCopy: { stillMs: 2200 } });
    if (second) {
      one.list[0].running = false;
      const { stopCommands } = await import("../dist/workspace/command-watch.js?server");
      const put = one.disk.putObject.bind(one.disk);
      one.disk.putObject = async (...args) => {
        one.disk.putObject = put;
        await stopCommands(one.store, id, "stop");
        return put(...args);
      };
      one.write();
    } else for (let i = 0; i < 11; i++) await one.look();
    const signal = one.account.overrides["process.signal"], gate = Promise.withResolvers();
    let closed, began;
    one.account.overrides["process.signal"] = args => {
      began = Date.now();
      closed = closeCommands(one.store.settings, began + 650);
      one.account.plant.file("/workspace/closing.txt", "last bytes");
      if (stalled) one.disk.held = gate.promise;
      return signal(args);
    };
    try {
      await one.look();
      await closed;
      assert.deepEqual(one.signals, [second ? "p1" : "p0"]);
      assert.ok(Date.now() - began < 1500);
      one.gone();
      assert.equal(one.text("closing.txt"), stalled ? undefined : "last bytes");
      if (second) assert.equal(!!await one.store.settings.get("command_copy_missing:" + id), stalled);
      else assert.equal((await one.wakes())[0].target.wake.reason.includes("may be missing"), stalled);
    } finally { gate.resolve(); }
  });
}

test("a host stop leaves the run's wake and tells the resumed turn once about the stopped command", async t => {
  const { runCommandRoutes } = await import("../dist/routes/run-commands.js");
  const { wakeTarget } = await import("../dist/run-wakes.js");
  const { dueComputerNotes, piComputerNote } = await import("../dist/runner/loop/computer-notes.js");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const one = await world(t);
  const { store, clock } = one;
  const at = clock.now + 60000;
  await store.triggers.create({ id: "trg_later", agentId: agent, name: "later", enabled: true,
    source: { kind: "schedule", at: new Date(at).toISOString() }, nextAt: at, catchupWindowS: 3600,
    target: wakeTarget(id, { by: "run", reason: "later" }) });
  const routes = runCommandRoutes({
    store, env: { AGENTRUN_RUN_WAKES: "1" }, hostStop: true, byHost: () => true,
    needRun: async () => ({ id, agentId: agent, terminal: true, terminalKind: "completed", commandSeconds: 1200 }),
    runStatusState: async () => ({ status: "completed", state: "idle" }),
    triggers: { restWakes: () => assert.fail("the host leaves the run's wake") },
    idempotent: (_req, _path, _body, work) => work(),
    send: (_res, status) => assert.equal(status, 200),
  });
  await routes.stop({}, {}, new URL("https://run.test/stop?by_host=true&last_message_id=older"), id);
  assert.deepEqual(one.signals, []);
  await routes.stop({}, {}, new URL("https://run.test/stop?by_host=true"), id);
  assert.deepEqual(one.signals, ["p0"]);
  one.gone();
  assert.deepEqual((await one.wakes()).map(w => [w.id, w.enabled, w.nextAt]), [["trg_later", true, at]]);
  const next = await message(one);
  const notes = dueComputerNotes(next.got, await one.entries());
  assert.equal(notes.length, 1);
  const entry = piComputerNote(notes[0], clock.now);
  assert.match(entry.model[0].content[0].text, /Background process 1 was stopped/);
  const journal = store.journal(next.claim);
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } },
    { type: "entry", value: { id: await journal.mintId(), conversationId: 1, ...entry } },
  ], BACKGROUND_CONTEXT);
  assert.deepEqual(dueComputerNotes(next.got, await one.entries()), []);
  await next.got.release();
});

for (const via of ["local", "remote"]) for (const [first, second] of [["stop", "host"], ["host", "stop"]]) {
  test(first + " followed by " + via + " " + second + " during the last copy leaves no host notice", async t => {
    const { stopCommands } = await import("../dist/workspace/command-watch.js");
    const remote = await import("../dist/workspace/command-watch.js?server");
    const one = await world(t);
    one.write();
    const put = one.disk.putObject.bind(one.disk);
    let during, later;
    one.disk.putObject = async (...args) => {
      one.disk.putObject = put;
      if (via === "local") {
        // The local stop waits for this copy. Let its read finish and its continuation record the stop first.
        const get = t.mock.method(one.store.settings, "get");
        later = stopCommands(one.store, id, second);
        get.mock.restore();
        await get.mock.calls[0].result;
        await new Promise(setImmediate);
      } else await remote.stopCommands(one.store, id, second);
      during = (await one.row()).commands.stop;
      return put(...args);
    };
    await stopCommands(one.store, id, first);
    await later;
    one.gone();
    assert.equal(one.text("report.txt"), "last report");
    const next = await message(one);
    await next.got.release();
    assert.deepEqual(next.got.missed ?? [], []);
    assert.equal(during, via === "local" ? first : "stop");
  });
}

test("a host stop reports an earlier exit and only names the process it stopped", async t => {
  const { stopCommands } = await import("../dist/workspace/command-watch.js");
  const one = await world(t, { count: 2 });
  Object.assign(one.list[0], { running: false, exitCode: 7 });
  await stopCommands(one.store, id, "host");
  assert.deepEqual(one.signals, ["p1"]);
  one.gone();
  const next = await message(one);
  await next.got.release();
  const words = next.got.missed[0].words;
  assert.match(words, /Background process 1 ended: exited with code 7\./);
  assert.match(words, /report .* ready/);
  assert.ok(!words.includes(key));
  assert.deepEqual(words.match(/Background process \d+ was stopped by the host\./g), ["Background process 2 was stopped by the host."]);
});

async function duringRelease(one, first, interrupt) {
  const { stopCommands } = await import("../dist/workspace/command-watch.js");
  const remote = await import("../dist/workspace/command-watch.js?server");
  const { settings } = one.store;
  const replace = settings.replaceIf.bind(settings);
  let collided = false;
  settings.replaceIf = async (key, was, next, ...args) => {
    if (!collided && was.commands?.finishing && !next.commands) {
      collided = true;
      await interrupt(stop => remote.stopCommands(one.store, id, stop), key, was);
    }
    return replace(key, was, next, ...args);
  };
  try {
    await stopCommands(one.store, id, first);
  } finally { settings.replaceIf = replace; }
  assert.ok(collided);
}

for (const [first, second] of [["host", "stop"], ["host", "cancel"], ["stop", "cancel"]]) {
  test(first + " followed by " + second + " at the final write releases the row", async t => {
    const one = await world(t);
    await duringRelease(one, first, stop => stop(second));
    one.gone();
    assert.equal(await one.row(), undefined);
    assert.deepEqual(await one.wakes(), []);
    if (second === "stop") {
      const next = await message(one);
      await next.got.release();
      assert.deepEqual(next.got.missed ?? [], []);
    }
  });
}

test("a stop at the final write leaves only the files reason", async t => {
  const { reasonsFor } = await import("../dist/workspace/command-watch.js");
  const { one } = await owed(t);
  one.disk.away = true;
  const until = one.clock.now + 600000;
  await duringRelease(one, "host", stop => stop("stop"));
  const row = await one.row();
  assert.equal(row.commands, undefined);
  assert.equal(row.until, until);
  assert.deepEqual(await reasonsFor(one.store.settings, id, row), { files: until });
  assert.deepEqual(one.account.calls, [["create", "c1"]]);
});

test("a cancel at the final write drops the remaining files reason", async t => {
  const { one } = await owed(t);
  one.disk.away = true;
  await duringRelease(one, "stop", stop => stop("cancel"));
  assert.equal(await one.row(), undefined);
  assert.deepEqual(one.account.calls, [["create", "c1"], ["delete", "c1"]]);
});

test("another finish taking over at the final write keeps its row", async t => {
  const one = await world(t);
  let taken;
  await duringRelease(one, "stop", async (_, key, was) => {
    taken = { ...was, commands: { ...was.commands, finishing: "another" } };
    await one.store.settings.put(key, taken);
  });
  assert.deepEqual(await one.row(), taken);
  one.gone();
});

test("a stop at the final write preserves a replacement result", async t => {
  const { commandResultKey } = await import("../dist/store/command-keys.js");
  const one = await world(t);
  const result = { started: one.clock.now, commands: [], words: "another result" };
  await duringRelease(one, "host", async stop => {
    await stop("stop");
    await one.store.settings.put(commandResultKey(id), result);
  });
  assert.equal(await one.row(), undefined);
  assert.deepEqual(await one.store.settings.get(commandResultKey(id)), result);
});

test("archiving the agent signals its watched process and saves its last report", async t => {
  const { Triggers } = await import("../dist/triggers.js");
  const one = await world(t);
  one.write();
  await new Triggers({ store: one.store }).agentArchived(agent);
  assert.deepEqual(one.signals, ["p0"]);
  assert.equal(one.text("report.txt"), "last report");
});
