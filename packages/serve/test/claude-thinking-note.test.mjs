// A request whose earlier host note is gone, on the pinned Claude CLI under a run's spend cap: the real loop, cap, note
// and booking; the provider is a local fake that, as Anthropic documents its prefix check, refuses a thinking block whose
// system, tools or earlier messages changed after it was made. No network.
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
import { quiet, sleep, specCap, STEADY } from "./adapter-pi-cap-support.mjs";
import { hostTools } from "./conformance-pi-adapter.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
const { journalSessions } = await import("../dist/runner/sessions.js");
const { sendCommand } = await import("../dist/runner/commands.js");

const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === "1";
let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }
const skip = problem && !required ? problem : false;

const OPUS = "claude-opus-5-6";
const RATE = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
const OPUS_CAP = Object.freeze({ id: OPUS, api: "anthropic-messages", price: RATE, outputCeiling: 32_000 });
const price = (_model, u) => ((u.input ?? 0) * RATE.input + (u.output ?? 0) * RATE.output + (u.cacheRead ?? 0) * RATE.cacheRead + (u.cacheWrite ?? 0) * RATE.cacheWrite) / 1e6;
const NOTE = "AgentRun server note:";

/** A request's content as the provider compares it: parsed, its cache markers left out, a string as one text block. */
const content = (value) => JSON.stringify(typeof value === "string" ? [{ type: "text", text: value }] : value, (key, v) => (key === "cache_control" ? undefined : v));
const prefixOf = (body) => ({ system: content(body.system ?? []), tools: content(body.tools ?? []), messages: body.messages.map((m) => `${m.role} ${content(m.content)}`) });
/** What differs before the first thinking block that fails the check, or undefined. */
function failedCheck(body, made) {
  for (const [i, message] of body.messages.entries()) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const [j, block] of message.content.entries()) {
      const was = block.type === "thinking" ? made.get(block.signature) : undefined;
      if (!was) continue;
      const now = prefixOf({ ...body, messages: body.messages.slice(0, i) });
      const at = now.system !== was.system ? "system" : now.tools !== was.tools ? "tools" : was.messages.findIndex((m, k) => m !== now.messages[k]);
      if (at !== -1 || now.messages.length !== was.messages.length) return { path: `messages.${i}.content.${j}`, at, was: was.messages[at], now: now.messages[at] };
    }
  }
}
/** The documentation's words ("Fix a thinking block bound to a different conversation"). */
const boundWords = (path) => `${path}: Invalid \`signature\` in \`thinking\` block. The block is bound to a different conversation. Remove the block, or set \`thinking.block_binding.prefix_mismatch_behavior\` to "drop_block".`;

/** One request as the row reads it. */
const shape = (request) => ({
  status: request.status,
  note: JSON.stringify(request.messages).includes(NOTE),
  thinking: request.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === "thinking" || b.type === "redacted_thinking").length,
  roles: request.messages.map((m) => m.role).join(","),
  beta: request.headers["anthropic-beta"],
  binding: request.body.thinking,
  max: request.body.max_tokens,
});

/** `store` with a person's stop sent, and given time to land, while the admission of request `turn` is being written: the
 *  refusal is in, and the second try has not left. */
function stopAtAdmission(store, turn, stop, held) {
  const admits = new RegExp(`"runner\\.request"[^}]*"turn":${turn}\\b`);
  const journal = (claim) => new Proxy(store.journal(claim), {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== "commit") return typeof value === "function" ? value.bind(target) : value;
      return async (batches, ...rest) => {
        if (!held.length && admits.test(JSON.stringify(batches))) {
          held.push(true);
          await stop();
          await sleep(500);
        }
        return value.call(target, batches, ...rest);
      };
    },
  });
  return new Proxy(store, { get: (target, key) => (key === "journal" ? journal : typeof target[key] === "function" ? target[key].bind(target) : target[key]) });
}

/** A capped run of one tool call: request 1 answers with thinking and a call, the next with words. `thinking`: the
 *  block's text. `capUsd`; `firstOutput`: the output tokens request 1 is billed. `stopAt`: a person's stop while the tool
 *  runs ("tool") or after the refusal and before the second try leaves ("retry"). `handover`: the first runner lets the run go while the
 *  tool runs ("tool") or while the second request is open ("request"), and a second takes it up. */
