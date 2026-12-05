// A feed's HTML read as text in time linear in its length (feed/parse.ts htmlToText), its parse off the server's event
// loop under a deadline (feed/parse-pool.ts), and a body past FEED_MAX_CHARS refused before it is parsed. What a feed
// reads to is unchanged: the golden corpus (fixtures/feed-golden.json, every format, read by the regex-chain reading this
// replaces) reads the same, and htmlToText agrees with that chain on hand-written and generated HTML. Input shaped to
// make a backtracking pattern scan the rest of the text from each tag (many `<script `, `<!-- `, `<p `, `<a `, one `<`
// and many spaces) takes milliseconds, and a server whose feed serves it answers its API while the feed is read.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { test } from "node:test";
import { FEED_MAX_CHARS, FeedUnreadable, htmlToText, parseFeed } from "../dist/feed/parse.js";
import { FeedParseUnserved, parseOffLoop } from "../dist/feed/parse-pool.js";
import { WorkerPool } from "../dist/worker-pool.js";
import { serve } from "./support.mjs";
import { fakeClock, made } from "./trigger-support.mjs";
import { checked } from "./email-support.mjs";
import { created, feed, feedTrigger, posts, T0, tick } from "./feed-support.mjs";

const GOLDEN = JSON.parse(readFileSync(new URL("./fixtures/feed-golden.json", import.meta.url), "utf8"));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const escaped = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** An RSS feed of one item whose description is `html`, escaped as a feed escapes it. */
const rssOf = (html) => `<?xml version="1.0"?><rss version="2.0"><channel><title>Crafted</title><item><guid>crafted-1</guid><title>Crafted</title><description>${escaped(html)}</description></item></channel></rss>`;

/** The reading htmlToText replaces, as it was written: its regex chain, then references decoded and lines collapsed. */
const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", copy: "©", reg: "®", trade: "™", middot: "·", bull: "•" };
const BLOCK = /<\s*\/?\s*(?:p|div|br|li|ul|ol|dl|dt|dd|h[1-6]|tr|table|thead|tbody|blockquote|pre|section|article|header|footer|hr|figure|figcaption)\b[^>]*>/gi;
function chainReading(html) {
  const text = html.replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, "").replace(BLOCK, "\n").replace(/<[^>]*>/g, "");
  const decoded = text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, ref) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
    }
    return NAMED[ref.toLowerCase()] ?? whole;
  });
  return decoded.split(/\r?\n/).map((line) => line.replace(/[ \t \f\v\r]+/g, " ").trim()).filter(Boolean).join("\n");
}

/** Input that makes a backtracking tag pattern scan the rest of the text from each of its tags. */
const CRAFTED = {
  "many unclosed <script": (n) => "<script ".repeat(n),
  "many unclosed <style": (n) => "<STYLE ".repeat(n),
  "many unclosed comments": (n) => "<!-- ".repeat(n),
  "many unclosed block tags": (n) => "<p ".repeat(n),
  "many unclosed tags": (n) => "<a ".repeat(n),
  "one < and many spaces": (n) => `<${" ".repeat(n * 3)}x`,
  "many </script without >": (n) => `<script>${"</script ".repeat(n)}`,
};

test("every feed of the golden corpus reads as it did: RSS, RDF, Atom (html and xhtml), JSON Feed, JSON lists", () => {
  assert.ok(GOLDEN.length >= 10);
  for (const { name, body, pointers, expected } of GOLDEN) assert.deepEqual(JSON.parse(JSON.stringify(parseFeed(body, pointers ?? {}))), expected, name);
});

test("htmlToText reads as the regex chain it replaces, on hand-written HTML and on generated tag soup", () => {
  const written = [
    "", "plain", "<p>a</p><p>b</p>", "<script>x</script>y", "<script>x</SCRIPT>y", "<Script>a</script >b</script>c", "<script>a<style>b</style>c</script>d",
    "<style>a</script>b</style>c", "<scriptx>a</scriptx>b", "<script_>a</script>b", "<script-x>a</script>b", "<script>a</script\n\t >b", "<script>a</script x>b",
    "<!---->a", "<!-->a-->b", "<!-- a -- b -->c", "<!-- <script> -->x</script>y", "<script><!-- </script> -->z", "< p>a</ p >b", "<\n/\nli\n>x", "</ /p>a",
    "<p/>a<br/>b", "<pre>x</pre>", "<pX>a", "<p1>a", "<h1>a</h1><h7>b</h7><h0>c</h0>", "<thead><th>a</th>", "a<b>c", "a>b<c", "<<p>>", "<p<p>>", "x <!-- y",
    "<script src=a>", "<script>never closed <p>but</p> read", "&amp;lt;p&amp;gt;", "&lt;script&gt;x&lt;/script&gt;", "<p>&#0;&#xD800;&#x110000;&#65;</p>",
    "<div class=x>a</div>", "<　p>a", "<p >a", "<script >a</script >b", "<ſcript>a</ſcript>b", "<SCRİPT>a</script>b",
  ];
  for (const html of written) assert.equal(htmlToText(html), chainReading(html), JSON.stringify(html));
  const parts = ["<", ">", "/", " ", "\n", "\t", " ", "!--", "--", "-->", "<!--", "script", "SCRIPT", "style", "Style", "</script>", "</style >", "<script>", "<style", "p", "br", "li", "h1", "h7", "div", "pre", "x", "_", "-", "&amp;", "&lt;", "&#65;", "a", "b", "=", '"'];
  let seed = 7;
  const next = (n) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
  for (let i = 0; i < 50_000; i++) {
    const html = Array.from({ length: 1 + next(32) }, () => parts[next(parts.length)]).join("");
    assert.equal(htmlToText(html), chainReading(html), JSON.stringify(html));
  }
});

