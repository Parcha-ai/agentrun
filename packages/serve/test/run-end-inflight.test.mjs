// A run's end never leaves a model request of the run unmetered because the end cut it. pi compacts a long context in the
// background: when a turn's prepare finds the context past its background threshold (pi-durable's thresholdCompaction:
// the window less its reserve less its background tokens, and below the window less its reserve), it starts a
// compaction task in the same commit as the turn's own request, and the turn does not wait on it. When that turn is the
// final answer, the run ends while the compaction's summary request is still streaming: before, the end waited CLOSE_MS
// for it, then was written with the request admitted and never booked (its booking, written once the session closed,
// was fenced), so the run's cost read unknown for good (`usd` null, `unpriced` 1) with no word of why.
// A pi run through the adapter loop on the runner, its spec the server's own (adapterRunSpecFromLaunch), on a scripted
// origin at a fixed price per request and a model window small enough that its third turn starts a background
// compaction; GET /runs/{id} is viewOverStore.
//   - the compaction answers past CLOSE_MS: the end waits for it (endSiblingsMs), books it at what it reported, and the
//     run's cost is known, every request booked once;
//   - the compaction never answers, on a capped run: past the end's bound it is booked cut at its hold, before the end
//     reads the cost: the cost is a bound that says so (`upper_bound`, `cut_at_end`), never $0, never unpriced with no
//     word of why;
//   - the compaction answers while the cut reads the bookings: it is booked once, at what it reported, never cut too;
//   - a cut that cannot finish (its read stalls) holds the end no longer than its bound;
//   - the same with no cap (no hold): the cost is unknown, and says why (`cut_at_end`);
//   - the end comes while the proxy still checks who sent the compaction's request, or the check refuses it: it was never
//     sent, so it is not booked, holds nothing, and the run's cost is known.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { modelPortFor, sessionSpendOf } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { Harness } from "@earendil-works/pi-durable";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";

import { release, stores, until } from "./runner-support.mjs";
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { endRepairKey } = await import("../dist/runner/end-repair.js");
const { RunFinal } = await import("../dist/store/store.js");
const { BOOKING_WRITE_MS, CLOSE_MS, Gate, KernelFault } = await import("../dist/runner/loop.js");
const { ClaimRefused } = await import("../dist/runner/loop-contract.js");
const { sendCommand } = await import("../dist/runner/commands.js");
after(closeOpenSessions);

const TIMING = { leaseMs: 30_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
const KEY = `not-a-secret-${"r"}`;
const MODEL = "claude-sonnet-5-5";
const REQUEST_USD = 0.125;
/** The model's window here: pi's background threshold is 80,000 - 16,384 - 32,768 = 30,848 tokens, its blocking one
 *  63,616. The second turn's context (a page of about 22,500 tokens) stays under the first; the third turn's (the second
 *  answer reported 45,000 input tokens) is between the two, so its prepare starts a compaction beside its request. */
const WINDOW = 80_000;
/** The words pi's summary request opens with (pi-durable's SUMMARIZATION_SYSTEM_PROMPT): how the origin tells it. */
const SUMMARY = "context summarization assistant";
const PAGE = "lorem ipsum dolor sit amet ".repeat(3_400);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A Messages stream that sends its headers and its message_start at once, then holds the rest until `answer` resolves
 *  (then a summary and its end, with its usage), or errors when the request is aborted. */
function heldStream(signal, answer) {
  const enc = new TextEncoder();
  const event = (e) => enc.encode(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(event({ type: "message_start", message: { id: "msg_summary", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 12_000, output_tokens: 1 } } }));
      const abort = () => controller.error(signal.reason ?? new Error("aborted"));
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort, { once: true });
      answer.then(() => {
        if (signal?.aborted) return;
        signal?.removeEventListener("abort", abort);
        for (const e of [
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "## Goal\nRead the page." } },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 300 } },
          { type: "message_stop" },
        ]) controller.enqueue(event(e));
        controller.close();
      });
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** run-1, a pi run that reads a page twice and answers "done", on a model whose window has its last turn start a
 *  background compaction; the compaction's summary request is held until `answer()`, asked as it reaches the origin,
 *  resolves. `cap`: its launch's cap.
 *  `over`: laid on its spec. Returns its row once it rests, its journal's entries, its view, the origin's requests and
 *  what the runner warned. */
