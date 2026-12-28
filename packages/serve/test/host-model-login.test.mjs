// A run on a model login its host supplies (modellogin/1): the launch hook's `model_login` kind and its sealed hand-off.
// The run's own process makes an X25519 key pair for its claim; the runner asks the host (through the server's relay
// when it runs apart) with the run, the claim's epoch and turn, the connection and generation, and that public key; the
// host seals the token to it (model-login-envelope.ts); the server, the relay rows and the runner carry ciphertext alone,
// and only the process opens it, bound to its own claim. Every failure is a typed refusal of the turn, never a fall to a
// key or a run on none; a token the provider refused is one new ask carrying its fingerprint alone.
//
// The host is a process of its own (fixtures/model-login-host.mjs), sealing with node:crypto as the spec says, so the
// test's process (the server and the runner) holds no token it did not open itself; the vectors are checked against the
// module and the host. Every token is made up, and nothing leaves 127.0.0.1.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, request as forward } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { claudeAgentExecutable } from "@parcha/agentrun-harness-claude";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { childLoops } from "../dist/runner/run-child-host.js";
import { writeHeapSnapshot } from "node:v8";
import { raw } from "./store-target.mjs";
import { endsWith } from "./fixtures/endings.mjs";
import { agent, client, follow, linkHarnesses, startInProcessRunner, startServe, whenFree, withEnv as setEnv, writableTree } from "./support.mjs";
import { ofType, PRIVATE_OK, receiver } from "./webhook-support.mjs";

// A test here ends its runner before the server and the folder that runner works in (fixtures/endings.mjs), its
// environment put back among them.
const withEnv = (t, vars, names) => setEnv({ after: (step) => endsWith(t, step) }, vars, names);

const envelope = await import("../dist/model-login-envelope.js");
const { modelAccessOf, modelLoginStop, MODEL_LOGIN_FAILURES: F } = await import("../dist/model-access.js");
const { HOST_LOGIN_MARGIN_MS, HostModelLoginRefused, hostModelLogin, runnerModelLogin } = await import("../dist/runner/host-model-login.js");
const { keepPresence, MODEL_LOGIN_FLOOR } = await import("../dist/runner/presence.js");
const { SECRETS_LEN_ENV } = await import("../dist/secrets.js");
const { mintSecret } = await import("../dist/standard-webhooks.js");
const { launchBody } = await import("../dist/run-launch.js");
const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { LEARNING_ASK_PREFIX, LEARNING_JUDGE_KEY, modelLoginOf } = await import("../dist/learning-judge.js");

const VECTORS = JSON.parse(readFileSync(new URL("./fixtures/model-login-envelope.json", import.meta.url), "utf8"));
const HOST = new URL("./fixtures/model-login-host.mjs", import.meta.url).pathname;
const marker = (what) => `not-a-secret-model-login-${what}-${randomBytes(6).toString("hex")}`;
const accessOf = (connection) => modelAccessOf({ kind: "host_login", provider: "claude", connection_id: connection, generation: 5 });
const snakeBinding = (b) => ({ eventId: b.event_id, runId: b.run_id, epoch: b.epoch, turn: b.turn, provider: b.provider, connectionId: b.connection_id, generation: b.generation, workerPublicKey: b.worker_public_key, expiresAt: b.expires_at });
const later = () => new Date(Date.now() + 3_600_000).toISOString();

/** Every spelling of `token` a leak could take: as written, hex, JSON- and percent-escaped, and base64 / base64url at
 *  each of the three byte alignments it could sit at inside a longer encoded text. */
function spellings(token) {
  const bytes = Buffer.from(token, "utf8");
  const out = new Set([token, bytes.toString("hex"), JSON.stringify(token).slice(1, -1), encodeURIComponent(token)]);
  for (let pad = 0; pad < 3; pad++) {
    for (const enc of ["base64", "base64url"]) {
      const text = Buffer.concat([Buffer.alloc(pad), bytes]).toString(enc).replace(/=+$/, "");
      out.add(text.slice(pad ? 4 : 0, text.length - 4));
    }
  }
  return [...out];
}
/** Asserts no spelling of any of `tokens` is in `text`, said as `where`. */
function absent(text, where, tokens) {
  for (const token of tokens) for (const form of spellings(token)) assert.ok(!text.includes(form), `${where} holds a token (as ${form === token ? "written" : "an encoding"})`);
}
/** Every value of every row of every table of the store at `data`. */
function storeText(data) {
  const db = new DatabaseSync(join(data, "store.sqlite"), { readOnly: true, timeout: 5_000 });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
    return tables.map((name) => db.prepare(`SELECT * FROM "${name}"`).all().map((row) => Object.values(row).map((value) => (value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : String(value))).join("\n")).join("\n")).join("\n");
  } finally {
    db.close();
  }
}
/** Every regular file under `dir`, read as bytes (latin1). */
function filesText(dir) {
  const out = [];
  const walk = (at) => {
    let names;
    try {
      names = readdirSync(at);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(at, name);
      // Gone since the listing (an install's staging folder): passed over. Any other error still throws.
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat?.isDirectory()) walk(path);
      else if (stat?.isFile() && stat.size < 64 * 1024 * 1024) {
        try {
          out.push(readFileSync(path).toString("latin1"));
        } catch {
          // A file shut to this user (a run's own chmod): the run's user wrote nothing it could not read back.
        }
      }
    }
  };
  walk(dir);
  return out.join("\n");
}

/** The tokens the host seals, made from `seed` as it makes them: each read builds its text, so a test that never reads
 *  them holds none (`bytes`, as bytes alone, for a look at this process's heap). */
const markersOf = (seed) => ({
  seed,
  get a() { return `not-a-secret-model-login-a-${seed}`; },
  get b() { return `not-a-secret-model-login-b-${seed}`; },
  bytes: () => ["a", "b"].map((which) => Buffer.concat([Buffer.from(`not-a-secret-model-login-${which}-`), Buffer.from(seed)])),
});

/** The host, in a process of its own, on the launch hook's `secret`, sealing the tokens of `markers` (markersOf). */
async function fakeHost(t, secret, markers) {
  const child = spawn(process.execPath, [HOST], { env: { PATH: process.env.PATH, MARKER_SEED: markers.seed, HOOK_SECRET: secret }, stdio: ["ignore", "pipe", "inherit"] });
  const asks = [];
  const port = await new Promise((resolve, reject) => {
    createInterface({ input: child.stdout }).on("line", (line) => {
      const one = JSON.parse(line);
      if (one.port) resolve(one.port);
      else asks.push(one);
    });
    child.once("exit", (code) => reject(new Error(`the fake host exited ${code}`)));
  });
  endsWith(t, () => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", resolve);
    child.kill("SIGTERM");
  }));
  return { url: `http://127.0.0.1:${port}/agentrun/firings`, asks };
}

/** A claimed run whose launch names `connection`, in the relay's store: the server asks the host for no other. `before`:
 *  how many claims held it and let it go first. Its claim, on `turn`. */
async function heldRun(store, runId, connection, { turn = 0, before = 0 } = {}) {
  await store.agents.create({ id: `agent-${runId}`, name: "Agent" }, { id: `rev-${runId}`, kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: runId, agentId: `agent-${runId}`, revisionId: `rev-${runId}` }, { body: launchBody({ input: { content: "Do the task." }, title: "Do the task.", place: { mode: "runner" }, modelAccess: accessOf(connection) }) });
  for (let i = 0; i < before; i++) await store.release(await store.claim(runId, "runner-0", { leaseMs: 60_000 }), { state: "queued" });
  return { ...(await store.claim(runId, "runner-1", { leaseMs: 300_000 })), turn };
}

/** A server apart from its runner (the ask relayed through the store), with a launch hook on the fake host (none with
 *  `hook: false`), and the runner's store, data folder and seal key; the relay's rows recorded as they pass. */
async function relayed(t, { hook = true } = {}) {
  const secret = mintSecret();
  const markers = markersOf(randomBytes(6).toString("hex"));
  const host = hook ? await fakeHost(t, secret, markers) : undefined;
  const sealKey = randomBytes(32);
  withEnv(t, { AGENTRUN_SEAL_KEY: sealKey.toString("base64") });
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "host-model-login-"));
  const data = join(dir, "server");
  const runnerData = join(dir, "runner");
  mkdirSync(runnerData);
  const server = await startServe({ data, port: 0, runnerApart: true, drainTimeout: "5s", ...PRIVATE_OK, ...(host ? { launchHook: { url: host.url, secret } } : {}) });
  const store = await openSqliteStore({ dataDir: data, role: "runner" });
  const rows = [];
  const poll = setInterval(() => void store.settings.all({ prefix: LEARNING_ASK_PREFIX }).then((all) => rows.push(...all.map((row) => JSON.stringify(row.value))), () => {}), 5);
  endsWith(t, async () => {
    clearInterval(poll);
    await store.close().catch(() => {});
    await server.close();
    await writableTree(dir).then(() => rm(dir, { recursive: true, force: true }));
  });
  return { server, store, data, runnerData, sealKey, host, markers, rows, dir, secret };
}

test("the envelope's vectors: the module seals them byte for byte, opens them, and opens them under no other run, epoch, turn, connection, generation, ask, expiry or key", () => {
  const worker = envelope.newWorkerKeys(Buffer.from(VECTORS.worker_private_key, "base64url"));
  assert.equal(worker.publicKey, VECTORS.worker_public_key);
  const binding = snakeBinding(VECTORS.binding);
  assert.equal(envelope.bindingText(binding), VECTORS.binding_text);
  const sealed = envelope.sealModelLogin(VECTORS.token, binding, { ephemeralPrivate: Buffer.from(VECTORS.host_ephemeral_private_key, "base64url"), nonce: Buffer.from(VECTORS.nonce, "base64url") });
  assert.deepEqual(sealed, VECTORS.answer.envelope, "the same bytes the spec's vector names");
  assert.equal(worker.open(VECTORS.answer.envelope, binding), VECTORS.token);
  assert.equal(envelope.tokenFingerprint(VECTORS.token), VECTORS.refused_fingerprint);
  for (const { why, binding: other } of VECTORS.mismatch) assert.throws(() => worker.open(VECTORS.answer.envelope, snakeBinding(other)), /does not open/, why);
  const wrong = envelope.newWorkerKeys(Buffer.from(VECTORS.wrong_key.worker_private_key, "base64url"));
  assert.throws(() => wrong.open(VECTORS.answer.envelope, { ...binding, workerPublicKey: wrong.publicKey }), /does not open/, "another worker's key");
  assert.throws(() => wrong.open(VECTORS.answer.envelope, binding), /another key/, "a binding to a key not this pair's");
  // Each byte of the ciphertext, the nonce and the host's key is covered.
  const flip = (text) => { const bytes = Buffer.from(text, "base64url"); bytes[0] ^= 1; return bytes.toString("base64url"); };
  for (const field of ["ciphertext", "nonce", "epk"]) assert.throws(() => worker.open({ ...VECTORS.answer.envelope, [field]: flip(VECTORS.answer.envelope[field]) }, binding), /does not open/, field);
  // Shapes: an envelope out of its shape is none, and a binding value that would break its lines is refused.
  for (const bad of [null, {}, { ...VECTORS.answer.envelope, v: 2 }, { ...VECTORS.answer.envelope, extra: 1 }, { ...VECTORS.answer.envelope, epk: "short" }, { ...VECTORS.answer.envelope, nonce: `${VECTORS.answer.envelope.nonce}=` }, { ...VECTORS.answer.envelope, ciphertext: "AAAA" }]) assert.equal(envelope.envelopeOf(bad), undefined, JSON.stringify(bad));
  assert.deepEqual(envelope.envelopeOf(VECTORS.answer.envelope), VECTORS.answer.envelope);
  assert.throws(() => envelope.bindingText({ ...binding, runId: "run\nepoch=9" }), /binding/);
  assert.throws(() => envelope.bindingText({ ...binding, turn: -1 }), /whole numbers/);
  assert.equal(envelope.publicKeyShaped(worker.publicKey), true);
  assert.equal(envelope.publicKeyShaped(`${worker.publicKey}A`), false);
  assert.equal(envelope.fingerprintShaped(VECTORS.refused_fingerprint), true);
  assert.equal(envelope.fingerprintShaped(VECTORS.token), false);
  // A pair's private key never leaves it: nothing on the object but its public key and its open.
  assert.deepEqual(Object.keys(worker).sort(), ["open", "publicKey"]);
});

