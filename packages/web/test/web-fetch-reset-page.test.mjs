// A page whose host reset the connection before closing it, with no length, chunking or coding to say where it ends:
// the guarded direct fetch keeps what came, and web_fetch says on every part that the page may end early (cut_reset)
// and on the last part's line why, never a size it doesn't know. The same page closed by its host reads whole. A real
// loopback socket, reached as a checked public host.
import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { fetch as undiciFetch } from "undici";
import { createWeb, webFetchText } from "../dist/index.js";
import { deciderFrom, PAGE_MAX_BYTES } from "../dist/server.js";
import { scoringProvider } from "./fixtures/decide-runs.mjs";
import { guard } from "./support.mjs";

const lookup = async () => ["93.184.216.34"];
const web = () => createWeb({ order: { search: [], fetch: ["direct"] }, guard });
const lastLine = (text) => text.split("\n").at(-1);
const RESET = "The host reset the connection before the page was closed, so the page may end early.";
const FOUND_RESET = "The host reset the connection before the page was closed, so the page may end early: these chunks are from the part that came.";
const decider = () => deciderFrom(scoringProvider({}).provider, { price: { requestUsd: 0.0002 } });

/** `n` characters of numbered lines. */
function lines(n) {
  let out = "";
  for (let i = 0; out.length < n; i += 1) out += `line ${String(i).padStart(8, "0")} of a public text page.\n`;
  return out.slice(0, n);
}

/** A raw server answering `text` as text/plain with no length, chunking or coding, then ending its connection by
 *  `end(socket, read)`, where `read` settles once the fetch has taken every byte of the body: a reset any sooner can drop
 *  bytes still on their way. */
async function served(t, text, end) {
  const sockets = new Set();
  let taken = 0;
  let wholeRead;
  const read = new Promise((resolve) => { wholeRead = resolve; });
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.once("data", () => {
      socket.write("HTTP/1.1 200 OK\r\ncontent-type: text/plain; charset=utf-8\r\n\r\n");
      socket.write(text, () => setImmediate(() => end(socket, read)));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const port = server.address().port;
  const bytes = Buffer.byteLength(text);
  return async (url, init) => {
    const res = await undiciFetch(`http://127.0.0.1:${port}${new URL(url).pathname}`, init);
    if (!res.body) return res;
    const body = res.body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        taken += chunk.byteLength;
        if (taken >= bytes) wholeRead();
        controller.enqueue(chunk);
      },
    }));
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
}

test("a page whose connection was reset before its host closed it says, on every part, that it may end early, and its last part's line says why", async (t) => {
  const text = lines(120_000);
  const fetchImpl = await served(t, text, (socket, read) => read.then(() => socket.resetAndDestroy()));
  const w = web();
  const parts = [];
  for (let offset = 0; parts.length < 10; ) {
    const { answer } = await w.fetch("http://public.example/reset", { lookup, fetchImpl, part: { maxChars: 50_000, ...(offset ? { offset } : {}) } });
    parts.push(answer);
    if (answer.next_offset === undefined) break;
    offset = answer.next_offset;
  }
  assert.ok(parts.length > 1, `in parts: ${parts.length}`);
  for (const part of parts) {
    assert.equal(part.ok, true, webFetchText(part).slice(0, 300));
    assert.equal(part.cut_reset, true, "every part says it");
    assert.equal(part.cut_bytes, undefined, "never a size cut");
    assert.equal(part.original_chars, undefined, "the page's length is not known");
  }
  assert.equal(parts.map((part) => part.text).join(""), text, "what came is kept");
  const last = parts.at(-1);
  assert.equal(lastLine(webFetchText(last)), RESET);
  // A save reads the same reply the same way, so no part sends the agent to web_save for a reset alone.
  for (const part of parts) assert.doesNotMatch(webFetchText(part, "web_fetch", "web_save"), /web_save/, "no part points at web_save");
  assert.equal(lastLine(webFetchText(last, "web_fetch", "web_save")), RESET);
});

test("a page cut at the bytes the direct fetch reads keeps its save line when its connection was reset too", () => {
  const page = { ok: true, url: "http://public.example/big", status: 200, title: "", text: "start", chars: 5, cut_bytes: 5 * 1024 * 1024, cut_reset: true, links: [], via: "direct" };
  assert.match(lastLine(webFetchText(page, "web_fetch", "web_save")), /^The page is longer than the 5 MiB web_fetch reads, so its text here is only the start; the rest wasn't read\. To keep the whole page, save it as a file with web_save/);
});

test("an objective's answer for a page whose connection was reset says the page may end early, and never points at web_save", async (t) => {
  const text = lines(120_000);
  const fetchImpl = await served(t, text, (socket, read) => read.then(() => socket.resetAndDestroy()));
  const w = createWeb({ order: { search: [], fetch: ["direct"] }, guard, judge: { decider: decider() } });
  const { answer } = await w.fetch("http://public.example/reset", { lookup, fetchImpl, find: "the line numbered 00000042" });
  assert.ok(Array.isArray(answer.found), JSON.stringify(answer).slice(0, 300));
  assert.equal(answer.cut_reset, true);
  assert.equal(lastLine(webFetchText(answer)), FOUND_RESET);
  // A save reads the same reply the same way, so a reset alone names no save tool.
  assert.equal(lastLine(webFetchText(answer, "web_fetch", "web_save")), FOUND_RESET);
  assert.doesNotMatch(webFetchText(answer, "web_fetch", "web_save"), /web_save/);
});

test("an objective's answer for a page cut at the bytes the direct fetch reads keeps its save line when its connection was reset too", () => {
  const page = { ok: true, url: "http://public.example/big", status: 200, title: "", cut_bytes: PAGE_MAX_BYTES, cut_reset: true, via: "direct", found: [{ offset: 0, relevance: 1, text: "start" }], sift: "picked" };
  assert.match(lastLine(webFetchText(page, "web_fetch", "web_save")), /^These chunks are from the start of the page alone: web_fetch didn't read the rest, so it wasn't searched\. To keep the whole page, save it as a file with web_save/);
});

test("the same page closed by its host reads whole, and nothing says it may end early", async (t) => {
  const text = lines(20_000);
  const fetchImpl = await served(t, text, (socket) => socket.end());
  const { answer } = await web().fetch("http://public.example/closed", { lookup, fetchImpl, part: { maxChars: 50_000 } });
  assert.equal(answer.ok, true, webFetchText(answer).slice(0, 300));
  assert.equal(answer.cut_reset, undefined);
  assert.equal(answer.text, text);
  assert.equal(answer.truncated, undefined, "one part, the whole page");
  assert.doesNotMatch(webFetchText(answer), /reset|may end early/, "no line says it may end early");
});
