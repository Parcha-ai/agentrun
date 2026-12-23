// The HTTP boundary, with fixed engine answers. Keep dispatch, workspace scope, body parsing,
// idempotency (including the file) and the secret metadata on the real server.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rmdir } from "node:fs/promises";
import { ServerResponse } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { format } from "node:util";
import { ApiError } from "../dist/errors.js";
import { startServe } from "../dist/index.js";
import { openStore } from "../dist/store/index.js";
import { Triggers } from "../dist/triggers.js";
import { call, clientOwnerSession, FAUX, NO_SLACK, scratch, serverLog, webhookLookup, withEnv } from "./support.mjs";

const at = "2026-09-15T10:00:00.000Z";
const minted = "plum-bay-minted-fixture";
const supplied = "orchard-given-fixture";
const privateText = "copper-harbour-private-fixture";
const id = "trg_contract";
const path = "/" + id;
const location = "/v2/triggers" + path;
const target = { kind: "start_run", agent_id: "agent", max_cost_usd: 0.625 };
const trigger = { id, source: { kind: "webhook" }, target };
const schedule = { id, source: { kind: "schedule" }, target };
const make = { source: trigger.source, target };
const signed = { name: "trigger:" + id, set: true, source: "console", changed_at: at };
const unset = { name: "trigger:" + id, set: false, source: null, changed_at: null };
const first = { ...trigger, secret: signed, signing_secret: minted };
const retry = { ...trigger, note: "Its secret was shown once, in the first answer; POST " + location + "/secret makes a new one." };
const workspace = "org:mine";
const hook = { url: "http://127.0.0.1:9/fixture", secret: supplied };
const failure = (code, message, extra) => ({ error: { code, message, retryable: code === "internal", request_id: "trigger", ...extra } });
const invalid = (field, reason, message) => failure("input_invalid", message, { fields: [{ field, reason, message }] });

async function fixture(t, { scoped = false, dynamic = false, beforeKeep, log } = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(at) });
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), RELEASE_TEST_API_KEY: privateText });
  const data = await scratch(t);
  const file = join(data, ".idempotency.json");
  const token = randomBytes(24).toString("hex");
  const lines = [];
  const stderr = serverLog(t);
  const errors = t.mock.method(ApiError.prototype, "body");
  const warning = (e) => lines.push(e.message);
  process.on("warning", warning);
  t.mock.method(console, "warn", (...args) => lines.push(format(...args)));
  function clean(value) {
    const text = JSON.stringify(value);
    for (const secret of [token, minted, supplied, privateText]) assert.ok(!text.includes(secret), "private fixture escaped");
  }
  t.after(() => {
    process.off("warning", warning);
    clean([stderr.text(), lines, errors.mock.calls.map((c) => c.this.message)]);
  });

  let store;
  // Keep this options object so a test can change the profile between requests. The scripted
  // trigger engine makes no launch, even when the route sees a configured hook.
  const options = {
    data, port: 0, faux: FAUX, token, accounts: !scoped, openSetup: !scoped,
    apiOnly: scoped && !dynamic, triggerClock: { now: () => Date.parse(at), arm: () => ({ clear() {} }) },
    webhookLookup, slackTarget: NO_SLACK, probeContainer: { where: "host" },
    openStore: async (config) => (store = await openStore(config)),
    log: (line) => { lines.push(line); log?.(line); },
    beforeKeep,
  };
  let server = await startServe(options);
  t.after(() => server.close());
  const page = scoped ? undefined : await clientOwnerSession(server);
  if (dynamic) options.apiOnly = true;
  async function restart() {
    await server.close();
    server = await startServe(options);
  }
  async function request(method, suffix, status, expected, {
    body, owner = false, scope = scoped ? workspace : undefined, key, replay = false, headers,
  } = {}) {
    const reply = await call(server.port, {
      path: "/v2/triggers" + suffix, method, body,
      headers: {
        "content-type": "application/json", "x-request-id": "trigger",
        ...(owner ? page : { authorization: "Bearer " + token, host: "127.0.0.1:7340" }),
        ...(scope ? { "agentrun-workspace": scope } : {}),
        ...(key === undefined ? {} : { "idempotency-key": key }), ...headers,
      },
    });
    clean(reply.headers);
    if (!expected?.signing_secret) clean(reply.text);
    assert.equal(reply.status, status, method + " " + suffix + " " + reply.json?.error?.code);
    assert.equal(reply.text, expected === undefined ? "" : JSON.stringify(expected));
    assert.equal(reply.headers["x-request-id"], "trigger");
    assert.equal(reply.headers["cache-control"], "no-store");
    assert.equal(reply.headers["content-type"], status === 204 ? undefined : "application/json");
    assert.equal(reply.headers["agentrun-workspace"], scope || undefined);
    assert.equal(reply.headers.location, status === 201 ? location : undefined);
    assert.equal(reply.headers["idempotent-replayed"], replay ? "true" : undefined);
  }
  return { request, file, options, store, lines, restart, clean };
}

