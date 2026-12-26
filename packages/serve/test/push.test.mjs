// Push to a person's phone (push.ts): a device registered at /v2/push/devices gets one message for each question a run
// asks, which says a run waits and carries its id, and nothing else. Through the server and its in-process runner, on the
// faux model, with a push service of the test's own on loopback: no network, no key.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { Push } from "../dist/push.js";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";
import { builtConsole, call, client, cookieOf, FAUX, follow, scratch, serve } from "./support.mjs";

const TOKEN = "ExponentPushToken[device-one-0001]";
const OTHER = "ExponentPushToken[device-two-0002]";
/** The faux model asks "Which region should I use?" (fixtures/faux-model.mjs). */
const TASK = "Pick a region.";
const DEVICE = "device-00000001";
const ON = { pushDevices: true, faux: FAUX };

const until = async (done, what, ms = 30_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};
const settle = (ms = 800) => new Promise((resolve) => setTimeout(resolve, ms));

/** Expo's push service as far as the server uses it: /send answers a ticket per message, /getReceipts a receipt per id.
 *  `ticket(message)`, `receipt(id)` and `status()` steer what it answers. */
async function expo(t, steer = {}) {
  const got = { sends: [], receipts: [], raw: [] };
  let n = 0;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      // A request the server cut as it closed.
      if (!raw.endsWith("]") && !raw.endsWith("}")) return void res.destroy();
      const body = JSON.parse(raw);
      got.raw.push(`${req.url}\n${JSON.stringify(req.headers)}\n${raw}`);
      const status = steer.status?.() ?? 200;
      if (status !== 200) return void res.writeHead(status).end("busy");
      const send = req.url.endsWith("/send");
      (send ? got.sends : got.receipts).push(body);
      const answered = send
        ? body.map((message) => steer.ticket?.(message) ?? { status: "ok", id: `ticket-${++n}` })
        : Object.fromEntries(body.ids.map((id) => [id, steer.receipt?.(id) ?? { status: "ok" }]));
      setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: answered })), steer.delay?.() ?? 0).unref();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.close(resolve), server.closeAllConnections())));
  return { got, url: `http://127.0.0.1:${server.address().port}`, messages: () => got.sends.flat() };
}

