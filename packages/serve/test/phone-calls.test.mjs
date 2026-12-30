// The server makes a run's calls to a phone's vendor (src/phone-calls.ts): a runner's provider is given a fetch that asks the
// server through the relay, and the server makes only the calls a claim may make, about its own run's phones. The vendor is
// the computer package's fake of it (counting what reaches it); the stores are the ones under test (SQLite, or Postgres with
// AGENTRUN_TEST_PG_URL). Nothing waits on the wall clock but the relay's and the answer's short polls.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { PROVIDERS, sweep } from "../../computer/dist/index.js";
import { create } from "../../computer/dist/phone-harness.js";
import { ADB_CODE, fakeClock, fakePhoneHarness, KEY, PHONED_JAR } from "../../computer/test/fake-phone-harness.mjs";
import { stores } from "./runner-support.mjs";
import { serve } from "./support.mjs";

const { launchBody } = await import("../dist/run-launch.js");
const { PHONE_CALLS_KEY, PHONE_KEY_PLACEHOLDER, phoneCallsOf, phoneFetchOf, readPhoneCalls, writePhoneCalls } = await import("../dist/phone-calls.js");
const { serverRunEnv } = await import("../dist/runner/runner-check.js");
const { startLearningRelay } = await import("../dist/learning-judge.js");
const { storeLedger } = await import("../dist/workspace/computer-ledger.js");
const { computerDepsFrom } = await import("../dist/workspace/computer-deps.js");

const CALLS = PROVIDERS.find((one) => one.id === "phone-harness").calls;
const BASE = CALLS.base;
const SPEC = { image: "android", lifetimeMs: 10 * 60_000, network: "open" };
let requests = 0;
const req = () => ({ requestId: `phone-calls-${++requests}` });
const reading = (response) => response.json();

/** The server's store with its relay (the phone's pool), a runner's store, the vendor's fake, and two runs of an agent with a phone. */
async function world(t, fakeOptions = {}, { around } = {}) {
  const { server, runners: [runner], now } = await stores({ runners: 1, t });
  await server.agents.create({ id: "phone-agent", name: "Phone" }, { id: "phone-rev", kind: "agentic", body: { instructions: "Use the phone.", computer: { kind: "phone", provider: "phone-harness" } } });
  const clock = fakeClock();
  const fake = fakePhoneHarness({ clock, me: { id: "acct_1", balance_cents: 1234, email: "someone@example.com", available: [] }, ...fakeOptions });
  const sealKey = randomBytes(32);
  const vendor = async (url, init) => {
    const send = () => fake.fetch(url, init);
    return around ? around(init.method, new URL(url).pathname, send) : send();
  };
  const ledger = { list: (provider) => (w.ledgerFails ? Promise.reject(new Error("the ledger could not be read")) : server.computerLedger.list(provider)), get: (...args) => server.computerLedger.get(...args) };
  const lines = [];
  const handler = phoneCallsOf({ store: { runs: server.runs, agents: server.agents, settings: server.settings, computerLedger: ledger }, keyOf: async () => KEY, sealKey, fetch: vendor, log: (line) => lines.push(line) });
  await writePhoneCalls(server.settings, true);
  const w = { server, runner, clock, fake, sealKey, handler, relay: undefined, lines, ledgerFails: false };
  w.startRelay = () => (w.relay = startLearningRelay({ settings: server.settings, phone: handler, sealKey, pollMs: 10 }));
  w.startRelay();
  t.after(() => w.relay.close());
  for (const id of ["run-a", "run-b"]) await server.runs.create({ id, agentId: "phone-agent", revisionId: "phone-rev" }, { body: launchBody({ input: { content: "Use it." }, title: "Use it.", place: { mode: "runner" } }) });
  w.claim = (id) => runner.claim(id, `runner-${id}`, { leaseMs: 600_000 });
  /** The runner's fetch, for `claim` (or none, as a janitor's), the way its provider gets it. */
  w.fetchFor = (claim, over = {}) => phoneFetchOf({ settings: runner.settings, sealKey, provider: "phone-harness", calls: CALLS, callMs: 600, ...(claim ? { claim: { runId: claim.runId, epoch: claim.epoch } } : {}), ...over });
  w.providerFor = (claim) => create({ apiKey: PHONE_KEY_PLACEHOLDER, fetch: w.fetchFor(claim), adb: fake.adb, ledger: storeLedger(runner.computerLedger, "phone-harness"), now: clock.now, sleep: clock.sleep, phoned: PHONED_JAR });
  w.vendorCalls = () => fake.requests().length;
  w.say = (fetch, method, path, body, headers) => fetch(BASE + path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { ...(headers ?? {}) } });
  return w;
}
const KEY_A = "a".repeat(32);
const LIFE = { platform: "android", kind: "emulator", timeout_seconds: 600 };

