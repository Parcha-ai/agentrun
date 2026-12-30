// Claude Code's main conversation and two of its sub-agents, all reading several long results at once under one spend cap:
// every request, the sub-agents' and their summaries' included, is held before it goes out and booked once, within the cap.
// The real CLI at a 128K window; the provider is a local fake that counts four characters a token. No network.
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
const { monidForClaim } = await import("../dist/runner/monid-run.js");
const { runUsageOverStore } = await import("../dist/run-usage.js");
const { localWorkspace } = await import("../dist/workspace/index.js");
const { KEY, calls: monidCalls } = await import("./fixtures/faux-monid.mjs");

let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }
const skip = problem && process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY !== "1" ? problem : false;

const MODEL = "claude-sonnet-5-6";
/** This row's own rates, USD per million tokens: what is held and what is booked are read against the same ones. */
const RATE = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const CAP = Object.freeze({ id: MODEL, api: "anthropic-messages", price: RATE, outputCeiling: 32_000 });
const price = (_model, usage) => ((usage.input ?? 0) * RATE.input + (usage.output ?? 0) * RATE.output + (usage.cacheRead ?? 0) * RATE.cacheRead + (usage.cacheWrite ?? 0) * RATE.cacheWrite) / 1e6;
/** The output tokens each answer is billed: what the fake ends every stream with. */
const OUTPUT = 12;
const FILE = "word ".repeat(9_600);
/** The files each conversation asks for, five at a time. */
const FILES = 40;

test("the main conversation and two sub-agents reading five long results at once: every request booked once, within the cap", { skip, timeout: 120_000 }, async (t) => {
  const capUsd = 30;
  const root = mkdtempSync(join(tmpdir(), "agentrun-claude-child-cap-"));
  const left = new Map([["main", FILES], ["CHILD-0", FILES], ["CHILD-1", FILES]]);
  const bills = [];
  const provider = await fakeAnthropic({
    usage: (request) => ({ input_tokens: Math.ceil(JSON.stringify(request.body).length / 4), output_tokens: OUTPUT }),
    reply: (request) => {
      const who = /CHILD-\d/.exec(JSON.stringify(request.messages[0]))?.[0] ?? "main";
      const first = !bills.some((bill) => bill.who === who);
      const summary = /Respond with TEXT ONLY/.test(JSON.stringify(request.messages.slice(-3)));
      bills.push({ who, summary, usd: price(MODEL, { input: Math.ceil(JSON.stringify(request.body).length / 4), output: OUTPUT }) });
      if (summary) return { text: `<summary>THE-SUMMARY of ${who}</summary>` };
      const n = Math.min(5, left.get(who));
      left.set(who, left.get(who) - n);
      const agents = who === "main" && first ? ["CHILD-0", "CHILD-1"].map((name) => ({ name: "Agent", input: { description: name, prompt: `${name} read the files`, subagent_type: "general-purpose", run_in_background: true } })) : [];
      const tools = [...agents, ...Array.from({ length: n }, () => ({ name: "mcp__hands__read", input: {} }))];
      return tools.length ? { tools } : { text: `${who} read all` };
    },
  });
  const read = { name: "read", replaySafe: true, run: async () => FILE };
  const specOf = () => () => ({
    adapter: claudeAgentAdapter({ model: MODEL, provider: { origin: provider.url, credential: () => "provider-secret" }, sessionsDir: root, price, subagents: { maxThreads: 4, maxDepth: 1 } }),
    session: { key: "root", label: "root", system: ["Answer briefly."], tools: hostTools({ read }), context: "fresh", contextWindow: 128_000 },
    input: "Read the files.",
    hooks: quiet,
    gate: () => "allow",
  });
  const ran = await capRun(t, { specOf, cap: specCap(capUsd), runCap: { capUsd: () => capUsd, modelOf: () => CAP }, ms: 100_000 })
    .finally(() => t.after(async () => {
      await provider.close();
      rmSync(root, { recursive: true, force: true });
    }));
  assert.equal(ran.row.state, "ended", JSON.stringify(ran.row));
  assert.deepEqual([...left.values()], [0, 0, 0], "every file was asked for");
  for (const who of ["CHILD-0", "CHILD-1"]) assert.ok(bills.some((bill) => bill.who === who && bill.summary), `${who} was summarised`);
  const spend = await spendOf(ran.store);
  const of = (who, only = () => true) => bills.filter((bill) => bill.who === who && only(bill)).length;
  t.diagnostic(`$${spend.spentUsd.toFixed(4)} on a $${capUsd} cap: ${[...left.keys()].map((who) => `${who} ${of(who)} requests, ${of(who, (bill) => bill.summary)} summaries`).join("; ")}`);
  const sorted = (figures) => figures.map((usd) => usd.toFixed(6)).toSorted();
  assert.deepEqual(sorted(spend.requests), sorted(bills.map(({ usd }) => usd)), "each request the provider billed is booked once at its own price");
  assert.ok(ran.asked.length >= bills.length && ran.asked.every(({ answer }) => answer.refuse !== undefined || answer.holdUsd <= capUsd), "each was held first, no hold past the cap");
  assert.ok(spend.spentUsd <= capUsd, `$${spend.spentUsd} booked on a $${capUsd} cap`);
});

