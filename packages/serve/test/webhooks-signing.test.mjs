// The outbound webhook's signature, idempotency and custody: every message signed by the Standard Webhooks spec under a
// secret the server makes, shows once and keeps sealed in the store; each moment of a run told once, under one webhook-id,
// across restarts; the API's shapes. The outbox's durability (tries, a 410, restarts, the store refusing a write) is
// webhooks-outbox.test.mjs. Each case has a server of its own.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { LoopWatch } from "../dist/liveness.js";
import { DEFAULT_SHED } from "../dist/load-shed.js";
import { openSqliteStore } from "../dist/store/index.js";
import { signatureOf, waitMarkerOf, Webhooks } from "../dist/webhooks.js";
import { verify } from "../dist/standard-webhooks.js";
import { raw } from "./store-target.mjs";
import { client, follow, scratch, secretWritePath, serve, startRun, webhookDeliveryLog } from "./support.mjs";
import {
  askerStore, endedInStore, endNotice, filesIn, nothingPending, hadWebhook, meetsDocument, noticed, noticeId, ofType, onDisk, outboxOf, parkedOnQuestion, receiver, reclaimed,
  settled, startWithRunner, verifies, waitNotice, Webhook, webhookOn,
  PRIVATE_OK, shownUrl,
} from "./webhook-support.mjs";

// Server seal keys share this process's redaction registry. Starting and stopping unrelated servers during a view
// can exhaust its bounded cut retries and correctly withhold the title. Isolate these fixture lifetimes so the
// signature/title assertions test one server; the webhook's own concurrent delivery remains exercised below.

// Removing the outbound webhook takes its secret with it: the client sends it from the owner's session, as the console does.
secretWritePath(["DELETE"], /^\/settings\/webhook$/);

/** `count` runs copied from run `template` (its row and its launch, so its view reads as its own), each created and ended
 *  in ONE transaction on a connection of the test's own: the server's reads see none of them, then all of them at once, so
 *  each starts and ends between two of its reads, however it reads. Their ids, oldest first. */
async function startedAndEndedAtOnce(data, template, count) {
  const db = await raw(join(data, "store.sqlite"), { timeout: 10_000 });
  try {
    const columns = (await db.all("PRAGMA table_info(runs)")).map((c) => c.name);
    const copied = (set) => columns.map((c) => (c in set ? set[c] : c)).join(", ");
    const ids = [];
    const at = Date.now();
    await db.exec("BEGIN IMMEDIATE");
    for (let i = 0; i < count; i++) {
      const id = `run-at-once-${String(i).padStart(3, "0")}`;
      ids.push(id);
      await db.run(`INSERT INTO runs (${columns.join(", ")}) SELECT ${copied({ id: "?", state: "'queued'", epoch: "0", runner: "NULL", ended_at: "NULL", started_at: "?" })} FROM runs WHERE id = ?`, id, at + i, template);
      await db.run("INSERT INTO run_launch (run_id, body, sealed, created_at) SELECT ?, body, sealed, created_at FROM run_launch WHERE run_id = ?", id, template);
      await db.run("UPDATE runs SET state = 'ended', ended_at = ? WHERE id = ?", at + count + i, id);
    }
    await db.exec("COMMIT");
    return ids;
  } finally {
    await db.close();
  }
}

