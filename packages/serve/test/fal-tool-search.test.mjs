// The fal tool's search of fal's catalog ({ search, category?, cursor? }): read through the server's own listing, no job,
// no charge, and every refusal in words.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError, invalid } from "../dist/errors.js";
import { falDescription, falJob, falSearch, falTool, isFalSearch } from "../dist/fal-gateway.js";

const NANO = { id: "google/nano-banana-3", name: "Nano Banana 3", category: "text-to-image", priced_by: "count" };

/** A listing that records each query it was asked and answers `page`, or throws `failure`. */
function listing(page = { models: [NANO] }, failure) {
  const asked = [];
  const search = async (params, signal) => {
    asked.push({ params: Object.fromEntries(params), signal });
    if (failure) throw failure;
    return page;
  };
  return { asked, search };
}

test("a call is a search when it names search, or a category or cursor without a model", () => {
  assert.equal(isFalSearch({ search: "nano banana" }), true);
  assert.equal(isFalSearch({ search: "" }), true);
  assert.equal(isFalSearch({ category: "text-to-image" }), true);
  assert.equal(isFalSearch({ cursor: "abc" }), true);
  assert.equal(isFalSearch({ model: "fal-ai/flux/schnell", input: {} }), false);
  assert.equal(isFalSearch({ model: "fal-ai/flux/schnell", category: "text-to-image" }), false);
  assert.equal(isFalSearch({}), false);
  assert.equal(isFalSearch(null), false);
  assert.equal(isFalSearch([]), false);
});

test("a search reads the server's listing with its words, category and cursor and answers its page", async () => {
  const { asked, search } = listing({ models: [NANO], next_cursor: "page-2", note: "fal says hello" });
  const controller = new AbortController();
  const answer = await falSearch({ search: "nano banana 3", category: "text-to-image", cursor: "page-1" }, search, controller.signal);
  assert.deepEqual(answer, { ok: true, search: "nano banana 3", models: [NANO], next_cursor: "page-2", note: "fal says hello" });
  assert.deepEqual(asked[0].params, { q: "nano banana 3", category: "text-to-image", cursor: "page-1" });
  assert.equal(asked[0].signal, controller.signal);
});

test("an empty search lists the catalog from its first page", async () => {
  const { asked, search } = listing({ models: [NANO] });
  const answer = await falSearch({ search: "  " }, search);
  assert.equal(answer.ok, true);
  assert.deepEqual(asked[0].params, {});
  assert.equal("next_cursor" in answer, false);
});

test("a search that also names a model, an input or a request is refused unsearched", async () => {
  for (const extra of [{ model: "fal-ai/flux/schnell" }, { input: {} }, { request_id: "abc" }]) {
    const { asked, search } = listing();
    const answer = await falSearch({ search: "flux", ...extra }, search);
    assert.equal(answer.ok, false);
    assert.match(answer.refused, /a search names search, category and cursor alone.*Nothing was searched\./);
    assert.equal(asked.length, 0);
  }
});

test("a search whose search, category or cursor is not text is refused, naming each", async () => {
  const { asked, search } = listing();
  const answer = await falSearch({ search: 3, cursor: {} }, search);
  assert.equal(answer.refused, "refused: search and cursor are text. Nothing was searched.");
  assert.equal(asked.length, 0);
});

test("a server with no listing to search refuses the search in words", async () => {
  const answer = await falSearch({ search: "nano" }, undefined);
  assert.equal(answer.refused, "refused: this server lists no fal models to search. Nothing was searched.");
});

test("a listing's own refusal reads as the search's, its q named search; any other failure is an error in words", async () => {
  const refusal = invalid([{ field: "q", reason: "too_long", message: "q is at most 100 characters" }]);
  const refused = await falSearch({ search: "x" }, listing(undefined, refusal).search);
  assert.equal(refused.refused, "refused: search is at most 100 characters. Nothing was searched.");
  const busy = new ApiError("upstream_failed", "fal's model catalog is busy (it limits listings without a key): try again in 30 s. Nothing was listed.");
  const failed = await falSearch({ search: "x" }, listing(undefined, busy).search);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /fal's model catalog is busy/);
});

test("a call that names neither a model nor a search is refused in words, nothing sent", async () => {
  const answer = await falJob({}, { models: ["fal-ai/flux/schnell"], route: "gateway" });
  assert.deepEqual(answer, { ok: false, model: "", refused: "refused: name a model to make a job ({ model, input }), or search fal's catalog to find one ({ search }). Nothing was sent." });
});

test("the bound tool answers a search from the listing and never makes a job", async () => {
  const { asked, search } = listing({ models: [NANO] });
  let jobs = 0;
  const tool = falTool(() => { jobs += 1; return {}; }, ["fal-ai/flux/schnell"], "gateway", undefined, search);
  const out = await tool.execute({ search: "nano banana 3" }, undefined, {});
  assert.deepEqual(out.details, { ok: true, search: "nano banana 3", models: [NANO] });
  assert.equal(jobs, 0, "a search reads no job's dependencies");
  assert.equal(asked.length, 1);
  assert.equal(tool.parameters.required, undefined, "a search names no model");
});

test("the tool's description says to search before saying a model is not available", () => {
  const words = falDescription(["fal-ai/flux/schnell"], "gateway");
  assert.match(words, /call \{ search: "<words>" \}/);
  assert.match(words, /Search before telling the user a model is not available/);
  assert.match(words, /any model a search finds makes a job, priced as the ones below are/);
  assert.match(falDescription(["fal-ai/flux/schnell"], "direct"), /a model found makes a job only once this agent's fal models name it/);
});
