// An MCP call's arguments leave as JSON, written by the MCP SDK's send after the call is marked as sending. Arguments
// nested so deeply that JSON.stringify runs out of stack there would throw after a priced or metered call's hold, with
// nothing sent, and be booked at its price: so a priced or metered call's arguments are checked before its hold, with
// nesting to spare (json-sendable.ts), and refused as the caller's when they can't be written.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { mcpGateway } from "../dist/mcp-gateway.js";
import { MCP_ARGS_TOO_DEEP } from "../dist/json-sendable.js";
import { keepText } from "../dist/runner/redact.js";
import { bookedIn } from "../dist/paid-calls.js";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";

const cap = await import("../../run-adapters/dist/kernel/cap/index.js");
const TOKEN = "mcp-token";
const PRICE = 0.05;

const deepObject = (levels) => {
  let value = "x";
  for (let i = 0; i < levels; i++) value = { a: value };
  return value;
};

/** A fake MCP server with one tool, `lookup`, priced by its owner at PRICE (`priced`) or not, and a gateway pinned to it.
 *  `call(args)`: one call on a fresh ledger, with what it booked and what the server received. */
async function setup(t, { priced = true } = {}) {
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  fake.tools.lookup = { description: "Look a record up.", input: { type: "object", properties: {} }, run: () => ({ content: [{ type: "text", text: "found" }] }) };
  const work = await mkdtemp(join(tmpdir(), "mcp-deep-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const gateway = mcpGateway({
    redact: keepText,
    pin: { records: { url: fake.url, tools: [{ name: "lookup", inputSchema: { type: "object" } }], ...(priced ? { prices: { lookup: PRICE } } : {}) } },
    credentials: { records: { url: fake.url, headers: { authorization: `Bearer ${TOKEN}` } } },
    work: () => work,
    commit: () => async () => {},
  });
  const received = () => fake.log.filter((one) => one.method === "tools/call" && one.tool === "lookup").length;
  let calls = 0;
  const call = async (args) => {
    const store = memorySessionStore();
    const tools = await cap.runCap({ sessions: store, capUsd: () => 1, now: () => 0, modelOf: () => undefined }).tools(await store.open(cap.TOOL_SESSION));
    const admits = [];
    const settles = [];
    const paid = { admit: (request) => (admits.push(request), tools.admit(request)), settle: (id, usd, options) => (settles.push(usd), tools.settle(id, usd, options)) };
    const callId = `c${(calls += 1)}`;
    const before = received();
    const result = await bookedIn({ call: callId, paid }, () => gateway.call("records", "lookup", args, { signal: new AbortController().signal, callId }));
    return { result, text: result.content.map((block) => block.text).join(""), admits, settles, spent: tools.spentUsd(), received: received() - before };
  };
  return { call };
}

test("a priced MCP call whose argument is nested 20,000 levels deep is refused as the caller's: nothing held, sent or booked", async (t) => {
  const { call } = await setup(t);
  const done = await call({ query: "ada", extra: deepObject(20_000) });
  assert.equal(done.text, `mcp:records/lookup was not sent: ${MCP_ARGS_TOO_DEEP}`);
  assert.equal(done.result.isError, true);
  assert.deepEqual([done.admits, done.settles, done.spent, done.received], [[], [], 0, 0], "nothing held, booked or received");
});

test("the deepest argument a priced MCP call's check lets through is sent and booked at its price; one level deeper is refused, unheld", async (t) => {
  const { call } = await setup(t);
  const refused = (done) => done.text.includes(MCP_ARGS_TOO_DEEP);
  // The deepest argument the check lets through moves with the stack, so it is found here, never written down.
  let most = 1;
  let least = 1 << 16;
  assert.equal(refused(await call({ extra: deepObject(most) })), false, "a shallow argument is sent");
  assert.equal(refused(await call({ extra: deepObject(least) })), true, "an argument 65,536 levels deep is refused");
  while (least - most > 1) {
    const levels = (most + least) >> 1;
    if (refused(await call({ extra: deepObject(levels) }))) least = levels;
    else most = levels;
  }
  const deepest = await call({ extra: deepObject(most) });
  assert.equal(deepest.received, 1, `the deepest argument passed (${most} levels) reached the server: ${deepest.text.slice(0, 300)}`);
  assert.equal(deepest.admits.length, 1, "held once");
  assert.deepEqual(deepest.settles, [PRICE], "booked at its price, as a call that left");
  const deeper = await call({ extra: deepObject(most + 1) });
  assert.equal(refused(deeper), true);
  assert.deepEqual([deeper.admits, deeper.settles, deeper.spent, deeper.received], [[], [], 0, 0], "one level deeper: nothing held, booked or received");
});

test("an unpriced MCP call whose argument is nested 20,000 levels deep fails as a tool error, booking nothing", async (t) => {
  const { call } = await setup(t, { priced: false });
  const done = await call({ query: "ada", extra: deepObject(20_000) });
  assert.equal(done.result.isError, true, done.text);
  assert.deepEqual([done.admits, done.settles, done.spent, done.received], [[], [], 0, 0]);
});
