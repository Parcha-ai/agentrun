import { wholeLines } from "./whole-lines.mjs";
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { foldSession, openDrive } from "@parcha/agentrun-kernel/kernel";
import { journalRecords, NativeJournal, transcriptOf } from "@parcha/agentrun-kernel/process";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { openCodeAdapter } from "../dist/harness-opencode/index.js";
import { INTERRUPT_MS, openCodeHarness, SYNC_STREAM } from "../dist/harness-opencode/harness.js";

process.env.AGENTRUN_OPENCODE_STANDIN = "1";
const fake = fileURLToPath(new URL("./fixtures/fake-opencode-serve.mjs", import.meta.url));

const options = { timeout: 20_000 };
const completed = { status: "completed" };
const completedEvents = [{ type: "text", delta: "Done." }, { type: "turn_end", status: "completed" }];

async function start(t, {
  reconnect = false, busy = false, refused = false, late = false, earlyIdle = false, staleBusy = false,
  statusFailures = 0, messageFailures = 0, throwOnText = false, eventConnectMs,
  earlyStreamError = false, cut = false, omitRecoveredAnswer = false, holdStatus = false, gatedAbort = false, abortRefused = false, gateHistory = 0,
  statusRefused = false, ignoreAbort = false, streamingMessages = false, staleStreamCut = false,
  abortTail = false, closeTail = false, dropPromptReply = false,
  turnRouting,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "opencode-turn-order-"));
  const trace = join(dir, "trace.jsonl");
  const abort = new AbortController();
  const answer = Promise.withResolvers();
  const providerStarted = Promise.withResolvers();
  const prompt = Promise.withResolvers();
  const status = Promise.withResolvers();
  const lateStream = Promise.withResolvers();
  const messages = Promise.withResolvers();
  const abortRequest = Promise.withResolvers();
  const history = Promise.withResolvers();
  const recordTail = Promise.withResolvers();
  const tailRecorded = Promise.withResolvers();
  const afterAccept = Promise.withResolvers();
  const routing = Promise.withResolvers();
  const accepted = Promise.withResolvers();
  const bodyParts = Array.from({ length: 3 }, () => Promise.withResolvers());
  const markers = [Promise.withResolvers(), Promise.withResolvers()];
  const [firstMarker, secondMarker] = markers;
  const gates = new Map([["/prompt-reply", prompt], ["/status", status], ["/late-stream", lateStream], ["/messages", messages], ["/abort", abortRequest], ["/history", history]]);
  gates.set("/close-tail", recordTail);
  gates.set("/close-tail-recorded", tailRecorded);
  gates.set("/after-accept", afterAccept);
  gates.set("/routing", routing);
  bodyParts.forEach((part, index) => gates.set(`/body-${index}`, part));
  const gate = createServer((req, res) => {
    const reached = req.method === "POST" ? gates.get(req.url) : undefined;
    if (!reached) return res.writeHead(404).end();
    gates.delete(req.url);
    reached.resolve(() => res.writeHead(204).end());
  });
  let session;
  t.after(async () => {
    abort.abort();
    answer.resolve();
    gate.closeAllConnections();
    await Promise.all([session?.close(), new Promise((resolve) => gate.close(resolve))]);
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => gate.listen(0, "127.0.0.1", resolve));
  if (turnRouting === "quiet-and-foreign") {
    const replies = channel("http.client.response.finish");
    const acceptance = ({ request, response }) => {
      if (request.method !== "POST" || !request.path.endsWith("/prompt_async") || response.statusCode !== 204) return;
      // Let the harness consume the response and run its acceptance continuation before sending the noise.
      response.once("end", () => setImmediate(accepted.resolve));
    };
    // Top-level tests run sequentially, so this process-wide subscription sees only this fixture.
    replies.subscribe(acceptance);
    t.after(() => replies.unsubscribe(acceptance));
  }

  const events = [];
  const logs = [];
  const writer = await memorySessionStore().open("turn-order");
  let admitted = 0;
  const booked = [];
  let sent = 0;
  const adapterOptions = {
    model: "gpt-test",
    provider: { origin: "https://provider.invalid", credential: () => "test-key" },
    sessionsDir: dir,
    eventConnectMs,
    standIn: { command: process.execPath, args: [fake], env: {
      FAKE_OPENCODE_TRACE: trace,
      ...((reconnect || gateHistory || turnRouting) ? { FAKE_OPENCODE_TURN_GATE_ORIGIN: `http://127.0.0.1:${gate.address().port}` } : {}),
      ...(turnRouting ? { FAKE_OPENCODE_TURN_ROUTING: turnRouting } : {}),
      ...(reconnect ? { FAKE_OPENCODE_HOLD_PROMPT_REPLY: "1", [staleBusy ? "FAKE_OPENCODE_DROP_BUSY" : "FAKE_OPENCODE_DROP_EVENTS_IN_TURN"]: "1" } : {}),
      ...(busy ? { FAKE_OPENCODE_GATED_BUSY: "1" } : {}),
      ...(refused ? { FAKE_OPENCODE_REJECT_PROMPT: "1" } : {}),
      ...(late ? { FAKE_OPENCODE_GATED_LATE_ANSWER: "1" } : {}),
      ...(earlyIdle ? { FAKE_OPENCODE_GATED_EARLY_IDLE: "1" } : {}),
      ...(earlyStreamError ? { FAKE_OPENCODE_EARLY_STREAM_ERROR: "1" } : {}),
      ...(omitRecoveredAnswer ? { FAKE_OPENCODE_OMIT_RECOVERED_ANSWER: "1" } : {}),
      ...(holdStatus ? { FAKE_OPENCODE_HOLD_STATUS: "1" } : {}),
      ...(gatedAbort ? { FAKE_OPENCODE_GATED_ABORT: "1" } : {}),
      ...(abortTail ? { FAKE_OPENCODE_ABORT_TAIL: "1" } : {}),
      ...(closeTail ? { FAKE_OPENCODE_CLOSE_TAIL: "1" } : {}),
      ...(dropPromptReply ? { FAKE_OPENCODE_DROP_PROMPT_REPLY: "1" } : {}),
      ...(abortRefused ? { FAKE_OPENCODE_ABORT_REFUSED: "1" } : {}),
      ...(statusRefused ? { FAKE_OPENCODE_STATUS_REFUSED: "1" } : {}),
      ...(ignoreAbort ? { FAKE_OPENCODE_IGNORE_ABORT: "1" } : {}),
      ...(streamingMessages ? { FAKE_OPENCODE_STREAM_MESSAGES: "1" } : {}),
      ...(staleStreamCut ? { FAKE_OPENCODE_STALE_STREAM_CUT: "1" } : {}),
      FAKE_OPENCODE_STATUS_FAILURES: String(statusFailures),
      FAKE_OPENCODE_MESSAGE_FAILURES: String(messageFailures),
      FAKE_OPENCODE_GATE_HISTORY: String(gateHistory),
    } },
    fetch: async () => {
      sent++;
      providerStarted.resolve();
      if (busy) await answer.promise;
      return new Response([
        { type: "response.output_text.delta", item_id: "m1", output_index: 0, content_index: 0, delta: "Done." },
        { type: cut ? "response.incomplete" : "response.completed", response: {
          id: "r1", object: "response", usage: { input_tokens: 12, output_tokens: 3 },
          ...(cut ? { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } : { status: "completed" }),
        } },
      ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    },
    log: (message) => {
      logs.push(message);
      if (message === "opencode: an event that is not JSON was skipped") markers.shift()?.resolve();
    },
  };
  const io = {
    writer,
    models: {
      beforeRequest: async () => ({ turn: ++admitted }),
      afterRequest: async (_usage, ticket) => void booked.push(ticket),
    },
    signal: abort.signal,
    onEvent(event) {
      if (throwOnText && event.type === "text") throw new Error("fixture rejected a recovered delta");
      events.push(event);
    },
  };
  let drive;
  if (abortRefused || ignoreAbort) {
    // Use the real drive's door to queue input while the first turn still owns the child.
    drive = await openDrive({ ...io, live: io.onEvent });
    await drive.submit({ id: "first", kind: "prompt", text: "Answer once." });
    const harness = openCodeHarness({
      ...adapterOptions,
      dir, tools: [], hooks: io.models, contextWindow: 272_000,
      command: { ...adapterOptions.standIn, args: [...adapterOptions.standIn.args, "serve", "--hostname", "127.0.0.1", "--port", "0"] },
    });
    const running = harness.drive(drive);
    running.catch(() => {});
    session = { turnEnd: () => running, close: () => running.catch(() => {}) };
  } else {
    session = await openCodeAdapter(adapterOptions).open({ key: "turn-order", label: "turn", system: [], tools: [], context: "fresh" }, io);
    await session.send("Answer once.");
  }
  const requests = () => wholeLines(readFileSync(trace, "utf8")).map((line) => JSON.parse(line));
  return {
    abort, events, logs, answer, status: status.promise, messages: messages.promise, idleDelivered: secondMarker.promise, session,
    abortRequest: abortRequest.promise, history: history.promise, providerStarted: providerStarted.promise, bodyParts: bodyParts.map(({ promise }) => promise),
    drive, writer, childPid: () => requests()[0].pid,
    async recordCloseTail() {
      (await recordTail.promise)();
      (await tailRecorded.promise)();
    },
    async transcript() { return transcriptOf(foldSession(writer.key, await writer.read())).map(({ data }) => data); },
    async mirror() { return journalRecords(foldSession(writer.key, await writer.read()), SYNC_STREAM).map(({ data }) => data); },
    async heldReply() {
      const [reply] = await Promise.all([prompt.promise, firstMarker.promise]);
      return reply;
    },
    async heldLateStream() {
      const [resume] = await Promise.all([lateStream.promise, secondMarker.promise]);
      return resume;
    },
    async afterAcceptance() {
      const [release] = await Promise.all([afterAccept.promise, accepted.promise]);
      return release;
    },
    async afterNoise() {
      const [release] = await Promise.all([routing.promise, firstMarker.promise]);
      return release;
    },
    async heldReadBack() {
      const [release] = await Promise.all([messages.promise, secondMarker.promise]);
      return release;
    },
    paid() { return { sent, admitted, booked: booked.map(({ turn }) => turn) }; },
    historyReads() { return requests().filter(({ method, path }) => method === "POST" && path === "/sync/history").length; },
    aborts() { return requests().filter(({ method, path }) => method === "POST" && /^\/session\/[^/]+\/abort$/.test(path)).length; },
    prompts() { return requests().filter(({ method, path }) => method === "POST" && /^\/session\/[^/]+\/prompt_async$/.test(path)).length; },
    reads() {
      const gets = requests().filter(({ method }) => method === "GET");
      return {
        status: gets.filter(({ path }) => path === "/session/status").length,
        messages: gets.filter(({ path }) => /^\/session\/[^/]+\/message$/.test(path)).length,
      };
    },
  };
}

const onePayment = { sent: 1, admitted: 1, booked: [1] };
const noReads = { status: 0, messages: 0 };
const endWithin = (s) => Promise.race([
  s.session.turnEnd(),
  new Promise((resolve) => AbortSignal.timeout(7_000).addEventListener("abort", () => resolve("no turn end"), { once: true })),
]);

function watchdogClock(t) {
  const schedule = globalThis.setTimeout;
  const cancel = globalThis.clearTimeout;
  const pending = new Map();
  const observers = new Map();
  let now = 0;
  let arms = 0;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms !== 30_000) return schedule(fn, ms, ...args);
    const handle = schedule(() => {}, 60_000);
    pending.set(handle, { due: now + ms, fire: () => fn(...args) });
    arms++;
    observers.get(arms)?.();
    return handle;
  });
  t.mock.method(globalThis, "clearTimeout", (handle) => {
    pending.delete(handle);
    cancel(handle);
  });
  t.after(() => { for (const handle of pending.keys()) cancel(handle); });
  return {
    get arms() { return arms; },
    async until(count) {
      if (arms < count) await new Promise((resolve) => observers.set(count, resolve));
    },
    advance(ms) {
      now += ms;
      for (const [handle, timer] of pending) {
        if (timer.due > now) continue;
        pending.delete(handle);
        cancel(handle);
        timer.fire();
      }
    },
  };
}

