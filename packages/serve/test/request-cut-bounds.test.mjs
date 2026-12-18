// What the cut of a run's model requests (runner/redact.ts requestCut) costs, and what it does with a request it cannot
// read in that cost. A clean screenshot (up to the provider's 5 MB, and over it) goes through the model proxy as it came:
// the provider is sent it and answers for itself, and the scrubber never refuses it. A string with more percent escapes
// than the cut reads, or whose decoded reads come to more than its budget, is sent as "[redacted]" whole, at once, never
// read for seconds. Each bound is stated in time and in memory. Fake canaries only; the provider is a recorder.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { test } from "node:test";
import { startModelProxy } from "@parcha/agentrun-kernel/host";

const { decodedReads, heldRedactor, requestCut, secretRedactor } = await import("../dist/runner/redact.js");

const C = "not-a-secret-canary-bounds-1";
const KEY = "session-key-for-tests";
const FIVE_MB = 5 * 1024 * 1024;
const policy = {
  id: "test",
  routes: [{ method: "POST", path: "/v1/messages" }],
  keyOf: (headers) => String(headers.authorization ?? "").replace(/^Bearer /, ""),
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => body,
  usageOf: () => ({ input: 1, output: 1, cacheRead: 0 }),
};

/** A provider that refuses an image over 5 MB in its own words, as the Messages API does, and answers anything else. */
const PROVIDER_REFUSAL = "messages.2.content.0.content.0.image.source.base64: image exceeds 5 MB maximum";
function provider(sent) {
  return async (_url, init) => {
    const raw = String(init.body);
    sent.push(raw);
    const images = [...raw.matchAll(/"data":"([A-Za-z0-9+/=]*)"/g)].map(([, data]) => Buffer.byteLength(data, "base64"));
    if (images.some((bytes) => bytes > FIVE_MB)) return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: PROVIDER_REFUSAL } }), { status: 400, headers: { "content-type": "application/json" } });
    return new Response('{"usage":{}}', { status: 200, headers: { "content-type": "application/json" } });
  };
}

