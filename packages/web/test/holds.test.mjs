// Holds known before a Web is made (serve's, from the runs before: a keyless provider rate-limited or out of quota for
// the whole host) hold its breakers from the start: the tool's, or its key's across both tools, and a call's own breakers
// as well as the Web's. A hold already over is none. Each limit a breaker reads that leaves it holding is handed to
// `onHold`, so serve can hold it for the runs after.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { publicCheck, publicFetch, readPage } from "@parcha/pi-browser";
import * as web from "../dist/index.js";
import { withKeyBreaker } from "../dist/search.js";
import { answers, dailyLimit, firecrawlServer, refusal } from "./fixtures/fake-firecrawl.mjs";
import { capOf } from "./fixtures/fee-cap.mjs";
import { EXA_CANARY, EXA_HITS, exaResults } from "./fixtures/fake-keyed.mjs";
import { network } from "./fixtures/fake-network.mjs";

const PUBLIC = "http://public.example/";
const START = Date.parse("2026-11-24T12:00:00Z");
const MIDNIGHT = Date.parse("2026-11-25T00:00:00Z");
const guardOf = (net) => ({ fetch: (url, options) => publicFetch(url, { lookup: net.lookup, fetchImpl: net.fetchImpl, ...options }), check: (url, options) => publicCheck(url, { lookup: net.lookup, ...options }), html: readPage });
const turns = (receipt) => receipt.tries.map((one) => [one.provider, one.outcome]);
const keyless = (fc, extra = {}) => ({ order: { search: ["firecrawl-keyless"], fetch: ["firecrawl-keyless", "direct"] }, endpoints: { "firecrawl-keyless": fc.url }, guard: guardOf(network()), now: () => START, ...extra });