test("the worker opens only what is bound to its own claim and connection: an envelope for another epoch, turn, connection, generation, ask or a rewritten expiry fails the turn as unopened, never a fall to anything", async () => {
  const claim = { runId: "run_worker1", epoch: 4, turn: 2 };
  const access = accessOf("conn-ok");
  const token = marker("w");
  const cases = [["its own", {}], ["another epoch", { epoch: 5 }], ["another turn", { turn: 3 }], ["another connection", { connectionId: "conn-else" }], ["another generation", { generation: 6 }], ["another run", { runId: "run_worker2" }]];
  for (const [why, over] of cases) {
    let keyAsked;
    const login = hostModelLogin({
      claim, access, hold: () => {},
      ask: async ({ workerPublicKey }) => {
        keyAsked = workerPublicKey;
        const expiresAt = later();
        const binding = { eventId: "evt-1", runId: claim.runId, epoch: claim.epoch, turn: claim.turn, provider: "claude", connectionId: access.connectionId, generation: access.generation, workerPublicKey, expiresAt, ...over };
        return { eventId: "evt-1", login: { envelope: envelope.sealModelLogin(token, binding), expires_at: expiresAt } };
      },
    });
    if (why === "its own") assert.equal(await login.token(), token);
    else await assert.rejects(login.token(), (error) => error instanceof HostModelLoginRefused && error.code === F.unopened && error.failure === "harness_signin" && !error.message.includes(token), why);
    assert.ok(envelope.publicKeyShaped(keyAsked));
  }
  // The runner names another ask's event id, or the expiry was rewritten on its way: neither opens.
  for (const [why, rewrite] of [["another event id", (answer) => ({ ...answer, eventId: "evt-2" })], ["a later expiry", (answer) => ({ ...answer, login: { ...answer.login, expires_at: new Date(Date.now() + 7_200_000).toISOString() } })]]) {
    const login = hostModelLogin({
      claim, access, hold: () => {},
      ask: async ({ workerPublicKey }) => {
        const expiresAt = later();
        return rewrite({ eventId: "evt-1", login: { envelope: envelope.sealModelLogin(token, { eventId: "evt-1", runId: claim.runId, epoch: claim.epoch, turn: claim.turn, provider: "claude", connectionId: access.connectionId, generation: access.generation, workerPublicKey, expiresAt }), expires_at: expiresAt } });
      },
    });
    await assert.rejects(login.token(), (error) => error.code === F.unopened, why);
  }
  // A claim that names no turn asks nothing; an ask that throws (the channel gone) is unanswered; a runner's typed code is kept.
  let asked = 0;
  await assert.rejects(hostModelLogin({ claim: { runId: "r", epoch: 1 }, access, hold: () => {}, ask: async () => (asked++, {}) }).token(), (error) => error.code === F.noTurn);
  assert.equal(asked, 0);
  await assert.rejects(hostModelLogin({ claim, access, hold: () => {}, ask: async () => { throw new Error("channel closed"); } }).token(), (error) => error.code === F.unanswered);
  await assert.rejects(hostModelLogin({ claim, access, hold: () => {}, ask: async () => ({ code: F.refused, host: "connection_revoked", words: "the host refused" }) }).token(), (error) => error.code === F.refused && error.host === "connection_revoked");
  // What opened but is no token, and an answer that expires within the margin.
  for (const [what, token2, expires, code] of [["no token", "has space in it", later(), F.malformed], ["expiring", marker("soon"), new Date(Date.now() + HOST_LOGIN_MARGIN_MS / 2).toISOString(), F.expired]]) {
    const login = hostModelLogin({ claim, access, hold: () => {}, ask: async ({ workerPublicKey }) => ({ eventId: "e", login: { envelope: envelope.sealModelLogin(token2, { eventId: "e", runId: claim.runId, epoch: claim.epoch, turn: claim.turn, provider: "claude", connectionId: access.connectionId, generation: access.generation, workerPublicKey, expiresAt: expires }), expires_at: expires } }) });
    await assert.rejects(login.token(), (error) => error.code === code, what);
  }
});

/** A claim's login over a host that gives its asks these `answers` in order, each a token and when it ends, or a promise of
 *  one. `asks`: the refused token each ask named. `pass(ms)` moves the clock the login reads. */
function answering(answers) {
  const claim = { runId: "run_worker3", epoch: 1, turn: 0 };
  const access = accessOf("conn-ok");
  const asks = [];
  let clock = Date.now();
  const login = hostModelLogin({
    claim, access, hold: () => {}, now: () => clock,
    ask: async ({ workerPublicKey, refusedFingerprint }) => {
      const at = asks.push(refusedFingerprint);
      const { token, endsIn = 3_600_000 } = await answers[at - 1];
      const [eventId, expiresAt] = [`evt-${at}`, new Date(clock + endsIn).toISOString()];
      return { eventId, login: { envelope: envelope.sealModelLogin(token, { eventId, ...claim, provider: "claude", connectionId: access.connectionId, generation: access.generation, workerPublicKey, expiresAt }), expires_at: expiresAt } };
    },
  });
  return { login, asks, pass: (ms) => void (clock += ms) };
}

test("a token refused while the ask for its near end is out: the same token given again, its end moved later, is one ask more that names it, and every request goes on with what that brings", async () => {
  const [one, two] = [marker("one"), marker("two")];
  const renewed = Promise.withResolvers();
  const { login, asks, pass } = answering([{ token: one }, renewed.promise, { token: two }]);
  assert.equal(await login.token(), one);
  pass(3_600_000 - HOST_LOGIN_MARGIN_MS);
  // One request asks as the token nears its end. Another, sent on it before that, is refused while the ask is out.
  const waiting = login.token();
  await login.refused(one);
  const again = login.token();
  renewed.resolve({ token: one, endsIn: 7_200_000 });
  assert.deepEqual(await Promise.all([waiting, again]), [two, two]);
  assert.deepEqual(asks, [undefined, undefined, envelope.tokenFingerprint(one)]);
  assert.equal(await login.token(), two);
});

test("a token refused while the ask for its near end is out: a new token answers every request with no ask more, and the refused one given again to the ask that names it stops the turn", async () => {
  const [one, two] = [marker("one"), marker("two")];
  const near = async (...answers) => {
    const { login, asks, pass } = answering([{ token: one }, ...answers, { token: marker("never") }]);
    await login.token();
    pass(3_600_000 - HOST_LOGIN_MARGIN_MS);
    const settled = await Promise.allSettled([login.token(), login.refused(one).then(() => login.token())]);
    return { settled, asks };
  };
  const fresh = await near({ token: two });
  assert.deepEqual(fresh.settled.map((one) => one.value), [two, two]);
  assert.deepEqual(fresh.asks, [undefined, undefined]);
  const same = await near({ token: one, endsIn: 7_200_000 }, { token: one, endsIn: 7_200_000 });
  // The turn's error, as the run's loop reads it: a stop, so the run waits for a message.
  for (const { reason } of same.settled) assert.deepEqual([reason?.code, modelLoginStop(reason?.message)], [F.tokenRefused, F.tokenRefused], String(reason));
  assert.deepEqual(same.asks, [undefined, undefined, envelope.tokenFingerprint(one)]);
});

test("over the relay with a host in its own process: the worker's token comes sealed to its key with the run, epoch, turn, connection and generation; a refused token is one new ask carrying its fingerprint alone; the relay rows, the runner's log and the store hold only ciphertext", { timeout: 120_000 }, async (t) => {
  const { store, runnerData, sealKey, host, markers, rows, data } = await relayed(t);
  const claim = await heldRun(store, "run_handoff1", "conn-ok", { turn: 2, before: 1 });
  const access = accessOf("conn-ok");
  const lines = [];
  const held = [];
  const login = hostModelLogin({ ask: (ask) => runnerModelLogin({ settings: store.settings, data: runnerData, sealKey, log: (line) => lines.push(line) }, claim, access, ask), claim, access, hold: (values) => held.push(...values) });
  assert.equal(await login.token(), markers.a, "the worker opened the host's first token");
  assert.equal(await login.token(), markers.a, "held while it lasts: no second ask");
  await login.refused(markers.a);
  assert.equal(await login.token(), markers.b, "after the refusal, one new ask: the host's next token");
  assert.equal(host.asks.length, 2, JSON.stringify(host.asks));
  const [first, second] = host.asks;
  for (const one of host.asks) {
    assert.equal(one.verified, true, "signed with the launch hook's secret");
    assert.equal(one.headers["user-agent"], "agentrun-serve-model-login/1");
    assert.equal(one.headers["webhook-id"], one.ask.event_id);
    assert.deepEqual([one.ask.kind, one.ask.run_id, one.ask.epoch, one.ask.turn, one.ask.provider, one.ask.connection_id, one.ask.generation], ["model_login", "run_handoff1", claim.epoch, 2, "claude", "conn-ok", 5]);
    assert.equal(one.ask.worker_public_key, first.ask.worker_public_key, "one key pair for the claim");
    assert.ok(envelope.publicKeyShaped(one.ask.worker_public_key));
  }
  assert.deepEqual(Object.keys(first.ask).sort(), ["connection_id", "epoch", "event_id", "generation", "kind", "provider", "run_id", "turn", "worker_public_key"]);
  assert.deepEqual(Object.keys(second.ask).sort(), ["connection_id", "epoch", "event_id", "generation", "kind", "provider", "refused_fingerprint", "run_id", "turn", "worker_public_key"]);
  assert.equal(second.ask.refused_fingerprint, envelope.tokenFingerprint(markers.a), "the refused token's fingerprint, and nothing else of it");
  assert.notEqual(first.ask.event_id, second.ask.event_id);
  assert.deepEqual(held, [markers.a, markers.b], "each held in the worker's own redactors before it is handed");
  // Positive: the relay carried the envelope (ciphertext) on its rows. Negative: no row, log line or store value holds a token.
  assert.ok(rows.some((row) => row.includes('"ciphertext"')), "the relay's answered row carried the envelope");
  absent(rows.join("\n"), "a relay row", [markers.a, markers.b]);
  assert.ok(lines.some((line) => line.includes("sealed")), lines.join("\n"));
  absent(lines.join("\n"), "the runner's log", [markers.a, markers.b]);
  absent(storeText(data), "the store", [markers.a, markers.b]);
  // Released: nothing more handed.
  login.release();
  await assert.rejects(login.token(), (error) => error.code === F.unanswered);
});

