import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { observationHttp } from "../dist/observation/http.js";
import { Observations } from "../dist/observation/observer.js";
import { unifiedUsage } from "../dist/unified-usage.js";
import { release, stores } from "./runner-support.mjs";
import { raw } from "./store-target.mjs";

const DAY = 86_400_000;
const epoch = Date.UTC(2026, 0, 1);
const selection = { source_id: "pages", harness: "claude", mode: "harness", include_future_sessions: true };
const enrollment = {
  workspace_id: "local",
  installation_id: "de296326-cf90-4fe0-b32d-c2206bb7caad",
  operation_id: "f0eb6cc0-a4ec-48b0-a5de-abb9580c756d",
  display_name: "Fixture reader", cli_version: "test",
  adapters: [{ harness: "claude", adapter_version: "1", activity: "lifecycle" }],
  selections: [selection],
};
const event = (sequence, at, id = "0e78796f-dc78-40a4-8ac1-e3bf7df6cf9d") => ({
  event_id: id, source_id: "pages", external_session_id: "one", sequence, type: "session_observed",
  occurred_at: new Date(at).toISOString(), metadata: { harness: "claude", activity: "working" },
  usage: { model: "fixture-model", input_tokens: 10, output_tokens: 2 },
});
const batch = (revision, ...events) => ({ selections_revision: revision, events });
const edit = { selections_revision: 1, selections: [selection, { ...selection, source_id: "other" }] };

async function fixture(t) {
  const opened = await stores({ time: () => epoch });
  const sql = await raw(opened.file);
  t.after(async () => { await sql.close(); await release(opened); });
  let clock = epoch, tick = 0;
  const trace = [], secrets = new Map();
  const now = () => {
    const at = clock;
    trace.push(["now", at]);
    clock += tick;
    return at;
  };
  const capture = () => {
    if (!process.env.OBSERVATION_TRANSITION_CAPTURE) return;
    let bytes = JSON.stringify([t.name, trace]);
    for (const [secret, label] of secrets) bytes = bytes.replaceAll(secret, label);
    appendFileSync(process.env.OBSERVATION_TRANSITION_CAPTURE, bytes + "\n");
  };
  const observers = [opened.server, opened.runners[0]].map((store, peer) => {
    for (const method of ["get", "all", "putIfAbsent", "replaceIf"]) {
      const original = store.settings[method];
      store.settings[method] = async (...args) => {
        trace.push([peer, method, ...args]);
        const result = await original(...args);
        trace.push([peer, method + ":result", result]);
        return result;
      };
    }
    return new Observations(store, now);
  });
  let connector, credential;
  const request = async (method, path, body, token = "owner", peer = 0) => {
    const req = Object.assign(Readable.from(body === undefined ? [] : [JSON.stringify(body)]), {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    });
    const reply = {};
    await observationHttp(req, {
      writeHead(status, headers) { Object.assign(reply, { status, headers }); },
      end(bytes) { reply.bytes = bytes; },
    }, new URL("/api/v2/control" + path, "http://localhost"), observers[peer], header => header === "Bearer owner");
    const value = JSON.parse(reply.bytes);
    if (value.credential && !secrets.has(value.credential)) {
      const label = `fixture_credential_${secrets.size / 2 + 1}`;
      secrets.set(value.credential, label);
      secrets.set(createHash("sha256").update(value.credential).digest("hex"), `${label}_hash`);
    }
    trace.push(["http", method, path, reply]);
    return { ...reply, value };
  };
  const register = async () => {
    const response = await request("POST", "/connectors", enrollment);
    assert.equal(response.status, 200);
    ({ connector, credential } = response.value);
  };
  const stored = async () => {
    const row = await sql.get("SELECT value FROM settings WHERE key = ?", `observation.connector.${connector.id}`);
    trace.push(["raw", row?.value]);
    return row && JSON.parse(row.value);
  };
  await register();
  return {
    trace, capture, stored, request, observers, connector, credential, settings: opened.server.settings,
    path: `/connectors/${connector.id}`,
    setClock(at, step = 0) { clock = at; tick = step; },
    async usage() { trace.push(["usage", await unifiedUsage(opened.server, {}, clock)]); },
  };
}

