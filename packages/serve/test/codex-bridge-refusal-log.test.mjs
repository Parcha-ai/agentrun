// Bridge refusal logging in codex-attach.ts: verifyClient underClaim refusals (403) and post-upgrade
// socket cuts log one line with the action and cause (claim gone, session closing, or error code/name,
// never its message, header or token), coalesce repeats within a minute, and leave good connections
// and wrong-bearer 401s silent.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { bridgeRefusalCause, bridgeRefusalLogger, startCodexAttach } from "../dist/runner/codex-attach.js";
import { StoreBusy, StoreDeadline } from "../dist/store/store.js";
import { queued, storeOn } from "./store-helpers.mjs";

const APP_SERVER = fileURLToPath(new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url));
const FAKE_JAIL = fileURLToPath(new URL("./fixtures/fake-pane-jail.mjs", import.meta.url));

function parseEnvironment(home) {
  const text = readFileSync(join(home, "environments.toml"), "utf8");
  const url = text.match(/^url = "([^"]+)"$/m)?.[1];
  const token = text.match(/^auth_bearer_token = "([^"]+)"$/m)?.[1];
  assert.ok(url && token, `environments.toml missing url or token:\n${text}`);
  return { url, token };
}

async function openBridge(t, { underClaim, signal = new AbortController().signal }) {
  const root = mkdtempSync(join(tmpdir(), "codex-bridge-refusal-"));
  const home = join(root, "home");
  const logs = [];
  const session = await startCodexAttach({
    runId: "run-bridge-refusal",
    home,
    dir: join(root, "private"),
    path: process.env.PATH,
    claim: { signal, underClaim },
    binary: APP_SERVER,
    boxBinary: "/fake/codex",
    jail: FAKE_JAIL,
    makeBox: async () => { throw new Error("no sandbox needed"); },
    model: { model: "gpt-6.1-sol", origin: "https://example.com", credential: () => "unused", fetch: async () => new Response(null, { status: 503 }) },
    hooks: { beforeRequest: async () => ({}), afterRequest: async () => {} },
    hand: { put: async () => true, drop: async () => {} },
    log: (line) => logs.push(line),
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await session.stop();
  };
  t.after(async () => {
    await stop();
    rmSync(root, { recursive: true, force: true });
  });
  const { url, token } = parseEnvironment(home);
  const refusalLines = () => logs.filter((line) => /bridge connection (refused|cut after upgrade)/.test(line));
  return { url, token, logs, refusalLines, stop };
}

function attempt(url, token) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers: token === undefined ? {} : { authorization: `Bearer ${token}` } });
    let status;
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    ws.once("unexpected-response", (_req, res) => {
      status = res.statusCode;
      res.resume();
      finish({ kind: "http", status });
    });
    ws.once("open", () => {
      finish({ kind: "open", ws });
    });
    ws.once("error", (error) => {
      if (status === undefined) finish({ kind: "error", code: error.code, message: error.message });
    });
    ws.once("close", (code) => {
      if (status === undefined) finish({ kind: "close", code });
    });
  });
}

test("good connection writes no refusal log line", { timeout: 30_000 }, async (t) => {
  const { url, token, refusalLines } = await openBridge(t, { underClaim: (op) => op() });
  const res = await attempt(url, token);
  assert.equal(res.kind, "open");
  res.ws.close();
  await new Promise((resolve) => res.ws.once("close", resolve));
  assert.deepEqual(refusalLines(), []);
});

test("wrong bearer gets 401 with no refusal log line", { timeout: 30_000 }, async (t) => {
  const { url, token, logs, refusalLines } = await openBridge(t, { underClaim: (op) => op() });
  const wrong = `${token}-wrong`;
  const res = await attempt(url, wrong);
  assert.deepEqual(res, { kind: "http", status: 401 });
  assert.deepEqual(refusalLines(), []);
  assert.ok(logs.every((line) => !line.includes(wrong) && !line.includes(token)), "no token in logs");
});

test("claim gone on connect: 403 and one log line that says so", { timeout: 30_000 }, async (t) => {
  const { store, file, clock } = await storeOn(t);
  await queued(store);
  const { store: owner } = await storeOn(t, { file, clock, role: "runner" });
  const { store: next } = await storeOn(t, { file, clock, role: "runner" });
  const claim = await owner.claim("run-1", "first", { leaseMs: 30_000 });
  const { url, token, refusalLines } = await openBridge(t, {
    underClaim: (op) => owner.runs.withBridgeClaim(claim, op),
  });
  // Expire and hand the claim to another runner so withBridgeClaim throws Fenced.
  clock.now = claim.until + 1;
  await next.claim("run-1", "second", { leaseMs: 30_000 });

  const res = await attempt(url, token);
  assert.deepEqual(res, { kind: "http", status: 403 });
  const lines = refusalLines();
  assert.equal(lines.length, 1, `expected one refusal line, got: ${JSON.stringify(lines)}`);
  assert.match(lines[0], /refused/);
  assert.match(lines[0], /claim gone/);
  assert.ok(!lines[0].includes(token), "never logs bearer token");
});

