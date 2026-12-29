// A fal job's input is the caller's own JSON, and a body of a few kB can nest a value thousands of levels deep. The
// pricer's words never write such a value raw (JSON.stringify runs out of stack there: a RangeError, which answered
// 500): a quote of it is answered 200 {unpriceable} in bounded words, a listed option never matches it, and a job whose
// input can't be written as JSON at all is refused as the caller's before anything is held or sent.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { after, test } from "node:test";
import { serve } from "./support.mjs";
import { FAL_OPENAPI } from "../dist/fal-length-rule.js";
import { falQuote } from "../dist/fal-price.js";
import { FAL_INPUT_TOO_DEEP, FAL_SHOWN_MAX_CHARS, jsonKey, shownJson } from "../dist/fal-shown.js";
import { falJob, refusedForInput } from "../dist/fal-gateway.js";
import { bookedIn } from "../dist/paid-calls.js";
import { localWorkspace } from "../dist/workspace/index.js";

/** No test here reaches a host off this machine. POST /v2/fal/quote prices by the server's shared length rules, which
 *  read fal's OpenAPI on the global fetch as it is at the read; so for the whole file that fetch answers a read of fal's
 *  OpenAPI here, from fal's own documents as recorded (fixtures/fal-openapi-worst.json) or 404 for an endpoint none is
 *  recorded for, and refuses every other host but loopback, recording it for the last test. node --test runs each test
 *  file in a process of its own, so the swap is this file's alone; it is put back once the file is done. */
