// computers.start: a start waits by reading, never on one request. The start is sent with wait: false (202 at once), then
// GET /computers/held/{id} is read until the computer is up; no request outlives the client's timeoutMs, however long
// the server's walk over its providers takes. With wait: false it is the route's own answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentRun, AgentRunRefused, ComputerEnded } from "../dist/index.js";
import { listener } from "./helpers.mjs";

const JSON_TYPE = { "content-type": "application/json" };
const STARTING = { id: "walk-1", kind: "desktop", state: "starting", provider: "faux-dial", tried: [] };
const UP = { id: "attempt-2", provider: "faux-desktop", kind: "desktop", state: "waiting", until: "2026-12-07T01:00:00.000Z", image: null, gpu: null, run_status: "queued", tried: [{ provider: "faux-dial", run_id: "walk-1", outcome: "its computer was not up within 90 s", left: "nothing" }, { provider: "faux-desktop", run_id: "attempt-2", outcome: "up" }] };

/** A server whose start answers at once only with wait: false (one that waits is held, as a walk past the client's
 *  timeout would be), and whose GET of the walk reads `reads` in turn. */
async function heldServer(t, reads) {
  const held = [];
  let read = 0;
  const server = await listener(t, (req, res) => {
    if (req.method === "POST" && req.url === "/v2/computers/held") {
      if (JSON.parse(req.body.toString("utf8")).wait !== false) return void held.push(res);
      return [202, { ...JSON_TYPE, location: "/v2/computers/held/walk-1" }, JSON.stringify(STARTING)];
    }
    if (req.method === "GET" && req.url === "/v2/computers/held/walk-1") {
      const [status, body] = reads[Math.min(read++, reads.length - 1)];
      return [status, JSON_TYPE, JSON.stringify(body)];
    }
    return [404, JSON_TYPE, JSON.stringify({ error: { code: "not_found", message: "no route" } })];
  });
  t.after(() => held.forEach((res) => res.destroy()));
  return server;
}

test("computers.start sends wait: false and reads GET /computers/held/{id} until the computer is up: no request waits on the walk", { timeout: 60_000 }, async (t) => {
  const server = await heldServer(t, [[202, STARTING], [202, { ...STARTING, provider: "faux-desktop" }], [200, UP]]);
  const client = new AgentRun({ baseUrl: server.base, apiKey: "test-key", timeoutMs: 1_000, maxRetries: 0 });
  const up = await client.computers.start({ kind: "desktop" }, { "Idempotency-Key": "job-1" }, { pollMs: 10 });
  assert.deepEqual(up, UP);
  const [posted, ...reads] = server.requests;
  assert.deepEqual([posted.method, posted.url, JSON.parse(posted.body.toString("utf8")), posted.headers["idempotency-key"]], ["POST", "/v2/computers/held", { kind: "desktop", wait: false }, "job-1"]);
  assert.deepEqual(reads.map((one) => `${one.method} ${one.url}`), Array(3).fill("GET /v2/computers/held/walk-1"));
});

test("computers.start with wait: false is the route's answer, 202 and all; a start the server ends is thrown as its refusal", { timeout: 60_000 }, async (t) => {
  const refused = { error: { code: "computer_unavailable", message: "no provider started a desktop computer: faux-dial (failed)" } };
  const server = await heldServer(t, [[202, STARTING], [409, refused]]);
  const client = new AgentRun({ baseUrl: server.base, apiKey: "test-key", timeoutMs: 1_000, maxRetries: 0 });
  assert.deepEqual(await client.computers.start({ kind: "desktop", wait: false }), STARTING);
  assert.equal(server.requests.length, 1, "one POST, no read");
  await assert.rejects(client.computers.start({ kind: "desktop" }, undefined, { pollMs: 10 }), (error) => error instanceof AgentRunRefused && error.code === "computer_unavailable");
});

test("computers.start throws ComputerEnded for a computer its read finds already ended (its cap passed between reads, a retry onto one let go), never answers it as up", { timeout: 60_000 }, async (t) => {
  const ended = { ...UP, state: "ended", ended_by: "expired", until: null, run_status: "cancelled", processes: [] };
  const server = await heldServer(t, [[202, STARTING], [200, ended]]);
  const client = new AgentRun({ baseUrl: server.base, apiKey: "test-key", timeoutMs: 1_000, maxRetries: 0 });
  await assert.rejects(client.computers.start({ kind: "desktop" }, undefined, { pollMs: 10 }), (error) => {
    assert.ok(error instanceof ComputerEnded, String(error));
    assert.deepEqual([error.id, error.endedBy, error.kind], ["attempt-2", "expired", "refused"]);
    assert.match(error.message, /attempt-2 ended .*ended_by expired/);
    return true;
  });
  // A read of it as history is the route's own answer, ended and all.
  assert.equal((await client.computers.get("walk-1")).state, "ended");
});

test("computers.start stops reading when its signal aborts, the start left as it is", { timeout: 60_000 }, async (t) => {
  const server = await heldServer(t, [[202, STARTING]]);
  const client = new AgentRun({ baseUrl: server.base, apiKey: "test-key", timeoutMs: 1_000, maxRetries: 0 });
  const aborted = new AbortController();
  const started = client.computers.start({ kind: "desktop" }, undefined, { pollMs: 10, signal: aborted.signal });
  let settled = false;
  started.then(() => (settled = true), () => (settled = true));
  while (server.requests.length < 3 && !settled) await new Promise((resolve) => setTimeout(resolve, 5));
  aborted.abort(new Error("stop reading"));
  await assert.rejects(started, /stop reading/);
  const methods = server.requests.map((one) => one.method);
  assert.ok(methods.length >= 3 && methods[0] === "POST" && methods.slice(1).every((one) => one === "GET"), `the start, then reads: ${methods}`);
});
