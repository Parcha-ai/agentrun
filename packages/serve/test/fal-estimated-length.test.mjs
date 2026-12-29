// A fal job held at the most its OpenAPI lets its audio run, because that audio's length could not be read (fal-price.ts
// Priced.estimated: its quote's words start "estimated:"), is charged that hold, its estimate, which the run's cap counts.
// A cost fal states lowers it, $0 included, and never raises it; on the model gateway, whose key's meter bills the job,
// it is the charge the gateway states, else a known $0. A job whose audio was read at the same length is held at the
// same figure and booked at it, as before. Both the fal MCP meter (falMeter)
// and the built-in fal tool (falJob: the gateway, with or without its cost header, and fal's own queue) book it so.
// get_pricing and the gateway are fakes; no live fal call.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bookedIn } from "../dist/paid-calls.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { FAL_BILLABLE_UNITS_HEADER, FAL_COST_HEADER, FAL_COUNT_LIMIT_HEADER, FAL_PRICING, FAL_PRICING_PATH, FAL_QUEUE_DIRECT, falJob, submittedUnpriced } from "../dist/fal-gateway.js";

const { falMeter } = await import("../dist/fal-price.js");
const H3 = "minimax/h3-max/lip-sync/image-to-video";
const APP = "minimax/h3-max";
const VOICE = "https://v3b.fal.media/files/b/x/voice.wav";
/** An mp4 on fal's media: its only length is its header's, which is never trusted, so it is unread. */
const MP4 = "https://v3b.fal.media/files/b/x/voice.mp4";
const IMAGE = "https://v3b.fal.media/files/b/x/face.png";
const REQ = "6d1e2f3a-4b5c-4d6e-8f7a-9b0c1d2e3f4a";
// $0.16 a second at 1080P × 901 s × 1.2 past 15 s: a 900 s audio read, or one unread held at its longest (900 s).
const HOLD = 172.992;
const signal = new AbortController().signal;
const text = (body) => ({ structuredContent: body, content: [{ type: "text", text: JSON.stringify(body) }] });
const NO_RULES = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "is not read in this test" }), worstFor: async () => ({ why: "is not read in this test" }) };

