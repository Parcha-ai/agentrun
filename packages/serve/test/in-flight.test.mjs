// What a run waits on: its model requests sent and not answered, read from the booking's records in its
// journal, and its tool calls made and not returned, read from its Timeline rows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decidingNow, decisionPlaces, inFlightOf, modelsInFlight, placesShown, toolsInFlight } from "../dist/in-flight.js";

const request = (conversationId, turn, data = {}) => ({ kind: "runner.request", conversationId, data: { turn, model: "ollama/inkling-2-mini", at: `2026-11-23T22:4${turn}:00.000Z`, ...data } });
const answered = (conversationId, turn) => ({ kind: "runner.turn", conversationId, data: { turn, usd: 0 } });

test("a model request is in flight until its turn is recorded, in its own session's conversation", () => {
  const entries = [request(7, 1), answered(7, 1), request(7, 2, { inputTokensMax: 17355 }), request(9, 1)];
  assert.deepEqual(modelsInFlight(entries), [
    { kind: "model", name: "ollama/inkling-2-mini", started_at: "2026-11-23T22:42:00.000Z", input_tokens_max: 17355 },
    { kind: "model", name: "ollama/inkling-2-mini", started_at: "2026-11-23T22:41:00.000Z" },
  ], "session 9's first turn is not session 7's");
});

test("a paid tool's charge is no model request; a tool's own model request says its tool", () => {
  const entries = [request(3, 1, { model: "paid:web_fetch", paid: true }), request(4, 1, { host: "web_search" })];
  assert.deepEqual(modelsInFlight(entries).map((f) => [f.name, f.for_tool]), [["ollama/inkling-2-mini", "web_search"]]);
});

// A workflow decision is booked under its receipt's id (run-cap.ts: `decision:<id>`), a sha256 of what it asks: no model.
const RECEIPT = "9f2c4e7a1b3d5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8";
const OTHER = "0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9";

test("a decision in flight is a decision, where the run asks it, never its receipt id", () => {
  const entries = [request(5, 1, { model: `decision:${RECEIPT}`, inputTokensMax: 120 }), request(6, 1, { model: `decision:${OTHER}` })];
  // Where the run's saved progress says each is asked (decisionPlaces): the second item of a map, and none for the other.
  const flying = modelsInFlight(entries, new Map([[RECEIPT, "/root/steps/0/items/1/body"]]));
  assert.deepEqual(flying, [
    { kind: "model", name: "decision", execution_path: "/root/steps/0/items/1/body", started_at: "2026-11-23T22:41:00.000Z", input_tokens_max: 120 },
    { kind: "model", name: "decision", started_at: "2026-11-23T22:41:00.000Z" },
  ]);
  assert.doesNotMatch(JSON.stringify(modelsInFlight(entries)), /[0-9a-f]{64}/, "with nothing to place them, no id either");
});

test("where each decision is asked: its saved progress's requests still asked, by id; an answered one is none", () => {
  const pin = { decisions: {
    "/root/steps/0/items/1/body": { [RECEIPT]: { record: "decision_request", decision_id: RECEIPT, kind: "judge", label: "check", status: "requested" } },
    "/root/steps/0/items/0/body": { [OTHER]: { record: "decision_request", decision_id: OTHER, kind: "judge", label: "check", status: "answered" } },
  } };
  assert.deepEqual([...decisionPlaces(pin)], [[RECEIPT, "/root/steps/0/items/1/body"]]);
  assert.deepEqual([...decisionPlaces({})], []);
  assert.equal(decidingNow([request(5, 1, { model: `decision:${RECEIPT}` })]), true);
  assert.equal(decidingNow([request(5, 1, { model: `decision:${RECEIPT}` }), answered(5, 1), request(7, 1)]), false, "answered, and the run's own model request is none");
});

test("a place the run's cut would change is not given, and a run withheld places none", () => {
  // A route's branch is named by the workflow's author, and a name can be a value the server keeps secret.
  const places = new Map([[RECEIPT, "/root/branches/open/body"], [OTHER, "/root/branches/route-branch-held-7f3c9a/body"]]);
  assert.deepEqual([...placesShown(places, { values: ["route-branch-held-7f3c9a"] })], [[RECEIPT, "/root/branches/open/body"]]);
  assert.deepEqual([...placesShown(places, { values: [] })], [...places]);
  assert.equal(placesShown(places, "unreadable"), undefined);
});

test("a request recorded before requests were stamped is in flight with no start", () => {
  assert.deepEqual(modelsInFlight([{ kind: "runner.request", conversationId: 1, data: { turn: 1, model: "m" } }]), [{ kind: "model", name: "m", started_at: null }]);
});

test("a tool call is in flight until its result row; both kinds oldest first, and a key that changes when either does", () => {
  const rows = [
    { kind: "tool_use", tool_name: "web_fetch", tool_use_id: "a", timestamp: "2026-11-23T22:48:35.000Z" },
    { kind: "tool_use", tool_name: "bash", tool_use_id: "b", timestamp: "2026-11-23T22:48:30.000Z" },
    { kind: "tool_result", tool_name: "bash", tool_use_id: "b", timestamp: "2026-11-23T22:48:31.000Z" },
  ];
  const tools = toolsInFlight(rows);
  assert.deepEqual(tools, [{ kind: "tool", name: "web_fetch", started_at: "2026-11-23T22:48:35.000Z", tool_use_id: "a" }]);
  const both = inFlightOf(modelsInFlight([request(1, 1)]), tools);
  assert.deepEqual(both.list.map((f) => f.name), ["ollama/inkling-2-mini", "web_fetch"]);
  assert.notEqual(both.key, inFlightOf([], tools).key);
  assert.equal(inFlightOf([], []).key, "");
});

test("a tool call's result ends only the call of its own conversation: two sessions may number their calls alike", () => {
  const rows = [
    { kind: "tool_use", tool_name: "read_file", tool_use_id: "1", conversation_id: 2, timestamp: "2026-11-23T22:48:30.000Z" },
    { kind: "tool_result", tool_name: "read_file", tool_use_id: "1", conversation_id: 2, timestamp: "2026-11-23T22:48:31.000Z" },
    { kind: "tool_use", tool_name: "bash", tool_use_id: "1", conversation_id: 3, timestamp: "2026-11-23T22:48:32.000Z" },
  ];
  assert.deepEqual(toolsInFlight(rows), [{ kind: "tool", name: "bash", started_at: "2026-11-23T22:48:32.000Z", tool_use_id: "1" }]);
});