test("a completed prompt is recovered when the stream reconnects before the prompt reply", options, async (t) => {
  const s = await start(t, { reconnect: true });
  const reply = await s.heldReply();
  assert.deepEqual(s.paid(), onePayment, "the answer completed before the prompt reply was released");
  assert.deepEqual(s.events, [], "the original event stream missed the answer");
  assert.deepEqual(s.reads(), noReads);
  reply();
  assert.deepEqual(await endWithin(s), completed);
  assert.deepEqual(s.events, completedEvents);
  assert.deepEqual(s.reads(), { status: 1, messages: 1 });
  assert.deepEqual(s.paid(), onePayment);
});

test("managed close keeps the OpenCode history recorded before child disposal", options, async (t) => {
  const s = await start(t, { busy: true, gateHistory: 3, closeTail: true });
  await s.providerStarted;
  await s.recordCloseTail();
  const pid = s.childPid();
  const tail = async () => (await s.mirror()).filter(({ data }) => data.part?.id === "close-tail").map(({ data }) => data.part.text);
  assert.deepEqual(await tail(), []);
  const kill = process.kill;
  const signals = t.mock.method(process, "kill", (target, signal) => kill.call(process, target, signal));
  const closing = s.session.close();
  const release = await Promise.race([s.history, closing.then(() => undefined)]);
  if (release) {
    process.kill(pid, 0);
    release();
  }
  await closing;
  assert.equal(signals.mock.calls.filter(({ arguments: args }) => args[0] === -pid && args[1] === "SIGKILL").length, 1);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.deepEqual(await tail(), ["Kept on close."]);
  assert.equal(typeof release, "function");
  assert.equal((await s.transcript()).filter((entry) => entry.type === "turn").length, 0);
});

