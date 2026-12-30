// A new claim may find the server's input between recording and sending it.
// Only an empty-turn continue can be spent by a bare turn end.
import assert from "node:assert/strict";
import { test } from "node:test";
import { KINDS } from "../dist/runner/journal-kinds.js";
import {
  CONTINUE_ORIGIN,
  CONTINUE_REQUEST,
  OUTPUT_RETRY_ORIGIN,
  OUTPUT_RETRY_REQUEST,
  continueRan,
  continued,
  continueWritten,
  outputRetried,
  outputRetryWritten,
  recordedTurnEnd,
} from "../dist/runner/loop/turn-replay.js";

const input = (reason) => ({ kind: KINDS.input, data: { origin: { kind: "server", reason } } });
const retry = input("output_retry");
const more = input("continue");
const limit = input("output_continue");
const end = { kind: KINDS.turnEnd };
const pi = { kind: "pi.assistant", model: [{ role: "assistant", content: [] }] };
const model = { kind: KINDS.message, data: { role: "model", text: "done" } };
const person = { kind: KINDS.message, data: { role: "person", text: "done" } };

test("a replacement claim uses the same two server origins and request IDs", () => {
  assert.deepEqual(OUTPUT_RETRY_ORIGIN, { kind: "server", reason: "output_retry" });
  assert.equal(OUTPUT_RETRY_REQUEST, "agentrun:output-retry");
  assert.deepEqual(CONTINUE_ORIGIN, { kind: "server", reason: "continue" });
  assert.equal(CONTINUE_REQUEST, "agentrun:continue");
});

// Each pair of flags separates the evidence that a claim wrote an input
// from the evidence that the model answered after that particular input.
for (const [name, entries, retryWritten, retried, written, answered, ran] of [
  ["no record", [], false, false, false, false, false],
  ["answers without inputs", [pi, model, end], false, false, false, false, false],
  ["retry recorded before a crash", [retry], true, false, false, false, false],
  ["continue recorded before a crash", [more], false, false, true, false, false],
  ["retry ended unanswered", [retry, end], true, false, false, false, false],
  ["continue ended unanswered", [more, end], false, false, true, false, true],
  ["end before continue", [end, more], false, false, true, false, false],
  ["old CLI answer", [model, retry, more], true, false, true, false, false],
  ["old Pi answer", [pi, more, retry], true, false, true, false, false],
  ["a person replied", [retry, more, person], true, false, true, false, false],
  ["empty Pi answer to retry", [retry, pi], true, true, false, false, false],
  ["empty Pi answer to continue", [more, pi], false, false, true, true, true],
  ["CLI answer to retry", [retry, model], true, true, false, false, false],
  ["CLI answer to continue", [more, model], false, false, true, true, true],
  ["one later answer", [retry, more, pi], true, true, true, true, true],
  ["newer retry", [retry, pi, retry], true, false, false, false, false],
  ["newer continue", [more, model, more], false, false, true, false, false],
  ["newer continue after end", [more, end, more], false, false, true, false, false],
  ["answer then continue", [retry, pi, more], true, true, true, false, false],
  ["answer then retry", [more, model, retry], true, false, true, true, true],
  ["provider limit only", [limit, model, end], false, false, false, false, false],
  ["limit after both answers", [more, retry, model, limit], true, true, true, true, true],
  ["limit between inputs", [retry, model, limit, more, end], true, true, true, false, true],
  ["limit before both", [limit, pi, more, retry], true, false, true, false, false],
]) {
  test(`replay of server turns with ${name}`, () => {
    assert.equal(outputRetryWritten(entries), retryWritten, "retry written");
    assert.equal(outputRetried(entries), retried, "retry answered");
    assert.equal(continueWritten(entries), written, "continue written");
    assert.equal(continued(entries), answered, "continue answered");
    assert.equal(continueRan(entries), ran, "continue finished");
  });
}

test("only a server input identifies a retry or continue", () => {
  const entries = [
    {},
    { kind: KINDS.input },
    { kind: KINDS.input, data: null },
    { kind: KINDS.input, data: { origin: "continue" } },
    { kind: KINDS.input, data: { origin: { kind: "person", reason: "output_retry" } } },
    { kind: KINDS.input, data: { origin: { reason: "continue" } } },
    { kind: KINDS.message, data: more.data },
    { kind: "pi.user", data: retry.data },
    input("handed_back"),
    input("cap_raised"),
    model,
    end,
  ];
  assert.equal(outputRetryWritten(entries), false);
  assert.equal(outputRetried(entries), false);
  assert.equal(continueWritten(entries), false);
  assert.equal(continued(entries), false);
  assert.equal(continueRan(entries), false);
});

test("the server origin identifies the turn even without a matching request ID", () => {
  const idOnly = (requestId) => ({ kind: KINDS.input, data: { requestId } });
  assert.equal(outputRetryWritten([idOnly("agentrun:output-retry")]), false);
  assert.equal(continueWritten([idOnly("agentrun:continue")]), false);
  const row = { ...retry, data: { ...retry.data, requestId: "agentrun:continue" } };
  assert.equal(outputRetryWritten([row]), true);
  assert.equal(continueWritten([row]), false);
});

test("only a model message counts as a CLI answer", () => {
  const entries = [
    more,
    retry,
    { kind: KINDS.message },
    { kind: KINDS.message, data: { role: "assistant" } },
    { kind: KINDS.message, data: { role: "steer" } },
    { kind: KINDS.input, data: model.data },
  ];
  assert.equal(outputRetried(entries), false);
  assert.equal(continued(entries), false);
  assert.equal(continueRan(entries), false);
  entries.push({ kind: KINDS.message, data: { role: "model" } });
  assert.equal(outputRetried(entries), true);
  assert.equal(continued(entries), true);
  assert.equal(continueRan(entries), true);
});

