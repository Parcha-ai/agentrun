// The outbound webhook set where the server starts (AGENTRUN_WEBHOOK_URL with AGENTRUN_WEBHOOK_SECRET, webhooks.ts
// webhookFromEnv): that URL and secret are the webhook, every message signed with that secret; a read says so and never
// shows the secret; a PUT, a rotation and a removal are 409 key_set_by_server, to the token and the owner's session
// alike; a webhook a PUT saved before is kept, unread, and is the webhook again once the server starts without them.
// Half the setting, or a malformed one, stops the start in words that never hold the secret.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { call, client, cookieOf, FAUX, printed, scratch, secretWritePath, serve, serverLog, withEnv } from "./support.mjs";
import { askerStore, endedInStore, meetsDocument, noticeId, ofType, PRIVATE_OK, receiver, startWithRunner, verifies } from "./webhook-support.mjs";

const { webhookFromEnv, WEBHOOK_SECRET_ENV, WEBHOOK_URL_ENV } = await import("../dist/webhooks.js");
const { mintSecret } = await import("../dist/standard-webhooks.js");

// The writes are secret writes on a server that keeps its own webhook: the test client sends them from the owner's session.
secretWritePath(["POST"], /^\/settings\/webhook\/secret$/);
secretWritePath(["DELETE"], /^\/settings\/webhook$/);

