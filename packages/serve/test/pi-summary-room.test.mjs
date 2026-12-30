// A long pi conversation on an unlisted gateway model, summarised by pi itself: the summary is asked for with the room its
// text and reasoning need, is booked once at its own price, and stays under the run's spend cap. A shell command whose
// output is longer than a tool result keeps the end of it and names the file with the whole, through each way serve runs
// pi's shell. The provider is a scripted fetch that bills what it was sent. No credentials, no network.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { sessionSpendOf } from "@parcha/agentrun-kernel";
import { capRun, quiet, specCap } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, hostTools } from "./conformance-pi-adapter.mjs";
import { hostToolsOf } from "./host-tools-of.mjs";
import { until } from "./runner-support.mjs";
import { storeOn } from "./store-helpers.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { PI_WIRES } = await import("../dist/runner/adapter-run-spec.js");
const { journalSessions } = await import("../dist/runner/sessions.js");
const { localWorkspace, shellEnv } = await import("../dist/workspace/index.js");
const { bashTool, piEnv } = await import("../dist/workspace/pi-env.js");
const { answerText, piExecutor } = await import("../dist/workspace/executors.js");
after(closeOpenSessions);

const MODEL = "unlisted-model";
/** USD per million tokens. */
const RATE = { input: 1, output: 10, cacheRead: 0.1, cacheWrite: 0 };
const priceOf = (_model, usage) => ((usage.input ?? 0) * RATE.input + (usage.output ?? 0) * RATE.output + (usage.cacheRead ?? 0) * RATE.cacheRead) / 1e6;
/** Text pi counts as `count` tokens (3.5 characters a token). */
const tokens = (count) => "word ".repeat(Math.round((count * 3.5) / 5));
const isSummary = (body) => JSON.stringify(body).includes("context summarization assistant");

