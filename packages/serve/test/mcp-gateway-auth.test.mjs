// An MCP server on the model gateway (auth.type `gateway`): saved as its path on the gateway AGENT_MODEL_BASE_URL names
// (`/mcp/<server>`), with no credential kept, and called on the runner at that path on the runner's gateway with the run's
// own model key, never the server's. Only that gateway's address takes the exception model requests take (loopback, no
// address check of its own); every other server keeps the address rule, and a server with no gateway takes no such save.
// A run that holds no key of its own has its calls refused unsent, in words. fal's submission keys are scoped to the run
// for a `fal` server there, as on fal's own host. A gateway that lists each tool under a prefix of its own (`tool_prefix`,
// LiteLLM's `<server>-`) has its tools recorded by their own names and called by the names it listed. The fake gateway is the fake MCP server on loopback; nothing else is
// reached and no key is real.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { serve, withEnv } from "./support.mjs";
import { queued, storeOn } from "./store-helpers.mjs";

const { authOf, gatewayUrlOf, shownUrl, UNUSABLE, MCP_AUTH_TYPES, toolPrefixOf, unprefixed, prefixedName } = await import("../dist/mcp-probe.js");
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
  const listing = authOf({ type: "gateway", headers: { authorization: `Bearer ${LIST}` } }, issues);
  assert.deepEqual([listing.type, { ...listing.headers }], ["gateway", { authorization: `Bearer ${LIST}` }]);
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
  const none = [];
  assert.equal(gatewayUrlOf("/mcp/fal", undefined, none), undefined);
  assert.deepEqual(none.map((issue) => [issue.field, issue.reason]), [["url", "not_allowed"]], "no gateway, no gateway server");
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
  let freshened = 0;
  const step = await mcpClaim({ store, claim, grants: ["mcp:gw/add"], sealKey: KEY, signal: new AbortController().signal, hold: (values) => held.push(...values), modelGateway: { base, key: () => key, fresh: async () => void freshened++ } });
  t.after(() => step.release());
  assert.deepEqual(step.credentials.gw, { url: "/mcp", at: `${base}/mcp`, gateway: true, headers: { authorization: `Bearer ${RUN_KEY}` } });
  assert.ok(held.includes(RUN_KEY), "the key is held by the run's redactor before any call carries it");
  assert.equal(freshened, 0, "the claim's first open reads the key the claim read");
  await step.fresh();
  assert.equal(freshened, 1, "a fresh() (a message) reads the run's key again");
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

