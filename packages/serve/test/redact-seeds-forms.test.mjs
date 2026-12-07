// More of the places a credential is written into a variable's value, and the starts that refuse a secret too short to
// cut. The runner's and the server's held lists take: a URL fragment's credential pairs (an OAuth callback's
// `#access_token=`), a query's `pass`, `pw` and `passphrase`, a password with a raw `#` or `?` in it (read up to the
// authority's last `@`, as libpq reads it), a libpq conninfo's or a JDBC URL's `password=`, a proxy written with no
// scheme (`user:pw@host:port`), and the value of a variable named like a password or an API key with no `_` before it
// (PGPASSWORD, *_APIKEY, *_PWD), never the shell's PWD or OLDPWD. A server that reaches more than one caller refuses to
// start while any key-, token-, secret- or password-named variable, or a URL's password, is shorter than 8 characters,
// in words naming the variable and never its value or a public address's userinfo; and so does a runner in a process of
// its own, which counts its server as serving others unless the server proves it serves its owner alone (the shared
// rule, serves-others.ts). Every value is a dummy; no network.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { scratch, serve, startServe, withEnv } from "./support.mjs";

const { offeredSecrets, runnerSecrets, secretRedactor } = await import("../dist/runner/redact.js");
const { hostSecrets, shortSecretNames } = await import("../dist/secrets.js");
const { runnerFacts, runnerServesOthers } = await import("../dist/runner/main.js");
const { KNOWS_NOTHING } = await import("../dist/claude-skill-args.js");

/** Fake canary `n`, put together at run time: this file's own text holds no credential-shaped URL (import.test.mjs). */
const canary = (n, middle = "-") => `not-a-secret${middle}canary-scrub-${n}`;

const FORMS = {
  "a URL fragment's access_token": [{ SCRUB_CALLBACK: `https://idp.invalid/callback#${"access_token"}=${canary(11)}&state=xyz` }, canary(11)],
  "a URL fragment's password": [{ SCRUB_SHARE_LINK: `https://files.invalid/share#${"password"}=${canary(12)}` }, canary(12)],
  "a query's pass": [{ SCRUB_FEED: `https://feed.invalid/a?${"pass"}=${canary(13)}` }, canary(13)],
  "a query's pw": [{ SCRUB_FEED: `https://feed.invalid/a?${"pw"}=${canary(14)}&b=1` }, canary(14)],
  "a query's passphrase": [{ SCRUB_FEED: `https://feed.invalid/a?${"passphrase"}=${canary(15)}` }, canary(15)],
  "a raw # in a password": [{ SCRUB_DB: `postgres://app:${canary(16, "#")}@db.invalid/app` }, canary(16, "#")],
  "a raw ? in a password": [{ SCRUB_DB: `postgres://app:${canary(17, "?")}@db.invalid/app` }, canary(17, "?")],
  "a libpq conninfo's password": [{ SCRUB_PG_CONNINFO: `host=db.invalid port=5432 user=app ${"password"}=${canary(18)} dbname=app` }, canary(18)],
  "a JDBC URL's ;password pair": [{ SCRUB_JDBC: `jdbc:sqlserver://db.invalid:1433;databaseName=app;user=app;${"password"}=${canary(19)};encrypt=true` }, canary(19)],
  "a proxy with no scheme": [{ SCRUB_HTTPS_PROXY: `app:${canary(20)}@proxy.invalid:3128` }, canary(20)],
  "a URL in JSON with its slashes escaped": [{ SCRUB_UPSTREAM_JSON: `{"url":"https:\\/\\/app:${canary(25)}@gw.invalid\\/v1"}` }, canary(25)],
  "PGPASSWORD": [{ PGPASSWORD: canary(21) }, canary(21)],
  "a name ending in APIKEY": [{ SCRUB_APIKEY: canary(22) }, canary(22)],
  "a name ending in _PWD": [{ MYSQL_PWD: canary(23) }, canary(23)],
};

