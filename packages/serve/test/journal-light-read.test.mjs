// A light read of a run's journal (store.readJournal(runId, { light: true }), journal/light-record.ts), the read a run's
// GET makes: each string of a call's input longer than LIGHT_STRING_MAX bytes comes as its first and last LIGHT_STRING_KEEP
// bytes (sized for the longest held key in its widest stored form: light-record.ts), cut where neither an
// escape nor a UTF-8 sequence is split, so it still parses and each end is the string's own. Nothing else is cut: a
// message, a call's output, another record's long string. A whole read is unchanged.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { LIGHT_STRING_KEEP, LIGHT_STRING_MAX, lightRecord } from "../dist/store/journal/light-record.js";
import { queue, stores } from "./runner-support.mjs";

const context = BACKGROUND_CONTEXT;
const ROOT = 1;
const KIB = 1024;
const bytesOf = (text) => Buffer.byteLength(JSON.stringify(text)) - 2;

/** The parts of a cut string: its head, the bytes said not read, and its tail; undefined when it was not cut. */
function partsOf(value) {
  const match = /^([\s\S]*)… \[(\d+) bytes not read\] …([\s\S]*)$/.exec(value);
  return match ? { head: match[1], unread: Number(match[2]), tail: match[3] } : undefined;
}

/** A string of `n` units that holds every kind of JSON text a cut can land in: escapes (a quote, a backslash, a newline,
 *  a control character's \u escape), two-, three- and four-byte UTF-8, and plain letters. */
function mixed(n) {
  const pieces = ['"', "\\", "\n", "\u0001", "é", "€", "𝄞", "abc", "\\\\", '\\"'];
  let out = "";
  for (let i = 0; out.length < n; i++) out += pieces[i % pieces.length] + String.fromCharCode(97 + (i % 26));
  return out;
}

test("a call's long input string reads as its two ends, each the string's own, whatever bytes the cut lands on", () => {
  for (const shift of [0, 1, 2, 3, 4, 5, 6, 7]) {
    const content = "x".repeat(shift) + mixed(LIGHT_STRING_MAX);
    const record = { id: 9, conversationId: ROOT, kind: KINDS.callStart, data: { callId: "c1", tool: "write", input: { path: "a.txt", content } } };
    const text = JSON.stringify(record);
    for (const raw of [text, new Uint8Array(Buffer.from(text))]) {
      const light = JSON.parse(lightRecord(raw));
      assert.deepEqual({ ...light, data: { ...light.data, input: { ...light.data.input, content: undefined } } }, { ...record, data: { ...record.data, input: { ...record.data.input, content: undefined } } }, "the rest of the record is as written");
      const parts = partsOf(light.data.input.content);
      assert.ok(parts, `shift ${shift}: cut`);
      assert.ok(content.startsWith(parts.head) && content.endsWith(parts.tail), `shift ${shift}: each end is the string's own`);
      assert.ok(bytesOf(parts.head) <= LIGHT_STRING_KEEP && bytesOf(parts.head) > LIGHT_STRING_KEEP - 8, `shift ${shift}: the head is the first LIGHT_STRING_KEEP bytes, to a whole character`);
      assert.ok(bytesOf(parts.tail) <= LIGHT_STRING_KEEP && bytesOf(parts.tail) > LIGHT_STRING_KEEP - 8, `shift ${shift}: the tail is the last LIGHT_STRING_KEEP bytes, to a whole character`);
      assert.equal(bytesOf(parts.head) + parts.unread + bytesOf(parts.tail), bytesOf(content), "the bytes not read are the rest");
    }
  }
});