test("the hold reporter does not install seeds", () => {
  const source = readFileSync(new URL("../src/web.ts", import.meta.url), "utf8");
  const reporter = source.slice(source.indexOf("const watched = "), source.indexOf("const toolBreaker = "));
  assert.match(reporter, /onHold/, "located the report wrapper");
  assert.doesNotMatch(reporter, /seeded|config\.holds|install\(/, "the breaker factory owns installation");
});

test("a fetch hold known at the start: keyless Firecrawl is not asked for a page, and its search is not held", async (t) => {
  const fc = await firecrawlServer(t);
  const w = web.createWeb(keyless(fc, { holds: [{ provider: "firecrawl-keyless", tool: "fetch", kind: "rate", until: START + 60_000 }] }));
  const at = w.destinations();
  assert.deepEqual(at.fetch[0], { id: "firecrawl-keyless", access: "keyless", held: { kind: "rate", until: START + 60_000 } }, "the start line knows it");
  assert.deepEqual(at.search[0], { id: "firecrawl-keyless", access: "keyless" });
  const page = await w.fetch(PUBLIC);
  assert.deepEqual([page.answer.via, page.answer["firecrawl-keyless"]], ["direct", "not tried: rate-limited until 12:01 UTC"]);
  assert.deepEqual(turns(page.receipt), [["firecrawl-keyless", "held"], ["direct", "ok"]]);
  assert.equal(fc.calls("firecrawl_scrape"), 0);
  const found = await w.search({ objective: "widgets" });
  assert.equal(found.answer.provider, "firecrawl-keyless");
});

test("a key hold known at the start holds both tools, on the Web's breakers and on a call's own", async (t) => {
  const fc = await firecrawlServer(t);
  const w = web.createWeb(keyless(fc, { holds: [{ provider: "firecrawl-keyless", tool: "key", kind: "quota", until: MIDNIGHT }] }));
  const at = w.destinations();
  assert.deepEqual([at.search[0].held, at.fetch[0].held], [{ kind: "quota", until: MIDNIGHT }, { kind: "quota", until: MIDNIGHT }]);
  const page = await w.fetch(PUBLIC);
  assert.equal(page.answer["firecrawl-keyless"], "not tried: out of quota until 00:00 UTC");
  for (const options of [{}, { breakers: web.breakers(() => START) }, { breakers: web.breakers(() => START), keyLimits: "web" }]) {
    const found = await w.search({ objective: "widgets" }, options);
    assert.deepEqual(turns(found.receipt), [["firecrawl-keyless", "held"]], JSON.stringify(Object.keys(options)));
  }
  assert.equal(fc.calls("firecrawl_search") + fc.calls("firecrawl_scrape"), 0);
});

test("a re-tripped tool and its key keep separate seeded expiries at a fixed time", async (t) => {
  const fc = await firecrawlServer(t);
  const id = "firecrawl-keyless";
  const now = () => START;
  const own = web.breakers(now);
  const held = [];
  const w = web.createWeb(keyless(fc, {
    now,
    holds: [
      { provider: id, tool: "key", kind: "quota", until: START + 60_000 },
      { provider: id, tool: "search", kind: "rate", until: START + 20_000 },
    ],
    onHold: (hold) => held.push(hold),
  }));
  const found = await w.search({ objective: "widgets" }, { breakers: own });
  assert.deepEqual(turns(found.receipt), [[id, "held"]]);
  const key = own(`${id} key`);
  const tool = own(id);
  assert.deepEqual(key.holding(), { kind: "quota", until: START + 60_000 });
  assert.deepEqual(tool.holding(), { kind: "rate", until: START + 20_000 });

  const pair = withKeyBreaker(tool, key);
  pair.trip({ kind: "rate", retryAfter: 90 });
  assert.deepEqual(key.holding(), { kind: "quota", until: START + 60_000 });
  assert.deepEqual(tool.holding(), { kind: "rate", until: START + 90_000 });
  assert.deepEqual(pair.holding(), tool.holding());
  assert.deepEqual(held, [], "seeding emits no callbacks");
  assert.equal(fc.calls("firecrawl_search"), 0);
});

test("a hold for the Web's life says so; one already over holds nothing", async (t) => {
  const fc = await firecrawlServer(t);
  const endless = web.createWeb(keyless(fc, { holds: [{ provider: "firecrawl-keyless", tool: "fetch", kind: "quota", until: Number.POSITIVE_INFINITY }] }));
  assert.equal((await endless.fetch(PUBLIC)).answer["firecrawl-keyless"], "not tried: out of quota for the rest of this run");
  const over = web.createWeb(keyless(fc, { holds: [{ provider: "firecrawl-keyless", tool: "key", kind: "quota", until: START }] }));
  assert.deepEqual(over.destinations().fetch[0], { id: "firecrawl-keyless", access: "keyless" });
  const page = await over.fetch(PUBLIC);
  assert.equal(page.answer.via, "firecrawl-keyless");
  assert.equal(fc.calls("firecrawl_scrape"), 1);
});

test("onHold: a fetch's rate limit holds the fetch; a daily limit met on a search holds the key, then the search", async (t) => {
  const fc = await firecrawlServer(t, (name) => (name === "firecrawl_scrape" ? refusal("KEYLESS_LIMIT_REACHED", { retryAfter: 30 }) : name === "firecrawl_search" ? dailyLimit("search") : answers(name)));
  const held = [];
  const w = web.createWeb(keyless(fc, { onHold: (hold) => held.push(hold) }));
  await w.fetch(PUBLIC);
  assert.deepEqual(held, [{ provider: "firecrawl-keyless", tool: "fetch", kind: "rate", until: START + 30_000 }]);
  held.length = 0;
  await w.search({ objective: "widgets" }, { breakers: web.breakers(() => START), keyLimits: "web" });
  const until = w.destinations().search[0].held?.until;
  assert.equal(until, MIDNIGHT);
  assert.deepEqual(held, [{ provider: "firecrawl-keyless", tool: "key", kind: "quota", until }, { provider: "firecrawl-keyless", tool: "search", kind: "quota", until }]);
});

test("a success or a failure that meets no limit hands nothing to onHold", async (t) => {
  const fc = await firecrawlServer(t, (name) => (name === "firecrawl_scrape" ? refusal("UPSTREAM_ERROR") : answers(name)));
  const held = [];
  const w = web.createWeb(keyless(fc, { onHold: (hold) => held.push(hold) }));
  await w.search({ objective: "widgets" });
  await w.fetch(PUBLIC);
  assert.deepEqual(held, []);
});

test("finite seeds keep the clock tick between checking and installing them", (t) => {
  let at = START;
  let ticking = true;
  const provider = "firecrawl-keyless";
  const w = web.createWeb(keyless({ url: "http://unused.example/" }, {
    now: () => ticking ? at++ : at,
    holds: [
      { provider, tool: "key", kind: "quota", until: START + 1_000 },
      { provider, tool: "fetch", kind: "rate", until: START + 2_000 },
    ],
  }));
  const trace = [w.destinations()];
  assert.deepEqual([trace[0].search[0].held, trace[0].fetch[0].held], [
    { kind: "quota", until: START + 1_001 },
    { kind: "rate", until: START + 2_001 },
  ]);
  ticking = false;
  for (const elapsed of [999, 1_000, 1_001, 1_002, 2_000, 2_001, 2_002]) {
    at = START + elapsed;
    const { search, fetch } = w.destinations();
    assert.equal(search[0].held?.until, elapsed < 1_001 ? START + 1_001 : undefined);
    assert.equal(fetch[0].held?.until, elapsed < 2_001 ? START + 2_001 : undefined);
    trace.push({ elapsed, search, fetch });
  }
  if (process.env.WEB_HOLD_TRACE) t.diagnostic("hold-trace " + JSON.stringify(trace));
});

test("each lazy breaker takes seeds in order and only once", (t) => {
  let at = START;
  const provider = "firecrawl-keyless";
  const reports = [];
  const holds = [
    { provider, tool: "fetch", kind: "quota", until: START + 1_000 },
    { provider, tool: "fetch", kind: "rate", until: START + 1_000 },
    { provider, tool: "fetch", kind: "rate", until: START + 500 },
    { provider: "parallel", tool: "fetch", kind: "quota", until: Infinity },
  ];
  const w = web.createWeb(keyless({ url: "http://unused.example/" }, {
    now: () => at,
    holds,
    onHold: (hold) => reports.push(hold),
  }));

  // First use sees holds added since construction. Shorter waits do not replace a longer one.
  holds.push({ provider, tool: "fetch", kind: "rate", until: START + 2_000 });
  const first = w.destinations();
  assert.equal(first.search[0].held, undefined);
  assert.deepEqual(first.fetch[0].held, { kind: "rate", until: START + 2_000 });
  holds.push({ provider, tool: "fetch", kind: "quota", until: START + 3_000 });
  at = START + 2_000;
  const next = w.destinations();
  assert.equal(next.fetch[0].held, undefined, "reading a breaker again does not seed it again");
  assert.deepEqual(reports, []);
  if (process.env.WEB_HOLD_TRACE) t.diagnostic("hold-trace " + JSON.stringify({ first, next, reports }));
});

test("supplied breakers are acquired before seeding, then seeded once per object", async (t) => {
  const provider = "firecrawl-keyless";
  const fc = await firecrawlServer(t);
  const now = () => START;
  const steps = [];
  const raw = web.breakers(now);
  const supplied = new Map();
  const breakers = (name) => {
    steps.push(["acquire", name]);
    if (!supplied.has(name)) {
      const breaker = raw(name);
      supplied.set(name, {
        ...breaker,
        trip(limit) {
          steps.push(["trip", name, limit]);
          breaker.trip(limit);
        },
      });
    }
    return supplied.get(name);
  };
  const key = `${provider} key`;
  const w = web.createWeb(keyless(fc, {
    holds: [
      { provider, tool: "key", kind: "quota", until: START + 6_000 },
      { provider, tool: "search", kind: "rate", until: START + 3_000 },
    ],
    onHold: (hold) => steps.push(["report", hold]),
  }));
  for (const objective of ["first", "second"]) {
    assert.deepEqual(turns((await w.search({ objective }, { breakers })).receipt), [[provider, "held"]]);
  }
  assert.deepEqual(steps.slice(0, 4), [
    ["acquire", provider],
    ["acquire", key],
    ["trip", provider, { kind: "rate", retryAfter: 3 }],
    ["trip", key, { kind: "quota", retryAfter: 6 }],
  ]);
  assert.deepEqual(steps.slice(4), [
    ["acquire", provider], ["acquire", key],
    ["acquire", provider], ["acquire", key],
    ["acquire", provider], ["acquire", key],
  ]);
  assert.equal(fc.calls("firecrawl_search"), 0);
  if (process.env.WEB_HOLD_TRACE) t.diagnostic("hold-trace " + JSON.stringify(steps));
});

test("when a supplied factory aliases tool and key, only its first scope seeds the breaker", async (t) => {
  const fc = await firecrawlServer(t);
  const provider = "firecrawl-keyless";
  const alias = web.searchBreaker(() => START);
  const w = web.createWeb(keyless(fc, {
    holds: [
      { provider, tool: "key", kind: "quota", until: START + 60_000 },
      { provider, tool: "search", kind: "rate", until: START + 20_000 },
    ],
  }));
  const found = await w.search({ objective: "widgets" }, { breakers: () => alias });
  assert.deepEqual(turns(found.receipt), [[provider, "held"]]);
  assert.deepEqual(alias.holding(), { kind: "rate", until: START + 20_000 });
  assert.equal(fc.calls("firecrawl_search"), 0);
});

test("a call-local key can also use the Web's own breaker factory", async (t) => {
  const fc = await firecrawlServer(t, (name) => name === "firecrawl_search" ? dailyLimit() : answers(name));
  const w = web.createWeb(keyless(fc));
  await w.search({ objective: "widgets" }, { keyLimits: "call" });
  assert.equal(w.destinations().fetch[0].held, undefined);
  assert.equal((await w.fetch(PUBLIC)).answer.via, "firecrawl-keyless");
  assert.equal(fc.calls("firecrawl_search"), 1);
  assert.equal(fc.calls("firecrawl_scrape"), 1);
});

test("seeds, tool limits and key-wide limits keep their own reports, sends and fees", async (t) => {
  let at = START;
  const trace = [];
  const cap = capOf();
  const provider = "exa";
  const w = web.createWeb({
    order: { search: [provider], fetch: [provider, "direct"] },
    keys: { exa: EXA_CANARY },
    guard: guardOf(network()),
    now: () => at,
    holds: [
      { provider, tool: "key", kind: "quota", until: START + 1_000 },
      { provider, tool: "fetch", kind: "rate", until: START + 2_000 },
    ],
    pay(fee, send) {
      trace.push(["admit", at, fee]);
      return cap.pay(fee, send);
    },
    send: {
      exa: async (url, init) => {
        const path = new URL(url).pathname;
        trace.push(["send", at, path, JSON.parse(init.body)]);
        if (path === "/contents") return new Response("wait", { status: 429, headers: { "retry-after": "3" } });
        if (at === START + 5_000) return new Response("spent", { status: 402 });
        return Response.json(exaResults(EXA_HITS).json);
      },
    },
    onHold(hold) {
      trace.push(["hold", at, { ...hold, until: Number.isFinite(hold.until) ? hold.until : "Infinity" }]);
    },
  });
  const destinations = () => trace.push(["destinations", at, w.destinations()]);
  const record = ({ answer, receipt }) => {
    trace.push(["result", at, receipt.op, answer, turns(receipt), receipt.cost]);
    return turns(receipt);
  };
  destinations();
  assert.deepEqual(record(await w.search({ objective: "held by key" })), [[provider, "held"]]);
  assert.deepEqual(trace.map(([what]) => what), ["destinations", "result"]);

  at = START + 1_000;
  destinations();
  assert.deepEqual(record(await w.search({ objective: "key window ended" })), [[provider, "ok"]]);
  assert.deepEqual(record(await w.fetch(PUBLIC + "?run=seeded")), [[provider, "held"], ["direct", "ok"]]);

  at = START + 2_000;
  assert.equal((await w.fetch(PUBLIC + "?run=rate")).answer.via, "direct");
  destinations();
  assert.equal(w.destinations().search[0].held, undefined, "the extract rate limit belongs to fetch only");
  assert.deepEqual(w.destinations().fetch[0].held, { kind: "rate", until: START + 5_000 });

  at = START + 5_000;
  record(await w.search({ objective: "whole key out" }));
  assert.deepEqual(record(await w.fetch(PUBLIC + "?run=out")), [[provider, "held"], ["direct", "ok"]]);
  assert.deepEqual(trace.filter(([what]) => what === "hold"), [
    ["hold", START + 2_000, { provider, tool: "fetch", kind: "rate", until: START + 5_000 }],
    ["hold", START + 5_000, { provider, tool: "key", kind: "quota", until: "Infinity" }],
    ["hold", START + 5_000, { provider, tool: "search", kind: "quota", until: "Infinity" }],
  ]);
  assert.deepEqual(trace.filter(([what]) => what === "send").map(([, at, path]) => [at, path]), [
    [START + 1_000, "/search"],
    [START + 2_000, "/contents"],
    [START + 5_000, "/search"],
  ]);
  assert.equal(cap.booked.length, 3);
  if (process.env.WEB_HOLD_TRACE) t.diagnostic("hold-trace " + JSON.stringify({ trace, booked: cap.booked }));
});
