// GET /v2/caller (caller/1): who opened this request, read from its credential on each request and never kept. `kind` is
// one of the contract's (workspace_key, personal_key, session, server_token, oauth_grant); this server makes three of
// them: a signed-in console page is a session, a key made in the console is a workspace_key (its id and name as the
// console lists it), a server token is a server_token (its configured id, never anything of its bytes). `workspace` is
// the workspace the request acts in once the server has taken its AgentRun-Workspace header, else null: a header the
// server refuses on GET /agents is refused here the same way, never echoed. No credential, or one the server does not
// take, is 401; the answer never holds a piece of the secret that opened it.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { call, cookieOf, launchFor, serve, withEnv } from "./support.mjs";
import { meetsDocument } from "./webhook-support.mjs";

const { API_KEY_PREFIX } = await import("../dist/api-keys.js");

const SEAL = { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") };
/** A test password, no real one: one of the source export's declared fakes, and 12 characters, the owner's minimum. */
const PASSWORD = "not-a-secret";
const W1 = "org:acme.one_1";
const W2 = "org:other-2";

/** Every 4-character piece of `secret` that `text` holds. */
const pieces = (text, secret) => [...Array(secret.length - 3).keys()].map((i) => secret.slice(i, i + 4)).filter((piece) => text.includes(piece));
/** A server token of 40 capital letters and digits: no answer here holds four of those in a row, so a piece of it found
 *  in an answer is the token's, never chance. */
const tokenOf = () => [...randomBytes(40)].map((byte) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[byte % 32]).join("");

/** GET `path` on `server` with `headers`: its status, body text and parsed body. */
async function get(server, path, headers = {}) {
  const res = await fetch(`${server.baseUrl}${path}`, { headers, redirect: "manual" });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: res.status, text, body };
}

const bearer = (token) => ({ authorization: `Bearer ${token}` });

test("a server token is a server_token under its configured id; a console key is a workspace_key with its id and name; the owner's page is a session; none holds a piece of its secret", async (t) => {
  withEnv(t, SEAL);
  const server = await serve(t, { accounts: true, openSetup: true, runner: false, token: tokenOf() });
  const origin = `http://127.0.0.1:${server.port}`;
  const set = await call(server.port, { method: "POST", path: "/v2/setup", headers: { "content-type": "application/json", origin }, body: { password: PASSWORD } });
  assert.equal(set.status, 201, set.text);
  const cookie = cookieOf(set);

  const token = await get(server, "/caller", bearer(server.token));
  assert.equal(token.status, 200, token.text);
  assert.deepEqual(token.body, { kind: "server_token", key: { id: "default", name: "default" }, workspace: null });
  assert.deepEqual(pieces(token.text, server.token), [], "no piece of the token");
  await meetsDocument(server.api, "/caller", "get", "200", token.body);

  // A key is its public prefix (ar_key_, which the kind's own word shares a piece of) and its random part, the secret.
  // A random part that happens to share a 4-character piece with the right answer is made again, so a piece found in
  // the answer is the secret's, never chance.
  let made;
  for (let tries = 0; ; tries++) {
    made = await call(server.port, { method: "POST", path: "/v2/settings/api-keys", headers: { cookie, origin, "content-type": "application/json" }, body: { name: "billing app" } });
    assert.equal(made.status, 201, made.text);
    const right = JSON.stringify({ kind: "workspace_key", key: { id: made.json.id, name: "billing app" }, workspace: null });
    if (!pieces(right, made.json.api_key.slice(API_KEY_PREFIX.length)).length) break;
    assert.ok(tries < 20, "twenty keys each shared a piece with the answer");
    await call(server.port, { method: "DELETE", path: `/v2/settings/api-keys/${made.json.id}`, headers: { cookie, origin, "content-type": "application/json" } });
  }
  const key = await get(server, "/caller", bearer(made.json.api_key));
  assert.equal(key.status, 200, key.text);
  assert.deepEqual(key.body, { kind: "workspace_key", key: { id: made.json.id, name: "billing app" }, workspace: null });
  assert.deepEqual(pieces(key.text, made.json.api_key.slice(API_KEY_PREFIX.length)), [], "no piece of the key");
  await meetsDocument(server.api, "/caller", "get", "200", key.body);

  const page = await get(server, "/caller", { cookie });
  assert.equal(page.status, 200, page.text);
  assert.deepEqual(page.body, { kind: "session", key: null, workspace: null });
  for (const one of cookie.split("; ").map((pair) => pair.slice(pair.indexOf("=") + 1))) assert.deepEqual(pieces(page.text, one), [], "no piece of the cookie");
  await meetsDocument(server.api, "/caller", "get", "200", page.body);

  // Revoked, the key opens nothing: the same 401 as a key never made.
  const revoked = await call(server.port, { method: "DELETE", path: `/v2/settings/api-keys/${made.json.id}`, headers: { cookie, origin, "content-type": "application/json" } });
  assert.equal(revoked.status, 204, revoked.text);
  const after = await get(server, "/caller", bearer(made.json.api_key));
  assert.equal(after.status, 401, after.text);
  assert.equal(after.body.error.code, "unauthenticated");
});

