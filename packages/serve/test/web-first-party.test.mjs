// Every run with web_search or web_fetch on is told they are the platform's own web tools, to use for every search and
// page read, and is never offered a monid endpoint that does the same work beside them (tool-names.ts MONID_WEB_TOOLS:
// Exa's search, answer and contents, keenable's search). On each harness: pi's spec (adapterRunSpecFromLaunch) and the CLI
// spec Codex and Claude Agents run on (cliRunSpecFromLaunch). Every other monid endpoint is still offered.
import assert from "node:assert/strict";
import { test } from "node:test";
import { specFor, toolNames } from "./runner-spec-support.mjs";
import { linkHarnesses } from "./support.mjs";

const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { besideBuiltInWeb, builtInWebOn } = await import("../dist/runner/monid-run.js");
const { systemPrompt, webSection } = await import("../dist/runner/system-prompt.js");
const { MONID_WEB_ENDPOINTS, MONID_WEB_TOOLS } = await import("../dist/tool-names.js");

const endpoint = (description) => ({ description, input: { type: "object", properties: {} }, usd: 0.005 });
/** A pin as a save stamps one for `monid:exa/*` and an Apollo endpoint: Exa's web endpoints and data endpoints beside them. */
const PIN = Object.freeze({
  "monid:exa/search": endpoint("Search the web with Exa."),
  "monid:exa/answer": endpoint("Answer a question from an Exa search."),
  "monid:exa/contents": endpoint("Read pages with Exa."),
  "monid:exa/find_similar": endpoint("Find pages like a page."),
  "monid:keenable/v1/search": endpoint("Search the web."),
  "monid:apollo/people": endpoint("Find people."),
});

test("MONID_WEB_TOOLS names the built-in tool each endpoint on the warning's list duplicates, and nothing else", () => {
  assert.deepEqual(Object.keys(MONID_WEB_TOOLS), Object.keys(MONID_WEB_ENDPOINTS), "one list: what the save warns of is what a run drops");
  assert.deepEqual(MONID_WEB_TOOLS, { "exa/search": "web_search", "exa/answer": "web_search", "exa/contents": "web_fetch", "keenable/v1/search": "web_search" });
});

test("besideBuiltInWeb drops the monid endpoints a built-in web tool that is on already does, and keeps every other", () => {
  assert.deepEqual(Object.keys(besideBuiltInWeb(PIN, ["web_search", "web_fetch"])), ["monid:exa/find_similar", "monid:apollo/people"]);
  assert.deepEqual(Object.keys(besideBuiltInWeb(PIN, ["web_fetch"])), ["monid:exa/search", "monid:exa/answer", "monid:exa/find_similar", "monid:keenable/v1/search", "monid:apollo/people"], "only the page read goes beside web_fetch alone");
  assert.deepEqual(Object.keys(besideBuiltInWeb(PIN, ["web_search"])), ["monid:exa/contents", "monid:exa/find_similar", "monid:apollo/people"], "only the searches go beside web_search alone");
  assert.equal(besideBuiltInWeb(PIN, []), PIN, "no built-in web tool on: the pin as it is");
  assert.equal(besideBuiltInWeb(undefined, ["web_search"]), undefined);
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
  assert.equal(system.length, 3, JSON.stringify(system));
  assert.ok(system.indexOf(webSection(["web_search"])) > system.indexOf("Do the task."), "after the agent's own instructions");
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
    assert.deepEqual(monid.toSorted(), ["monid__apollo__people", "monid__exa__find_similar"], `monid's data endpoints only: ${JSON.stringify(monid)}`);
    assert.match(systemText(spec), /web_search and web_fetch are this platform's own web tools/, "the instructions name the built-in tools");
    if (name === "pi") for (const tool of ["web_search", "web_fetch"]) assert.ok(toolNames(spec).includes(tool), `offers ${tool}`);
  });

  test(`${name}: with web_search denied, the run keeps monid's searches and the web section names web_fetch alone`, { timeout: 120_000 }, async (t) => {
    const { spec } = await specFor(t, { ...given, body: { ...given.body, tools: ["read", "web_search", "web_fetch", "monid:exa/*", "monid:apollo/people"] }, monidPin: PIN, settings: { web_search: { permission: "deny" } } });
    t.after(() => spec.release?.());
    const monid = (spec.mcp?.tools.map((tool) => tool.name) ?? []).toSorted();
    assert.deepEqual(monid, ["monid__apollo__people", "monid__exa__answer", "monid__exa__find_similar", "monid__exa__search", "monid__keenable__v1__search"], `a denied web_search leaves the searches it was granted: ${JSON.stringify(monid)}`);
    const system = systemText(spec);
    assert.match(system, /web_fetch is this platform's own web page reader/);
    assert.doesNotMatch(system, /web_search is|Use web_search/, "a denied tool is not the one to use");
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
  assert.deepEqual((spec.mcp?.tools.map((tool) => tool.name) ?? []).toSorted(), ["monid__apollo__people", "monid__exa__find_similar"], "its own search does web_search's work: Exa's search is still not offered");
  const system = systemText(spec);
  assert.match(system, /web_fetch is this platform's own web page reader/);
  assert.doesNotMatch(system, /web_search/, "the harness searches with its own tool, which is not called web_search here");
});
