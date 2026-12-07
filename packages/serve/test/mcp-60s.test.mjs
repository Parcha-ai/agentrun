// No MCP tool call stays silent for 60 s: a stock Claude Code cuts one there (unless its MCP_TOOL_TIMEOUT raises that), and
// /v2/mcp answers each call whole, with no progress. So every tools/call and tasks/* answers within the endpoint's
// answer time (55 s), a tool past it in words that name it and say how to read what it did; computers_start answers
// `starting` with an idempotency_key (one it made when none was given) once its start outlives 50 s, and a retry with
// that key moves the same start on and never starts a second computer; computers_list lists a start still on its way;
// computers_call never asks the computer to wait more than 50 s.
//
// The served cases run on --faux's desktops, claimed through the runner's seam (computers-held-fixture.mjs) with the claim
// held until the test lets it go, and the endpoint's times shortened (serve's mcpTiming), so nothing is rented.
import assert from "node:assert/strict";
import { test } from "node:test";
import { claimSeam, tableNow } from "./computers-held-fixture.mjs";
import { scratch, serve } from "./support.mjs";

const { computerTools, EXEC_MS } = await import("../dist/mcp-computers.js");
const { WAIT_MS } = await import("../dist/computer-exec.js");

const MINTED = /^mcp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A 2026-07-28 caller of the endpoint that declares no extension, as Claude Code is. */
function caller(server) {
  let id = 0;
  return async (name, args) => {
    const res = await fetch(`${server.baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${server.token}`, "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": name },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } } }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `${name}: ${text}`);
    const body = JSON.parse(text);
    assert.equal(body.error, undefined, `${name}: ${text}`);
    return body.result;
  };
}

/** A server whose claims wait until `open()`: a computer started on it stays on its way until then. */
async function slowServer(t, mcpTiming) {
  const seam = claimSeam(await scratch(t));
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  const claim = seam.computerForClaim;
  seam.computerForClaim = async (launch, store) => {
    await gate;
    return claim(launch, store);
  };
  const server = await serve(t, { mcpRouteTable: tableNow(), computerForClaim: seam.computerForClaim, mcpTiming });
  return { server, seam, open };
}

const opened = (seam) => Object.values(seam.opened).reduce((sum, n) => sum + n, 0);

/** computers_start with `args` again until its computer is up; a retry past the answer time (still_working) is retried. */
async function untilUp(tool, args) {
  for (const end = Date.now() + 60_000; Date.now() < end; await sleep(100)) {
    const again = await tool("computers_start", args);
    if (again.isError && again.structuredContent.error?.code === "still_working") continue;
    assert.equal(again.isError, undefined, JSON.stringify(again.structuredContent));
    if (again.structuredContent.state !== "starting") return again.structuredContent;
  }
  assert.fail(`computers_start ${JSON.stringify(args)} never came up`);
}

test("computers_start not up within its answer time answers starting with the idempotency_key it made; computers_list lists the start; a retry with that key moves the same start on and starts no second computer", { timeout: 120_000 }, async (t) => {
  const { server, seam, open } = await slowServer(t, { startMs: 1_500, stepMs: 200, pollMs: 50 });
  const tool = caller(server);
  const at = Date.now();
  const first = await tool("computers_start", { kind: "desktop" });
  assert.ok(Date.now() - at < 10_000, `answered after ${Date.now() - at} ms`);
  const starting = first.structuredContent;
  assert.equal(first.isError, undefined, JSON.stringify(starting));
  assert.equal(starting.state, "starting", JSON.stringify(starting));
  assert.equal(typeof starting.id, "string");
  assert.match(starting.idempotency_key, MINTED, "a key it made, answered");
  for (const words of ["computers_start", starting.idempotency_key, "computers_list"]) assert.ok(starting.next.includes(words), `its next says ${words}: ${starting.next}`);

  const listed = (await tool("computers_list", {})).structuredContent;
  assert.ok(listed.computers.some((one) => one.id === starting.id && one.state === "starting"), `listed starting: ${JSON.stringify(listed)}`);

  open();
  const up = await untilUp(tool, { kind: "desktop", idempotency_key: starting.idempotency_key });
  assert.equal(up.id, starting.id, "the same computer");
  const again = await untilUp(tool, { kind: "desktop", idempotency_key: starting.idempotency_key });
  assert.equal(again.id, starting.id);
  assert.equal(opened(seam), 1, "one computer, however many retries");
  const released = await tool("computers_release", { id: starting.id });
  assert.equal(released.structuredContent.released, true, JSON.stringify(released.structuredContent));
});

