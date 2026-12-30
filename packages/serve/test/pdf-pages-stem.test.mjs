// pdf_pages draws each document under a directory of its own (work/pages/<stem>/<dpi>/<n>.png): the stem comes from the
// document's path below the documents (or work) directory, so company-a/certificate.pdf and company-b/certificate.pdf,
// drawn in one run, never share a page, and a judge about one is never shown the other's. Ghostscript draws the PDFs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pdfPrograms, skipIfMissing } from "../../../scripts/test-program.mjs";
import { imageLoader, pdfPages } from "../dist/pdf-pages.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { scratch } from "./support.mjs";

/** A one-page PDF reading `title`. */
function pdf(file, title) {
  execFileSync("gs", ["-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=pdfwrite", `-sOutputFile=${file}`, "-"], {
    input: `%!PS\n/Helvetica findfont 20 scalefont setfont\n72 700 moveto (${title}) show\nshowpage\n`,
  });
}

async function layout(t) {
  const dir = await scratch(t);
  const [documents, work] = [join(dir, "documents"), join(dir, "work")];
  for (const company of ["company-a", "company-b"]) await mkdir(join(documents, company), { recursive: true });
  await mkdir(work);
  // The run's Workspace on work/: pdf_pages reads and draws through it.
  return { documents, work, ws: localWorkspace(work) };
}

const stemOf = (ref) => ref.split("/")[1];

test("two documents of one file name in different folders draw pages of their own, each holding its own document", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const { documents, work, ws } = await layout(t);
  pdf(join(documents, "company-a", "certificate.pdf"), "CERTIFICATE Acme Holdings");
  pdf(join(documents, "company-b", "certificate.pdf"), "CERTIFICATE Bravo Trading");
  const a = await pdfPages({ path: "company-a/certificate.pdf", maxPages: 1, dpi: 50 }, { work: ws, documents });
  const drawnA = await readFile(join(work, a.pages[0].image));
  const b = await pdfPages({ path: "company-b/certificate.pdf", maxPages: 1, dpi: 50 }, { work: ws, documents });
  assert.match(a.text, /Acme Holdings/);
  assert.match(b.text, /Bravo Trading/);
  assert.notEqual(a.pages[0].image, b.pages[0].image, "one page each");
  assert.deepEqual(await readFile(join(work, a.pages[0].image)), drawnA, "company-a's page is still company-a's after company-b's is drawn");
  assert.notDeepEqual(await readFile(join(work, b.pages[0].image)), drawnA, "company-b's page is its own");
  // An image passes through the same way: one page each.
  await writeFile(join(documents, "company-a", "scan.png"), "the bytes of company-a's scan");
  await writeFile(join(documents, "company-b", "scan.png"), "the bytes of company-b's scan");
  const [sa, sb] = [await pdfPages({ path: "company-a/scan.png" }, { work: ws, documents }), await pdfPages({ path: "company-b/scan.png" }, { work: ws, documents })];
  assert.notEqual(sa.pages[0].image, sb.pages[0].image);
  assert.equal(await readFile(join(work, sa.pages[0].image), "utf8"), "the bytes of company-a's scan");
  assert.equal(await readFile(join(work, sb.pages[0].image), "utf8"), "the bytes of company-b's scan");
});

test("the stem is one path-safe name, the same for the same file however it is named, and short for a deep path", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const { documents, work, ws } = await layout(t);
  pdf(join(documents, "company-a", "certificate.pdf"), "CERTIFICATE Acme Holdings");
  const first = await pdfPages({ path: "company-a/certificate.pdf", maxPages: 1, dpi: 50 }, { work: ws, documents });
  const again = await pdfPages({ path: "company-a/./certificate.pdf", maxPages: 1, dpi: 50 }, { work: ws, documents });
  assert.equal(again.pages[0].image, first.pages[0].image, "the same file draws under the same name");
  // A link inside the documents directory names the file it points to.
  await symlink(join(documents, "company-a", "certificate.pdf"), join(documents, "latest.pdf"));
  const linked = await pdfPages({ path: "latest.pdf", maxPages: 1, dpi: 50 }, { work: ws, documents });
  assert.equal(linked.pages[0].image, first.pages[0].image);
  const deep = join(documents, ...Array.from({ length: 8 }, (_, i) => `folder-${i}-${"x".repeat(40)}`));
  await mkdir(deep, { recursive: true });
  pdf(join(deep, "certificate of incorporation (final).pdf"), "CERTIFICATE Deep");
  const long = await pdfPages({ path: join(...Array.from({ length: 8 }, (_, i) => `folder-${i}-${"x".repeat(40)}`), "certificate of incorporation (final).pdf"), maxPages: 1, dpi: 50 }, { work: ws, documents });
  for (const ref of [first.pages[0].image, long.pages[0].image]) {
    const stem = stemOf(ref);
    assert.match(stem, /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/, `${ref}: one name, no separator, never a dot name`);
    assert.ok(Buffer.byteLength(stem) <= 80, `${stem}: ${Buffer.byteLength(stem)} bytes`);
    assert.match(ref, /^pages\/[^/]+\/50\/1\.png$/, "the layout stays pages/<stem>/<dpi>/<n>.png");
  }
  assert.match(stemOf(long.pages[0].image), /final/, "the stem keeps the end of the name, its most telling part");
});