async function endedRun(t, { answer, cap, over = (spec) => spec, storeOf = (store) => store, afterEnd, waitForCompaction = true, beforeLast, beforeFetch, compact = true, runnerName = "runner-a", last = { say: "done" } }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "run-end-inflight-"));
  const { server, runners: [store] } = await stores();
  let runner;
  const warned = [];
  t.mock.method(console, "warn", (...args) => warned.push(args.join(" ")));
  t.after(async () => {
    await runner?.close();
    await release({ server });
    rmSync(dir, { recursive: true, force: true });
  });
  const asksPerson = last.call === "ask_person";
  const agentId = asksPerson ? "question-agent" : "agent-1";
  const revisionId = asksPerson ? "question-rev" : "rev-1";
  if (asksPerson) {
    await server.agents.create({ id: agentId, name: "Asks" }, { id: revisionId, kind: "agentic", body: { instructions: "Ask before finishing.", tools: ["ask_person"] } });
  }
  await server.runs.create({ id: "run-1", agentId, revisionId }, { body: { input: { content: "Read the page, then say done." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: MODEL }, ...(cap === undefined ? {} : { max_cost_usd: cap }) } });
  const requests = [];
  const summaries = [];
  let specs = 0;
  const compactionAtOrigin = Promise.withResolvers();
  // The second answer reports 45,000 input tokens: pi's estimate of the third turn's context starts from it.
  const scripted = scriptedOrigin([{ call: "read_page" }, { call: "read_page" }, last, { say: "done again" }], requests, { inputOf: (body) => ((body.messages ?? []).filter((m) => m.role === "assistant").length === 1 ? 45_000 : 100) });
  const fetch = async (pass, url, init = {}) => {
    const body = JSON.parse(String(init.body ?? "{}"));
    // A capped run's proxy counts a request's input first (Messages' count_tokens): answered here, never a request.
    if (String(url).includes("count_tokens")) return Response.json({ input_tokens: 1_000 });
    await beforeFetch?.(pass, body);
    if (JSON.stringify(body.system ?? "").includes(SUMMARY)) {
      summaries.push(pass);
      compactionAtOrigin.resolve();
      return heldStream(init.signal, answer());
    }
    // The cut cases start with a request already at the origin when the final answer comes back.
    if (requests.length === 2) {
      if (waitForCompaction) await withinAdmissionTest(compactionAtOrigin.promise);
      await beforeLast?.();
    }
    return scripted(url, init);
  };
  const route = {
    model: MODEL, provider: { api: "anthropic-messages", origin: "https://api.anthropic.com", credential: () => KEY },
    like: { contextWindow: compact ? WINDOW : 1_000_000 },
    price: () => REQUEST_USD,
    cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 64_000,
  };
  let reads = 0;
  const readPage = {
    name: "read_page", description: "Reads the page.", inputSchema: { type: "object", properties: {} }, replay: "safe",
    // The first read is the long page; the second a short one.
    call: async () => ({ text: (reads += 1) === 1 ? PAGE : "That is the whole page." }),
  };
  const deps = {
    env: {}, data: dir, journal: (claim) => store.journal(claim), store, sealKey: Buffer.alloc(32, 3),
    computerForClaim: async () => ({ release: async () => {} }),
  };
  runner = startRunner({
    store: storeOf(store), name: runnerName, ...TIMING,
    createLoop: createDispatchLoop({
      launchOf: (runId) => store.runs.launch(runId),
      resolve: (_name, given) => createAdapterLoop(async (claim, run) => {
        const pass = ++specs;
        const spec = await adapterRunSpecFromLaunch(given, run, { ...deps, routeOf: async () => ({ ...route, fetch: (url, init) => fetch(pass, url, init) }) }, claim);
        return over({ ...spec, gate: undefined, session: { ...spec.session, tools: [...spec.session.tools, readPage] } }, claim);
      }),
    }),
  });
  let row;
  for (const from = Date.now(); ; await sleep(20)) {
    row = await server.runs.get("run-1");
    if (["ended", "failed", "stopped", "parked"].includes(row.state) && row.runner === null) break;
    if (Date.now() - from > 90_000) assert.fail(`the run never rested: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
  }
  const entries = await inCommitOrder(server, row);
  const view = await viewOverStore(server, "run-1", { origin: "", serverSecrets: () => [] });
  // The usage row its timeline ends with (the run page's, and GET /runs/{id}/usage's rows).
  const usage = (await runTimeline(server, "run-1", ctx, { settled: true })).findLast((one) => one.kind === "usage")?.usage;
  const repair = await server.settings.get(endRepairKey(row.id));
  if (afterEnd) {
    await afterEnd();
    await runner.close();
  }
  const closedEntries = afterEnd ? await inCommitOrder(server, row) : undefined;
  const followUp = async (command) => {
    if (command) await sendCommand(server, row.id, command);
    else await server.runs.reopen(row.id, { kind: "steer", body: { text: "Say done again." } });
    return until(async () => {
      const next = await server.runs.get(row.id);
      return next.epoch > row.epoch && next.runner === null && ["ended", "failed", "stopped"].includes(next.state) ? next : undefined;
    }, "the reopened run to finish", 30_000);
  };
  return { row, entries, closedEntries, view, usage, requests, summaries, warned, repair, followUp, entriesOf: (ended) => inCommitOrder(server, ended) };
}

/** Every entry of run-1's journal in the order its commits landed. */
async function inCommitOrder(server, row) {
  const journal = server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state });
  const entries = [];
  for (let from = 0; ; ) {
    const page = await journal.commitsAfter(from, 500, ctx);
    for (const commit of page.commits) for (const entry of commit.entries ?? []) if (entry?.kind) entries.push(entry);
    if (page.next === undefined) return entries;
    from = page.next;
  }
}

/** The booking's records of the run (every session's), by turn: its runner.request and each runner.turn of it. */
function bookingOf(entries) {
  const byTurn = new Map();
  for (const entry of entries) {
    if (entry.kind !== "runner.request" && entry.kind !== "runner.turn") continue;
    const key = `${entry.conversationId}:${entry.data?.turn}`;
    const one = byTurn.get(key) ?? { request: undefined, turns: [] };
    if (entry.kind === "runner.request") one.request = entry.data;
    else one.turns.push(entry.data);
    byTurn.set(key, one);
  }
  return [...byTurn.values()];
}

/** Asserts the run's shape: three answers and one compaction summary, which started beside the final turn's request
 *  (its fourth request, after the three of the run's own turns had left), and that the run completed. */
function ranWithCompaction(got) {
  assert.equal(got.row.state, "ended", JSON.stringify(got.row.summary));
  assert.equal(got.requests.length, 3, `the run's three turns each sent one request: ${got.requests.length} ${JSON.stringify(got.requests.map((b) => [b.model, (b.messages ?? []).length, Object.keys(b)]))}`);
  assert.equal(got.summaries.length, 1, "pi started one compaction, beside the final turn's request");
  const booked = bookingOf(got.entries);
  assert.equal(booked.length, 4, `four requests were admitted: ${JSON.stringify(booked)}`);
}

test("a compaction still streaming when the final answer comes is waited for and booked before the end: the run's cost is known, each request booked once", { timeout: 120_000 }, async (t) => {
  // It answers 3 s after it reached the origin, past CLOSE_MS (2 s), the end's settle bound before.
  const got = await endedRun(t, { answer: () => sleep(3_000), cap: 5 });
  ranWithCompaction(got);
  assert.equal(got.view.cost.usd, 4 * REQUEST_USD, `the run read's cost is the four requests' figure: ${JSON.stringify(got.view.cost)}`);
  assert.equal(got.view.cost.unpriced, undefined, `nothing is unpriced: ${JSON.stringify(got.view.cost)}`);
  assert.equal(got.view.cost.upper_bound, undefined, "no bound");
  assert.equal(got.view.cost.cut_at_end, undefined, "the end cut nothing");
  assert.deepEqual([got.view.cost.tokens?.requests, got.view.cost.tokens?.unmetered], [4, 0], `every request metered, the compaction's usage among them: ${JSON.stringify(got.view.cost.tokens)}`);
  assert.equal(got.row.costUsd, 4 * REQUEST_USD, "the stored cost is the same figure, never unknown");
  const booked = bookingOf(got.entries);
  for (const one of booked) assert.equal(one.turns.length, 1, `each request is booked once: ${JSON.stringify(one)}`);
  const summary = booked.find((one) => one.turns[0]?.usage?.input === 12_000);
  assert.ok(summary, `the compaction is booked at what it reported: ${JSON.stringify(booked)}`);
  assert.equal(summary.turns[0].usd, REQUEST_USD, "at its price");
  assert.equal(summary.turns[0].endCut, undefined, "never as one the end cut");
  const order = got.entries.filter((e) => e.kind === "runner.turn" || e.kind === "agentrun.end").map((e) => e.kind);
  assert.equal(order.at(-1), "agentrun.end", `every booking lands before the end: ${JSON.stringify(order)}`);
});

/** The end's bound on its wait for the compaction, short here: it never answers. */
const shortBound = (spec) => ({ ...spec, endSiblingsMs: 300 });
const never = () => new Promise(() => {});

test("a compaction that has not answered when the end's bound passes is booked cut at its hold before the end: the run's cost is a bound that says why, never $0, never unpriced with no reason", { timeout: 120_000 }, async (t) => {
  const got = await endedRun(t, { answer: never, cap: 5, over: shortBound });
  ranWithCompaction(got);
  const booked = bookingOf(got.entries);
  for (const one of booked) assert.equal(one.turns.length, 1, `each request is booked once: ${JSON.stringify(one)}`);
  const cut = booked.filter((one) => one.turns[0]?.endCut === true);
  assert.equal(cut.length, 1, `the compaction alone is booked cut by the end: ${JSON.stringify(booked)}`);
  const hold = cut[0].request.heldUsd;
  assert.ok(typeof hold === "number" && hold > 0, `it was held for under the cap: ${JSON.stringify(cut[0])}`);
  assert.equal(cut[0].turns[0].bookedUsd, hold, "booked at its hold, the most it can have cost, never $0");
  assert.equal(cut[0].turns[0].atMost, true, "said to be a bound");
  const order = got.entries.filter((e) => e.kind === "runner.turn" || e.kind === "agentrun.end").map((e) => e.kind);
  assert.equal(order.at(-1), "agentrun.end", `the cut is booked before the end: ${JSON.stringify(order)}`);
  const bound = 3 * REQUEST_USD + hold;
  assert.equal(got.row.costUsd, null, "no exact cost is stored: a bound is never spend");
  assert.ok(Math.abs(got.row.costAtMostUsd - bound) < 1e-9, `the stored cost is the bound: ${got.row.costAtMostUsd} against ${bound}`);
  const cost = got.view.cost;
  assert.ok(Math.abs(cost.usd - bound) < 1e-9, `the run read says the bound: ${JSON.stringify(cost)}`);
  assert.equal(cost.upper_bound, true, `said at most: ${JSON.stringify(cost)}`);
  assert.equal(cost.so_far_usd, 3 * REQUEST_USD, "what is known beside it");
  assert.equal(cost.unpriced, 1, "one request counted at its hold");
  assert.equal(cost.cut_at_end, 1, `and why: the end cut it: ${JSON.stringify(cost)}`);
  // The timeline's usage row reads the same bound, from the end mark the cut wrote on the root.
  assert.ok(Math.abs(got.usage?.usd - bound) < 1e-6, `the usage row says the bound: ${JSON.stringify(got.usage)}`);
  assert.equal(got.usage?.upper_bound, true, `said at most: ${JSON.stringify(got.usage)}`);
  assert.ok(got.warned.some((line) => /1 model request\(s\) still out at the run's end, booked cut at their hold/.test(line)), `the runner says so: ${JSON.stringify(got.warned)}`);
});

async function answerCompactionAtCutRead(t, { rejectBooking = false } = {}) {
  let release;
  const bookingStarted = Promise.withResolvers();
  const rejectBookingNow = Promise.withResolvers();
  const hooks = { beforeIntent: async () => {}, beforeResult: async () => {} };
  return endedRun(t, {
    answer: () => new Promise((resolve) => (release = resolve)),
    cap: 5,
    over: (spec) => ({
      ...shortBound(spec),
      bookingWriteMs: 10_000,
      // The cut has read the bookings, the compaction not among them: it answers now, and its own booking begins (its
      // proxy sees the stream's end at once) before the cut goes on.
      endCutRead: async () => {
        // The final answer has finished by the time its end reaches the cut. Install the shared hook here, immediately
        // before releasing the only remaining request, so no earlier booking can satisfy this barrier.
        hooks.beforeBooking = async () => {
          bookingStarted.resolve();
          if (rejectBooking) {
            await rejectBookingNow.promise;
            throw new Error("forced booking fault at the cut-read barrier");
          }
        };
        release();
        await bookingStarted.promise;
        // The cut's continuation is a microtask. Reject in the next turn, after that continuation has filtered this booking
        // while it is absent from openTurns, so the post-settle recut is an independently pinned transition.
        if (rejectBooking) setImmediate(rejectBookingNow.resolve);
      },
      hooks,
    }),
  });
}

test("a compaction that answers while the end's cut reads the bookings is booked once, at what it reported, never cut beside it", { timeout: 120_000 }, async (t) => {
  const got = await answerCompactionAtCutRead(t);
  ranWithCompaction(got);
  const booked = bookingOf(got.entries);
  for (const one of booked) assert.equal(one.turns.length, 1, `each request is booked once: ${JSON.stringify(one)}`);
  assert.equal(booked.filter((one) => one.turns[0]?.endCut === true).length, 0, `the end cut nothing: ${JSON.stringify(booked)}`);
  const summary = booked.find((one) => one.turns[0]?.usage?.input === 12_000);
  assert.ok(summary, `the compaction is booked at what it reported: ${JSON.stringify(booked)}`);
  assert.equal(got.view.cost.usd, 4 * REQUEST_USD, `the run's cost is known: ${JSON.stringify(got.view.cost)}`);
  assert.equal(got.view.cost.cut_at_end, undefined, "the end cut nothing");
  const order = got.entries.filter((e) => e.kind === "runner.turn" || e.kind === "agentrun.end").map((e) => e.kind);
  assert.equal(order.at(-1), "agentrun.end", `its booking lands before the end: ${JSON.stringify(order)}`);
});

test("a compaction whose own booking is rejected while the end cuts is returned to the cut and booked once at its hold", { timeout: 120_000 }, async (t) => {
  const got = await answerCompactionAtCutRead(t, { rejectBooking: true });
  ranWithCompaction(got);
  const booked = bookingOf(got.entries);
  for (const one of booked) assert.equal(one.turns.length, 1, `each request is booked once: ${JSON.stringify(one)}`);
  const summary = booked.find((one) => one.request?.turn === 4);
  assert.ok(summary, `the compaction is present: ${JSON.stringify(booked)}`);
  assert.equal(summary.turns[0].endCut, true, "the rejected writer returned the request to the end's cut");
  assert.equal(summary.turns[0].bookedUsd, summary.request.heldUsd, "the cut books the most the request could have cost");
  assert.equal(got.view.cost.upper_bound, true, `the run's cost says it is a bound: ${JSON.stringify(got.view.cost)}`);
  assert.equal(got.view.cost.cut_at_end, 1, "the run says why its cost is a bound");
  const order = got.entries.filter((e) => e.kind === "runner.turn" || e.kind === "agentrun.end").map((e) => e.kind);
  assert.equal(order.at(-1), "agentrun.end", `the fallback booking lands before the end: ${JSON.stringify(order)}`);
});

test("an end whose cut cannot finish goes on past its bound: the run ends, and says so", { timeout: 120_000 }, async (t) => {
  let stalled;
  const got = await endedRun(t, {
    answer: never,
    cap: 5,
    over: (spec) => ({ ...shortBound(spec), bookingWriteMs: 300, endCutRead: () => new Promise((resolve) => (stalled = resolve)) }),
  });
  ranWithCompaction(got);
  assert.ok(got.warned.some((line) => /not booked cut after 0\.3 s/.test(line)), `the runner says it went on: ${JSON.stringify(got.warned)}`);
  const booked = bookingOf(got.entries);
  assert.equal(booked.filter((one) => one.turns.some((turn) => turn.endCut === true)).length, 0, `no cut was written: ${JSON.stringify(booked)}`);
  stalled?.();
  assert.equal(got.view.cost.usd, null, "the compaction left open: the cost is unknown, never $0");
});

test("with no cap the cut compaction has no hold: the run's cost is unknown and says why, never $0", { timeout: 120_000 }, async (t) => {
  const got = await endedRun(t, { answer: never, over: shortBound });
  ranWithCompaction(got);
  const booked = bookingOf(got.entries);
  for (const one of booked) assert.equal(one.turns.length, 1, `each request is booked once: ${JSON.stringify(one)}`);
  const cut = booked.filter((one) => one.turns[0]?.endCut === true);
  assert.equal(cut.length, 1, `the compaction alone is booked cut by the end: ${JSON.stringify(booked)}`);
  assert.equal(cut[0].turns[0].usd, null, "at no known cost, never $0");
  assert.equal(got.row.costUsd, null, "the stored cost is unknown");
  const cost = got.view.cost;
  assert.equal(cost.usd, null, `the run read says unknown: ${JSON.stringify(cost)}`);
  assert.equal(cost.so_far_usd, 3 * REQUEST_USD, "with what is known");
  assert.equal(cost.unpriced, 1, "one request with no known cost");
  assert.equal(cost.cut_at_end, 1, `and why: the end cut it: ${JSON.stringify(cost)}`);
});


/** Delay the claim's flush after the fourth request was recorded. The flush returns normally once released. A row that
 *  ends the run in that moment holds the last answer until then (`beforeLast`): the compaction's request goes out on a
 *  connection of its own, whose caller the proxy checks first, and an answer that takes no time would end the run before
 *  that request is recorded. */
function delayCompactionFlush(t, withdrew, refuseWithdrawal = false) {
  let written = false;
  let waiting = false;
  const flushing = Promise.withResolvers();
  const done = Promise.withResolvers();
  t.after(done.resolve);
  const journalOf = (journal) => new Proxy(journal, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== "commit") return typeof value === "function" ? value.bind(target) : value;
      return async (batches, ...rest) => {
        const withdrawing = batches.flat().some((write) => write.type === "entry" && write.value?.kind === "runner.turn" && write.value.data?.turn === 4 && write.value.data.unsent);
        if (withdrawing && refuseWithdrawal) throw new DOMException("the store refused the withdrawal", "AbortError");
        const result = await value.call(target, batches, ...rest);
        if (batches.some((batch) => batch.some((write) => write.type === "entry" && write.value?.kind === "runner.request" && write.value.data?.turn === 4))) written = true;
        if (withdrawing) withdrew();
        return result;
      };
    },
  });
  const storeOf = (store) => new Proxy(store, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key === "journal") return (claim) => journalOf(value.call(target, claim));
      if (key !== "flush") return typeof value === "function" ? value.bind(target) : value;
      return async (claim) => {
        const flushed = await value.call(target, claim);
        if (!written || waiting || claim?.runId !== "run-1") return flushed;
        waiting = true;
        flushing.resolve();
        await done.promise;
        return flushed;
      };
    },
  });
  return { storeOf, flushing: flushing.promise, release: done.resolve };
}

