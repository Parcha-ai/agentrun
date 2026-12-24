// A hosted machine's minted token on serve's side (computer-attach.ts machineTokens, spec/computer/attach.md): a dial
// provider's create mints it for the machine's name, the store keeps its SHA-256 alone, and it lets the machine's
// computerd dial the attach socket, where its socket stands for that machine and its hello must say what it was minted
// as, and fetch this server's computerd build (GET /v2/computers/daemon, ten a minute per machine). Unknown, revoked and
// expired tokens are 401 before anything; a revoke closes the live socket with 4401. Neither the token nor its SHA-256 is
// ever in a log line of the server's.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { serve, storeBytes } from "./support.mjs";
import { attachDriver, DRIVER_HELLO } from "./fixtures/attach-driver.mjs";

const { ATTACH_PATH, ATTACH_REDIAL_MAX_HEADER, ATTACH_SUBPROTOCOL, MACHINE_TOKEN_SOURCE } = await import("@parcha/agentrun-computer");
const { DAEMON_FETCHES_PER_MINUTE } = await import("../dist/computer-attach.js");

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const MINT = { kind: DRIVER_HELLO.kind, os: DRIVER_HELLO.os, arch: DRIVER_HELLO.arch };
const UNKNOWN = `art_${"0".repeat(64)}`;
const DAEMON = fileURLToPath(new URL("../../computer/dist/computerd-linux-amd64", import.meta.url));
const inMs = (ms) => new Date(Date.now() + ms);

