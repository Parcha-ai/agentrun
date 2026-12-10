// browser_read of a PDF. Chrome shows a PDF in its viewer, whose page holds none of the document's text, so a read of it was a blank page.
// A markdown, text or html read of a page that shows a PDF is the typed not_content failure, next other_source, naming the PDF's URL and
// web_fetch, which reads a PDF's text. A document typed application/pdf is the PDF itself. For a page with no text, a live <embed> or
// <object> typed application/pdf names its own http(s) source; markup a browser never renders (a comment, script text, a template) or an
// attribute that only looks like a type does not count. A url or title read, and a page with its own text, read as before.
import assert from "node:assert/strict";
import test from "node:test";
import { pageTools } from "../dist/index.js";

const PDF_URL = "https://example.test/pub/q3-report.pdf";
const VIEWER_HTML = `<html><head></head><body style="height: 100%; width: 100%; overflow: hidden; margin:0px;"><embed name="d1" style="position:absolute; left: 0; top: 0;" width="100%" height="100%" src="about:blank" type="application/pdf" internalid="d1"></body></html>`;

/** browser_read `{ what }` on one fake page, through pageTools: what the model gets, parsed when it is the typed failure. */
async function readOf(page, what) {
  const driver = { url: async () => page.url, page: async () => page };
  const session = { driver, tag: "ar-run-1-1", sessionId: "sess-1", record: { lastUrl: page.url }, notice: null, interrupted: null, recorded: false, effects: null, downloads: null };
  const port = { session: async () => session, dispatching: async () => {}, journal: async () => {}, mark: async () => {}, settle: async () => {}, ended: async () => false, dropped: async () => {} };
  const call = { callId: "c1", conversationId: 1, signal: undefined, label: "node", redact: (value) => value, evidence: { file: async () => ({ path: "evidence/node/1-browser_read.md", bodyLine: 9 }) } };
  const out = await pageTools({}).browser_read({ what }, port, call);
  const text = out.content.map((part) => part.text ?? "").join("");
  let failure = null;
  try { failure = JSON.parse(text); } catch { /* a page read, not a failure */ }
  return { isError: out.isError === true, text, failure };
}

const refusedNaming = async (page, pdf, whats = ["markdown", "text", "html"]) => {
  for (const what of whats) {
    const read = await readOf(page, what);
    assert.ok(read.isError && read.failure, `${what}: the typed failure, not a blank page: ${read.text.slice(0, 200)}`);
    assert.deepEqual([read.failure.code, read.failure.retryable, read.failure.effect, read.failure.next?.action], ["not_content", false, "none", "other_source"], what);
    assert.ok(read.failure.message.includes(pdf) && read.failure.next.note.includes(`Fetch ${pdf} with web_fetch`), `${what}: names ${pdf} and web_fetch: ${read.failure.message}`);
  }
};

test("a document typed application/pdf is refused as a PDF for markdown, text and html, naming its URL; its url still reads", async () => {
  const page = { url: PDF_URL, title: "", text: "", html: VIEWER_HTML, contentType: "application/pdf" };
  await refusedNaming(page, PDF_URL);
  const url = await readOf(page, "url");
  assert.equal(url.isError, false, url.text);
  assert.match(url.text, /q3-report\.pdf/);
});

test("a driver that reads no content type: the viewer's bare embed, which has no fetchable source, names the page", async () => {
  await refusedNaming({ url: PDF_URL, title: "", text: "", html: VIEWER_HTML }, PDF_URL);
});