for (const cap of [undefined, 5]) {
  test(`the end withdraws a compaction still waiting to send (${cap === undefined ? "no cap" : "with cap"})`, { timeout: 120_000 }, async (t) => {
    const departed = Promise.withResolvers();
    const flush = delayCompactionFlush(t, departed.resolve);
    const got = await endedRun(t, {
      cap, storeOf: flush.storeOf, afterEnd: flush.release, waitForCompaction: false, beforeLast: () => withinAdmissionTest(flush.flushing),
      answer: () => { departed.resolve(); return never(); },
      over: (spec) => ({
        ...shortBound(spec),
        endWaitForAdmissions: () => { void flush.flushing.then(flush.release); },
        endCheckout: async () => {
          // On a runner that skipped the outstanding admission, let it finish the flush before writing the end.
          await withinAdmissionTest(flush.flushing);
          flush.release();
          await withinAdmissionTest(departed.promise);
        },
      }),
    }).finally(flush.release);
    assert.equal(got.row.state, "ended", JSON.stringify(got.row.summary));
    assert.equal(got.requests.length, 3);
    assert.equal(got.summaries.length, 0, "a late admission must not reach the origin");
    assert.equal(got.row.costUsd, 3 * REQUEST_USD);
    assert.equal(got.view.cost.usd, 3 * REQUEST_USD);
    for (const field of ["unpriced", "cut_at_end", "upper_bound"]) assert.equal(got.view.cost[field], undefined, field);
    for (const entries of [got.entries, got.closedEntries]) {
      const part = bookingOf(entries).find((one) => one.request?.turn === 4);
      assert.equal(part?.turns.length, 1, "one settlement of the recorded request");
      assert.equal(part.turns[0].unsent, true);
      assert.equal(part.turns[0].usd, 0);
      const booking = entries.filter((entry) => entry.conversationId === entries.find((entry) => entry.kind === "runner.request" && entry.data?.turn === 4).conversationId);
      const { held, answered, spentUsd, chargedUsd } = sessionSpendOf(booking);
      assert.equal([...held.keys()].filter((turn) => !answered.has(turn)).length, 0, "no open hold");
      assert.equal(spentUsd, 3 * REQUEST_USD);
      assert.equal(chargedUsd, 3 * REQUEST_USD);
    }
  });
}

async function withinAdmissionTest(promise, what = "the late compaction to reach its gate") {
  let reached = false;
  void promise.then(() => { reached = true; });
  await until(() => reached, what, 15_000);
}

const noProc = process.platform === "linux" ? false : "the proxy's check of who calls reads Linux's /proc";

/** pi's own summary request on its way to the session's proxy: `send` sends it on, called once the final turn's request
 *  is at the origin (`beforeLast`), so that turn's connection is checked and busy and the summary's is a new one. */
function summaryRequest(t, send) {
  const real = globalThis.fetch;
  const last = Promise.withResolvers();
  const sent = [];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (!request.url.startsWith("http://127.0.0.1:") || !(await request.clone().text()).includes(SUMMARY)) return real(input, init);
    await last.promise;
    return send(() => real(input, init), request, sent);
  };
  t.after(() => void (globalThis.fetch = real));
  return { lastAtOrigin: last.resolve, sent };
}

/** The run ended with its three turns booked and its cost known; of its summary nothing was sent, booked or held. */
function endedWithoutSummary(got) {
  assert.equal(got.row.state, "ended", JSON.stringify(got.row.summary));
  assert.equal(got.requests.length, 3);
  assert.equal(got.summaries.length, 0, "the summary never reached the origin");
  assert.equal(got.row.costUsd, 3 * REQUEST_USD);
  assert.equal(got.view.cost.usd, 3 * REQUEST_USD);
  for (const field of ["unpriced", "cut_at_end", "upper_bound"]) assert.equal(got.view.cost[field], undefined, field);
  for (const entries of [got.entries, got.closedEntries]) {
    const booked = bookingOf(entries);
    assert.deepEqual(booked.map((one) => [one.request?.turn, one.turns.length, one.turns[0]?.usd]), [1, 2, 3].map((turn) => [turn, 1, REQUEST_USD]), "three requests on record, each booked once");
    assert.equal(entries.filter((entry) => entry.kind === "agentrun.request_started").length, 3);
  }
}

