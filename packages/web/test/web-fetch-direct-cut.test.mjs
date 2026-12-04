// web_fetch's direct fetch of a page cut before it was read: pi-browser's readPage cuts a page's HTML at 1,000,000
// characters, so the text is the start of the page's. Every part of it says so (html_chars, the page's whole length)
// and none gives the text it read as the page's whole length (no original_chars); truncated and next_offset say only
// that more parts follow. The model reads the cut in words too: the line after the JSON of the part no part follows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PUBLIC_MAX_BYTES, READ_MAX_CHARS, readPage } from "@parcha/pi-browser";
import { HTML_READ_CHARS, PAGE_MAX_BYTES, Pages } from "../dist/server.js";
import { webFetchText } from "../dist/index.js";
import { guard, webFetch } from "./support.mjs";

const URL_ = "http://public.example/big";
/** The line after a part's JSON, as the model reads it after the page. */
const where = (page) => webFetchText(page).slice(JSON.stringify(page).length + 1) || undefined;
/** What the part no part follows says of a page cut before it was read: where it was cut, readPage's own bound. */
const CUT = "The page was cut at 1,000,000 characters of HTML before reading; the rest wasn't read.";
/** serve's guard, its readPage given no deadline: these pages are read to test the cut, and a loaded runner that ran the
 *  conversion past readPage's own (READ_DEADLINE_MS) would read them as plain text, the heading without its "# ". The
 *  longest timer Node keeps (2^31 - 1 ms); readPage clears it when the conversion answers. */
const unhurried = { ...guard, html: (html, url, options) => readPage(html, url, { ...options, deadlineMs: 2 ** 31 - 1 }) };
const net = (html) => ({ guard: unhurried, lookup: async () => ["93.184.216.34"], fetchImpl: async () => new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }) });

test("a page whose HTML was cut before it was read gives the page's whole length in html_chars and no original_chars, in one part, and its line says where it was cut", async () => {
  const html = `<html><head><title>Big</title></head><body><h1>Big page</h1>${'<div class="row"><span class="cell"></span></div>\n'.repeat(30_000)}<p>The end.</p></body></html>`;
  const page = await webFetch(URL_, net(html));
  assert.equal(page.ok, true, page.error);
  assert.deepEqual([page.via, "truncated" in page, page.html_chars, "original_chars" in page, "converted" in page], ["direct", false, html.length, false, false], "its text is one part, converted to markdown: none follows");
  assert.match(page.text, /^# Big page/);
  assert.ok(!page.text.includes("The end."), "past the cut");
  assert.equal(READ_MAX_CHARS, 1_000_000, "readPage's bound, which the line names");
  assert.equal(where(page), CUT, "one part, none follows: the model is told the page was cut");
});

test("a page read whole says nothing of a cut, nor of how it was converted", async () => {
  const page = await webFetch(URL_, net("<html><body><h1>Small</h1></body></html>"));
  assert.equal(page.text, "# Small");
  assert.deepEqual(["truncated" in page, "html_chars" in page, "converted" in page], [false, false, false]);
  assert.equal(where(page), undefined, "and no line");
});

test("a cut page read in parts to its end: every part gives html_chars and none original_chars; truncated and next_offset only while a part follows; each part's line names the call that reads on, and the last part's says where the page was cut", async () => {
  const html = `<html><head><title>Long</title></head><body><h1>Long page</h1>${Array.from({ length: 40_000 }, (_, i) => `<p>Paragraph ${i} of the page, with its words.</p>`).join("\n")}<p>The end.</p></body></html>`;
  const parts = [];
  for (let offset = 0, i = 0; i < 100; i += 1) {
    const page = await webFetch(URL_, { ...net(html), offset, maxChars: 50_000 });
    assert.equal(page.ok, true, page.error);
    assert.deepEqual([page.html_chars, "original_chars" in page, "converted" in page], [html.length, false, false], `part ${i}, converted to markdown`);
    parts.push(page);
    if (!page.truncated) { assert.equal("next_offset" in page, false, "the last part names no next"); break; }
    assert.equal(page.next_offset, offset + page.chars, `part ${i} names where the next begins`);
    assert.equal(where(page), `Characters ${offset}-${page.next_offset} of a longer page: call web_fetch again with offset=${page.next_offset} for the rest.`, `part ${i}'s line`);
    offset = page.next_offset;
  }
  assert.ok(parts.length > 3, `${parts.length} parts`);
  assert.equal(where(parts.at(-1)), CUT, "the last part: the model is told the page was cut");
  const text = parts.map((page) => page.text).join("");
  assert.match(text, /^# Long page\n\nParagraph 0 of the page, with its words\./);
  assert.ok(!text.includes("The end."), "the page's end is past the cut");
});

test("a cut page read in parts from the run's pages: fetched once, every part gives html_chars, and the last part, read from memory, still says where the page was cut", async () => {
  const html = `<html><head><title>Long</title></head><body><h1>Long page</h1>${Array.from({ length: 40_000 }, (_, i) => `<p>Paragraph ${i} of the page, with its words.</p>`).join("\n")}<p>The end.</p></body></html>`;
  let fetched = 0;
  const { lookup, fetchImpl } = net(html);
  const counted = async (...args) => (fetched++, fetchImpl(...args));
  const pages = new Pages();
  const parts = [];
  for (let offset = 0, i = 0; i < 100; i += 1) {
    const page = await webFetch(URL_, { guard: unhurried, lookup, fetchImpl: counted, pages, offset, maxChars: 50_000 });
    assert.deepEqual([page.ok, page.html_chars, "original_chars" in page, "converted" in page], [true, html.length, false, false], `part ${i}, converted to markdown`);
    parts.push(page);
    if (!page.truncated) break;
    offset = page.next_offset;
  }
  assert.ok(parts.length > 3, `${parts.length} parts`);
  assert.equal(fetched, 1, "one fetch for every part");
  assert.equal(where(parts.at(-1)), CUT, "the last part, from memory: the model is told the page was cut");
});

test("web's bounds are pi-browser's, which serve injects: HTML_READ_CHARS is readPage's cut (READ_MAX_CHARS) and PAGE_MAX_BYTES publicFetch's byte cap (PUBLIC_MAX_BYTES)", () => {
  assert.equal(HTML_READ_CHARS, READ_MAX_CHARS);
  assert.equal(PAGE_MAX_BYTES, PUBLIC_MAX_BYTES);
});
