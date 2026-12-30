import assert from "node:assert/strict";
import { test } from "node:test";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { createApprovalAnswers } from "../dist/runner/loop/approval-answers.js";
import { createApprovalReads } from "../dist/runner/loop/approval-reads.js";

const call = { callId: "a", tool: "search", args: { q: "one" }, because: "quota" };
const now = "2026-01-03T00:00:00.000Z";
const ask = { kind: KINDS.ask, data: { callId: "a", tool: "first", price: 0.125, requestedAt: "first" } };
const denial = { callId: "a", approved: false, decision: "deny", answeredAt: now, note: " keep ", by: "message" };
const command = (kind, id = 7) => ({ kind, id, body: { approval: "a", by: "message", note: " keep " } });

function claim(entries = []) {
  const log = [], inbox = [];
  const ready = Promise.withResolvers(), committed = Promise.withResolvers();
  const live = {
    inbox, inboxAnswer: createApprovalReads({ inbox }).inboxAnswer, refusals: 0, delivered: false,
    isoNow() { log.push("clock"); return now; },
    closeParkAdmission(gate) { log.push(["close", gate.name]); },
    claimPhase: { move(event) { log.push(event); } },
    set wakeInbox(wake) { ready.resolve(wake); },
  };
  const answers = createApprovalAnswers(live);
  function bind(name) {
    live.context = name;
    live.mcp = { effectOf(tool) { log.push(["effect", name, tool]); return "destructive"; } };
    live.harness = {
      async root(context) { log.push(["root", name, context]); live.onRoot?.(); return { id: name }; },
      async commit(write, context) {
        log.push(["commit", name, context]);
        await write({ appendEntry(id, entry) { log.push([id, entry]); } });
        committed.resolve();
        if (live.fail) throw live.fail;
      },
    };
    live.gate = {
      name,
      journal: { async scanEntries({ conversationId }, limit, cursor, context) {
        log.push(["scan", name, conversationId, context]);
        return { items: entries };
      } },
      expect(matches, staged) {
        log.push(["expect", name, staged, inbox.map((row) => row.id)]);
        live.matches = matches;
        return live.landed ?? Promise.resolve();
      },
    };
  }
  bind("one");
  return { ...answers, log, inbox, live, bind, committed: committed.promise, ready: ready.promise };
}

test("the first ask pins its card and parks only after the creating commit lands", async () => {
  for (const price of [null, 0, 0.125, "not metered", "priced by usage"]) {
    const c = claim();
    c.bind("two");
    c.live.onRoot = () => c.bind("three");
    const result = c.answerOf(call, price, "alias");
    const entry = { kind: KINDS.ask, data: { callId: "a", tool: "alias", args: call.args, because: "quota", requestedAt: now, price, destructive: true } };
    await c.committed;
    assert.deepEqual(c.log, [
      ["effect", "two", "alias"], ["root", "two", "two"], ["scan", "two", "two", "three"], "clock",
      ["close", "two"], ["expect", "two", { run: { state: "parked", sharesOn: true } }, []], ["commit", "two", "three"], ["two", entry],
    ]);
    assert.equal(await result, "park");
    assert.deepEqual(c.log.at(-1), { type: "park-landed", callId: "a" });
    assert.equal(c.askedCalls.size, 0);
  }
});

test("a recorded answer wins, and only this claim remembers the ask across passes", async () => {
  const answer = { kind: KINDS.answer, data: { callId: "a", approved: false } };
  const c = claim([ask, answer]);
  c.inbox.push(command("approve"));
  assert.equal(await c.answerOf(call, null), answer.data);
  c.bind("two");
  assert.ok(c.askedCalls.has("a"));
  assert.equal(claim().askedCalls.size, 0);
  assert.equal(c.inbox.length, 1);
  assert.equal(c.log.length, 3);
});

