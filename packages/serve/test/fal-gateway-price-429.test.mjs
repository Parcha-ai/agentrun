// fal's pricing API limits an account's price reads (429). A 429 through the model gateway is kept per endpoint for its
// Retry-After (30 s when it names none, at most 120 s): while kept, no read of that endpoint's price is sent, and a job is
// answered at once as rate-limited, so it goes on as any job whose price could not be read (sent unpriced, booked at the
// gateway's charge). A short Retry-After (2 s or less) is waited out and the read asked exactly once more. Jobs asked
// together share one read.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bookedIn } from "../dist/paid-calls.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { FAL_COST_HEADER, FAL_PRICING_PATH, FAL_UNPRICED_HOLD_USD, falJob, forgetGatewayPrices, retryAfterOf } from "../dist/fal-gateway.js";

const KEY = "sk-run-key-429";
const MODEL = "fal-ai/flux/schnell";
const REQ = "6d1e3f4a-2b5c-4e7d-9f8a-9b0c1d2e3f4a";
let bases = 0;
const baseOf = () => `https://gw-429-${(bases += 1)}.example`;
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const pricing = (base) => `${base}${FAL_PRICING_PATH}?endpoint_id=${encodeURIComponent(MODEL)}`;
const PRICE = { prices: [{ endpoint_id: MODEL, unit_price: 0.003, unit: "megapixels", currency: "USD" }] };
const TOO_MANY = (retryAfter) => () => json({ error: "Too Many Requests", message: "Rate limit exceeded" }, 429, retryAfter === undefined ? {} : { "retry-after": retryAfter });

/** A gateway whose price reads answer `reads` in turn (the last one repeated), counting them, and whose submits take the
 *  job and state `cost`. */
function gateway(base, reads, cost = "0.0125") {
  let hits = 0;
  const fetch = async (input, init = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    if (method === "GET" && url === pricing(base)) {
      const answer = reads[Math.min(hits, reads.length - 1)];
      hits += 1;
      return answer();
    }
    if (method === "POST" && url === `${base}/fal-submit/${MODEL}`) return json({ request_id: REQ }, 200, { [FAL_COST_HEADER]: cost });
    if (url === `${base}/fal-requests/fal-ai/flux/requests/${REQ}/status`) return json({ status: "COMPLETED" });
    if (url === `${base}/fal-requests/fal-ai/flux/requests/${REQ}`) return json({ seed: 7 });
    return json({ detail: "no such route" }, 404);
  };
  return { fetch, hits: () => hits };
}
function ledger() {
  const admits = [];
  const settles = [];
  return { admits, settles, paid: { admit: async (request) => (admits.push(request), {}), settle: async (id, usd) => void settles.push(usd) } };
}
const NO_DEFAULT = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "states no default for its input's image_size" }), worstFor: async () => ({ why: "is not read in this test" }) };
function job(book, base, fetch, { waits = [], now, signal } = {}) {
  const deps = { base, key: () => KEY, wait: async (ms) => void waits.push(ms), fetch, work: localWorkspace(mkdtempSync(join(tmpdir(), "fal-429-"))), models: [MODEL], lengths: NO_DEFAULT, estimate: true, ...(now ? { now } : {}), ...(signal ? { signal } : {}) };
  return bookedIn({ call: "call-1", paid: book.paid }, () => falJob({ model: MODEL, input: { prompt: "a zebra", image_size: "square_hd" } }, deps));
}

test("a burst of jobs after a 429 with a long Retry-After reads the price once, and every job is sent unpriced and booked at the gateway's charge", async () => {
  forgetGatewayPrices();
  const base = baseOf();
  const gw = gateway(base, [TOO_MANY("30")]);
  const books = [1, 2, 3, 4, 5].map(() => ledger());
  const waits = [];
  const answers = await Promise.all(books.map((book) => job(book, base, gw.fetch, { waits })));
  assert.ok(gw.hits() <= 2, `at most the first read and one retry, not ${gw.hits()}`);
  assert.equal(gw.hits(), 1, "a Retry-After past 2 s is not waited out, and the jobs share the one read");
  assert.deepEqual(waits, [], "nothing waited for");
  for (const [n, answer] of answers.entries()) {
    assert.equal(answer.ok, true, `${n}: ${JSON.stringify(answer)}`);
    assert.equal(books[n].admits[0].holdUsd, FAL_UNPRICED_HOLD_USD, `${n}: sent unpriced`);
    assert.match(books[n].admits[0].basis, /429: fal is rate-limiting price reads, retry after \d+s/);
    assert.deepEqual(books[n].settles, [0.0125], `${n}: booked at the gateway's charge`);
  }
  // A later job while the 429 is kept sends no read either.
  const later = ledger();
  assert.equal((await job(later, base, gw.fetch)).ok, true);
  assert.equal(gw.hits(), 1, "kept for its Retry-After");
});

