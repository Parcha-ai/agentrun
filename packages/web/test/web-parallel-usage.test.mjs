// What a keyed Parallel extract is charged: the URLs Parallel's own `usage` says it billed, at its list price ($1 per
// 1,000 URLs), never above the hold. Parallel bills no URL it lists in `errors`: for one, its answer is a 200 with no
// results, the URL in `errors` and an empty `usage`. Charged the list price for it anyway, a fetch that read nothing
// was booked to the customer (a PDF Parallel could not read, then refused by the direct fetch). A 200 whose `usage` is
// absent, or says anything this server can't be sure of, is charged the hold, as before: an unknown is never free.
// A search is charged as before. Parallel is a fake send; the key is a canary.
import assert from "node:assert/strict";
import { test } from "node:test";
import { publicCheck, publicFetch, readPage } from "@parcha/pi-browser";
import * as web from "./fixtures/web-entries.mjs";
import { network } from "./fixtures/fake-network.mjs";

const PUBLIC = "http://public.example/report.pdf";
const LIST = 0.001;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
/** Parallel's extract answer for `url`: a page read (`text`), or the URL in `errors`, with `usage` as given (omitted
 *  when undefined). */
const extracted = (url, { text, usage }) => json({
  extract_id: "extract_canary",
  results: text === undefined ? [] : [{ url, title: "Report", full_content: text }],
  errors: text === undefined ? [{ url, error_type: "fetch_error", http_status_code: 200, content: null }] : [],
  ...(usage === undefined ? {} : { usage }),
});

/** A Web whose fetch and search go to a fake Parallel answering `answer(path, body)`, behind a cap that books as
 *  serve's paidRequest does: a 2xx, a 408 or a 5xx at what Pay's `charged` says, never above the hold; another 4xx at
 *  $0; a send that throws at the hold. */
function parallelWeb(answer) {
  const booked = [];
  const net = network();
  const guard = { fetch: (url, options) => publicFetch(url, { lookup: net.lookup, fetchImpl: net.fetchImpl, ...options }), check: (url, options) => publicCheck(url, { lookup: net.lookup, ...options }), html: readPage };
  const pay = async (fee, send, charged, settled) => {
    let response;
    try {
      response = await send();
    } catch (error) {
      booked.push({ name: fee.name, hold: fee.usd, usd: fee.usd });
      throw error;
    }
    const said = charged?.();
    const billed = (response.status >= 200 && response.status < 300) || response.status === 408 || response.status >= 500;
    const usd = !billed ? 0 : typeof said === "number" && Number.isFinite(said) && said >= 0 ? Math.min(said, fee.usd) : fee.usd;
    booked.push({ name: fee.name, hold: fee.usd, usd });
    settled?.(true);
    return response;
  };
  const send = async (url, init) => answer(new URL(String(url)).pathname, JSON.parse(init.body));
  const w = web.createWeb({ order: { search: ["parallel"], fetch: ["parallel"] }, keys: { parallel: "parallel-key-canary-77aa" }, send: { parallel: send }, guard, pay });
  return { w, booked };
}

test("a 200 extract that lists the URL in errors with an empty usage is charged nothing: Parallel billed no URL", async () => {
  const { w, booked } = parallelWeb((path, body) => extracted(body.urls[0], { usage: [] }));
  const { answer, receipt } = await w.fetch(PUBLIC);
  assert.equal(answer.ok, false, "no page read");
  assert.equal(answer.parallel, "listed the URL in errors");
  assert.deepEqual(booked, [{ name: "Parallel's extract", hold: LIST, usd: 0 }]);
  assert.equal(receipt.cost.usd, 0, `the receipt says nothing was charged: ${JSON.stringify(receipt.cost)}`);
});

test("a 200 extract with no usage field at all is charged the hold, as before: an unknown is never free", async () => {
  for (const text of [undefined, "The report's text."]) {
    const { w, booked } = parallelWeb((path, body) => extracted(body.urls[0], { text, usage: undefined }));
    await w.fetch(PUBLIC);
    assert.deepEqual(booked, [{ name: "Parallel's extract", hold: LIST, usd: LIST }], text === undefined ? "the URL in errors" : "a page read");
  }
});

