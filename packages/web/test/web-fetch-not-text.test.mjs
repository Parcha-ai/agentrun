// A page the direct fetch can't read as text (a PDF, an image, any type the guard refuses, or a PDF's bytes under a text
// type): refused as before, now with a typed code on the page (refused_code "pdf" or "not_text", from the guard's typed
// fact, never from its words) and, where the run has a tool that saves a URL whole, a line naming it as the next step.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BrowserFailureError } from "@parcha/pi-browser";
import { webFetchText } from "../dist/index.js";
import { fetchPage, guard } from "./support.mjs";

const PDF = "%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n";
const ANSWERS = {
  "https://docs.example/report.pdf": () => new Response(PDF, { status: 200, headers: { "content-type": "application/pdf" } }),
  "https://docs.example/mislabelled": () => new Response(PDF, { status: 200, headers: { "content-type": "text/plain" } }),
  "https://docs.example/chart.png": () => new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "content-type": "image/png" } }),
};
const net = { lookup: async () => ["93.184.216.34"], fetchImpl: async (url) => ANSWERS[url.href]() };
const lastLine = (text) => text.split("\n").at(-1);

const PDF_LINE = "web_fetch reads text only, and this is a PDF: save it whole with web_save (its url, and a path ending .pdf, such as report.pdf), then work from that file.";
const FILE_LINE = "web_fetch reads text only, and this file is not text: save it whole with web_save (its url, and a path whose extension names the file's type), then work from that file.";

test("a PDF, by its type or by its bytes under a text type, is refused with refused_code pdf and the line naming web_save", async () => {
  for (const [url, refused] of [
    ["https://docs.example/report.pdf", "refused: application/pdf is not text"],
    ["https://docs.example/mislabelled", "refused: the body is a PDF (it starts %PDF-), not text, though its type says text/plain"],
  ]) {
    const page = await fetchPage(url, net);
    assert.equal(page.ok, false, url);
    assert.equal(page.refused, refused);
    assert.equal(page.refused_code, "pdf", JSON.stringify(page));
    assert.equal(lastLine(webFetchText(page, "web_fetch", "web_save")), PDF_LINE);
  }
});

test("another type the guard refuses gets refused_code not_text and a save line that asks for its own extension, not .pdf", async () => {
  const page = await fetchPage("https://docs.example/chart.png", net);
  assert.equal(page.refused, "refused: image/png is not text");
  assert.equal(page.refused_code, "not_text");
  assert.equal(lastLine(webFetchText(page, "web_fetch", "web_save")), FILE_LINE);
});

test("with no save tool, the refusal says nothing it can't do; the code is still there", async () => {
  const page = await fetchPage("https://docs.example/report.pdf", net);
  assert.equal(page.refused_code, "pdf");
  assert.equal(webFetchText(page), JSON.stringify(page));
});

test("the code comes from the guard's typed fact, never its words: a refusal that only says 'is not text' gets none", async () => {
  const worded = { ...guard, fetch: async () => { throw new BrowserFailureError({ ok: false, code: "refused", retryable: false, effect: "none", message: "refused: application/pdf is not text" }); } };
  const page = await fetchPage("https://docs.example/report.pdf", { ...net, guard: worded });
  assert.equal(page.refused, "refused: application/pdf is not text");
  assert.equal(page.refused_code, undefined);
  assert.equal(webFetchText(page, "web_fetch", "web_save"), JSON.stringify(page));
});
