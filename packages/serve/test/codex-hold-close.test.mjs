// A run holding between turns for its Codex clients (spec.attached) whose session closes under the hold with a message
// queued: the run ends as a closed session ends, and the queued message is never sent on the closed session
// (adapter-loop.ts holdForClients, afterHold). Driven from the real adapter loop, the harness's close in the test's hand.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WebSocket } from "ws";
import { Harness } from "@earendil-works/pi-durable";
import { ClaudeAttachHub } from "@parcha/agentrun-harness-claude";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { startRunFront } from "../dist/runner/codex-run-front.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { HOLD_TURN, KINDS } from "../dist/runner/journal-kinds.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

const hooks = { beforeIntent: async () => {}, beforeResult: async () => {} };

test("the session closing under a hold with a message queued ends the run, and the message is never sent on it", { timeout: 30_000 }, async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "owner", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  // The harness's close, the test's: every reader of `harness.closed` waits on this one.
  const closed = Promise.withResolvers();
  const open = Harness.open;
  t.mock.method(Harness, "open", async (...args) => {
    const harness = await open(...args);
    t.mock.method(harness.closed, "then", (yes, no) => closed.promise.then(yes, no));
    return harness;
  });
  const sends = [];
  const holding = Promise.withResolvers();
  const adapter = {
    id: "held-cli", check: () => [],
    async open(_spec, io) {
      return {
        state: "new",
        async send(text) {
          sends.push(text);
          io.onEvent({ type: "text", delta: "Answer." });
          io.onEvent({ type: "turn_end", status: "completed" });
        },
        async turnEnd() { return { status: "completed" }; },
        async interrupt() {}, async close() {},
      };
    },
  };
  const loop = createAdapterLoop(() => ({
    adapter, record: "loop", hooks, input: "Job", agentId: "agent-1",
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    runCap: { capUsd: () => undefined, modelOf() {} },
    // A client attached: the run holds between turns, and says when it first looks.
    attached: { held: () => (holding.resolve(), true), used: () => {} },
    endPatch: async () => ({ costUsd: 0, metrics: {} }),
  }), { now: () => T0 })({
    journal: () => journal, signal: new AbortController().signal, delivered: Promise.resolve(),
    flush: () => store.flush(), redact: heldRedactor((text) => text),
  });
  t.mock.method(console, "warn", () => {});
  const ended = loop.start(claim);
  await holding.promise;
  // A message comes for the run's next turn, and its session closes before the hold looks again.
  await loop.command({ id: "cmd-1", kind: "steer", body: { text: "queued", answers: false } });
  closed.resolve();
  await ended;
  assert.deepEqual(sends, ["Job"], "nothing sent on the closed session");
  const row = await store.runs.get("run-1");
  assert.notEqual(row.status, "completed", `a closed session is no answer: ${row.state}/${row.status}`);
});

test("a run started with no input that holds for its first client runs no learned workflow first: it waits for the client", { timeout: 30_000 }, async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "owner", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const sends = [];
  const adapter = {
    id: "held-cli", check: () => [],
    async open(_spec, io) {
      return {
        state: "new",
        async send(text) {
          sends.push(text);
          io.onEvent({ type: "turn_end", status: "completed" });
        },
        async turnEnd() { return { status: "completed" }; },
        async interrupt() {}, async close() {},
      };
    },
  };
  const looks = [];
  const ran = [];
  const workflow = { name: "learned_workflow", description: "Run a learned workflow.", inputSchema: { type: "object" }, replay: "safe", call: async () => (ran.push("workflow"), { text: "Answered by the workflow." }) };
  const loop = createAdapterLoop(() => ({
    adapter, record: "loop", hooks, input: "", agentId: "agent-1",
    session: { key: "root", label: "root", system: [], tools: [workflow], context: "fresh" },
    runCap: { capUsd: () => undefined, modelOf() {} },
    // A promoted workflow that would fit, were there a job: a blank start has none until its client's message.
    workflowFirst: { name: "answer", digest: "d1", revision: "r1", input: {} },
    // The first look holds, the next lets go: no client comes.
    attached: { held: () => (looks.push(Date.now()), looks.length === 1), used: () => {} },
    endPatch: async () => ({ costUsd: 0, metrics: {} }),
  }), { now: () => T0 })({
    journal: () => journal, signal: new AbortController().signal, delivered: Promise.resolve(),
    flush: () => store.flush(), redact: heldRedactor((text) => text),
  });
  t.mock.method(console, "warn", () => {});
  await loop.start(claim);
  assert.deepEqual(ran, [], "no learned workflow ran");
  assert.ok(looks.length >= 1, "it held for its first client");
  assert.deepEqual(sends, [], "nothing sent, no workflow's handback among it");
  const kinds = (await journal.entries?.()) ?? [];
  assert.equal(JSON.stringify(kinds).includes("workflow_first"), false);
});

