// Every run with web_search or web_fetch on is told they are the platform's own web tools, to use for every search and
// page read, and is never offered a monid endpoint that does the same work beside them (tool-names.ts MONID_WEB). On each
// harness: pi's spec (adapterRunSpecFromLaunch) and the CLI spec Codex and Claude Agents run on (cliRunSpecFromLaunch). Every other monid endpoint is still offered.
import assert from "node:assert/strict";
import { test } from "node:test";
import { specFor, toolNames } from "./runner-spec-support.mjs";
import { linkHarnesses } from "./support.mjs";

const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { besideBuiltInWeb, builtInWebOn } = await import("../dist/runner/monid-run.js");
const { systemPrompt, webSection } = await import("../dist/runner/system-prompt.js");
const { MONID_WEB, monidWebOf } = await import("../dist/tool-names.js");
const { serve } = await import("./support.mjs");

const endpoint = (description) => ({ description, input: { type: "object", properties: {} }, usd: 0.005 });
/** A pin as a save stamps one for `monid:exa/*`, keenable's and Parallel's search and page read, dataforseo's page read
 *  and two of its data endpoints (Google's ranking for a location, on-page checks), a SerpAPI engine and an Apollo
 *  endpoint. */
const PIN = Object.freeze({
  "monid:exa/search": endpoint("Search the web with Exa."),
  "monid:exa/answer": endpoint("Answer a question from an Exa search."),
  "monid:exa/contents": endpoint("Read pages with Exa."),
  "monid:exa/find_similar": endpoint("Find pages like a page."),
  "monid:keenable/v1/search": endpoint("Search the web."),
  "monid:keenable/v1/fetch": endpoint("Read a page."),
  "monid:parallel/search": endpoint("Search the web with Parallel."),
  "monid:parallel/extract": endpoint("Read pages with Parallel."),
  "monid:dataforseo/onpage/content-parsing": endpoint("Parse a page's content."),
  "monid:dataforseo/serp/google-organic": endpoint("Google's organic results."),
  "monid:dataforseo/onpage/instant-pages": endpoint("A page's on-page SEO checks."),
  "monid:serpapi/google/news": endpoint("Google News results."),
  "monid:apollo/people": endpoint("Find people."),
});

test("MONID_WEB is the one table: a web provider's row covers every endpoint it lists, an endpoint's row one endpoint of a provider that sells data too", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(MONID_WEB).map(([key, row]) => [key, row.tool])), {
    exa: "web_search", "exa/contents": "web_fetch", keenable: "web_search", "keenable/v1/fetch": "web_fetch", parallel: "web_search", "parallel/extract": "web_fetch", serpapi: "web_search",
    "dataforseo/onpage/content-parsing": "web_fetch",
  });
  assert.equal(monidWebOf("exa", "agent/runs")?.tool, "web_search", "an Exa endpoint no row names is Exa's: its provider's row");
  assert.equal(monidWebOf("exa", "contents")?.tool, "web_fetch", "an endpoint's row before its provider's");
  assert.equal(monidWebOf("dataforseo", "onpage/instant-pages"), undefined, "a data endpoint of a provider with web rows");
  assert.equal(monidWebOf("dataforseo", "serp/google-organic"), undefined, "Google's ranking by location: data web_search does not return");
  assert.equal(monidWebOf("apollo", "people"), undefined);
  // The page readers monid lists for Parallel (/extract) and keenable (/v1/fetch) do web_fetch's work, as exa/contents does.
  assert.deepEqual(monidWebOf("parallel", "extract"), { tool: "web_fetch", does: "reads web pages" });
  assert.deepEqual(monidWebOf("keenable", "v1/fetch"), { tool: "web_fetch", does: "reads web pages" });
  assert.equal(monidWebOf("parallel", "search")?.tool, "web_search");
});

test("monidWebOf reads the table's own rows only: a provider named for a property every object has is no row, and every row is frozen", () => {
  for (const provider of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
    assert.equal(monidWebOf(provider, "x"), undefined, provider);
    assert.equal(monidWebOf("apollo", provider), undefined, `apollo/${provider}`);
  }
  assert.ok(Object.isFrozen(MONID_WEB), "the table");
  for (const [key, row] of Object.entries(MONID_WEB)) assert.ok(Object.isFrozen(row), key);
});

