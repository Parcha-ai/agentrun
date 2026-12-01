// A paid call of the agent's own (a web search, a priced MCP call) that the run's cap refuses for room pauses the run as
// main does (cap.ts paidCall, pauses by default: the run's next request is refused in the cap's words): on the runner's one
// ledger the step's refusal goes to the adapter loop's pause (RunLedger.pause, through the call's Ledger), which holds it
// until the call's result is stored and parks the run at its next request with the cap's figures; nothing is sent or
// booked. A person's
// take-over never pauses (adapter-ask-pause.test.mjs).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { cap, capRun, rootEntries } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";

const { paidRequest, paidStep, carriedLedger, LEFT_OPEN } = await import("../dist/paid-calls.js");
const { parallelSearchFee } = await import("@parcha/agentrun-web");
const { timelineOf } = await import("../dist/timeline/index.js");
const { mcpGateway } = await import("../dist/mcp-gateway.js");
const { keepText } = await import("../dist/runner/redact.js");
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
after(closeOpenSessions);

/** The run's own model, free: its requests always fit, so only the paid call meets the cap. */
const FREE = { id: "claude-sonnet-5-5", api: "anthropic-messages", price: { input: 0, output: 0 }, outputCeiling: 8_192 };

/** A run under a cap of `capUsd` whose one tool `pay` makes one paid call (`call()`), then answers: the run's row, its
 *  budget entries, what the tool was answered, and how many times the call's provider was reached. */
async function paidRun(t, capUsd, call) {
  const answered = [];
  const script = [{ call: "pay" }, { say: "done" }];
  const specOf = (sent) => async (claim, run) => {
    const pay = {
      name: "pay",
      replaySafe: false,
      run: async () => {
        const text = await call();
        answered.push(text);
        return text;
      },
    };
    return piAdapterSpec({ script, tools: { pay }, hooks: quiet }, { fetch: scriptedOrigin(script, sent) })(claim, run);
  };
  const runCap = { capUsd, park: (refusal) => cap.parkOf(refusal, capUsd), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf };
  const run = await capRun(t, { script, specOf, cap: runCap, runCap: { capUsd: () => capUsd, modelOf: () => FREE } });
  return { ...run, answered, budgets: await rootEntries(run.server, "agentrun.budget"), rows: timelineOf(await rootEntries(run.server), { settled: true }) };
}

