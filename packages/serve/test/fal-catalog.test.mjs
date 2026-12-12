import assert from "node:assert/strict";
import { test } from "node:test";
import { CACHE_MS, DIRECT_PRICING, offerOf, FAL_CATALOG, FAL_FEATURED, FAL_MEDIA_CATEGORIES, falCatalogModels, falModelOptions, forgetFalCatalog, GATEWAY_PRICING, NO_ROUTE, offeredOf, PAGE } from "../dist/fal-catalog.js";
import { falStartWords } from "../dist/fal-gateway.js";
import { falMeter, falPricedBy, falRateDecided, falTable } from "../dist/fal-price.js";
import { falModelIdIssue } from "../dist/fal-gateway-models.js";

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const entry = (endpoint_id, category, extra = {}) => ({ endpoint_id, metadata: { display_name: `${endpoint_id} name`, category, kind: "inference", description: "<b>x</b>", thumbnail_url: "https://x" }, retires_at: null, replacement: null, ...extra });
/** A fetch that answers `answers` in turn and records each request. */
const faked = (...answers) => {
  const asked = [];
  return { asked, fetch: async (url, init) => { asked.push({ url, init }); return answers.shift(); } };
};
const query = (text = "") => new URLSearchParams(text);

test("an entry is offered as its id, name, category, retirement and replacement: image, video and audio models alone, never a trainer", () => {
  assert.deepEqual(offeredOf(entry("fal-ai/flux/schnell", "text-to-image", { retires_at: "2026-12-31T08:00:00.000Z", replacement: "fal-ai/flux-2/schnell" })), {
    id: "fal-ai/flux/schnell", name: "fal-ai/flux/schnell name", category: "text-to-image", retires_at: "2026-12-31T08:00:00.000Z", replacement: "fal-ai/flux-2/schnell",
  });
  assert.equal(offeredOf(entry("meshy/v7/text-to-3d", "text-to-3d")), undefined, "3D");
  assert.equal(offeredOf(entry("fal-ai/any-llm", "llm")), undefined, "an LLM");
  assert.equal(offeredOf({ ...entry("fal-ai/lora", "text-to-image"), metadata: { category: "text-to-image", kind: "training" } }), undefined, "a trainer");
  for (const id of ["flux", "fal-ai/../x", "fal-ai/x/requests/1", "fal-ai/x?y"]) assert.equal(offeredOf(entry(id, "text-to-image")), undefined, id);
  assert.deepEqual(offeredOf({ endpoint_id: "fal-ai/x", metadata: { category: "text-to-video" }, retires_at: "soon", replacement: "../y" }), { id: "fal-ai/x", name: "fal-ai/x", category: "text-to-video" });
});

test("the featured order: fal model ids the tool takes, each an image, video or audio model whose rate is decided, each once", () => {
  assert.ok(FAL_FEATURED.length >= 5 && FAL_FEATURED.length <= 12);
  assert.equal(new Set(FAL_FEATURED.map((model) => model.id)).size, FAL_FEATURED.length);
  for (const model of FAL_FEATURED) {
    assert.equal(falModelIdIssue(model.id), undefined, model.id);
    assert.ok(FAL_MEDIA_CATEGORIES.includes(model.category), model.id);
    assert.ok(model.name, model.id);
    assert.ok(falRateDecided(model.id), `${model.id}: a featured model is one whose every job serve can price`);
  }
  for (const kind of ["image", "video", "audio"]) assert.ok(FAL_FEATURED.some((model) => model.category.endsWith(`-to-${kind}`)), kind);
});