test("a phone's whole life goes through the server, and the runner's side holds no key", async (t) => {
  const w = await world(t);
  const claim = await w.claim("run-a");
  const provider = await w.providerFor(claim);
  const made = await provider.create(SPEC, req());
  assert.equal(made.ok, true, JSON.stringify(made));
  const connected = await provider.connect(made.value);
  assert.equal(connected.ok, true, JSON.stringify(connected));
  await connected.value.close();
  assert.equal((await provider.list({})).value.length, 1);
  assert.equal((await provider.release(made.value, "delete")).ok, true);
  assert.equal(w.fake.sessions.size, 0, "the phone is ended");
  assert.match(w.lines.at(-2), /event=phone_call_end .*asker=unnamed holder=runner-run-a claim_held=true/, "the end is said with the store's holder of the run");
  assert.match(w.lines.at(-1), /event=phone_call_ended .*status=200/, "and what the vendor answered");
  const seen = w.fake.requests();
  assert.ok(seen.length > 4 && seen.every((one) => one.headers.authorization === `Bearer ${KEY}`), "every call the vendor heard held the server's key");
  const rows = JSON.stringify([await w.server.settings.all(), await w.server.computerLedger.list("phone-harness")]);
  assert.ok(!rows.includes(KEY) && !rows.includes(ADB_CODE), "the key and the way to the phone are in no row");
  assert.deepEqual((await w.server.settings.all({ prefix: "phone_ask:" })), [], "each answered ask's row was removed once read");
  const answer = await w.say(w.fetchFor(claim), "GET", "/me");
  assert.deepEqual([...answer.headers.keys()], ["content-type"], "no vendor header comes through");
});

for (const [how, endLag] of [["at once", 0], ["after a while", 3]]) {
  test(`a released phone its vendor ends ${how} is told gone through the server, and not before`, async (t) => {
    const w = await world(t, { endLag });
    const provider = await w.providerFor(await w.claim("run-a"));
    const made = await provider.create(SPEC, req());
    assert.equal(made.ok, true, JSON.stringify(made));
    assert.deepEqual(await provider.gone(made.value), { ok: true, value: false }, "it is up");
    assert.equal((await provider.release(made.value, "delete")).ok, true);
    for (let asked = 0; asked < 6; asked++) {
      const there = w.fake.sessions.has(made.value.id);
      const said = await provider.gone(made.value);
      assert.equal(said.ok, true, JSON.stringify(said));
      if (said.value) return assert.equal(w.fake.sessions.has(made.value.id), false, "gone only once the vendor has it no more");
      assert.equal(there, true);
    }
    assert.fail("never told gone");
  });
}

test("another run's session is refused for read, end and adb-on, and another run's key for a create, each with no vendor call", async (t) => {
  const w = await world(t);
  const a = await w.claim("run-a");
  const b = await w.claim("run-b");
  const made = await (await w.providerFor(a)).create(SPEC, req());
  assert.equal(made.ok, true);
  const id = made.value.id;
  const before = w.vendorCalls();
  const asB = w.fetchFor(b);
  for (const [method, path] of [["GET", `/sessions/${id}`], ["DELETE", `/sessions/${id}`], ["POST", `/sessions/${id}/adb`], ["DELETE", `/sessions/${id}/adb`]]) {
    assert.equal((await w.say(asB, method, path)).status, 403, `${method} ${path}`);
  }
  const key = w.fake.requests().find((one) => one.method === "POST" && one.path === "/sessions").headers["idempotency-key"];
  const stolen = await w.say(asB, "POST", "/sessions", LIFE, { "Idempotency-Key": key });
  assert.equal(stolen.status, 403);
  assert.equal((await w.say(asB, "GET", `/sessions/requests/${key}`)).status, 403);
  assert.equal(w.vendorCalls(), before, "none of them reached the vendor");
});