for (const preparationStarted of [false, true]) {
  const when = preparationStarted ? "being prepared" : "queued";
  test(`managed close keeps ordinary journal records ${when} at halt`, options, async (t) => {
    const appends = t.mock.method(NativeJournal.prototype, "append");
    const s = await start(t, { busy: true, gateHistory: 3, closeTail: true });
    await s.providerStarted;
    await s.recordCloseTail();
    const journal = appends.mock.calls.find(({ arguments: args }) => args[0] === SYNC_STREAM).this;
    const queued = { type: "message", role: "assistant", text: "Queued before close." };
    const during = { type: "message", role: "assistant", text: "Queued during close." };
    assert.equal(journal.message(queued), true);
    if (preparationStarted) await Promise.resolve(); // Let the pump take the batch and begin preparing its records.
    const closing = s.session.close();
    const release = await Promise.race([s.history, closing.then(() => undefined)]);
    assert.equal(typeof release, "function");
    journal.message(during);
    release();
    await closing;
    assert.deepEqual({
      transcript: await s.transcript(),
      tail: (await s.mirror()).filter(({ data }) => data.part?.id === "close-tail").map(({ data }) => data.part.text),
    }, { transcript: [queued, during], tail: ["Kept on close."] });
    assert.equal(journal.poisoned, undefined);
  });
}

