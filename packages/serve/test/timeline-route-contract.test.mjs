import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ServerResponse } from "node:http";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { KeptAnswers } from "../dist/kept-answers.js";
import { change, withChanges } from "./fixtures/timeline-changes.mjs";
import { timelineFrames } from "./fixtures/timeline-sse.mjs";
import { serve } from "./support.mjs";

const now = Date.UTC(2026, 6, 1);

async function start(t, ended) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const server = await serve(t, { runner: false, listerIdleMs: Infinity });
  const { store } = server;
  await store.agents.create({ id: "agent", name: "Agent" }, { id: "rev", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" },
    { body: { input: { message: "Go." }, title: "Timeline", place: { mode: "runner" } } });
  const claim = await store.claim("run", "writer", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const entry = async (kind, message) => ({ type: "entry", value: {
    id: await journal.mintId(), conversationId: 1, kind, model: [{ ...message, timestamp: now }],
  } });
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } },
    await entry("pi.user", { role: "user", content: "Go." }),
    await entry("pi.assistant", { role: "assistant", stopReason: "toolUse",
      content: [{ type: "toolCall", id: "c1", name: "web_fetch", arguments: { url: "https://example.test" } }] }),
    await entry("pi.tool-result", { role: "toolResult", toolCallId: "c1", toolName: "web_fetch",
      content: [{ type: "text", text: "OK" }], isError: false }),
    await entry("pi.assistant", { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] }),
  ], BACKGROUND_CONTEXT);
  if (ended) await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Done.", endedAt: now + 1_000 });
  return server;
}

function replay(server, last) {
  return fetch(server.baseUrl + "/runs/run/timeline?limit=1&after=99", {
    headers: { authorization: `Bearer ${server.token}`, accept: "text/event-stream", "last-event-id": last, "x-request-id": "timeline" },
  });
}

test("Last-Event-ID wins over after and a terminal replay drains every page before one end", async (t) => {
  const server = await start(t, true);
  const caps = await server.api("GET", "/capabilities");
  assert.equal(caps.body.limits.timeline_max_wait_ms, 25_000);
  assert.equal(caps.body.limits.timeline_page_rows, 500);
  const read = t.mock.method(KeptAnswers.prototype, "read");
  const first = await server.api("GET", "/runs/run/timeline?limit=1");
  assert.equal(change(first.body.next_after, now), 1782864000000002);
  const response = await replay(server, String(first.body.next_after));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const bytes = withChanges(await response.text(), now);
  const frames = bytes.split("\n\n");
  assert.deepEqual(frames.splice(-2), ['event: end\ndata: {"reason":"terminal"}', ""]);
  assert.equal(frames.length, 4);
  const kinds = ["tool_use", "tool_result", "final_answer", "usage"];
  const ids = [1782864000000003, 1782864000000004, 1782864000000005, 1782864000000007];
  for (const [i, frame] of frames.entries()) {
    const prefix = `event: rows\nid: ${ids[i]}\ndata: `;
    assert.ok(frame.startsWith(prefix), kinds[i]);
    const page = JSON.parse(frame.slice(prefix.length));
    assert.deepEqual(page.rows.map((row) => row.kind), [kinds[i]]);
    assert.equal(page.has_more, i < 3);
    assert.equal(page.final, true);
  }
  assert.equal(createHash("sha256").update(bytes).digest("hex"), "72458f897eaace1f918d4cbbaeb6cccba7f38728fce2c3f61e54afba2274ae8c");

  const bad = await replay(server, "bad");
  assert.equal(bad.status, 400);
  assert.equal(await bad.text(),
    '{"error":{"code":"bad_request","message":"Last-Event-ID is a change number","retryable":false,"request_id":"timeline"}}');

  // A kept page distinguishes calls=whole, but a final answer never needs to wait.
  const page = (query) => server.api("GET", "/runs/run/timeline?limit=5" + query);
  const plain = await page("");
  const whole = await page("&calls=whole");
  assert.equal(Object.hasOwn(plain.body.rows[1], "tool_input"), false);
  assert.deepEqual(whole.body.rows[1].tool_input, { url: "https://example.test" });
  assert.deepEqual((await page("&wait_ms=100")).body, plain.body);
  // The stream asks for each of its pages the way a plain read of that page does.
  const asked = (key) => key.replace(/\d{2,}/, (after) => String(change(Number(after), now)));
  assert.deepEqual(read.mock.calls.map(({ arguments: [, key] }) => asked(key)), [
    "timeline 0 1 false",
    ...[1782864000000002, ...ids.slice(0, 3)].map((after) => `timeline ${after} 1 false`),
    "timeline 0 5 false", "timeline 0 5 true", "timeline 0 5 false",
  ]);
});

test("aborting a live stream ends the response and clears its heartbeat", { timeout: 15_000 }, async (t) => {
  const server = await start(t, false);
  const intervals = t.mock.method(globalThis, "setInterval");
  const clears = t.mock.method(globalThis, "clearInterval");
  // Observe the server's finally block. The client's abort alone cannot tell us it ran.
  const ended = Promise.withResolvers();
  const end = ServerResponse.prototype.end;
  t.mock.method(ServerResponse.prototype, "end", function (...args) {
    const result = end.apply(this, args);
    if (this.req.url.startsWith("/v2/runs/run/timeline")) ended.resolve();
    return result;
  });
  const abort = new AbortController();
  const stream = timelineFrames(server, "run", abort.signal);
  const first = await stream.next();
  const next = stream.next();
  abort.abort();
  await assert.rejects(next, { name: "AbortError" });
  assert.equal(first.value.event, "rows");
  assert.equal(first.value.data.final, false);
  await ended.promise;
  const beats = intervals.mock.calls.filter((call) => call.arguments[1] === 15_000);
  assert.equal(beats.length, 1);
  const cleared = clears.mock.calls.filter((call) => call.arguments[0] === beats[0].result);
  if (!cleared.length) clearInterval(beats[0].result);
  assert.equal(cleared.length, 1);
});
