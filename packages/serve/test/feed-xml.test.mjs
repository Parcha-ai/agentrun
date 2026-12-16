// A feed's XML read with no entity expanded (feed/parse.ts): a document that declares entities (billion laughs, an
// external SYSTEM entity) is refused in words, quickly and small, and a trigger reading one says so and stays on; only
// the five XML references (&amp; &lt; &gt; &quot; &apos;) and numeric character references decode, each once, in text
// and in attributes, never inside CDATA; and a feed with thousands of escaped references (HTML content, as Statuspage
// serves it) is read whole. RSS and Atom read into every item field; malformed XML is refused in words; and an element
// named __proto__, constructor or prototype is read past.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFeed } from "../dist/feed/parse.js";
import { serve } from "./support.mjs";
import { fakeClock, firings, made } from "./trigger-support.mjs";
import { checked } from "./email-support.mjs";
import { created, feed, feedTrigger, firedFeed, posts, T0, tick } from "./feed-support.mjs";

const LAUGHS = `<?xml version="1.0"?>
<!DOCTYPE rss [
 <!ENTITY lol "lol">
 <!ENTITY lol1 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
 <!ENTITY lol2 "&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;">
 <!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">
 <!ENTITY lol4 "&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;">
 <!ENTITY lol5 "&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;">
 <!ENTITY lol6 "&lol5;&lol5;&lol5;&lol5;&lol5;&lol5;&lol5;&lol5;&lol5;&lol5;">
 <!ENTITY lol7 "&lol6;&lol6;&lol6;&lol6;&lol6;&lol6;&lol6;&lol6;&lol6;&lol6;">
 <!ENTITY lol8 "&lol7;&lol7;&lol7;&lol7;&lol7;&lol7;&lol7;&lol7;&lol7;&lol7;">
 <!ENTITY lol9 "&lol8;&lol8;&lol8;&lol8;&lol8;&lol8;&lol8;&lol8;&lol8;&lol8;">
]>
<rss version="2.0"><channel><title>Laughs</title><item><guid>laugh-1</guid><title>&lol9;</title><description>&lol9;</description></item></channel></rss>`;
const PASSWD = `<?xml version="1.0"?>
<!DOCTYPE rss [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>
<rss version="2.0"><channel><title>Outside</title><item><guid>xxe-1</guid><title>Read &xxe;</title><description>&xxe;</description></item></channel></rss>`;
/** An RSS feed of one item, its title and description as given (already XML-escaped as the test means them). */
const rss = (title, description = "x", extra = "") => `<?xml version="1.0"?><rss version="2.0"><channel><title>Refs</title><item><guid>ref-1</guid><title>${title}</title><description>${description}</description>${extra}</item></channel></rss>`;

/** `body` read: its first item's fields, or the refusal's words. */
function read(body) {
  try {
    return { feed: parseFeed(body) };
  } catch (error) {
    return { refused: String(error?.message ?? error) };
  }
}

test("billion laughs is refused in words, at once and small: no entity is expanded", () => {
  const before = process.memoryUsage().heapUsed;
  const started = performance.now();
  const { feed: parsed, refused } = read(LAUGHS);
  assert.ok(performance.now() - started < 1_000, "read at once");
  assert.ok(process.memoryUsage().heapUsed - before < 64 * 1024 * 1024, "no blow-up");
  assert.equal(parsed, undefined, "a feed that declares entities is refused, never read in part");
  assert.match(refused, /entit/i, "the words say why");
  assert.doesNotMatch(refused, /lollol/);
});

test("an external SYSTEM entity is never read: refused in words, and no byte of the file it names is in what the read hands back", () => {
  const { feed: parsed, refused } = read(PASSWD);
  assert.equal(parsed, undefined);
  assert.match(refused, /entit/i);
  assert.doesNotMatch(refused, /root:/);
});

test("only the five XML references and numeric character references decode, each once; an HTML name stays as written; CDATA is read as it is", () => {
  const { feed: parsed, refused } = read(rss("Fish &amp; chips &lt;3 &quot;q&quot; &apos;a&apos; Caf&#233; &#x41;&#x1F600; &amp;#233; &amp;lt; &nbsp;x", "<![CDATA[<p>Fish &amp; chips</p>]]>", `<link>https://blog.example/a?b=1&amp;c=2</link>`));
  assert.equal(refused, undefined, refused);
  const [item] = parsed.items;
  assert.equal(item.title, `Fish & chips <3 "q" 'a' Café A😀 &#233; &lt; &nbsp;x`);
  assert.equal(item.link, "https://blog.example/a?b=1&c=2");
  assert.equal(item.summary, "Fish & chips", "the CDATA's HTML read once, as HTML");
  const atom = read(`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>A &amp; B</title><entry><id>tag:a.example,2005:1</id><title>T&#8217;s</title><link rel="alternate" href="https://a.example/x?y=1&amp;z=2"/><updated>2026-06-01T00:00:00Z</updated><content type="html">&lt;p&gt;Caf&amp;#233; &amp;amp; more&lt;/p&gt;</content></entry></feed>`);
  assert.equal(atom.refused, undefined, atom.refused);
  assert.equal(atom.feed.title, "A & B");
  assert.deepEqual([atom.feed.items[0].title, atom.feed.items[0].link, atom.feed.items[0].summary], ["T’s", "https://a.example/x?y=1&z=2", "Café & more"]);
});

