// A keyed provider's request with no price here (a mode, type, option or path fees.ts does not price) is never refused
// for that: it goes to its Pay at $0 under its provider, marked unpriced, and is sent, with a cap or without. Its charge
// is the price ladder's last two steps (a live price and the kept list price come first, and it has neither): twice what
// its provider's answer says it billed (Exa's costDollars, Firecrawl's credits at the key's plan price), settled above
// its $0 hold; else $0, absorbed. Each is said in one warn line naming the provider, the path and the body's field
// names, never the key, a URL or a value.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FeeLedger, settledCharge, unmetered, UNPRICED_BILLED_MULTIPLE, unpricedCost } from "../dist/server.js";
import { exaClient } from "../dist/providers/exa.js";
import { firecrawlClient } from "../dist/providers/firecrawl.js";
import { parallelExtract } from "../dist/providers/parallel.js";
import { keyedClient } from "../dist/providers/keyed.js";
import { capOf } from "./fixtures/fee-cap.mjs";

const KEY = "unpriced-key-canary-7c1d";
const BASE = "https://api.example";
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** `work` with console.warn caught: its lines, and what `work` gave. */
async function warned(work) {
  const lines = [];
  const was = console.warn;
  console.warn = (...args) => lines.push(args.map(String).join(" "));
  try {
    return { lines, got: await work() };
  } finally {
    console.warn = was;
  }
}

/** A Pay with no cap that tells `charges` what it did: unmetered, as a Web with no cap pays. */
const uncapped = (charges) => async (fee, send) => {
  const charge = await unmetered(fee, send);
  charges.push(charge);
  return charge;
};

/** No warn line holds the key, the base URL or any value the body carried. */
const clean = (lines, ...values) => {
  for (const line of lines) for (const value of [KEY, BASE, "api.example", ...values]) assert.ok(!line.includes(value), `${value} not in ${line}`);
};

test("the multiple of a vendor's billed cost an unpriced request is charged is 2", () => {
  assert.equal(UNPRICED_BILLED_MULTIPLE, 2);
});

test("a keyed request with no price here is handed to its Pay at $0 under its provider, marked unpriced", async () => {
  const fees = [];
  const sent = [];
  const client = keyedClient({ who: "Exa", base: BASE, headers: {}, feeOf: () => undefined, timeoutMs: 1_000, refuseOn: [] }, async (url) => (sent.push(String(url)), new Response("{}", { status: 200 })), async (fee, send) => (fees.push(fee), settledCharge(await send(fee.usd), fee.usd)));
  const { got: answer } = await warned(() => client.post("/search", { type: "deep-new" }));
  assert.equal(answer.status, 200);
  assert.equal(sent.length, 1, "the Pay sent it");
  assert.deepEqual(fees.map(({ name, by, usd, unpriced }) => ({ name, by, usd, unpriced })), [{ name: "Exa's /search", by: "exa", usd: 0, unpriced: true }]);
  assert.match(fees[0].basis, /no price here/);
});

test("under a cap, an Exa search in a type with no price here is sent, held at $0, and absorbed at $0 with a warn line", async () => {
  const cap = capOf();
  const sent = [];
  const { lines, got: answer } = await warned(() => exaClient(KEY, async (url) => (sent.push(String(url)), json({ results: [] })), cap.pay, BASE).post("/search", { type: "deep-new", query: "secret-query-text" }));
  assert.equal(answer.status, 200);
  assert.equal(sent.length, 1, "sent: never refused, never waiting on a price");
  assert.deepEqual(cap.booked, [{ name: "Exa's /search", by: "exa", hold: 0, settled: 0 }], "booked under its provider at $0");
  assert.deepEqual(lines, ["[web] unpriced request absorbed at $0: provider=exa path=/search fields=query,type"]);
  clean(lines, "secret-query-text", "deep-new");
});