test("only a call's input is cut: a message, a call's output, a short input and a record of any other kind read whole", () => {
  const long = "y".repeat(LIGHT_STRING_MAX + 1);
  const whole = [
    { id: 2, conversationId: ROOT, kind: KINDS.message, data: { role: "model", text: long } },
    { id: 3, conversationId: ROOT, kind: KINDS.callEnd, data: { callId: "c1", status: "done", output: long } },
    { id: 4, conversationId: ROOT, kind: KINDS.callStart, data: { callId: "c2", tool: "write", input: { content: "z".repeat(LIGHT_STRING_MAX) } } },
    { id: 5, conversationId: ROOT, kind: "pi.assistant", data: { content: long } },
    { id: 6, conversationId: ROOT, kind: KINDS.callStart, data: { callId: "c3", tool: "write", input: {} }, note: long },
  ];
  for (const record of whole) assert.equal(lightRecord(JSON.stringify(record)), JSON.stringify(record), record.kind);
  // A pi tool task's input (its call's arguments) is cut; its state is not.
  const task = { id: 7, conversationId: ROOT, kind: "pi.tool", version: 1, input: { call: { name: "write", arguments: { content: long } } }, state: { status: "terminal", outcome: { status: "failed", error: long } } };
  const light = JSON.parse(lightRecord(JSON.stringify(task)));
  assert.ok(partsOf(light.input.call.arguments.content), "the task's input is cut");
  assert.equal(light.state.outcome.error, long, "its state is whole");
});

test("a value split across the end of one long input string and the start of the next is still read whole across the cut", () => {
  const held = "sk-HELD-" + "q".repeat(4 * KIB);
  const half = held.length / 2;
  const first = "a".repeat(LIGHT_STRING_MAX) + held.slice(0, half);
  const second = held.slice(half) + "b".repeat(LIGHT_STRING_MAX);
  const record = { id: 9, conversationId: ROOT, kind: KINDS.callStart, data: { callId: "c1", tool: "run", input: { argv: [first, second] } } };
  const [a, b] = JSON.parse(lightRecord(JSON.stringify(record))).data.input.argv.map(partsOf);
  assert.ok((a.tail + b.head).includes(held), "the tail of the first and the head of the second hold it, as the whole strings do");
});

/** A run on the server's store whose journal holds a call with a long input, a long message, and a pi tool task. */
async function writtenRun(server, runId, content) {
  await queue(server, runId);
  const claim = await server.claim(runId, "runner-a", { leaseMs: 60_000 });
  const journal = server.journal(claim);
  const entry = async (kind, data) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind, data } });
  await commitWrites(journal, [
    { type: "conversation", value: { id: ROOT } },
    await entry(KINDS.message, { role: "person", text: "Write it." }),
    await entry(KINDS.callStart, { callId: "c1", tool: "write", input: { path: "a.txt", content }, replaySafe: false }),
    { type: "task", value: { id: await journal.mintId(), conversationId: ROOT, kind: "pi.tool", version: 1, input: { callId: "c1", call: { name: "write", arguments: { content } } }, state: { status: "pending" }, background: false, abortRequested: false } },
    await entry(KINDS.callEnd, { callId: "c1", status: "done", output: "written" }),
    await entry(KINDS.message, { role: "model", text: content }),
  ], context);
  await journal.close(context);
  await server.release(claim);
}

test("a light read of a run's journal cuts its calls' long inputs and nothing else; a whole read is as written", async () => {
  const { server } = await stores({ runners: 0 });
  const content = mixed(2 * LIGHT_STRING_MAX);
  await writtenRun(server, "run-light", content);
  const whole = await journalRecords(server.readJournal("run-light"), context);
  const light = await journalRecords(server.readJournal("run-light", { light: true }), context);
  assert.equal(whole.light, undefined);
  assert.equal(light.light, true);
  const start = (records) => records.entries.find((entry) => entry.kind === KINDS.callStart).data.input.content;
  assert.equal(start(whole), content, "a whole read: the input as written");
  assert.equal(whole.tasks[0].input.call.arguments.content, content);
  const cut = partsOf(start(light));
  assert.ok(cut && content.startsWith(cut.head) && content.endsWith(cut.tail), "a light read: its two ends");
  assert.ok(partsOf(light.tasks[0].input.call.arguments.content), "the task's input too");
  assert.equal(light.entries.at(-1).data.text, content, "the model's message whole");
  const others = (records) => records.entries.filter((entry) => entry.kind !== KINDS.callStart);
  assert.deepEqual(others(light), others(whole), "every other entry as written");
});

