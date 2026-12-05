// web_fetch's core, web's own: a page read once a run and given in parts, by Parallel's extract (with the guarded direct
// fetch behind it) where its client is given, through the public-host guard serve injects (support.mjs: pi-browser's).
// Parallel is the tests' fake (fixtures/faux-parallel.mjs) and the network a table (fixtures/fake-network.mjs): no
// socket, no real key. What serve adds (its tool, the run's plane, booking on the run's ledger) is serve's
// web-fetch.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as pages from "./fixtures/web-entries.mjs";
import * as web from "./fixtures/web-entries.mjs";
import { PARALLEL_EXTRACT_URL, parallelExtract } from "../dist/server.js";
import fakeParallel, { CANARY } from "./fixtures/faux-parallel.mjs";
import { network } from "./fixtures/fake-network.mjs";
import { webFetch, withEnv } from "./support.mjs";

const MODE = "AGENTRUN_TEST_FAUX_PARALLEL_EXTRACT";
const PUBLIC = "http://public.example/";

/** The fake Parallel answering extract as `mode` says (each test puts its variable back), and every request it was sent. */
function parallel(mode = "") {
  process.env[MODE] = mode;
  const sent = [];
  const send = async (url, init) => {
    sent.push({ url: String(url), key: new Headers(init.headers).get("x-api-key"), body: JSON.parse(init.body) });
    return fakeParallel(url, init);
  };
  return { sent, send };
}

const withoutText = ({ text, ...rest }) => rest;

test("with a key, a public page is read through Parallel's extract: via parallel, sent once as Parallel documents it, nothing dialled", async (t) => {
  withEnv(t, {}, [MODE]);
  const { sent, send } = parallel();
  const net = network();
  const page = await webFetch(PUBLIC, { ...net, parallel: parallelExtract(CANARY, send) });
  assert.deepEqual(withoutText(page), { ok: true, url: PUBLIC, status: 200, title: "Read by Parallel", chars: page.text.length, links: [], via: "parallel" }, "no link its markdown already writes, a link's target or a URL written out, is listed again");
  assert.match(page.text, /^# Read by Parallel\n\nThe page at http:\/\/public\.example\//);
  assert.deepEqual(sent, [{ url: PARALLEL_EXTRACT_URL, key: CANARY, body: { urls: [PUBLIC], advanced_settings: { full_content: { max_chars_per_result: 1_000_001 } } } }], "the most of a page web_fetch reads and one character, so a page Parallel cut there shows as cut");
  assert.deepEqual(net.dialled, [], "the guard checked the URL without dialling it, and the direct fetch never ran");
});

test("a page's links keep the parentheses a URL holds in pairs, a wiki title's, and end at the one that closes the link", async () => {
  const full_content = "See [the function](https://en.wikipedia.org/wiki/Function_(mathematics)) and [the other page](https://other.example/y#top).";
  const send = async () => new Response(JSON.stringify({ results: [{ url: PUBLIC, title: "Links", full_content }], errors: [] }), { status: 200, headers: { "content-type": "application/json" } });
  const page = await parallelExtract(CANARY, send).read(PUBLIC);
  assert.deepEqual(page.links, ["https://en.wikipedia.org/wiki/Function_(mathematics)", "https://other.example/y"]);
});

test("a page Parallel reads lists the URLs written in its markdown as well as its link targets, in the page's order", async () => {
  const full_content = "```json\n{\"shortlink\":\"https://stspg.io/abc\"}\n```\nSee [https://a.example/x](https://a.example/x), <https://b.example/y> and **https://c.example/z**.";
  const send = async () => new Response(JSON.stringify({ results: [{ url: PUBLIC, title: "Links", full_content }], errors: [] }), { status: 200, headers: { "content-type": "application/json" } });
  const page = await parallelExtract(CANARY, send).read(PUBLIC);
  assert.deepEqual(page.links, ["https://stspg.io/abc", "https://a.example/x", "https://b.example/y", "https://c.example/z"], "a link written as its own text is one link");
});

test("a guard check whose lookup never answers does not pass within its bound: nothing goes to Parallel, the direct fetch answers", async (t) => {
  withEnv(t, {}, [MODE]);
  const { sent, send } = parallel();
  const net = network();
  // The check's lookup, the first, never settles; the direct fetch's, the next, answers from the table.
  let lookups = 0;
  const lookup = (host) => (lookups++ === 0 ? new Promise(() => {}) : net.lookup(host));
  // The bound's timer does not hold a process open: this does, as a run's door does in its process.
  const open = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(open));
  // The check's only way out is its bound (passes() aborts on checkMs alone), so a page at all means the bound fired.
  const page = await webFetch(PUBLIC, { ...net, lookup, parallel: parallelExtract(CANARY, send), checkMs: 50 });
  assert.equal(page.parallel, "not tried: the URL did not pass the public-host guard", "the check gave up at its bound and the guard did not pass the URL");
  assert.deepEqual([page.ok, page.title, page.via], [true, "Public page", "direct"], JSON.stringify(withoutText(page)));
  assert.deepEqual(sent, [], "Parallel was sent nothing");
  assert.equal(lookups, 2);
});

