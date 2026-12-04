// Every kind of fee line a web call writes on its receipt, one case each, on fakes alone: each case is a Web on a fake
// provider behind a cap (fee-cap.mjs) and one call, and gives what the call wrote (its receipt's cost), what the cap
// booked, and what the model reads (the answer's text, or the error the call threw). fee-lines.golden.json holds what
// each case gave when it was written; the tests hold every later build to it byte for byte.
import { publicCheck, publicFetch, readPage } from "@parcha/pi-browser";
import { createWeb } from "../../dist/index.js";
import { deciderFrom, searchText, webFetchText } from "../../dist/server.js";
import { exaClient } from "../../dist/providers/exa.js";
import { capOf } from "./fee-cap.mjs";
import { decideWeb, LONG, pagesOf, scoringProvider, TASK } from "./decide-runs.mjs";
import fakeParallel from "./faux-parallel.mjs";
import { network } from "./fake-network.mjs";
import { fakeWeb, PUBLIC } from "./web-runs.mjs";

const START = Date.parse("2026-11-24T12:00:00Z");
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
/** undici's failure of a fetch whose cause has `code`, as Node's fetch rejects it. */
const fetchFailed = (code) => new TypeError("fetch failed", { cause: Object.assign(new Error(`connect ${code}`), { code }) });

const guardOf = () => {
  const net = network();
  return { fetch: (url, options) => publicFetch(url, { lookup: net.lookup, fetchImpl: net.fetchImpl, ...options }), check: (url, options) => publicCheck(url, { lookup: net.lookup, ...options }), html: readPage };
};

/** Parallel's fake, but the request to `path` answered as `answer` says (a status, or a throw). */
const parallelWith = (path, answer) => async (url, init) => {
  if (new URL(String(url)).pathname !== path) return fakeParallel(url, init);
  if (init?.signal?.aborted) throw init.signal.reason;
  return answer();
};
const status = (code) => () => json({ type: "error", error: { ref_id: "ref-1", message: `status ${code}` } }, code);
const throws = (code) => () => {
  throw fetchFailed(code);
};

const EXA_HITS = [
  { id: "https://registry.example/1", url: "https://registry.example/1", title: "Widgets, Inc.", text: "Registered in Delaware.", publishedDate: "2025-01-02" },
  { id: "https://news.example/2", url: "https://news.example/2", title: "Widgets news", text: "Widgets moved.", publishedDate: null },
];
const exaSend = (answer) => async (url, init) => {
  if (init?.signal?.aborted) throw init.signal.reason;
  return answer(new URL(String(url)).pathname, JSON.parse(init.body));
};
const exaWeb = (send, pay) => createWeb({ order: { search: ["exa"], fetch: ["exa"] }, keys: { exa: "exa-key-canary-0f3a" }, send: { exa: send }, guard: guardOf(), now: () => START, ...(pay ? { pay } : {}) });

const CREDIT = 0.00099;
const firecrawlPage = (creditsUsed) => json({ success: true, data: { markdown: "Page text.", metadata: { title: "T", sourceURL: PUBLIC, url: PUBLIC, statusCode: 200, ...(creditsUsed === undefined ? {} : { creditsUsed }) } } });
const firecrawlWeb = (send, pay, extra = {}) => createWeb({ order: { search: ["firecrawl"], fetch: ["firecrawl"] }, keys: { firecrawl: "fc-key-canary-6d2b" }, send: { firecrawl: send }, guard: guardOf(), now: () => START, ...(pay ? { pay } : {}), ...extra });

/** One call under a cap that holds `usd` for a fee with a least (Firecrawl's scrape) and the price for any other. The
 *  case throws unless there was exactly one such fee and the hold was on `side` of it: "below" is a hold the call fits
 *  its request to, "above" one it does not. */
async function heldAgainst(usd, side, options, call) {
  const fees = [];
  const cap = capOf({ ...options, heldOf: (fee) => (fee.least ? (fees.push(fee.usd), usd) : undefined) });
  const out = await outcome(cap, call(cap));
  if (fees.length !== 1 || !(side === "below" ? usd < fees[0] : usd > fees[0])) throw new Error(`a hold of $${usd} is not ${side} the fee: fees with a least ${JSON.stringify(fees)}`);
  return out;
}

/** A decision provider whose every request throws an error with `code`. */
const failingDecider = (code) => deciderFrom({ id: "fake", needs: [], decide: async () => { throw Object.assign(new Error(`decide failed: ${code}`), { code }); } }, { price: { requestUsd: 0.0002 } });

/** A receipt with its clock fields zeroed: each try's ms, the decision record's latency. */
const steady = (receipt) => ({
  ...receipt,
  tries: receipt.tries.map((t) => (t.ms === undefined ? t : { ...t, ms: 0 })),
  ...(typeof receipt.classifier === "object" ? { classifier: { ...receipt.classifier, latency_ms: 0 } } : {}),
});

