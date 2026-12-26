// pi sizes each request's output from its model's context window: pi-ai's clampMaxTokensToContext leaves the window less
// the input and a 4,096-token margin, down to 1 token, which the Responses client sends as 16. A gateway model had a
// stand-in 128k window, so a long input on gpt-6.1-sol was sent asking for 16 tokens, was charged for its whole input, and
// the run failed at "its output limit (16 tokens)". Now an OpenAI gateway model has the catalog's window (272k for
// gpt-6.1-*, under its price tier), Particle has its full shared window, and a request left under the 1,024 tokens an answer needs
// is never sent: it ends as a context overflow, which pi compacts on, or the run fails in its words at no cost.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeOpenSessions, hostTools } from "./conformance-pi-adapter.mjs";
import { capRun, quiet, rootEntries } from "./adapter-pi-cap-support.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";

const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { PI_WIRES } = await import("../dist/runner/adapter-run-spec.js");
const { catalogPrice, catalogPrices, catalogWindow } = await import("../dist/model.js");
const { CONTEXT_WINDOW_REFUSAL, roomRefusal } = await import("../dist/port-models.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");
const { isContextOverflow } = await import("@earendil-works/pi-ai/utils/overflow");
after(closeOpenSessions);

const env = (url, model) => ({ AGENT_MODEL_BASE_URL: `${url}/v1`, AGENT_MODEL_GATEWAY_IDS: "bare", AGENT_MODEL: model, AGENT_MODEL_PRICE: "0,0,0" });

/** A pi run on `model` through a loopback gateway (`gateway`: its options) for `input`, with `tools`: the run's row, every
 *  model request the gateway was sent, each request the run's cap judged, and the run's journal. */
async function piRun(t, model, input, { gateway: options = { text: "Done." }, tools = {} } = {}) {
  const gateway = await startFauxGateway(options);
  t.after(() => gateway.close());
  const route = await routeOf(undefined, env(gateway.url, model), "default", PI_WIRES);
  assert.equal(route.provider.api, "openai-responses");
  const specOf = () => (_claim, run) => ({
    adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: route.model, provider: route.provider, ...(route.like ? { like: route.like } : {}), price: route.price }),
    session: { key: "root", label: "root", system: ["Answer."], tools: hostTools(tools), context: "fresh" },
    input,
    hooks: quiet,
    gate: () => "allow",
  });
  const { row, store, asked } = await capRun(t, { specOf, runCap: { capUsd: () => undefined, modelOf: () => undefined }, ms: 60_000 });
  return { row, requests: gateway.requests.filter((request) => request.path === "/v1/responses"), judged: asked, entries: await rootEntries(store) };
}

/** Text pi-ai counts as `count` tokens (3.5 characters a token). */
const tokens = (count) => "word ".repeat(Math.round((count * 3.5) / 5));

test("c0f2's shape: about 124k tokens of input on a gpt-6.1 gateway model is sent asking for its output, not the 16 a 128k stand-in left", async (t) => {
  const { row, requests } = await piRun(t, "gpt-6.1-sol", tokens(124_000));
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.max_output_tokens, 64_000, `its catalog ceiling (128k), at most 64,000: max_output_tokens ${requests[0].body.max_output_tokens}`);
});

test("a request left 1, 15, 16 or 1,023 tokens is not sent; one left 1,024 is; one asking for fewer is sent while it has all it asks", () => {
  // The window is the input, pi-ai's 4,096-token margin and the room each case leaves.
  const context = { messages: [{ role: "user", content: "x".repeat(35_000), timestamp: 0 }] }; // 10,000 tokens as pi-ai counts
  const left = (room, options) => roomRefusal({ id: "m", contextWindow: 10_000 + 4_096 + room, maxTokens: 32_000 }, context, options);
  assert.equal(left(1), "Not sent: the input fills m's context window of 14,097 tokens: it leaves 1 token for the answer, under the least of 1,024, so the request exceeds the context window. Send a shorter input or pick a model with a larger window.");
  assert.match(left(15) ?? "", /it leaves 15 tokens for the answer, under the least of 1,024/);
  assert.match(left(16) ?? "", /it leaves 16 tokens for the answer, under the least of 1,024/);
  assert.match(left(1_023) ?? "", /it leaves 1,023 tokens for the answer/);
  assert.equal(left(1_024), undefined);
  assert.equal(left(64, { maxTokens: 64 }), undefined);
  assert.match(left(63, { maxTokens: 64 }) ?? "", /it leaves 63 tokens for the answer, under the least of 64/);
  // The provider's context overflow, as pi reads one: it compacts on it.
  assert.equal(isContextOverflow({ stopReason: "error", errorMessage: left(15), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }), true);
});