/** A PCM WAV of `seconds` of silence, 4 kHz mono 8-bit. */
function silentWav(seconds) {
  const samples = Math.round(seconds * 4000);
  const b = Buffer.alloc(44 + samples, 128);
  b.write("RIFF", 0, "latin1");
  b.writeUInt32LE(36 + samples, 4);
  b.write("WAVEfmt ", 8, "latin1");
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(4000, 24);
  b.writeUInt32LE(4000, 28);
  b.writeUInt16LE(1, 32);
  b.writeUInt16LE(8, 34);
  b.write("data", 36, "latin1");
  b.writeUInt32LE(samples, 40);
  return new Uint8Array(b);
}
const WAV = silentWav(900);
const MP4_BYTES = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]);
const media = async (url) => {
  if (url === VOICE) return WAV;
  if (url === MP4) return MP4_BYTES;
  throw new Error("no such file");
};
const near = (actual, expected, what) => (expected === null ? assert.equal(actual, null, what) : assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`));
const as$ = (usd) => (usd === null ? "unknown" : `$${usd}`);
const JOBS = [
  // [what, audio, booked when nothing says what it cost, on the gateway with no cost header (the key's meter bills it)]
  ["read at 900 s", VOICE, HOLD, HOLD],
  ["unread, held at its longest (900 s)", MP4, HOLD, 0],
];

// ---- The fal MCP meter.

const ask = async (tool, args) => {
  assert.equal(tool, "get_pricing");
  return text({ prices: [{ endpoint_id: args.endpoint_id, unit: "seconds", unit_price: 0.05, currency: "USD" }] });
};
const quoteOf = (tool, audio) => falMeter({ media, lengths: NO_RULES }).quote(tool, { endpoint_id: H3, input: { image_url: IMAGE, audio_url: audio, resolution: "1080P" } }, ask, signal);
const entry = (body) => ({ request_id: REQ, ...body });

for (const [what, audio, booked] of JOBS) {
  const estimated = audio === MP4;
  test(`fal MCP, an audio ${what}: held at $${HOLD} on the cap either way, and booked at ${as$(booked)} wherever nothing says what it cost`, async () => {
    const quote = await quoteOf("run_model", audio);
    near(quote.holdUsd, HOLD, "the cap's hold is the same either way");
    assert.equal(quote.unpriceable, undefined);
    assert.equal(quote.estimates, undefined, "not a settings estimate: worstJob's path is not this one");
    assert.equal(quote.estimatedLengths, estimated ? 1 : undefined);
    near(quote.chargeOf(text(entry({ status: "completed", result: { video: { url: "https://v3b.fal.media/files/b/x/out.mp4" } } }))), booked, "completed, no cost stated");
    near(quote.chargeOf(undefined), booked, "its reply lost after the call left");
    near(quote.chargeOf(text(entry({ status: "failed", error: { type: "internal_error" } }))), booked, "failed, not on its input");
    near(quote.chargeOf(text(entry({ status: "failed", rejection: "content_policy" }))), booked, "refused on fal's content policy");
    assert.equal(quote.chargeOf(text(entry({ status: "failed", error: { type: "validation_error" } }))), 0, "its input refused: nothing, either way");
    assert.equal(quote.chargeOf(text(entry({ status: "completed", submission_replayed: true }))), 0, "a replay: nothing, either way");
    // A cost fal states wins, either way (a token-billed usage cost here), $0 too.
    near(quote.chargeOf(text(entry({ status: "completed", result: { usage: { cost: 1.25 } } }))), 1.25, "fal's own cost");
    near(quote.chargeOf(text(entry({ status: "completed", result: { usage: { cost: 0 } } }))), 0, "fal's own $0");
    if (estimated) near(quote.chargeOf(text(entry({ status: "completed", result: { usage: { cost: HOLD + 1 } } }))), HOLD, "a cost above its estimate: never raised past it");
  });

  test(`fal MCP submit_job, an audio ${what}: an open job is booked at ${as$(booked)} when its claim lets the run go, and at ${as$(booked)} when it ends with no cost stated`, async () => {
    const quote = await quoteOf("submit_job", audio);
    const [open] = quote.openOf(text({ status: "submitted", request_id: REQ }));
    assert.equal(open.requestId, REQ);
    near(open.atHoldUsd, booked, "booked at this if no answer ends it");
    near(open.chargeOf(entry({ status: "completed", result: {} })), booked, "ended with no cost stated");
    near(open.chargeOf(entry({ status: "completed", result: { usage: { cost: 2.5 } } })), 2.5, "a cost fal states wins");
  });
}

// ---- The built-in fal tool.

let bases = 0;
const baseOf = () => `https://gw-estimated-${(bases += 1)}.example`;
const json = (body, status = 200, headers = {}) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
function fake(routes) {
  const calls = [];
  const fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push(`${init.method ?? "GET"} ${url}`);
    const answer = routes[`${init.method ?? "GET"} ${url}`];
    return answer ? answer() : new Response(JSON.stringify({ detail: "no such route" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  return { calls, fetch };
}
const priced = () => json({ prices: [{ endpoint_id: H3, unit_price: 0.05, unit: "seconds", currency: "USD" }], has_more: false });
/** The gateway's routes for one job of H3 that completes, its submit answered with `headers`. */
const onGateway = (base, headers = {}) => ({
  [`GET ${base}${FAL_PRICING_PATH}?endpoint_id=${encodeURIComponent(H3)}`]: priced(),
  [`POST ${base}/fal-submit/${H3}`]: json({ request_id: REQ }, 200, headers),
  [`GET ${base}/fal-requests/${APP}/requests/${REQ}/status`]: json({ status: "COMPLETED" }),
  [`GET ${base}/fal-requests/${APP}/requests/${REQ}`]: json({ seed: 7 }),
});
const onDirect = () => ({
  [`GET ${FAL_PRICING}?endpoint_id=${encodeURIComponent(H3)}`]: priced(),
  [`POST ${FAL_QUEUE_DIRECT}/${H3}`]: json({ request_id: REQ }),
  [`GET ${FAL_QUEUE_DIRECT}/${APP}/requests/${REQ}/status`]: json({ status: "COMPLETED" }),
  [`GET ${FAL_QUEUE_DIRECT}/${APP}/requests/${REQ}`]: json({ seed: 7 }),
});
/** The audio's bytes through the public guard the tool reads media with. */
const guard = {
  lookup: async () => ["93.184.216.34"],
  fetchImpl: async (url) => {
    const bytes = url.href === VOICE ? WAV : url.href === MP4 ? MP4_BYTES : undefined;
    return bytes ? new Response(bytes, { status: 200, headers: { "content-type": url.href === VOICE ? "audio/wav" : "video/mp4" } }) : new Response("Not here.", { status: 404 });
  },
};
function ledger() {
  const admits = [];
  const settles = [];
  return { admits, settles, paid: { admit: async (request) => (admits.push(request), {}), settle: async (_id, usd) => void settles.push(usd) } };
}
function falTool(book, audio, deps) {
  const all = { key: () => "sk-run-key-estimated", wait: async () => {}, work: localWorkspace(mkdtempSync(join(tmpdir(), "fal-estimated-"))), models: [H3], lengths: NO_RULES, guard, ...deps };
  return bookedIn({ call: "call-1", paid: book.paid }, () => falJob({ model: H3, input: { image_url: IMAGE, audio_url: audio, resolution: "1080P" } }, all));
}

for (const [what, audio, booked, onKey] of JOBS) {
  for (const [route, headers, expected] of [
    ["the gateway, no cost header (the key's meter bills it)", {}, onKey],
    ["the gateway, a $0 cost header", { [FAL_COST_HEADER]: "0" }, 0],
    ["the gateway, a $1.50 cost header", { [FAL_COST_HEADER]: "1.5" }, 1.5],
    ["fal's own queue (direct: no charge stated)", undefined, booked],
  ]) {
    test(`built-in fal tool on ${route}, an audio ${what}: admitted at $${HOLD}, never refused, booked at ${as$(expected)}`, async () => {
      const book = ledger();
      const base = baseOf();
      const direct = headers === undefined;
      const routes = fake(direct ? onDirect() : onGateway(base, headers));
      const answer = await falTool(book, audio, direct ? { route: "direct", base: FAL_QUEUE_DIRECT, fetch: routes.fetch } : { base, fetch: routes.fetch });
      assert.equal(answer.ok, true, JSON.stringify(answer));
      assert.equal(book.admits.length, 1);
      near(book.admits[0].holdUsd, HOLD, "the cap's hold is the same either way");
      assert.equal(book.settles.length, 1, "booked once");
      near(book.settles[0], expected, "booked");
    });
  }
}

// A gateway that charges nothing at submit and names an amount (FAL_COUNT_LIMIT_HEADER) knows the job's cost later: the
// job counts at its result's cost up to that amount, whether its price was read here or estimated. "hold" and an amount
// of 0 leave it at $0.
const capOver = async (store) => (await runCap({ sessions: store, capUsd: () => 200, modelOf: () => undefined }).tools(await store.open(TOOL_SESSION)));
const limited = (said) => ({ [FAL_COST_HEADER]: "0", [FAL_COUNT_LIMIT_HEADER]: said });
for (const [what, audio] of JOBS) {
  for (const [said, cost, counted] of [["1.5", 12, 1.5], ["1.5", 0.4, 0.4], ["190", 180, 180], ["1.5", undefined, 1.5], ["0.000000", 12, 0], ["hold", 12, 0]]) {
    test(`the gateway charges $0 and says ${said}, an audio ${what}: a result that costs ${as$(cost ?? null)} counts at ${as$(counted)}`, async () => {
      const store = memorySessionStore();
      const paid = await capOver(store);
      const base = baseOf();
      const answers = onGateway(base, limited(said));
      const result = `GET ${base}/fal-requests/${APP}/requests/${REQ}`;
      answers[result] = json({ detail: "upstream down" }, 500);
      const routes = fake(answers);
      await falTool({ paid }, audio, { base, fetch: routes.fetch });
      near(paid.spentUsd(), Number(said) > 0 ? HOLD : 0, "until its result is read");
      answers[result] = json(cost === undefined ? { seed: 7 } : { usage: { cost } });
      const next = await capOver(store);
      const deps = { base, fetch: routes.fetch, key: () => "sk-run-key-estimated", wait: async () => {}, work: localWorkspace(mkdtempSync(join(tmpdir(), "fal-estimated-"))), models: [H3], lengths: NO_RULES, guard };
      for (const call of ["collect-1", "collect-2"]) await bookedIn({ call, paid: next }, () => falJob({ model: H3, request_id: REQ }, deps));
      near(next.spentUsd(), counted, "the next claim");
      near((await capOver(store)).spentUsd(), counted, "a third one");
    });
  }
}

for (const [what, audio] of JOBS) {
  for (const [cost, counted] of [[12, 1.5], [undefined, 1.5]]) {
    test(`a durable media step the gateway says 1.5 for, an audio ${what}: a result that costs ${as$(cost ?? null)} counts at ${as$(counted)}`, async () => {
      const store = memorySessionStore();
      const step = "a".repeat(64);
      const base = baseOf();
      const answers = onGateway(base, limited("1.5"));
      answers[`POST ${base}/fal-submit/${H3}?media_step=${step}`] = answers[`POST ${base}/fal-submit/${H3}`];
      answers[`GET ${base}/fal-requests/${APP}/requests/${REQ}`] = json(cost === undefined ? { seed: 7 } : { usage: { cost } });
      const routes = fake(answers);
      const paid = await capOver(store);
      const sent = await falTool({ paid }, audio, { base, fetch: routes.fetch, submitOnly: { step } });
      assert.equal(sent.usd, null, JSON.stringify(sent));
      assert.equal(submittedUnpriced(sent), true, "its receipt may book a result that states no cost");
      near(paid.spentUsd(), HOLD, "until its result is read");
      const next = await capOver(store);
      await bookedIn({ call: "media", paid: next }, () => falJob({ model: H3, request_id: REQ }, { base, fetch: routes.fetch, key: () => "sk-run-key-estimated", wait: async () => {}, work: localWorkspace(mkdtempSync(join(tmpdir(), "fal-estimated-"))), models: [H3], lengths: NO_RULES, guard, receiptStep: step, receiptUnpriced: true }));
      near(next.spentUsd(), counted, "the claim that collects it");
    });
  }
}

// The result states fal's billed units and no cost: priced at the endpoint's rate where its units are verified, else the
// job counts at the amount, never at the estimate it was held at.
for (const [what, verified, units, counted] of [["verified, under the amount", [H3], 10, 0.5], ["verified, over it", [H3], 900, 1.5], ["with no rate", [], 10, 1.5], ["with no rate, a fraction", [], 0.034, 1.5], ["that can't be read", [], "+3", 1.5]]) {
  test(`the gateway charges $0 and says 1.5, an audio unread, ${units} billed units ${what}: counts at ${as$(counted)}`, async () => {
    const store = memorySessionStore();
    const base = baseOf();
    const answers = onGateway(base, limited("1.5"));
    answers[`GET ${base}/fal-requests/${APP}/requests/${REQ}`] = json({ seed: 7 }, 200, { [FAL_BILLABLE_UNITS_HEADER]: String(units) });
    const routes = fake(answers);
    await falTool({ paid: await capOver(store) }, MP4, { base, fetch: routes.fetch, verifiedUnits: new Set(verified) });
    near((await capOver(store)).spentUsd(), counted, "the next claim");
  });
}

/** A submit's answer whose head arrived and whose body was cut. */
const cutBody = (headers) => () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"requ')), pull: (c) => c.error(new Error("socket closed")) }), { status: 200, headers });
for (const [what, audio] of JOBS) {
  for (const [how, answered] of [["cut", cutBody], ["without a request id", (headers) => json({ ok: true }, 200, headers)], ["lost behind the gateway", (headers) => json({ error: { type: "fal_answer_lost" } }, 202, headers)]]) {
    test(`a submit's answer ${how}, an audio ${what}: no result can be read, so it counts at the amount the gateway says`, async () => {
      for (const [said, counted] of [["1.5", 1.5], ["0.000000", 0], ["hold", 0]]) {
        const store = memorySessionStore();
        const paid = await capOver(store);
        const base = baseOf();
        const routes = fake({ ...onGateway(base), [`POST ${base}/fal-submit/${H3}`]: answered(limited(said)) });
        const answer = await falTool({ paid }, audio, { base, fetch: routes.fetch });
        assert.equal(answer.ok, false);
        if (how !== "without a request id") assert.match(answer.error, counted > 0 ? /\$1\.50?\b/ : /\$0/, said);
        near(paid.spentUsd(), counted, said);
        near((await capOver(store)).spentUsd(), counted, `${said}, the next claim`);
        assert.equal(routes.calls.filter((call) => call.startsWith("POST")).length, 1, "sent once");
      }
    });
  }
}