test("managed close expires while the OpenCode history reply is held", options, async (t) => {
  const s = await start(t, { busy: true, gateHistory: 3, closeTail: true });
  await s.providerStarted;
  await s.recordCloseTail();
  const pid = s.childPid();
  const before = await s.mirror();
  const kill = process.kill;
  const signals = t.mock.method(process, "kill", (target, signal) => kill.call(process, target, signal));
  const started = performance.now();
  const closing = s.session.close();
  const release = await Promise.race([s.history, closing.then(() => undefined)]);
  assert.equal(typeof release, "function");
  await closing;
  assert.ok(performance.now() - started < INTERRUPT_MS + 1_500, "close returns within the history deadline plus cleanup tolerance");
  assert.equal(signals.mock.calls.filter(({ arguments: args }) => args[0] === -pid && args[1] === "SIGKILL").length, 1);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  release();
  assert.deepEqual(await s.mirror(), before);
});

test("the close deadline kills OpenCode while the journal writer is held", options, async (t) => {
  const s = await start(t, { busy: true });
  await s.providerStarted;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const append = s.writer.append;
  t.mock.method(s.writer, "append", async (rows) => {
    if (rows.some((row) => row.data?.input?.streams?.transcript?.entries.some((entry) => entry.data?.type === "turn"))) {
      entered.resolve();
      await release.promise;
    }
    return append.call(s.writer, rows);
  });
  t.after(() => release.resolve());
  s.answer.resolve();
  await entered.promise;

  const pid = s.childPid();
  const kill = process.kill;
  const signals = t.mock.method(process, "kill", (target, signal) => kill.call(process, target, signal));
  const kills = () => signals.mock.calls.filter(({ arguments: args }) => args[0] === -pid && args[1] === "SIGKILL").length;
  const timeout = AbortSignal.timeout;
  const expiry = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms) => ms === INTERRUPT_MS ? expiry.signal : timeout(ms));
  const closing = s.session.close();
  try {
    process.kill(pid, 0);
    assert.equal(kills(), 0);
    expiry.abort();
    assert.equal(kills(), 1, "the child stops even while the turn is waiting for the store");
  } finally {
    release.resolve();
    await closing;
  }
  assert.equal(kills(), 1, "drive cleanup does not kill a second time");
});

