// A pi conversation of one long message, then results the provider counts at a token a character: pi's own estimate sees
// too little after the message to summarise, and the request is refused as too long. It is summarised up to the last answer
// and sent again. The provider is a scripted fetch with a window of 100,000 tokens. No credentials, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODEL, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { queue, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { startRunner } = await import("../dist/runner/runner.js");

const WINDOW = 100_000;
const CHARS_PER_TOKEN = 2.5;
const DENSE = "\u8a9e";

const partsOf = (content) => (typeof content === "string" ? [{ type: "text", text: content }] : (content ?? []));
const textOf = (content) => partsOf(content).map((part) => (part.type === "tool_result" ? textOf(part.content) : part.type === "tool_use" ? part.name + JSON.stringify(part.input) : (part.text ?? ""))).join("");

/** A run whose first message is `first` tokens, then one answer for each of `rounds`: `calls` calls, each result `size`
 *  characters, `dense` ones a token a character. Returns how it ended, and each request: a summary or a turn, its tokens,
 *  whether it was refused, and how many tool results it carried. */
async function runPi(t, { first, rounds }) {
  const { server, runners: [store] } = await stores({ runners: 1 });
  await queue(server, "run-1");
  const requests = [];
  let answers = 0;
  const tool = {
    name: "read_big", description: "Reads a block of text.", replay: "safe",
    inputSchema: { type: "object", properties: { round: { type: "number" }, n: { type: "number" } } },
    call: async ({ round }) => ({ text: (rounds[round].dense ? DENSE : "r").repeat(rounds[round].size) }),
  };
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const text = textOf(body.system) + JSON.stringify(body.tools ?? []) + body.messages.map((message) => textOf(message.content)).join("");
    const dense = text.split(DENSE).length - 1;
    const tokens = dense + Math.ceil((text.length - dense) / CHARS_PER_TOKEN);
    const summary = textOf(body.system).includes("context summarization assistant");
    const results = body.messages.flatMap((message) => partsOf(message.content)).filter((part) => part.type === "tool_result").length;
    const refused = tokens > WINDOW;
    requests.push({ kind: summary ? "summary" : "turn", tokens, refused, results });
    if (refused) return Response.json({ type: "error", error: { type: "invalid_request_error", message: `prompt is too long: ${tokens} tokens > ${WINDOW} maximum` } }, { status: 400 });
    const round = summary ? undefined : answers++;
    const next = summary ? { say: "Earlier blocks were read." }
      : round < rounds.length ? { calls: Array.from({ length: rounds[round].calls }, (_, n) => ({ call: tool.name, args: { round, n } })) }
        : { say: "done" };
    const step = body.messages.filter((message) => message.role === "assistant").length;
    return scriptedOrigin(Array(step + 1).fill(next), [], { inputOf: () => tokens })(url, init);
  };
  const loop = createAdapterLoop(async (_claim, run) => ({
    adapter: piAdapter({ run, redact: run.redact, model: MODEL, like: { contextWindow: WINDOW }, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret" }, fetch, price: () => 0, tools: [] }),
    session: { key: "root", label: "root", system: ["Follow the script."], tools: [tool], context: "fresh", contextWindow: WINDOW },
    input: "p".repeat(first * CHARS_PER_TOKEN),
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
  return { end, requests, answers };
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
  const refusedAt = requests.findIndex(({ refused }) => refused);
  const later = requests.slice(refusedAt + 3);
  assert.ok(later.some(({ kind }) => kind === "summary"), "it summarises again");
  assert.ok(later.every(({ refused }) => !refused));
  const next = later.slice(later.findIndex(({ kind }) => kind === "summary") + 1).filter(({ kind }) => kind === "turn");
  assert.ok(next.every(({ results }) => results > 1), `more than the last result is kept: ${next.map(({ results }) => results)}`);
});