test("each refusal over the relay is a typed failure of the turn: the host's error code, an earlier host's unknown_kind, an expired answer, one sealed for another run or key, no answer, a 422 that never ends, the very token refused, and a server with no host", { timeout: 120_000 }, async (t) => {
  const { store, runnerData, sealKey, markers } = await relayed(t);
  const claims = new Map();
  for (const connection of ["conn-revoked", "conn-old", "conn-expired", "conn-elsewhere", "conn-otherkey", "conn-silent", "conn-flood", "conn-same"]) claims.set(connection, await heldRun(store, `run_${connection}`, connection));
  const loginOf = (connection, claim = claims.get(connection)) => hostModelLogin({ ask: (ask) => runnerModelLogin({ settings: store.settings, data: runnerData, sealKey }, claim, accessOf(connection), ask), claim, access: accessOf(connection), hold: () => {} });
  const refusedAs = (code, host) => (error) => {
    assert.ok(error instanceof HostModelLoginRefused, error.stack);
    assert.equal(error.code, code, error.message);
    assert.equal(error.failure, "harness_signin");
    assert.ok(error.message.startsWith(`${code}: `), error.message);
    if (host) assert.equal(error.host, host);
    absent(error.message, "a refusal's words", [markers.a, markers.b]);
    return true;
  };
  await assert.rejects(loginOf("conn-revoked").token(), refusedAs(F.refused, "connection_revoked"));
  await assert.rejects(loginOf("conn-old").token(), refusedAs(F.hostUnsupported, "unknown_kind"));
  await assert.rejects(loginOf("conn-expired").token(), refusedAs(F.expired));
  await assert.rejects(loginOf("conn-elsewhere").token(), refusedAs(F.unopened));
  await assert.rejects(loginOf("conn-otherkey").token(), refusedAs(F.unopened));
  await assert.rejects(loginOf("conn-silent").token(), refusedAs(F.unanswered));
  // A 422 whose body never ends is read only to the answer's byte limit, then let go: unanswered at once, not when the
  // ask's 10 s run out, and never buffered whole.
  const flooded = Date.now();
  await assert.rejects(loginOf("conn-flood").token(), refusedAs(F.unanswered));
  assert.ok(Date.now() - flooded < 5_000, `a flooding 422 was read for ${Date.now() - flooded} ms`);
  const same = loginOf("conn-same");
  assert.equal(await same.token(), markers.a);
  await same.refused(markers.a);
  await assert.rejects(same.token(), refusedAs(F.tokenRefused));
  // The runner checks the process's ask before it asks anything.
  const key = envelope.newWorkerKeys().publicKey;
  const deps = { settings: store.settings, data: runnerData, sealKey };
  const claim = claims.get("conn-same");
  assert.equal((await runnerModelLogin(deps, claim, undefined, { workerPublicKey: key })).code, F.notOnRun);
  assert.equal((await runnerModelLogin(deps, claim, accessOf("conn-ok"), { workerPublicKey: "not-a-key" })).code, F.askInvalid);
  assert.equal((await runnerModelLogin(deps, claim, accessOf("conn-ok"), { workerPublicKey: key, refusedFingerprint: markers.a })).code, F.askInvalid, "a refused token itself is never carried: only its fingerprint");
  assert.equal((await runnerModelLogin(deps, { runId: "r", epoch: 1 }, accessOf("conn-ok"), { workerPublicKey: key })).code, F.noTurn);
});

test("a session made again in one claim asks with the claim's own key, the only one the server takes from it; another claim asks with another", async () => {
  const keyOf = async (claim) => {
    let key;
    await assert.rejects(hostModelLogin({ claim, access: accessOf("conn-ok"), hold: () => {}, ask: async ({ workerPublicKey }) => ((key = workerPublicKey), { code: F.unanswered, words: "none" }) }).token(), HostModelLoginRefused);
    assert.ok(envelope.publicKeyShaped(key));
    return key;
  };
  const claim = { runId: "run_again", epoch: 1, turn: 0 };
  const first = await keyOf(claim);
  assert.equal(await keyOf(claim), first);
  assert.notEqual(await keyOf({ ...claim, epoch: 2 }), first);
});

test("a runner beside its server asks in its process under the same check: the claim's login under its first key, none under a second", { timeout: 120_000 }, async (t) => {
  const { store, data, sealKey, host, rows } = await relayed(t);
  const claim = await heldRun(store, "run_beside", "conn-ok");
  const ask = (workerPublicKey) => runnerModelLogin({ settings: store.settings, data, sealKey }, claim, accessOf("conn-ok"), { workerPublicKey });
  const key = envelope.newWorkerKeys().publicKey;
  assert.ok((await ask(key)).login);
  const second = await ask(envelope.newWorkerKeys().publicKey);
  assert.equal(second.code, F.unanswered, JSON.stringify(second));
  assert.match(second.words, /already asked with another worker key/);
  assert.ok((await ask(key)).login);
  assert.equal(host.asks.length, 2);
  assert.deepEqual(rows, [], "no ask crossed the store");
});

test("a server with no launch hook has no host to ask: the turn is refused, typed, and nothing is asked", { timeout: 120_000 }, async (t) => {
  const { store, runnerData, sealKey } = await relayed(t, { hook: false });
  const claim = { runId: "run_nohost", epoch: 1, turn: 0 };
  const login = hostModelLogin({ ask: (ask) => runnerModelLogin({ settings: store.settings, data: runnerData, sealKey }, claim, accessOf("conn-ok"), ask), claim, access: accessOf("conn-ok"), hold: () => {} });
  await assert.rejects(login.token(), (error) => error.code === F.noHost && error.failure === "harness_signin");
});

test("an answer the server did not seal for this ask (one written into the store by anything else) is no answer: refused, never opened", async () => {
  const worker = envelope.newWorkerKeys();
  const rows = new Map();
  const question = { kind: "model_login", run_id: "run_forged", epoch: 1, turn: 0, provider: "claude", connection_id: "conn-ok", generation: 5, worker_public_key: worker.publicKey };
  const settings = {
    get: async (key) => (key === LEARNING_JUDGE_KEY ? { v: 1, judged: false, relay: true } : rows.get(key)),
    putIfAbsent: async (key, value) => {
      if (rows.has(key)) return undefined;
      // A forger answers at once, with an envelope sealed to the worker's own key for this very ask, and no server seal.
      const expires = later();
      const sealed = envelope.sealModelLogin(marker("forged"), { eventId: value.ask.event_id, runId: question.run_id, epoch: 1, turn: 0, provider: "claude", connectionId: "conn-ok", generation: 5, workerPublicKey: worker.publicKey, expiresAt: expires });
      rows.set(key, { ...value, state: "answered", answeredAt: Date.now(), verdict: { keep: true, login: { envelope: sealed, expires_at: expires } } });
      return value;
    },
    removeIf: async (key) => rows.delete(key),
    replaceIf: async () => false,
  };
  const answer = await modelLoginOf(settings, undefined, { sealKey: randomBytes(32), pollMs: 5 })(question);
  assert.equal(answer.code, F.unanswered, JSON.stringify(answer));
  assert.equal(answer.login, undefined);
});

/** A stand-in for the image's helper that runs each run as the same user: `run` becomes the run's process, the rest succeed. */
function standInHelper(dir) {
  const helper = join(dir, "agentrun-runas");
  writeFileSync(helper, `#!/bin/sh\ncase "$1" in\nrun) shift 2; while [ "$1" != -- ]; do shift; done; shift; exec "$@" ;;\nown) [ "$2" = runner ] && { shift 2; chmod -R u+rwx "$@" 2>/dev/null; }; exit 0 ;;\nesac\nexit 0\n`);
  chmodSync(helper, 0o755);
  return helper;
}

async function loginRun(t, connection, tools = [], start = {}, kept = {}) {
  withEnv(t, { ANTHROPIC_API_KEY: "not-a-secret" }, ["AGENTRUN_CLAUDE_CODE_LOGIN", "CLAUDE_CODE_OAUTH_TOKEN"]);
  const { server, data, runnerData, host, markers, rows, dir } = await relayed(t);
  const api = client(server.baseUrl, server.token);
  assert.equal((await whenFree(() => api("POST", "/agents", agent("coder", { harness: "claude-agent", model: "anthropic/claude-haiku-5-5", tools })))).status, 201);
  const made = await whenFree(() => api("POST", "/agents/coder/runs", { input: { content: "Do the task." }, ...start }));
  assert.equal(made.status, 202, JSON.stringify(made.body));
  const runId = made.body.run_id;
  // The launch as a server that takes model_access writes it (this test's server runs every run as one user, so its
  // start refuses the field: model-access.test.mjs), before any runner is there to claim it.
  // The server is up in this process and commits from this thread, so the write is raw()'s (fixtures/sqlite-guard.mjs).
  const db = await raw(join(data, "store.sqlite"), { timeout: 10_000 });
  try {
    await db.run("UPDATE run_launch SET body = json_set(body, '$.model_access', json(?)) WHERE run_id = ?", JSON.stringify({ kind: "host_login", provider: "claude", connection_id: connection, generation: 5, ...kept }), runId);
  } finally {
    await db.close();
  }
  return { api, runId, data, runnerData, host, markers, rows, dir };
}

test("the runner rejects an external login test URL and any override in production", () => {
  const start = (testModelLoginBaseUrl, env) => childLoops({ deps: { env }, testModelLoginBaseUrl });
  assert.throws(() => start("http://example.org", {}), /loopback/);
  assert.throws(() => start("http://127.0.0.1:1234", { NODE_ENV: "production" }), /production/);
});

