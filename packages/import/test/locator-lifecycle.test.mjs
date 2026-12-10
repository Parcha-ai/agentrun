import assert from "node:assert/strict";
import { test } from "node:test";
import { locatorWriter } from "../dist/home.js";
import { addRecord, ownerOf, recordIndex } from "../dist/record-index.js";
import { packed, packInto } from "../dist/record-key.js";

const source = "claude-code";
const commit = (writer, attempt, cursor, resumed = false) =>
  writer.moveLocator({ kind: "commit", attempt, result: { cursor, resumed, read: 5 } });
const fail = (writer, attempt) => writer.moveLocator({ kind: "fail", attempt });
const indexOf = (...keys) => {
  const index = recordIndex();
  for (const key of keys) addRecord(index, packInto(key, packed()), 0);
  return index;
};
const owner = (index, key) => ownerOf(index, packInto(key, packed()));

test("locator lifecycle accepts only events for its active attempt", async (t) => {
  const events = {
    mark: (writer) => writer.begin("next"),
    add: (_writer, attempt) => attempt.seen.add("u:extra"),
    commit: (writer, attempt) => commit(writer, attempt, "new", attempt.cursor !== undefined),
    restart: (writer, attempt) => commit(writer, attempt, "new"),
    fail,
    reset: (writer) => writer.reset(),
  };
  const table = [
    ["settled", ["mark", "reset"]],
    ["fresh", ["add", "commit", "restart", "fail"]],
    ["resumed", ["add", "commit", "restart", "fail"]],
    ["stale", []],
    ["reset", []],
  ];
  for (const [phase, allowed] of table) for (const [event, move] of Object.entries(events)) {
    await t.test(`${phase} × ${event}`, () => {
      const state = { read: 0 };
      const writer = locatorWriter(state, source);
      const first = writer.begin("first");
      first.seen.add("u:shared");
      commit(writer, first, "first cursor");
      const resumed = phase === "resumed";
      if (resumed) {
        const old = writer.begin("target");
        old.seen.add("u:old");
        assert.equal(old.seen.has("u:shared"), true);
        commit(writer, old, "old");
        const copy = writer.begin("copy");
        assert.equal(copy.seen.has("u:old"), true);
        commit(writer, copy, "copy cursor");
      }
      const attempt = phase === "fresh" || resumed ? writer.begin("target") : first;
      const before = state.read;
      if (attempt !== first) {
        attempt.seen.add("u:partial");
        assert.equal(attempt.seen.has("u:shared"), true);
      }
      if (phase === "stale") writer.begin("replacement");
      if (phase === "reset") writer.reset();
      if (!allowed.includes(event)) {
        assert.throws(() => move(writer, attempt), /locator read/);
        assert.equal(state.read, before);
        return;
      }
      move(writer, attempt);
      const kept = state.sources[source];
      if (event === "add") assert.notEqual(owner(kept.owners, "u:extra"), -1);
      if (event === "commit" || event === "restart") {
        assert.equal(kept.cursors.get("target"), "new");
        assert.notEqual(owner(kept.owners, "u:partial"), -1);
        assert.deepEqual([...kept.copied.get("target")], ["first"]);
        assert.equal(state.read, before + 5);
        assert.equal(writer.needsReplay, resumed && event === "restart");
      }
      if (event === "fail") {
        assert.equal(kept.cursors.has("target"), false);
        assert.equal(kept.copied.has("target"), false);
        assert.equal(owner(kept.owners, "u:partial"), -1);
        assert.equal(owner(kept.owners, "u:old"), -1);
        assert.notEqual(owner(kept.owners, "u:shared"), -1);
        assert.equal(writer.needsReplay, resumed);
        assert.equal(state.read, before);
      }
      if (event === "reset") assert.equal(state.sources[source], undefined);
    });
  }
});

test("a worker's added keys and missed keys must both be disjoint before it can commit", () => {
  const writer = locatorWriter(undefined, source);
  const first = writer.begin("first");
  first.seen.add("u:shared");
  commit(writer, first, undefined);
  const attempt = writer.begin("target");
  const take = (mine, missed) => writer.moveLocator({ kind: "worker", attempt, result: { ok: true, sessions: [], mine: indexOf(...mine), missed: indexOf(...missed) } });
  assert.equal(take(["u:shared"], []), false, "an added key overlaps");
  assert.equal(take(["u:uncommitted"], ["u:shared"]), false, "a missed key overlaps");
  assert.equal(attempt.seen.has("u:uncommitted"), false);
  assert.equal(take(["u:worker"], ["u:absent"]), true);
  assert.throws(() => commit(writer, attempt, undefined), /locator read/);
  const next = writer.begin("next");
  assert.equal(next.seen.has("u:worker"), true);
  assert.equal(next.seen.has("u:uncommitted"), false);
  fail(writer, next);
});