test("a lost claim is refused, and the claim lost during a create gets no answer while the phone is ended", async (t) => {
  let lose;
  const w = await world(t, {}, { around: async (method, path, send) => { const got = await send(); if (method === "POST" && path === "/sessions") await lose?.(); return got; } });
  const first = await w.claim("run-a");
  await w.runner.release(first, { state: "queued" });
  const before = w.vendorCalls();
  assert.equal((await w.say(w.fetchFor(first), "POST", "/sessions", LIFE, { "Idempotency-Key": KEY_A })).status, 403);
  assert.equal(w.vendorCalls(), before, "no call was made for the claim that lost the run");
  const second = await w.claim("run-a");
  lose = () => w.runner.release(second, { state: "queued" });
  const made = await (await w.providerFor(second)).create(SPEC, req());
  assert.equal(made.ok, false, "the runner is given no phone");
  assert.equal(w.fake.sessions.size, 0, "and the phone the vendor made is ended");
});

test("an operation off the list is refused before any call, and so is a create past the run's limits", async (t) => {
  const w = await world(t);
  const claim = await w.claim("run-a");
  const fetch = w.fetchFor(claim);
  for (const [method, path] of [["GET", "/sessions?limit=1"], ["POST", "/sessions/sess_0001/screenshot"], ["PUT", "/me"], ["GET", "/accounts"], ["GET", "/sessions/a%2F..%2Fb"]]) {
    assert.equal((await w.say(fetch, method, path)).status, 403, `${method} ${path}`);
  }
  assert.equal((await fetch("https://elsewhere.example/me", { method: "GET" })).status, 403);
  assert.deepEqual(await w.server.settings.all({ prefix: "phone_ask:" }), [], "no ask was written for them");
  const verdict = await w.handler({ kind: "phone_call", event_id: "phn_x", provider: "phone-harness", op: "shell", run_id: "run-a", epoch: claim.epoch });
  assert.equal("refused" in verdict, true);
  const bad = [{ ...LIFE, timeout_seconds: 3600 }, { ...LIFE, timeout_seconds: 0 }, { ...LIFE, kind: "device" }, { ...LIFE, webhook: "https://x.example" }];
  for (const body of bad) assert.equal((await w.say(fetch, "POST", "/sessions", body, { "Idempotency-Key": KEY_A })).status, 403, JSON.stringify(body));
  for (let n = 0; n < 4; n++) assert.notEqual((await w.say(fetch, "POST", "/sessions", LIFE, { "Idempotency-Key": String(n).repeat(32) })).status, 403);
  assert.equal((await w.say(fetch, "POST", "/sessions", LIFE, { "Idempotency-Key": "9".repeat(32) })).status, 403, "a run's fifth phone");
  assert.equal(w.vendorCalls(), 4, "only the four creates reached the vendor");
  const older = async (ms) => {
    const kept = await w.server.settings.get("phone_run:run-a");
    await w.server.settings.put("phone_run:run-a", { ...kept, keys: kept.keys.map((one) => ({ ...one, at: one.at - ms })) });
  };
  await older(55 * 60_000);
  assert.equal((await w.say(fetch, "POST", "/sessions", LIFE, { "Idempotency-Key": "9".repeat(32) })).status, 403, "still within the hour");
  await older(6 * 60_000);
  assert.notEqual((await w.say(fetch, "POST", "/sessions", LIFE, { "Idempotency-Key": "9".repeat(32) })).status, 403, "a long run takes a phone again an hour on");
  assert.equal((await w.server.settings.get("phone_run:run-a")).keys.length, 1, "the keys of the hour before are no longer kept");
  assert.equal(w.vendorCalls(), 5);
});

test("the run of an agent with no phone makes none", async (t) => {
  const w = await world(t);
  await w.server.runs.create({ id: "run-none", agentId: "agent-1", revisionId: "rev-1" }, { body: launchBody({ input: { content: "Hi." }, title: "Hi.", place: { mode: "runner" } }) });
  const claim = await w.claim("run-none");
  assert.equal((await w.say(w.fetchFor(claim), "POST", "/sessions", LIFE, { "Idempotency-Key": KEY_A })).status, 403);
  assert.equal(w.vendorCalls(), 0);
});