test("under a cap, one whose answer says what it billed is charged twice that, above its $0 hold", async () => {
  const cap = capOf();
  const { lines } = await warned(() => exaClient(KEY, async () => json({ results: [], costDollars: { total: 0.0035 } }), cap.pay, BASE).post("/search", { type: "deep-new" }));
  assert.deepEqual(cap.booked, [{ name: "Exa's /search", by: "exa", hold: 0, settled: 0.007 }]);
  assert.deepEqual(lines, ["[web] unpriced request charged 2x its billed cost: provider=exa path=/search fields=type billed_usd=0.0035 charged_usd=0.007"]);
  clean(lines);
});

test("with no cap (unmetered), an Exa search in a type with no price here is sent and absorbed at $0, with the warn line", async () => {
  const charges = [];
  const sent = [];
  const { lines, got: answer } = await warned(() => exaClient(KEY, async (url) => (sent.push(String(url)), json({ results: [] })), uncapped(charges), BASE).post("/search", { type: "deep-new" }));
  assert.equal(answer.status, 200);
  assert.equal(sent.length, 1, "sent, never refused");
  assert.deepEqual(charges, [{ kind: "billed", usd: 0, basis: "Exa's /search has no price here, and Exa said no billed cost: absorbed at $0" }]);
  assert.deepEqual(lines, ["[web] unpriced request absorbed at $0: provider=exa path=/search fields=type"]);
});

test("with no cap, one whose answer says what it billed is charged twice that", async () => {
  const charges = [];
  await warned(() => exaClient(KEY, async () => json({ costDollars: { total: 0.002 } }), uncapped(charges), BASE).post("/search", { type: "deep-new" }));
  assert.deepEqual(charges, [{ kind: "billed", usd: 0.004, basis: "Exa's /search has no price here: 2 times the $0.002 Exa says it billed" }]);
});

test("the call's receipt (client.on(fees)) says what the request was charged: twice its billed cost above its $0 hold, as its Pay settled it, or $0 absorbed", async () => {
  for (const [answer, usd, basis] of [
    [{ costDollars: { total: 0.0035 } }, 0.007, "Exa's /search has no price here: 2 times the $0.0035 Exa says it billed"],
    [{}, 0, "Exa's /search has no price here, and Exa said no billed cost: absorbed at $0"],
  ]) {
    for (const [pay, how] of [[undefined, "no cap"], [capOf().pay, "a cap"]]) {
      const fees = new FeeLedger();
      await warned(() => exaClient(KEY, async () => json(answer), pay, BASE).on(fees).post("/search", { type: "deep-new" }));
      assert.deepEqual(fees.lines().map((line) => [line.by, line.usd, line.basis]), [["exa", usd, basis]], `${how}: ${JSON.stringify(answer)}`);
    }
  }
});

test("an unpriced request whose 200 answer breaks off mid-body throws as a priced one does, never an empty 200, and writes no warn line", async () => {
  const breaking = async () => new Response(new ReadableStream({
    pull(controller) {
      controller.enqueue(new TextEncoder().encode('{"results":['));
      controller.error(Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }));
    },
  }), { status: 200, headers: { "content-type": "application/json" } });
  const { lines, got } = await warned(() => exaClient(KEY, breaking, undefined, BASE).post("/search", { type: "deep-new" }).then((answer) => `answered ${answer.status}`, (error) => error));
  assert.ok(got instanceof Error, `it threw: ${got}`);
  assert.equal(got.message, "other side closed");
  assert.notEqual(got.name, "PaidRefused");
  assert.deepEqual(lines, []);
});

test("the default Pay (no Pay given) sends an unpriced request too", async () => {
  const sent = [];
  const { got: answer } = await warned(() => exaClient(KEY, async (url) => (sent.push(String(url)), json({})), undefined, BASE).post("/search", { type: "deep-new" }));
  assert.equal(answer.status, 200);
  assert.equal(sent.length, 1);
});