/** Polls `read` until `done` holds of its answer, or fails after `ms` with the last answer. */
async function until(read, done, what, ms = 10_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const last = await read();
    if (done(last)) return last;
    if (Date.now() > deadline) assert.fail(`${what}: ${JSON.stringify(last)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** The attach upgrade's answer to `token`: its status when refused, or open. */
function dial(server, token) {
  const ws = new WebSocket(`${server.url.replace(/^http/, "ws")}${ATTACH_PATH}`, ATTACH_SUBPROTOCOL, { headers: { authorization: `Bearer ${token}` } });
  ws.on("error", () => undefined);
  return new Promise((resolve) => {
    ws.once("upgrade", (res) => (resolve({ open: true, redialMax: res.headers[ATTACH_REDIAL_MAX_HEADER] }), ws.once("open", () => ws.terminate())));
    ws.once("unexpected-response", (req, res) => (resolve({ open: false, status: res.statusCode }), req.destroy()));
  });
}

/** GET /v2/computers/daemon with `token`. */
const fetchDaemon = (server, token, arch = "amd64") => fetch(`${server.baseUrl}/computers/daemon?arch=${arch}`, { headers: token === undefined ? {} : { authorization: `Bearer ${token}` } });

test("a minted token: kept as its SHA-256, it dials the attach socket as its machine; a hello of another kind or arch is 4400; unknown, expired and revoked tokens are 401, and a revoke closes the live socket with 4401", async (t) => {
  const lines = [];
  const server = await serve(t, { runner: false, log: (line) => lines.push(line) });
  assert.equal(server.dial.hub, server.attachHub, "a dial provider's machines land in the server's hub");
  assert.equal(server.dial.url, undefined, "with no public URL, no address to dial: a dial provider's create refuses");
  const token = await server.dial.tokens.mint("computer-00000000000a", { ...MINT, expiresAt: inMs(60_000) });
  assert.match(token, new RegExp(`^${MACHINE_TOKEN_SOURCE}$`), "art_ and 32 random bytes in base64url");
  const row = await server.store.mintedTokens.get("computer-00000000000a");
  assert.deepEqual({ ...row, createdAt: typeof row.createdAt }, { machine: "computer-00000000000a", ...MINT, expiresAt: row.expiresAt, revokedAt: null, createdAt: "number", runner: null, incarnation: null, run: null, refused: null }, "the server's own process minted it: no runner on its row, this mint named no run, and no dial of it was refused");
  const db = new DatabaseSync(join(server.data, "store.sqlite"), { readOnly: true });
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT token_sha256 FROM minted_tokens WHERE machine = ?").get("computer-00000000000a").token_sha256, sha256(token), "the store keeps the SHA-256");
  assert.equal(storeBytes(server.data).includes(token), false, "and never the token");

  const address = server.url;
  const driver = attachDriver({ address, token, scale: 0.01 });
  t.after(() => driver.stop());
  driver.start();
  await until(async () => server.attachHub.online("computer-00000000000a"), Boolean, "the machine is in the hub under its name");
  assert.equal(server.attachHub.hello("computer-00000000000a").kind, DRIVER_HELLO.kind);

  // Minted as another kind than its hello says: closed with 4400, and it dials no more.
  const told = await server.dial.tokens.mint("computer-00000000000d", { ...MINT, expiresAt: inMs(60_000) });
  assert.deepEqual(await dial(server, told), { open: true, redialMax: "10" }, "the answer names the longest wait of a machine a run made");
  const other = await server.dial.tokens.mint("computer-00000000000b", { ...MINT, kind: "linux", expiresAt: inMs(60_000) });
  const wrong = attachDriver({ address, token: other, scale: 0.01 });
  t.after(() => wrong.stop());
  wrong.start();
  await until(async () => wrong.stopped, Boolean, "the mismatched machine stops dialing");
  assert.deepEqual(wrong.stopped, { code: 4400 });
  assert.equal(server.attachHub.online("computer-00000000000b"), false);
  // Minted for another arch: the same.
  const arm = await server.dial.tokens.mint("computer-00000000000f", { ...MINT, arch: "arm64", expiresAt: inMs(60_000) });
  const armed = attachDriver({ address, token: arm, scale: 0.01 });
  t.after(() => armed.stop());
  armed.start();
  await until(async () => armed.stopped, Boolean, "the machine of another arch stops dialing");
  assert.deepEqual(armed.stopped, { code: 4400 });
  assert.equal(server.attachHub.online("computer-00000000000f"), false);

  assert.deepEqual(await dial(server, UNKNOWN), { open: false, status: 401 }, "an unknown token");
  const expiring = await server.dial.tokens.mint("computer-00000000000c", { ...MINT, expiresAt: inMs(200) });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(await dial(server, expiring), { open: false, status: 401 }, "a token past its end");

  await server.dial.tokens.revoke("computer-00000000000a");
  await until(async () => driver.stopped, Boolean, "the machine stops dialing once its token is revoked");
  assert.deepEqual(driver.stopped, { code: 4401 });
  assert.equal(server.attachHub.online("computer-00000000000a"), false);
  assert.deepEqual(await dial(server, token), { open: false, status: 401 }, "a revoked token");

  // The daemon route takes the same token, refused alike.
  for (const [said, refused] of [["unknown", UNKNOWN], ["expired", expiring], ["revoked", token], ["none", undefined]]) {
    assert.equal((await fetchDaemon(server, refused)).status, 401, `a daemon fetch with a token ${said}`);
  }
  const logged = lines.join("\n");
  for (const secret of [token, other, arm, expiring]) {
    assert.equal(logged.includes(secret), false, "no log line holds a token");
    assert.equal(logged.includes(sha256(secret)), false, "nor its SHA-256");
  }
  assert.match(logged, /machine_attached/);
  assert.match(logged, /machine_refused/);
  assert.match(logged, /machine_token_revoked/);
});

test("a hosted machine minted before tokens had one shape (art_ and 64 hex) keeps its socket and its daemon fetch after the upgrade, until its delete: the server checks a token by its SHA-256 alone", async (t) => {
  const server = await serve(t, { runner: false });
  // The row an earlier server wrote for its hex token, as the store keeps it across the upgrade.
  const hex = `art_${"0f".repeat(32)}`;
  await server.store.mintedTokens.mint({ machine: "computer-0000000000b1", tokenSha256: sha256(hex), ...MINT, expiresAt: inMs(60_000).getTime() });
  assert.deepEqual(await dial(server, hex), { open: true, redialMax: "10" }, "its machine still dials the attach socket");
  assert.equal((await fetchDaemon(server, hex, "x86")).status, 422, "and the daemon route takes its token (x86 is no arch it serves)");
  await server.dial.tokens.revoke("computer-0000000000b1");
  assert.deepEqual(await dial(server, hex), { open: false, status: 401 }, "its delete ends it, as any token's");
  assert.equal((await fetchDaemon(server, hex, "x86")).status, 401);
});

test("an API-only server takes a run's hosted machine on the attach socket and the daemon route, and a paired computer's token (the console's) as unknown", async (t) => {
  const server = await serve(t, { apiOnly: true, runner: false });
  const token = await server.dial.tokens.mint("computer-0000000000a1", { ...MINT, expiresAt: inMs(60_000) });
  const driver = attachDriver({ address: server.url, token, scale: 0.01 });
  t.after(() => driver.stop());
  driver.start();
  await until(async () => server.attachHub.online("computer-0000000000a1"), Boolean, "the machine is in the hub");
  assert.equal((await fetchDaemon(server, token, "x86")).status, 422, "the daemon route is served, and takes the token");
  assert.equal((await fetchDaemon(server, UNKNOWN)).status, 401);

  const pairedToken = `art_${"B".repeat(43)}`;
  await server.store.pairedComputers.addCode("pairing-api-only", sha256("code"), Date.now() + 60_000);
  assert.equal(await server.store.pairedComputers.pair(sha256("code"), { id: "cmp-apionly", name: "laptop", hello: DRIVER_HELLO, labels: {}, tokenSha256: sha256(pairedToken) }), true);
  assert.deepEqual(await dial(server, pairedToken), { open: false, status: 401 }, "a paired computer is the console's");
  assert.equal(server.attachHub.online("cmp-apionly"), false);
});

test("the daemon route serves this server's computerd build for the machine's arch, the bytes a hosted provider uploads; ten fetches a minute per machine, then 429; another arch is 422; the token is in no log line", { skip: !existsSync(DAEMON) && "no computerd-linux-amd64: run pnpm --filter @parcha/agentrun-computer run build:daemon (CI's build job does)" }, async (t) => {
  const lines = [];
  const server = await serve(t, { runner: false, publicUrl: "https://agentrun.example.com/", log: (line) => lines.push(line) });
  assert.equal(server.dial.url, "https://agentrun.example.com", "the public URL (AGENTRUN_PUBLIC_URL) is the address its machines dial");
  const token = await server.dial.tokens.mint("computer-00000000000d", { ...MINT, expiresAt: inMs(60_000) });
  const first = await fetchDaemon(server, token);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("content-type"), "application/octet-stream");
  assert.equal(sha256(Buffer.from(await first.arrayBuffer())), sha256(readFileSync(DAEMON)), "the build's bytes");
  const arch = await fetchDaemon(server, token, "x86");
  assert.equal(arch.status, 422);
  assert.equal((await arch.json()).error.fields[0].field, "arch");
  for (let i = 2; i < DAEMON_FETCHES_PER_MINUTE; i++) assert.equal((await fetchDaemon(server, token, "x86")).status, 422);
  const limited = await fetchDaemon(server, token);
  assert.equal(limited.status, 429, "the eleventh fetch in a minute");
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  // Another machine's token is not held by it.
  const other = await server.dial.tokens.mint("computer-00000000000e", { ...MINT, expiresAt: inMs(60_000) });
  assert.equal((await fetchDaemon(server, other, "x86")).status, 422);
  const logged = lines.join("\n");
  for (const secret of [token, other]) {
    assert.equal(logged.includes(secret), false, "no log line holds a token");
    assert.equal(logged.includes(sha256(secret)), false, "nor its SHA-256");
  }
});