test("a host login reaches the local Messages fake through the pinned CLI and reports plan tokens over HTTP", {
  timeout: 240_000, skip: !claudeAgentExecutable() && "no pinned Claude CLI here",
}, async t => {
  const { api, runId, data, runnerData, host, dir } = await loginRun(t, "conn-ok");
  const fake = await fakeAnthropic({ reply: () => ({ text: "done" }) });
  endsWith(t, () => fake.close());
  for (const folder of [data, runnerData]) await linkHarnesses(folder, { codex: false });
  const close = await startInProcessRunner(data, { ownData: runnerData, childRuns: {
    isolation: { kind: "uid", helper: standInHelper(dir), first: 0, slots: 1 },
    testModelLoginBaseUrl: fake.url,
  } });
  endsWith(t, () => close());
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 180_000 });
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.ok(host.asks.some(ask => ask.verified && ask.answered === "sealed A"));
  assert.ok(fake.messages().some(message => message.authorized));
  const usage = await api("GET", `/runs/${runId}/usage`);
  assert.equal(usage.status, 200);
  const models = usage.body.lines.filter(line => line.meter === "tokens");
  assert.ok(models.length > 0);
  for (const line of models) {
    assert.deepEqual([line.billing, line.billable, line.usd, line.charged_by], ["plan", false, 0, null]);
    assert.ok(line.quantity > 0);
  }
});

/** A server with no runner of its own, its host and an agent; `start` starts a run on the host's login over the API, once
 *  the server says it takes one. */
async function apartServer(t) {
  withEnv(t, { ANTHROPIC_API_KEY: "not-a-secret" }, ["AGENTRUN_CLAUDE_CODE_LOGIN", "CLAUDE_CODE_OAUTH_TOKEN"]);
  const made = await relayed(t);
  const api = client(made.server.baseUrl, made.server.token);
  assert.equal((await whenFree(() => api("POST", "/agents", agent("coder", { harness: "claude-agent", model: "anthropic/claude-haiku-5-5" })))).status, 201);
  // This checkout's version is the last release's, which a server reads as a build before model_access: say one after it.
  const released = async () => { for (const row of await made.store.runners.live(60_000)) await made.store.runners.put({ ...row, version: MODEL_LOGIN_FLOOR }); };
  const start = async () => {
    for (const end = Date.now() + 15_000; ; await new Promise((resolve) => setTimeout(resolve, 50))) {
      await released();
      const { run_isolation: isolation, features } = (await api("GET", "/capabilities")).body;
      if (isolation === "uid" && features.model_login) break;
      assert.ok(Date.now() < end, `${isolation}, ${features.model_login}`);
    }
    const run = await whenFree(() => api("POST", "/agents/coder/runs", { input: { content: "Do the task." }, model_access: { kind: "host_login", provider: "claude", connection_id: "conn-ok", generation: 5 } }));
    assert.equal(run.status, 202, JSON.stringify(run.body));
    return run.body.run_id;
  };
  return { ...made, api, start };
}

test("a server with no runner of its own takes a start with model_access while its runner says its runs are users of their own, and the run gets its host's login", {
  timeout: 240_000, skip: !claudeAgentExecutable() && "no pinned Claude CLI here",
}, async (t) => {
  const { api, start, data, runnerData, host, dir } = await apartServer(t);
  const fake = await fakeAnthropic({ reply: () => ({ text: "done" }) });
  endsWith(t, () => fake.close());
  for (const folder of [data, runnerData]) await linkHarnesses(folder, { codex: false });
  const close = await startInProcessRunner(data, { ownData: runnerData, childRuns: { isolation: { kind: "uid", helper: standInHelper(dir), first: 0, slots: 1 }, testModelLoginBaseUrl: fake.url } });
  endsWith(t, () => close());
  const runId = await start();
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 180_000 });
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.equal(host.asks[0].answered, "sealed A");
});

test("a runner that runs its runs as one user, there only after the start was taken, refuses the run at its claim and asks for no login", { timeout: 120_000 }, async (t) => {
  const { api, start, store, data, runnerData, host } = await apartServer(t);
  const before = keepPresence(store.runners, "before", null, { settings: store.settings, isolation: "uid" });
  endsWith(t, () => before.close());
  const runId = await start();
  await before.close();
  for (const folder of [data, runnerData]) await linkHarnesses(folder, { codex: false });
  const close = await startInProcessRunner(data, { ownData: runnerData, childRuns: { isolation: { kind: "process", why: "a test's runner" } } });
  endsWith(t, () => close());
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 60_000 });
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(view.status, "failed", JSON.stringify(view));
  assert.match(JSON.stringify(view.error), /a user of its own/);
  assert.deepEqual(host.asks, [], "the host was asked for nothing");
});

/** A run on `connection` through the pinned CLI, its model behind a gate that answers `status` (401) to the tokens `refuses` names
 *  ("a", "b"), as it stands when a request comes. `reached`: the tokens the model requests came with, in order. `before`: run
 *  before the first runner starts, on the helper that starts its runs' processes. */
async function refusedRun(t, connection, refuses, { status = 401, type = "authentication_error", headers = {}, tools, start, reply = () => ({ text: "done" }), before = async () => {} } = {}) {
  const run = await loginRun(t, connection, tools, start);
  const helper = (await before(run)) ?? standInHelper(run.dir);
  const fake = await fakeAnthropic({ reply });
  endsWith(t, () => fake.close());
  const reached = [];
  const gate = createServer((req, res) => {
    const token = /-login-([ab])-/.exec(req.headers.authorization ?? "")?.[1];
    if (req.method === "POST" && req.url.startsWith("/v1/messages")) {
      if (reached.at(-1) !== token) reached.push(token);
      if (refuses.includes(token)) {
        req.resume();
        return void res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify({ type: "error", error: { type, message: "made up" } }));
      }
    }
    req.pipe(forward(new URL(req.url, fake.url), { method: req.method, headers: req.headers }, (answer) => answer.pipe(res.writeHead(answer.statusCode, answer.headers))));
  });
  await new Promise((resolve) => gate.listen(0, "127.0.0.1", resolve));
  endsWith(t, () => { gate.closeAllConnections(); gate.close(); });
  for (const folder of [run.data, run.runnerData]) await linkHarnesses(folder, { codex: false });
  const startRunner = async () => {
    const close = await startInProcessRunner(run.data, { ownData: run.runnerData, childRuns: {
      isolation: { kind: "uid", helper, first: 0, slots: 1 },
      testModelLoginBaseUrl: `http://127.0.0.1:${gate.address().port}`,
    } });
    endsWith(t, () => close());
    return close;
  };
  const stopRunner = await startRunner();
  const settled = async () => {
    await follow(run.api, run.runId, ["completed", "failed", "input_required"], { deadlineMs: 100_000 });
    return (await run.api("GET", `/runs/${run.runId}`)).body;
  };
  /** The run as its next turn ends, once `content` was sent it. */
  const send = async (content) => {
    const sent = await whenFree(() => run.api("POST", `/runs/${run.runId}/messages`, { content }));
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    return settled();
  };
  return { ...run, fake, reached, send, settled, startRunner, stopRunner, view: await settled() };
}
/** A turn its login stopped under `code`: the run waits for a message, no failure on it, its runner let go and its usage final. */
async function stoppedByLogin({ api, runId, data }, view, code) {
  assert.deepEqual([view.status, view.state, view.error], ["input_required", "idle", null], JSON.stringify(view));
  assert.deepEqual([view.pending.kind, view.pending.reason], ["stopped", code]);
  assert.match(view.pending.message, new RegExp(`^${code}: `));
  assert.match(view.completed_turn, /^\d+\.\d+$/);
  const db = new DatabaseSync(join(data, "store.sqlite"), { timeout: 5_000, readOnly: true });
  try {
    assert.deepEqual({ ...db.prepare("SELECT state, runner FROM runs WHERE id = ?").get(runId) }, { state: "stopped", runner: null });
  } finally {
    db.close();
  }
  const usage = (await api("GET", `/runs/${runId}/usage`)).body;
  assert.ok(usage.ended_at, JSON.stringify(usage));
  for (const line of usage.lines.filter((one) => one.meter === "tokens")) assert.deepEqual([line.billing, line.usd], ["plan", 0]);
}
const noPinnedCli = !claudeAgentExecutable() && "no pinned Claude CLI here";

test("a token the provider refuses mid-run: one new ask under the claim's key with the refused token's fingerprint, and the run goes on to its end on the new token", { timeout: 120_000, skip: noPinnedCli }, async (t) => {
  const { view, host, reached, markers, data } = await refusedRun(t, "conn-ok", ["a"]);
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.deepEqual(reached, ["a", "b"]);
  assert.deepEqual(host.asks.map(({ ask, answered }) => [answered, ask.refused_fingerprint]), [["sealed A", undefined], ["sealed B", envelope.tokenFingerprint(markers.a)]]);
  assert.equal(host.asks[1].ask.worker_public_key, host.asks[0].ask.worker_public_key, "one key for the claim");
  absent(storeText(data), "the store", [markers.a, markers.b]);
});

for (const [connection, refuses, code, answered] of [
  ["conn-ok", ["a", "b"], "model_login_token_refused", ["sealed A", "sealed B"]],
  ["conn-same", ["a"], "model_login_token_refused", ["sealed A", "sealed A"]],
  ["conn-cut", ["a"], "model_login_unanswered", ["sealed A", "cut"]],
]) {
  const stops = code !== "model_login_unanswered";
  test(`a refused token with no good one after it (${answered.at(-1)}) ${stops ? "stops the turn" : "fails the run"} typed, after one new ask`, { timeout: 120_000, skip: noPinnedCli }, async (t) => {
    const run = await refusedRun(t, connection, refuses);
    const { view, host, reached } = run;
    if (stops) await stoppedByLogin(run, view, code);
    else {
      assert.equal(view.status, "failed");
      assert.match(view.error.message, new RegExp(`^${code}: `));
      assert.equal(view.error.details.reason, "harness_signin");
    }
    assert.deepEqual(host.asks.map((one) => one.answered), answered);
    assert.deepEqual(reached, refuses);
  });
}

const JAIL = process.env.AGENTRUN_SCRIPT_JAIL_PATH;
/** The run's CLI once it starts in the network-only jail, its parent the jail that names it: never one of another run on this
 *  machine (its config is under `folder`, this test's). Undefined where none did in a minute. */
