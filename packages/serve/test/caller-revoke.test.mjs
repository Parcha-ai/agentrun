// DELETE /v2/caller (caller/1): the key that carries the request revokes itself, as `agentrun logout` asks it to, and
// opens nothing from then on: the same 401 as a key never made. Only a key made in the console is revoked so: the
// owner's signed-in page is 403 (it ends by signing out) and the server's own token is 409 key_set_by_server (it is
// changed where the server is started), each with nothing changed. capabilities.features.caller_revoke says so.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { call, cookieOf, serve, withEnv } from "./support.mjs";

const SEAL = { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") };
/** A test password, no real one: one of the source export's declared fakes, and 12 characters, the owner's minimum. */
const PASSWORD = "not-a-secret";
const tokenOf = () => [...randomBytes(40)].map((byte) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[byte % 32]).join("");

async function send(server, method, path, headers = {}) {
  const res = await fetch(`${server.baseUrl}${path}`, { method, headers, redirect: "manual" });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: res.status, text, body };
}
const bearer = (token) => ({ authorization: `Bearer ${token}` });

test("DELETE /caller revokes the key that carries it, that key alone: 204, then 401 as a key never made; the server's token is 409 and the owner's page 403, nothing changed", async (t) => {
  withEnv(t, SEAL);
  const server = await serve(t, { accounts: true, openSetup: true, runner: false, token: tokenOf() });
  const origin = `http://127.0.0.1:${server.port}`;
  const set = await call(server.port, { method: "POST", path: "/v2/setup", headers: { "content-type": "application/json", origin }, body: { password: PASSWORD } });
  assert.equal(set.status, 201, set.text);
  const cookie = cookieOf(set);
  const make = async (name) => {
    const made = await call(server.port, { method: "POST", path: "/v2/settings/api-keys", headers: { cookie, origin, "content-type": "application/json" }, body: { name } });
    assert.equal(made.status, 201, made.text);
    return made.json;
  };
  const leaving = await make("laptop cli");
  const staying = await make("billing app");

  const caps = await send(server, "GET", "/capabilities");
  assert.equal(caps.body.features.caller_revoke, true, "capabilities say the server serves it");

  const revoked = await send(server, "DELETE", "/caller", bearer(leaving.api_key));
  assert.equal(revoked.status, 204, revoked.text);
  assert.equal(revoked.text, "");
  const after = await send(server, "GET", "/caller", bearer(leaving.api_key));
  const never = await send(server, "GET", "/caller", bearer(`${leaving.api_key.slice(0, -4)}AAAA`));
  assert.equal(after.status, 401, after.text);
  const sameful = ({ request_id, ...rest }) => rest;
  assert.deepEqual([after.status, sameful(after.body.error)], [never.status, sameful(never.body.error)], "the same 401 as a key never made, but for its request id");
  assert.equal((await send(server, "DELETE", "/caller", bearer(leaving.api_key))).status, 401, "a second revoke finds no key");

  const other = await send(server, "GET", "/caller", bearer(staying.api_key));
  assert.equal(other.status, 200, "another key still opens the server");
  const listed = await call(server.port, { method: "GET", path: "/v2/settings/api-keys", headers: { cookie, origin } });
  assert.deepEqual(listed.json.keys.map((key) => key.id), [staying.id], "the console lists the revoked key no more");

  const token = await send(server, "DELETE", "/caller", bearer(server.token));
  assert.equal(token.status, 409, token.text);
  assert.equal(token.body.error.code, "key_set_by_server");
  assert.match(token.body.error.message, /server's own token .* change it where the server is started/);
  assert.ok(!token.text.includes(server.token), "the answer holds no part of the token");
  assert.equal((await send(server, "GET", "/caller", bearer(server.token))).status, 200, "the server's token still opens it");

  const page = await send(server, "DELETE", "/caller", { cookie, origin, "content-type": "application/json" });
  assert.equal(page.status, 403, page.text);
  assert.equal(page.body.error.code, "forbidden");
  assert.match(page.body.error.message, /signed-in session is not revoked here: sign out/);
  assert.equal((await send(server, "GET", "/caller", { cookie })).status, 200, "the page's session still opens it");

  assert.equal((await send(server, "DELETE", "/caller")).status, 401, "no credential is 401");
});

test("on an API-only server, the operator's token is refused as the server's own: 409 key_set_by_server, and it still opens the server", async (t) => {
  const OPERATOR = tokenOf();
  const server = await serve(t, { runner: false, apiOnly: true, tokens: [{ id: "ops", token: OPERATOR }] });
  const refused = await send(server, "DELETE", "/caller", bearer(OPERATOR));
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.body.error.code, "key_set_by_server");
  assert.equal((await send(server, "GET", "/caller", bearer(OPERATOR))).status, 200);
});
