// A Web's admission (WebConfig.admit): asked with the host before a fetch reads a page the run's pages do not hold. Words
// refuse the read: nothing goes to a provider or to the host, and the fetch answers a failed page saying them. A part of
// a page the run holds is never asked about, and a read it refused is asked about again. Firecrawl is a fake MCP server
// on loopback (fixtures/fake-firecrawl.mjs), the network a table (fixtures/fake-network.mjs): no socket leaves the
// machine.
import assert from "node:assert/strict";
import { test } from "node:test";
import { publicCheck, publicFetch, readPage } from "@parcha/pi-browser";
import * as web from "../dist/index.js";
import { firecrawlServer } from "./fixtures/fake-firecrawl.mjs";
import { network } from "./fixtures/fake-network.mjs";

const PUBLIC = "http://public.example/";
const NOTES = "http://public.example/notes.txt";
const WORDS = "this run reached its limit of new pages from public.example";

/** A Web over keyless Firecrawl and the direct fetch, its admission `admit`; `reached()` counts the requests each fake
 *  was sent. */
async function webWith(t, admit) {
  const fc = await firecrawlServer(t);
  const net = network();
  const w = web.createWeb({
    order: { search: [], fetch: ["firecrawl-keyless", "direct"] },
    endpoints: { "firecrawl-keyless": fc.url },
    guard: { fetch: (url, options) => publicFetch(url, { lookup: net.lookup, fetchImpl: net.fetchImpl, ...options }), check: (url, options) => publicCheck(url, { lookup: net.lookup, ...options }), html: readPage },
    admit,
  });
  return { w, reached: () => ({ firecrawl: fc.toolCalls().length, dialled: net.dialled.length }) };
}

test("a read the admission refuses sends nothing to a provider or the host and answers its words; a part the run holds is never asked about; a refused read is asked about again", async (t) => {
  const asked = [];
  let refuse = false;
  const { w, reached } = await webWith(t, (host) => (asked.push(host), refuse ? WORDS : undefined));

  const first = await w.fetch(PUBLIC);
  assert.equal(first.answer.ok, true, JSON.stringify(first.answer));
  assert.deepEqual(asked, ["public.example"], "asked with the host, once, before the read");
  assert.deepEqual(reached(), { firecrawl: 1, dialled: 0 });

  refuse = true;
  const part = await w.fetch(PUBLIC, { offset: 10 });
  assert.equal(part.answer.ok, true, "a part of a page the run holds still reads");
  assert.equal(part.receipt.cache, "hit");
  assert.deepEqual(asked, ["public.example"], "never asked about a part the run holds");

  const refused = await w.fetch(NOTES);
  assert.equal(refused.answer.ok, false);
  assert.equal(refused.answer.refused, `refused: ${WORDS}`);
  assert.equal(refused.answer.via, "none");
  assert.deepEqual(reached(), { firecrawl: 1, dialled: 0 }, "nothing sent to Firecrawl or dialled");
  assert.deepEqual(refused.receipt.tries, [], "no provider asked");
  assert.equal(refused.receipt.provider, null);
  assert.match(web.webFetchText(refused.answer), /"refused":"refused: this run reached its limit of new pages from public\.example"/);

  refuse = false;
  const again = await w.fetch(NOTES);
  assert.equal(again.answer.ok, true, "a refused read is not kept: the next call is asked about again and reads");
  assert.deepEqual(asked, ["public.example", "public.example", "public.example"]);
  assert.deepEqual(reached(), { firecrawl: 2, dialled: 0 });
});

test("an admission that throws or rejects refuses the read, unsent; a URL with no http(s) host is never asked about", async (t) => {
  for (const admit of [() => { throw new Error("the runner is gone"); }, async () => { throw new Error("the runner is gone"); }]) {
    const { w, reached } = await webWith(t, admit);
    const { answer } = await w.fetch(PUBLIC);
    assert.equal(answer.ok, false);
    assert.match(answer.refused, /^refused: web_fetch could not check its limit on new pages from this host/);
    assert.doesNotMatch(answer.refused, /runner is gone/, "the failure's own words stay out of the page");
    assert.deepEqual(reached(), { firecrawl: 0, dialled: 0 });
  }
  const asked = [];
  const { w } = await webWith(t, (host) => void asked.push(host));
  for (const url of ["not a url", "file:///etc/passwd", "ftp://public.example/", 7]) await w.fetch(url);
  assert.deepEqual(asked, [], "refused by the read itself, with no host counted");
});

test("the host an admission counts is the URL's hostname: lowercase, ASCII, no trailing dot, no port or user name", () => {
  for (const [url, host] of [
    ["HTTP://Public.Example./a?b#c", "public.example"],
    ["https://someone@www.public.example:8443/x", "www.public.example"],
    ["https://bücher.example/", "xn--bcher-kva.example"],
    ["http://[2001:db8::1]/", "[2001:db8::1]"],
    ["http://93.184.216.34/", "93.184.216.34"],
  ]) assert.equal(web.hostOf(url), host, url);
  for (const url of ["mailto:a@public.example", "data:text/plain,hi", "/relative", "", undefined, 7]) assert.equal(web.hostOf(url), undefined, String(url));
});
