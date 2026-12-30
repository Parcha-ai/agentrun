// A dial's message limit (AttachTarget.dial.maxMessageBytes) and its headers, on every CDP socket this package opens. The
// limit is the dial's own: a target without one opens the plain WebSocket it always did. A message past it, in one frame,
// in many or compressed, ends the connection, on the length its header gives where it gives one. A limit that cannot be
// held opens nothing. Loopback alone: no browser.
import assert from "node:assert/strict";
import test from "node:test";
import { cdpCall } from "../dist/core/cdp-call.js";
import { openDial, placeholderUrl } from "../dist/core/dial.js";
import { EffectObserver } from "../dist/core/effects.js";
import { createLiveView, liveViewProvider } from "../dist/live-view/index.js";
import { connectCdp } from "../dist/providers/cdp-session.js";
import { captureFor, planRestore, vaultRuntime } from "../dist/vault-session.js";
import { fakeCdp } from "./fixtures/fake-cdp.mjs";
import { startFakeCdp } from "./fixtures/fake-cdp-wire.mjs";
import { frames, rawRelay } from "./fixtures/raw-relay.mjs";

const SECRET = "relay-capability-sentinel-0123456789";
const HEADERS = { Authorization: `Bearer ${SECRET}` };
const LIMIT = 2_000;
const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (check, ms = 3_000) => { for (let i = 0; i < ms / 10 && !check(); i += 1) await wait(10); return check(); };
/** A target whose browser only its dial reaches. */
const dialled = (url, dial = {}) => ({ sdkCdpUrl: placeholderUrl("s1"), dial: { url, ...dial } });

/** A socket on `target`, with the length of each message it was handed, once it opened. */
async function opened(t, target) {
  const socket = openDial(target);
  t.after(() => socket.close());
  const got = { socket, lengths: [], closed: false };
  socket.onmessage = (event) => got.lengths.push(event.data.length);
  socket.onclose = () => { got.closed = true; };
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error("refused")); });
  return got;
}

/** Runs `work` with `replacement` as the global WebSocket. */
async function withWebSocket(replacement, work) {
  const own = globalThis.WebSocket;
  globalThis.WebSocket = replacement;
  try { return await work(own); } finally { globalThis.WebSocket = own; }
}

test("a target with no headers and no limit opens a WebSocket by its URL alone; one with headers alone is given them and no dispatcher", async () => {
  const made = [];
  class Recorded { constructor(...given) { made.push(given); } addEventListener() {} }
  await withWebSocket(Recorded, () => {
    openDial({ sdkCdpUrl: "ws://browser.test/a" });
    openDial({ sdkCdpUrl: "ws://browser.test/a", dial: { url: "ws://relay.test/b" } });
    openDial({ sdkCdpUrl: "ws://browser.test/a", dial: { url: "ws://relay.test/b", headers: HEADERS } });
  });
  assert.deepEqual(made, [["ws://browser.test/a"], ["ws://relay.test/b"], ["ws://relay.test/b", { headers: HEADERS }]]);
});

for (const [how, deflate, message] of [
  ["one frame", false, (n) => frames.text("x".repeat(n))],
  ["frames each under the limit", false, (n) => frames.fragmented(["x".repeat(n - 1_000), "x".repeat(500), "x".repeat(500)])],
  ["a compressed frame", true, (n) => frames.deflated("x".repeat(n))],
]) {
  test(`a message of the limit arrives and a longer one ends the connection: ${how}`, async (t) => {
    const relay = await rawRelay(t, { deflate });
    const limited = await opened(t, dialled(relay.url, { headers: HEADERS, maxMessageBytes: LIMIT }));
    assert.equal(relay.upgrades[0].headers.authorization, HEADERS.Authorization, "the headers go with the limit");
    relay.send(message(LIMIT));
    assert.ok(await until(() => limited.lengths.length === 1), "a message of the limit arrives");
    relay.send(message(LIMIT + 1));
    assert.ok(await until(() => limited.closed), "a longer one ends the connection");
    assert.deepEqual(limited.lengths, [LIMIT], "and is never handed over");
    assert.ok(await until(() => relay.ended() === 1), "the relay's end is closed too");
  });
}