test("the URL in Parallel's errors, a 5xx, or a request that fails falls back to the guarded direct fetch: via direct, saying why, Parallel still tried next time", async (t) => {
  withEnv(t, {}, [MODE]);
  const why = { errors: "listed the URL in errors", 500: "answered 500", 503: "answered 503", throws: "timed out" };
  for (const mode of ["errors", "500", "503", "throws"]) {
    const { sent, send } = parallel(mode === "throws" ? "" : mode);
    const failing = mode === "throws" ? async () => { throw new DOMException("The operation timed out.", "TimeoutError"); } : send;
    const extract = parallelExtract(CANARY, failing);
    const net = network();
    const page = await webFetch(PUBLIC, { ...net, parallel: extract });
    assert.deepEqual([page.ok, page.title, page.via, page.parallel], [true, "Public page", "direct", why[mode]], `${mode}: ${JSON.stringify(withoutText(page))}`);
    assert.deepEqual(net.dialled, [PUBLIC], mode);
    assert.equal(sent.length, mode === "throws" ? 0 : 1, mode);
    assert.equal(extract.live(), true, `${mode} is not the key refused`);
  }
});

test("a URL the guard refuses is never sent to Parallel: refused as the guarded fetch refuses it, via direct", async (t) => {
  withEnv(t, {}, [MODE]);
  const { sent, send } = parallel();
  const extract = parallelExtract(CANARY, send);
  const hostile = [
    ...["http://127.0.0.1/", "http://localhost/", "http://[::1]/", "http://[::ffff:127.0.0.1]/"],
    "http://app.localhost/",
    ...["http://169.254.169.254/latest/meta-data/", "http://10.0.0.1/"], // key-gate: denylist the addresses the guard must refuse before Parallel is sent a URL
    ...["http://evil.example/", "http://mixed.example/", "http://public.example:8080/", "file:///etc/passwd", "ftp://public.example/"],
  ];
  for (const url of hostile) {
    const net = network();
    const page = await webFetch(url, { ...net, parallel: extract });
    // A port is refused before the guard is asked, in the direct fetch's words.
    const why = url === "http://public.example:8080/" ? "port 8080 is not 80 or 443" : "the URL did not pass the public-host guard";
    assert.deepEqual([page.ok, page.via, page.parallel], [false, "direct", `not tried: ${why}`], url);
    assert.match(page.refused ?? "", /^refused: /, `${url}: ${JSON.stringify(page)}`);
    assert.deepEqual(net.dialled, [], url);
  }
  assert.equal((await webFetch("not a url", { ...network(), parallel: extract })).error, "url is not an absolute URL");
  assert.deepEqual(sent, [], "Parallel was sent none of them");
});

test("a 401 or 403 stops Parallel for the rest of the run: the next read goes straight to the direct fetch", async (t) => {
  withEnv(t, {}, [MODE]);
  for (const [key, mode] of [["not-a-secret", ""], [CANARY, "403"]]) {
    const { sent, send } = parallel(mode);
    const extract = parallelExtract(key, send);
    const pages = [await webFetch(PUBLIC, { ...network(), parallel: extract }), await webFetch(PUBLIC, { ...network(), parallel: extract })];
    assert.deepEqual(pages.map((page) => [page.ok, page.via, page.parallel]), [[true, "direct", `refused the key (${mode || "401"})`], [true, "direct", "not tried: refused earlier in this run"]], mode || "401");
    assert.equal(sent.length, 1, `${mode || "401"}: Parallel was asked once`);
    assert.equal(extract.live(), false);
  }
});

/** The line after a page's JSON that tells the model where it is in the page, if any. */
const where = (page, name = "web_fetch") => web.webFetchText(page, name).slice(JSON.stringify(page).length + 1) || undefined;

