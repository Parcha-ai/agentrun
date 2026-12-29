// A dialing machine handed from the runner that stops to its run's next one (dial-handover.ts), below the claim: the
// store's one transaction (MintedTokens.move), on either store, and two runners' relays under one server, where a real
// socket is let go by the first and dials again to the second. What a claim does with it is workspace-computer-kept.test.mjs's.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { queued, storeOn, T0 } from "./store-helpers.mjs";
import { scratch, startServe } from "./support.mjs";

const { ATTACH_PATH, ATTACH_SUBPROTOCOL } = await import("@parcha/agentrun-computer");
const { sha256Hex } = await import("../dist/computer-attach.js");
const { LIVE_PROOF_HEADER, relayKeyOf, relayProof } = await import("../dist/live-reach.js");
const { startRunnerRelay } = await import("../dist/dial-relay.js");
const { Fenced } = await import("../dist/store/index.js");
const { openRunnerStore } = await import("../dist/runner/main.js");
const { keepPresence } = await import("../dist/runner/presence.js");
const { bootSealKey } = await import("../dist/seal-key.js");

const A = { runner: "runner-a", incarnation: "inc-a" };
const B = { runner: "runner-b", incarnation: "inc-b" };
const KEY = "computer_kept:run-1";
const SHA = "a".repeat(64);
const MINT = { kind: "sandbox", os: "linux", arch: "amd64" };

/** Run run-1 claimed by runner-b after runner-a let it go, its machine's token still runner-a's and its kept row written. */
async function handed(t, { expiresAt = T0 + 3_600_000, run = "run-1" } = {}) {
  const { store, clock } = await storeOn(t);
  await queued(store, "run-1");
  const first = await store.claim("run-1", A.runner, { leaseMs: 60_000 });
  await store.mintedTokens.mint({ machine: "m-1", tokenSha256: SHA, ...MINT, expiresAt, ...A, ...(run ? { run } : {}) });
  const was = { id: "m-1", from: A };
  await store.settings.put(KEY, was);
  clock.now += 61_000;
  const claim = await store.claim("run-1", B.runner, { leaseMs: 60_000 });
  assert.ok(first && claim && claim.epoch > first.epoch);
  const move = { key: KEY, was, value: { id: "m-1", from: B, taking: claim.epoch }, machine: "m-1", from: A, to: B };
  const holder = async () => {
    const row = await store.mintedTokens.byToken(SHA);
    return [row?.runner, row?.incarnation, row?.refused];
  };
  return { store, clock, first, claim, was, move, holder };
}

test("a hand-over moves the machine's token and the run's kept row together, and an earlier relay's refusal goes", async (t) => {
  const { store, claim, move, holder } = await handed(t);
  await store.mintedTokens.refuse(SHA, "runner-a is not running now");
  assert.equal(await store.mintedTokens.move(move, claim), true);
  assert.deepEqual(await holder(), [B.runner, B.incarnation, null]);
  assert.deepEqual(await store.settings.get(KEY), move.value);
  assert.equal(await store.mintedTokens.move(move, claim), false, "a second one finds neither as it was");
  assert.deepEqual(await holder(), [B.runner, B.incarnation, null]);
});

for (const [what, spoil, how] of [
  ["the kept row changed", async ({ store }) => store.settings.put(KEY, { id: "m-1", from: A, ending: true })],
  ["the token was revoked", async ({ store }) => store.mintedTokens.revoke("m-1")],
  ["the token ran out", async ({ clock }) => void (clock.now = T0 + 90_000), { expiresAt: T0 + 80_000 }],
  ["the token is for no run", async () => {}, { run: null }],
  ["the token is another run's", async () => {}, { run: "run-2" }],
  ["the token names another process of that runner", async (one) => void (one.move = { ...one.move, from: { ...A, incarnation: "inc-older" } })],
]) {
  test(`a hand-over writes neither the row nor the token when ${what}`, async (t) => {
    const one = await handed(t, how);
    await spoil(one);
    const [row, holder] = [await one.store.settings.get(KEY), await one.holder()];
    assert.equal(await one.store.mintedTokens.move(one.move, one.claim), false);
    assert.deepEqual(await one.store.settings.get(KEY), row);
    assert.deepEqual(await one.holder(), holder);
  });
}

test("a hand-over under a claim the run moved past is refused (Fenced), nothing written", async (t) => {
  const { store, first, was, move, holder } = await handed(t);
  await assert.rejects(store.mintedTokens.move(move, first), Fenced);
  assert.deepEqual(await holder(), [A.runner, A.incarnation, null]);
  assert.deepEqual(await store.settings.get(KEY), was);
});

test("two hand-overs at once: one takes it", async (t) => {
  const { store, claim, move, holder } = await handed(t);
  const took = await Promise.all([store.mintedTokens.move(move, claim), store.mintedTokens.move({ ...move, value: { ...move.value, other: true }, to: { ...B, incarnation: "inc-c" } }, claim)]);
  assert.deepEqual(took.toSorted(), [false, true]);
  assert.equal((await holder())[1], took[0] ? "inc-b" : "inc-c");
  assert.equal((await store.settings.get(KEY)).other, took[0] ? undefined : true, "the row and the token are one hand-over's");
});

const machines = new Set();
after(() => {
  for (const ws of machines) ws.terminate();
});

