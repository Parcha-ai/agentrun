// Synthetic notifications exercise real trigger ingestion, scheduling, tool policy and device dispatch.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { follow } from "./support.mjs";
import { firings } from "./trigger-support.mjs";
import { pairedBoard } from "./board-support.mjs";

const { Webhook } = createRequire(import.meta.url)("standardwebhooks");

async function setup(t) {
  const { api, baseUrl, board } = await pairedBoard(t);
  async function start(source, content) {
    const target = { kind: "start_run", agent_id: "responder", input: { content }, max_cost_usd: 0.5 };
    const res = await api("POST", "/triggers", { name: content, source, target });
    assert.equal(res.status, 201, res.body.error?.message);
    return res.body;
  }
  async function check(id, tool, clip) {
    const all = await firings(api, id, 1);
    assert.equal(all.length, 1);
    const [fired] = all;
    assert.equal(fired.status, "started", JSON.stringify(fired));
    const { last, rows } = await follow(api, fired.run_id, ["completed", "failed", "input_required", "cancelled"]);
    assert.equal(last.status, "completed", last.error?.message);
    const calls = rows.filter((r) => r.kind === "tool_result" && r.tool_name === "computer_wasm_run");
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.tool_status, "success", call.tool_result_preview);
    assert.ok(rows.some((r) => r.kind === "tool_use" && r.tool_name === "codemode" && r.tool_use_id === call.parent_tool_use_id));
    const receipt = JSON.parse(call.tool_result_preview);
    assert.equal(receipt.tool, tool);
    assert.equal(receipt.sequence, 1);
    assert.deepEqual(receipt.effects, [
      { kind: "led", value: 255 },
      ...[-45, 45, -45, 45, 0].map((value) => ({ kind: "pan", value })),
      { kind: "clip", value: clip },
    ]);
    assert.equal(receipt.effectsApplied, false);
    assert.equal((await api("GET", "/agents/responder/runs")).body.runs.length, 1);
  }
  return { api, baseUrl, start, check, board };
}

test("one signed mail notification makes one dance with the mail cue, even on redelivery", { timeout: 120_000 }, async (t) => {
  const { baseUrl, start, check } = await setup(t);
  const { id, signing_secret } = await start({ kind: "webhook" }, "Play the mail cue.");
  const body = JSON.stringify({ type: "email.received", message: "synthetic" });
  const now = Math.floor(Date.now() / 1000);
  const event = "msg_test";
  const signature = new Webhook(signing_secret).sign(event, new Date(now * 1000), body);
  function deliver(payload) {
    return fetch(baseUrl + "/hooks/" + id, { method: "POST", body: payload, headers: {
      "content-type": "application/json", "webhook-id": event, "webhook-timestamp": String(now), "webhook-signature": signature,
    } });
  }
  assert.equal((await deliver(body + " ")).status, 401);
  assert.equal((await deliver(body)).status, 202);
  const replay = await deliver(body);
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get("idempotent-replayed"), "true");
  await check(id, "mail", 1);
});

test("one paired double clap makes one dance and only on the subscribed computer", { timeout: 120_000 }, async (t) => {
  const { api, start, check, board } = await setup(t);
  const source = { kind: "device", event: "board.double_clap", computer: board.computer };
  const { id } = await start(source, "Dance once.");
  const event = { id: "ab".repeat(16), gap_ms: 450, peak: 2000 };
  board.arm();
  const result = await board.doubleClap(event);
  assert.equal(result.status, 202);
  assert.equal(result.body.firings.length, 1);
  await check(id, "clap", 2);
  const later = await start(source, "Dance on the next clap.");
  board.arm();
  await assert.rejects(board.doubleClap(event), /already used/i);
  assert.deepEqual(await firings(api, later.id, 0), []);
  assert.equal((await firings(api, id, 1)).length, 1);
  assert.equal((await api("GET", "/agents/responder/runs")).body.runs.length, 1);
});