const RECORDED = JSON.parse(readFileSync(new URL("./fixtures/fal-openapi-worst.json", import.meta.url), "utf8"));
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const falReads = [];
const leftTheMachine = [];
const globalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.href.startsWith(`${FAL_OPENAPI}?`)) {
    const endpoint = url.searchParams.get("endpoint_id");
    falReads.push(endpoint);
    if (!Object.hasOwn(RECORDED, endpoint)) return new Response("no document is recorded for this endpoint", { status: 404 });
    return new Response(JSON.stringify(RECORDED[endpoint]), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (!LOOPBACK.has(url.hostname)) {
    leftTheMachine.push(url.href);
    throw new TypeError(`a fetch to ${url.host} was refused: no test here leaves this machine`);
  }
  return globalFetch(input, init);
};
after(() => {
  globalThis.fetch = globalFetch;
});

const TTS = { endpoint: "fal-ai/elevenlabs/tts/eleven-v3", price: { unit: "1000 characters", unitPrice: 0.1 } };
const KLING = { endpoint: "fal-ai/kling-video/v3/pro/text-to-video", price: { unit: "seconds", unitPrice: 0.14 } };
const TABLE = { endpoint: "alibaba/happy-horse/image-to-video", price: { unit: "units", unitPrice: 1 } };
/** Lengths read from fal's OpenAPI (fal-length-rule.ts derivedSeconds), for a model no rule here names: one of listed
 *  values, a string of seconds, a number of seconds. */
const DERIVED = [
  { field: "duration", type: "string", values: ["5", "10"] },
  { field: "duration", type: "string" },
  { field: "duration", type: "number", minimum: 1, maximum: 20 },
].map((rule) => ({ ruleFor: async () => ({ rule }) }));

const deepObject = (levels) => {
  let value = "x";
  for (let i = 0; i < levels; i++) value = { a: value };
  return value;
};
const deepList = (levels) => {
  let value = "x";
  for (let i = 0; i < levels; i++) value = [value];
  return value;
};
/** The most a quote's words run to with one value shown in them: the value's share, and the sentence around it. */
const WORDS_MOST = FAL_SHOWN_MAX_CHARS + 1_000;

const unpriceable = (quote) => {
  assert.ok("unpriceable" in quote, JSON.stringify(quote).slice(0, 300));
  assert.ok(quote.unpriceable.length <= WORDS_MOST, `words bounded: ${quote.unpriceable.length} characters`);
  return quote.unpriceable;
};

for (const levels of [5_000, 200_000]) {
  for (const [kind, deep] of [["object", deepObject], ["list", deepList]]) {
    test(`a tts text and a Kling duration nested ${levels} levels deep (as ${kind === "object" ? "an object" : "a list"}) are answered unpriceable, in bounded words`, async () => {
      const value = deep(levels);
      const shown = kind === "object" ? "an object nested too deeply to show" : "a list nested too deeply to show";
      assert.match(unpriceable(await falQuote(TTS.endpoint, { text: value }, TTS.price)), new RegExp(`names text ${shown}, which is not text`));
      // Kling's own rule names no length it can't read; the words stay bounded all the same.
      unpriceable(await falQuote(KLING.endpoint, { prompt: "a fox", duration: value }, KLING.price));
      for (const lengths of DERIVED) assert.match(unpriceable(await falQuote("fal-ai/some-lab/text-to-video", { prompt: "a fox", duration: value }, KLING.price, { lengths })), new RegExp(`names duration ${shown}, not `));
    });
  }
}

test("a value too deep to write matches no option a rate table lists: unpriceable, never priced as a listed value", async () => {
  const priced = await falQuote(TABLE.endpoint, { prompt: "a horse", image_url: "https://v3.fal.media/files/h.png", resolution: "720p", duration: 5 }, TABLE.price);
  assert.ok("usd" in priced, `the listed value is priced: ${JSON.stringify(priced)}`);
  for (const resolution of [deepObject(5_000), deepList(5_000), [deepList(5_000)]]) {
    const words = unpriceable(await falQuote(TABLE.endpoint, { prompt: "a horse", image_url: "https://v3.fal.media/files/h.png", resolution, duration: 5 }, TABLE.price));
    assert.match(words, /names resolution .*, which fal's model page names no rate for/);
  }
  assert.equal(jsonKey(deepObject(5_000)), undefined);
  assert.equal(jsonKey({ a: 1 }), '{"a":1}');
});

test("a shown value is its JSON cut at the most characters a quote shows, and a too-deep one is named by its kind", () => {
  assert.equal(FAL_SHOWN_MAX_CHARS, 200, "a quote shows at most 200 characters of a value");
  assert.equal(shownJson("a".repeat(5_000)).length, 200);
  assert.equal(shownJson({ width: 512, height: 512 }), '{"width":512,"height":512}');
  assert.equal(shownJson([1, 2, 3], 4), "[1,2");
  assert.equal(shownJson(undefined), "undefined");
  assert.equal(shownJson(deepObject(5_000)), "an object nested too deeply to show");
  assert.equal(shownJson(deepList(5_000)), "a list nested too deeply to show");
});

const OPERATOR = randomBytes(24).toString("hex");

test("POST /v2/fal/quote answers a deeply nested tts text or Kling duration 200, in bounded words, never 500", { timeout: 120_000 }, async (t) => {
  const server = await serve(t, { runner: false, apiOnly: true, tokens: [{ id: "ops", token: OPERATOR }] });
  // Written as text: JSON.stringify can't write them either. A list nests in 2 bytes a level, so 200,000 levels fit the
  // 1 MiB body; an object's 5,000 levels are 30 kB.
  const object = (levels) => `${'{"a":'.repeat(levels)}"x"${"}".repeat(levels)}`;
  const list = (levels) => `${"[".repeat(levels)}"x"${"]".repeat(levels)}`;
  for (const [endpoint, price, field, value] of [
    [TTS.endpoint, { unit: "1000 characters", unit_price: 0.1 }, "text", object(5_000)],
    [TTS.endpoint, { unit: "1000 characters", unit_price: 0.1 }, "text", list(200_000)],
    [KLING.endpoint, { unit: "seconds", unit_price: 0.14 }, "duration", object(5_000)],
    [KLING.endpoint, { unit: "seconds", unit_price: 0.14 }, "duration", list(200_000)],
  ]) {
    const res = await fetch(`${server.url}/v2/fal/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${OPERATOR}` },
      body: `{"endpoint":${JSON.stringify(endpoint)},"price":${JSON.stringify(price)},"input":{"prompt":"a fox",${JSON.stringify(field)}:${value}}}`,
    });
    const text = await res.text();
    assert.equal(res.status, 200, `${endpoint} ${field}: ${text.slice(0, 300)}`);
    const body = JSON.parse(text);
    // Unpriceable, or (the operator's estimates on, as by default) Kling held at the longest its OpenAPI lets a job run.
    const words = body.unpriceable ?? body.words;
    assert.equal(typeof words, "string", text.slice(0, 300));
    assert.ok(words.length <= WORDS_MOST, `words bounded: ${words.length} characters`);
    if (field === "text") assert.match(body.unpriceable, /names text (an object|a list) nested too deeply to show, which is not text/);
    else assert.match(body.words ?? "", /^estimated: /, `Kling's recorded OpenAPI bounds its length: ${text.slice(0, 300)}`);
  }
  assert.ok(falReads.includes(KLING.endpoint), "the route read Kling's OpenAPI, and this test answered it");
});

