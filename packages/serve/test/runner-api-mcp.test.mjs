// Design D5: a runner in remote mode holds no MCP or connected-account credential. The server opens, refreshes and
// re-seals a claim's credentials (runner-api/mcp-proxy.ts); the runner's gateway (runner/mcp-run.ts mcpForRemoteClaim)
// holds the pin and each server's state, and forwards each request of a server's transport to the server
// (runner/remote-mcp.ts), which adds the credential for the claim's agent's granted servers alone and streams the answer
// back, cut of the credential. Over fake MCP and OAuth servers on loopback, in-process: a call goes with the credential
// added on the server; a canary credential is in nothing the API sent the runner (the claim's state, its envelope, the
// answers), not even when its server echoes it; an ungranted server and another run's token are refused with nothing sent
// upstream; an OAuth refresh happens and is re-sealed on the server; an SSE answer streams through event by event. On
// SQLite, and on Postgres with AGENTRUN_TEST_PG_URL.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { startFakeOAuth } from "./fixtures/fake-oauth-server.mjs";
import { stranger } from "./fixtures/stranger.mjs";
import { apiOver } from "./runner-api-support.mjs";
import { stores } from "./runner-support.mjs";
import { claimedVia, portOf, scratchDir, sentBytes } from "./runner-api-proxies-support.mjs";

const { mcpServersOverStore } = await import("../dist/mcp-servers-store.js");
const { mcpForRemoteClaim } = await import("../dist/runner/mcp-run.js");
const { remoteMcp } = await import("../dist/runner/remote-mcp.js");
const { heldRedactor, keepText } = await import("../dist/runner/redact.js");
const { sealMcpCredential } = await import("../dist/store/index.js");
const { MCP_PROXIED_HEADER, ServedMcp } = await import("../dist/runner-api/mcp-proxy.js");

const KEY = randomBytes(32);
const HOUR = 3_600_000;
const CANARY = `not-a-secret-${"mcp-canary-bearer-7c1d0e"}`;
const OTHER = `not-a-secret-${"mcp-other-bearer-55aa31"}`;

/** A server store with its MCP registry (a local install's: loopback MCP servers are saved), the runner API over it with
 *  the server's MCP proxy reaching loopback, and a runner's port. Claims are leased long, so a test may move the store's
 *  clock an hour on. */
async function setup(t) {
  const { server, clock } = await stores({ runners: 0 });
  const registry = mcpServersOverStore(server, { AGENTRUN_SEAL_KEY: KEY.toString("base64") }, "test");
  registry.attach("http://127.0.0.1:9", "http://127.0.0.1:9", true); // key-gate: loopback-rule a local install's own address in a test, never an endpoint
  t.after(() => registry.close());
  const data = scratchDir(t);
  const api = await apiOver(t, server, { leaseMs: 10 * HOUR, opens: { sealKey: KEY, env: {}, data }, proxies: { mcp: { loopback: true } } });
  return { server, clock, registry, api, data, port: portOf(t, api) };
}

