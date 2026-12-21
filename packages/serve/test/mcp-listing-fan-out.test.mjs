// A request that lists many MCP servers takes a few of its workspace's listing checks at a time (mcp-listing-pool.ts
// inListingTurns): an agent that grants twelve servers, each listing checked in the listing worker, saves; two such saves
// at once both save, and a third, while they hold the workspace's checks, is refused as one to send again (429 with
// Retry-After, never a 422 or a 409), and sent again saves; an earlier revision of such an agent, with no pin, is pinned
// at its first run, and its first run while two such saves hold the workspace's checks is refused the same way, then
// pinned when sent again. Through the API with fake MCP servers on loopback. No key, no network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { raw } from "./store-target.mjs";
import { agent, retried, serve, withEnv } from "./support.mjs";

const { LISTINGS_AT_ONCE } = await import("../dist/mcp-listing-pool.js");

const SERVERS = 12;
const grants = Array.from({ length: SERVERS }, (_, at) => `mcp:s${at}/add`);
const settings = Object.fromEntries(grants.map((grant) => [grant, { permission: "allow" }]));

/** Strings of every escape the matcher reads through, about `bytes` of them: a listing whose check goes to the worker. */
function escapes(bytes) {
  const out = [];
  for (let i = 0, size = 0; size < bytes; i++) {
    const text = `{"k":"%41+\\x41\\u0041&#65;${i}"} 'a' "b"`;
    out.push(text);
    size += text.length + 1;
  }
  return out.join(" ");
}

/** The server with SERVERS fakes saved, each behind its own bearer token, each listing about 40 KiB. While `gate.closed`,
 *  every fake but s0 holds each request it is sent until `gate.opened`, `gate.held` of them at most: those past it pass. */
async function setup(t, gate = { closed: false, held: 0 }) {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serve(t, { runner: false });
  const padding = escapes(40 * 2 ** 10);
  for (let at = 0; at < SERVERS; at++) {
    const token = `not-a-secret-${randomBytes(12).toString("hex")}`;
    const hold = async () => {
      if (at === 0 || !gate.closed) return;
      if (++gate.held === gate.most) gate.closed = false;
      await gate.opened;
    };
    const fake = await startFakeMcp({ token, hold });
    t.after(() => fake.close());
    fake.tools.add.description = `Add two numbers. ${padding}`;
    const saved = await server.api("PUT", `/settings/mcp-servers/s${at}`, { url: fake.url, auth: { type: "bearer", token } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body).slice(0, 300));
  }
  return server;
}

const save = (api, id) => api("POST", "/agents", agent(id, { tools: grants, tool_settings: settings }));
const pinned = async (api, id) => Object.keys((await api("GET", `/agents/${id}`)).body.mcp_pin ?? {}).sort();
const all = Array.from({ length: SERVERS }, (_, at) => `s${at}`).sort();

test("an agent that grants twelve servers saves; two such saves at once both save, a third meanwhile is refused 429 with Retry-After and sent again saves", { timeout: 240_000 }, async (t) => {
  const { api } = await setup(t);
  const one = await retried(api)("POST", "/agents", agent("one", { tools: grants, tool_settings: settings }));
  assert.equal(one.status, 201, JSON.stringify(one.body).slice(0, 400));
  assert.deepEqual(await pinned(api, "one"), all);

  const a = save(api, "a");
  const b = save(api, "b");
  await new Promise((settle) => setTimeout(settle, 400));
  const c = await save(api, "c");
  const [savedA, savedB] = await Promise.all([a, b]);
  assert.equal(savedA.status, 201, JSON.stringify(savedA.body).slice(0, 400));
  assert.equal(savedB.status, 201, JSON.stringify(savedB.body).slice(0, 400));
  assert.equal(c.status, 429, JSON.stringify(c.body).slice(0, 400));
  assert.equal(c.body.error.code, "rate_limited");
  assert.equal(c.headers.get("retry-after"), "3");
  assert.equal(c.body.error.message, "This workspace already has 8 MCP server listings being checked, the most it can have at once: try again in 3 s.");
  assert.equal((await api("GET", "/agents/c")).status, 404, "nothing saved");
  const again = await retried(api)("POST", "/agents", agent("c", { tools: grants, tool_settings: settings }));
  assert.equal(again.status, 201, JSON.stringify(again.body).slice(0, 400));
  for (const id of ["a", "b", "c"]) assert.deepEqual(await pinned(api, id), all, id);
});

