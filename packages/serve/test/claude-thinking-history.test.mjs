// What later requests of a conversation carry, on the pinned Claude CLI: after a refused thinking block, and after the
// host's bound on a large tool result. The provider is a local fake. No network.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claudeAgentAdapter, verifyClaudeAgent } from "@parcha/agentrun-harness-claude";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";

const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === "1";
let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }
const skip = problem && !required ? problem : false;

const content = (value) => (typeof value === "string" ? [{ type: "text", text: value }] : value);
/** A request's messages as the provider's prefix check compares them: no cache markers, and no thinking blocks, which it
 *  checks by their order instead. */
const compared = (messages) => messages.map((m) => `${m.role} ${JSON.stringify(content(m.content).filter((b) => b.type !== "thinking"), (key, v) => (key === "cache_control" ? undefined : v))}`);
const thoughts = (messages) => messages.flatMap((m, i) => (m.role === "assistant" ? content(m.content).filter((b) => b.type === "thinking").map((b) => ({ at: i, signature: b.signature })) : []));
/** The first thinking block sent whose earlier messages, or whose earlier thinking block, are not those it was made after. */
function failedCheck(messages, made) {
  const sent = thoughts(messages);
  for (const [n, block] of sent.entries()) {
    const was = made.get(block.signature);
    const now = compared(messages.slice(0, block.at));
    if (now.length !== was.messages.length || now.some((m, i) => m !== was.messages[i]) || (n > 0 && sent[n - 1].signature !== was.previous)) return block.signature;
  }
}

/** A provider that thinks before every answer it gives: `script` says the answer from how many it has given. */
async function thinker(t, script) {
  const made = new Map();
  const answered = [];
  const provider = await fakeAnthropic({
    reply: (request) => {
      if (/Respond with TEXT ONLY/.test(JSON.stringify(request.messages.slice(-3)))) return { text: "<summary>THE-SUMMARY</summary>" };
      const bad = failedCheck(request.messages, made);
      if (bad) return { error: { status: 400, type: "invalid_request_error", message: "messages.0.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation." } };
      made.set(`sig_fake_${provider.requests.length}`, { messages: compared(request.messages), previous: thoughts(request.messages).at(-1)?.signature });
      const answer = script(answered.length, request);
      answered.push(answer);
      return { thinking: "", ...answer };
    },
  });
  t.after(() => provider.close());
  return provider;
}