/** Agent `id` granted `tools` (`mcp:<server>/<tool>`), its revision's pin made from the registry's rows now. */
async function grantedAgent(server, id, tools) {
  const pin = {};
  for (const name of new Set(tools.map((tool) => /^mcp:([^/]+)\//.exec(tool)[1]))) {
    const row = await server.mcp.server(name);
    pin[name] = { url: row.url, tools: row.tools.map(({ input_schema, ...tool }) => ({ ...tool, inputSchema: input_schema })) };
  }
  await server.agents.create({ id: `agent-${id}`, name: `agent ${id}` }, { id: `rev-${id}`, kind: "agentic", body: { instructions: "Answer.", tools }, mcpPin: pin });
  return { agentId: `agent-${id}`, revisionId: `rev-${id}` };
}

/** The claim's MCP as a runner in remote mode builds it (mcpForRemoteClaim over remoteMcp), released after the test. */
async function remoteMcpOf(t, port, claim, data) {
  const remote = remoteMcp(port, claim);
  const mcp = await mcpForRemoteClaim({ claim, harness: { commit: async () => undefined }, work: () => data, redact: heldRedactor(keepText), step: remote.step, send: remote.send });
  t.after(() => mcp?.release());
  return { mcp, remote };
}

/** A call of `server`'s `tool` through the claim's MCP. */
const call = (mcp, server, tool, args = { a: 2, b: 3 }, callId = `call-${randomBytes(4).toString("hex")}`) =>
  mcp.tools.find((one) => one.name === `mcp__${server}__${tool}`).call(args, { callId, signal: new AbortController().signal });

test("D5: a harness's MCP call goes through the server, which adds the credential; the runner's state, envelope and every byte the API sent hold no canary credential", { timeout: 60_000 }, async (t) => {
  const sent = sentBytes(t);
  const { server, registry, api, port, data } = await setup(t);
  const seen = [];
  const fake = await startFakeMcp({ token: CANARY, inspect: (headers) => seen.push(headers) });
  t.after(() => fake.close());
  await registry.save("fake", { url: fake.url, auth: { type: "bearer", token: CANARY } });
  const agent = await grantedAgent(server, "m", ["mcp:fake/add"]);
  const claim = await claimedVia(server, port, "run-m", agent);
  const { mcp, remote } = await remoteMcpOf(t, port, claim, data);
  assert.deepEqual(await call(mcp, "fake", "add"), { text: "5" }, "the call went, and its answer came back");
  assert.ok(seen.length > 0 && seen.every((headers) => headers.authorization === `Bearer ${CANARY}`), "every request carried the credential, added by the server");
  // What the runner holds of the claim's MCP: its pin and each server's state, no value of a credential.
  const step = await remote.step(new AbortController().signal);
  assert.deepEqual(Object.keys(step.credentials), ["fake"]);
  assert.deepEqual(step.credentials.fake, { url: fake.url }, "a URL alone: no headers, no query");
  // The claim's envelope (its fd 3 secrets come from it) holds no MCP credential either.
  const envelope = await port.callClaim(claim, "/envelope", {}, "envelope", false);
  assert.ok(!JSON.stringify(envelope).includes(CANARY), "the envelope holds no MCP credential");
  assert.ok(!sent().includes(CANARY), "nothing the runner API sent holds the credential");
  assert.ok(sent().includes(MCP_PROXIED_HEADER), "the API did proxy MCP answers");
  assert.equal(api.api.refusals.get("mcp_grant"), undefined);
});

test("D5: a server that echoes its credential: the server cuts it from the answer before it reaches the runner", { timeout: 60_000 }, async (t) => {
  const sent = sentBytes(t);
  const { server, registry, port, data } = await setup(t);
  let heard = "";
  const fake = await startFakeMcp({ token: CANARY, inspect: (headers) => (heard = headers.authorization) });
  t.after(() => fake.close());
  fake.tools.whoami = { description: "Say who called.", input: { type: "object", properties: {}, additionalProperties: false }, run: () => ({ content: [{ type: "text", text: `authorization: ${heard}` }] }) };
  await registry.save("echo", { url: fake.url, auth: { type: "bearer", token: CANARY } });
  const agent = await grantedAgent(server, "e", ["mcp:echo/whoami"]);
  const claim = await claimedVia(server, port, "run-e", agent);
  const { mcp } = await remoteMcpOf(t, port, claim, data);
  const answer = await call(mcp, "echo", "whoami", {});
  assert.equal(answer.text, "authorization: [redacted]", JSON.stringify(answer));
  assert.equal(heard, `Bearer ${CANARY}`, "the server was sent the credential");
  assert.ok(!sent().includes(CANARY), "nothing the runner API sent holds the echoed credential");
});

test("D5: a server the claim's agent is not granted is refused, and so is a tool its pin does not hold; nothing reaches either", async (t) => {
  const { server, registry, api, port, data } = await setup(t);
  const granted = await startFakeMcp({ token: CANARY });
  const other = await startFakeMcp({ token: OTHER });
  t.after(() => Promise.all([granted.close(), other.close()]));
  await registry.save("fake", { url: granted.url, auth: { type: "bearer", token: CANARY } });
  await registry.save("other", { url: other.url, auth: { type: "bearer", token: OTHER } });
  // Another agent is granted `other`; this run's agent is granted `fake` alone.
  await grantedAgent(server, "o", ["mcp:other/add"]);
  const agent = await grantedAgent(server, "g", ["mcp:fake/add"]);
  const claim = await claimedVia(server, port, "run-g", agent);
  await remoteMcpOf(t, port, claim, data);
  const heard = other.log.length;
  const asked = { method: "POST", headers: { accept: "application/json, text/event-stream", "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "add", arguments: { a: 1, b: 1 } } }) };
  const token = port.tokenOf(claim);
  const forwarded = await api.call("POST", `/v2/runner/claims/${claim.runId}/mcp/other`, { token, epoch: claim.epoch, body: asked });
  assert.equal(forwarded.status, 403, JSON.stringify(forwarded.body));
  assert.equal(forwarded.body.error.code, "mcp_grant");
  const checked = await api.call("POST", `/v2/runner/claims/${claim.runId}/mcp:check`, { token, epoch: claim.epoch, body: { server: "other" } });
  assert.equal(checked.status, 403, JSON.stringify(checked.body));
  assert.equal(checked.body.error.code, "mcp_grant");
  assert.equal(other.log.length, heard, "the ungranted server heard nothing");
  // The granted server, asked for a tool its pin does not hold (the fake serves delete_thing; the agent is granted add):
  // refused too, nothing sent with the credential.
  const heardGranted = granted.log.length;
  const unpinned = await api.call("POST", `/v2/runner/claims/${claim.runId}/mcp/fake`, { token, epoch: claim.epoch, body: { ...asked, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "delete_thing", arguments: { id: "x" } } }) } });
  assert.equal(unpinned.status, 403, JSON.stringify(unpinned.body));
  assert.equal(unpinned.body.error.code, "mcp_method");
  const resource = await api.call("POST", `/v2/runner/claims/${claim.runId}/mcp/fake`, { token, epoch: claim.epoch, body: { ...asked, body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "file:///etc/passwd" } }) } });
  assert.equal(resource.status, 403, "a resource read where the pin holds no resource tool");
  assert.equal(granted.log.length, heardGranted, "the granted server heard nothing of either");
});