test("the first page leads with the featured order, fal's entry for each where it lists one, and leaves them out after", async () => {
  forgetFalCatalog();
  const [first] = FAL_FEATURED;
  const fal = faked(json({ models: [entry(first.id, first.category, { retires_at: "2027-01-04T08:00:00.000Z" }), entry("fal-ai/new-thing", "text-to-video"), entry("meshy/v7/text-to-3d", "text-to-3d")], has_more: true, next_cursor: "Mg" }));
  const page = await falCatalogModels(query(), { fetch: fal.fetch });
  assert.equal(fal.asked.length, 1);
  assert.equal(fal.asked[0].url, `${FAL_CATALOG}?limit=${PAGE}`);
  assert.equal(fal.asked[0].init.headers.authorization, undefined, "no key is sent");
  assert.equal(fal.asked[0].init.redirect, "error");
  assert.deepEqual(page.models.slice(0, FAL_FEATURED.length).map((model) => model.id), FAL_FEATURED.map((model) => model.id));
  assert.ok(page.models.slice(0, FAL_FEATURED.length).every((model) => model.featured === true));
  assert.deepEqual(page.models[0], { id: first.id, name: `${first.id} name`, category: first.category, retires_at: "2027-01-04T08:00:00.000Z", featured: true });
  assert.deepEqual(page.models.slice(FAL_FEATURED.length), [{ id: "fal-ai/new-thing", name: "fal-ai/new-thing name", category: "text-to-video" }]);
  assert.equal(page.next_cursor, "Mg");
});

test("a category narrows the featured order and fal's page; a search or a later page is fal's alone", async () => {
  forgetFalCatalog();
  const fal = faked(json({ models: [entry("fal-ai/a", "text-to-audio")], has_more: false }), json({ models: [entry("fal-ai/flux/dev", "text-to-image")], has_more: true, next_cursor: "Mw" }), json({ models: [entry(FAL_FEATURED[0].id, FAL_FEATURED[0].category)], has_more: false }));
  const audio = await falCatalogModels(query("category=text-to-audio"), { fetch: fal.fetch });
  assert.deepEqual(audio.models.filter((model) => model.featured).map((model) => model.id), FAL_FEATURED.filter((model) => model.category === "text-to-audio").map((model) => model.id));
  assert.equal(audio.next_cursor, undefined);
  const searched = await falCatalogModels(query("q=flux&category=text-to-image"), { fetch: fal.fetch });
  assert.deepEqual(searched, { models: [{ id: "fal-ai/flux/dev", name: "fal-ai/flux/dev name", category: "text-to-image" }], next_cursor: "Mw" });
  const later = await falCatalogModels(query("cursor=Mw"), { fetch: fal.fetch });
  assert.deepEqual(later.models, [], "a featured model on a later page is not listed again");
  assert.deepEqual(fal.asked.map(({ url }) => new URL(url).search), [`?limit=${PAGE}&category=text-to-audio`, `?limit=${PAGE}&q=flux&category=text-to-image`, `?limit=${PAGE}&cursor=Mw`]);
});

test("an answer is kept by its query for CACHE_MS", async () => {
  forgetFalCatalog();
  let at = 1_000_000;
  const fal = faked(json({ models: [entry("fal-ai/a", "text-to-image")], has_more: false }), json({ models: [entry("fal-ai/b", "text-to-image")], has_more: false }));
  const deps = { fetch: fal.fetch, now: () => at };
  const once = await falCatalogModels(query("q=a"), deps);
  at += CACHE_MS - 1;
  assert.deepEqual(await falCatalogModels(query("q=a"), deps), once);
  assert.equal(fal.asked.length, 1);
  at += 1;
  assert.equal((await falCatalogModels(query("q=a"), deps)).models[0].id, "fal-ai/b");
  assert.equal(fal.asked.length, 2);
});

