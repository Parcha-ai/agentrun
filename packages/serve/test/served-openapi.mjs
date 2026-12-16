import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// The host fixes the owner cookie. Retain the first response's property order.
export const host = "127.0.0.1:7340";
export const snapshot = new URL("./fixtures/openapi.served.json", import.meta.url);
export const serialize = (document) => `${JSON.stringify(document, null, 2)}\n`;

function differences(expected, actual) {
  const paths = [];
  function visit(left, right, path) {
    if (Object.is(left, right)) return;
    if (!left || !right || typeof left !== "object" || typeof right !== "object" || Array.isArray(left) !== Array.isArray(right)) {
      paths.push(path);
      return;
    }
    const keys = Object.keys(left);
    const served = Object.keys(right);
    const before = paths.length;
    for (const key of new Set([...keys, ...served])) {
      const suffix = Array.isArray(left) ? `[${key}]` : /^[A-Za-z_]\w*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
      visit(left[key], right[key], path + suffix);
      if (paths.length === 5) return;
    }
    if (paths.length === before && keys.some((key, i) => key !== served[i])) paths.push(`${path} (key order)`);
  }
  visit(expected, actual, "$");
  return paths;
}

export async function checkServedOpenapi(document) {
  const update = "Review the change and run npm run -w @parcha/agentrun-serve contract:update";
  let text, expected;
  try {
    text = await readFile(snapshot, "utf8");
    if (text === serialize(document)) return;
    expected = JSON.parse(text);
  } catch (error) {
    assert.fail(`Cannot read openapi.served.json (${error.message}). ${update}`);
  }
  const paths = differences(expected, document);
  assert.fail(`Served OpenAPI changed at ${paths.join(", ") || "$ (formatting)"}. ${update}`);
}
