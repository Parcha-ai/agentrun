// readPage's links are bounded, and a read whose worker runs out of memory is refused, never read again on the caller's
// thread. A relative href resolves to its base and itself, so a page with a long `<base href>` and many short anchors, all
// within READ_MAX_CHARS, resolves to billions of characters: unbounded, that filled the worker's heap, and the read
// then ran again on the caller's thread and filled the process's. The heavy reads run in a child process with a small
// heap, so a read that fills it ends the child, not this runner.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { PageReadOutOfMemory, READ_LINKS_MAX, READ_LINKS_MAX_CHARS, readPage } from "../dist/index.js";

const URL_ = "https://links.example/";
/** The child's heap, in MB: far below what the unbounded resolution of CHILD's page needs. */
const CHILD_HEAP_MB = 512;
const GUARD_MS = 120_000;

// CHILD's page, under a million characters: a `<base href>` of baseChars characters, then distinct relative anchors.
const CHILD = `
const [dist, baseChars, chars, options] = process.argv.slice(1);
const { readPage } = await import(dist);
const base = ${JSON.stringify(URL_)} + "x".repeat(Number(baseChars));
let html = '<html><head><base href="' + base + '"></head><body>';
let anchors = 0;
while (html.length < Number(chars)) html += "<a href=?" + (anchors++).toString(36) + ">.</a>";
const page = await readPage(html, ${JSON.stringify(URL_)}, JSON.parse(options));
const linkChars = page.links.reduce((sum, link) => sum + link.length, 0);
process.stdout.write(JSON.stringify({ anchors, count: page.links.length, linkChars, first: page.links[0], links_truncated: page.links_truncated, converted: page.converted }));
`;

/** readPage on CHILD's page in a child with a CHILD_HEAP_MB heap: its answer, or how the child ended. */
function inChild(baseChars, chars, options = {}) {
  return new Promise((resolve, reject) => {
    const args = [new URL("../dist/index.js", import.meta.url).href, String(baseChars), String(chars), JSON.stringify(options)];
    const child = spawn(process.execPath, [`--max-old-space-size=${CHILD_HEAP_MB}`, "--input-type=module", "-e", CHILD, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { out += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { err += chunk; });
    const guard = setTimeout(() => child.kill("SIGKILL"), GUARD_MS);
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(guard);
      resolve(code === 0 ? { page: JSON.parse(out) } : { code, signal, stderr: err.slice(-600) });
    });
  });
}

test("a long base and many anchors are read in the worker with their links cut, the process's heap never filled", { timeout: GUARD_MS + 10_000 }, async () => {
  const { page, ...ended } = await inChild(100_000, 900_000);
  assert.ok(page, `the child ended: ${JSON.stringify(ended)}`);
  assert.equal(page.converted, "markdown");
  assert.equal(page.links_truncated, true);
  assert.ok(page.count > 0 && page.count < page.anchors, `${page.count} of ${page.anchors}`);
  assert.ok(page.linkChars <= READ_LINKS_MAX_CHARS, `${page.linkChars} characters of links`);
  assert.equal(page.first, `${URL_}${"x".repeat(100_000)}?0`);
});

test("the plain-text read on the caller's thread cuts the links the same way", { timeout: GUARD_MS + 10_000 }, async () => {
  // deadlineMs 0: the worker has no time, and the page is read as plain text on the caller's own thread.
  const { page, ...ended } = await inChild(100_000, 900_000, { deadlineMs: 0 });
  assert.ok(page, `the child ended: ${JSON.stringify(ended)}`);
  assert.equal(page.converted, "text");
  assert.equal(page.links_truncated, true);
  assert.ok(page.linkChars <= READ_LINKS_MAX_CHARS, `${page.linkChars} characters of links`);
});

test("a worker that runs out of memory refuses the read; the page is not read again on the caller's thread", async () => {
  // A heap of 16 MB is far less than 120,000 elements need as a tree: the worker runs out of it.
  const html = `<html><body>${"<i>a</i>".repeat(120_000)}</body></html>`;
  await assert.rejects(readPage(html, URL_, { heapMb: 16 }), (error) => {
    assert.ok(error instanceof PageReadOutOfMemory);
    assert.equal(error.code, "PAGE_READ_OUT_OF_MEMORY");
    assert.match(error.message, /16 MB/);
    return true;
  });
  // The same page with the default heap reads whole.
  const page = await readPage(html, URL_);
  assert.equal(page.converted, "markdown");
  assert.equal(page.text.length > 100_000, true);
});

test("a page with READ_LINKS_MAX links keeps every one; one more is cut, in both reads", async () => {
  const anchors = (n) => `<html><body>${Array.from({ length: n }, (_, i) => `<a href="/p/${i}">${i}</a>`).join("")}</body></html>`;
  const expected = Array.from({ length: READ_LINKS_MAX }, (_, i) => `${URL_}p/${i}`);
  for (const options of [{}, { deadlineMs: 0 }]) {
    const whole = await readPage(anchors(READ_LINKS_MAX), URL_, options);
    assert.deepEqual(whole.links, expected);
    assert.equal(whole.links_truncated, undefined);
    assert.equal("links_truncated" in whole, false);
    const over = await readPage(anchors(READ_LINKS_MAX + 1), URL_, options);
    assert.deepEqual(over.links, expected);
    assert.equal(over.links_truncated, true);
  }
});

test("duplicate anchors count against the character cap, each read of one", async () => {
  // 30,000 copies of one relative href against a 200-character base: one link, but 30,000 resolutions to pay for.
  const base = `${URL_}${"b".repeat(200)}`;
  const html = `<html><head><base href="${base}"></head><body>${'<a href="?same">s</a>'.repeat(30_000)}<a href="/last">l</a></body></html>`;
  const page = await readPage(html, URL_);
  assert.deepEqual(page.links, [`${base}?same`]);
  assert.equal(page.links_truncated, true);
});
