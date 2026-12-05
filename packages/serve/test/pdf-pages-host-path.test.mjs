// pdf_pages draws a run's document from a scratch copy on this server (the temp directory), or from the server's
// documents directory. A helper program's failure reaches the run's output (a call's error, a map's unreadable row), so
// it names the document by its path in the run (inputs/x.pdf) or in the documents, never by where its bytes sit on this
// server: no host path in a run's output.
import assert from "node:assert/strict";
import { chmod, mkdir, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pdfPages } from "../dist/pdf-pages.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { scratch } from "./support.mjs";

/** `message` names `named` and none of the host's places: the temp directory, a scratch folder, `others`. */
async function hostless(message, named, others = []) {
  assert.match(message, new RegExp(named.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), message);
  for (const place of [tmpdir(), await realpath(tmpdir()), "agentrun-pdf-pages-", ...others]) assert.ok(!message.includes(place), `${message} names ${place}`);
}

const failure = async (run) => { try { await run(); } catch (error) { return error.message; } assert.fail("pdf_pages did not fail"); };

test("a run's file poppler can't read is named by its run path, never the scratch copy pdfinfo read", async (t) => {
  const work = await scratch(t);
  await mkdir(join(work, "inputs"));
  await writeFile(join(work, "inputs", "corrupt.pdf"), "not a pdf at all\n");
  const message = await failure(() => pdfPages({ path: "inputs/corrupt.pdf" }, { work: localWorkspace(work) }));
  assert.match(message, /^pdf_pages: corrupt\.pdf is not a PDF poppler reads: /, message);
  await hostless(message, "inputs/corrupt.pdf", [work]);
});

test("a document from the server's documents poppler can't read is named by its path there, never the documents directory", async (t) => {
  const documents = await scratch(t);
  await mkdir(join(documents, "batch"));
  await writeFile(join(documents, "batch", "corrupt.pdf"), "not a pdf at all\n");
  const work = localWorkspace(await scratch(t));
  const message = await failure(() => pdfPages({ path: "batch/corrupt.pdf" }, { work, documents }));
  await hostless(message, "batch/corrupt.pdf", [documents, await realpath(documents)]);
});

test("a document whose name holds a line break is still said without the documents directory", async (t) => {
  const documents = await scratch(t);
  await mkdir(join(documents, "batch"));
  await writeFile(join(documents, "batch", "bad\nname.pdf"), "not a pdf at all\n");
  const work = localWorkspace(await scratch(t));
  const message = await failure(() => pdfPages({ path: "batch/bad\nname.pdf" }, { work, documents }));
  await hostless(message, "batch/bad", [documents, await realpath(documents)]);
});

test("a helper that fails after pdfinfo (pdftoppm, pdftotext, ffmpeg) is said without its host paths", async (t) => {
  const work = await scratch(t);
  await mkdir(join(work, "inputs"));
  await writeFile(join(work, "inputs", "doc.pdf"), "%PDF-1.4 stand-in\n");
  // A PNG's header saying 3000 x 2000, so it goes to ffmpeg to be scaled.
  const png = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8); png.write("IHDR", 12, "ascii"); png.writeUInt32BE(3000, 16); png.writeUInt32BE(2000, 20);
  await writeFile(join(work, "inputs", "big.png"), png);
  const saved = process.env.PATH;
  t.after(() => { process.env.PATH = saved; });
  for (const failing of ["pdftoppm", "pdftotext", "ffmpeg"]) {
    // Stand-ins first on PATH: pdfinfo reads one page; the failing one says every argument it was given, as a tool that
    // can't open a file does, and exits 1.
    const bin = await scratch(t);
    const tool = async (name, body) => { await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`); await chmod(join(bin, name), 0o755); };
    await tool("pdfinfo", 'echo "Pages: 1"; echo "Page    1 size: 612 x 792 pts"');
    await tool("pdftoppm", failing === "pdftoppm" ? 'echo "I/O Error: Couldn\'t open $*" >&2; exit 1' : 'for last; do :; done; : > "$last-1.png"');
    await tool("pdftotext", failing === "pdftotext" ? 'echo "I/O Error: Couldn\'t open $*" >&2; exit 1' : "echo 'page text'");
    await tool("ffmpeg", 'echo "Error opening input $*" >&2; exit 1');
    process.env.PATH = `${bin}:${saved}`;
    const path = failing === "ffmpeg" ? "inputs/big.png" : "inputs/doc.pdf";
    const message = await failure(() => pdfPages({ path }, { work: localWorkspace(work) }));
    await hostless(message, path, [work, bin]);
  }
});