test("a hard owner fence cancels managed close while the history reply is held", options, async (t) => {
  const s = await start(t, { busy: true, gateHistory: 3, closeTail: true });
  await s.providerStarted;
  await s.recordCloseTail();
  const before = await s.mirror();
  const pid = s.childPid();
  const kill = process.kill;
  const signals = t.mock.method(process, "kill", (target, signal) => kill.call(process, target, signal));
  const closing = s.session.close();
  const release = await Promise.race([s.history, closing.then(() => undefined)]);
  assert.equal(typeof release, "function");
  s.abort.abort(new Error("claim fenced"));
  assert.ok(signals.mock.calls.some(({ arguments: args }) => args[0] === -pid && args[1] === "SIGKILL"));
  release();
  await closing;
  assert.deepEqual(await s.mirror(), before);
});

test("a confirmed stop mirrors the aborted answer before interrupt returns", options, async (t) => {
  const s = await start(t, { busy: true, gatedAbort: true, gateHistory: 3, abortTail: true });
  await s.providerStarted;
  const interrupt = s.session.interrupt();
  const gates = await Promise.race([Promise.all([s.abortRequest, s.history]), interrupt]);
  assert.ok(gates, "the first history snapshot and abort POST must overlap");
  const [releaseAbort, releaseSnapshot] = gates;
  releaseSnapshot();
  releaseAbort();
  await interrupt;
  assert.deepEqual(await s.session.turnEnd(), { status: "interrupted" });
  assert.ok(s.events.some((event) => event.type === "text" && event.delta === "Text before idle."));
  const history = await s.mirror();
  assert.deepEqual(history.filter(({ data }) => data.info?.error?.name === "MessageAbortedError").map(({ data }) => data.info.role), ["assistant"]);
  assert.equal(history.filter(({ data }) => data.part?.text === "Text before idle.").length, 1);
  assert.equal(s.aborts(), 1);
});

test("a dropped prompt connection reports its transport failure", options, async (t) => {
  const s = await start(t, { dropPromptReply: true });
  assert.deepEqual(await endWithin(s), { status: "failed", error: "socket hang up" });
  assert.deepEqual(s.events, [{ type: "turn_end", status: "failed" }]);
  assert.equal(s.paid().sent, 0);
});

test("hard owner fence kills without waiting for a history request", options, async (t) => {
  const s = await start(t, { busy: true, gateHistory: 3 });
  await s.providerStarted;
  const pid = s.childPid();
  const kill = process.kill;
  const signals = t.mock.method(process, "kill", (target, signal) => kill.call(process, target, signal));
  s.abort.abort(new Error("claim fenced"));
  assert.ok(signals.mock.calls.some(({ arguments: args }) => args[0] === -pid && args[1] === "SIGKILL"));
  assert.equal((await endWithin(s)).status, "interrupted");
});

test("a busy catch-up waits for idle on the reopened stream", options, async (t) => {
  const s = await start(t, { reconnect: true, busy: true });
  (await s.heldReply())();
  const releaseStatus = await s.status;
  assert.deepEqual(s.reads(), { status: 1, messages: 0 });
  assert.deepEqual(s.events, []);
  releaseStatus();
  s.answer.resolve();
  assert.deepEqual(await s.session.turnEnd(), completed);
  assert.deepEqual(s.events, completedEvents);
  assert.deepEqual(s.paid(), onePayment);
});

test("a refused prompt skips the catch-up owed by a reconnect", options, async (t) => {
  const s = await start(t, { reconnect: true, refused: true });
  (await s.heldReply())();
  const end = await s.session.turnEnd();
  assert.equal(end.status, "failed");
  assert.match(end.error, /^OpenCode refused the message \(400\): .*agent hands is not configured/);
  assert.deepEqual(s.events, [{ type: "turn_end", status: "failed" }]);
  assert.deepEqual(s.reads(), noReads);
  assert.deepEqual(s.paid(), { sent: 0, admitted: 0, booked: [] });
});

test("a prompt on a continuous stream does no catch-up reads", options, async (t) => {
  const s = await start(t);
  assert.deepEqual(await s.session.turnEnd(), completed);
  assert.deepEqual(s.events, completedEvents);
  assert.deepEqual(s.reads(), noReads);
  assert.deepEqual(s.paid(), onePayment);
});

