// The cap's wrap-up (wrap-up.ts wrappingUp): once a capped run's spend plus what its requests still out hold leaves
// too little to keep back one typical step and one final answer at its least (reserveFor), the run's tool gate refuses
// every call the model makes, in one fixed text, in every
// conversation of the run (a delegate's spawn of a child conversation, as a `subagent` spawn, included). Children in
// flight are not cut: their own next calls are refused and they answer, and the parent's final answer still lands under
// the cap. The figure is read from the run's booking records, so a claim moved to another runner holds the same line. A
// run with no cap is unchanged.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { configure, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { closeOpenSessions, hostTools, MODEL, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { runsOfLoops, sleep, STEADY_LEASE, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { openSqliteStore } = await import("../dist/store/index.js");
const { suiteTools, MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
const { reserveFor, stepAndAnswerFor, WRAP_UP_TEXT, wrappingUp, wrapUpText } = await import("../dist/wrap-up.js");
const kernelCap = await import("@parcha/agentrun-kernel/kernel/cap");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
/** The wrap-up's refusals run-1's journal keeps (CAP_REFUSED): each refused call and the cap it was refused under. */
const refusalsKept = async (store) => (await journalRecords(store.readJournal("run-1"), BACKGROUND_CONTEXT)).entries.filter((entry) => entry.kind === "agentrun.cap_refused").map((entry) => entry.data);
/** The wrap-up notes run-1's journal keeps (agentrun.cap_wrapup): each told to the model on a request. */
const notesKept = async (store) => (await journalRecords(store.readJournal("run-1"), BACKGROUND_CONTEXT)).entries.filter((entry) => entry.kind === "agentrun.cap_wrapup").map((entry) => entry.data);
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
after(closeOpenSessions);

// The model as the cap prices it: output only, so a request's hold is its output limit at that price and its bound is 0.
// Each request asks for OUTPUT tokens and is held at HOLD; the provider bills each answer at BILLED (the adapter's price).
const OUTPUT = 4_096;
const priced = (holdUsd) => Object.freeze({ id: MODEL, api: "anthropic-messages", price: { input: 0, output: (holdUsd / OUTPUT) * 1e6 }, outputCeiling: OUTPUT });
/** The cap's least answer for a request held at `hold` (output only: ANSWER_TOKENS_LEAST of its OUTPUT), and the reserve
 *  a run with typical answers at `typical` keeps back (wrap-up.ts reserveFor), as the cases derive their lines. */
const LEAST_TOKENS = 1_024;
const reserveAt = (hold, typical) => reserveFor({ leastUsd: (hold * LEAST_TOKENS) / OUTPUT, step0Usd: hold, worstUsd: hold }, () => typical);
/** An origin billed as a provider bills: each answer at `billed`, never more than the output its request was limited to
 *  (its body's max_tokens, which the cap writes), in output tokens at the model's price, so the cap's books are real. */
const billedAt = (fetch, billed, hold, bills = []) => async (url, init) => {
  const limit = Number(JSON.parse(String(init.body)).max_tokens ?? OUTPUT);
  const tokens = Math.min(Math.round((billed / hold) * OUTPUT), limit);
  bills.push((tokens * hold) / OUTPUT);
  const sent = await fetch(url, init);
  const text = (await sent.text()).replace(/"usage":\{"output_tokens":\d+\}/g, `"usage":{"output_tokens":${tokens}}`);
  return new Response(text, { status: sent.status, headers: sent.headers });
};

/** Every tool result the provider got, in order, by the request that first carried it: its text and whether it is an error. */
function resultsIn(requests) {
  const seen = new Map();
  for (const body of requests) {
    for (const part of (body.messages ?? []).flatMap((message) => (Array.isArray(message.content) ? message.content : []))) {
      if (part.type !== "tool_result" || seen.has(part.tool_use_id)) continue;
      const blocks = typeof part.content === "string" ? [{ type: "text", text: part.content }] : part.content ?? [];
      seen.set(part.tool_use_id, { text: blocks.filter((block) => block.type === "text").map((block) => block.text).join(""), isError: part.is_error === true });
    }
  }
  return [...seen.values()];
}
const texts = (requests) => resultsIn(requests).map((result) => result.text);

// A native tool that opens a conversation of its own, as a `subagent` does (owned by its call's task, on the session's
// model, with the session's tools named in `given`: its read tool, and for a chain this tool too), sends it "child task
// <n>" and answers with its last words. Its calls run at once.
const CHILD = "child task";
const delegateGiving = (given) => defineExtension({
  name: "test-delegate",
  tools: [
    defineTool({
      name: "delegate",
      description: "Hands a task to a conversation of its own.",
      parameters: { type: "object", properties: { n: { type: "number" } } },
      replay: "safe",
      executionMode: "parallel",
      execute: async (args, api, context) => {
        const parent = await api.agent(context);
        const child = await api.commit(async (tx) => {
          const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
          if (existing !== undefined) return existing.id;
          const created = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
          await configure(tx, created.id, { model: parent.model, tools: parent.tools.filter((tool) => given.includes(tool.name)), modelTools: null, instructions: "Follow the script." });
          return created.id;
        }, context);
        const handle = await api.conversation(child, context);
        const settled = await (await handle.submit({ type: "input", content: `${CHILD} ${args.n}`, requestId: `delegate:${String(api.taskId)}` }, context)).wait(context);
        const answer = settled.answer === undefined ? undefined : await api.commit((tx) => tx.entry(settled.answer), context);
        const said = answer?.model?.findLast((message) => message.role === "assistant")?.content?.map((part) => part.text ?? "").join("") ?? "";
        return { output: [{ type: "text", text: said }] };
      },
    }),
  ],
});
const delegate = delegateGiving(["read"]);
/** Which child a request is (its first message names it), or 0 for the root's. */
const childOf = (body) => Number(/child task (\d+)/.exec(JSON.stringify(body.messages?.[0] ?? {}))?.[1] ?? 0);
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
};

/** A store with run-1 queued, a runner on the adapter loop under `capUsd` (undefined: no cap), the model held at `hold`
 *  and billed at `billed` a request, its root and children answered by `fetch`. `judged`: each request the cap judged.
 *  `parks`: a refusal parks the run for a raise in the cap's words (the kernel cap's parkOf, as the server's runs are
 *  launched), else it fails the run. */