const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
const TOKEN = `ar_test_${"w".repeat(40)}`;
const SEAL = { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") };
/** A test password, no real one: one of the source export's declared fakes, and 12 characters, the owner's minimum. */
const PASSWORD = "not-a-secret";

// The setting's words ------------------------------------------------------------------------------------------------

test("neither variable set is no environment webhook; both set give its URL and secret", () => {
  const secret = mintSecret();
  assert.equal(webhookFromEnv({}), undefined);
  assert.equal(webhookFromEnv({ url: " ", secret: "" }), undefined);
  assert.deepEqual(webhookFromEnv({ url: "https://receiver.example/hooks/agentrun", secret }), { url: "https://receiver.example/hooks/agentrun", secret });
  assert.deepEqual(webhookFromEnv({ url: "http://127.0.0.1:9/messages", secret }), { url: "http://127.0.0.1:9/messages", secret });
});

/** A receiver's URL that holds a user and a password, made here rather than written out: none is a real one. */
function withUser() {
  const url = new URL("https://receiver.example/hooks");
  url.username = "someone";
  url.password = "not-a-secret";
  return url.href;
}

test("half the setting, or a malformed one, is refused in words that name the variable and never hold the secret", () => {
  const secret = mintSecret();
  const refusals = [
    [{ url: "https://receiver.example/hooks" }, new RegExp(`${WEBHOOK_URL_ENV} is set without ${WEBHOOK_SECRET_ENV}`)],
    [{ secret }, new RegExp(`${WEBHOOK_SECRET_ENV} is set without ${WEBHOOK_URL_ENV}`)],
    [{ url: "not a url", secret }, /is not a URL/],
    [{ url: `https://receiver.example/${"a".repeat(2048)}`, secret }, /at most 2048 characters/],
    [{ url: "ftp://receiver.example/hooks", secret }, /an http or https address, not ftp:/],
    [{ url: "http://receiver.example/hooks", secret }, /is http to receiver\.example: a webhook off this machine is https/],
    [{ url: withUser(), secret }, /holds no user or password/],
    [{ url: "https://receiver.example/hooks", secret: "plain-shared-secret-of-some-length" }, /is a Standard Webhooks secret: whsec_/],
    [{ url: "https://receiver.example/hooks", secret: `whsec_${Buffer.alloc(16, 7).toString("base64")}` }, /key is shorter than 24 bytes/],
  ];
  for (const [given, words] of refusals) {
    assert.throws(() => webhookFromEnv(given), (error) => {
      assert.match(error.message, words);
      if (given.secret) assert.ok(!error.message.includes(given.secret), `${error.message} holds the secret`);
      return true;
    });
  }
});

// A server started with it ------------------------------------------------------------------------------------------

/** A server with accounts on, its owner's password set, started with `envWebhook` (or none): the owner's session (`page`)
 *  and the API token itself (`token`). */
async function owned(t, envWebhook, options = {}) {
  withEnv(t, SEAL);
  const server = await serve(t, { accounts: true, openSetup: true, ...PRIVATE_OK, ...(envWebhook ? { envWebhook } : {}), ...options });
  const origin = `http://127.0.0.1:${server.port}`;
  const set = await call(server.port, { method: "POST", path: "/v2/setup", headers: { "content-type": "application/json", origin }, body: { password: PASSWORD } });
  assert.equal(set.status, 201, set.text);
  const cookie = cookieOf(set);
  const page = async (method, path, body) => {
    const res = await call(server.port, { method, path: `/v2${path}`, headers: { cookie, origin, ...(method === "GET" ? {} : { "content-type": "application/json" }) }, body });
    return { status: res.status, body: res.json ?? res.text, text: res.text };
  };
  const token = (method, path, body) => server.api(method, path, body, { authorization: `Bearer ${server.token}` });
  return { ...server, page, token };
}

test("the environment's webhook is the webhook: a read says env and shows no secret, and every message is signed with its secret", async (t) => {
  const hook = await receiver(t);
  const secret = mintSecret();
  const log = serverLog(t);
  const { api, page, token } = await owned(t, { url: hook.url, secret });

  const read = await token("GET", "/settings/webhook");
  assert.equal(read.status, 200, read.text);
  assert.deepEqual({ ...read.body, updated_at: undefined }, {
    configured: true,
    url: `http://127.0.0.1:${new URL(hook.url).port}/…${hook.url.slice(-4)}`,
    signing: "env",
    secret: { name: "webhook:outbound", set: true, source: "env", changed_at: null },
    disabled: null,
    updated_at: undefined,
  });
  await meetsDocument(api, "/settings/webhook", "get", "200", read.body);
  assert.equal((await api("GET", "/capabilities")).body.features.webhooks.env, true);

  const tried = await page("POST", "/settings/webhook/test");
  assert.equal(tried.status, 200, tried.text);
  assert.equal(tried.body.status_code, 200);
  const [sent] = await hook.when(1);
  assert.ok(verifies(secret, sent), "the message is signed with the environment's secret");
  assert.equal(JSON.parse(sent.body).type, "webhook.test");

  for (const answer of [read, tried, await page("GET", "/settings/webhook"), await api("GET", "/capabilities")]) assert.ok(!JSON.stringify(answer.body).includes(secret), "no answer holds the secret");
  assert.ok(!log.text().includes(secret), "no log line holds the secret");
});

test("a PUT, a rotation and a removal of the environment's webhook are 409 key_set_by_server, to the token and the owner's session alike, and change nothing", async (t) => {
  const hook = await receiver(t);
  const other = await receiver(t);
  const secret = mintSecret();
  const { api, page, token } = await owned(t, { url: hook.url, secret });
  const before = (await token("GET", "/settings/webhook")).body;

  const asked = [
    ["PUT", "/settings/webhook", { url: other.url }],
    ["POST", "/settings/webhook/secret", undefined],
    ["DELETE", "/settings/webhook", undefined],
  ];
  for (const [method, path, body] of asked) {
    for (const [who, send] of [["token", token], ["owner", page]]) {
      const refused = await send(method, path, body);
      assert.equal(refused.status, 409, `${who} ${method} ${path}: ${JSON.stringify(refused.body)}`);
      assert.equal(refused.body.error.code, "key_set_by_server", `${who} ${method} ${path}`);
      assert.match(refused.body.error.message, /This server is started with AGENTRUN_WEBHOOK_URL and AGENTRUN_WEBHOOK_SECRET: its webhook is changed where the server is started, not here\./);
      assert.deepEqual(refused.body.error.details, { fields: ["AGENTRUN_WEBHOOK_URL", "AGENTRUN_WEBHOOK_SECRET"] });
      assert.ok(!JSON.stringify(refused.body).includes(secret), "the refusal holds no secret");
    }
  }
  assert.deepEqual((await token("GET", "/settings/webhook")).body, before, "the webhook is as it was");
  assert.equal((await page("POST", "/settings/webhook/test")).body.status_code, 200);
  assert.equal(other.got.length, 0, "nothing reached the URL a refused PUT named");
  assert.ok(verifies(secret, (await hook.when(1))[0]), "still signed with the environment's secret");
  assert.equal((await api("GET", "/capabilities")).body.features.webhooks.env, true);
});

test("a webhook a PUT saved is kept, unread, while the server runs on the environment's, and is the webhook again once it starts without it", async (t) => {
  const saved = await receiver(t);
  const fromEnv = await receiver(t);
  const dir = await scratch(t);
  const data = join(dir, "agents");

  const first = await owned(t, undefined, { data });
  const put = await first.page("PUT", "/settings/webhook", { url: saved.url });
  assert.equal(put.status, 201, put.text);
  const savedSecret = put.body.signing_secret;
  assert.equal((await first.api("GET", "/capabilities")).body.features.webhooks.env, false);
  await first.stop();

  const envSecret = mintSecret();
  const second = await serve(t, { data, accounts: true, ...PRIVATE_OK, envWebhook: { url: fromEnv.url, secret: envSecret } });
  const during = (await second.api("GET", "/settings/webhook")).body;
  assert.equal(during.signing, "env");
  assert.ok(during.url.startsWith(`http://127.0.0.1:${new URL(fromEnv.url).port}/`));
  await second.stop();

  const third = await serve(t, { data, accounts: true, ...PRIVATE_OK });
  const after = (await third.api("GET", "/settings/webhook")).body;
  assert.equal(after.signing, "sealed", JSON.stringify(after));
  assert.equal(after.secret.source, "console");
  assert.ok(after.url.startsWith(`http://127.0.0.1:${new URL(saved.url).port}/`));
  assert.match(savedSecret, /^whsec_/);
});

test("a restart with the same environment webhook keeps its cutoff: a run that ended while no server was up gives its run.ended from the next server, signed with the environment's secret", async (t) => {
  const hook = await receiver(t);
  const secret = mintSecret();
  const envWebhook = { url: hook.url, secret };
  const data = join(await scratch(t), "agents");
  const first = await startWithRunner(t, { data, runner: false, envWebhook });
  const since = (await client(first.baseUrl, first.token)("GET", "/settings/webhook")).body.updated_at;
  await first.close();
  // The run ends with no server up (a runner wrote its end), after the webhook was first used: no server told it.
  const writer = await askerStore(t, data);
  const at = await endedInStore(writer, "asker", "run-ends");
  assert.ok(Date.parse(at) >= Date.parse(since), `${at} is after ${since}`);
  const next = await startWithRunner(t, { data, runner: false, envWebhook });
  assert.equal((await client(next.baseUrl, next.token)("GET", "/settings/webhook")).body.updated_at, since, "the cutoff is the first start's");
  await hook.when((got) => ofType(got, "run.ended").length === 1, "the run.ended of run run-ends, from the next server's catch-up", data);
  const [ended] = ofType(hook.got, "run.ended");
  assert.equal(JSON.parse(ended.body).data.run_id, "run-ends");
  assert.equal(ended.headers["webhook-id"], noticeId("run-ends", "run.ended", at));
  assert.ok(verifies(secret, ended), "signed with the environment's secret");
  await next.close();

  // Another URL is another webhook: its cutoff is its own first start.
  const other = await receiver(t);
  const moved = await startWithRunner(t, { data, runner: false, envWebhook: { url: other.url, secret } });
  assert.ok(Date.parse((await client(moved.baseUrl, moved.token)("GET", "/settings/webhook")).body.updated_at) > Date.parse(since));
  await moved.close();
  const kept = JSON.stringify(await writer.settings.get("webhook-out:env"));
  assert.ok(kept.includes(other.url) && !kept.includes(secret), "the store keeps the URL and its time, never the secret");
});

test("a 410 turns the environment's webhook off until the server starts again, and a test send says so", async (t) => {
  const hook = await receiver(t, () => 410);
  const secret = mintSecret();
  const { page, token } = await owned(t, { url: hook.url, secret });
  assert.equal((await page("POST", "/settings/webhook/test")).body.status_code, 410);
  const off = await token("GET", "/settings/webhook");
  assert.match(off.body.disabled?.reason ?? "", /410 Gone/, JSON.stringify(off.body));
  const refused = await page("POST", "/settings/webhook/test");
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "webhook_off");
  assert.match(refused.body.error.message, /it is set where the server starts \(AGENTRUN_WEBHOOK_URL\), so start the server again to turn it back on/);
  assert.ok(!refused.body.error.message.includes("PUT"), "it names no write the server refuses");
});