for (const refusal of [false, true]) {
  test(`a live answer before the prompt reply honors HTTP ${refusal ? "refusal" : "acceptance"}`, options, async (t) => {
    const s = await start(t, { turnRouting: refusal ? "early-refusal" : "early-accept" });
    const reply = await s.heldReply();
    assert.deepEqual(s.events, completedEvents.slice(0, 1), "the stream gave its answer while HTTP was still pending");
    assert.deepEqual(s.paid(), onePayment);
    reply();
    const outcome = await endWithin(s);
    if (refusal) {
      assert.equal(outcome.status, "failed");
      assert.match(outcome.error, /^OpenCode refused the message \(400\): .*prompt refused/);
      assert.deepEqual(s.events, [completedEvents[0], { type: "turn_end", status: "failed" }]);
    } else {
      assert.deepEqual(outcome, completed);
      assert.deepEqual(s.events, completedEvents);
      assert.deepEqual((await s.transcript()).slice(-2), [{ type: "message", role: "assistant", text: "Done." }, { type: "turn", status: "completed" }]);
    }
    assert.deepEqual((await s.transcript()).filter((row) => row.type === "turn").map((row) => row.status), [outcome.status]);
    assert.deepEqual(s.reads(), noReads);
    assert.equal(s.prompts(), 1);
    assert.deepEqual(s.paid(), onePayment);
  });
}

test("quiet idle and foreign-session activity leave the accepted turn open for its own answer", options, async (t) => {
  const s = await start(t, { turnRouting: "quiet-and-foreign" });
  (await s.afterAcceptance())();
  const begin = await s.afterNoise();
  assert.deepEqual(s.events, []);
  assert.deepEqual(s.paid(), { sent: 0, admitted: 0, booked: [] });
  begin();
  assert.deepEqual(await endWithin(s), completed);
  assert.deepEqual(s.events, completedEvents);
  assert.deepEqual((await s.transcript()).slice(-2), [{ type: "message", role: "assistant", text: "Done." }, { type: "turn", status: "completed" }]);
  assert.deepEqual(s.reads(), noReads);
  assert.equal(s.prompts(), 1);
  assert.deepEqual(s.paid(), onePayment);
});

test("a live answer during a held message read-back appears once", options, async (t) => {
  const s = await start(t, { reconnect: true, turnRouting: "live-during-read" });
  (await s.heldReply())();
  const reply = await s.heldReadBack();
  assert.deepEqual(s.events, completedEvents.slice(0, 1), "the live answer arrived before its read-back");
  assert.deepEqual(s.reads(), { status: 1, messages: 1 });
  reply();
  assert.deepEqual(await endWithin(s), completed);
  assert.deepEqual(s.events, completedEvents);
  const rows = await s.transcript();
  assert.deepEqual(rows.slice(-2), [{ type: "message", role: "assistant", text: "Done." }, { type: "turn", status: "completed" }]);
  assert.deepEqual(rows.filter((row) => row.type === "turn"), [{ type: "turn", status: "completed" }]);
  assert.deepEqual(s.reads(), { status: 1, messages: 1 });
  assert.equal(s.prompts(), 1);
  assert.deepEqual(s.paid(), onePayment);
});

test("an answer replayed on the stream after catch-up emits no second text or end", options, async (t) => {
  const s = await start(t, { reconnect: true, late: true });
  (await s.heldReply())();
  const resumeMirror = await s.heldLateStream();
  assert.deepEqual(s.events, completedEvents.slice(0, 1));
  resumeMirror();
  assert.deepEqual(await s.session.turnEnd(), completed);
  assert.deepEqual(s.events, completedEvents);
  assert.deepEqual(s.reads(), { status: 1, messages: 1 });
  assert.deepEqual(s.paid(), onePayment);
});

test("a stop does not wait for the catch-up status reply", options, async (t) => {
  const s = await start(t, { reconnect: true, busy: true });
  (await s.heldReply())();
  await s.status;
  s.abort.abort(new Error("stopped"));
  assert.equal((await s.session.turnEnd()).status, "interrupted");
  assert.deepEqual(s.reads(), { status: 1, messages: 0 });
});