/** Each store's whole-read stand-in for its origin: a store of its own to what keeps figures by origin (cap.ts spentKept),
 *  so a whole read sums for itself, never taking the light read's figure. */
const wholeOrigins = new WeakMap();

/** `store` with every journal read whole (readJournal's `light` dropped), its snapshots' too: the view as it read before.
 *  Its origin is one of its own (wholeOrigins), whole too. */
function wholeReads(store) {
  return new Proxy(store, {
    get(target, key) {
      if (key === "readJournal") return (runId) => target.readJournal(runId);
      if (key === "origin") {
        const origin = Reflect.get(target, key, target);
        if (origin === target) return wholeReads(target);
        if (!wholeOrigins.has(origin)) wholeOrigins.set(origin, wholeReads(origin));
        return wholeOrigins.get(origin);
      }
      if (key === "snapshot") return (read) => target.snapshot((inner) => read(wholeReads(inner)));
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("a run's GET answer, its spend and its cost are the same from a light read as from a whole one, running and completed: its calls' long inputs and a long answer", async () => {
  const { viewOverStore } = await import("../dist/store-view.js");
  const { server } = await stores({ runners: 0 });
  await queue(server, "run-view");
  const claim = await server.claim("run-view", "runner-a", { leaseMs: 60_000 });
  const journal = server.journal(claim);
  const content = mixed(2 * LIGHT_STRING_MAX);
  const answer = `Done. ${mixed(100 * KIB)}`;
  const id = () => journal.mintId();
  const assistant = async (content, stopReason) => ({ type: "entry", value: { id: await id(), conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason, content, usage: { cost: { total: 0.01 } }, timestamp: 0 }] } });
  const call = await assistant([{ type: "toolCall", id: "t1", name: "write", arguments: { path: "a.txt", content } }], "toolUse");
  await commitWrites(journal, [
    { type: "conversation", value: { id: ROOT } },
    { type: "entry", value: { id: await id(), conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "Write it." }] } },
    call,
    { type: "task", value: { id: await id(), conversationId: ROOT, kind: "pi.tool", version: 1, input: { assistant: call.value.id, callId: "t1", call: { type: "toolCall", id: "t1", name: "write", arguments: { path: "a.txt", content } } }, state: { status: "pending" }, background: false, abortRequested: false } },
    { type: "entry", value: { id: await id(), conversationId: ROOT, kind: KINDS.callStart, data: { callId: "t1/s1", tool: "write", input: { path: "b.txt", content }, replaySafe: false } } },
    { type: "entry", value: { id: await id(), conversationId: ROOT, kind: KINDS.callEnd, data: { callId: "t1/s1", status: "done", output: "written" } } },
    await assistant([{ type: "text", text: answer }], "stop"),
  ], context);
  await journal.close(context);
  // What the run has spent and cost while it runs: the same from a light read (the money path's) as from a whole one.
  const { spendOverStore, spendsRead } = await import("../dist/store-reads/cap.js");
  const { runCostOverStore } = await import("../dist/store-view.js");
  const money = async (store) => ({ spend: await spendOverStore(store, "run-view", context), cost: await runCostOverStore(store, "run-view", null) });
  // Each read sums its own entries (spendsRead): a whole read that took the light read's kept figure compares nothing.
  const sums = [];
  spendsRead.seen = (runId) => sums.push(runId);
  try {
    const running = await money(server);
    assert.equal(running.spend.usd, 0.02, `two answers at $0.01 each: ${JSON.stringify(running)}`);
    assert.deepEqual(running, await money(wholeReads(server)), "running: the same spend and cost");
    assert.equal(sums.length, 2, "running: the light read and the whole read each summed the run's spend");
    await server.runs.update(claim, { state: "ended", outcome: "completed", summary: "Done.", costUsd: 0.02, endedAt: Date.now() });
    assert.deepEqual(await money(server), await money(wholeReads(server)), "completed: the same spend and cost");
  } finally {
    spendsRead.seen = undefined;
  }
  const deps = { origin: "https://run.test", serverSecrets: () => [] };
  const light = await viewOverStore(server, "run-view", deps);
  const whole = await viewOverStore(wholeReads(server), "run-view", deps);
  assert.equal(light.result?.final_answer, answer, "the answer whole");
  assert.deepEqual(light, whole);
});