/** One call's outcome: its receipt (its cost and everything else it stores), the cap's bookings, the model's text, or
 *  the error it threw. */
async function outcome(cap, call) {
  try {
    const { answer, receipt } = await call();
    return { receipt: steady(receipt), booked: cap?.booked ?? null, text: receipt.op === "search" ? searchText(answer) : webFetchText(answer) };
  } catch (error) {
    return { threw: `${error?.name}: ${error?.message}`, booked: cap?.booked ?? null };
  }
}
// No direct fetch after a provider that gave no page: what the direct reader makes of a page may differ from one run to
// the next on a loaded machine, and it books nothing.
const PARALLEL_ONLY = { search: ["parallel"], fetch: ["parallel"] };
const search = (w, options = {}) => () => w.search({ objective: "widgets delaware" }, { n: 3, ...options });
const fetch = (w, options = {}) => () => w.fetch(PUBLIC, options);

/** Each case by name: what it runs. */
export const CASES = {
  // Parallel's search: no cap, a cap that books it, its settle failing, the cap refusing it.
  "parallel search, unmetered": () => outcome(null, search(fakeWeb())),
  "parallel search, booked": (cap = capOf()) => outcome(cap, search(fakeWeb({ pay: cap.pay }))),
  "parallel search, settle failed": (cap = capOf({ settleFails: () => true })) => outcome(cap, search(fakeWeb({ pay: cap.pay }))),
  "parallel search, refused by the cap": (cap = capOf({ refuses: () => true })) => outcome(cap, search(fakeWeb({ pay: cap.pay }))),
  // Parallel's search answered a 4xx (booked at $0), a 408 and a 5xx (booked at the hold).
  "parallel search, 400": (cap = capOf()) => outcome(cap, search(fakeWeb({ pay: cap.pay, send: { parallel: parallelWith("/v1/search", status(400)) } }))),
  "parallel search, 408": (cap = capOf()) => outcome(cap, search(fakeWeb({ pay: cap.pay, send: { parallel: parallelWith("/v1/search", status(408)) } }))),
  "parallel search, 503": (cap = capOf()) => outcome(cap, search(fakeWeb({ pay: cap.pay, send: { parallel: parallelWith("/v1/search", status(503)) } }))),
  "parallel search, 503, settle failed": (cap = capOf({ settleFails: () => true })) => outcome(cap, search(fakeWeb({ pay: cap.pay, send: { parallel: parallelWith("/v1/search", status(503)) } }))),
  // A send that failed after the request may have left (held), and one that never left (unsent: $0).
  "parallel search, reset after it left": (cap = capOf()) => outcome(cap, search(fakeWeb({ pay: cap.pay, send: { parallel: parallelWith("/v1/search", throws("ECONNRESET")) } }))),
  "parallel search, never left": (cap = capOf()) => outcome(cap, search(fakeWeb({ pay: cap.pay, send: { parallel: parallelWith("/v1/search", throws("ENOTFOUND")) } }))),
  "parallel search, never left, unmetered": () => outcome(null, search(fakeWeb({ send: { parallel: parallelWith("/v1/search", throws("ENOTFOUND")) } }))),
  "parallel search, never left, settle failed": (cap = capOf({ settleFails: () => true })) => outcome(cap, search(fakeWeb({ pay: cap.pay, send: { parallel: parallelWith("/v1/search", throws("ECONNREFUSED")) } }))),
  // The call stopped while the cap held it: never sent, $0.
  "parallel search, stopped at its hold": (stop = new AbortController(), cap = capOf({ heldOf: () => void stop.abort(new Error("the call stopped")) })) => outcome(cap, search(fakeWeb({ pay: cap.pay, send: { parallel: parallelWith("/v1/search", status(200)) } }), { signal: stop.signal })),
  // Parallel's extract: booked at the URLs it reports, its settle failing, a 5xx.
  "parallel fetch, booked": (cap = capOf()) => outcome(cap, fetch(fakeWeb({ pay: cap.pay }))),
  "parallel fetch, unmetered": () => outcome(null, fetch(fakeWeb())),
  "parallel fetch, settle failed": (cap = capOf({ settleFails: () => true })) => outcome(cap, fetch(fakeWeb({ pay: cap.pay }))),
  "parallel fetch, 502": (cap = capOf()) => outcome(cap, fetch(fakeWeb({ pay: cap.pay, order: PARALLEL_ONLY, send: { parallel: parallelWith("/v1/extract", status(502)) } }))),
  "parallel fetch, refused by the cap": (cap = capOf({ refuses: () => true })) => outcome(cap, fetch(fakeWeb({ pay: cap.pay, order: PARALLEL_ONLY }))),
  // Exa's client reads no cost from an answer: whatever costDollars says, below its list price or past it, the line and
  // the booking stay at list price. A 4xx, a 5xx.
  "exa search, list price, a lower cost reported": (cap = capOf()) => outcome(cap, search(exaWeb(exaSend(() => json({ requestId: "r1", results: EXA_HITS, costDollars: { total: 0.004 } })), cap.pay))),
  "exa search, unmetered": () => outcome(null, search(exaWeb(exaSend(() => json({ requestId: "r1", results: EXA_HITS, costDollars: { total: 0.004 } }))))),
  "exa search, list price, a lower cost reported, settle failed": (cap = capOf({ settleFails: () => true })) => outcome(cap, search(exaWeb(exaSend(() => json({ requestId: "r1", results: EXA_HITS, costDollars: { total: 0.004 } })), cap.pay))),
  "exa search, list price, a cost past it reported": (cap = capOf()) => outcome(cap, search(exaWeb(exaSend(() => json({ requestId: "r1", results: EXA_HITS, costDollars: { total: 9 } })), cap.pay))),
  "exa search, no cost reported": (cap = capOf()) => outcome(cap, search(exaWeb(exaSend(() => json({ requestId: "r1", results: EXA_HITS })), cap.pay))),
  "exa search, 400": (cap = capOf()) => outcome(cap, search(exaWeb(exaSend(() => json({ error: "bad", tag: "INVALID_REQUEST_BODY" }, 400)), cap.pay))),
  "exa search, 500": (cap = capOf()) => outcome(cap, search(exaWeb(exaSend(() => json({ error: "down" }, 500)), cap.pay))),
  "exa fetch, booked": (cap = capOf()) => outcome(cap, fetch(exaWeb(exaSend(() => json({ requestId: "r2", results: [{ id: PUBLIC, url: PUBLIC, title: "Read by Exa", text: "The page." }], statuses: [{ id: PUBLIC, status: "success", source: "cached" }], costDollars: { total: 0.001 } })), cap.pay))),
  "exa fetch, never left, settle failed": (cap = capOf({ settleFails: () => true })) => outcome(cap, fetch(exaWeb(exaSend(throws("ENOTFOUND")), cap.pay))),
  // Firecrawl's scrape ($0.198, 200 credits) has a least: a hold below it is fitted to (the request asks for no more
  // credits than the hold buys), a hold above it is not; either way it is charged the credits it reported.
  "firecrawl fetch, booked": (cap = capOf()) => outcome(cap, fetch(firecrawlWeb(exaSend(() => firecrawlPage(3)), cap.pay))),
  "firecrawl fetch, held above its fee": () => heldAgainst(1, "above", {}, (cap) => fetch(firecrawlWeb(exaSend(() => firecrawlPage(3)), cap.pay))),
  "firecrawl fetch, held above its fee, settle failed": () => heldAgainst(1, "above", { settleFails: () => true }, (cap) => fetch(firecrawlWeb(exaSend(() => firecrawlPage(3)), cap.pay))),
  "firecrawl fetch, held at less": () => heldAgainst(0.05, "below", {}, (cap) => fetch(firecrawlWeb(exaSend(() => firecrawlPage(3)), cap.pay))),
  "firecrawl fetch, held at less, settle failed": () => heldAgainst(0.05, "below", { settleFails: () => true }, (cap) => fetch(firecrawlWeb(exaSend(() => firecrawlPage(3)), cap.pay))),
  "firecrawl fetch, held at less, no credits reported": () => heldAgainst(0.1, "below", {}, (cap) => fetch(firecrawlWeb(exaSend(() => firecrawlPage()), cap.pay))),
  "firecrawl fetch, a hold that buys none": (cap = capOf({ heldOf: (fee) => (fee.least ? 0 : undefined) })) => outcome(cap, fetch(firecrawlWeb(exaSend(() => firecrawlPage(3)), cap.pay))),
  "firecrawl fetch, a hold that buys none, settle failed": (cap = capOf({ heldOf: (fee) => (fee.least ? 0 : undefined), settleFails: () => true })) => outcome(cap, fetch(firecrawlWeb(exaSend(() => firecrawlPage(3)), cap.pay))),
  "firecrawl fetch, owner paid": (cap = capOf()) => outcome(cap, fetch(firecrawlWeb(exaSend(() => firecrawlPage(3)), cap.pay, { ownerPaid: ["firecrawl"] }))),
  "firecrawl search, booked": (cap = capOf()) => outcome(cap, search(firecrawlWeb(exaSend(() => json({ success: true, data: { web: [{ url: "https://registry.example/1", title: "Widgets, Inc.", description: "Registered in Delaware." }] }, creditsUsed: 2 })), cap.pay))),
  // A decider's sift and a fetch's step and page guard: each request a line after the provider's, at its reported cost.
  "sift, booked": (cap = capOf()) => outcome(cap, search(decideWeb({ pay: cap.pay }), { n: 4, task: TASK })),
  "sift, unmetered": () => outcome(null, search(decideWeb(), { n: 4, task: TASK })),
  "sift, settle failed": (cap = capOf({ settleFails: (fee) => fee.by === "fake" })) => outcome(cap, search(decideWeb({ pay: cap.pay }), { n: 4, task: TASK })),
  "sift, cost past its hold": (cap = capOf()) => outcome(cap, search(decideWeb({ pay: cap.pay, decider: deciderFrom({ ...scoringProvider().provider, decide: async (request, ctx) => ({ ...(await scoringProvider().provider.decide(request, ctx)), cost_usd: 0.5, cost_basis: "reported" }) }, { price: { requestUsd: 0.0002 } }) }), { n: 4, task: TASK })),
  "sift, no cost reported": (cap = capOf()) => outcome(cap, search(decideWeb({ pay: cap.pay, decider: deciderFrom({ ...scoringProvider().provider, decide: async (request, ctx) => ({ ...(await scoringProvider().provider.decide(request, ctx)), cost_usd: null, cost_basis: "unknown" }) }, { price: { requestUsd: 0.0002 } }) }), { n: 4, task: TASK })),
  "sift, no cost reported, settle failed": (cap = capOf({ settleFails: (fee) => fee.by === "fake" })) => outcome(cap, search(decideWeb({ pay: cap.pay, decider: deciderFrom({ ...scoringProvider().provider, decide: async (request, ctx) => ({ ...(await scoringProvider().provider.decide(request, ctx)), cost_usd: null, cost_basis: "unknown" }) }, { price: { requestUsd: 0.0002 } }) }), { n: 4, task: TASK })),
  "sift, unbilled": (cap = capOf()) => outcome(cap, search(decideWeb({ pay: cap.pay, decider: failingDecider("invalid_request") }), { n: 4, task: TASK })),
  "sift, unbilled, settle failed": (cap = capOf({ settleFails: (fee) => fee.by === "fake" })) => outcome(cap, search(decideWeb({ pay: cap.pay, decider: failingDecider("invalid_request") }), { n: 4, task: TASK })),
  "sift, failed after it left": (cap = capOf()) => outcome(cap, search(decideWeb({ pay: cap.pay, decider: failingDecider("upstream") }), { n: 4, task: TASK })),
  "sift, refused by the cap": (cap = capOf({ refuses: (fee) => fee.by === "fake" })) => outcome(cap, search(decideWeb({ pay: cap.pay }), { n: 4, task: TASK })),
  "fetch step and page guard, booked": (cap = capOf()) => outcome(cap, fetch(decideWeb({ pay: cap.pay, pageGuard: true }), { find: TASK })),
  "fetch step and page guard, settle failed": (cap = capOf({ settleFails: (fee) => fee.by === "fake" })) => outcome(cap, fetch(decideWeb({ pay: cap.pay, pageGuard: true }), { find: TASK })),
  "fetch step and page guard, unbilled": (cap = capOf()) => outcome(cap, fetch(decideWeb({ pay: cap.pay, pageGuard: true, decider: failingDecider("rate_limited") }), { find: TASK })),
  "fetch step, looking for": (cap = capOf()) => outcome(cap, fetch(decideWeb({ pay: cap.pay, send: { parallel: pagesOf(LONG) } }), { find: "the registry entry" })),
};

