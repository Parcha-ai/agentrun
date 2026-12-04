// A Web's admission (WebConfig.admit): asked with the host before a fetch reads a page the run's pages do not hold. Words
// refuse the read: nothing goes to a provider or to the host, and the fetch answers a failed page saying them. A part of
// a page the run holds is never asked about, and a read it refused is asked about again. Firecrawl is a fake MCP server
// on loopback (fixtures/fake-firecrawl.mjs), the network a table (fixtures/fake-network.mjs): no socket leaves the
// machine.
import assert from "node:assert/strict";
import { test } from "node:test";
import { publicCheck, publicFetch, readPage } from "@parcha/pi-browser";
import * as web from "./fixtures/web-entries.mjs";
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
  const urls = [];
  let refuse = false;
  const { w, reached } = await webWith(t, (host, url) => (asked.push(host), urls.push(url), refuse ? WORDS : undefined));

  const first = await w.fetch(PUBLIC);
  assert.equal(first.answer.ok, true, JSON.stringify(first.answer));
  assert.deepEqual(asked, ["public.example"], "asked with the host, once, before the read");
  assert.deepEqual(urls, [PUBLIC], "and with the URL as parsed (its href), for a check of its path");
  assert.deepEqual(reached(), { firecrawl: 1, dialled: 0 });

  refuse = true;
  const part = await w.fetch(PUBLIC, { part: { offset: 10 } });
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

/** A network of public hosts, as a table: `hop.example` and `public.example` redirect between each other and to
 *  `spent.example`, the host whose budget a test has spent. `dialled` lists every URL a request was made for. */
function hops() {
  const moved = (location, status = 302) => () => new Response(null, { status, headers: { location } });
  const text = (body) => () => new Response(body, { status: 200, headers: { "content-type": "text/plain" } });
  const answers = {
    "http://hop.example/spent": moved("http://spent.example/page"),
    "http://hop.example/notes": moved("http://public.example/moved"),
    "http://public.example/moved": moved("https://public.example/notes.txt", 301),
    "https://public.example/notes.txt": text("Plain notes."),
    "http://public.example/round": moved("http://hop.example/round"),
    "http://hop.example/round": moved("https://public.example/notes.txt"),
  };
  const dialled = [];
  const lookup = async () => ["93.184.216.34"];
  const fetchImpl = async (url) => (dialled.push(url.href), (answers[url.href] ?? text("Not a redirect."))());
  return { dialled, guard: { fetch: (url, options) => publicFetch(url, { lookup, fetchImpl, ...options }), check: (url, options) => publicCheck(url, { lookup, ...options }) } };
}

test("a redirect the direct fetch would follow to a host its read was not admitted for is admitted first: refused, its target is never dialled and the page says the words a read of that host gets; admitted, each host is asked about once a read, whatever hops it takes", async () => {
  const SPENT = "this run reached its limit of new pages from spent.example";
  const net = hops();
  const asked = [];
  const urls = [];
  const w = web.createWeb({ order: { search: [], fetch: ["direct"] }, guard: net.guard, admit: (host, url) => (asked.push(host), urls.push(url), host === "spent.example" ? SPENT : undefined) });

  const itself = await w.fetch("http://spent.example/page");
  assert.equal(itself.answer.refused, `refused: ${SPENT}`);
  assert.deepEqual(net.dialled, []);

  asked.length = 0;
  const redirected = await w.fetch("http://hop.example/spent");
  assert.equal(redirected.answer.ok, false);
  assert.equal(redirected.answer.refused, itself.answer.refused, "the words a read of the host itself gets");
  assert.equal(redirected.answer.url, "http://hop.example/spent");
  assert.equal(redirected.answer.via, "direct", "the direct fetch read the first hop");
  assert.deepEqual(net.dialled, ["http://hop.example/spent"], "the spent host is never dialled");
  assert.deepEqual(asked, ["hop.example", "spent.example"]);
  assert.deepEqual(urls.slice(-2), ["http://hop.example/spent", "http://spent.example/page"], "each with the URL it would read, a redirect's its target");
  assert.deepEqual(redirected.receipt.tries.map(({ provider, outcome, error, failure }) => ({ provider, outcome, error, failure })), [{ provider: "direct", outcome: "error", error: `refused: ${SPENT}`, failure: { class: "refused", code: "ADMIT", message: `refused: ${SPENT}` } }]);

  // Admitted: another host's page through two hops on it, then a redirect within the host the read began on, then back
  // to that host from another.
  for (const [url, hosts] of [
    ["http://hop.example/notes", ["hop.example", "public.example"]],
    ["http://public.example/moved", ["public.example"]],
    ["http://public.example/round", ["public.example", "hop.example"]],
  ]) {
    asked.length = 0;
    const { answer } = await w.fetch(url);
    assert.equal(answer.ok, true, `${url}: ${JSON.stringify(answer)}`);
    assert.equal(answer.url, "https://public.example/notes.txt", url);
    assert.deepEqual(asked, hosts, url);
  }
});

