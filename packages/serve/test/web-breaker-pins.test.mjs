// What serve's web tools answer and log where a breaker holds a provider, held byte for byte to
// fixtures/web-breaker-pins.golden.json: a search and a fetch the server's keyless holds hold from the run's start (a
// tool's hold, the key's), a keyed search whose quota or rate limit holds the run's next call, and a fetch whose rate
// limit holds the run's next read. Each case runs on a fresh run environment (a Web of its own) with only its own holds,
// its calls in turn through one web_search and one web_fetch tool, as a run holds them (so on the run's breakers), each
// inside a call on a fresh run ledger. Every provider is a fake; nothing leaves
// the machine. A clock time or a wait's seconds in a line is held as a placeholder. WRITE_GOLDEN=1 writes the fixture.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { CANARY as PARALLEL_KEY, resetFauxParallel } from "./fixtures/faux-parallel.mjs";
import { firecrawlServer, SEARCH_HITS } from "./fixtures/fake-firecrawl.mjs";
import { resetFauxExa } from "./fixtures/faux-exa.mjs";
import { toolLedger } from "./support.mjs";

const { webSearchTool } = await import("../dist/web-search.js");
const { webFetchTool } = await import("../dist/web-fetch.js");
const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
const { bookedIn } = await import("../dist/paid-calls.js");
const { FAUX_FIRECRAWL_ENV } = await import("../dist/web-run.js");
const { forgetHolds, noteHold } = await import("../dist/web-holds.js");

const GOLDEN = new URL("./fixtures/web-breaker-pins.golden.json", import.meta.url);
const fixture = (name) => new URL(`./fixtures/${name}`, import.meta.url).pathname;
const ARGS = { objective: "Where Widgets, Inc. is registered", queries: ["widgets delaware"], n: 3 };
/** The pages the fetches read, in turn: a later fetch of the same page would be the run's cached read. */
const PAGES = ["http://public.example/long.txt", "http://public.example/notes.txt"];

/** A run's tool environment under --faux, its plane naming `plane`, with `more` laid over. */
const runEnv = (plane, more = {}) => ({ AGENTRUN_SERVE_FAUX: "1", AGENTRUN_SERVE_FAUX_WEB: fixture("faux-web.mjs"), [TOOL_PLANE_ENV]: JSON.stringify(plane), ...more });
const EXA = { AGENTRUN_SERVE_FAUX_EXA: fixture("faux-exa.mjs") };
const PARALLEL = { AGENTRUN_SERVE_FAUX_PARALLEL: fixture("faux-parallel.mjs"), PARALLEL_API_KEY: PARALLEL_KEY };

/** `line` with what the clock changes held as placeholders: a UTC time, an ISO time, a wait's seconds. */
const steady = (line) => line
  .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "<iso>")
  .replace(/\b\d\d:\d\d(:\d\d)? UTC\b/g, "<hh:mm> UTC")
  .replace(/try again in \d+ s/g, "try again in <n> s");

/** What `fn` gave and the web lines the server wrote meanwhile, each steady. */
async function withLines(fn) {
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => (lines.push(String(chunk)), typeof rest.at(-1) === "function" && rest.at(-1)(), true);
  try {
    const answer = await fn();
    return { answer: JSON.parse(steady(JSON.stringify(answer))), lines: lines.join("").split("\n").filter((line) => / event=web_/.test(line)).map((line) => steady(line.replace(/^.*? event=web_/, "event=web_"))) };
  } finally {
    process.stderr.write = write;
  }
}

/** `name` set to `value` in this process's environment while `fn` runs (deleted when undefined). */
async function withProcessEnv(name, value, fn) {
  const before = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env[name]; else process.env[name] = before;
  }
}

/** One call of `tool` (a run's web_search or web_fetch tool) with `args`, as a run's tool call makes it: what the model
 *  reads, and whether it is an error. */