test("a busy or failed catalog is 424 upstream_failed in words, with fal's wait; never an empty list", async () => {
  forgetFalCatalog();
  const refused = async (answer, words, extra = {}) => {
    await assert.rejects(falCatalogModels(query("q=z"), { fetch: async () => (typeof answer === "function" ? answer() : answer) }), (error) => {
      assert.equal(error.code, "upstream_failed");
      assert.equal(error.status, 424);
      assert.match(error.message, words);
      assert.match(error.message, /Nothing was listed\.$/);
      for (const [key, value] of Object.entries(extra)) assert.deepEqual(error.extra[key], value);
      return true;
    });
  };
  await refused(json({ error: "Too Many Requests" }, 429, { "retry-after": "55" }), /busy \(it limits listings without a key\): try again in 55 s/, { retry_after_ms: 55_000 });
  await refused(json({}, 503), /answered 503/);
  await refused(new Response("<html>", { status: 200 }), /no JSON/);
  await refused(json({ data: [] }), /no list of models/);
  await refused(() => { throw new TypeError("fetch failed"); }, /did not answer: fetch failed/);
  const broken = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"models": [')); controller.error(new Error("socket hang up")); } }), { status: 200 });
  await refused(broken, /stopped answering part way: socket hang up/);
  const huge = () => new Response(new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024).fill(32)); } }), { status: 200 });
  await refused(huge, /answered more than the 2 MiB this server reads/);
});

test("a query is q, category and cursor alone, each checked: 422 for anything else", async () => {
  forgetFalCatalog();
  const fal = faked();
  for (const [text, field] of [["q=" + "x".repeat(101), "q"], ["category=text-to-3d", "category"], ["cursor=a/b", "cursor"], ["limit=500", "limit"]]) {
    await assert.rejects(falCatalogModels(query(text), { fetch: fal.fetch }), (error) => {
      assert.equal(error.code, "input_invalid");
      assert.equal(error.extra.fields[0].field, field);
      return true;
    }, text);
  }
  assert.equal(fal.asked.length, 0, "nothing is read for a refused query");
});

const GATEWAY = { AGENT_MODEL_BASE_URL: "https://gw.example" };
const PRICES = { ...GATEWAY, AGENT_FAL_PRICES: '{"fal-ai/recraft/v3/text-to-image": 0.04, "fal-ai/flux/schnell": 0.003, "fal-ai/flux/dev": 0.025}' };

test("a rate is decided for any endpoint outside the families fal bills by their settings, and inside one only where serve prices it", () => {
  assert.equal(falRateDecided("fal-ai/flux/schnell"), true);
  assert.equal(falRateDecided("fal-ai/nano-banana-pro"), true, "priced by its settings here");
  assert.equal(falRateDecided("fal-ai/kling-video/v3/pro/motion-control"), true, "one rate");
  assert.equal(falRateDecided("fal-ai/kling-video/v3/turbo/pro/text-to-video"), true, "priced from its rate table");
  assert.equal(falRateDecided("fal-ai/nano-banana-2/new-variant"), false);
  assert.equal(falRateDecided("fal-ai/veo3.1/ultra"), false);
  assert.equal(falRateDecided("ideogram/v4/new-variant"), false, "a variant fal adds to a family");
});

test("on the gateway with no operator prices, the listing is fal's catalog as on a server's own key: featured first, priced models alone, read with no key, no price shown", async () => {
  forgetFalCatalog();
  const fal = faked(json({ models: [entry("fal-ai/flux/schnell", "text-to-image"), entry("fal-ai/new-image", "text-to-image"), entry("fal-ai/veo3.1/new-ultra", "text-to-video")], has_more: true, next_cursor: "Mg" }));
  const answer = await falModelOptions(query(), { ...GATEWAY, FAL_KEY: "fal-server-key-1" }, { fetch: fal.fetch });
  assert.equal(answer.route, "gateway");
  assert.equal(answer.pricing, GATEWAY_PRICING);
  assert.match(answer.pricing, /priced when it runs/);
  assert.equal(answer.next_cursor, "Mg");
  assert.deepEqual(answer.models.slice(0, FAL_FEATURED.length).map((model) => [model.id, model.featured]), FAL_FEATURED.map((model) => [model.id, true]), "the featured order first");
  const rest = answer.models.slice(FAL_FEATURED.length);
  assert.deepEqual(rest, [{ id: "fal-ai/new-image", name: "fal-ai/new-image name", category: "text-to-image", priced_by: "count" }], "a model serve can't price (no rate decided) is left out");
  assert.ok(answer.models.every((model) => model.priced_by === "count" || model.priced_by === "length"), "each priced by its input");
  assert.ok(answer.models.every((model) => !("price_usd" in model)), "no price is shown: each job is priced when it runs");
  assert.equal(fal.asked.length, 1);
  assert.equal(fal.asked[0].init.headers.authorization, undefined, "no key is sent to fal's catalog");
  assert.ok(!JSON.stringify(fal.asked).includes("fal-server-key-1"));
});

