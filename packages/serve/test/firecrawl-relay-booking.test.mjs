// What a run's keyed Firecrawl through the host's relay is booked at, by the kind of web token it carries: a platform
// token (fwp1, the host's own Firecrawl key) is booked as any keyed provider the host pays for, Firecrawl's credits at
// its plan price under `firecrawl` (a search 2 credits, a scrape 1); the run owner's own token (fwt1, Firecrawl bills
// that account) at $0. The relay is a local fake HTTP server that answers as Firecrawl does and reports the credits each
// call used; the network the scrape's URL is checked on is a table (fixtures/fake-network.mjs); tokens are made at run
// time, never real.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { FIRECRAWL_CREDIT_USD, FIRECRAWL_SCRAPE_CREDITS, FIRECRAWL_SEARCH_CREDITS } from "@parcha/agentrun-web/server";
import { bookedIn } from "../dist/paid-calls.js";
import { planeFor, TOOL_PLANE_ENV } from "../dist/tool-plane.js";
import { fetchFor } from "../dist/web-fetch.js";
import { FIRECRAWL_PROXY_BASE_ENV } from "../dist/web-run.js";
import { webSearchTool } from "../dist/web-search.js";
import { network } from "./fixtures/fake-network.mjs";

const PATH = "/firecrawl-relay";
const ROUTE = "c-route-1234";
const PUBLIC = "http://public.example/";
/** A web token of `kind` as a host's backend mints one per turn: <kind>.<route>.<generation>.<expiry>.<job id>.<signature>. */
const tokenOf = (kind) => [kind, ROUTE, "3", String(Math.floor(Date.now() / 1000) + 3600), randomBytes(16).toString("hex"), randomBytes(32).toString("base64url").slice(0, 43)].join(".");
/** In millionths of a dollar, so a product of prices reads as the price. */
const micro = (usd) => Math.round(usd * 1e6) / 1e6;

/** A fake relay below PATH: a search answers two results and reports 2 credits, a scrape the page and 1 credit; every
 *  request kept. */
async function fakeRelay(t) {
  const got = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    // A request outside PATH is none of a run's: a probe of the port by some other process on the machine, never counted.
    if (!req.url.startsWith(`${PATH}/`)) return void res.writeHead(404, { "content-type": "application/json" }).end("{}");
    const body = raw ? JSON.parse(raw) : {};
    got.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    const json = (value) => void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.method === "POST" && req.url === `${PATH}/r/${ROUTE}/op/firecrawl_search`) {
      return json({ success: true, creditsUsed: FIRECRAWL_SEARCH_CREDITS, data: { web: [{ url: "https://first.example/widgets", title: "Widgets", description: "All about widgets." }, { url: "https://second.example/", title: "More", description: "More widgets." }] } });
    }
    if (req.method === "POST" && req.url === `${PATH}/r/${ROUTE}/op/firecrawl_scrape`) {
      return json({ success: true, data: { markdown: "# Read through the relay", metadata: { title: "Relayed", sourceURL: body.url, url: body.url, statusCode: 200, creditsUsed: FIRECRAWL_SCRAPE_CREDITS } } });
    }
    res.writeHead(404, { "content-type": "application/json" }).end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { base: `http://127.0.0.1:${server.address().port}${PATH}`, got };
}

/** A run's env as its claim hands it with both web tools on Firecrawl, its key `token` and the relay's base. */
function runEnv(base, token) {
  const plane = planeFor({ FIRECRAWL_API_KEY: token }, { tools: ["web_search", "web_fetch"] }, {});
  return { [TOOL_PLANE_ENV]: JSON.stringify(plane), FIRECRAWL_API_KEY: token, [FIRECRAWL_PROXY_BASE_ENV]: base };
}

/** A ledger that admits every paid step and keeps what it was asked and what each was settled at. */
function ledger(call) {
  const admitted = [];
  const settled = [];
  return { admitted, settled, booked: { call, paid: { admit: async (request) => void admitted.push(request), settle: async (...args) => void settled.push(args) } } };
}

/** A search and a page read on `token` through the relay, each in a call of its own: what each booked, and what the
 *  relay heard. */
async function searchAndRead(t, kind) {
  const relay = await fakeRelay(t);
  const token = tokenOf(kind);
  const env = runEnv(relay.base, token);
  const search = ledger("call-search");
  const result = await bookedIn(search.booked, () => webSearchTool(env).execute({ query: "widgets" }, { callId: "call-search" }, {}));
  const found = JSON.parse(result.output[0].text.split("\n")[0]);
  const read = ledger("call-read");
  const page = await bookedIn(read.booked, () => fetchFor(env, PUBLIC, network()));
  return { relay, token, found, page, search, read };
}

/** The usd a settle was given: paidStep's settle(id, usd, ...). */
const settledUsd = (settled) => settled.map((args) => args.find((arg) => typeof arg === "number"));

test("a platform token (fwp1): the search and the page read go through the relay on the token, each booked under firecrawl at the credits Firecrawl reported, at its plan price: a search 2 credits, a scrape 1", async (t) => {
  const { relay, token, found, page, search, read } = await searchAndRead(t, "fwp1");
  assert.equal(found.provider, "firecrawl", JSON.stringify(found));
  assert.deepEqual([page.via, page.ok], ["firecrawl", true], JSON.stringify(page));
  assert.deepEqual(relay.got.map((one) => [one.method, one.url, one.authorization]), [
    ["POST", `${PATH}/r/${ROUTE}/op/firecrawl_search`, `Bearer ${token}`],
    ["POST", `${PATH}/r/${ROUTE}/op/firecrawl_scrape`, `Bearer ${token}`],
  ]);
  assert.deepEqual(search.admitted.map((one) => [one.chargedBy, micro(one.holdUsd)]), [["firecrawl", micro(FIRECRAWL_SEARCH_CREDITS * FIRECRAWL_CREDIT_USD)]], JSON.stringify(search.admitted));
  assert.deepEqual(settledUsd(search.settled).map(micro), [micro(FIRECRAWL_SEARCH_CREDITS * FIRECRAWL_CREDIT_USD)], JSON.stringify(search.settled));
  assert.deepEqual(read.admitted.map((one) => one.chargedBy), ["firecrawl"], JSON.stringify(read.admitted));
  assert.ok(read.admitted[0].holdUsd > 0, `the scrape is held at a price: ${JSON.stringify(read.admitted)}`);
  assert.deepEqual(settledUsd(read.settled).map(micro), [micro(FIRECRAWL_SCRAPE_CREDITS * FIRECRAWL_CREDIT_USD)], JSON.stringify(read.settled));
  assert.ok(!JSON.stringify([found, page]).includes(token), "the token never reaches the model");
});

test("the run owner's own token (fwt1): the same calls through the relay, each booked $0 under firecrawl", async (t) => {
  const { relay, found, page, search, read } = await searchAndRead(t, "fwt1");
  assert.equal(found.provider, "firecrawl", JSON.stringify(found));
  assert.deepEqual([page.via, page.ok], ["firecrawl", true], JSON.stringify(page));
  assert.equal(relay.got.length, 2);
  assert.deepEqual([...search.admitted, ...read.admitted].map((one) => [one.chargedBy, one.holdUsd]), [["firecrawl", 0], ["firecrawl", 0]]);
  assert.deepEqual(settledUsd([...search.settled, ...read.settled]), [0, 0]);
});