// The CLI's start ------------------------------------------------------------------------------------------------------

/** The CLI started on `data` with `extra` in its environment, its output kept; stopped with the test. */
function started(t, data, extra) {
  const { AGENTRUN_PUBLIC_URL: _, RENDER_EXTERNAL_URL: __, AGENTRUN_WEBHOOK_URL: ___, AGENTRUN_WEBHOOK_SECRET: ____, ...inherited } = process.env;
  const env = { ...inherited, AGENTRUN_TOKEN: TOKEN, ...extra };
  const child = spawn(process.execPath, [CLI, "--data", data, "--port", "0", "--faux", FAUX], { env, stdio: ["ignore", "pipe", "pipe"] });
  const output = [];
  child.stdout.on("data", (chunk) => output.push(String(chunk)));
  child.stderr.on("data", (chunk) => output.push(String(chunk)));
  const exited = new Promise((resolve) => child.once("exit", resolve));
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await exited;
  });
  return { child, output, exited };
}

test("half the webhook setting stops the CLI's start in words, never saying the secret", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  const secret = mintSecret();
  const onlySecret = started(t, join(dir, "a"), { AGENTRUN_WEBHOOK_SECRET: secret });
  assert.equal(await onlySecret.exited, 2);
  assert.match(onlySecret.output.join(""), /AGENTRUN_WEBHOOK_SECRET is set without AGENTRUN_WEBHOOK_URL/);
  assert.ok(!onlySecret.output.join("").includes(secret));

  const onlyUrl = started(t, join(dir, "b"), { AGENTRUN_WEBHOOK_URL: "https://receiver.example/hooks" });
  assert.equal(await onlyUrl.exited, 2);
  assert.match(onlyUrl.output.join(""), /AGENTRUN_WEBHOOK_URL is set without AGENTRUN_WEBHOOK_SECRET/);
});

test("the CLI started with both says where its messages go and never the secret", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  const secret = mintSecret();
  const { child, output } = started(t, join(dir, "agents"), { AGENTRUN_WEBHOOK_URL: "https://receiver.example/hooks/agentrun-events", AGENTRUN_WEBHOOK_SECRET: secret });
  const out = await printed(child, /^Webhook /m);
  assert.match(out, /^Webhook \(AGENTRUN_WEBHOOK_URL\): messages go to https:\/\/receiver\.example\/…ents, signed with AGENTRUN_WEBHOOK_SECRET/m);
  assert.ok(!output.join("").includes(secret), "the process printed no secret");
});