test("a page read is charged the URL Parallel's usage bills; a usage this server can't be sure of is charged the hold, and never more", async () => {
  const charged = async (usage, text = "The report's text.") => {
    const { w, booked } = parallelWeb((path, body) => extracted(body.urls[0], { text, usage }));
    await w.fetch(PUBLIC);
    assert.equal(booked.length, 1);
    return booked[0].usd;
  };
  assert.equal(await charged([{ name: "sku_extract_excerpts", count: 1 }]), LIST, "the SKU Parallel answered for one URL read");
  assert.equal(await charged([{ name: "sku_extract_full_content", count: 1 }]), LIST, "any extract SKU");
  assert.equal(await charged([{ name: "sku_extract_excerpts", count: 3 }]), LIST, "more than the hold: the hold");
  assert.equal(await charged([{ name: "sku_search", count: 1 }]), LIST, "a SKU other than an extract's: the hold");
  assert.equal(await charged([{ name: "sku_extract_excerpts", count: 0 }, { name: "sku_new_thing", count: 0 }]), LIST, "a SKU this server doesn't know, even at 0: the hold, never $0");
  for (const name of ["sku_extraction", "sku_extract"]) assert.equal(await charged([{ name, count: 0 }]), LIST, `${name}, outside the sku_extract_ family, at 0: the hold`);
  assert.equal(await charged([{ name: "sku_extract_excerpts", count: 0.5 }]), LIST, "a count that is not whole: the hold");
  assert.equal(await charged([{ name: "sku_extract_excerpts" }]), LIST, "no count: the hold");
  assert.equal(await charged([null]), LIST, "an item that is no SKU: the hold");
  assert.equal(await charged({ sku_extract_excerpts: 0 }), LIST, "a usage that is no array: the hold");
  assert.equal(await charged([{ name: "sku_extract_excerpts", count: 0 }]), 0, "a usage that bills none: none");
});

test("an extract that answers 5xx is charged the hold, and a search the list price whatever its usage says, as before", async () => {
  const failing = parallelWeb(() => json({ error: "upstream" }, 502));
  await failing.w.fetch(PUBLIC);
  assert.deepEqual(failing.booked, [{ name: "Parallel's extract", hold: LIST, usd: LIST }]);
  const searched = parallelWeb((path) => (path === "/v1/search" ? json({ search_id: "s", results: [{ url: "https://a.example/", title: "A", excerpts: ["A's text."] }], usage: [] }) : json({}, 404)));
  await searched.w.search({ objective: "widgets" });
  assert.equal(searched.booked.length, 1);
  assert.equal(searched.booked[0].name, "Parallel's search");
  assert.equal(searched.booked[0].usd, searched.booked[0].hold, "a search is charged its fee");
});

test("parallelChargeOf says why on the receipt: the URLs Parallel's usage billed, none for a URL in errors, the hold when it can't tell", () => {
  const fee = web.parallelExtractFee(1);
  assert.deepEqual(web.parallelChargeOf(fee, "/v1/extract", { usage: [] }, 200), { usd: 0, basis: "Parallel's usage billed no URL: it listed each in errors" });
  assert.deepEqual(web.parallelChargeOf(fee, "/v1/extract", { usage: [{ name: "sku_extract_excerpts", count: 1 }] }, 200), { usd: LIST, basis: fee.basis }, "the URL held, billed: the receipt's line as it was");
  assert.deepEqual(web.parallelChargeOf(web.parallelExtractFee(3), "/v1/extract", { usage: [{ name: "sku_extract_excerpts", count: 2 }] }, 200), { usd: 0.002, basis: "Parallel's usage billed 2 URLs, at its list price" }, "fewer URLs billed than held");
  assert.deepEqual(web.parallelChargeOf(fee, "/v1/extract", {}, 200), { usd: LIST, basis: fee.basis });
  assert.deepEqual(web.parallelChargeOf(fee, "/v1/extract", undefined, 200), { usd: LIST, basis: fee.basis }, "a body that was not JSON");
  assert.deepEqual(web.parallelChargeOf(fee, "/v1/extract", { usage: [] }, 503), { usd: LIST, basis: fee.basis }, "only a 2xx reads its usage");
});