test("on the gateway, category and cursor go to fal's catalog as on a server's own key", async () => {
  forgetFalCatalog();
  const fal = faked(json({ models: [entry("fal-ai/kling-video/v3/pro/text-to-video", "text-to-video")], has_more: false }));
  const answer = await falModelOptions(query("category=text-to-video&cursor=Mw"), GATEWAY, { fetch: fal.fetch });
  assert.match(String(fal.asked[0].url), /category=text-to-video/);
  assert.match(String(fal.asked[0].url), /cursor=Mw/);
  assert.deepEqual(answer.models.map((model) => [model.id, model.priced_by]), [["fal-ai/kling-video/v3/pro/text-to-video", "length"]]);
  await assert.rejects(falModelOptions(query("limit=5"), GATEWAY, { fetch: faked().fetch }), (error) => error.code === "input_invalid");
});

test("on the gateway with an operator price list, its models carry its price, and those fal's page does not list follow on the first page", async () => {
  forgetFalCatalog();
  const page = () => json({ models: [entry("fal-ai/flux/schnell", "text-to-image"), entry("fal-ai/new-image", "text-to-image")], has_more: false });
  const all = await falModelOptions(query(), PRICES, { fetch: faked(page()).fetch });
  const byId = new Map(all.models.map((model) => [model.id, model]));
  assert.equal(byId.get("fal-ai/flux/schnell").price_usd, 0.003, "fal's entry, with the operator's price");
  assert.equal(byId.get("fal-ai/flux/schnell").featured, true);
  assert.equal(byId.get("fal-ai/new-image").price_usd, undefined, "a model the operator does not price is priced when it runs");
  assert.deepEqual(all.models.slice(-2), [{ id: "fal-ai/flux/dev", price_usd: 0.025 }, { id: "fal-ai/recraft/v3/text-to-image", price_usd: 0.04 }], "the operator's other models, by id");
  forgetFalCatalog();
  const searched = await falModelOptions(query("q=recraft"), PRICES, { fetch: faked(json({ models: [], has_more: false })).fetch });
  assert.deepEqual(searched.models, [{ id: "fal-ai/recraft/v3/text-to-image", price_usd: 0.04 }], "q searches the operator's ids too");
  forgetFalCatalog();
  const later = await falModelOptions(query("cursor=Mw"), PRICES, { fetch: faked(json({ models: [entry("fal-ai/new-image", "text-to-image")], has_more: false })).fetch });
  assert.deepEqual(later.models.map((model) => model.id), ["fal-ai/new-image"], "a later page lists fal's models alone");
});

