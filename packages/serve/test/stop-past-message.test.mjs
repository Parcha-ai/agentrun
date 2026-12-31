// A Stop or a cancel does not wait behind the messages sent before it. The run's computer is let go once, no request and no
// call follows the end, and a message is neither lost nor asked twice. The same rows for every program, through the real
// store, runner and loop, against a stand-in model on loopback.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { recordKept } from "./fixtures/record-kept.mjs";
import { model, PROGRAMS, RUN, SECOND, until, WORDS } from "./message-programs.mjs";
import { release, stores } from "./runner-support.mjs";
import { linkHarnesses } from "./support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { saveToolSettings } = await import("../dist/tool-plane.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { computeMeter } = await import("../dist/compute-cost.js");
const { DATA_ENV } = await import("../dist/server-fs.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
after(closeOpenSessions);

/** The runner's waits, short: a run queued or a row written is picked up within a few hundred ms, and its end waits a
 *  second, not five, for the message the row holds. */
const PACE = { pollMs: 200, commandPollMs: 100, endWaitMs: 1_000 };
/** How long a run that is over stays so before a row reads it, and how long after the held message is let go: several of
 *  the runner's polls each, which is what would take up a run opened again. */
const QUIET_MS = 500;
const LATE_MS = 1_000;

/** A run whose first request is never answered, or one at rest: parked at a call that needs an approval or at its cap, or
 *  ended (`rest`; "allow" and "deny": at the approval, and what wakes it is a message, its tool's setting changed to that meanwhile;
 *  "quota": the same, a quota of the run asking and the setting at allow throughout). Its loop has the first message (`WORDS`), or the row that wakes the run, and does not say what became of it until `letGo`: it
 *  placed it (`placed`), or it is handed it only then. */
async function open(t, harness, { placed, rest }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "stop-past-"));
  const opened = await stores({ runners: 1, t });
  const { server, runners: [store] } = opened;
  let runner;
  let letGo;
  const gone = new Promise((resolve) => (letGo = resolve));
  t.after(async () => {
    letGo();
    await runner?.close().catch(() => {});
    await release(opened);
    rmSync(dir, { recursive: true, force: true });
  });
  const program = PROGRAMS[harness];
  const llm = await model(t, rest === "ended" ? [] : rest ? ["read", "silent"] : ["silent"]);
  if (harness !== "pi") await linkHarnesses(dir);
  const setting = { allow: "allow", deny: "deny", quota: "allow" }[rest];
  if (rest) await server.settings.put("approvers", { approvers: true });
  if (setting) await saveToolSettings(server, { read: { permission: rest === "quota" ? "allow" : "ask" } }, "owner");
  await server.agents.create({ id: "agent-2", name: "Agent" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer briefly.", harness, tools: ["read"], ...(rest && !setting ? { toolSettings: { read: { permission: rest === "approval" ? "ask" : "allow" } } } : {}) } });
  await server.runs.create({ id: RUN, agentId: "agent-2", revisionId: "rev-2" }, { body: { input: { content: "Say hello." }, title: "t", ...(rest === "quota" ? { tool_quotas: [{ tools: ["read"], ask: true }] } : {}), place: { mode: "runner" }, harness, model: program.model, ...(rest || harness === "pi" ? { max_cost_usd: 5 } : {}) } });
  await server.flush?.();
  const computer = { made: 0, released: 0, time: [] };
  const deps = {
    env: { ...program.env(llm.url), [DATA_ENV]: dir }, data: dir, store, sealKey: Buffer.alloc(32, 7), journal: (claim) => store.journal(claim),
    routeOf: async () => ({ model: "faux-1", provider: { api: "anthropic-messages", origin: llm.url, credential: () => `routecredential${"r".repeat(12)}` }, fetch: globalThis.fetch, price: () => 0.1, cost: { input: 0, output: 50, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1_000 }),
    // A computer whose time the real meter counts: each stretch booked on the run's ledger, or owed once its record is closed.
    computerForClaim: async (...given) => {
      const { compute } = given.find((one) => one?.compute);
      const id = `box-${++computer.made}`;
      const counted = async (_, box, ms) => void computer.time.push([box, ms]);
      const meter = computeMeter({ env: { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.00001" }, ledger: compute.ledger, log: () => {}, booked: counted, owed: (kind, box, since, to) => counted(kind, box, to - since) });
      const from = Date.now();
      await meter.start("daytona", id, { cpus: 2, memoryMb: null, gpuType: null, gpuCount: null, diskGb: null });
      return { release: async () => {
        computer.released++;
        const ran = Date.now() - from;
        await meter.stop("daytona", id);
        const [, ms] = computer.time.find(([box]) => box === id);
        assert.ok(Math.abs(ms - ran) < 1_000, `its time from its making to its release: ${ms} of ${ran}`);
      } };
    },
  };
  const dispatch = createDispatchLoop({ launchOf: (id) => store.runs.launch(id), resolve: (name, given) => (name === harness ? createAdapterLoop(async (claim, run) => {
    const spec = await program.spec(given, run, deps, claim);
    if (rest !== "cap") return spec;
    return { ...spec, runCap: { ...spec.runCap, turnBudget: async () => ({ spentUsd: shut && llm.seen.length >= 1 ? 5 : 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0, guardUsd: 1000 }) } };
  }) : undefined) });
  let shut = true;
  let handed = 0;
  let answered = false;
  let sentAtStop;
  const createLoop = (given) => {
    const loop = dispatch(given);
    const command = loop.command.bind(loop);
    const stop = loop.stop.bind(loop);
    loop.stop = (reason) => {
      sentAtStop ??= llm.seen.length;
      return stop(reason);
    };
    loop.command = async (row) => {
      if (!(["approve", "raise"].includes(row.kind) || row.body?.text === WORDS) || handed++ > 0) return command(row);
      if (!placed) return gone.then(() => command(row));
      const outcome = await command(row);
      answered = true;
      await gone;
      return outcome;
    };
    return loop;
  };
  runner = startRunner({ store, name: "runner-a", leaseMs: 30_000, renewEveryMs: 5_000, stopMarginMs: 5_000, ...PACE, createLoop });
  await until(() => llm.seen.length >= 1, "the first request");
  if (rest) {
    llm.go();
    await until(async () => (({ state, runner: by }) => state === (rest === "ended" ? rest : "parked") && by === null)(await server.runs.get(RUN)), "the run is at rest");
  }
  const answer = async () => {
    shut = false;
    if (setting) await saveToolSettings(server, { read: { permission: setting } }, "owner");
    if (setting) return void (await sendCommand(server, RUN, { kind: "steer", body: { text: WORDS, message_id: "m-1", reopens: false } }));
    if (rest === "ended") return void (await server.runs.reopen(RUN, { kind: "steer", body: { text: WORDS, message_id: "m-1" } }));
    const ask = (await journalRecords(server.readJournal(RUN), ctx)).entries.find((one) => one.kind === "agentrun.ask");
    await sendCommand(server, RUN, rest === "approval" ? { kind: "approve", body: { approval: ask.data.callId } } : { kind: "raise", body: { capUsd: 50 } });
  };
  const rests = async (ms) => {
    let quiet = 0;
    let now;
    return until(async () => {
      now = await server.runs.get(RUN);
      const over = now.runner === null && ["ended", "failed", "stopped", "canceled", "cancelled"].includes(now.state);
      quiet = over ? quiet || Date.now() : 0;
      return over && Date.now() - quiet > QUIET_MS && now;
    }, () => `the run rests: ${JSON.stringify([now?.state, now?.runner, llm.seen.length])}`, ms);
  };
  const look = async () => {
    const run = await server.runs.get(RUN);
    const { entries } = await journalRecords(server.readJournal(RUN), ctx);
    return {
      state: run.state, cost: run.costUsd, metrics: run.metrics, sent: llm.seen.length, computer: { ...computer, time: [...computer.time] },
      ends: entries.filter((one) => one.kind === "agentrun.end").length, booked: entries.filter((one) => one.kind === "runner.turn").length, entries: entries.length,
      // The file is not there: a call that ran says so, one withdrawn does not.
      ran: (await runTimeline(server, RUN, ctx)).filter((one) => one.kind === "tool_result" && /ENOENT|no such file/i.test(JSON.stringify(one))).length,
      answers: entries.filter((one) => one.kind === "agentrun.answer").length,
      rows: (await server.commands(RUN, 0)).filter((one) => ["steer", "approve", "raise"].includes(one.kind)).map((one) => (one.refused ? "refused" : one.takenAt === null ? "untaken" : "taken")),
    };
  };
  /** The loop answered for the message it was handed, and the record holds all it will of it. */
  const placedOnRecord = () => until(async () => answered && recordKept((await journalRecords(server.readJournal(RUN), ctx)).entries).steered(harness, "m-1", WORDS), "the message placed");
  return { server, llm, letGo, answer, rests, look, placedOnRecord, handed: () => handed, sentAtStop: () => sentAtStop, send: (text, id, more = {}) => sendCommand(server, RUN, { kind: "steer", body: { text, message_id: id, ...more } }) };
}

// Each row has its own store, folder and model, and mostly waits on the runner's clocks: five run at a time.
for (const harness of Object.keys(PROGRAMS)) describe(`${harness}: the loop still has a message`, { concurrency: 5 }, () => {
  for (const kind of ["stop", "cancel"]) for (const placed of [true, false]) for (const behind of [false, true]) {
    test(`${kind}, the message ${placed ? "placed" : "not placed yet"}${behind ? ", another behind it" : ""}: the run ends, and what comes of the message later changes nothing`, { timeout: 90_000 }, async (t) => {
      const run = await open(t, harness, { placed });
      await run.send(WORDS, "m-1", { reopens: false });
      await until(() => run.handed() === 1, "the loop has the message");
      if (behind) await run.send(SECOND, "m-2", { reopens: false });
      const at = Date.now();
      await sendCommand(run.server, RUN, { kind });
      await sendCommand(run.server, RUN, { kind });
      await run.rests(30_000);
      const took = Date.now() - at;
      const end = await run.look();
      run.letGo();
      await new Promise((resolve) => setTimeout(resolve, LATE_MS));
      const later = await run.look();
      t.diagnostic(`${harness} ${JSON.stringify({ kind, placed, behind, took, ...end, later: later.rows })}`);
      assert.deepEqual([end.sent, end.ends, end.computer.released, end.computer.time.length], [1, 1, end.computer.made, end.computer.made]);
      assert.ok(end.rows.every((one) => one !== "untaken"), `each message is taken or named: ${end.rows}`);
      assert.deepEqual(later, end);
    });
  }
  for (const rest of ["approval", "allow", "deny", "quota", "cap", "ended"]) for (const placed of [true, false]) {
    test(`a stop, the loop with ${{ approval: "a person's yes to a call", allow: "a message, the call's tool set to allow meanwhile", deny: "a message, the call's tool set to deny meanwhile", quota: "a message, a quota asking about the call", cap: "a raise of the cap", ended: "the message that opened the run again" }[rest]}, ${placed ? "placed" : "not placed yet"}: no call and no request starts after it`, { timeout: 90_000 }, async (t) => {
      const run = await open(t, harness, { placed, rest });
      await run.answer();
      await until(() => run.handed() === 1, "the loop has the answer");
      await sendCommand(run.server, RUN, { kind: "stop" });
      await run.rests(30_000);
      const end = await run.look();
      run.letGo();
      await new Promise((resolve) => setTimeout(resolve, LATE_MS));
      const later = await run.look();
      t.diagnostic(`${harness} ${JSON.stringify({ rest, placed, ...end, later: later.rows })}`);
      // A message that opened the run again may have its turn's first request out before the loop is told of the stop.
      const sent = rest === "ended" && placed ? run.sentAtStop() : 1;
      assert.ok(sent <= 2, `at most its turn's first request: ${sent}`);
      assert.deepEqual([end.state, end.sent, end.booked, end.ran, end.ends], ["stopped", sent, sent + 1, rest === "cap" ? 1 : 0, rest === "ended" ? 2 : 1]);
      assert.notEqual(end.rows[0], "untaken");
      assert.deepEqual([end.computer.released, end.computer.time.length], [end.computer.made, end.computer.made]);
      assert.deepEqual(later, end);
    });
  }
  for (const behind of [false, true]) test(`a stop, the message free to open the run again${behind ? ", another sent after the stop" : ""}: the model has each once, in order`, { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, { placed: true });
    await run.send(WORDS, "m-1");
    await until(() => run.handed() === 1, "the loop has the message");
    await run.placedOnRecord();
    run.llm.answerAll();
    await sendCommand(run.server, RUN, { kind: "stop" });
    if (behind) await run.send(SECOND, "m-2");
    await run.rests(30_000);
    run.letGo();
    await new Promise((resolve) => setTimeout(resolve, LATE_MS));
    await run.rests(30_000);
    await run.server.runs.reopen(RUN, { kind: "steer", body: { text: "Go on.", message_id: "m-next" } });
    await until(() => run.llm.seen.at(-1).includes("Go on."), "the next message's request");
    await run.rests(30_000);
    const end = await run.look();
    t.diagnostic(`${harness} ${JSON.stringify(end)}`);
    const last = run.llm.seen.at(-1);
    const at = [WORDS, ...(behind ? [SECOND] : []), "Go on."].map((words) => (assert.equal(last.split(words).length - 1, 1, words), last.indexOf(words)));
    assert.deepEqual(at, at.toSorted((a, b) => a - b));
    assert.equal(end.computer.released, end.computer.made);
  });
});
