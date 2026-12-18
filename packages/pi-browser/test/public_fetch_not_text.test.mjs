// A 2xx body that is not text is refused as before, and the refusal now says so in a typed fact (NotTextError's
// `notText`), never only in its words: a caller names the next step from the fact. A body whose bytes start %PDF- is a
// PDF whatever type it is served as, so it is refused the same way, cut or whole.
import assert from "node:assert/strict";
import test from "node:test";
import { BrowserFailureError, NotTextError, publicFetch } from "../dist/index.js";

const PUBLIC = "93.184.216.34";
const PDF = "%PDF-1.7\n%âãÏÓ\n1 0 obj\n<< /Type /Catalog >>\nendobj\n";
const answers = {
  "https://docs.example/report.pdf": () => new Response(PDF, { status: 200, headers: { "content-type": "application/pdf" } }),
  "https://docs.example/mislabelled": () => new Response(PDF, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } }),
  "https://docs.example/blob": () => new Response("xx", { status: 200, headers: { "content-type": "application/octet-stream" } }),
  "https://docs.example/notes.txt": () => new Response("Plain notes about %PDF-1.7 files.", { status: 200, headers: { "content-type": "text/plain" } }),
};
const net = { lookup: async () => [PUBLIC], fetchImpl: async (url) => answers[url.href]() };

/** The typed refusal publicFetch throws for `url`, `cut` or whole. */
async function refusal(url, cut) {
  try { await publicFetch(url, { ...net, cut }); } catch (error) { return error; }
  assert.fail(`${url} was read`);
}

test("a body that is not text is refused with a typed not-text fact: its type, and whether it is a PDF", async () => {
  for (const cut of [false, true]) {
    for (const [url, contentType, pdf] of [
      ["https://docs.example/report.pdf", "application/pdf", true],
      ["https://docs.example/blob", "application/octet-stream", false],
    ]) {
      const error = await refusal(url, cut);
      assert.ok(error instanceof NotTextError && error instanceof BrowserFailureError, `${url}: ${error}`);
      // Still the guard's refusal: every caller that tells a refusal by failure.code reads it as before.
      assert.equal(error.failure.code, "refused");
      assert.deepEqual(error.notText, { contentType, pdf });
      assert.equal(error.message, `refused: ${contentType} is not text`);
    }
  }
});

test("a PDF served under a text type is refused as a PDF, cut or whole; text that only mentions %PDF- is read", async () => {
  for (const cut of [false, true]) {
    const error = await refusal("https://docs.example/mislabelled", cut);
    assert.ok(error instanceof NotTextError, String(error));
    assert.equal(error.failure.code, "refused");
    assert.deepEqual(error.notText, { contentType: "text/plain; charset=utf-8", pdf: true });
    assert.equal(error.message, "refused: the body is a PDF (it starts %PDF-), not text, though its type says text/plain; charset=utf-8");
    const notes = await publicFetch("https://docs.example/notes.txt", { ...net, cut });
    assert.equal(notes.body, "Plain notes about %PDF-1.7 files.");
  }
});
