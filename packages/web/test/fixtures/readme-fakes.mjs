// What a README sample imports as `@parcha/agentrun-web` in readme-samples.test.mjs: this package's build, with createWeb
// and jevWebDecider run on fakes. Each provider's requests go to its fake (`send`), the guard resolves names and fetches
// pages from a table, and Jev's provider scores from a table, so a sample runs as written with no network and no key.
// Every search and fetch a sample makes is kept, and written as JSON to README_SAMPLE_CALLS when the process exits.
import { writeFileSync } from "node:fs";
import * as web from "../../dist/index.js";
import { answers as firecrawlAnswers, PAGE as FIRECRAWL_PAGE } from "./fake-firecrawl.mjs";
import fakeExa from "./faux-exa.mjs";
import fakeParallel from "./faux-parallel.mjs";

export * from "../../dist/index.js";

const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
/** Keyless Firecrawl's MCP endpoint as a fetch: its search and scrape answered as the endpoint answers them, a scrape
 *  naming the URL it was asked. */
async function fakeFirecrawlKeyless(_url, init = {}) {
  const body = JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body));
  if (body.method === "initialize") return json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
  if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
  const { name, arguments: args } = body.params;
  const page = { ...FIRECRAWL_PAGE, metadata: { ...FIRECRAWL_PAGE.metadata, sourceURL: args?.url } };
  return json({ jsonrpc: "2.0", id: body.id, result: name === "firecrawl_scrape" ? { content: [{ type: "text", text: JSON.stringify(page) }] } : firecrawlAnswers(name) });
}
const FAKES = { "firecrawl-keyless": fakeFirecrawlKeyless, "exa-keyless": fakeExa, parallel: fakeParallel };
/** A provider with no fake here: a sample that names one fails, saying so, rather than reaching out. */
const noFake = (id) => async () => {
  throw new Error(`readme-fakes.mjs has no fake for ${id}: add one before a README sample names it`);
};
const sendOf = () => Object.fromEntries(["parallel", "exa", "firecrawl", "firecrawl-keyless", "exa-keyless"].map((id) => [id, FAKES[id] ?? noFake(id)]));

/** Names a sample may fetch: each public, but the private addresses a guard refuses. */
const PRIVATE = { localhost: ["127.0.0.1"], "metadata.google.internal": ["169.254.169.254"] };
const lookup = async (host) => PRIVATE[host] ?? ["93.184.216.34"];
const PAGE = "<html><head><title>A public page</title></head><body><h1>A public page</h1><p>Widgets, Inc. is registered in Delaware, file 1234567.</p></body></html>";
const fetchImpl = async () => new Response(PAGE, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
/** The sample's guard on the table: its own fetch and check, given this resolver and transport. */
const tabled = (guard) => guard && {
  ...guard,
  fetch: (url, options) => guard.fetch(url, { ...options, lookup, fetchImpl }),
  check: (url, options) => guard.check(url, { ...options, lookup }),
};

export const calls = [];
process.on("exit", () => {
  if (process.env.README_SAMPLE_CALLS) writeFileSync(process.env.README_SAMPLE_CALLS, JSON.stringify(calls));
});

export function createWeb(config) {
  const made = web.createWeb({ ...config, send: { ...sendOf(), ...config?.send }, guard: tabled(config?.guard) });
  const kept = (op, call) => async (...args) => {
    const got = await call(...args);
    calls.push({ op, args, answer: got.answer, receipt: got.receipt });
    return got;
  };
  return { ...made, search: kept("search", made.search), fetch: kept("fetch", made.fetch) };
}

/** Each question's score: the later the question, the likelier (so a ranking moves the last result first). */
async function decide(request) {
  const ids = Object.keys(request.questions);
  const answers = Object.fromEntries(ids.map((id, i) => [id, { type: "noul", noul: Math.round((0.1 + (0.85 * (i + 1)) / ids.length) * 100) / 100 }]));
  return { answers, evidence: [], model: "jev-fake", usage: { input_tokens: 100, output_tokens: 4 }, cost_usd: 0.00001, cost_basis: "reported", provider_request_id: null };
}

/** The sample's jevProvider is built as the sample asks; its requests are scored here, never sent. */
export function jevWebDecider(jev) {
  if (!jev) return web.jevWebDecider(jev);
  return web.jevWebDecider({
    ...jev,
    jevProvider: (options) => {
      const real = jev.jevProvider(options);
      return { id: real.id, needs: real.needs, decide };
    },
  });
}