test("a URL fragment's and a query's pass, pw or passphrase, a password with a raw # or ?, a conninfo's or JDBC URL's password, a proxy with no scheme, and a variable named like a password or an API key are on the runner's and the server's held lists, and the runner's redactor cuts them", () => {
  const missing = [];
  for (const [form, [env, value]] of Object.entries(FORMS)) {
    for (const [name, list] of [["runnerSecrets", runnerSecrets(env)], ["hostSecrets", hostSecrets(env)]]) if (!list.includes(value)) missing.push(`${form} (${name})`);
    const said = secretRedactor(offeredSecrets(env))(`the client said: ${value} was refused`);
    if (said.includes(value)) missing.push(`${form} (cut)`);
  }
  assert.deepEqual(missing, [], "forms not held");
  // The shell's working directories are no secret's, nor is a sentence that names a word.
  const env = { PWD: "/srv/work/a-long-working-directory", OLDPWD: "/srv/work/the-one-before-it", SCRUB_NOTE: "pass the salt to the table" };
  for (const list of [runnerSecrets(env), hostSecrets(env)]) assert.deepEqual(list.filter((value) => Object.values(env).includes(value)), []);
});

const TOKEN = "fake-test-token-0123456789abcdef0123";
const SHARED = { publicUrl: "https://agentrun.example.invalid" };

test("a server that reaches more than one caller refuses to start while a key-named variable off the launcher's list, or a credential written into a variable (a URL's password, its slashes JSON-escaped too or a raw # in it, or a scheme-less proxy's password), is shorter than 8 characters, naming the variable and never its value; one owner's own server on loopback starts", async (t) => {
  const cases = [
    ["SCRUB_SERVICE_API_KEY", "abc123", "abc123"],
    ["SCRUB_SIGNING_SECRET", "s3cr3t", "s3cr3t"],
    ["PGPASSWORD", "pg-pw1", "pg-pw1"],
    ["SCRUB_PROXY_URL", `${"http"}://u:${"pw12"}@proxy.invalid:3128`, "pw12"],
    ["SCRUB_SHARE_LINK", `https://files.invalid/share#${"password"}=${"frag12"}`, "frag12"],
    ["SCRUB_UPSTREAM_JSON", `{"url":"${"https"}:\\/\\/app:${"pw123"}@gw.invalid\\/v1"}`, "pw123"],
    ["SCRUB_HTTPS_PROXY", `app:${"pw12"}@proxy.invalid:3128`, "pw12"],
    ["SCRUB_DB", `postgres://app:${"pw#1234"}@db.invalid/app`, "pw#1234"],
  ];
  for (const [name, value, secret] of cases) {
    withEnv(t, { [name]: value });
    await assert.rejects(
      startServe({ data: await scratch(t), port: 0, token: TOKEN, ...SHARED }).then((server) => server.close()),
      (error) => error.message.includes(name) && /shorter than 8/.test(error.message) && !error.message.includes(secret),
      name,
    );
    const own = await startServe({ data: await scratch(t), port: 0, token: TOKEN });
    await own.close();
    delete process.env[name];
  }
});

/** A conninfo as libpq reads it, with `password` set to `written`. */
const conninfo = (written) => `host=db.invalid user=app ${"password"}=${written} dbname=app`;

test("a libpq conninfo's password is read as libpq reads it and offered to the runner's redactor alone, at any length: a short one is counted short, and the short check names the variable", () => {
  const env = { SCRUB_PG_CONNINFO: conninfo("pw1234") };
  assert.ok(offeredSecrets(env).includes("pw1234"), "the password alone is offered");
  assert.deepEqual(shortSecretNames(env), ["SCRUB_PG_CONNINFO"]);
  // libpq's sslpassword (the client key's) the same.
  assert.deepEqual(shortSecretNames({ SCRUB_PG_CONNINFO: `host=db.invalid sslkey=app.key ${"sslpassword"}=${"pw1234"}` }), ["SCRUB_PG_CONNINFO"]);
  // A JDBC URL's `;password=` the same, up to its `;`.
  const jdbc = { SCRUB_JDBC: `jdbc:sqlserver://db.invalid:1433;user=app;${"password"}=${"pw1234"};encrypt=true` };
  assert.ok(offeredSecrets(jdbc).includes("pw1234"), "the JDBC password alone is offered");
  assert.deepEqual(shortSecretNames(jdbc), ["SCRUB_JDBC"]);
  // A sentence that names a password is no conninfo: nothing of it is counted.
  assert.deepEqual(shortSecretNames({ SCRUB_NOTE: `the docs say ${"password"}=abc is weak` }), []);
});

