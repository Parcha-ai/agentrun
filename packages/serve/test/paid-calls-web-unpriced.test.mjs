// A web tool's request to an endpoint with no price here, through the real paidRequest on the run's one ledger (the
// kernel cap's paid tool calls, as a claim opens it): never refused for the missing price, under a cap or with none. It
// is held at $0, so it never waits on the cap's room, sent, and settled at twice what its provider's answer says it
// billed, else at $0, booked under that provider either way, with a warn line naming the provider and the request's
// shape (never its key, URL or values). AGENTRUN_ABSORBED_PROVIDERS plays no part. A priced request the cap has no room
// for is still refused: that is the cap's rule, not this one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { exaClient } from "../../web/dist/providers/exa.js";
import { bookedIn, paidRequest } from "../dist/paid-calls.js";
import { paidBookings, withEnv } from "./support.mjs";

const cap = await import("../../run-adapters/dist/kernel/cap/index.js");
const T0 = Date.parse("2026-11-09T04:00:00Z");
const KEY = "exa-key-canary-unpriced";

/** The run's one ledger over `store`, as a claim opens it: its paid calls under a cap of `capUsd`. */
const claimOn = async (store, capUsd) => cap.runCap({ sessions: store, capUsd: () => capUsd, now: () => T0, modelOf: () => undefined }).tools(await store.open(cap.TOOL_SESSION));
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

/** One request to keyed Exa's `path` with `body`, answered `answer`, under call "c1" on a fresh ledger capped at `capUsd`. */
async function posted(t, { path = "/search", body = { query: "widgets", type: "hyper" }, answer = { results: [] }, capUsd = 1 } = {}) {
  withEnv(t, {}, ["AGENTRUN_ABSORBED_PROVIDERS"]);
  const warned = [];
  t.mock.method(console, "warn", (...args) => { warned.push(args.join(" ")); });
  const store = memorySessionStore();
  const paid = await claimOn(store, capUsd);
  const sent = [];
  const client = exaClient(KEY, async (url, init) => (sent.push({ url: String(url), body: JSON.parse(init.body) }), json(answer)), paidRequest, "https://api.example");
  const said = await bookedIn({ call: "c1", paid }, () => client.post(path, body)).then((response) => `answered ${response.status}`, (error) => `${error.name}: ${error.message}`);
  const booked = paidBookings(await store.read(cap.TOOL_SESSION));
  return { said, sent, booked, paid, store, warned: warned.filter((line) => line.startsWith("[web] unpriced")) };
}

test("under a cap, an Exa search of a type with no price here is sent, held at $0 and booked at $0 under exa, with a warn line naming the provider and the request's shape", async (t) => {
  const one = await posted(t);
  assert.equal(one.said, "answered 200");
  assert.deepEqual(one.sent.map((call) => call.body), [{ query: "widgets", type: "hyper" }], "sent as asked");
  assert.deepEqual(one.booked, [
    { kind: "agentrun.tool_started", tool: "Exa's /search", charged_by: "exa", call: "c1", heldUsd: 0 },
    { kind: "agentrun.tool_cost", tool: "Exa's /search", charged_by: "exa", call: "c1", usd: 0 },
  ]);
  near(one.paid.spentUsd(), 0, "this claim's ledger");
  near((await claimOn(one.store, 1)).spentUsd(), 0, "the next claim");
  assert.deepEqual(one.warned, ["[web] unpriced request absorbed at $0: provider=exa path=/search fields=query,type"]);
  assert.ok(!one.warned.some((line) => line.includes(KEY) || line.includes("https://") || line.includes("widgets") || line.includes("hyper")), "no key, URL or value");
});

test("under a cap, one whose answer says what Exa billed settles at twice that, past its $0 hold, on this claim's ledger and the next's", async (t) => {
  const one = await posted(t, { answer: { results: [], costDollars: { total: 0.0035 } } });
  assert.equal(one.said, "answered 200");
  assert.deepEqual(one.booked.map((entry) => [entry.kind, entry.charged_by, entry.heldUsd ?? entry.usd]), [["agentrun.tool_started", "exa", 0], ["agentrun.tool_cost", "exa", 0.007]]);
  near(one.paid.spentUsd(), 0.007, "this claim's ledger");
  near((await claimOn(one.store, 1)).spentUsd(), 0.007, "the next claim");
  assert.deepEqual(one.warned, ["[web] unpriced request charged 2x its billed cost: provider=exa path=/search fields=query,type billed_usd=0.0035 charged_usd=0.007"]);
});

test("a cap with no room left still sends an unpriced request: its $0 hold never waits on the cap; a priced one it has no room for is refused unsent, as before", async (t) => {
  const unpriced = await posted(t, { capUsd: 0 });
  assert.equal(unpriced.said, "answered 200");
  assert.equal(unpriced.sent.length, 1, "sent");
  assert.deepEqual(unpriced.booked.map((entry) => [entry.kind, entry.charged_by, entry.heldUsd ?? entry.usd]), [["agentrun.tool_started", "exa", 0], ["agentrun.tool_cost", "exa", 0]]);

  const priced = await posted(t, { body: { query: "widgets", type: "auto" }, capUsd: 0 });
  assert.match(priced.said, /^PaidRefused: /, priced.said);
  assert.doesNotMatch(priced.said, /no price here/);
  assert.deepEqual(priced.sent, [], "never sent");
  assert.deepEqual(priced.warned, []);
});

test("an endpoint off Exa's price table (/research/v1) is sent too, and a host's AGENTRUN_ABSORBED_PROVIDERS changes nothing on this path", async (t) => {
  const plain = await posted(t, { path: "/research/v1", body: { q: 1 } });
  assert.equal(plain.said, "answered 200");
  assert.deepEqual(plain.booked.map((entry) => [entry.tool, entry.charged_by, entry.heldUsd ?? entry.usd]), [["Exa's /research/v1", "exa", 0], ["Exa's /research/v1", "exa", 0]]);
  process.env.AGENTRUN_ABSORBED_PROVIDERS = "exa";
  const absorbed = await (async () => {
    const store = memorySessionStore();
    const paid = await claimOn(store, 1);
    const client = exaClient(KEY, async () => json({ ok: true }), paidRequest, "https://api.example");
    const answer = await bookedIn({ call: "c1", paid }, () => client.post("/research/v1", { q: 1 }));
    return { status: answer.status, booked: paidBookings(await store.read(cap.TOOL_SESSION)) };
  })();
  assert.deepEqual(absorbed, { status: 200, booked: plain.booked }, "the same booking");
});
