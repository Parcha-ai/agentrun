import assert from "node:assert/strict";
import { test } from "node:test";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { createApprovalReads } from "../dist/runner/loop/approval-reads.js";

const ask = (callId) => ({ kind: KINDS.ask, data: { callId } });
const answer = (callId, approved) => ({ kind: KINDS.answer, data: { callId, approved } });
const command = (kind, approval) => ({ kind, body: { approval } });

function claim(entries = []) {
  const log = [];
  const live = {
    inbox: [],
    context: "first",
    readyOrOver: async () => { log.push("ready"); },
    harness: {
      async root(context) {
        log.push(["root", context]);
        return { id: 9 };
      },
    },
    gate: {
      sealed: false,
      journal: {
        async scanEntries(query, limit, cursor, context) {
          log.push(["scan", query, limit, cursor, context]);
          return { items: entries };
        },
      },
    },
    parkPending: false,
  };
  return { live, log, ...createApprovalReads(live) };
}

for (const approved of [true, false]) {
  test(`a journal answer of ${approved} stands over a contrary command without waiting for delivery`, async () => {
    const { live, approvedOf } = claim([answer("other", !approved), answer("a", approved)]);
    live.inbox.push(command(approved ? "deny" : "approve", "a"));
    Object.defineProperty(live, "delivery", { get: () => assert.fail("already answered") });
    assert.equal(await approvedOf("a"), approved);
    assert.equal(live.inbox.length, 1);
  });
}

test("once the run stops no command approves a call", async () => {
  const { live, approvedOf } = claim([ask("a")]);
  live.inbox.push(command("approve", "a"));
  assert.equal(await approvedOf("a"), true);
  live.reason = { kind: "command", commandId: 9 };
  assert.equal(await approvedOf("a"), false);
});

test("without a journal answer the first matching command after delivery wins", async () => {
  const { live, approvedOf } = claim([ask("a"), answer("other", true)]);
  const waiting = Promise.withResolvers();
  const delivery = Promise.withResolvers();
  Object.defineProperty(live, "delivery", {
    get() {
      waiting.resolve();
      return delivery.promise;
    },
  });
  const pending = approvedOf("a");
  await Promise.race([waiting.promise, pending.then(() => assert.fail("read before delivery"))]);
  const allow = command("approve", "a");
  const deny = command("deny", "a");
  live.inbox.push(command("deny", "other"), allow, deny);
  delivery.resolve();
  assert.equal(await pending, true);
  assert.equal(live.inbox[1], allow);
  live.inbox.splice(1, 1);
  assert.equal(await approvedOf("a"), false);
  assert.equal(await approvedOf("absent"), false);
});

test("an inbox lookup checks kind before reading approval and leaves the row in place", () => {
  const { live, inboxAnswer } = claim();
  const reads = [];
  const row = (kind, approval) => ({
    get kind() { reads.push(kind); return kind; },
    get body() { reads.push(approval); return { approval }; },
  });
  assert.equal(inboxAnswer("a"), undefined);
  assert.deepEqual(reads, []);
  const first = row("deny", "a");
  const next = row("approve", "a");
  live.inbox.push(row("stop", "a"), row("approve", "b"), first, next);
  assert.equal(inboxAnswer("a"), first);
  assert.deepEqual(reads, ["stop", "stop", "approve", "b", "deny", "deny", "a"]);
  assert.equal(live.inbox.length, 4);
  live.inbox.splice(2, 1);
  assert.equal(inboxAnswer("a"), next);
});

test("a claim shares its first unanswered set across concurrent reads and replacement passes", async () => {
  const { live, askStands, log } = claim([ask("a"), ask("b"), answer("b", false), ask("c"), answer("c", true)]);
  assert.deepEqual(await Promise.all(["a", "b", "c", "other"].map(askStands)), [true, false, false, false]);
  const replacement = claim([answer("a", true), ask("d")]);
  live.gate = replacement.live.gate;
  live.harness = replacement.live.harness;
  assert.equal(await askStands("a"), true);
  assert.equal(await askStands("d"), false);
  assert.equal(log.length, 2);
  assert.deepEqual(replacement.log, []);
  assert.equal(await replacement.askStands("a"), false);
  assert.equal(await replacement.askStands("d"), true);
});

