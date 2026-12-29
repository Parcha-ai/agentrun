// The request OpenCode sends to summarise a long conversation, under a run's spend cap: it is held and booked as any
// request of the turn, and a cap without room for it is never passed. The pinned OpenCode at a 128K window, behind the
// headless session's own proxy; the provider is a scripted fetch that bills a cached conversation at the cache's price.
// No credentials, no network.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { sessionSpendOf } from "@parcha/agentrun-kernel";
import { findOpenCode } from "../dist/harness-opencode/binary.js";
import { openCodeAdapter } from "../dist/harness-opencode/index.js";
import { verifyOpenCodeBinary } from "../dist/harness-opencode/verify.js";
import { capRun, quiet, specCap } from "./adapter-pi-cap-support.mjs";
import { hostTools } from "./conformance-pi-adapter.mjs";

const { journalSessions } = await import("../dist/runner/sessions.js");

const binary = verifyOpenCodeBinary(findOpenCode());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = problem && process.env.AGENTRUN_OPENCODE_REQUIRE_BINARY !== "1" ? problem : false;

const MODEL = "gpt-5.5";
/** This row's own rates, USD per million tokens: what is held and what is booked are read against the same ones. */
const RATE = { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 };
const CAP = Object.freeze({ id: MODEL, api: "openai-responses", price: RATE, outputCeiling: 32_000 });
const price = (_model, usage) => ((usage.input ?? 0) * RATE.input + (usage.output ?? 0) * RATE.output + (usage.cacheRead ?? 0) * RATE.cacheRead) / 1e6;
const FILE = "word ".repeat(8_000);
const READS = 14;
/** The output tokens each answer is billed. */
const OUTPUT = 200;
/** The size in tokens that only the last request before the summary is past (one file is 8,000: the fake counts five
 *  characters a token, what the cap's own count of this text comes to). */
const NEARLY_FULL = 92_000;

/** A capped run that reads files past the summary: what the provider billed, what the cap answered each request, and what
 *  the run's records count. `lastOutput`: the output tokens billed for the answer before the summary. */
async function longRun(t, capUsd, lastOutput = OUTPUT) {
  const root = mkdtempSync(join(tmpdir(), "agentrun-opencode-summary-cap-"));
  let reads = 0, files = 0, cached = 0, n = 0;
  const bills = [];
  const fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const whole = Math.ceil(JSON.stringify([body.instructions, body.tools, body.input]).length / 5);
    const summary = !body.tools?.length;
    const read = whole < cached ? 0 : cached;
    cached = whole;
    const output = whole > NEARLY_FULL && !summary ? lastOutput : OUTPUT;
    bills.push({ summary, whole, usd: price(MODEL, { input: whole - read, cacheRead: read, output }) });
    const id = `r${++n}`;
    const text = summary ? "THE-SUMMARY" : reads >= READS ? "all read" : undefined;
    if (text === undefined) reads++;
    const item = text === undefined
      ? { type: "function_call", id: `c_${id}`, call_id: `call_${id}`, name: "hands_read", arguments: "{}", status: "completed" }
      : { type: "message", role: "assistant", id: `m_${id}`, status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
    const usage = { input_tokens: whole, input_tokens_details: { cached_tokens: read }, output_tokens: output, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: whole + output };
    const events = [
      { type: "response.output_item.added", output_index: 0, item: text === undefined ? { ...item, arguments: "" } : { ...item, content: [] } },
      ...(text === undefined ? [] : [{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text }]),
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id, status: "completed", usage } },
    ];
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const read = { name: "read", replaySafe: true, run: async () => `FILE-${++files}. ${FILE}` };
  const specOf = () => () => ({
    adapter: openCodeAdapter({ model: MODEL, contextWindow: 128_000, provider: { origin: "https://provider.invalid", credential: () => "provider-secret" }, sessionsDir: root, price, fetch }),
    session: { key: "root", label: "root", system: ["Answer briefly."], tools: hostTools({ read }), context: "fresh", contextWindow: 128_000 },
    input: "Read the files.",
    hooks: quiet,
    gate: () => "allow",
  });
  // OpenCode's sessions are removed once the run's runner has closed: hooks run in the order they are added, capRun's first.
  const ran = await capRun(t, { specOf, cap: specCap(capUsd), runCap: { capUsd: () => capUsd, modelOf: () => CAP }, ms: 60_000 })
    .finally(() => t.after(() => rmSync(root, { recursive: true, force: true })));
  const spend = await spendOf(ran.store);
  const answers = ran.asked.map((one) => ({ asked: one.request, ...one.answer }));
  assert.ok(answers.every((one) => one.refuse !== undefined || one.holdUsd <= capUsd), "no hold is past the cap");
  assert.ok(spend.spentUsd <= capUsd, `$${spend.spentUsd} booked on a $${capUsd} cap`);
  return { row: ran.row, bills, spend, answers };
}

