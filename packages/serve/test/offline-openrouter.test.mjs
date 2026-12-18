// The OpenRouter fixture (fixtures/offline-openrouter.mjs) answers exactly the Decisions catalog read, and refuses and notes
// everything else on openrouter.ai and its subdomains: another method, another query or none, another path, another host.
// Nothing here leaves this machine: each request below is answered or refused by the fixture itself.
import assert from "node:assert/strict";
import { test } from "node:test";
import { offlineOpenRouter } from "./fixtures/offline-openrouter.mjs";

const seen = offlineOpenRouter();
const outcome = async (url, init) => {
  try {
    return `answered ${(await fetch(url, init)).status}`;
  } catch (error) {
    return `refused: ${error.message}`;
  }
};

test("the catalog read alone is answered (503, counted once); a near miss of it is refused and noted, each once", async () => {
  assert.equal(await outcome("https://openrouter.ai/api/v1/models?output_modalities=decisions"), "answered 503");
  assert.equal(seen.catalogReads, 1);
  const misses = [
    ["POST", "https://openrouter.ai/api/v1/models?output_modalities=decisions"],
    ["GET", "https://openrouter.ai/api/v1/models"],
    ["GET", "https://openrouter.ai/api/v1/models?output_modalities=text"],
    ["POST", "https://openrouter.ai/api/v1/chat/completions"],
    ["GET", "https://api.openrouter.ai/v1/models?output_modalities=decisions"],
  ];
  for (const [method, url] of misses) assert.equal(await outcome(url, { method }), "refused: this test reaches nothing on openrouter.ai", `${method} ${url}`);
  assert.equal(seen.catalogReads, 1, "no near miss counted as the read");
  assert.deepEqual(seen.refused, misses.map(([method, url]) => { const u = new URL(url); return `${method} ${u.hostname}${u.pathname}${u.search}`; }));
});