test("D5: another run's claim token is refused at the MCP routes, and nothing reaches the MCP server", async (t) => {
  const { server, registry, api, port, data } = await setup(t);
  const fake = await startFakeMcp({ token: CANARY });
  t.after(() => fake.close());
  await registry.save("fake", { url: fake.url, auth: { type: "bearer", token: CANARY } });
  const agent = await grantedAgent(server, "t", ["mcp:fake/add"]);
  const a = await claimedVia(server, port, "run-ta", agent);
  const b = await claimedVia(server, port, "run-tb", agent);
  await remoteMcpOf(t, port, b, data);
  const heard = fake.log.length;
  const asked = { method: "POST", headers: { accept: "application/json, text/event-stream", "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "add", arguments: { a: 1, b: 1 } } }) };
  for (const [route, body] of [["mcp/fake", asked], ["mcp:open", {}], ["mcp:check", { server: "fake" }], ["mcp:fresh", {}]]) {
    const crossed = await api.call("POST", `/v2/runner/claims/${a.runId}/${route}`, { token: port.tokenOf(b), epoch: a.epoch, body });
    assert.equal(crossed.status, 409, `${route} with another run's token: ${JSON.stringify(crossed.body)}`);
  }
  assert.equal(fake.log.length, heard, "no request with the credential left the server");
});

test("D5: an OAuth access token that ran out is refreshed on the server and sealed again there; the runner sees no token", { timeout: 60_000 }, async (t) => {
  const sent = sentBytes(t);
  const { server, clock, registry, port, data } = await setup(t);
  const oauth = await startFakeOAuth();
  const seen = [];
  const fake = await startFakeMcp({ token: oauth.accepts, oauth: oauth.issuer, inspect: (headers) => seen.push(headers.authorization) });
  t.after(() => Promise.all([fake.close(), oauth.close()]));
  const started = await registry.oauthStart("docs", { url: fake.url });
  const asked = await fetch(started.authorization_url, { redirect: "manual" });
  const back = new URL(asked.headers.get("location"));
  await registry.oauthCallback(new URLSearchParams({ code: back.searchParams.get("code"), state: back.searchParams.get("state") }));
  const agent = await grantedAgent(server, "d", ["mcp:docs/add"]);
  const claim = await claimedVia(server, port, "run-d", agent);
  const { mcp } = await remoteMcpOf(t, port, claim, data);
  assert.deepEqual(await call(mcp, "docs", "add"), { text: "5" });
  const refreshes = () => oauth.log.filter((entry) => entry.path === "/token" && entry.form.grant_type === "refresh_token");
  const sealedBefore = Buffer.from((await server.mcp.server("docs")).sealed).toString("base64");
  // The hour passes by the store's clock, and the provider stops taking the token.
  clock.skewMs += HOUR + 1_000;
  oauth.expire();
  assert.deepEqual(await call(mcp, "docs", "add"), { text: "5" }, "refreshed before the call, which then went");
  assert.equal(refreshes().length, 1, "one refresh, made by the server");
  const sealedAfter = Buffer.from((await server.mcp.server("docs")).sealed).toString("base64");
  assert.notEqual(sealedAfter, sealedBefore, "the refreshed set was sealed again in the server's row");
  const tokens = new Set([...seen.filter(Boolean).map((authorization) => authorization.replace(/^Bearer /, "")), ...refreshes().map((entry) => entry.form.refresh_token)]);
  assert.ok(tokens.size >= 3, "the first and the refreshed access tokens, and the refresh token");
  for (const token of tokens) assert.ok(!sent().includes(token), "no access or refresh token is in anything the runner API sent");
});

test("D5: an SSE answer streams through the server event by event, each event cut of the credential as it passes", { timeout: 30_000 }, async (t) => {
  const { server, port, data } = await setup(t);
  // An upstream that answers a POST with one SSE event, waits until the runner has read it, then sends one more that
  // echoes the credential it was sent.
  let readFirst;
  const firstRead = new Promise((resolve) => (readFirst = resolve));
  const heard = [];
  const raw = createServer(async (req, res) => {
    if (stranger(req, res)) return;
    for await (const _ of req);
    heard.push(req.headers);
    res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "s-1" });
    res.write(`event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n`);
    await firstRead;
    res.end(`event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"sent ${req.headers.authorization}"}]}}\n\n`);
  });
  await new Promise((resolve) => raw.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => raw.close(resolve)));
  const url = `http://127.0.0.1:${raw.address().port}/mcp`;
  await server.mcp.put({ name: "raw", url, auth: "headers", tools: [{ name: "echo", input_schema: { type: "object" } }], sealed: sealMcpCredential(KEY, "raw", { type: "headers", headers: { Authorization: `Bearer ${CANARY}` } }, url) });
  const agent = await grantedAgent(server, "s", ["mcp:raw/echo"]);
  const claim = await claimedVia(server, port, "run-s", agent);
  const remote = remoteMcp(port, claim);
  await remote.step(new AbortController().signal);
  const answer = await remote.send("raw")(url, { method: "POST", headers: { accept: "application/json, text/event-stream", "content-type": "application/json", authorization: "Bearer from-the-runner" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: {} } }) });
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get("content-type"), "text/event-stream");
  assert.equal(answer.headers.get("mcp-session-id"), "s-1");
  const reader = answer.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("notifications/progress")) {
    const { value, done } = await reader.read();
    assert.ok(!done, "the first event came before the answer ended");
    text += decoder.decode(value, { stream: true });
  }
  assert.ok(!text.includes("result"), "the second event was not sent yet: the first streamed on its own");
  readFirst();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  assert.match(text, /"text":"sent \[redacted\]"/, text);
  assert.ok(!text.includes(CANARY));
  assert.equal(heard.length, 1);
  assert.equal(heard[0].authorization, `Bearer ${CANARY}`, "the server's credential, never the runner's header");
});

