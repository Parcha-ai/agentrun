// Pair a virtual board through the same API as a Wi-Fi board. Only the model is scripted.
// Run a fault first to show that the device discards effects and can still run the dance.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runScript } from "../dist/runner/meta-tools.js";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { follow } from "./support.mjs";
import { pairedBoard } from "./board-support.mjs";

// Independent binary fixture for dance.wat with no debug names.
const DANCE = "AGFzbQEAAAABCgJgAn9/AGAAAX8CDgEFYm9hcmQEZW1pdAAAAwIBAQcHAQNydW4AAQoxAS8AQQFB/wEQAEECQVMQAEECQS0QAEECQVMQAEECQS0QAEECQQAQAEEDQQIQAEEBCw==";

test("the built-in dance example runs as a single JavaScript Code Mode call", async () => {
  const skill = readFileSync(new URL("../dist/workspace/kind-skills/board/SKILL.md", import.meta.url), "utf8");
  const script = /```javascript\n([\s\S]*?)\n```/.exec(skill)?.[1];
  assert.ok(script, "copyable Code Mode script");
  const calls = [];
  const out = await runScript(script, [{ name: "computer_wasm_run" }], {
    memo: async (_, value) => value,
    async call(name, args) {
      calls.push({ name, ...args });
      return { text: "receipt", fresh: true };
    },
  }, new AbortController().signal);
  assert.ok(!out.isError, out.text);
  const wat = readFileSync(new URL("../../../examples/board/dance.wat", import.meta.url), "utf8").trim();
  assert.deepEqual(calls, [{ name: "computer_wasm_run", tool: "dance", wat }]);
});

test("a paired virtual board receives one named Wasm call per Code Mode request and recovers after a trap", { timeout: 120_000 }, async (t) => {
  const { api } = await pairedBoard(t);
  async function request(content, expected) {
    const start = await api("POST", "/agents/responder/runs", { input: { content } });
    assert.equal(start.status, 202, JSON.stringify(start.body));
    const { last, rows } = await follow(api, start.body.run_id, ["completed", "failed", "input_required", "cancelled"]);
    assert.equal(last.status, "completed", JSON.stringify(rows));
    const parent = rows.find((r) => r.kind === "tool_use" && r.tool_name === "codemode");
    assert.ok(parent, JSON.stringify(rows));
    const calls = rows.filter((r) => r.kind === "tool_result" && r.tool_name === "computer_wasm_run");
    assert.equal(calls.length, 1, JSON.stringify(rows));
    assert.equal(calls[0].parent_tool_use_id, parent.tool_use_id);
    assert.equal(calls[0].tool_status, expected, calls[0].tool_result_preview);
    return JSON.parse(calls[0].tool_result_preview);
  }
  const stopped = await request("Stop before returning.", "failed");
  assert.equal(stopped.outcome, "rejected");
  assert.deepEqual(stopped.effects, []);
  assert.equal(stopped.effectsApplied, false);
  assert.equal(stopped.simulated, true, "a rejected simulated call must still identify the simulator");
  const dance = await request("Make the sandbox dance.", "success");
  assert.equal(dance.sequence, stopped.sequence + 1);
  assert.equal(dance.tool, "dance");
  assert.equal(dance.moduleSha256, createHash("sha256").update(Buffer.from(DANCE, "base64")).digest("hex"));
  assert.equal(dance.result, 1);
  assert.deepEqual(dance.effects, [
    { kind: "led", value: 255 },
    ...[-45, 45, -45, 45, 0].map((value) => ({ kind: "pan", value })),
    { kind: "clip", value: 2 },
  ]);
  assert.equal(dance.effectsApplied, false, "a simulation cannot confirm physical output");
  assert.equal(dance.simulated, true, "a successful simulated call must identify the simulator");
});