/** A Responses answer of one output `item`; `cut`: stopped at the output limit it was asked for with. */
function answer(id, item, usage, cut) {
  const type = cut ? "response.incomplete" : "response.completed";
  const text = item.content?.[0].text;
  const events = [
    { type: "response.created", response: { id } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, ...(item.content ? { content: [] } : {}), ...(item.arguments ? { arguments: "" } : {}) } },
    ...(text ? [
      { type: "response.content_part.added", output_index: 0, content_index: 0, item_id: item.id, part: { type: "output_text", text: "", annotations: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: text },
    ] : []),
    { type: "response.output_item.done", output_index: 0, item },
    { type, response: { id, status: cut ? "incomplete" : "completed", ...(cut ? { incomplete_details: { reason: "max_output_tokens" } } : {}), usage, output: [item] } },
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
}

function waitOrAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

/** A run of `calls` (one tool call an answer, then "all done") at high effort. `summaryTokens`: what a whole summary takes
 *  in output; one asked for with less is cut at what it was given. `summaryBeside`: the turn pi sends a summary beside, by
 *  its number: `tools` gets a wait that holds that turn's call until the summary is answered. `onSummary`: called before a
 *  summary answers (returning `"fail"` answers HTTP 400). `onTurn`: called when a non-summary turn reaches fetch
 *  (returning `"too long"` refuses it so). `onRequest` sees even a request cut by a stop and can return a callback for
 *  when its answer is ready. Returns the run, what each request was billed, and what the run booked. */
async function run(t, { input, tools, calls, summaryTokens = 200, summaryBeside, onSummary, onTurn, onRequest, capUsd, during, readBooked = true, note, journalOf, storesOf }) {
  const bills = [];
  let made = 0;
  let turns = 0;
  let summariesAsked = 0;
  const fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const summary = isSummary(body);
    const answered = onRequest?.(summary, body.input);
    if (!summary) {
      turns += 1;
      if ((await onTurn?.(turns, init.signal)) === "too long") {
        return new Response(JSON.stringify({ error: { message: "prompt is too long: 200000 tokens > 128000 maximum", type: "invalid_request_error" } }), { status: 400, headers: { "content-type": "application/json" } });
      }
    } else {
      summariesAsked += 1;
      const action = await onSummary?.(summariesAsked, init.signal);
      if (action === "fail") {
        return new Response(JSON.stringify({ error: { message: "bad summary request", type: "invalid_request_error" } }), { status: 400, headers: { "content-type": "application/json" } });
      }
    }
    const id = `r${bills.length + 1}`;
    const sent = Math.ceil(JSON.stringify([body.instructions, body.tools, body.input]).length / 3.5);
    const output = summary ? Math.min(summaryTokens, body.max_output_tokens) : 200;
    const cut = summary && output < summaryTokens;
    bills.push({ summary, asked: body.max_output_tokens, input: body.input, usd: priceOf(MODEL, { input: sent, output }) });
    const say = (text) => ({ type: "message", role: "assistant", id: `m_${id}`, status: "completed", content: [{ type: "output_text", text, annotations: [] }] });
    const call = summary ? undefined : calls[made];
    if (call) made += 1;
    const item = cut ? { type: "reasoning", id: `rs_${id}`, summary: [] }
      : summary ? say("THE-SUMMARY")
        : call ? { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name: call.name, arguments: JSON.stringify(call.args), status: "completed" }
          : say("all done");
    const response = answer(id, item, { input_tokens: sent, input_tokens_details: { cached_tokens: 0 }, output_tokens: output, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: sent + output }, cut);
    answered?.();
    return response;
  };
  const summarised = async () => {
    if (turns === summaryBeside) await until(() => bills.some((bill) => bill.summary), "the summary beside the turn to be answered", 30_000);
  };
  const route = await routeOf(undefined, { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL_GATEWAY_IDS: "bare", AGENT_MODEL: MODEL, AGENT_MODEL_PRICE: "1,10,0.1" }, "default", PI_WIRES);
  const ran = await capRun(t, {
    specOf: () => (_claim, held) => ({
      adapter: piAdapter({ redact: heldRedactor((text) => text), run: held, model: route.model, provider: route.provider, ...(route.like ? { like: route.like } : {}), price: priceOf, fetch }),
      session: { key: "root", label: "root", system: ["Answer."], tools: tools(summarised), context: "fresh", thinking: "high" },
      input,
      ...(note ? { computerReachNote: note } : {}),
      hooks: quiet,
      gate: () => "allow",
    }),
    ...(capUsd ? { cap: specCap(capUsd) } : {}),
    runCap: { capUsd: () => capUsd, modelOf: () => ({ id: MODEL, api: "openai-responses", price: RATE, outputCeiling: 32_000 }) },
    ...(during ? { during } : {}),
    ...(journalOf ? { journalOf } : {}),
    storesOf,
    ms: 60_000,
  });
  const booked = [];
  if (readBooked) {
    const row = await ran.store.runs.get("run-1");
    const harness = await Harness.open(ran.store.journal({ runId: "run-1", runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
    try {
      const sessions = journalSessions(harness, ctx, ran.store);
      for (const key of await sessions.keys()) booked.push(...sessionSpendOf(await sessions.read(key)).figures.map((figure) => figure.usd));
    } finally {
      await harness.close(ctx);
    }
  }
  return { row: ran.row, bills, booked, refused: ran.asked.map((ask) => ask.answer?.refuse).filter(Boolean), summariesAsked, server: ran.server, store: ran.store };
}
const sum = (figures) => figures.reduce((total, usd) => total + usd, 0);
const near = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);

/** Three pages of 20,000 tokens after a message of 60,000: past the point where pi summarises in a 128,000-token window,
 *  which the second turn's request is the first to pass (the third's under a cap this near, where the first page is not
 *  read). */
const LONG = {
  summaryBeside: 2,
  input: tokens(60_000),
  tools: (summarised) => hostTools({ read: { name: "read", replaySafe: true, run: async () => (await summarised(), tokens(20_000)) } }),
  calls: Array.from({ length: 3 }, () => ({ name: "read", args: {} })),
};

test("a conversation at high effort whose summary takes 20,000 output tokens is summarised in one request, booked once at its price, and goes on", { timeout: 90_000 }, async (t) => {
  const { row, bills, booked } = await run(t, { ...LONG, summaryTokens: 20_000 });
  const summaries = bills.filter((bill) => bill.summary);
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.equal(summaries.length, 1, `one summary: ${summaries.map((bill) => bill.asked)}`);
  assert.ok(summaries[0].asked >= 20_000, `asked for ${summaries[0].asked} output tokens`);
  assert.ok(JSON.stringify(bills.at(-1).input).includes("THE-SUMMARY"), "the next requests carry the summary");
  near(sum(booked), sum(bills.map((bill) => bill.usd)), "what the run booked");
  assert.equal(booked.filter((usd) => Math.abs(usd - summaries[0].usd) < 1e-9).length, 1, "the summary is booked once");
});

test("a summary still on its way when the conversation comes near its window: pi waits for it, asks for one summary in all, carries it on the next request, and finishes", { timeout: 90_000 }, async (t) => {
  let reads = 0;
  let releaseSummary;
  const held = new Promise((resolve) => (releaseSummary = resolve));
  const tools = () => hostTools({
    read: {
      name: "read",
      replaySafe: true,
      run: async () => {
        if ((reads += 1) === 3) setTimeout(releaseSummary, 250);
        return tokens(20_000);
      },
    },
  });
  const { row, bills, booked } = await run(t, {
    ...LONG,
    summaryBeside: undefined,
    tools,
    onSummary: async (nth, signal) => { if (nth === 1) await waitOrAbort(held, signal); },
  });
  const summaries = bills.filter((bill) => bill.summary);
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.equal(summaries.length, 1, `one summary in all: ${summaries.length}`);
  assert.ok(JSON.stringify(bills.at(-1).input).includes("THE-SUMMARY"), "the next request carries the summary");
  assert.equal(booked.length, bills.length, "each request is booked once");
  near(sum(booked), sum(bills.map((bill) => bill.usd)), "what the run booked");
});

/** A summary that finishes between the second tool round and the next request, which so waits in pi's inbox for the next
 *  round: the commit that hands on to that request is held while the summary is answered, so the summary's own commit comes
 *  right after it and before the one that sends the request. */
function finishedBetweenRounds() {
  let [reads, handed] = [0, false];
  const [asked, held] = [Promise.withResolvers(), Promise.withResolvers()];
  return {
    held: () => handed,
    tools: () => hostTools({ read: { name: "read", replaySafe: true, run: async () => {
      if ((reads += 1) === 2) await asked.promise;
      return tokens(20_000);
    } } }),
    onSummary: async (nth, signal) => {
      if (nth !== 1) return;
      asked.resolve();
      await waitOrAbort(held.promise, signal);
    },
    journalOf: (journal) => new Proxy(journal, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key !== "commit") return value.bind(target);
      return async (...args) => {
        const done = await target.commit(...args);
        if (!handed && reads === 2 && JSON.stringify(args[0]).includes('"phase":"prepare"')) {
          handed = true;
          held.resolve();
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        return done;
      };
    } }),
  };
}
const sixCalls = Array.from({ length: 6 }, () => ({ name: "read", args: {} }));
const carries = (bill) => JSON.stringify(bill.input).includes("THE-SUMMARY");

