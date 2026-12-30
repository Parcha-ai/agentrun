// The request the pinned Claude CLI sends to summarise a long conversation, under a run's spend cap: it is held and
// booked as any request of the turn, the request after it is held on the shorter conversation, and a cap without room
// for it is never passed. The real CLI on Claude Opus 5.6 at a 128K window, behind the headless session's own proxy; the
// provider is a local fake that bills as Anthropic does, a cached conversation read at the cache's price. No network.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { claudeAgentAdapter, verifyClaudeAgent } from "@parcha/agentrun-harness-claude";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { sessionSpendOf } from "@parcha/agentrun-kernel";
import { capRun, quiet, specCap } from "./adapter-pi-cap-support.mjs";
import { hostTools } from "./conformance-pi-adapter.mjs";

const { journalSessions } = await import("../dist/runner/sessions.js");

const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === "1";
let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }
const skip = problem && !required ? problem : false;

const OPUS = "claude-opus-5-6";
/** Anthropic's list price, USD per million tokens (gateway-claude-5-6-price.test.mjs holds serve's table to it). */
const RATE = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
const OPUS_CAP = Object.freeze({ id: OPUS, api: "anthropic-messages", price: RATE, outputCeiling: 32_000 });
const price = (_model, usage) => ((usage.input ?? 0) * RATE.input + (usage.output ?? 0) * RATE.output + (usage.cacheRead ?? 0) * RATE.cacheRead + (usage.cacheWrite ?? 0) * RATE.cacheWrite) / 1e6;
const FILE = "word ".repeat(8_000);
const READS = 13;
/** The output tokens each answer is billed. */
const OUTPUT = 200;
/** The size in tokens, as the fake counts, that only the last request before the summary is past (one file is 10,000). */
const NEARLY_FULL = 86_000;
const asksSummary = (request) => /Respond with TEXT ONLY/.test(JSON.stringify(request.messages.slice(-3).map((message) => message.content)));

/** A capped run that reads files until its window is full, and on past the summary: what the provider billed, what the
 *  cap answered each request, what the run's records count, and what was sent. `lastOutput`: the output tokens billed for
 *  the answer before the summary, so how much of the cap is left for it. `most`: the files it reads. */
