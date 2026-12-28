// After a request the model refuses as too long, pi summarises up to its last answer and goes on; every other summary
// keeps pi's newest messages, also after a subagent whose requests were refused. Failed background summaries are bounded
// to two per turn per conversation without blocking summaries near the window. The provider is a scripted fetch with a
// window. No credentials, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODEL, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { queue, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
const { createModels } = await import("@earendil-works/pi-ai/models");
const { createRegistry, Harness, ROOT_CONVERSATION_ID } = await import("@earendil-works/pi-durable");
const { RUNNER_RECORDS } = await import("@parcha/agentrun-kernel");
const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { journalSessions } = await import("../dist/runner/sessions.js");
const { subagentTool } = await import("../dist/runner/subagent.js");
const { startRunner } = await import("../dist/runner/runner.js");

const WINDOW = 100_000;
const CHARS_PER_TOKEN = 2.5;
const DENSE = "\u8a9e";

const partsOf = (content) => (typeof content === "string" ? [{ type: "text", text: content }] : (content ?? []));
const textOf = (content) => partsOf(content).map((part) => (part.type === "tool_result" ? textOf(part.content) : part.type === "tool_use" ? part.name + JSON.stringify(part.input) : (part.text ?? ""))).join("");

/** Read every booked runner.turn record from the run's journal sessions. */
async function readBookedTurns(store) {
  const row = await store.runs.get("run-1");
  const harness = await Harness.open(
    store.journal({ runId: "run-1", runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }),
    { models: createModels(), registry: createRegistry(), onReport: () => {} },
    BACKGROUND_CONTEXT,
  );
  const turns = [];
  try {
    const sessions = journalSessions(harness, BACKGROUND_CONTEXT, store);
    for (const key of await sessions.keys()) {
      for (const record of await sessions.read(key)) {
        if (record.kind === RUNNER_RECORDS.turn) turns.push({ session: key, ...record.data });
      }
    }
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
  const input = turns.reduce((sum, turn) => sum + (turn.usage?.input ?? 0), 0);
  const output = turns.reduce((sum, turn) => sum + (turn.usage?.output ?? 0), 0);
  return { turns, input, output };
}

/** A run whose first message is `first` tokens, then one answer for each of `rounds`: `calls` calls, each result `size`
 *  characters, `dense` ones a token a character. With `child`, its first answer starts a subagent instead: by default
 *  the subagent makes one call and is refused every request after it but its summary's; with `childRounds`, the subagent
 *  runs `childRounds` tool rounds with a `childFirst`-token prompt. `summaryOutcome(n, of)` chooses how the n-th summary
 *  (1-indexed) answers: "ok" (default), "refuse" (HTTP 400), or "cut" (max_tokens). `followUpRounds` queues a follow-up
 *  message in the same session and runs those tool rounds in the second turn. */
async function runPi(t, {
  first,
  rounds,
  child = false,
  childFirst = 0,
  childRounds,
  charsPerToken = CHARS_PER_TOKEN,
  summaryOutcome = () => "ok",
  followUpRounds,
  readBooked = false,
}) {
  const { server, runners: [store] } = await stores({ runners: 1 });
  await queue(server, "run-1");
  const requests = [];
  let mainTurn = 1;
  let answers = 0;
  let childAnswers = 0;
  let completed = 0;
  let childCompleted = 0;
  let summaryCount = 0;
  const summarySteps = [];
  let childRefused = false;
  let delegated = !child;
  let followUpSent = false;
  let activeSession;
  const endedSummaries = new Map();
  const summaryWaiters = [];
  const summaryKey = (who, turn) => `${who}:${turn}`;
  const noteSummaryEnded = (who, turn) => {
    const key = summaryKey(who, turn);
    const count = (endedSummaries.get(key) ?? 0) + 1;
    endedSummaries.set(key, count);
    for (let i = summaryWaiters.length - 1; i >= 0; i--) {
      if (summaryWaiters[i].key === key && count >= summaryWaiters[i].need) {
        const [hit] = summaryWaiters.splice(i, 1);
        clearTimeout(hit.timer);
        hit.resolve();
      }
    }
  };
  const waitForSummaries = (who, turn, need) => {
    const key = summaryKey(who, turn);
    if ((endedSummaries.get(key) ?? 0) >= need) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const entry = {
        key,
        need,
        resolve,
        timer: setTimeout(() => {
          const idx = summaryWaiters.indexOf(entry);
          if (idx !== -1) summaryWaiters.splice(idx, 1);
          reject(new Error(`timed out after 20s waiting for ${need} ended summaries for ${key} (got ${endedSummaries.get(key) ?? 0})`));
        }, 20_000),
      };
      summaryWaiters.push(entry);
    });
  };
  t.after(() => {
    for (const entry of summaryWaiters.splice(0)) clearTimeout(entry.timer);
  });
  // A summary has ended once pi's own record of it is committed, not once its request is answered: until then pi starts
  // no other one. One that was declined asked for nothing and is not counted.
  const summarising = new Set();
  const openJournal = store.journal.bind(store);
  store.journal = (claim) => new Proxy(openJournal(claim), {
    get(journal, name) {
      const value = Reflect.get(journal, name, journal);
      if (typeof value !== "function") return value;
      if (name !== "commit") return value.bind(journal);
      return async (...args) => {
        const result = await value.apply(journal, args);
        for (const { type, value: task } of [args[0]].flat(Infinity)) {
          if (type !== "task" || task.kind !== "pi.compaction") continue;
          if (task.state.checkpoint?.phase === "summarize") summarising.add(task.id);
          const main = task.conversationId === ROOT_CONVERSATION_ID;
          if (task.state.status === "terminal" && summarising.delete(task.id)) noteSummaryEnded(main ? "main" : "child", main ? mainTurn : 1);
        }
        return result;
      };
    },
  });
  const tool = {
    name: "read_big", description: "Reads a block of text.", replay: "safe",
    inputSchema: { type: "object", properties: { round: { type: "number" }, n: { type: "number" }, who: { type: "string" } } },
    call: async ({ round, who }) => {
      const actor = who === "child" ? "child" : "main";
      const turn = actor === "child" ? 1 : mainTurn;
      const list = actor === "child" ? childRounds : mainTurn === 2 ? followUpRounds : rounds;
      const spec = list[round];
      if (spec.waitSummaries) await waitForSummaries(actor, turn, spec.waitSummaries);
      const prefix = actor === "child" ? "CHILD_RESULT_MARKER " : "";
      const text = prefix + (spec.dense ? DENSE : actor === "child" ? "c" : "r").repeat(spec.size);
      if (actor === "child") childCompleted++;
      else completed++;
      if (spec.onResult) {
        spec.onResult({ summariesAsked: requests.filter((r) => r.kind === "summary" && r.of === actor && r.turn === turn).length });
      }
      if (followUpRounds && !followUpSent && mainTurn === 1 && completed === rounds.length && activeSession) {
        followUpSent = true;
        await activeSession.steer("Follow-up turn.", "follow-1", "followUp");
      }
      return { text };
    },
  };
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const text = textOf(body.system) + JSON.stringify(body.tools ?? []) + body.messages.map((message) => textOf(message.content)).join("");
    const dense = text.split(DENSE).length - 1;
    const tokens = dense + Math.ceil((text.length - dense) / charsPerToken);
    const summary = textOf(body.system).includes("context summarization assistant");
    const results = body.messages.flatMap((message) => partsOf(message.content)).filter((part) => part.type === "tool_result").length;
    const ofChild = summary
      ? Boolean(childRounds) && text.includes("CHILD_RESULT_MARKER")
      : textOf(body.system).includes("You are a subagent.");
    const outcome = summary ? summaryOutcome(++summaryCount, ofChild ? "child" : "main") : "ok";
    if (summary) summarySteps.push({ of: ofChild ? "child" : "main", turn: mainTurn, step: ofChild ? childCompleted : completed, outcome });
    const refused = (summary && outcome === "refuse") || tokens > WINDOW || (!childRounds && ofChild && results > 0) || (!childRounds && ofChild && childRefused);
    if (!childRounds && ofChild && refused) childRefused = true;
    const hasSummary = !summary && body.messages.some((message) => textOf(message.content).includes("<summary>"));
    requests.push({ of: ofChild ? "child" : "main", turn: mainTurn, kind: summary ? "summary" : "turn", tokens, refused, cut: summary && outcome === "cut", results, hasSummary });
    if (summary && outcome === "refuse") return Response.json({ type: "error", error: { type: "invalid_request_error", message: "Summary refused" } }, { status: 400 });
    if (refused) return Response.json({ type: "error", error: { type: "invalid_request_error", message: `prompt is too long: ${tokens} tokens > ${WINDOW} maximum` } }, { status: 400 });
    if (!summary && !ofChild && followUpSent && mainTurn === 1 && body.messages.some((message) => textOf(message.content).includes("Follow-up turn."))) {
      mainTurn = 2;
      answers = 0;
    }
    const starts = !summary && !ofChild && !delegated;
    if (starts) delegated = true;
    const activeRounds = mainTurn === 2 ? followUpRounds : rounds;
    const round = summary || ofChild || starts ? undefined : answers++;
    const childRound = !summary && ofChild && childRounds ? childAnswers++ : undefined;
    const next = summary
      ? (outcome === "cut" ? { say: "Partial earlier blocks", cut: true } : { say: "Earlier blocks were read." })
      : starts
        ? { call: "subagent", args: { prompt: "Read a block.", tools: [tool.name] } }
        : ofChild
          ? (childRounds
            ? (childRound < childRounds.length ? { calls: Array.from({ length: childRounds[childRound].calls }, (_, n) => ({ call: tool.name, args: { round: childRound, n, who: "child" } })) } : { say: "child done" })
            : { call: tool.name, args: { round: 0, n: 0 } })
          : round < activeRounds.length
            ? { calls: Array.from({ length: activeRounds[round].calls }, (_, n) => ({ call: tool.name, args: { round, n } })) }
            : { say: mainTurn === 2 ? "done 2" : "done" };
    const step = body.messages.filter((message) => message.role === "assistant").length;
    return scriptedOrigin(Array(step + 1).fill(next), [], { inputOf: () => tokens })(url, init);
  };
  const loop = createAdapterLoop(async (_claim, run) => {
    const base = piAdapter({ run, redact: run.redact, model: MODEL, like: { contextWindow: WINDOW }, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret" }, fetch, price: () => 0, tools: child ? [subagentTool({ granted: [tool.name], sessionNames: (name) => [name], tier: () => ({ why: "none here." }) })] : [] });
    const adapter = followUpRounds
      ? { ...base, open: async (spec, io) => (activeSession = await base.open(spec, io)) }
      : base;
    return {
      adapter,
      session: { key: "root", label: "root", system: ["Follow the script."], tools: [tool], context: "fresh", contextWindow: WINDOW },
      input: "p".repeat(first * charsPerToken),
      hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
      gate: () => "allow",
      runCap: { capUsd: () => undefined, modelOf: () => undefined },
    };
  });
  const runner = startRunner({ store, createLoop: loop, name: "runner-a", ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 });
  t.after(() => runner.close());
  const end = await until(async () => {
    const now = await server.runs.get("run-1");
    return ["ended", "failed"].includes(now.state) && now.runner === null && now;
  }, "the run to end", 30_000);
  const booked = readBooked ? await readBookedTurns(store) : undefined;
  t.diagnostic(JSON.stringify(requests));
  return { end, requests, answers, summarySteps, booked };
}

/** After the refusal, if there is one, a later summary is followed by turns that carry more than the last result. */
function keepsNewest(requests, refusal = true) {
  const later = refusal ? requests.slice(requests.findIndex(({ refused }) => refused) + 3) : requests;
  assert.ok(later.some(({ kind }) => kind === "summary"), "it summarises again");
  assert.ok(later.every(({ refused }) => !refused));
  const next = later.slice(later.findIndex(({ kind }) => kind === "summary") + 1).filter(({ kind }) => kind === "turn");
  assert.ok(next.every(({ results }) => results > 1), `more than the last result is kept: ${next.map(({ results }) => results)}`);
}

const DENSE_ROUND = { calls: 5, size: 60_000, dense: true };

test("a request refused as too long after one long message is summarised up to the last answer, once, and the run goes on", { timeout: 60_000 }, async (t) => {
  const { end, requests } = await runPi(t, { first: 62_000, rounds: [DENSE_ROUND] });
  assert.equal(end.state, "ended", end.summary);
  assert.deepEqual(requests.map(({ kind, refused }) => (refused ? "refused" : kind)), ["turn", "refused", "summary", "turn"]);
  assert.equal(requests.at(-1).results, 5, "the last answer keeps its results");
});

test("the summaries after that one keep pi's newest messages, as ever", { timeout: 60_000 }, async (t) => {
  const { end, requests } = await runPi(t, { first: 62_000, rounds: [DENSE_ROUND, ...Array(6).fill({ calls: 1, size: 30_000 })] });
  assert.equal(end.state, "ended", end.summary);
  keepsNewest(requests);
});

test("a subagent that ends on a refusal leaves the main conversation's summaries as they are", { timeout: 60_000 }, async (t) => {
  const { end, requests } = await runPi(t, { first: 40_000, child: true, rounds: Array(8).fill({ calls: 1, size: 30_000 }) });
  assert.equal(end.state, "ended", end.summary);
  const last = requests.findLastIndex(({ of }) => of === "child");
  assert.deepEqual(requests.slice(1, last + 1).map(({ kind, refused }) => (refused ? "refused" : kind)), ["turn", "refused", "summary", "refused"]);
  keepsNewest(requests.slice(last + 1), false);
});

const backgroundRounds = (calls) => Array.from({ length: calls }, (_, step) => ({
  calls: 1,
  size: step < 3 ? 30_000 : 100,
  ...(step === 3 ? { waitSummaries: 1 } : step === 4 ? { waitSummaries: 2 } : {}),
}));

test("refused background summaries stop after two in one turn for 5 and 10 tool calls", { timeout: 90_000 }, async (t) => {
  for (const calls of [5, 10]) {
    await t.test(`${calls} tool calls`, async (st) => {
      const { end, requests, summarySteps, booked } = await runPi(st, {
        first: 54_000,
        charsPerToken: 4,
        rounds: backgroundRounds(calls),
        summaryOutcome: () => "refuse",
        readBooked: true,
      });
      const summaries = requests.filter(({ kind }) => kind === "summary");
      st.diagnostic(`refused ${calls} calls: summaries=${summaries.length} steps=${summarySteps.map((s) => s.step).join(",")} booked_turns=${booked.turns.length} booked_input=${booked.input} booked_output=${booked.output}`);
      assert.equal(end.state, "ended", end.summary);
      assert.deepEqual(requests.filter(({ kind }) => kind === "turn").map(({ results }) => results), Array.from({ length: calls + 1 }, (_, i) => i));
      assert.equal(summaries.length, 2, `expected 2 summary requests for ${calls} calls, got ${summaries.length}`);
      assert.ok(summaries.every(({ refused }) => refused));
      assert.equal(booked.turns.length, requests.length, "every request including failed summaries is booked once");
      assert.equal(new Set(booked.turns.map((turn) => turn.turn)).size, booked.turns.length, "each turn number is booked once");
    });
  }
});

test("background summaries cut at the output limit stop after two in one turn, each booked once", { timeout: 90_000 }, async (t) => {
  for (const calls of [5, 10]) {
    await t.test(`${calls} tool calls`, async (st) => {
      const { end, requests, summarySteps, booked } = await runPi(st, {
        first: 54_000,
        charsPerToken: 4,
        rounds: backgroundRounds(calls),
        summaryOutcome: () => "cut",
        readBooked: true,
      });
      const summaries = requests.filter(({ kind }) => kind === "summary");
      st.diagnostic(`cut ${calls} calls: summaries=${summaries.length} steps=${summarySteps.map((s) => s.step).join(",")} booked_turns=${booked.turns.length} booked_input=${booked.input} booked_output=${booked.output}`);
      assert.equal(end.state, "ended", end.summary);
      assert.deepEqual(requests.filter(({ kind }) => kind === "turn").map(({ results }) => results), Array.from({ length: calls + 1 }, (_, i) => i));
      assert.equal(summaries.length, 2, `expected 2 summary requests for ${calls} calls, got ${summaries.length}`);
      assert.ok(summaries.every(({ cut }) => cut));
      assert.equal(booked.turns.length, requests.length, "every request including cut summaries is booked once");
      assert.equal(new Set(booked.turns.map((turn) => turn.turn)).size, booked.turns.length, "each turn number is booked once");
      assert.equal(booked.input, requests.reduce((sum, request) => sum + request.tokens, 0), "booked input matches every sent request once");
      assert.equal(booked.output, requests.length * 10, "booked output matches every sent request once");
    });
  }
});

test("first background summary refused, second written: it is used and a later summary in the same turn is asked for", { timeout: 60_000 }, async (t) => {
  const { end, requests } = await runPi(t, {
    first: 54_000,
    charsPerToken: 4,
    rounds: Array.from({ length: 12 }, () => ({ calls: 1, size: 30_000 })),
    summaryOutcome: (n) => (n === 1 ? "refuse" : "ok"),
  });
  assert.equal(end.state, "ended", end.summary);
  const summaries = requests.filter(({ kind }) => kind === "summary");
  assert.ok(summaries.length >= 3, `expected at least 3 summaries (1 refused, 2 written), got ${summaries.length}`);
  assert.equal(summaries[0].refused, true);
  assert.equal(summaries[1].refused, false);
  assert.equal(summaries[2].refused, false);
  const secondIndex = requests.findIndex((request) => request === summaries[1]);
  assert.ok(requests.slice(secondIndex + 1).some((request) => request.kind === "turn" && request.hasSummary), "written summary is used by later turns");
});

test("after two refused background summaries, crossing the blocking threshold still asks for the blocking summary and goes on", { timeout: 60_000 }, async (t) => {
  // 54,000 + 3 * 7,500 = 76,500 tokens (above background threshold, below 83,616 blocking threshold).
  // Rounds 4 and 5 wait for the two refused background summaries; two more small rounds run with further
  // background summaries declined; then the 40,000-character result crosses the blocking threshold.
  let summariesAtLargeResult;
  const rounds = [
    { calls: 1, size: 30_000 },
    { calls: 1, size: 30_000 },
    { calls: 1, size: 30_000 },
    { calls: 1, size: 100, waitSummaries: 1 },
    { calls: 1, size: 100, waitSummaries: 2 },
    { calls: 1, size: 100 },
    { calls: 1, size: 100 },
    { calls: 1, size: 40_000, onResult: ({ summariesAsked }) => { summariesAtLargeResult = summariesAsked; } },
    { calls: 1, size: 100 },
  ];
  const { end, requests, summarySteps } = await runPi(t, {
    first: 54_000,
    charsPerToken: 4,
    rounds,
    summaryOutcome: (n) => (n <= 2 ? "refuse" : "ok"),
  });
  assert.equal(end.state, "ended", end.summary);
  assert.equal(summariesAtLargeResult, 2, `expected 2 summaries asked when the large result goes out, got ${summariesAtLargeResult}`);
  const summaries = requests.filter(({ kind }) => kind === "summary");
  assert.equal(summaries.length, 3, `expected 2 refused background summaries and 1 blocking summary, got ${JSON.stringify(summarySteps)}`);
  assert.deepEqual(summaries.map((summary) => summary.refused), [true, true, false]);
  assert.ok(summarySteps[2].step >= 8, `expected the third summary after the large result, got step ${summarySteps[2].step}`);
  const blockingIndex = requests.findIndex((request) => request === summaries[2]);
  assert.ok(requests.slice(blockingIndex + 1).some((request) => request.kind === "turn" && request.hasSummary), "turn goes on with the blocking summary");
});

test("two refused background summaries in one turn leave the next message its own two", { timeout: 90_000 }, async (t) => {
  const { end, requests } = await runPi(t, {
    first: 54_000,
    charsPerToken: 4,
    rounds: backgroundRounds(5),
    followUpRounds: Array.from({ length: 5 }, (_, step) => ({
      calls: 1,
      size: 100,
      ...(step === 0 ? { waitSummaries: 1 } : step === 1 ? { waitSummaries: 2 } : {}),
    })),
    summaryOutcome: () => "refuse",
  });
  assert.equal(end.state, "ended", end.summary);
  const turn1Summaries = requests.filter((request) => request.kind === "summary" && request.turn === 1);
  const turn2Summaries = requests.filter((request) => request.kind === "summary" && request.turn === 2);
  assert.equal(turn1Summaries.length, 2, `turn 1 summaries: ${turn1Summaries.length}`);
  assert.equal(turn2Summaries.length, 2, `turn 2 summaries: ${turn2Summaries.length}`);
});

test("a subagent's two failed background summaries decline nothing in the main conversation", { timeout: 90_000 }, async (t) => {
  const childRounds = [
    ...Array.from({ length: 7 }, () => ({ calls: 1, size: 30_000 })),
    { calls: 1, size: 30_000, waitSummaries: 1 },
    { calls: 1, size: 100, waitSummaries: 2 },
    { calls: 1, size: 100 },
  ];
  const { end, requests } = await runPi(t, {
    first: 54_000,
    charsPerToken: 4,
    child: true,
    childRounds,
    rounds: backgroundRounds(5),
    summaryOutcome: () => "refuse",
  });
  assert.equal(end.state, "ended", end.summary);
  const childSummaries = requests.filter((request) => request.kind === "summary" && request.of === "child");
  const mainSummaries = requests.filter((request) => request.kind === "summary" && request.of === "main");
  assert.equal(childSummaries.length, 2, `child summaries: ${childSummaries.length}`);
  assert.equal(mainSummaries.length, 2, `main summaries: ${mainSummaries.length}`);
});