// Observe each search on this history alone. Record the slice boundary and
// the rows each predicate visits, including where a successful search stops.
function scan(read, rows) {
  const visits = [];
  function watch(entries, offset) {
    return new Proxy(entries, {
      get(target, key, receiver) {
        if (key === "slice") {
          return (start) => {
            visits.push(["slice", start]);
            return watch(target.slice(start), offset + start);
          };
        }
        if (key === "some" || key === "findLastIndex") {
          return (check) => {
            const search = [key];
            visits.push(search);
            return target[key]((entry, index) => {
              search.push(offset + index);
              return check(entry, index, target);
            });
          };
        }
        return Reflect.get(target, key, receiver);
      },
    });
  }
  const result = read(watch(rows, 0));
  return { result, visits };
}

test("retry existence stops at the first input, its answer follows the last one", () => {
  const rows = [person, retry, pi, retry, more, model, end];
  assert.deepEqual(scan(outputRetryWritten, rows), {
    result: true,
    visits: [["some", 0, 1]],
  });
  assert.deepEqual(scan(outputRetried, rows), {
    result: true,
    visits: [["findLastIndex", 6, 5, 4, 3], ["slice", 4], ["some", 4, 5]],
  });
});

test("the two continue readers start at the latest matching input", () => {
  const rows = [more, model, more, limit, person];
  assert.deepEqual(scan(continueWritten, rows), {
    result: true,
    visits: [["findLastIndex", 4, 3, 2]],
  });
  assert.deepEqual(scan(continued, rows), {
    result: false,
    visits: [["findLastIndex", 4, 3, 2], ["slice", 3], ["some", 3, 4]],
  });
});

test("a continue with an answer needs no turn-end search", () => {
  assert.deepEqual(scan(continueRan, [more, pi, end]), {
    result: true,
    visits: [
      ["findLastIndex", 2, 1, 0],
      ["findLastIndex", 2, 1, 0],
      ["slice", 1],
      ["some", 1],
    ],
  });
});

test("only the recovery read looks for the end of an unanswered continue", () => {
  assert.deepEqual(scan(continueRan, [more, person, end, limit]), {
    result: true,
    visits: [
      ["findLastIndex", 3, 2, 1, 0],
      ["findLastIndex", 3, 2, 1, 0],
      ["slice", 1],
      ["some", 1, 2, 3],
      ["slice", 1],
      ["some", 1, 2],
    ],
  });
});

test("with no matching input the readers never scan for an answer", () => {
  const rows = [limit, end];
  assert.deepEqual(scan(outputRetried, rows), { result: false, visits: [["findLastIndex", 1, 0]] });
  assert.deepEqual(scan(continueRan, rows), {
    result: false,
    visits: [["findLastIndex", 1, 0], ["findLastIndex", 1, 0]],
  });
});

test("origin lookup short-circuits on a different entry kind", () => {
  const note = {
    kind: "pi.user",
    get data() {
      assert.fail("an unrelated entry's data was read");
    },
  };
  const entries = [note, retry, more, note];
  assert.equal(outputRetryWritten(entries), true);
  assert.equal(outputRetried(entries), false);
  assert.equal(continueWritten(entries), true);
  assert.equal(continued(entries), false);
  assert.equal(continueRan(entries), false);
});

const turnStart = { kind: KINDS.turnStart };
const turnEnd = (data) => ({ kind: KINDS.turnEnd, data });
const pause = { kind: "pause" };
const bare = turnEnd({ status: "completed", stop: null });
const failure = turnEnd({ status: "failed", stop: null, error: "no answer from the service" });
const failureRead = { status: "failed", error: "no answer from the service" };
const keySpent = { said: "the budget is spent", at: "2026-01-01T00:00:00.000Z" };

for (const [name, entries, expected] of [
  ["no record", [], undefined],
  ["no turn", [person, model], undefined],
  ["a turn under way", [turnStart, model], undefined],
  ["a completed turn", [turnStart, model, bare], { status: "completed" }],
  ["a failed turn, with rows after its end", [turnStart, failure, model], failureRead],
  ["an open turn after a failed one", [turnStart, failure, turnStart, model], undefined],
  ["the run's end after the turn's", [turnStart, failure, { kind: KINDS.end }], undefined],
  ["a pause after the turn's end", [turnStart, failure, pause], undefined],
  ["a turn's end after a pause", [turnStart, pause, turnStart, bare], { status: "completed" }],
  ["a turn the host stopped", [turnStart, turnEnd({ status: "failed", stop: { reason: "refused" } })], undefined],
  ["a refused model key", [turnStart, turnEnd({ status: "failed", stop: null, keySpent })], { status: "failed", keySpent }],
  ["stale usage", [turnStart, turnEnd({ status: "failed", stop: null, usageStale: true })], { status: "failed", usageStale: true }],
  ["an old row with no stop", [turnEnd({ status: "interrupted" })], { status: "interrupted" }],
]) test(`the newest turn's recorded end: ${name}`, () => {
  assert.deepEqual(recordedTurnEnd(entries, (entry) => entry === pause), expected);
});

for (const next of ["pi.user", KINDS.input]) test(`a new Pi input (${next}) leaves the earlier turn behind`, () => {
  const entries = [{ kind: "pi.user" }, turnEnd({ status: "interrupted", stop: null }), { kind: next }];
  assert.equal(recordedTurnEnd(entries, () => false, true), undefined);
});
