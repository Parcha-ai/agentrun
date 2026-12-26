// A whole-file read of more than one message of a run's channel. A run's process holds its files by handle from its
// runner, so each read crosses the channel, whose message holds at most MAX_FRAME (32 MiB), while one read may return
// READ_MAX (64 MiB). A read one message can't answer crosses in pieces (workspace/pieced.ts), with the result and
// the errors of one read, and never joins two versions of a file.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { pdfPages } from "../dist/pdf-pages.js";
import { ANSWER_BYTES, PIECE_BYTES, runBigWrites } from "../dist/runner/big-writes.js";
import { Channel, MAX_FRAME } from "../dist/runner/run-channel.js";
import { registerRunErrors } from "../dist/runner/run-errors.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { piecedWorkspace } from "../dist/workspace/pieced.js";
import { READ_MAX } from "../dist/workspace/workspace.js";
import { PNG } from "./fixtures/faux-web-files.mjs";
import { scratch } from "./support.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";

registerRunErrors();
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const EPOCH = 1;

/** A run's files as its own process holds them, over a real channel: `work` the run's folder, or with `attached` that
 *  folder attached to a computer. `put` makes a file there. `reads`, the length of each read the runner answered;
 *  `seen.after(n)`, called once the n-th is made. */
async function heldFiles(t, { attached = false } = {}) {
  const root = await scratch(t);
  const files = localWorkspace(root);
  const reads = [], seen = { after: () => {} };
  const counted = (ws) => ({
    stat: (path) => ws.stat(path), write: (path, data) => ws.write(path, data), writeNew: (path, data) => ws.writeNew(path, data),
    attach: async (computer, check) => counted(await ws.attach(computer, check)),
    read: async (path, range) => {
      const bytes = await ws.read(path, range);
      reads.push(bytes.length);
      seen.after(reads.length);
      return bytes;
    },
  });
  const ws = counted(files);
  const bigs = runBigWrites();
  const [runnerEnd, childEnd] = duplexPair();
  const runner = new Channel(runnerEnd), child = new Channel(childEnd);
  t.after(() => { bigs.close(); child.close(); runner.close(); });
  runner.expose("held", () => ({ ws, pieces: bigs.pieces(ws) }));
  const held = await child.remote("held").open();
  let work = piecedWorkspace(held.ws, held.pieces);
  if (attached) {
    const computer = fakeComputer(root);
    work = await work.attach({ id: "c1", client: computer.client, readBack: computer.readBack }, { readBackOf: () => ({ kind: "bind", path: root }), epoch: EPOCH });
  }
  const at = (path) => join(root, path);
  // An old time, so any later write shows in it.
  const put = (path, bytes) => { writeFileSync(at(path), bytes); utimesSync(at(path), 1_000_000, 1_000_000); return bytes; };
  return { work, at, put, reads, seen };
}

