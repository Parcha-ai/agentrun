// The run read of an ended run says the most it can have cost (`cost.most_usd`) and the most its learning can have
// (`cost.most_learning_usd`): each known charge, and each request without a price at the most its admission said it can
// cost. It is said beside the cost, whose own fields stay as they were, and left out where a charge cannot be bounded.
// Each journal is written as a runner writes it; the last case is a real pi run whose provider breaks an answer off.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { capRun, quiet, sleep, SONNET } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { serve } from "./support.mjs";

const { KINDS } = await import("../dist/runner/journal-kinds.js");
const { reflectRequestId } = await import("../dist/runner/end-of-run.js");
const { mostCostOf } = await import("../dist/runner/metrics.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { runCostOverStore } = await import("../dist/store-view.js");
const { noteLearningChild } = await import("../dist/learning-work.js");
const { shadowRunId } = await import("../dist/learn/audit.js");
const { endRepairKey, pendingEndRepairMark } = await import("../dist/store/end-repair-mark.js");
after(closeOpenSessions);
const DIGEST = "c".repeat(16);

const near = (a, b, said) => assert.ok(typeof a === "number" && Math.abs(a - b) < 1e-9, `${said ?? ""} ${a} is not ${b}`);
const absent = (cost, field, said) => assert.equal(field in cost, false, `${said ?? ""} ${field}: ${JSON.stringify(cost)}`);
const REQ = "runner.request";
const END = "runner.turn";
const answered = (turn, usd) => [[REQ, { turn, model: "m", heldUsd: 0.5, mostUsd: 0.5 }], [END, { turn, usd, bookedUsd: usd, rule: "answered" }]];
/** An answer broken off: held at `held`, at most `most` (undefined: a record from before it was kept). */
const broken = (turn, held, most) => {
  const bound = most === undefined ? {} : { mostUsd: most };
  return [[REQ, { turn, model: "m", heldUsd: held, ...bound }], [END, { turn, usd: null, estimated: true, bookedUsd: held, rule: "lost:error_after", ...bound }]];
};
const sayAnswer = [KINDS.message, { role: "model", text: "Done." }];

/** A server and one run of a CLI harness on it. `turn` works one claim: its session's records (`harness`, `paid`), its
 *  root's, its end; `cost` reads the run over HTTP. With `looksBack` the claim keeps its job's end and goes on learning:
 *  `turn` answers how it works on (`work`) and how it ends (`end`). */
async function runOf(t, { learning = false } = {}) {
  const { api, store } = await serve(t, { runner: false });
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", harness: "claude-agent" } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Hi" }, title: "t", place: { mode: "runner" }, max_cost_usd: 10, ...(learning ? { learning: { given: [], seed: "a".repeat(40), section: "", seedNotes: 0 } } : {}) } });
  const conversations = {};
  const turn = async (records, { costUsd = null, bound = false, patch = {}, also, looksBack = false } = {}) => {
    const steer = (await store.runs.get("run-1")).state === "ended" ? await store.runs.reopen("run-1", { kind: "steer", body: { text: "More." } }) : undefined;
    const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
    const journal = store.journal(claim);
    let writes = [];
    const put = async (conversationId, kind, data) => writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, data } });
    if (!conversations.harness) {
      writes.push({ type: "conversation", value: { id: 1 } });
      for (const [name, key] of [["harness", "harness"], ["paid", "paid-tools"]]) {
        writes.push({ type: "conversation", value: { id: conversations[name] = await journal.mintId() } });
        await put(1, KINDS.sessionKey, { key, conversation: conversations[name] });
      }
      await put(1, KINDS.message, { role: "person", text: "Hi" });
    }
    const work = async (more) => {
      for (const [kind, data, where] of more) await put(kind === REQ || kind === END ? conversations[where ?? "harness"] : 1, kind, data);
      await commitWrites(journal, writes, ctx);
      writes = [];
    };
    const endedAt = Date.now();
    const end = async ({ costUsd: usd = costUsd, bound: atMost = bound, patch: row = patch, also: rows = also } = {}) => {
      await work([[KINDS.end, { state: "ended", summary: "done", costUsd: usd }]]);
      await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "done", costUsd: usd, costUpperBound: atMost, endedAt, ...row }, { ...(rows ? { also: rows } : {}), ...(steer ? { take: [steer.id] } : {}) });
    };
    if (!looksBack) {
      await work(records);
      return end();
    }
    await work([...records, [KINDS.jobEnd, { end: { state: "ended", summary: "done" }, endedAt }]]);
    return { work, end };
  };
  const cost = async () => {
    const read = await api("GET", "/runs/run-1");
    assert.equal(read.status, 200, JSON.stringify(read.body));
    const { cost, learning, status } = read.body;
    // While its learning works, `usd` holds what that spent so far, which is not the job's.
    if (status === "completed" && typeof cost.usd === "number" && !cost.upper_bound && learning?.state !== "reflecting") assert.ok(cost.most_usd >= cost.usd, `a known cost is never above the most: ${JSON.stringify(cost)}`);
    return cost;
  };
  return { api, store, turn, cost };
}
/** The read of a run that worked one turn. */
const costOf = async (t, records, end, options) => {
  const run = await runOf(t, options);
  await run.turn(records, end);
  return run.cost();
};

