// An MCP server on the model gateway (auth.type `gateway`): saved as its path on the gateway AGENT_MODEL_BASE_URL names
// (`/mcp/<server>`), with no credential kept, and called on the runner at that path on the runner's gateway with the run's
// own model key, never the server's. Only that gateway's address takes the exception model requests take (loopback, no
// address check of its own); every other server keeps the address rule, and a server with no gateway takes no such save.
// A run that holds no key of its own has its calls refused unsent, in words. fal's submission keys are scoped to the run
// for a `fal` server there, as on fal's own host. The fake gateway is the fake MCP server on loopback; nothing else is
// reached and no key is real.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { serve, withEnv } from "./support.mjs";
import { queued, storeOn } from "./store-helpers.mjs";

const { authOf, gatewayUrlOf, shownUrl, UNUSABLE, MCP_AUTH_TYPES } = await import("../dist/mcp-probe.js");
const { meterFor } = await import("../dist/fal-price.js");
const { mcpForClaim } = await import("../dist/runner/mcp-run.js");
const { mcpClaim } = await import("../dist/runner/mcp-claim.js");
const { heldRedactor, keepText } = await import("../dist/runner/redact.js");

const KEY = randomBytes(32);
const LIST = `not-a-secret-${"gateway-listing-key"}`;
const RUN_KEY = `not-a-secret-${"run-own-model-key"}`;
const NEXT_KEY = `not-a-secret-${"run-next-model-key"}`;
const ADD = { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } };

test("gateway is an auth type: it takes no token, and headers only to list; its url is a path on the gateway, kept as that path", () => {
  assert.ok(MCP_AUTH_TYPES.includes("gateway"));
  const issues = [];
  assert.deepEqual(authOf({ type: "gateway" }, issues), { type: "gateway" });
  assert.deepEqual(authOf({ type: "gateway", headers: { authorization: `Bearer ${LIST}` } }, issues), { type: "gateway", headers: { authorization: `Bearer ${LIST}` } });
  assert.deepEqual(issues, []);
  const token = [];
  assert.equal(authOf({ type: "gateway", token: LIST }, token), undefined);
  assert.deepEqual(token.map((issue) => issue.field), ["auth.token"]);

  const base = "http://127.0.0.1:4000";
  const kept = (value, at = base) => {
    const found = [];
    const got = gatewayUrlOf(value, at, found);
    return got ? [got.path, got.url.href] : found.map((issue) => [issue.field, issue.reason]);
  };
  assert.deepEqual(kept("/mcp/fal"), ["/mcp/fal", "http://127.0.0.1:4000/mcp/fal"]);
  assert.deepEqual(kept("http://127.0.0.1:4000/mcp/fal"), ["/mcp/fal", "http://127.0.0.1:4000/mcp/fal"], "an absolute URL on the gateway is kept as its path");
  assert.deepEqual(kept("/mcp/fal", "https://gw.example.test/api"), ["/mcp/fal", "https://gw.example.test/api/mcp/fal"], "on the gateway's own path");
  assert.deepEqual(kept("https://gw.example.test/api/mcp/fal", "https://gw.example.test/api"), ["/mcp/fal", "https://gw.example.test/api/mcp/fal"]);
  for (const value of ["https://elsewhere.example.test/mcp/fal", "http://127.0.0.1:4001/mcp/fal", "//elsewhere.example.test/mcp", "mcp/fal"]) assert.deepEqual(kept(value), [["url", "not_allowed"]], value);
  for (const value of ["/mcp/../admin", "/mcp/%2e%2e/admin", "/mcp/./fal", "/mcp\\fal", "/mcp/fal#x", "/mcp/ fal"]) assert.deepEqual(kept(value), [["url", "invalid"]], value);
  assert.deepEqual(kept("/mcp/fal?api_key=x"), [["url", "invalid"]], "a credential in its query");
  assert.deepEqual(kept("/mcp/fal", undefined), [["url", "not_allowed"]], "no gateway, no gateway server");
  assert.equal(shownUrl("/mcp/fal"), "/mcp/fal", "a read shows the path, never the gateway's address");
});

