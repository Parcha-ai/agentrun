// What serve's web_search answers and logs for each shape of its arguments, held byte for byte to
// fixtures/web-search-input-pins.golden.json: an objective alone, with queries and n, the deprecated query alone or
// beside an objective, a blank objective and no arguments, through a run's web_search tool and through a call node's
// search (searchFor). Each case runs on a fresh run environment, keyless Firecrawl answering (a fake) and keyless Exa
// behind it; nothing leaves the machine. WRITE_GOLDEN=1 writes the fixture.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { firecrawlServer } from "./fixtures/fake-firecrawl.mjs";
import { resetFauxExa } from "./fixtures/faux-exa.mjs";
import { toolLedger } from "./support.mjs";

const { searchFor, webSearchTool } = await import("../dist/web-search.js");
const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
const { bookedIn } = await import("../dist/paid-calls.js");
const { FAUX_FIRECRAWL_ENV } = await import("../dist/web-run.js");

const GOLDEN = new URL("./fixtures/web-search-input-pins.golden.json", import.meta.url);
const fixture = (name) => new URL(`./fixtures/${name}`, import.meta.url).pathname;
const OBJECTIVE = "Where Widgets, Inc. is registered";

/** A run's tool environment under --faux, web_search on keyless Firecrawl at `url`, keyless Exa behind it. */
const runEnv = (url) => ({ AGENTRUN_SERVE_FAUX: "1", AGENTRUN_SERVE_FAUX_WEB: fixture("faux-web.mjs"), AGENTRUN_SERVE_FAUX_EXA: fixture("faux-exa.mjs"), [TOOL_PLANE_ENV]: JSON.stringify({ web_search: "firecrawl-keyless" }), [FAUX_FIRECRAWL_ENV]: url });

/** What `fn` gave and the web lines the server wrote meanwhile. */
async function withLines(fn) {
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => (lines.push(String(chunk)), typeof rest.at(-1) === "function" && rest.at(-1)(), true);
  try {
    const answer = await fn();
    return { answer, lines: lines.join("").split("\n").filter((line) => / event=web_/.test(line)).map((line) => line.replace(/^.*? event=web_/, "event=web_")) };
  } finally {
    process.stderr.write = write;
  }
}

/** One call of a run's web_search tool with `args`, as a run's tool call makes it: what the model reads, and whether it
 *  is an error. */
async function toolCall(env, args) {
  const ledger = await toolLedger();
  const paid = { admit: (request) => ledger.admit(request), settle: (id, usd, options) => ledger.settle(id, usd, options) };
  return withLines(() => bookedIn({ call: "pin-call", paid }, async () => {
    const result = await webSearchTool(env).execute(args, { callId: "pin-call" }, {});
    return { text: result.output[0].text, isError: Boolean(result.isError) };
  }));
}

/** One call node's search with `args`: the Search it answers. */
async function nodeCall(env, args) {
  const ledger = await toolLedger();
  const paid = { admit: (request) => ledger.admit(request), settle: (id, usd, options) => ledger.settle(id, usd, options) };
  return withLines(() => bookedIn({ call: "pin-call", paid }, () => searchFor(env, args)));
}

test("serve's web_search answers and logs as fixtures/web-search-input-pins.golden.json holds for each shape of its arguments", async (t) => {
  const answering = await firecrawlServer(t);
  const cases = [
    ["the tool: an objective alone", toolCall, { objective: OBJECTIVE }],
    ["the tool: an objective, queries and n", toolCall, { objective: OBJECTIVE, queries: ["widgets delaware", "widgets inc registered agent"], n: 2 }],
    ["the tool: the deprecated query alone", toolCall, { query: "widgets delaware" }],
    ["the tool: the deprecated query beside an objective", toolCall, { objective: OBJECTIVE, query: "widgets delaware" }],
    ["the tool: a blank objective", toolCall, { objective: "   ", queries: ["widgets"] }],
    ["the tool: no arguments", toolCall, {}],
    ["a call node: the deprecated query alone", nodeCall, { query: "widgets delaware", n: 2 }],
    ["a call node: an objective and queries", nodeCall, { objective: OBJECTIVE, queries: ["widgets delaware"] }],
  ];
  const got = {};
  for (const [name, call, args] of cases) {
    resetFauxExa();
    got[name] = await call(runEnv(answering.url), args);
  }
  if (process.env.WRITE_GOLDEN === "1") writeFileSync(GOLDEN, `${JSON.stringify(got, null, 1)}\n`);
  const golden = JSON.parse(readFileSync(GOLDEN, "utf8"));
  assert.deepEqual(Object.keys(got), Object.keys(golden));
  for (const name of Object.keys(golden)) assert.deepEqual(got[name], golden[name], name);
});
