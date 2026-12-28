// After a request the model refuses as too long, pi summarises up to its last answer and goes on; every other summary
// keeps pi's newest messages, also after a subagent whose requests were refused. The provider is a scripted fetch with a
// window. No credentials, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODEL, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { queue, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { subagentTool } = await import("../dist/runner/subagent.js");
const { startRunner } = await import("../dist/runner/runner.js");

const WINDOW = 100_000;
const CHARS_PER_TOKEN = 2.5;
const DENSE = "\u8a9e";

const partsOf = (content) => (typeof content === "string" ? [{ type: "text", text: content }] : (content ?? []));
const textOf = (content) => partsOf(content).map((part) => (part.type === "tool_result" ? textOf(part.content) : part.type === "tool_use" ? part.name + JSON.stringify(part.input) : (part.text ?? ""))).join("");

/** A run whose first message is `first` tokens, then one answer for each of `rounds`: `calls` calls, each result `size`
 *  characters, `dense` ones a token a character. With `child`, its first answer starts a subagent instead, which makes one
 *  call and is refused every request after it but its summary's. With refuseSummaries, every summary gets a non-retryable
 *  error. summarySteps counts completed tool calls at each summary request. Returns how the run ended, and each request: whose it is,
 *  a summary or a turn, its tokens, whether it was refused, and how many tool results it carried. */
async function runPi(t, { first, rounds, child = false, refuseSummaries = false, charsPerToken = CHARS_PER_TOKEN }) {
  const { server, runners: [store] } = await stores({ runners: 1 });
  await queue(server, "run-1");
  const requests = [];
  let answers = 0;
  let completed = 0;
  const summarySteps = [];
  let childRefused = false;
  let delegated = !child;
  const tool = {
    name: "read_big", description: "Reads a block of text.", replay: "safe",
    inputSchema: { type: "object", properties: { round: { type: "number" }, n: { type: "number" } } },
    call: async ({ round }) => {
      const text = (rounds[round].dense ? DENSE : "r").repeat(rounds[round].size);
      completed++;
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
    const ofChild = !summary && textOf(body.system).includes("You are a subagent.");
    if (summary) summarySteps.push(completed);
    const refused = (summary && refuseSummaries) || tokens > WINDOW || (ofChild && results > 0) || (ofChild && childRefused);
    if (ofChild && refused) childRefused = true;
    requests.push({ of: ofChild ? "child" : "main", kind: summary ? "summary" : "turn", tokens, refused, results });
    if (summary && refuseSummaries) return Response.json({ type: "error", error: { type: "invalid_request_error", message: "Summary refused" } }, { status: 400 });
    if (refused) return Response.json({ type: "error", error: { type: "invalid_request_error", message: `prompt is too long: ${tokens} tokens > ${WINDOW} maximum` } }, { status: 400 });
    const starts = !summary && !ofChild && !delegated;
    if (starts) delegated = true;
    const round = summary || ofChild || starts ? undefined : answers++;
    const next = summary ? { say: "Earlier blocks were read." }
      : starts ? { call: "subagent", args: { prompt: "Read a block.", tools: [tool.name] } }
      : ofChild ? { call: tool.name, args: { round: 0, n: 0 } }
      : round < rounds.length ? { calls: Array.from({ length: rounds[round].calls }, (_, n) => ({ call: tool.name, args: { round, n } })) }
        : { say: "done" };
    const step = body.messages.filter((message) => message.role === "assistant").length;
    return scriptedOrigin(Array(step + 1).fill(next), [], { inputOf: () => tokens })(url, init);
  };
  const loop = createAdapterLoop(async (_claim, run) => ({
    adapter: piAdapter({ run, redact: run.redact, model: MODEL, like: { contextWindow: WINDOW }, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret" }, fetch, price: () => 0, tools: child ? [subagentTool({ granted: [tool.name], sessionNames: (name) => [name], tier: () => ({ why: "none here." }) })] : [] }),
    session: { key: "root", label: "root", system: ["Follow the script."], tools: [tool], context: "fresh", contextWindow: WINDOW },
    input: "p".repeat(first * charsPerToken),
    hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
    gate: () => "allow",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
  }));
  const runner = startRunner({ store, createLoop: loop, name: "runner-a", ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 });
  t.after(() => runner.close());
  const end = await until(async () => {
    const now = await server.runs.get("run-1");
    return ["ended", "failed"].includes(now.state) && now.runner === null && now;
  }, "the run to end", 30_000);
  t.diagnostic(JSON.stringify(requests));
  return { end, requests, answers, summarySteps };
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

test("Pi requests another refused summary after each eligible tool call in a single turn", { timeout: 60_000 }, async (t) => {
  // Start above the background threshold (50,848 tokens). Three large results cover the 20,000 tokens
  // Pi keeps recent, leaving the prompt eligible for summarization. Stay below the blocking threshold (83,616).
  for (const calls of [5, 10]) {
    const rounds = Array.from({ length: calls }, (_, step) => ({ calls: 1, size: step < 3 ? 30_000 : 100 }));
    const { end, requests, summarySteps } = await runPi(t, { first: 54_000, charsPerToken: 4, rounds, refuseSummaries: true });
    t.diagnostic(`${calls} calls: ${summarySteps.length} summary requests after steps ${summarySteps.join(", ")}`);
    assert.equal(end.state, "ended", end.summary);
    assert.deepEqual(requests.filter(({ kind }) => kind === "turn").map(({ results }) => results), Array.from({ length: calls + 1 }, (_, i) => i));
    const summaries = requests.filter(({ kind }) => kind === "summary");
    assert.ok(summaries.every(({ refused }) => refused));
    assert.deepEqual(summarySteps, Array.from({ length: calls - 2 }, (_, i) => i + 3));
  }
});