test("a keyed webhook create shows a minted secret once, with the same replay after restart", async (t) => {
  const kept = [];
  const { request, file, restart, clean } = await fixture(t, { beforeKeep: (route, answer) => kept.push([route, answer]) });
  const create = t.mock.method(Triggers.prototype, "create", async () => ({ ...trigger, secret: minted }));
  const body = { ...make, name: "new" };
  const ask = { owner: true, body, key: "once" };
  await request("POST", "", 201, first, ask);
  assert.deepEqual(kept, [["/triggers", retry]]);
  const record = await readFile(file, "utf8");
  clean(record);
  assert.deepEqual(JSON.parse(record).entries[0][1].answer, { status: 201, body: retry, headers: { location } });
  await request("POST", "", 201, retry, { ...ask, replay: true });
  await restart();
  await request("POST", "", 201, retry, { body, key: "once", replay: true });
  assert.equal(create.mock.callCount(), 1);
  const [sent, { receipt }] = create.mock.calls[0].arguments;
  assert.deepEqual([sent, receipt.scope], [body, "triggers.create"]);
  await request("POST", "", 201, {
    ...trigger, secret: signed, secret_set: true,
    note: "Open the console to see this trigger's signing secret once: rotate it there.",
  }, { body });
});

test("a sender-provided secret uses the adapter for the returned source and never echoes its value", async (t) => {
  const { request } = await fixture(t);
  const stream = { ...trigger, source: { kind: "webhook", signature: "stream" } };
  t.mock.method(Triggers.prototype, "create", async () => stream);
  await request("POST", "", 201, {
    ...stream, secret: unset,
    note: "Stream makes this trigger's secret: give it on the trigger's page in the console (Set secret), or with PUT " +
      location + '/secret ({"secret": "swh_..."}) from the owner\'s signed-in session: the API token can\'t write a secret. Until then every request to its hook_url is refused.',
  }, { body: { source: stream.source, target } });
  const give = t.mock.method(Triggers.prototype, "give", async () => ({}));
  await request("PUT", path + "/secret", 422, invalid("extra", "not_allowed", "The body keeps no field extra."), {
    owner: true, body: { secret: supplied, extra: true },
  });
  assert.equal(give.mock.callCount(), 0);
  await request("PUT", path + "/secret", 200, { secret: signed }, { owner: true, body: { secret: supplied } });
  assert.deepEqual(give.mock.calls[0].arguments, [id, supplied]);
});

test("trigger rotation checks the session and framing before calling rotate", async (t) => {
  const { request } = await fixture(t);
  const rotate = t.mock.method(Triggers.prototype, "rotate", async () => ({ secret: minted }));
  const endpoint = path + "/secret";
  const console_url = "http://127.0.0.1:7340/#/triggers/" + id;
  const words = "Saving, replacing or removing a secret takes the owner's signed-in session in the console; the API token can't write secrets.";
  const refused = failure("forbidden", words + " Finish it in the console: " + console_url, { details: { console_url } });
  await request("POST", endpoint, 403, refused);
  await request("PUT", endpoint, 403, refused, { body: { secret: supplied } });
  const bad = invalid("body", "not_allowed", "Rotating a trigger's secret takes no body: send none, and the new secret is made here.");
  await request("POST", endpoint, 422, bad, { owner: true, body: {} });
  await request("POST", endpoint, 422, bad, { owner: true, headers: { "transfer-encoding": "chunked" } });
  assert.equal(rotate.mock.callCount(), 0);
  await request("POST", endpoint, 200, { secret: signed, signing_secret: minted }, { owner: true });
  assert.deepEqual(rotate.mock.calls[0].arguments, [id]);
});

