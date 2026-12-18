// The bridge's settings from the environment, each missing one named with where it comes from; and its requests to the
// trigger, signed as the Standard Webhooks library verifies them.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { configOf, ConfigError, signatureOf } from "../dist/index.js";

const ENV = {
  SLACK_BOT_TOKEN: "not-a-secret",
  SLACK_APP_TOKEN: "not-a-secret-app",
  AGENTRUN_BASE_URL: "http://127.0.0.1:7340",
  AGENTRUN_API_KEY: "not-a-secret",
  AGENTRUN_SLACK_TRIGGER: "trg_1",
  AGENTRUN_SLACK_TRIGGER_SECRET: ["whsec", "bm90LWEtc2VjcmV0LW5vdC1hLXNlY3JldC0wMQ=="].join("_"),
};

test("Socket Mode on the app token; HTTP on the signing secret, at 127.0.0.1:3000 unless AGENTRUN_SLACK_LISTEN says", () => {
  const socket = configOf({ ...ENV, AGENTRUN_SLACK_CHANNELS: "C1, C2", AGENTRUN_SLACK_DM_USERS: "U1" });
  assert.deepEqual(socket.mode, { kind: "socket", appToken: "not-a-secret-app" });
  assert.deepEqual([...socket.channels], ["C1", "C2"]);
  assert.deepEqual([...socket.dmUsers], ["U1"]);
  const http = configOf({ ...ENV, SLACK_APP_TOKEN: undefined, SLACK_SIGNING_SECRET: "not-a-secret" });
  assert.deepEqual(http.mode, { kind: "http", signingSecret: "not-a-secret", host: "127.0.0.1", port: 3000 });
  assert.deepEqual(configOf({ ...ENV, SLACK_APP_TOKEN: undefined, SLACK_SIGNING_SECRET: "s", AGENTRUN_SLACK_LISTEN: "8080" }).mode, { kind: "http", signingSecret: "s", host: "127.0.0.1", port: 8080 });
  assert.deepEqual(configOf({ ...ENV, SLACK_APP_TOKEN: undefined, SLACK_SIGNING_SECRET: "s", AGENTRUN_SLACK_LISTEN: "[::1]:8081" }).mode, { kind: "http", signingSecret: "s", host: "::1", port: 8081 });
});

test("every missing setting is named at once, in plain words", () => {
  assert.throws(() => configOf({}), (error) => {
    assert.ok(error instanceof ConfigError);
    for (const name of ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN nor SLACK_SIGNING_SECRET", "AGENTRUN_BASE_URL","AGENTRUN_API_KEY", "AGENTRUN_SLACK_TRIGGER ", "AGENTRUN_SLACK_TRIGGER_SECRET"]) assert.ok(error.message.includes(name), `${name}: ${error.message}`);
    return true;
  });
  assert.throws(() => configOf({ ...ENV, AGENTRUN_BASE_URL: "ftp://x" }), /AGENTRUN_BASE_URL is not an http or https URL/);
});

test("a request is signed as Standard Webhooks' own library verifies it", () => {
  // The library the server's tests sign with (standardwebhooks), resolved from the workspace.
  const { Webhook } = createRequire(import.meta.url)("standardwebhooks");
  const body = JSON.stringify({ conversation: "T1:C1:1.2", opens: true, text: "hi" });
  const id = "slack-T1:C1:1.2";
  const timestamp = String(Math.floor(Date.now() / 1000));
  const headers = { "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": signatureOf(ENV.AGENTRUN_SLACK_TRIGGER_SECRET, id, timestamp, body) };
  assert.deepEqual(new Webhook(ENV.AGENTRUN_SLACK_TRIGGER_SECRET).verify(body, headers), JSON.parse(body));
});