test("one answer broken off: the cost stays unknown, and at most is what is known and that request's whole sum", async (t) => {
  const cost = await costOf(t, [...answered(1, 0.01), ...broken(2, 0.2, 0.2), sayAnswer]);
  assert.deepEqual([cost.usd, cost.so_far_usd, cost.unpriced, cost.all_in_usd, cost.billable_usd], [null, 0.01, 1, null, null], "no other field moves");
  near(cost.most_usd, 0.21);
  assert.equal(cost.most_learning_usd, 0, "it learned nothing");
  assert.equal(cost.learning_spend.bill_usd, null, "nothing is billed from it");
});

test("two answers broken off count both; priced expected, each at its uncached sum and not its hold", async (t) => {
  near((await costOf(t, [...answered(1, 0.01), ...broken(2, 0.03, 0.2), ...broken(3, 0.04, 0.3), sayAnswer])).most_usd, 0.51);
});

test("a request cut by a crash is there from its start alone, and beside the bound its hold makes", async (t) => {
  const cut = [[REQ, { turn: 2, model: "m", heldUsd: 0.03, mostUsd: 0.2 }], [END, { turn: 2, usd: null, cut: true, bookedUsd: 0.03, rule: "cut", atMost: true }]];
  const cost = await costOf(t, [...answered(1, 0.01), ...cut, sayAnswer], { costUsd: 0.04, bound: true });
  assert.deepEqual([cost.usd, cost.upper_bound], [0.04, true]);
  near(cost.most_usd, 0.21);
  const open = mostCostOf([{ id: 1, conversationId: 7, kind: REQ, data: cut[0][1] }], () => false);
  assert.deepEqual(open.job, { usd: 0.2, requests: 1, open: 1 }, "and with no end written at all");
});

test("a run in three turns, its answer broken off in the first: said at every end, never lower", async (t) => {
  const run = await runOf(t);
  const said = [];
  for (const records of [[...answered(1, 0.01), ...broken(2, 0.2, 0.2)], answered(3, 0.02), answered(4, 0.03)]) {
    await run.turn([...records, sayAnswer]);
    const cost = await run.cost();
    assert.equal(cost.usd, null);
    assert.ok(cost.most_usd >= cost.so_far_usd, JSON.stringify(cost));
    said.push(cost.most_usd);
  }
  [0.21, 0.23, 0.26].forEach((usd, i) => near(said[i], usd, `turn ${i + 1}`));
});

test("every request priced: at most is the cost, on a run recorded before the sum was kept too", async (t) => {
  const old = [[REQ, { turn: 1, model: "m" }], [END, { turn: 1, usd: 0.01, bookedUsd: 0.01, rule: "answered" }], sayAnswer];
  for (const records of [[...answered(1, 0.01), sayAnswer], old]) {
    const cost = await costOf(t, records, { costUsd: 0.01 });
    assert.deepEqual([cost.usd, cost.most_usd, cost.most_learning_usd], [0.01, 0.01, 0]);
  }
});