/** A request to an endpoint with no price here, straight to Exa's client: sent at $0 under its provider where the host
 *  pays that provider itself, refused unsent where it does not, and refused by a Web with no cap. */
export const UNPRICED = {
  absorbed: async (cap = capOf({ absorbs: (fee) => fee.by === "exa" })) => {
    const answer = await exaClient("exa-key-canary-0f3a", async () => json({ ok: true }), cap.pay, "https://api.example").post("/research/v1", { q: 1 });
    return { status: answer.status, booked: cap.booked };
  },
  "not absorbed": async (cap = capOf()) => {
    const said = await exaClient("exa-key-canary-0f3a", async () => json({ ok: true }), cap.pay, "https://api.example").post("/research/v1", { q: 1 }).then((answer) => `answered ${answer.status}`, (error) => `${error.name}: ${error.message}`);
    return { said, booked: cap.booked };
  },
  unmetered: async () => ({ said: await exaClient("exa-key-canary-0f3a", async () => json({ ok: true }), undefined, "https://api.example").post("/research/v1", { q: 1 }).then((answer) => `answered ${answer.status}`, (error) => `${error.name}: ${error.message}`) }),
};

/** Every case's outcome, by name. */
export async function feeLines() {
  const out = {};
  for (const [name, run] of Object.entries(CASES)) out[name] = await run();
  for (const [name, run] of Object.entries(UNPRICED)) out[`unpriced, ${name}`] = await run();
  return out;
}