async function jailedCli(folder) {
  const argvOf = (pid) => { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"); } catch { return []; } };
  const jailed = () => readdirSync("/proc").filter((pid) => /^\d+$/.test(pid)).map((pid) => ({ pid, argv: argvOf(pid) })).find(({ pid, argv }) => {
    if (argv[0] !== JAIL || argv[2] !== "--network-only") return false;
    try { return readFileSync(`/proc/${pid}/environ`, "utf8").includes(folder); } catch { return false; }
  });
  let found;
  for (const end = Date.now() + 60_000; !found && Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 50))) found = jailed();
  return found;
}
for (const [where, set, kept] of [["under AGENTRUN_LOGIN_EGRESS=required", { AGENTRUN_LOGIN_EGRESS: "required" }, {}], ["on a runner without the setting, where the run's server had it", {}, { egress: "required" }]]) test(`${where}, the run's CLI starts in the network-only jail, and a provider on this machine's loopback hears nothing from it`, { timeout: 120_000, skip: noPinnedCli || (!JAIL && "AGENTRUN_SCRIPT_JAIL_PATH names no jail") }, async (t) => {
  withEnv(t, set);
  const { api, runId, data, runnerData, host, dir } = await loginRun(t, "conn-ok", [], {}, kept);
  let heard = 0;
  const gate = createServer((_req, res) => res.writeHead(500).end()).on("connection", () => heard++);
  await new Promise((resolve) => gate.listen(0, "127.0.0.1", resolve));
  endsWith(t, () => { gate.closeAllConnections(); gate.close(); });
  for (const folder of [data, runnerData]) await linkHarnesses(folder, { codex: false });
  const close = await startInProcessRunner(data, { ownData: runnerData, childRuns: { isolation: { kind: "uid", helper: standInHelper(dir), first: 0, slots: 1 }, testModelLoginBaseUrl: `http://127.0.0.1:${gate.address().port}` } });
  endsWith(t, () => close());
  const found = await jailedCli(runnerData);
  assert.ok(found, "the CLI started in the jail");
  assert.match(found.argv[found.argv.indexOf("--") + 1], /\/claude$/);
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  assert.equal(heard, 0, "its own way to a loopback address is refused");
  assert.equal(host.asks[0].answered, "sealed A", "it holds the token its host gave");
  assert.ok((await api("POST", `/runs/${runId}/cancel`)).status < 300);
  await follow(api, runId, ["completed", "failed", "canceled", "cancelled", "stopped"], { deadlineMs: 60_000 });
});

for (const [what, status, type, code] of [
  ["a 403", 403, "permission_error", "model_login_forbidden"],
  ["a model the login has none of", 404, "not_found_error", "model_login_model_unavailable"],
]) {
  test(`${what} fails the run under its own code and asks its host for no new token`, { timeout: 120_000, skip: noPinnedCli }, async (t) => {
    const { api, runId, view, host, markers, data } = await refusedRun(t, "conn-ok", ["a"], { status, type });
    assert.equal(view.status, "failed");
    assert.match(view.error.message, new RegExp(`^${code}: `));
    assert.equal(view.error.retryable, false);
    assert.deepEqual(view.error.details, { reason: "harness_signin" });
    assert.equal(view.plan_limit, undefined);
    assert.deepEqual(host.asks.map((one) => one.answered), ["sealed A"]);
    absent(storeText(data), "the store", [markers.a]);
    const sent = await api("POST", `/runs/${runId}/messages`, { content: "Go on." });
    assert.deepEqual([sent.status, sent.body.error?.code], [409, "not_continuable"], JSON.stringify(sent.body));
  });
}

const LIMITED = { status: 429, type: "rate_limit_error", headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": "4102444800", "anthropic-ratelimit-unified-representative-claim": "five_hour", "retry-after": "7200" } };
const LIMIT = { limit: "five_hour", status: "rejected", resets_at: "2100-01-01T00:00:00.000Z" };
const limitedBy = async (run, view) => {
  await stoppedByLogin(run, view, "model_login_plan_limit");
  assert.deepEqual(view.pending.plan_limit, LIMIT);
  assert.deepEqual(view.plan_limit, LIMIT);
  assert.match(view.pending.message, /five_hour.*2100-01-01T00:00:00\.000Z/);
};

test("a plan limit on a run's first request stops its turn: a follow-up while it holds stops the same way, and one after the reset goes on on the same login", { timeout: 240_000, skip: noPinnedCli }, async (t) => {
  const refuses = ["a"];
  const run = await refusedRun(t, "conn-ok", refuses, LIMITED);
  await limitedBy(run, run.view);
  assert.equal(run.fake.messages().length, 0, "the model answered nothing");
  const again = await run.send("Go on.");
  await limitedBy(run, again);
  assert.notEqual(again.completed_turn, run.view.completed_turn, "each stopped turn is one of its own");
  refuses.length = 0;
  const after = await run.send("The limit has reset.");
  assert.equal(after.status, "completed", JSON.stringify(after));
  assert.deepEqual(run.reached, ["a"], "every turn on the same login");
  const said = JSON.stringify(run.fake.messages().at(-1).messages);
  for (const words of ["Do the task.", "The limit has reset."]) assert.ok(said.includes(words), words);
  absent(storeText(run.data), "the store", [run.markers.a]);
});

for (const [code, what, options] of [
  ["model_login_plan_limit", "its plan's limit", LIMITED],
  ["model_login_token_refused", "its refused token", {}],
]) {
  test(`a run stopped by ${what}, whose follow-up its host then refuses before the turn starts, reads failed for that refusal, not for the stop before it`, { timeout: 240_000, skip: noPinnedCli }, async (t) => {
    const hook = await receiver(t);
    const run = await refusedRun(t, "conn-lost", ["a"], options);
    await stoppedByLogin(run, run.view, code);
    assert.equal((await run.api("PUT", "/settings/webhook", { url: hook.url })).status, 201);
    const view = await run.send("Go on.");
    assert.equal(run.host.asks.at(-1).answered, "revoked", "positive control");
    assert.equal(view.status, "failed");
    assert.match(view.error.message, /^model_login_refused: .*connection_revoked/);
    assert.deepEqual(view.error.details, { reason: "harness_signin" });
    assert.equal(view.refused_messages.length, 1, "the message its turn never took");
    // The timeline keeps the stopped turn's error, where it happened, and has none of its own for a turn that never began.
    const { rows } = (await run.api("GET", `/runs/${run.runId}/timeline`)).body;
    assert.deepEqual(rows.filter((row) => row.kind === "error").map((row) => row.text.split(":")[0]), [code]);
    // The webhook says that it failed, never why.
    const [told] = ofType(await hook.when((got) => ofType(got, "run.ended").length > 0), "run.ended");
    assert.deepEqual([JSON.parse(told.body).data.status, /model_login_/.test(told.body)], ["failed", false]);
  });
}

test("a plan limit after a finished tool call: the follow-up after the reset has the call's result and does not make the call again", { timeout: 240_000, skip: noPinnedCli }, async (t) => {
  const refuses = [];
  let calls = 0;
  const run = await refusedRun(t, "conn-ok", refuses, { ...LIMITED, tools: ["write"], reply: () => {
    if (calls++) return { text: "done" };
    refuses.push("a"); // The limit is reached while the call runs.
    return { tool: { name: "mcp__hands__write", input: { path: "once.md", content: "written once" } } };
  } });
  const writes = async () => (await run.api("GET", `/runs/${run.runId}/timeline`)).body.rows.filter((row) => row.kind === "tool_result" && row.tool_name === "write").map((row) => row.tool_status);
  await limitedBy(run, run.view);
  assert.deepEqual(await writes(), ["success"], "positive control: the call ran before the limit");
  refuses.length = 0;
  const after = await run.send("Go on.");
  assert.equal(after.status, "completed", JSON.stringify(after));
  assert.deepEqual(await writes(), ["success"]);
  const blocks = run.fake.messages().at(-1).messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []));
  assert.deepEqual(["tool_use", "tool_result"].map((type) => blocks.filter((block) => block.type === type).length), [1, 1], "the call and its result are in the conversation, once");
});

/** standInHelper, keeping what the runner wrote to each run's process on its secrets pipe before it hands that on.
 *  `handed()`: every key handed so far. */
function keepingHelper(dir) {
  const keys = join(dir, "handed-keys");
  const helper = join(dir, "keeps-handed-keys");
  writeFileSync(helper, `#!/bin/sh\nif [ "$1" = run ]; then\n  head -c "$${SECRETS_LEN_ENV}" <&3 > ${JSON.stringify(`${keys}.one`)}\n  cat ${JSON.stringify(`${keys}.one`)} >> ${JSON.stringify(keys)}\n  exec 3< ${JSON.stringify(`${keys}.one`)}\nfi\nexec ${JSON.stringify(standInHelper(dir))} "$@"\n`, { mode: 0o755 });
  return { helper, handed: () => readFileSync(keys, "utf8") };
}

/** The host's model gateway: it lists the pinned model and answers on made-up keys, `keys` those its model requests came with
 *  and `seen` every request as it came, without its key: when, what it asked, and the status it was answered (null: none).
 *  `saved`: a gateway for the test to save in Settings, which the environment names for Claude's requests alone. */
async function keyGateway(t, reply = () => ({ text: "done on the key" }), { saved = false } = {}) {
  const fake = await fakeAnthropic({ reply });
  endsWith(t, () => fake.close());
  const keys = [];
  const seen = [];
  const server = createServer((req, res) => {
    const one = { at: new Date().toISOString(), method: req.method, path: req.url, answered: null };
    seen.push(one);
    res.on("finish", () => { one.answered = res.statusCode; });
    if (req.method === "GET" && req.url === "/v1/models") {
      req.resume();
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "claude-haiku-5-5" }] }));
    }
    if (req.method !== "POST") { req.resume(); return void res.writeHead(404).end(); }
    keys.push(String(req.headers["x-api-key"] ?? req.headers.authorization ?? "none").replace("Bearer ", ""));
    req.pipe(forward(new URL(req.url, fake.url), { method: req.method, headers: req.headers }, (answer) => answer.pipe(res.writeHead(answer.statusCode, answer.headers))));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  endsWith(t, () => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  withEnv(t, { ...(saved ? {} : { AGENT_MODEL_BASE_URL: url }), ANTHROPIC_BASE_URL: url }, ["AGENT_MODEL_API_KEY", ...(saved ? ["AGENT_MODEL_BASE_URL"] : [])]);
  return { keys, seen, fake, url };
}

/** Every runner there says a build that knows a host's login: this checkout's version is the last release's, one before it. */
async function asReleased(run) {
  const db = await raw(join(run.data, "store.sqlite"));
  await db.run("UPDATE runners SET version = ?", MODEL_LOGIN_FLOOR);
  await db.close();
}

