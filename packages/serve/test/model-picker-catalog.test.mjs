// The picker's models come from pi-ai's catalog (model-form.ts): each vendor's featured ones first, then the rest of its
// current chat models, neither dated, a preview, nor an earlier version of a family the catalog carries later. A vendor's
// new model reaches the picker with the pi-ai release that lists it, and one it drops leaves with it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { currentIds, familyOf, FEATURED, pickerCandidates } from "../dist/model-form.js";
import { MODEL_KEYS } from "../dist/model.js";
import { isUnreleased, withLocalModels } from "../dist/local-models.js";

test("a family is an id's segments that are no version, and its version their numbers, in order", () => {
  assert.deepEqual(familyOf("claude-opus-5-5"), { family: "claude-opus", version: [5, 5] });
  assert.deepEqual(familyOf("gpt-6.2-sol-healthcare"), { family: "gpt-sol-healthcare", version: [6, 2] });
  assert.deepEqual(familyOf("deepseek-v4-pro"), { family: "deepseek-pro", version: [4] });
  assert.deepEqual(familyOf("gemma-4-26b-a4b-it"), { family: "gemma-26b-a4b-it", version: [4] });
});

test("the current ids are neither dated, a preview, nor an earlier version of their family", () => {
  assert.deepEqual(currentIds([
    "claude-haiku-4-5", "claude-haiku-4-5-20251001", "claude-haiku-5-5",
    "claude-opus-5", "claude-opus-5-5",
    "gpt-4o", "gpt-4o-2024-08-06",
    "gemini-3.1-pro-preview", "gemini-3.7-flash", "gemini-3.8-flash", "gemini-2.5-flash-lite", "gemini-3.5-flash-lite",
    "deep-research-preview-04-2026", "deepseek-v4-flash-0731",
    "grok-4.5", "grok-4.7",
  ]), ["claude-haiku-5-5", "claude-opus-5-5", "gpt-4o", "gemini-3.8-flash", "gemini-3.5-flash-lite", "grok-4.7"]);
  assert.deepEqual(currentIds(["model-1", "model-1-mini"]), ["model-1", "model-1-mini"], "a family of its own is current");
});

test("each vendor with a key here is offered its featured models first, then the catalog's current ones, each listed", async () => {
  const keys = Object.fromEntries(MODEL_KEYS.filter((row) => row.id !== "openrouter").map((row) => [row.field, "not-a-secret"]));
  const offered = await pickerCandidates(keys, "pi");
  const catalog = withLocalModels(builtinModels());
  for (const { vendor, ids } of FEATURED) {
    const own = offered.filter((ref) => ref.startsWith(`${vendor}/`)).map((ref) => ref.slice(vendor.length + 1));
    assert.deepEqual(own.slice(0, ids.length), [...ids], `${vendor}'s featured first`);
    // A model priced ahead of its vendor's launch (local-models.ts isUnreleased) is in the catalog and never offered.
    const listed = catalog.getModels(vendor).filter((model) => (model.type ?? "chat") === "chat" && !isUnreleased(vendor, model.id)).map((model) => model.id);
    assert.deepEqual(own.slice(ids.length), currentIds(listed).filter((id) => !ids.includes(id)), `${vendor}'s current models after them`);
    for (const id of own) assert.ok(catalog.getModel(vendor, id), `${vendor}/${id} is in the catalog`);
  }
  // Anthropic's current models are its featured four: nothing older is offered beside them.
  assert.deepEqual(offered.filter((ref) => ref.startsWith("anthropic/")), FEATURED[0].ids.map((id) => `anthropic/${id}`));
});

test("each direct key's vendor is offered on pi alone, and through OpenRouter in OpenRouter's names", async () => {
  for (const vendor of ["google", "xai", "deepseek"]) {
    const row = MODEL_KEYS.find((each) => each.id === vendor);
    assert.deepEqual(row.harnesses, ["pi"], `${vendor}: no adapter harness speaks its API`);
    for (const harness of ["claude-agent", "codex", "opencode"]) assert.ok(!(await pickerCandidates({ [row.field]: "not-a-secret" }, harness)).some((ref) => ref.startsWith(`${vendor}/`)), `${vendor} on ${harness}`);
  }
  const routed = await pickerCandidates({ OPENROUTER_API_KEY: "not-a-secret" }, "pi");
  for (const ref of ["openrouter/google/gemini-4-neon", "openrouter/x-ai/grok-4.7", "openrouter/deepseek/deepseek-v4.1-flash"]) assert.ok(routed.includes(ref), ref);
});