test("the claim: a call that waited (an approval) across a message's new key goes on the new key, read again before the call, even when the claim's fresh() has not run since", async (t) => {
  const { store, claim } = await gatewayRun(t);
  const base = "http://127.0.0.1:4000";
  // The claim's own reader of the run's key: it moves to the launch's key only when its fresh() reads the launch, as a
  // separate reader of the model's does at a message.
  let launch = RUN_KEY;
  let read = RUN_KEY;
  const step = await mcpClaim({ store, claim, grants: ["mcp:gw/add"], sealKey: KEY, signal: new AbortController().signal, modelGateway: { base, key: () => read, fresh: async () => { read = launch; } } });
  t.after(() => step.release());
  assert.equal(step.credentials.gw.headers.authorization, `Bearer ${RUN_KEY}`);
  // A message hands a new key and the old one is revoked; the model's reader has it, this claim's fresh() has not run.
  launch = NEXT_KEY;
  await step.beforeCall("gw", new AbortController().signal);
  assert.equal(step.credentials.gw.headers.authorization, `Bearer ${NEXT_KEY}`, "the call goes on the message's key, never the revoked one");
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

test("tool_prefix: a gateway server's alone; a listed name with it is recorded without it, one without it is kept; a call sends it before the recorded name", () => {
  const given = (value, type = "gateway") => {
    const issues = [];
    const got = toolPrefixOf(value, type, issues);
    return issues.length ? issues.map((issue) => [issue.field, issue.reason]) : got;
  };
  assert.equal(given("fal-"), "fal-");
  assert.equal(given(null), null, "null clears it");
  assert.equal(given(undefined), undefined, "absent: the saved one is kept");
  assert.deepEqual(given("fal-", "none"), [["tool_prefix", "not_allowed"]], "only a gateway server takes one");
  assert.deepEqual(given("fal-", "per_run"), [["tool_prefix", "not_allowed"]]);
  assert.deepEqual(given(""), [["tool_prefix", "wrong_type"]]);
  assert.deepEqual(given(7), [["tool_prefix", "wrong_type"]]);
  assert.deepEqual(given("x".repeat(65)), [["tool_prefix", "too_long"]]);
  assert.deepEqual(given("fal\n"), [["tool_prefix", "invalid"]]);
  const tool = (name) => ({ name, input_schema: ADD });
  const listed = unprefixed({ protocol: "p", tools: [tool("fal-run_model"), tool("fal-submit_job"), tool("status"), tool("fal-")] }, "fal-");
  assert.deepEqual(listed.tools.map((one) => one.name), ["run_model", "submit_job", "status", "fal-"], "recorded by their own names; one without the prefix, or only the prefix, as listed");
  assert.deepEqual(unprefixed({ tools: [tool("fal-run_model"), tool("run_model")] }, "fal-").tools.map((one) => one.name), ["run_model"], "listed both ways: the one the gateway prefixed");
  assert.deepEqual(unprefixed({ tools: [tool("fal-run_model")] }, undefined).tools.map((one) => one.name), ["fal-run_model"], "no prefix: as listed");
  assert.equal(prefixedName("run_model", "fal-"), "fal-run_model");
  assert.equal(prefixedName("run_model", undefined), "run_model");
});

/** The fake's tools served under `prefix`, as a gateway that prefixes each tool name it lists. */
function prefixed(fake, prefix) {
  for (const name of Object.keys(fake.tools)) {
    fake.tools[`${prefix}${name}`] = fake.tools[name];
    delete fake.tools[name];
  }
}

test("a gateway save's tool_prefix: the listing's prefixed names recorded without it, shown on reads; a save without it keeps it, null clears it; any other auth type refuses it", async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  // A gateway that lists to any caller: a refresh sends no key (the server keeps none).
  const fake = await startFakeMcp();
  t.after(() => fake.close());
  prefixed(fake, "gw-");
  withEnv(t, { AGENT_MODEL_BASE_URL: new URL(fake.url).origin });
  const server = await serve(t, { runner: false, mcpLoopback: false });
  const { api } = server;
  const auth = { type: "gateway", headers: { authorization: `Bearer ${LIST}` } };

  const saved = await api("PUT", "/settings/mcp-servers/gw", { url: "/mcp", toolkit: "fal", tool_prefix: "gw-", auth, prices: { add: 0.01 } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.tools.map((tool) => tool.name).sort(), ["add", "delete_thing", "paid", "slow_write"], "recorded by their own names");
  assert.deepEqual([saved.body.tool_prefix, saved.body.toolkit, saved.body.prices], ["gw-", "fal", { add: 0.01 }], "priced by its own name");
  assert.equal((await api("GET", "/settings/mcp-servers/gw")).body.tool_prefix, "gw-", "a read shows it");
  assert.equal((await api("GET", "/settings/mcp-servers")).body.servers.find((one) => one.name === "gw").tool_prefix, "gw-", "the list too");
  const refreshed = await api("POST", "/settings/mcp-servers/gw/refresh", {});
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  assert.deepEqual((await api("GET", "/settings/mcp-servers/gw")).body.tools.map((tool) => tool.name).sort(), ["add", "delete_thing", "paid", "slow_write"], "a refresh lists them so too");
  const preview = await api("POST", "/settings/mcp-servers/preview", { url: "/mcp", tool_prefix: "gw-", auth });
  assert.ok(preview.body.tools?.some((tool) => tool.name === "add"), JSON.stringify(preview.body));

  const again = await api("PUT", "/settings/mcp-servers/gw", { url: "/mcp", auth });
  assert.deepEqual([again.status, again.body.tool_prefix, again.body.toolkit], [200, "gw-", "fal"], "a save without it keeps it");
  const cleared = await api("PUT", "/settings/mcp-servers/gw", { url: "/mcp", tool_prefix: null, auth });
  assert.deepEqual([cleared.status, cleared.body.tool_prefix, cleared.body.tools.some((tool) => tool.name === "gw-add")], [200, undefined, true], "null clears it: the names as listed");

  const refused = await api("PUT", "/settings/mcp-servers/other", { url: "https://elsewhere.example.test/mcp", tool_prefix: "gw-", auth: { type: "none" } });
  assert.deepEqual([refused.status, refused.body.error?.fields?.map((issue) => [issue.field, issue.reason])], [422, [["tool_prefix", "not_allowed"]]], JSON.stringify(refused.body));
});

test("on the runner, a gateway server's tool is called by the name its gateway listed: tool_prefix then its recorded name", async (t) => {
  const fake = await startFakeMcp({ token: (authorization) => authorization === `Bearer ${RUN_KEY}` });
  t.after(() => fake.close());
  prefixed(fake, "gw-");
  const base = new URL(fake.url).origin;
  const { store, dir, claim } = await gatewayRun(t);
  const row = await store.mcp.server("gw");
  await store.settings.put("mcp.source/gw", { source: "url", toolkit: "fal", tool_prefix: "gw-", of: row.createdAt });
  const mcp = await mcpForClaim({ redact: heldRedactor(keepText), claim, store, sealKey: KEY, grants: ["mcp:gw/add"], harness: { commit: async () => undefined }, work: () => dir, modelGateway: { base, key: () => RUN_KEY } });
  t.after(() => mcp.release());
  assert.ok(mcp.tools.some((tool) => tool.name === "mcp__gw__add"), "granted and offered by its own name");
  assert.deepEqual(await mcp.tools.find((tool) => tool.name === "mcp__gw__add").call({ a: 2, b: 3 }, { callId: "call-prefixed", signal: new AbortController().signal }), { text: "5" });
  assert.deepEqual(fake.log.filter((entry) => entry.method === "tools/call").map((entry) => entry.tool), ["gw-add"], "sent by the name the gateway listed");
});