for (const cap of [undefined, 5]) {
  const capped = cap === undefined ? "no cap" : "with cap";
  test(`the end comes while the proxy still checks who sent the compaction's request: it is neither sent nor booked (${capped})`, { skip: noProc, timeout: 120_000 }, async (t) => {
    // The check reads the host's table of connections first: held there, from the summary's request on.
    const checking = Promise.withResolvers();
    const ended = Promise.withResolvers();
    t.after(ended.resolve);
    let held = false;
    const readFile = fsp.readFile;
    t.mock.method(fsp, "readFile", async (path, ...rest) => {
      if (held && path === "/proc/self/net/tcp") {
        checking.resolve();
        await ended.promise;
      }
      return readFile(path, ...rest);
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    const summary = summaryRequest(t, async (send) => ((held = true), send()));
    const got = await endedRun(t, {
      cap, answer: never, waitForCompaction: false, over: shortBound,
      beforeLast: () => (summary.lastAtOrigin(), withinAdmissionTest(checking.promise, "the check of who sent the compaction's request")),
      afterEnd: ended.resolve,
    });
    endedWithoutSummary(got);
  });

  test(`a compaction's request from another process is refused: the turn goes on, and nothing of the compaction is sent or booked (${capped})`, { skip: noProc, timeout: 120_000 }, async (t) => {
    const refused = Promise.withResolvers();
    const ask = `fetch(process.env.AT, { method: "POST", headers: JSON.parse(process.env.HEADERS), body: process.env.BODY }).then(async (r) => console.log(JSON.stringify([r.status, await r.text()])))`;
    // pi's own request, sent on by a process that isn't the run's, with the session's key.
    const summary = summaryRequest(t, async (_send, request, sent) => {
      const { stdout } = await promisify(execFile)(process.execPath, ["-e", ask], { env: { AT: request.url, HEADERS: JSON.stringify(Object.fromEntries(request.headers)), BODY: await request.text() }, timeout: 30_000 });
      const [status, text] = JSON.parse(stdout);
      sent.push([status, text]);
      refused.resolve();
      return new Response(text, { status, headers: { "content-type": "application/json" } });
    });
    const got = await endedRun(t, {
      cap, answer: never, waitForCompaction: false, afterEnd: () => {},
      beforeLast: () => (summary.lastAtOrigin(), withinAdmissionTest(refused.promise, "the refusal of the compaction's request")),
    });
    assert.ok(summary.sent.length > 0, "pi asked for its summary");
    for (const [status, text] of summary.sent) {
      assert.equal(status, 403, text);
      assert.match(text, /admitted only from the session's own process/);
    }
    endedWithoutSummary(got);
  });
}

test("an admission past the end's wait is withdrawn before a follow-up can charge its hold", { timeout: 120_000 }, async (t) => {
  const flush = delayCompactionFlush(t, () => {});
  const got = await endedRun(t, {
    cap: 5, storeOf: flush.storeOf, answer: never, waitForCompaction: false, beforeLast: () => withinAdmissionTest(flush.flushing),
    over: (spec) => ({
      ...shortBound(spec),
      // Expire only the admission wait. The withdrawal that follows needs its full store write bound.
      endWaitForAdmissions: () => {
        const setTimer = globalThis.setTimeout;
        t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
          assert.equal(delay, BOOKING_WRITE_MS);
          return setTimer(callback, 0, ...args);
        }, { times: 1 });
      },
      endCheckout: () => withinAdmissionTest(flush.flushing),
    }),
  }).finally(flush.release);
  assert.equal(got.row.state, "ended", JSON.stringify(got.row.summary));
  assert.ok(got.warned.some((line) => /model request admission.*booking bound/.test(line)), "the end exhausted the admission wait");
  assert.equal(got.requests.length, 3);
  assert.equal(got.summaries.length, 0);
  const next = await got.followUp();
  assert.equal(next.state, "ended", JSON.stringify(next.summary));
  for (const entries of [await got.entriesOf(next), got.entries]) {
    const part = bookingOf(entries).find((one) => one.request?.turn === 4);
    assert.ok(part?.request.heldUsd > 0);
    assert.equal(part.turns.length, 1, "the recorded request settled once");
    assert.equal(part.turns[0].unsent, true, `the follow-up must not settle the unsent request at its hold: ${JSON.stringify(part.turns[0])}`);
    assert.equal(part.turns[0].usd, 0);
  }
  assert.equal(got.row.costUsd, 3 * REQUEST_USD);
  assert.equal(got.view.cost.usd, 3 * REQUEST_USD);
  assert.equal(got.view.cost.unpriced, undefined);
  assert.equal(got.repair, undefined);
  assert.equal(got.entries.filter((entry) => entry.kind === "agentrun.request_ended" && entry.data?.unsent).length, 1);
});

test("withdrawing a request waits for its pending start mark before marking it unsent", { timeout: 120_000 }, async (t) => {
  const started = Promise.withResolvers();
  const finishStart = Promise.withResolvers();
  t.after(finishStart.resolve);
  const open = Harness.open;
  let starts = 0;
  t.mock.method(Harness, "open", async (...args) => {
    const harness = await open(...args);
    const commit = harness.commit.bind(harness);
    t.mock.method(harness, "commit", async (change, context) => {
      let holdStart = false;
      let withdrew = false;
      const result = await commit((tx) => change(new Proxy(tx, {
        get(target, key) {
          const method = Reflect.get(target, key, target);
          if (key !== "appendEntry") return typeof method === "function" ? method.bind(target) : method;
          return (conversation, entry) => {
            if (entry.kind === "agentrun.request_started" && ++starts === 4) holdStart = true;
            if (entry.kind === "runner.turn" && entry.data?.turn === 4 && entry.data.unsent) withdrew = true;
            return method.call(target, conversation, entry);
          };
        },
      })), context);
      if (holdStart) {
        started.resolve();
        await finishStart.promise;
      }
      if (withdrew) setImmediate(finishStart.resolve);
      return result;
    });
    return harness;
  });
  const got = await endedRun(t, {
    answer: never, waitForCompaction: false, beforeLast: () => withinAdmissionTest(started.promise, "the compaction's start mark to be written"),
    over: (spec) => ({
      ...shortBound(spec), bookingWriteMs: 300,
      endCheckout: () => withinAdmissionTest(started.promise, "the compaction's start mark to be written"),
    }),
  }).finally(finishStart.resolve);
  assert.equal(got.row.state, "ended", JSON.stringify(got.row.summary));
  assert.equal(got.requests.length, 3);
  assert.equal(got.summaries.length, 0);
  assert.equal(got.entries.filter((entry) => entry.kind === "agentrun.request_started").length, 4);
  assert.equal(got.entries.filter((entry) => entry.kind === "agentrun.request_ended" && entry.data?.unsent).length, 1);
  assert.equal(got.view.cost.usd, 3 * REQUEST_USD);
});

test("a refused withdrawal leaves an unknown cost and retains the hold on the failed run", { timeout: 120_000 }, async (t) => {
  const flush = delayCompactionFlush(t, () => {}, true);
  const got = await endedRun(t, {
    cap: 5, storeOf: flush.storeOf, answer: never, waitForCompaction: false, beforeLast: () => withinAdmissionTest(flush.flushing),
    over: (spec) => ({ ...shortBound(spec), bookingWriteMs: 300, endCheckout: () => withinAdmissionTest(flush.flushing) }),
  }).finally(flush.release);
  assert.equal(got.row.state, "failed", JSON.stringify(got.row.summary));
  assert.match(got.row.summary, /Session failed after a storage error/);
  assert.equal(got.requests.length, 3, "the refused withdrawal never sent the fourth request");
  assert.equal(got.summaries.length, 0);
  assert.ok(got.warned.some((line) => line.includes("the store refused the withdrawal")));
  assert.equal(got.row.costUsd, null);
  assert.equal(got.view.cost.usd, null);
  assert.equal(got.view.cost.unpriced, 1);
  assert.equal(got.repair, undefined, "the failed journal did not commit an end carrying a repair mark");
  const pending = bookingOf(got.entries).find((one) => one.request?.turn === 4);
  assert.ok(pending?.request.heldUsd > 0);
  assert.deepEqual(pending.turns, [], "the failed release left the request's hold unsettled");
  await assert.rejects(got.followUp, RunFinal, "a failed run cannot be reopened for a fresh claim");
  assert.equal(got.requests.length, 3);

  // Check recovery accounting on the journal that was left behind. The failed run itself cannot get another claim.
  const { conversationId } = got.entries.find((entry) => entry.kind === "runner.request" && entry.data.turn === 4);
  const records = got.entries.filter((entry) => entry.conversationId === conversationId);
  const writer = await memorySessionStore().open("run-1");
  await writer.append(records.map(({ kind, data }) => ({ kind, data })));
  await (await modelPortFor(writer, { key: writer.key })).bookCut();
  const recovered = await writer.read();
  const cut = bookingOf(recovered).find((one) => one.request?.turn === 4);
  assert.deepEqual(cut?.turns, [{
    turn: 4, usd: null, cut: true, bookedUsd: pending.request.heldUsd, rule: "cut", atMost: true,
  }], "recovery books the hold once, as an upper bound");
  const { cost } = sessionSpendOf(recovered);
  assert.equal(cost.atMost, 1);
  assert.equal(cost.usd, 3 * REQUEST_USD + pending.request.heldUsd);
});

/** Delay the spend read of one request after its record was written. Both adapters keep the real journal and port. */
function holdRequestSpend(t, turn) {
  const request = new AsyncLocalStorage();
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const result = Promise.withResolvers();
  const bookingFinished = Promise.withResolvers();
  const precedingBooked = Promise.withResolvers();
  const cut = Promise.withResolvers();
  let asks = 0;
  let wrote = false;
  t.after(resume.resolve);
  return {
    tapStore: (store) => new Proxy(store, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key !== "journal") return typeof value === "function" ? value.bind(target) : value;
        return (claim) => new Proxy(value.call(target, claim), {
          get(journal, method) {
            const read = Reflect.get(journal, method, journal);
            if (method !== "commit") return typeof read === "function" ? read.bind(journal) : read;
            return async (batches, ...rest) => {
              const result = await read.call(journal, batches, ...rest);
              for (const write of batches.flat()) {
                if (write.type !== "entry" || write.value?.data?.turn !== turn) continue;
                if (write.value.kind === "runner.request") wrote = true;
                if (write.value.kind === "runner.turn" && write.value.data.cut) cut.resolve();
              }
              return result;
            };
          },
        });
      },
    }),
    spec: (spec) => ({
      ...shortBound(spec),
      runCap: {
        ...spec.runCap,
        beside: async () => {
          if (wrote && request.getStore() === turn) {
            entered.resolve();
            await resume.promise;
          }
          return (await spec.runCap?.beside?.()) ?? 0;
        },
      },
      adapter: {
        ...spec.adapter,
        open: (session, io) => spec.adapter.open(session, {
          ...io,
          models: {
            ...io.models,
            beforeRequest: (asked) => request.run(++asks, async () => {
              const watched = request.getStore() === turn;
              try {
                const ticket = await io.models.beforeRequest(asked);
                if (watched) result.resolve("accepted");
                return ticket;
              } catch (error) {
                if (watched) result.resolve("refused");
                throw error;
              }
            }),
            afterRequest: async (usage, ticket, ended) => {
              try {
                await io.models.afterRequest(usage, ticket, ended);
              } finally {
                if (ticket?.turn === turn) bookingFinished.resolve();
              }
              if (ticket?.turn === turn - 1) precedingBooked.resolve();
            },
          },
        }),
      },
    }),
    entered: entered.promise,
    precedingBooked: precedingBooked.promise,
    cut: cut.promise,
    result: result.promise,
    bookingFinished: bookingFinished.promise,
    release: resume.resolve,
  };
}

