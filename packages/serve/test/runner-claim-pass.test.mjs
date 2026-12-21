// The creating commit belongs to one opening pass. It can run while
// the spec is being built, or finish after a retry replaced the spec.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { createClaimOpen } from "../dist/runner/loop/claim-open.js";

const root = { id: ROOT_CONVERSATION_ID };
const child = { id: 7, owner: { conversationId: root.id, taskId: "task" } };
const spec = (...onConversation) => ({ lifecycle: { onConversation } });

function fixture() {
  const log = [];
  const live = {
    get specNow() {
      log.push("read spec");
      return this.current;
    },
  };
  const begin = createClaimOpen(live);
  const doc = { owed: false };
  const tx = {
    async appendEntry(id, entry) {
      log.push(["append", id, entry.kind]);
    },
    async doc(key, id) {
      assert.equal(id, root.id);
      const { kind, version, scope, history, fork, initial, checkpointWhen } = key.definition;
      assert.deepEqual({ version, scope, history, fork }, { version: 1, scope: "conversation", history: "latest", fork: "initial" });
      assert.deepEqual(initial(), { owed: false });
      assert.equal(checkpointWhen(), false);
      log.push(["doc", kind, id]);
      return doc;
    },
  };
  function hook(name) {
    return (writer, id) => {
      assert.equal(writer, tx);
      log.push([name, id, doc.owed]);
    };
  }
  return { begin, log, live, tx, doc, hook };
}

const readDoc = ["doc", "agentrun.root-writes-owed", root.id];

test("only an agent conversation reads the live spec, including a task-owned child before the root", async () => {
  const { begin, live, log, tx, hook } = fixture();
  const pass = begin();
  live.current = spec(hook("first"));
  await pass.conversationCreated(tx, { id: 5 });
  assert.deepEqual(log, []);
  assert.equal(pass.rootMade, false);
  await pass.conversationCreated(tx, child);
  assert.equal(pass.rootMade, false);
  pass.publishSpec();
  live.current = spec(hook("second"));
  await pass.conversationCreated(tx, root);
  assert.equal(pass.rootMade, true);
  assert.deepEqual(log, ["read spec", ["first", 7, false], "read spec", ["second", root.id, false]]);
});

test("publication during an append is visible after all queued entries land", async () => {
  const { begin, live, log, tx, hook } = fixture();
  const pass = begin();
  const hold = Promise.withResolvers();
  const append = tx.appendEntry;
  tx.appendEntry = async (id, entry) => {
    assert.equal(pass.rootMade, true);
    await append(id, entry);
    if (entry.kind === "runner") await hold.promise;
  };
  for (const kind of ["runner", "computer", "phase"]) {
    assert.equal(pass.queueIfMissing(undefined, { kind, data: {} }), true);
  }
  const creating = pass.conversationCreated(tx, root);
  await drain();
  assert.deepEqual(log, [["append", root.id, "runner"]]);
  live.current = spec(hook("known"));
  pass.publishSpec();
  hold.resolve();
  await creating;
  assert.deepEqual(log, [
    ["append", root.id, "runner"],
    ["append", root.id, "computer"],
    ["append", root.id, "phase"],
    "read spec",
    ["known", root.id, false],
  ]);
});

test("publication on the replacement pass cannot discharge the old root's debt", async () => {
  const { begin, live, log, tx, doc, hook } = fixture();
  const old = begin();
  const hold = Promise.withResolvers();
  tx.appendEntry = () => hold.promise;
  old.queueIfMissing(undefined, { kind: "phase", data: {} });
  const creating = old.conversationCreated(tx, root);
  const next = begin();
  live.current = spec(hook("next"));
  next.publishSpec();
  hold.resolve();
  await creating;
  assert.deepEqual(log, [readDoc]);
  assert.equal(doc.owed, true);
  assert.equal(next.rootMade, false);
  const write = next.writeOwed(live.current);
  await write(tx);
  await write(tx);
  assert.deepEqual(log, [readDoc, readDoc, ["next", root.id, false], readDoc]);
  assert.equal(doc.owed, false);
});