/** A session on `store`; each call is a runner of its own: its own adapter, proxy, CLI and sessions folder. */
async function runner(t, provider, store, { tools, models = {}, contextWindow = 200_000 } = {}) {
  const root = mkdtempSync(join(tmpdir(), "agentrun-claude-history-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const log = [];
  const spec = { key: "step:history", label: "history", system: ["Answer briefly."], tools, context: "fresh", contextWindow };
  const adapter = claudeAgentAdapter({ model: "claude-opus-5-6", provider: { origin: provider.url, credential: () => "provider-secret" }, sessionsDir: root });
  const session = await adapter.open(spec, { store, writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {}, ...models }, signal: new AbortController().signal, onEvent: (event) => log.push(event) });
  t.after(() => session.close());
  return {
    log,
    close: () => session.close(),
    async turn(text) {
      await session.send(text);
      return (await session.turnEnd()).status;
    },
  };
}

const reader = (text) => ({ name: "read", description: "Reads.", inputSchema: { type: "object", properties: {} }, replay: "safe", call: async () => ({ text: typeof text === "function" ? text() : text }) });
const call = { tool: { name: "mcp__hands__read", input: {} } };
const short = (request) => `${request.status} ${thoughts(request.messages).map((b) => b.signature.replace("sig_fake_", "s")).join("+") || "-"}`;
const results = (request) => request.messages.flatMap((m) => content(m.content).filter((b) => b.type === "tool_result").map((b) => content(b.content).map((part) => part.text).join("")));

test("after a refused block the CLI leaves it out of every later request: the same turn, the next, and on another runner", { skip, timeout: 120_000 }, async (t) => {
  const provider = await thinker(t, (n) => (n < 2 ? call : { text: `answer ${n}` }));
  const store = memorySessionStore();
  let note = "AgentRun server note: finish now.";
  const first = await runner(t, provider, store, { tools: [reader("hello")], models: { note: () => { const said = note; note = undefined; return said; } } });
  assert.equal(await first.turn("Read it twice."), "completed");
  const one = provider.messages().length;
  assert.equal(await first.turn("And again?"), "completed");
  const two = provider.messages().length;
  await first.close();
  const second = await runner(t, provider, store, { tools: [reader("hello")] });
  assert.equal(await second.turn("Once more?"), "completed");
  const sent = provider.messages().map(short);
  t.diagnostic(JSON.stringify({ turn1: sent.slice(0, one), turn2: sent.slice(one, two), turn3OtherRunner: sent.slice(two) }));
  assert.equal(sent.filter((one) => one.startsWith("400")).length, 1, "one refusal in three turns");
  assert.ok(sent.slice(2).every((one) => !/\bs1\b/.test(one)), "the refused block is never sent again");
  assert.ok(![...first.log, ...second.log].some((event) => /conversation|signature/.test(JSON.stringify(event))), "no event tells the person of it");
});

{
  const size = 400_000;
  test(`a result over its bound is cut once, and sent the same, byte for byte, in every later request: the next turn, another runner`, { skip, timeout: 120_000 }, async (t) => {
    let n = 0;
    const provider = await thinker(t, (k) => (k === 0 ? call : { text: `answer ${k}` }));
    const store = memorySessionStore();
    const first = await runner(t, provider, store, { tools: [reader("word ".repeat(size / 5))] });
    await first.turn("Read it.");
    await first.turn("And?");
    await first.close();
    const second = await runner(t, provider, store, { tools: [reader("never read again")] });
    await second.turn("Once more?");
    const cut = provider.messages().flatMap((request) => results(request));
    t.diagnostic(JSON.stringify({ requests: provider.messages().map(short), carried: cut.length, lengths: [...new Set(cut.map((r) => r.length))], tail: cut[0].slice(-200) }));
    assert.ok(cut.length >= 3 && cut[0].length < size);
    assert.equal(new Set(cut).size, 1);
  });
}

test("after the CLI compacts its own history, a cut result is gone into the summary or sent as it was; a thinking block it kept is refused once", { skip, timeout: 180_000 }, async (t) => {
  const reads = 12;
  let read = 0, asked = 0, compactedAt;
  const provider = await thinker(t, () => (asked++ < reads ? call : { text: "all read" }));
  const whole = "word ".repeat(16_000);
  const session = await runner(t, provider, memorySessionStore(), { tools: [reader(() => (read++ === 0 ? `FIRST ${"word ".repeat(80_000)}` : `FILE-${read}. ${whole}`))] });
  assert.equal(await session.turn("Read the files."), "completed");
  const sent = provider.messages();
  compactedAt = sent.findIndex((request) => /Respond with TEXT ONLY/.test(JSON.stringify(request.messages.slice(-3))));
  const seen = new Map();
  for (const request of sent) {
    for (const block of request.messages.flatMap((m) => content(m.content)).filter((b) => b.type === "tool_result")) {
      const text = content(block.content).map((part) => part.text).join("");
      seen.set(block.tool_use_id, (seen.get(block.tool_use_id) ?? new Set()).add(text));
    }
  }
  const after = sent.slice(compactedAt + 1);
  t.diagnostic(JSON.stringify({ requests: sent.map(short), compactedAt, lengths: [...seen.values()].map((forms) => [...forms].map((f) => f.length)), firstAfter: after.some((r) => results(r).some((x) => x.startsWith("FIRST"))), resultsAfter: after.map((r) => results(r).length) }));
  assert.ok(compactedAt > 0, "it compacted");
  assert.ok([...seen.values()].every((forms) => forms.size === 1), "no result was sent in two forms");
  assert.equal(sent.filter((r) => r.status === 400).length, 1);
});
