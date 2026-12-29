import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { RemoteConnectors } from "../dist/native/remote.js";
import { call, serve, serverLog } from "./support.mjs";

const now = Date.UTC(2026, 5, 1);
const digest = (text) => createHash("sha256").update(text).digest("hex");
const root = "/v2/connectors";
const enrollment = root + "/enrollment";

async function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const log = serverLog(t);
  const server = await serve(t, { runner: false, shed: false });
  const secrets = [server.token];
  const warnings = [];
  t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
  function clean(text) {
    assert.ok(!secrets.some((value) => text.includes(value)), "a private value escaped");
  }
  t.after(() => clean(log.text() + warnings.join("\n")));
  async function request(method, path, status, body, token = server.token) {
    const reply = await call(server.port, {
      method, path, body,
      headers: { authorization: "Bearer " + token, "content-type": "application/json", "x-request-id": "source-1" },
    });
    assert.equal(reply.status, status);
    assert.equal(reply.headers["cache-control"], "no-store");
    clean(JSON.stringify(reply.headers));
    if (reply.json?.enrollment_token) secrets.push(reply.json.enrollment_token);
    if (reply.json?.credential && !secrets.includes(reply.json.credential)) secrets.push(reply.json.credential);
    if (!reply.json?.enrollment_token && !reply.json?.credential) clean(reply.text);
    return reply;
  }
  async function enroll(label) {
    const reply = await request("POST", enrollment, 200, { label });
    const token = reply.json.enrollment_token;
    assert.ok(/^ar_enroll_[A-Za-z0-9_-]{43}$/.test(token));
    const wire = '{"enrollment_token":"' + token + '","expires_at":"2026-06-01T00:10:00.000Z","workspace_id":"local"}';
    assert.ok(reply.text === wire, "enrollment wire format changed");
    const kept = await server.store.settings.get("native.remote.enrollment." + digest(token));
    assert.equal(kept.label, label);
    assert.equal(kept.expires, now + 600_000);
    clean(JSON.stringify(kept));
    return token;
  }
  async function register(label) {
    const token = await enroll(label);
    const body = { installation_id: label, operation_id: "install", capabilities: { native_execution: true } };
    const registered = await request("POST", root, 200, body, token);
    const { connector, credential } = registered.json;
    assert.equal(connector.label, label);
    clean(JSON.stringify(connector));
    return { id: connector.id, credential };
  }
  return { request, enroll, register };
}

test("owner requests keep independent connector receivers, including across an enrollment wait", async (t) => {
  const { request, enroll } = await fixture(t);
  const receivers = [];
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  for (const name of ["list", "enroll", "revoke"]) {
    const original = RemoteConnectors.prototype[name];
    t.mock.method(RemoteConnectors.prototype, name, async function (...args) {
      receivers.push([name, this]);
      if (name === "enroll") {
        entered.resolve();
        await release.promise;
      }
      return original.apply(this, args);
    });
  }
  const pending = enroll("first");
  try {
    await Promise.race([entered.promise, pending]);
    const empty = await request("GET", root, 200);
    assert.equal(empty.text, '{"connectors":[]}');
  } finally {
    release.resolve();
    await pending;
  }
  const unknown = await request("DELETE", root + "/missing", 404);
  assert.equal(digest(unknown.text), "3ceb0adb7f8242947efc9268964a73ba57f6e579bc243b614e76084a3568f217");
  assert.deepEqual(receivers.map(([name]) => name), ["enroll", "list", "revoke"]);
  assert.equal(new Set(receivers.map(([, receiver]) => receiver)).size, 3);
});

test("owner enrollment keeps body refusals and the earlier bearer check", async (t) => {
  const { request } = await fixture(t);
  const malformed = await request("POST", enrollment, 400, "{");
  assert.equal(digest(malformed.text), "4e3d55f677b68bb8b26e252fe354a19e2649d8da7cd71c516c8ef23a3aca53f7");
  const invalid = await request("POST", enrollment, 422, { capabilities: { native_execution: false, config_sync: false } });
  assert.equal(digest(invalid.text), "48bab03cccc72b71512a8c064bd47f595028bfe4eb6c7cc56747a4fb3814de56");
  const denied = await request("POST", enrollment, 401, "{", "fixture-not-an-owner");
  assert.equal(digest(denied.text), "9679659d2b9ba85118c02ddb1451074785522f634ad30037d9ef22864b90b3b2");
  assert.equal(denied.headers["www-authenticate"], "Bearer");
});

test("owner revoke is repeatable and the other connector can still revoke itself", async (t) => {
  const { request, register } = await fixture(t);
  const a = await register("alpha");
  const b = await register("beta");
  const view = (label, status) => '{"id":"' + label + '","connector_id":"' + label + '","label":"' + label
    + '","created_at":"2026-06-01T00:00:00.000Z","last_seen_at":null,"status":"' + status
    + '","capabilities":{"observe":true,"native_execution":true,"history_import":false,"config_sync":false},"targets":[]}';
  const stable = (text) => text.replaceAll(a.id, "alpha").replaceAll(b.id, "beta");
  const listed = await request("GET", root, 200);
  const records = [a, b].sort((left, right) => left.id < right.id ? -1 : 1);
  const ordered = records.map((entry) => view(entry === a ? "alpha" : "beta", "offline"));
  assert.equal(stable(listed.text), '{"connectors":[' + ordered.join(",") + ']}');
  const gone = await request("DELETE", root + "/" + a.id, 200);
  assert.equal(stable(gone.text), '{"connector":' + view("alpha", "revoked") + '}');
  assert.equal((await request("DELETE", root + "/" + a.id, 200)).text, gone.text);
  const still = await request("GET", root, 200);
  assert.equal(still.json.connectors.find((entry) => entry.id === b.id).status, "offline");
  const own = await request("DELETE", root + "/" + b.id, 200, undefined, b.credential);
  assert.equal(stable(own.text), '{"connector":' + view("beta", "revoked") + '}');
});