test("a feed with thousands of escaped references (HTML content in every entry) is read whole", () => {
  const entries = Array.from({ length: 30 }, (_, i) => `<entry><id>tag:status.example,2005:Incident/${i}</id><title>Incident ${i}</title><link rel="alternate" href="https://status.example/incidents/${i}"/><updated>2026-06-01T00:${String(i).padStart(2, "0")}:00Z</updated><content type="html">${"&lt;p&gt;&lt;small&gt;Jun &lt;var data-var=&apos;date&apos;&gt;1&lt;/var&gt;&lt;/small&gt;&lt;br&gt;&lt;strong&gt;Resolved&lt;/strong&gt; - Fixed &amp;amp; watched.&lt;/p&gt;".repeat(5)}</content></entry>`);
  const { feed: parsed, refused } = read(`<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Status</title>${entries.join("")}</feed>`);
  assert.equal(refused, undefined, refused);
  assert.equal(parsed.items.length, 30);
  assert.match(parsed.items[0].summary, /^Jun 1\nResolved - Fixed & watched\./);
});

test("a trigger whose feed starts declaring entities says so in words and stays on; nothing fires, nothing of the file is in any payload; the feed fixed, it goes on", { timeout: 150_000 }, async (t) => {
  const clock = fakeClock(T0);
  const { api, data } = await serve(t, { triggerClock: clock });
  await made(api, "reader");
  const blog = await feed(t, { format: "rss", title: "Turned", items: posts(2) });
  const { id } = await created(api, feedTrigger("reader", { urls: [blog.url] }));
  await firings(api, id, 1);
  for (const [n, body] of [[1, LAUGHS], [2, PASSWD]]) {
    blog.raw(body);
    clock.to(tick(n));
    const view = await checked(api, id, tick(n));
    assert.deepEqual([view.enabled, view.last_check.ok], [true, false], view.last_check.message);
    assert.match(view.last_check.message, /entit/i);
    assert.doesNotMatch(view.last_check.message, /root:|lollol/);
  }
  assert.equal((await firings(api, id, 1)).length, 1, "nothing fired");
  blog.raw();
  blog.add({ id: "new-1", link: "https://blog.example/new-1", title: "New 1", published: "2026-06-01T00:40:00Z" });
  clock.to(tick(3));
  const view = await checked(api, id, tick(3));
  assert.equal(view.last_check.ok, true, view.last_check.message);
  const fired = (await firings(api, id, 2)).find((f) => f.run_id);
  assert.ok(fired, "the fixed feed's new item fires");
  const { payload, content } = firedFeed(data, fired.run_id);
  assert.equal(payload.title, "New 1");
  assert.doesNotMatch(content, /root:/);
});