test("a lost answer on create makes one phone, found again by its key; the server bound it to the run from the vendor's answer", async (t) => {
  const w = await world(t, { loseAnswer: true });
  const claim = await w.claim("run-a");
  const made = await (await w.providerFor(claim)).create(SPEC, req());
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.equal(w.fake.sessions.size, 1);
  assert.equal(w.fake.requests().filter((one) => one.method === "POST" && one.path === "/sessions").length, 1, "one create");
  assert.deepEqual(await w.server.settings.get(`phone_session:${made.value.id}`), { v: 1, run: "run-a", key: (await w.server.settings.get(`phone_run:run-a`)).keys[0].key });
});

test("a relay closed in the middle of a create leaves the phone bound, and the sweep ends it once the run is over", async (t) => {
  let stop;
  const w = await world(t, {}, { around: async (method, path, send) => { const got = await send(); if (method === "POST" && path === "/sessions") await stop?.(); return got; } });
  const claim = await w.claim("run-a");
  stop = () => { void w.relay.close(); return new Promise((done) => setTimeout(done, 100)); };
  const provider = await w.providerFor(claim);
  const made = await provider.create(SPEC, req());
  assert.equal(made.ok, false, "the answer was lost");
  stop = undefined;
  assert.equal(w.fake.sessions.size, 1, "the phone is rented");
  assert.deepEqual((await w.server.settings.all({ prefix: "phone_session:" })).map((row) => row.value.run), ["run-a"], "and bound to its run");
  await w.runner.release(claim, { state: "ended" }).catch(() => w.runner.release(claim, { state: "queued" }));
  w.startRelay();
  const janitor = await w.providerFor(undefined);
  const swept = await sweep(janitor, { now: new Date(w.clock.now()), recoverTerminal: async () => true });
  assert.equal(swept.ok, true, JSON.stringify(swept));
  assert.equal(w.fake.sessions.size, 0, "the sweep ended it");
});

test("the server away during an end leaves the phone in the ledger, and the next sweep ends it", async (t) => {
  const w = await world(t);
  const claim = await w.claim("run-a");
  const provider = await w.providerFor(claim);
  const made = await provider.create(SPEC, req());
  await w.relay.close();
  const early = await w.providerFor(claim);
  const fetch = w.fetchFor(claim, { now: ((t0) => () => (t0 += 20_000))(Date.now()), sleep: async () => {} });
  assert.equal((await w.say(fetch, "DELETE", `/sessions/${made.value.id}`).catch((error) => error)) instanceof TypeError, true, "an ask with no answer is a lost request");
  assert.equal((await early.release(made.value, "delete").catch(() => ({ ok: false }))).ok, false);
  assert.equal(w.fake.sessions.size, 1);
  assert.equal((await storeLedger(w.runner.computerLedger, "phone-harness").list()).length, 1, "the phone is still in the ledger");
  w.startRelay();
  await w.runner.release(claim, { state: "queued" });
  const swept = await sweep(await w.providerFor(undefined), { now: new Date(w.clock.now()), recoverTerminal: async () => true });
  assert.equal(swept.ok, true, JSON.stringify(swept));
  assert.equal(w.fake.sessions.size, 0);
});

test("an end is for the asker's own claim or a run no claim holds; a session the server never bound is not ended", async (t) => {
  const w = await world(t, { others: [{ id: "sess_9000", state: "ready", request_key: "z".repeat(32) }] });
  const a = await w.claim("run-a");
  const b = await w.claim("run-b");
  const made = await (await w.providerFor(a)).create(SPEC, req());
  assert.equal((await w.say(w.fetchFor(undefined), "DELETE", `/sessions/${made.value.id}`)).status, 403, "run-a is held by another claim");
  assert.equal((await w.say(w.fetchFor(b), "DELETE", "/sessions/sess_9000")).status, 403, "nothing binds that session to a run");
  assert.equal(w.fake.sessions.size, 2);
  await w.runner.release(a, { state: "queued" });
  assert.equal((await w.say(w.fetchFor(undefined), "DELETE", `/sessions/${made.value.id}`)).status, 200, "no live claim holds run-a now");
  assert.equal(w.fake.sessions.size, 1, "the phone it bound is ended, the other left");
});

