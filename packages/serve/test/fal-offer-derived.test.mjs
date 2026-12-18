import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// On a server's own fal key, the listing (GET /settings/fal/models) offers a video model that no hand rule prices when
// fal's OpenAPI gives it a length rule (fal-length-rule.ts): a job of it is priced at the duration it names. The listing
// never reads the OpenAPI of every model it shows: a reading kept from before (an hour) is used as it is, and at most
// FAL_OFFER_LOOKUPS models a listing are read anew; a model whose reading is not known yet is left out, and a later
// listing reads it. The documents are fal's own, read 2026-12-08 and trimmed (fixtures/fal-openapi.json).
const DOCS = JSON.parse(readFileSync(new URL("./fixtures/fal-openapi.json", import.meta.url), "utf8"));
const { falModelOptions, forgetFalCatalog, offerOf, FAL_OFFER_LOOKUPS } = await import("../dist/fal-catalog.js");
const { falLengthRules } = await import("../dist/fal-length-rule.js");

const FLASH = "kling/v4/flash/text-to-video";
const V4 = "kling/v4/text-to-video";
const NO_DURATION = "fal-ai/ltx-2.3-22b/image-to-video";
const KEY = { FAL_KEY: "fal-server-key-1" };
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const entry = (endpoint_id, category) => ({ endpoint_id, metadata: { display_name: `${endpoint_id} name`, category, kind: "inference" } });
/** fal's catalog, faked: one page of `entries`, answered to every read. */
const catalog = (entries) => async () => json({ models: entries, has_more: false });
/** Length rules over the recorded documents, keeping each endpoint read; one with none recorded fails as fal's 404. */
const recorded = (docs = DOCS) => {
  const reads = [];
  const rules = falLengthRules({
    read: async (endpoint) => {
      reads.push(endpoint);
      if (!Object.hasOwn(docs, endpoint)) throw new Error("fal's OpenAPI answered 404");
      return structuredClone(docs[endpoint]);
    },
  });
  return { reads, rules };
};
const ids = (answer) => answer.models.map((model) => `${model.id}:${model.priced_by}`);

test("offerOf lists a video model with no hand rule only with a length rule from fal's OpenAPI, priced by length", () => {
  const model = { id: FLASH, name: FLASH, category: "text-to-video" };
  assert.deepEqual(offerOf(model, { rule: { field: "duration", type: "integer" } }), { ...model, priced_by: "length" });
  assert.equal(offerOf(model, { why: "gives its input multi_prompt" }), undefined);
  assert.equal(offerOf(model), undefined, "no reading known: left out");
  // A hand rule and a counted model are as before, whatever is passed.
  assert.equal(offerOf({ id: "fal-ai/kling-video/v3/pro/text-to-video", name: "k", category: "text-to-video" }).priced_by, "length");
  assert.equal(offerOf({ id: "fal-ai/flux/schnell", name: "f", category: "text-to-image" }).priced_by, "count");
});

test("the listing offers a per-second video model whose OpenAPI gives a length rule, leaves out one that gives none", async () => {
  forgetFalCatalog();
  const { reads, rules } = recorded();
  const page = catalog([entry(FLASH, "text-to-video"), entry(V4, "text-to-video"), entry(NO_DURATION, "image-to-video"), entry("fal-ai/new-image", "text-to-image")]);
  const answer = await falModelOptions(new URLSearchParams("q=video"), KEY, { fetch: page, lengths: rules });
  assert.deepEqual(ids(answer), [`${FLASH}:length`, `${V4}:length`, "fal-ai/new-image:count"]);
  assert.equal(answer.note, undefined, "a known refusal needs no retry");
  assert.deepEqual(reads.sort(), [NO_DURATION, FLASH].sort(), "Kling v4 already has a rate table");
});

test("the gateway listing keeps its own choices even when a direct listing cached a rule", async () => {
  forgetFalCatalog();
  const { reads, rules } = recorded();
  const page = catalog([entry(FLASH, "text-to-video"), entry(NO_DURATION, "image-to-video"), entry(V4, "text-to-video")]);
  await rules.ruleFor(FLASH, new AbortController().signal);
  const answer = await falModelOptions(new URLSearchParams("q=video"), { AGENT_MODEL_BASE_URL: "https://gw.example" }, { fetch: page, lengths: rules });
  assert.equal(answer.route, "gateway");
  assert.deepEqual(ids(answer), [`${V4}:length`]);
  assert.deepEqual(reads, [FLASH]);
});