test("a summary finished between a tool round and the next request: it is placed at the next round, and no second one is asked for", { timeout: 90_000 }, async (t) => {
  const { held, ...between } = finishedBetweenRounds();
  const { row, bills, booked } = await run(t, { ...LONG, summaryBeside: undefined, ...between });
  const summaries = bills.filter((bill) => bill.summary);
  assert.ok(held(), "the round's commit was held");
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.equal(summaries.length, 1, `one summary: ${summaries.map((bill) => bill.asked)}`);
  assert.ok(carries(bills.at(-1)), "a later request carries the summary");
  assert.equal(booked.length, bills.length, "each request is booked once");
  near(sum(booked), sum(bills.map((bill) => bill.usd)), "what the run booked");
});

test("a summary that waited for its place, the conversation long again after it: the next summary is written, from the first one on", { timeout: 90_000 }, async (t) => {
  const { held, ...between } = finishedBetweenRounds();
  const { row, bills } = await run(t, { ...LONG, calls: sixCalls, summaryBeside: undefined, ...between });
  const summaries = bills.filter((bill) => bill.summary);
  assert.ok(held(), "the round's commit was held");
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.deepEqual(summaries.map(carries), [false, true], "the second summary covers the first");
});

test("a summary that waits for its place, and the request sent meanwhile is refused as too long: pi still summarises for it and goes on", { timeout: 90_000 }, async (t) => {
  const { held, ...between } = finishedBetweenRounds();
  const { row, bills, summariesAsked } = await run(t, { ...LONG, summaryBeside: undefined, ...between, onTurn: (nth) => (nth === 3 ? "too long" : undefined) });
  assert.ok(held(), "the round's commit was held");
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.equal(summariesAsked, 2, "the one that waits, then the refused request's own");
  assert.ok(carries(bills.at(-1)), "the next request carries a summary");
});