/** A run whose journal holds `inputs`, each a call's input (KINDS.callStart, then its end), on the server's store. */
async function runWithInputs(server, runId, inputs) {
  await queue(server, runId);
  const claim = await server.claim(runId, "runner-a", { leaseMs: 60_000 });
  const journal = server.journal(claim);
  const writes = [{ type: "conversation", value: { id: ROOT } }];
  for (const [i, [tool, input]] of inputs.entries()) {
    writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: KINDS.callStart, data: { callId: `c${i}`, tool, input, replaySafe: false } } });
    writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: KINDS.callEnd, data: { callId: `c${i}`, status: "done", output: "ok" } } });
  }
  await commitWrites(journal, writes, context);
  await journal.close(context);
  await server.release(claim);
}

test("a held key of the longest length taken, written as \\uXXXX text in a call's long input, is cut from a light read's rows as from a whole read's: at a string's start, and split across two strings", async () => {
  const { timelineOverStore } = await import("../dist/store-view.js");
  const { MAX_KEY } = await import("../dist/run-keys.js");
  const { server } = await stores({ runners: 0 });
  const key = `kq${"Z7wP".repeat((MAX_KEY - 4) / 4)}xy`;
  assert.equal(key.length, MAX_KEY);
  // Each character as the six characters of its JSON escape, written as text: seven bytes each as stored.
  const escaped = [...key].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
  const pad = "p".repeat(LIGHT_STRING_MAX + 100 * KIB);
  await runWithInputs(server, "run-key", [
    ["bash", { command: escaped + pad }],
    ["run", { argv: [pad + escaped.slice(0, -6), escaped.slice(-6) + pad] }],
  ]);
  const deps = { origin: "https://run.test", serverSecrets: () => [key] };
  const light = await timelineOverStore(server, "run-key", deps);
  const whole = await timelineOverStore(wholeReads(server), "run-key", deps);
  const previews = (rows) => rows.filter((row) => row.tool_name).map((row) => [row.tool_name, row.tool_input_preview]);
  assert.deepEqual(previews(whole), [["bash", "[redacted]"], ["bash", null], ["run", "[redacted]"], ["run", null]], "a whole read: both inputs withheld");
  assert.deepEqual(previews(light), previews(whole), "a light read: the same");
  assert.ok(!JSON.stringify(light).includes(escaped.slice(0, 60).replaceAll("\\", "\\\\")), "no part of the key's text in a light read's rows");
});

test("what a light read keeps of each end of a string holds the longest key taken in its widest stored form past the widest text a row shows, and a string is cut only when its two ends leave a middle", async () => {
  const { MAX_KEY } = await import("../dist/run-keys.js");
  const { CAPS } = await import("../dist/timeline/index.js");
  // A key's character written as \uXXXX text is seven bytes as stored (the backslash escaped); a shown character, six at
  // most (a control character's escape). The redactor reads the shown text, the key's six-fold form and 16 more.
  assert.ok(LIGHT_STRING_KEEP >= 7 * (MAX_KEY + CAPS.text + 16), `keep ${LIGHT_STRING_KEEP} bytes for a key of ${MAX_KEY} past ${CAPS.text} shown`);
  assert.ok(LIGHT_STRING_MAX > 2 * LIGHT_STRING_KEEP, `cut past ${LIGHT_STRING_MAX} bytes, two ends of ${LIGHT_STRING_KEEP}`);
});