test("a stream end before the prompt reply still journals the recovered answer", options, async (t) => {
  const s = await start(t, { reconnect: true, earlyIdle: true });
  (await s.heldReply())();
  const resumeRead = await Promise.race([s.messages, s.session.turnEnd().then(() => undefined)]);
  resumeRead?.();
  assert.deepEqual(await endWithin(s), completed);
  assert.deepEqual((await s.transcript()).slice(-2), [{ type: "message", role: "assistant", text: "Done." }, { type: "turn", status: "completed" }]);
  assert.deepEqual(s.events, completedEvents);
  assert.deepEqual(s.reads(), { status: 1, messages: 1 });
});

test("idle delivered during a stale busy read prompts a fresh status read", options, async (t) => {
  const s = await start(t, { reconnect: true, busy: true, staleBusy: true });
  (await s.heldReply())();
  const releaseStatus = await s.status;
  s.answer.resolve();
  await s.idleDelivered;
  releaseStatus();
  assert.deepEqual(await endWithin(s), completed);
  assert.deepEqual(s.events, completedEvents);
  assert.deepEqual(s.reads(), { status: 2, messages: 1 });
});

test("an explicit status refusal confirms abort before failing the busy turn", options, async (t) => {
  const s = await start(t, { reconnect: true, busy: true, statusRefused: true, gatedAbort: true });
  (await s.heldReply())();
  const releaseAbort = await Promise.race([s.abortRequest, endWithin(s).then(() => undefined)]);
  assert.equal(typeof releaseAbort, "function", "the abort must reach OpenCode before the turn ends");
  assert.deepEqual(s.events, []);
  releaseAbort();
  assert.deepEqual(await endWithin(s), { status: "failed", error: "OpenCode refused to read its session after reconnecting (403)" });
  assert.equal(s.aborts(), 1);
});

test("a transient catch-up message read failure is retried without resending the prompt", options, async (t) => {
  const s = await start(t, { reconnect: true, messageFailures: 2 });
  (await s.heldReply())();
  assert.deepEqual(await endWithin(s), completed);
  assert.deepEqual(s.reads(), { status: 1, messages: 3 });
  assert.deepEqual(s.paid(), onePayment);
});

test("an exception while delivering a recovered delta is handled", options, async (t) => {
  const s = await start(t, { reconnect: true, throwOnText: true });
  (await s.heldReply())();
  assert.deepEqual(await endWithin(s), { status: "interrupted" });
  assert.ok(s.logs.includes("opencode: event stream catch-up failed"));
  assert.ok(s.logs.every((message) => !message.includes("fixture rejected a recovered delta")));
});

for (const statusFailures of [1, 3]) {
  test(`catch-up completes after ${statusFailures} transient status failures`, options, async (t) => {
    const s = await start(t, { reconnect: true, statusFailures });
    (await s.heldReply())();
    assert.deepEqual(await endWithin(s), completed);
    assert.deepEqual(s.reads(), { status: statusFailures + 1, messages: 1 });
    assert.equal(s.aborts(), 0);
  });
}

test("a stream error before acceptance survives a successful read-back", options, async (t) => {
  const s = await start(t, { reconnect: true, earlyIdle: true, earlyStreamError: true });
  (await s.heldReply())();
  const resumeRead = await Promise.race([s.messages, s.session.turnEnd().then(() => undefined)]);
  resumeRead?.();
  const failed = { status: "failed", error: "503 stream refused" };
  assert.deepEqual(await endWithin(s), failed);
  assert.deepEqual((await s.transcript()).at(-1), { type: "turn", ...failed });
  assert.deepEqual(s.events, [{ type: "text", delta: "Done." }, { type: "turn_end", status: "failed" }]);
});

test("an output cut in read-back survives a completed stream end before acceptance", options, async (t) => {
  const s = await start(t, { reconnect: true, earlyIdle: true, cut: true });
  (await s.heldReply())();
  const resumeRead = await Promise.race([s.messages, s.session.turnEnd().then(() => undefined)]);
  resumeRead?.();
  assert.deepEqual(await endWithin(s), completed);
  const end = { status: "completed", stopReason: "length", outputTokens: 3 };
  assert.deepEqual((await s.transcript()).at(-1), { type: "turn", ...end });
  assert.deepEqual(s.events, [{ type: "text", delta: "Done." }, { type: "turn_end", ...end }]);
});