test("an Atom entry's xhtml content reads as its summary, its text in the order it is written, its blocks each a line", () => {
  const atom = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">Status <em>of</em> things</div></title>
<entry><id>tag:status.example,2026:incident-7</id><title>Recovered</title><updated>2026-06-01T09:30:00Z</updated>
<content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>Service <b>restored</b> at 09:30.</p><ul><li>API</li><li>Console</li></ul><p>No data lost &amp; nothing <i>queued</i> &lt;anywhere&gt;.</p></div></content></entry>
<entry><id>tag:status.example,2026:incident-6</id><title>Watching</title><updated>2026-06-01T08:00:00Z</updated><summary type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">Service restored</div></summary></entry>
</feed>`;
  const parsed = parseFeed(atom);
  assert.equal(parsed.title, "Status of things");
  assert.deepEqual(parsed.items.map((one) => one.summary), ["Service restored at 09:30.\nAPI\nConsole\nNo data lost & nothing queued <anywhere>.", "Service restored"]);
});

test("an RSS 2.0 feed and an Atom feed read into every field of their items, in the order served", () => {
  const blog = parseFeed(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom">
<channel><title>Example Blog</title><link>https://blog.example/</link><atom:link href="https://blog.example/feed.xml" rel="self"/>
<item><title>Second &amp; last</title><link>https://blog.example/2</link><guid isPermaLink="false">post-2</guid><pubDate>Mon, 01 Jun 2026 10:00:00 GMT</pubDate><dc:creator>Ann Example</dc:creator><category>news</category><category>  </category><category>release</category><description><![CDATA[<p>Two <b>things</b> shipped.</p><p>More soon.</p>]]></description></item>
<item><title>First</title><guid>https://blog.example/1</guid><pubDate>Sun, 31 May 2026 09:00:00 GMT</pubDate><author>ann@blog.example (Ann)</author><content:encoded>&lt;p&gt;Hello&lt;/p&gt;</content:encoded></item>
</channel></rss>`);
  assert.deepEqual(blog, {
    list: false,
    title: "Example Blog",
    items: [
      { key: "post-2", id: "post-2", link: "https://blog.example/2", title: "Second & last", published: Date.parse("2026-06-01T10:00:00Z"), updated: null, author: "Ann Example", summary: "Two things shipped.\nMore soon.", categories: ["news", "release"] },
      { key: "https://blog.example/1", id: "https://blog.example/1", link: "https://blog.example/1", title: "First", published: Date.parse("2026-05-31T09:00:00Z"), updated: null, author: "ann@blog.example (Ann)", summary: "Hello", categories: [] },
    ],
  });
  const status = parseFeed(`<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>Example Status</title><id>tag:status.example,2026:feed</id><updated>2026-06-01T12:00:00Z</updated>
<entry><id>tag:status.example,2026:incident-2</id><title type="html">Degraded &lt;em&gt;API&lt;/em&gt;</title><link rel="self" href="https://status.example/api/2"/><link rel="alternate" href="https://status.example/incidents/2"/><published>2026-06-01T11:00:00Z</published><updated>2026-06-01T12:00:00Z</updated><author><name>Status Team</name></author><category term="api"/><category term="latency"/><summary>Slower than usual.</summary></entry>
<entry><id>tag:status.example,2026:incident-1</id><title>Resolved</title><link href="https://status.example/incidents/1"/><updated>2026-05-30T08:00:00Z</updated><content type="text">All clear.</content></entry>
</feed>`);
  assert.deepEqual(status, {
    list: false,
    title: "Example Status",
    items: [
      { key: "tag:status.example,2026:incident-2", id: "tag:status.example,2026:incident-2", link: "https://status.example/incidents/2", title: "Degraded API", published: Date.parse("2026-06-01T11:00:00Z"), updated: Date.parse("2026-06-01T12:00:00Z"), author: "Status Team", summary: "Slower than usual.", categories: ["api", "latency"] },
      { key: "tag:status.example,2026:incident-1", id: "tag:status.example,2026:incident-1", link: "https://status.example/incidents/1", title: "Resolved", published: null, updated: Date.parse("2026-05-30T08:00:00Z"), author: null, summary: "All clear.", categories: [] },
    ],
  });
});

test("malformed XML is refused in words, naming the line: an unclosed element, text that is no XML; a root that is no feed says so", () => {
  const unclosed = read(`<?xml version="1.0"?>\n<rss version="2.0"><channel><title>Cut</title>\n<item><guid>cut-1</guid><title>Half</title>\n</channel></rss>`);
  assert.equal(unclosed.feed, undefined);
  assert.match(unclosed.refused, /^it is not well-formed XML \(line 4: .*item/);
  const prose = read("Service Unavailable");
  assert.equal(prose.feed, undefined);
  assert.match(prose.refused, /^it is not well-formed XML \(line 1: /);
  const page = read(`<html><head><title>Not a feed</title></head><body><p>Hi</p></body></html>`);
  assert.equal(page.refused, "it is not RSS, Atom, JSON Feed or a JSON list");
});

test("an element named __proto__, constructor or prototype is read past, never refusing the feed, and pollutes nothing", () => {
  const { feed: parsed, refused } = read(rss("Odd", "&lt;p&gt;Body&lt;/p&gt;", `<__proto__><polluted>yes</polluted></__proto__><constructor>c</constructor><x:prototype xmlns:x="urn:x">p</x:prototype><hasOwnProperty>h</hasOwnProperty>`));
  assert.equal(refused, undefined, refused);
  assert.deepEqual([parsed.items.length, parsed.items[0].title, parsed.items[0].summary], [1, "Odd", "Body"]);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  const atom = read(`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>A</title><entry><id>e-1</id><title type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">Kept <constructor>too</constructor></div></title><updated>2026-06-01T00:00:00Z</updated></entry></feed>`);
  assert.equal(atom.refused, undefined, atom.refused);
  assert.equal(atom.feed.items[0].title, "Kept too");
});