test("another model request can leave while the previous request reads the run's other spend", { timeout: 120_000 }, async (t) => {
  const held = holdRequestSpend(t, 3);
  const atOrigin = Promise.withResolvers();
  const run = endedRun(t, {
    storeOf: held.tapStore, over: held.spec, waitForCompaction: false,
    answer: () => { atOrigin.resolve(); return never(); },
  });
  let admittedWhileHeld = false;
  try {
    await withinAdmissionTest(held.entered, "the preceding request to reach its spend read");
    await withinAdmissionTest(atOrigin.promise, "the compaction to reach the provider while the spend read is held");
    admittedWhileHeld = true;
  } finally {
    held.release();
    await run;
  }
  assert.equal(admittedWhileHeld, true, "the compaction admitted while the previous spend read was held");
});

test("a model request still reading spend is withdrawn when the run ends", { timeout: 120_000 }, async (t) => {
  const held = holdRequestSpend(t, 4);
  const got = await endedRun(t, {
    storeOf: held.tapStore, waitForCompaction: false, answer: never,
    // The run's last answer waits for the compaction to be reading spend: else the end can close admission before the
    // compaction asks, which refuses it at the door and leaves nothing in flight to withdraw.
    beforeLast: () => withinAdmissionTest(held.entered, "the compaction to enter its spend read before the last answer"),
    afterEnd: async () => {
      held.release();
      await withinAdmissionTest(held.result, "the delayed admission to finish");
    },
    over: (spec) => ({
      ...held.spec(spec),
      bookingWriteMs: 300,
      endCheckout: () => withinAdmissionTest(held.entered),
    }),
  }).finally(held.release);
  assert.equal(got.row.state, "ended", JSON.stringify(got.row.summary));
  assert.equal(await held.result, "refused", "the admission was refused after the spend read resumed");
  assert.equal(got.summaries.length, 0, "the compaction never reached the origin");
  for (const entries of [got.entries, got.closedEntries]) {
    const part = bookingOf(entries).find((one) => one.request?.turn === 4);
    assert.equal(part?.turns.length, 1, "a recorded request still reading spend settled once before the end");
    assert.equal(part.turns[0].unsent, true);
    assert.equal(part.turns[0].usd, 0);
  }
});

test("approval park withdraws a request still reading spend before it can send", { timeout: 120_000 }, async (t) => {
  const held = holdRequestSpend(t, 4);
  let calls = 0;
  let parking = false;
  let waited = false;
  const got = await endedRun(t, {
    answer: () => Promise.resolve(), waitForCompaction: false, storeOf: held.tapStore, last: { call: "read_page" },
    beforeLast: () => withinAdmissionTest(held.entered, "the compaction to enter its spend read before the approval"),
    over: (spec) => ({
      ...held.spec(spec),
      gate: async () => {
        if (++calls !== 3) return "allow";
        await withinAdmissionTest(held.precedingBooked, "the tool-call request to finish booking before park");
        return "ask";
      },
      lifecycle: {
        ...spec.lifecycle,
        beforeRelease: [...(spec.lifecycle?.beforeRelease ?? []), () => { parking = true; }],
      },
      hooks: {
        beforeIntent: async () => {},
        beforeResult: async () => {},
        awaitingBookings() {
          if (!parking) return;
          waited = true;
          held.release();
        },
      },
    }),
  }).finally(held.release);
  assert.equal(got.row.state, "parked", JSON.stringify(got.row.summary));
  assert.equal(waited, true, "the park treats the issued ticket as an unsettled booking");
  assert.equal(got.summaries.length, 0, "the compaction never reached the origin");
  assert.equal(await held.result, "refused");
  const compaction = bookingOf(got.entries).find((one) => one.request?.turn === 4);
  assert.deepEqual(compaction?.turns, [{ turn: 4, usd: 0, unsent: true }]);
});

/** Release a stalled admission after the pause is staged but before its journal commit. */
function atFirstPark(t, work) {
  const expect = Gate.prototype.expect;
  let pauseCommit = false;
  let observed = false;
  t.mock.method(Gate.prototype, "expect", function (match, staged) {
    if (!observed && staged.run?.state === "parked") {
      observed = true;
      pauseCommit = true;
    }
    return expect.call(this, match, staged);
  });
  const open = Harness.open;
  t.mock.method(Harness, "open", async (...args) => {
    const harness = await open(...args);
    const commit = harness.commit.bind(harness);
    t.mock.method(harness, "commit", async (...args) => {
      if (pauseCommit) {
        pauseCommit = false;
        await work();
      }
      return commit(...args);
    });
    return harness;
  });
}

