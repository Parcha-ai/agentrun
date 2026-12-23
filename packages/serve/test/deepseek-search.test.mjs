// DeepSeek as web_search's and web_fetch's provider on its own key: the pick, its missing key, and the order its run asks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { TOOL_PLANE_ENV, explainCapability, NO_DEEPSEEK_KEY, planeFor, recheckPlane, webKeyRow } from "../dist/tool-plane.js";
import { claimSecrets } from "../dist/runner/claim-secrets.js";
import { ordersOf } from "../dist/web-run.js";

const KEY = { DEEPSEEK_SEARCH_API_KEY: "sk-canary-0123456789" };
const base = { harness: "pi", gateway: false, parallelKey: false, facts: undefined };

test("picked, it runs on its key, and names the key it needs without one: never another provider", () => {
  for (const tool of ["web_search", "web_fetch"]) {
    assert.equal(explainCapability(tool, { ...base, override: "deepseek", deepseekKey: true }).resolves, "deepseek");
    const without = explainCapability(tool, { ...base, override: "deepseek", firecrawlKey: true });
    assert.equal(without.resolves, NO_DEEPSEEK_KEY);
    assert.match(without.why, /DeepSeek Search & Fetch key: save one in Settings → API Keys/);
  }
  assert.equal(webKeyRow("deepseek", NO_DEEPSEEK_KEY), "deepseek-search");
  assert.equal(recheckPlane({ web_search: "deepseek" }, {}).web_search, NO_DEEPSEEK_KEY, "its key gone at a later launch");
  assert.equal(recheckPlane({ web_search: "deepseek" }, KEY).web_search, "deepseek");
});

test("the model key is not the search key, and auto never picks DeepSeek on its own", () => {
  const tooling = { tools: ["web_search"] };
  assert.equal(planeFor({ DEEPSEEK_API_KEY: "sk-model-key-0123" }, tooling, { web_search: { provider: "deepseek" } }).web_search, NO_DEEPSEEK_KEY);
  assert.equal(planeFor(KEY, tooling, {}).web_search, "firecrawl-keyless");
});

test("a run on DeepSeek asks it first, its fetch before the guarded direct one, and says a missing key rather than skip it", () => {
  const env = { [TOOL_PLANE_ENV]: JSON.stringify({ web_search: "deepseek", web_fetch: "deepseek" }) };
  assert.deepEqual(ordersOf(env), { search: ["deepseek"], fetch: ["deepseek", "direct"] });
});

test("a run is handed the key only where its web tools run on DeepSeek", async () => {
  const claimed = (plane) => claimSecrets({ store: {}, env: KEY }, { kind: "agentic", body: { tools: ["web_search"] } }, { plane });
  assert.equal((await claimed({ web_search: "deepseek" })).DEEPSEEK_SEARCH_API_KEY, KEY.DEEPSEEK_SEARCH_API_KEY);
  assert.equal((await claimed({ web_search: "firecrawl-keyless" })).DEEPSEEK_SEARCH_API_KEY, undefined);
});