for (const [name, html, pdf] of [
  ["an <embed>", `<html><body><embed src="/pub/q3-report.pdf" type="application/pdf" width="100%" height="100%"></body></html>`, "https://example.test/pub/q3-report.pdf"],
  ["an <object> under a <base href>", `<html><head><base href="https://cdn.example.test/docs/"></head><body><object data="q3-report.pdf" type="Application/PDF; charset=binary"></object></body></html>`, "https://cdn.example.test/docs/q3-report.pdf"],
  ["an <embed> whose only <base> is in a template", `<html><head><template><base href="https://old.example.test/"></template></head><body><embed src="report.pdf" type="application/pdf"></body></html>`, "https://example.test/report.pdf"],
]) {
  test(`an HTML page with no text that shows a PDF through ${name} names the PDF's own URL, never the wrapper's`, async () => {
    const wrapper = "https://example.test/viewer?doc=q3";
    await refusedNaming({ url: wrapper, title: "Viewer", text: "", html, contentType: "text/html" }, pdf, ["html"]);
    const read = await readOf({ url: wrapper, title: "Viewer", text: "", html, contentType: "text/html" }, "html");
    assert.ok(!read.failure.message.includes(wrapper) && !read.failure.message.includes("old.example.test"), read.failure.message);
  });
}

for (const [name, contentType] of [["a driver that reads no content type", undefined], ["an HTML document", "text/html"]]) {
  test(`a page with no text whose only PDF markup is inert or not a PDF element is read as the page it is (${name})`, async () => {
    const html = `<html><body><!-- <embed src="/old.pdf" type="application/pdf"> --><script>const tpl = '<embed src="/s.pdf" type="application/pdf">';</script><template><embed src="/t.pdf" type="application/pdf"></template><div data-type="application/pdf"></div><embed src="/clip.mp4" type="video/mp4"></body></html>`;
    const read = await readOf({ url: "https://example.test/start", title: "Blank", text: "", html, ...(contentType ? { contentType } : {}) }, "html");
    assert.equal(read.isError, false, read.text);
    assert.match(read.text, /data-type/);
  });
}

test("an HTML page with no text whose PDF embed has no fetchable source is read as it is: there is no PDF to send the agent to", async () => {
  const read = await readOf({ url: "https://example.test/start", title: "Blank", text: "", html: `<html><body><embed src="about:blank" type="application/pdf"></body></html>`, contentType: "text/html" }, "html");
  assert.equal(read.isError, false, read.text);
});

test("a page with its own text that embeds a PDF is read as the page it is", async () => {
  const page = { url: "https://example.test/notices", title: "Notices", text: "Notice of the October schedule", html: `<html><body><h1>Notice</h1><p>of the October schedule</p><embed src="/pub/q3-report.pdf" type="application/pdf"></body></html>`, contentType: "text/html" };
  const read = await readOf(page, "text");
  assert.equal(read.isError, false, read.text);
  assert.match(read.text, /October schedule/);
});

for (const [name, hide] of [
  ["the hidden attribute", (embed) => `<div hidden>${embed}</div>`],
  ["an inline display:none", (embed) => `<div style="display: none">${embed}</div>`],
  ["a class the page's own style hides", (embed) => `<style>.preview { display: none }</style><div class="preview">${embed}</div>`],
]) {
  test(`a page with no text whose only PDF is hidden by ${name}, beside a visible image, is read as the page it is`, async () => {
    const html = `<html><body><img src="/chart.png" alt="">${hide(`<embed src="/pub/q3-report.pdf" type="application/pdf">`)}</body></html>`;
    for (const contentType of [undefined, "text/html"]) {
      const read = await readOf({ url: "https://example.test/chart", title: "Chart", text: "", html, ...(contentType ? { contentType } : {}) }, "html");
      assert.equal(read.isError, false, `${contentType ?? "no content type"}: ${read.text.slice(0, 200)}`);
      assert.match(read.text, /chart\.png/);
    }
  });
}

test("a page with no text whose PDF is hidden by default and shown by a media query names the PDF: a rule that may show it puts it in doubt", async () => {
  const html = `<html><head><style>.pdf-view { display: none } @media (min-width: 768px) { .pdf-view { display: block } }</style></head><body><div class="pdf-view"><embed src="/pub/q3-report.pdf" type="application/pdf"></div></body></html>`;
  await refusedNaming({ url: "https://example.test/viewer", title: "Viewer", text: "", html, contentType: "text/html" }, "https://example.test/pub/q3-report.pdf", ["html"]);
});