for (const [pause, cap] of [["approval", undefined], ["approval", 5], ["question", undefined], ["question", 5], ["cap", 5]]) {
  test(`${pause} park wins against an unready admission (${cap === undefined ? "no cap" : "with cap"})`, { timeout: 45_000 }, async (t) => {
    const flush = pause === "cap" ? undefined : delayCompactionFlush(t, () => {});
    const spend = pause === "cap" ? holdRequestSpend(t, 4) : undefined;
    const release = flush?.release ?? spend.release;
    const blocked = flush?.flushing ?? spend.entered;
    const settled = Promise.withResolvers();
    let port;
    let sends = 0;
    let calls = 0;
    let admitted;
    atFirstPark(t, async () => {
      release();
      await withinAdmissionTest(settled.promise, "the side request to settle before the park commit");
    });
    const got = await endedRun(t, {
      cap, compact: false, waitForCompaction: false, answer: never,
      storeOf: flush?.storeOf ?? spend.tapStore,
      last: pause === "question" ? { call: "ask_person", args: { question: "Which region?" } } : { call: "read_page" },
      beforeLast: async () => {
        void port.beforeRequest({ model: MODEL, side: true, inputTokensMax: 100, outputTokensAsked: 1024 }).then(
          async (ticket) => {
            admitted = true;
            sends += 1;
            await port.afterRequest({ input: 100, output: 1, cacheRead: 0, usd: REQUEST_USD }, ticket, { end: "answered", usd: REQUEST_USD });
          },
          () => { admitted = false; },
        ).then(settled.resolve, settled.reject);
        await withinAdmissionTest(blocked, "the side request to reach its admission gate");
        if (pause === "cap") {
          await assert.rejects(port.beforeRequest({ model: MODEL, inputTokensMax: 100_000_000 }), /cap/i);
        }
      },
      over: (spec) => {
        const portSpec = {
          ...spec,
          gate: () => (pause === "approval" && ++calls === 3 ? "ask" : "allow"),
          adapter: {
            ...spec.adapter,
            open(session, io) {
              port = io.models;
              return spec.adapter.open(session, io);
            },
          },
        };
        return spend ? spend.spec(portSpec) : portSpec;
      },
    }).finally(release);
    assert.equal(got.row.state, "parked", JSON.stringify(got.row.summary));
    assert.equal(sends, 0, "the old admission cannot send after the pause decision");
    assert.equal(admitted, false);
    const pending = bookingOf(got.entries).find((part) => part.request?.turn === 4);
    assert.deepEqual(pending?.turns, [{ turn: 4, usd: 0, unsent: true }]);
    const { conversationId } = got.entries.find((entry) => entry.kind === "runner.request" && entry.data.turn === 4);
    const totals = sessionSpendOf(got.entries.filter((entry) => entry.conversationId === conversationId));
    if (cap !== undefined) assert.ok(totals.held.get(4) > 0, "the capped request had a hold to release");
    assert.deepEqual([...totals.held.keys()].filter((turn) => !totals.answered.has(turn)), [], "the withdrawal released its hold");
    assert.equal(got.requests.length, 3);
    assert.equal(got.view.cost.usd, got.requests.length * REQUEST_USD);
    assert.equal(got.view.cost.unpriced, undefined);
    assert.ok(got.entries.some((entry) => entry.kind === "agentrun.request_ended" && entry.data.unsent), "the durable start was marked as never sent");

    const parkedAsk = got.entries.find((entry) => entry.kind === "agentrun.ask")?.data.callId;
    const command = pause === "approval" ? { kind: "approve", body: { approval: parkedAsk } }
      : pause === "question" ? { kind: "steer", body: { text: "Say done again." } }
      : { kind: "raise", body: { capUsd: 10 } };
    const beforeResume = got.requests.length;
    const ended = await got.followUp(command);
    assert.equal(ended.state, "ended", JSON.stringify(ended.summary));
    assert.ok(ended.epoch > got.row.epoch && got.requests.length > beforeResume, "the new claim sent normally");
    const resumed = bookingOf(await got.entriesOf(ended)).find((part) => part.request?.turn === 4);
    assert.deepEqual(resumed?.turns, pending?.turns, "the next claim retained the single withdrawal");
  });
}

test("approval park still books a compaction that had already reached the provider", { timeout: 45_000 }, async (t) => {
  const answer = Promise.withResolvers();
  t.after(answer.resolve);
  let calls = 0;
  const got = await endedRun(t, {
    answer: () => answer.promise,
    last: { call: "read_page" },
    over: (spec) => ({
      ...spec,
      gate: () => (++calls === 3 ? "ask" : "allow"),
      lifecycle: { ...spec.lifecycle, beforeRelease: [...(spec.lifecycle?.beforeRelease ?? []), answer.resolve] },
    }),
  });
  assert.equal(got.row.state, "parked");
  assert.deepEqual(got.summaries, [1]);
  const sent = bookingOf(got.entries).find((part) => part.request?.turn === 4);
  assert.equal(sent?.turns.length, 1);
  assert.equal(sent.turns[0].usd, REQUEST_USD);
  assert.equal(sent.turns[0].unsent, undefined);
});

test("an approval park refuses a new request before recording it", { timeout: 45_000 }, async (t) => {
  let port;
  let calls = 0;
  atFirstPark(t, async () => {
    await assert.rejects(port.beforeRequest({ model: MODEL, side: true, inputTokensMax: 100, outputTokensAsked: 1024 }), /the run parked/);
  });
  const got = await endedRun(t, {
    cap: 5, compact: false, waitForCompaction: false, answer: never, last: { call: "read_page" },
    over: (spec) => ({
      ...spec,
      gate: () => (++calls === 3 ? "ask" : "allow"),
      adapter: {
        ...spec.adapter,
        open(session, io) {
          port = io.models;
          return spec.adapter.open(session, io);
        },
      },
    }),
  });
  assert.equal(got.row.state, "parked");
  assert.equal(got.requests.length, 3);
  assert.equal(bookingOf(got.entries).length, 3, "the refused request has no row or hold");
});

test("approval park withdraws a recorded request past the admission wait", { timeout: 45_000 }, async (t) => {
  const flush = delayCompactionFlush(t, () => {});
  let calls = 0;
  const got = await endedRun(t, {
    cap: 5, storeOf: flush.storeOf, answer: () => Promise.resolve(), waitForCompaction: false, last: { call: "read_page" },
    beforeLast: () => withinAdmissionTest(flush.flushing),
    over: (spec) => ({
      ...spec,
      bookingWriteMs: 300,
      gate: () => (++calls === 3 ? "ask" : "allow"),
    }),
  }).finally(flush.release);
  assert.equal(got.row.state, "parked", JSON.stringify(got.row.summary));
  assert.ok(got.warned.some((line) => /model request admission.*booking bound/.test(line)), "the park exhausted its admission wait");
  assert.equal(got.summaries.length, 0);
  assert.equal(got.requests.length, 3);
  assert.equal(got.view.cost.usd, 3 * REQUEST_USD);
  const assertWithdrawal = (entries) => {
    const part = bookingOf(entries).find((one) => one.request?.turn === 4);
    assert.ok(part?.request.heldUsd > 0);
    assert.deepEqual(part.turns, [{ turn: 4, usd: 0, unsent: true }]);
  };
  assertWithdrawal(got.entries);
  const approval = got.entries.find((entry) => entry.kind === "agentrun.ask").data.callId;
  const next = await got.followUp({ kind: "approve", body: { approval } });
  assert.equal(next.state, "ended", JSON.stringify(next.summary));
  assertWithdrawal(await got.entriesOf(next));
  assert.equal(got.summaries.includes(1), false, "the resumed admission never sent from the parked claim");
});

test("a sibling fault before the approval park lands keeps the retry in the same claim and refuses the old admission", { timeout: 45_000 }, async (t) => {
  const held = holdRequestSpend(t, 4);
  const atAsk = Promise.withResolvers();
  const siblingReady = Promise.withResolvers();
  const refuseAsk = Promise.withResolvers();
  const reportOldTurn = Promise.withResolvers();
  const oldParkRefused = Promise.withResolvers();
  t.after(refuseAsk.resolve);
  t.after(reportOldTurn.resolve);
  const passes = [];
  let calls = 0;
  let asks = 0;
  let faulted = false;
  let pauseCommit = false;
  const expect = Gate.prototype.expect;
  t.mock.method(Gate.prototype, "expect", function (match, staged) {
    const expected = expect.call(this, match, staged);
    if (staged.run?.state === "parked" && ++asks === 1) {
      pauseCommit = true;
      expected.then(() => oldParkRefused.resolve(false), (error) => oldParkRefused.resolve(error instanceof KernelFault));
    }
    return expected;
  });
  const seal = Gate.prototype.seal;
  t.mock.method(Gate.prototype, "seal", function (error) {
    const result = seal.call(this, error);
    if (error instanceof KernelFault) refuseAsk.resolve();
    return result;
  });
  const open = Harness.open;
  t.mock.method(Harness, "open", async (...args) => {
    const harness = await open(...args);
    const commit = harness.commit.bind(harness);
    t.mock.method(harness, "commit", async (...args) => {
      if (pauseCommit) {
        pauseCommit = false;
        atAsk.resolve();
        await withinAdmissionTest(refuseAsk.promise, "the sibling to seal the old pass before the ask commit");
      }
      return commit(...args);
    });
    return harness;
  });
  const got = await endedRun(t, {
    answer: () => Promise.resolve(),
    storeOf: held.tapStore, waitForCompaction: false,
    beforeLast: () => withinAdmissionTest(held.entered),
    beforeFetch: async (pass) => {
      if (pass !== 2) return;
      held.release();
      await withinAdmissionTest(held.result, "the first pass's admission to settle during the retry");
    },
    last: { calls: [{ call: "read_page" }, { call: "sibling" }] },
    over: (spec, claim) => {
      passes.push(claim.epoch);
      const firstPass = passes.length === 1;
      if (!firstPass) reportOldTurn.resolve();
      if (firstPass) spec = held.spec(spec);
      return {
        ...spec,
        adapter: {
          ...spec.adapter,
          async open(...args) {
            const session = await spec.adapter.open(...args);
            const turnEnd = session.turnEnd.bind(session);
            if (firstPass) t.mock.method(session, "turnEnd", async () => {
              try { return await turnEnd(); }
              finally {
                if (faulted) await withinAdmissionTest(reportOldTurn.promise, "the next pass to start before the old turn report");
              }
            });
            return session;
          },
        },
        gate: async ({ tool }) => {
          if (tool === "sibling" || ++calls !== 3 || passes.length !== 1) return "allow";
          await withinAdmissionTest(siblingReady.promise, "the sibling to be ready to fault");
          return "ask";
        },
        hooks: {
          beforeIntent: async () => {},
          beforeResult: async ({ tool }) => {
            if (tool !== "sibling" || faulted) return;
            siblingReady.resolve();
            await withinAdmissionTest(atAsk.promise, "the approval park to reach its commit");
            faulted = true;
            throw new Error("the sibling faulted while the park was writing");
          },
        },
        session: {
          ...spec.session,
          tools: [...spec.session.tools, {
            name: "sibling", description: "A development fixture.", inputSchema: { type: "object", properties: {} },
            replay: "safe", call: async () => ({ text: "sibling result" }),
          }],
        },
      };
    },
  }).finally(() => { refuseAsk.resolve(); held.release(); });
  assert.equal(asks, 1);
  assert.equal(faulted, true);
  await withinAdmissionTest(oldParkRefused.promise, "the old staged approval to refuse");
  assert.equal(await oldParkRefused.promise, true);
  assert.equal(got.entries.some(({ kind }) => kind === "agentrun.ask"), false, "the old approval never parked the retry");
  assert.equal(got.row.state, "ended", JSON.stringify(got.row.summary));
  assert.equal(passes.length, 2, `the loop restarted after the pending ask: ${JSON.stringify(passes)}`);
  assert.equal(passes[1], passes[0], "the retry reused the first claim's epoch");
  assert.ok(got.requests.length > 3, "the second pass reached the model");
  assert.equal(got.summaries.includes(1), false, "the closed first proxy never sent its late compaction");
  assert.equal(await held.result, "refused", "the old pass did not return a late ticket");
  assert.ok(bookingOf(got.entries).every(({ turns }) => turns.length === 1), "each request settled once");
});