async function asked(t, body) {
  const sent = [];
  const hooks = { beforeRequest: async () => undefined, afterRequest: async () => {}, cutRequest: requestCut(heldRedactor(secretRedactor([C]))) };
  const p = await startModelProxy({ policy, model: "m", origin: "https://provider.invalid", credential: () => "dummy-provider-credential", hooks, price: () => 0, log: () => {}, fetch: provider(sent) }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  const got = await new Promise((resolve, reject) => {
    const req = request({ host: hostname, port, method: "POST", path: "/v1/messages", headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (piece) => (text += piece));
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
  return { ...got, sent };
}

/** A screenshot as the CLI sends one: a tool's result holding a base64 image of `bytes` random bytes (an image's
 *  compressed data reads as random). */
const screenshot = (bytes) => {
  const data = randomBytes(bytes).toString("base64");
  return {
    data,
    body: {
      model: "m",
      messages: [
        { role: "user", content: "look at the screen" },
        { role: "assistant", content: [{ type: "tool_use", id: "toolu_0", name: "screenshot", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_0", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }] }] },
      ],
    },
  };
};

test("a clean 4.9 MiB screenshot is sent to the provider as it came", { timeout: 60_000 }, async (t) => {
  // MUTATION: the base64 runs found with one regex match over the whole string throw past ~5M characters, and the proxy
  // answers 400 unsent; reading every decoded byte (no binary skip) spends the read budget and the image is removed.
  const { data, body } = screenshot(Math.round(4.9 * 1024 * 1024));
  const got = await asked(t, body);
  assert.equal(got.status, 200, got.text);
  assert.equal(got.sent.length, 1, "the provider is sent the request");
  assert.ok(JSON.parse(got.sent[0]).messages[2].content[0].content[0].source.data === data, "the image is sent as it came");
});

test("a clean screenshot over the provider's 5 MB is sent to the provider, and its client gets the provider's own refusal", { timeout: 60_000 }, async (t) => {
  const { data, body } = screenshot(6 * 1024 * 1024);
  const got = await asked(t, body);
  assert.equal(got.sent.length, 1, "the provider is sent the request");
  assert.ok(JSON.parse(got.sent[0]).messages[2].content[0].content[0].source.data === data, "the image is sent as it came");
  assert.equal(got.status, 400);
  assert.ok(got.text.includes("image exceeds 5 MB maximum"), `the provider's words: ${got.text.slice(0, 300)}`);
});

test("a clean image's decodings are read as binary: a few short runs of text at most, not its bytes", () => {
  // MUTATION: decoded bytes read as UTF-8 text whatever they are give the matcher ~200,000 characters of noise per
  // 5 MiB image (seconds of reading) and spend the read budget.
  const data = randomBytes(Math.round(4.9 * 1024 * 1024)).toString("base64");
  const reads = decodedReads(data);
  assert.ok(reads !== undefined, "under the read budget");
  const chars = reads.reduce((sum, read) => sum + read.length, 0);
  assert.ok(chars < 4096, `${chars} characters read from the image's decodings`);
});

test("with a held value of the shortest length (8 characters), a clean 4.9 MiB image is read for its 8-byte runs and sent as it came, at most four times the cost of a long value's cut and a second", { timeout: 120_000 }, () => {
  // The floor of a binary read is the shortest held form: ~110,000 characters of 8-byte runs from a 5 MiB image's 4
  // alignments, far under the read budget, about half a second of matching; an image is never withheld for it. A long value's
  // cut reads almost none of them (about a quarter of a second in all), so the short one's costs about three times it.
  const data = randomBytes(Math.round(4.9 * 1024 * 1024)).toString("base64");
  const reads = decodedReads(data, undefined, 8);
  assert.ok(reads !== undefined, "under the read budget");
  const chars = reads.reduce((sum, read) => sum + read.length, 0);
  assert.ok(chars < 250_000, `${chars} characters read from the image's decodings`);
  const timed = (value) => {
    const cut = requestCut(heldRedactor(secretRedactor([value])));
    const start = performance.now();
    return { sent: cut(data), ms: performance.now() - start };
  };
  const long = timed(C);
  const short = timed("ns-a1b2c");
  assert.ok(long.sent === data && short.sent === data, "the image is sent as it came");
  assert.ok(short.ms < 4 * long.ms + 1000, `cut in ${Math.round(short.ms)} ms (a long value's: ${Math.round(long.ms)} ms)`);
});

/** `text` cut once: what is sent, how long the cut took and how far it raised the process's peak memory. */
function measured(text) {
  const cut = requestCut(heldRedactor(secretRedactor([C])));
  const peak = process.resourceUsage().maxRSS;
  const start = performance.now();
  const sent = cut(text);
  return { sent, ms: performance.now() - start, rssMiB: (process.resourceUsage().maxRSS - peak) / 1024 };
}

/** `escapes` random bytes, each percent-encoded, as one string. */
function percentText(escapes) {
  const hex = randomBytes(escapes).toString("hex");
  const out = Buffer.alloc(escapes * 3);
  for (let at = 0; at < escapes; at++) {
    out[at * 3] = 0x25;
    out[at * 3 + 1] = hex.charCodeAt(at * 2);
    out[at * 3 + 2] = hex.charCodeAt(at * 2 + 1);
  }
  return out.toString("latin1");
}

test("a 31M-character percent-encoded text, past the cut's percent cap, is sent as [redacted] whole in under 1 s and 64 MiB", { timeout: 120_000 }, () => {
  // MUTATION: without the percent cap the whole-text matcher reads every escape (~28 s, ~2.7 GB) and sends the text.
  const text = percentText(10 * 1024 * 1024);
  assert.equal(text.length, 31_457_280);
  const { sent, ms, rssMiB } = measured(text);
  assert.ok(sent === "[redacted]", `sent whole: ${sent.length} characters, ${sent.slice(0, 40)}...`);
  assert.ok(ms < 1000, `cut in ${Math.round(ms)} ms`);
  assert.ok(rssMiB < 64, `peak memory rose ${Math.round(rssMiB)} MiB`);
});

test("a percent-encoded text under the cap (200,000 escapes) is read and sent as it came in under 5 s and 512 MiB", { timeout: 60_000 }, () => {
  const text = percentText(200_000);
  const { sent, ms, rssMiB } = measured(text);
  assert.ok(sent === text, `sent as it came: ${sent.slice(0, 40)}`);
  assert.ok(ms < 5000, `cut in ${Math.round(ms)} ms`);
  assert.ok(rssMiB < 512, `peak memory rose ${Math.round(rssMiB)} MiB`);
});

test("a string whose decoded reads come to more than the read budget is sent as [redacted] whole; one under it is read and sent as it came", { timeout: 60_000 }, () => {
  // MUTATION: without the read budget the 3M characters of decoded text are read and the string is sent.
  const words = (chars) => "a page of plain words that holds nothing held. ".repeat(Math.ceil(chars / 47)).slice(0, chars);
  const over = Buffer.from(words(3_000_000)).toString("base64");
  const big = measured(over);
  assert.ok(big.sent === "[redacted]", `sent whole: ${big.sent.length} characters, ${big.sent.slice(0, 40)}...`);
  assert.ok(big.ms < 5000, `cut in ${Math.round(big.ms)} ms`);
  const under = Buffer.from(words(500_000)).toString("base64");
  assert.ok(measured(under).sent === under, "the string under the budget is sent as it came");
});