test("a run whose input leaves its model under 1,024 tokens fails in those words with no request sent and nothing held or booked", async (t) => {
  // A model the catalog does not list keeps the 128k stand-in: 124k tokens leave it 1, and there is nothing to compact.
  const { row, requests, judged, entries } = await piRun(t, "unlisted-model", tokens(124_000));
  assert.equal(row.state, "failed", JSON.stringify(row));
  assert.equal(requests.length, 0, `sent: ${requests.map((request) => request.body.max_output_tokens).join(", ")}`);
  assert.deepEqual(judged, [], "the cap held no request");
  assert.ok(row.costUsd === null || row.costUsd === 0, `cost: ${row.costUsd}`);
  assert.match(JSON.stringify(entries), /Not sent: the input fills unlisted-model's context window of 128,000 tokens: it leaves 1 token for the answer, under the least of 1,024/);
  // The run passed a limit of its own, its model's window, so its end's class is `limit`, never its model provider's
  // error: the request was never sent. It is read from the answer's mark (CONTEXT_WINDOW_REFUSAL), not its words.
  const refusal = entries.filter((entry) => entry.kind === "pi.assistant").map((entry) => entry.data?.model?.[0] ?? entry.model?.[0]).findLast((answer) => answer?.stopReason === "error");
  assert.equal(refusal?.refusal, CONTEXT_WINDOW_REFUSAL, JSON.stringify(refusal));
  const end = entries.findLast((entry) => entry.kind === KINDS.end);
  assert.equal(end?.data?.state, "failed", JSON.stringify(end));
  assert.equal(end?.data?.cause, "limit", JSON.stringify(end));
});

test("a conversation grown past what its window leaves an answer is compacted, and the run goes on with its whole output", async (t) => {
  // Step 0 reads a short page, step 1 a long one, step 2 a short one; then the run answers. The 100k-token input and the
  // pages (123k) would leave a 128k model under 1,024 tokens. pi compacts first (at the window less 16,384 tokens, before
  // the floor at the window less 5,120), so the guard refuses nothing: it fails a run only where there is nothing left
  // to compact. Usage reports 0, so pi counts every message by its characters.
  const pages = { 1: "short page.", 2: tokens(21_000), 3: tokens(2_000) };
  const outputs = (request) => (request.body.input ?? []).filter((item) => item.type === "function_call_output").length;
  const summary = (request) => JSON.stringify(request.body).includes("context summarization assistant");
  const gateway = {
    text: "Done.",
    usage: { input: 0, output: 0 },
    call: (request) => (summary(request) || outputs(request) >= 3 ? undefined : { name: "read", input: { page: outputs(request) + 1 }, id: `call_${outputs(request) + 1}` }),
  };
  const read = { name: "read", replaySafe: true, run: async ({ page }) => pages[page] };
  const { row, requests } = await piRun(t, "unlisted-model", tokens(100_000), { gateway, tools: { read } });
  assert.equal(row.state, "ended", JSON.stringify(row));
  const asked = requests.filter((request) => !summary(request)).map((request) => request.body.max_output_tokens);
  assert.ok(requests.some(summary), "the conversation was compacted");
  assert.ok(asked.every((output) => output >= 1_024), `every request asked for an answer's least: ${asked.join(", ")}`);
  assert.equal(asked.at(-1), 32_000, `after the compaction the request asks for the model's whole output: ${asked.join(", ")}`);
});

test("catalogWindow: gpt-6.1's and gpt-6.2's OpenAI catalog window, never past their price tier; every other model none (128k)", async () => {
  const catalog = await catalogPrices();
  for (const [id, named] of [["gpt-6.1-sol", "openai"], ["openai/gpt-6.1-sol", undefined], ["gpt-6.1-sol", undefined], ["gpt-6-1-sol", undefined], ["gpt-6.1-terra", undefined], ["gpt-6.2-sol", undefined], ["gpt-6.2-astra", "openai"]]) assert.equal(catalogWindow(catalog, id, named), 272_000, id);
  // 272k is where gpt-6.1's price rises (2x input, 1.5x output above it), and the price the cap holds a request at keeps
  // that tier, so an input past it is never priced at the base.
  assert.equal(catalogPrice(catalog, "gpt-6.1-sol", "openai").tiers[0].inputTokensAbove, 272_000);
  // Not raised: Claude (claude-gateway-window.test.mjs has the one harness that takes its own); OpenAI models whose routes state no window;
  // another vendor's gpt-6.1 entry; a model the catalog does not list.
  for (const [id, named] of [["claude-opus-5", undefined], ["anthropic/claude-sonnet-5", undefined], ["claude-opus-5-5", "anthropic"], ["gpt-5.6-sol", undefined], ["gpt-5-mini", "openai"], ["o4-mini", undefined], ["gpt-6-sol", undefined], ["azure/gpt-6.1-sol", undefined], ["gpt-6.1-sol", "azure"], ["unlisted-model", undefined]]) assert.equal(catalogWindow(catalog, id, named), undefined, id);
});

test("a Claude gateway model keeps the 128k window", async (t) => {
  const gateway = await startFauxGateway({ text: "Done." });
  t.after(() => gateway.close());
  const route = await routeOf(undefined, env(gateway.url, "claude-opus-5"), "default", PI_WIRES);
  assert.equal(route.like?.contextWindow, 128_000);
});

test("Particle shares its window between the prompt and the explicit output limit", async (t) => {
  const { row, requests } = await piRun(t, "particle-1", tokens(124_000));
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.equal(requests.length, 1);
  const sent = requests[0].body.max_output_tokens;
  // Pi reserves the larger of 4,096 tokens and 15% of estimated input.
  const room = 1_048_576 - 124_000 - 18_600;
  assert.ok(sent <= room && sent > room - 1_024, `prompt, system and safety margin leave ${sent} tokens`);
});
