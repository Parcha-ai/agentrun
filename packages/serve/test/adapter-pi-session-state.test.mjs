// Pi owns durable submissions. Hold each boundary separately so a state read
// here observes the real adapter while its next operation is still pending.
import assert from "node:assert/strict";
import { test } from "node:test";
import { piAdapter } from "../dist/runner/adapters/pi.js";
import { heldRedactor } from "../dist/runner/redact.js";

const first = "agentrun:input";
const completed = { status: "completed" };

function fixture(t) {
  const records = [];
  const submissions = [];
  const watches = [];
  const stops = [];
  const abort = Promise.withResolvers();
  const idle = Promise.withResolvers();
  const settling = Promise.withResolvers();
  const answerRead = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const placement = Promise.withResolvers();
  const placed = Promise.withResolvers();

  // A committed input can outlive a session. Each open reads the same records
  // but gets its own session, port, and event sink.
  function place(requestId) {
    const id = records.length + 1;
    const record = { id, conversationId: 1, type: "input", requestId, status: "placed" };
    const result = Promise.withResolvers();
    const submission = {
      id,
      wait() {
        watches.push(id);
        return result.promise;
      },
    };
    records.push({ record, submission });
    return {
      submission,
      finish(status = "done", answerId) {
        record.status = status;
        result.resolve({ ...record, answer: answerId });
      },
      reject: result.reject,
    };
  }

  const root = {
    id: 1,
    configure: async () => {},
    entries: async () => ({ items: [] }),
    async submit({ requestId, content }) {
      submissions.push([requestId, content]);
      await placement.promise;
      const input = place(requestId);
      placed.resolve(input);
      return input.submission;
    },
    async abort() {
      stops.push("abort");
      await abort.promise;
    },
  };
  const harness = {
    root: async () => root,
    commit: async (read) => read({
      submissionByRequest: (conversationId, requestId) =>
        records.find(({ record }) => record.conversationId === conversationId && record.requestId === requestId)?.record,
      entry(id) {
        answerRead.resolve(id);
        return answer.promise;
      },
    }),
    submission: async (id) => records.find(({ record }) => record.id === id).submission,
    // Pi's inspect lists only queued and placed inputs. A settled one stays
    // addressable by request ID but is absent from the in-flight list.
    inspect: async () => ({
      submissions: records.map(({ record }) => record).filter(({ status }) => status === "placed"),
    }),
    async waitForIdle() {
      stops.push("idle");
      settling.resolve();
      await idle.promise;
    },
  };
  const run = { harness, registry: { install() {} }, setModels() {} };
  const adapter = piAdapter({
    run,
    redact: heldRedactor((text) => text),
    model: "claude-sonnet-5-5",
    provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret" },
  });

  async function open() {
    const events = [];
    const session = await adapter.open(
      { key: "root", label: "root", system: [], tools: [], context: "fresh" },
      {
        signal: new AbortController().signal,
        models: {},
        content: true,
        onEvent: (event) => events.push([session.state, event]),
      },
    );
    t.after(() => session.close());
    return { session, events };
  }

  return { open, place, submissions, watches, stops, abort, settling, idle, answerRead, answer, placement, placed };
}

test("send publishes open_turn after placement and keeps it through the answer, before turn_end", async (t) => {
  const f = fixture(t);
  const { session, events } = await f.open();
  assert.equal(session.state, "new");
  await assert.rejects(session.turnEnd(), /pi: no turn is in flight/);
  assert.deepEqual(f.watches, []);

  const sending = session.send("Answer.");
  assert.deepEqual(f.submissions, [[first, "Answer."]]);
  assert.equal(session.state, "new");
  assert.deepEqual(f.watches, []);

  f.placement.resolve();
  await sending;
  assert.equal(session.state, "open_turn");
  assert.deepEqual(f.watches, [1]);
  const end = session.turnEnd();
  const input = await f.placed.promise;
  input.finish("done", 37);
  assert.equal(await f.answerRead.promise, 37);
  assert.equal(session.state, "open_turn");
  assert.deepEqual(events, []);

  f.answer.resolve({ model: [{ role: "assistant", content: "Here." }] });
  assert.deepEqual(await end, completed);
  assert.equal(session.state, "idle");
  assert.deepEqual(events, [
    ["open_turn", { type: "text", delta: "Here." }],
    ["open_turn", { type: "text_end" }],
    ["idle", { type: "turn_end", status: "completed" }],
  ]);
  assert.deepEqual(await session.turnEnd(), completed);
  assert.deepEqual(f.watches, [1]);
  assert.deepEqual(f.submissions, [[first, "Answer."]]);
});

test("an answered input opens idle and a follow-up keeps its own request ID", async (t) => {
  const f = fixture(t);
  f.place(first).finish();
  const { session, events } = await f.open();
  assert.equal(session.state, "idle");
  assert.deepEqual(f.watches, []);
  await assert.rejects(session.turnEnd(), /pi: no turn is in flight/);

  const sending = session.send("Continue.", { id: "follow-up" });
  assert.equal(session.state, "idle");
  assert.deepEqual(f.submissions, [["follow-up", "Continue."]]);
  f.placement.resolve();
  await sending;
  assert.equal(session.state, "open_turn");
  assert.deepEqual(f.watches, [2]);

  const later = await f.placed.promise;
  later.finish("unanswered");
  assert.deepEqual(await session.turnEnd(), { status: "failed" });
  assert.equal(session.state, "idle");
  assert.deepEqual(events, [["idle", { type: "turn_end", status: "failed" }]]);
});