test("the save: a gateway server at its path on the gateway, no credential kept, listed with the headers sent; the gateway's loopback address needs no loopback switch, which every other server still does; no gateway, no save", async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const seen = [];
  const fake = await startFakeMcp({ token: (authorization) => (seen.push(authorization), authorization === `Bearer ${LIST}`) });
  t.after(() => fake.close());
  const gateway = new URL(fake.url).origin;
  withEnv(t, { AGENT_MODEL_BASE_URL: gateway });
  // A hosted server: no loopback for any other MCP server.
  const server = await serve(t, { runner: false, mcpLoopback: false });
  const { api, store } = server;

  const saved = await api("PUT", "/settings/mcp-servers/gw", { url: "/mcp", toolkit: "fal", auth: { type: "gateway", headers: { authorization: `Bearer ${LIST}` } } }, { authorization: `Bearer ${server.token}` });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual([saved.body.url, saved.body.auth.type, saved.body.credential, saved.body.tools.some((tool) => tool.name === "add")], ["/mcp", "gateway", null, true]);
  assert.ok(seen.includes(`Bearer ${LIST}`), "listed with the headers sent");
  const row = await store.mcp.server("gw");
  assert.deepEqual([row.url, row.sealed], ["/mcp", null], "kept as its path, with no credential");
  assert.equal(JSON.stringify((await api("GET", "/settings/mcp-servers/gw")).body).includes(gateway), false, "no read shows the gateway's address");
  // The same address as any other server: the loopback rule, unchanged.
  const plain = await api("PUT", "/settings/mcp-servers/plain", { url: fake.url, auth: { type: "none" } });
  assert.deepEqual([plain.status, plain.body.error?.fields?.[0]?.field, plain.body.error?.fields?.[0]?.reason], [422, "url", "not_allowed"], JSON.stringify(plain.body));
  // Another origin, a path for a server of another type, a token: refused on their fields.
  for (const [body, field] of [[{ url: "https://elsewhere.example.test/mcp", auth: { type: "gateway" } }, "url"], [{ url: "/mcp", auth: { type: "none" } }, "url"], [{ url: "/mcp", auth: { type: "gateway", token: LIST } }, "auth.token"]]) {
    const refused = await api("PUT", "/settings/mcp-servers/other", body);
    assert.deepEqual([refused.status, refused.body.error?.fields?.[0]?.field], [422, field], JSON.stringify([body, refused.body]));
  }

  // A server with no gateway takes no gateway server.
  const without = await (async () => {
    delete process.env.AGENT_MODEL_BASE_URL;
    return serve(t, { runner: false });
  })();
  const none = await without.api("PUT", "/settings/mcp-servers/gw", { url: "/mcp", auth: { type: "gateway", headers: { authorization: `Bearer ${LIST}` } } });
  assert.deepEqual([none.status, none.body.error?.fields?.[0]?.field, none.body.error?.fields?.[0]?.reason], [422, "url", "not_allowed"], JSON.stringify(none.body));
});