test("a message is refused by the length its header gives, before any of it arrives", async (t) => {
  const relay = await rawRelay(t);
  const limited = await opened(t, dialled(relay.url, { maxMessageBytes: LIMIT }));
  relay.send(frames.announced(100_000));
  assert.ok(await until(() => limited.closed));
  assert.deepEqual(limited.lengths, []);
});

test("the limit is that dial's alone: a socket opened beside it with none takes the longer message", async (t) => {
  const relay = await rawRelay(t);
  const limited = await opened(t, dialled(relay.url, { maxMessageBytes: LIMIT }));
  const plain = await opened(t, { sdkCdpUrl: relay.url });
  const headed = await opened(t, dialled(relay.url, { headers: HEADERS }));
  relay.send(frames.text("x".repeat(100_000)));
  assert.ok(await until(() => limited.closed && plain.lengths.length === 1 && headed.lengths.length === 1));
  assert.deepEqual([limited.lengths, plain.lengths, headed.lengths], [[], [100_000], [100_000]]);
  assert.deepEqual([plain.closed, headed.closed], [false, false]);
});

test("a limit that is not a positive whole number opens nothing: undici would read 0 as no limit", async (t) => {
  const relay = await rawRelay(t);
  for (const maxMessageBytes of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "2000", null]) {
    assert.throws(() => openDial(dialled(`${relay.url}?key=${SECRET}`, { headers: HEADERS, maxMessageBytes })), (error) => /message limit/.test(error.message) && !error.message.includes(SECRET), String(maxMessageBytes));
  }
  await wait(50);
  assert.equal(relay.upgrades.length, 0);
});

test("a WebSocket that never reads the limit is closed as it opens, and a process with no dispatcher to limit opens nothing", async (t) => {
  const relay = await rawRelay(t);
  const socket = await withWebSocket(class extends globalThis.WebSocket { constructor(url, init) { super(url, { headers: init.headers }); } }, () => openDial(dialled(relay.url, { headers: HEADERS, maxMessageBytes: LIMIT })));
  let state;
  await new Promise((resolve) => { socket.onopen = () => { state = socket.readyState; }; socket.onclose = resolve; });
  assert.equal(state, 2, "closing before the caller's own listener hears it opened");

  const own = globalThis[GLOBAL_DISPATCHER];
  globalThis[GLOBAL_DISPATCHER] = undefined;
  try {
    assert.throws(() => openDial(dialled(relay.url, { headers: HEADERS, maxMessageBytes: LIMIT })), /could not be opened/);
  } finally { globalThis[GLOBAL_DISPATCHER] = own; }
  assert.equal(relay.upgrades.length, 1, "the first case's alone");
});

test("a limited socket goes through the process's own dispatcher as it is at the dial, so an outbound proxy installed since carries it", async (t) => {
  const relay = await rawRelay(t);
  const own = globalThis[GLOBAL_DISPATCHER];
  const carried = [];
  globalThis[GLOBAL_DISPATCHER] = { dispatch: (options, handler) => { carried.push(String(options.origin)); return own.dispatch(options, handler); } };
  try {
    await opened(t, dialled(relay.url, { maxMessageBytes: LIMIT }));
  } finally { globalThis[GLOBAL_DISPATCHER] = own; }
  assert.deepEqual(carried, [new URL(relay.url).origin.replace("ws:", "http:")]);
});