test("a server that reaches more than one caller refuses to start while a libpq conninfo writes a password shorter than 8 characters, naming the variable and never its value; one owner's own server on loopback starts", async (t) => {
  withEnv(t, { SCRUB_PG_CONNINFO: conninfo("pw1234") });
  await assert.rejects(
    startServe({ data: await scratch(t), port: 0, token: TOKEN, ...SHARED }).then((server) => server.close()),
    (error) => error.message.includes("SCRUB_PG_CONNINFO") && /shorter than 8/.test(error.message) && !error.message.includes("pw1234"),
  );
  const own = await startServe({ data: await scratch(t), port: 0, token: TOKEN });
  await own.close();
});

test("a quoted conninfo password with spaces and an escaped quote is held exactly as libpq reads it, and a JDBC password in braces as the driver reads it: the redactor cuts each whole from what a run prints", () => {
  // Short: offered exactly, and counted.
  const short = { SCRUB_PG_CONNINFO: conninfo(`'a b\\'c d'`) };
  assert.ok(offeredSecrets(short).includes("a b'c d"), "the quoted password is offered exactly");
  assert.deepEqual(shortSecretNames(short), ["SCRUB_PG_CONNINFO"]);
  // At the floor: held and cut whole.
  const cases = [
    [{ SCRUB_PG_CONNINFO: conninfo(`'pass word\\'s long'`) }, "pass word's long"],
    [{ SCRUB_PG_CONNINFO: conninfo(`pass\\ word\\'s-long`) }, "pass word's-long"],
    [{ SCRUB_JDBC: `jdbc:sqlserver://db.invalid;user=app;${"password"}={pass;word}}x-long};encrypt=true` }, "pass;word}x-long"],
  ];
  const missing = [];
  for (const [env, exact] of cases) {
    for (const [name, list] of [["runnerSecrets", runnerSecrets(env)], ["hostSecrets", hostSecrets(env)]]) if (!list.includes(exact)) missing.push(`${exact} (${name})`);
    if (secretRedactor(offeredSecrets(env))(`the run printed ${exact} alone`) !== "the run printed [redacted] alone") missing.push(`${exact} (cut)`);
    assert.deepEqual(shortSecretNames(env), [], exact);
  }
  assert.deepEqual(missing, []);
});

test("the short-secret check counts no other credential pair's reading: each is a prefix or piece the key might end at, not the key, so a full-length key in a URL query, a long conninfo password, a cookie and an OTLP header value (the exporter's own cut takes a short one) stop no start", () => {
  const env = {
    SCRUB_SERVICE_URL: `https://gateway.invalid/v1?${"api_key"}=abc/${canary(33)}`,
    SCRUB_PG_CONNINFO: `host=db.invalid user=app ${"password"}=${canary(34)} dbname=app`,
    SCRUB_COOKIE: `theme=dark; ${"session"}=${canary(35)}; lang=en`,
    OTEL_EXPORTER_OTLP_HEADERS: `x-${"api-key"}=hc${"7"}x1,Content-Type=application/json`,
    // A header list is read as one, never as a connection string, even with a header named password.
    OTEL_EXPORTER_OTLP_TRACES_HEADERS: `${"password"}=hc${"7"}x1`,
  };
  assert.deepEqual(shortSecretNames(env), []);
  const held = runnerSecrets(env);
  assert.deepEqual([canary(33), canary(34), canary(35)].filter((value) => !held.some((one) => one.includes(value))), [], "each key is still held");
});

test("a URL whose query or fragment holds a user and host (a mailto: contact) has no password there: the short-secret check counts none, and nothing of it is held", () => {
  const env = { SCRUB_CONTACT_URL: `${"https"}://service.invalid?contact=mailto:ops@example.com`, SCRUB_HELP_URL: `${"https"}://service.invalid#mailto:operations-team@example.com` };
  assert.deepEqual(shortSecretNames(env), []);
  const held = runnerSecrets(env);
  assert.deepEqual(held.filter((value) => /ops|operations/.test(value)), []);
});