test("scoped listing filters on active and archived ownership before building any view", async (t) => {
  const { request, store } = await fixture(t, { scoped: true });
  const trace = [];
  t.mock.method(store.agents, "list", async (filter) => {
    trace.push(filter);
    return [{ id: filter.archived ? "retired" : "active" }];
  });
  const rows = ["active", "other", "retired"].map((agent_id) => ({ ...schedule, id: agent_id }));
  t.mock.method(Triggers.prototype, "list", async (keep) => {
    const triggers = rows.filter((row) => !keep || keep(row.id));
    trace.push(triggers.map((row) => row.id));
    return { triggers };
  });
  await request("GET", "", 200, { triggers: [rows[0], rows[2]] });
  assert.deepEqual(trace.splice(0), [
    { archived: false, purged: true, workspace },
    { archived: true, purged: true, workspace },
    ["active", "retired"],
  ]);
  await request("GET", "", 200, { triggers: rows }, { scope: null });
  assert.deepEqual(trace, [["active", "other", "retired"]]);

  t.mock.method(store.triggers, "get", async () => ({ agentId: "other" }));
  t.mock.method(store.agents, "workspace", async () => "org:other");
  await request("GET", path + "/firings/%ZZ", 404, failure("not_found", "no trigger " + id));
});

test("API-only create checks hook availability before creation and shows the workspace its own secret", async (t) => {
  const { request, options } = await fixture(t, { scoped: true, dynamic: true });
  const create = t.mock.method(Triggers.prototype, "create", async () => ({ ...trigger, secret: minted }));
  const message = "Triggers are not set up on this server yet (it has no launch hook), so this webhook trigger's firings would have nowhere to go and it is not made here. Start its runs through the API until its operator sets the launch hook, e.g. \"schedule\"";
  const fields = [{ field: "source.kind", reason: "not_set_up_here", message, example: "schedule" }];
  await request("POST", "", 422, failure("input_invalid", message, { fields }), { body: make, key: "one" });
  assert.equal(create.mock.callCount(), 0);
  options.launchHook = hook;
  await request("POST", "", 201, first, { body: make, key: "one" });
  await request("POST", "", 201, retry, { body: make, key: "one", replay: true });
  assert.equal(create.mock.callCount(), 1);
  const rotate = t.mock.method(Triggers.prototype, "rotate", async () => ({ secret: minted }));
  await request("POST", path + "/secret", 200, { secret: signed, signing_secret: minted });
  assert.deepEqual(rotate.mock.calls[0].arguments, [id]);
});

test("a scoped PATCH reads the launch hook after get, with a separate rule for an operator", async (t) => {
  const { request, options } = await fixture(t, { scoped: true, dynamic: true });
  const trace = [];
  const changed = { ...trigger, enabled: true };
  t.mock.method(Triggers.prototype, "get", async (key) => {
    trace.push(["get", key]);
    options.launchHook = hook;
    return trigger;
  });
  t.mock.method(Triggers.prototype, "update", async (key, patch) => {
    trace.push(["patch", key, patch]);
    return changed;
  });
  const body = { name: "inbox", enabled: true };
  await request("PATCH", path, 200, { ...changed, secret: unset }, { body });
  const message = 'This server\'s own token turns a trigger on or off alone: send {"enabled": true} or {"enabled": false}, without name. A request in a workspace (AgentRun-Workspace) changes its other fields.';
  await request("PATCH", path, 422, invalid("name", "not_allowed", message), { body, scope: null });
  await request("GET", path, 200, { ...trigger, secret: unset });
  assert.deepEqual(trace, [["get", id], ["patch", id, body], ["get", id], ["get", id]]);
});

test("deleting a trigger masks the retry answer even when the save fails, logging only a code before replying", async (t) => {
  const trace = [];
  const { request, file, lines } = await fixture(t, {
    log: (line) => { if (line.includes("idempotency_not_saved")) trace.push("log"); },
  });
  const source = { kind: "composio", config: { region: "north" } };
  const body = { source, target };
  const created = { id, source, target };
  t.mock.method(Triggers.prototype, "create", async () => created);
  const ask = { body, key: "upstream" };
  await request("POST", "", 201, created, ask);
  const remove = t.mock.method(Triggers.prototype, "remove", async (key) => {
    trace.push(["remove", key]);
    return { upstream: "kept" };
  });
  const write = ServerResponse.prototype.writeHead;
  t.mock.method(ServerResponse.prototype, "writeHead", function (status, ...args) {
    trace.push(status);
    return write.call(this, status, ...args);
  });
  // A directory at the temporary file makes this one save fail without changing the kept file.
  await mkdir(file + ".partial");
  try {
    await request("DELETE", path, 200, { deleted: true, upstream: "kept" });
    assert.deepEqual(trace, [["remove", id], "log", 200]);
  } finally {
    await rmdir(file + ".partial");
  }
  const logged = lines.filter((line) => line.includes("idempotency_not_saved"));
  assert.equal(logged.length, 1);
  assert.match(logged[0], /trigger=trg_contract/);
  assert.match(logged[0], /error=EISDIR/);
  assert.ok(!logged[0].includes(file));
  const masked = { kind: "composio", config: { region: "[sealed]" }, sealed_config: ["region"] };
  await request("POST", "", 201, { ...created, source: masked }, { ...ask, replay: true });
  remove.mock.mockImplementation(async () => undefined);
  await request("DELETE", path, 204);
  assert.equal(remove.mock.callCount(), 2);
});