test("a long page is read in parts: max_chars characters from offset (20,000 by default), each saying which of how many and the offset that reads on; the last says it is the end", async () => {
  const long = `${"forty-two ".repeat(4_700)}end`;
  const fetchImpl = async () => new Response(long, { status: 200, headers: { "content-type": "text/plain" } });
  const read = (window) => webFetch(PUBLIC, { ...network(), fetchImpl, ...window });
  const first = await read({});
  assert.deepEqual(withoutText(first), { ok: true, url: PUBLIC, status: 200, title: "", chars: 20_000, truncated: true, original_chars: 47_003, next_offset: 20_000, links: [], via: "direct" });
  assert.equal(first.text, long.slice(0, 20_000));
  assert.equal(pages.PAGE_CHARS, 20_000);
  assert.equal(where(first), "Characters 0-20000 of 47003: call web_fetch again with offset=20000 for the rest.");
  const next = await read({ offset: 20_000, maxChars: 25_000 });
  assert.deepEqual([next.text, next.chars, next.offset, next.truncated, next.original_chars, next.next_offset], [long.slice(20_000, 45_000), 25_000, 20_000, true, 47_003, 45_000]);
  const last = await read({ offset: 45_000 });
  assert.deepEqual(withoutText(last), { ok: true, url: PUBLIC, status: 200, title: "", chars: 2_003, offset: 45_000, original_chars: 47_003, links: [], via: "direct" }, "nothing after it: not truncated");
  assert.equal(last.text, long.slice(45_000));
  assert.equal(where(last), "Characters 45000-47003 of 47003: the end of the page.");
  const past = await read({ offset: 50_000 });
  assert.deepEqual([past.ok, past.text, past.chars, past.offset, past.original_chars, "truncated" in past], [true, "", 0, 50_000, 47_003, false]);
  assert.equal(where(past), "Nothing at offset=50000: the page has 47003 characters.");
  const most = await webFetch(PUBLIC, { ...network(), fetchImpl: async () => new Response("x".repeat(60_000), { status: 200, headers: { "content-type": "text/plain" } }), maxChars: 1_000_000 });
  assert.deepEqual([most.chars, most.next_offset, pages.TEXT_CAP], [50_000, 50_000, 50_000], "max_chars is at most 50,000");
  const short = await webFetch(PUBLIC, network());
  assert.deepEqual(["truncated" in short, "original_chars" in short, "offset" in short, "next_offset" in short, short.chars], [false, false, false, false, short.text.length], "a page read whole says nothing of parts");
  assert.equal(where(short), undefined, "and no line about them");
});

test("max_chars counts the text as the answer holds it: a quote or a line break takes two, a control character six, and a cut never splits a character", async () => {
  const read = async (body, maxChars) => webFetch(PUBLIC, { ...network(), fetchImpl: async () => new Response(body, { status: 200, headers: { "content-type": "text/plain" } }), maxChars });
  const quoted = await read('"a\n'.repeat(10_000), 1_001);
  assert.ok(JSON.stringify(quoted.text).length - 2 <= 1_001, `the text takes ${JSON.stringify(quoted.text).length - 2}`);
  assert.deepEqual([quoted.chars, quoted.next_offset], [600, 600], "five characters each three: 200 of them, the next would pass 1,001");
  const control = await read("\u0001".repeat(1_000), 100);
  assert.deepEqual([control.chars, JSON.stringify(control.text).length - 2], [16, 96]);
  const smiles = await read("😀".repeat(1_000), 1_001);
  assert.deepEqual([smiles.chars, smiles.text, smiles.next_offset], [1_000, "😀".repeat(500), 1_000], "500 whole pairs, not 500 and a half");
});

test("at the minimum, a page whose parts end before a quote, a line break, a backslash and a pair is read whole by following next_offset: every part advances, none repeats, none skips", async () => {
  const min = pages.MAX_CHARS_MIN;
  assert.equal(min, 200);
  const fill = (n) => "a".repeat(n);
  // Each part takes 199 characters of 'a's (or a special and 197), and the next special (taking two) does not fit.
  const body = `${fill(199)}"${fill(197)}\n${fill(197)}\\${fill(197)}😀${fill(197)}${'"\n\\😀b'.repeat(300)}end`;
  const fetchImpl = async () => new Response(body, { status: 200, headers: { "content-type": "text/plain" } });
  const parts = [];
  for (let offset = 0, guard = 0; ; guard++) {
    assert.ok(guard < 1_000, "the parts end");
    const page = await webFetch(PUBLIC, { ...network(), fetchImpl, offset, maxChars: min });
    assert.ok(JSON.stringify(page.text).length - 2 <= min, `part ${parts.length} takes ${JSON.stringify(page.text).length - 2}`);
    parts.push(page.text);
    if (!page.truncated) break;
    assert.ok(page.next_offset > offset, `part ${parts.length} advances from ${offset} (next_offset ${page.next_offset})`);
    assert.equal(page.next_offset, offset + page.chars, "next_offset is where this part ends");
    offset = page.next_offset;
  }
  assert.deepEqual(parts.slice(1, 5).map((part) => [...part][0]), ['"', "\n", "\\", "😀"], "parts begin at each special");
  assert.equal(parts.join(""), body, "the whole page, no repeats, no gaps");
});

