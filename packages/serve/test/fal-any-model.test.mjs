// On the model gateway, a run's fal tool makes a job of any model fal's catalog has as one this server can price, the
// agent's list or not: the model a search found is looked up by its id in fal's catalog (falFind: falCatalogModel and
// offerOf), then priced as any model is there, at fal's price for its input (or the operator's price where its list names
// one), and a job whose price can't be worked out is refused unsent. A model fal's catalog doesn't have, one it has that
// serve can't price, or a catalog that can't be read, is refused in words, nothing sent. Direct, on the server's own fal
// key, only the agent's models make jobs.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bookedIn } from "../dist/paid-calls.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { FAL_PRICING_PATH, falDescription, falFind, falJob } from "../dist/fal-gateway.js";
import { FAL_CATALOG, forgetFalCatalog, PAGE } from "../dist/fal-catalog.js";

const KEY = "sk-run-key-any";
const MODEL = "fal-ai/flux/schnell";
const REQ = "6d1e3f40-2b5c-4e7d-9f80-a1b2c3d4e5f6";
const SIZED = { prompt: "a red bicycle", image_size: "square_hd" };
let bases = 0;
const baseOf = () => `https://gw-any-${(bases += 1)}.example`;
const json = (body, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const lookup = (id) => `${FAL_CATALOG}?limit=${PAGE}&endpoint_id=${encodeURIComponent(id)}`;
const entry = (id, category = "text-to-image") => ({ endpoint_id: id, metadata: { display_name: id, category } });

/** A recording fetch over `routes` (method and URL), any other answered 404. */
function net(routes) {
  const calls = [];
  const fetch = async (input, init = {}) => {
    const key = `${init.method ?? "GET"} ${String(input)}`;
    calls.push(key);
    const answer = routes[key];
    return answer ? answer() : new Response(JSON.stringify({ detail: "no such route" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  return { calls, fetch };
}
/** The gateway's routes for one taken job of MODEL that completes with no output file, at $0.003 a megapixel. */
const taken = (base) => ({
  [`GET ${base}${FAL_PRICING_PATH}?endpoint_id=${encodeURIComponent(MODEL)}`]: json({ prices: [{ endpoint_id: MODEL, unit_price: 0.003, unit: "megapixels", currency: "USD" }], next_cursor: null, has_more: false }),
  [`POST ${base}/fal-submit/${MODEL}`]: json({ request_id: REQ }),
  [`GET ${base}/fal-requests/fal-ai/flux/requests/${REQ}/status`]: json({ status: "COMPLETED" }),
  [`GET ${base}/fal-requests/fal-ai/flux/requests/${REQ}`]: json({ seed: 1 }),
});
function ledger() {
  const admits = [];
  return { admits, paid: { admit: async (request) => (admits.push(request), {}), settle: async () => {} } };
}
const work = () => localWorkspace(mkdtempSync(join(tmpdir(), "fal-any-")));
function job(base, gw, { models = [], find, route, input = SIZED } = {}) {
  const book = ledger();
  // fal's OpenAPI read offline with no default size, so an unsized job is refused rather than quoted again over the network.
  const lengths = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "states no default for its input's image_size" }) };
  const deps = { base, key: () => KEY, wait: async () => {}, fetch: gw.fetch, work: work(), models, lengths, ...(find ? { find } : {}), ...(route ? { route } : {}) };
  return { book, answer: bookedIn({ call: "call-1", paid: book.paid }, () => falJob({ model: MODEL, input }, deps)) };
}
const near = (a, b) => typeof a === "number" && Math.abs(a - b) < 1e-9;

test("gateway: a model the agent does not list makes a job where fal's catalog has it as one serve can price, at fal's price for its input", async () => {
  const base = baseOf();
  const gw = net(taken(base));
  const asked = [];
  const { book, answer } = job(base, gw, { find: async (model) => (asked.push(model), { found: true }) });
  const done = await answer;
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.deepEqual(asked, [MODEL], "looked up once, by its id");
  // square_hd is 1024x1024, one fal megapixel, at $0.003: the price any unlisted model is held at on the gateway.
  assert.ok(near(book.admits[0]?.holdUsd, 0.003), `held at fal's price for its input: ${book.admits[0]?.holdUsd}`);
  assert.ok(gw.calls.includes(`POST ${base}/fal-submit/${MODEL}`));
});

test("gateway: a model the catalog does not offer is refused in words, nothing sent or booked", async () => {
  const base = baseOf();
  const gw = net(taken(base));
  const { book, answer } = job(base, gw, { models: ["fal-ai/flux/dev"], find: async () => ({ why: "fal's catalog has no such model" }) });
  const done = await answer;
  assert.equal(done.ok, false);
  assert.equal(done.refused, "refused: fal-ai/flux/schnell is not one of this agent's fal models, and fal's catalog has no such model. Search fal's catalog ({ search }) for a model this server can price. Nothing was sent.");
  assert.deepEqual(gw.calls, [], "no price read, no submit");
  assert.equal(book.admits.length, 0);
});

test("gateway: a model found that can't be priced from its input is still refused unsent by the pricer", async () => {
  const base = baseOf();
  const gw = net(taken(base));
  const { book, answer } = job(base, gw, { find: async () => ({ found: true }), input: { prompt: "a cat" } });
  const done = await answer;
  assert.equal(done.ok, false);
  assert.match(done.refused, /could not be worked out/);
  assert.ok(!gw.calls.some((call) => call.startsWith("POST ")), "nothing submitted");
  assert.equal(book.admits.length, 0);
});

test("direct: only the agent's models make jobs, and the catalog is never asked", async () => {
  const gw = net({});
  let asked = 0;
  const { answer } = job("https://queue.fal.run", gw, { route: "direct", find: async () => ((asked += 1), { found: true }) });
  const done = await answer;
  assert.equal(done.ok, false);
  assert.match(done.refused, /this agent lists no fal models/);
  assert.equal(asked, 0);
});

test("falFind looks a model up in fal's catalog by its id: found, not found, not priceable, unreadable", async () => {
  const video = "acme/some-video/text-to-video";
  const routes = {
    [`GET ${lookup(MODEL)}`]: json({ models: [entry(MODEL)], has_more: false }),
    [`GET ${lookup("acme/missing")}`]: json({ error: { type: "not_found", message: "Endpoint(s) not found" } }, 404),
    [`GET ${lookup(video)}`]: json({ models: [entry(video, "text-to-video")], has_more: false }),
    [`GET ${lookup("acme/broken")}`]: json({ detail: "boom" }, 500),
  };
  const gw = net(routes);
  const was = globalThis.fetch;
  globalThis.fetch = gw.fetch;
  forgetFalCatalog();
  try {
    assert.deepEqual(await falFind(MODEL), { found: true });
    assert.deepEqual(await falFind("acme/missing"), { why: "fal's catalog has no such model" });
    assert.match((await falFind(video)).why, /can't price its jobs/);
    assert.match((await falFind("acme/broken")).why, /^fal's catalog could not be read to look it up \(fal's model catalog answered 500/);
    // A lookup is kept as a catalog page is: asked again, fal is not.
    const before = gw.calls.length;
    assert.deepEqual(await falFind(MODEL), { found: true });
    assert.equal(gw.calls.length, before);
  } finally {
    globalThis.fetch = was;
    forgetFalCatalog();
  }
});

test("the tool tells the model a found model makes a job on the gateway, and only a listed one direct", () => {
  assert.match(falDescription([], "gateway"), /any model a search finds makes a job, priced as the ones below are/);
  assert.match(falDescription([], "gateway"), /none listed: search fal's catalog for a model to use/);
  assert.match(falDescription([], "direct"), /a model found makes a job only once this agent's fal models name it/);
  assert.match(falDescription([], "direct"), /none: this agent lists no fal models, so every call is refused/);
});

test("gateway: a job made before of a model the agent does not list is collected by its request_id with no catalog lookup", async () => {
  const base = baseOf();
  const gw = net(taken(base));
  let asked = 0;
  const book = ledger();
  const deps = { base, key: () => KEY, wait: async () => {}, fetch: gw.fetch, work: work(), models: [], find: async () => ((asked += 1), { why: "fal's catalog could not be read to look it up (busy)" }) };
  const done = await bookedIn({ call: "call-1", paid: book.paid }, () => falJob({ model: MODEL, request_id: REQ }, deps));
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(asked, 0, "the catalog is not asked to collect a paid job");
  assert.equal(book.admits.length, 0, "collecting books nothing");
  assert.ok(!gw.calls.some((call) => call.startsWith("POST ")), "nothing submitted");
});
