// POST /v2/fal/quote takes a body of up to FAL_QUOTE_MAX_BODY (32 MiB), so a job's input can carry its media inline (data
// URIs under keys such as images and reference_images) and still be priced; every other route keeps MAX_BODY (1 MiB). A
// body past either is read to its end, kept no further, and answered 413 payload_too_large, never a refusal to price.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { FAL_QUOTE_MAX_BODY } from "../dist/fal-quote.js";
import { serve } from "./support.mjs";

const MiB = 1024 * 1024;
const OPERATOR = randomBytes(24).toString("hex");
const hosted = (t) => serve(t, { runner: false, apiOnly: true, tokens: [{ id: "ops", token: OPERATOR }] });
/** A PNG of `bytes` bytes as a data URI. */
const png = (bytes) => `data:image/png;base64,${Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(bytes - 8)]).toString("base64")}`;
const job = (input) => ({ endpoint: "fal-ai/nano-banana-pro/edit", input: { prompt: "a zebra", ...input }, price: { unit: "images", unit_price: 0.15 } });
/** `value` as JSON, padded with trailing whitespace (which JSON takes) to exactly `size` bytes. */
const sized = (value, size) => {
  const text = JSON.stringify(value);
  assert.ok(Buffer.byteLength(text) <= size);
  return text + " ".repeat(size - Buffer.byteLength(text));
};

async function post(server, path, body) {
  const res = await fetch(`${server.url}/v2${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${OPERATOR}` }, body });
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text) };
}

for (const key of ["images", "reference_images"]) {
  test(`two 1.6 MB inline PNGs under ${key} are priced, not 413`, { timeout: 120_000 }, async (t) => {
    const server = await hosted(t);
    const body = JSON.stringify(job({ [key]: [png(1_600_000), png(1_600_000)] }));
    assert.ok(Buffer.byteLength(body) > 4 * MiB, "the body is well past every other route's 1 MiB");
    const answer = await post(server, "/fal/quote", body);
    assert.equal(answer.status, 200, JSON.stringify(answer.json).slice(0, 300));
    assert.equal(answer.json.unpriceable, undefined);
    assert.equal(answer.json.usd, 0.15);
  });
}

test("the quote's boundary: exactly FAL_QUOTE_MAX_BODY bytes is priced, one byte more is 413", { timeout: 120_000 }, async (t) => {
  assert.equal(FAL_QUOTE_MAX_BODY, 32 * MiB);
  const server = await hosted(t);
  const at = await post(server, "/fal/quote", sized(job({ images: [png(1_000_000)] }), FAL_QUOTE_MAX_BODY));
  assert.equal(at.status, 200);
  assert.equal(at.json.usd, 0.15);
  const over = await post(server, "/fal/quote", sized(job({ images: [png(1_000_000)] }), FAL_QUOTE_MAX_BODY + 1));
  // The 413 names the quote's own limit, the capabilities field that states it, never every other route's.
  assert.deepEqual([over.status, over.json.error.code, over.json.error.details], [413, "payload_too_large", { limit: "fal_quote_max_body_bytes" }]);
  assert.equal(over.json.error.message, `the body is over ${FAL_QUOTE_MAX_BODY} bytes`);
});

test("every other route keeps 1 MiB, and the capabilities say both limits", { timeout: 60_000 }, async (t) => {
  const server = await hosted(t);
  const caps = await (await fetch(`${server.url}/v2/capabilities`, { headers: { authorization: `Bearer ${OPERATOR}` } })).json();
  assert.deepEqual([caps.limits.max_body_bytes, caps.limits.fal_quote_max_body_bytes], [MiB, FAL_QUOTE_MAX_BODY]);
  for (const path of ["/runs", "/files"]) {
    const at = await post(server, path, sized({}, MiB));
    assert.equal(at.status, 422, `${path}: 1 MiB is read, and answered for what it says, not its size`);
    const over = await post(server, path, sized({}, MiB + 1));
    assert.deepEqual([over.status, over.json.error.code, over.json.error.details], [413, "payload_too_large", { limit: "max_body_bytes" }], path);
  }
});

