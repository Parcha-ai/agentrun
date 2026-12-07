// The runner's redactor and the server's held list take the credentials a URL writes into itself, from every variable
// whose value holds one (the store's URL, a model upstream's, a base URL's, an endpoint's): the password of its userinfo,
// as written and decoded, and each query parameter whose name says it is a credential; a user alone (a DSN's key) when no
// password stands beside it and it is as long as a key. A short user or password adds nothing the redactor counts, so a
// runner that holds no other secret still runs its claims. A server that reaches more than one caller (a public address,
// past loopback, Postgres, no owner) refuses to start while a secret on its launcher's list is shorter than 8 characters,
// in words naming the variable and never its value. Every value is a dummy; no network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { call, cookieOf, scratch, serve, startServe, withEnv } from "./support.mjs";

const { mustSeed, offeredSecrets, runnerSecrets, secretRedactor } = await import("../dist/runner/redact.js");
const { hostSecrets, shortSecretNames } = await import("../dist/secrets.js");
/** A model key of 8 characters or more, a fake. */
const LONG_KEY = "not-a-secret-canary-scrub-8";

/** Fake canary `n`, put together at run time: this file's own text holds no URL with a credential in it (the import of
 *  this repository's source as a session's output cuts nothing from it, import.test.mjs). */