test("an unfinished read-back uses the stream end held before acceptance", options, async (t) => {
  const s = await start(t, { reconnect: true, earlyIdle: true, omitRecoveredAnswer: true });
  (await s.heldReply())();
  (await s.messages)();
  assert.deepEqual(await endWithin(s), completed);
  assert.deepEqual(s.events, [{ type: "turn_end", status: "completed" }]);
});

test("a hung catch-up GET times out and a fresh read recovers the turn", options, async (t) => {
  const s = await start(t, { reconnect: true, holdStatus: true });
  const clock = watchdogClock(t);
  (await s.heldReply())();
  await s.status;
  await clock.until(1);
  clock.advance(30_000);
  assert.deepEqual(await endWithin(s), completed);
  assert.deepEqual(s.reads(), { status: 2, messages: 1 });
  assert.equal(s.aborts(), 0);
});

test("a refused abort stops the child once and leaves the next prompt queued", options, async (t) => {
  const s = await start(t, { reconnect: true, busy: true, statusRefused: true, gatedAbort: true, abortRefused: true, gateHistory: 3 });
  (await s.heldReply())();
  const resumeAbort = await Promise.race([s.abortRequest, endWithin(s).then(() => undefined)]);
  assert.equal(typeof resumeAbort, "function");
  const pid = s.childPid();
  const kill = process.kill;
  const signals = t.mock.method(process, "kill", (target, signal) => kill.call(process, target, signal));
  await s.drive.submit({ id: "next", kind: "prompt", text: "Stay queued." });
  resumeAbort();
  const releaseHistory = await s.history;
  assert.equal(process.kill(pid, 0), true, "the child must still be alive while the final history response is held");
  releaseHistory();
  assert.equal(await endWithin(s), undefined);
  assert.deepEqual((await s.transcript()).filter((entry) => entry.type === "turn"), [
    { type: "turn", status: "failed", error: "OpenCode refused to read its session after reconnecting (403)" },
  ]);
  assert.ok((await s.mirror()).some((event) => event.data.part?.id === "pre-kill-text"));
  assert.equal(s.aborts(), 1);
  assert.equal(s.prompts(), 1);
  assert.deepEqual(s.drive.pending().map(({ id }) => id), ["next"]);
  assert.equal(signals.mock.calls.filter(({ arguments: args }) => args[0] === -pid && args[1] === "SIGKILL").length, 1);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("an abort acknowledgement without idle retires the child before another prompt", options, async (t) => {
  const s = await start(t, { reconnect: true, busy: true, statusRefused: true, gatedAbort: true, ignoreAbort: true, gateHistory: 3, abortTail: true });
  (await s.heldReply())();
  const [release, releaseSnapshot] = await Promise.all([s.abortRequest, s.history]);
  await s.drive.submit({ id: "next", kind: "prompt", text: "Stay queued." });
  releaseSnapshot();
  release();
  assert.equal(await endWithin(s), undefined);
  assert.equal(s.prompts(), 1);
  assert.equal(s.aborts(), 1);
  assert.deepEqual(s.drive.pending().map(({ id }) => id), ["next"]);
  assert.throws(() => process.kill(s.childPid(), 0), { code: "ESRCH" });
  assert.deepEqual((await s.mirror()).filter(({ data }) => data.info?.finish === "stop").map(({ data }) => data.info.role), ["assistant"]);
});

test("a normal finished read-back clears a stale stream cut", options, async (t) => {
  const s = await start(t, { reconnect: true, earlyIdle: true, staleStreamCut: true });
  (await s.heldReply())();
  (await s.messages)();
  assert.deepEqual(await endWithin(s), completed);
  assert.deepEqual(s.events, completedEvents);
  assert.deepEqual((await s.transcript()).at(-1), { type: "turn", status: "completed" });
});

test("progress keeps one healthy catch-up body open past the inactivity window", options, async (t) => {
  const s = await start(t, { reconnect: true, streamingMessages: true });
  const clock = watchdogClock(t);
  (await s.heldReply())();
  await clock.until(5); // Status start, headers, body, then message start and headers.
  for (const part of s.bodyParts.slice(0, 2)) {
    const release = await part;
    const last = clock.arms;
    clock.advance(20_000);
    release();
    await clock.until(last + 1);
  }
  clock.advance(20_000);
  (await s.bodyParts[2])();
  assert.deepEqual(await endWithin(s), completed);
  assert.deepEqual(s.reads(), { status: 1, messages: 1 });
  assert.equal(s.aborts(), 0);
});