test("a sub-agent stopped while its paid call runs: the call ends, what it used is booked once on the run, and nothing stays held", { skip, timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "agentrun-claude-child-paid-"));
  process.env.AGENTRUN_TEST_FAUX_MONID_WIND_DOWN_MS = "2000";
  t.after(() => delete process.env.AGENTRUN_TEST_FAUX_MONID_WIND_DOWN_MS);
  const bodies = [];
  const provider = await fakeAnthropic({
    reply: (request) => {
      const who = /CHILD-0/.test(JSON.stringify(request.messages[0])) ? "CHILD-0" : "main";
      const first = !bodies.some((one) => one.who === who);
      bodies.push({ who, text: JSON.stringify(request.messages) });
      if (!first) return { text: `${who} goes on` };
      return who === "main" ? { tools: [{ name: "Agent", input: { description: "one", prompt: "CHILD-0 look it up", subagent_type: "general-purpose", run_in_background: true } }] } : { tool: { name: "mcp__hands__lookup", input: {} } };
    },
  });
  const { tools: [monid] } = monidForClaim({ "monid:faux/winds-down": { description: "A run monid winds down.", input: { type: "object" }, usd: 0.003 } }, { AGENTRUN_SERVE_FAUX: "1", AGENTRUN_SERVE_FAUX_MONID: new URL("./fixtures/faux-monid.mjs", import.meta.url).pathname, MONID_API_KEY: KEY }, () => localWorkspace(root));
  const lookup = { name: "lookup", replaySafe: false, run: async (_args, signal) => (await monid.call({ body: { name: "Ada" } }, { signal, attempt: 0 })).text };
  const adapter = claudeAgentAdapter({ model: MODEL, provider: { origin: provider.url, credential: () => "provider-secret" }, sessionsDir: root, price, attach: true, subagents: { maxThreads: 4, maxDepth: 1 } });
  let session;
  const specOf = () => () => ({
    adapter: { ...adapter, open: async (...args) => (session = await adapter.open(...args)) },
    session: { key: "root", label: "root", system: ["Answer briefly."], tools: hostTools({ lookup }), context: "fresh", contextWindow: 128_000 },
    input: "Look it up.",
    hooks: quiet,
    gate: () => "allow",
  });
  const from = monidCalls.length;
  const answers = [];
  let stoppedAt;
  const during = async () => {
    const id = () => /agentId: (\w+)/.exec(bodies.filter((one) => one.who === "main").at(-1)?.text ?? "")?.[1];
    for (const until = Date.now() + 60_000; !(id() && monidCalls.slice(from).some((call) => call.path === "/v1/run")); await new Promise((r) => setTimeout(r, 20))) assert.ok(Date.now() < until, "the paid call never went out");
    const client = session.attach({ send: (frame) => void answers.push(frame) }, { submit: async () => {}, interrupt: async () => {} });
    stoppedAt = Date.now();
    client.receive({ event: { type: "control_request", request_id: "stop", request: { subtype: "stop_task", task_id: id() } } });
  };
  const ran = await capRun(t, { specOf, during, runCap: { capUsd: () => 5, modelOf: () => CAP }, ms: 60_000 })
    .finally(() => t.after(async () => {
      await provider.close();
      rmSync(root, { recursive: true, force: true });
    }));
  assert.equal(ran.row.state, "ended", JSON.stringify(ran.row));
  assert.equal(answers.find((one) => one.message?.response?.request_id === "stop")?.message.response.subtype, "success", JSON.stringify(answers).slice(0, 600));
  assert.ok(Date.now() - stoppedAt < 30_000, "the run did not wait for the call's own end");
  const lines = (await runUsageOverStore(ran.store, "run-1")).lines;
  assert.deepEqual(lines.filter((line) => line.meter === "tools").map((line) => [line.charged_by, line.usd, line.billable, line.absorbed]), [["monid", 0.001, true, undefined]], JSON.stringify(lines));
  const paid = await recordsOf(ran.store, "paid-tools");
  assert.deepEqual(paid.map((record) => record.kind).toSorted(), ["runner.request", "runner.turn"], "one hold, one settle");
  assert.equal(paid.find((record) => record.kind === "runner.turn").data.usd, 0.001);
});

/** The records of run-1's session `key`. */
async function recordsOf(store, key) {
  const row = await store.runs.get("run-1");
  const harness = await Harness.open(store.journal({ runId: "run-1", runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
  try {
    return await journalSessions(harness, ctx, store).read(key);
  } finally {
    await harness.close(ctx);
  }
}

/** The run's spend as its records count it: its total, and each request's own figure. */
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