test("list and credit answer named fields alone: a vendor answer full of other fields gets none of them through", async (t) => {
  const extra = { adb: { host: "h.example", port: 1, code: ADB_CODE }, viewer_url: "https://viewer.example/s", token: "tok_secret", screen: { w: 1 }, owner_email: "owner@example.com" };
  const w = await world(t, { others: [{ id: "sess_0100", state: "ready", expires_at: 5, request_key: "k".repeat(32), error: "e", ...extra }, { id: "sess_0200", state: "ready", ...extra }] });
  await storeLedger(w.server.computerLedger, "phone-harness").put({ id: "sess_0100", labels: {}, name: "n", image: "android", deadline: new Date().toISOString() });
  await w.server.settings.put("phone_session:sess_0100", { v: 1, run: "run-a" });
  const listed = await reading(await w.say(w.fetchFor(undefined), "GET", "/sessions"));
  assert.deepEqual(listed, [{ id: "sess_0100", state: "ready", expires_at: 5, request_key: "k".repeat(32) }], "the ledger's sessions the server bound to a run, each by its named fields");
  assert.deepEqual(await reading(await w.say(w.fetchFor(undefined), "GET", "/me")), { balance_cents: 1234 });
});

test("at most eight calls are at the vendor at once", async (t) => {
  let now = 0, most = 0;
  const hold = Promise.withResolvers();
  const w = await world(t, {}, { around: async (method, path, send) => { most = Math.max(most, ++now); await hold.promise; const got = await send(); now--; return got; } });
  const fetch = w.fetchFor(undefined);
  const calls = Array.from({ length: 12 }, () => w.say(fetch, "GET", "/me"));
  await new Promise((done) => setTimeout(done, 400));
  assert.equal(most, 8);
  hold.resolve();
  assert.ok((await Promise.all(calls)).every((one) => one.status === 200));
});

test("the switch: off (the default) leaves the provider as it is and writes no ask; on gives it a fetch and the placeholder", async (t) => {
  const { server } = await stores({ runners: 0, t });
  const made = [];
  const deps = () => computerDepsFrom({ env: { PHONE_HARNESS_API_KEY: KEY }, store: { sealedKeys: server.sealedKeys, computerLedger: server.computerLedger, settings: server.settings }, sealKey: randomBytes(32), load: async (id, options) => (made.push(options), { id }) }).computerDeps;
  const off = deps();
  assert.equal(await readPhoneCalls(server.settings), "off");
  await off.providers["phone-harness"]({ apiKey: KEY }, { ledger: storeLedger(server.computerLedger, "phone-harness") });
  assert.equal(made.at(-1).fetch, undefined);
  assert.equal(await off.keyOf("PHONE_HARNESS_API_KEY"), KEY);
  await writePhoneCalls(server.settings, true);
  await off.providers["phone-harness"]({ apiKey: PHONE_KEY_PLACEHOLDER }, { ledger: storeLedger(server.computerLedger, "phone-harness") });
  assert.equal(typeof made.at(-1).fetch, "function");
  assert.equal(await off.keyOf("PHONE_HARNESS_API_KEY"), PHONE_KEY_PLACEHOLDER, "a runner's own key is not used");
  assert.deepEqual(await server.settings.all({ prefix: "phone_ask:" }), []);
  await server.settings.put(PHONE_CALLS_KEY, { v: 1, on: "yes" });
  assert.equal(await readPhoneCalls(server.settings), "unreadable");
  await assert.rejects(off.keyOf("PHONE_HARNESS_API_KEY"), /could not be read/);
  await writePhoneCalls(server.settings, false);
  assert.equal(await readPhoneCalls(server.settings), "off");
});

test("the server's start: with the switch and no key it stops in words; with the key it writes its row, and a start with the switch off turns the row off", async (t) => {
  const had = process.env.PHONE_HARNESS_API_KEY;
  t.after(() => (had === undefined ? delete process.env.PHONE_HARNESS_API_KEY : (process.env.PHONE_HARNESS_API_KEY = had)));
  delete process.env.PHONE_HARNESS_API_KEY;
  await assert.rejects(serve(t, { runner: false, phoneCalls: true }), /AGENTRUN_PHONE_CALLS=1 .* holds no PHONE_HARNESS_API_KEY: set PHONE_HARNESS_API_KEY here/);
  process.env.PHONE_HARNESS_API_KEY = KEY;
  const on = await serve(t, { runner: false, phoneCalls: true });
  assert.equal(await readPhoneCalls(on.store.settings), "on");
  assert.ok(!(await serverRunEnv(on.store)).includes("PHONE_HARNESS_API_KEY"), "a runner without the key passes its check: the server alone holds it");
  const data = on.data;
  await on.close();
  const off = await serve(t, { runner: false, data });
  assert.equal(await readPhoneCalls(off.store.settings), "off");
  assert.ok((await serverRunEnv(off.store)).includes("PHONE_HARNESS_API_KEY"), "with the switch off a runner makes the calls, so it is asked for the key");
  assert.equal(JSON.stringify(await off.store.settings.get(PHONE_CALLS_KEY)), '{"v":1,"on":false}');
});

