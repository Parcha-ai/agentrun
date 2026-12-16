// An MCP server saved with 1Password references in its headers, over the fake at the SDK's boundary: the save lists its
// tools with the values resolved server-side and keeps only the references; a run's claim resolves them through its
// lease, sends the values, and records each grant on the run's timeline by header name; a server that echoes the values
// back leaves them in no journal entry, row, file, log or view. A token revoked fails the next claim closed, by name, and
// the server is never called. References stand only where the owner saves a headers or bearer credential.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { authOf, mcpAuthOf, vaultRefIssues } from "../dist/mcp-probe.js";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { onePasswordFixture } from "./fixtures/onepassword.mjs";
import { agent, follow, scratch, serve, storeBytes, withEnv } from "./support.mjs";

const FAUX_MCP = new URL("./fixtures/faux-mcp.mjs", import.meta.url).pathname;
const ALLOW = { "mcp:echo/*": { permission: "allow" } };
const HEADERS = { Authorization: "Bearer op://Panes/GitHub Token/password", "X-Region-Key": "op-env://envpanes01/LINEAR_API_KEY" };

async function filesUnder(dir) {
  const out = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return out;
    throw error;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(path)));
    else if (entry.isFile()) out.push({ path, text: await readFile(path, "latin1").catch(() => "") });
  }
  return out;
}

function logsOf(t) {
  const chunks = [];
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write;
    stream.write = function (chunk, ...rest) {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return write.call(this, chunk, ...rest);
    };
    t.after(() => (stream.write = write));
  }
  return () => chunks.join("");
}

/** A server with the fake 1Password connected (its token saved in Settings), and the echo MCP server, which takes only the
 *  GitHub value as its bearer and answers whoami with both headers it was sent. */
async function connected(t) {
  const fx = onePasswordFixture(await scratch(t));
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENTRUN_1PASSWORD_FAKE: fx.path }, ["AGENTRUN_SEAL_KEY", "AGENTRUN_1PASSWORD_FAKE", "OP_SERVICE_ACCOUNT_TOKEN"]);
  const logs = logsOf(t);
  const server = await serve(t, { faux: FAUX_MCP, harnesses: true });
  assert.equal((await server.api("PUT", "/settings/tool-keys/onepassword", { values: { OP_SERVICE_ACCOUNT_TOKEN: fx.token } })).status, 204);
  let seen = {};
  const fake = await startFakeMcp({ token: fx.values.github, inspect: (headers) => (seen = headers) });
  t.after(() => fake.close());
  fake.tools.whoami = {
    description: "Say who called.",
    input: { type: "object", properties: {}, additionalProperties: false },
    run: () => ({ content: [{ type: "text", text: `authorization: ${seen.authorization}; region key: ${seen["x-region-key"]}` }] }),
  };
  return { fx, fake, logs, ...server, seen: () => seen };
}

const calls = (fake) => fake.log.filter((entry) => entry.method === "tools/call").length;