const asker = async (api) => assert.equal((await api("POST", "/agents", { definition: { id: "asks", name: "Stock keeper", instructions: "Answer.", tools: ["ask_person"] } })).status, 201);
const ask = async (api) => {
  const started = await api("POST", "/agents/asks/runs", { input: { content: TASK } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  return started.body.run_id;
};
const register = (api, id = DEVICE, token = TOKEN, platform = "android") => api("PUT", `/push/devices/${id}`, { platform, token });

test("off by default: capabilities say so, the routes are 501 and nothing is sent", { timeout: 60_000 }, async (t) => {
  const push = await expo(t);
  const server = await serve(t, { faux: FAUX, push: { target: push.url } });
  assert.equal((await server.api("GET", "/capabilities")).body.features.push_devices, false);
  const put = await register(server.api);
  assert.equal(put.status, 501, JSON.stringify(put.body));
  assert.equal(put.body.error.code, "unsupported_here");
  assert.equal((await server.api("DELETE", `/push/devices/${DEVICE}`)).status, 501);
  await asker(server.api);
  await follow(server.api, await ask(server.api), ["input_required"]);
  await settle();
  assert.deepEqual(push.got.raw, []);
});

test("one message for each question and device, holding the run's id and no word of the run; the token in no answer and no log", { timeout: 90_000 }, async (t) => {
  const push = await expo(t);
  const lines = [];
  const server = await serve(t, { ...ON, push: { target: push.url, receiptsAfterMs: 100 }, log: (line) => lines.push(line) });
  assert.equal((await server.api("GET", "/capabilities")).body.features.push_devices, true);
  assert.equal((await register(server.api)).status, 204);
  assert.equal((await register(server.api)).status, 204, "the same again, as each start of the app sends it");
  assert.equal((await register(server.api, "device-00000002", OTHER, "ios")).status, 204);
  await asker(server.api);
  const runId = await ask(server.api);
  await follow(server.api, runId, ["input_required"]);
  await until(() => push.got.receipts.length, "the receipts read");
  await settle();
  const message = (to) => ({ to, title: "AgentRun", body: "A run needs your answer.", data: { run_id: runId } });
  assert.deepEqual(push.got.sends.map((batch) => [...batch].sort((a, b) => a.to.localeCompare(b.to))), [[message(TOKEN), message(OTHER)]]);
  assert.deepEqual(push.got.receipts, [{ ids: ["ticket-1", "ticket-2"] }]);
  for (const request of push.got.raw) for (const word of ["region", "Which", "Stock keeper", "asks"]) assert.ok(!request.includes(word), `the push service was sent ${word}: ${request}`);

  // Its next question is another message.
  assert.equal((await server.api("POST", `/runs/${runId}/messages`, { content: "eu" })).status, 202);
  await follow(server.api, runId, ["completed"]);
  await settle();
  assert.equal(push.messages().length, 2, "an answer and an end are no question");
  assert.equal((await server.api("POST", `/runs/${runId}/messages`, { content: "Ask me now." })).status, 202);
  await follow(server.api, runId, ["input_required"]);
  await until(() => push.messages().length === 4, "the second question pushed to both devices");

  assert.ok(!JSON.stringify((await server.store.settings.all({ prefix: "push_device:" }))).includes("device-one"), "the token is kept sealed");
  assert.ok(lines.every((line) => !line.includes("PushToken")), "no log line holds a token");
  assert.equal((await server.api("DELETE", `/push/devices/${DEVICE}`)).status, 204);
  assert.equal((await server.api("DELETE", `/push/devices/${DEVICE}`)).status, 204, "gone already");
  assert.equal((await server.store.settings.all({ prefix: "push_device:" })).length, 1);
});

test("after a restart a question told is not sent again, and one not yet sent is", { timeout: 120_000 }, async (t) => {
  let down = false;
  const push = await expo(t, { status: () => (down ? 503 : 200) });
  const data = join(await scratch(t), "agents");
  const options = { ...ON, data, push: { target: push.url, retryMs: [1_500, 1_500, 1_500, 1_500] } };
  const first = await serve(t, options);
  assert.equal((await register(first.api)).status, 204);
  await asker(first.api);
  const told = await ask(first.api);
  await until(() => push.messages().length === 1, "the first question pushed");
  down = true;
  const waiting = await ask(first.api);
  await follow(first.api, waiting, ["input_required"]);
  await until(() => push.got.raw.length === 2, "a try the service refused");
  await first.close();
  down = false;
  const second = await serve(t, options);
  await until(() => push.messages().length === 2, "the queued question sent by the next server");
  await settle(2_500);
  assert.deepEqual(push.messages().map((m) => m.data.run_id), [told, waiting]);
  await second.close();
});

test("a person hears within seconds when the push service refuses the first try, on the server's own schedule", { timeout: 60_000 }, async (t) => {
  let tries = 0;
  const push = await expo(t, { status: () => (tries++ === 0 ? 503 : 200) });
  const server = await serve(t, { ...ON, push: { target: push.url } });
  assert.equal((await register(server.api)).status, 204);
  await asker(server.api);
  await ask(server.api);
  await until(() => tries === 1, "the refused try");
  await until(() => push.messages().length === 1, "the second try", 3_000);
});

test("with no device a question is not queued at all", { timeout: 60_000 }, async (t) => {
  const push = await expo(t);
  const server = await serve(t, { ...ON, push: { target: push.url } });
  await asker(server.api);
  const runId = await ask(server.api);
  await follow(server.api, runId, ["input_required"]);
  await settle(1_500);
  assert.deepEqual(await server.store.channels.told("push-out", runId), []);
  assert.deepEqual(push.got.raw, []);
});

test("a question answered before its message is sent is not sent", { timeout: 90_000 }, async (t) => {
  let down = true;
  let tries = 0;
  const push = await expo(t, { status: () => (down ? (tries++, 429) : 200) });
  const server = await serve(t, { ...ON, push: { target: push.url, retryMs: [2_000, 100] } });
  assert.equal((await register(server.api)).status, 204);
  await asker(server.api);
  const runId = await ask(server.api);
  await until(() => tries === 1, "the first try");
  assert.equal((await server.api("POST", `/runs/${runId}/messages`, { content: "eu" })).status, 202);
  await follow(server.api, runId, ["completed"]);
  down = false;
  await settle(3_500);
  assert.deepEqual(push.messages(), []);
  assert.equal((await server.api("GET", `/runs/${runId}`)).body.status, "completed", "a push that failed never touches the run");
});

test("a question that cannot be read when its message is due is tried again, not taken as answered", { timeout: 90_000 }, async (t) => {
  let tries = 0;
  const push = await expo(t, { status: () => (tries++ === 0 ? 503 : 200) });
  const data = join(await scratch(t), "agents");
  const server = await serve(t, { ...ON, data, push: { target: push.url, retryMs: [1_000, 300, 300, 300, 300, 300, 300, 300, 300, 300] } });
  assert.equal((await register(server.api)).status, 204);
  await asker(server.api);
  const runId = await ask(server.api);
  await until(() => tries === 1, "the refused try");
  // Launch values that do not open here withhold the run's words, its question too.
  const db = await raw(join(data, "store.sqlite"), { timeout: 15_000 });
  t.after(() => db.close());
  const seal = (bytes) => db.run("UPDATE run_launch SET sealed = ? WHERE run_id = ?", bytes, runId);
  await seal(Buffer.from("not a seal"));
  const post = () => db.get("SELECT state, reason FROM channel_posts WHERE moment = 'run.needs_input' AND run_id = ?", runId);
  await until(async () => (await post()).reason === "its question could not be read", "a try that could not read the question");
  assert.deepEqual(push.messages(), []);
  await seal(null);
  await until(() => push.messages().length === 1, "the message, once the question can be read");
});

test("a device the push service no longer knows is removed, by its ticket or by its receipt", { timeout: 90_000 }, async (t) => {
  const gone = { status: "error", message: `"${TOKEN}" is not registered`, details: { error: "DeviceNotRegistered" } };
  const push = await expo(t, {
    ticket: (message) => (message.to === TOKEN ? gone : { status: "ok", id: "ticket-other" }),
    receipt: () => ({ status: "error", details: { error: "DeviceNotRegistered" } }),
  });
  const lines = [];
  const server = await serve(t, { ...ON, push: { target: push.url, receiptsAfterMs: 500 }, log: (line) => lines.push(line) });
  assert.equal((await register(server.api)).status, 204);
  assert.equal((await register(server.api, "device-00000002", OTHER)).status, 204);
  await asker(server.api);
  await ask(server.api);
  const left = async () => (await server.store.settings.all({ prefix: "push_device:" })).map((row) => row.key);
  await until(async () => (await left()).length === 0, "both devices removed");
  assert.deepEqual(push.got.receipts, [{ ids: ["ticket-other"] }]);
  assert.ok(lines.every((line) => !line.includes("PushToken")), "the service's words, which quote the token, are not logged");
});

test("a key changes only the devices it registered, and a revoked key's device gets nothing", { timeout: 90_000 }, async (t) => {
  const push = await expo(t);
  const password = ["not-a-secret", "owner"].join("-");
  const server = await serve(t, { ...ON, push: { target: push.url }, accounts: true, openSetup: true, console: await builtConsole(t) });
  const origin = `http://127.0.0.1:${server.port}`;
  const headers = { "content-type": "application/json", origin };
  const made = await call(server.port, { method: "POST", path: "/v2/setup", headers, body: { password } });
  assert.equal(made.status, 201, made.text);
  const cookie = cookieOf(made);
  const key = async (name) => {
    const res = await call(server.port, { method: "POST", path: "/v2/settings/api-keys", headers: { ...headers, cookie }, body: { name } });
    assert.equal(res.status, 201, res.text);
    const body = JSON.parse(res.text);
    return { id: body.id, api: client(server.baseUrl, body.api_key) };
  };
  const phone = await key("phone");
  const other = await key("other");
  assert.equal((await register(phone.api)).status, 204);
  const taken = await register(other.api, DEVICE, OTHER);
  assert.equal(taken.status, 403, JSON.stringify(taken.body));
  assert.equal((await other.api("DELETE", `/push/devices/${DEVICE}`)).status, 403);

  assert.equal((await call(server.port, { method: "DELETE", path: `/v2/settings/api-keys/${phone.id}`, headers: { ...headers, cookie } })).status, 204);
  await asker(server.api);
  await follow(server.api, await ask(server.api), ["input_required"]);
  await settle(1_500);
  assert.deepEqual(push.messages(), []);
  // The phone signs in again with a new key, under the same device id.
  assert.equal((await register(other.api, DEVICE, OTHER)).status, 204);
  await ask(server.api);
  await until(() => push.messages().length === 1, "the device pushed to under its new key");
  assert.equal(push.messages()[0].to, OTHER);
});

test("a phone signed in by another person is theirs alone: it no longer hears for the first one, whose other phone does", { timeout: 60_000 }, async (t) => {
  const push = await expo(t);
  const { store } = await storeOn(t);
  const live = new Set(["first", "second"]);
  const server = new Push(store, Buffer.alloc(32, 1), () => undefined, { enabled: true, target: push.url, secretOf: (owner) => (live.has(owner) ? owner : undefined) });
  t.after(() => server.close());
  const put = async (owner, id, token) => {
    await server.register(owner, id, { platform: "android", token });
    await settle(5);
  };
  const devices = async () => (await store.settings.all({ prefix: "push_device:" })).map((row) => `${row.value.owner} ${row.value.id}`).sort();
  await put("first", DEVICE, TOKEN);
  await put("first", "device-00000002", OTHER);
  await put("second", "device-00000003", TOKEN);
  assert.deepEqual(await devices(), ["first device-00000002", "second device-00000003"]);
  // The app registers at each start: the same again takes nothing from anyone.
  await put("first", "device-00000002", OTHER);
  await put("second", "device-00000003", TOKEN);
  assert.deepEqual(await devices(), ["first device-00000002", "second device-00000003"]);

  // The second person signs out: nobody is left on that phone.
  await server.unregister("second", "device-00000003");
  assert.deepEqual(await devices(), ["first device-00000002"]);

  // A full server: a phone that changes hands takes the place it had.
  for (let i = 0; i < 99; i++) await server.register("first", `many-${String(i).padStart(8, "0")}`, { platform: "android", token: `ExponentPushToken[t${i}]` });
  await put("second", "device-00000003", OTHER);
  assert.equal((await devices()).length, 100);
  assert.ok((await devices()).includes("second device-00000003") && !(await devices()).includes("first device-00000002"));
  await assert.rejects(server.register("second", "device-00000004", { platform: "android", token: TOKEN }), /at most 100 push devices/);
});

test("two registrations of one phone that overlap leave the later one", { timeout: 60_000 }, async (t) => {
  const push = await expo(t);
  const { store } = await storeOn(t);
  // The first person's row is written only once the second's registration is through.
  let written;
  const second = new Promise((resolve) => (written = resolve));
  const { settings } = store;
  const late = { ...Object.fromEntries(["get", "all", "remove", "replaceIf"].map((name) => [name, (...args) => settings[name](...args)])), putIfAbsent: async (...args) => (await second, settings.putIfAbsent(...args)) };
  const on = (kept) => {
    const server = new Push(kept, Buffer.alloc(32, 1), () => undefined, { enabled: true, target: push.url, secretOf: (owner) => owner });
    t.after(() => server.close());
    return server;
  };
  const body = { platform: "android", token: TOKEN };
  const devices = async () => (await store.settings.all({ prefix: "push_device:" })).map((row) => row.value.id);
  const first = on({ settings: late, channels: store.channels, flush: () => store.flush() }).register("first", DEVICE, body);
  await settle(5);
  const server = on(store);
  await server.register("second", "device-00000002", body);
  written();
  await first;
  assert.deepEqual(await devices(), ["device-00000002"]);

  // In one instant: one of them stays, whichever.
  for (let i = 0; i < 10; i++) {
    await Promise.all([server.register("first", `first-${i}-00001`, body), server.register("second", `second-${i}-0001`, body)]);
    assert.equal((await devices()).length, 1);
  }
});

test("a server closed while the push service has a message: answered in time it is told once, else the next server sends it", { timeout: 120_000 }, async (t) => {
  let delay = 700;
  const push = await expo(t, { delay: () => delay });
  const data = join(await scratch(t), "agents");
  const start = () => serve(t, { ...ON, data, push: { target: push.url } });
  const first = await start();
  assert.equal((await register(first.api)).status, 204);
  await asker(first.api);
  await ask(first.api);
  await until(() => push.messages().length === 1, "the push service has the message");
  await first.close();
  const second = await start();
  await settle(2_000);
  assert.equal(push.messages().length, 1, "told once");

  // No answer while it closes: whether it arrived is not known, and silence would be worse than twice.
  delay = 60_000;
  await ask(second.api);
  await until(() => push.messages().length === 2, "the push service has the second message");
  const closing = Date.now();
  await second.close();
  assert.ok(Date.now() - closing < 10_000, "a silent push service does not hold a server up");
  delay = 0;
  await start();
  await until(() => push.messages().length === 3, "sent by the next server");
});

test("a question that reads as gone in a closing server is asked for again by the next", { timeout: 30_000 }, async (t) => {
  const push = await expo(t);
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const server = () => new Push(store, Buffer.alloc(32, 1), () => undefined, { enabled: true, target: push.url, secretOf: () => "made-up" });
  const first = server();
  await first.register("owner", DEVICE, { platform: "android", token: TOKEN });
  let answer;
  const asked = new Promise((reading) => first.start(() => new Promise((resolve) => ((answer = resolve), reading()))));
  assert.equal(await first.emit({ run_id: "run-1", pending: { kind: "question" } }, { kind: "question" }, "one"), "queued");
  await asked;
  const closing = first.close();
  answer(undefined);
  await closing;
  assert.deepEqual(push.messages(), []);

  const second = server();
  t.after(() => second.close());
  second.start(async () => ({ marker: "one", askedAt: new Date().toISOString() }));
  await until(() => push.messages().length === 1, "the next server tells it", 5_000);
});

test("a server token given another value, under the same id, silences the devices the old one registered", { timeout: 120_000 }, async (t) => {
  const push = await expo(t);
  const data = join(await scratch(t), "agents");
  const entry = (secret) => ({ id: "team", token: ["list", secret, "0123456789abcdef0123456789abcdef"].join("-") });
  const start = (main, listed) => serve(t, { ...ON, data, push: { target: push.url }, token: ["main", main, "0123456789abcdef0123456789abcdef"].join("-"), tokens: [entry(listed)] });
  const first = await start("old", "old");
  assert.equal((await register(first.api)).status, 204);
  assert.equal((await register(client(first.baseUrl, entry("old").token), "device-00000002", OTHER)).status, 204);
  await asker(first.api);
  await ask(first.api);
  await until(() => push.messages().length === 2, "both devices hear under the tokens that registered them");
  await first.close();

  // Only the list's entry keeps its value.
  const second = await start("new", "old");
  await ask(second.api);
  await until(() => push.messages().length > 2, "the device of the unchanged token");
  await settle();
  assert.deepEqual(push.messages().slice(2).map((m) => m.to), [OTHER]);
  await second.close();

  const third = await start("new", "new");
  await ask(third.api);
  await settle(1_500);
  assert.equal(push.messages().length, 3, "a list entry's changed secret silences its device too");
  // The phone signs in again with the new token, under the same device id.
  assert.equal((await register(third.api)).status, 204);
  const heard = await ask(third.api);
  await until(() => push.messages().length > 3, "the device heard again");
  assert.deepEqual(push.messages().slice(3).map((m) => [m.to, m.data.run_id]), [[TOKEN, heard]]);
});

test("a device hears only of questions asked after it was registered, and a new push token is no new registration", { timeout: 120_000 }, async (t) => {
  const push = await expo(t);
  const data = join(await scratch(t), "agents");
  const options = { ...ON, data, push: { target: push.url } };
  const first = await serve(t, options);
  await asker(first.api);
  const old = [await ask(first.api), await ask(first.api)];
  for (const runId of old) await follow(first.api, runId, ["input_required"]);
  await settle();
  assert.equal((await register(first.api)).status, 204);
  await first.close();
  // The restart reads every run that still waits.
  const second = await serve(t, options);
  await settle(2_500);
  assert.deepEqual(push.messages(), [], "nothing of what already waited");

  const row = async () => (await second.store.settings.all({ prefix: "push_device:" }))[0].value;
  const { created_at } = await row();
  assert.equal((await register(second.api, DEVICE, OTHER)).status, 204);
  assert.equal((await row()).created_at, created_at, "the same registration under a new push token");
  const runId = await ask(second.api);
  await until(() => push.messages().length === 1, "a question asked since");
  assert.deepEqual(push.messages().map((m) => [m.to, m.data.run_id]), [[OTHER, runId]]);
});

test("what is not a registration is refused and never repeated back, and a server keeps at most 100 devices", { timeout: 90_000 }, async (t) => {
  const push = await expo(t);
  const server = await serve(t, { ...ON, push: { target: push.url } });
  const secretLooking = "not-a-push-token-7f3a9c";
  for (const [id, body] of [
    [DEVICE, { platform: "android", token: secretLooking }],
    [DEVICE, { platform: "web", token: TOKEN }],
    [DEVICE, { platform: "android", token: TOKEN, extra: secretLooking }],
    ["short", { platform: "android", token: TOKEN }],
  ]) {
    const res = await server.api("PUT", `/push/devices/${id}`, body);
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.ok(!JSON.stringify(res.body).includes(secretLooking) && !JSON.stringify(res.body).includes("device-one"), JSON.stringify(res.body));
  }
  for (let i = 0; i < 100; i++) assert.equal((await register(server.api, `device-${String(i).padStart(8, "0")}`, `ExponentPushToken[t${i}]`)).status, 204);
  const full = await register(server.api, "device-one-too-many", TOKEN);
  assert.equal(full.status, 409, JSON.stringify(full.body));
  assert.equal(full.body.error.code, "push_devices_full");
  await asker(server.api);
  await ask(server.api);
  await until(() => push.got.sends.length, "one request");
  assert.equal(push.got.sends[0].length, 100);
});

test("a test's push service is on this machine or the server does not start", async (t) => {
  await assert.rejects(serve(t, { ...ON, push: { target: "http://push.example.com" } }), /on this machine/);
});