test("a person's stop while a finished summary waits for its place: the next message is answered with it, and a later summary is written", { timeout: 90_000 }, async (t) => {
  const { held, ...between } = finishedBetweenRounds();
  const third = Promise.withResolvers();
  const { row, bills, server } = await run(t, {
    ...LONG,
    calls: sixCalls,
    summaryBeside: undefined,
    readBooked: false,
    ...between,
    onTurn: async (nth, signal) => {
      if (nth !== 3) return;
      third.resolve();
      await waitOrAbort(new Promise(() => {}), signal);
    },
    during: async (srv) => {
      await third.promise;
      await new Promise((resolve) => setTimeout(resolve, 150));
      await srv.command("run-1", { kind: "stop", body: {} });
    },
  });
  assert.ok(held(), "the round's commit was held");
  assert.equal(row.state, "stopped", JSON.stringify(row));
  await server.runs.reopen("run-1", { kind: "steer", body: { text: "What now?" } });
  await until(async () => {
    const current = await server.runs.get("run-1");
    return current.runner === null && current.state === "ended" && current;
  }, "the follow-up message to be answered", 30_000);
  const next = bills.find((bill) => JSON.stringify(bill.input).includes("What now?"));
  assert.ok(carries(next), "the next message's request carries the summary");
  assert.deepEqual(bills.filter((bill) => bill.summary).map(carries), [false, true], "the second summary covers the first");
});

test("when the first summary fails for good while the round waits, pi makes its blocking summary and goes on", { timeout: 90_000 }, async (t) => {
  let reads = 0;
  let releaseSummary;
  const held = new Promise((resolve) => (releaseSummary = resolve));
  const tools = () => hostTools({
    read: {
      name: "read",
      replaySafe: true,
      run: async () => {
        if ((reads += 1) === 3) setTimeout(releaseSummary, 150);
        return tokens(20_000);
      },
    },
  });
  const { row, bills, summariesAsked } = await run(t, {
    ...LONG,
    summaryBeside: undefined,
    tools,
    onSummary: async (nth, signal) => {
      if (nth !== 1) return;
      await waitOrAbort(held, signal);
      return "fail";
    },
  });
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.equal(summariesAsked, 2, "the failed summary, then the blocking one");
  assert.ok(JSON.stringify(bills.at(-1).input).includes("THE-SUMMARY"), "the next request carries the blocking summary");
});

test("until reports what it saw once on timeout and keeps the original error if reporting fails", async () => {
  const message = "not within 0 ms: ready";
  const wait = (...args) => until(() => false, "ready", 0, ...args);
  await assert.rejects(wait(), { message });
  await assert.rejects(wait(() => { throw new Error("unavailable"); }), { message });

  let calls = 0;
  const report = () => {
    calls += 1;
    return { state: "waiting" };
  };
  assert.equal(await until(() => "done", "ready", 0, report), "done");
  assert.equal(calls, 0);
  await assert.rejects(wait(report), { message: `${message} {"state":"waiting"}` });
  assert.equal(calls, 1);
  await assert.rejects(wait(() => "x".repeat(1_000)), { message: `${message} "${"x".repeat(999)}` });
});