test("on the gateway, a catalog fal does not answer leaves the operator's priced models, said in a note; with none, it is the catalog's error", async () => {
  forgetFalCatalog();
  const busy = () => json({ detail: "slow down" }, 429, { "retry-after": "30" });
  const answer = await falModelOptions(query(), PRICES, { fetch: faked(busy()).fetch });
  assert.deepEqual(answer.models, [{ id: "fal-ai/flux/dev", price_usd: 0.025 }, { id: "fal-ai/flux/schnell", price_usd: 0.003 }, { id: "fal-ai/recraft/v3/text-to-image", price_usd: 0.04 }]);
  assert.match(answer.note, /fal's model catalog is busy/);
  forgetFalCatalog();
  await assert.rejects(falModelOptions(query(), GATEWAY, { fetch: faked(busy()).fetch }), (error) => error.code === "upstream_failed");
});

test("on the gateway, a later page or a category fal does not answer is the catalog's error, so it can be read again", async () => {
  const busy = () => json({ detail: "slow down" }, 429, { "retry-after": "30" });
  for (const text of ["cursor=Mw", "category=text-to-image"]) {
    forgetFalCatalog();
    await assert.rejects(falModelOptions(query(text), PRICES, { fetch: faked(busy()).fetch }), (error) => error.code === "upstream_failed", text);
  }
});

test("on the gateway, an operator's model its first page listed beside fal's is not listed again on a later page", async () => {
  forgetFalCatalog();
  const first = await falModelOptions(query(), PRICES, { fetch: faked(json({ models: [entry("fal-ai/new-image", "text-to-image")], has_more: true, next_cursor: "Mw" })).fetch });
  assert.ok(first.models.some((model) => model.id === "fal-ai/flux/dev"), "listed beside fal's on the first page");
  forgetFalCatalog();
  const later = await falModelOptions(query("cursor=Mw"), PRICES, { fetch: faked(json({ models: [entry("fal-ai/flux/dev", "text-to-image"), entry("fal-ai/other", "text-to-image")], has_more: false })).fetch });
  assert.deepEqual(later.models.map((model) => model.id), ["fal-ai/other"]);
  forgetFalCatalog();
  const category = await falModelOptions(query("category=text-to-image&cursor=Mw"), PRICES, { fetch: faked(json({ models: [entry("fal-ai/flux/dev", "text-to-image")], has_more: false })).fetch });
  assert.deepEqual(category.models.map((model) => [model.id, model.price_usd]), [["fal-ai/flux/dev", 0.025]], "a category lists no operator models beside, so its pages keep them");
});

test("on the gateway with operator prices that do not read, no model and the server's start line as the note; fal is not asked", async () => {
  for (const env of [{ ...GATEWAY, AGENT_FAL_PRICES: "[]" }, { ...GATEWAY, AGENT_FAL_PRICES: '{"fal-ai/flux/schnell": 0}' }]) {
    const fal = faked();
    const answer = await falModelOptions(query(), env, { fetch: fal.fetch });
    assert.deepEqual(answer, { route: "gateway", pricing: GATEWAY_PRICING, models: [], note: falStartWords(env).line }, JSON.stringify(env));
    assert.equal(fal.asked.length, 0);
  }
});

test("on a server's own fal key, fal's catalog less every model whose rate is not decided, read with no key", async () => {
  forgetFalCatalog();
  const fal = faked(json({ models: [entry("fal-ai/new-image", "text-to-image"), entry("fal-ai/veo3.1/new-ultra", "text-to-video"), entry("ideogram/v4/new-variant", "text-to-image")], has_more: true, next_cursor: "Mg" }));
  const answer = await falModelOptions(query("q=new"), { FAL_KEY: "fal-server-key-1" }, { fetch: fal.fetch });
  assert.deepEqual(answer, { route: "direct", pricing: DIRECT_PRICING, models: [{ id: "fal-ai/new-image", name: "fal-ai/new-image name", category: "text-to-image", priced_by: "count" }], next_cursor: "Mg" });
  assert.equal(fal.asked[0].init.headers.authorization, undefined, "the server's fal key is never sent to the catalog");
  assert.ok(!JSON.stringify(fal.asked).includes("fal-server-key-1"));
});

test("a server with no route to fal offers nothing, with a note; the gateway wins over a fal key, as the tool's route does", async () => {
  const fal = faked();
  assert.deepEqual(await falModelOptions(query(), {}, { fetch: fal.fetch }), { route: "none", models: [], note: NO_ROUTE });
  assert.equal(fal.asked.length, 0);
  forgetFalCatalog();
  assert.equal((await falModelOptions(query(), { ...PRICES, FAL_KEY: "k" }, { fetch: faked(json({ models: [], has_more: false })).fetch })).route, "gateway");
});

test("no answer of the listing carries a field that takes or suggests a price but the operator's own", async () => {
  forgetFalCatalog();
  const direct = await falModelOptions(query(), { FAL_KEY: "k" }, { fetch: faked(json({ models: [entry("fal-ai/x", "text-to-image")], has_more: false })).fetch });
  assert.ok(direct.models.every((model) => !("price_usd" in model)), "fal's list price is read when a job is made, never listed");
});

/** The unit fal's pricing bills a model in, as last read: FLUX.1 [schnell] $0.003 a megapixel, ElevenLabs Eleven v3 TTS
 *  $0.10 a 1000 characters (fal's pricing), Stable Audio 2.5 per audio (the weekly freshness check's keyed run on main,
 *  2026-12-07, against serve's table deciding it per second). A featured model in serve's table is billed in the unit the
 *  table decided (falTable), which that check holds against fal's pricing API. */
const FEATURED_UNITS = { "fal-ai/flux/schnell": "megapixels", "fal-ai/elevenlabs/tts/eleven-v3": "1000 characters", "fal-ai/stable-audio-25/text-to-audio": "audios" };
/** A minimal job of each kind, as a user of the fal tool would send it. */
const MINIMAL = {
  image: { prompt: "a lighthouse", image_size: { width: 1024, height: 1024 }, num_images: 1 },
  "image-edit": { prompt: "a lighthouse at dusk", image_urls: ["https://v3.fal.media/files/x/a.png"], num_images: 1 },
  video: { prompt: "a harbour", duration: "5" },
  "image-video": { prompt: "a harbour", image_url: "https://v3.fal.media/files/x/a.png", duration: "5" },
  audio: { prompt: "rain on a roof", text: "Hello there.", voice: "Aria", seconds_total: 30, music_length_ms: 30000 },
};
const kindOf = (category) => (category === "image-to-image" ? "image-edit" : category === "image-to-video" ? "image-video" : category.endsWith("-to-video") ? "video" : category.endsWith("-to-image") ? "image" : "audio");

test("every featured model is priced end to end on a server's own fal key: a known unit, and a hold for a minimal job", async () => {
  const table = new Map(falTable().endpoints.map((entry) => [entry.endpoint, entry]));
  for (const model of FAL_FEATURED) {
    const decided = table.get(model.id)?.units;
    const read = FEATURED_UNITS[model.id];
    if (decided && read) assert.ok(decided.includes(read), `${model.id}: fal prices it per ${read}, and serve's table decides it per ${decided.join(" or ")}: a featured model's unit agrees with fal's`);
    const unit = read ?? decided?.[0];
    assert.ok(unit, `${model.id}: fal's unit for it is neither decided in serve's table nor read here`);
    const pricing = async (_tool, args) => ({ structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit, unit_price: 0.05, currency: "USD" }] } });
    const quote = await falMeter({ onlyFalMedia: true }).quote("run_model", { endpoint_id: model.id, input: MINIMAL[kindOf(model.category)] }, pricing, AbortSignal.timeout(10_000));
    assert.equal(quote.unpriceable, undefined, `${model.id}: ${quote.unpriceable}`);
    assert.ok(quote.holdUsd > 0, model.id);
  }
});

test("a video model is offered only where serve names the input that sets the length fal bills it by; others by their count", () => {
  const offered = (id, category) => offerOf({ id, name: id, category });
  assert.equal(offered("fal-ai/kling-video/v3/standard/text-to-video", "text-to-video").priced_by, "length", "a decided rate, and duration sets its length");
  assert.equal(offered("fal-ai/some-new/video", "image-to-video"), undefined);
  assert.equal(offered("fal-ai/veo3.1/fast", "text-to-video").priced_by, "length");
  assert.equal(offered("fal-ai/stable-audio-25/text-to-audio", "text-to-audio").priced_by, "count", "fal bills it per audio");
  assert.equal(offered("fal-ai/flux/schnell", "text-to-image").priced_by, "count");
  assert.equal(offered("fal-ai/nano-banana-2/new-variant", "text-to-image"), undefined, "no rate decided");
  assert.deepEqual(falPricedBy("fal-ai/veo3.1/fast"), { length: "duration" });
  assert.deepEqual(falPricedBy("veed/fabric-1.0"), { length: "the voice at its audio_url" });
  assert.deepEqual(falPricedBy("fal-ai/elevenlabs/dubbing"), { length: "its input media" });
});
