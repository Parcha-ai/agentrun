// A whole run on the claude-agent adapter, its transcript as Claude Code writes it: a record to each block of a message,
// under the message's one id. A value the runner holds that the message says over two blocks is in neither record of the
// run's journal. The scripted Agent SDK stands in for the CLI: no key, no network. The value is made here.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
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

const KEY = ["not-a-secret", "records", randomBytes(12).toString("hex")].join("-");
const { heldRedactor, secretRedactor } = await import("../dist/runner/redact.js");
const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { journalSessions } = await import("../dist/runner/sessions.js");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
process.env.AGENTRUN_CLAUDE_AGENT_STANDIN = "1";
after(closeOpenSessions);

/** `q`, a scripted query, whose answer is said as two blocks of one message, KEY over them, no call between. */
function twoBlocks(q, said) {
  async function* blocks() {
    for (;;) {
      const { done, value } = await q.next();
      if (done) return;
      if (value.type !== "assistant" || value.message?.content?.[0]?.type !== "text") {
        yield value;
        continue;
      }
      said.blocks++;
      for (const text of [`It is ${KEY.slice(0, 20)}`, `${KEY.slice(20)} as said.`]) yield { ...value, message: { ...value.message, id: "msg_1", content: [{ type: "text", text }] } };
    }
  }
  const all = blocks();
  return new Proxy(q, {
    get(target, name) {
      if (name === "next" || name === "return" || name === "throw") return all[name].bind(all);
      if (name === Symbol.asyncIterator) return () => all;
      return typeof target[name] === "function" ? target[name].bind(target) : target[name];
    },
  });
}

/** The scripted SDK, whose CLI mirrors its last answer as two records of one message, KEY said over them. */
function twoRecords(mirrored) {
  const inner = fakeSdk({ mirrorLagMs: 10, script: () => undefined, reply: () => "done" });
  return {
    ...inner,
    query(params) {
      const store = params.options.sessionStore;
      const append = (key, entries) =>
        store.append(key, entries.flatMap((entry) => {
          if (entry.type !== "assistant" || entry.message?.content?.[0]?.type !== "text") return [entry];
          mirrored.count++;
          const record = (uuid, text) => ({ ...entry, uuid, message: { ...entry.message, id: "msg_1", content: [{ type: "text", text }] } });
          return [record(`${entry.uuid}-a`, `It is ${KEY.slice(0, 20)}`), record(entry.uuid, `${KEY.slice(20)} as said.`)];
        }));
      const sessionStore = new Proxy(store, { get: (target, name) => (name === "append" ? append : typeof target[name] === "function" ? target[name].bind(target) : target[name]) });
      return twoBlocks(inner.query({ ...params, options: { ...params.options, sessionStore } }), mirrored);
    },
  };
}

test("a run's journal holds neither part of a value said over two blocks of one message: in the CLI's transcript, a record to each, and in the run's own, which puts the two together with an empty line", { timeout: 90_000 }, async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "claude-records-run-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "R" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const mirrored = { count: 0, blocks: 0 };
  const harness = await productionCliHarness("claude-agent", { model: MODEL, sessionsDir: dir, fetch: scriptedOrigin([{ say: "done" }], []), price: () => 0, sdk: twoRecords(mirrored) });
  t.after(() => harness.close());
  const redact = heldRedactor(secretRedactor([]));
  redact.hold([KEY]);
  const loop = createAdapterLoop(
    async () => ({
      adapter: harness.adapter,
      facts: claudeFacts,
      record: harness.record,
      session: { key: "root", label: "root", system: ["Go."], tools: [], context: "fresh" },
      input: "Read the whole repository.",
      runCap: { capUsd: () => undefined, modelOf: () => undefined },
      hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
      gate: () => "allow",
    }),
    { restartLimit: MAX_RESTARTS },
  );
  runner = startRunner({ store, createLoop: loop, name: "runner-a", redact, leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 });
  const deadline = Date.now() + 60_000;
  let row;
  for (;;) {
    row = await server.runs.get("run-1");
    if (row.state !== "queued" && row.state !== "running" && row.runner === null) break;
    assert.ok(Date.now() < deadline, `the run did not end: ${row.state}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const reader = await Harness.open(store.journal({ runId: "run-1", runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
  try {
    const records = (await journalSessions(reader, ctx, store).read("root")).map((record) => record.data);
    const journal = JSON.stringify(records);
    const own = records.flatMap((data) => Object.values(data?.input?.streams ?? {}).flatMap((stream) => (stream.entries ?? []).map((entry) => entry.data))).filter((entry) => entry?.type === "message" && entry.role === "assistant");
    assert.ok(mirrored.blocks > 0 && own.length > 0, "the run's own entry of the answer is there");
    for (const { text } of own) assert.match(text, /^It is \[redacted\][^]* as said\.$/);
    assert.ok(mirrored.count > 0, "the message was mirrored");
    assert.ok(journal.includes("It is [redacted]") && journal.includes("[redacted] as said."), "both records are there, covered");
    assert.ok(!journal.includes(KEY.slice(0, 20)) && !journal.includes(KEY.slice(20)), "no part of the value");
  } finally {
    await reader.close?.(ctx);
  }
});