function assertParked({ row, budgets, answered, rows }, capUsd, leastUsd, words) {
  // The run's next model request, refused in the paused call's words through the model proxy, is the cap's refusal (its
  // code carried as a field): no "Model request failed" row (the park says what happened).
  assert.deepEqual(rows.filter((r) => String(r.summary ?? "").startsWith("Model request failed")).map((r) => r.summary), [], JSON.stringify(rows.map((r) => [r.kind, r.summary])));
  assert.match(answered[0] ?? "", words, `the call was refused in the cap's words: ${JSON.stringify(answered)}`);
  assert.equal(row.state, "parked", `the run parked on the refused call: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
  assert.equal(budgets.length, 1, `one pause: ${JSON.stringify(budgets)}`);
  assert.equal(budgets[0].pending.cap_usd, capUsd, "at the run's cap");
  assert.ok(budgets[0].pending.least_cap_usd >= leastUsd, `the least cap that sends the call: ${JSON.stringify(budgets[0])}`);
  assert.equal(row.summary, budgets[0].words, "the row says the cap's words");
}

test("a paid web search the run's cap has no room for parks the run at its next request with the cap's figures, nothing sent", async (t) => {
  let reached = 0;
  const search = async () => {
    try {
      const response = await paidRequest(parallelSearchFee(10), async () => (reached++, new Response("{}", { status: 200 })));
      return `searched (${response.status})`;
    } catch (error) {
      return String(error?.message ?? error);
    }
  };
  const run = await paidRun(t, 0.0005, search);
  assertParked(run, 0.0005, 0.001, /could cost up to \$0\.001/);
  assert.equal(reached, 0, "the search was never sent");
});

test("a refused paid call parks the run only once its result is stored: while the harness holds the refusal, the run is not parked and has no pause", async (t) => {
  // The call's refusal held in the tool, its result not stored yet: what a person polling the run reads meanwhile.
  let answeredNow;
  const answeredYet = new Promise((resolve) => (answeredNow = resolve));
  let go;
  const going = new Promise((resolve) => (go = resolve));
  const search = async () => {
    try {
      await paidRequest(parallelSearchFee(10), async () => new Response("{}", { status: 200 }));
      return "searched";
    } catch (error) {
      answeredNow();
      await going;
      return String(error?.message ?? error);
    }
  };
  let during;
  const answered = [];
  const script = [{ call: "pay" }, { say: "done" }];
  const specOf = (sent) => async (claim, run) => piAdapterSpec({ script, tools: { pay: { name: "pay", replaySafe: false, run: async () => { const text = await search(); answered.push(text); return text; } } }, hooks: quiet }, { fetch: scriptedOrigin(script, sent) })(claim, run);
  const runCap = { capUsd: 0.0005, park: (refusal) => cap.parkOf(refusal, 0.0005), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf };
  const run = await capRun(t, {
    script, specOf, cap: runCap, runCap: { capUsd: () => 0.0005, modelOf: () => FREE },
    during: async (server) => {
      await answeredYet;
      during = { state: (await server.runs.get("run-1")).state, budgets: (await rootEntries(server, "agentrun.budget")).length };
      go();
    },
  });
  assert.deepEqual(during, { state: "running", budgets: 0 }, "refused, its result not stored yet: the run is still running, with no pause");
  assert.equal(run.row.state, "parked", "then parked, at the model's next request");
  assert.equal((await rootEntries(run.server, "agentrun.budget")).length, 1, "with one pause");
  assert.match(answered[0] ?? "", /could cost up to \$0\.001/);
});

test("a refused paid call's pending pause is kept on the run's root, and a claim that finds it with no pause after it restores it", async (t) => {
  const { pendingPauseOf } = await import("../dist/runner/adapter-loop.js");
  const { KINDS } = await import("../dist/runner/journal-kinds.js");
  const refusal = { refuse: "Not sent: …", forGood: false };
  assert.deepEqual(pendingPauseOf([{ kind: "pi.user" }, { kind: KINDS.pausePending, data: refusal }, { kind: "pi.tool-result" }]), refusal, "kept, its pause never landed: restored");
  assert.equal(pendingPauseOf([{ kind: KINDS.pausePending, data: refusal }, { kind: KINDS.budget, data: {} }, { kind: KINDS.raise, data: {} }]), undefined, "its pause landed: nothing to restore");
  assert.equal(pendingPauseOf([{ kind: KINDS.pausePending, data: refusal }, { kind: KINDS.end, data: {} }]), undefined, "the run ended after it");
  assert.equal(pendingPauseOf([{ kind: "pi.user" }]), undefined, "none kept");
  assert.equal(pendingPauseOf([{ kind: KINDS.pausePending, data: refusal }, { kind: KINDS.personAsked, data: { callId: "c2" } }]), undefined, "the turn ended on a question after it: the refusal is spent, the person's answer no retry of the call");
  assert.equal(pendingPauseOf([{ kind: KINDS.pausePending, data: refusal }, { kind: "pi.assistant" }, { kind: KINDS.pausePending, data: null }]), undefined, "dropped for good (it would since fit): a later claim never revives it");
  assert.deepEqual(pendingPauseOf([{ kind: KINDS.pausePending, data: null }, { kind: KINDS.pausePending, data: refusal }]), refusal, "a newer refusal after a drop is kept");
  // And the refusal is on the root as the call is refused: the run held as above, its root read meanwhile.
  let answeredNow;
  const answeredYet = new Promise((resolve) => (answeredNow = resolve));
  let go;
  const going = new Promise((resolve) => (go = resolve));
  const script = [{ call: "pay" }, { say: "done" }];
  const pay = { name: "pay", replaySafe: false, run: async () => {
    try {
      await paidRequest(parallelSearchFee(10), async () => new Response("{}", { status: 200 }));
      return "searched";
    } catch (error) {
      answeredNow();
      await going;
      return String(error?.message ?? error);
    }
  } };
  const specOf = (sent) => async (claim, run) => piAdapterSpec({ script, tools: { pay }, hooks: quiet }, { fetch: scriptedOrigin(script, sent) })(claim, run);
  let kept;
  await capRun(t, {
    script, specOf, cap: { capUsd: 0.0005, park: (r) => cap.parkOf(r, 0.0005), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf }, runCap: { capUsd: () => 0.0005, modelOf: () => FREE },
    during: async (server) => {
      await answeredYet;
      kept = pendingPauseOf(await rootEntries(server));
      go();
    },
  });
  assert.match(kept?.refuse ?? "", /could cost up to \$0\.001/, `the refusal kept on the root before the call's result: ${JSON.stringify(kept)}`);
});