test("connector lifecycle by event keeps the wire reply and stored state", async t => {
  const f = await fixture(t);
  assert.equal((await f.request("POST", f.path + "/events", batch(1, event(1, epoch)), f.credential)).status, 200);
  const seed = await f.stored();
  const key = `observation.connector.${f.connector.id}`;
  const expires = Date.parse(seed.credential_expires_at);
  const rows = [
    ["missing", 200, 404, 404, 404, 401],
    ["active", 409, 200, 200, 200, 200],
    ["expired", 409, 200, 200, 200, 401],
    ["revoked", 200, 200, 200, 200, 401],
  ];
  const restore = async (phase) => {
    if (phase === "missing") await f.settings.remove(key);
    else await f.settings.put(key, { ...seed, state: phase === "revoked" ? "revoked" : "active" });
    f.setClock(phase === "expired" ? expires : epoch + DAY, phase === "expired" ? 0 : 1);
  };
  await f.usage();
  for (const [phase, enrol, rotate, revoke, select, scoped] of rows) {
    for (const [name, method, path, body, token, status] of [
      ["enrol", "POST", "/connectors", enrollment, "owner", enrol],
      ["rotate", "POST", f.path + "/rotate-credential", {}, "owner", rotate],
      ["revoke", "DELETE", f.path, undefined, "owner", revoke],
      ["select", "PATCH", f.path + "/selections", edit, "owner", select],
      ["heartbeat", "POST", f.path + "/heartbeat", {}, f.credential, scoped],
      ["ingest", "POST", f.path + "/events", batch(1, event(2, epoch + DAY, "42608eea-49f5-4239-a47e-746532114b40")), f.credential, scoped],
    ]) {
      await restore(phase);
      f.trace.push(["case", phase, name]);
      const response = await f.request(method, path, body, token);
      assert.equal(response.status, status, `${phase} × ${name}`);
      const after = await f.stored();
      if (name === "select" && status === 200) {
        assert.equal(after.selections_revision, 2);
        assert.equal(after.state, phase === "revoked" ? "revoked" : "active");
      }
      if (response.value.credential) {
        assert.notEqual(response.value.credential, f.credential);
        assert.equal((await f.request("POST", f.path + "/heartbeat", {}, f.credential)).status, 401);
        assert.equal((await f.request("POST", f.path + "/heartbeat", {}, response.value.credential)).status, 200);
      }
      await f.usage();
    }
    await restore(phase);
    if (phase !== "expired") f.setClock(epoch + 8 * DAY);
    f.trace.push(["case", phase, "sweep"]);
    assert.equal((await f.observers[0].sweep()).pruned_connectors, phase === "missing" ? 0 : 1);
    await f.stored();
    await f.usage();
  }
  await restore("expired");
  for (const [at, connection] of [[expires, "offline"], [expires - 1, "offline"]]) {
    f.setClock(at);
    const listed = await f.request("GET", "/connectors");
    assert.equal(listed.value.items[0].state, "active");
    assert.equal(listed.value.items[0].connection_state, connection);
  }
  f.setClock(expires);
  assert.equal((await f.request("POST", f.path + "/heartbeat", {}, f.credential)).status, 401, "expiry equality");
  f.setClock(expires - 1);
  assert.equal((await f.request("POST", f.path + "/heartbeat", {}, f.credential)).status, 200, "expiry rollback");
  f.capture();
});

async function overlap(t, f, first, second) {
  const settings = f.observers[0].store.settings;
  const replace = settings.replaceIf;
  const arrived = Promise.withResolvers(), releaseWrite = Promise.withResolvers();
  t.after(() => releaseWrite.resolve());
  settings.replaceIf = async (...args) => {
    settings.replaceIf = replace;
    arrived.resolve();
    await releaseWrite.promise;
    return replace(...args);
  };
  const pending = first();
  await arrived.promise;
  try { await second(); }
  finally { releaseWrite.resolve(); }
  return pending;
}

for (const sweepFirst of [true, false]) {
  test(sweepFirst ? "stale sweep retries a committed revoke" : "stale revoke retries a committed sweep", async t => {
    const f = await fixture(t);
    assert.equal((await f.request("POST", f.path + "/events", batch(1, event(1, epoch)), f.credential)).status, 200);
    const before = await f.stored();
    f.setClock(epoch + 8 * DAY);
    const ops = [peer => f.observers[peer].sweep(), peer => f.request("DELETE", f.path, undefined, "owner", peer)];
    if (!sweepFirst) ops.reverse();
    await overlap(t, f, () => ops[0](0), () => ops[1](1));
    const after = await f.stored();
    assert.equal(after.state, "revoked", "sweep never restores the active row");
    assert.deepEqual(after.receipts, {}, "the older receipt is pruned by the winning or retried CAS");
    assert.deepEqual(after.sessions, before.sessions);
    assert.equal(after.credential_hash, before.credential_hash);
    assert.deepEqual(f.trace.filter(row => row[1] === "replaceIf:result").slice(-3).map(row => row[2]), [true, false, true]);
    assert.equal((await f.request("POST", f.path + "/heartbeat", {}, f.credential)).status, 401);
    await f.usage();
    const at = f.trace.length;
    assert.equal((await f.observers[0].sweep()).pruned_connectors, 0);
    assert.ok(!f.trace.slice(at).some(row => row[1] === "replaceIf"), "no-op sweep writes nothing");
    f.capture();
  });
}

for (const rotating of [true, false]) {
  test(rotating ? "credential is checked again after CAS loss" : "revision is checked again after CAS loss", async t => {
    const f = await fixture(t);
    const outcome = await overlap(t, f, () => rotating
      ? f.request("POST", f.path + "/heartbeat", {}, f.credential)
      : f.request("POST", f.path + "/events", batch(1, event(1, epoch)), f.credential), async () => {
      assert.equal((await (rotating
        ? f.request("POST", f.path + "/rotate-credential", {}, "owner", 1)
        : f.request("PATCH", f.path + "/selections", edit, "owner", 1))).status, 200);
    });
    assert.equal(outcome.status, rotating ? 401 : 409);
    assert.equal(outcome.value.detail.code, rotating ? "connector_unauthorized" : "connector_selection_revision_mismatch");
    assert.deepEqual((await f.stored()).receipts, {});
    await f.usage();
    f.capture();
  });
}

test("exhausted connector CAS returns the public busy refusal after 30 attempts", async t => {
  const f = await fixture(t);
  const before = await f.stored();
  let attempts = 0;
  f.observers[0].store.settings.replaceIf = async (...args) => {
    f.trace.push(["refused CAS", ...args]);
    attempts++;
    return false;
  };
  const response = await f.request("DELETE", f.path);
  assert.deepEqual([response.status, response.value.detail.code, attempts], [503, "connector_busy", 30]);
  assert.deepEqual(await f.stored(), before);
  await f.settings.put(`observation.connector.${f.connector.id}`, {
    ...before, receipts: { old: { hash: "fixture", occurred_at: new Date(epoch).toISOString() } },
  });
  f.setClock(epoch + 8 * DAY);
  attempts = 0;
  await assert.rejects(f.observers[0].sweep(), { status: 503, code: "connector_busy" });
  assert.equal(attempts, 30);
  assert.deepEqual(Object.keys((await f.stored()).receipts), ["old"]);
  f.capture();
});
