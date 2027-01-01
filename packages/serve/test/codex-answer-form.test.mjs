import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { codexAdapter } from "@parcha/agentrun-harness-codex";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { outputContract } from "../dist/answer-json.js";
import { systemPrompt } from "../dist/runner/system-prompt.js";

test("Codex places the lead's instructions directly before the run's output contract", async (t) => {
  process.env.AGENTRUN_CODEX_STANDIN = "1";
  const dir = mkdtempSync(join(tmpdir(), "codex-answer-form-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const frames = join(dir, "frames.jsonl");
  const standIn = fileURLToPath(new URL("../../run-adapters-codex/test/fake-app-server.mjs", import.meta.url));
  const adapter = codexAdapter({
    model: "gpt-5.5",
    provider: { origin: "https://provider.invalid", credential: () => "unused" },
    sessionsDir: join(dir, "sessions"),
    subagents: {},
    standIn: { command: process.execPath, args: [standIn], env: { FAKE_CODEX_FRAMES: frames } },
  });
  const outputSchema = { type: "number" };
  const system = systemPrompt({ environment: "ENV", instructions: "Count the items.", outputSchema });
  const session = await adapter.open({ key: "count", label: "count", system, tools: [], context: "fresh" }, {
    writer: await memorySessionStore().open("count"),
    signal: new AbortController().signal,
    models: { beforeRequest: async () => {}, afterRequest: async () => {} },
    onEvent: () => {},
  });
  try {
    await session.send("Count these items.");
    assert.equal((await session.turnEnd()).status, "completed");
  } finally {
    await session.close();
  }
  const received = readFileSync(frames, "utf8").trim().split("\n").map((line) => JSON.parse(line).frame);
  const start = received.find((frame) => frame.method === "thread/start");
  const lead = "Only the lead must use the following format for the run's final answer. If you are a sub-agent, answer your lead in plain words.";
  assert.ok(start.params.developerInstructions.includes(`${lead}\n\n${outputContract(outputSchema)}`), "lead guidance must immediately precede outputContract");
});