test("a turn cut at its output limit while a client is attached goes on at once, with no client message: the run holds only once the turn is done", { timeout: 30_000 }, async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "owner", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const events = [];
  const adapter = {
    id: "held-cli", check: () => [],
    async open(_spec, io) {
      let sent = 0;
      return {
        state: "new",
        async send(text, opts) {
          events.push(`send ${opts?.id?.startsWith("agentrun:output-continue") ? "continue" : text}`);
          io.onEvent({ type: "text", delta: "Part of it." });
          // The first turn stops at its output limit; the next ends of its own accord.
          io.onEvent({ type: "turn_end", status: "completed", ...(sent++ === 0 ? { stopReason: "length" } : {}) });
        },
        async turnEnd() { return { status: "completed" }; },
        async interrupt() {}, async close() {},
      };
    },
  };
  let looks = 0;
  const loop = createAdapterLoop(() => ({
    adapter, record: "loop", hooks, input: "Job", agentId: "agent-1",
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    // A client attached: held for two looks, then gone.
    attached: { held: () => (events.push("look"), ++looks <= 2), used: () => {} },
    endPatch: async () => ({ costUsd: 0, metrics: {} }),
  }), { now: () => T0 })({
    journal: () => journal, signal: new AbortController().signal, delivered: Promise.resolve(),
    flush: () => store.flush(), redact: heldRedactor((text) => text),
  });
  t.mock.method(console, "warn", () => {});
  await loop.start(claim);
  assert.deepEqual(events.slice(0, 2), ["send Job", "send continue"], `the continuation before any hold: ${JSON.stringify(events)}`);
  assert.ok(events.includes("look"), "held once the turn was done");
});

/** A loop whose session says what `answers` give, turn by turn, with a client attached that holds for `looks` looks. */
async function correctiveRun(t, answers, more = {}) {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "owner", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const events = [];
  const adapter = {
    id: "held-cli", check: () => [],
    async open(_spec, io) {
      let sent = 0;
      return {
        state: "new",
        async send() {
          events.push("send");
          const said = answers[Math.min(sent++, answers.length - 1)];
          if (said) io.onEvent({ type: "text", delta: said });
          io.onEvent({ type: "turn_end", status: "completed" });
        },
        async turnEnd() { return { status: "completed" }; },
        async interrupt() {}, async close() {},
      };
    },
  };
  let looks = 0;
  const loop = createAdapterLoop(() => ({
    adapter, record: "loop", hooks, input: "Job", agentId: "agent-1",
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    attached: { held: () => (events.push("look"), ++looks <= 2), used: () => {} },
    endPatch: async () => ({ costUsd: 0, metrics: {} }),
    ...more,
  }), { now: () => T0 })({
    journal: () => journal, signal: new AbortController().signal, delivered: Promise.resolve(),
    flush: () => store.flush(), redact: heldRedactor((text) => text),
  });
  t.mock.method(console, "warn", () => {});
  await loop.start(claim);
  return events;
}

test("a turn that says nothing while a client is attached is asked to go on at once, with no client message: the run holds only after", { timeout: 30_000 }, async (t) => {
  const events = await correctiveRun(t, ["", "The answer."]);
  assert.deepEqual(events.slice(0, 2), ["send", "send"], `the continue before any hold: ${JSON.stringify(events)}`);
  assert.ok(events.includes("look"));
});

test("an answer that misses its output schema while a client is attached is asked again at once, with no client message: the run holds only after", { timeout: 30_000 }, async (t) => {
  const events = await correctiveRun(t, ["Not json at all.", '```json\n{"ok": true}\n```'], { outputSchema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } } });
  assert.deepEqual(events.slice(0, 2), ["send", "send"], `the schema's retry before any hold: ${JSON.stringify(events)}`);
  assert.ok(events.includes("look"));
});

test("a kernel fault that closes the session while the run holds after a client's interrupt runs a pass again, as after a completed turn's hold", { timeout: 30_000 }, async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "owner", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const closed = Promise.withResolvers();
  const open = Harness.open;
  t.mock.method(Harness, "open", async (...args) => {
    const harness = await open(...args);
    t.mock.method(harness.closed, "then", (yes, no) => closed.promise.then(yes, no));
    return harness;
  });
  let opens = 0;
  let tools;
  const adapter = {
    id: "held-cli", check: () => [],
    async open(spec, io) {
      opens += 1;
      tools = spec.tools;
      return {
        state: "new",
        async send() {
          io.onEvent({ type: "turn_end", status: "interrupted" });
        },
        async turnEnd() { return { status: "interrupted" }; },
        async interrupt() {}, async close() {},
      };
    },
  };
  const lookup = { name: "lookup", description: "Look it up.", inputSchema: { type: "object" }, replay: "safe", call: async () => ({ text: "found" }) };
  let faulted = false;
  let looks = 0;
  const loop = createAdapterLoop(() => ({
    adapter, record: "loop", input: "Job", agentId: "agent-1",
    hooks: { beforeIntent: async () => {}, beforeResult: async () => { if (!faulted) { faulted = true; throw new Error("the kernel's fault"); } } },
    session: { key: "root", label: "root", system: [], tools: [lookup], context: "fresh" },
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    // A client attached after its interrupt: at the hold's first look (the second: the first is the loop's, before the turn's
    // end, that its clients hold it), a call of the session's faults and the session closes.
    attached: {
      held: () => {
        looks += 1;
        if (looks === 2) void tools.find((tool) => tool.name === "lookup").call({}, { callId: "call-1", signal: new AbortController().signal }).catch(() => {}).then(() => closed.resolve());
        return looks <= 4;
      },
      used: () => {},
    },
    endPatch: async () => ({ costUsd: 0, metrics: {} }),
  }), { now: () => T0 })({
    // A journal each pass, as the runner hands one.
    journal: () => store.journal(claim), signal: new AbortController().signal, delivered: Promise.resolve(),
    flush: () => store.flush(), redact: heldRedactor((text) => text),
  });
  t.mock.method(console, "warn", () => {});
  await loop.start(claim);
  assert.equal(faulted, true, "the session's call faulted");
  assert.equal(opens, 2, "a pass again: the session opened anew");
});

