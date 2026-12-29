import assert from "node:assert/strict";
import { test } from "node:test";
import { turnRouting } from "../dist/harness-opencode/turn-routing.js";

const completed = { status: "completed" };
const answer = (text) => ({
  parts: [{ kind: "text", id: "part", text }],
  error: { kind: "absent" },
  cut: { kind: "absent" },
});

test("a cancelled read cannot publish after its replacement starts in the same turn", async () => {
  const deltas = [];
  const turns = turnRouting((delta) => deltas.push(delta));
  const turn = turns.open("prompt");
  turns.dispatch(turn.token, { kind: "accepted", catchUp: () => assert.fail("caught up without a reconnect") });

  function holdRead() {
    const reply = Promise.withResolvers();
    turns.dispatch(turn.token, {
      kind: "read-start",
      async run(read) {
        const text = await reply.promise;
        turns.dispatch(turn.token, { kind: "read-back", read: read.id, recovered: answer(text) });
      },
      failed: () => assert.fail("catch-up threw"),
    });
    const read = turn.phase;
    assert.equal(read.kind, "reading");
    return { reply, read };
  }

  const old = holdRead();
  turns.dispatch(turn.token, { kind: "disconnected" });
  assert.equal(old.read.signal.aborted, true);
  const replacement = holdRead();
  old.reply.resolve("Stale.");
  await old.read.done;
  assert.equal(turn.phase, replacement.read);
  assert.deepEqual(deltas, []);

  replacement.reply.resolve("Done.");
  await replacement.read.done;
  assert.deepEqual(await turn.ended, completed);
  assert.deepEqual(deltas, ["Done."]);
  assert.equal(turn.finalText, "Done.");
});

test("a delayed HTTP refusal cannot end a newer turn with the same message ID", async () => {
  const turns = turnRouting(() => assert.fail("an HTTP refusal spoke"));
  const first = turns.open("prompt");
  const late = Promise.withResolvers();
  const callback = late.promise.then(() => turns.dispatch(first.token, {
    kind: "refused",
    outcome: { status: "failed", error: "the old prompt was refused" },
  }));
  turns.dispatch(first.token, { kind: "finish", outcome: completed });
  assert.deepEqual(await first.ended, completed);
  turns.dispatch(first.token, { kind: "release" });

  const second = turns.open("prompt");
  late.resolve();
  assert.equal(await callback, false);
  assert.equal(second.phase.kind, "posting");
  turns.dispatch(second.token, { kind: "finish", outcome: completed });
  assert.deepEqual(await second.ended, completed);
});

test("an error stands until an answer ends the turn: one that calls a tool, or a late word on an older step, clears nothing", async () => {
  const endAfter = async (...answers) => {
    const turns = turnRouting(() => {});
    const turn = turns.open("prompt");
    turns.dispatch(turn.token, { kind: "accepted", catchUp: () => {} });
    turns.dispatch(turn.token, { kind: "error", error: { kind: "present", value: "refused for length" } });
    for (const ends of answers) turns.dispatch(turn.token, { kind: "finished-answer", cut: { kind: "absent" }, ends });
    turns.dispatch(turn.token, { kind: "idle" });
    return turn.ended;
  };
  assert.deepEqual(await endAfter(), { status: "failed", error: "refused for length" });
  assert.deepEqual(await endAfter(false), { status: "failed", error: "refused for length" });
  assert.deepEqual(await endAfter(false, true), completed);
});
