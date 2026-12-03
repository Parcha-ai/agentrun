// web_fetch's direct fetch of a page whose links pi-browser's readPage stopped resolving at its caps: the first part says
// so (links_truncated), so a model reading links and links_omitted knows they count only the page's first links. A page
// within the caps says nothing of it, and no later part repeats it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readPage } from "@parcha/pi-browser";
import { guard, webFetch } from "./support.mjs";

const URL_ = "http://public.example/links";
const reader = { ...guard, html: (html, url, options) => readPage(html, url, { ...options, deadlineMs: 2 ** 31 - 1 }) };
const net = (html) => ({ guard: reader, lookup: async () => ["93.184.216.34"], fetchImpl: async () => new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }) });

test("a page whose links readPage cut says links_truncated with its first part, and with no later part", async () => {
  // 30,000 copies of one relative href against a 200-character base: one link, 30,000 resolutions, past the cap.
  const base = `http://public.example/${"b".repeat(200)}`;
  const body = `<p>${"word ".repeat(10_000)}</p>${'<a href="?same">s</a>'.repeat(30_000)}<a href="/last">l</a>`;
  const html = `<html><head><base href="${base}"></head><body>${body}</body></html>`;
  const first = await webFetch(URL_, net(html));
  assert.equal(first.ok, true, first.error);
  assert.deepEqual([first.via, first.links, first.links_truncated, "links_omitted" in first], ["direct", [`${base}?same`], true, false]);
  assert.ok(first.next_offset, "the page has a later part");
  const later = await webFetch(URL_, { ...net(html), offset: first.next_offset });
  assert.deepEqual([later.links, "links_truncated" in later], [[], false]);
});

test("a page within the caps says nothing of links_truncated", async () => {
  const page = await webFetch(URL_, net('<html><body><a href="/a">a</a><a href="/b">b</a></body></html>'));
  assert.deepEqual([page.links, "links_truncated" in page], [["http://public.example/a", "http://public.example/b"], false]);
});