test("input shaped against a backtracking tag pattern reads in milliseconds, not seconds", () => {
  // At these sizes (about 100 KB to 150 KB each) the regex chain took 2 to 6 s each; the scan takes a few ms. The bound
  // leaves wide headroom for a slow machine.
  for (const [shape, make] of Object.entries(CRAFTED)) {
    const html = make(20_000);
    const started = performance.now();
    htmlToText(html);
    const took = performance.now() - started;
    assert.ok(took < 500, `${shape} (${html.length} chars) read in ${Math.round(took)} ms`);
  }
});

test("a crafted feed as large as a feed may be reads in seconds at most, and one past FEED_MAX_CHARS is refused in words before it is parsed", () => {
  const body = rssOf("<script ".repeat(Math.floor((FEED_MAX_CHARS - 1000) / 14)));
  assert.ok(body.length <= FEED_MAX_CHARS, `${body.length}`);
  const started = performance.now();
  const parsed = parseFeed(body);
  const took = performance.now() - started;
  assert.equal(parsed.items.length, 1);
  assert.ok(took < 5_000, `read in ${Math.round(took)} ms`);
  assert.throws(() => parseFeed(`${body}${" ".repeat(FEED_MAX_CHARS)}`), (error) => error instanceof FeedUnreadable && /larger than/.test(error.message));
});

test("a feed parsed off the event loop reads as it does inline, and the loop stays free while it is read", async () => {
  for (const { name, body, pointers, expected } of GOLDEN) assert.deepEqual(JSON.parse(JSON.stringify(await parseOffLoop(body, pointers ?? {}))), expected, name);
  const big = `<?xml version="1.0"?><rss version="2.0"><channel><title>Big</title>${Array.from({ length: 4_000 }, (_, i) => `<item><guid>g${i}</guid><title>Item ${i}</title><description>${escaped(`<p>Para <b>${i}</b> ${"words ".repeat(150)}</p>`)}</description></item>`).join("")}</channel></rss>`;
  const inline = performance.now();
  const sync = parseFeed(big);
  const inlineMs = performance.now() - inline;
  const delay = monitorEventLoopDelay({ resolution: 5 });
  delay.enable();
  const off = await parseOffLoop(big, {});
  delay.disable();
  assert.deepEqual(off, sync);
  const worstMs = delay.max / 1e6;
  // The loop is held only to hand the body over and take the items back, never for the parse itself.
  assert.ok(worstMs < Math.max(50, inlineMs / 2), `the loop was held ${Math.round(worstMs)} ms at worst; the parse inline takes ${Math.round(inlineMs)} ms`);
});

test("a parse past its deadline is refused in words, its worker stopped; an unreadable feed is FeedUnreadable; the next parse is served", async () => {
  const big = rssOf(`<p>${"word ".repeat(900_000)}</p>`);
  await assert.rejects(parseOffLoop(big, {}, 1), (error) => error instanceof FeedParseUnserved && /within 1 ms/.test(error.message));
  await assert.rejects(parseOffLoop("<rss><channel>", {}), (error) => error instanceof FeedUnreadable && /well-formed/.test(error.message));
  await assert.rejects(parseOffLoop('{"version":"x"}', {}), (error) => error instanceof FeedUnreadable && /no list/.test(error.message));
  const after = await parseOffLoop(rssOf("<p>fine</p>"), {});
  assert.equal(after.items[0].summary, "fine");
});

test("a server whose feed serves HTML shaped against a backtracking pattern answers its API while the feed is read", { timeout: 120_000 }, async (t) => {
  const clock = fakeClock(T0);
  const { api } = await serve(t, { triggerClock: clock });
  await made(api, "reader");
  const blog = await feed(t, { format: "rss", title: "Crafted", items: posts(1) });
  const { id } = await created(api, feedTrigger("reader", { urls: [blog.url] }));
  await checked(api, id, T0);
  blog.raw(rssOf("<script ".repeat(20_000)));
  const asked = blog.requests().length;
  clock.to(tick(1));
  for (const end = Date.now() + 10_000; blog.requests().length === asked; await sleep(1)) assert.ok(Date.now() < end, "the feed was read");
  const started = performance.now();
  const { status } = await api("GET", "/triggers");
  const took = performance.now() - started;
  assert.equal(status, 200);
  assert.ok(took < 1_500, `the API answered in ${Math.round(took)} ms while the feed was read`);
  const view = await checked(api, id, tick(1));
  assert.equal(view.last_check.ok, true, view.last_check.message);
});

test("a JSON list item nested thousands deep reads off the loop as it does inline; a reply this thread can't read is refused at once, not at the deadline", async () => {
  let deep = { leaf: true };
  for (let i = 0; i < 4_000; i++) deep = { a: deep };
  const body = JSON.stringify([{ id: 7, title: "Deep", deep }]);
  const inline = parseFeed(body);
  const started = performance.now();
  const off = await parseOffLoop(body, {}, 5_000);
  assert.ok(performance.now() - started < 4_000, "read, not held to its deadline");
  // Compared as JSON text: deepEqual recurses past the stack at this depth.
  assert.equal(JSON.stringify(off), JSON.stringify(inline));
  assert.equal(off.items[0].key, "7");
  const pool = new WorkerPool(new URL("./fixtures/deep-reply-worker.mjs", import.meta.url), {
    noun: "job",
    unserved: (why) => new Error(why),
    answer: (reply) => ({ value: reply.text }),
  });
  const at = performance.now();
  await assert.rejects(pool.run({ text: "one" }, 10_000), /its reply could not be read/);
  assert.ok(performance.now() - at < 5_000, "refused at once");
  assert.equal(await pool.run({ text: "two" }, 10_000), "TWO", "the worker is kept and answers the next job");
});