const canary = (n, middle = "-") => `not-a-secret${middle}canary-scrub-${n}`;
const ENV = {
  SCRUB_MODEL_UPSTREAM: `${"https"}://scrub-user:${canary(4)}@gateway.invalid/v1`,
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

test("a URL's credential parameter is held even when the same value stands as its user: the 16-character floor for a user alone never drops it", () => {
  // Shorter than a key-as-user (16) and past the redactor's floor (8), given twice: as the user and as `api_key=`.
  const key = "fake-tok-10ab";
  const env = { SCRUB_GATEWAY_URL: `https://${key}@gateway.invalid/v1?${"api_key"}=${key}` };
  for (const [name, list] of [["runnerSecrets", runnerSecrets(env)], ["hostSecrets", hostSecrets(env)]]) {
    assert.deepEqual([key].filter((value) => !list.includes(value)), [], `${name} leaves out the query's credential`);
  }
  assert.equal(secretRedactor(offeredSecrets(env))(`the gateway refused ${key}`), "the gateway refused [redacted]");
});

test("a URL's password the same as its user is as known as the user and is not held below 16 characters (a compose file's default store URL); a password unlike its user is, and one as long as a key is either way", () => {
  const word = "agentrun";
  const key = "fake-test-key-as-user-0123";
  const env = {
    SCRUB_STORE_URL: `postgres${"://"}${word}:${word}@db.invalid:5432/${word}`,
    SCRUB_OTHER_URL: `postgres${"://"}${word}:${canary(5)}@db.invalid:5432/${word}`,
    SCRUB_KEYED_URL: `https${"://"}${key}:${key}@gateway.invalid/v1`,
  };
  for (const [name, list] of [["runnerSecrets", runnerSecrets(env)], ["hostSecrets", hostSecrets(env)]]) {
    assert.ok(!list.includes(word), `${name} holds a password the same as its user`);
    assert.deepEqual([canary(5), key].filter((value) => !list.includes(value)), [], `${name} leaves out a password`);
  }
  assert.equal(secretRedactor(offeredSecrets(env))(`the ${word} store refused ${canary(5)}`), `the ${word} store refused [redacted]`);
});

test("libpq's password the same as its user (PGPASSWORD as PGUSER) is as known as the user: not held below 16 characters and not counted short; one unlike its user is held, or counted short", () => {
  const word = "agentrun";
  for (const [name, list] of [["runnerSecrets", runnerSecrets({ PGUSER: word, PGPASSWORD: word })], ["hostSecrets", hostSecrets({ PGUSER: word, PGPASSWORD: word })]]) {
    assert.ok(!list.includes(word), `${name} holds a PGPASSWORD the same as PGUSER`);
  }
  assert.ok(runnerSecrets({ PGUSER: "app", PGPASSWORD: canary(9) }).includes(canary(9)), "a PGPASSWORD unlike its user is held");
  const long = "fake-test-key-as-user-0123";
  assert.ok(runnerSecrets({ PGUSER: long, PGPASSWORD: long }).includes(long), "one the same as its user, 16 characters or more, is held");
  assert.deepEqual(shortSecretNames({ PGUSER: "app", PGPASSWORD: "app" }), []);
  assert.deepEqual(shortSecretNames({ PGUSER: "app", PGPASSWORD: "pw1" }), ["PGPASSWORD"]);
  assert.deepEqual(shortSecretNames({ PGPASSWORD: "app" }), ["PGPASSWORD"]);
});

test("a short user or password in a URL adds nothing the runner's redactor counts: a runner that holds no other secret still runs its claims", () => {
  const env = { SCRUB_GIT_REMOTE: "ssh://git@host.invalid/repo.git", SCRUB_PROXY: `${"http"}://u:${"pw"}@proxy.invalid:3128`, SCRUB_DB_URL: "postgres://postgres@localhost/app", SCRUB_DB_WIDE: `postgres://app:${"pw#1"}@db.invalid/app` };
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
  process.env.AGENT_MODEL_API_KEY = LONG_KEY;
  const shared = await startServe({ data: await scratch(t), port: 0, token: TOKEN, publicUrl: "https://agentrun.example.invalid" });
  await shared.close();
});

const SEAL = { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") };
const PASSWORD = "not-a-secret";

/** One owner's own server on loopback with accounts on and its owner's password set: a request in the owner's session. */
async function owned(t, options = {}) {
  const server = await serve(t, { accounts: true, openSetup: true, runner: false, ...options });
  const origin = `http://127.0.0.1:${server.port}`;
  const set = await call(server.port, { method: "POST", path: "/v2/setup", headers: { "content-type": "application/json", origin }, body: { password: PASSWORD } });
  assert.equal(set.status, 201, set.text);
  const cookie = cookieOf(set);
  const page = async (method, path, body) => {
    const res = await call(server.port, { method, path: `/v2${path}`, headers: { cookie, origin, "content-type": "application/json" }, body });
    return { status: res.status, body: res.json ?? res.text, text: res.text };
  };
  return { ...server, page };
}

test("one owner's server with an API key made for apps refuses to start while a launcher secret is shorter than 8 characters: the key is one more caller", async (t) => {
  withEnv(t, { ...SEAL, AGENT_MODEL_API_KEY: LONG_KEY, AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" });
  const first = await owned(t);
  const made = await first.page("POST", "/settings/api-keys", { name: "billing app" });
  assert.equal(made.status, 201, made.text);
  await first.stop();

  process.env.AGENT_MODEL_API_KEY = "short-k";
  await assert.rejects(
    serve(t, { data: first.data, accounts: true, runner: false }),
    (error) => /AGENT_MODEL_API_KEY/.test(error.message) && /shorter than 8/.test(error.message) && /API key/.test(error.message) && !error.message.includes("short-k"),
  );
});

test("one owner's server makes no API key for an app while a launcher secret is shorter than 8 characters, naming the variable and never its value", async (t) => {
  withEnv(t, { ...SEAL, AGENT_MODEL_API_KEY: "short-k", AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" });
  const server = await owned(t);
  const made = await server.page("POST", "/settings/api-keys", { name: "billing app" });
  assert.equal(made.status, 403, made.text);
  assert.match(made.text, /AGENT_MODEL_API_KEY/);
  assert.match(made.text, /shorter than 8/);
  assert.equal(made.text.includes("short-k"), false);
  assert.deepEqual((await server.page("GET", "/settings/api-keys")).body.keys, [], "no key was made");
});