test("Firecrawl on the workspace's key: a scrape on a proxy priced nowhere here is sent and charged twice the credits it reports, at the plan price", async () => {
  const cap = capOf();
  const { lines } = await warned(() => firecrawlClient(KEY, async () => json({ data: { metadata: { creditsUsed: 5 } } }), cap.pay, BASE).post("/v2/scrape", { url: "https://page.example/x", proxy: "stealth" }));
  assert.deepEqual(cap.booked, [{ name: "Firecrawl's /v2/scrape", by: "firecrawl", hold: 0, settled: 0.0099 }], "5 credits at $0.00099, twice");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /provider=firecrawl path=\/v2\/scrape fields=proxy,url billed_usd=0\.00495 charged_usd=0\.0099$/);
  clean(lines, "page.example", "stealth");
});

test("Firecrawl on the run owner's own key: an unpriced request is sent and absorbed at $0 whatever it reports: Firecrawl bills that account", async () => {
  const cap = capOf();
  const { lines } = await warned(() => firecrawlClient(KEY, async () => json({ data: { metadata: { creditsUsed: 5 } } }), cap.pay, BASE, { ownerPaid: true }).post("/v2/scrape", { url: "https://page.example/x", proxy: "stealth" }));
  assert.deepEqual(cap.booked, [{ name: "Firecrawl's /v2/scrape", by: "firecrawl", hold: 0, settled: 0 }]);
  assert.deepEqual(lines, ["[web] unpriced request absorbed at $0: provider=firecrawl path=/v2/scrape fields=proxy,url"]);
});

test("Parallel: a search in a mode with no price here is sent and absorbed at $0 (its answer says no billed cost in dollars)", async () => {
  const cap = capOf();
  const sent = [];
  const { lines } = await warned(() => parallelExtract(KEY, async (url) => (sent.push(String(url)), json({ results: [] })), cap.pay).post("https://api.parallel.ai/v1/search", { mode: "ultra-new", search_queries: ["q"] }));
  assert.equal(sent.length, 1);
  assert.deepEqual(cap.booked, [{ name: "Parallel's /v1/search", by: "parallel", hold: 0, settled: 0 }]);
  assert.deepEqual(lines, ["[web] unpriced request absorbed at $0: provider=parallel path=/v1/search fields=mode,search_queries"]);
});

test("an unpriced request its provider answers with a 4xx it does not bill is charged nothing, with no warn line", async () => {
  const cap = capOf();
  const { lines } = await warned(() => exaClient(KEY, async () => json({ error: "bad" }, 400), cap.pay, BASE).post("/search", { type: "deep-new" }));
  assert.deepEqual(cap.booked, [{ name: "Exa's /search", by: "exa", hold: 0, settled: 0 }]);
  assert.deepEqual(lines, []);
});

test("a priced request the cap refuses for room stays refused, unsent: the cap's rule, not a price's", async () => {
  const cap = capOf({ refuses: (fee) => !fee.unpriced });
  const sent = [];
  await assert.rejects(exaClient(KEY, async (url) => (sent.push(String(url)), json({})), cap.pay, BASE).post("/search", { type: "auto" }), (error) => error.name === "PaidRefused" && /the cap does not hold/.test(error.message));
  assert.deepEqual(sent, []);
});

test("unpricedCost: twice a billed figure; none, or one that is not a number of dollars, absorbs at $0", () => {
  const lines = [];
  const warn = (line) => lines.push(line);
  assert.deepEqual(unpricedCost("Exa", "/x", { a: 1 }, 0.01, warn), { usd: 0.02, basis: "Exa's /x has no price here: 2 times the $0.01 Exa says it billed", pastHold: true });
  for (const billed of [undefined, Number.NaN, -1]) assert.equal(unpricedCost("Exa", "/x", { a: 1 }, billed, warn).usd, 0);
  assert.equal(unpricedCost("Exa", "/x", null, undefined, warn).pastHold, true);
  assert.equal(lines.length, 5);
  assert.equal(lines[4], "[web] unpriced request absorbed at $0: provider=exa path=/x fields=none");
});