test("a wake rechecks the live inbox, a stop leaves the ask and a refused delivery re-parks the original card", async () => {
  for (const reason of ["answer", "stop", "refusal", "delivered"]) {
    const c = claim([ask]);
    const result = c.answerOf(call, 77);
    const wake = await c.ready;
    if (reason === "answer") c.inbox.push(command("deny"));
    if (reason === "stop") c.live.reason = { kind: "shutdown" };
    if (reason === "refusal") c.live.refusals++;
    if (reason === "delivered") c.live.delivered = true;
    wake();
    await Promise.resolve();
    assert.equal(c.inbox.length, 0);
    assert.deepEqual(await result, reason === "answer" ? denial : "park");
    if (reason === "stop") assert.equal(c.log.length, 3);
    if (reason === "refusal" || reason === "delivered") assert.equal(c.log.at(-2)[1].data, ask.data);
  }
});

test("settings wait for delivery and a person's deny stands over either setting", async () => {
  for (const allow of [false, true]) {
    const c = claim([ask]), delivery = Promise.withResolvers();
    c.live.delivery = delivery.promise;
    const result = allow ? c.allowedBySetting(call, 1, "alias") : c.deniedBySetting(call, "alias");
    await Promise.resolve();
    assert.deepEqual(c.log, []);
    c.inbox.push(command("deny"));
    delivery.resolve();
    assert.deepEqual(await result, denial);
    assert.deepEqual(c.log.at(-3), ["expect", "one", { take: [7] }, []]);
  }
});

test("once the run stops a call parks: no answer is taken, none is written and nobody is asked", async () => {
  for (const by of ["allowedBySetting", "deniedBySetting", "answerOf"]) for (const entries of [[ask], []]) for (const row of [undefined, "approve", "deny"]) {
    const c = claim(entries), delivery = Promise.withResolvers();
    c.live.delivery = delivery.promise;
    if (by === "answerOf") c.live.reason = { kind: "command", commandId: 9 };
    const result = by === "deniedBySetting" ? c.deniedBySetting(call, "alias") : c[by](call, 1, "alias");
    if (row) c.inbox.push(command(row));
    c.live.reason = { kind: "command", commandId: 9 };
    delivery.resolve();
    assert.equal(await result, "park");
    assert.deepEqual([c.log.filter(([what]) => !["root", "scan", "effect"].includes(what)), c.inbox.length], [[], row ? 1 : 0]);
  }
});

test("a setting takes the matching allow with its answer on the live pass, retaining an overridden allow", async () => {
  for (const allow of [false, true]) for (const present of [false, true]) {
    const c = claim([ask]);
    c.inbox.push({ ...command("approve", 8), body: { approval: "b" } });
    if (present) c.inbox.push(command("approve"));
    c.live.onRoot = () => c.bind("two");
    const data = await (allow ? c.allowedBySetting(call, 1, "alias") : c.deniedBySetting(call, "alias"));
    assert.deepEqual(data, {
      callId: "a", approved: allow, decision: allow ? "allow" : "deny", answeredAt: now, by: "setting",
      ...(present && !allow ? { superseded: { decision: "allow", answeredAt: now } } : {}),
    });
    assert.deepEqual(c.log, [
      ["root", "one", "one"], "clock", ["expect", "two", { take: present ? [7] : [] }, [8]],
      ["commit", "two", "two"], ["one", { kind: KINDS.answer, data }],
    ]);
    assert.equal(c.askedCalls.has("a"), allow);
    const match = (kind, callId) => c.live.matches([[{ type: "entry", value: { id: 9, kind, data: { callId } } }]]);
    assert.equal(match(KINDS.ask, "a"), undefined);
    assert.equal(match(KINDS.answer, "b"), undefined);
    assert.deepEqual(match(KINDS.answer, "a"), { index: 0, id: 9 });
  }
});

test("a seal parks without publishing a landing, other failures propagate", async () => {
  for (const sealed of [false, true]) for (const setting of [false, true]) {
    const c = claim();
    const error = new Error("lost commit"), landed = Promise.withResolvers();
    if (setting) c.live.landed = landed.promise;
    else c.live.fail = error;
    const result = setting ? c.allowedBySetting(call, 0, "alias") : c.answerOf(call, 0);
    await c.committed;
    c.live.gate.sealed = sealed;
    if (setting) landed.reject(error);
    if (sealed) assert.equal(await result, "park");
    else await assert.rejects(result, error);
    assert.equal(c.askedCalls.size, 0);
    assert.equal(c.log.some((event) => event.type === "park-landed"), false);
  }
});