async function play(t, { thinking = "I should read the file first.", capUsd = 0.3, firstOutput = 200, stopAt, handover, result = "hello" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agentrun-claude-note-"));
  const made = new Map();
  const failed = [];
  let server, store, runner, person;
  const runners = [];
  t.after(async () => {
    for (const one of runners) await one.close().catch(() => {});
    await store?.close().catch(() => {});
    await server?.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  const provider = await fakeAnthropic({
    reply: async (request) => {
      const bad = failedCheck(request.body, made);
      if (bad) {
        failed.push(bad);
        return { error: { status: 400, type: "invalid_request_error", message: boundWords(bad.path) } };
      }
      if (handover === "request" && !person && request.messages.some((m) => m.role === "assistant")) {
        // Never answered by this runner: it lets the run go with the request open.
        person = runner.close();
        await person;
      }
      // The first answer of the turn: thinking and a tool call. Every later one: words.
      if (!request.messages.some((m) => m.role === "assistant")) {
        made.set(`sig_fake_${provider.requests.length}`, prefixOf(request.body));
        return { thinking, tool: { name: "mcp__hands__read", input: {} } };
      }
      return { text: "The file says hello." };
    },
    usage: (request) => ({ input_tokens: 2_000, output_tokens: request.messages.length < 3 ? firstOutput : 100 }),
  });
  t.after(() => provider.close());
  let reads = 0;
  const read = { name: "read", replaySafe: true, run: async (_args, signal) => {
    reads += 1;
    if (reads === 1 && stopAt === "tool") {
      await sendCommand(server, "run-1", { kind: "stop", body: {} });
      await new Promise((resolve) => { signal.addEventListener("abort", resolve, { once: true }); setTimeout(resolve, 10_000).unref(); });
    }
    if (reads === 1 && handover === "tool") {
      person = runner.close();
      await new Promise((resolve) => { signal.addEventListener("abort", resolve, { once: true }); setTimeout(resolve, 3_000).unref(); });
    }
    return result;
  } };
  server = await openSqliteStore({ dataDir: dir, role: "server" });
  store = await openSqliteStore({ dataDir: dir, role: "runner" });
  await server.agents.create({ id: "agent-1", name: "Cap" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const asked = [];
  const lines = [];
  const held = [];
  const start = (name) => {
    const loop = createAdapterLoop(async () => ({
      adapter: claudeAgentAdapter({ model: OPUS, provider: { origin: provider.url, credential: () => "provider-secret" }, sessionsDir: join(dir, name), price, log: (message, fields) => { if (/answered 400 was tried again/.test(message)) lines.push(fields); } }),
      session: { key: "root", label: "root", system: ["Answer briefly."], tools: hostTools({ read }), context: "fresh", contextWindow: 200_000 },
      input: "Read the file.",
      hooks: quiet,
      gate: () => "allow",
      cap: specCap(capUsd),
      runCap: { capUsd: () => capUsd, modelOf: () => OPUS_CAP, judged: (request, answer) => void asked.push({ noted: request.noted === true, refuse: answer.refuse, holdUsd: answer.holdUsd, max: answer.outputTokensMax, bound: request.inputTokensMax }) },
    }), { restartLimit: MAX_RESTARTS });
    const watched = stopAt === "retry" ? stopAtAdmission(store, 3, () => sendCommand(server, "run-1", { kind: "stop", body: {} }), held) : store;
    const one = startRunner({ store: watched, createLoop: loop, name, ...STEADY });
    runners.push(one);
    return one;
  };
  runner = start("runner-a");
  if (handover) {
    for (let i = 0; !person; i++) { assert.ok(i < 3_000, "the tool ran"); await sleep(20); }
    await person;
    start("runner-b");
  }
  let row;
  for (const from = Date.now(); ; await sleep(20)) {
    row = await server.runs.get("run-1");
    if (row.state !== "running" && row.state !== "queued" && row.runner === null) break;
    assert.ok(Date.now() - from < 60_000, `the run settles: ${JSON.stringify(row)}`);
  }
  const state = await store.runs.get("run-1");
  const harness = await Harness.open(store.journal({ runId: "run-1", runner: "test-reader", epoch: state.epoch, until: 0, from: state.state }), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
  let spend, entries;
  try {
    const sessions = journalSessions(harness, ctx, store);
    const [key] = await sessions.keys();
    const spent = sessionSpendOf(await sessions.read(key));
    spend = { total: spent.spentUsd, requests: spent.figures.map((f) => f.usd) };
    const root = await harness.root(ctx);
    entries = (await root.entries({ order: "ascending" }, 500, undefined, ctx)).items;
  } finally {
    await harness.close(ctx);
  }
  const sent = provider.messages();
  if (stopAt === "retry") assert.equal(held.length, 1, "the stop was sent at the second try's admission");
  const seen = { lines, state: row.state, summary: row.summary, sent: sent.map(shape), asked, spend, failed, entries };
  t.diagnostic(JSON.stringify({ state: seen.state, summary: seen.summary, sent: seen.sent, asked, spend, failed, lines }));
  return { ...seen, bodies: sent.map((r) => r.body) };
}

/** The note goes with the first request and not the second, which is refused; the CLI sends it again without its thinking,
 *  nothing else of the request's beta header or thinking setting changed; the refusal is booked at nothing and the run
 *  ends as any other. */
function refusedThenStripped(ran) {
  assert.ok(!/different conversation|signature/.test(JSON.stringify(ran.entries)), "nothing of the refusal is on the run's record");
  assert.deepEqual(ran.sent.map((s) => [s.status, s.note, s.thinking]), [[200, true, 0], [400, false, 1], [200, false, 0]]);
  assert.deepEqual([ran.sent[2].beta, ran.sent[2].binding, ran.sent[2].roles], [ran.sent[1].beta, ran.sent[1].binding, ran.sent[1].roles]);
  assert.deepEqual([ran.state, ran.summary, ran.spend.requests.length, ran.spend.requests[1]], ["ended", null, 3, 0]);
}

for (const [kind, thinking] of [["with text", "I should read the file first."], ["with empty text", ""]]) {
  test(`room under the cap, thinking ${kind}`, { skip, timeout: 120_000 }, async (t) => {
    const ran = await play(t, { thinking });
    refusedThenStripped(ran);
    assert.deepEqual(ran.lines, [{ status: 400, model: OPUS, triedAgain: true, noteBefore: true, session: "root" }]);
  });
  test(`a nearly used cap, thinking ${kind}`, { skip, timeout: 120_000 }, async (t) => {
    const ran = await play(t, { thinking, firstOutput: 11_000 });
    refusedThenStripped(ran);
    assert.ok(ran.sent[2].max < 3_000, "the second try is sent with what little the cap has room for");
  });
  test(`a stop while the tool runs, thinking ${kind}`, { skip, timeout: 120_000 }, async (t) => {
    const ran = await play(t, { thinking, stopAt: "tool" });
    assert.deepEqual([ran.state, ran.summary, ran.sent.length, ran.spend.requests], ["stopped", "stopped by a person", 1, [0.012]]);
  });
  test(`a stop after the refusal, before the second try leaves, thinking ${kind}`, { skip, timeout: 120_000 }, async (t) => {
    const ran = await play(t, { thinking, stopAt: "retry" });
    assert.deepEqual([ran.state, ran.summary, ran.sent.map((s) => s.status), ran.spend.requests], ["stopped", "stopped by a person", [200, 400], [0.012, 0, 0]]);
  });
  test(`another runner takes the run up between the two, thinking ${kind}`, { skip, timeout: 120_000 }, async (t) => {
    const ran = await play(t, { thinking, handover: "tool" });
    refusedThenStripped(ran);
    // The note in the first message is all that differs: that the turn was interrupted is said at the conversation's end.
    // The second runner's proxy never sent the note, so the line says none came before.
    assert.equal(ran.failed[0].at, 0);
    assert.doesNotMatch(JSON.stringify(ran.bodies[1].system), /\[Recovery\]/);
    assert.match(JSON.stringify(ran.bodies[1].messages.findLast((m) => m.role === "user")), /\[Recovery\]/);
    assert.doesNotMatch(JSON.stringify(ran.entries), /\[Recovery\]|system-reminder/, "the run's record says nothing of it");
    assert.deepEqual(ran.lines.map((line) => line.noteBefore), [false]);
  });
}
test("the bound on a large result, the run taken up by another runner with its next request open: the same bytes", { skip, timeout: 120_000 }, async (t) => {
  const ran = await play(t, { capUsd: 50, handover: "request", result: "word ".repeat(80_000) });
  const results = ran.bodies.flatMap((body) => body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === "tool_result").map((b) => JSON.stringify(b.content)));
  t.diagnostic(JSON.stringify({ carried: results.length, lengths: results.map((r) => r.length) }));
  assert.ok(results.length >= 2 && results[0].length < 400_000);
  assert.equal(new Set(results).size, 1);
  // No note on this run, and nothing before the block differs, so none is refused.
  assert.deepEqual(ran.sent.map((s) => [s.status, s.note]), [[200, false], [200, false], [200, false]]);
  assert.deepEqual(ran.failed, []);
});
test("a cap far from reached: no note, and nothing is refused", { skip, timeout: 120_000 }, async (t) => {
  const ran = await play(t, { capUsd: 50 });
  assert.deepEqual(ran.sent.map((s) => [s.status, s.note]), ran.sent.map(() => [200, false]));
});