test("a refused paid call's pause, landing at the next request, counts what a call beside it settled since: the budget card's spend is the run's then", async (t) => {
  // Two paid calls in one round: "dear" is refused for room at once ($0.001 past a $0.0005 cap, nothing spent yet); "cheap"
  // starts a moment later, fits ($0.0003) and settles. The pause lands at the model's next request, after both.
  const fee = (name, usd) => ({ name, tool: "web_search", by: "parallel", usd, basis: "a test's price" });
  const tried = async (name, usd) => {
    try {
      return `sent (${(await paidRequest(fee(name, usd), async () => new Response("{}", { status: 200 }))).status})`;
    } catch (error) {
      return String(error?.message ?? error);
    }
  };
  const answered = {};
  const script = [{ calls: [{ call: "dear" }, { call: "cheap" }] }, { say: "done" }];
  const tools = {
    dear: { name: "dear", replaySafe: false, run: async () => (answered.dear = await tried("dear", 0.001)) },
    cheap: { name: "cheap", replaySafe: false, run: async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return (answered.cheap = await tried("cheap", 0.0003));
    } },
  };
  const specOf = (sent) => async (claim, run) => piAdapterSpec({ script, tools, hooks: quiet }, { fetch: scriptedOrigin(script, sent) })(claim, run);
  const run = await capRun(t, { script, specOf, cap: { capUsd: 0.0005, park: (r) => cap.parkOf(r, 0.0005), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf }, runCap: { capUsd: () => 0.0005, modelOf: () => FREE } });
  assert.match(answered.dear ?? "", /could cost up to \$0\.001/, `dear refused: ${JSON.stringify(answered)}`);
  assert.equal(answered.cheap, "sent (200)", "cheap sent and settled");
  assert.equal(run.row.state, "parked");
  const budgets = await rootEntries(run.server, "agentrun.budget");
  assert.equal(budgets.length, 1, JSON.stringify(budgets));
  assert.equal(budgets[0].pending.spent_usd, 0.0003, `the card counts cheap's charge, settled after dear's refusal: ${JSON.stringify(budgets[0])}`);
  assert.match(budgets[0].words, /the next step, dear, could cost up to \$0\.001/, "in the refused call's words");
});

/** A run under `limits` (its cap their sum) whose model, free, makes the paid calls of `tools` in one round, then answers:
 *  its row and its budget entries. */
async function budgetedRun(t, limits, tools) {
  const capUsd = limits.allowances.reduce((sum, one) => sum + one.usd, limits.timeUsd + limits.otherUsd);
  const script = [{ calls: Object.keys(tools).map((name) => ({ call: name })) }, { say: "done" }];
  const specOf = (sent) => async (claim, run) => piAdapterSpec({ script, tools, hooks: quiet }, { fetch: scriptedOrigin(script, sent) })(claim, run);
  const run = await capRun(t, { script, specOf, cap: { capUsd, park: (r) => cap.parkOf(r, capUsd), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf }, runCap: { capUsd: () => capUsd, modelOf: () => FREE, budgets: { limits: () => limits } } });
  return { row: run.row, budgets: await rootEntries(run.server, "agentrun.budget") };
}
/** One paid call by a provider with no allowance (its charge draws on other): its words, sent or refused. */
const paidOn = async (name, usd, send = async () => new Response("{}", { status: 200 }), charged) => {
  try {
    return `sent (${(await paidRequest({ name, tool: "web_search", by: "parallel", usd, basis: "a test's price" }, send, charged)).status})`;
  } catch (error) {
    return String(error?.message ?? error);
  }
};