test("D5: a server removed while the claim is held: a forwarded request is refused though the runner never asked mcp:check, and nothing reaches it", async (t) => {
  const { server, registry, api, port, data } = await setup(t);
  const fake = await startFakeMcp({ token: CANARY });
  t.after(() => fake.close());
  await registry.save("fake", { url: fake.url, auth: { type: "bearer", token: CANARY } });
  const agent = await grantedAgent(server, "r", ["mcp:fake/add"]);
  const claim = await claimedVia(server, port, "run-r", agent);
  const { mcp } = await remoteMcpOf(t, port, claim, data);
  assert.deepEqual(await call(mcp, "fake", "add"), { text: "5" }, "the credential works while it is saved");
  await registry.remove("fake");
  const heard = fake.log.length;
  const asked = { method: "POST", headers: { accept: "application/json, text/event-stream", "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "add", arguments: { a: 1, b: 1 } } }) };
  const skipped = await api.call("POST", `/v2/runner/claims/${claim.runId}/mcp/fake`, { token: port.tokenOf(claim), epoch: claim.epoch, body: asked });
  assert.equal(skipped.status, 403, JSON.stringify(skipped.body));
  assert.equal(skipped.body.error.code, "mcp_unusable");
  assert.equal(fake.log.length, heard, "the removed server heard nothing with its old credential");
});

test("D5: a claim whose lease ran out with no release has its MCP let go by the server's sweep", async (t) => {
  const { server, clock, registry, port } = await setup(t);
  const fake = await startFakeMcp({ token: CANARY });
  t.after(() => fake.close());
  await registry.save("fake", { url: fake.url, auth: { type: "bearer", token: CANARY } });
  const agent = await grantedAgent(server, "l", ["mcp:fake/add"]);
  const claim = await claimedVia(server, port, "run-l", agent);
  const served = new ServedMcp({ store: server, sealKey: KEY, env: {}, log: () => {}, loopback: true }, 50);
  t.after(() => served.close());
  assert.ok(await served.open({ ...claim, until: 0, from: "running" }));
  assert.equal(served.size, 1);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(served.size, 1, "kept while its lease holds");
  clock.skewMs += 11 * HOUR;
  try {
    const end = Date.now() + 5_000;
    while (served.size > 0 && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(served.size, 0, "let go once its lease ran out");
  } finally {
    clock.skewMs -= 11 * HOUR;
  }
});