test("a document still resolves by its name, and a page drawn under the old pages/<basename>/ name still loads by its ref", async (t) => {
  if (skipIfMissing(pdfPrograms, t)) return;
  const { documents, work, ws } = await layout(t);
  pdf(join(documents, "certificate.pdf"), "CERTIFICATE Root");
  assert.match((await pdfPages({ path: "certificate.pdf", maxPages: 1, dpi: 50 }, { work: ws, documents })).text, /CERTIFICATE Root/, "the documents' own file, by its name");
  // A run drawn before the change holds refs such as pages/certificate/110/1.png in its state and its receipts.
  await mkdir(join(work, "pages", "certificate", "110"), { recursive: true });
  await writeFile(join(work, "pages", "certificate", "110", "1.png"), "a page drawn before");
  const loaded = await imageLoader(ws)("pages/certificate/110/1.png");
  assert.equal(Buffer.from(loaded.bytes).toString(), "a page drawn before");
  const now = await pdfPages({ path: "certificate.pdf", maxPages: 1, dpi: 110 }, { work: ws, documents });
  assert.notEqual(now.pages[0].image, "pages/certificate/110/1.png", "a new draw goes under the new name");
  assert.equal(Buffer.from((await imageLoader(ws)("pages/certificate/110/1.png")).bytes).toString(), "a page drawn before", "and leaves the old page as it was");
});

test("pdf_pages writes no page once its signal is aborted: a cut or retried read stops drawing into work/", async (t) => {
  if (skipIfMissing(["gs", "pdfinfo", "pdftoppm"], t)) return;
  const { documents, work, ws } = await layout(t);
  const file = join(documents, "company-a", "three.pdf");
  execFileSync("gs", ["-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=pdfwrite", `-sOutputFile=${file}`, "-"], {
    input: "%!PS\n/Helvetica findfont 20 scalefont setfont\n" + [1, 2, 3].map((n) => `72 700 moveto (PAGE ${n}) show\nshowpage\n`).join(""),
  });
  // The run's Workspace, its first page write cutting the call (a deadline, a sibling's failure) as it lands.
  const controller = new AbortController();
  const written = [];
  const cutting = new Proxy(ws, { get: (target, key) => key === "write" ? async (path, bytes) => { await target.write(path, bytes); written.push(path); controller.abort(); } : Reflect.get(target, key, target) });
  await assert.rejects(pdfPages({ path: "company-a/three.pdf", maxPages: 3, dpi: 36 }, { work: cutting, documents, signal: controller.signal }), (error) => error?.name === "AbortError");
  assert.equal(written.length, 1, `one page written, then none: ${JSON.stringify(written)}`);
});

test("pdf_pages passes no image into work/ once its signal is aborted", async (t) => {
  const { documents, work, ws } = await layout(t);
  await writeFile(join(documents, "company-a", "scan.png"), "the bytes of company-a's scan");
  const controller = new AbortController();
  controller.abort();
  const written = [];
  const watched = new Proxy(ws, { get: (target, key) => key === "write" ? async (path, bytes) => { written.push(path); return target.write(path, bytes); } : Reflect.get(target, key, target) });
  await assert.rejects(pdfPages({ path: "company-a/scan.png" }, { work: watched, documents, signal: controller.signal }), (error) => error?.name === "AbortError");
  assert.deepEqual(written, [], `nothing written: ${JSON.stringify(written)}`);
});

test("an image too large to pass as is, cut while it is scaled, ends as the cut it is, not as an image ffmpeg could not scale", async (t) => {
  if (skipIfMissing("ffmpeg", t)) return;
  const { documents, ws } = await layout(t);
  // A PNG's signature and IHDR (2000x2000): over the side pdf_pages passes as is, so ffmpeg is asked to scale it.
  const header = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write("IHDR", 12, "latin1");
  header.writeUInt32BE(2000, 16);
  header.writeUInt32BE(2000, 20);
  header.set([8, 2, 0, 0, 0], 24);
  await writeFile(join(documents, "company-a", "big.png"), header);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(pdfPages({ path: "company-a/big.png" }, { work: ws, documents, signal: controller.signal }), (error) => error?.name === "AbortError" && !/did not scale/.test(error.message));
});

test("a PDF cut before poppler has read it ends as the cut it is, not as a file poppler cannot read", async (t) => {
  if (skipIfMissing("pdfinfo", t)) return;
  const { documents, ws } = await layout(t);
  await writeFile(join(documents, "company-a", "filing.pdf"), "%PDF-1.4 a document poppler is never asked about");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(pdfPages({ path: "company-a/filing.pdf" }, { work: ws, documents, signal: controller.signal }), (error) => error?.name === "AbortError" && !/not a PDF/.test(error.message));
});