/** The run's spend as its records count it: its total, and each request's own figure, in order. */
async function spendOf(store) {
  const row = await store.runs.get("run-1");
  const harness = await Harness.open(store.journal({ runId: "run-1", runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
  try {
    const sessions = journalSessions(harness, ctx, store);
    const [key, ...more] = await sessions.keys();
    assert.deepEqual(more, [], "one session");
    const read = sessionSpendOf(await sessions.read(key));
    return { spentUsd: read.spentUsd, requests: read.figures.map(({ usd }) => usd) };
  } finally {
    await harness.close(ctx);
  }
}

test("the summary is held before it goes out and booked once at its own usage, as every request of the turn", { skip, timeout: 90_000 }, async (t) => {
  const { row, bills, spend, answers } = await longRun(t, 50);
  t.diagnostic(`whole price $${spend.spentUsd.toFixed(4)}: ${bills.map((bill) => `${bill.summary ? "S" : ""}${bill.whole}`).join(" ")}`);
  assert.equal(row.state, "ended", JSON.stringify(row));
  const at = bills.findIndex((bill) => bill.summary);
  assert.ok(at > 0 && bills.filter((bill) => bill.summary).length === 1, "summarised once");
  assert.equal(answers.length, bills.length, "the cap was asked once for each request sent");
  assert.equal(spend.requests.length, bills.length, "each request is booked once");
  for (const [i, bill] of bills.entries()) {
    assert.ok(Math.abs(spend.requests[i] - bill.usd) < 1e-6, `request ${i + 1}: booked $${spend.requests[i]}, billed $${bill.usd}`);
    assert.ok(answers[i].holdUsd >= bill.usd, `request ${i + 1}: held $${answers[i].holdUsd}, billed $${bill.usd}`);
  }
  assert.ok(bills[at + 1].whole < bills[at - 1].whole / 2, "the conversation after it is shorter");
});

test("a cap with no room left for the summary refuses it in the cap's own words: asked once, never sent or booked", { skip, timeout: 90_000 }, async (t) => {
  const roomy = await longRun(t, 50, 24_000);
  const at = roomy.bills.findIndex((bill) => bill.summary);
  // What is spent before the summary, and a little: less than any request of its size costs.
  const capUsd = Math.ceil((roomy.bills.slice(0, at).reduce((sum, bill) => sum + bill.usd, 0) + 0.02) * 100) / 100;
  const { row, bills, spend, answers } = await longRun(t, capUsd, 24_000);
  t.diagnostic(`cap $${capUsd}, spent $${spend.spentUsd.toFixed(4)}; ${row.summary}`);
  assert.equal(row.state, "parked", JSON.stringify(row));
  assert.match(row.summary, /^Not sent: this run has spent \$[\d.]+ of its \$[\d.]+ cap, and the next step needs at least \$[\d.]+\. Raise the cap to at least \$[\d.]+ to continue\.$/);
  assert.equal(answers.filter((one) => one.refuse !== undefined).length, 1, "asked once");
  assert.ok(answers[at].refuse !== undefined, "the one refused is the summary");
  assert.equal(bills.length, at, "nothing is sent after it");
  assert.equal(spend.requests.length, at, "nor booked for it");
});