test("an earlier revision of an agent that grants twelve servers, with no pin, is pinned at its first run's start", { timeout: 240_000 }, async (t) => {
  const { api, data } = await setup(t);
  assert.equal((await retried(api)("POST", "/agents", agent("older", { tools: grants, tool_settings: settings }))).status, 201);
  const first = (await api("GET", "/agents/older")).body;
  const db = await raw(join(data, "store.sqlite"), { timeout: 10_000 });
  try {
    await db.run("UPDATE revisions SET mcp_pin = NULL WHERE id = ?", first.revision);
  } finally {
    await db.close();
  }
  assert.equal((await api("GET", "/agents/older")).body.mcp_pin, null);
  const started = await retried(api)("POST", "/agents/older/runs", { input: { content: "Add 2 and 3." } });
  assert.equal(started.status, 202, JSON.stringify(started.body).slice(0, 400));
  assert.deepEqual(await pinned(api, "older"), all, "pinned at the start, every server");
});

test("a pinless revision's first run while two saves hold the workspace's checks is refused 429 with Retry-After, never a run refused, and sent again is pinned", { timeout: 240_000 }, async (t) => {
  let open;
  const gate = { closed: false, held: 0, most: 2 * LISTINGS_AT_ONCE, opened: new Promise((settle) => (open = settle)) };
  t.after(() => open());
  const { api, data } = await setup(t, gate);
  assert.equal((await retried(api)("POST", "/agents", agent("older", { tools: grants, tool_settings: settings }))).status, 201);
  const first = (await api("GET", "/agents/older")).body;
  const db = await raw(join(data, "store.sqlite"), { timeout: 10_000 });
  try {
    await db.run("UPDATE revisions SET mcp_pin = NULL WHERE id = ?", first.revision);
  } finally {
    await db.close();
  }
  // Each save lists LISTINGS_AT_ONCE servers at a time, s0 among its first: s0 is answered and checked, and from that
  // check the save holds LISTINGS_AT_ONCE of the workspace's checks; its other servers, and the next its first lane lists,
  // wait at the gate. With both saves' every lane waiting there, both hold their checks, and the gate lets the rest by.
  gate.closed = true;
  const a = save(api, "a");
  const b = save(api, "b");
  for (const until = Date.now() + 120_000; gate.held < gate.most && Date.now() < until; ) await new Promise((settle) => setTimeout(settle, 20));
  assert.equal(gate.held, gate.most, "both saves' lanes wait at the gate");
  const started = await api("POST", "/agents/older/runs", { input: { content: "Add 2 and 3." } });
  assert.equal(started.status, 429, JSON.stringify(started.body).slice(0, 400));
  assert.equal(started.body.error.code, "rate_limited");
  assert.equal(started.headers.get("retry-after"), "3");
  assert.equal((await api("GET", "/agents/older")).body.mcp_pin, null, "nothing pinned");
  gate.closed = false;
  open();
  const [savedA, savedB] = await Promise.all([a, b]);
  assert.equal(savedA.status, 201, JSON.stringify(savedA.body).slice(0, 400));
  assert.equal(savedB.status, 201, JSON.stringify(savedB.body).slice(0, 400));
  const again = await retried(api)("POST", "/agents/older/runs", { input: { content: "Add 2 and 3." } });
  assert.equal(again.status, 202, JSON.stringify(again.body).slice(0, 400));
  assert.deepEqual(await pinned(api, "older"), all, "pinned when sent again, every server");
});