test("a 429 with a Retry-After of 1 s is waited out and asked once more: a price the retry reads is used", async () => {
  forgetGatewayPrices();
  const base = baseOf();
  const gw = gateway(base, [TOO_MANY("1"), () => json(PRICE)]);
  const book = ledger();
  const waits = [];
  const answer = await job(book, base, gw.fetch, { waits });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(gw.hits(), 2, "the read and one retry");
  assert.deepEqual(waits.filter((ms) => ms === 1000), [1000], `waited its Retry-After: ${JSON.stringify(waits)}`);
  assert.ok(Math.abs(book.admits[0].holdUsd - 0.003) < 1e-9, `priced from the retry: ${book.admits[0].holdUsd}`);
});

test("a short Retry-After whose retry is a 429 again is kept, never asked a third time; one with no Retry-After is kept 30 s; the most kept is 120 s, the least 5 s", async () => {
  for (const [retryAfter, keptS, hits] of [["2", 5, 2], ["0", 5, 2], [undefined, 30, 1], ["600", 120, 1]]) {
    forgetGatewayPrices();
    const base = baseOf();
    const gw = gateway(base, [TOO_MANY(retryAfter)]);
    let clock = 1_000_000;
    const now = () => clock;
    const book = ledger();
    await job(book, base, gw.fetch, { now });
    assert.equal(gw.hits(), hits, `${retryAfter}: reads`);
    assert.match(book.admits[0].basis, new RegExp(`retry after ${keptS}s`), `${retryAfter}: ${book.admits[0].basis}`);
    clock += keptS * 1000 - 1;
    await job(ledger(), base, gw.fetch, { now });
    assert.equal(gw.hits(), hits, `${retryAfter}: still kept just before ${keptS}s`);
    clock += 1;
    await job(ledger(), base, gw.fetch, { now });
    assert.ok(gw.hits() > hits, `${retryAfter}: read again once ${keptS}s passed`);
  }
});

test("another error is asked once more at once, as before", async () => {
  forgetGatewayPrices();
  const base = baseOf();
  const gw = gateway(base, [() => json({ error: { message: "upstream down" } }, 500), () => json(PRICE)]);
  const book = ledger();
  const answer = await job(book, base, gw.fetch);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(gw.hits(), 2);
  assert.ok(Math.abs(book.admits[0].holdUsd - 0.003) < 1e-9);
});

test("Retry-After reads as delay-seconds or an HTTP-date", () => {
  const now = Date.parse("2026-12-11T18:00:00Z");
  assert.equal(retryAfterOf("30", now), 30);
  assert.equal(retryAfterOf(" 0 ", now), 0);
  assert.equal(retryAfterOf("Fri, 11 Dec 2026 18:00:45 GMT", now), 45);
  assert.equal(retryAfterOf("Fri, 11 Dec 2026 17:59:00 GMT", now), 0);
  for (const bad of [null, "", "soon", "-5", "1.5"]) assert.equal(retryAfterOf(bad, now), undefined, String(bad));
});

test("a 429 with Retry-After 0, twice, costs one job two price reads, not four: the job's later asks find it kept", async () => {
  forgetGatewayPrices();
  const base = baseOf();
  const gw = gateway(base, [TOO_MANY("0")]);
  const book = ledger();
  const answer = await job(book, base, gw.fetch);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(gw.hits(), 2, "the read and its one retry");
});

test("a 429 whose body is cut is kept for its Retry-After all the same", async () => {
  forgetGatewayPrices();
  const base = baseOf();
  const cut = () => new Response(new ReadableStream({ start(controller) { controller.error(new Error("connection reset")); } }), { status: 429, headers: { "retry-after": "30" } });
  const gw = gateway(base, [cut]);
  const first = ledger();
  assert.equal((await job(first, base, gw.fetch)).ok, true);
  assert.equal(gw.hits(), 1, "not asked again at once");
  assert.match(first.admits[0].basis, /retry after 30s/);
  await job(ledger(), base, gw.fetch);
  assert.equal(gw.hits(), 1, "a later job reads nothing while it is kept");
});

test("a job that stops while it waits on another job's price read stops waiting; the read goes on for the first", async () => {
  forgetGatewayPrices();
  const base = baseOf();
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const gw = gateway(base, [() => held.then(() => json(PRICE))]);
  const firstBook = ledger();
  const first = job(firstBook, base, gw.fetch);
  await new Promise((resolve) => setImmediate(resolve));
  const stop = new AbortController();
  const second = job(ledger(), base, gw.fetch, { signal: stop.signal });
  await new Promise((resolve) => setImmediate(resolve));
  stop.abort();
  const settled = await Promise.race([second.then(() => "stopped"), new Promise((resolve) => setTimeout(() => resolve("still waiting"), 500))]);
  assert.equal(settled, "stopped", "the stopped job does not wait for the read");
  release();
  const answer = await first;
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.ok(Math.abs(firstBook.admits[0].holdUsd - 0.003) < 1e-9, "the first job is priced from the read");
  assert.equal(gw.hits(), 1);
});