test("a quote body far past its limit is drained, not kept, and the server goes on", { timeout: 180_000 }, async (t) => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc");
  const server = await hosted(t);
  const chunk = Buffer.alloc(MiB, 0x20);
  const total = 3 * FAL_QUOTE_MAX_BODY;
  gc();
  const before = process.memoryUsage().arrayBuffers;
  /** What this process holds over its start, after a full collection. Client and server share it: the client's one chunk is
   *  written again and again, so what grows with the body is the server's. */
  const held = () => (gc(), process.memoryUsage().arrayBuffers - before);
  // Sampled while the body waits at twice the limit: until what is held falls under 8 MiB, or 20 s go by. The server reads
  // the body as fast as its process lets it (slower on a loaded machine) and a freed buffer is let go by a background sweep,
  // so one sample at a fixed time can come too early; a server that kept the body up to its limit (32 MiB, until the body
  // ends) never falls under it.
  let lowest = Infinity;
  const over = await new Promise((resolve, reject) => {
    const headers = { "content-type": "application/json", authorization: `Bearer ${OPERATOR}`, "content-length": String(total) };
    const req = request(new URL(`${server.url}/v2/fal/quote`), { method: "POST", headers }, (res) => {
      const parts = [];
      res.on("data", (part) => parts.push(part));
      res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(parts).toString("utf8")) }));
    });
    req.on("error", reject);
    (async () => {
      for (let sent = MiB; sent <= total; sent += MiB) {
        await new Promise((done) => req.write(chunk, done));
        if (sent !== 2 * FAL_QUOTE_MAX_BODY) continue;
        for (const until = Date.now() + 20_000; Date.now() < until && lowest >= 8 * MiB; ) {
          await new Promise((done) => setTimeout(done, 250));
          lowest = Math.min(lowest, held());
        }
      }
      req.end();
    })().catch(reject);
  });
  assert.deepEqual([over.status, over.json.error.code, over.json.error.details], [413, "payload_too_large", { limit: "fal_quote_max_body_bytes" }]);
  // Past the limit the body's bytes are let go as they come: what is held falls to a few chunks in flight, not the 64 MiB
  // sent nor the 32 MiB it was kept up to.
  assert.ok(lowest < 8 * MiB, `${Math.round(lowest / MiB)} MiB held at the least, with 64 MiB of an over-limit body sent`);
  // The server goes on: the next quote is priced.
  const next = await post(server, "/fal/quote", JSON.stringify(job({ images: [png(1_600_000)] })));
  assert.equal(next.status, 200);
});

test("a quote body past 1 MiB nested thousands of levels deep is priced, not 413, and the server goes on", { timeout: 120_000 }, async (t) => {
  const server = await hosted(t);
  // A job input whose inline media sits 5,000 objects down (a keyframe's bare url), far past the depth a recursive walk
  // of it can take: the body is read and priced whole, never cut. Written out by hand, as JSON.stringify recurses too.
  const depth = 5_000;
  const nested = `${'{"frame":'.repeat(depth)}{"url":"${png(1_100_000)}"}${"}".repeat(depth)}`;
  const body = `{"endpoint":"fal-ai/nano-banana-pro/edit","input":{"prompt":"a zebra","keyframes":${nested},"images":["${png(200_000)}"]},"price":{"unit":"images","unit_price":0.15}}`;
  assert.ok(Buffer.byteLength(body) > 1.4 * MiB && Buffer.byteLength(body) < FAL_QUOTE_MAX_BODY);
  const answer = await post(server, "/fal/quote", body);
  assert.equal(answer.status, 200, JSON.stringify(answer.json).slice(0, 300));
  assert.equal(answer.json.usd, 0.15);
  // The same nesting past the quote's limit is 413, as any body is, and the next quote is priced.
  const over = await post(server, "/fal/quote", body + " ".repeat(FAL_QUOTE_MAX_BODY - Buffer.byteLength(body) + 1));
  assert.deepEqual([over.status, over.json.error.code, over.json.error.details], [413, "payload_too_large", { limit: "fal_quote_max_body_bytes" }]);
  assert.equal((await post(server, "/fal/quote", JSON.stringify(job({ images: [png(1_600_000)] })))).status, 200);
});
