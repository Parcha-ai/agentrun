// A Web's pages: what it read, kept so a page is read once a run. Two calls for one page at once share one read; a later
// fragment of a page reads the run's page; a read that fails is not kept; past PAGES_HELD ended reads the least recently
// used goes first, and a read under way is never pushed out; each call is handed its own page, its links array included; and each
// Web keeps its own pages, so two Webs in one process never share a read. Pinned through createWeb, on a fake network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { publicCheck, publicFetch, readPage } from "@parcha/pi-browser";
import * as web from "./fixtures/web-entries.mjs";

const HOST = "http://pages.example/";

/** A direct-only Web on a fake network: each page `page <url>`, except a path whose `answers` say otherwise (a status, or
 *  a promise the fetch waits on first). `dialled` lists each URL a request was made for, as sent (no fragment). */
function pagesWeb({ answers = {}, extra = {} } = {}) {
  const dialled = [];
  const lookup = async () => ["93.184.216.34"];
  const fetchImpl = async (url) => {
    const sent = new URL(url.href);
    sent.hash = "";
    dialled.push(sent.href);
    const how = answers[sent.pathname]?.shift?.() ?? {};
    await how.wait;
    return new Response(`page ${sent.href}`, { status: how.status ?? 200, headers: { "content-type": "text/plain" } });
  };
  const guard = { fetch: (url, options) => publicFetch(url, { lookup, fetchImpl, ...options }), check: (url, options) => publicCheck(url, { lookup, ...options }), html: readPage };
  return { dialled, w: web.createWeb({ order: { search: [], fetch: ["direct"] }, guard, ...extra }) };
}

/** A promise and the function that settles it. */
function gate() {
  let open;
  const wait = new Promise((resolve) => (open = resolve));
  return { wait, open };
}

const seen = ({ answer, receipt }) => ({ ok: answer.ok, url: answer.url, text: answer.text, cache: receipt.cache, tries: receipt.tries.map((one) => one.provider) });

test("two calls for one page at once share one read: one request, the same page, and the call that joined it records no turn of its own and says cache hit", async () => {
  const open = gate();
  const { dialled, w } = pagesWeb({ answers: { "/shared": [{ wait: open.wait }] } });
  const both = Promise.all([w.fetch(`${HOST}shared`), w.fetch(`${HOST}shared`)]);
  open.open();
  const [first, second] = await both;
  assert.deepEqual(dialled, [`${HOST}shared`]);
  assert.deepEqual(seen(first), { ok: true, url: `${HOST}shared`, text: `page ${HOST}shared`, cache: undefined, tries: ["direct"] });
  assert.deepEqual(seen(second), { ok: true, url: `${HOST}shared`, text: `page ${HOST}shared`, cache: "hit", tries: [] });
});

test("a read started for one fragment is the page for every fragment: each call's answer names the fragment it asked for, with one request, at once or later", async () => {
  const open = gate();
  const { dialled, w } = pagesWeb({ answers: { "/doc": [{ wait: open.wait }] } });
  const both = Promise.all([w.fetch(`${HOST}doc#a`), w.fetch(`${HOST}doc#b`)]);
  open.open();
  const [a, b] = await both;
  const none = await w.fetch(`${HOST}doc`);
  const c = await w.fetch(`${HOST}doc#c`);
  const cased = await w.fetch("HTTP://Pages.Example/doc#a");
  assert.deepEqual(dialled, [`${HOST}doc`], "one request, with no fragment");
  assert.deepEqual([a, b, none, c, cased].map(seen), [
    { ok: true, url: `${HOST}doc#a`, text: `page ${HOST}doc`, cache: undefined, tries: ["direct"] },
    { ok: true, url: `${HOST}doc#b`, text: `page ${HOST}doc`, cache: "hit", tries: [] },
    { ok: true, url: `${HOST}doc`, text: `page ${HOST}doc`, cache: "hit", tries: [] },
    { ok: true, url: `${HOST}doc#c`, text: `page ${HOST}doc`, cache: "hit", tries: [] },
    { ok: true, url: `${HOST}doc#a`, text: `page ${HOST}doc`, cache: "hit", tries: [] },
  ], "a call with no fragment is handed the page with none; one whose host's case differs, the read's own name");
});

test("a read that fails is not kept: the calls that shared it share the failure, and the next call reads the page again", async () => {
  const open = gate();
  const { dialled, w } = pagesWeb({ answers: { "/flaky": [{ wait: open.wait, status: 503 }, { status: 200 }] } });
  const both = Promise.all([w.fetch(`${HOST}flaky`), w.fetch(`${HOST}flaky`)]);
  open.open();
  const [first, joined] = await both;
  assert.deepEqual([first.answer.ok, joined.answer.ok, joined.receipt.cache], [false, false, "hit"], "the joined call shares the failed read");
  const again = await w.fetch(`${HOST}flaky`);
  assert.deepEqual(seen(again), { ok: true, url: `${HOST}flaky`, text: `page ${HOST}flaky`, cache: undefined, tries: ["direct"] });
  assert.deepEqual(dialled, [`${HOST}flaky`, `${HOST}flaky`]);
});

