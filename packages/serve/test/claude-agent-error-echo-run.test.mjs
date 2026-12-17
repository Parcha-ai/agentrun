// A whole run through serve's runner with the claude-agent adapter (the production CLI harness, its stand-in CLI on the
// scripted Agent SDK), where the CLI says an answer of its own (model `<synthetic>`) before its error result. After the
// run ends: what its usage reads, and how many times the CLI's words are in the journal. The CLI's echo of its own
// error is said once (as the error), a run that only failed locally reads $0 known, and a booked call keeps its figure.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { facts as claudeFacts } from "@parcha/agentrun-harness-claude/facts";
import { fakeSdk } from "@parcha/agentrun-harness-claude/testing";
import { closeOpenSessions, MODEL } from "./conformance-claude-agent.mjs";
import { scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { productionCliHarness } from "./production-cli-adapter.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { journalSessions } = await import("../dist/runner/sessions.js");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
const { runUsageOverStore } = await import("../dist/run-usage.js");
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
after(closeOpenSessions);
process.env.AGENTRUN_CLAUDE_AGENT_STANDIN = "1";
const TOO_LONG = "Prompt is too long";
const API_ERROR = "API Error: 500 upstream";
const WORDS = /Prompt is too long|No response requested\.|Reading the files now\.|API Error: 500 upstream/g;

/** The fake SDK, with `plan` said in place of the model's first message (after the first tool result when
 *  `afterToolResult`): `syn` an answer the CLI made itself, `stream` a real streamed answer, `result` an error result. */
function scripted(plan, opts = {}) {
  const inner = fakeSdk({ mirrorLagMs: 10, script: opts.script ?? (() => undefined), reply: () => "done" });
  const id = (prefix) => `${prefix}${Math.random().toString(36).slice(2, 8)}`;
  return {
    ...inner,
    query(params) {
      const q = inner.query(params);
      let sessionId = params.options?.resume ?? params.options?.sessionId ?? "s";
      let replaced = false;
      let armed = !opts.afterToolResult;
      async function* gen() {
        for (;;) {
          const r = await q.next();
          if (r.done) return;
          const m = r.value;
          if (m?.session_id) sessionId = m.session_id;
          if (!armed && m.type === "user" && JSON.stringify(m.message ?? {}).includes("tool_result")) {
            armed = true;
            yield m;
            continue;
          }
          if (armed && !replaced && (m.type === "stream_event" || m.type === "assistant")) {
            replaced = true;
            for (const step of plan) {
              if (step.syn !== undefined) {
                const message = { id: id("msg_syn"), model: "<synthetic>", role: "assistant", content: [{ type: "text", text: step.syn }] };
                yield { type: "assistant", parent_tool_use_id: null, uuid: id("u"), session_id: sessionId, message };
              } else if (step.stream !== undefined) {
                const mid = id("msg_r");
                yield { type: "stream_event", parent_tool_use_id: null, session_id: sessionId, event: { type: "message_start", message: { id: mid, role: "assistant", content: [] } } };
                yield { type: "stream_event", parent_tool_use_id: null, session_id: sessionId, event: { type: "content_block_delta", delta: { type: "text_delta", text: step.stream } } };
                const message = { id: mid, model: MODEL, role: "assistant", content: [{ type: "text", text: step.stream }] };
                yield { type: "assistant", parent_tool_use_id: null, uuid: id("u"), session_id: sessionId, message };
              } else if (step.result !== undefined) {
                yield { type: "result", subtype: "success", is_error: true, result: step.result, session_id: sessionId, queued_turn_count: 0 };
              }
            }
            for (;;) {
              const n = await q.next();
              if (n.done) return;
            }
          }
          yield m;
        }
      }
      const it = gen();
      return new Proxy(q, {
        get(target, key) {
          if (key === "next" || key === "return" || key === "throw") return it[key].bind(it);
          if (key === Symbol.asyncIterator) return () => it;
          const v = target[key];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
    },
  };
}

const UNKNOWN = { usd: null, so_far_usd: 0, unpriced: 1 };

/** Runs one whole run; `plan` null is a plain answer. Returns its end state, usage, booked requests and the journal's
 *  mentions of the CLI's words (one string per record, the words joined by `+`). */
async function run(t, plan, { booked = false } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "claude-echo-run-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "E" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const upstream = [];
  let atBuild;
  const node = {
    name: "node",
    description: "A model node.",
    inputSchema: { type: "object", properties: {} },
    replay: "never",
    call: async () => {
      const models = await atBuild;
      await models.completeSimple(models.getModels()[0], { messages: [{ role: "user", content: "q", timestamp: Date.now() }] });
      return { text: "the node answered" };
    },
  };
  const callsNode = (text) => (text.includes("Read the whole repository.") ? "call node {}" : undefined);
  const sdk = plan
    ? scripted(plan, booked ? { afterToolResult: true, script: callsNode } : {})
    : fakeSdk({ mirrorLagMs: 10, script: () => undefined, reply: () => "done" });
  const harness = await productionCliHarness("claude-agent", {
    model: MODEL,
    sessionsDir: dir,
    fetch: scriptedOrigin([{ say: "the side answer" }], upstream),
    price: () => (booked ? 0.01 : 0),
    sdk,
  });
  t.after(() => harness.close());
  const loop = createAdapterLoop(
    async (_claim, r) => {
      atBuild = r.ledger?.models("learned_workflow");
      return {
        adapter: harness.adapter,
        facts: claudeFacts,
        record: harness.record,
        session: { key: "root", label: "root", system: ["Go."], tools: booked ? [node] : [], context: "fresh" },
        input: "Read the whole repository.",
        runCap: { capUsd: () => undefined, modelOf: () => undefined },
        hooks: quiet,
        gate: () => "allow",
      };
    },
    { restartLimit: MAX_RESTARTS },
  );
  runner = startRunner({ store, createLoop: loop, name: "runner-a", ...TIMING });
  const deadline = Date.now() + 60_000;
  let row;
  for (;;) {
    row = await server.runs.get("run-1");
    if (row.state !== "queued" && row.state !== "running" && row.runner === null) break;
    if (Date.now() > deadline) throw new Error(`the run did not end: ${JSON.stringify(row)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const usage = await runUsageOverStore(server, "run-1");
  const reader = await Harness.open(
    store.journal({ runId: "run-1", runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }),
    { models: createModels(), registry: createRegistry(), onReport: () => {} },
    ctx,
  );
  let mentions;
  try {
    const records = await journalSessions(reader, ctx, store).read("root");
    mentions = records.map((r) => (JSON.stringify(r.data).match(WORDS) ?? []).join("+")).filter(Boolean);
  } finally {
    await reader.close(ctx);
  }
  return { state: row.state, usage, requests: upstream.length, mentions };
}

test("a run the CLI failed locally says its error once and reads $0 known", { timeout: 120_000 }, async (t) => {
  const out = await run(t, [{ syn: TOO_LONG }, { result: TOO_LONG }]);
  assert.equal(out.state, "failed");
  assert.deepEqual(out.usage.total, { usd: 0 });
  assert.deepEqual(out.usage.lines, []);
  assert.equal(out.requests, 0);
  assert.deepEqual(out.mentions, [TOO_LONG]);
});

test("an answer the CLI made in other words is kept beside its error", { timeout: 120_000 }, async (t) => {
  const out = await run(t, [{ syn: "No response requested." }, { result: TOO_LONG }]);
  assert.equal(out.state, "failed");
  assert.deepEqual(out.usage.total, UNKNOWN);
  assert.deepEqual(out.mentions, [`No response requested.+${TOO_LONG}`]);
});

test("an answer one character off the error is kept", { timeout: 120_000 }, async (t) => {
  const out = await run(t, [{ syn: `${TOO_LONG}.` }, { result: TOO_LONG }]);
  assert.equal(out.state, "failed");
  assert.deepEqual(out.usage.total, UNKNOWN);
  assert.deepEqual(out.mentions, [`${TOO_LONG}+${TOO_LONG}`]);
});

test("the model's streamed words are kept and its cost stays unknown", { timeout: 120_000 }, async (t) => {
  const out = await run(t, [{ stream: "Reading the files now." }, { syn: TOO_LONG }, { result: TOO_LONG }]);
  assert.equal(out.state, "failed");
  assert.deepEqual(out.usage.total, UNKNOWN);
  assert.deepEqual(out.mentions, [`Reading the files now.+${TOO_LONG}`]);
});

test("a plain answer ends and its cost stays unknown (control)", { timeout: 120_000 }, async (t) => {
  const out = await run(t, null);
  assert.equal(out.state, "ended");
  assert.deepEqual(out.usage.total, UNKNOWN);
  assert.deepEqual(out.mentions, []);
});

for (const [name, words] of [
  ["the CLI's echo of its error", TOO_LONG],
  ["the CLI's echo of an API error", API_ERROR],
]) {
  test(`a booked paid call keeps its figure when ${name} follows`, { timeout: 120_000 }, async (t) => {
    const out = await run(t, [{ syn: words }, { result: words }], { booked: true });
    assert.equal(out.state, "failed");
    assert.equal(out.requests, 1);
    assert.deepEqual(out.usage.total, { usd: 0.01 });
    assert.equal(out.usage.lines.length, 1);
    assert.equal(out.usage.lines[0].usd, 0.01);
    assert.equal(out.usage.lines[0].requests, 1);
    assert.deepEqual(out.mentions, [words]);
  });
}
