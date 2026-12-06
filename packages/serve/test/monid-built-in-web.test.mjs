// A monid endpoint that searches the web or reads its pages (tool-names.ts MONID_WEB), granted
// beside the built-in tool that does its work: the save warns that the tool is built in, and saves, once per grant: a
// provider's wildcard in the console card's words (builtInWebWords), whatever it pinned. A data endpoint is never warned
// of, nor a web endpoint granted with neither built-in tool. Faux monid with exa's endpoints (fixtures/faux-monid-web.mjs),
// no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { KEY } from "./fixtures/faux-monid.mjs";
import { agent, serve, withEnv } from "./support.mjs";

const { builtInWebWords } = await import("../dist/tool-names.js");

const FAUX = new URL("./fixtures/faux-monid-web.mjs", import.meta.url).pathname;
const BUILT_IN = (tool, does, builtIn) => `${tool} ${does}; ${builtIn} is built in, so the agent doesn't need it.`;
/** The save's warnings about a monid endpoint the built-in web tools cover. */
const builtIn = (body) => (body.warnings ?? []).filter((w) => w.reason === "built_in_web").map(({ field, message }) => ({ field, message }));

test("monid:exa/answer granted beside web_search saves, with a warning that web search is built in; a data endpoint beside it gets none", async (t) => {
  withEnv(t, { MONID_API_KEY: KEY });
  const { api } = await serve(t, { fauxMonid: FAUX });
  const saved = await api("POST", "/agents", agent("asks-exa", { tools: ["web_search", "monid:exa/answer", "monid:faux/person/enrich"] }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.tools ?? saved.body.definition?.tools, ["web_search", "monid:exa/answer", "monid:faux/person/enrich"], "both grants kept: a warning, never a refusal");
  assert.deepEqual(builtIn(saved.body), [{ field: "definition.tools[1]", message: BUILT_IN("monid:exa/answer", "searches the web", "web_search") }], JSON.stringify(saved.body.warnings));
});

test("monid:exa/* beside web_fetch alone: one warning at the wildcard, naming the page read; exa's searches are kept, unwarned", async (t) => {
  withEnv(t, { MONID_API_KEY: KEY });
  const { api } = await serve(t, { fauxMonid: FAUX });
  const tools = ["monid:exa/*", "web_fetch"];
  const saved = await api("POST", "/agents", agent("exa-all", { tools }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.deepEqual(builtIn(saved.body), [{ field: "definition.tools[0]", message: "monid:exa/* grants exa/contents, which reads web pages; web_fetch is built in, so the agent doesn't need it." }], JSON.stringify(saved.body.warnings));
  assert.equal(builtIn(saved.body)[0].message, builtInWebWords("monid:exa/*", tools), "the console card's words");
});

test("monid:exa/* beside web_search: one warning at the wildcard for every exa endpoint it pins but the page read, the research agent among them", async (t) => {
  withEnv(t, { MONID_API_KEY: KEY });
  const { api } = await serve(t, { fauxMonid: FAUX });
  const tools = ["monid:exa/*", "web_search"];
  const saved = await api("POST", "/agents", agent("exa-search", { tools }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.deepEqual(builtIn(saved.body), [{ field: "definition.tools[0]", message: "monid:exa/* grants exa's endpoints other than exa/contents, which search the web or read its pages; web_search is built in, so the agent doesn't need them." }], JSON.stringify(saved.body.warnings));
  assert.equal(builtIn(saved.body)[0].message, builtInWebWords("monid:exa/*", tools), "the console card's words");
});

test("monid:exa/* and monid:exa/answer beside web_search: the named endpoint is warned of at its own grant, the rest once at the wildcard", async (t) => {
  withEnv(t, { MONID_API_KEY: KEY });
  const { api } = await serve(t, { fauxMonid: FAUX });
  const tools = ["monid:exa/*", "web_search", "monid:exa/answer"];
  const saved = await api("POST", "/agents", agent("exa-both", { tools }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.deepEqual(builtIn(saved.body), [
    { field: "definition.tools[0]", message: builtInWebWords("monid:exa/*", tools) },
    { field: "definition.tools[2]", message: BUILT_IN("monid:exa/answer", "searches the web", "web_search") },
  ], JSON.stringify(saved.body.warnings));
});

test("monid:exa/search with neither web_search nor web_fetch granted saves with no such warning", async (t) => {
  withEnv(t, { MONID_API_KEY: KEY });
  const { api } = await serve(t, { fauxMonid: FAUX });
  const saved = await api("POST", "/agents", agent("exa-only", { tools: ["read", "monid:exa/search"] }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.deepEqual(builtIn(saved.body), [], JSON.stringify(saved.body.warnings));
});