test("past PAGES_HELD pages, the least recently used goes first: a page used again stays, and the page it outlived is read again", async () => {
  assert.equal(web.PAGES_HELD, 8);
  const { dialled, w } = pagesWeb();
  const read = (n) => w.fetch(`${HOST}${n}`);
  for (let n = 0; n < web.PAGES_HELD; n++) await read(n);
  assert.equal((await read(0)).receipt.cache, "hit", "page 0 used again");
  await read(8);
  assert.equal((await read(0)).receipt.cache, "hit", "page 0 stays");
  for (let n = 2; n <= 8; n++) assert.equal((await read(n)).receipt.cache, "hit", `page ${n} stays`);
  assert.equal((await read(1)).receipt.cache, undefined, "page 1, the least recently used, went");
  assert.deepEqual(dialled.slice(web.PAGES_HELD), [`${HOST}8`, `${HOST}1`]);
  assert.equal((await read(0)).receipt.cache, undefined, "and page 0, then the least recently used, went for it");
});

test("a read under way is never pushed out and does not count: eight pages ended and one under way, the eight stay; once it ends, the oldest goes", async () => {
  const open = gate();
  const { dialled, w } = pagesWeb({ answers: { "/slow": [{ wait: open.wait }] } });
  const slow = w.fetch(`${HOST}slow`);
  for (let n = 0; n < web.PAGES_HELD; n++) await w.fetch(`${HOST}${n}`);
  for (let n = 0; n < web.PAGES_HELD; n++) assert.equal((await w.fetch(`${HOST}${n}`)).receipt.cache, "hit", `page ${n} stays while slow is read`);
  const joined = w.fetch(`${HOST}slow`);
  open.open();
  assert.equal((await slow).answer.ok, true);
  assert.equal((await joined).receipt.cache, "hit", "the read under way was still the run's");
  assert.equal((await w.fetch(`${HOST}0`)).receipt.cache, undefined, "slow ended last-used, so page 0, the oldest, went");
  assert.deepEqual(dialled.filter((url) => url === `${HOST}slow`), [`${HOST}slow`]);
});

test("each call is handed its own page: changing one answer, its links array included, changes no later answer for the page, nor its next part", async () => {
  // Until PR 4 the copy was shallow: every call's links array was the cached read's, so a caller that pushed to one
  // changed what every later call for the page got. The answer holds no other array or object; each is now its own.
  const { w } = pagesWeb();
  const first = await w.fetch(`${HOST}copy#a`);
  assert.deepEqual(first.answer.links, [`${HOST}copy`], "the URL the text writes");
  first.answer.text = "changed";
  first.answer.url = "https://changed.example/";
  first.answer.links.push("https://pushed.example/");
  const second = await w.fetch(`${HOST}copy#a`);
  second.answer.links.length = 0;
  const renamed = await w.fetch(`${HOST}copy#b`);
  renamed.answer.text = "changed too";
  renamed.answer.links[0] = "https://replaced.example/";
  const third = await w.fetch(`${HOST}copy#b`);
  assert.notEqual(second.answer, first.answer);
  for (const [answer, url] of [[second.answer, `${HOST}copy#a`], [renamed.answer, `${HOST}copy#b`], [third.answer, `${HOST}copy#b`]]) {
    assert.equal(answer.url, url);
  }
  assert.deepEqual([third.answer.text, third.answer.links], [`page ${HOST}copy`, [`${HOST}copy`]], "the page as it was read");
  const objects = (answer) => Object.entries(answer).filter(([, value]) => typeof value === "object" && value !== null).map(([key]) => key);
  assert.deepEqual(objects(third.answer), ["links"], "the one array or object a page's answer holds");
  const part = await w.fetch(`${HOST}copy#a`, { part: { offset: 5 } });
  assert.equal(part.answer.text, `${HOST}copy`);
});

test("calls sharing one read at once are each handed their own page, a failed one too: changing one answer changes no other", async () => {
  for (const status of [200, 503]) {
    const open = gate();
    const { w } = pagesWeb({ answers: { "/both": [{ wait: open.wait, status }] } });
    const both = Promise.all([w.fetch(`${HOST}both`), w.fetch(`${HOST}both`)]);
    open.open();
    const [one, two] = (await both).map(({ answer }) => answer);
    assert.equal(two.ok, status === 200, String(status));
    assert.notEqual(one, two, `${status}: two answers, not one object`);
    one.links.push("https://pushed.example/");
    one.text = "changed";
    assert.deepEqual([two.text.includes("changed"), two.links.includes("https://pushed.example/")], [false, false], String(status));
  }
});