test("besideBuiltInWeb drops the monid endpoints a built-in web tool that is on already does, and keeps every other", () => {
  assert.deepEqual(Object.keys(besideBuiltInWeb(PIN, ["web_search", "web_fetch"])), ["monid:dataforseo/serp/google-organic", "monid:dataforseo/onpage/instant-pages", "monid:apollo/people"]);
  assert.deepEqual(Object.keys(besideBuiltInWeb(PIN, ["web_fetch"])), ["monid:exa/search", "monid:exa/answer", "monid:exa/find_similar", "monid:keenable/v1/search", "monid:parallel/search", "monid:dataforseo/serp/google-organic", "monid:dataforseo/onpage/instant-pages", "monid:serpapi/google/news", "monid:apollo/people"], "only the page reads go beside web_fetch alone");
  assert.deepEqual(Object.keys(besideBuiltInWeb(PIN, ["web_search"])), ["monid:exa/contents", "monid:keenable/v1/fetch", "monid:parallel/extract", "monid:dataforseo/onpage/content-parsing", "monid:dataforseo/serp/google-organic", "monid:dataforseo/onpage/instant-pages", "monid:apollo/people"], "only the searches go beside web_search alone");
  assert.equal(besideBuiltInWeb(PIN, []), PIN, "no built-in web tool on: the pin as it is");
  assert.equal(besideBuiltInWeb(undefined, ["web_search"]), undefined);
});