test("absent, never a figure that is too low: a record without the sum, a paid call of unknown charge, an end still repaired, a run at work", async (t) => {
  absent(await costOf(t, [...answered(1, 0.01), ...broken(2, 0.2, 0.2), ...broken(3, 0.2), sayAnswer]), "most_usd", "an older record");
  const paid = [[REQ, { turn: 1, model: "paid:x", paid: true, charged_by: "x", heldUsd: 0.05 }, "paid"], [END, { turn: 1, usd: null, cut: true }, "paid"]];
  absent(await costOf(t, [...answered(1, 0.01), ...paid, sayAnswer]), "most_usd", "a paid call");
  const repairing = await costOf(t, [...broken(1, 0.2, 0.2), sayAnswer], { patch: { metrics: null, endRepair: { runner: "runner-a", forMs: 600_000, cost: true, metrics: true } } });
  assert.equal(repairing.repair, "pending");
  absent(repairing, "most_usd");
  absent(repairing, "most_learning_usd");
  const working = await runOf(t);
  await working.turn([...broken(1, 0.2, 0.2), sayAnswer]);
  await working.store.runs.reopen("run-1", { kind: "steer", body: { text: "More." } });
  absent(await working.cost(), "most_usd", "at work");
});

test("a CLI's model that worked with no request booked: absent", async (t) => {
  absent(await costOf(t, [sayAnswer]), "most_usd");
});

test("a given-back hold and a plan's request count nothing; a second end of one request counts nothing more", () => {
  let id = 0;
  const of = (records) => mostCostOf(records.map(([kind, data]) => ({ id: ++id, conversationId: 7, kind, data })), () => false).job.usd;
  assert.equal(of([[REQ, { turn: 1, heldUsd: 0.2, mostUsd: 0.2 }], [END, { turn: 1, usd: 0, givenBack: true }]]), 0);
  assert.equal(of([[REQ, { turn: 1, plan: true, heldUsd: 0 }]]), 0);
  near(of([...broken(1, 0.2, 0.2), [END, { turn: 1, usd: null, cut: true, mostUsd: 0.2 }]]), 0.2);
});

const look = [KINDS.endOfRunTurn, { role: "person", text: "What did you learn?", requestId: reflectRequestId("run-1") }];
const learned = (job, back, proposal = { reason: "empty" }) => ({ patch: { metrics: { path: "agent" } }, also: [{ table: "learning_proposals", row: { round: 1, turn: {}, proposal: { state: "dropped", detail: "d", answered_at: new Date().toISOString(), job_cost_usd: job, look_back_usd: back, ...proposal } } }] });

test("a job ended while its learning works: the job's figure at once and the same after, the learning's once it ended", async (t) => {
  for (const [said, job, usd, most, back, end] of [
    ["its job priced", [...answered(1, 0.01), ...answered(2, 0.02)], 0.03, 0.03, 0.005, { costUsd: 0.035 }],
    ["its job broken off", [...answered(1, 0.01), ...broken(2, 0.03, 0.2)], null, 0.21, 0.005, {}],
  ]) {
    const run = await runOf(t, { learning: true });
    const { work, end: ends } = await run.turn([...job, sayAnswer], { looksBack: true });
    const seen = [await run.cost()];
    await work([look, [REQ, { turn: 3, model: "m", heldUsd: 0.5, mostUsd: 0.5 }]]);
    seen.push(await run.cost());
    await work([[END, { turn: 3, usd: 0.005, bookedUsd: 0.005, rule: "answered" }]]);
    seen.push(await run.cost());
    for (const cost of seen) {
      near(cost.most_usd, most, said);
      absent(cost, "most_learning_usd", `${said}, its learning at work`);
    }
    await ends({ ...end, ...learned(usd, back) });
    const cost = await run.cost();
    assert.equal(cost.most_usd, seen[0].most_usd, `${said}: the same once the learning ended`);
    near(cost.most_learning_usd, back, said);
  }
});