test("webFetch given a Pages hands each call its own links: one pushed to is not in the next call's answer", async () => {
  const held = new web.Pages();
  const { dialled, fetch } = directFetch();
  const first = await fetch(`${HOST}links`, { pages: held });
  first.links.push("https://pushed.example/");
  const second = await fetch(`${HOST}links`, { pages: held });
  assert.deepEqual([dialled.length, second.links], [1, [`${HOST}links`]]);
});

test("two Webs in one process keep their own pages: a page one read is read again by the other, never a cache hit, and neither evicts the other's", async () => {
  const one = pagesWeb();
  const two = pagesWeb();
  const url = `${HOST}both`;
  assert.equal((await one.w.fetch(url)).receipt.cache, undefined);
  assert.equal((await two.w.fetch(url)).receipt.cache, undefined, "the second Web reads the page itself");
  assert.deepEqual([one.dialled, two.dialled], [[url], [url]]);
  for (let n = 0; n <= web.PAGES_HELD; n++) await two.w.fetch(`${HOST}${n}`);
  assert.equal((await one.w.fetch(url)).receipt.cache, "hit", "the first Web's page stays whatever the second reads");
  assert.equal((await two.w.fetch(url)).receipt.cache, undefined, "the second evicted its own");
});

test("webFetch given no pages keeps nothing: each call reads the page", async () => {
  const dialled = [];
  const lookup = async () => ["93.184.216.34"];
  const fetchImpl = async (url) => (dialled.push(url.href), new Response("plain", { status: 200, headers: { "content-type": "text/plain" } }));
  const guard = { fetch: (url, options) => publicFetch(url, { lookup, fetchImpl, ...options }), check: (url, options) => publicCheck(url, { lookup, ...options }), html: readPage };
  for (let n = 0; n < 2; n++) assert.equal((await web.webFetch(`${HOST}none`, { guard, order: ["direct"] })).ok, true);
  assert.deepEqual(dialled, [`${HOST}none`, `${HOST}none`]);
});

// The page cache is an object: Pages, one a Web, each page an entry being read or read, its least recently used order
// kept in it alone. A caller of webFetch who keeps pages across calls makes one with new Pages().

/** webFetch, direct only, on a fake network whose every page is `page <url>`; `dialled` lists each request. */
function directFetch() {
  const dialled = [];
  const lookup = async () => ["93.184.216.34"];
  const fetchImpl = async (url) => (dialled.push(url.href), new Response(`page ${url.href}`, { status: 200, headers: { "content-type": "text/plain" } }));
  const guard = { fetch: (url, options) => publicFetch(url, { lookup, fetchImpl, ...options }), check: (url, options) => publicCheck(url, { lookup, ...options }), html: readPage };
  return { dialled, fetch: (url, options = {}) => web.webFetch(url, { guard, order: ["direct"], ...options }) };
}

test("new Pages() is a run's pages for webFetch: it holds each page by its key, the least recently used first, at most PAGES_HELD ended reads", async () => {
  const held = new web.Pages();
  const { dialled, fetch } = directFetch();
  assert.deepEqual([held.size, [...held.keys()]], [0, []]);
  for (let n = 0; n <= web.PAGES_HELD; n++) await fetch(`${HOST}${n}#part`, { pages: held });
  await fetch("HTTP://Pages.Example/1", { pages: held });
  assert.equal(dialled.length, web.PAGES_HELD + 1, "page 1 came from the pages");
  assert.deepEqual([...held.keys()], [2, 3, 4, 5, 6, 7, 8, 1].map((n) => `${HOST}${n}`), "page 0 went first; page 1, used again, is last");
  assert.equal(held.size, web.PAGES_HELD);
  assert.deepEqual([held.has(`${HOST}1#other`), held.has(`${HOST}0`), held.has("not a url")], [true, false, false]);
});

test("a read under way is in its pages until it ends; one that fails then leaves them", async () => {
  const held = new web.Pages();
  let fail;
  const lookup = async () => ["93.184.216.34"];
  const fetchImpl = () => new Promise((resolve) => (fail = () => resolve(new Response("down", { status: 503 }))));
  const guard = { fetch: (url, options) => publicFetch(url, { lookup, fetchImpl, ...options }), check: (url, options) => publicCheck(url, { lookup, ...options }), html: readPage };
  const reading = web.webFetch(`${HOST}down`, { guard, order: ["direct"], pages: held });
  assert.equal(held.has(`${HOST}down`), true, "kept from the read's start");
  for (let turn = 0; !fail && turn < 1_000; turn++) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(fail, "the fetch was sent");
  fail();
  assert.equal((await reading).ok, false);
  assert.deepEqual([held.has(`${HOST}down`), held.size], [false, 0]);
});

test("webFetch given anything but a Pages for its pages, a Map among them, is refused before anything is read", async () => {
  const { dialled, fetch } = directFetch();
  for (const pages of [new Map(), {}, "pages"]) {
    await assert.rejects(fetch(`${HOST}map`, { pages }), { name: "TypeError", message: "webFetch: pages must be a Pages (new Pages())" });
  }
  assert.deepEqual(dialled, []);
});
