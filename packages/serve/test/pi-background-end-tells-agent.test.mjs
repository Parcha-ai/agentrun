// A pi run's model is told when a background command of the run ends, and the run is held for one that still runs, as a
// CLI's (background-end-tells-agent.test.mjs). Driven from the real adapter loop and pi's real adapter, whose journal is
// pi's own; the model's origin is in the test's hand and the computer's processes are a stand-in the test moves.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { armBackground, backgroundWatched, createRegistry } from "@parcha/agentrun-kernel/kernel";
import { closeOpenSessions, MODEL, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

const { boundTools } = await import("./background-tools-support.mjs");
const { boundPiResult, piAdapter } = await import("../dist/runner/adapters/pi.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { backgroundIn, backgroundRequest, TOLD_AT_END } = await import("../dist/runner/loop/background-ended.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { journalRecords, messagesOf } = await import("../dist/runner/journal-reader.js");
const { HOLD_TURN, KINDS } = await import("../dist/runner/journal-kinds.js");
const { timelineOf } = await import("../dist/timeline/index.js");
after(closeOpenSessions);

const LOOK_MS = 20;
const until = async (check, what, ms = 8_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 10))) if (await check()) return;
  assert.fail(`timed out waiting for ${what}`);
};
const quiet = (ms = LOOK_MS * 8) => new Promise((r) => setTimeout(r, ms));

/** The computer's processes: background shells the test starts and ends, each with the log it has written. */
function computer() {
  const procs = [];
  const state = { procs };
  const processes = {
    async list() {
      return procs.map(({ log, ...info }) => info);
    },
    async read(handle, { offset, maxBytes }) {
      const log = Buffer.from(procs.find((one) => one.handle === handle).log);
      return { data: new Uint8Array(log.subarray(offset, offset + maxBytes)), size: log.length, capped: false };
    },
    async signal() { return {}; },
    async start({ argv }) { return state.start(argv[4], argv[5]), { handle: `h${argv[4]}`, pid: 1 }; },
  };
  state.hands = { maxExecS: 600, processes, stat: async () => undefined };
  state.start = (id, command, log = "") => procs.push({ handle: `h${id}`, argv: ["bash", "-c", "exec 2>&1", "agentrun-background", id, command], running: true, exitCode: null, signal: null, startedAt: Date.now() - 65_000, pty: false, log });
  state.end = (id, exitCode, log) => Object.assign(procs.find((p) => p.argv[4] === id), { running: false, exitCode, endedAt: Date.now(), ...(log === undefined ? {} : { log }) });
  state.keys = () => procs.map((one) => `${one.argv[4]}@${one.startedAt}`);
  return state;
}

const registry = createRegistry({ maxExecS: 600, shell: "computer", executors: Object.fromEntries(["read", "write", "edit", "bash"].map((name) => [name, async () => ({ text: "" })])) });
/** The background tools as the session's host tools, over the box's processes. */
const toolsOn = (box) => ["bash_background", "bash_output"].map((name) => ({
  name, description: name, replay: "never", inputSchema: { type: "object", properties: { command: { type: "string" }, id: { type: "string" } } },
  // `box.beforeCall`: what happens in the computer as the model's call reaches it, before any look of the runner's can.
  call: async (args) => (box.beforeCall?.(), { text: (await registry.invoke(name, args, { hands: box.hands })).text }),
}));

const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((part) => part.text ?? "").join(""));
const lastUser = (body) => textOf([...body.messages].reverse().find((one) => one.role === "user" && textOf(one)));
/** The server's texts about ends in a request's messages. */
const endsIn = (body) => body.messages.filter((one) => one.role === "user" && textOf(one).startsWith("Background process"));

/** A model origin: each request is recorded, and answered as `script` says once `gate(n)` (the nth request's, from 1) lets
 *  it. "stall" streams nothing more until the request is aborted. */
