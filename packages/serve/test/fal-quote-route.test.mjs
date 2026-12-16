// POST /v2/fal/quote: the price of one fal job at a fal unit price its caller read, by serve's one pricer (fal-price.ts
// falQuote). For the operator alone: the server's own token, sent for no person and in no workspace. A backend that pays
// fal on its own key asks it for each job's charge, so that charge is the hold this server puts on the same job.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { FAL_LENGTH_RULES } from "../dist/fal-length-rule.js";
import { serve } from "./support.mjs";

const { falQuote } = await import("../dist/fal-price.js");

const OPERATOR = randomBytes(24).toString("hex");
const SCOPED = randomBytes(24).toString("hex");
const FLUX = { endpoint: "fal-ai/flux/schnell", input: { prompt: "a zebra", image_size: "square_hd", num_images: 2 }, price: { unit: "megapixels", unit_price: 0.003 } };
const KLING = { endpoint: "fal-ai/kling-video/v3/pro/text-to-video", input: { prompt: "a fox", duration: "10" }, price: { unit: "seconds", unit_price: 0.14 } };

/** One request to `server`: status and parsed body. `token` the bearer (none when null), `headers` beside it. */
async function quote(server, body, { token = OPERATOR, headers = {} } = {}) {
  const res = await fetch(`${server.url}/v2/fal/quote`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, body: json ?? text, text };
}

/** An API-only server, as a hosted deployment runs one: the operator's token (`ops`) and a workspace's (`v2`). */
const hosted = (t) => serve(t, { runner: false, apiOnly: true, tokens: [{ id: "ops", token: OPERATOR }, { id: "v2", token: SCOPED }], workspaceTokens: ["v2"] });

test("the operator's token is answered the job's price by serve's pricer: the count, units and words, nothing stored", { timeout: 120_000 }, async (t) => {
  const server = await hosted(t);
  for (const job of [FLUX, KLING]) {
    const answer = await quote(server, job);
    assert.equal(answer.status, 200, answer.text);
    const expected = await falQuote(job.endpoint, job.input, { unit: job.price.unit, unitPrice: job.price.unit_price });
    assert.deepEqual(answer.body, expected);
    assert.deepEqual(Object.keys(answer.body).sort(), ["unit", "units", "usd", "words"]);
  }
  assert.equal((await quote(server, FLUX)).body.usd, 0.006, "two square_hd images: 1024x1024 is fal's megapixel, 2 at $0.003");
  assert.equal((await quote(server, KLING)).body.usd, 1.68);
});

test("the operator quotes an omitted image size at the endpoint's stated default", async (t) => {
  const server = await hosted(t);
  const asked = [];
  t.mock.method(FAL_LENGTH_RULES, "worstFor", async () => ({ why: "no bound in this fixture" }));
  t.mock.method(FAL_LENGTH_RULES, "sizeFor", async (id) => {
    asked.push(id);
    return { size: "landscape_4_3" };
  });
  const implicit = await quote(server, { ...FLUX, input: { prompt: "a zebra" } });
  const explicit = await quote(server, { ...FLUX, input: { prompt: "a zebra", image_size: "landscape_4_3" } });
  assert.equal(implicit.status, 200);
  assert.equal(implicit.body.usd, 0.003);
  assert.equal(implicit.body.units, 1);
  assert.equal(implicit.body.usd, explicit.body.usd);
  assert.match(implicit.body.words, /default/);
  assert.deepEqual(asked, [FLUX.endpoint]);
});