async function stopAtSummary(t, { duringRead }) {
  let reads = 0;
  const message = "What now?";
  const requests = [];
  const report = () => ({ requests });
  const laterSummary = Promise.withResolvers();
  const turnAnswered = Promise.withResolvers();
  const tools = () => hostTools({
    read: {
      name: "read",
      replaySafe: true,
      run: async (_args, signal) => {
        if ((reads += 1) === 3 && duringRead) await waitOrAbort(new Promise(() => {}), signal);
        return tokens(20_000);
      },
    },
  });
  const { row, server } = await run(t, {
    ...LONG,
    summaryBeside: undefined,
    readBooked: false,
    tools,
    storesOf: async () => {
      const clock = { get now() { return Date.now(); } };
      const { store: server, file } = await storeOn(t, { clock });
      const { store } = await storeOn(t, { clock, file, role: "runner" });
      return { server, store };
    },
    onRequest: (summary, input) => {
      const request = { kind: summary ? "summary" : "turn", hasMessage: JSON.stringify(input).includes(message), answered: false };
      requests.push(request);
      return () => {
        request.answered = true;
        if (!summary && request.hasMessage) turnAnswered.resolve();
      };
    },
    onSummary: async (nth, signal) => {
      if (nth === 1) {
        await waitOrAbort(new Promise(() => {}), signal);
      } else if (duringRead) {
        laterSummary.resolve();
        await waitOrAbort(turnAnswered.promise, signal);
      }
    },
    onTurn: async (nth, signal) => {
      // Keep both requests in flight together even if the turn is asked for first.
      if (duringRead && nth === 4) await waitOrAbort(laterSummary.promise, signal);
    },
    during: async (srv) => {
      await until(() => reads === 3 && requests.some((request) => request.kind === "summary"), "the third read and the summary to start", 30_000, report);
      if (!duringRead) {
        // Returning from the tool still leaves its result to be committed. A stop in that gap cuts the read.
        await until(async () => {
          const timeline = await runTimeline(srv, "run-1", ctx);
          return timeline.filter((event) => event.kind === "tool_result" && event.tool_name === "read" && event.tool_status === "success").length === 3;
        }, "the third read's result to be recorded", 30_000, report);
      }
      await srv.command("run-1", { kind: "stop", body: {} });
    },
  });
  assert.equal(row.state, "stopped", JSON.stringify({ row, requests }));
  await server.runs.reopen("run-1", { kind: "steer", body: { text: message } });
  let current;
  const afterReopen = await until(async () => {
    current = await server.runs.get("run-1");
    return current.runner === null && current.state === "ended" && current;
  }, "the follow-up message to be answered", 30_000, () => ({
    state: current.state,
    runner: current.runner,
    requests,
  }));
  assert.equal(afterReopen.state, "ended", JSON.stringify({ afterReopen, requests }));
  const trace = JSON.stringify(requests);
  const turns = requests.filter((request) => request.kind === "turn" && request.hasMessage);
  assert.equal(turns.length, 1, `exactly one turn carries "${message}": ${trace}`);
  assert.ok(turns[0].answered, `the turn received an answer: ${trace}`);
  if (duringRead) {
    assert.ok(requests.some((request) => request.kind === "summary" && request.answered), `the later summary answered: ${trace}`);
  }
}

test("a person's stop while the round waits for the summary ends the turn at once, and the next message is answered", { timeout: 90_000 }, async (t) => {
  await stopAtSummary(t, { duringRead: false });
});

test("a person's stop during the third read: the next message is answered before the summary beside it", { timeout: 90_000 }, async (t) => {
  await stopAtSummary(t, { duringRead: true });
});

/** A run whose first runner is lost, taken up by a second: while the third round waits for the summary, or (`waiting`) while
 *  a finished summary waits for its place and the third request is out. */