/** run-a's phone made under its claim, then a second runner's claim on run-b, and a runner's janitor (no claim). */
async function twoRunners(t, over) {
  const w = await world(t, {}, over);
  const a = await w.claim("run-a");
  const made = await (await w.providerFor(a)).create(SPEC, req());
  assert.equal(made.ok, true);
  const b = await w.claim("run-b");
  return { w, a, b, id: made.value.id };
}
const listedBy = async (w, fetch) => (await reading(await w.say(fetch, "GET", "/sessions"))).map((one) => one.id);

test("a phone of another runner's live claim is neither listed nor ended, and survives a clean-up pass with its ledger row untouched", async (t) => {
  const { w, a, b, id } = await twoRunners(t);
  const ledger = storeLedger(w.runner.computerLedger, "phone-harness");
  const row = JSON.stringify(await ledger.list());
  for (const asker of [undefined, b]) {
    assert.deepEqual(await listedBy(w, w.fetchFor(asker)), [], "not listed");
    assert.equal((await w.say(w.fetchFor(asker), "DELETE", `/sessions/${id}`)).status, 403, "not ended");
  }
  assert.deepEqual(await listedBy(w, w.fetchFor(a)), [id], "its own claim sees it");
  const janitor = await w.providerFor(undefined);
  const listed = await janitor.list({});
  assert.deepEqual(listed.value.map((one) => one.ref.id), [id], "the provider still reads the row from the ledger, by its id: left out of the answer is not gone");
  const swept = await sweep(janitor, { now: new Date(w.clock.now()), recoverTerminal: async () => false });
  assert.equal(swept.ok, true, JSON.stringify(swept));
  assert.equal(w.fake.sessions.size, 1, "the phone is alive");
  assert.equal(JSON.stringify(await ledger.list()), row, "and its row is as it was");
});

test("a lost runner's phone is both listed and ended, the end said in a line that holds no address or key", async (t) => {
  const { w, a, id } = await twoRunners(t);
  await w.runner.release(a, { state: "queued" });
  assert.deepEqual(await listedBy(w, w.fetchFor(undefined)), [id]);
  assert.equal((await w.say(w.fetchFor(undefined, { runner: "runner-two" }), "DELETE", `/sessions/${id}`)).status, 200);
  assert.equal(w.fake.sessions.size, 0);
  assert.equal(w.lines.length, 2);
  assert.match(w.lines[0], new RegExp(`run=.*run-a.*session=.*${id}.*asker=runner-two holder=none claim_held=false`));
  assert.match(w.lines[1], new RegExp(`event=phone_call_ended .*session=.*${id}.*asker=runner-two status=200`));
  assert.ok(w.lines.every((line) => !line.includes(KEY) && !line.includes(ADB_CODE)));
});

test("a vendor's answer that is no list is no answer, never an empty list, and an end the vendor never answered is said as lost", async (t) => {
  let how = "none";
  const { w, a, id } = await twoRunners(t, { around: (method, path, send) => (how === "odd" && path.endsWith("/sessions") ? new Response("{}", { status: 200 }) : how === "cut" && method === "DELETE" ? Promise.reject(new TypeError("fetch failed")) : send()) });
  how = "odd";
  await assert.rejects(w.say(w.fetchFor(a), "GET", "/sessions"), /gave no answer/);
  how = "cut";
  await assert.rejects(w.say(w.fetchFor(a, { runner: "runner-one" }), "DELETE", `/sessions/${id}`), /gave no answer/);
  assert.match(w.lines.at(-1), /event=phone_call_ended .*asker=runner-one status=lost/);
  assert.equal(w.fake.sessions.size, 1);
});

