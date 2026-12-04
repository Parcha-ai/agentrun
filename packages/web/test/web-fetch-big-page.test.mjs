// A page bigger than web_fetch reads. The guarded direct fetch reads a body's first 5 MiB (PAGE_MAX_BYTES) and answers
// them as the page's start, saying on every part that it was cut (cut_bytes) and on the last that the rest wasn't
// read, where it used to refuse the page whole with no text. A page's text past PAGE_READ_MAX_CHARS stays out of
// paging's reach, and every part that shows it says so. Of either, the line names the run's tool that keeps a URL
// whole as a file (webFetchText's `save`) where one is given, and nothing where none is. The network is a table: no
// socket, no key.
import assert from "node:assert/strict";
import test from "node:test";
import { publicFetch } from "@parcha/pi-browser";
import { createWeb } from "../dist/index.js";
import { deciderFrom, PAGE_MAX_BYTES, PAGE_READ_MAX_CHARS, webFetchText } from "../dist/server.js";
import { scoringProvider } from "./fixtures/decide-runs.mjs";
import { guard } from "./support.mjs";

const MIB = 1024 * 1024;
const lookup = async () => ["93.184.216.34"];
const served = (body, headers = {}) => async () => new Response(body, { status: 200, headers: { "content-type": "text/plain; charset=utf-8", ...headers } });
/** `n` characters of numbered lines, so a part out of order or missing shows. */
function lines(n) {
  let out = "";
  for (let i = 0; out.length < n; i += 1) out += `line ${String(i).padStart(8, "0")} of a long public text page.\n`;
  return out.slice(0, n);
}
const web = () => createWeb({ order: { search: [], fetch: ["direct"] }, guard });
const lastLine = (text) => text.split("\n").at(-1);
const SAVES = /save it as a file with web_save \(its url, and a path whose extension names its type, such as page\.txt or page\.html\), then read that file\.$/;

/** Every part of the page at `url`, read by following next_offset from offset 0, 50,000 characters a part. */
async function allParts(w, url, fetchImpl) {
  const parts = [];
  for (let offset = 0; parts.length < 200; ) {
    const { answer } = await w.fetch(url, { lookup, fetchImpl, part: { maxChars: 50_000, ...(offset ? { offset } : {}) } });
    parts.push(answer);
    if (answer.next_offset === undefined) return parts;
    offset = answer.next_offset;
  }
  throw new Error("more than 200 parts");
}

test("a body over 5 MiB, its length stated, answers its first part, cut at 5 MiB and saying so, not an empty refusal", async () => {
  const body = lines(6 * MIB);
  const { answer } = await web().fetch("http://public.example/huge", { lookup, fetchImpl: served(body, { "content-length": String(body.length) }), part: { maxChars: 50_000 } });
  assert.equal(answer.ok, true, webFetchText(answer).slice(0, 300));
  assert.equal(answer.via, "direct");
  assert.equal(answer.cut_bytes, PAGE_MAX_BYTES);
  assert.equal(answer.text, body.slice(0, answer.text.length));
  assert.ok(answer.text.length > 40_000, `a part of ${answer.text.length}`);
  assert.equal(answer.truncated, true);
  assert.equal(answer.original_chars, undefined, "the page's length is not known: only its start was read");
  assert.match(lastLine(webFetchText(answer)), /^Characters 0-\d+ of a longer page: call web_fetch again with offset=\d+ for the rest\.$/);
  assert.match(lastLine(webFetchText(answer, "web_fetch", "web_save")), SAVES);
});

test("a body that never ends answers its first part, cut at 5 MiB, the rest never read", async () => {
  const chunk = new TextEncoder().encode(lines(64 * 1024));
  let pulled = 0;
  const endless = async () => new Response(new ReadableStream({ pull: (c) => { pulled += 1; c.enqueue(chunk); } }), { status: 200, headers: { "content-type": "text/plain" } });
  const { answer } = await web().fetch("http://public.example/endless", { lookup, fetchImpl: endless, part: { maxChars: 50_000 } });
  assert.equal(answer.ok, true, webFetchText(answer).slice(0, 300));
  assert.equal(answer.cut_bytes, PAGE_MAX_BYTES);
  assert.ok(answer.text.length > 0);
  // 5 MiB in 64 KiB chunks is 80: the stream is read to the cap and one chunk past it, then cancelled.
  assert.ok(pulled <= 83, `${pulled} chunks pulled`);
});