test("a paid call its other budget refused stays paused as it lands, though the time budget beside it has room: its pause names the budget and its raise", async (t) => {
  // $10 of time and $0 of other: the search draws on other alone, so the run's cap ($10) has room it can't use.
  const answered = {};
  const tools = { search: { name: "search", replaySafe: false, run: async () => (answered.search = await paidOn("search", 0.001)) } };
  const { row, budgets } = await budgetedRun(t, { timeUsd: 10, otherUsd: 0, allowances: [] }, tools);
  assert.match(answered.search ?? "", /could cost up to \$0\.001/, `refused on other: ${JSON.stringify(answered)}`);
  assert.equal(row.state, "parked", `the free model's next request never went on unraised: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
  assert.equal(budgets.length, 1, JSON.stringify(budgets));
  const { pending } = budgets[0];
  assert.deepEqual(pending.budgets?.map((line) => [line.budget, line.limit_usd]), [["other", 0]], `the budget that refused it: ${JSON.stringify(pending)}`);
  assert.equal(pending.raise?.budget, "other", JSON.stringify(pending));
  assert.ok(pending.raise.to_usd >= 0.001, `a raise of other that sends it: ${JSON.stringify(pending.raise)}`);
  assert.match(budgets[0].words, /other budget/, budgets[0].words);
});

/** Two paid calls in one round, both by a provider with no allowance (on other): "cheap", a step left open by its call (a
 *  job its submit left running), held at $0.0003 and never waited on, so "dear" ($0.0003), judged beside it, is refused
 *  at once if other has no room for both; then cheap's call settles it for `settleUsd`. Each call's words in `answered`. */
const openBeside = (answered, settleUsd) => {
  let cheapOpened;
  const opened = new Promise((resolve) => (cheapOpened = resolve));
  let dearAnswered;
  const answeredDear = new Promise((resolve) => (dearAnswered = resolve));
  return {
    cheap: { name: "cheap", replaySafe: false, run: async () => {
      const { call, paid } = carriedLedger();
      const stepped = await paidStep(paid, call, { name: "cheap", holdUsd: 0.0003, basis: "a test's price", by: "parallel", tool: "web_search", pending: true }, async () => "submitted", () => LEFT_OPEN);
      cheapOpened();
      await answeredDear;
      await paid.settle(stepped.open, settleUsd);
      return (answered.cheap = `${stepped.result}, settled`);
    } },
    dear: { name: "dear", replaySafe: false, run: async () => {
      await opened;
      try {
        return (answered.dear = await paidOn("dear", 0.0003));
      } finally {
        dearAnswered();
      }
    } },
  };
};

test("a paid call its other budget refused while a call beside it held some is let go as it lands, once that call settled for less and it fits other", async (t) => {
  // Other holds $0.0005: dear is refused beside cheap's $0.0003; cheap settles for $0.0001, and dear fits other at the
  // model's next request: no pause, and the run goes on.
  const answered = {};
  const { row, budgets } = await budgetedRun(t, { timeUsd: 10, otherUsd: 0.0005, allowances: [] }, openBeside(answered, 0.0001));
  assert.match(answered.dear ?? "", /could cost up to \$0\.0003/, `dear refused while cheap held: ${JSON.stringify(answered)}`);
  assert.equal(answered.cheap, "submitted, settled");
  assert.deepEqual([row.state, budgets.length], ["ended", 0], `dear fits other at landing: no pause: ${JSON.stringify({ row: [row.state, row.summary], budgets })}`);
});

test("a paid call its other budget refused, still past other as it lands, is said again with other's figures then: what the call beside it settled for, nothing held", async (t) => {
  // Other holds $0.0005: cheap settles for $0.00025, so dear ($0.0003) is still $0.00005 past it at the model's next
  // request. The pause names other as it is then, not as it was at the refusal ($0 spent, cheap's $0.0003 held).
  const answered = {};
  const { row, budgets } = await budgetedRun(t, { timeUsd: 10, otherUsd: 0.0005, allowances: [] }, openBeside(answered, 0.00025));
  assert.match(answered.dear ?? "", /could cost up to \$0\.0003/, `dear refused while cheap held: ${JSON.stringify(answered)}`);
  assert.equal(row.state, "parked");
  assert.equal(budgets.length, 1, JSON.stringify(budgets));
  const { pending } = budgets[0];
  assert.deepEqual(pending.budgets?.map((line) => [line.budget, line.spent_usd, line.held_usd]), [["other", 0.00025, 0]], `other as it is at landing: ${JSON.stringify(pending)}`);
  assert.equal(pending.raise?.budget, "other", JSON.stringify(pending));
  assert.match(budgets[0].words, /the next step, dear, could cost up to \$0\.0003/, budgets[0].words);
});

test("a priced MCP call the run's cap has no room for parks the run at its next request with the cap's figures, nothing sent", async (t) => {
  const work = await mkdtemp(join(tmpdir(), "adapter-paid-pause-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  // Never reached: the call is refused before it leaves, so no server listens at this address.
  const url = "http://127.0.0.1:9/mcp";
  const gateway = mcpGateway({
    redact: keepText,
    pin: { fake: { url, tools: [{ name: "paid", inputSchema: { type: "object" } }], prices: { paid: 0.5 } } },
    credentials: { fake: { url } },
    work: () => work,
    commit: () => async () => {},
  });
  const call = async () => (await gateway.call("fake", "paid", { query: "q" }, { signal: new AbortController().signal, callId: "c1" })).content?.[0]?.text ?? "";
  const run = await paidRun(t, 0.1, call);
  assertParked(run, 0.1, 0.5, /mcp:fake\/paid, could cost up to \$0\.50/);
});

test("a paid call refused for room while another call of its round is in flight cuts nothing: the other call runs to its end, unaborted (only a pause for a machine's time cuts the call under way: runner-time-pause-cuts-call)", async (t) => {
  // The paid call's refusal answered: its pause has landed (paidStep pauses before it answers), while `slow` is still out.
  let refusedNow;
  const refusedYet = new Promise((resolve) => (refusedNow = resolve));
  const answered = {};
  let slowCut;
  const script = [{ calls: [{ call: "slow" }, { call: "pay" }] }, { say: "done" }];
  const tools = {
    slow: { name: "slow", replaySafe: false, run: async (_args, signal) => {
      await refusedYet;
      slowCut = signal?.aborted ?? false;
      answered.slow = "slow ran to its end";
      return answered.slow;
    } },
    pay: { name: "pay", replaySafe: false, run: async () => {
      try {
        await paidRequest(parallelSearchFee(10), async () => new Response("{}", { status: 200 }));
        answered.pay = "searched";
      } catch (error) {
        answered.pay = String(error?.message ?? error);
      }
      refusedNow();
      return answered.pay;
    } },
  };
  const specOf = (sent) => async (claim, run) => piAdapterSpec({ script, tools, hooks: quiet }, { fetch: scriptedOrigin(script, sent) })(claim, run);
  const runCap = { capUsd: 0.0005, park: (refusal) => cap.parkOf(refusal, 0.0005), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf };
  const run = await capRun(t, { script, specOf, cap: runCap, runCap: { capUsd: () => 0.0005, modelOf: () => FREE } });
  assert.match(answered.pay ?? "", /could cost up to \$0\.001/, `the paid call was refused for room: ${JSON.stringify(answered)}`);
  assert.equal(slowCut, false, "the call in flight was not cut by the paid call's pause");
  assert.equal(answered.slow, "slow ran to its end");
  assert.equal(run.row.state, "parked", `the run parked on the refusal: ${JSON.stringify({ state: run.row.state, summary: run.row.summary })}`);
  assert.equal((await rootEntries(run.server, "agentrun.budget")).length, 1, "with one pause");
});