for (const resumeBeforeCut of [true, false]) {
  test(`a fault restart settles a pending request once (${resumeBeforeCut ? "resumed before the cut" : "resumed after the cut"})`, { timeout: 120_000 }, async (t) => {
    const held = holdRequestSpend(t, 4);
    if (!resumeBeforeCut) void held.cut.then(held.release);
    let passes = 0;
    let results = 0;
    const got = await endedRun(t, {
      cap: 5, answer: () => Promise.resolve(), waitForCompaction: false, storeOf: held.tapStore, last: { call: "read_page" },
      beforeLast: () => withinAdmissionTest(held.entered, "the compaction to enter its spend read before the fault"),
      afterEnd: () => withinAdmissionTest(held.result, "the first pass's admission to resume"),
      over: (spec) => {
        ++passes;
        if (passes === 2 && resumeBeforeCut) held.release();
        return {
          ...(passes === 1 ? held.spec(spec) : shortBound(spec)),
          hooks: {
            beforeIntent: async () => {},
            beforeResult: async () => {
              if (++results === 3) throw new Error("the first pass faults before recording the tool result");
            },
          },
        };
      },
    }).finally(held.release);
    assert.equal(got.row.state, "ended", JSON.stringify(got.row.summary));
    assert.equal(passes, 2, "the fault restarted the session within the claim");
    const parts = bookingOf(got.closedEntries);
    for (const part of parts) assert.equal(part.turns.length, 1, JSON.stringify(part));
    const firstPass = parts.find((part) => part.request?.turn === 4);
    assert.ok(firstPass?.request.heldUsd > 0);
    if (resumeBeforeCut) {
      assert.equal(firstPass.turns[0].rule, "nothing:never_left");
      assert.equal(firstPass.turns[0].usd, 0);
      assert.equal(firstPass.turns[0].bookedUsd, 0);
    } else {
      assert.deepEqual(firstPass.turns, [{
        turn: 4, usd: null, cut: true, bookedUsd: firstPass.request.heldUsd, rule: "cut", atMost: true,
      }]);
    }
    assert.equal(await held.result, "accepted", "the old port returned a ticket after its proxy closed");
    assert.equal(got.summaries.filter((pass) => pass === 1).length, 0, "the old pass did not send the compaction after its gate sealed");
  });
}