test("a message while the run holds for its clients is the run's next turn on a harness that steers too (claude-agent's): sent as its turn, under the client's id, never steered into the idle session", { timeout: 30_000 }, async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "owner", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const sends = [];
  const steers = [];
  const adapter = {
    id: "held-cli", check: () => [],
    async open(_spec, io) {
      let state = "new";
      return {
        get state() { return state; },
        async send(text, sent) {
          sends.push({ text, id: sent?.id });
          state = "idle";
          io.onEvent({ type: "text", delta: "Answer." });
          io.onEvent({ type: "turn_end", status: "completed" });
        },
        async steer(text) { steers.push(text); },
        async turnEnd() { return { status: "completed" }; },
        async interrupt() {}, async close() {},
      };
    },
  };
  // Held for the first client till its turn is sent; then it leaves.
  const looked = Promise.withResolvers();
  const loop = createAdapterLoop(() => ({
    adapter, record: "loop", hooks, input: "", agentId: "agent-1",
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    runCap: { capUsd: () => undefined, modelOf() {} },
    attached: { held: () => (looked.resolve(), sends.length === 0), used: () => {} },
    endPatch: async () => ({ costUsd: 0, metrics: {} }),
  }), { now: () => T0 })({
    journal: () => journal, signal: new AbortController().signal, delivered: Promise.resolve(),
    flush: () => store.flush(), redact: heldRedactor((text) => text),
  });
  t.mock.method(console, "warn", () => {});
  const ended = loop.start(claim);
  await looked.promise;
  // The client's message as the store writes it (its row: the take commits it).
  await loop.command(await store.command("run-1", { kind: "steer", body: { text: "from the client", message_id: "11111111-2222-4333-8444-555555555555" } }));
  await ended;
  assert.deepEqual(steers, [], "nothing steered into the idle session");
  assert.deepEqual(sends[0], { text: "from the client", id: "11111111-2222-4333-8444-555555555555" }, "its first turn, the client's, under its id");
});

/** A run with a client attached whose turn says nothing, twice: the continue is asked once, and the second silent turn's
 *  end reads the run's cap (atCap: the wrap-up's read of what was spent beside it, runCap.beside) before it holds. A
 *  message delivered inside that read, the run reading idle since its turn's end, comes in with no hold to take it. */