async function takenOver(t, { waiting = false, calls = LONG.calls } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-summary-takeover-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const storeA = await openSqliteStore({ dataDir: dir, role: "runner" });
  const storeB = await openSqliteStore({ dataDir: dir, role: "runner" });
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of [storeB, storeA, server]) await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Takeover" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });

  let readCalls = 0;
  let roundThreeDone;
  const reachedWait = new Promise((resolve) => (roundThreeDone = resolve));
  const placing = waiting ? finishedBetweenRounds() : undefined;
  let releaseSummary;
  const heldSummary = new Promise((resolve) => (releaseSummary = resolve));
  const bills = [];
  let made = 0;
  let summariesAsked = 0;
  let turns = 0;
  const fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const summary = isSummary(body);
    if (summary && (summariesAsked += 1) === 1) await (placing ? placing.onSummary(1, init.signal) : waitOrAbort(heldSummary, init.signal));
    if (placing && !summary && (turns += 1) === 3) {
      roundThreeDone();
      await waitOrAbort(new Promise(() => {}), init.signal);
    }
    const id = `r${bills.length + 1}`;
    const sent = Math.ceil(JSON.stringify([body.instructions, body.tools, body.input]).length / 3.5);
    const output = 200;
    bills.push({ summary, input: body.input });
    const say = (text) => ({ type: "message", role: "assistant", id: `m_${id}`, status: "completed", content: [{ type: "output_text", text, annotations: [] }] });
    const call = summary ? undefined : calls[made];
    if (call) made += 1;
    const item = summary ? say("THE-SUMMARY")
      : call ? { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name: call.name, arguments: JSON.stringify(call.args), status: "completed" }
        : say("all done");
    return answer(id, item, { input_tokens: sent, input_tokens_details: { cached_tokens: 0 }, output_tokens: output, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: sent + output }, false);
  };
  const route = await routeOf(undefined, { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL_GATEWAY_IDS: "bare", AGENT_MODEL: MODEL, AGENT_MODEL_PRICE: "1,10,0.1" }, "default", PI_WIRES);
  const tools = placing ? placing.tools() : hostTools({
    read: {
      name: "read",
      replaySafe: true,
      run: async () => {
        if ((readCalls += 1) === 3) roundThreeDone();
        return tokens(20_000);
      },
    },
  });
  const spec = (_claim, held) => ({
    adapter: piAdapter({ redact: heldRedactor((text) => text), run: held, model: route.model, provider: route.provider, ...(route.like ? { like: route.like } : {}), price: priceOf, fetch }),
    session: { key: "root", label: "root", system: ["Answer."], tools, context: "fresh", thinking: "high" },
    input: LONG.input,
    hooks: quiet,
    gate: () => "allow",
    runCap: { capUsd: () => undefined, modelOf: () => ({ id: MODEL, api: "openai-responses", price: RATE, outputCeiling: 32_000 }) },
  });
  const opts = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };
  const runnerA = startRunner({ store: storeA, createLoop: placing ? (deps) => createAdapterLoop(spec)({ ...deps, journal: (claim) => placing.journalOf(deps.journal(claim)) }) : createAdapterLoop(spec), name: "runner-a", ...opts });
  runners.push(runnerA);
  await reachedWait;
  await new Promise((resolve) => setTimeout(resolve, 150));
  await runnerA.close();
  releaseSummary();
  const runnerB = startRunner({ store: storeB, createLoop: createAdapterLoop(spec), name: "runner-b", ...opts });
  runners.push(runnerB);
  const final = await until(async () => {
    const current = await server.runs.get("run-1");
    return current.runner === null && current.state === "ended" && current;
  }, "runner-b to finish the run", 30_000);
  assert.equal(final.state, "ended", JSON.stringify(final));
  if (placing) assert.ok(placing.held(), "the round's commit was held");
  return { bills, readCalls };
}

test("the runner lost while the round waits for the summary: the next runner takes the run up and finishes with no tool call run twice", { timeout: 90_000 }, async (t) => {
  const { bills, readCalls } = await takenOver(t);
  assert.equal(readCalls, 3, `no tool call run twice: ${readCalls}`);
  assert.ok(carries(bills.at(-1)), "the resumed run carries the summary");
});

test("the runner lost while a finished summary waits for its place: the next runner carries it, and a later summary is written", { timeout: 90_000 }, async (t) => {
  const { bills } = await takenOver(t, { waiting: true, calls: sixCalls });
  assert.ok(carries(bills.at(-1)), "the resumed run carries the summary");
  assert.deepEqual(bills.filter((bill) => bill.summary).map(carries), [false, true], "the second summary covers the first");
});

test("below the context-window reserve line, a tool round ends and the next turn is asked while the summary is still being written", { timeout: 60_000 }, async (t) => {
  let reads = 0;
  let written = false;
  let askedBefore;
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let asked;
  const summaryAsked = new Promise((resolve) => (asked = resolve));
  const { row, bills } = await run(t, {
    input: tokens(60_000),
    // Not read back: the run may end with its summary unfinished, and this test's reader would write to it.
    readBooked: false,
    // The summary goes out beside turn 3; that turn's own result is short, so the conversation stays below the line.
    tools: () => hostTools({ read: { name: "read", replaySafe: true, run: async () => ((reads += 1) < 3 ? tokens(20_000) : (await summaryAsked, tokens(1_000))) } }),
    calls: Array.from({ length: 3 }, () => ({ name: "read", args: {} })),
    onSummary: async (nth, signal) => {
      if (nth !== 1) return;
      asked();
      await waitOrAbort(held, signal);
      written = true;
    },
    onTurn: async (turn) => {
      if (turn !== 4) return;
      askedBefore = !written;
      release();
    },
  });
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.equal(bills.filter((bill) => bill.summary).length, 1, "one summary");
  assert.equal(askedBefore, true, "turn 4 was asked while the summary was still being written");
});