test("a creating hook reads the replacement spec after an append on an already published pass", async () => {
  const { begin, live, log, tx, hook } = fixture();
  const old = begin();
  live.current = spec(hook("old"));
  old.publishSpec();
  old.queueIfMissing(undefined, { kind: "phase", data: {} });
  const creating = old.conversationCreated(tx, root);
  const next = begin();
  live.current = spec(hook("replacement"));
  next.publishSpec();
  await creating;
  assert.deepEqual(log, [["append", root.id, "phase"], "read spec", ["replacement", root.id, false]]);
});

test("an owed commit uses its own pass's spec after replacement and clears the flag before writing", async () => {
  const { begin, live, log, tx, doc, hook } = fixture();
  const pass = begin();
  await pass.conversationCreated(tx, root);
  assert.equal(doc.owed, true);
  const first = spec();
  live.current = first;
  pass.publishSpec();
  const write = pass.writeOwed(first);
  const hold = Promise.withResolvers();
  const read = tx.doc;
  tx.doc = async (...args) => {
    await hold.promise;
    return read(...args);
  };
  const commit = write(tx);
  const next = begin();
  live.current = spec(hook("wrong pass"));
  next.publishSpec();
  first.lifecycle = spec(hook("one"), hook("two")).lifecycle;
  hold.resolve();
  await commit;
  assert.deepEqual(log, [readDoc, readDoc, ["one", root.id, false], ["two", root.id, false]]);
});

for (const route of ["creating", "owed"]) {
  test(route + " hooks run in order and a rejection escapes the commit", async () => {
    const { begin, live, log, tx, hook } = fixture();
    const pass = begin();
    if (route === "owed") await pass.conversationCreated(tx, root);
    const hold = Promise.withResolvers();
    const error = new Error("write failed");
    live.current = spec(async (writer, id) => {
      hook("first")(writer, id);
      await hold.promise;
    }, () => { log.push("reject"); throw error; }, hook("unreachable"));
    pass.publishSpec();
    const commit = route === "owed" ? pass.writeOwed(live.current)(tx) : pass.conversationCreated(tx, root);
    await drain();
    assert.deepEqual(log.at(-1), ["first", root.id, false]);
    hold.resolve();
    await assert.rejects(commit, (e) => e === error);
    assert.equal(log.at(-1), "reject");
  });
}

test("the root wait returns undefined before a phase and attaches a fresh catch on each read", async () => {
  const pass = createClaimOpen({ said: String })();
  assert.equal(pass.waitForRoot(), undefined);
  const making = Promise.withResolvers();
  const { phase } = pass.bind({ conversation: async () => undefined, root: () => making.promise });
  phase("starting");
  await drain();
  const receivers = [];
  const caught = making.promise.catch;
  making.promise.catch = function (onRejected) {
    receivers.push(this);
    return caught.call(this, onRejected);
  };
  const a = pass.waitForRoot();
  const b = pass.waitForRoot();
  assert.notEqual(a, b);
  assert.notEqual(a, making.promise);
  assert.equal(receivers.length, 2);
  assert.equal(receivers[0], making.promise);
  assert.equal(receivers[1], making.promise);
  pass.takeForCreation();
  making.resolve(root);
  assert.deepEqual(await Promise.all([a, b]), [root, root]);
  await Promise.all([...pass.phaseWrites]);
});

test("a rejected root still settles the wait in one catch reaction", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const pass = createClaimOpen({ said: (e) => e.message })();
  const making = Promise.withResolvers();
  pass.bind({ conversation: async () => undefined, root: () => making.promise }).phase("starting");
  await drain();
  const log = [];
  const wait = pass.waitForRoot().then(value => log.push(["wait", value]));
  making.reject(new Error("lost"));
  queueMicrotask(() => {
    log.push("one");
    queueMicrotask(() => log.push("two"));
  });
  await wait;
  await drain();
  assert.deepEqual(log, ["one", ["wait", undefined], "two"]);
  assert.equal(warn.mock.callCount(), 1);
});