test("with no admission, a redirect is followed as before and nothing is asked", async () => {
  const net = hops();
  const w = web.createWeb({ order: { search: [], fetch: ["direct"] }, guard: net.guard });
  const { answer } = await w.fetch("http://hop.example/spent");
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(net.dialled, ["http://hop.example/spent", "http://spent.example/page"]);
});

test("with an admission, a direct read that a guard ignoring beforeRedirect ended on a host never admitted is refused, its page unread, and the receipt says why; a redirect within an admitted host still reads", async () => {
  const net = hops();
  // A guard whose fetch drops beforeRedirect, as pi-browser's publicFetch before 0.1.0-beta.118 did.
  const deaf = { ...net.guard, fetch: (url, { beforeRedirect: _dropped, ...options }) => net.guard.fetch(url, options) };
  const asked = [];
  const w = web.createWeb({ order: { search: [], fetch: ["direct"] }, guard: deaf, admit: (host) => (asked.push(host), host === "spent.example" ? "this run reached its limit of new pages from spent.example" : undefined) });
  const SKIPPED = /^refused: .*beforeRedirect.*0\.1\.0-beta\.118/;

  for (const [url, hosts] of [["http://hop.example/spent", ["hop.example"]], ["http://hop.example/notes", ["hop.example"]]]) {
    asked.length = 0;
    const { answer, receipt } = await w.fetch(url);
    assert.equal(answer.ok, false, `${url}: ${JSON.stringify(answer)}`);
    assert.match(answer.refused, SKIPPED, url);
    assert.equal(answer.url, url, "the page names the URL asked, not where the guard ended");
    assert.equal(answer.text, "", "nothing of the redirected page is read out");
    assert.equal(answer.via, "direct");
    assert.deepEqual(asked, hosts, `${url}: the redirect's host was never asked about`);
    assert.deepEqual(receipt.tries.map(({ provider, outcome, failure }) => ({ provider, outcome, class: failure?.class, code: failure?.code })), [{ provider: "direct", outcome: "error", class: "refused", code: "ADMIT_SKIPPED" }], url);
    assert.match(receipt.tries[0].error, SKIPPED);
  }

  const within = await w.fetch("http://public.example/moved");
  assert.equal(within.answer.ok, true, JSON.stringify(within.answer));
  assert.equal(within.answer.url, "https://public.example/notes.txt");
});

test("an admission that does not answer within its bound refuses the read, unsent, as one that failed, a redirect's as the first's; the read is not kept, so the next call is asked about again (#4570 review)", { timeout: 20_000 }, async () => {
  const net = hops();
  const asked = [];
  let stalls = new Set(["public.example", "spent.example"]);
  const w = web.createWeb({ order: { search: [], fetch: ["direct"] }, guard: net.guard, bounds: { admitMs: 100 }, admit: (host) => (asked.push(host), stalls.has(host) ? new Promise(() => undefined) : undefined) });
  const FAILED = /^refused: web_fetch could not check its limit on new pages from this host, so it did not fetch the page; try again$/;

  const started = Date.now();
  const first = await w.fetch("https://public.example/notes.txt");
  assert.equal(first.answer.ok, false);
  assert.match(first.answer.refused, FAILED);
  assert.ok(Date.now() - started < 5_000, "ended on the admission's bound");
  assert.deepEqual(net.dialled, [], "nothing dialled");

  const redirected = await w.fetch("http://hop.example/spent");
  assert.match(redirected.answer.refused, FAILED);
  assert.deepEqual(net.dialled, ["http://hop.example/spent"], "the target whose admission stalled is never dialled");

  stalls = new Set();
  const again = await w.fetch("https://public.example/notes.txt");
  assert.equal(again.answer.ok, true, JSON.stringify(again.answer));
  assert.deepEqual(asked, ["public.example", "hop.example", "spent.example", "public.example"]);
  assert.equal(web.ADMIT_MS, 10_000, "the bound where none is given");
});

test("a URL no read sends (a port but 80 or 443, a user name or password, an href past URL_MAX) is never asked about, so it spends no host's budget; it is refused in the read's own words (#4570 review)", async () => {
  const net = hops();
  const asked = [];
  const w = web.createWeb({ order: { search: [], fetch: ["direct"] }, guard: net.guard, admit: (host) => void asked.push(host) });
  for (const [url, words] of [
    ["https://public.example:8443/", /^refused: port 8443 is not 80 or 443$/],
    // Built in code, as a URL sets them.
    [Object.assign(new URL("https://public.example/"), { username: "someone", password: "pw" }).href, /^refused: the URL holds a user name or password$/],
    [`https://public.example/${"a".repeat(web.URL_MAX)}`, /^url is longer than 4,096 characters$/],
  ]) {
    const { answer } = await w.fetch(url);
    assert.equal(answer.ok, false, url);
    assert.match(answer.refused ?? answer.error, words, url.slice(0, 60));
  }
  assert.deepEqual(asked, [], "never asked about");
  assert.deepEqual(net.dialled, []);
  await w.fetch("https://public.example/notes.txt");
  assert.deepEqual(asked, ["public.example"], "a URL a read sends is asked about as before");
});