test("a reading kept from before is used without a read; a model with a hand rule or a family's undecided rate is never read", async () => {
  forgetFalCatalog();
  const { reads, rules } = recorded();
  const page = catalog([entry(FLASH, "text-to-video"), entry("fal-ai/kling-video/v3/pro/text-to-video", "text-to-video"), entry("fal-ai/veo3.1/new-ultra", "text-to-video")]);
  const first = await falModelOptions(new URLSearchParams("q=a"), KEY, { fetch: page, lengths: rules });
  const again = await falModelOptions(new URLSearchParams("q=b"), KEY, { fetch: page, lengths: rules });
  for (const answer of [first, again]) assert.deepEqual(ids(answer), [`${FLASH}:length`, "fal-ai/kling-video/v3/pro/text-to-video:length"]);
  assert.deepEqual(reads, [FLASH], "read once, and only the model with no hand rule");
});

test("at most FAL_OFFER_LOOKUPS models are read a listing; the rest are left out until a later listing reads them", async () => {
  forgetFalCatalog();
  const extra = Array.from({ length: FAL_OFFER_LOOKUPS + 3 }, (_, at) => `acme/video-${at}/text-to-video`);
  const docs = Object.fromEntries(extra.map((id) => [id, { ...DOCS[FLASH], info: { "x-fal-metadata": { endpointId: id, category: "text-to-video" } }, paths: { [`/${id}`]: DOCS[FLASH].paths[`/${FLASH}`] } }]));
  const { reads, rules } = recorded(docs);
  const page = catalog(extra.map((id) => entry(id, "text-to-video")));
  const first = await falModelOptions(new URLSearchParams("q=a"), KEY, { fetch: page, lengths: rules });
  assert.equal(reads.length, FAL_OFFER_LOOKUPS);
  assert.equal(first.models.length, FAL_OFFER_LOOKUPS, "only the models read are offered");
  assert.match(first.note, /check this page again/i);
  const second = await falModelOptions(new URLSearchParams("q=a"), KEY, { fetch: page, lengths: rules });
  assert.equal(reads.length, extra.length, "the next listing reads the rest");
  assert.equal(second.models.length, extra.length);
  assert.equal(second.note, undefined);
});

test("an incomplete middle page keeps fal's next cursor and can be retried at its own cursor", async () => {
  forgetFalCatalog();
  const docs = {};
  const { reads, rules } = recorded(docs);
  const fetch = async () => json({ models: [entry(FLASH, "text-to-video")], has_more: true, next_cursor: "Mw" });
  const list = () => falModelOptions(new URLSearchParams("q=flash&cursor=Mg"), KEY, { fetch, lengths: rules });
  const first = await list();
  assert.deepEqual(first.models, []);
  assert.match(first.note, /check this page again/i);
  assert.equal(first.next_cursor, "Mw");
  docs[FLASH] = DOCS[FLASH];
  const retry = await list();
  assert.deepEqual(ids(retry), [`${FLASH}:length`]);
  assert.equal(retry.note, undefined);
  assert.equal(retry.next_cursor, "Mw");
  assert.deepEqual(reads, [FLASH, FLASH]);
});

test("a failed read leaves the model out and the listing answers; the next listing reads it again", async () => {
  forgetFalCatalog();
  const { reads, rules } = recorded({});
  const page = catalog([entry(FLASH, "text-to-video"), entry("fal-ai/new-image", "text-to-image")]);
  for (const q of ["q=a", "q=b"]) {
    const answer = await falModelOptions(new URLSearchParams(q), KEY, { fetch: page, lengths: rules });
    assert.deepEqual(ids(answer), ["fal-ai/new-image:count"]);
    assert.match(answer.note, /check this page again/i);
  }
  assert.deepEqual(reads, [FLASH, FLASH]);
});

test("models whose reads keep failing don't take every listing's reads: a model not yet tried goes first", async () => {
  forgetFalCatalog();
  const failing = Array.from({ length: FAL_OFFER_LOOKUPS }, (_, at) => `acme/broken-${at}/text-to-video`);
  const { reads, rules } = recorded(DOCS);
  const page = catalog([...failing, FLASH].map((id) => entry(id, "text-to-video")));
  const first = await falModelOptions(new URLSearchParams("q=a"), KEY, { fetch: page, lengths: rules });
  assert.deepEqual(first.models, [], "the first listing reads the six that fail");
  assert.match(first.note, /check this page again/i, "an empty partial page is not a completed search");
  const second = await falModelOptions(new URLSearchParams("q=b"), KEY, { fetch: page, lengths: rules });
  assert.deepEqual(ids(second), [`${FLASH}:length`], "the next listing reads the model not tried before");
  assert.equal(reads.slice(FAL_OFFER_LOOKUPS).includes(FLASH), true);
  // The failed ones stay eligible: each is read again in a later listing.
  assert.ok(reads.slice(FAL_OFFER_LOOKUPS).some((id) => failing.includes(id)), "failed reads are retried");
});