test("a job ended with a charge that can still move, or a message waiting: nothing is said until it is settled", async (t) => {
  const run = await runOf(t, { learning: true });
  const { work, end } = await run.turn([...answered(1, 0.01), [REQ, { turn: 2, model: "m", heldUsd: 0.5, mostUsd: 0.5 }], sayAnswer], { looksBack: true });
  absent(await run.cost(), "most_usd", "a request with no booking yet");
  await work([look, [END, { turn: 2, usd: 0.02, bookedUsd: 0.02, rule: "answered" }]]);
  near((await run.cost()).most_usd, 0.03, "booked while it learns, it is the job's");
  await end({ costUsd: 0.03, ...learned(0.03, 0) });
  near((await run.cost()).most_usd, 0.03);
  const waiting = await runOf(t, { learning: true });
  await waiting.turn([...answered(1, 0.01), sayAnswer], { looksBack: true });
  near((await waiting.cost()).most_usd, 0.01);
  await sendCommand(waiting.store, "run-1", { kind: "steer", body: { text: "More." } });
  absent(await waiting.cost(), "most_usd", "a message makes it a run at work");
});

test("learning that spends nothing reads 0 as soon as the run ends: none asked, or no room for it", async (t) => {
  for (const [said, options, end] of [
    ["none asked", {}, { costUsd: 0.01 }],
    ["its job broken off", {}, {}],
    ["no room", { learning: true }, { costUsd: 0.01, ...learned(0.01, 0, { reason: "learning_bound" }) }],
    ["no room, its job broken off", { learning: true }, learned(null, 0, { reason: "learning_bound" })],
  ]) {
    const job = end.costUsd === undefined ? [...answered(1, 0.01), ...broken(2, 0.03, 0.2)] : answered(1, 0.01);
    const cost = await costOf(t, [...job, sayAnswer], end, options);
    near(cost.most_usd, end.costUsd ?? 0.21, said);
    assert.equal(cost.most_learning_usd, 0, `${said}: ${JSON.stringify(cost)}`);
  }
});

test("a run raised between two answers broken off counts each at what it was admitted with", async (t) => {
  const cost = await costOf(t, [...broken(1, 0.02, 0.11), [KINDS.raise, { capUsd: 20 }], ...broken(2, 0.05, 0.36), sayAnswer]);
  near(cost.most_usd, 0.47);
  assert.equal(cost.usd, null);
});

test("a learning turn's broken-off answer is in the learning figure alone, and the two are never below what is known", async (t) => {
  const cost = await costOf(t, [...answered(1, 0.01), sayAnswer, look, ...answered(2, 0.005), ...broken(3, 0.02, 0.1)], learned(0.01, null), { learning: true });
  assert.equal(cost.learning_usd, null, JSON.stringify(cost));
  near(cost.most_usd, 0.01);
  near(cost.most_learning_usd, 0.105);
  assert.ok(cost.most_usd + cost.most_learning_usd >= (cost.so_far_usd ?? 0));
  // Its job broken off and its learning priced.
  const job = await costOf(t, [...answered(1, 0.01), ...broken(2, 0.2, 0.2), sayAnswer, look, ...answered(3, 0.005)], learned(null, 0.005), { learning: true });
  near(job.most_usd, 0.21);
  near(job.most_learning_usd, 0.005);
});

/** A run made beside run-1 that works `records` in one claim: its audit's shadow, or a check's replay on its own key. The
 *  answer ends it. */
async function besideOf(store, kind, records) {
  const id = kind === "shadow" ? shadowRunId("run-1") : `replay-${records.length}-${Math.random().toString(36).slice(2, 8)}`;
  const audit = { of: "run-1", workflow: "answer", digest: DIGEST };
  await noteLearningChild(store.settings, "run-1", { run: id, kind, at: Date.now(), ...(kind === "replay" ? { keyed: true } : {}) });
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Hi" }, title: "t", place: { mode: "runner" }, max_cost_usd: 10, ...(kind === "shadow" ? { audit } : { replay: { ...audit, of: "run-0", paid_by: "run-1" } }) } });
  const claim = await store.claim(id, "runner-b", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const harness = await journal.mintId();
  const entry = async (conversationId, entryKind, data) => ({ type: "entry", value: { id: await journal.mintId(), conversationId, kind: entryKind, data } });
  const writes = [{ type: "conversation", value: { id: 1 } }, { type: "conversation", value: { id: harness } }, await entry(1, KINDS.sessionKey, { key: "harness", conversation: harness }), await entry(1, KINDS.message, { role: "person", text: "Hi" })];
  for (const [entryKind, data] of [...records, sayAnswer]) writes.push(await entry(entryKind === REQ || entryKind === END ? harness : 1, entryKind, data));
  await commitWrites(journal, writes, ctx);
  return async ({ costUsd = null, bound = false } = {}) => {
    await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "done", costUsd, costUpperBound: bound, endedAt: Date.now(), metrics: kind === "shadow" ? { path: "audit", audit } : { path: "replay" } });
    return store.runs.get(id);
  };
}