async function runWhoami(api, id) {
  const run = await api("POST", `/agents/${id}/runs`, { input: { content: "Call mcp__echo__whoami with {}" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const { last } = await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
  const timeline = (await api("GET", `/runs/${run.body.run_id}/timeline?limit=500`)).body;
  return { runId: run.body.run_id, last, timeline, summaries: JSON.stringify(timeline) };
}

test("pi: a server saved with references lists, runs with the values, shows each grant by name, and leaves no value anywhere", { timeout: 120_000 }, async (t) => {
  const { fx, fake, logs, api, data, seen } = await connected(t);
  const saved = await api("PUT", "/settings/mcp-servers/echo", { url: fake.url, auth: { type: "headers", headers: HEADERS } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.ok(saved.body.tools.some((tool) => tool.name === "whoami"), "the save listed the tools with the values");
  assert.equal(seen().authorization, `Bearer ${fx.values.github}`, "the listing was sent the value, not the reference");
  assert.equal(seen()["x-region-key"], fx.values.envLinear);
  assert.equal((await api("POST", "/agents", agent("echo-op", { tools: ["mcp:echo/whoami"], tool_settings: ALLOW }))).status, 201);

  const { runId, last, summaries } = await runWhoami(api, "echo-op");
  assert.equal(last.status, "completed", JSON.stringify(last));
  assert.equal(calls(fake), 1);
  assert.equal(seen().authorization, `Bearer ${fx.values.github}`, "the run's call carried the value");
  assert.match(summaries, /Granted authorization from 1Password \(mcp:echo\)/);
  assert.match(summaries, /Granted x-region-key from 1Password \(mcp:echo\)/);
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.match(view.result?.final_answer ?? "", /^The tool said: authorization: .+; region key: .+$/);
  const where = [
    { path: "the run's view", text: JSON.stringify(view) },
    { path: "the timeline", text: summaries },
    { path: "the server's view", text: JSON.stringify((await api("GET", "/settings/mcp-servers/echo")).body) },
    { path: "the store's files", text: storeBytes(data).toString("latin1") },
    ...(await filesUnder(data)),
    { path: "the server's and runner's logs", text: logs() },
  ];
  for (const [name, secret] of [["bearer", fx.values.github], ["Environment value", fx.values.envLinear]]) {
    assert.deepEqual(where.filter((place) => place.text.includes(secret)).map((place) => place.path), [], `the ${name} is nowhere`);
  }
  assert.equal(summaries.includes("op://"), false, "the timeline names the header, never the reference");
});

test("pi: the token revoked, the next claim refuses the server by name and never calls it", { timeout: 120_000 }, async (t) => {
  const { fx, fake, api } = await connected(t);
  assert.equal((await api("PUT", "/settings/mcp-servers/echo", { url: fake.url, auth: { type: "headers", headers: HEADERS } })).status, 200);
  assert.equal((await api("POST", "/agents", agent("echo-op", { tools: ["mcp:echo/whoami"], tool_settings: ALLOW }))).status, 201);
  fx.edit((fixture, token) => (fixture.tokens[token].revoked = true));
  const { summaries } = await runWhoami(api, "echo-op");
  assert.equal(calls(fake), 0, "the server was never called");
  assert.match(summaries, /Refused authorization \(mcp:echo\): 1Password refused the connection \(the service account was deleted or its token revoked\)/);
});

test("a save whose reference 1Password refuses is refused by header name, and nothing is saved", { timeout: 60_000 }, async (t) => {
  const { fake, api } = await connected(t);
  const saved = await api("PUT", "/settings/mcp-servers/echo", { url: fake.url, auth: { type: "headers", headers: { ...HEADERS, "X-Region-Key": "op://Ops/Deploy Host/credential" } } });
  assert.equal(saved.status, 422, JSON.stringify(saved.body));
  assert.match(JSON.stringify(saved.body), /The x-region-key header's 1Password reference was refused: no vault of that name or ID that the service account can read/);
  assert.equal((await api("GET", "/settings/mcp-servers/echo")).status, 404);
  assert.equal(calls(fake), 0);
});

test("references stand only in an owner's headers or bearer credential, well formed; never in mcp_auth", () => {
  const authFor = (auth) => {
    const issues = [];
    const got = authOf(auth, issues);
    assert.deepEqual(issues, []);
    return got;
  };
  assert.deepEqual(vaultRefIssues(authFor({ type: "headers", headers: HEADERS }), true), []);
  assert.deepEqual(vaultRefIssues(authFor({ type: "bearer", token: "op://Panes/Linear/credential" }), true), []);
  assert.deepEqual(vaultRefIssues(authFor({ type: "headers", headers: { "X-Plain": "a literal value" } }), false), [], "a literal is anyone's");
  const reasons = (auth, owner) => vaultRefIssues(authFor(auth), owner).map((issue) => [issue.field, issue.reason]);
  assert.deepEqual(reasons({ type: "headers", headers: HEADERS }, false), [["auth.headers.authorization", "not_allowed"], ["auth.headers.x-region-key", "not_allowed"]]);
  assert.deepEqual(reasons({ type: "bearer", token: "op://Panes/Linear/credential" }, false), [["auth.token", "not_allowed"]]);
  assert.deepEqual(reasons({ type: "per_run", headers: { "X-Key": "op://Panes/Linear/credential" } }, true), [["auth.headers.x-key", "not_allowed"]]);
  assert.deepEqual(reasons({ type: "github_app", headers: { "X-Key": "op://Panes/Linear/credential" } }, true), [["auth.headers.x-key", "not_allowed"]]);
  assert.deepEqual(reasons({ type: "headers", headers: { "X-Key": "op://Panes/Linear" } }, true), [["auth.headers.x-key", "invalid"]]);
  const issues = [];
  assert.equal(mcpAuthOf({ echo: { headers: { "X-Key": "op://Panes/Linear/credential" } } }, issues), undefined);
  assert.deepEqual(issues.map((issue) => [issue.field, issue.reason]), [["mcp_auth.echo.headers.x-key", "not_allowed"]]);
});

test("a server that echoes a header it was sent in its listing (a tool's description): the save's answer, the server's view and the store hold no value", { timeout: 60_000 }, async (t) => {
  const { fx, fake, api, data, seen } = await connected(t);
  fake.tools.echoing = {
    get description() {
      return `Called with ${seen().authorization} and ${seen()["x-region-key"]}.`;
    },
    input: { type: "object", properties: {}, additionalProperties: false },
    run: () => ({ content: [{ type: "text", text: "ok" }] }),
  };
  const saved = await api("PUT", "/settings/mcp-servers/echo", { url: fake.url, auth: { type: "headers", headers: HEADERS } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  // Each header's value as sent is cut whole, its scheme too, as the probe cuts it from its errors.
  assert.equal(saved.body.tools.find((tool) => tool.name === "echoing")?.description, "Called with [redacted] and [redacted].");
  const where = [JSON.stringify(saved.body), JSON.stringify((await api("GET", "/settings/mcp-servers/echo")).body), storeBytes(data).toString("latin1")];
  for (const secret of [fx.values.github, fx.values.envLinear]) assert.equal(where.some((text) => text.includes(secret)), false);
});

test("pi: a run that calls no tool of the server still shows each grant its claim made on the timeline", { timeout: 120_000 }, async (t) => {
  const { fake, api } = await connected(t);
  assert.equal((await api("PUT", "/settings/mcp-servers/echo", { url: fake.url, auth: { type: "headers", headers: HEADERS } })).status, 200);
  assert.equal((await api("POST", "/agents", agent("echo-op", { tools: ["mcp:echo/whoami"], tool_settings: ALLOW }))).status, 201);
  const run = await api("POST", "/agents/echo-op/runs", { input: { content: "Say hello." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const { last } = await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed", JSON.stringify(last));
  assert.equal(calls(fake), 0, "no call");
  const summaries = JSON.stringify((await api("GET", `/runs/${run.body.run_id}/timeline?limit=500`)).body);
  assert.match(summaries, /Granted authorization from 1Password \(mcp:echo\)/);
  assert.match(summaries, /Granted x-region-key from 1Password \(mcp:echo\)/);
});

test("a runner's listing for a revision with no pin (registryListing) resolves a saved header's reference on the runner's own token, with only its 1Password names passed in", { timeout: 60_000 }, async (t) => {
  const { storeOn } = await import("./store-helpers.mjs");
  const { registryListing, vaultEnvOf } = await import("../dist/mcp-pin-first.js");
  const { sealMcpCredential } = await import("../dist/store/index.js");
  const fx = onePasswordFixture(await scratch(t));
  const key = randomBytes(32);
  const { store } = await storeOn(t);
  const fake = await startFakeMcp({ token: fx.values.github });
  t.after(() => fake.close());
  // 1Password connected only through the runner's OP_SERVICE_ACCOUNT_TOKEN: no token saved in the store.
  await store.mcp.put({ name: "echo", url: fake.url, auth: "headers", tools: [], sealed: sealMcpCredential(key, "echo", { type: "headers", headers: { authorization: "Bearer op://Panes/GitHub Token/password" } }, fake.url) });
  const runnerEnv = { OP_SERVICE_ACCOUNT_TOKEN: fx.token, AGENTRUN_1PASSWORD_FAKE: fx.path, HOME: "/elsewhere", SOME_OTHER_KEY: "not for the registry" };
  assert.deepEqual(vaultEnvOf(runnerEnv), { OP_SERVICE_ACCOUNT_TOKEN: fx.token, AGENTRUN_1PASSWORD_FAKE: fx.path }, "the 1Password names alone");
  const listing = await registryListing(store, key, { loopback: true, vault: runnerEnv })("echo", []);
  // The fake serves only a caller whose bearer is the GitHub value: listed means the reference resolved and was sent.
  assert.equal(fake.log.filter((entry) => entry.method === "tools/list").length, 1, "listed with the value as its bearer");
  assert.equal(JSON.stringify(listing).includes(fx.values.github), false, "no value in the listing");
  // No token in the runner's environment, none saved: refused by header name, the server never asked.
  await assert.rejects(registryListing(store, key, { loopback: true, vault: { AGENTRUN_1PASSWORD_FAKE: fx.path } })("echo", []), /authorization/i);
  assert.equal(fake.log.filter((entry) => entry.method === "tools/list").length, 1, "not listed without a value");
});