test("an unanswered first input opens as owed even when its wait can finish immediately", async (t) => {
  const f = fixture(t);
  f.place(first).finish("unanswered");
  const { session, events } = await f.open();
  assert.equal(session.state, "open_turn");
  assert.deepEqual(f.watches, []);
  assert.deepEqual(events, []);

  await session.recover();
  assert.deepEqual(await session.turnEnd(), { status: "failed" });
  assert.equal(session.state, "idle");
  assert.deepEqual(events, [["idle", { type: "turn_end", status: "failed" }]]);
  assert.deepEqual(f.watches, [1]);
  assert.deepEqual(f.submissions, []);
});

test("a late answer from a closed session cannot idle the later input on reopen", async (t) => {
  const f = fixture(t);
  const firstInput = f.place(first);
  const old = await f.open();
  assert.equal(old.session.state, "open_turn");
  assert.deepEqual(f.watches, []);
  await old.session.recover();
  assert.equal(old.session.state, "open_turn");
  assert.deepEqual(f.watches, [1]);

  // The first answer is durable, but the old watch is still reading its text.
  firstInput.finish("done", 22);
  assert.equal(await f.answerRead.promise, 22);
  assert.equal(old.session.state, "open_turn");
  await old.session.close();
  assert.equal(old.session.state, "open_turn");

  const later = f.place("later");
  const { session, events } = await f.open();
  assert.equal(session.state, "open_turn");
  assert.deepEqual(f.watches, [1]);
  await assert.rejects(session.turnEnd(), /pi: no turn is in flight/);
  await session.recover();
  assert.deepEqual(f.watches, [1, 2]);
  assert.deepEqual(f.submissions, []);
  assert.equal(session.state, "open_turn");
  const end = session.turnEnd();

  f.answer.resolve({ model: [{ role: "assistant", content: "Older." }] });
  assert.deepEqual(await old.session.turnEnd(), completed);
  assert.equal(old.session.state, "idle");
  assert.deepEqual(old.events, [
    ["open_turn", { type: "text", delta: "Older." }],
    ["open_turn", { type: "text_end" }],
    ["idle", { type: "turn_end", status: "completed" }],
  ]);
  assert.equal(session.state, "open_turn");
  assert.deepEqual(events, []);
  assert.equal(await Promise.race([end, "pending"]), "pending");

  later.finish();
  assert.deepEqual(await end, completed);
  assert.equal(session.state, "idle");
  assert.deepEqual(events, [["idle", { type: "turn_end", status: "completed" }]]);
  assert.deepEqual(f.submissions, []);
});

test("a rejected wait reports interruption and keeps the open turn until settlement", async (t) => {
  const f = fixture(t);
  const input = f.place(first);
  const { session, events } = await f.open();
  assert.equal(session.state, "open_turn");
  assert.deepEqual(f.watches, []);
  await session.recover();
  assert.equal(session.state, "open_turn");
  assert.deepEqual(f.watches, [1]);
  assert.deepEqual(f.submissions, []);

  input.reject(new Error("claim lost"));
  assert.deepEqual(await session.turnEnd(), { status: "interrupted", error: "claim lost" });
  assert.equal(session.state, "open_turn");
  assert.deepEqual(events, [["open_turn", { type: "turn_end", status: "interrupted" }]]);

  const settlement = session.settleOpenTurn();
  assert.equal(session.state, "open_turn");
  assert.deepEqual(f.stops, ["abort"]);
  assert.equal(await Promise.race([settlement, "pending"]), "pending");
  f.abort.resolve();
  await f.settling.promise;
  assert.deepEqual(f.stops, ["abort", "idle"]);
  assert.equal(session.state, "open_turn");
  assert.equal(await Promise.race([settlement, "pending"]), "pending");
  f.idle.resolve();
  await settlement;
  assert.equal(session.state, "idle");
  assert.deepEqual(f.submissions, []);
  assert.deepEqual(f.watches, [1]);
  assert.equal(events.length, 1);
});

test("interrupt waits for abort alone and leaves the durable result to the watch", async (t) => {
  const f = fixture(t);
  const input = f.place(first);
  const { session, events } = await f.open();
  assert.equal(session.state, "open_turn");
  await session.recover();
  const end = session.turnEnd();
  const interrupted = session.interrupt();
  assert.equal(session.state, "open_turn");
  assert.deepEqual(f.stops, ["abort"]);
  assert.equal(await Promise.race([interrupted, "pending"]), "pending");
  f.abort.resolve();
  await interrupted;
  assert.deepEqual(f.stops, ["abort"]);
  assert.equal(session.state, "open_turn");
  assert.deepEqual(events, []);
  assert.equal(await Promise.race([end, "pending"]), "pending");

  input.finish("unanswered");
  assert.deepEqual(await end, { status: "failed" });
  assert.equal(session.state, "idle");
  assert.deepEqual(events, [["idle", { type: "turn_end", status: "failed" }]]);
});

test("both closes withdraw the port and return while the durable wait is pending", async (t) => {
  const f = fixture(t);
  const input = f.place(first);
  const { session, events } = await f.open();
  assert.equal(session.state, "open_turn");
  await session.recover();
  const end = session.turnEnd();
  assert.ok(session.port("side"));
  const closing = session.close();
  assert.equal(session.state, "open_turn");
  assert.ok(!session.port("side"));
  const again = session.close();
  await Promise.all([closing, again]);
  assert.equal(session.state, "open_turn");
  assert.ok(!session.port("side"));
  assert.deepEqual(f.stops, []);
  assert.deepEqual(events, []);
  assert.equal(await Promise.race([end, "pending"]), "pending");

  input.finish();
  assert.deepEqual(await end, completed);
  assert.equal(session.state, "idle");
  assert.ok(!session.port("side"));
  assert.deepEqual(events, [["idle", { type: "turn_end", status: "completed" }]]);
});