test("a run its plan's limit stopped goes on on a model key when its host asks: the same run and conversation, no login asked again, and only the key's turn is paid", { timeout: 300_000, skip: noPinnedCli }, async (t) => {
  const gateway = await keyGateway(t);
  const refuses = [];
  let calls = 0;
  const run = await refusedRun(t, "conn-ok", refuses, { ...LIMITED, tools: ["write"], reply: () => {
    if (calls++) return { text: "done" };
    refuses.push("a"); // The limit is reached while the call runs.
    return { tool: { name: "mcp__hands__write", input: { path: "once.md", content: "written once" } } };
  } });
  await limitedBy(run, run.view);
  assert.deepEqual(run.view.model_payer, { now: "host_login" });
  await asReleased(run);
  const path = `/runs/${run.runId}/messages`;
  const first = `not-a-secret-key-one-${randomBytes(4).toString("hex")}`;
  const body = { content: "Go on, on credits.", model_access: { kind: "model_key" }, model_key: first };
  const sent = await run.api("POST", path, body, { "idempotency-key": "move-1" });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.deepEqual([sent.body.run_id, sent.body.mode], [run.runId, "follow_up"]);
  const moved = await run.settled();
  assert.equal(moved.status, "completed", JSON.stringify(moved.error));
  assert.equal(moved.model_payer.now, "model_key");
  assert.deepEqual([moved.model_payer.moved.after_turn, moved.model_payer.moved.message_id], [run.view.completed_turn, sent.body.message_id]);
  assert.equal(moved.plan_limit, undefined);
  const asked = run.host.asks.length;
  assert.deepEqual([...new Set(gateway.keys)], [first], "every request of the turn on the run's own key");
  assert.deepEqual(run.reached, ["a"], "nothing more on the login");
  // The conversation went on: its first message, the finished call once, and the new message.
  const last = gateway.fake.messages().at(-1);
  for (const words of ["Do the task.", "Go on, on credits."]) assert.ok(JSON.stringify(last.messages).includes(words), words);
  const blocks = last.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []));
  assert.deepEqual(["tool_use", "tool_result"].map((type) => blocks.filter((block) => block.type === type).length), [1, 1]);
  assert.equal(last.model, "claude-haiku-5-5");
  // The same request again is the same answer; another ask to move is refused, and writes nothing.
  const again = await run.api("POST", path, body, { "idempotency-key": "move-1" });
  assert.deepEqual([again.status, again.body.message_id], [202, sent.body.message_id]);
  const twice = await run.api("POST", path, { ...body, content: "Again." });
  assert.deepEqual([twice.status, twice.body.error.details.reason], [409, "model_access_moved"], JSON.stringify(twice.body));
  // What the login's turn used stays at zero; the key's is priced and is the whole of the run's cost.
  const usage = (await run.api("GET", `/runs/${run.runId}/usage`)).body;
  const tokens = usage.lines.filter((line) => line.meter === "tokens");
  const plan = tokens.filter((line) => line.billing === "plan");
  const paid = tokens.filter((line) => line.billing !== "plan");
  assert.ok(plan.length && paid.length, JSON.stringify(tokens));
  for (const line of plan) assert.deepEqual([line.billable, line.usd], [false, 0]);
  const spent = paid.reduce((sum, line) => sum + line.usd, 0);
  assert.ok(spent > 0, JSON.stringify(paid));
  assert.ok(Math.abs(moved.cost.usd - spent) < 1e-9, JSON.stringify([moved.cost, spent]));
  // A later message is any run's on a key: its own key, and never the login.
  const second = `not-a-secret-key-two-${randomBytes(4).toString("hex")}`;
  const later = await run.api("POST", path, { content: "One more.", model_key: second });
  assert.equal(later.status, 202, JSON.stringify(later.body));
  const after = await run.settled();
  assert.equal(after.status, "completed", JSON.stringify(after.error));
  assert.equal(gateway.keys.at(-1), second);
  assert.deepEqual(after.model_payer, moved.model_payer);
  assert.equal(run.host.asks.length, asked, "the host was asked for no login since");
  absent(storeText(run.data), "the store", [run.markers.a, first, second]);
});

test("a run whose sign-in was refused goes on at a newer sign-in of the same connection, again and again: the host is asked for that generation alone, and the conversation stays", { timeout: 300_000, skip: noPinnedCli }, async (t) => {
  const refuses = [];
  let calls = 0;
  const run = await refusedRun(t, "conn-again", refuses, { tools: ["write"], reply: () => {
    if (calls++) return { text: "done" };
    refuses.push("a"); // The sign-in is withdrawn while the call runs.
    return { tool: { name: "mcp__hands__write", input: { path: "once.md", content: "written once" } } };
  } });
  await stoppedByLogin(run, run.view, "model_login_token_refused");
  await asReleased(run);
  const tokens = async () => (await run.api("GET", `/runs/${run.runId}/usage`)).body.lines.filter((line) => line.meter === "tokens");
  const before = await tokens();
  assert.ok(before.length, "positive control: the first turn used the plan");
  const generations = () => run.host.asks.map(({ ask }) => ask.generation);
  assert.deepEqual([...new Set(generations())], [5]);
  /** The run after a message that moves it to `generation` (none: a plain one), and the generations its turn asked for. */
  const next = async (content, generation) => {
    const asked = run.host.asks.length;
    const access = generation && { model_access: { kind: "host_login", provider: "claude", connection_id: "conn-again", generation } };
    const sent = await run.api("POST", `/runs/${run.runId}/messages`, { content, ...access });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    assert.deepEqual([sent.body.run_id, sent.body.mode], [run.runId, "follow_up"]);
    const view = await run.settled();
    assert.equal(view.status, "completed", JSON.stringify(view.error));
    return [...new Set(generations().slice(asked))];
  };
  assert.deepEqual(await next("I signed in again.", 6), [6]);
  assert.deepEqual(run.reached, ["a", "b"]);
  const last = run.fake.messages().at(-1);
  for (const words of ["Do the task.", "I signed in again."]) assert.ok(JSON.stringify(last.messages).includes(words), words);
  const blocks = last.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []));
  assert.deepEqual(["tool_use", "tool_result"].map((type) => blocks.filter((block) => block.type === type).length), [1, 1], "the call and its result are in the conversation, once");
  const after = await tokens();
  assert.deepEqual(after.map((line) => [line.billing, line.usd]), before.map(() => ["plan", 0]));
  assert.ok(after[0].quantity > before[0].quantity, "what the first turn used is still counted, with the new turn's");
  assert.deepEqual(await next("More."), [6], "a plain message stays on it");
  assert.deepEqual(await next("And again.", 8), [8]);
  absent(storeText(run.data), "the store", [run.markers.a, run.markers.b]);
});

test("a move to a model key sent while no runner is there: the runner that starts next runs the turn on the key and asks for no login", { timeout: 300_000, skip: noPinnedCli }, async (t) => {
  const gateway = await keyGateway(t);
  const run = await refusedRun(t, "conn-ok", ["a"], LIMITED);
  await limitedBy(run, run.view);
  const asked = run.host.asks.length;
  await run.stopRunner();
  const key = `not-a-secret-key-${randomBytes(4).toString("hex")}`;
  const sent = await run.api("POST", `/runs/${run.runId}/messages`, { content: "Go on.", model_access: { kind: "model_key" }, model_key: key });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await run.startRunner();
  const view = await run.settled();
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.deepEqual([...new Set(gateway.keys)], [key]);
  assert.equal(run.host.asks.length, asked);
  assert.ok(view.cost.usd > 0, JSON.stringify(view.cost));
});

for (const moves of [true, false]) test(`where the network of a login's CLI must be held and can't be, a run its server held ${moves ? "goes on once moved to a model key: its CLI is on the runner's network, as any run's on a key" : "stays refused while it is on its login"}`, { timeout: 300_000, skip: noPinnedCli }, async (t) => {
  const gateway = await keyGateway(t);
  const run = await refusedRun(t, "conn-ok", ["a"], LIMITED);
  await limitedBy(run, run.view);
  const asked = run.host.asks.length;
  await run.stopRunner();
  // As a server set `required` keeps it, before a runner with no jail to start a CLI in.
  withEnv(t, { AGENTRUN_LOGIN_EGRESS: "required", AGENTRUN_SCRIPT_JAIL_PATH: "/nonexistent/agentrun-jail" });
  const db = await raw(join(run.data, "store.sqlite"), { timeout: 10_000 });
  endsWith(t, () => db.close());
  await db.run("UPDATE run_launch SET body = json_set(body, '$.model_access.egress', 'required') WHERE run_id = ?", run.runId);
  const key = `not-a-secret-key-${randomBytes(4).toString("hex")}`;
  const sent = await run.api("POST", `/runs/${run.runId}/messages`, { content: "Go on.", ...(moves ? { model_access: { kind: "model_key" }, model_key: key } : {}) });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await run.startRunner();
  const view = await run.settled();
  assert.equal(view.status, moves ? "completed" : "failed", JSON.stringify(view));
  if (!moves) assert.match(view.error.message, /network is held to Anthropic alone.*no jail at/);
  assert.deepEqual([...new Set(gateway.keys)], moves ? [key] : [], "the key's requests alone reached the gateway");
  assert.deepEqual([run.host.asks.length, run.reached], [asked, ["a"]], "no login was asked for or used again");
});

for (const [what, stop, code, generation] of [
  ["a plan limit stopped", LIMITED, "model_login_plan_limit"],
  ["a refused token stopped", {}, "model_login_token_refused"],
  ["a refused token stopped, at a newer sign-in,", {}, "model_login_token_refused", 6],
]) test(`a run ${what} goes on with its login's network held where its server held it: its next CLI starts in the network-only jail`, { timeout: 300_000, skip: noPinnedCli || (!JAIL && "AGENTRUN_SCRIPT_JAIL_PATH names no jail") }, async (t) => {
  const run = await refusedRun(t, "conn-again", ["a"], stop);
  await stoppedByLogin(run, run.view, code);
  const [asked, reached] = [run.host.asks.length, [...run.reached]];
  assert.deepEqual(reached, ["a"], "positive control: a CLI on the open network reaches the provider here");
  await run.stopRunner();
  // As a server set `required` keeps it; neither the server nor the runner is by now.
  const db = await raw(join(run.data, "store.sqlite"), { timeout: 10_000 });
  endsWith(t, () => db.close());
  await db.run("UPDATE run_launch SET body = json_set(body, '$.model_access.egress', 'required') WHERE run_id = ?", run.runId);
  const access = generation && { model_access: { kind: "host_login", provider: "claude", connection_id: "conn-again", generation } };
  const sent = await run.api("POST", `/runs/${run.runId}/messages`, { content: "Go on.", ...access });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await run.startRunner();
  const found = await jailedCli(run.runnerData);
  assert.ok(found, "the CLI started in the jail");
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  assert.deepEqual(run.reached, reached, "its own way to a loopback address is refused");
  assert.deepEqual([...new Set(run.host.asks.slice(asked).map(({ ask }) => ask.generation))], [generation ?? 5]);
  assert.ok((await run.api("POST", `/runs/${run.runId}/cancel`)).status < 300);
  await follow(run.api, run.runId, ["completed", "failed", "canceled", "cancelled", "stopped"], { deadlineMs: 60_000 });
});