test("the served OpenAPI document carries MONID_WEB, for a host that grants monid tools by name", async (t) => {
  const { baseUrl } = await serve(t);
  const doc = await (await fetch(`${baseUrl}/openapi.json`)).json();
  assert.ok(doc.components.schemas.InputIssue.properties.reason.enum.includes("built_in_web"));
  assert.deepEqual(doc.info["x-agentrun-serve"].monid_web, MONID_WEB);
  assert.match(doc.info["x-agentrun-serve"].description, /monid_web is the table .* the exact "<provider>\/<endpoint>" row when there is one, else its provider's row, which covers every endpoint of that provider/, "the description names monid_web and how a row is read");
});

test("builtInWebOn: a web tool granted and not turned off on the run's plane", () => {
  assert.deepEqual(builtInWebOn(["read", "web_search", "web_fetch"], { web_search: "parallel", web_fetch: "kernel" }), ["web_search", "web_fetch"]);
  assert.deepEqual(builtInWebOn(["web_search", "web_fetch"], undefined), ["web_search", "web_fetch"], "no plane: as granted");
  assert.deepEqual(builtInWebOn(["web_search", "web_fetch"], { web_search: "unavailable: web_search is turned off in settings" }), ["web_fetch"], "turned off: not on");
  assert.deepEqual(builtInWebOn(["read", "monid:exa/*"], undefined), [], "neither granted");
  const denySearch = (tool) => (tool === "web_search" ? "deny" : "ask");
  assert.deepEqual(builtInWebOn(["web_search", "web_fetch"], undefined, denySearch), ["web_fetch"], "denied: its calls are refused, so not on");
});

test("the web section names the tools that are on and says to use them for every search and page read; none when neither is on", () => {
  assert.equal(webSection([]), undefined);
  const both = webSection(["web_search", "web_fetch"]);
  assert.match(both, /^# Web\n/);
  assert.match(both, /web_search and web_fetch are this platform's own web tools/);
  assert.match(both, /Use web_search for every web search and web_fetch to read a public page/);
  assert.match(both, /not another tool/);
  assert.match(both, /web_fetch keeps no session: a page behind a sign-in, or one that needs an earlier page, goes through the browser/, "the browser keeps the pages web_fetch cannot read");
  assert.match(webSection(["web_fetch"]), /a page behind a sign-in/);
  assert.doesNotMatch(webSection(["web_search"]), /sign-in/, "web_search alone says nothing of page reads");
  assert.match(webSection(["web_fetch"]), /web_fetch is this platform's own web page reader/);
  assert.doesNotMatch(webSection(["web_fetch"]), /web_search/);
  const system = systemPrompt({ environment: "env", instructions: "Do the task.", web: ["web_search"] });
  assert.equal(system.length, 4, `the environment, the instructions, # Web and # Running code: ${JSON.stringify(system)}`);
  assert.ok(system.indexOf(webSection(["web_search"])) > system.indexOf("Do the task."), "after the agent's own instructions");
});

test("with web_search on, the web section keeps a granted tool for data web_search does not return, such as a place's search rankings", () => {
  const keeps = /A tool you were given for data web_search does not return, such as a search engine's rankings for a place, is still the one to use for that data\./;
  for (const web of [["web_search"], ["web_search", "web_fetch"]]) assert.match(webSection(web), keeps, JSON.stringify(web));
  assert.doesNotMatch(webSection(["web_fetch"]), /rankings/, "web_fetch alone says nothing of search data");
});

const PI = { build: adapterRunSpecFromLaunch };
// Each CLI harness's model on a dead loopback port: the spec is built, never run, so no model request is made.
const DEAD = "http://127.0.0.1:9";
// The harness's package linked from the checkout's node_modules into the data dir, as an install leaves it: nothing installed.
const linked = async (_server, _seal, dir) => linkHarnesses(dir);
const CODEX = { before: linked, build: cliRunSpecFromLaunch, body: { harness: "codex" }, launch: { harness: "codex", model: { provider: "openai", modelId: "gpt-6.1-sol" } }, env: { AGENT_MODEL_BASE_URL: `${DEAD}/v1`, AGENT_MODEL: "gpt-6.1-sol", AGENT_MODEL_API_KEY: "not-a-secret", AGENT_MODEL_PRICE: "1,2,0.5" } };
const CLAUDE = { before: linked, build: cliRunSpecFromLaunch, body: { harness: "claude-agent" }, launch: { harness: "claude-agent", model: { provider: "anthropic", modelId: "claude-opus-5-5" } }, env: { ANTHROPIC_API_KEY: "not-a-secret", ANTHROPIC_BASE_URL: DEAD } };
const systemText = (spec) => [spec.session.system].flat().join("\n");

for (const [name, given] of [["pi", PI], ["Codex", CODEX], ["Claude Agents", CLAUDE]]) {
  test(`${name}: with web on, the run is told to use web_search and web_fetch, and offered no monid search or page read beside them`, { timeout: 120_000 }, async (t) => {
    const { spec } = await specFor(t, { ...given, body: { ...given.body, tools: ["read", "web_search", "web_fetch", "monid:exa/*", "monid:apollo/people"] }, monidPin: PIN });
    t.after(() => spec.release?.());
    const monid = spec.mcp?.tools.map((tool) => tool.name) ?? [];
    assert.deepEqual(monid.toSorted(), ["monid__apollo__people", "monid__dataforseo__onpage__instant-pages", "monid__dataforseo__serp__google-organic"], `monid's data endpoints only: ${JSON.stringify(monid)}`);
    assert.match(systemText(spec), /web_search and web_fetch are this platform's own web tools/, "the instructions name the built-in tools");
    if (name === "pi") for (const tool of ["web_search", "web_fetch"]) assert.ok(toolNames(spec).includes(tool), `offers ${tool}`);
  });

  test(`${name}: with web_search denied, the run keeps monid's searches and the web section names web_fetch alone`, { timeout: 120_000 }, async (t) => {
    const { spec } = await specFor(t, { ...given, body: { ...given.body, tools: ["read", "web_search", "web_fetch", "monid:exa/*", "monid:apollo/people"] }, monidPin: PIN, settings: { web_search: { permission: "deny" } } });
    t.after(() => spec.release?.());
    const monid = (spec.mcp?.tools.map((tool) => tool.name) ?? []).toSorted();
    assert.deepEqual(monid, ["monid__apollo__people", "monid__dataforseo__onpage__instant-pages", "monid__dataforseo__serp__google-organic", "monid__exa__answer", "monid__exa__find_similar", "monid__exa__search", "monid__keenable__v1__search", "monid__parallel__search", "monid__serpapi__google__news"], `a denied web_search leaves the searches it was granted, never Parallel's or keenable's page reader: ${JSON.stringify(monid)}`);
    const system = systemText(spec);
    assert.match(system, /web_fetch is this platform's own web page reader/);
    assert.doesNotMatch(system, /web_search is|Use web_search/, "a denied tool is not the one to use");
  });

  test(`${name}: with web on, an explicitly granted Google ranking endpoint (dataforseo serp/google-organic) is offered beside web_search`, { timeout: 120_000 }, async (t) => {
    // Rank data by location is not what web_search returns, so the endpoint is not one web_search does the work of.
    const pin = { "monid:exa/search": PIN["monid:exa/search"], "monid:dataforseo/serp/google-organic": PIN["monid:dataforseo/serp/google-organic"] };
    const { spec } = await specFor(t, { ...given, body: { ...given.body, tools: ["read", "web_search", "web_fetch", "monid:exa/search", "monid:dataforseo/serp/google-organic"] }, monidPin: pin });
    t.after(() => spec.release?.());
    assert.deepEqual((spec.mcp?.tools.map((tool) => tool.name) ?? []).toSorted(), ["monid__dataforseo__serp__google-organic"], "the ranking endpoint stays; Exa's search does web_search's work");
    assert.ok(toolNames(spec).includes("web_search"), `offers web_search beside it: ${JSON.stringify(toolNames(spec))}`);
    assert.match(systemText(spec), /web_search and web_fetch are this platform's own web tools/);
  });

  test(`${name}: with no web tool, every monid endpoint is offered and no web section is written`, { timeout: 120_000 }, async (t) => {
    const { spec } = await specFor(t, { ...given, body: { ...given.body, tools: ["read", "monid:exa/*", "monid:apollo/people"] }, monidPin: PIN });
    t.after(() => spec.release?.());
    assert.equal(spec.mcp?.tools.length, Object.keys(PIN).length, JSON.stringify(spec.mcp?.tools.map((tool) => tool.name)));
    assert.doesNotMatch(systemText(spec), /# Web\n/);
  });
}

test("Codex with its own search (web_search native on its plane): no monid search or page read, and the web section names web_fetch alone", { timeout: 120_000 }, async (t) => {
  const { spec } = await specFor(t, { ...CODEX, body: { ...CODEX.body, tools: ["read", "web_search", "web_fetch", "monid:exa/*", "monid:apollo/people"] }, launch: { ...CODEX.launch, plane: { web_search: "native" } }, monidPin: PIN });
  t.after(() => spec.release?.());
  assert.deepEqual((spec.mcp?.tools.map((tool) => tool.name) ?? []).toSorted(), ["monid__apollo__people", "monid__dataforseo__onpage__instant-pages", "monid__dataforseo__serp__google-organic"], "its own search does web_search's work: Exa's search is still not offered");
  const system = systemText(spec);
  assert.match(system, /web_fetch is this platform's own web page reader/);
  assert.doesNotMatch(system, /web_search/, "the harness searches with its own tool, which is not called web_search here");
});

// A run whose only web is the harness's own search (native on its plane) names no web tool in its prompt, yet reaches the
// web: it is still told its code and data never go to a website to be run.
for (const [name, given] of [["Codex", CODEX], ["Claude Agents", CLAUDE]]) {
  test(`${name} with its own search alone (web_search native on its plane): the run is told its code runs only in its own tools`, { timeout: 120_000 }, async (t) => {
    const { CODE_STAYS } = await import("../dist/runner/system-prompt.js");
    const { spec } = await specFor(t, { ...given, body: { ...given.body, tools: ["read", "web_search"] }, launch: { ...given.launch, plane: { web_search: "native" } }, monidPin: PIN });
    t.after(() => spec.release?.());
    const system = [spec.session.system].flat();
    assert.equal(system.filter((line) => line === CODE_STAYS).length, 1, JSON.stringify(system));
    assert.doesNotMatch(system.join("\n"), /# Web\n/, "no web tool of the host's to name");
  });
}
