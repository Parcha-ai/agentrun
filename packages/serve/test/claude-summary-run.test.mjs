// A run of the pinned Claude CLI whose conversation has filled its 400,000 window, on the server and its runner. One that
// can't be summarised fails once, in words, and asks for nothing more. One whose cap has no room for the summary rests at
// the cap, and a raise goes on. A loopback gateway that bills a cached conversation as Anthropic does; dummy keys.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const skip = !existsSync("/usr/bin/setpriv") && "no setpriv here";
const OPUS = "claude-opus-5-6";
/** Its list price, USD per million tokens (gateway-claude-5-6-price.test.mjs holds serve's table to it). */
const RATE = { output: 20, cacheRead: 0.2, cacheWrite: 5 };
const SETTLED = ["completed", "failed", "input_required"];
const asksSummary = (request) => /Respond with TEXT ONLY/.test(JSON.stringify((request.body?.messages ?? []).slice(-3)));

/** A server whose model reads one long file at each answer until it was summarised, and a run on it: `asked` holds each
 *  model request the gateway saw, its size in tokens and what it billed. `refusing`: summaries are refused. */
async function reading(t, { refusing = false, ...fields } = {}) {
  const asked = [];
  let cached = 0;
  const options = { usage: {}, text: (request) => (asksSummary(request) ? "<summary>THE-SUMMARY of the file</summary>" : "all read") };
  options.refuse = (request) => {
    if (!refusing || !asksSummary(request)) return undefined;
    asked.push({ summary: true, refused: true, usd: 0 });
    return { status: 400, message: "this request is refused" };
  };
  options.call = (request) => {
    const size = Math.ceil(JSON.stringify(request.body).length / 4);
    const read = size < cached / 2 ? 0 : Math.min(cached, size);
    cached = size;
    options.usage = { input: 0, cacheRead: read, cacheWrite: size - read, output: 200 };
    const summary = asksSummary(request);
    asked.push({ summary, size, usd: (read * RATE.cacheRead + (size - read) * RATE.cacheWrite + 200 * RATE.output) / 1e6 });
    if (asked.some((one) => one.summary && !one.refused) || asked.length > 60) return undefined;
    const id = `toolu_${asked.length}`;
    if (asked.length === 1) return { name: "mcp__hands__write", input: { path: "long.md", content: "word ".repeat(9_600) }, id };
    return { name: "mcp__hands__read", input: { path: "long.md" }, id };
  };
  const gw = await startFauxGateway(options);
  t.after(() => gw.close());
  withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: OPUS }, NAMES);
  const { api, store } = await serve(t, { faux: undefined });
  const saved = await api("POST", "/agents", agent("claude-long", { harness: "claude-agent", model: `agent-model/${OPUS}`, tools: ["read", "write"] }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const started = await api("POST", "/agents/claude-long/runs", { input: { content: "Read the file." }, model_key: "not-a-secret-run", ...fields });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  const view = async () => (await api("GET", `/runs/${runId}`)).body;
  /** The run's cost is what the gateway billed: each request booked once. */
  const bookedOnce = async () => {
    const billed = asked.reduce((sum, one) => sum + one.usd, 0);
    const { usd } = (await view()).cost;
    assert.ok(Math.abs(usd - billed) < 1e-6, `booked $${usd}, billed $${billed}`);
  };
  return { api, store, asked, runId, view, bookedOnce };
}

/** The kinds of the timeline's rows that speak of a summary, in order. */
const summaryRows = (rows) => rows.filter((row) => /summarised/.test(row.summary ?? "")).map((row) => row.kind);

test("a run whose summaries the provider refuses fails once, in words that say so, and asks the model for nothing more", { skip, timeout: 120_000 }, async (t) => {
  const { api, store, asked, runId, view, bookedOnce } = await reading(t, { refusing: true });
  const { rows } = await follow(api, runId, SETTLED, { deadlineMs: 90_000 });
  const run = await view();
  assert.equal(run.status, "failed", JSON.stringify(run));
  assert.equal(run.error.message, "claude-agent: The conversation is too long to go on and could not be summarised (API Error: 400 this request is refused), so the turn stopped here.");
  assert.deepEqual(summaryRows(rows), ["phase", "phase", "error"], "told at each try, and once as the run's end");
  const first = asked.findIndex((one) => one.refused);
  assert.ok(asked[first - 1].size > 340_000, `the first try came as the window filled: ${asked[first - 1].size}`);
  assert.equal(asked.at(-1).refused, true, "nothing is asked after the last summary refused");
  assert.ok(asked.slice(first).filter((one) => !one.refused).length <= 2, "between the tries, one step each");
  const count = asked.length;
  await sleep(5_000);
  assert.equal(asked.length, count, "nor later: no runner starts it again");
  assert.equal((await store.runs.get(runId)).epoch, 2, "one claim, let go once");
  await bookedOnce();
});

test("a run whose cap has no room for the summary rests at the cap, in the cap's words, and a raise goes on with the summary, booked once", { skip, timeout: 170_000 }, async (t) => {
  // What the cache is expected to hold is priced as read from it, so the summary, which reads none of it, needs the most.
  const { api, asked, runId, view, bookedOnce } = await reading(t, { max_cost_usd: 4.4, cap_pricing: "expected" });
  const { rows, after } = await follow(api, runId, SETTLED, { deadlineMs: 90_000 });
  const rests = await view();
  assert.deepEqual([rests.status, rests.pending?.kind, rests.pending?.held_usd], ["input_required", "budget", 0], JSON.stringify(rests));
  assert.match(rests.pending.said, /^Not sent: this run has spent \$[\d.]+ of its \$4\.40 cap, and the next step needs at least \$[\d.]+\. Raise the cap to at least \$[\d.]+ to continue\.$/);
  assert.deepEqual(summaryRows(rows), [], "never told as a summary that failed");
  t.diagnostic(JSON.stringify({ last: asked.at(-1), requests: asked.length, pending: rests.pending }));
  assert.ok(asked.at(-1).size > 355_000 && asked.every((one) => !one.summary), "the request not sent is the summary");
  await bookedOnce();
  const count = asked.length;
  assert.equal((await api("PATCH", `/runs/${runId}`, { max_cost_usd: 20 })).status, 200);
  await follow(api, runId, ["completed", "failed"], { after, deadlineMs: 60_000 });
  const done = await view();
  t.diagnostic(JSON.stringify({ since: asked.slice(count), cost: done.cost.usd }));
  assert.equal(done.status, "completed", JSON.stringify(done.error));
  assert.equal(asked.filter((one) => one.summary).length, 1, "summarised once");
  assert.ok(asked.at(-1).size < 100_000, "and it goes on with the shorter conversation");
  await bookedOnce();
});