test("a job serve can't price is answered 200 with its worst case, or with why where the operator turned estimates off", { timeout: 120_000 }, async (t) => {
  const was = process.env.AGENT_FAL_ESTIMATE;
  t.after(() => (was === undefined ? delete process.env.AGENT_FAL_ESTIMATE : (process.env.AGENT_FAL_ESTIMATE = was)));
  // fal's OpenAPI for Kling v3 (read 2026-12-10, fixtures/fal-openapi-worst.json), served to the server's own reader in
  // place of fal's host: its duration takes up to "15".
  const docs = JSON.parse(readFileSync(new URL("./fixtures/fal-openapi-worst.json", import.meta.url), "utf8"));
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const asked = new URL(String(url));
    if (asked.hostname !== "fal.ai" || asked.pathname !== "/api/openapi/queue/openapi.json") return real(url, init);
    const doc = docs[asked.searchParams.get("endpoint_id")];
    return doc ? new Response(JSON.stringify(doc), { status: 200, headers: { "content-type": "application/json" } }) : new Response("{}", { status: 404 });
  };
  t.after(() => (globalThis.fetch = real));
  const server = await hosted(t);
  const shots = { ...KLING, input: { ...KLING.input, multi_prompt: [{ prompt: "a", duration: "5" }] } };
  delete process.env.AGENT_FAL_ESTIMATE;
  const estimated = await quote(server, shots);
  assert.equal(estimated.status, 200, estimated.text);
  assert.equal(estimated.body.units, 15, `its duration's most, never ten seconds: ${estimated.text}`);
  assert.equal(estimated.body.usd, 2.52, "15 s at $0.168, Kling v3 pro's rate with audio, its default");
  assert.match(estimated.body.words, /^estimated: .*multi_prompt/);
  process.env.AGENT_FAL_ESTIMATE = "off";
  const refused = await quote(server, shots);
  assert.equal(refused.status, 200, refused.text);
  assert.deepEqual(Object.keys(refused.body), ["unpriceable"]);
  assert.match(refused.body.unpriceable, /multi_prompt/);
});

test("a workspace's request is refused (403 not_scoped), and so is the operator's token sent for a person", { timeout: 120_000 }, async (t) => {
  const server = await hosted(t);
  const scoped = await quote(server, FLUX, { token: SCOPED, headers: { "AgentRun-Workspace": "org:acme" } });
  assert.deepEqual([scoped.status, scoped.body.error?.details?.reason], [403, "not_scoped"], scoped.text);
  const scopedByOps = await quote(server, FLUX, { headers: { "AgentRun-Workspace": "org:acme" } });
  assert.deepEqual([scopedByOps.status, scopedByOps.body.error?.details?.reason], [403, "not_scoped"], scopedByOps.text);
  const bare = await quote(server, FLUX, { token: SCOPED });
  assert.equal(bare.status, 403, "a workspace's token with no workspace is refused before any route");
  const person = await quote(server, FLUX, { headers: { "AgentRun-Caller": "user:1" } });
  assert.equal(person.status, 403, person.text);
  assert.match(person.body.error.message, /operator/);
  assert.equal((await quote(server, FLUX, { token: null })).status, 401);
});

test("a malformed body is 400, naming the field", { timeout: 120_000 }, async (t) => {
  const server = await hosted(t);
  const bad = [
    [{ ...FLUX, endpoint: "fal-ai" }, "endpoint"],
    [{ ...FLUX, endpoint: "fal-ai/../x" }, "endpoint"],
    [{ ...FLUX, endpoint: "fal-ai/flux/requests/x" }, "endpoint"],
    [{ ...FLUX, endpoint: 7 }, "endpoint"],
    [{ ...FLUX, input: [1] }, "input"],
    [{ ...FLUX, input: "a zebra" }, "input"],
    [{ endpoint: FLUX.endpoint, price: FLUX.price }, "input"],
    [{ ...FLUX, price: { unit: "megapixels", unit_price: -1 } }, "price.unit_price"],
    [{ ...FLUX, price: { unit: "megapixels", unit_price: "0.003" } }, "price.unit_price"],
    [{ ...FLUX, price: { unit: "megapixels" } }, "price.unit_price"],
    [{ ...FLUX, price: { unit: "", unit_price: 0.003 } }, "price.unit"],
    [{ ...FLUX, price: { unit: "x".repeat(65), unit_price: 0.003 } }, "price.unit"],
    [{ ...FLUX, price: 0.003 }, "price"],
    [{ ...FLUX, extra: true }, "extra"],
  ];
  for (const [body, field] of bad) {
    const answer = await quote(server, body);
    assert.equal(answer.status, 400, `${JSON.stringify(body)}: ${answer.text}`);
    assert.ok((answer.body.error.fields ?? []).some((one) => one.field === field), `${field}: ${answer.text}`);
  }
  // A unit_price JSON can't hold (1e999 reads as Infinity) is not finite.
  const infinite = await quote(server, `{"endpoint":"fal-ai/flux/schnell","input":{},"price":{"unit":"megapixels","unit_price":1e999}}`);
  assert.equal(infinite.status, 400, infinite.text);
  assert.equal((await quote(server, "not json")).status, 400);
});

test("on a full server, the server's own token reaches it", { timeout: 120_000 }, async (t) => {
  const server = await serve(t, { runner: false });
  const answer = await quote(server, FLUX, { token: server.token });
  assert.equal(answer.status, 200, answer.text);
  assert.equal(answer.body.usd, 0.006);
});