/** A store holding gateway server `gw` at `/mcp` and run-1 pinned to its add, claimed. */
async function gatewayRun(t) {
  const { store, dir } = await storeOn(t);
  await store.mcp.put({ name: "gw", url: "/mcp", auth: "gateway", tools: [{ name: "add", input_schema: ADD }], sealed: null });
  await queued(store, "run-1", { mcpPin: { gw: { url: "/mcp", tools: [{ name: "add", inputSchema: ADD }] } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  return { store, dir, claim };
}

test("the claim: a gateway server's entry is its path on the runner's gateway with the run's own key as its bearer, held by the run's redactor; a new key opens it again before the next call; no key or no gateway, refused unsent in words", async (t) => {
  const { store, claim } = await gatewayRun(t);
  const base = "http://127.0.0.1:4000";
  let key = RUN_KEY;
  const held = [];
  const step = await mcpClaim({ store, claim, grants: ["mcp:gw/add"], sealKey: KEY, signal: new AbortController().signal, hold: (values) => held.push(...values), modelGateway: { base, key: () => key } });
  t.after(() => step.release());
  assert.deepEqual(step.credentials.gw, { url: "/mcp", at: `${base}/mcp`, gateway: true, headers: { authorization: `Bearer ${RUN_KEY}` } });
  assert.ok(held.includes(RUN_KEY), "the key is held by the run's redactor before any call carries it");
  key = NEXT_KEY;
  await step.beforeCall("gw", new AbortController().signal);
  assert.equal(step.credentials.gw.headers.authorization, `Bearer ${NEXT_KEY}`, "a message's new key is the next call's");
  key = undefined;
  await step.beforeCall("gw", new AbortController().signal);
  assert.deepEqual([step.credentials.gw.headers, step.credentials.gw.unopened], [undefined, UNUSABLE.gatewayNoKey], "never the server's key");

  const bare = await mcpClaim({ store, claim, grants: ["mcp:gw/add"], sealKey: KEY, signal: new AbortController().signal });
  t.after(() => bare.release());
  assert.deepEqual([bare.credentials.gw.headers, bare.credentials.gw.unopened], [undefined, UNUSABLE.gatewayNone], "a runner with no gateway");
});

test("on the runner, a gateway server is called at its path on the gateway, on loopback with no loopback switch, with the run's own key; no key, refused unsent; a server of another type at the same address is still refused", async (t) => {
  const seen = [];
  const fake = await startFakeMcp({ token: (authorization) => (seen.push(authorization), authorization === `Bearer ${RUN_KEY}`) });
  t.after(() => fake.close());
  const base = new URL(fake.url).origin;
  const { store, dir, claim } = await gatewayRun(t);
  const called = async (modelGateway, server = "gw", grants = ["mcp:gw/add"]) => {
    const mcp = await mcpForClaim({ redact: heldRedactor(keepText), claim, store, sealKey: KEY, grants, harness: { commit: async () => undefined }, work: () => dir, ...(modelGateway ? { modelGateway } : {}) });
    t.after(() => mcp.release());
    return mcp.tools.find((tool) => tool.name === `mcp__${server}__add`).call({ a: 2, b: 3 }, { callId: `call-${seen.length}-${Math.random()}`, signal: new AbortController().signal });
  };
  assert.deepEqual(await called({ base, key: () => RUN_KEY }), { text: "5" }, "called on loopback, at the gateway's path");
  assert.ok(seen.every((authorization) => authorization === `Bearer ${RUN_KEY}`) && seen.length > 0, "with the run's own key alone");

  const sent = fake.log.length;
  const refused = await called({ base, key: () => undefined });
  assert.deepEqual(refused, { text: `The MCP server gw's credential can't be used right now: ${UNUSABLE.gatewayNoKey}.`, isError: true });
  assert.equal(fake.log.length, sent, "the gateway heard nothing");

  // A `none` server at the gateway's own address, on a runner with no loopback switch: the address rule, as ever.
  await store.mcp.put({ name: "plain", url: fake.url, auth: "none", tools: [{ name: "add", input_schema: ADD }], sealed: null });
  await queued(store, "run-2", { mcpPin: { plain: { url: fake.url, tools: [{ name: "add", inputSchema: ADD }] } } });
  const other = await store.claim("run-2", "runner-a", { leaseMs: 60_000 });
  const mcp = await mcpForClaim({ redact: heldRedactor(keepText), claim: other, store, sealKey: KEY, grants: ["mcp:plain/add"], harness: { commit: async () => undefined }, work: () => dir, modelGateway: { base, key: () => RUN_KEY } });
  t.after(() => mcp.release());
  const plain = await mcp.tools.find((tool) => tool.name === "mcp__plain__add").call({ a: 2, b: 3 }, { callId: "call-plain", signal: new AbortController().signal });
  assert.equal(plain.isError, true, JSON.stringify(plain));
  assert.match(plain.text, /address is refused here: .*Nothing was sent\.$/);
  assert.equal(fake.log.length, sent, "nothing sent for it either");
});

test("fal's submission keys are scoped to the run for a fal server on the gateway, as on fal's own host; a fal server anywhere else receives them as sent", () => {
  assert.ok(meterFor({ url: "/mcp/fal", meter: "fal" }, { run: "run-1" })?.keys, "on the gateway");
  assert.ok(meterFor({ url: "https://mcp.fal.ai/mcp", meter: "fal" }, { run: "run-1" })?.keys, "on fal's host");
  assert.equal(meterFor({ url: "https://fake.example.test/mcp", meter: "fal" }, { run: "run-1" })?.keys, undefined, "elsewhere");
});