async function call(tool, args) {
  const ledger = await toolLedger();
  const paid = { admit: (request) => ledger.admit(request), settle: (id, usd, options) => ledger.settle(id, usd, options) };
  return withLines(() => bookedIn({ call: "pin-call", paid }, async () => {
    const result = await tool.execute(args, { callId: "pin-call" }, {});
    return { text: result.output[0].text, isError: Boolean(result.isError) };
  }));
}

test("serve's web tools answer and log as fixtures/web-breaker-pins.golden.json holds where a breaker holds a provider", async (t) => {
  const answering = await firecrawlServer(t);
  const limited = await firecrawlServer(t, (name) => (name === "firecrawl_scrape" ? { status: 429, headers: { "retry-after": "120" } } : { content: [{ type: "text", text: JSON.stringify({ success: true, data: { web: SEARCH_HITS } }) }] }));
  const quota = (provider, tool) => () => noteHold({ provider, tool, kind: "quota", until: null });
  /** Each case: its name, the env, the holds the server keeps before the run, the Parallel fake's search mode, its calls. */
  const cases = [
    ["keyless Firecrawl's search held by the server, keyless Exa behind it", runEnv({ web_search: "firecrawl-keyless" }, { [FAUX_FIRECRAWL_ENV]: answering.url, ...EXA }), [quota("firecrawl-keyless", "search")], undefined, ["search"]],
    ["keyless Firecrawl's key held by the server, keyless Exa behind it", runEnv({ web_search: "firecrawl-keyless" }, { [FAUX_FIRECRAWL_ENV]: answering.url, ...EXA }), [quota("firecrawl-keyless", "key")], undefined, ["search"]],
    ["every keyless search held by the server", runEnv({ web_search: "firecrawl-keyless" }, { [FAUX_FIRECRAWL_ENV]: answering.url, ...EXA }), [quota("firecrawl-keyless", "search"), quota("exa-keyless", "search")], undefined, ["search", "search"]],
    ["Parallel out of quota (402), then the run's next search", runEnv({ web_search: "parallel" }, PARALLEL), [], "402", ["search", "search"]],
    ["Parallel rate-limited (429, Retry-After 30), then the run's next search", runEnv({ web_search: "parallel" }, PARALLEL), [], "429@30", ["search", "search"]],
    ["keyless Firecrawl's fetch held by the server, the direct fetch behind it", runEnv({ web_fetch: "firecrawl-keyless" }, { [FAUX_FIRECRAWL_ENV]: answering.url }), [() => noteHold({ provider: "firecrawl-keyless", tool: "fetch", kind: "rate", until: Date.now() + 600_000 })], undefined, ["fetch"]],
    ["keyless Firecrawl's read rate-limited (429, Retry-After 120), then the run's next fetch", runEnv({ web_fetch: "firecrawl-keyless" }, { [FAUX_FIRECRAWL_ENV]: limited.url }), [], undefined, ["fetch", "fetch"]],
  ];
  const got = {};
  for (const [name, env, holds, parallelMode, calls] of cases) {
    forgetHolds();
    resetFauxExa();
    resetFauxParallel();
    for (const hold of holds) hold();
    got[name] = [];
    const tools = { search: webSearchTool(env), fetch: webFetchTool(env) };
    const pages = [...PAGES];
    await withProcessEnv("AGENTRUN_TEST_FAUX_PARALLEL_SEARCH", parallelMode, async () => {
      for (const tool of calls) got[name].push({ tool, ...(await call(tools[tool], tool === "search" ? ARGS : { url: pages.shift() })) });
    });
  }
  forgetHolds();
  if (process.env.WRITE_GOLDEN === "1") writeFileSync(GOLDEN, `${JSON.stringify(got, null, 1)}\n`);
  const golden = JSON.parse(readFileSync(GOLDEN, "utf8"));
  assert.deepEqual(Object.keys(got), Object.keys(golden));
  for (const name of Object.keys(golden)) assert.deepEqual(got[name], golden[name], name);
});