/** A Parallel that answers each extract with `pages[url]` up to what it was asked for (a function of the call's number
 *  gives each call its own answer), and every max_chars_per_result it was asked for. */
function paging(pages) {
  const asked = [];
  const send = async (_url, init) => {
    const body = JSON.parse(init.body);
    const want = body.advanced_settings.full_content.max_chars_per_result;
    asked.push(want);
    const page = pages(asked.length, body.urls[0]);
    if (typeof page === "number") return new Response(JSON.stringify({ error: { message: "faux" } }), { status: page, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ results: [{ url: page.url ?? body.urls[0], title: "Long", full_content: page.text.slice(0, want) }], errors: [] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { asked, send };
}

test("through Parallel a page is one billed extract a run, asked for its first 1,000,001 characters: every later part comes from what the run read, with no request, and from Parallel's text however Parallel answers later", async () => {
  const long = `${"forty-two ".repeat(5_000)}end`;
  // Parallel answers the first extract, and would fail any other.
  const { asked, send } = paging((n) => (n === 1 ? { text: long, url: `${PUBLIC}final` } : 500));
  assert.equal(pages.PAGE_READ_MAX_CHARS, 1_000_000);
  const extract = parallelExtract(CANARY, send);
  const held = new web.Pages();
  const parts = [];
  for (const offset of [0, 20_000, 40_000]) parts.push(await webFetch(PUBLIC, { ...network(), parallel: extract, pages: held, offset }));
  assert.deepEqual(asked, [1_000_001], "three parts, one billed extract");
  assert.deepEqual(parts.map((page) => [page.via, page.parallel, page.url, page.chars, page.offset, page.truncated, page.original_chars, page.next_offset]), [
    ["parallel", undefined, `${PUBLIC}final`, 20_000, undefined, true, 50_003, 20_000],
    ["parallel", undefined, `${PUBLIC}final`, 20_000, 20_000, true, 50_003, 40_000],
    ["parallel", undefined, `${PUBLIC}final`, 10_003, 40_000, undefined, 50_003, undefined],
  ], "every part Parallel's, the page's whole length known from the first: Parallel gave less than it was asked for");
  assert.equal(parts.map((page) => page.text).join(""), long, "the parts are the page, no repeats, no gaps");
  assert.equal((await webFetch(PUBLIC, { ...network(), parallel: extract, pages: held, offset: 10_000 })).text, long.slice(10_000, 30_000), "any part, again");
  assert.equal(asked.length, 1);
  // Without the run's pages, each call reads the page again: one extract each.
  const again = paging(() => ({ text: long }));
  const fresh = parallelExtract(CANARY, again.send);
  for (const offset of [0, 20_000]) await webFetch(PUBLIC, { ...network(), parallel: fresh, offset });
  assert.deepEqual(again.asked, [1_000_001, 1_000_001]);
});

test("the run keeps what it read of its last 8 pages: a page used since stays, the oldest goes and is read again", async () => {
  assert.equal(web.PAGES_HELD, 8);
  const reads = [];
  const fetchImpl = async (url) => (reads.push(url.href), new Response(`page ${url.href}`, { status: 200, headers: { "content-type": "text/plain" } }));
  const held = new web.Pages();
  const read = (n) => webFetch(`${PUBLIC}${n}`, { ...network(), fetchImpl, pages: held });
  for (let n = 0; n < 8; n++) await read(n);
  await read(0);
  await read(8);
  assert.deepEqual([held.size, reads.length], [8, 9], "page 0 was used again, so page 1 went");
  await read(0);
  await read(1);
  assert.deepEqual(reads.slice(9), [`${PUBLIC}1`], "page 0 from what was read; page 1 read again");
});

test("calls for one URL at once share its one read: one extract, both parts of the same text; a read that fails is shared too and not kept, so a later call reads again", async () => {
  const first = `${"first ".repeat(5_000)}end`;
  const second = `${"second ".repeat(5_000)}end`;
  // Parallel would answer a second extract with another version of the page.
  const { asked, send } = paging((n) => ({ text: n === 1 ? first : second }));
  const extract = parallelExtract(CANARY, send);
  const held = new web.Pages();
  const [a, b] = await Promise.all([0, 20_000].map((offset) => webFetch(PUBLIC, { ...network(), parallel: extract, pages: held, offset })));
  assert.deepEqual(asked, [1_000_001], "one billed extract for both calls");
  assert.equal(a.text + b.text, first.slice(0, 40_000), "both parts of the one read");
  assert.equal((await webFetch(PUBLIC, { ...network(), parallel: extract, pages: held, offset: 40_000 })).text, first.slice(40_000), "and the next part too");
  assert.equal(asked.length, 1);
  let fetched = 0;
  const fetchImpl = async () => (++fetched === 1 ? new Response("down", { status: 503, headers: { "content-type": "text/plain" } }) : new Response("back", { status: 200, headers: { "content-type": "text/plain" } }));
  const direct = new web.Pages();
  const failed = await Promise.all([0, 0].map(() => webFetch(`${PUBLIC}flaky`, { ...network(), fetchImpl, pages: direct })));
  assert.deepEqual([failed.map((page) => [page.ok, page.error]), fetched, direct.size], [[[false, "the page answered 503"], [false, "the page answered 503"]], 1, 0], "one fetch for both, which failed, and nothing kept");
  const later = await webFetch(`${PUBLIC}flaky`, { ...network(), fetchImpl, pages: direct });
  assert.deepEqual([later.ok, later.text, fetched, direct.size], [true, "back", 2, 1], "a later call reads again");
});

test("a page fetched directly is fetched once a run too, and so is one Parallel gave none of: its parts are all the direct page's, each saying why, Parallel asked once", async () => {
  const body = `${"plain ".repeat(9_000)}end`;
  let fetched = 0;
  const fetchImpl = async () => (fetched++, new Response(body, { status: 200, headers: { "content-type": "text/plain" } }));
  const failing = paging(() => 503);
  for (const parallel of [undefined, parallelExtract(CANARY, failing.send)]) {
    fetched = 0;
    const held = new web.Pages();
    const parts = [];
    for (let offset = 0, guard = 0; offset !== undefined; guard++) {
      assert.ok(guard < 10, "the parts end");
      const page = await webFetch(PUBLIC, { ...network(), fetchImpl, parallel, pages: held, offset });
      assert.deepEqual([page.via, page.parallel, page.offset ?? 0], ["direct", parallel ? "answered 503" : undefined, offset], `the part at ${offset}`);
      parts.push(page.text);
      offset = page.next_offset;
    }
    assert.equal(parts.join(""), body, "the whole page, no repeats, no gaps");
    assert.equal(fetched, 1, "one fetch for its three parts");
  }
  assert.deepEqual(failing.asked, [1_000_001], "Parallel asked once, for the first part");
});

test("a part near a page's millionth character, through Parallel: the page asked for once at 1,000,001, the part says the page goes on past what web_fetch reads", async () => {
  const huge = "y".repeat(1_000_050);
  const { asked, send } = paging(() => ({ text: huge }));
  const extract = parallelExtract(CANARY, send);
  const held = new web.Pages();
  const before = await webFetch(PUBLIC, { ...network(), parallel: extract, pages: held, offset: 900_000, maxChars: 50_000 });
  const last = await webFetch(PUBLIC, { ...network(), parallel: extract, pages: held, offset: 980_000, maxChars: 50_000 });
  assert.deepEqual(asked, [1_000_001], "once, never past the most a read reaches and one");
  assert.deepEqual([before.chars, before.truncated, before.next_offset, "original_chars" in before], [50_000, true, 950_000, false], "Parallel cut it: its whole length unknown");
  assert.deepEqual([last.via, last.chars, last.offset, "truncated" in last, "original_chars" in last, last.beyond_read], ["parallel", 20_000, 980_000, false, false, true]);
  assert.equal(where(last), "Characters 980000-1000000: the page goes on, but web_fetch reads only a page's first 1,000,000 characters.");
});

test("the cut at a page's first 1,000,000 characters never splits a character: 999,999 then an emoji keeps 999,999, and the last part ends on a whole character", async () => {
  const body = `${"a".repeat(999_999)}😀${"b".repeat(50)}`;
  const fetchImpl = async () => new Response(body, { status: 200, headers: { "content-type": "text/plain" } });
  const last = await webFetch(PUBLIC, { ...network(), fetchImpl, offset: 980_000, maxChars: 50_000 });
  assert.deepEqual([last.chars, last.text, "truncated" in last, last.beyond_read, last.original_chars], [19_999, "a".repeat(19_999), false, true, body.length], "the emoji's first half is not kept");
  assert.equal(where(last), `Characters 980000-999999 of ${body.length}: the page goes on, but web_fetch reads only a page's first 1,000,000 characters.`);
  // Through Parallel too: what it gave is cut the same way.
  const { send } = paging(() => ({ text: body }));
  const viaParallel = await webFetch(PUBLIC, { ...network(), parallel: parallelExtract(CANARY, send), offset: 980_000, maxChars: 50_000 });
  assert.deepEqual([viaParallel.via, viaParallel.chars, /[\uD800-\uDBFF]$/.test(viaParallel.text), viaParallel.beyond_read], ["parallel", 19_999, false, true]);
});

test("through Parallel, a page it cut is never taken as whole: a text longer than it was asked for (Parallel counting code points, the page holding emoji) gives no original_chars", async () => {
  const page = `${"😀".repeat(10)}${"a".repeat(1_000_100)}`;
  const send = async (_url, init) => {
    const want = JSON.parse(init.body).advanced_settings.full_content.max_chars_per_result;
    // Cut at `want` code points: ten emoji make it ten UTF-16 units longer than it was asked for.
    return new Response(JSON.stringify({ results: [{ url: PUBLIC, title: "Wide", full_content: [...page].slice(0, want).join("") }], errors: [] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const last = await webFetch(PUBLIC, { ...network(), parallel: parallelExtract(CANARY, send), offset: 980_000, maxChars: 50_000 });
  assert.deepEqual([last.via, last.chars, last.beyond_read, "original_chars" in last], ["parallel", 20_000, true, false], "cut by Parallel: its whole length unknown, not the length of what it gave");
  assert.equal(where(last), "Characters 980000-1000000: the page goes on, but web_fetch reads only a page's first 1,000,000 characters.");
});

test("a page's links come with its first part only, at most 200 of them in 20,000 characters; a URL longer than 4,096 characters is refused before anything is fetched", async () => {
  const links = Array.from({ length: 400 }, (_, i) => `<a href="https://l.example/${i}/${"q".repeat(i === 3 ? 30_000 : 80)}">${i}</a>`).join(" ");
  const html = `<html><head><title>Links</title></head><body><p>${"word ".repeat(10_000)}</p>${links}</body></html>`;
  const fetchImpl = async () => new Response(html, { status: 200, headers: { "content-type": "text/html" } });
  const first = await webFetch(PUBLIC, { ...network(), fetchImpl });
  assert.deepEqual([pages.LINKS_CAP, pages.LINKS_CHARS, pages.URL_MAX], [200, 20_000, 4_096]);
  assert.ok(first.links.length > 100 && first.links.length <= 200, `${first.links.length} links`);
  assert.ok(first.links.reduce((n, link) => n + JSON.stringify(link).length + 1, 0) <= 20_000, "in 20,000 characters of the answer");
  assert.ok(!first.links.some((link) => link.includes("/3/")), "one too long for them is left out");
  assert.deepEqual(first.links.slice(0, 3), [0, 1, 2].map((i) => `https://l.example/${i}/${"q".repeat(80)}`), "in page order");
  assert.equal(first.links_omitted, 400 - first.links.length, "the links left out are counted");
  const later = await webFetch(PUBLIC, { ...network(), fetchImpl, offset: first.next_offset });
  assert.deepEqual([later.links, "links_omitted" in later], [[], false], "a later part has none, and counts none");
  assert.equal("links_omitted" in (await webFetch(PUBLIC, network())), false, "a page whose links all fit counts none");
  const net = network();
  const long = await webFetch(`${PUBLIC}${"a".repeat(4_097 - PUBLIC.length)}`, net);
  assert.deepEqual([long.ok, long.error, long.url.length <= 4_096], [false, "url is longer than 4,096 characters", true]);
  assert.deepEqual(net.dialled, []);
  assert.equal((await webFetch(`${PUBLIC}${"a".repeat(4_096 - PUBLIC.length)}`, network())).error, "the page answered 404", "4,096 is fetched");
});

test("calls for one URL at once share one read that no single caller's stop ends: the first stops early, the second still gets the page, and the run keeps it, all from one extract", async () => {
  const text = `${"shared ".repeat(3_000)}end`;
  const asked = [];
  // Parallel answers after 200 ms, and stops when the request's own signal does.
  const send = async (_url, init) => {
    asked.push(JSON.parse(init.body).advanced_settings.full_content.max_chars_per_result);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 200);
      init.signal?.addEventListener("abort", () => (clearTimeout(timer), reject(init.signal.reason)), { once: true });
    });
    return new Response(JSON.stringify({ results: [{ url: PUBLIC, title: "Shared", full_content: text }], errors: [] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const extract = parallelExtract(CANARY, send);
  const held = new web.Pages();
  const soon = new AbortController();
  const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const [first, second] = await Promise.all([
    webFetch(PUBLIC, { ...network(), parallel: extract, pages: held, signal: soon.signal }),
    later(10).then(() => webFetch(PUBLIC, { ...network(), parallel: extract, pages: held })),
    later(50).then(() => soon.abort()),
  ]);
  assert.equal(first.ok, false, "the caller that stopped gets no page");
  assert.deepEqual([second.ok, second.via, second.text.slice(0, 7)], [true, "parallel", "shared "], `the other caller's read went on: ${second.error ?? ""} ${second.parallel ?? ""}`);
  assert.deepEqual(asked, [1_000_001], "one billed extract");
  const third = await webFetch(PUBLIC, { ...network(), parallel: extract, pages: held, offset: 10_000 });
  assert.deepEqual([third.ok, asked.length], [true, 1], "the run kept the page: a later part asks Parallel nothing");
});

test("a page of unclosed `](` is read whole, with every real link it holds, and an ordinary page's links are the same as before", async () => {
  const answering = (fullContent) => async () => new Response(JSON.stringify({ results: [{ url: PUBLIC, title: "Links", full_content: fullContent }], errors: [] }), { status: 200, headers: { "content-type": "application/json" } });
  const links = Array.from({ length: 200 }, (_, n) => `[l${n}](https://links.example/${n}) `).join("");
  // Each unclosed `](` used to be scanned to the end of the text again, quadratic in the page's length. This checks what
  // such a page reads, not how long it takes: a wall-clock bound flakes on a loaded runner.
  for (const reps of [40_000, 450_000]) {
    const hostile = `${links}${"](".repeat(reps)}`;
    const read = await parallelExtract(CANARY, answering(hostile)).read(PUBLIC);
    assert.deepEqual([read.ok, read.links.length + (read.links_omitted ?? 0)], [true, 200], `${hostile.length.toLocaleString("en-US")} characters read: the 200 real links, within the caps or counted`);
  }
  const ordinary = "See [a](https://a.example/x), [w](https://en.wikipedia.org/wiki/Foo_(bar)) and [a again](https://a.example/x#part), then ]( broken, [rel](/relative) and [b](https://b.example/y).";
  const read = await parallelExtract(CANARY, answering(ordinary)).read(PUBLIC);
  assert.deepEqual(read.links, ["https://a.example/x", "https://en.wikipedia.org/wiki/Foo_(bar)", "https://b.example/y"]);
});


test("a markdown read's part lists only the links its own text does not write, within the caps, counting the rest; a page fetched directly lists them all", async () => {
  const answering = (fullContent) => async () => new Response(JSON.stringify({ results: [{ url: PUBLIC, title: "Links", full_content: fullContent }], errors: [] }), { status: 200, headers: { "content-type": "application/json" } });
  const early = "See [a](https://a.example/x), [a's part](https://a.example/x#part), https://plain.example/p and [w](https://en.wikipedia.org/wiki/Foo_(bar)).";
  const late = "Then [b](https://b.example/y) and [c](https://c.example/z), and [a](https://a.example/x) again.";
  const content = `${early}\n\n${"word ".repeat(400)}\n\n${late}`;
  const read = await parallelExtract(CANARY, answering(content)).read(PUBLIC);
  assert.deepEqual(read.links, ["https://a.example/x", "https://plain.example/p", "https://en.wikipedia.org/wiki/Foo_(bar)", "https://b.example/y", "https://c.example/z"], "the read holds every link, as before");
  const first = await webFetch(PUBLIC, { ...network(), parallel: parallelExtract(CANARY, answering(content)), maxChars: 1_000 });
  assert.ok(first.text.includes(early) && !first.text.includes("https://b.example/y"), "the first part writes the early links alone");
  assert.deepEqual([first.links, "links_omitted" in first], [["https://b.example/y", "https://c.example/z"], false], "only the links past the part are listed");
  const whole = await webFetch(PUBLIC, { ...network(), parallel: parallelExtract(CANARY, answering(content)) });
  assert.deepEqual([whole.text, whole.links, "links_omitted" in whole], [content, [], false], "a part holding the whole page lists none");
  // 10 links in the first part, 300 past it: the caps apply to the 300, and links_omitted counts those of them left out.
  const many = `${Array.from({ length: 10 }, (_, n) => `[e${n}](https://early.example/${n})`).join(" ")}\n\n${"word ".repeat(1_000)}\n\n${Array.from({ length: 300 }, (_, n) => `[l${n}](https://late.example/${n})`).join(" ")}`;
  const capped = await webFetch(PUBLIC, { ...network(), parallel: parallelExtract(CANARY, answering(many)), maxChars: 3_000 });
  assert.deepEqual([capped.links.length, capped.links_omitted, capped.links.some((link) => link.includes("early.example"))], [pages.LINKS_CAP, 300 - pages.LINKS_CAP, false], "200 of the 300 the part does not write, the other 100 counted");
  assert.deepEqual(capped.links.slice(0, 2), ["https://late.example/0", "https://late.example/1"], "in page order");
  // The direct fetch's text is the HTML reader's: its links stay its link targets, each listed, as before.
  const html = `<html><head><title>Direct</title></head><body><p>See <a href="https://a.example/x">a</a> and <a href="/rel">rel</a>.</p></body></html>`;
  const direct = await webFetch(PUBLIC, { ...network(), fetchImpl: async () => new Response(html, { status: 200, headers: { "content-type": "text/html" } }) });
  assert.deepEqual([direct.via, direct.text.includes("](https://a.example/x)"), direct.links], ["direct", true, ["https://a.example/x", "http://public.example/rel"]], "a direct fetch lists the link its text writes too");
});

test("a read under way is never evicted: nine pages at once, then the first again while they are all being read, is still one extract for the first", async () => {
  const asked = [];
  const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // Parallel answers each URL after 150 ms, with the URL it was asked for.
  const send = async (_url, init) => {
    const body = JSON.parse(init.body);
    asked.push(body.urls[0]);
    await later(150);
    return new Response(JSON.stringify({ results: [{ url: body.urls[0], title: "Page", full_content: `page ${body.urls[0]} ${"x".repeat(200)}` }], errors: [] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const extract = parallelExtract(CANARY, send);
  const held = new web.Pages();
  const urls = Array.from({ length: web.PAGES_HELD + 1 }, (_, n) => `${PUBLIC}${n}`);
  const read = (url) => webFetch(url, { ...network(), parallel: extract, pages: held });
  const pages = await Promise.all([...urls.map(read), later(20).then(() => read(urls[0]))]);
  assert.ok(pages.every((page) => page.ok && page.via === "parallel"), JSON.stringify(pages.map((page) => [page.ok, page.via, page.error])));
  assert.equal(asked.filter((url) => url === urls[0]).length, 1, `the first page is one extract while it is being read: ${JSON.stringify(asked)}`);
  assert.equal(asked.length, urls.length, "one extract a page");
  assert.ok(held.size <= web.PAGES_HELD, `once every read is done, the run keeps at most ${web.PAGES_HELD}: ${held.size}`);
});

test("a call stopped before its page arrived says so: not via direct, as no page was fetched for it, and its error says the call was stopped", async () => {
  const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const send = async () => {
    await later(150);
    return new Response(JSON.stringify({ results: [{ url: PUBLIC, title: "Slow", full_content: "slow page" }], errors: [] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const extract = parallelExtract(CANARY, send);
  const soon = new AbortController();
  const [page] = await Promise.all([webFetch(PUBLIC, { ...network(), parallel: extract, pages: new web.Pages(), signal: soon.signal }), later(30).then(() => soon.abort())]);
  assert.equal(page.ok, false);
  assert.notEqual(page.via, "direct", "a page never fetched is not said to have been fetched directly");
  assert.equal(page.via, "stopped");
  assert.match(page.error, /stopped before the page arrived/);
  assert.equal(page.parallel, undefined, "no reason why Parallel gave no page: it was not asked to stop");
});

test("only reads that have ended count toward the run's pages: one page done while eight are still being read stays, and its next part asks nothing", async () => {
  const asked = [];
  const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const urls = Array.from({ length: web.PAGES_HELD + 1 }, (_, n) => `${PUBLIC}${n}`);
  const quick = urls[web.PAGES_HELD];
  // Parallel answers the last URL at once and the other eight after 300 ms.
  const send = async (_url, init) => {
    const url = JSON.parse(init.body).urls[0];
    asked.push(url);
    await later(url === quick ? 5 : 300);
    return new Response(JSON.stringify({ results: [{ url, title: "Page", full_content: `page ${url} ${"y ".repeat(15_000)}` }], errors: [] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const extract = parallelExtract(CANARY, send);
  const held = new web.Pages();
  const read = (url, offset) => webFetch(url, { ...network(), parallel: extract, pages: held, ...(offset ? { offset } : {}) });
  const slow = urls.slice(0, web.PAGES_HELD).map((url) => read(url));
  const first = await read(quick);
  assert.equal(first.ok, true, first.error);
  const next = await read(quick, 20_000);
  assert.equal(next.ok, true, next.error);
  assert.equal(asked.filter((url) => url === quick).length, 1, `the page that ended while eight were being read is kept: its next part asks Parallel nothing: ${JSON.stringify(asked)}`);
  await Promise.all(slow);
  assert.equal(asked.length, urls.length, "one extract a page");
});
