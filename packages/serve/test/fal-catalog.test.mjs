import assert from "node:assert/strict";
import { test } from "node:test";
import { CACHE_MS, FAL_CATALOG, FAL_FEATURED, FAL_MEDIA_CATEGORIES, falCatalogModels, forgetFalCatalog, offeredOf, PAGE } from "../dist/fal-catalog.js";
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

test("the featured order: fal model ids the tool takes, each an image, video or audio model, each once", () => {
  assert.ok(FAL_FEATURED.length >= 5 && FAL_FEATURED.length <= 12);
  assert.equal(new Set(FAL_FEATURED.map((model) => model.id)).size, FAL_FEATURED.length);
  for (const model of FAL_FEATURED) {
    assert.equal(falModelIdIssue(model.id), undefined, model.id);
    assert.ok(FAL_MEDIA_CATEGORIES.includes(model.category), model.id);
    assert.ok(model.name, model.id);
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