test("a shadow run or a check replay that ended at an unknown cost counts at the most its own requests can have cost, and at nothing while it works", async (t) => {
  const cut = [...answered(1, 0.01), ...broken(2, 0.03, 0.2)];
  for (const [said, kind, records, end, most] of [
    ["a shadow with no price", "shadow", cut, {}, 0.21],
    // Its row keeps the hold, 0.04 in all: below the most it can have cost.
    ["a shadow known as a bound", "shadow", cut, { costUsd: 0.04, bound: true }, 0.21],
    ["a replay with no price", "replay", cut, {}, 0.21],
    ["a replay known as a bound", "replay", cut, { costUsd: 0.04, bound: true }, 0.21],
    ["a shadow that is priced", "shadow", answered(1, 0.01), { costUsd: 0.01 }, 0.01],
    ["a request with no such figure", "shadow", [...answered(1, 0.01), ...broken(2, 0.03)], {}, undefined],
    ["no request at all", "replay", [], {}, undefined],
  ]) {
    const run = await runOf(t, { learning: true });
    await run.turn([...answered(1, 0.02), sayAnswer], { costUsd: 0.02, ...learned(0.02, 0.005) });
    const ends = await besideOf(run.store, kind, records);
    absent(await run.cost(), "most_learning_usd", `${said}, at work`);
    await ends(end);
    const cost = await run.cost();
    near(cost.most_usd, 0.02, said);
    if (most === undefined) absent(cost, "most_learning_usd", said);
    else near(cost.most_learning_usd, 0.005 + most, said);
    assert.equal(cost[kind === "shadow" ? "shadow_usd" : "check_usd"], end.costUsd !== undefined && !end.bound ? end.costUsd : null, `${said}: its own figure as before`);
  }
});

test("each run beside a run is counted once, and one at work or read again leaves the learning unsaid", async (t) => {
  const run = await runOf(t, { learning: true });
  await run.turn([...answered(1, 0.02), sayAnswer], { costUsd: 0.02, ...learned(0.02, 0.005) });
  await (await besideOf(run.store, "shadow", answered(1, 0.03)))({ costUsd: 0.03 });
  await (await besideOf(run.store, "replay", answered(1, 0.04)))({ costUsd: 0.04 });
  const ends = await besideOf(run.store, "replay", broken(1, 0.05, 0.3));
  const last = await besideOf(run.store, "replay", broken(1, 0.05, 0.1));
  const row = await ends();
  absent(await run.cost(), "most_learning_usd", "one ended, one at work");
  await last();
  near((await run.cost()).most_learning_usd, 0.475);
  await run.store.settings.put(endRepairKey(row.id), pendingEndRepairMark(row.epoch, "runner-b", true, false, Date.now(), Date.now() + 60_000));
  absent(await run.cost(), "most_learning_usd", "its end is read again");
});

