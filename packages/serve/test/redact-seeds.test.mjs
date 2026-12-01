// The runner's redactor and the server's held list take the credentials a URL writes into itself, from every variable
// whose value holds one (the store's URL, a model upstream's, a base URL's, an endpoint's): the password of its userinfo,
// as written and decoded, and each query parameter whose name says it is a credential; a user alone (a DSN's key) when no
// password stands beside it and it is as long as a key. A short user or password adds nothing the redactor counts, so a
// runner that holds no other secret still runs its claims. A server that reaches more than one caller (a public address,
// past loopback, Postgres, no owner) refuses to start while a secret on its launcher's list is shorter than 8 characters,
// in words naming the variable and never its value. Every value is a dummy; no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { scratch, startServe, withEnv } from "./support.mjs";

const { mustSeed, offeredSecrets, runnerSecrets, secretRedactor } = await import("../dist/runner/redact.js");
const { hostSecrets } = await import("../dist/secrets.js");

/** Fake canary `n`, put together at run time: this file's own text holds no URL with a credential in it (the import of
 *  this repository's source as a session's output cuts nothing from it, import.test.mjs). */
const canary = (n, middle = "-") => `not-a-secret${middle}canary-scrub-${n}`;
const ENV = {
  SCRUB_MODEL_UPSTREAM: `https://scrub-user:${canary(4)}@gateway.invalid/v1`,
  SCRUB_GATEWAY_BASE_URL: `https://gateway.invalid/v1?${"api_key"}=${canary(5)}&region=us`,
  SCRUB_INGEST_ENDPOINT: `https://${canary(6)}@ingest.invalid/42`,
  AGENTRUN_STORE_URL: `postgres://agentrun:${canary(7, "%2F")}@db.invalid:5432/agentrun`,
};
const HELD = [canary(4), canary(5), canary(6), canary(7, "/"), canary(7, "%2F")];

test("the credentials each URL-shaped variable writes into itself are on the runner's and the server's held lists, and the runner's redactor cuts them from text", () => {
  for (const [name, list] of [["runnerSecrets", runnerSecrets(ENV)], ["hostSecrets", hostSecrets(ENV)]]) {
    assert.deepEqual(HELD.filter((value) => !list.includes(value)), [], `${name} leaves out a URL's credential`);
  }
  // The runner's default redactor, over its environment (processSecretRedactor).
  const cut = secretRedactor(offeredSecrets(ENV));
  for (const value of HELD) {
    const said = cut(`the client said: password ${value} was refused`);
    assert.equal(said.includes(value), false, `the redactor leaves ${value} in: ${said}`);
  }
  // A user beside a password is an account's name, not its key: never cut.
  assert.equal(cut("signed in as scrub-user"), "signed in as scrub-user");
  assert.equal(cut("the agentrun database"), "the agentrun database");
});

test("a short user or password in a URL adds nothing the runner's redactor counts: a runner that holds no other secret still runs its claims", () => {
  const env = { SCRUB_GIT_REMOTE: "ssh://git@host.invalid/repo.git", SCRUB_PROXY: `http://u:${"pw"}@proxy.invalid:3128`, SCRUB_DB_URL: "postgres://postgres@localhost/app" };
  const redact = secretRedactor(offeredSecrets(env));
  assert.doesNotThrow(() => mustSeed(redact));
  assert.equal(redact("git pushed to postgres"), "git pushed to postgres");
});

const TOKEN = "fake-test-token-0123456789abcdef0123";

test("a server that reaches more than one caller refuses to start while a launcher secret is shorter than 8 characters, naming the variable and never its value", async (t) => {
  withEnv(t, { AGENT_MODEL_API_KEY: "short-k", AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" });
  const data = await scratch(t);
  await assert.rejects(
    // A start that is not refused is closed at once, so the case ends either way.
    startServe({ data, port: 0, token: TOKEN, publicUrl: "https://agentrun.example.invalid" }).then((server) => server.close()),
    (error) => /AGENT_MODEL_API_KEY/.test(error.message) && /shorter than 8/.test(error.message) && !error.message.includes("short-k"),
  );
});

test("one owner's own server on loopback still starts with a short launcher secret, and a server that reaches more than one caller starts once each is 8 characters or more", async (t) => {
  withEnv(t, { AGENT_MODEL_API_KEY: "short-k", AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" });
  const own = await startServe({ data: await scratch(t), port: 0, token: TOKEN });
  await own.close();
  process.env.AGENT_MODEL_API_KEY = "not-a-secret-canary-scrub-8";
  const shared = await startServe({ data: await scratch(t), port: 0, token: TOKEN, publicUrl: "https://agentrun.example.invalid" });
  await shared.close();
});