test("a tool past the endpoint's answer time is a tool error naming it, saying its work may still be going and how to read it: computers_list, or computers_start with the same idempotency_key; a retry with that key starts no second computer", { timeout: 120_000 }, async (t) => {
  const { server, seam, open } = await slowServer(t, { answerMs: 800, startMs: 60_000, stepMs: 200, pollMs: 50 });
  const tool = caller(server);
  const at = Date.now();
  const late = await tool("computers_start", { kind: "desktop", idempotency_key: "job-7" });
  assert.ok(Date.now() - at < 5_000, `answered after ${Date.now() - at} ms`);
  assert.equal(late.isError, true, JSON.stringify(late));
  const error = late.structuredContent.error;
  assert.equal(error.code, "still_working", JSON.stringify(error));
  for (const words of ["computers_start", "may still be going", "computers_list", 'idempotency_key "job-7"']) assert.ok(error.message.includes(words), `it says ${words}: ${error.message}`);

  const minted = (await tool("computers_start", { kind: "desktop" })).structuredContent.error;
  const key = /idempotency_key "(mcp-[^"]+)"/.exec(minted.message)?.[1];
  assert.match(key ?? "", MINTED, `the key it made, named: ${minted.message}`);

  open();
  const up = await untilUp(tool, { kind: "desktop", idempotency_key: "job-7" });
  const other = await untilUp(tool, { kind: "desktop", idempotency_key: key });
  assert.notEqual(up.id, other.id);
  assert.equal((await untilUp(tool, { kind: "desktop", idempotency_key: "job-7" })).id, up.id);
  assert.equal(opened(seam), 2, "one computer a key");
  for (const id of [up.id, other.id]) await tool("computers_release", { id });
});

/** computers_call over a scripted call route: each request kept, each answered `answer(request)`. */
function scripted(answer) {
  const sent = [];
  const context = {
    call: async (request) => {
      sent.push(request);
      return { status: 200, headers: {}, bytes: Buffer.from(JSON.stringify(answer(request))), tooBig: false };
    },
    tool: async () => ({}), client: {}, origin: "http://serve.test", version: "0", requestId: "req_test",
  };
  const tool = computerTools().find((one) => one.name === "computers_call");
  // An argument refused is answered by the endpoint (mcp.ts) as a 422 by field: the same here.
  const run = (args) => tool.run(args, context).catch((error) => {
    if (typeof error?.field !== "string") throw error;
    return { isError: true, structuredContent: { error: { code: "input_invalid", fields: [{ field: error.field, reason: error.reason, message: error.message }] } } };
  });
  return { sent, run };
}

test("computers_call asks the computer to wait 50 s at most: exec.run's default is 50 s and a longer timeoutMs is refused, pointing to computers_exec; a command stopped there says it was killed; process.wait and ui.act's expect are capped, saying so; input.actions longer than 50 s is refused", async () => {
  assert.equal(WAIT_MS, 50_000);
  assert.equal(EXEC_MS, WAIT_MS, "exec.run's default is the cap");

  const stopped = scripted(() => ({ ok: true, value: { exitCode: null, signal: "TERM", stdout: "", stderr: "", timedOut: true, truncated: false } }));
  const ran = await stopped.run({ id: "run-1", method: "exec.run", params: { argv: ["sleep", "90"] } });
  assert.equal(stopped.sent[0].body.params.timeoutMs, 50_000);
  for (const words of ["stopped at 50 s", "SIGTERM", "SIGKILL", "computers_exec"]) assert.ok(ran.structuredContent.note?.includes(words), `its note says ${words}: ${JSON.stringify(ran.structuredContent)}`);

  const long = scripted(() => assert.fail("nothing is sent"));
  const refused = await long.run({ id: "run-1", method: "exec.run", params: { argv: ["make"], timeoutMs: 60_000 } });
  assert.equal(refused.isError, true);
  assert.deepEqual(refused.structuredContent.error.fields.map((one) => one.field), ["params.timeoutMs"], JSON.stringify(refused.structuredContent));
  assert.ok(refused.structuredContent.error.fields[0].message.includes("computers_exec"), JSON.stringify(refused.structuredContent));
  assert.equal(long.sent.length, 0);

  const waited = scripted(() => ({ ok: true, value: { running: true, exitCode: null, signal: null } }));
  const wait = await waited.run({ id: "run-1", method: "process.wait", params: { id: "p1", timeoutMs: 600_000 } });
  assert.equal(waited.sent[0].body.params.timeoutMs, 50_000);
  assert.ok(wait.structuredContent.note?.includes("50000"), JSON.stringify(wait.structuredContent));
  const short = await waited.run({ id: "run-1", method: "process.wait", params: { id: "p1", timeoutMs: 20_000 } });
  assert.equal(waited.sent[1].body.params.timeoutMs, 20_000);
  assert.equal(short.structuredContent.note, undefined, "a wait under the cap is sent as asked");

  const acted = scripted(() => ({ ok: true, value: {} }));
  const act = await acted.run({ id: "run-1", method: "ui.act", params: { steps: [], expect: { text: "Done", timeoutMs: 60_000 } } });
  assert.equal(acted.sent[0].body.params.expect.timeoutMs, 50_000);
  assert.ok(act.structuredContent.note?.includes("50000"), JSON.stringify(act.structuredContent));

  const input = scripted(() => assert.fail("nothing is sent"));
  const batch = await input.run({ id: "run-1", method: "input.actions", params: { actions: [{ type: "wait", ms: 40_000 }, { type: "click", x: 1, y: 1 }, { type: "wait", ms: 20_000 }] } });
  assert.equal(batch.isError, true);
  assert.deepEqual(batch.structuredContent.error.fields.map((one) => one.field), ["params.actions"], JSON.stringify(batch.structuredContent));
  assert.equal(input.sent.length, 0);
});