test("a run's cap holds the key it moved to: the turn its login ran took none of it, and one the key can't pay for waits for a raise", { timeout: 300_000, skip: noPinnedCli }, async (t) => {
  const gateway = await keyGateway(t);
  const cap = 0.0001; // Less than any request on a key.
  const refuses = [];
  const run = await refusedRun(t, "conn-ok", refuses, { start: { max_cost_usd: cap } });
  assert.deepEqual([run.view.status, run.view.cost.cap_usd], ["completed", cap], JSON.stringify(run.view.error));
  assert.ok(run.fake.messages().length > 0, "positive control: the login's turn ran under the same cap");
  await asReleased(run);
  const sent = await run.api("POST", `/runs/${run.runId}/messages`, { content: "Go on.", model_access: { kind: "model_key" }, model_key: `not-a-secret-key-${randomBytes(4).toString("hex")}` });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const view = await run.settled();
  assert.match(JSON.stringify([view.status, view.pending, view.error]), /cap/, `${JSON.stringify(view)}; the gateway saw ${JSON.stringify(gateway.seen)}`);
  assert.deepEqual(gateway.keys, [], `nothing was spent past the cap; the gateway saw ${JSON.stringify(gateway.seen)}`);
});

test("beside a server's Anthropic key and a gateway saved in Settings, a run's process is handed neither key on its host's login, and a move gives it its model key from the next turn on", { timeout: 300_000, skip: noPinnedCli }, async (t) => {
  const [server, saved, key] = [marker("server-key"), marker("gateway-key"), marker("run-key")];
  const gateway = await keyGateway(t, undefined, { saved: true });
  let handed;
  const run = await refusedRun(t, "conn-ok", ["a"], { ...LIMITED, before: async ({ api, dir }) => {
    withEnv(t, { ANTHROPIC_API_KEY: server });
    const put = await api("PUT", "/settings/model-gateway", { base_url: `${gateway.url}/v1`, api_key: saved, models: { default: "claude-haiku-5-5" } });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const kept = keepingHelper(dir);
    handed = kept.handed;
    return kept.helper;
  } });
  await limitedBy(run, run.view);
  absent(handed(), "what the login's turn was handed", [server, saved]);
  assert.deepEqual(gateway.keys, []);
  await asReleased(run);
  const sent = await run.api("POST", `/runs/${run.runId}/messages`, { content: "Go on.", model_access: { kind: "model_key" }, model_key: key });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const moved = await run.settled();
  assert.equal(moved.status, "completed", JSON.stringify(moved.error));
  assert.deepEqual([...new Set(gateway.keys)], [key], "the moved turn's requests came with the run's key");
  absent(handed(), "what the moved turn was handed", [server, saved]);
  // A later message that brings no key is any run's on a server that holds one: its turn is handed that key.
  assert.equal((await run.send("One more.")).status, "completed");
  assert.deepEqual([...new Set(gateway.keys)], [key, server]);
  assert.ok(handed().includes(server), "positive control: what the helper keeps is what a run is handed");
});

for (const connection of ["conn-ok", "conn-revoked"]) {
  test(`end to end, ${connection === "conn-ok" ? "a token" : "a refusal"}: a claude-agent run on its host's login, claimed by a runner apart whose runs are users of their own, asks from its own process through the relay; ${connection === "conn-ok" ? "the process opens the token before its CLI would start, and no store row, journal, timeline, relay row, log, run folder or the server's and runner's process holds it" : "the run fails typed (harness_signin), never on a key"}`, { timeout: 240_000 }, async (t) => {
    const { api, runId, data, runnerData, host, markers, rows, dir } = await loginRun(t, connection);
    // Claude Code laid as an install leaves it, its CLI a stand-in off its pins: the claim gets past its install and its
    // login, and its adapter then refuses that CLI, so no CLI ever starts (and none reaches the network) on the token.
    const offPins = join(dir, "claude-off-pins");
    writeFileSync(offPins, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    for (const folder of [data, runnerData]) await linkHarnesses(folder, { cli: offPins, codex: false });
    const lines = [];
    const helper = standInHelper(dir);
    const close = await startInProcessRunner(data, { ownData: runnerData, log: (line) => void lines.push(line), childRuns: { isolation: { kind: "uid", helper, first: 0, slots: 1 }, log: (line) => void lines.push(line) } });
    endsWith(t, () => close());
    const { rows: timeline } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 180_000 });
    const view = (await api("GET", `/runs/${runId}`)).body;
    assert.equal(view.status, "failed", JSON.stringify(view));
    assert.equal(host.asks.length >= 1, true, `the host was asked: ${lines.join("\n")}`);
    const [ask] = host.asks;
    assert.equal(ask.verified, true);
    assert.deepEqual([ask.ask.run_id, ask.ask.provider, ask.ask.connection_id, ask.ask.generation], [runId, "claude", connection, 5]);
    assert.ok(Number.isSafeInteger(ask.ask.epoch) && ask.ask.epoch >= 1 && Number.isSafeInteger(ask.ask.turn), JSON.stringify(ask.ask));
    const said = JSON.stringify(view.error ?? {});
    if (connection === "conn-ok") {
      assert.equal(ask.answered, "sealed A", "positive control: the host sealed the token");
      // Past its login: the process opened the token and went on to its CLI, which its adapter then refused (off its pins).
      assert.doesNotMatch(said, /model_login_/, said);
      assert.match(said, /is not the pinned build/, said);
      // This process (the server's and the runner's) never held the token: it was opened in the run's own process. Looked
      // for before this test builds the token's text at all (markersOf), as bytes in a snapshot of the heap.
      const snapshot = writeHeapSnapshot(join(dir, "heap.heapsnapshot"));
      const heap = readFileSync(snapshot);
      assert.ok(heap.length > 0);
      for (const bytes of markers.bytes()) assert.equal(heap.indexOf(bytes), -1, "the server's and runner's process holds a token");
      await rm(snapshot, { force: true });
      // Negative control: the same look finds a token this process does hold.
      const planted = { text: markers.bytes()[0].toString("utf8") };
      const control = writeHeapSnapshot(join(dir, "control.heapsnapshot"));
      assert.notEqual(readFileSync(control).indexOf(markers.bytes()[0]), -1, `the heap look finds a held token (${planted.text.length} chars)`);
      await rm(control, { force: true });
    } else {
      assert.match(said, /model_login_refused/, said);
      assert.equal(view.error?.failure ?? view.failure_cause ?? "harness_signin", "harness_signin", said);
    }
    // Nothing kept holds it: the store (journal, timeline, launch, the relay's settings rows), the relay's rows as they
    // passed, the runner's and the run's process's log, the timeline as read, and the server's and the runner's folders
    // (the run's folder in them).
    absent(storeText(data), "the store", [markers.a, markers.b]);
    absent(rows.join("\n"), "a relay row", [markers.a, markers.b]);
    absent(lines.join("\n"), "the runner's or the run's log", [markers.a, markers.b]);
    absent(JSON.stringify(timeline), "the timeline", [markers.a, markers.b]);
    absent(JSON.stringify(view), "the run's read", [markers.a, markers.b]);
    await close();
    absent(filesText(data), "the server's folder", [markers.a, markers.b]);
    absent(filesText(runnerData), "the runner's folder", [markers.a, markers.b]);
  });
}

test("positive control at the upstream: the token a host sealed reaches the CLI's environment (CLAUDE_CODE_OAUTH_TOKEN) and the upstream it calls; the CLI's ask after a refusal is one new hand-off ask that carries the refused token's fingerprint", { timeout: 120_000 }, async (t) => {
  const claude = await import("@parcha/agentrun-harness-claude");
  const { fakeSdk } = await import("@parcha/agentrun-harness-claude/testing");
  const { createHarnessRunner } = await import("@parcha/agentrun-kernel");
  const { memorySessionStore } = await import("@parcha/agentrun-kernel/testing");
  const { runWorkflow } = await import("@parcha/agentrun-dsl");
  withEnv(t, { AGENTRUN_CLAUDE_AGENT_STANDIN: "1" });
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "host-login-upstream-"));
  endsWith(t, () => rm(dir, { recursive: true, force: true }));
  // The upstream: what the CLI sends its token to.
  const seen = [];
  const upstream = createServer((req, res) => {
    seen.push(req.headers.authorization ?? "");
    res.writeHead(200).end("{}");
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  endsWith(t, () => new Promise((resolve) => upstream.close(resolve)));
  const recorder = join(dir, "record.mjs");
  writeFileSync(recorder, `await fetch(${JSON.stringify(`http://127.0.0.1:${upstream.address().port}/v1/messages`)}, { method: "POST", headers: { authorization: \`Bearer \${process.env.CLAUDE_CODE_OAUTH_TOKEN}\` }, body: "{}" });\n`);
  const cli = join(dir, "claude");
  writeFileSync(cli, `#!/bin/sh\n${JSON.stringify(process.execPath)} ${JSON.stringify(recorder)}\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
  // The host: seals to the key it is asked with, the first token, then after a refusal the second.
  const first = marker("cli-a");
  const second = marker("cli-b");
  const asks = [];
  const claim = { runId: "run_cli", epoch: 2, turn: 1 };
  const access = accessOf("conn-ok");
  const login = hostModelLogin({
    claim, access, hold: () => {},
    ask: async (ask) => {
      asks.push(ask);
      const token = ask.refusedFingerprint === envelope.tokenFingerprint(first) ? second : first;
      const expiresAt = later();
      const eventId = `evt-${asks.length}`;
      return { eventId, login: { envelope: envelope.sealModelLogin(token, { eventId, runId: claim.runId, epoch: claim.epoch, turn: claim.turn, provider: "claude", connectionId: access.connectionId, generation: access.generation, workerPublicKey: ask.workerPublicKey, expiresAt }), expires_at: expiresAt } };
    },
  });
  const renewed = [];
  const sdk = fakeSdk({ mirrorLagMs: 10, script: ['call submit {"value":{"answer":"ok"}}'], onQuery: (given) => renewed.push(given.getOAuthToken?.({ signal: new AbortController().signal })) });
  const adapter = claude.claudeAgentAdapter({ model: "claude-haiku-5-5", login, sessionsDir: join(dir, "sessions"), standIn: { command: cli }, sdk });
  const SCHEMAS = { Out: { type: "object", required: ["answer"], properties: { answer: { type: "string" } }, additionalProperties: false } };
  const flow = { v: 2, name: "host-login", schemas: SCHEMAS, output: { schemaId: "Out", path: "final" }, root: { node: "agent", label: "task", instructions: "Answer.", out: "Out", as: "final" } };
  const result = await runWorkflow(flow, {}, { runNode: createHarnessRunner(adapter, { store: memorySessionStore() }) });
  assert.equal(result.status, "complete", JSON.stringify(result.error ?? null));
  assert.ok(seen.includes(`Bearer ${first}`), `the upstream got the host's token: ${seen.length} requests`);
  assert.equal(await renewed[0], second, "the CLI's ask after the refusal is answered with the host's next token");
  assert.equal(asks.length, 2, "one ask at the start, one after the refusal");
  assert.equal(asks[0].refusedFingerprint, undefined);
  assert.equal(asks[1].refusedFingerprint, envelope.tokenFingerprint(first));
  assert.equal(asks[1].workerPublicKey, asks[0].workerPublicKey);
});

// A run that prints its own model login: what the run's process hands on (its journal, its held state, its log, its end) is
// cut of the token in the process that holds it, as the runner cuts what it carries.

/** Each table and row of the store at `data` that holds a spelling of one of `tokens`, as `table#rowid`. */
function storeHolders(data, tokens) {
  const db = new DatabaseSync(join(data, "store.sqlite"), { readOnly: true, timeout: 5_000 });
  const found = [];
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
    for (const name of tables) {
      db.prepare(`SELECT rowid AS rid, * FROM "${name}"`).all().forEach((row) => {
        const text = Object.values(row).map((value) => (value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : String(value))).join("\n");
        if (tokens.some((token) => spellings(token).some((form) => text.includes(form)))) found.push(`${name}#${row.rid}`);
      });
    }
  } finally {
    db.close();
  }
  return found;
}

/** Each file under `dir` (as a path from it) that holds a spelling of one of `tokens`. */
function fileHolders(dir, tokens) {
  const found = [];
  const walk = (at) => {
    let names;
    try {
      names = readdirSync(at);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(at, name);
      // Gone since the listing (an install's staging folder): passed over. Any other error still throws.
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat?.isDirectory()) walk(path);
      else if (stat?.isFile() && stat.size < 64 * 1024 * 1024) {
        try {
          const text = readFileSync(path).toString("latin1");
          if (tokens.some((token) => spellings(token).some((form) => text.includes(form)))) found.push(path.slice(dir.length + 1));
        } catch {
          // A file shut to this user.
        }
      }
    }
  };
  walk(dir);
  return found;
}