async function lateMessageRun(t, { steers, steerMs = 0, stopSettleMs, heldUntilPlaced = false, followUp = false, stopAtMs, abortAtMs, attached = true, endOfRun = false }) {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "owner", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const sends = [];
  const steered = [];
  const events = [];
  let looks = 0;
  let loop;
  let fired = false;
  const claimSignal = new AbortController();
  const adapter = {
    id: "held-cli", check: () => [],
    async open(_spec, io) {
      let state = "new";
      return {
        get state() { return state; },
        async send(text) {
          sends.push(text);
          state = "idle";
          io.onEvent({ type: "turn_end", status: "completed" });
        },
        ...(steers ? { async steer(text, requestId) {
          steered.push({ text, requestId });
          if (steerMs === Infinity) return new Promise(() => {});
          if (steerMs) await new Promise((resolve) => setTimeout(resolve, steerMs));
          if (!events.includes("placed")) events.push("placed");
        } } : {}),
        async turnEnd() { return { status: "completed" }; },
        async interrupt() {}, async close() {},
      };
    },
  };
  loop = createAdapterLoop(() => ({
    adapter, record: "loop", hooks, input: "Job", agentId: "agent-1",
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    runCap: {
      capUsd: () => 5, modelOf() {},
      // The second silent turn's read (the input's and the continue's turns sent): the client's message comes in inside it.
      beside: async () => {
        if (sends.length === 2 && !fired) {
          fired = true;
          const row = await store.command("run-1", { kind: "steer", body: { text: "from the client", message_id: "11111111-2222-4333-8444-555555555555" } });
          void loop.command(row).catch(() => {});
          // A follow-up that waits for the turn's end (answers: false), a person's stop, or the claim lost, as asked.
          if (followUp) void loop.command(await store.command("run-1", { kind: "steer", body: { text: "a follow-up", answers: false } })).catch(() => {});
          if (stopAtMs !== undefined) setTimeout(async () => {
            const { id } = await store.command("run-1", { kind: "stop", body: {} });
            events.push("stop");
            void loop.stop({ kind: "command", commandId: id }).catch(() => {});
          }, stopAtMs);
          if (abortAtMs !== undefined) setTimeout(() => (events.push("abort"), claimSignal.abort()), abortAtMs);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        return 0;
      },
    },
    ...(attached ? { attached: { held: () => (looks += 1, events.push("look"), heldUntilPlaced && !events.includes("placed")), used: () => events.push("hold") } } : {}),
    endPatch: async () => ({ costUsd: 0, metrics: {} }),
    ...(stopSettleMs !== undefined ? { stopSettleMs } : {}),
    // An end-of-run step (the learning lane's look-back), told how the job ended and whether a stop cut it.
    ...(endOfRun ? { endOfRun: async (input) => (events.push(`end-of-run ${input.outcome}${input.cut ? ` cut ${input.cut}` : ""}`), {}) } : {}),
  }), { now: () => T0 })({
    journal: () => journal, signal: claimSignal.signal, delivered: Promise.resolve(),
    flush: () => store.flush(), redact: heldRedactor((text) => text),
  });
  t.mock.method(console, "warn", () => {});
  // Uncaught: a loop that throws fails its row, never read as how the run ended.
  const ended = await loop.start(claim);
  return { sends, steered, looks, fired, events, ended, store };
}

test("a client's message that comes while a turn's end reads the run's cap, before the hold, is the run's next turn: never left for the run's end", { timeout: 30_000 }, async (t) => {
  const { sends, looks, fired } = await lateMessageRun(t, { steers: false });
  assert.ok(fired, "the message came inside the cap's read");
  assert.equal(sends.length, 3, `the input's turn, the continue, and the client's: ${JSON.stringify(sends)}`);
  assert.equal(sends[2], "from the client");
  assert.ok(looks >= 1, "the run holds for its clients after the client's turn");
});

test("on a harness that steers too (claude-agent's), a message steered into the session while a turn's end reads the cap is waited on before the hold, never a turn the run's end leaves running", { timeout: 30_000 }, async (t) => {
  const { sends, steered, looks, fired } = await lateMessageRun(t, { steers: true });
  assert.ok(fired, "the message came inside the cap's read");
  // Placed in the session, the run reading idle; placed again under its one request id while the model has not taken it
  // (cliSteerAnswered: the session writes it once).
  assert.ok(steered.length >= 1, "placed in the session");
  assert.deepEqual([...new Set(steered.map((one) => `${one.text}/${one.requestId}`))], [`from the client/${steered[0].requestId}`]);
  assert.equal(sends.length, 2, JSON.stringify(sends));
  assert.ok(looks >= 1, "its answer waited on, the run then holds for its clients, never ending past it");
});

test("a steer whose placing began inside the cap's read and ends after it is waited for: its answer before the hold, never a hold that ends the run under it", { timeout: 30_000 }, async (t) => {
  // Placed in 200 ms: the cap's read is over 50 ms after the message came in, so its steer is still being placed then.
  const { steered, events, fired } = await lateMessageRun(t, { steers: true, steerMs: 200 });
  assert.ok(fired, "the message came inside the cap's read");
  assert.ok(steered.length >= 1, "placed in the session");
  const placedAt = events.indexOf("placed");
  assert.ok(placedAt !== -1, JSON.stringify(events));
  assert.ok(events.lastIndexOf("look") > placedAt, `the run holds after the steer is placed and answered, not before: ${JSON.stringify(events)}`);
});

test("a steer whose placing never ends holds the run no longer than a stop's settle bound: it goes on to its hold and its end", { timeout: 30_000 }, async (t) => {
  const started = Date.now();
  const { steered, events, fired, ended } = await lateMessageRun(t, { steers: true, steerMs: Infinity, stopSettleMs: 300 });
  assert.ok(fired, "the message came inside the cap's read");
  assert.equal(steered.length, 1, "placed once, never answered");
  assert.ok(events.includes("hold"), `the run held, then ended: ${JSON.stringify(events)}`);
  // The fake model's turns end with no text, so the run's own end is one without an answer: not thrown, not left
  // interrupted for another claim.
  assert.deepEqual([ended?.state, ended?.error?.cause], ["failed", "no_answer"], JSON.stringify(ended));
  assert.ok(Date.now() - started < 10_000, `ended in ${Date.now() - started} ms`);
});

test("a steer whose placing outlasts that bound and lands while the run holds ends the hold and is waited on there: the run holds again after its answer", { timeout: 30_000 }, async (t) => {
  // Placed in 800 ms, past the 100 ms bound: the run is holding (its client attached) when it lands.
  const { events, fired } = await lateMessageRun(t, { steers: true, steerMs: 800, stopSettleMs: 100, heldUntilPlaced: true });
  assert.ok(fired, "the message came inside the cap's read");
  const placedAt = events.indexOf("placed");
  assert.ok(placedAt > events.indexOf("hold"), `it lands during the first hold: ${JSON.stringify(events)}`);
  assert.ok(events.indexOf("hold", placedAt) > placedAt, `a hold after its answer, never the run's end under it: ${JSON.stringify(events)}`);
});

test("a person's stop that comes while a steer is still being placed, with a follow-up waiting for the turn's end, ends the run stopped: no turn is sent after the stop", { timeout: 30_000 }, async (t) => {
  const { sends, events, ended, fired, store } = await lateMessageRun(t, { steers: true, steerMs: 1_500, stopSettleMs: 10_000, followUp: true, stopAtMs: 300 });
  assert.ok(fired, "the message came inside the cap's read");
  assert.ok(events.includes("stop"), `the stop came during the placement: ${JSON.stringify(events)}`);
  assert.deepEqual(sends.length, 2, `the input's turn and the continue, never the follow-up after the stop: ${JSON.stringify(sends)}`);
  // Never begun either: a send of it would first mark it as being sent (sendAfterTurn), and then race the run's end to the
  // session, which a real harness can lose (a turn after the stop).
  const row = await store.runs.get("run-1");
  const { entries } = await journalRecords(store.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  assert.ok(entries.some((entry) => entry.kind === KINDS.message), "the record read");
  assert.deepEqual(entries.filter((entry) => entry.kind === KINDS.messageSending), [], "no send of the follow-up begun");
  assert.deepEqual(ended, { state: "stopped" }, "the run ends stopped, its follow-up left for the run's end to refuse");
});

test("a lost claim ends the wait for a steer that is never placed at once, never at the wait's bound", { timeout: 30_000 }, async (t) => {
  const started = Date.now();
  const { sends, events, fired, ended } = await lateMessageRun(t, { steers: true, steerMs: Infinity, stopSettleMs: 60_000, abortAtMs: 300 });
  assert.ok(fired, "the message came inside the cap's read");
  assert.ok(events.includes("abort"), JSON.stringify(events));
  assert.ok(Date.now() - started < 10_000, `ended ${Date.now() - started} ms in, not at the 60 s bound`);
  assert.equal(sends.length, 2, JSON.stringify(sends));
  assert.deepEqual(ended, { state: "interrupted" }, "left for the next claim");
});

test("a person's stop that comes while a steer is still being placed, nothing queued yet, on a run with no client to hold for and an end-of-run step, ends the run stopped, the step told the stop cut it: never completed past the stop", { timeout: 30_000 }, async (t) => {
  const { sends, events, ended, fired } = await lateMessageRun(t, { steers: true, steerMs: 1_500, stopSettleMs: 10_000, stopAtMs: 300, attached: false, endOfRun: true });
  assert.ok(fired, "the message came inside the cap's read");
  assert.ok(events.includes("stop") && !events.includes("placed"), `the stop came during the placement, before it landed: ${JSON.stringify(events)}`);
  assert.equal(sends.length, 2, JSON.stringify(sends));
  assert.deepEqual(ended, { state: "stopped" });
  assert.ok(events.includes("end-of-run failed cut stopped"), `the step told the stop cut the run: ${JSON.stringify(events)}`);
});

test("a client that attaches after an interrupted turn's end was read still gets its hold said: the hold's row is written at its first look", { timeout: 30_000 }, async (t) => {
  const { HELD_FOR_CLIENTS } = await import("../dist/runner/journal-kinds.js");
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "owner", { leaseMs: 60_000 });
  const adapter = {
    id: "held-cli", check: () => [],
    async open(_spec, io) {
      return {
        state: "new",
        async send() { io.onEvent({ type: "turn_end", status: "interrupted" }); },
        async turnEnd() { return { status: "interrupted" }; },
        async interrupt() {}, async close() {},
      };
    },
  };
  let looks = 0;
  const loop = createAdapterLoop(() => ({
    adapter, record: "loop", input: "Job", agentId: "agent-1", hooks,
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    // None held as the turn's end is read (the first look); a client attached right after: the hold's looks find it.
    attached: { held: () => ((looks += 1), looks >= 2 && looks <= 3), used: () => {} },
    endPatch: async () => ({ costUsd: 0, metrics: {} }),
  }), { now: () => T0 })({
    journal: () => store.journal(claim), signal: new AbortController().signal, delivered: Promise.resolve(),
    flush: () => store.flush(), redact: heldRedactor((text) => text),
  });
  await loop.start(claim);
  const row = await store.runs.get("run-1");
  const { entries } = await journalRecords(store.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  const end = entries.findLastIndex((entry) => entry.kind === KINDS.turnEnd);
  const held = entries.findIndex((entry) => entry.kind === "agentrun.phase" && entry.data?.summary === HELD_FOR_CLIENTS);
  assert.ok(end >= 0 && held > end, `the hold's row after the turn's end: ${JSON.stringify(entries.map((entry) => entry.kind))}`);
});

/** A run whose session answers each send "Answer N.", with `attached` as the client's side (none: no client); returns its
 *  loop, the sends and a reader of the root's kinds in order once the run is over. */
async function holdRun(t, clientOf) {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "owner", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const sends = [];
  const adapter = {
    id: "held-cli", check: () => [],
    async open(_spec, io) {
      return {
        state: "new",
        async send(text) {
          sends.push(text);
          io.onEvent({ type: "text", delta: `Answer ${sends.length}.` });
          io.onEvent({ type: "turn_end", status: "completed" });
        },
        async turnEnd() { return { status: "completed" }; },
        async interrupt() {}, async close() {},
      };
    },
  };
  const loop = createAdapterLoop(() => ({
    adapter, record: "loop", hooks, input: "Job", agentId: "agent-1",
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    runCap: { capUsd: () => undefined, modelOf() {} },
    ...(clientOf ? { attached: clientOf(sends) } : {}),
    endPatch: async () => ({ costUsd: 0, metrics: {} }),
  }), { now: () => T0 })({
    journal: () => journal, signal: new AbortController().signal, delivered: Promise.resolve(),
    flush: () => store.flush(), redact: heldRedactor((text) => text),
  });
  t.mock.method(console, "warn", () => {});
  const kinds = async () => {
    const row = await store.runs.get("run-1");
    const { entries } = await journalRecords(store.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
    return entries.filter((entry) => entry.kind === HOLD_TURN || entry.kind === KINDS.turnStart || entry.kind === KINDS.turnEnd).map((entry) => entry.kind);
  };
  return { claim, loop, sends, kinds, store };
}

test("a turn that ends with a client holding the run writes one hold entry, after the turn's end; a second turn writes a second", { timeout: 30_000 }, async (t) => {
  const state = { first: Promise.withResolvers(), second: Promise.withResolvers(), release: false };
  // Holds after the first turn until a message comes, and after the second until released.
  const { claim, loop, sends, kinds, store } = await holdRun(t, (sends) => ({ used: () => {}, held: () => (sends.length === 1 ? (state.first.resolve(), true) : sends.length === 2 ? (state.second.resolve(), !state.release) : false) }));
  const ended = loop.start(claim);
  await state.first.promise;
  await loop.command(await store.command("run-1", { kind: "steer", body: { text: "again", answers: false } }));
  await state.second.promise;
  state.release = true;
  await ended;
  assert.equal(sends.length, 2, JSON.stringify(sends));
  assert.deepEqual(await kinds(), [KINDS.turnStart, KINDS.turnEnd, HOLD_TURN, KINDS.turnStart, KINDS.turnEnd, HOLD_TURN]);
});

test("a turn with no client attached writes no hold entry, and nor does a client that is gone at the turn's end", { timeout: 30_000 }, async (t) => {
  for (const clientOf of [undefined, () => ({ used: () => {}, held: () => false })]) {
    const { claim, loop, kinds } = await holdRun(t, clientOf);
    await loop.start(claim);
    assert.deepEqual((await kinds()).filter((kind) => kind === HOLD_TURN), []);
  }
});

test("a run's hold entry is passed over where a reopen reads the root's last step: the run's end stays the last", async () => {
  const { lastRootStep } = await import("../dist/runner/adapter-loop.js");
  assert.equal(lastRootStep([{ kind: KINDS.end }, { kind: HOLD_TURN }]).kind, KINDS.end);
});

test("a hold entry whose write fails costs only that entry: the run goes on and takes the client's next message", { timeout: 30_000 }, async (t) => {
  const open = Harness.open;
  let refused = 0;
  t.mock.method(Harness, "open", async (...args) => {
    const harness = await open(...args);
    const commit = harness.commit.bind(harness);
    t.mock.method(harness, "commit", async (fn, ...rest) => {
      // A probe transaction says whether this commit writes the hold entry, without writing anything.
      let hold = false;
      await fn({ appendEntry: async (_id, entry) => void (hold ||= entry.kind === HOLD_TURN) }).catch(() => undefined);
      if (hold && ++refused === 1) throw new Error("the write failed");
      return commit(fn, ...rest);
    });
    return harness;
  });
  const state = { first: Promise.withResolvers(), second: Promise.withResolvers(), release: false };
  const { claim, loop, sends, kinds, store } = await holdRun(t, (sends) => ({ used: () => {}, held: () => (sends.length === 1 ? (state.first.resolve(), true) : sends.length === 2 ? (state.second.resolve(), !state.release) : false) }));
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const ended = loop.start(claim);
  await state.first.promise;
  await new Promise((resolve) => setTimeout(resolve, 300));
  await loop.command(await store.command("run-1", { kind: "steer", body: { text: "again", answers: false } }));
  await state.second.promise;
  await new Promise((resolve) => setTimeout(resolve, 300));
  state.release = true;
  await ended;
  assert.equal(refused >= 2, true, "the second turn's hold wrote its entry");
  assert.deepEqual(unhandled, []);
  assert.deepEqual(await kinds(), [KINDS.turnStart, KINDS.turnEnd, KINDS.turnStart, KINDS.turnEnd, HOLD_TURN], "the first turn's entry was lost, the second's written");
});

/** A run held for its client on a claim that left the server `gw` out of its tools (ClaimMcp.leftOut). `connected`: a
 *  message is read as one that hands gw's credential (`fresh` no longer names it). `more` is the spec's and `clientMore`
 *  its client's. Sends one message once held, unless `send` is false. */
async function leftOutHold(t, { connected = true, send = true, more = {}, clientMore = {} } = {}) {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "owner", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const sends = [];
  const holding = Promise.withResolvers();
  let release = false;
  const adapter = {
    id: "held-cli", check: () => [],
    async open(_spec, io) {
      return {
        state: "new",
        async send(text) {
          sends.push(text);
          io.onEvent({ type: "text", delta: "Answer." });
          io.onEvent({ type: "turn_end", status: "completed" });
        },
        async turnEnd() { return { status: "completed" }; },
        async interrupt() {}, async close() {},
      };
    },
  };
  const mcp = { tools: [], unconnected: ["gw"], leftOut: ["gw"], catalogOf: () => undefined, argumentsOf: () => undefined, priceOf: () => undefined, effectOf: () => undefined, fresh: async () => (connected ? [] : ["gw"]), release: () => {} };
  const loop = createAdapterLoop(() => ({
    adapter, record: "loop", hooks, input: "Job", agentId: "agent-1", mcp,
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    runCap: { capUsd: () => undefined, modelOf() {} },
    attached: { held: () => (holding.resolve(), !release), used: () => {}, ...clientMore },
    endPatch: async () => ({ costUsd: 0, metrics: {} }),
    ...more,
  }), { now: () => T0 })({
    journal: () => journal, signal: new AbortController().signal, delivered: Promise.resolve(),
    flush: () => store.flush(), redact: heldRedactor((text) => text),
  });
  t.mock.method(console, "warn", () => {});
  let over = false;
  const ended = loop.start(claim).finally(() => (over = true));
  await holding.promise;
  const row = send ? await store.command("run-1", { kind: "steer", body: { text: "with a sign-in", answers: false } }) : undefined;
  const outcome = row && (await loop.command(row));
  const taken = async () => (await store.commands("run-1", 0)).find((one) => one.id === row.id).takenAt !== null;
  // A hold left open by a failed row would keep the process from ending.
  t.after(() => void (release = true));
  const after = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const steer = async (text) => loop.command(await store.command("run-1", { kind: "steer", body: { text, answers: false } }));
  return { ended, sends, outcome, taken, after, steer, over: () => over, letGo: () => ((release = true), ended) };
}

test("a message that hands the credential of a server the claim left out ends a hold for clients: the run parks, the message untaken and not sent on the old session", { timeout: 30_000 }, async (t) => {
  const run = await leftOutHold(t);
  assert.ok("later" in run.outcome, JSON.stringify(run.outcome));
  const ended = await Promise.race([run.ended, run.after(2_000).then(() => "still held")]);
  assert.equal(ended === "still held" ? ended : ended.state, "parked");
  assert.equal(await run.taken(), false);
  assert.deepEqual(run.sends, ["Job"]);
});

test("a message that hands no credential goes into the held session at once", { timeout: 30_000 }, async (t) => {
  const run = await leftOutHold(t, { connected: false });
  for (let tries = 0; run.sends.length < 2 && tries < 40; tries++) await run.after(50);
  assert.deepEqual(run.sends, ["Job", "with a sign-in"]);
  await run.letGo();
});

for (const [name, options] of [
  ["a held run with no message stays held", { send: false }],
  ["a person who holds the run's computer keeps it held", { more: { computer: { kind: "desktop", hold: { on: () => () => {}, current: () => undefined, epoch: () => 0, state: () => "agent", finish: () => {} } } } }],
  ["a run that never waits stays held", { more: { neverWaits: "Nothing waits here." } }],
  ["a command still running for the client keeps the run held", { clientMore: { busy: () => true } }],
  ["a run whose release would lose its checkout stays held", { clientMore: { pauses: false } }],
]) {
  test(`${name}, a sign-in's message or not`, { timeout: 30_000 }, async (t) => {
    const run = await leftOutHold(t, options);
    await run.after(1_000);
    assert.equal(run.over(), false);
    assert.deepEqual(run.sends, ["Job"]);
    await run.letGo();
  });
}

const WAIT_CLOSED = "A message that connects a tool server waits. It runs, with everything sent after it, once every terminal on this run is closed.";
const WAIT_BUSY = "A message that connects a tool server waits. It runs, with everything sent after it, once the running command has ended.";
const WAIT_BUSY_AND_CLOSED = "A message that connects a tool server waits. It runs, with everything sent after it, once the running command has ended and every terminal on this run is closed.";
const WAIT_COMPUTER = `${WAIT_CLOSED} If someone has taken over the computer, that has to end first.`;

const until = async (check, what, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

test("a run that parks for a waiting credential message sends no notice to its terminal", { timeout: 30_000 }, async (t) => {
  const said = [];
  const run = await leftOutHold(t, { clientMore: { say: (words) => said.push(words) } });
  const ended = await Promise.race([run.ended, run.after(2_000).then(() => "still held")]);
  assert.equal(ended === "still held" ? ended : ended.state, "parked");
  assert.deepEqual(said, []);
});

test("a non-parking run with a running command tells its terminal the message waits until the command ends (and, with a checkout, until every terminal on the run closes)", { timeout: 30_000 }, async (t) => {
  for (const [pauses, expected] of [[true, WAIT_BUSY], [false, WAIT_BUSY_AND_CLOSED]]) {
    const said = [];
    const run = await leftOutHold(t, { clientMore: { pauses, busy: () => true, say: (words) => said.push(words) } });
    await until(() => said.length >= 1, `notice for pauses=${pauses}`);
    assert.equal(said[0], expected);
    await run.letGo();
  }
});

test("a run with a computer adds that any computer takeover has to end first", { timeout: 30_000 }, async (t) => {
  const said = [];
  const run = await leftOutHold(t, {
    more: { computer: { kind: "desktop", hold: { on: () => () => {}, current: () => undefined, epoch: () => 0, state: () => "agent", finish: () => {} } } },
    clientMore: { say: (words) => said.push(words) },
  });
  await until(() => said.length >= 1, "notice for computer run");
  assert.equal(said[0], WAIT_COMPUTER);
  await run.letGo();
});

test("Codex front on a non-parking run: a waiting credential message warns every joined client once, a client joining while it waits once, and a second waiting message sends no extra warning", { timeout: 30_000 }, async (t) => {
  const front = await startRunFront({
    session: {
      attach: (c) => ({
        receive: (m) => c.send({ id: m.id, result: m.method === "thread/resume" ? { thread: { id: "th-1", cwd: "/workspace" } } : {} }),
        close: () => {},
      }),
    },
    door: { submit: async () => {}, interrupt: async () => {} },
    listen: { bind: "127.0.0.1" },
    redact: (text) => text,
  });
  t.after(() => front.close());
  const joinCodex = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${front.port}`, { headers: { authorization: `Bearer ${front.token}` } });
    t.after(() => ws.terminate());
    await new Promise((resolve, reject) => (ws.once("open", resolve), ws.once("error", reject)));
    const got = [];
    ws.on("message", (raw) => got.push(JSON.parse(String(raw))));
    ws.send(JSON.stringify({ id: "r1", method: "thread/resume", params: {} }));
    await until(() => got.some((one) => one.id === "r1"), "thread/resume");
    return { warnings: () => got.filter((one) => one.method === "warning").map((one) => one.params) };
  };
  const first = await joinCodex();
  const run = await leftOutHold(t, { clientMore: { pauses: false, say: (words) => front.say(words) } });
  await until(() => first.warnings().length === 1, "first Codex client warned");
  const second = await joinCodex();
  await until(() => second.warnings().length === 1, "second Codex client warned on join");
  const again = await run.steer("a second waiting message");
  assert.ok("later" in again, JSON.stringify(again));
  await run.after(400);
  for (const one of [first, second]) {
    assert.deepEqual(one.warnings(), [{ threadId: "th-1", message: WAIT_CLOSED }]);
  }
  await run.letGo();
});

test("Claude Code front on a non-parking run: a waiting credential message sends a notice to every joined client once, a client joining while it waits once, and a second waiting message sends no extra notice", { timeout: 30_000 }, async (t) => {
  const hub = new ClaudeAttachHub({ history: async () => ({ lines: [], submissionOf: () => undefined }), open: () => false, used: () => false });
  const front = await startRunFront({
    session: {
      attach: (c, door) => hub.join(c, door),
      said: (words, options) => hub.said(words, options),
    },
    door: { submit: async () => {}, interrupt: async () => {} },
    listen: { bind: "127.0.0.1" },
    redact: (text) => text,
    screen: "claude",
  });
  t.after(() => front.close());
  const joinClaude = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${front.port}`, { headers: { authorization: `Bearer ${front.token}` } });
    t.after(() => ws.terminate());
    const got = [];
    ws.on("message", (raw) => got.push(JSON.parse(String(raw))));
    await new Promise((resolve, reject) => (ws.once("open", resolve), ws.once("error", reject)));
    await until(() => got.some((f) => Array.isArray(f.history)), "history");
    return { notices: () => got.map((f) => f.message).filter((m) => m?.type === "system" && m?.subtype === "informational").map((m) => [m.level, m.content]) };
  };
  const first = await joinClaude();
  const run = await leftOutHold(t, { clientMore: { pauses: false, say: (words) => front.say(words) } });
  await until(() => first.notices().length === 1, "first Claude client notified");
  const second = await joinClaude();
  await until(() => second.notices().length === 1, "second Claude client notified on join");
  const again = await run.steer("a second waiting message");
  assert.ok("later" in again, JSON.stringify(again));
  await run.after(400);
  for (const one of [first, second]) {
    assert.deepEqual(one.notices(), [["notice", WAIT_CLOSED]]);
  }
  await run.letGo();
});