test("the start's refusal names a public address without the user and password written into it", async (t) => {
  withEnv(t, { AGENT_MODEL_API_KEY: "short-k", AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" });
  const userinfo = `ops:${canary(30)}`;
  await assert.rejects(
    startServe({ data: await scratch(t), port: 0, token: TOKEN, publicUrl: `https://${userinfo}@agentrun.example.invalid` }).then((server) => server.close()),
    (error) => /AGENT_MODEL_API_KEY/.test(error.message) && /agentrun\.example\.invalid/.test(error.message) && !error.message.includes(canary(30)) && !error.message.includes("ops:"),
  );
});

test("a runner in a process of its own counts its server as serving others unless an answer from the server proves it serves its owner alone; its environment alone never proves it", async () => {
  // Told nothing of its server (what the runner subcommand knows), on a bare environment: it serves others.
  assert.ok(await runnerServesOthers(runnerFacts({})), "runnerFacts on a bare environment");
  assert.ok(await runnerServesOthers(KNOWS_NOTHING), "KNOWS_NOTHING");
  assert.ok(await runnerServesOthers({ env: { AGENTRUN_API_ONLY: "0" }, runner: { placement: "separate" } }), "an environment that names no public address proves nothing");
  // An answer short of proof is no proof: unreached, unverified, stale, or saying it serves others.
  const proof = { reach: "ok", verified: true, fresh: true, servesOthers: false };
  for (const server of [{ ...proof, reach: "unreachable" }, { ...proof, verified: false }, { ...proof, fresh: false }, { ...proof, servesOthers: true }, {}]) {
    assert.ok(await runnerServesOthers({ env: {}, runner: { placement: "separate", server } }), JSON.stringify(server));
  }
  // Proof from its server, and a runner beside its server (the server's own facts): it serves its owner alone.
  assert.equal(await runnerServesOthers({ env: {}, runner: { placement: "separate", server: proof } }), undefined);
  assert.equal(await runnerServesOthers({ env: {}, runner: { placement: "beside" } }), undefined);
  // Proof never outweighs the server's own words: a public address still serves others.
  assert.ok(await runnerServesOthers({ env: { AGENTRUN_PUBLIC_URL: "https://agentrun.example.invalid" }, runner: { placement: "separate", server: proof } }));
});

const LAUNCHER = fileURLToPath(new URL("../launcher/agentrun-serve", import.meta.url));
const SEAL = randomBytes(32).toString("base64");

/** `agentrun-serve runner --data <data>` under the launcher with a bare environment and `extra`: how it exited and what it
 *  said, or, once it says it is ready, stopped and said so. */
async function runnerOn(t, data, extra) {
  const home = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "seeds-runner-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, XDG_CONFIG_HOME: home, TMPDIR: process.env.TMPDIR ?? tmpdir(), AGENTRUN_SEAL_KEY: SEAL, AGENTRUN_TELEMETRY: "0", ...extra };
  const child = spawn("sh", [LAUNCHER, "runner", "--data", data, "--name", "runner-apart"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => {
    out += chunk;
    if (/ready: store/.test(out)) child.kill("SIGTERM");
  });
  child.stderr.on("data", (chunk) => (err += chunk));
  const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
  const code = await new Promise((resolve) => child.on("exit", (exit) => resolve(exit)));
  clearTimeout(timer);
  return { code, out, err, ready: /ready: store/.test(out) };
}

/** A model key of 8 characters or more, the runner's own: its redactor cuts it. */
const GATEWAY_KEY = "fake-test-key";

test("a runner in a process of its own, with no answer from its server, refuses to start while a secret it holds is shorter than 8 characters (a key-less gateway's placeholder included), naming the variable and never its value; with a key of 8 or more it runs", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: SEAL, AGENT_MODEL_API_KEY: canary(32), AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" });
  // One owner's own server on loopback, with no API key: by its own facts it serves its owner alone, but the runner
  // apart from it has no answer from it that says so.
  const plain = await serve(t, { runner: false });
  await plain.stop();

  const gateway = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1" };
  for (const short of ["none", "short-k"]) {
    const refused = await runnerOn(t, plain.data, { ...gateway, AGENT_MODEL_API_KEY: short });
    assert.equal(refused.ready, false, `the runner started on ${JSON.stringify(short)}: ${refused.out}`);
    assert.notEqual(refused.code, 0);
    assert.match(refused.err, /AGENT_MODEL_API_KEY is shorter than 8 characters, and this runner counts its server as serving others \(it runs apart from its server/);
    if (short !== "none") assert.ok(!`${refused.out}${refused.err}`.includes(short), "the value is never said");
  }
  const own = await runnerOn(t, plain.data, { ...gateway, AGENT_MODEL_API_KEY: GATEWAY_KEY });
  assert.equal(own.ready, true, own.err);
});