test("cdpCall, the vault's link and the effect observer dial an attach target as openDial does: by its dial, with its headers, under its limit", async (t) => {
  const fake = await startFakeCdp({ answer: (m, { send }) => m.method === "Browser.getVersion" && (send({ id: m.id, result: { product: "x".repeat(m.params.length) } }), true) });
  t.after(() => fake.close());
  const target = dialled(fake.url, { headers: HEADERS, maxMessageBytes: LIMIT });

  const session = await cdpCall(target, "Browser.getVersion", { length: 100 });
  assert.equal(session.result.product.length, 100);
  session.close();
  await assert.rejects(cdpCall(target, "Browser.getVersion", { length: LIMIT }), (error) => /the CDP socket to 127\.0\.0\.1:\d+ failed/.test(error.message) && !error.message.includes(SECRET));

  const link = await connectCdp(target);
  t.after(() => link.close());
  assert.equal((await link.send("Browser.getVersion", { length: 100 })).product.length, 100);
  await assert.rejects(link.send("Browser.getVersion", { length: LIMIT }), /the DevTools socket closed/);

  const observer = await EffectObserver.open(target, null);
  observer.close();
  assert.deepEqual(fake.upgrades.map((u) => u.authorization), Array(4).fill(HEADERS.Authorization));

  // A URL is still taken as it was.
  (await cdpCall(fake.url, "Browser.getVersion", { length: LIMIT })).close();
  (await connectCdp(fake.url)).close();
  assert.deepEqual(fake.upgrades.slice(4).map((u) => u.authorization), [null, null]);
});

test("a vault restores into and captures from a browser only its dial reaches", async (t) => {
  // The stand-in keeps no local storage: it refuses the tab a capture reads it in, once the cookies are read.
  const fake = await startFakeCdp({
    answer: (m, { send }) => {
      if (m.method === "Storage.getCookies") return send({ id: m.id, result: { cookies: [] } }), true;
      if (m.method === "Target.createTarget") return send({ id: m.id, error: { message: "no tabs here" } }), true;
      return false;
    },
  });
  t.after(() => fake.close());
  const target = dialled(fake.url, { headers: HEADERS });
  const kept = { kind: "cdp", capturedAt: new Date().toISOString(), cookies: [{ name: "sid", value: "v", domain: "app.example.com", path: "/", secure: true, httpOnly: true }], localStorage: {} };
  const rt = vaultRuntime({ sessionVault: { restore: async () => kept, capture: async () => {}, forget: async () => {} } }, () => {}, () => {});
  const provider = { name: "cdp", caps: {}, vault: { kind: "cdp" }, attach: async () => target };
  const wanted = { sessionKey: "k", origins: ["https://app.example.com"] };
  const plan = await planRestore(rt, wanted, provider, { tag: "t1", viewport: { width: 800, height: 600 }, metadata: {} });
  await plan.afterAttach(target);
  assert.deepEqual(fake.commands.map((c) => c.method), ["Storage.setCookies"], "the restore reached the browser");
  await captureFor(rt, wanted, provider, { id: "s1", tag: "t1" })();
  assert.deepEqual(fake.commands.map((c) => c.method), ["Storage.setCookies", "Storage.getCookies", "Target.createTarget"], "and so did the capture");
  assert.deepEqual(fake.upgrades.map((u) => u.authorization), [HEADERS.Authorization, HEADERS.Authorization]);
});

test("a live view shows a browser only its dial reaches; for any other it is handed the CDP URL alone, as before", async (t) => {
  const fake = await fakeCdp();
  t.after(() => fake.close());
  const host = createLiveView({ hostOrigin: null });
  t.after(() => host.close());
  const targets = { limited: dialled(fake.url, { headers: HEADERS, maxMessageBytes: 1_000_000 }), plain: { sdkCdpUrl: fake.url } };
  const asked = [];
  const recorded = { ...host, open: (...given) => { asked.push(given); return host.open(...given); } };
  const provider = liveViewProvider({ name: "stand", caps: {}, attach: async (ref) => targets[ref.id], release: async () => {} }, recorded);
  for (const id of ["limited", "plain"]) {
    assert.ok(await provider.liveView({ id, tag: `ar-${id}` }));
    const before = fake.calls.length;
    const stop = host.watch(`ar-${id}`, { frame() {}, ended() {} });
    assert.ok(await until(() => fake.calls.slice(before).some((c) => c.method === "Page.startScreencast")), `${id}: the screencast starts`);
    stop();
  }
  assert.deepEqual([asked[0].length, asked[0][1]], [3, targets.limited.sdkCdpUrl]);
  assert.deepEqual(asked[1], ["ar-plain", fake.url]);
});
