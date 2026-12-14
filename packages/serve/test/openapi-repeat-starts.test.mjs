import assert from "node:assert/strict";
import { get } from "node:http";
import { registerHooks } from "node:module";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";

// Expose the builder's inputs only in this test process, before serve loads it.
const url = new URL("../dist/openapi.js", import.meta.url).href;
const hooks = registerHooks({
  load(name, context, next) {
    const result = next(name, context);
    if (name !== url) return result;
    return { ...result, source: `${result.source}
      export const sharedInputs = () => [
        contract(), FIELD_EXTENSIONS, EXTENSIONS, REQUEST_EXAMPLES,
        NATIVE_PATHS, SDK_PATHS, CLI_LEARNING_PATHS, OBSERVATION_PATHS,
      ];` };
  },
});
const { sharedInputs } = await import(url).finally(() => hooks.deregister());
const { serve } = await import("./support.mjs");

async function read({ baseUrl }) {
  const res = await new Promise((resolve, reject) => {
    get(`${baseUrl}/openapi.json`, { headers: { host: "127.0.0.1:7340" } }, resolve).on("error", reject);
  });
  const bytes = await buffer(res);
  assert.equal(res.statusCode, 200);
  return bytes;
}

test("starting a second server leaves both served OpenAPI documents byte-identical", async (t) => {
  const first = await serve(t, { runner: false });
  const saved = await read(first);
  const second = await serve(t, { runner: false });
  const next = await read(second);
  const again = await read(first);
  assert.deepEqual([next.equals(saved), again.equals(saved)], [true, true], "second start and reread of first");
  const { required } = JSON.parse(saved).components.schemas.Capabilities.properties.places;
  assert.deepEqual(required.filter((key) => key === "default_place"), ["default_place"]);
});

function freeze(value, seen = new WeakSet()) {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  Object.freeze(value);
  for (const child of Object.values(value)) freeze(child, seen);
}

test("two starts can build the document from frozen schemas and operations", async (t) => {
  freeze(sharedInputs());
  await serve(t, { runner: false });
  await serve(t, { runner: false });
});