for (const mode of ["answered", "cut", "writer", "admission", "early end"]) {
  test(`a faulted pass's late booking leaves the retry's request to its own end (${mode})`, { timeout: 45_000 }, async (t) => {
    const earlyEnd = mode === "early end";
    const oldWriter = mode === "writer" || earlyEnd;
    const oldAdmission = mode === "admission";
    const held = holdRequestSpend(t, 4);
    const flush = oldAdmission ? delayCompactionFlush(t, () => {}) : undefined;
    const retryOpened = Promise.withResolvers();
    const sideResponse = Promise.withResolvers();
    const oldWriting = Promise.withResolvers();
    const finishOldWrite = Promise.withResolvers();
    const oldWriteFinished = Promise.withResolvers();
    const sideWriting = Promise.withResolvers();
    const finishSideWrite = Promise.withResolvers();
    const overlap = mode === "cut" ? Promise.withResolvers() : undefined;
    // The retry sends its generation and a compaction side by side. Its generation is answered once the compaction is
    // booked, so its end has no request of its own left to wait for.
    const ownCompaction = oldAdmission ? Promise.withResolvers() : undefined;
    let ownCompactionTurn;
    const retryAdmissions = [], retrySends = [], fixtureSideTurns = [];
    const writer = new AsyncLocalStorage();
    t.after(retryOpened.resolve);
    t.after(sideResponse.resolve);
    t.after(finishOldWrite.resolve);
    t.after(finishSideWrite.resolve);
    const epochs = [];
    const order = [];
    const sideUsd = 0.005;
    let faulted = false;
    let results = 0;
    let ending = false;
    let sideStarted = false;
    let side;
    let sideBooking;
    if (oldWriter) {
      const setTimer = globalThis.setTimeout;
      t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
        if (!ending || delay !== CLOSE_MS) return setTimer(callback, delay, ...args);
        // Release after the short booking wait's continuation has had a turn to start the writer wait.
        return setTimer((...fired) => {
          callback(...fired);
          setImmediate(finishSideWrite.resolve);
        }, delay, ...args);
      });
    }
    const got = await endedRun(t, {
      cap: 5, answer: () => Promise.resolve(), waitForCompaction: oldWriter, storeOf: flush?.storeOf ?? held.tapStore, last: { call: "read_page" },
      // The kernel's handoffs use the runner, run ID and session key. Each fixture has its own store but reuses run-1.
      runnerName: `runner-booking-${mode.replace(" ", "-")}`,
      beforeFetch: (overlap || ownCompaction) && (async (pass, body) => {
        if (pass !== 2) return;
        const kind = JSON.stringify(body.system ?? "").includes(SUMMARY) ? "compaction" : "generation";
        if (overlap) retrySends.push({ kind, fingerprint: createHash("sha256").update(JSON.stringify(body)).digest("hex") });
        else if (kind === "generation") await withinAdmissionTest(ownCompaction.promise, "the retry's own compaction to be booked");
      }),
      beforeLast: () => withinAdmissionTest(oldWriter ? oldWriting.promise : flush?.flushing ?? held.entered),
      afterEnd: async () => {
        if (earlyEnd) {
          finishOldWrite.resolve();
          await withinAdmissionTest(oldWriteFinished.promise, "the old writer to settle");
        }
        finishSideWrite.resolve();
        if (oldAdmission) await withinAdmissionTest(held.result, "the old admission to finish after the new end");
        await sideBooking?.catch((error) => {
          // An end that left without the writer may have sealed its journal already. Check the durable row below.
          if (!oldWriter) throw error;
        });
      },
      over: (spec, claim) => {
        epochs.push(claim.epoch);
        if (epochs.length === 1) {
          if (!oldWriter) spec = held.spec(spec);
          return {
            ...spec,
            ...(oldWriter ? { bookingWriteMs: 300 } : {}),
            adapter: {
              ...spec.adapter,
              async open(sessionOf, io) {
                const session = await spec.adapter.open(sessionOf, oldWriter ? {
                  ...io,
                  models: {
                    ...io.models,
                    afterRequest: (usage, ticket, ended) => writer.run(ticket?.turn, async () => {
                      try {
                        await io.models.afterRequest(usage, ticket, ended);
                        if (ticket?.turn === 4) oldWriteFinished.resolve("stored");
                      } catch (error) {
                        if (ticket?.turn === 4) oldWriteFinished.resolve("refused");
                        throw error;
                      }
                    }),
                  },
                } : io);
                const turnEnd = session.turnEnd.bind(session);
                t.mock.method(session, "turnEnd", async () => {
                  try { return await turnEnd(); }
                  finally {
                    if (faulted) await withinAdmissionTest(retryOpened.promise, "the fault's closed harness to win before the old turn reports");
                  }
                });
                return session;
              },
            },
            hooks: {
              beforeIntent: async () => {},
              beforeResult: async () => {
                if (++results !== 3) return;
                faulted = true;
                throw new Error("the old pass faulted before recording its result");
              },
              beforeBooking: async () => {
                if (!oldWriter || writer.getStore() !== 4) return;
                oldWriting.resolve();
                await finishOldWrite.promise;
              },
              awaitingBookings() {
                if (!earlyEnd || !ending) return;
                order.push("end waited for the previous booking");
                finishOldWrite.resolve();
              },
            },
          };
        }
        retryOpened.resolve();
        if (earlyEnd) {
          ending = true;
          throw new ClaimRefused("the replacement computer did not open");
        }
        return {
          ...shortBound(spec),
          bookingWriteMs: oldWriter ? 4_000 : 300,
          adapter: {
            ...spec.adapter,
            open(session, io) {
              return spec.adapter.open(session, {
                ...io,
                models: {
                  ...io.models,
                  async afterRequest(usage, ticket, ended) {
                    await io.models.afterRequest(usage, ticket, ended);
                    if (ticket?.turn === ownCompactionTurn) ownCompaction?.resolve();
                  },
                  async beforeRequest(request) {
                    const ticket = await io.models.beforeRequest(request);
                    if (ownCompaction && request.unanswered) ownCompactionTurn = ticket.turn;
                    const eligible = !oldAdmission && !request.side && request.host === undefined;
                    if (overlap && eligible) {
                      retryAdmissions.push({ turn: ticket?.turn, kind: request.unanswered ? "compaction" : "generation" });
                      if (retryAdmissions.length === 2) overlap.resolve();
                    }
                    if (eligible && !sideStarted) {
                      // The retry's generation and compaction can both enter this wrapper. Claim the fixture's side request once.
                      sideStarted = true;
                      if (overlap && retryAdmissions.length === 1)
                        await withinAdmissionTest(overlap.promise, "both real requests in the retry to reach the side branch");
                      side = await io.models.beforeRequest({ model: MODEL, side: true, inputTokensMax: 100, outputTokensAsked: 1024 });
                      if (overlap) fixtureSideTurns.push(side.turn);
                      order.push("side sent");
                      sideBooking = sideResponse.promise.then(() => writer.run("retry", () => io.models.afterRequest(
                        { input: 100, output: 1, cacheRead: 0, usd: sideUsd }, side, { end: "answered", usd: sideUsd },
                      ))).then(() => {
                        if (oldWriter) order.push("side booking stored");
                      });
                      sideBooking.catch(() => undefined);
                      if (!oldWriter) {
                        held.release();
                        await withinAdmissionTest(held.bookingFinished, "the closed proxy to release its old ticket");
                        order.push("old booking finished");
                      }
                    }
                    return ticket;
                  },
                },
              });
            },
          },
          lifecycle: {
            ...spec.lifecycle,
            beforeRelease: [...(spec.lifecycle?.beforeRelease ?? []), async () => {
              if (oldWriter) {
                sideResponse.resolve();
                await withinAdmissionTest(sideWriting.promise, "the retry's side booking to start writing");
                finishOldWrite.resolve();
                await withinAdmissionTest(oldWriteFinished.promise, "the sealed old writer to finish");
                order.push("old writer finished");
              }
              ending = true;
            }],
          },
          hooks: {
            beforeIntent: async () => {},
            beforeResult: async () => {},
            beforeBooking: async () => {
              if (!oldWriter || writer.getStore() !== "retry") return;
              sideWriting.resolve();
              await finishSideWrite.promise;
            },
            awaitingBookings() {
              if (!ending) return;
              if (!order.includes("end waited")) order.push("end waited");
              if (mode === "answered") sideResponse.resolve();
            },
          },
          endWaitForAdmissions: () => { order.push("end waited for admission"); },
          endCutRead: async () => { order.push("end cut"); },
          endCheckout: async () => {
            if (oldWriter) order.push("end checkout");
            if (flush) flush.release();
            else sideResponse.resolve();
          },
        };
      },
    }).finally(() => { overlap?.resolve(); ownCompaction?.resolve(); flush?.release(); held.release(); sideResponse.resolve(); retryOpened.resolve(); finishOldWrite.resolve(); finishSideWrite.resolve(); });
    if (earlyEnd) {
      assert.equal(got.row.state, "failed");
      assert.match(got.row.summary, /replacement computer did not open/);
      assert.deepEqual(epochs, [1, 1]);
      assert.equal(got.requests.length, 3, "the retry never sent");
      assert.deepEqual(got.summaries, [1], "the first pass sent the compaction");
      const prior = bookingOf(got.closedEntries).find(({ request }) => request?.turn === 4);
      assert.ok(prior.request.heldUsd > 0);
      assert.equal(await oldWriteFinished.promise, "refused");
      // The refused writer's answer is kept as a report, and the end books the request from it.
      const known = (got.requests.length + got.summaries.length) * REQUEST_USD;
      assert.equal(got.row.costUsd, known);
      assert.equal(got.view.cost.usd, known);
      assert.equal(got.view.cost.unpriced, undefined);
      assert.equal(got.view.cost.upper_bound, undefined);
      assert.equal(prior.turns.length, 1, "the request settled once");
      assert.equal(prior.turns[0].usd, REQUEST_USD);
      assert.equal(prior.turns[0].cut, undefined);
      assert.ok(order.includes("end waited for the previous booking"), JSON.stringify({ order, turns: prior.turns, cost: got.view.cost, warned: got.warned }));
      assert.ok(got.warned.some((line) => line.includes("requests still out at the run's end could not be booked cut")), "the end attempted the previous pass's cut");
      return;
    }
    assert.equal(got.row.state, "ended", JSON.stringify(got.row.summary));
    assert.deepEqual(epochs, [1, 1], "the fault restarted inside the same claim");
    assert.equal(got.summaries.includes(1), oldWriter, "only the prior writer mode sent a first-pass compaction");
    assert.ok(got.requests.length > 3, "the retry sent its foreground request");
    const parts = bookingOf(got.closedEntries);
    assert.ok(parts.every(({ turns }) => turns.length === 1), "every request booked once across both passes");
    const inherited = parts.find(({ request }) => request?.turn === 4);
    assert.equal(inherited.turns[0].bookedUsd, inherited.request.heldUsd, "retry recovery still books the old request at its hold");
    if (mode === "writer") {
      // The old writer's answer is kept as a report over the cut, so the cost is known.
      const known = (got.requests.length + got.summaries.length) * REQUEST_USD + sideUsd;
      assert.ok(Math.abs(got.row.costUsd - known) < 1e-9, `stored ${got.row.costUsd} against ${known}`);
      assert.ok(Math.abs(got.view.cost.usd - known) < 1e-9, JSON.stringify(got.view.cost));
      assert.equal(got.view.cost.upper_bound, undefined);
      assert.equal(inherited.turns[0].cut, true);
      const reports = got.closedEntries.filter(({ kind }) => kind === "runner.modelReport");
      assert.deepEqual(reports.map(({ data }) => [data.turn, data.report.usd]), [[4, REQUEST_USD]], "one report stands over the cut");
    } else {
      assert.equal(got.row.costUsd, null, "the inherited cut leaves the stored cost unknown");
    }
    if (oldAdmission) {
      assert.deepEqual(order, [], "the new end did not wait for the abandoned admission");
      assert.equal(await held.result, "refused");
      return;
    }
    if (oldWriter) assert.equal(await oldWriteFinished.promise, "refused", "the late old writer cannot write into the retry's journal");
    assert.ok(side, "the retry admitted a separate side request");
    const part = parts.find(({ request }) => request?.turn === side.turn);
    assert.ok(part.request.heldUsd > sideUsd);
    const [turn] = part.turns;
    if (mode === "cut") {
      const kinds = rows => rows.map(({ kind }) => kind).sort();
      assert.deepEqual(kinds(retryAdmissions), ["compaction", "generation"], JSON.stringify(retryAdmissions));
      assert.deepEqual(kinds(retrySends), ["compaction", "generation"], JSON.stringify(retrySends));
      assert.equal(new Set(retrySends.map(({ fingerprint }) => fingerprint)).size, 2);
      for (const { turn } of retryAdmissions) {
        assert.ok(Number.isSafeInteger(turn));
        assert.equal(got.closedEntries.filter(entry => entry.kind === "runner.request" && entry.data.turn === turn).length, 1);
        assert.equal(parts.find(({ request }) => request?.turn === turn)?.turns.length, 1);
      }
      assert.equal(turn.cut, true);
      assert.equal(turn.usd, null);
      assert.equal(turn.bookedUsd, part.request.heldUsd);
      assert.equal(turn.atMost, true);
      assert.deepEqual(order, ["side sent", "old booking finished", "end waited", "end cut"]);
      assert.deepEqual(fixtureSideTurns, [side.turn]);
    } else {
      assert.equal(turn.usd, sideUsd, `the retry's side request used its price: ${JSON.stringify(order)}`);
      assert.equal(turn.cut, undefined);
      assert.deepEqual(order, oldWriter
        ? ["side sent", "old writer finished", "end waited", "side booking stored", "end checkout"]
        : ["side sent", "old booking finished", "end waited"]);
    }
    assert.equal(got.view.cost.unpriced, { writer: undefined, cut: 2, answered: 1 }[mode], "an old request without a report is still unpriced");
    assert.equal(got.view.cost.cut_at_end, mode === "cut" ? 1 : undefined);
  });
}

test("a fresh claim can send a follow-up after the previous end closed admission", { timeout: 120_000 }, async (t) => {
  const got = await endedRun(t, { answer: never, over: shortBound });
  ranWithCompaction(got);
  const before = got.requests.length;
  const ended = await got.followUp();
  assert.equal(ended.state, "ended", JSON.stringify(ended.summary));
  assert.ok(ended.epoch > got.row.epoch);
  assert.equal(got.requests.length - before, 1, "the follow-up sent one request");
});