/** One dial of the server's attach socket, as the daemon makes it: hello and ping answered. */
async function dial(address, token, headers = {}) {
  const ws = new WebSocket(`${address.replace(/^http/, "ws")}${ATTACH_PATH}`, ATTACH_SUBPROTOCOL, { headers: { authorization: `Bearer ${token}`, ...headers }, perMessageDeflate: false });
  machines.add(ws);
  ws.on("error", () => undefined);
  ws.on("message", (data) => {
    const { id, method } = JSON.parse(data.toString("utf8"));
    if (method === "hello" || method === "ping") ws.send(JSON.stringify({ jsonrpc: "2.0", id, result: method === "hello" ? { protocol: "0.2", version: "test", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] } : {} }));
  });
  const closed = new Promise((resolve) => ws.once("close", (code) => resolve(code)));
  const status = await new Promise((resolve) => {
    ws.once("open", () => resolve(101));
    ws.once("unexpected-response", (_req, res) => (res.resume(), resolve(res.statusCode)));
  });
  return { status, closed };
}

async function until(read, what) {
  for (const end = Date.now() + 15_000; Date.now() < end; await sleep(50)) if (await read()) return;
  assert.fail(what);
}

/** A server with no runner beside it, and the relays of the runners named, each over its own store connection. */
async function relays(t, env, ...names) {
  const data = join(await scratch(t), "agents");
  const server = await startServe({ data, port: 0, runnerApart: true, log: () => {} });
  t.after(() => server.close());
  const address = server.baseUrl.replace(/\/v2$/, "");
  const made = [];
  const lines = [];
  for (const runner of names) {
    const { store } = await openRunnerStore(data, {}, () => {}, undefined);
    const seal = await bootSealKey(store, data, { given: undefined, role: "runner" });
    const presence = keepPresence(store.runners, runner, null);
    const relay = await startRunnerRelay({ store, sealKey: seal.key, runner, presence, env: { AGENTRUN_PUBLIC_URL: address, ...env }, log: (line) => void lines.push(line) });
    const close = async () => {
      await relay.close();
      await presence.close();
      seal.release();
      await store.close();
    };
    t.after(close);
    made.push({ store, seal, relay, hub: relay.dial.hub, handover: relay.dial.handover });
  }
  return { address, made, lines };
}

const ON = { AGENTRUN_DIAL_HANDOVER: "1" };

test("two runners under one server: a machine let go is closed to dial again, waits on 503 until the next runner's claim takes it, then lands there, and the token stays the machine's own", { timeout: 60_000 }, async (t) => {
  const { address, lines, made: [a, b] } = await relays(t, ON, "runner-a", "runner-b");
  await queued(a.store, "run-1");
  await a.store.claim("run-1", "runner-a", { leaseMs: 1 });
  const token = await a.relay.dial.tokens.mint("m-1", { ...MINT, kind: "linux", run: "run-1", expiresAt: new Date(Date.now() + 3_600_000) });
  const first = await dial(address, token);
  assert.equal(first.status, 101);
  await until(() => a.hub.online("m-1"), "on runner-a");

  const was = { id: "m-1", from: a.handover.holder };
  await a.store.settings.put(KEY, was);
  a.handover.letGo("m-1");
  assert.equal(await first.closed, 1001, "going: its daemon dials again");
  for (let n = 0; n < 2; n += 1) assert.equal((await dial(address, token)).status, 503, "never a 401, which would end its daemon");
  assert.equal(b.hub.online("m-1"), false, "no runner's yet");

  await sleep(5);
  const claim = await b.store.claim("run-1", "runner-b", { leaseMs: 60_000 });
  assert.equal(await b.handover.take({ key: KEY, was, value: { ...was, from: b.handover.holder }, machine: "m-1", from: was.from }, claim), true);
  const second = await dial(address, token);
  assert.equal(second.status, 101, "the same token, dialed at the same address");
  await until(() => b.hub.online("m-1"), "on runner-b");
  assert.equal(a.hub.online("m-1"), false, "and on no other");

  // Its row is the one word on whose it is: revoked there, it is off the new runner at once and refused after.
  await b.relay.dial.tokens.revoke("m-1");
  assert.equal(await second.closed, 4401);
  assert.equal((await dial(address, token)).status, 401);
  assert.ok(lines.some((line) => line.includes("event=machine_let_go machine=m-1")) && lines.some((line) => line.includes("event=machine_taken_over run=run-1 machine=m-1")), lines.join("\n"));
  assert.ok(!lines.join("\n").includes(token), "the token is in no line");
});

test("the old runner still there after the move never takes the machine: its own listener refuses the token by the row, though it minted it", { timeout: 60_000 }, async (t) => {
  const { made: [a, b] } = await relays(t, ON, "runner-a", "runner-b");
  await queued(a.store, "run-1");
  const token = await a.relay.dial.tokens.mint("m-1", { ...MINT, kind: "linux", run: "run-1", expiresAt: new Date(Date.now() + 3_600_000) });
  // Never let go here: the row alone says it moved.
  await a.store.settings.put(KEY, { id: "m-1" });
  const claim = await b.store.claim("run-1", "runner-b", { leaseMs: 60_000 });
  assert.equal(await b.handover.take({ key: KEY, was: { id: "m-1" }, value: { id: "m-1", taken: true }, machine: "m-1", from: a.handover.holder }, claim), true);
  // The server's proof made for runner-a itself (a relay that read the row just before the move): still refused.
  const proof = relayProof(relayKeyOf(a.seal.key), { tokenSha256: sha256Hex(token), runner: "runner-a", incarnation: a.relay.incarnation });
  assert.equal((await dial(`http://${a.relay.host}:${a.relay.port}`, token, { [LIVE_PROOF_HEADER]: proof })).status, 401, "the server's own hop, whose machine hears a 503 of it");
  assert.equal(a.hub.online("m-1"), false);
});

test("without the switch a runner's dial has no hand-over", { timeout: 60_000 }, async (t) => {
  const { made: [a] } = await relays(t, {}, "runner-a");
  assert.equal(a.handover, undefined);
});