test("a successful delete saves the masked answer before returning an empty 204", async (t) => {
  const { request, file } = await fixture(t);
  const source = { kind: "composio", config: { list: "one" } };
  const created = { id, source, target };
  t.mock.method(Triggers.prototype, "create", async () => created);
  t.mock.method(Triggers.prototype, "remove", async () => undefined);
  await request("POST", "", 201, created, { body: { source, target }, key: "once" });
  await request("DELETE", path, 204);
  const record = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(record.entries[0][1].answer.body.source, {
    kind: "composio", config: { list: "[sealed]" }, sealed_config: ["list"],
  });
});

test("manual fire bounds the key before lookup and distinguishes a replay from a launch", async (t) => {
  const { request, options } = await fixture(t, { scoped: true, dynamic: true });
  const endpoint = path + "/fire";
  const keys = new Set();
  const trace = [];
  const firing = { key: "fir_saved", status: "sent", max_cost_usd: 0.625 };
  t.mock.method(Triggers.prototype, "get", async (key) => {
    trace.push(["get", key]);
    return schedule;
  });
  t.mock.method(Triggers.prototype, "fire", async (triggerId, key) => {
    trace.push(["fire", triggerId, key]);
    const created = !keys.has(key);
    keys.add(key);
    return { created, firing };
  });
  const bad = failure("bad_request", "Running a trigger now takes an Idempotency-Key of 1 to 255 characters: a retry with the same key fires it once.");
  for (const key of [undefined, "", "a".repeat(256)]) await request("POST", endpoint, 400, bad, { key });
  assert.deepEqual(trace, []);
  const message = "This server serves the run API only (AGENTRUN_API_ONLY=1), where a trigger is run now only if it may be on here: a schedule or a feed that starts runs, with the launch hook set, so its firing goes to your backend.";
  await request("POST", endpoint, 422, invalid("id", "not_an_option", message), { key: "a" });
  assert.deepEqual(trace.splice(0), [["get", id]]);
  options.launchHook = hook;
  const longest = "z".repeat(255);
  await request("POST", endpoint, 202, firing, { key: "a" });
  await request("POST", endpoint, 200, firing, { key: "a", replay: true });
  await request("POST", endpoint, 202, firing, { key: longest });
  assert.deepEqual(trace, ["a", "a", longest].flatMap((key) => [["get", id], ["fire", id, key]]));
  assert.equal(keys.size, 2);
});

test("history, conversation and release decode the second segment once and cut the host's words", async (t) => {
  const { request } = await fixture(t);
  const key = "team%2Fone";
  const segment = "team%252Fone";
  const rows = [{ key, status: "sent" }, { key: "previous", status: "started" }];
  t.mock.method(Triggers.prototype, "firings", async () => ({ firings: rows }));
  t.mock.method(Triggers.prototype, "firing", async (triggerId, name) => ({ triggerId, key: name }));
  t.mock.method(Triggers.prototype, "conversation", async (triggerId, name) => ({ triggerId, key: name, state: "open" }));
  const release = t.mock.method(Triggers.prototype, "release", async (triggerId, name, body, cut) => ({
    triggerId, key: name, error: cut(body.error),
  }));
  await request("GET", path + "/firings", 200, { firings: rows });
  await request("GET", path + "/firings/" + segment, 200, { triggerId: id, key });
  await request("GET", path + "/conversations/" + segment, 200, { triggerId: id, key, state: "open" });
  const malformed = failure("bad_request", "the path is not percent-encoded right");
  await request("GET", path + "/firings/%ZZ", 400, malformed);
  await request("POST", path + "/firings/%ZZ/release", 400, malformed, { body: "{" });
  const endpoint = path + "/firings/" + segment + "/release";
  await request("POST", endpoint, 400, failure("bad_request", "the body is not JSON"), { body: "{" });
  assert.equal(release.mock.callCount(), 0);
  const body = { error: "No run. Host saw " + privateText + "." };
  await request("POST", endpoint, 200, { triggerId: id, key, error: "No run. Host saw [redacted]." }, { body });
  assert.equal(release.mock.callCount(), 1);
});