test("a job whose input can't be written as JSON (a field the pricer never reads, nested 5,000 levels) is refused as the caller's: nothing held, sent or charged", async () => {
  const model = "fal-ai/flux/schnell";
  // The pricer reads none of it: the job alone prices.
  assert.ok("usd" in (await falQuote(model, { prompt: "a cat", image_size: "square_hd", extra: deepObject(5_000) }, { unit: "megapixels", unitPrice: 0.003 })));
  const calls = [];
  const admits = [];
  const settles = [];
  const paid = { admit: async (request) => (admits.push(request), {}), settle: async (id, usd) => void settles.push([id, usd]) };
  const fetch = async (input, init = {}) => (calls.push(`${init.method ?? "GET"} ${String(input)}`), new Response("{}", { status: 404 }));
  const deps = {
    base: "https://gw.example",
    key: () => "sk-run-key-deep",
    wait: async () => {},
    fetch,
    models: [model],
    prices: { prices: new Map([[model, 0.01]]) },
    lengths: { ruleFor: async () => ({ why: "is not read in this test" }) },
    work: localWorkspace(mkdtempSync(join(tmpdir(), "fal-deep-"))),
  };
  const answer = await bookedIn({ call: "call-deep", paid }, () => falJob({ model, input: { prompt: "a cat", image_size: "square_hd", extra: deepObject(5_000) } }, deps));
  assert.deepEqual(answer, { ok: false, model, refused: FAL_INPUT_TOO_DEEP });
  assert.equal(refusedForInput(answer), true, "the caller's input, not this server's");
  assert.deepEqual(calls, [], "nothing sent to fal or the gateway");
  assert.deepEqual(admits, [], "nothing held");
  assert.deepEqual(settles, [], "nothing booked");
});

test("the deepest input a job's check lets through is sent as the text written before its hold; one level deeper is refused as the caller's, unheld", async () => {
  const model = "fal-ai/flux/schnell";
  const job = async (levels) => {
    const dials = [];
    const admits = [];
    const settles = [];
    const paid = { admit: async (request) => (admits.push(request), {}), settle: async (id, usd) => void settles.push(usd) };
    // fal refuses the submit (a 400 makes no job), so a submit that left is booked at $0, never at its hold.
    const fetch = async (input, init = {}) => (dials.push({ method: init.method ?? "GET", body: init.body }), new Response("{}", { status: 400 }));
    const deps = {
      base: "https://gw.example",
      key: () => "sk-run-key-deepest",
      wait: async () => {},
      fetch,
      models: [model],
      prices: { prices: new Map([[model, 0.01]]) },
      lengths: { ruleFor: async () => ({ why: "is not read in this test" }) },
      work: localWorkspace(mkdtempSync(join(tmpdir(), "fal-deepest-"))),
    };
    const answer = await bookedIn({ call: `call-${levels}`, paid }, () => falJob({ model, input: { prompt: "a cat", image_size: "square_hd", extra: deepObject(levels) } }, deps));
    return { answer, dials, admits, settles };
  };
  const refused = (done) => done.answer.refused === FAL_INPUT_TOO_DEEP;
  // The deepest input the check lets through moves with the stack, so it is found here, never written down.
  let most = 1;
  let least = 1 << 16;
  assert.equal(refused(await job(most)), false, "a shallow input is sent");
  assert.equal(refused(await job(least)), true, "an input 65,536 levels deep is refused");
  while (least - most > 1) {
    const levels = (most + least) >> 1;
    if (refused(await job(levels))) least = levels;
    else most = levels;
  }
  const deepest = await job(most);
  const posts = deepest.dials.filter((dial) => dial.method === "POST");
  assert.equal(posts.length, 1, `the deepest input passed (${most} levels) is sent: ${JSON.stringify(deepest.answer).slice(0, 300)}`);
  assert.equal(typeof posts[0].body, "string", "as the text written before its hold");
  assert.equal(posts[0].body.split('{"a":').length - 1, most, "every level of it");
  assert.equal(deepest.admits.length, 1, "held once");
  assert.deepEqual(deepest.settles, [0], "fal refused it: booked at $0, never at its hold");
  const deeper = await job(most + 1);
  assert.deepEqual(deeper.answer, { ok: false, model, refused: FAL_INPUT_TOO_DEEP });
  assert.equal(refusedForInput(deeper.answer), true, "the caller's input");
  assert.deepEqual([deeper.dials, deeper.admits, deeper.settles], [[], [], []], "one level deeper: nothing sent, held or booked");
});

test("no test here leaves this machine: fal's OpenAPI is answered here, and no other host off it is asked", () => {
  assert.deepEqual(leftTheMachine, [], "every fal read here is the test's own");
});