test("the last part of a body cut at 5 MiB, with its text inside paging's reach, says the rest wasn't read", async () => {
  // Three bytes a character: 5 MiB holds about 1.75 million characters, more than paging reaches, so a smaller cap
  // through the guard shows the line where the text ends first.
  const body = "€".repeat(3 * MIB);
  const small = { ...guard, fetch: (url, options) => publicFetch(url, { ...options, maxBytes: 120_000 }) };
  const w = createWeb({ order: { search: [], fetch: ["direct"] }, guard: small });
  const parts = await allParts(w, "http://public.example/euros", served(body));
  const last = parts.at(-1);
  assert.equal(parts.map((part) => part.text).join(""), "€".repeat(40_000), "the first 120,000 bytes, whole characters only");
  assert.ok(parts.every((part) => part.cut_bytes === PAGE_MAX_BYTES), "every part says the body was cut");
  assert.equal(last.beyond_read, undefined);
  assert.equal(lastLine(webFetchText(last)), "The page is longer than the 5 MiB web_fetch reads, so its text here is only the start; the rest wasn't read.");
  assert.match(lastLine(webFetchText(last, "web_fetch", "web_save")), SAVES);
});

test("a cut that splits a character drops it, never ending the text in a replacement character", async () => {
  const body = `${"a".repeat(9)}€€€`;
  const { answer } = await createWeb({ order: { search: [], fetch: ["direct"] }, guard: { ...guard, fetch: (url, options) => publicFetch(url, { ...options, maxBytes: 11 }) } }).fetch("http://public.example/split", { lookup, fetchImpl: served(body) });
  assert.equal(answer.ok, true);
  assert.equal(answer.text, "a".repeat(9));
});

test("a 3.3 MB text past paging's reach says so on every part, and names the run's save tool where one is given", async () => {
  const body = lines(3_300_000);
  const parts = await allParts(web(), "http://public.example/pg2600.txt", served(body));
  assert.equal(parts.map((part) => part.text).join(""), body.slice(0, PAGE_READ_MAX_CHARS), "paging reads the first million characters, in order");
  assert.ok(parts.every((part) => part.original_chars === body.length && part.cut_bytes === undefined));
  assert.match(lastLine(webFetchText(parts[0])), /^Characters 0-\d+ of 3300000 \(web_fetch reads only its first 1,000,000\): call web_fetch again with offset=\d+ for the rest\.$/);
  assert.match(lastLine(webFetchText(parts.at(-1))), /^Characters \d+-1000000 of 3300000: the page goes on, but web_fetch reads only a page's first 1,000,000 characters\.$/);
  for (const part of parts) {
    assert.match(lastLine(webFetchText(part, "web_fetch", "web_save")), SAVES);
    assert.doesNotMatch(webFetchText(part), /web_save/, "no save tool given, none named");
  }
});

test("a page read whole names no save tool, given one or not", async () => {
  const small = lines(1_000);
  const { answer } = await web().fetch("http://public.example/small", { lookup, fetchImpl: served(small) });
  assert.equal(answer.text, small);
  assert.equal(answer.cut_bytes, undefined);
  assert.equal(answer.truncated, undefined);
  assert.equal(webFetchText(answer, "web_fetch", "web_save"), webFetchText(answer));
  const mid = lines(120_000);
  const parts = await allParts(web(), "http://public.example/mid", served(mid));
  assert.equal(parts.map((part) => part.text).join(""), mid);
  for (const part of parts) assert.doesNotMatch(webFetchText(part, "web_fetch", "web_save"), /web_save/);
});

test("an objective's answer for a page cut before it was read says only its start was searched, and names the save tool where given", async () => {
  const decider = () => deciderFrom(scoringProvider({}).provider, { price: { requestUsd: 0.0002 } });
  const objective = "the line numbered 00000042";
  // A body cut at 5 MiB, whose text is still inside paging's reach (three bytes a character, through a lower cap).
  const small = { ...guard, fetch: (url, options) => publicFetch(url, { ...options, maxBytes: 120_000 }) };
  const cut = (await createWeb({ order: { search: [], fetch: ["direct"] }, guard: small, judge: { decider: decider() } }).fetch("http://public.example/euros", { lookup, fetchImpl: served("€".repeat(3 * MIB)), find: objective })).answer;
  assert.ok(Array.isArray(cut.found), JSON.stringify(cut).slice(0, 300));
  assert.equal(cut.cut_bytes, PAGE_MAX_BYTES);
  const line = "These chunks are from the start of the page alone: web_fetch didn't read the rest, so it wasn't searched.";
  assert.equal(lastLine(webFetchText(cut)), line);
  assert.equal(lastLine(webFetchText(cut, "web_fetch", "web_save")), `${line} To keep the whole page, save it as a file with web_save (its url, and a path whose extension names its type, such as page.txt or page.html), then read that file.`);
  // A page read whole: its found answer says nothing more, given a save tool or not.
  const whole = (await createWeb({ order: { search: [], fetch: ["direct"] }, guard, judge: { decider: decider() } }).fetch("http://public.example/mid", { lookup, fetchImpl: served(lines(120_000)), find: objective })).answer;
  assert.ok(Array.isArray(whole.found));
  assert.equal(webFetchText(whole, "web_fetch", "web_save").split("\n").length, 1);
});
