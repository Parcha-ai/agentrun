import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { Followers } from "../dist/follower.js";

const row = (id, seq, fields) => ({
  id, seq, created_at: "2026-01-01T00:00:00Z", text: null,
  summary: null, tool_name: null, tool_use_id: null, tool_status: null,
  ...fields,
});
const opening = row("text", 1, { kind: "text_block", text: "First words" });
const more = row("more", 2, { kind: "text_block", text: "New words" });
const work = (rows, next_after = rows.at(-1).seq, fields = {}) => ({
  status: "working", reset: false, rows, drop: [], final: false, has_more: false, next_after, ...fields,
});

function fixture(t, runView) {
  const trace = [];
  const waiters = [];
  const scripts = [];
  const gates = [];
  const gate = () => {
    const { promise, resolve } = Promise.withResolvers();
    gates.push(resolve);
    return { promise, resolve };
  };
  const record = (...entry) => {
    trace.push(entry);
    for (const check of waiters) check();
  };
  const observed = (kind, count = 1) => new Promise((resolve) => {
    const check = () => {
      if (trace.filter(([event]) => event === kind).length >= count) resolve();
    };
    waiters.push(check);
    check();
  });
  const followers = new Followers({
    client: { runs: { async *follow(_id, { after, signal }) {
      record("follow", after ?? null);
      const script = scripts.shift();
      assert.ok(script, "a timeline follow was scripted");
      yield* script(signal);
    } } },
    async run() {
      record("view");
      assert.ok(runView, "a run view was scripted");
      return runView;
    },
    consoleUrl: () => "https://agentrun.example/#/runs/example",
  }, (line) => record("log", line));
  t.after(async () => {
    for (const resolve of gates) resolve();
    await followers.close();
  });

  function thread(name, rejection) {
    return {
      async post(message) {
        if (!message?.[Symbol.asyncIterator]) {
          // Capture the JSON shape passed to the adapter, without unset SDK fields.
          record("post", name, typeof message === "string" ? message : JSON.parse(JSON.stringify(message)));
          return;
        }
        const reject = rejection;
        rejection = undefined;
        record("open", name);
        for await (const chunk of message) {
          record("chunk", name, chunk);
          if (reject && !reject.drained) {
            await reject.promise;
            throw new Error("post refused");
          }
        }
        record("drained", name);
        if (reject) {
          await reject.promise;
          throw new Error("post refused");
        }
      },
      async startTyping(text) { record("typing", name, text); },
    };
  }
  return {
    trace, scripts, gate, observed,
    follow: (name, rejection) => followers.follow("example", thread(name, rejection)),
    close: () => followers.close(),
  };
}