async function longRun(t, capUsd, lastOutput = OUTPUT, most = READS) {
  const root = mkdtempSync(join(tmpdir(), "agentrun-claude-summary-cap-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let reads = 0, files = 0, cached = 0;
  const bills = [];
  const provider = await fakeAnthropic({
    reply: (request) => {
      if (asksSummary(request)) return { text: "<summary>THE-SUMMARY of the files read</summary>" };
      if (reads >= most) return { text: "all read" };
      reads += 1;
      return { tool: { name: "mcp__hands__read", input: {} } };
    },
    // The conversation so far is read from the cache and what is new is written to it; one that got shorter (the summary
    // in place of the files) reads nothing of what was cached.
    usage: (request) => {
      const whole = Math.ceil(request.text.length / 4);
      const read = whole < cached ? 0 : cached;
      cached = whole;
      const output = whole > NEARLY_FULL && !asksSummary(request) ? lastOutput : OUTPUT;
      bills.push({ summary: asksSummary(request), whole, usd: price(OPUS, { cacheRead: read, cacheWrite: whole - read, output }) });
      return { input_tokens: 0, cache_read_input_tokens: read, cache_creation_input_tokens: whole - read, output_tokens: output };
    },
  });
  t.after(() => provider.close());
  const read = { name: "read", replaySafe: true, run: async () => `FILE-${++files}. ${FILE}` };
  const specOf = () => () => ({
    adapter: claudeAgentAdapter({ model: OPUS, provider: { origin: provider.url, credential: () => "provider-secret" }, sessionsDir: root, price }),
    session: { key: "root", label: "root", system: ["Answer briefly."], tools: hostTools({ read }), context: "fresh", contextWindow: 128_000 },
    input: "Read the files.",
    hooks: quiet,
    gate: () => "allow",
  });
  const ran = await capRun(t, { specOf, cap: specCap(capUsd), runCap: { capUsd: () => capUsd, modelOf: () => OPUS_CAP }, ms: 60_000 });
  const spend = await spendOf(ran.store);
  const answers = ran.asked.map((one) => ({ asked: one.request, ...one.answer }));
  assert.ok(answers.every((one) => one.refuse !== undefined || one.holdUsd <= capUsd), "no hold is past the cap");
  assert.ok(spend.spentUsd <= capUsd, `$${spend.spentUsd} booked on a $${capUsd} cap`);
  return { row: ran.row, bills, spend, answers, sent: provider.messages() };
}

/** The run's spend as its records count it: its total, and each request's own figure and hold, in order. */
async function spendOf(store) {
  const row = await store.runs.get("run-1");
  const harness = await Harness.open(store.journal({ runId: "run-1", runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
  try {
    const sessions = journalSessions(harness, ctx, store);
    const [key, ...more] = await sessions.keys();
    assert.deepEqual(more, [], "one session");
    const read = sessionSpendOf(await sessions.read(key));
    return { spentUsd: read.spentUsd, requests: read.figures.map(({ turn, usd }) => ({ usd, heldUsd: read.held.get(turn) })) };
  } finally {
    await harness.close(ctx);
  }
}

test("the summary is held and booked once at the model's list price, and the request after it is held with no cached part assumed from before it", { skip, timeout: 90_000 }, async (t) => {
  const { row, bills, spend, answers } = await longRun(t, 50);
  assert.equal(row.state, "ended", JSON.stringify(row));
  const at = bills.findIndex((bill) => bill.summary);
  assert.ok(at > 0 && bills.filter((bill) => bill.summary).length === 1, "summarised once");
  assert.equal(answers.length, bills.length, "the cap was asked once for each request sent");
  assert.equal(spend.requests.length, bills.length, "each request is booked once");
  for (const [i, bill] of bills.entries()) {
    assert.ok(Math.abs(spend.requests[i].usd - bill.usd) < 1e-6, `request ${i + 1}: booked $${spend.requests[i].usd}, billed $${bill.usd}`);
    assert.ok(answers[i].holdUsd >= bill.usd, `request ${i + 1}: held $${answers[i].holdUsd}, billed $${bill.usd}`);
  }
  assert.ok(bills[at + 1].whole < bills[at - 1].whole / 2, "the conversation after it is shorter");
  assert.ok(answers[at - 1].asked.inputTokensCached > 50_000, "before it, what the last request cached is expected read");
  assert.equal(answers[at + 1].asked.inputTokensCached, undefined, "after it, nothing is: the conversation is another");
  assert.ok(answers[at + 1].holdUsd < answers[at].holdUsd, "and its hold is the shorter conversation's");
});

test("a cap with little room left limits the summary to it, and one with none refuses it in the cap's own words: asked once, never sent or booked", { skip, timeout: 90_000 }, async (t) => {
  // One cap, some $0.10 of it to spare for the summary's least in the first run and some $0.10 short of it in the second:
  // the answer before the summary is billed 14,000 output tokens, or 24,000.
  const [limited, refused] = await Promise.all([longRun(t, 1.6, 14_000), longRun(t, 1.6, 24_000)]);
  const at = limited.bills.findIndex((bill) => bill.summary);
  assert.equal(limited.row.state, "ended", JSON.stringify(limited.row));
  assert.ok(at > 0 && limited.answers[at].outputTokensMax < limited.answers[at].asked.outputTokensAsked, JSON.stringify(limited.answers[at]));
  t.diagnostic(`limited to ${limited.answers[at].outputTokensMax} output tokens; refused: ${JSON.stringify(refused.answers[at]?.figures)}`);
  assert.equal(limited.sent[at].body.max_tokens, limited.answers[at].outputTokensMax, "sent with the output the cap has room for");

  assert.equal(refused.row.state, "parked", JSON.stringify(refused.row));
  assert.match(refused.row.summary, /^Not sent: this run has spent \$[\d.]+ of its \$1\.60 cap, and the next step needs at least \$[\d.]+\. Raise the cap to at least \$[\d.]+ to continue\.$/);
  const refusals = refused.answers.filter((one) => one.refuse !== undefined);
  assert.equal(refusals.length, 1, "asked once");
  assert.equal(refusals[0], refused.answers[at], "the one refused is the summary: the request after the same ones as in the first run");
  assert.ok(Math.abs(refusals[0].asked.inputTokensMax - limited.answers[at].asked.inputTokensMax) < 500, "of the same size");
  assert.equal(refused.sent.length, at, "nothing is sent after it");
  assert.equal(refused.spend.requests.length, at, "nor booked for it");
});

test("a summary asked for near the cap takes no note of it: the note waits for the turn's answer that nears the cap after it", { skip, timeout: 90_000 }, async (t) => {
  const { bills, sent } = await longRun(t, 1.8, 14_000, 40);
  const noted = sent.flatMap((one, i) => (/finish now with your answer/.test(JSON.stringify(one.body.messages)) ? [i] : []));
  const at = bills.findIndex((bill) => bill.summary);
  assert.ok(at > 0, "summarised");
  assert.ok(!noted.includes(at), "the summary carries no note");
  assert.ok(noted.length > 0 && noted[0] > at, `requests with the note: ${noted.join(", ")}, the summary: ${at}`);
});