test("claim transaction fails with a store error: 403 and one line with the error code, without its message", { timeout: 30_000 }, async (t) => {
  const secretMessage = "SECRET_STORE_DETAIL_DO_NOT_LOG";
  let nextError = Object.assign(new Error(secretMessage), { code: "55P03" });
  const { url, token, refusalLines } = await openBridge(t, {
    underClaim: async () => { throw nextError; },
  });

  const first = await attempt(url, token);
  assert.deepEqual(first, { kind: "http", status: 403 });

  nextError = new StoreBusy(secretMessage);
  const second = await attempt(url, token);
  assert.deepEqual(second, { kind: "http", status: 403 });

  const lines = refusalLines();
  assert.equal(lines.length, 2, `expected two distinct refusal lines, got: ${JSON.stringify(lines)}`);
  assert.match(lines[0], /refused/);
  assert.match(lines[0], /55P03/);
  assert.ok(!lines[0].includes(secretMessage), "never logs error message");
  assert.ok(!lines[0].includes(token), "never logs bearer token");

  assert.match(lines[1], /refused/);
  assert.match(lines[1], /StoreBusy/);
  assert.ok(!lines[1].includes(secretMessage), "never logs StoreBusy message");
});

test("failure after upgrade: socket is cut and one line says so", { timeout: 30_000 }, async (t) => {
  const secretMessage = "SECRET_AFTER_UPGRADE_DETAIL";
  const { url, token, refusalLines } = await openBridge(t, {
    underClaim: async (op) => {
      await op();
      throw Object.assign(new StoreDeadline(3_000), { message: secretMessage });
    },
  });

  const res = await attempt(url, token);
  if (res.kind === "open") {
    await new Promise((resolve) => res.ws.once("close", resolve));
  } else {
    assert.notEqual(res.status, 403, "already upgraded, so socket was cut rather than answered with 403");
  }
  const lines = refusalLines();
  assert.equal(lines.length, 1, `expected one cut-after-upgrade line, got: ${JSON.stringify(lines)}`);
  assert.match(lines[0], /cut after upgrade/);
  assert.match(lines[0], /StoreDeadline/);
  assert.ok(!lines[0].includes(secretMessage), "never logs error message");
  assert.ok(!lines[0].includes(token), "never logs bearer token");
});

test("session closing on connect: 403 and one line that says so", { timeout: 30_000 }, async (t) => {
  const controller = new AbortController();
  const { url, token, refusalLines } = await openBridge(t, {
    signal: controller.signal,
    underClaim: (op) => op(),
  });
  controller.abort();
  const res = await attempt(url, token);
  assert.deepEqual(res, { kind: "http", status: 403 });
  const lines = refusalLines();
  assert.equal(lines.length, 1, `expected one refusal line, got: ${JSON.stringify(lines)}`);
  assert.match(lines[0], /refused/);
  assert.match(lines[0], /session closing/);
});

test("ten identical refusals in a row within a minute coalesce into one line with the count", { timeout: 30_000 }, async (t) => {
  const { store, file, clock } = await storeOn(t);
  await queued(store);
  const { store: owner } = await storeOn(t, { file, clock, role: "runner" });
  const { store: next } = await storeOn(t, { file, clock, role: "runner" });
  const claim = await owner.claim("run-1", "first", { leaseMs: 30_000 });
  const { url, token, refusalLines, stop } = await openBridge(t, {
    underClaim: (op) => owner.runs.withBridgeClaim(claim, op),
  });
  clock.now = claim.until + 1;
  await next.claim("run-1", "second", { leaseMs: 30_000 });

  for (let i = 0; i < 10; i++) {
    const res = await attempt(url, token);
    assert.deepEqual(res, { kind: "http", status: 403 });
  }
  // During the minute window, only the first refusal line is written (never 10 lines).
  assert.equal(refusalLines().length, 1, `expected 1 line during window, got: ${JSON.stringify(refusalLines())}`);

  // When the bridge closes (or the minute window ends), the coalesced count is flushed in one summary line.
  await stop();
  const lines = refusalLines();
  assert.equal(lines.length, 2, `expected initial line + one summary line, got: ${JSON.stringify(lines)}`);
  assert.match(lines[1], /claim gone/);
  assert.match(lines[1], /\b10\b/, `summary line should include count 10: ${lines[1]}`);
});

test("bridgeRefusalLogger timer flushes repeated count after window and stays silent for a single refusal", { timeout: 10_000 }, async () => {
  const lines = [];
  const logger = bridgeRefusalLogger((line) => lines.push(line), { windowMs: 40 });
  logger.record("refused", "StoreBusy");
  for (let i = 0; i < 9; i++) logger.record("refused", "StoreBusy");
  logger.record("cut after upgrade", "claim gone");
  assert.equal(lines.length, 2, "one line per distinct refusal during window");

  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(lines.length, 3, "only the repeated refusal emits a summary line when the window ends");
  assert.match(lines[2], /StoreBusy/);
  assert.match(lines[2], /9 more in the last minute, 10 total/);

  // A refusal after the window starts a fresh window.
  logger.record("refused", "StoreBusy");
  assert.equal(lines.length, 4);
  logger.flush();
  assert.equal(lines.length, 4, "no extra summary line when no repeats happened");

  // Non-Error / primitive throws never leak their text.
  const open = new AbortController().signal;
  assert.equal(bridgeRefusalCause("SECRET_STRING", open), "unknown");
  assert.equal(bridgeRefusalCause(null, open), "unknown");
});