test("a ledger the server cannot read gives no list and ends nothing", async (t) => {
  const { w, a, id } = await twoRunners(t);
  await w.runner.release(a, { state: "queued" });
  w.ledgerFails = true;
  await assert.rejects(w.say(w.fetchFor(undefined), "GET", "/sessions"), TypeError, "no answer is a lost request, never a shorter list");
  const swept = await sweep(await w.providerFor(undefined), { now: new Date(w.clock.now()), recoverTerminal: async () => true });
  assert.equal(swept.ok, false);
  assert.equal(w.fake.sessions.size, 1, "nothing was ended");
  assert.deepEqual([...w.fake.sessions.keys()], [id]);
});

test("a run's own credential has no door to these asks: it holds neither the store nor the seal key nor the provider's key, and no claim means no claim-bound call", async (t) => {
  const { RUN_SECRETS } = await import("../dist/run-secrets.js");
  for (const name of ["AGENTRUN_STORE_URL", "AGENTRUN_SEAL_KEY", "PHONE_HARNESS_API_KEY"]) assert.ok(!RUN_SECRETS.includes(name), `a run is handed no ${name}`);
  const w = await world(t);
  for (const [method, path] of [["POST", "/sessions"], ["GET", `/sessions/requests/${KEY_A}`], ["POST", "/sessions/sess_0001/adb"], ["DELETE", "/sessions/sess_0001/adb"]]) {
    assert.equal((await w.say(w.fetchFor(undefined), method, path, method === "POST" && path === "/sessions" ? LIFE : undefined, { "Idempotency-Key": KEY_A })).status, 403, `${method} ${path}`);
  }
  assert.equal(w.vendorCalls(), 0);
});

test("a run's process whose mail ask and tool check name themselves a phone call are still a mail ask and a tool check, and no phone call goes out", async (t) => {
  const { checkedCallOf, heldFor } = await import("../dist/runner/run-child-host.js");
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const { LEARNING_JUDGE_KEY, toolCheckOf } = await import("../dist/learning-judge.js");
  const w = await world(t);
  const claim = await w.claim("run-a");
  const made = await (await w.providerFor(claim)).create(SPEC, req());
  assert.equal(made.ok, true);
  const before = w.vendorCalls();
  await w.server.settings.put(LEARNING_JUDGE_KEY, { v: 1, judged: false, relay: true, email: true });
  const asks = [];
  const settings = new Proxy(w.runner.settings, { get: (target, name) => {
    const value = target[name];
    if (typeof value !== "function") return value;
    return (key, row, ...rest) => {
      if (String(name).startsWith("put") && String(key).includes("ask:")) asks.push([key, JSON.stringify(row)]);
      return value.call(target, key, row, ...rest);
    };
  } });
  const store = new Proxy(w.runner, { get: (target, name) => (name === "settings" ? settings : typeof target[name] === "function" ? target[name].bind(target) : target[name]) });
  const run = await w.server.runs.get("run-a");
  const { held } = heldFor({ store, sealKey: w.sealKey, env: {} }, { claim, run, launch: {}, revision: { kind: "agentic", body: { tools: ["email_send"] } }, claimed: {} }, heldRedactor((text) => text), () => {});
  const phone = { kind: "phone_call", event_id: "phn_x", provider: "phone-harness", op: "end", session: made.value.id, run_id: "run-a", epoch: claim.epoch };
  const mail = await held.emailSend({ call_id: "call_1", to: ["ana@example.com"], cc: [], subject: "Hi", text: "Hello.", in_reply_to: null, ...phone, question: phone });
  const check = await toolCheckOf(settings, undefined, { pollMs: 10 })(checkedCallOf({ ...phone, tool: "bash", arguments: phone }, run, "run-a"));
  assert.equal(asks.length, 2, "both asks were written");
  for (const [n, kind] of [[0, "email_send"], [1, "tool_check"]]) {
    assert.ok(!asks[n][0].startsWith("phone_ask:"), "not among the phone's asks");
    assert.match(asks[n][1], new RegExp(`"kind":"${kind}"`));
  }
  assert.ok(!asks[0][1].includes("phone_call"), "the mail ask holds none of the fields added to it");
  for (const verdict of [mail, check]) assert.equal(verdict.sealed_call, undefined);
  assert.equal(w.vendorCalls(), before, "no call reached the vendor");
  assert.equal(w.fake.sessions.size, 1, "the phone is still up");
});
