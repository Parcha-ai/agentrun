// An answer the run's cap cut (its request sent with less output than it asked, by what the cap left) ends naming the
// least cap that sends the request whole. The cut answer is billed before the request is asked again, so that cap holds
// the cut's bill too (at most its hold): raised to it, the run asks the same request again and it goes whole; a cent
// less, it is cut again. Each CLI's request is the one its own policy reads from a body as it sends it, through the
// model proxy, judged by the kernel's cap rule (kernel/cap port.ts): Claude Agents, Codex, Goose, and pi on Claude
// (pi on an OpenAI route takes Codex's policy). agy's share has its own figure (kernel-cap-output-share.test.mjs).
// No network: the proxy's origin is a fake that answers nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startModelProxy } from "@parcha/agentrun-kernel/host";
import { beforeRequestOf } from "@parcha/agentrun-kernel/kernel/cap";
import { anthropicPolicy } from "@parcha/agentrun-harness-claude";
import { codexPolicy } from "@parcha/agentrun-harness-codex";
import { goosePolicy, gooseToolName } from "@parcha/agentrun-harness-acp";

const { piPolicy } = await import("../dist/runner/adapters/pi.js");

const KEY = "session-key-for-tests";
const TOOLS = ["lookup"];
/** Claude Sonnet 5.5 and GPT-6.1 Sol as their catalogs price them. */
const SONNET = Object.freeze({ id: "claude-sonnet-5-5", api: "anthropic-messages", price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, outputCeiling: 128_000, reasoning: true });
const SOL = Object.freeze({ id: "gpt-6.1-sol", api: "openai-responses", price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, outputCeiling: 128_000, reasoning: true });
const ASK = "Write the quarterly report from the lookup results, every section in full.";

/** A Messages body (Claude Agents, Goose, pi on Claude), its one tool named as the CLI names it. */
const messagesBody = (model, tool = "lookup") => ({
  model,
  max_tokens: 64_000,
  stream: true,
  system: [{ type: "text", text: "You are a careful analyst." }],
  messages: [{ role: "user", content: [{ type: "text", text: ASK }] }],
  tools: [{ name: tool, description: "Look a figure up.", input_schema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } }],
});
/** A Responses body as Codex sends it: its instructions a developer message, its reasoning, no stored response. */
const responsesBody = (model) => ({
  model,
  input: [
    { type: "message", role: "developer", content: [{ type: "input_text", text: "You are a careful analyst." }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: ASK }] },
  ],
  tools: [{ type: "function", name: "lookup", description: "Look a figure up.", strict: false, parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } }],
  tool_choice: "auto",
  parallel_tool_calls: false,
  reasoning: { effort: "medium", summary: "auto" },
  store: false,
  stream: true,
  include: ["reasoning.encrypted_content"],
  prompt_cache_key: "conversation-1",
});

const CLIS = {
  "claude-agent": { policy: anthropicPolicy({ model: SONNET.id, tools: TOOLS }), model: SONNET, path: "/v1/messages", body: messagesBody(SONNET.id) },
  codex: { policy: codexPolicy({ model: SOL.id, tools: TOOLS }), model: SOL, path: "/v1/responses", body: responsesBody(SOL.id) },
  goose: { policy: goosePolicy({ model: SONNET.id, tools: TOOLS }), model: SONNET, path: "/v1/messages", body: messagesBody(SONNET.id, gooseToolName("lookup")) },
  "pi on Claude": { policy: piPolicy(SONNET.id, TOOLS), model: SONNET, path: "/v1/messages", body: messagesBody(SONNET.id) },
};

/** The request `cli`'s policy reads from its body, as the proxy asks the host before sending it. */
async function requestOf(t, cli) {
  const { policy, model, path, body } = CLIS[cli];
  const asked = [];
  const proxy = await startModelProxy({
    policy, model: model.id, origin: "https://provider.invalid", credential: () => "provider-secret", price: () => 0, log: () => {},
    hooks: { beforeRequest: async (request) => (asked.push(request), { refuse: "read, not sent" }), afterRequest: async () => {} },
    fetch: async () => new Response("", { status: 500 }),
  }, KEY);
  t.after(() => proxy.close());
  const answer = await fetch(new URL(path, proxy.url), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${KEY}`, "x-api-key": KEY }, body: JSON.stringify(body) });
  const said = await answer.text();
  assert.equal(asked.length, 1, `${cli}: the proxy asked the host once (${answer.status} ${said.slice(0, 300)})`);
  return asked[0];
}

const judge = (model, capUsd, request, spentUsd) => beforeRequestOf({ capUsd: () => capUsd, modelOf: () => model })({ ...request, key: "s", label: "s", turn: 1, maxTurns: null, spentUsd, inFlight: [] });

for (const cli of Object.keys(CLIS)) {
  test(`${cli}: a cut names the cap that sends the request whole after the cut answer is billed; asked again there it goes whole, a cent less it is cut`, async (t) => {
    const { model } = CLIS[cli];
    const request = await requestOf(t, cli);
    const ask = Math.min(request.outputTokensAsked ?? model.outputCeiling, model.outputCeiling);
    // $0.05 spent of $0.30: less than its whole ask, more than its least.
    const cut = await judge(model, 0.3, request, 0.05);
    assert.ok("holdUsd" in cut && cut.outputTokensMax < ask && cut.capCut, `${cli}: cut by the cap: ${JSON.stringify(cut)}`);
    // The cut answer billed at its hold (its worst case at the output it was sent with), the same request asked again.
    const spent = 0.05 + cut.holdUsd;
    t.diagnostic(`${cli}: input bound ${request.inputTokensMax}, asked ${ask}, cut at ${cut.outputTokensMax}, held $${cut.holdUsd.toFixed(4)}, raise to $${cut.capCut.raiseToUsd}`);
    const raised = await judge(model, cut.capCut.raiseToUsd, request, spent);
    assert.ok("holdUsd" in raised, `${cli}: sent at $${cut.capCut.raiseToUsd}: ${JSON.stringify(raised)}`);
    assert.equal(raised.capCut, undefined, `${cli}: whole at the named $${cut.capCut.raiseToUsd} after the cut's $${cut.holdUsd.toFixed(4)}: ${JSON.stringify(raised)}`);
    assert.ok((raised.outputTokensMax ?? ask) >= ask, `${cli}: with all it asks: ${raised.outputTokensMax} of ${ask}`);
    const short = await judge(model, cut.capCut.raiseToUsd - 0.01, request, spent);
    assert.ok(short.capCut && short.outputTokensMax < ask, `${cli}: a cent less, cut again: ${JSON.stringify(short)}`);
  });
}