describe("the outbound webhook: signature, idempotency and custody", { concurrency: false }, () => {
  test("the signature is the Standard Webhooks spec's, byte for byte: its published test vector", () => {
    const secret = ["whsec", "MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"].join("_");
    const [id, timestamp, body] = ["msg_p5jXN8AQM9LWM0D4loKWxJek", "1614265330", '{"test": 2432232314}'];
    assert.equal(signatureOf(secret, id, timestamp, body), "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
    assert.equal(new Webhook(secret).sign(id, new Date(Number(timestamp) * 1000), body), signatureOf(secret, id, timestamp, body), "as the spec's library signs it");
  });

  test("one Standard Webhooks module signs and verifies: what the outbound webhook signs, the inbound check takes, byte for byte, and a changed byte it refuses", () => {
    const secret = `whsec_${randomBytes(32).toString("base64")}`;
    const [id, timestamp, body] = ["msg_cross", String(Math.floor(Date.now() / 1000)), '{"type":"run.ended","data":{"run_id":"r1","title":"é"}}'];
    const headers = { "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": signatureOf(secret, id, timestamp, body) };
    assert.equal(verify(secret, headers, Buffer.from(body, "utf8"), Date.now()), undefined, "the outbound signature verifies inbound");
    assert.equal(new Webhook(secret).verify(body, headers) !== undefined, true, "and the spec's own library takes it");
    assert.equal(verify(secret, headers, Buffer.from(body.replace("r1", "r2"), "utf8"), Date.now()), "bad_signature", "a changed byte is refused");
  });

  test("demo: a run that ends POSTs a Standard Webhooks message the spec's library verifies; a wrong secret does not; the secret is in no GET, and in the store only sealed", async (t) => {
    const hook = await receiver(t);
    const lines = [];
    let now = 0;
    const loopWatch = new LoopWatch({ now: () => now, tickMs: 250, windowMs: 5_000 });
    const { api, data, url } = await serve(t, { ...PRIVATE_OK, log: (line) => lines.push(line), loopWatch, shed: DEFAULT_SHED });
    assert.deepEqual((await api("GET", "/settings/webhook")).body, { configured: false, secret: { name: "webhook:outbound", set: false, source: null, changed_at: null } });
    const set = await api("PUT", "/settings/webhook", { url: hook.url });
    assert.equal(set.status, 201, JSON.stringify(set.body));
    const { signing_secret: secret } = set.body;
    assert.match(secret, /^whsec_[A-Za-z0-9+/]{43}=$/, "whsec_ and 32 bytes in base64");
    assert.deepEqual({ ...set.body, signing_secret: undefined, secret: undefined, updated_at: undefined }, { configured: true, url: shownUrl(hook.url), signing: "sealed", disabled: null, signing_secret: undefined, secret: undefined, updated_at: undefined });
    assert.deepEqual([set.body.secret.name, set.body.secret.set, set.body.secret.source], ["webhook:outbound", true, "console"], "its secret's metadata, never its value");
    await meetsDocument(api, "/settings/webhook", "put", "201", set.body);
    const library = new Webhook(secret);

    // A run that answers: one run.ended, when it is carried back.
    const done = await startRun(api, "answers", "hi");
    await follow(api, done.run_id, ["completed"]);
    const [ended] = ofType(await hook.when((got) => ofType(got, "run.ended").length, `the run.ended of run ${done.run_id} (the outbound notice of its end)`, data), "run.ended");
    assert.deepEqual(library.verify(ended.body, ended.headers), JSON.parse(ended.body), "the spec's own library verifies it");
    assert.ok(verifies(secret, ended), "and so does the spec's algorithm, written out");
    const message = JSON.parse(ended.body);
    assert.deepEqual(Object.keys(message).sort(), ["data", "timestamp", "type"]);
    assert.deepEqual(message.data, { run_id: done.run_id, agent_id: "answers", agent_name: "answers", status: "completed", title: "hi", url: `${url}/#/runs/${done.run_id}` });
    assert.match(ended.headers["webhook-id"], /^msg_[0-9a-f]{32}$/);
    assert.equal(ended.method, "POST");
    assert.equal(ended.headers["content-type"], "application/json");
    for (const wrong of [`whsec_${randomBytes(32).toString("base64")}`]) {
      assert.ok(!verifies(wrong, ended), "a wrong secret does not verify");
      assert.throws(() => new Webhook(wrong).verify(ended.body, ended.headers), /verif|signature/i);
    }
    assert.throws(() => library.verify(ended.body.replace("completed", "failed"), ended.headers), /verif|signature/i, "nor a changed body");
    const stale = { ...ended.headers, "webhook-timestamp": String(Number(ended.headers["webhook-timestamp"]) - 600) };
    assert.throws(() => library.verify(ended.body, stale), /timestamp|old/i, "nor a timestamp ten minutes old: a replay");
    assert.ok(!verifies(secret, { ...ended, headers: stale }));

    await settled(data);
    // The loop behind: holds one after another (six of 600 ms), so the next read is shed once.
    for (let i = 0; i < 6; i++) {
      now += 250 + 600;
      loopWatch.tick();
    }
    const waits = [];
    const log = await webhookDeliveryLog(api, async (ms) => {
      waits.push(ms);
      for (let step = 0; step < ms; step += 250) {
        now += 250;
        loopWatch.tick();
      }
    });
    assert.deepEqual(waits, [5_000], "waited for the server's Retry-After");
    assert.equal(hook.got.length, 1, "retrying the read sent no additional notice");
    assert.deepEqual(log.attempts.map((a) => [a.type, a.status_code, a.error, a.retry_at, a.redelivery]), [["run.ended", 200, null, null, false]]);
    assert.deepEqual(log.attempts.map((a) => a.webhook_id), [ended.headers["webhook-id"]]);
    assert.ok(log.attempts.every((a) => Number.isInteger(a.latency_ms) && a.latency_ms >= 0));
    await meetsDocument(api, "/settings/webhook/deliveries", "get", "200", log);
    // The secret: in no answer but the first PUT's, in no file of the data directory and in no log line.
    const view = await api("GET", "/settings/webhook");
    assert.deepEqual({ ...view.body, updated_at: undefined }, { configured: true, url: shownUrl(hook.url), signing: "sealed", secret: set.body.secret, disabled: null, updated_at: undefined });
    await meetsDocument(api, "/settings/webhook", "get", "200", view.body);
    const key = Buffer.from(secret.slice(6), "base64");
    const forms = [secret, secret.slice(6), key, key.toString("hex"), key.toString("base64url")];
    for (const where of [JSON.stringify(view.body), JSON.stringify(log), lines.join("\n"), ...filesIn(data)]) for (const form of forms) assert.ok(!Buffer.from(where).includes(form), "the secret is nowhere in the clear");
    assert.deepEqual(readdirSync(data).filter((name) => name.startsWith("webhook")), [], "nothing of the webhook is a file: the store keeps it");
    assert.equal((await api("PUT", "/settings/webhook", { url: hook.url })).body.signing_secret, undefined, "a later PUT keeps the secret and never shows it");
  });

  test("demo: a run that asks its person POSTs run.needs_input while it waits, then run.ended once answered; the deliveries log has each, newest first", async (t) => {
    const hook = await receiver(t);
    const { api, data, url } = await serve(t, PRIVATE_OK);
    const { signing_secret: secret } = (await api("PUT", "/settings/webhook", { url: hook.url })).body;
    const library = new Webhook(secret);
    // A run that asks: run.needs_input while it waits for its person (a question), then run.ended once answered.
    const asks = await startRun(api, "asks", "Pick a region.", { tools: ["ask_person"] });
    await follow(api, asks.run_id, ["input_required"]);
    const [waiting] = ofType(await hook.when((got) => ofType(got, "run.needs_input").length, `the run.needs_input of run ${asks.run_id} (the outbound notice of its wait)`), "run.needs_input");
    assert.deepEqual(library.verify(waiting.body, waiting.headers).data, { run_id: asks.run_id, agent_id: "asks", agent_name: "asks", status: "input_required", title: "Pick a region.", url: `${url}/#/runs/${asks.run_id}`, pending: { kind: "question" } });
    assert.ok(!waiting.body.includes("Which region"), "no question text: the API reads it");
    assert.equal((await api("POST", `/runs/${asks.run_id}/messages`, { content: "eu" })).status, 202);
    await follow(api, asks.run_id, ["completed"]);
    await hook.when((got) => ofType(got, "run.ended").length === 1, `the run.ended of run ${asks.run_id} (the outbound notice of its end)`, data);
    // Received is not answered: the outbox is written once each answer is read.
    await settled(data);
    assert.deepEqual(hook.got.map((r) => [JSON.parse(r.body).type, JSON.parse(r.body).data.run_id]), [["run.needs_input", asks.run_id], ["run.ended", asks.run_id]], "one each, no more");
    for (const r of hook.got) library.verify(r.body, r.headers);

    const log = await webhookDeliveryLog(api);
    assert.deepEqual(log.attempts.map((a) => [a.type, a.status_code, a.error, a.retry_at, a.redelivery]), [["run.ended", 200, null, null, false], ["run.needs_input", 200, null, null, false]]);
    assert.deepEqual(log.attempts.map((a) => a.webhook_id), hook.got.map((r) => r.headers["webhook-id"]).reverse());
    assert.ok(log.attempts.every((a) => Number.isInteger(a.latency_ms) && a.latency_ms >= 0));
    await meetsDocument(api, "/settings/webhook/deliveries", "get", "200", log);

  });

  test("a run parked on its question gives one run.needs_input, under its wait's webhook-id; read again under a new claim, the same wait is not told again", async (t) => {
    const hook = await receiver(t);
    // The server alone: the test is the runner, writing the parked run's rows into the store as a runner does.
    const server = await serve(t, { ...PRIVATE_OK, runner: false });
    const { data } = server;
    assert.equal((await server.api("PUT", "/settings/webhook", { url: hook.url })).status, 201);
    const writer = await askerStore(t, data);
    const waitsOf = (id) => ofType(hook.got, "run.needs_input").filter((r) => JSON.parse(r.body).data.run_id === id);
    await parkedOnQuestion(writer, "asker", "run-asks", "What is your budget?");
    await hook.when(() => waitsOf("run-asks").length === 1, "the run.needs_input of run run-asks, parked on its question", data);
    const [wait] = waitsOf("run-asks");
    assert.deepEqual(JSON.parse(wait.body).data, { run_id: "run-asks", agent_id: "asker", agent_name: "asker", status: "input_required", title: "Asks run-asks", url: `${server.url}/#/runs/run-asks`, pending: { kind: "question" } });
    await settled(data);
    assert.equal(noticed(data, "run-asks")?.waits?.length, 1, "the ledger holds its wait");
    // Read again under a new claim (a new epoch), its wait as it was: the ledger tells it no second time. Two runs parked
    // after it show the server's reads have passed: the second's notice comes from a read after the one that told the
    // first, which read run-asks whole too.
    await reclaimed(writer, "run-asks");
    await parkedOnQuestion(writer, "asker", "run-after-1", "And the region?");
    await hook.when(() => waitsOf("run-after-1").length === 1, "the run.needs_input of run run-after-1", data);
    await parkedOnQuestion(writer, "asker", "run-after-2", "And the currency?");
    await hook.when(() => waitsOf("run-after-2").length === 1, "the run.needs_input of run run-after-2", data);
    assert.equal(waitsOf("run-asks").length, 1, "the same wait, told once");
  });

  test("a run parked on its question, its wait told, is not told again by the next server", async (t) => {
    const hook = await receiver(t);
    const first = await serve(t, { ...PRIVATE_OK, runner: false });
    const { data } = first;
    assert.equal((await first.api("PUT", "/settings/webhook", { url: hook.url })).status, 201);
    const writer = await askerStore(t, data);
    const waitsOf = (id) => ofType(hook.got, "run.needs_input").filter((r) => JSON.parse(r.body).data.run_id === id);
    await parkedOnQuestion(writer, "asker", "run-asks", "What is your budget?");
    await hook.when(() => waitsOf("run-asks").length === 1, "the run.needs_input of run run-asks, parked on its question", data);
    await settled(data);
    // The next server reads the same parked run, its wait already told; two runs parked after it show its reads have passed.
    await first.close();
    await serve(t, { ...PRIVATE_OK, data, runner: false });
    await parkedOnQuestion(writer, "asker", "run-after-1", "And the region?");
    await hook.when(() => waitsOf("run-after-1").length === 1, "the run.needs_input of run run-after-1", data);
    await parkedOnQuestion(writer, "asker", "run-after-2", "And the currency?");
    await hook.when(() => waitsOf("run-after-2").length === 1, "the run.needs_input of run run-after-2", data);
    assert.equal(waitsOf("run-asks").length, 1, "the same wait, told once across a restart");
  });

  test("sixty runs that each start and end between two of the server's reads are each told run.ended, once: none is missed for being older than the newest", async (t) => {
    const hook = await receiver(t);
    const server = await serve(t, { ...PRIVATE_OK, runner: false });
    const { data } = server;
    assert.equal((await server.api("PUT", "/settings/webhook", { url: hook.url })).status, 201);
    const writer = await askerStore(t, data);
    // A run the store API wrote, ended: its notice shows the server reads, and its rows are the others' template.
    await endedInStore(writer, "asker", "run-template");
    await hook.when((got) => ofType(got, "run.ended").length === 1, "the run.ended of run run-template", data);
    const ids = await startedAndEndedAtOnce(data, "run-template", 60);
    const told = (got) => new Set(ofType(got, "run.ended").map((r) => JSON.parse(r.body).data.run_id));
    await hook.when((got) => ids.every((id) => told(got).has(id)), () => `the run.ended of each of the 60 runs (missing: ${ids.filter((id) => !told(hook.got).has(id)).join(", ")})`, data);
    await settled(data);
    const ofEach = new Map(ids.map((id) => [id, ofType(hook.got, "run.ended").filter((r) => JSON.parse(r.body).data.run_id === id).length]));
    assert.deepEqual([...ofEach.values()].filter((n) => n !== 1), [], "each once");
  });

  test("a webhook a 410 turned off refuses a test send and a redelivery, 409 webhook_off, and sends nothing until a PUT", async (t) => {
    let answer = 410;
    const hook = await receiver(t, () => answer);
    const { api } = await serve(t, PRIVATE_OK);
    assert.equal((await api("PUT", "/settings/webhook", { url: hook.url })).status, 201);
    assert.equal((await api("POST", "/settings/webhook/test")).body.status_code, 410);
    assert.equal((await api("GET", "/settings/webhook")).body.disabled.reason, "the receiver answered 410 Gone");
    const id = hook.got[0].headers["webhook-id"];
    for (const [method, path] of [["POST", "/settings/webhook/test"], ["POST", `/settings/webhook/deliveries/${id}/redeliver`]]) {
      const refused = await api(method, path);
      assert.deepEqual([refused.status, refused.body.error.code], [409, "webhook_off"], path);
      assert.match(refused.body.error.message, /set it again with PUT/);
    }
    assert.equal(hook.got.length, 1, "nothing sent while off");
    answer = 200;
    assert.equal((await api("PUT", "/settings/webhook", { url: hook.url })).status, 200);
    assert.equal((await api("POST", `/settings/webhook/deliveries/${id}/redeliver`)).body.status_code, 200, "on again, it sends");
    assert.equal(hook.got.length, 2);
  });

  test("redeliver sends a message of the log again, once, under the same webhook-id and body, signed anew", async (t) => {
    const hook = await receiver(t);
    const { api } = await serve(t, PRIVATE_OK);
    const { body: set } = await api("PUT", "/settings/webhook", { url: hook.url });
    const run = await startRun(api, "again", "hi");
    await follow(api, run.run_id, ["completed"]);
    await hook.when(1);
    const id = hook.got[0].headers["webhook-id"];
    const again = await api("POST", `/settings/webhook/deliveries/${id}/redeliver`, {});
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.deepEqual([again.body.webhook_id, again.body.status_code, again.body.redelivery], [id, 200, true]);
    await meetsDocument(api, "/settings/webhook/deliveries/{webhook_id}/redeliver", "post", "200", again.body);
    assert.equal(hook.got.length, 2);
    assert.equal(hook.got[1].headers["webhook-id"], id);
    assert.equal(hook.got[1].body, hook.got[0].body);
    // Signed as it is sent: its own timestamp's signature, which the spec's library verifies.
    new Webhook(set.signing_secret).verify(hook.got[1].body, hook.got[1].headers);
    assert.equal((await api("POST", "/settings/webhook/deliveries/msg_unknown/redeliver", {})).status, 404);
  });

  test("settings: an http or https URL with no user or password, and nothing else; handed no seal key, the server seals under the one it made; DELETE removes it", async (t) => {
    // A server never runs without a seal key (seal-key.ts): handed none, it makes one, so a webhook's secret is sealed.
    const bare = await serve(t, PRIVATE_OK);
    assert.deepEqual((await bare.api("GET", "/capabilities")).body.features.webhooks, { routes: true, events: ["run.needs_input", "run.ended", "trigger.failed", "computer.released", "computer.process_exited"], signing: "standard-webhooks/v1", at_rest: "sealed", env: false });

    const hook = await receiver(t);
    const { api, data } = await serve(t, PRIVATE_OK);
    assert.deepEqual((await api("GET", "/capabilities")).body.features.webhooks, { routes: true, events: ["run.needs_input", "run.ended", "trigger.failed", "computer.released", "computer.process_exited"], signing: "standard-webhooks/v1", at_rest: "sealed", env: false });
    const withUser = Object.assign(new URL("https://example.com/hook"), { username: "user", password: "pass" }).href;
    for (const [body, field] of [
      [{ url: "ftp://example.com/hook" }, "url"], [{ url: "file:///etc/passwd" }, "url"], [{ url: "not a url" }, "url"], [{ url: withUser }, "url"],
      [{ url: `https://example.com/${"a".repeat(2048)}` }, "url"], [{}, "url"], [{ url: hook.url, events: ["run.ended"] }, "events"], [{ url: hook.url, secret: "mine" }, "secret"],
    ]) {
      const res = await api("PUT", "/settings/webhook", body);
      assert.equal(res.status, 422, JSON.stringify(body));
      assert.ok(JSON.stringify(res.body).includes(`"${field}"`), JSON.stringify(res.body));
    }
    assert.equal((await api("POST", "/settings/webhook/test", {})).status, 404, "no webhook, no test send");
    assert.equal((await api("PUT", "/settings/webhook", { url: hook.url })).status, 201);
    assert.equal((await api("POST", "/settings/webhook/test", {})).body.status_code, 200);
    assert.equal((await api("DELETE", "/settings/webhook")).status, 204);
    assert.deepEqual((await api("GET", "/settings/webhook")).body, { configured: false, secret: { name: "webhook:outbound", set: false, source: null, changed_at: null } });
    assert.equal((await webhookDeliveryLog(api)).attempts.length, 1, "the log stays");
    const quiet = await startRun(api, "quiet", "hi");
    // Its end's notice is decided as its end is shown (runs.ts notice): by the time it reads completed, nothing was queued.
    await follow(api, quiet.run_id, ["completed"]);
    assert.deepEqual(nothingPending(data).filter((m) => JSON.parse(m.body).data?.run_id === quiet.run_id), [], "no webhook, nothing queued");
    assert.equal(hook.got.length, 1, "no webhook, no message");
  });

  // The words that lift it: the switch is the operator's, at the server's start, never the API's, so the refusal says which
  // variable, its value, the restart it takes, and the machine it is for.
  const RESTART_TO_SEND = "restart the server with AGENTRUN_WEBHOOK_PRIVATE_TARGETS=1 to allow it, only on a machine you alone use";
  test("a webhook URL on a private network or this machine is refused, by address or by name, in words naming the start-time switch that allows it and the restart it takes; one whose name resolves public at its PUT and private at its try is refused at the try, in the same words, and nothing is sent", async (t) => {
    // The server as an operator runs it: no switch to send inside its own network.
    const { api } = await serve(t);
    for (const url of [
      "http://127.0.0.1:9/hook", // key-gate: denylist
      "http://169.254.169.254/latest/meta-data", // key-gate: denylist
      "http://10.0.0.5/hook", // key-gate: denylist
      "http://[::1]/hook", // key-gate: denylist
      "http://localhost:8080/hook",
      "http://metadata.google.internal/computeMetadata",
    ]) {
      const refused = await api("PUT", "/settings/webhook", { url });
      assert.equal(refused.status, 422, `${url}: ${JSON.stringify(refused.body)}`);
      assert.deepEqual(refused.body.error.fields.map((f) => f.field), ["url"], url);
      assert.equal(refused.body.error.code, "input_invalid", url);
      assert.equal(refused.body.error.fields[0].message, `url is on a private network or this machine, which this server does not send to; ${RESTART_TO_SEND}`, url);
    }
    assert.deepEqual((await api("GET", "/settings/webhook")).body.configured, false, "nothing set");
    // A name that resolves to a public address when it is set, then to this machine when a message is tried (a DNS
    // rebind): the try checks what it dials, and dials nothing.
    const hook = await receiver(t);
    const dir = await scratch(t);
    const answers = [["192.0.2.10"], [new URL(hook.url).hostname]];
    const on = await webhookOn(t, dir, { privateTargets: false, lookup: async () => answers.shift() ?? [] });
    const webhooks = await on.open();
    await webhooks.save({ url: `http://rebinds.example:${new URL(hook.url).port}/hook` });
    const tried = await webhooks.test();
    assert.deepEqual([tried.status_code, tried.error], [null, `refused: rebinds.example is not a public host; ${RESTART_TO_SEND}`]);
    assert.equal(hook.got.length, 0, "nothing reached this machine");
  });

  test("a try whose name's lookup never answers does not hold the server's stop: close() gives the lookup up and returns, the try is cut", async (t) => {
    const dir = await scratch(t);
    const answers = [["192.0.2.10"]];
    let hung = false;
    // The first answer is the PUT's check; the try's own lookup never answers.
    const on = await webhookOn(t, dir, { privateTargets: false, lookup: () => (answers.length ? Promise.resolve(answers.shift()) : ((hung = true), new Promise(() => {}))) });
    const webhooks = await on.open();
    await webhooks.save({ url: "http://hangs.example/hook" });
    const tried = webhooks.test();
    for (const end = Date.now() + 5_000; !hung; await new Promise((resolve) => setTimeout(resolve, 10))) assert.ok(Date.now() < end, "the try reached its lookup");
    const from = Date.now();
    await webhooks.close();
    assert.ok(Date.now() - from < 3_000, `close() waited ${Date.now() - from} ms on a lookup that never answers`);
    const attempt = await tried;
    assert.equal(attempt.status_code, null);
  });

  test("a PUT that changes the URL makes a new secret, shown once, and keeps the old one retired; a PUT that keeps the URL keeps the secret; GET shows the URL's origin and a short tail, never the whole of it", async (t) => {
    const first = await receiver(t);
    const second = await receiver(t);
    const { api } = await serve(t, PRIVATE_OK);
    const set = (await api("PUT", "/settings/webhook", { url: first.url })).body;
    const again = await api("PUT", "/settings/webhook", { url: first.url });
    assert.deepEqual([again.status, again.body.signing_secret, again.body.secret.changed_at], [200, undefined, set.secret.changed_at], "the same URL: the same secret");
    const moved = await api("PUT", "/settings/webhook", { url: second.url });
    assert.equal(moved.status, 200);
    assert.match(moved.body.signing_secret, /^whsec_/, "a new receiver, a new secret, shown this once");
    assert.notEqual(moved.body.signing_secret, set.signing_secret);
    assert.notEqual(moved.body.secret.changed_at, set.secret.changed_at);
    const view = (await api("GET", "/settings/webhook")).body;
    assert.equal(view.url, shownUrl(second.url));
    assert.ok(!JSON.stringify(view).includes(new URL(second.url).pathname), "the URL's path is not shown whole");
    assert.equal((await api("POST", "/settings/webhook/test")).body.status_code, 200);
    const [sent] = second.got;
    new Webhook(moved.body.signing_secret).verify(sent.body, sent.headers);
    assert.throws(() => new Webhook(set.signing_secret).verify(sent.body, sent.headers), /verif|signature/i, "the old secret signs nothing for the new receiver");
  });

  test("a run stopped, then asked a question on its next turn, gives two needs_input notices: different webhook-ids, `stopped` then `question`", { skip: "stop->message resume (switch line, not ask_person): POST /runs/{id}/messages to a stopped agentic run 409s not_continuable because over the store the stopped run reads terminal in statusOf (stopped()/outcome), not input_required/idle; E2v/E2c to carry the stop marker into the store view" }, async (t) => {
    const hook = await receiver(t);
    const { api } = await serve(t, PRIVATE_OK);
    assert.equal((await api("PUT", "/settings/webhook", { url: hook.url })).status, 201);
    const run = await startRun(api, "ask-later", "Take your time.", { tools: ["ask_person"] });
    await follow(api, run.run_id, ["working"]);
    // Its turn is slow ("Take your time."): working, the stop stops it, once.
    assert.equal((await api("POST", `/runs/${run.run_id}/stop`, {})).body.stopped, true);
    await hook.when(1);
    assert.equal((await api("POST", `/runs/${run.run_id}/messages`, { content: "Ask me now." })).status, 202);
    await hook.when(2);
    const [stop, question] = hook.got;
    assert.deepEqual(hook.got.map((r) => [JSON.parse(r.body).type, JSON.parse(r.body).data.pending]), [["run.needs_input", { kind: "stopped" }], ["run.needs_input", { kind: "question" }]]);
    assert.notEqual(stop.headers["webhook-id"], question.headers["webhook-id"], "a new wait, a new id");
  });

  test("a run whose end is in the store while no server is up, its outbox holding nothing of it, gives its run.ended from the next server, once, under the id its end time makes", async (t) => {
    const hook = await receiver(t);
    const data = join(await scratch(t), "agents");
    await hadWebhook(t, data, hook);
    // The run ends with no server up (a runner wrote its end): no server told it, and the outbox holds nothing of it.
    const writer = await askerStore(t, data);
    const at = await endedInStore(writer, "asker", "run-ends");
    assert.equal(ofType(hook.got, "run.ended").length, 0, "no server was up to tell it");
    const next = await startWithRunner(t, { data, runner: false });
    t.after(() => next.close());
    await hook.when((got) => ofType(got, "run.ended").length === 1, "the run.ended of run run-ends, from the next server's catch-up", data);
    const [ended] = ofType(hook.got, "run.ended");
    assert.equal(JSON.parse(ended.body).data.run_id, "run-ends");
    assert.equal(ended.headers["webhook-id"], noticeId("run-ends", "run.ended", at), "the id the store's end time makes");
    // Recorded as queued, and delivered: the ledger has the end, so it is queued no more, and nothing is pending.
    await onDisk(data, () => endNotice(data, "run-ends")?.queued && outboxOf(data).messages.every((m) => m.status !== "pending"));
    assert.deepEqual(endNotice(data, "run-ends"), { ended_at: at, queued: true });
    assert.equal(ofType(hook.got, "run.ended").length, 1, "once");
  });

  test("a receiver that reads a run back on its run.ended reads it ended, in the run and in the list", async (t) => {
    let api;
    const read = [];
    let readBack;
    const wasRead = new Promise((resolve) => (readBack = resolve));
    const hook = await receiver(t, async () => {
      const id = JSON.parse(hook.got.at(-1).body).data.run_id;
      const one = (await api("GET", `/runs/${id}`)).body;
      const listed = (await api("GET", "/runs")).body.runs.find((r) => r.run_id === id);
      read.push([one.status, one.ended_at !== null, listed?.status]);
      readBack();
      return 200;
    });
    ({ api } = await serve(t, PRIVATE_OK));
    assert.equal((await api("PUT", "/settings/webhook", { url: hook.url })).status, 201);
    const run = await startRun(api, "read-back", "Answer.");
    await follow(api, run.run_id, ["completed"]);
    await wasRead;
    assert.deepEqual(read, [["completed", true, "completed"]]);
  });

  test("a run that comes to wait for its person while no server is up gives exactly one run.needs_input from the next server, under the wait's own id", async (t) => {
    const hook = await receiver(t);
    const data = join(await scratch(t), "agents");
    await hadWebhook(t, data, hook);
    // The run asks with no server up: its runner parks it on its question.
    const writer = await askerStore(t, data);
    await parkedOnQuestion(writer, "asker", "asks-late", "Which region?");
    const next = await startWithRunner(t, { data, runner: false });
    t.after(() => next.close());
    const api = client(next.baseUrl, next.token);
    await hook.when((got) => ofType(got, "run.needs_input").length > 0, "the run.needs_input of run asks-late, from the next server", data);
    // Recorded as queued, and delivered: the ledger has the wait, so the same wait is queued no more, and nothing is pending.
    await onDisk(data, () => waitNotice(data, "asks-late") && outboxOf(data).messages.every((m) => m.status !== "pending"));
    const waits = ofType(hook.got, "run.needs_input");
    const ids = [...new Set(waits.map((r) => r.headers["webhook-id"]))];
    assert.equal(waits.length, 1, `one wait, one message: ${ids}`);
    // Its marker is its question's waiting row, as main's was (the run view's row after the ask's result, its id the
    // result's with ":waiting"): the timeline the API serves here shows the result, not that row.
    const { rows } = (await api("GET", "/runs/asks-late/timeline")).body;
    const result = rows.findLast((row) => row.kind === "tool_result");
    assert.deepEqual(waitNotice(data, "asks-late"), { marker: `${result.id}:waiting` });
    assert.equal(ids[0], noticeId("asks-late", "run.needs_input", `${result.id}:waiting`), "the id the wait's own marker makes");
    const body = JSON.parse(waits[0].body);
    assert.deepEqual([body.data.run_id, body.data.status, body.data.pending], ["asks-late", "input_required", { kind: "question" }]);
  });

  test("a notice and its record are one write: the store holds the end and the wait it queued of each run; the same moment again queues nothing, here or in the next server", async (t) => {
    // The first server's two are answered late, as on a loaded machine: received, but not answered to it until both are in.
    let answerLate;
    const late = new Promise((resolve) => (answerLate = resolve));
    const hook = await receiver(t, (n) => (n <= 2 ? late.then(() => 200) : 200));
    const dir = await scratch(t);
    const on = await webhookOn(t, dir);
    await on.runs("run_1");
    const first = await on.open();
    await first.save({ url: hook.url });
    const ended = new Date().toISOString();
    const run = { run_id: "run_1", agent_id: "a", agent_name: "a", status: "completed", title: "t" };
    assert.equal(await first.emit("run.needs_input", { ...run, status: "input_required", pending: { kind: "question" } }, "row_7"), "queued");
    assert.equal(await first.emit("run.ended", run, ended), "queued");
    assert.deepEqual(Object.keys(outboxOf(dir).notices), ["run_1"]);
    assert.deepEqual([outboxOf(dir).notices.run_1.ended, outboxOf(dir).notices.run_1.waits], [ended, ["row_7"]], "recorded in the transaction that queued them");
    assert.equal(await first.emit("run.ended", run, ended), "queued", "the same end: already queued");
    // Closed once each try has its answer, not once the receiver has the request: a close cuts a try in flight, and the
    // next server sends its message again (at least once, under the same webhook-id).
    await hook.when(2);
    answerLate();
    await onDisk(dir, () => outboxOf(dir).attempts.length === 2);
    assert.deepEqual((await first.attemptsView()).attempts.map((a) => a.status_code), [200, 200]);
    await first.close();
    // The next server reads the ledger: the same end and the same wait queue nothing, a new end of the run does.
    const next = await on.open();
    assert.equal(await next.emit("run.ended", run, ended), "queued");
    assert.equal(await next.emit("run.needs_input", { ...run, status: "input_required", pending: { kind: "question" } }, "row_7"), "queued");
    const later = new Date(Date.now() + 1_000).toISOString();
    assert.equal(await next.emit("run.ended", run, later), "queued");
    await hook.when(3);
    await onDisk(dir, () => outboxOf(dir).messages.every((m) => m.status !== "pending"));
    // The first two were queued together, and each message goes on its own tries: they land in either order.
    const ids = hook.got.map((r) => r.headers["webhook-id"]);
    assert.deepEqual([ids.slice(0, 2).sort(), ids.slice(2)], [[noticeId("run_1", "run.ended", ended), noticeId("run_1", "run.needs_input", "row_7")].sort(), [noticeId("run_1", "run.ended", later)]], "each moment sent once");
    assert.equal(outboxOf(dir).notices.run_1.ended, later);
  });

  // Issue 2230: one message per (run, wait). A wait's marker is its ask's own, so the same ask read again is the same
  // wait, whenever it is read and whatever was told between.
  test("the same wait sent again does nothing, right after or after another wait of the run, here and in the next server: one message per (run, wait)", async (t) => {
    const hook = await receiver(t);
    const dir = await scratch(t);
    const on = await webhookOn(t, dir);
    await on.runs("run_1");
    const first = await on.open();
    await first.save({ url: hook.url });
    const waiting = (kind) => ({ run_id: "run_1", agent_id: "a", agent_name: "a", status: "input_required", title: "t", pending: { kind } });
    assert.equal(await first.emit("run.needs_input", waiting("question"), "row_3:waiting"), "queued");
    assert.equal(await first.emit("run.needs_input", waiting("question"), "row_3:waiting"), "queued", "the same wait again: already queued");
    assert.equal(await first.emit("run.needs_input", waiting("approval"), "approval:call_8"), "queued");
    // The question read again after the approval was told (a stale read of the run): still the question's one message.
    assert.equal(await first.emit("run.needs_input", waiting("question"), "row_3:waiting"), "queued");
    await hook.when(2);
    await settled(dir);
    // Told in the same millisecond, the store's rows read in no order of their own: compared as a set.
    assert.deepEqual([...outboxOf(dir).notices.run_1.waits].sort(), ["approval:call_8", "row_3:waiting"]);
    await first.close();
    // The next server reads the ledger from the store: neither wait goes again.
    const next = await on.open();
    assert.equal(await next.emit("run.needs_input", waiting("question"), "row_3:waiting"), "queued");
    assert.equal(await next.emit("run.needs_input", waiting("approval"), "approval:call_8"), "queued");
    nothingPending(dir);
    const ids = ofType(hook.got, "run.needs_input").map((r) => r.headers["webhook-id"]);
    assert.deepEqual(ids.sort(), [noticeId("run_1", "run.needs_input", "row_3:waiting"), noticeId("run_1", "run.needs_input", "approval:call_8")].sort(), "two waits, two messages, each under its wait's id");
  });

  test("the ledger keeps a run's last twenty waits, in the store too: the oldest past them goes, the rest are never sent again", async (t) => {
    const hook = await receiver(t);
    const dir = await scratch(t);
    const on = await webhookOn(t, dir);
    await on.runs("run_1");
    const first = await on.open();
    await first.save({ url: hook.url });
    const waiting = { run_id: "run_1", agent_id: "a", agent_name: "a", status: "input_required", title: "t", pending: { kind: "question" } };
    const marks = Array.from({ length: 21 }, (_, i) => `row_${i + 1}:waiting`);
    for (const mark of marks) assert.equal(await first.emit("run.needs_input", waiting, mark), "queued");
    await hook.when(21);
    await settled(dir);
    // Told within the same few milliseconds, the store's rows read in no order of their own: compared as a set.
    assert.deepEqual([...outboxOf(dir).notices.run_1.waits].sort(), marks.slice(1).sort(), "the newest twenty, the oldest gone");
    await first.close();
    const next = await on.open();
    assert.equal(await next.emit("run.needs_input", waiting, marks[20]), "queued");
    nothingPending(dir);
    assert.equal(hook.got.length, 21, "a wait the ledger keeps is not sent again");
  });

  test("a wait's marker is its ask's, never the last row: a question's waiting row with the answer shown after it, an approval's call, a budget pause's time, a hand-over's ask; a stop's is its last row", () => {
    const rows = [{ id: "row_1", kind: "user" }, { id: "row_2", kind: "tool_result" }, { id: "row_2:waiting", kind: "waiting" }];
    const answered = [...rows, { id: "row_4", kind: "user" }, { id: "row_5", kind: "phase" }];
    assert.equal(waitMarkerOf(rows, { kind: "question" }, true, "Learning"), "row_2:waiting");
    assert.equal(waitMarkerOf(answered, null, true, "Learning"), "row_2:waiting", "the answer shown after it: still the question's");
    assert.equal(waitMarkerOf(answered, { kind: "approval", id: "call_8" }, true, "Learning"), "approval:call_8");
    assert.equal(waitMarkerOf(answered, { kind: "budget", at: "2026-11-10T00:00:00.000Z" }, true, "Learning"), "budget:2026-11-10T00:00:00.000Z");
    // A pause anew at a higher cap with no row between (the runner writes none for a refused step) is a wait of its own.
    assert.equal(waitMarkerOf(answered, { kind: "budget", at: "2026-11-10T00:00:00.000Z", cap_usd: 0.12 }, true, "Learning"), "budget:2026-11-10T00:00:00.000Z:0.12");
    assert.notEqual(waitMarkerOf(answered, { kind: "budget", at: "2026-11-10T00:00:00.000Z", cap_usd: 0.13 }, true, "Learning"), "budget:2026-11-10T00:00:00.000Z:0.12");
    assert.equal(waitMarkerOf(answered, { kind: "browser", asked_at: "2026-11-10T00:01:00.000Z" }, true, "Learning"), "browser:2026-11-10T00:01:00.000Z");
    assert.equal(waitMarkerOf(answered, { kind: "computer", asked_at: "2026-11-10T00:02:00.000Z" }, true, "Learning"), "computer:2026-11-10T00:02:00.000Z");
    assert.equal(waitMarkerOf([...answered, { id: "row_6", kind: "assistant", agent_label: "Learning" }], null, false, "Learning"), "row_4", "a stop: its last row that shows (no phase, no learning's)");
    assert.equal(waitMarkerOf([{ id: "row_1", kind: "user" }], null, true, "Learning"), "row_1", "no waiting row: the last row that shows");
    assert.equal(waitMarkerOf([], null, true, "Learning"), undefined);
  });
});