test("a shadow or a replay the run named and no run is there for leaves its learning unsaid; one that dropped before its start, or a replay on another key, does not", async (t) => {
  const name = (child) => ({ run: "not-made", kind: "replay", at: Date.now(), ...child });
  for (const [said, child, says] of [
    ["a replay not made yet", name({ keyed: true }), false],
    ["a shadow not made yet", name({ run: shadowRunId("run-1"), kind: "shadow" }), false],
    ["one with no run and no reason", name({ run: null, keyed: true }), false],
    ["a replay that dropped", name({ run: null, keyed: true, dropped: "learning_bound" }), true],
    ["a shadow that dropped", name({ run: null, kind: "shadow", dropped: "learning_bound" }), true],
    ["a replay on another key", name({}), true],
  ]) {
    for (const [beside, records, most] of [["alone", undefined, 0], ["beside one ended at no price", broken(1, 0.05, 0.3), 0.3]]) {
      const run = await runOf(t, { learning: true });
      await run.turn([...answered(1, 0.02), sayAnswer], { costUsd: 0.02, ...learned(0.02, 0.005) });
      if (records) await (await besideOf(run.store, "replay", records))();
      await noteLearningChild(run.store.settings, "run-1", child);
      const cost = await run.cost();
      near(cost.most_usd, 0.02, said);
      if (says) near(cost.most_learning_usd, 0.005 + most, `${said}, ${beside}`);
      else absent(cost, "most_learning_usd", `${said}, ${beside}`);
    }
  }
});

test("an unknown part of the learning that no ended run explains is never read as nothing", async (t) => {
  for (const kind of ["shadow", "replay"]) {
    const run = await runOf(t, { learning: true });
    await run.turn([...answered(1, 0.02), sayAnswer], { costUsd: 0.02, ...learned(0.02, 0.005) });
    await besideOf(run.store, kind, answered(1, 0.03));
    // Read at work in the run's snapshot, and gone by the read after it.
    const gone = (target, over) => new Proxy(target, { get: (of, name) => over[name] ?? (typeof of[name] === "function" ? of[name].bind(of) : of[name]) });
    const after = gone(run.store, {
      settings: gone(run.store.settings, { get: async (key) => (key === "learning_work:run-1" ? undefined : run.store.settings.get(key)) }),
      runs: gone(run.store.runs, { get: async (id) => (id === "run-1" ? run.store.runs.get(id) : undefined) }),
    });
    const { all, most } = await runCostOverStore(after, "run-1", 0.02);
    assert.equal(all[kind === "shadow" ? "shadow_usd" : "check_usd"], null, kind);
    assert.ok(most, "the job has ended");
    absent(most, "beside", kind);
  }
});

test("capabilities say the read has it", async (t) => {
  const { api } = await serve(t, { runner: false });
  assert.equal((await api("GET", "/capabilities")).body.budgets.most_usd, true);
});

test("pi: an answer its provider breaks off counts at what the cap admitted it at, through two later messages", async (t) => {
  const PRICE = 0.25;
  const script = [{ say: "One." }, { say: "Two." }, { say: "Three." }];
  let sent = 0;
  const cut = () => new Response(new ReadableStream({
    start(controller) {
      const start = { type: "message_start", message: { id: "msg_cut", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 1 } } };
      controller.enqueue(new TextEncoder().encode(`event: message_start\ndata: ${JSON.stringify(start)}\n\n`));
      controller.error(new TypeError("terminated"));
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
  const specOf = (bodies) => {
    const origin = scriptedOrigin(script, bodies);
    return piAdapterSpec({ script, tools: {}, hooks: quiet }, { price: () => PRICE, fetch: (url, init) => (++sent === 1 ? cut() : origin(url, init)) });
  };
  const { server, asked, row } = await capRun(t, { script, specOf, runCap: { capUsd: () => 10, modelOf: () => SONNET } });
  assert.equal(row.state, "ended", JSON.stringify(row));
  const most = asked[0].answer.mostUsd;
  assert.ok(most > 0);
  near((await runCostOverStore(server, "run-1", null)).most.job, most + PRICE);
  for (const turn of [2, 3]) {
    const { epoch } = await server.runs.get("run-1");
    await server.runs.reopen("run-1", { kind: "steer", body: { text: `Message ${turn}.` } });
    const from = Date.now();
    for (let now; (now = await server.runs.get("run-1")).epoch === epoch || now.runner !== null; await sleep(20)) assert.ok(Date.now() - from < 30_000, "the message's turn ended");
    near((await runCostOverStore(server, "run-1", null)).most.job, most + turn * PRICE, `turn ${turn}`);
  }
});
