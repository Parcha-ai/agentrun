// Every model id serve names by hand is one the catalog it runs on lists (pi-ai's, with local-models.ts over it): each id
// the console's picker offers (model-form.ts FEATURED), on its vendor's own key and through OpenRouter, each key's default
// (model.ts MODEL_KEYS, OpenRouter's per vendor too), and the defaults of a Claude or ChatGPT sign-in. A pi-ai bump that
// drops one fails here, by name, before a person picks a model no run can resolve. Offline: the catalog is pi-ai's own data.
import assert from "node:assert/strict";
import { test } from "node:test";
import { formOf, FEATURED } from "../dist/model-form.js";
import { MODEL_KEYS, providerModels } from "../dist/model.js";
import { LOGIN_DEFAULT_MODEL } from "../dist/claude-login.js";
import { PLAN_DEFAULT_MODEL } from "../dist/chatgpt-plan.js";

const models = await providerModels({});
/** Whether `ref` ("provider/model id", the model id holding slashes for OpenRouter's) is in the catalog. */
const listed = (ref) => {
  const at = ref.indexOf("/");
  return at > 0 && models.getModel(ref.slice(0, at), ref.slice(at + 1)) !== undefined;
};
const missing = (refs) => refs.filter((ref) => !listed(ref));

test("every id the picker offers is in the catalog, on its vendor's own key and through OpenRouter", () => {
  const own = FEATURED.flatMap(({ vendor, ids }) => ids.map((id) => formOf({}, vendor, id)));
  const routed = FEATURED.flatMap(({ vendor, ids }) => ids.map((id) => formOf({ OPENROUTER_API_KEY: "k" }, vendor, id)));
  assert.ok(own.length >= 10 && routed.every((ref) => ref.startsWith("openrouter/")), "both forms are asked");
  assert.deepEqual(missing(own), [], "a picker id its vendor's provider does not list");
  assert.deepEqual(missing(routed), [], "a picker id OpenRouter's provider does not list");
});

test("every model key's default, OpenRouter's for each vendor included, is in the catalog", () => {
  const defaults = MODEL_KEYS.flatMap((row) => [row.model, ...Object.values(row.byVendor ?? {}).map((id) => `${row.id}/${id}`)]);
  assert.deepEqual(missing(defaults), []);
});

test("a Claude sign-in's default and a ChatGPT plan's default (on OpenAI's provider) are in the catalog", () => {
  assert.deepEqual(missing([LOGIN_DEFAULT_MODEL, `openai/${PLAN_DEFAULT_MODEL}`]), []);
});