for (const capUsd of [0.45, 0.5]) {
  test(`with too little of a $${capUsd} cap left for the whole summary, the run waits at its cap in the cap's words, and nothing passes the cap`, { timeout: 90_000 }, async (t) => {
    const { row, bills, booked, refused } = await run(t, { ...LONG, summaryBeside: 3, summaryTokens: 20_000, capUsd });
    assert.equal(row.state, "parked", JSON.stringify(row));
    assert.match(String(refused.at(-1)), /spend_cap_reached.*Raise the cap to at least \$\d/s);
    const summaries = bills.filter((bill) => bill.summary);
    assert.equal(summaries.length, 1);
    assert.ok(summaries[0].asked < 20_000, `the cap's own limit on its output: ${summaries[0].asked}`);
    near(sum(booked), sum(bills.map((bill) => bill.usd)), "what the run booked");
    assert.ok(sum(booked) <= capUsd, `$${sum(booked)} of $${capUsd}`);
  });
}

test("a server's note about the computer is in what the summary is made from, as every message before it, and is not said again after", { timeout: 90_000 }, async (t) => {
  const note = "AgentRun server note: this desktop is configured for no internet access.";
  const { row, bills } = await run(t, { ...LONG, note });
  assert.equal(row.state, "ended", JSON.stringify(row));
  const at = bills.findIndex((bill) => bill.summary);
  const said = bills.map((bill) => JSON.stringify(bill.input).split(note).length - 1);
  assert.ok(at > 0 && at < bills.length - 1, `a summary among the requests: ${at} of ${bills.length}`);
  assert.deepEqual(said.slice(0, at + 1), bills.slice(0, at + 1).map(() => 1), `once in each request up to the summary's own: ${said}`);
  assert.equal(said.at(-1), 0, `the summary stands for it from there on: ${said}`);
});

/** A shell on a folder of its own, as a run's work folder is mounted. */
function shell(t) {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-long-output-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "work");
  mkdirSync(root);
  return { root, env: piEnv(localWorkspace(root), { cwd: "/workspace", env: shellEnv(), defaultTimeoutS: 120 }) };
}
const COMMAND = "seq 1 20000";
/** `text` is the end of the output and the name of a file, with no failure's words between; the file in `root` has the whole. */
function assertKept(text, root) {
  assert.match(text, /\n19999\n20000\s+Full output: \S+\.log\s*$/);
  assert.doesNotMatch(text, /^1\n2\n3$/m);
  const file = /\.agentrun\/output\/[0-9a-f]+\.log/.exec(text)?.[0];
  assert.ok(file, `names no file: ${text.slice(-300)}`);
  assert.equal(readFileSync(join(root, file), "utf8"), Array.from({ length: 20_000 }, (_, i) => `${i + 1}\n`).join(""));
}

test("a shell command's output too long for a tool result: the run gets its end and the file with the whole, books each request once, and goes on", { timeout: 90_000 }, async (t) => {
  const { root, env } = shell(t);
  const tools = hostToolsOf({ env: async () => env }, ["bash"], ctx, new Map(), [bashTool()]);
  const { row, bills, booked } = await run(t, { input: "Count.", tools: () => tools, calls: [{ name: "bash", args: { command: COMMAND } }] });
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.equal(bills.length, 2, "the call, then the answer");
  assertKept(bills[1].input.find((item) => item.type === "function_call_output").output, root);
  assert.equal(booked.length, 2);
  near(sum(booked), sum(bills.map((bill) => bill.usd)), "what the run booked");
});

test("the same output through a workspace's own shell executor is an answer, not a failure", { timeout: 30_000 }, async (t) => {
  const { root, env } = shell(t);
  const said = await piExecutor(bashTool(), env, ctx)({ command: COMMAND }, {});
  assert.notEqual(said.isError, true, said.error);
  assertKept(answerText(said), root);
});
