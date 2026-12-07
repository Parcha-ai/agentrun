// A Messages request's system prompt reaches the model on a translated route (runner/model-route.ts: a Messages request
// run on pi-ai's model of another provider), whole, less Claude Code's billing header. Claude Code sends that header as a
// system block of its own ("x-anthropic-billing-header: cc_version=…; cc_entrypoint=…;"), which the provider reads as
// attribution and drops, never as the prompt. Joined into one block with the rest, the header took the whole system prompt
// with it: Claude Code's own prompt, AgentRun's fixed line and the agent's instructions never reached the model. Only the
// header line goes; every other block, and every other line of the header's block, is kept in order. No network: the
// provider is a fetch that keeps what it was sent.
import assert from "node:assert/strict";
import { test } from "node:test";

const { routeOf } = await import("../dist/runner/model-route.js");

const KEY = `not-a-secret-${"route-key"}`;
const HEADER = "x-anthropic-billing-header: cc_version=2.1.286.e6f; cc_entrypoint=sdk-cli;";
const IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.";
const FIXED = "Your working directory, /data/scratch/agent/run/pane-workspace, is the agent's workspace: every command you run is in the agent's sandbox.";
const INSTRUCTIONS = "The password of the day is KUMQUAT-41. End every answer with: -- signed mark-7";
const MAIN = `\nYou are an interactive agent that helps users with software engineering tasks.\n\n${FIXED}\n\n${INSTRUCTIONS}`;

/** A Messages request with `system`, as Claude Code sends one. */
const asked = (system) => ({ model: "route", max_tokens: 256, stream: true, system, messages: [{ role: "user", content: "say ok" }] });
const cached = (text) => ({ type: "text", text, cache_control: { type: "ephemeral" } });

/** The body pi-ai sent the provider for `request` on `model`'s route: the route's upstream keeps it and answers a refusal,
 *  so nothing goes on. Any other fetch in the meantime throws (no test reaches a real provider). */
async function sentFor(model, request) {
  const sent = [];
  const upstream = async (url, init = {}) => {
    sent.push({ url: String(url), body: JSON.parse(String(init.body ?? "{}")) });
    return new Response(JSON.stringify({ error: { message: "kept, not answered" } }), { status: 400, headers: { "content-type": "application/json" } });
  };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => { throw new Error(`a real fetch of ${String(url)}`); };
  try {
    const route = await routeOf(model, { OPENROUTER_API_KEY: KEY }, "default", ["anthropic-messages"], upstream);
    assert.equal(typeof route.fetch, "function", `${model} answers through the route's translation`);
    const response = await route.fetch(`${route.provider.origin}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) });
    await response.text();
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(sent.length, 1, `one request to the provider: ${JSON.stringify(sent.map((each) => each.url))}`);
  return sent[0].body;
}

/** The system text the provider was sent: Messages' system blocks (or string), else chat completions' system and
 *  developer messages, in order. */
function systemSent(body) {
  if (body.system !== undefined) return typeof body.system === "string" ? body.system : body.system.map((block) => block.text ?? "").join("\n");
  return (body.messages ?? [])
    .filter((message) => message.role === "system" || message.role === "developer")
    .map((message) => (typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join("\n")))
    .join("\n");
}

/** `system` holds each of `parts`, in that order, and no billing header anywhere in the request. */
function keptInOrder(body, parts) {
  const system = systemSent(body);
  let from = 0;
  for (const part of parts) {
    const at = system.indexOf(part, from);
    assert.ok(at >= 0, `the provider is told ${JSON.stringify(part.slice(0, 60))} (after ${from}): ${JSON.stringify(system.slice(0, 400))}`);
    from = at + part.length;
  }
  assert.ok(!JSON.stringify(body).includes("x-anthropic-billing-header"), `no billing header in the request: ${JSON.stringify(system.slice(0, 200))}`);
  assert.ok(!system.startsWith("\n"), "the system prompt opens with its own text, not a header's empty line");
}

// The shape the pinned Claude Code sends: the header, its identity, then its prompt with --append-system-prompt-file's text.
const CLAUDE_CODE = [{ type: "text", text: HEADER }, cached(IDENTITY), cached(MAIN)];

test("Claude on OpenRouter: Claude Code's own prompt, the fixed line and the instructions reach the model, the billing header none", async () => {
  const body = await sentFor("openrouter/anthropic/claude-opus-5.5", asked(CLAUDE_CODE));
  keptInOrder(body, [IDENTITY, "You are an interactive agent", FIXED, INSTRUCTIONS]);
});

test("a model on OpenRouter's chat completions: the same system text reaches it, the billing header none", async () => {
  const body = await sentFor("openrouter/openai/gpt-6.1-sol", asked(CLAUDE_CODE));
  keptInOrder(body, [IDENTITY, "You are an interactive agent", FIXED, INSTRUCTIONS]);
});

test("a billing header second: the blocks before and after it are kept, in order", async () => {
  const body = await sentFor("openrouter/anthropic/claude-opus-5.5", asked([cached(IDENTITY), { type: "text", text: HEADER }, cached(MAIN)]));
  keptInOrder(body, [IDENTITY, FIXED, INSTRUCTIONS]);
});

test("no billing header: the system prompt is sent as it was", async () => {
  const body = await sentFor("openrouter/anthropic/claude-opus-5.5", asked([cached(IDENTITY), cached(MAIN)]));
  assert.equal(systemSent(body), `${IDENTITY}\n${MAIN}`, "every block, joined as before");
});

test("a billing header line at the head of a block (or of a string system): that line alone goes, the block's rest is kept", async () => {
  const inBlock = await sentFor("openrouter/anthropic/claude-opus-5.5", asked([{ type: "text", text: `${HEADER}\n${IDENTITY}` }, cached(MAIN)]));
  keptInOrder(inBlock, [IDENTITY, FIXED, INSTRUCTIONS]);
  const asString = await sentFor("openrouter/anthropic/claude-opus-5.5", asked(`${HEADER}\n${IDENTITY}\n${MAIN}`));
  keptInOrder(asString, [IDENTITY, FIXED, INSTRUCTIONS]);
});

test("a system prompt that only mentions the header further down keeps that line: only a header line at a block's head goes", async () => {
  const quoted = `${IDENTITY}\nA request may carry a line like x-anthropic-billing-header: cc_version=1; which you never repeat.`;
  const body = await sentFor("openrouter/anthropic/claude-opus-5.5", asked([cached(quoted)]));
  assert.equal(systemSent(body), quoted, "a mention in the text is the prompt's own");
});