function model(script = []) {
  const sent = [];
  const gates = new Map();
  const answer = scriptedOrigin(script.length ? script : Array.from({ length: 12 }, () => ({ say: "Answer." })));
  const fetch = async (url, init = {}) => {
    sent.push(JSON.parse(String(init.body)));
    const gate = gates.get(sent.length);
    if (gate) {
      await new Promise((resolve, reject) => {
        const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        init.signal?.addEventListener("abort", abort, { once: true });
        gate.then(resolve);
      });
    }
    return answer(url, init);
  };
  const hold = (n) => {
    let release;
    gates.set(n, new Promise((resolve) => (release = resolve)));
    return () => release();
  };
  return { fetch, sent, hold };
}

/** A pi run over the loop, a terminal attached until `state.release()`. `nobody`: none is, and only a command still
 *  running holds the run; in a `later` claim, only one whose end was promised. `input`: "" for a run started blank. `cap`: the run's cap as it is read. `wrap`:
 *  the session as the loop has it. */
async function scenario(t, { box, input = "Job", origin = model(), on, nobody = false, later = false, cap, redact = (text) => text, wrap = (session) => session, tools = toolsOn(box) }) {
  const clock = on?.clock ?? { now: T0 };
  const { store } = on ?? (await storeOn(t, { clock }));
  if (!on) await queued(store);
  const claim = await store.claim("run-1", on ? "owner-2" : "owner", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const lost = new AbortController();
  const state = { held: true, origin, store, clock, lost, session: undefined };
  const loop = createAdapterLoop((_claim, run) => {
    const adapter = piAdapter({ run, redact: run.redact, model: MODEL, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret" }, fetch: origin.fetch, price: () => 0.002 });
    return {
      adapter: { ...adapter, open: async (spec, io) => (state.session = wrap(await adapter.open(spec, io), state)) },
      hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
      gate: () => "allow",
      input,
      agentId: "agent-1",
      session: { key: "root", label: "root", system: [], tools, context: "fresh" },
      runCap: { capUsd: () => cap?.(), modelOf: () => (cap ? { id: MODEL, api: "anthropic-messages", price: { input: 1, output: 1 }, outputCeiling: 4_096 } : undefined) },
      attached: { held: () => (nobody ? state.held && (!later || state.promised === true) && backgroundWatched(box.hands) : state.held), used: () => {}, promised: () => (state.promised = true) },
      hands: box.hands,
      backgroundLookMs: LOOK_MS,
      endPatch: async () => ({ costUsd: 0, metrics: {} }),
    };
  }, { now: () => clock.now })({ journal: () => journal, signal: lost.signal, delivered: Promise.resolve(), flush: () => store.flush(), redact: heldRedactor(redact) });
  t.mock.method(console, "warn", () => {});
  state.loop = loop;
  state.ended = loop.start(claim);
  state.release = async () => { state.held = false; await state.ended; };
  state.records = () => journalRecords(store.journal(claim), BACKGROUND_CONTEXT);
  state.entries = async () => (await state.records()).entries;
  state.told = async () => (await state.entries()).filter((entry) => entry.kind === KINDS.input && entry.data?.origin?.reason === "background_ended");
  state.queuedText = async () => ((await state.records()).submissions ?? []).some((one) => one.status === "queued" && one.requestId?.startsWith("agentrun:background-ended:"));
  state.held1 = () => until(async () => (await state.entries()).some((entry) => entry.kind === HOLD_TURN), "the turn over, the run held");
  return state;
}

/** A box with one command running and its look armed. */
function running(command = "bash suite.sh") {
  const box = computer();
  box.start("1", command);
  armBackground(box.hands);
  return box;
}

test("an idle pi run held for its terminal gets one turn when a command ends, as the server's message", { timeout: 30_000 }, async (t) => {
  const box = running();
  const run = await scenario(t, { box });
  await run.held1();
  box.end("1", 1, "not ok 3\n");
  await until(() => run.origin.sent.length === 2, "the wake-up turn");
  assert.match(lastUser(run.origin.sent[1]), /^Background process 1 ended: exited with code 1\.[\s\S]*not ok 3\n--- end of output ---/);
  await quiet(600);
  assert.equal(run.origin.sent.length, 2, "told once");
  const [told, ...more] = await run.told();
  assert.equal(more.length, 0);
  assert.equal(told.data.requestId, backgroundRequest(box.keys()));
  const message = messagesOf(await run.records()).find((one) => one.text.startsWith("Background process"));
  assert.deepEqual(message.origin, { kind: "server", reason: "background_ended" });
  const rows = timelineOf(await run.entries()).filter((row) => JSON.stringify(row).includes("Background process 1 ended"));
  assert.ok(rows.length > 0 && rows.every((row) => row.type !== "user" && row.role !== "person"), JSON.stringify(rows));
  await run.release();
});

test("a pi turn in flight takes the text as a steer, answered before the run goes on", { timeout: 30_000 }, async (t) => {
  const box = running();
  const origin = model();
  const release = origin.hold(1);
  const run = await scenario(t, { box, origin });
  await until(() => origin.sent.length === 1, "the job's request");
  box.end("1", 1, "failed\n");
  await until(run.queuedText, "the steer queued behind the turn");
  run.held = false;
  release();
  await run.ended;
  assert.equal(origin.sent.length, 2, "read by the model before the run ended");
  assert.equal(endsIn(origin.sent[1]).length, 1);
  assert.equal((await run.told()).length, 1);
  assert.equal((await run.store.runs.get("run-1")).state, "ended");
});

test("an Esc before pi's model read the text: it is the next turn, once, and never lost", { timeout: 30_000 }, async (t) => {
  const box = running();
  box.start("2", "npm run dev");
  const origin = model();
  origin.hold(1);
  const run = await scenario(t, { box, origin });
  await until(() => origin.sent.length === 1, "the job's request");
  box.end("1", 1, "failed\n");
  await until(run.queuedText, "the steer queued behind the turn");
  await run.session.interrupt();
  await until(() => origin.sent.length === 2, "the text's own turn");
  await quiet(600);
  assert.equal(origin.sent.length, 2);
  assert.equal(endsIn(origin.sent[1]).length, 1);
  const [told, ...more] = await run.told();
  assert.equal(more.length, 0);
  assert.equal(told.data.requestId, `${backgroundRequest([box.keys()[0]])}:again`);
  assert.equal((await run.store.runs.get("run-1")).state, "running", "held, its other command alive");
  await run.release();
});

test("a runner lost after it told a pi run, and a later claim: told once", { timeout: 30_000 }, async (t) => {
  const box = running("bash a.sh");
  box.start("2", "bash b.sh");
  const first = await scenario(t, { box });
  await first.held1();
  box.end("1", 1, "a failed\n");
  await until(() => first.origin.sent.length === 2, "the first end told");
  await until(async () => (await first.entries()).filter((entry) => entry.kind === "pi.assistant").length === 2, "its answer");
  first.lost.abort();
  await first.ended.catch(() => undefined);
  box.end("2", 3, "b failed\n");
  first.clock.now += 120_000;
  const later = { ...box, hands: { ...box.hands, processes: { ...box.hands.processes } } };
  armBackground(later.hands);
  const second = await scenario(t, { box: later, on: first });
  await until(() => second.origin.sent.some((body) => /^Background process 2 /.test(lastUser(body))), "the second told");
  await quiet(600);
  assert.equal((await second.told()).length, 2);
  const texts = endsIn(second.origin.sent.at(-1)).map(textOf);
  assert.equal(texts.length, 2);
  assert.doesNotMatch(texts[1], /Background process 1 /);
  await second.release();
});

test("a pi run's end the model already read (bash_output) is not told", { timeout: 30_000 }, async (t) => {
  const box = running();
  box.start("2", "bash b.sh");
  const origin = model([{ call: "bash_output", args: { id: "1" } }, { say: "Read it." }, { say: "Noted." }]);
  box.beforeCall = () => box.end("1", 1, "failed\n");
  const run = await scenario(t, { box, origin });
  await run.held1();
  await quiet(600);
  assert.equal(origin.sent.length, 2, "the call and its answer");
  assert.deepEqual(await run.told(), []);
  // One no tool read is told all the same.
  box.end("2", 1, "b failed\n");
  await until(() => origin.sent.length === 3, "the other end's turn");
  assert.deepEqual((await run.told()).map((entry) => entry.data.requestId), [backgroundRequest([box.keys()[1]])]);
  await run.release();
});

for (const [tool, args] of [["bash_output", { id: "1" }], ["bash_signal", { id: "1", signal: "TERM" }]]) {
  test(`a pi run's end the model read with ${tool} is not told by a later claim`, { timeout: 30_000 }, async (t) => {
    const box = computer();
    box.hands.processes.signal = async () => (box.end("1", 143), {});
    if (tool === "bash_output") box.beforeCall = (name) => name === tool && box.end("1", 1, "failed\n");
    const origin = model([{ call: "bash_background", args: { command: "bash suite.sh" } }, { call: tool, args }, { say: "Read it." }, { say: "Told again." }]);
    const first = await scenario(t, { box, origin, tools: boundTools(box) });
    await first.held1();
    await quiet();
    assert.equal(origin.sent.length, 3, "two calls and the answer");
    first.lost.abort();
    await first.ended.catch(() => undefined);
    first.clock.now += 120_000;
    let looked = false;
    const later = { ...box, hands: { ...box.hands, processes: { ...box.hands.processes, list: () => ((looked = true), box.hands.processes.list()) } } };
    const second = await scenario(t, { box: later, on: first, origin, tools: boundTools(later) });
    await until(() => looked, "the later claim's look");
    await quiet(600);
    assert.equal(origin.sent.length, 3, "no request for an end the model already had");
    assert.deepEqual(await second.told(), []);
    await second.release();
  });
}

test("a pi runner lost after the model's read is on the record, before the model was sent it: the later claim's request carries it, and no notice", { timeout: 30_000 }, async (t) => {
  const box = computer();
  box.beforeCall = (name) => name === "bash_output" && box.end("1", 1, "failed\n");
  const origin = model([{ call: "bash_background", args: { command: "bash suite.sh" } }, { call: "bash_output", args: { id: "1" } }, { say: "Read it." }, { say: "Told again." }]);
  origin.hold(3);
  const first = await scenario(t, { box, origin, tools: boundTools(box) });
  await until(() => origin.sent.length === 3, "the request after the read, held");
  first.lost.abort();
  await Promise.race([first.ended.catch(() => undefined), quiet()]);
  first.clock.now += 120_000;
  const later = { ...box, hands: { ...box.hands, processes: { ...box.hands.processes } } };
  const second = await scenario(t, { box: later, on: first, origin, tools: boundTools(later) });
  await until(() => origin.sent.length === 4, "the later claim's request");
  await quiet(600);
  assert.match(JSON.stringify(origin.sent[3].messages), /Background process 1 exited with code 1/);
  assert.equal(origin.sent.length, 4);
  assert.deepEqual(await second.told(), []);
  await second.release();
});

test("a pi result cut for the model's window keeps no record of the ends it read", async () => {
  const result = { output: [{ type: "text", text: "Background process 1 exited with code 1. ".repeat(100) }], details: { backgroundEndsRead: ["1@5"], other: 1 } };
  const cut = await boundPiResult(result, 2_000);
  const kept = cut.output[0].text.indexOf("\n[kept ");
  assert.ok(kept > 0);
  assert.deepEqual(cut.details, { other: 1, agentrunResultCut: { kept, whole: result.output[0].text.length } });
  assert.equal(await boundPiResult(result, undefined), undefined, "a whole result stands as it is, with its record");
});

test("a pi run at its cap starts no turn for it", { timeout: 30_000 }, async (t) => {
  const box = running();
  box.start("2", "bash b.sh");
  let capUsd = 5;
  const run = await scenario(t, { box, cap: () => capUsd });
  await run.held1();
  box.end("2", 1, "b failed\n");
  await until(() => run.origin.sent.length === 2, "under the cap, an end is told");
  await until(async () => (await run.entries()).filter((entry) => entry.kind === "pi.assistant").length === 2, "its answer");
  capUsd = 0.003;
  box.end("1", 1, "failed\n");
  await quiet(1_200);
  assert.equal(run.origin.sent.length, 2);
  assert.equal((await run.told()).length, 1);
  await run.release();
});

test("a pi run's text is cut of the runner's secrets", { timeout: 30_000 }, async (t) => {
  const box = running("bash suite.sh --token hunter2");
  const run = await scenario(t, { box, redact: (text) => text.replaceAll("hunter2", "[redacted]") });
  await run.held1();
  box.end("1", 1, "token is hunter2\n");
  await until(() => run.origin.sent.length === 2, "the wake-up turn");
  assert.doesNotMatch(lastUser(run.origin.sent[1]), /hunter2/);
  assert.match(lastUser(run.origin.sent[1]), /token is \[redacted\]/);
  await run.release();
});

test("with no terminal attached, a live command holds a pi run; its end is told as one turn, then the run ends", { timeout: 30_000 }, async (t) => {
  const box = running();
  const run = await scenario(t, { box, nobody: true });
  await run.held1();
  await quiet();
  assert.equal((await run.store.runs.get("run-1")).state, "running");
  box.end("1", 1, "failed\n");
  await run.ended;
  assert.equal(run.origin.sent.length, 2);
  assert.equal((await run.store.runs.get("run-1")).state, "ended");
});

test("a runner lost while a pi run's command runs and no terminal is there: the next claim holds the run, as its start's answer promised", { timeout: 30_000 }, async (t) => {
  const box = computer();
  const origin = model([{ call: "bash_background", args: { command: "bash suite.sh" } }, { say: "Started." }, { say: "It failed." }]);
  const first = await scenario(t, { box, origin, nobody: false });
  await first.held1();
  const [result] = (await first.entries()).filter((entry) => entry.kind === "pi.tool-result");
  const [pending] = backgroundIn(await first.entries(), true).lost;
  assert.equal(pending.command, "bash suite.sh");
  assert.ok(pending.startedAt > 0);
  assert.ok(JSON.stringify(result.model).includes("You are told when it ends") && TOLD_AT_END.includes("You are told"), "the start's answer promises");
  first.lost.abort();
  await first.ended.catch(() => undefined);
  first.clock.now += 120_000;
  const later = { ...box, hands: { ...box.hands, processes: { ...box.hands.processes } } };
  const second = await scenario(t, { box: later, on: first, origin, nobody: true, later: true });
  await quiet(600);
  assert.equal((await second.store.runs.get("run-1")).state, "running", "held while the command runs");
  box.end("1", 1, "failed\n");
  await second.ended;
  assert.equal(origin.sent.filter((body) => /^Background process 1 /.test(lastUser(body))).length, 1);
  assert.equal((await second.store.runs.get("run-1")).state, "ended");
});

test("a stop while a pi run is held for a live command ends it stopped", { timeout: 30_000 }, async (t) => {
  const box = running();
  const run = await scenario(t, { box, nobody: true });
  await run.held1();
  const { id } = await run.store.command("run-1", { kind: "stop", body: {} });
  await run.loop.stop({ kind: "command", commandId: id });
  await run.ended;
  assert.equal(run.origin.sent.length, 1);
  const [end] = (await run.entries()).filter((entry) => entry.kind === KINDS.end);
  assert.equal(end.data.state, "stopped");
});

// pi places nothing twice under one id: the withdrawn text's id would answer for it, and it would never be read.
test("a later claim finds a withdrawn text never sent again: told under a new id", { timeout: 30_000 }, async (t) => {
  const box = running();
  box.start("2", "bash b.sh");
  box.start("3", "npm run dev");
  const origin = model();
  // The job's turn ends; the first end's turn is the one the second end is steered into, and Esc stops.
  origin.hold(2);
  // This runner sends something else in place of the withdrawn text, and is lost once that is answered.
  const wrap = (session) => Object.assign(Object.create(session), {
    send: (text, how) => (how?.id?.endsWith(":again") ? session.send("Go on.", { id: "other" }) : session.send(text, how)),
  });
  const first = await scenario(t, { box, origin, wrap });
  await first.held1();
  box.end("2", 1, "b failed\n");
  await until(() => origin.sent.length === 2, "the first end's turn");
  box.end("1", 1, "a failed\n");
  await until(first.queuedText, "the steer queued behind the turn");
  await first.session.interrupt();
  await until(async () => (await first.records()).submissions.some((one) => one.requestId === "other" && one.status === "done"), "the other turn's answer");
  assert.equal((await first.told()).length, 1);
  first.lost.abort();
  await first.ended.catch(() => undefined);
  first.clock.now += 120_000;
  const later = { ...box, hands: { ...box.hands, processes: { ...box.hands.processes } } };
  armBackground(later.hands);
  const second = await scenario(t, { box: later, on: first, origin });
  await until(async () => (await second.told()).length === 2, "told after the restart");
  assert.equal((await second.told())[1].data.requestId, `${backgroundRequest([box.keys()[0]])}:again`);
  await until(() => /^Background process 1 ended/.test(lastUser(origin.sent.at(-1))), "the model reading it");
  await second.release();
});

test("a text still queued in pi as its runner is lost, and a command that ends before the next claim looks: each told once", { timeout: 30_000 }, async (t) => {
  const box = running("bash a.sh");
  box.start("2", "bash b.sh");
  box.start("3", "npm run dev");
  const origin = model();
  // The job's own turn stays in flight, in this claim and in the next.
  origin.hold(1);
  const first = await scenario(t, { box, origin });
  await until(() => origin.sent.length === 1, "the job's turn");
  box.end("1", 1, "a failed\n");
  await until(first.queuedText, "the first text queued behind the turn");
  first.lost.abort();
  await first.ended.catch(() => undefined);
  box.end("2", 3, "b failed\n");
  first.clock.now += 120_000;
  const later = { ...box, hands: { ...box.hands, processes: { ...box.hands.processes } } };
  armBackground(later.hands);
  const answer = origin.hold(2);
  const second = await scenario(t, { box: later, on: first, origin });
  await until(() => origin.sent.length === 2, "the turn again");
  await quiet();
  const ids = (await second.records()).submissions.map((one) => one.requestId).filter((id) => id?.startsWith("agentrun:background-ended:"));
  assert.deepEqual(ids, box.keys().slice(0, 2).map((key) => backgroundRequest([key])), "one text for each");
  answer();
  await until(async () => (await second.told()).length === 2, "both told");
  await until(() => endsIn(origin.sent.at(-1)).length === 2, "the model reading both");
  await quiet();
  const texts = endsIn(origin.sent.at(-1)).map(textOf);
  assert.match(texts[0], /^Background process 1 ended/);
  assert.doesNotMatch(texts[1], /Background process 1 /);
  await second.release();
});

test("a run started blank whose terminal's first turn was over as its runner was lost: the next claim tells it the command's end", { timeout: 30_000 }, async (t) => {
  const box = running("bash a.sh");
  const first = await scenario(t, { box, input: "" });
  const typed = await first.store.command("run-1", { kind: "steer", body: { text: "Start the suite.", message_id: "11111111-2222-4333-8444-555555555555" } });
  await until(() => first.session !== undefined, "the session");
  await first.loop.command(typed);
  await first.held1();
  first.lost.abort();
  await first.ended.catch(() => undefined);
  box.end("1", 1, "a failed\n");
  first.clock.now += 120_000;
  const later = { ...box, hands: { ...box.hands, processes: { ...box.hands.processes } } };
  armBackground(later.hands);
  const second = await scenario(t, { box: later, input: "", on: first });
  await until(() => second.origin.sent.length === 1, "the wake-up turn");
  assert.match(lastUser(second.origin.sent[0]), /^Background process 1 ended/);
  assert.match(JSON.stringify(second.origin.sent[0].messages), /Start the suite\./, "in the same conversation");
  await quiet(600);
  assert.equal((await second.told()).length, 1);
  await second.release();
  assert.equal((await second.store.runs.get("run-1")).state, "ended");
});