/** A one-page PDF of exactly `size` bytes: a comment pads it before its cross-reference table. */
function pdfOf(size) {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>"];
  let head = "%PDF-1.4\n";
  const offsets = objects.map((body, i) => { const at = head.length; head += `${i + 1} 0 obj\n${body}\nendobj\n`; return at; });
  const tail = (xref) => `\nxref\n0 4\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  // The table's place has as many digits as `size` here, so the tail's length is known before it.
  const pad = size - head.length - tail(size).length;
  const bytes = Buffer.concat([Buffer.from(head), Buffer.from("%".padEnd(pad, "x")), Buffer.from(tail(head.length + pad + 1))]);
  assert.equal(bytes.length, size);
  return bytes;
}

/** Stand-ins for poppler's three programs, first on PATH: pdfinfo keeps the sha256 of the document it is given. */
async function popplerStandIns(t) {
  const bin = await scratch(t), given = join(bin, "given"), page = join(bin, "page.png");
  writeFileSync(page, PNG);
  const last = 'for last; do :; done\n';
  const tools = {
    pdfinfo: `${last}sha256sum < "$last" | cut -d' ' -f1 > '${given}'\nprintf 'Pages: 1\\nPage size: 200 x 100 pts\\n'`,
    pdftoppm: `${last}cp '${page}' "$last-1.png"`,
    pdftotext: "printf 'made up'",
  };
  for (const [name, body] of Object.entries(tools)) writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const saved = process.env.PATH;
  t.after(() => { process.env.PATH = saved; });
  process.env.PATH = `${bin}${delimiter}${saved}`;
  return () => readFileSync(given, "utf8").trim();
}
const poppler = ["pdfinfo", "pdftoppm", "pdftotext"].every((name) => process.env.PATH.split(delimiter).some((dir) => existsSync(join(dir, name))));

for (const attached of [false, true]) {
  const where = attached ? ", its folder attached to a computer" : "";

  test(`a PDF just over 32 MiB in a run's own process is drawn${where}`, async (t) => {
    const { work, at, put, reads } = await heldFiles(t, { attached });
    const pdf = put("big.pdf", pdfOf(MAX_FRAME + 1));
    const given = poppler ? undefined : await popplerStandIns(t);
    const drawn = await pdfPages({ path: "big.pdf" }, { work });
    assert.equal(drawn.pageCount, 1);
    assert.equal(drawn.pages.length, 1);
    assert.ok(statSync(at(drawn.pages[0].image)).size > 0, "the page is in the run's files");
    if (given) assert.equal(given(), sha(pdf), "the scratch copy poppler is given holds every byte");
    assert.ok(Math.max(...reads) <= PIECE_BYTES);
  });

  test(`a file of 32 MiB and a byte, and one of the most a read returns, come back whole${where}`, async (t) => {
    const { work, put, reads } = await heldFiles(t, { attached });
    for (const size of [MAX_FRAME + 1, READ_MAX]) {
      const want = sha(put("big.bin", randomBytes(size)));
      for (const range of [undefined, { length: size }]) {
        const got = await work.read("big.bin", range);
        assert.equal(got.length, size);
        assert.equal(sha(got), want);
      }
    }
    assert.ok(Math.max(...reads) <= PIECE_BYTES, "no message holds more than a piece");
  });

  test(`a PDF over the most a read returns is refused by its size, in pdf_pages' words${where}`, async (t) => {
    const { work, at, put } = await heldFiles(t, { attached });
    put("huge.pdf", "");
    truncateSync(at("huge.pdf"), READ_MAX + 1);
    await assert.rejects(pdfPages({ path: "huge.pdf" }, { work }), { message: `pdf_pages: huge.pdf is over ${READ_MAX} bytes` });
    await assert.rejects(work.read("huge.pdf"), { code: "TOO_LARGE" });
    await assert.rejects(work.read("huge.pdf", { length: READ_MAX + 1 }), { code: "TOO_LARGE" });
    assert.equal((await work.read("huge.pdf", { offset: 1 })).length, READ_MAX, "all but its first byte is within the limit");
  });

  test(`a range gives its own bytes: across a piece's border, past the file's end, of an empty file${where}`, async (t) => {
    const { work, put } = await heldFiles(t, { attached });
    const size = 2 * PIECE_BYTES + 5;
    const bytes = put("a.bin", randomBytes(size));
    put("empty.bin", "");
    put("piece.bin", bytes.subarray(0, PIECE_BYTES));
    const ranges = [{ offset: PIECE_BYTES - 3, length: 6 }, { offset: 3, length: PIECE_BYTES + 1 }, { offset: 7 }, { offset: 9, length: READ_MAX }, { offset: size - 2, length: 10 }, { offset: size }, { offset: size + 9, length: READ_MAX }, { length: 0 }];
    for (const range of ranges) {
      const from = range.offset ?? 0;
      const want = bytes.subarray(from, range.length === undefined ? undefined : from + range.length);
      assert.equal(Buffer.compare(await work.read("a.bin", range), want), 0, JSON.stringify(range));
    }
    assert.equal((await work.read("empty.bin")).length, 0);
    assert.equal((await work.read("empty.bin", { offset: 1, length: READ_MAX })).length, 0);
    assert.equal(sha(await work.read("piece.bin")), sha(bytes.subarray(0, PIECE_BYTES)), "a file of exactly one piece");
    await assert.rejects(work.read("none.bin"), { code: "NOT_FOUND" });
    await assert.rejects(work.read("../none.bin"), { code: "ESCAPE" });
    await assert.rejects(work.read("a.bin", { offset: -1 }), { code: "REFUSED" });
    await assert.rejects(work.read("a.bin", { length: PIECE_BYTES + 1.5 }), { code: "REFUSED" });
  });

  test(`a small file is read in one call${where}`, async (t) => {
    const { work, put, reads } = await heldFiles(t, { attached });
    const bytes = put("small.txt", Buffer.from("a few made-up words"));
    assert.equal(Buffer.compare(await work.read("small.txt"), bytes), 0);
    assert.deepEqual(reads, [bytes.length]);
    put("a.bin", randomBytes(PIECE_BYTES + 1));
    await work.read("a.bin", { length: PIECE_BYTES });
    assert.deepEqual(reads, [bytes.length, PIECE_BYTES], "and so is a range of one piece");
  });

  test(`a file one message holds is read as it stands while it is written to${where}`, async (t) => {
    const { work, at, put, reads, seen } = await heldFiles(t, { attached });
    for (const size of [PIECE_BYTES + 1, ANSWER_BYTES - 13]) {
      const log = put("run.log", randomBytes(size));
      const line = Buffer.from("one more line");
      reads.length = 0;
      seen.after = () => appendFileSync(at("run.log"), line);
      const got = await work.read("run.log");
      assert.equal(sha(got), sha(Buffer.concat([log, line])), "the file as it stood at the read that gave it");
      assert.deepEqual(reads, [PIECE_BYTES, got.length], "one look for its size, then the whole of it");
    }
  });

  test(`a file that changes or shrinks while it is read is refused, never mixed${where}`, async (t) => {
    const { work, at, put, reads, seen } = await heldFiles(t, { attached });
    const size = MAX_FRAME + 1;
    const next = randomBytes(size);
    const changes = {
      "written over at the same size": () => writeFileSync(at("a.bin"), next),
      "replaced by another file": () => { writeFileSync(at("b.bin"), next); renameSync(at("b.bin"), at("a.bin")); },
      "cut short": () => truncateSync(at("a.bin"), PIECE_BYTES + 1),
      "made longer": () => truncateSync(at("a.bin"), size + 1),
    };
    for (const [how, change] of Object.entries(changes)) {
      // The first read only finds the file is over a piece; 2 to 6 are its five pieces.
      for (const n of [2, 3, 6]) {
        put("a.bin", randomBytes(size));
        reads.length = 0;
        seen.after = (made) => { if (made === n) change(); };
        await assert.rejects(work.read("a.bin"), { code: "UNAVAILABLE", message: /changed while it was read/ }, `${how}, after read ${n}`);
      }
    }
    // Changed before its first piece: the new version, whole.
    put("a.bin", randomBytes(size));
    reads.length = 0;
    seen.after = (made) => { if (made === 1) writeFileSync(at("a.bin"), next); };
    assert.equal(sha(await work.read("a.bin")), sha(next));
    // Gone between two pieces: not there, as one read says.
    reads.length = 0;
    seen.after = (made) => { if (made === 2) rmSync(at("a.bin")); };
    await assert.rejects(work.read("a.bin"), { code: "NOT_FOUND" });
  });
}
