// A real claim and MCP client against a local server. Count calls at the receiving end.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { queued, registryPin, storeOn } from "./store-helpers.mjs";
import { mcpForClaim } from "../dist/runner/mcp-run.js";
import { heldRedactor, keepText } from "../dist/runner/redact.js";

const sha = "a".repeat(40);
const read = { owner: "acme", repo: "widgets", path: "README.md", sha };
const scope = `acme/widgets@${sha}`;
async function open(t, setting = scope, expires = Date.now() + 3_600_000) {
  const previous = process.env.AGENTRUN_MCP_REPOSITORY_READ;
  process.env.AGENTRUN_MCP_REPOSITORY_READ = setting;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENTRUN_MCP_REPOSITORY_READ;
    else process.env.AGENTRUN_MCP_REPOSITORY_READ = previous;
  });
  const { store } = await storeOn(t);
  const seen = [], minted = [], revoked = [];
  const token = "not-a-secret-test-installation";
  const fake = await startFakeMcp({ token, gate(_url, message) {
    if (message?.method !== "tools/call") return;
    seen.push(message.params);
    return { status: 200, body: { jsonrpc: "2.0", id: message.id, result: { resultType: "complete", content: [{ type: "text", text: "file contents" }] } } };
  } });
  t.after(() => fake.close());
  const tools = ["get_file_contents", "create_issue"].map(name => ({ name, input_schema: { type: "object" } }));
  await store.mcp.put({ name: "gh", url: fake.url, auth: "github_app", tools, sealed: null });
  await queued(store, "run-1", { mcpPin: await registryPin(store) });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const mcp = await mcpForClaim({
    claim, store, sealKey: randomBytes(32), loopback: true, grants: tools.map(tool => "mcp:gh/" + tool.name),
    redact: heldRedactor(keepText), harness: { commit: async () => assert.fail("unexpected commit") },
    launchInput: {}, githubTimer: () => ({ clear() {} }), githubMcpOrigin: new URL(fake.url).origin,
    githubAppAccess: async () => ({
      target: { repo: "acme/widgets" },
      mint: async (target, permissions) => {
        minted.push({ target, permissions });
        return { ok: true, token, expires_at: expires };
      },
      revoke: async value => revoked.push(value),
    }),
  });
  t.after(() => mcp.release());
  const call = (args, name = "get_file_contents") => mcp.tools.find(tool => tool.name === "mcp__gh__" + name)
    .call(args, { signal: new AbortController().signal, callId: randomBytes(8).toString("hex") });
  return { call, seen, minted, revoked, release: mcp.release, log: fake.log };
}

test("a scoped GitHub App claim sends only the authorized file read, with contents read permission", async t => {
  const { call, seen, minted, revoked, release, log } = await open(t);
  assert.deepEqual(minted, [{ target: { repo: "acme/widgets" }, permissions: { contents: "read" } }]);
  for (const change of [{ repo: "other" }, { owner: "other" }, { sha: "b".repeat(40) }, { sha: undefined }, { ref: "main" }, { path: "../file" }]) {
    assert.match((await call({ ...read, ...change })).text, /not sent/i);
  }
  assert.match((await call(read, "create_issue")).text, /not sent/i);
  assert.equal(log.length, 0);
  assert.equal((await call(read)).text, "file contents");
  assert.match((await call({ ...read, repo: "other" })).text, /not sent/i);
  assert.deepEqual(seen.map(row => [row.name, row.arguments]), [["get_file_contents", read]]);
  await release();
  assert.equal(revoked.length, 1);
});

test("an invalid scope or an unrelated claim never mints a GitHub token", async t => {
  for (const setting of ["", "acme/widgets@main", "other/widgets@" + sha]) await t.test(setting || "empty", async t => {
    const { call, log, minted } = await open(t, setting);
    assert.match((await call(read)).text, /scope/i);
    assert.deepEqual(minted, []);
    assert.equal(log.length, 0);
  });
});

test("an expired GitHub App credential refuses even an authorized read before connection", async t => {
  const { call, log } = await open(t, scope, Date.now() - 1);
  assert.match((await call(read)).text, /expired/);
  assert.equal(log.length, 0);
});

test("the wire check accepts only protocol setup and the pinned read", async () => {
  const { githubReadRequest } = await import("../dist/github-read-scope.js");
  const url = "https://example.test/mcp/";
  const rpc = { method: "tools/call", params: { name: "get_file_contents", arguments: read } };
  const allowed = (message, at = url) => githubReadRequest(read, at, { method: "POST", body: JSON.stringify(message) });
  assert.ok(allowed(rpc));
  assert.ok(allowed({ method: "initialize" }));
  assert.equal(allowed(rpc, url + "?mode=write"), false);
  assert.equal(allowed([rpc]), false);
  assert.equal(allowed({ method: "resources/read" }), false);
  assert.equal(allowed({ ...rpc, params: { ...rpc.params, arguments: { ...read, ref: "main" } } }), false);
});