async function wrapRun(t, { capUsd, hold, billed, fetch, tools, onLedger, model, price, hooks, extensions = [delegate], parks = false, rateOf }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-cap-wrap-up-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  const runs = runsOfLoops();
  t.after(async () => {
    await runner?.close();
    try {
      await runs.ended();
    } finally {
      await store.close().catch(() => {});
      await server.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
  await server.agents.create({ id: "agent-1", name: "Wrap" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const judged = [];
  const loop = createAdapterLoop((_claim, run) => (onLedger?.(run.ledger), {
    adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: MODEL, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret" }, fetch, price: price ?? (() => billed), extensions }),
    session: { key: "root", label: "root", system: ["Follow the script."], tools: hostTools(tools), context: "fresh" },
    input: "Follow the script.",
    ...(parks ? { cap: { capUsd, park: (refusal, capNow) => kernelCap.parkOf(refusal, capNow), checkRaise: kernelCap.checkRaise, followUpOf: kernelCap.followUpOf } } : {}),
    runCap: { capUsd: () => (typeof capUsd === "function" ? capUsd() : capUsd), modelOf: () => model ?? priced(hold), judged: (request, answer) => void judged.push(answer), ...(rateOf ? { rateOf } : {}) },
    hooks: hooks ?? quiet,
    gate: () => "allow",
  }), { restartLimit: MAX_RESTARTS });
  runner = startRunner({ store, createLoop: runs.of(loop), name: "runner-a", ...TIMING });
  const row = await until(async () => {
    const now = await server.runs.get("run-1");
    return now.state !== "running" && now.state !== "queued" && now.runner === null && now;
  }, "the run settled", 30_000);
  return { row, judged, server };
}

// The root hands three children their tasks at once, then would hand a fourth, then answers. Child 1 would read six
// times; children 2 and 3 answer at once, but their first requests stay out (held) until child 1's first call is
// answered, so child 1 works while their reservations sit on the cap: what a parent's fan-out does to a small cap.
const ROOT = [{ calls: [{ call: "delegate", args: { n: 1 } }, { call: "delegate", args: { n: 2 } }, { call: "delegate", args: { n: 3 } }] }, { call: "delegate", args: { n: 4 } }, { say: "root answer from what the children found" }];
const CHILD_1 = [...Array.from({ length: 6 }, () => ({ call: "read" })), { say: "child 1 done" }];
const CHILD_N = (n) => [{ say: `child ${n} done` }];

/** Whether a request's newest tool result is the wrap-up's refusal: a model that reads it answers. */
const toldToWrapUp = (body) => resultsIn([body]).at(-1)?.text === WRAP_UP_TEXT;

/** The fan-out's origin: the root's and each child's scripts, children 2 and 3 held out until child 1's first call is
 *  answered. Child 1 answers as soon as it reads the wrap-up's refusal, as a model told to does. */
function fanOut() {
  const requests = { 0: [], 1: [], 2: [], 3: [], 4: [] };
  const origins = { 0: scriptedOrigin(ROOT, requests[0]), 1: scriptedOrigin(CHILD_1, requests[1]), 2: scriptedOrigin(CHILD_N(2), requests[2]), 3: scriptedOrigin(CHILD_N(3), requests[3]), 4: scriptedOrigin(CHILD_N(4), requests[4]) };
  const child1Wraps = scriptedOrigin(Array.from({ length: CHILD_1.length }, () => ({ say: "child 1 done" })), requests[1]);
  const out = { 2: deferred(), 3: deferred() };
  const release = deferred();
  const fetch = async (url, init) => {
    const body = JSON.parse(String(init.body));
    const which = childOf(body);
    const step = (body.messages ?? []).filter((message) => message.role === "assistant").length;
    if ((which === 2 || which === 3) && step === 0) {
      out[which].resolve();
      await release.promise;
    }
    // Child 1 starts once both reservations are out, and lets them go once it answers (its first request with no tool call).
    if (which === 1 && step === 0) await Promise.all([out[2].promise, out[3].promise]);
    if (which !== 1) return origins[which](url, init);
    // Child 1's next request, once its first call has been answered or refused: the reservations go.
    if (step > 0) release.resolve();
    return (toldToWrapUp(body) ? child1Wraps : origins[1])(url, init);
  };
  return { requests, fetch };
}

test("the tool gate's words ask for a short answer and rule out the budget alone as a reason to decline: a refusal for any other reason stands", () => {
  // The fixed text keeps its first sentence ("Budget nearly spent", which every harness's refused call carries) and ends
  // with the kernel's BUDGET_NOT_A_REASON, as the budget note does.
  assert.equal(
    WRAP_UP_TEXT,
    "Budget nearly spent: stop calling tools and answer now from what you have. This call was not done. Don't decline the task because of the budget: give the most useful short answer you can, and if the full task needs more, say what raising the run's budget would add.",
  );
  assert.doesNotMatch(WRAP_UP_TEXT, /Don't decline the task\./, "never a bare don't-decline, which could override a refusal that is right");
  // A cap below one step and an answer still names itself after them, for whoever reads the run.
  const below = wrapUpText(0.25, "gpt-6.1-sol", 0.32);
  assert.ok(below.startsWith(`${WRAP_UP_TEXT} This run's cap of $0.25 is below what gpt-6.1-sol needs`), below);
});

test("the rule: a capped run wraps up once its spend and holds leave too little to keep back a typical step and a final answer at its least; no cap, a figure unknown, or no reserve yet, never", () => {
  // A request priced at $0.04 for its step-0 answer and $0.01 at its least; its run's typical answer $0.03.
  const figures = { leastUsd: 0.01, step0Usd: 0.04, worstUsd: 0.06 };
  const reserve = reserveFor(figures, () => 0.03);
  assert.ok(Math.abs(reserve - 0.04) < 1e-12, `a typical step and the least answer: ${reserve}`);
  assert.equal(reserveFor(figures, (step0) => step0), 0.05, "before any answer is priced, the step-0 cost is the typical step");
  assert.equal(reserveFor(undefined, () => 0.03), undefined, "a request the cap cannot price keeps nothing back");
  assert.equal(wrappingUp(0.3, 0.26, reserve), false, "$0.26 + $0.04 fits $0.30: past 75%, still working");
  assert.equal(wrappingUp(0.3, 0.27, reserve), true, "$0.27 + $0.04 does not");
  assert.equal(wrappingUp(undefined, 1e6, reserve), false, "no cap");
  assert.equal(wrappingUp(1, null, reserve), false, "a spend no one knows: the cap refuses the next request for that");
  assert.equal(wrappingUp(1, 0.99, undefined), false, "no reserve yet: the cap stays the last line");
});

test("a cap below what the model needs for one more step and an answer is named in the wrap-up's words, by the same rule: Codex on GPT-6.1 Sol at medium under $0.25", async () => {
  const { requestFigures } = await import("@parcha/agentrun-kernel/kernel/cap");
  // Sol's list price ($2 in, $2.50 a cache write, $10 out, a million tokens), its first request some 12,200 tokens (the
  // Codex CLI's prompt and tools, as a follow-up drafter's run wrote its cache), medium effort: 1,024 answer tokens and
  // 8,192 of reasoning at least. Its whole input at the cache-write rate (the cap's worst for input): its least is $0.1227,
  // its step-0 step (a 4,096-token answer) $0.0715, so a step in flight and what the run keeps back to answer come to
  // $0.3168.
  const SOL = { id: "gpt-6.1-sol", api: "openai-responses", price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, outputCeiling: 128_000, reasoning: true };
  const figures = requestFigures({ kind: "model", id: "p", model: SOL, inputTokens: 12_200, outputAsked: 32_000, outputTokensLeast: 9_216 });
  const step0 = (step0Usd) => step0Usd;
  const need = stepAndAnswerFor(figures, step0);
  assert.ok(Math.abs(need - (figures.leastUsd + figures.step0Usd + figures.leastUsd)) < 1e-12, `its least, a step-0 step and a least answer: ${need}`);
  assert.ok(Math.abs(need - 0.31678) < 1e-9, `$${need}`);
  // Under $0.25 a run wraps up at its first call with nothing spent but that step in flight at its least.
  assert.equal(wrappingUp(0.25, figures.leastUsd, reserveFor(figures, step0)), true);
  assert.equal(wrapUpText(0.25, SOL.id, need), `${WRAP_UP_TEXT} This run's cap of $0.25 is below what gpt-6.1-sol needs for one more step and an answer, about $0.32.`);
  // The effort its request named, the one its least was read at, is named beside the model.
  assert.equal(wrapUpText(0.25, SOL.id, need, "medium"), `${WRAP_UP_TEXT} This run's cap of $0.25 is below what gpt-6.1-sol at medium effort needs for one more step and an answer, about $0.32.`);
  assert.equal(wrapUpText(1, SOL.id, need, "medium"), WRAP_UP_TEXT);
  // A cap that holds a step and an answer wraps up only once its spend says so, in WRAP_UP_TEXT alone; with no figure, the same.
  assert.equal(wrapUpText(1, SOL.id, need), WRAP_UP_TEXT);
  assert.equal(wrapUpText(need, SOL.id, need), WRAP_UP_TEXT, "a cap at the need is not below it");
  assert.equal(wrapUpText(0.25, SOL.id, undefined), WRAP_UP_TEXT);
  // A run with no rates, or a rate of 1, reads as above: the cap and the need are the provider's dollars.
  assert.equal(wrapUpText(0.25, SOL.id, need, "medium", undefined), wrapUpText(0.25, SOL.id, need, "medium"));
  assert.equal(wrapUpText(0.25, SOL.id, need, "medium", 1), wrapUpText(0.25, SOL.id, need, "medium"));
});

test("on a run with rates, a cap below the need names the cap as its host set it and the share of it left for the model: a $0.50 cap at a rate of 2 leaves Sol $0.25, below its about $0.32", async () => {
  const { requestFigures } = await import("@parcha/agentrun-kernel/kernel/cap");
  // The request above at a rate of 2 (limits.rates): every figure priced from it is the host's dollars, twice the
  // provider's, so the need is some $0.63 of the host's against a $0.50 cap. Named in the host's dollars alone, the
  // sentence would read a need the person never sees priced; named in the provider's alone, a cap they never set.
  const SOL = { id: "gpt-6.1-sol", api: "openai-responses", price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, outputCeiling: 128_000, reasoning: true };
  const figures = requestFigures({ kind: "model", id: "p", model: SOL, inputTokens: 12_200, outputAsked: 32_000, outputTokensLeast: 9_216, rate: 2 });
  const need = stepAndAnswerFor(figures, (step0Usd) => step0Usd);
  assert.ok(Math.abs(need - 2 * 0.31678) < 1e-9, `the need in the host's dollars: $${need}`);
  assert.equal(wrapUpText(0.5, SOL.id, need, "medium", 2), `${WRAP_UP_TEXT} This run's cap of $0.50 leaves $0.25 for gpt-6.1-sol at medium effort, below the about $0.32 it needs for one more step and an answer.`);
  assert.equal(wrapUpText(0.5, SOL.id, need, undefined, 2), `${WRAP_UP_TEXT} This run's cap of $0.50 leaves $0.25 for gpt-6.1-sol, below the about $0.32 it needs for one more step and an answer.`);
  // A cap that holds the need in the host's dollars is not below it, whatever the rate.
  assert.equal(wrapUpText(1, SOL.id, need, "medium", 2), WRAP_UP_TEXT);
  assert.equal(wrapUpText(need, SOL.id, need, "medium", 2), WRAP_UP_TEXT, "a cap at the need is not below it");
  assert.equal(wrapUpText(0.5, SOL.id, undefined, "medium", 2), WRAP_UP_TEXT);
});

test("children whose reservations push the run near its cap wrap up: every conversation that started answers, the root answers, no request is refused for the cap, and nothing is billed past it", async (t) => {
  // Cap $1, each request held at $0.30 and billed at $0.13 (never past the output the cap limited it to). What the run keeps
  // back is a typical step and the least answer (reserveAt). When child 1 first calls, the run has spent the root's first
  // request and its own, and children 2 and 3 are still out at their holds; when the root would spawn a fourth child,
  // every request so far is spent. Whether each is refused follows from the rule, not from picked figures.
  const CAP = 1;
  const HOLD = 0.3;
  const BILLED = 0.13;
  const reserve = reserveAt(HOLD, BILLED);
  const child1Refused = wrappingUp(CAP, 2 * BILLED + 2 * HOLD, reserve);
  const fourthRefused = wrappingUp(CAP, 6 * BILLED, reserve);
  const bills = [];
  const { requests, fetch } = fanOut();
  const { tools, ran } = suiteTools();
  const { row, judged } = await wrapRun(t, { capUsd: CAP, hold: HOLD, billed: BILLED, fetch: billedAt(fetch, BILLED, HOLD, bills), tools, price: (_model, usage) => (usage.output * HOLD) / OUTPUT });
  assert.deepEqual([row.state, row.summary], ["ended", null], `the run ended answered, never spend_cap_reached: ${JSON.stringify(row)}`);
  assert.equal(judged.filter((answer) => answer && "refuse" in answer).length, 0, "the cap refused no request");
  // Child 1, starting while children 2 and 3 hold their reservations: its read refused as the rule says, and it answered.
  assert.equal(child1Refused, true, "the rule refuses child 1's call: reservations, not spend, fill the cap");
  assert.equal(ran.read, 0, "no read ran");
  assert.deepEqual(resultsIn(requests[1]), [{ text: WRAP_UP_TEXT, isError: true }]);
  assert.equal(requests[1].length, 2, "child 1 answered on its next request");
  // Children 2 and 3, in flight all along, answered. A fourth child spawns, and answers, only if the rule leaves room.
  assert.equal(requests[2].length, 1);
  assert.equal(requests[3].length, 1);
  assert.equal(requests[4].length, fourthRefused ? 0 : 1, `the fourth spawn follows the rule (refused: ${fourthRefused})`);
  assert.deepEqual(texts(requests[0]), ["child 1 done", "child 2 done", "child 3 done", fourthRefused ? WRAP_UP_TEXT : "child 4 done"], "every child that started answered the root");
  assert.equal(requests[0].length, ROOT.length, "the root answered last");
  // Nothing billed past the cap: each request billed once, at no more than the output the cap let it have.
  const billed = bills.reduce((sum, usd) => sum + usd, 0);
  assert.ok(billed <= CAP + 1e-9, `billed $${billed.toFixed(4)} of a $${CAP} cap`);
});

// A chain: the root hands a child its task, the child hands a grandchild its own, and the grandchild reads until the
// wrap-up refuses it (it would read eight times); then each level answers the one above. While the grandchild reads,
// nothing else is out: the root and the child each wait on a tool call, with no request of their own in flight.
const CHAIN_READS = 8;
const CHAIN_ROOT = [{ call: "delegate", args: { n: 1 } }, { say: "root answer from the chain" }];
const CHAIN_CHILD = [{ call: "delegate", args: { n: 2 } }, { say: "child 1 done" }];
const CHAIN_GRANDCHILD = [...Array.from({ length: CHAIN_READS }, () => ({ call: "read" })), { say: "grandchild done" }];

test("a two-level chain near its cap: every level answers the one above, or the run parks for a raise in the cap's words; it never fails at the cap", async (t) => {
  // Cap $1, each request held at $0.30 and billed at $0.13 (never past the output the cap limited it to), as above; a
  // request is sent only when what is left buys its least answer. What happens at each step follows from the rule and the
  // cap's admission, not from picked figures: the grandchild's k-th call is judged on the root's, the child's and its own
  // k requests (nothing else out), and once it is refused it answers, then the child, then the root, each request sent
  // only if what is left buys its least.
  const CAP = 1;
  const HOLD = 0.3;
  const BILLED = 0.13;
  const reserve = reserveAt(HOLD, BILLED);
  const least = (HOLD * LEAST_TOKENS) / OUTPUT;
  let spent = 0;
  const book = () => (spent += Math.min(BILLED, CAP - spent));
  book();
  book();
  let reads = 0;
  while (reads < CHAIN_READS) {
    book();
    if (wrappingUp(CAP, spent, reserve)) break;
    reads += 1;
  }
  // The answers that still fit, the grandchild's first (after its last read, or as its last scripted step), then the
  // child's, then the root's; the first that does not is refused, and the run parks there.
  const answers = reads === CHAIN_READS ? ["child", "root"] : ["grandchild", "child", "root"];
  const fits = [];
  for (const who of answers) {
    if (CAP - spent < least - 1e-12) break;
    book();
    fits.push(who);
  }
  const everyAnswer = fits.length === answers.length;
  t.diagnostic(`cap $${CAP}, hold $${HOLD}, billed $${BILLED}, reserve $${reserve}, least $${least}: ${reads} reads, then answers ${fits.join(", ") || "none"}; spent $${spent.toFixed(4)}`);
  const requests = { 0: [], 1: [], 2: [] };
  const origins = { 0: scriptedOrigin(CHAIN_ROOT, requests[0]), 1: scriptedOrigin(CHAIN_CHILD, requests[1]), 2: scriptedOrigin(CHAIN_GRANDCHILD, requests[2]) };
  const grandchildWraps = scriptedOrigin(Array.from({ length: CHAIN_GRANDCHILD.length }, () => ({ say: "grandchild done" })), requests[2]);
  const fetch = async (url, init) => {
    const body = JSON.parse(String(init.body));
    const which = childOf(body);
    return (which === 2 && toldToWrapUp(body) ? grandchildWraps : origins[which])(url, init);
  };
  const bills = [];
  const { tools, ran } = suiteTools();
  const { row, judged } = await wrapRun(t, { capUsd: CAP, hold: HOLD, billed: BILLED, fetch: billedAt(fetch, BILLED, HOLD, bills), tools, price: (_model, usage) => (usage.output * HOLD) / OUTPUT, extensions: [delegateGiving(["read", "delegate"])], parks: true });
  t.diagnostic(`billed in order: ${bills.map((usd) => usd.toFixed(4)).join(" ")}; refused requests: ${judged.filter((answer) => answer && "refuse" in answer).length}; run ${row.state}: ${row.summary}`);
  assert.equal(ran.read, reads, "the grandchild's reads ran as the rule lets them");
  assert.notEqual(row.state, "failed", `never failed at the cap: ${JSON.stringify(row)}`);
  if (everyAnswer) {
    assert.deepEqual([row.state, row.summary], ["ended", null], `every level answered: ${JSON.stringify(row)}`);
    assert.deepEqual(texts(requests[1]), ["grandchild done"], "the grandchild answered the child");
    assert.deepEqual(texts(requests[0]), ["child 1 done"], "the child answered the root");
    assert.equal(requests[0].length, CHAIN_ROOT.length, "the root answered last");
  } else {
    assert.equal(row.state, "parked", `parked for a raise where an answer did not fit (${fits.join(", ") || "none"} answered): ${JSON.stringify(row)}`);
    assert.match(row.summary ?? "", /\$1(\.00)? cap|cap is \$1/, "its words name the cap");
    assert.match(row.summary ?? "", /Raise the cap to at least \$\d+\.\d\d to continue\./);
  }
  const billed = bills.reduce((sum, usd) => sum + usd, 0);
  assert.ok(billed <= CAP + 1e-9, `billed $${billed.toFixed(4)} of a $${CAP} cap`);
});

test("a hold-only reservation still open (a browser session's reserve) counts toward the line, as the cap holds it", async (t) => {
  // Cap $1, each request held and billed at $0.01. The first call reserves most of the cap as a hold-only paid step (what
  // a browser session's reserve is), left open; the next call is refused though the run has spent $0.02.
  let ledger;
  const ran = { read: 0 };
  // The reserve is sized from the rule: once the run has spent its two requests, it leaves a hair less than what the run
  // keeps back (reserveAt), so the next call is refused and the answer still fits.
  const kept = reserveAt(0.01, 0.01);
  const reserveUsd = 1 - 2 * 0.01 - kept + 0.001;
  assert.equal(wrappingUp(1, 2 * 0.01 + reserveUsd, kept), true, "the reserve leaves too little to keep back");
  const tools = {
    reserve: { name: "reserve", replaySafe: false, run: async () => (await ledger.paid.admit({ id: "reserve-1", name: "a browser session", holdUsd: reserveUsd, basis: "its reserve", hold: true }), "reserved") },
    read: { name: "read", replaySafe: true, run: async () => (ran.read++, "read") },
  };
  const requests = [];
  const fetch = scriptedOrigin([{ call: "reserve" }, { call: "read" }, { say: "answered with the reserve still open" }], requests);
  const { row, judged } = await wrapRun(t, { capUsd: 1, hold: 0.01, billed: 0.01, fetch, tools, onLedger: (given) => void (ledger = given) });
  assert.deepEqual([row.state, row.summary], ["ended", null], JSON.stringify(row));
  assert.deepEqual(texts(requests), ["reserved", WRAP_UP_TEXT]);
  assert.equal(ran.read, 0);
  assert.equal(judged.filter((answer) => answer && "refuse" in answer).length, 0, "the cap refused no request");
});

/** A decision model whose hold is its input alone: $1 a million input tokens, its output free. */
const DECIDER = { id: "decider", api: "openrouter", price: { input: 1, output: 0 }, outputCeiling: null };

/** A run under a $1 cap, each model request held and billed at $0.01, whose first call opens a step in another session of
 *  the run (`open`, given the run's ledger: a paid call's request or a decision, admitted and not yet answered), whose
 *  second call is a read judged with that step still out, and whose third settles the step at $0.001 (`close`). The step
 *  is held at `heldUsd`. A model told to wrap up answers at once. Its requests to the provider, the read's runs, and the
 *  run's end. */
async function besideOpenStep(t, { open, close, heldUsd }) {
  let ledger;
  const ran = { read: 0 };
  const tools = {
    open: { name: "open", replaySafe: false, run: async () => (await open(ledger, heldUsd), "opened") },
    read: { name: "read", replaySafe: true, run: async () => (ran.read++, "read") },
    close: { name: "close", replaySafe: false, run: async () => (await close(ledger), "closed") },
  };
  const requests = [];
  const scripted = scriptedOrigin([{ call: "open" }, { call: "read" }, { call: "close" }, { say: "answered after the step settled" }], requests);
  const told = scriptedOrigin(Array.from({ length: 6 }, () => ({ say: "answered from what it had" })), requests);
  const fetch = (url, init) => (toldToWrapUp(JSON.parse(String(init.body))) ? told : scripted)(url, init);
  const { row, judged, server } = await wrapRun(t, { capUsd: 1, hold: 0.01, billed: 0.01, fetch, tools, onLedger: (given) => void (ledger = given) });
  return { row, judged, server, requests, ran };
}

// What the run keeps back (R): a typical step ($0.01) and the least answer of a $0.01 request ($0.0025). The step out is
// held so that, after two requests ($0.02 spent), the step's whole hold leaves less than R: counted whole, the read is
// refused. Counted as a request in flight it is min(hold, R), plus one R for the conversation waiting on it: the run has
// taken $0.02 + 2R, so the read runs, and the next request still fits beside the step's whole hold, as admission holds it.
const R = reserveAt(0.01, 0.01);
const OUT = 1 - 0.02 - R + 0.001;

test("a paid call's request still out in the run's tool session counts toward the wrap-up at the lesser of its hold and one step and answer, as the run's own requests do: the read beside it runs", async (t) => {
  assert.equal(wrappingUp(1, 0.02 + OUT, R), true, "counted whole, the step out would wrap the run up");
  const { row, requests, ran, server, judged } = await besideOpenStep(t, {
    heldUsd: OUT,
    open: (ledger, holdUsd) => ledger.paid.admit({ id: "search-1", name: "a paid search", holdUsd, basis: "its price" }),
    close: (ledger) => ledger.paid.settle("search-1", 0.001),
  });
  assert.deepEqual([row.state, row.summary], ["ended", null], JSON.stringify(row));
  assert.deepEqual(texts(requests), ["opened", "read", "closed"], "the read beside the paid request ran");
  assert.equal(ran.read, 1);
  assert.deepEqual(await refusalsKept(server), [], "no call was refused for the cap");
  assert.deepEqual(await notesKept(server), [], "no wrap-up note was told: the note counts what is out as the gate does");
  assert.equal(judged.filter((answer) => answer && "refuse" in answer).length, 0, "the cap refused no request");
});

test("a decision's request still out in the run's decision session counts toward the wrap-up at the lesser of its hold and one step and answer: the read beside it runs", async (t) => {
  const { row, requests, ran, server, judged } = await besideOpenStep(t, {
    heldUsd: OUT,
    open: (ledger, holdUsd) => ledger.decisions.admit({ kind: "decision", id: "d1", model: DECIDER, inputTokens: Math.round(holdUsd * 1e6) }),
    close: (ledger) => ledger.decisions.settle("d1", { end: "charged", usd: 0.001 }),
  });
  assert.deepEqual([row.state, row.summary], ["ended", null], JSON.stringify(row));
  assert.deepEqual(texts(requests), ["opened", "read", "closed"], "the read beside the decision ran");
  assert.equal(ran.read, 1);
  assert.deepEqual(await refusalsKept(server), [], "no call was refused for the cap");
  assert.deepEqual(await notesKept(server), [], "no wrap-up note was told: the note counts what is out as the gate does");
  assert.equal(judged.filter((answer) => answer && "refuse" in answer).length, 0, "the cap refused no request");
});

test("a pending paid step (its call returned, settled by a later call) counts toward the wrap-up at its whole hold, as committed spend: the read beside it is refused", async (t) => {
  const { row, requests, ran, server } = await besideOpenStep(t, {
    heldUsd: OUT,
    open: (ledger, holdUsd) => ledger.paid.admit({ id: "job-1", name: "a queued job", holdUsd, basis: "its quoted price", pending: true }),
    close: (ledger) => ledger.paid.settle("job-1", 0.001),
  });
  assert.deepEqual([row.state, row.summary], ["ended", null], `it answered from what it had: ${JSON.stringify(row)}`);
  assert.equal(ran.read, 0, "the read beside the pending step was refused");
  assert.equal(texts(requests)[1], WRAP_UP_TEXT, `the read's result is the wrap-up's words: ${JSON.stringify(texts(requests))}`);
  assert.ok((await refusalsKept(server)).length >= 1, "the refusal is kept on the run");
  assert.ok((await notesKept(server)).length >= 1, "the note counts the pending step whole as the gate does: told no later than the refusal");
});

/** The server absorbs `providers` (AGENTRUN_ABSORBED_PROVIDERS, read in this process) for the rest of test `t`. */
function absorbing(t, providers) {
  const before = process.env.AGENTRUN_ABSORBED_PROVIDERS;
  process.env.AGENTRUN_ABSORBED_PROVIDERS = providers;
  t.after(() => (before === undefined ? delete process.env.AGENTRUN_ABSORBED_PROVIDERS : (process.env.AGENTRUN_ABSORBED_PROVIDERS = before)));
}

test("a pending paid step of a provider the server absorbs is left out of the wrap-up, by the note as by the gate: the read beside it runs and no note is told", async (t) => {
  // The same pending step as above, charged by fal, which the server absorbs: the cap holds it apart from the run's
  // spend, and so do the gate and the note, so neither winds the run down for its hold.
  absorbing(t, "fal");
  const { row, requests, ran, server, judged } = await besideOpenStep(t, {
    heldUsd: OUT,
    open: (ledger, holdUsd) => ledger.paid.admit({ id: "job-1", name: "a queued job", holdUsd, basis: "its quoted price", pending: true, chargedBy: "fal" }),
    close: (ledger) => ledger.paid.settle("job-1", 0.001),
  });
  assert.deepEqual([row.state, row.summary], ["ended", null], JSON.stringify(row));
  assert.deepEqual(texts(requests), ["opened", "read", "closed"], "the read beside the absorbed step ran");
  assert.equal(ran.read, 1);
  assert.deepEqual(await refusalsKept(server), [], "no call was refused for the cap");
  assert.deepEqual(await notesKept(server), [], "no wrap-up note was told: the note leaves the absorbed hold out as the gate does");
  assert.equal(judged.filter((answer) => answer && "refuse" in answer).length, 0, "the cap refused no request");
});

test("a charge of a provider the server absorbs is left out of the note's spend once, never twice: a pending step of the run's own past the line still has the note told", async (t) => {
  // The run first searches on parallel, which the server absorbs, at $0.50, then opens a pending step of its own held
  // past the line (the pending case above, a request later: held $0.01 less). The search is none of the cap's: the run's
  // own figures are those of the case above, so the read is refused and the note comes due as there. Taken off twice,
  // the note would read the run $0.50 under its spend and never come.
  absorbing(t, "parallel");
  let ledger;
  const ran = { read: 0 };
  const tools = {
    search: { name: "search", replaySafe: false, run: async () => (await ledger.paid.admit({ id: "search-1", name: "a paid search", holdUsd: 0.5, basis: "its price", chargedBy: "parallel" }), await ledger.paid.settle("search-1", 0.5), "searched") },
    open: { name: "open", replaySafe: false, run: async () => (await ledger.paid.admit({ id: "job-1", name: "a queued job", holdUsd: OUT - 0.01, basis: "its quoted price", pending: true }), "opened") },
    read: { name: "read", replaySafe: true, run: async () => (ran.read++, "read") },
    close: { name: "close", replaySafe: false, run: async () => (await ledger.paid.settle("job-1", 0.001), "closed") },
  };
  const requests = [];
  const scripted = scriptedOrigin([{ call: "search" }, { call: "open" }, { call: "read" }, { call: "close" }, { say: "answered after the step settled" }], requests);
  const told = scriptedOrigin(Array.from({ length: 6 }, () => ({ say: "answered from what it had" })), requests);
  const fetch = (url, init) => (toldToWrapUp(JSON.parse(String(init.body))) ? told : scripted)(url, init);
  const { row, server } = await wrapRun(t, { capUsd: 1, hold: 0.01, billed: 0.01, fetch, tools, onLedger: (given) => void (ledger = given) });
  assert.deepEqual([row.state, row.summary], ["ended", null], `it answered from what it had: ${JSON.stringify(row)}`);
  assert.equal(ran.read, 0, "the read beside the pending step was refused");
  assert.ok((await refusalsKept(server)).length >= 1, "the refusal is kept on the run");
  assert.ok((await notesKept(server)).length >= 1, `the note is told no later than the refusal: ${JSON.stringify(await notesKept(server))}`);
});

test("a single-agent run under a $0.30 cap spends past 75% and still works: its tools stop only when it can no longer afford a typical step and a final answer, and it answers under the cap", async (t) => {
  // Each request held at $0.04 (its step-0 answer; $0.01 at its least) and billed at $0.03: it keeps back $0.03 + $0.01.
  // Eight reads run ($0.24 spent, past 75% of the cap, $0.28 with what it keeps back); the ninth comes at $0.27 and is
  // refused; the tenth request answers with $0.03 left.
  const CAP = 0.3;
  const BILLED = 0.03;
  const requests = [];
  const { tools, ran } = suiteTools();
  const fetch = scriptedOrigin([...Array.from({ length: 12 }, () => ({ call: "read" })), { say: "answered under the cap" }], requests);
  const fetchTold = scriptedOrigin(Array.from({ length: 4 }, () => ({ say: "answered under the cap" })), requests);
  const { row, judged, server } = await wrapRun(t, { capUsd: CAP, hold: 0.04, billed: BILLED, tools, fetch: (url, init) => (toldToWrapUp(JSON.parse(String(init.body))) ? fetchTold : fetch)(url, init) });
  assert.deepEqual([row.state, row.summary], ["ended", null], `the run ended answered: ${JSON.stringify(row)}`);
  assert.equal(ran.read, 8, "eight reads ran: past 75% of the cap ($0.24 of $0.30), the run still worked");
  assert.deepEqual(resultsIn(requests).filter((result) => result.text === WRAP_UP_TEXT), [{ text: WRAP_UP_TEXT, isError: true }], "one call refused, the ninth");
  const kept = await refusalsKept(server);
  assert.deepEqual(kept.map((data) => data.capUsd), [CAP], `the refusal is kept on the run, under its cap: ${JSON.stringify(kept)}`);
  assert.equal(typeof kept[0].callId, "string");
  assert.equal(judged.filter((answer) => answer && "refuse" in answer).length, 0, "the cap refused no request: the answer fit");
  assert.ok(requests.length * BILLED <= CAP + 1e-9, `billed $${(requests.length * BILLED).toFixed(2)} of a $${CAP} cap`);
});

test("on a run with rates the tools gate counts as the cap does: a $0.60 cap at a rate of 2 stops the same ninth read as a $0.30 cap without rates, and the run answers under it", async (t) => {
  // The $0.30 case above in the host's dollars: each request held at $0.08 of the host's (its $0.04 at 2) and billed
  // $0.06 of them, so the run keeps back $0.06 + $0.02. Counted in the providers' dollars instead, the gate would read
  // half the spend and let reads run on until the cap refused a request.
  const CAP = 0.6;
  const BILLED = 0.03;
  const requests = [];
  const { tools, ran } = suiteTools();
  const fetch = scriptedOrigin([...Array.from({ length: 12 }, () => ({ call: "read" })), { say: "answered under the cap" }], requests);
  const fetchTold = scriptedOrigin(Array.from({ length: 4 }, () => ({ say: "answered under the cap" })), requests);
  const { row, judged, server } = await wrapRun(t, { capUsd: CAP, hold: 0.04, billed: BILLED, tools, rateOf: () => 2, fetch: (url, init) => (toldToWrapUp(JSON.parse(String(init.body))) ? fetchTold : fetch)(url, init) });
  assert.deepEqual([row.state, row.summary], ["ended", null], `the run ended answered: ${JSON.stringify(row)}`);
  assert.equal(ran.read, 8, "eight reads ran, as on the $0.30 cap without rates");
  assert.deepEqual(resultsIn(requests).filter((result) => result.text === WRAP_UP_TEXT), [{ text: WRAP_UP_TEXT, isError: true }], "one call refused, the ninth");
  assert.deepEqual((await refusalsKept(server)).map((data) => data.capUsd), [CAP], "the refusal is kept under its cap");
  assert.equal(judged.filter((answer) => answer && "refuse" in answer).length, 0, "the cap refused no request: the gate stopped the tools first");
  assert.ok(requests.length * BILLED * 2 <= CAP + 1e-9, `billed $${(requests.length * BILLED).toFixed(2)} of the providers', $${(requests.length * BILLED * 2).toFixed(2)} at 2, on a $${CAP} cap`);
});

test("a $1 run on Sonnet asking 64,000 output tokens a request still calls its tools: what it keeps back is a typical step and the least answer, never a whole worst-case request", async (t) => {
  // Sonnet's prices with a 64,000-token ceiling; pi asks 32,000 output tokens a request, so each is held at about $0.48, its
  // worst case. Keeping back a whole worst-case request (or that and a least answer) would refuse this run's calls from
  // about $0.52 spent. Each request is billed $0.06, so the run keeps back about $0.08: its ten reads ($0.60) all run.
  const sonnet = Object.freeze({ id: MODEL, api: "anthropic-messages", price: { input: 3, output: 15 }, outputCeiling: 64_000 });
  const requests = [];
  const { tools, ran } = suiteTools();
  const fetch = scriptedOrigin([...Array.from({ length: 10 }, () => ({ call: "read" })), { say: "answered after ten reads" }], requests);
  const { row, judged } = await wrapRun(t, { capUsd: 1, hold: 0, billed: 0.06, tools, fetch, model: sonnet });
  assert.deepEqual([row.state, row.summary], ["ended", null], JSON.stringify(row));
  assert.ok(judged[0] && judged[0].holdUsd > 0.4, `its requests are held at their large worst case: ${JSON.stringify(judged[0])}`);
  assert.equal(ran.read, 10, "every read ran");
  assert.equal(resultsIn(requests).filter((result) => result.text === WRAP_UP_TEXT).length, 0, "no call refused");
});

test("a call a running script makes is never refused by the wrap-up (the tool in flight is not cut short); the model's next call is", async (t) => {
  // Held at $0.004 a request ($0.001 at its least). The first answer (the script) is billed $0.002 under no cap yet; the
  // script's first call lowers the cap to $0.0045, so the run wraps up ($0.002 spent + $0.002 typical + $0.001 least) while
  // its second call is asked. That call runs; the model's own read next is refused in the wrap-up's words.
  const HOLD = 0.004;
  let capNow = 1_000;
  const { tools, ran } = suiteTools();
  let lowered = 0;
  const lower = { name: "lower", replaySafe: true, run: async () => ((capNow = 0.0045), (lowered += 1), "lowered") };
  const requests = [];
  const origin = scriptedOrigin([{ call: "codemode", args: { script: "await tools.lower({}); await tools.read({}); return 'both ran';" } }, { call: "read" }, { say: "answered" }], requests);
  const [first, rest] = [billedAt(origin, 0.002, HOLD), billedAt(origin, 0.001, HOLD)];
  const fetch = (url, init) => ((JSON.parse(String(init.body)).messages ?? []).some((message) => message.role === "assistant") ? rest : first)(url, init);
  const { server } = await wrapRun(t, { capUsd: () => capNow, hold: HOLD, fetch, tools: { ...tools, lower }, price: (_model, usage) => (usage.output * HOLD) / OUTPUT });
  // Only the model's own read is kept as refused: the script's call ran.
  assert.deepEqual((await refusalsKept(server)).map((data) => data.capUsd), [0.0045]);
  assert.equal(lowered, 1);
  assert.equal(ran.read, 1, "the script's read ran under the wrap-up; the model's own did not");
  const results = resultsIn(requests);
  assert.equal(results[0]?.isError, false, JSON.stringify(results));
  assert.match(results[0].text, /both ran/);
  assert.deepEqual(results[1], { text: WRAP_UP_TEXT, isError: true }, JSON.stringify(results));
});

test("a refused call's answer says the call was not done: a tool's call, and a spawn's, which opens no conversation", async (t) => {
  // As above, held at $0.004 a request. The model's first call lowers the cap to $0.0045 and runs; the read and the spawn
  // it asks for next are refused.
  const HOLD = 0.004;
  let capNow = 1_000;
  const { tools, ran } = suiteTools();
  const lower = { name: "lower", replaySafe: true, run: async () => ((capNow = 0.0045), "lowered") };
  const requests = [];
  const origin = scriptedOrigin([{ call: "lower" }, { calls: [{ call: "read" }, { call: "delegate", args: { n: 1 } }] }, { say: "answered" }], requests);
  const [first, rest] = [billedAt(origin, 0.002, HOLD), billedAt(origin, 0.001, HOLD)];
  const fetch = (url, init) => ((JSON.parse(String(init.body)).messages ?? []).some((message) => message.role === "assistant") ? rest : first)(url, init);
  await wrapRun(t, { capUsd: () => capNow, hold: HOLD, fetch, tools: { ...tools, lower }, price: (_model, usage) => (usage.output * HOLD) / OUTPUT });
  const refused = resultsIn(requests).filter((result) => result.isError);
  assert.equal(refused.length, 2, JSON.stringify(resultsIn(requests)));
  for (const { text } of refused) assert.match(text, /^Budget nearly spent: stop calling tools and answer now from what you have\. This call was not done\. Don't decline /);
  assert.equal(ran.read, 0, "the read did not run");
  assert.equal(requests.filter((body) => childOf(body) !== 0).length, 0, "no child was asked anything");
});

test("a refusal is kept under the cap it was judged under: a raise landing while the gate reads the run's spend is the next call's", async (t) => {
  // The case above, with a raise to $2 the moment the gate has read the cap for the model's own read (the second read the
  // gate is asked about; the script's is the first): that read is refused under $0.0045, and kept so, never under $2.
  const HOLD = 0.004;
  let capNow = 1_000;
  let reads = 0;
  let raiseAfterNextRead = false;
  const cap = () => {
    if (!raiseAfterNextRead) return capNow;
    raiseAfterNextRead = false;
    const judged = capNow;
    capNow = 2;
    return judged;
  };
  const hooks = { beforeIntent: async (call) => void (call.tool === "read" && (reads += 1) === 2 && (raiseAfterNextRead = true)), beforeResult: async () => {} };
  const { tools } = suiteTools();
  const lower = { name: "lower", replaySafe: true, run: async () => ((capNow = 0.0045), "lowered") };
  const requests = [];
  const origin = scriptedOrigin([{ call: "codemode", args: { script: "await tools.lower({}); await tools.read({}); return 'both ran';" } }, { call: "read" }, { say: "answered" }], requests);
  const [first, rest] = [billedAt(origin, 0.002, HOLD), billedAt(origin, 0.001, HOLD)];
  const fetch = (url, init) => ((JSON.parse(String(init.body)).messages ?? []).some((message) => message.role === "assistant") ? rest : first)(url, init);
  const { server } = await wrapRun(t, { capUsd: cap, hold: HOLD, fetch, tools: { ...tools, lower }, price: (_model, usage) => (usage.output * HOLD) / OUTPUT, hooks });
  assert.equal(reads, 2, "the gate was asked about both reads");
  assert.equal(capNow, 2, "the raise landed");
  assert.deepEqual(resultsIn(requests)[1], { text: WRAP_UP_TEXT, isError: true }, "the model's read was refused under $0.0045");
  assert.deepEqual((await refusalsKept(server)).map((data) => data.capUsd), [0.0045], "kept under the cap it was refused under");
});

test("a run with no cap is unchanged: every child runs its whole script and every spawn is made", async (t) => {
  const { requests, fetch } = fanOut();
  const { tools, ran } = suiteTools();
  const { row, server } = await wrapRun(t, { capUsd: undefined, hold: 0.3, billed: 0.13, fetch, tools });
  assert.deepEqual([row.state, row.summary], ["ended", null], JSON.stringify(row));
  assert.equal(ran.read, 6, "child 1 read six times");
  assert.deepEqual(await refusalsKept(server), [], "no refusal kept");
  assert.equal(resultsIn(Object.values(requests).flat()).filter((result) => result.text === WRAP_UP_TEXT).length, 0);
  assert.equal(requests[4].length, 1, "the fourth child was spawned");
  assert.deepEqual(texts(requests[0]), ["child 1 done", "child 2 done", "child 3 done", "child 4 done"]);
});

test("the wrap-up holds across a claim moved to another runner: it is read from the run's records, never kept in memory", async (t) => {
  // Cap $1, each request held and billed at $0.25: read and slow run ($0.25, $0.50 taken), the claim is lost while slow is
  // out, and on the next claim the third request's read is refused ($0.75 taken), and the answer is the fourth.
  const CAP = 1;
  const USD = 0.25;
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-cap-wrap-up-"));
  // The stores' clock: real time plus `clock.skewMs`, so the killed runner's claim runs out by moving the stores' now past
  // its until, never by waiting on a short real lease.
  const clock = { skewMs: 0 };
  const now = () => Date.now() + clock.skewMs;
  const server = await openSqliteStore({ dataDir: dir, role: "server", now });
  const runnerStores = [await openSqliteStore({ dataDir: dir, role: "runner", now }), await openSqliteStore({ dataDir: dir, role: "runner", now })];
  const runners = [];
  const { tools, ran, letSlowGo, slowStarted } = suiteTools();
  const runs = runsOfLoops();
  t.after(async () => {
    // A killed runner's run ends once the call it waits on is over.
    letSlowGo();
    for (const runner of runners) await runner.close().catch(() => {});
    try {
      await runs.ended();
    } finally {
      for (const each of runnerStores) await each.close().catch(() => {});
      await server.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
  await server.agents.create({ id: "agent-1", name: "Wrap" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const requests = [];
  const script = [{ call: "read" }, { call: "slow" }, { call: "read" }, { say: "answered under the cap" }];
  const judged = [];
  const loop = createAdapterLoop((_claim, run) => ({
    adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: MODEL, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret" }, fetch: scriptedOrigin(script, requests), price: () => USD }),
    session: { key: "root", label: "root", system: ["Follow the script."], tools: hostTools(tools), context: "fresh" },
    input: "Follow the script.",
    runCap: { capUsd: () => CAP, modelOf: () => priced(USD), judged: (_request, answer) => void judged.push(answer) },
    hooks: quiet,
    gate: () => "allow",
  }), { restartLimit: MAX_RESTARTS });
  // The first runner on a lease no stall outlasts, lost while slow is out by the test's kill alone; the second takes the run
  // once the stores' clock passes the first's claim. On a short real lease a stall lost the first runner its claim while a
  // request was out: it took the run again and booked that request cut at its hold, the run's records reached the wrap-up
  // before slow was asked, slow never started, and a wait on it with no bound hung to the suite's timeout.
  runners.push(startRunner({ store: runnerStores[0], createLoop: runs.of(loop), name: "runner-a", ...TIMING }));
  let slowOut = false;
  void slowStarted.then(() => (slowOut = true));
  await until(() => slowOut, "the first runner started slow", 20_000);
  runners[0].kill();
  clock.skewMs += STEADY_LEASE.leaseMs * 2;
  runners.push(startRunner({ store: runnerStores[1], createLoop: runs.of(loop), name: "runner-b", ...TIMING }));
  await until(async () => (await server.runs.get("run-1")).runner === "runner-b", "the second runner took the run", 10_000);
  letSlowGo();
  let row;
  for (const deadline = Date.now() + 30_000; ; await sleep(20)) {
    row = await server.runs.get("run-1");
    if (row.state !== "running" && row.state !== "queued" && row.runner === null) break;
    assert.ok(Date.now() < deadline, `the run settled: ${JSON.stringify(row)}`);
  }
  assert.deepEqual([row.state, row.summary], ["ended", null], `the run ended answered: ${JSON.stringify(row)}`);
  assert.equal(ran.read, 1, "the read on the new claim was refused");
  assert.deepEqual(resultsIn(requests).at(-1), { text: WRAP_UP_TEXT, isError: true });
  assert.equal(judged.filter((answer) => answer && "refuse" in answer).length, 0, "the cap refused no request");
  assert.ok(requests.length * USD <= CAP, `billed $${requests.length * USD} of a $${CAP} cap`);
  // The new claim's refusal is kept on the run: the wrap-up is read from the store, never from memory.
  assert.deepEqual((await refusalsKept(server)).map((data) => data.capUsd), [CAP]);
});