test("an accounts-off console's launch session is a session", async (t) => {
  const server = launchFor(await serve(t, { runner: false }));
  const opened = await fetch(`http://127.0.0.1:${server.port}/?launch=${server.launchCode}`, { redirect: "manual" });
  await opened.text();
  const cookie = opened.headers.getSetCookie().map((line) => line.split(";")[0]).join("; ");
  assert.ok(cookie, `no session from the launch link (${opened.status})`);
  const page = await get(server, "/caller", { cookie });
  assert.equal(page.status, 200, page.text);
  assert.deepEqual(page.body, { kind: "session", key: null, workspace: null });
});

test("no credential, or one this server does not take, is 401: never a caller of null", async (t) => {
  const server = await serve(t, { runner: false });
  for (const headers of [{}, bearer(randomBytes(24).toString("hex")), bearer(`ar_key_${randomBytes(32).toString("base64url")}`), { authorization: "Basic bm8tb25lOm5vdGhpbmc=" }]) {
    const r = await get(server, "/caller", headers);
    assert.equal(r.status, 401, `${JSON.stringify(headers)}: ${r.text}`);
    assert.equal(r.body.error.code, "unauthenticated");
  }
});

test("on an API-only server each token is its configured id, and the workspace is the one the request acts in, read anew on every request", async (t) => {
  const SCOPED = tokenOf();
  const OPERATOR = tokenOf();
  const server = await serve(t, { runner: false, apiOnly: true, tokens: [{ id: "v2", token: SCOPED }, { id: "ops", token: OPERATOR }], workspaceTokens: ["v2"] });

  // Back to back, two workspaces, then the first again, then the operator's token with no workspace: each its own.
  const asked = [[SCOPED, W1], [SCOPED, W2], [OPERATOR, W2], [SCOPED, W1], [OPERATOR, undefined]];
  const seen = [];
  for (const [token, workspace] of asked) {
    const r = await get(server, "/caller", { ...bearer(token), ...(workspace ? { "agentrun-workspace": workspace } : {}) });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(pieces(r.text, token), [], "no piece of the token");
    seen.push(r.body);
  }
  assert.deepEqual(seen, [
    { kind: "server_token", key: { id: "v2", name: "v2" }, workspace: { id: W1, name: W1 } },
    { kind: "server_token", key: { id: "v2", name: "v2" }, workspace: { id: W2, name: W2 } },
    { kind: "server_token", key: { id: "ops", name: "ops" }, workspace: { id: W2, name: W2 } },
    { kind: "server_token", key: { id: "v2", name: "v2" }, workspace: { id: W1, name: W1 } },
    { kind: "server_token", key: { id: "ops", name: "ops" }, workspace: null },
  ]);
  // An API-only server serves no document: a plain server's is the same contract.
  const plain = await serve(t, { runner: false });
  for (const body of seen) await meetsDocument(plain.api, "/caller", "get", "200", body);
});

test("a workspace header the server refuses on GET /agents is refused on GET /caller the same way, never echoed", async (t) => {
  const SCOPED = randomBytes(24).toString("hex");
  const OPERATOR = randomBytes(24).toString("hex");
  const apiOnly = await serve(t, { runner: false, apiOnly: true, tokens: [{ id: "v2", token: SCOPED }, { id: "ops", token: OPERATOR }], workspaceTokens: ["v2"] });
  const plain = await serve(t, { runner: false });
  const asked = [
    [apiOnly, { ...bearer(OPERATOR), "agentrun-workspace": "not a workspace!" }],
    [apiOnly, { ...bearer(OPERATOR), "agentrun-workspace": "x".repeat(129) }],
    [apiOnly, bearer(SCOPED)],
    [apiOnly, { ...bearer(randomBytes(24).toString("hex")), "agentrun-workspace": W1 }],
    [plain, { ...bearer(plain.token), "agentrun-workspace": W1 }],
  ];
  for (const [server, headers] of asked) {
    const agents = await get(server, "/agents", headers);
    const caller = await get(server, "/caller", headers);
    assert.ok(agents.status >= 400 && agents.status < 500, `${JSON.stringify(headers)}: GET /agents ${agents.status}`);
    assert.deepEqual({ status: caller.status, code: caller.body?.error?.code, message: caller.body?.error?.message }, { status: agents.status, code: agents.body?.error?.code, message: agents.body?.error?.message }, JSON.stringify(headers));
    if (headers["agentrun-workspace"] && headers["agentrun-workspace"] !== W1) assert.ok(!caller.text.includes(headers["agentrun-workspace"]), "the refused header is not echoed");
  }
});

test("capabilities says the route is served (features.caller), and the document holds it as caller/1, closed", async (t) => {
  const server = await serve(t, { runner: false });
  const caps = await server.api("GET", "/capabilities");
  assert.equal(caps.body.features.caller, true);
  const doc = (await server.api("GET", "/openapi.json")).body;
  const op = doc.paths["/caller"]?.get;
  assert.ok(op, "GET /caller is in the document");
  assert.equal(op.operationId, "getCaller");
  assert.equal(op["x-agentrun-serve"], "caller/1");
  const schema = op.responses["200"].content["application/json"].schema;
  const resolved = schema.$ref ? schema.$ref.split("/").slice(1).reduce((at, part) => at[part], doc) : schema;
  assert.equal(resolved.additionalProperties, false);
  assert.deepEqual([...resolved.required].sort(), ["key", "kind", "workspace"]);
  assert.deepEqual([...resolved.properties.kind.enum].sort(), ["oauth_grant", "personal_key", "server_token", "session", "workspace_key"]);
  assert.ok(op.responses["401"], "401 is documented");
});