test("a failed shared read is retried by the next call in that claim", async () => {
  const { live, askStands } = claim();
  const fault = new Error("read failed");
  let scans = 0;
  live.gate.journal.scanEntries = async () => {
    if (++scans === 1) throw fault;
    return { items: [ask("b")] };
  };
  await Promise.all([assert.rejects(askStands("a"), fault), assert.rejects(askStands("b"), fault)]);
  assert.equal(scans, 1);
  assert.equal(await askStands("b"), true);
  assert.equal(await askStands("a"), false);
  assert.equal(scans, 2);
});

test("a missing approval is refused before readiness or any resource read", async () => {
  const { live, waitsFor, log } = claim();
  for (const key of ["gate", "harness"]) {
    Object.defineProperty(live, key, { get: () => assert.fail(key) });
  }
  assert.equal(await waitsFor(undefined), false);
  assert.deepEqual(log, []);
});

test("the command reads the pass that opened, even when no resources existed at dispatch", async () => {
  const ready = Promise.withResolvers();
  const live = { inbox: [], readyOrOver: () => ready.promise };
  const { waitsFor } = createApprovalReads(live);
  const pending = waitsFor("a");
  const pass = claim([ask("a")]);
  Object.assign(live, { gate: pass.live.gate, harness: pass.live.harness, context: "opened" });
  ready.resolve();
  assert.equal(await pending, true);
  assert.deepEqual(pass.log, [
    ["root", "opened"],
    ["scan", { conversationId: 9, order: "ascending" }, 500, undefined, "opened"],
  ]);
});

test("a command keeps the captured gate through root lookup but reads context again for the scan", async () => {
  const { live, waitsFor, log } = claim([ask("a")]);
  live.harness.root = async () => {
    live.context = "updated";
    live.gate = claim([answer("a", false)]).live.gate;
    return { id: 10 };
  };
  assert.equal(await waitsFor("a"), true);
  assert.deepEqual(log, ["ready", ["scan", { conversationId: 10, order: "ascending" }, 500, undefined, "updated"]]);
});

test("a command is eligible only for a matching unanswered ask, including on a later page", async () => {
  const { live, waitsFor } = claim();
  live.gate.journal.scanEntries = async (_query, _limit, cursor) => cursor === undefined
    ? { items: [ask("a"), ask("b")], next: "more" }
    : { items: [answer("a", true), answer("other", false)] };
  assert.equal(await waitsFor("a"), false);
  assert.equal(await waitsFor("b"), true);
  assert.equal(await waitsFor("c"), false);
});

for (const state of ["no gate", "no harness", "sealed", "parking"]) {
  test(`defer the answer to the next claim for ${state}`, async () => {
    const { live, waitsFor, log } = claim([ask("a")]);
    if (state === "no gate") live.gate = undefined;
    if (state === "no harness") live.harness = undefined;
    if (state === "sealed") live.gate.sealed = true;
    if (state === "parking") live.parkPending = true;
    assert.equal(await waitsFor("a"), "later");
    assert.deepEqual(log, ["ready"]);
  });
}

for (const sealed of [true, false]) {
  test(`a failed command read checks the original gate (sealed=${sealed})`, async () => {
    const { live, waitsFor } = claim();
    const original = live.gate;
    const fault = new Error("scan failed");
    original.journal.scanEntries = async () => {
      original.sealed = sealed;
      live.gate = { sealed: !sealed };
      throw fault;
    };
    if (sealed) assert.equal(await waitsFor("a"), "later");
    else await assert.rejects(waitsFor("a"), fault);
  });
}

test("approvedOf reads the current journal and context once the root is known", async () => {
  const { live, approvedOf } = claim([answer("a", true)]);
  const replacement = claim([answer("a", false)]);
  live.harness.root = async () => {
    live.context = "second";
    live.gate = replacement.live.gate;
    return { id: 11 };
  };
  assert.equal(await approvedOf("a"), false);
  assert.deepEqual(replacement.log, [
    ["scan", { conversationId: 11, order: "ascending" }, 500, undefined, "second"],
  ]);
});