function useClock(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  syncBuiltinESMExports(); // The follower's pause uses the ESM timers/promises binding.
  t.after(() => {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
}

const openingTrace = [["follow", null], ["open", "first"], ["chunk", "first", "First words"]];
const failedPost = ["log", "run example: streaming to Slack failed: post refused"];
const question = { status: "input_required", pending: { kind: "question", question: "Which region?", asked_at: opening.created_at } };
const questionPost = ["post", "first", "*Question:* Which region?\nReply in this thread to answer."];
const shortAnswer = row("answer", 3, { kind: "final_answer", text: "Answer" });
const completed = work([opening, shortAnswer], 3, { status: "completed", final: true });

function expectTrace(t, trace, expected) {
  t.diagnostic(JSON.stringify(trace));
  assert.deepEqual(trace, expected);
}

for (const followFirst of [false, true]) {
  test(`new work opens a fresh stream when follow-up comes ${followFirst ? "before" : "after"} rejection`, { timeout: 5_000 }, async (t) => {
    const f = fixture(t);
    useClock(t);
    const reject = f.gate();
    const disconnect = f.gate();
    const processed = f.gate();
    f.scripts.push(async function* () {
      yield work([opening]);
      await disconnect.promise;
      throw new Error("timeline disconnected");
    }, async function* () {
      yield work([opening, more], 2, { reset: true });
      processed.resolve();
    });

    f.follow("first", reject);
    await f.observed("chunk");
    if (followFirst) f.follow("latest");
    reject.resolve();
    await f.observed("log");
    if (!followFirst) f.follow("latest");
    disconnect.resolve();
    await f.observed("log", 2);
    t.mock.timers.tick(1_000);
    await processed.promise;
    await f.close();

    assert.deepEqual(f.trace.filter(([kind]) => kind === "follow"), [["follow", null], ["follow", 1]], "reconnect keeps the cursor");
    assert.deepEqual(f.trace.filter(([kind]) => kind === "open" || kind === "chunk"), [
      ["open", "first"], ["chunk", "first", "First words"],
      ["open", "latest"], ["chunk", "latest", "\n\nNew words"],
    ], "the fresh stream takes new work once, without replay");
    assert.equal(f.trace.filter(([, line]) => typeof line === "string" && line.includes("streaming to Slack failed")).length, 1);
  });
}

test("an approval card still posts after a stream rejection without a follow-up", { timeout: 5_000 }, async (t) => {
  const f = fixture(t, {
    status: "input_required",
    pending: { kind: "approval", id: "approval", tool: "check", summary: "Inspect the report." },
  });
  const reject = f.gate();
  const later = f.gate();
  f.scripts.push(async function* () {
    yield work([opening]);
    await later.promise;
    yield work([more], 2, { status: "input_required" });
  });

  f.follow("first", reject);
  await f.observed("chunk");
  reject.resolve();
  await f.observed("log");
  later.resolve();
  await f.observed("post");
  await f.close();

  expectTrace(t, f.trace, [...openingTrace, failedPost, ["view"], [
    "post", "first", {
      type: "card", title: "Needs approval", children: [
        { type: "text", content: "The run wants to use *check*." },
        { type: "text", content: "Inspect the report." },
        { type: "text", content: "Approve or deny it in the console; the run goes on once you do." },
        { type: "actions", children: [{ type: "link-button", url: "https://agentrun.example/#/runs/example", label: "Open in console" }] },
      ],
    },
  ]]);
});

for (const rejected of [false, true]) {
  test(`the final-answer tail follows the existing ${rejected ? "rejected" : "working"} stream path`, { timeout: 5_000 }, async (t) => {
    const f = fixture(t, { result: { final_answer: "Answer plus its tail" } });
    const reject = f.gate();
    const finish = f.gate();
    const processed = f.gate();
    f.scripts.push(async function* () {
      yield work([opening]);
      await finish.promise;
      yield completed;
      processed.resolve();
    });

    f.follow("first", rejected ? reject : undefined);
    await f.observed("chunk");
    if (rejected) {
      reject.resolve();
      await f.observed("log");
    }
    finish.resolve();
    await processed.promise;
    await f.close();

    expectTrace(t, f.trace, rejected ? [...openingTrace, failedPost, ["view"]] : [
      ...openingTrace, ["view"], ["chunk", "first", "\n\nAnswer"],
      ["chunk", "first", " plus its tail"], ["drained", "first"],
    ]);
  });
}

test("timeline timeouts after a stream rejection keep the cursor and the loss notice", { timeout: 5_000 }, async (t) => {
  const f = fixture(t);
  useClock(t);
  const reject = f.gate();
  const timeOut = f.gate();
  function* timeout() { throw new Error("timeline timed out"); }
  f.scripts.push(async function* () {
    yield work([opening]);
    await timeOut.promise;
    yield* timeout();
  }, timeout, timeout);

  f.follow("first", reject);
  await f.observed("chunk");
  reject.resolve();
  await f.observed("log");
  timeOut.resolve();
  await f.observed("log", 2);
  t.mock.timers.tick(1_000);
  await f.observed("log", 3);
  t.mock.timers.tick(2_000);
  await f.observed("post");
  await f.close();

  const timeoutLog = ["log", "run example: reading its timeline failed: timeline timed out"];
  expectTrace(t, f.trace, [
    ...openingTrace, failedPost, timeoutLog, ["follow", 1], timeoutLog, ["follow", 1], timeoutLog,
    ["post", "first", "I lost this run's timeline (timeline timed out). <https://agentrun.example/#/runs/example|Open it in the console>."],
  ]);
});

test("a rejection from a closing stream cannot block the next stretch", { timeout: 5_000 }, async (t) => {
  const f = fixture(t, question);
  const reject = { ...f.gate(), drained: true };
  const next = f.gate();
  const processed = f.gate();
  f.scripts.push(async function* () {
    yield work([opening]);
    await next.promise;
    yield work([opening], 1, { status: "input_required" });
    yield work([more]);
    processed.resolve();
  });

  // Only the first streaming post rejects. The boundary closes its queue before it settles.
  f.follow("first", reject);
  await f.observed("chunk");
  next.resolve();
  await f.observed("drained");
  reject.resolve();
  await processed.promise;
  await f.close();

  expectTrace(t, f.trace, [
    ...openingTrace, ["drained", "first"], failedPost, ["view"], questionPost,
    ["open", "first"], ["chunk", "first", "New words"], ["drained", "first"],
  ]);
});

test("tool progress keeps using the open stream through shutdown", { timeout: 5_000 }, async (t) => {
  const f = fixture(t);
  const next = f.gate();
  const held = f.gate();
  const call = row("use", 2, { kind: "tool_use", tool_name: "check", tool_use_id: "call" });
  const result = row("result", 3, { kind: "tool_result", tool_name: "check", tool_use_id: "call", tool_status: "completed" });
  f.scripts.push(async function* (signal) {
    yield work([opening]);
    await next.promise;
    yield work([call, result]);
    if (!signal.aborted) await Promise.race([held.promise, new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))]);
  });

  f.follow("first");
  await f.observed("chunk");
  next.resolve();
  await f.observed("chunk", 3);
  await f.close();

  expectTrace(t, f.trace, [
    ...openingTrace, ["typing", "first", "Running check…"],
    ["chunk", "first", { type: "task_update", id: "call", title: "check", status: "in_progress" }],
    ["chunk", "first", { type: "task_update", id: "call", title: "check", status: "complete" }],
    ["drained", "first"],
  ]);
});