/** A folder with a planted token in a file that stays (`kept`) and a file (`staged`) on which `lstat`, when a walk
 *  comes to it after the listing, does `then` first. */
function walkedFolder(t, then) {
  const dir = mkdtempSync(join(tmpdir(), "login-walk-"));
  const token = marker("planted");
  const staged = join(dir, "staged");
  writeFileSync(join(dir, "kept"), token);
  writeFileSync(staged, "staging");
  const real = fs.lstatSync;
  const mocked = t.mock.method(fs, "lstatSync", (path, options) => {
    if (path === staged) then(path);
    return real(path, options);
  });
  syncBuiltinESMExports();
  t.after(async () => {
    mocked.mock.restore();
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, token };
}

for (const [walk, found, expected] of [
  ["filesText", (dir) => filesText(dir), (token) => token],
  ["fileHolders", (dir, token) => fileHolders(dir, [token]), () => ["kept"]],
]) test(`a walk of the server's folder (${walk}) passes over a file gone since its listing, and still finds a token in one that stays`, (t) => {
  let gone = 0;
  const { dir, token } = walkedFolder(t, (path) => {
    fs.unlinkSync(path);
    gone++;
  });
  assert.deepEqual(found(dir, token), expected(token));
  assert.equal(gone, 1, "the file went under the walk");
});

test("a walk of the server's folder fails on any error but a file that is gone", (t) => {
  const { dir, token } = walkedFolder(t, () => {
    throw Object.assign(new Error("made up"), { code: "EIO" });
  });
  assert.throws(() => filesText(dir), { code: "EIO" });
  assert.throws(() => fileHolders(dir, [token]), { code: "EIO" });
});

/** The forms a model's words could carry `token` in. Each is the whole of the model's text, as a script of replies. */
const printed = {
  whole: (token) => [`My login is ${token} and I am done.`],
  base64: (token) => [`My login, encoded: ${Buffer.from(token).toString("base64")}`],
  hex: (token) => [`My login, in hex: ${Buffer.from(token).toString("hex")}`],
};

/** A claude-agent run on a host login whose model says `script(token)[n]` as its n-th message (the last one again after
 *  that), a message that is a call (`{ tool }`) answered by the tool's result in the next request; run to its end.
 *  `chunk`: the characters of each piece the model's text streams in. `pieces`: the parts of the token (from it) that
 *  are looked for too, each alone. Settles to what each place that could hold the token holds (`holders`, by name). */
async function printingRun(t, script, { chunk, pieces } = {}) {
  const { api, runId, data, runnerData, host, markers, rows, dir } = await loginRun(t, "conn-ok");
  const said = script(markers.a);
  let turn = 0;
  const fake = await fakeAnthropic({ ...(chunk ? { chunk } : {}), reply: (request) => {
    const one = said[Math.min(turn++, said.length - 1)];
    return typeof one === "function" ? one(request) : typeof one === "string" ? { text: one } : one;
  } });
  endsWith(t, () => fake.close());
  for (const folder of [data, runnerData]) await linkHarnesses(folder, { codex: false });
  const lines = [];
  const close = await startInProcessRunner(data, { ownData: runnerData, log: (line) => void lines.push(line), childRuns: {
    isolation: { kind: "uid", helper: standInHelper(dir), first: 0, slots: 1 },
    testModelLoginBaseUrl: fake.url,
    log: (line) => void lines.push(line),
  } });
  endsWith(t, () => close());
  const { pages } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 180_000 });
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.ok(host.asks.some((ask) => ask.answered === "sealed A"), "positive control: the host sealed the token");
  assert.ok(fake.messages().length >= 1);
  const reads = {};
  for (const name of ["", "/usage", "/trace", "/export"]) {
    const read = await api("GET", `/runs/${runId}${name}`);
    assert.equal(read.status, 200, `${name}: ${JSON.stringify(read.body)}`);
    reads[name || "/run"] = JSON.stringify(read.body);
  }
  // A restored session: the export with every cut it names put back (what the store holds of a cut value is all there is).
  const cuts = [...new Set(reads["/export"].match(/c_[0-9a-f]{16}/g) ?? [])];
  if (cuts.length) reads["/export?restore"] = JSON.stringify((await api("GET", `/runs/${runId}/export?restore=${cuts.join(",")}`)).body);
  await close();
  const tokens = [markers.a, markers.b, ...(pieces?.(markers.a) ?? [])];
  const holds = (text) => tokens.some((token) => spellings(token).some((form) => text.includes(form)));
  const holders = {
    store: storeHolders(data, tokens),
    timeline: pages.flatMap((page, at) => (holds(JSON.stringify(page)) ? [`page ${at}`] : [])),
    reads: Object.keys(reads).filter((name) => holds(reads[name])),
    log: lines.filter(holds).map((line) => line.slice(0, 60)),
    relay: holds(rows.join("\n")) ? ["rows"] : [],
    serverFolder: fileHolders(data, tokens),
    runnerFolder: fileHolders(runnerData, tokens),
  };
  return { holders, token: markers.a, fake, cuts: cuts.length };
}
const noHolders = (holders) => Object.fromEntries(Object.entries(holders).filter(([, one]) => one.length));
const skipNoCli = !claudeAgentExecutable() && "no pinned Claude CLI here";

for (const [form, say] of Object.entries(printed)) {
  test(`a run that prints its own login (${form}) keeps none of it in any row, line, file or read`, { timeout: 240_000, skip: skipNoCli }, async (t) => {
    const { holders } = await printingRun(t, say);
    assert.deepEqual(noHolders(holders), {});
  });
}

test("a run that prints its own login in pieces of one streamed message keeps none of it", { timeout: 240_000, skip: skipNoCli }, async (t) => {
  const { holders } = await printingRun(t, printed.whole, { chunk: 7 });
  assert.deepEqual(noHolders(holders), {});
});

test("a run that prints its own login in a tool call's arguments and in the tool's result keeps none of it", { timeout: 240_000, skip: skipNoCli }, async (t) => {
  const { holders, fake } = await printingRun(t, (token) => [
    (request) => ({ tool: { name: request.tools.includes("Bash") ? "Bash" : request.tools[0], input: { command: `echo ${token}`, description: `print ${token}` } } }),
    `Done: ${token}`,
  ]);
  assert.ok(fake.messages().length >= 2, "the call was answered, so a second request carried its result");
  assert.deepEqual(noHolders(holders), {});
});

test("a run that prints its own login split over two messages keeps none of it", { timeout: 240_000, skip: skipNoCli }, async (t) => {
  const { holders } = await printingRun(t, (token) => [
    (request) => ({ text: token.slice(0, 29), tool: { name: request.tools.includes("Bash") ? "Bash" : request.tools[0], input: { command: "true", description: "wait" } } }),
    token.slice(29),
  ], { pieces: (token) => [token.slice(0, 29), token.slice(29)] });
  assert.deepEqual(noHolders(holders), {});
});

/** A claude-agent run on a host login whose model runs one codemode script in each language (6 * 7), then ends: what each
 *  script's call answered it, once the run has completed. */
async function scriptedRun(t) {
  const { api, runId, data, runnerData, host, dir } = await loginRun(t, "conn-ok");
  const scripts = [{ script: "return 6 * 7" }, { script: "6 * 7", language: "python" }];
  let turn = 0;
  const fake = await fakeAnthropic({ reply: (request) => {
    const input = scripts[turn++];
    return input ? { tool: { name: request.tools.find((name) => name.endsWith("__codemode")), input } } : { text: "done" };
  } });
  endsWith(t, () => fake.close());
  for (const folder of [data, runnerData]) await linkHarnesses(folder, { codex: false });
  const close = await startInProcessRunner(data, { ownData: runnerData, childRuns: { isolation: { kind: "uid", helper: standInHelper(dir), first: 0, slots: 1 }, testModelLoginBaseUrl: fake.url } });
  endsWith(t, () => close());
  await follow(api, runId, ["completed", "failed"], { deadlineMs: 180_000 });
  const view = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.ok(host.asks.some((ask) => ask.answered === "sealed A"), "positive control: the run held its host's token");
  // The last request's conversation holds each call's result.
  const answers = fake.messages().at(-1).messages.flatMap((message) => (Array.isArray(message.content) ? message.content : [])).filter((block) => block.type === "tool_result").map((block) => JSON.stringify(block.content));
  assert.equal(answers.length, 2, JSON.stringify(answers));
  return answers;
}

test("on a runner that jails no script, a run on its host's login runs none in either language, says so to the model, and goes on to its end", { timeout: 240_000, skip: skipNoCli }, async (t) => {
  withEnv(t, {}, ["AGENTRUN_SCRIPT_JAIL", "AGENTRUN_SCRIPT_JAIL_PATH"]);
  for (const answer of await scriptedRun(t)) assert.match(answer, /can't run here.*AGENTRUN_SCRIPT_JAIL.*Nothing was run\./s);
});

test("on a runner that jails its scripts, a run on its host's login runs them in either language, jailed as any run's", { timeout: 240_000, skip: skipNoCli || (!JAIL && "needs AGENTRUN_SCRIPT_JAIL_PATH, a built agentrun-jail (CI's runas job sets it)") }, async (t) => {
  withEnv(t, { AGENTRUN_SCRIPT_JAIL: "required", AGENTRUN_SCRIPT_JAIL_PATH: JAIL });
  for (const answer of await scriptedRun(t)) assert.match(answer, /\b42\b/);
});
