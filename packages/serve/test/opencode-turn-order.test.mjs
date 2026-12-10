import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { openCodeAdapter } from "../dist/harness-opencode/index.js";

process.env.AGENTRUN_OPENCODE_STANDIN = "1";
const fake = fileURLToPath(new URL("./fixtures/fake-opencode-serve.mjs", import.meta.url));

const options = { timeout: 20_000 };
const completed = { status: "completed" };
const completedEvents = [{ type: "text", delta: "Done." }, { type: "turn_end", status: "completed" }];

async function start(t, { reconnect = false, busy = false, refused = false, late = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "opencode-turn-order-"));
  const trace = join(dir, "trace.jsonl");
  const abort = new AbortController();
  const answer = Promise.withResolvers();
  const prompt = Promise.withResolvers();
  const status = Promise.withResolvers();
  const lateStream = Promise.withResolvers();
  const firstMarker = Promise.withResolvers();
  const secondMarker = Promise.withResolvers();
  const markers = [firstMarker, secondMarker];
  const gates = new Map([["/prompt-reply", prompt], ["/status", status], ["/late-stream", lateStream]]);
  const gate = createServer((req, res) => {
    const reached = req.method === "POST" ? gates.get(req.url) : undefined;
    if (!reached) return res.writeHead(404).end();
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

  const events = [];
  let admitted = 0;
  const booked = [];
  let sent = 0;
  const adapter = openCodeAdapter({
    model: "gpt-test",
    provider: { origin: "https://provider.invalid", credential: () => "test-key" },
    sessionsDir: dir,
    standIn: { command: process.execPath, args: [fake], env: {
      FAKE_OPENCODE_TRACE: trace,
      ...(reconnect ? { FAKE_OPENCODE_DROP_EVENTS_IN_TURN: "1", FAKE_OPENCODE_PROMPT_REPLY_GATE: `http://127.0.0.1:${gate.address().port}` } : {}),
      ...(busy ? { FAKE_OPENCODE_GATED_BUSY: "1" } : {}),
      ...(refused ? { FAKE_OPENCODE_REJECT_PROMPT: "1" } : {}),
      ...(late ? { FAKE_OPENCODE_GATED_LATE_ANSWER: "1" } : {}),
    } },
    fetch: async () => {
      sent++;
      if (busy) await answer.promise;
      return new Response([
        { type: "response.output_text.delta", item_id: "m1", output_index: 0, content_index: 0, delta: "Done." },
        { type: "response.completed", response: { id: "r1", object: "response", status: "completed", usage: { input_tokens: 12, output_tokens: 3 } } },
      ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    },
    log: (message) => {
      if (message === "opencode: an event that is not JSON was skipped") markers.shift()?.resolve();
    },
  });
  session = await adapter.open({ key: "turn-order", label: "turn", system: [], tools: [], context: "fresh" }, {
    writer: await memorySessionStore().open("turn-order"),
    models: {
      beforeRequest: async () => ({ turn: ++admitted }),
      afterRequest: async (_usage, ticket) => void booked.push(ticket),
    },
    signal: abort.signal,
    onEvent: (event) => events.push(event),
  });
  await session.send("Answer once.");
  return {
    abort, events, answer, status: status.promise, session,
    async heldReply() {
      const [reply] = await Promise.all([prompt.promise, firstMarker.promise]);
      return reply;
    },
    async heldLateStream() {
      const [resume] = await Promise.all([lateStream.promise, secondMarker.promise]);
      return resume;
    },
    paid() { return { sent, admitted, booked: booked.map(({ turn }) => turn) }; },
    reads() {
      const gets = readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter(({ method }) => method === "GET");
      return {
        status: gets.filter(({ path }) => path === "/session/status").length,
        messages: gets.filter(({ path }) => /^\/session\/[^/]+\/message$/.test(path)).length,
      };
    },
  };
}

const onePayment = { sent: 1, admitted: 1, booked: [1] };
const noReads = { status: 0, messages: 0 };

test("a completed prompt is recovered when the stream reconnects before the prompt reply", options, async (t) => {
  const s = await start(t, { reconnect: true });
  const reply = await s.heldReply();
  assert.deepEqual(s.paid(), onePayment, "the answer completed before the prompt reply was released");
  assert.deepEqual(s.events, [], "the original event stream missed the answer");
  assert.deepEqual(s.reads(), noReads);
  reply();
  const ended = await Promise.race([
    s.session.turnEnd(),
    new Promise((resolve) => AbortSignal.timeout(5_000).addEventListener("abort", () => resolve("no turn end"), { once: true })),
  ]);
  assert.deepEqual(ended, completed);
  assert.deepEqual(s.events, completedEvents);
  assert.deepEqual(s.reads(), { status: 1, messages: 1 });
  assert.deepEqual(s.paid(), onePayment);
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
  assert.deepEqual(s.reads(), { status: 1, messages: 0 });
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
  try {
    await s.status;
    s.abort.abort(new Error("stopped"));
    assert.equal((await s.session.turnEnd()).status, "interrupted");
    assert.deepEqual(s.reads(), { status: 1, messages: 0 });
  } finally {
    s.answer.resolve();
  }
});
