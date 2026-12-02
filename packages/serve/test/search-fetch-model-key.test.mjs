// web_search and web_fetch on every harness with only a model key. claude-agent and codex each run a revision that
// names both: the search is native on each (the harness's own, on the faux harness here, so its adapter is seen opened
// with it; pi's native search, its one request to the model provider's hosted search, is native-search-runner.test.mjs'
// and runner-pi-native-search.test.mjs'); keyless Exa (a fake MCP server) where there is no native search, the
// fetch is the kernel's guarded fetch (the fake network), and each run writes report.md citing the page. Then the
// server picks Parallel (its key held by the server all along), and the next runs search and fetch through the fake
// Parallel. A pi run whose model goes through a gateway searches keyless Exa (a fake MCP server). Capabilities say what
// each resolves to throughout. No socket leaves this machine and no real key is used.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { CANARY as PARALLEL_CANARY } from "./fixtures/faux-parallel.mjs";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";
import { firecrawlServer } from "./fixtures/fake-firecrawl.mjs";
import { forgetHolds } from "../dist/web-holds.js";

// Each case starts as on a server just started: no keyless hold a case before it met (web-holds.ts).
beforeEach(() => forgetHolds());

/** A run of web_search, web_fetch and write is not offered the host's search, call-by-name or script tools (offersMetaTools). */

const fixture = (name) => new URL(`./fixtures/${name}`, import.meta.url).pathname;
const FAUX = { harnessTable: fauxTable(fixture("faux-harness.mjs")), fauxWeb: fixture("faux-web.mjs"), fauxParallel: fixture("faux-parallel.mjs"), fauxExa: fixture("faux-exa.mjs") };
// OpenCode has no native search: picked, it is unavailable there; on auto it takes auto's order, the server's Parallel key in it.
const NATIVE = { pi: "native", "claude-agent": "native", codex: "native", opencode: "unavailable: no native search for opencode, whose model requests carry no provider-hosted tool" };
/** On auto: auto's Firecrawl-led order on every harness, the server's Parallel key in it (behind keyless Firecrawl, which
 *  --faux leaves out with no fake named); a native search is an explicit pick. */
const AUTO_KEYED = { pi: "firecrawl", "claude-agent": "firecrawl", codex: "firecrawl", opencode: "firecrawl" };
const each = (value) => ({ pi: value, "claude-agent": value, codex: value, opencode: value });

/** The environment of test `t` (model keys only, unless `extra` says more), and the lines each fake files. */
async function setting(t, extra = {}) {
  const dir = await scratch(t);
  const files = { parallel: join(dir, "parallel.jsonl"), exa: join(dir, "exa.jsonl"), opened: join(dir, "opened.jsonl"), web: join(dir, "dialled.txt") };
  withEnv(t, {
    ANTHROPIC_API_KEY: "not-a-secret", OPENAI_API_KEY: "not-a-secret", AGENT_MODEL: "anthropic/claude-sonnet-5-5",
    AGENTRUN_TEST_FAUX_PARALLEL_CALLS: files.parallel, AGENTRUN_TEST_FAUX_EXA_CALLS: files.exa,
    AGENTRUN_TEST_FAUX_HARNESS_OPENED: files.opened, FAUX_WEB_LOG: files.web, ...extra,
  }, ["PARALLEL_API_KEY", "AGENT_MODEL_BASE_URL", "AGENTRUN_TEST_FAUX_EXA", "AGENTRUN_TEST_FAUX_PARALLEL_SEARCH", "AGENTRUN_TEST_FAUX_PARALLEL_EXTRACT"]);
  const lines = async (file) => (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean);
  const json = async (file) => (await lines(file)).map((line) => JSON.parse(line));
  return { seen: async () => ({ parallel: await json(files.parallel), exa: await json(files.exa), opened: await json(files.opened), dialled: await lines(files.web) }) };
}

// The web tools'; the browser's own pick is browser-pick.test.mjs'.
const resolves = async (api) => Object.fromEntries((await api("GET", "/capabilities")).body.tools.filter((tool) => tool.resolves && tool.name !== "browser").map((tool) => [tool.name, tool.resolves]));

/** Runs agent `id` (made from `definition`) to its end: its tool results, its usage row and its report.md. */
async function research(api, id, definition, fields = {}, until = ["completed"]) {
  assert.equal((await api("POST", "/agents", agent(id, { tools: ["web_search", "web_fetch", "write"], ...definition }))).status, 201);
  const started = await api("POST", `/agents/${id}/runs`, { input: { content: "Research widgets on the web and write report.md." }, ...fields });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const { rows } = await follow(api, started.body.run_id, until, { deadlineMs: 55_000 });
  const results = Object.fromEntries(rows.filter((row) => row.kind === "tool_result").map((row) => [row.tool_name, row.tool_result_preview]));
  const report = await api("GET", `/runs/${started.body.run_id}/files/report.md`);
  return { runId: started.body.run_id, results, rows, usage: rows.findLast((row) => row.kind === "usage")?.usage, report: report.body };
}
/** What a search answers when Exa's free limit holds after its one retry: our words, never Exa's fix. */
const RATE_LIMITED = "Free web search is rate-limited right now. Try again in a minute; add the free Parallel Search server in Settings → MCP servers and grant the agent its web_search; or add a Parallel key in Settings → API Keys to search with a key.";
const EXA_FIX = /exa\.ai|Fix:|MCP URL|exaApiKey|free MCP rate limit/;
const HARNESS_RESEARCH = "Research widgets on the web, read http://public.example/ and write report.md.";
/** The page HARNESS_RESEARCH reads, as the fake web logs a direct dial of it. */
const PAGE = "http://public.example/";

// pi's native search is left to native-search-runner.test.mjs and runner-pi-native-search.test.mjs: on the runner it
// goes through the session's model route, which under --faux is the faux model, with no hosted search to answer it.
test("with only model keys: native search on claude-agent and codex, and auto's fetch through Parallel on the server's key, each run's report citing the page; then Parallel picked, the next runs go through Parallel", { timeout: 180_000 }, async (t) => {
  const { seen } = await setting(t, { PARALLEL_API_KEY: PARALLEL_CANARY });
  const { api } = await serve(t, FAUX);
  assert.deepEqual(await resolves(api), { web_search: AUTO_KEYED, web_fetch: each("firecrawl") }, "auto's order on every harness for both, Parallel in it (a native search an explicit pick)");
  assert.deepEqual((await api("PUT", "/settings/tools", { web_search: { provider: "native" } })).status, 200);
  assert.deepEqual(await resolves(api), { web_search: NATIVE, web_fetch: each("firecrawl") }, "native picked: each harness's own, Claude's among them; Parallel's key held for the fetch alone");
  assert.equal((await api("GET", "/capabilities")).body.features.tool_permissions, true);

  // claude-agent and codex: each its own search, on the adapter it was opened with, and no web_search host tool.
  for (const [harness, option, tools] of [["claude-agent", { webSearch: true, webSearchAllowance: 200_000 }, ["web_fetch", "write", "codemode"]], ["codex", { webSearch: "live" }, ["web_fetch", "write"]]]) {
    const before = (await seen()).opened.length;
    const run = await research(api, `on-${harness}`, { harness, instructions: HARNESS_RESEARCH });
    const opened = (await seen()).opened.slice(before);
    assert.deepEqual(opened.filter((line) => line.harness), [{ harness, options: option }], `${harness}: the options its adapter was opened with`);
    assert.deepEqual(opened.filter((line) => line.tools).map((line) => line.tools), [tools], `${harness}: its host tools`);
    assert.deepEqual(Object.keys(run.results).sort(), ["web_fetch", "write"], `${harness}: its fetch and its write ran as host tools, its search inside the harness`);
    assert.match(run.results.web_fetch, /"via":"parallel"/, `${harness}: web_fetch on auto, through Parallel on the server's key`);
    assert.match(run.report, /Public page, http:\/\/public\.example\//);
  }
  assert.deepEqual((await seen()).exa, [], "no keyless Exa: every harness here searches natively");
  let calls = await seen();
  assert.deepEqual(calls.dialled, [], "no fetch reached the page directly: Parallel read it");
  assert.deepEqual(calls.parallel.map((call) => [call.path, call.authorized]), [["/v1/extract", true], ["/v1/extract", true]], "only the fetches reached Parallel, on its key: the searches were native");

  // Parallel picked on the server: capabilities say so at once, and the next runs search and fetch through it.
  const put = await api("PUT", "/settings/tools", { web_search: { provider: "parallel" }, web_fetch: { provider: "parallel" } });
  assert.deepEqual([put.status, put.body], [200, { web_search: { provider: "parallel" }, web_fetch: { provider: "parallel" }, browser: { provider: "auto" } }]);
  assert.deepEqual(await resolves(api), { web_search: each("parallel"), web_fetch: each("parallel") });
  const viaParallel = await research(api, "pi-parallel", {});
  assert.match(viaParallel.results.web_search, /^\{"provider":"parallel","objective":"widgets","queries":\["widgets"\],"results":\[\{"url":"https:\/\/registry\.example\/widgets"/, "Parallel's results, in the one shape");
  assert.match(viaParallel.results.web_fetch, /"title":"Read by Parallel".*"via":"parallel"/s);
  for (const harness of ["claude-agent", "codex"]) {
    const before = (await seen()).opened.length;
    const run = await research(api, `parallel-${harness}`, { harness, instructions: HARNESS_RESEARCH });
    const opened = (await seen()).opened.slice(before);
    assert.deepEqual(opened.filter((line) => line.harness), [{ harness, options: {} }], `${harness}: its own search off`);
    assert.deepEqual(opened.filter((line) => line.tools).map((line) => line.tools), [["web_search", "web_fetch", "write", ...(harness === "codex" ? [] : ["codemode"])]], `${harness}: web_search a host tool`);
    assert.match(run.results.web_fetch, /"via":"parallel"/);
  }
  calls = await seen();
  assert.deepEqual(calls.parallel.map((call) => [call.path, call.authorized]), [["/v1/extract", true], ["/v1/extract", true], ["/v1/search", true], ["/v1/extract", true], ["/v1/search", true], ["/v1/extract", true], ["/v1/search", true], ["/v1/extract", true]], "each run on the key the server handed it");
  assert.equal(calls.dialled.length, 0, "no direct fetch in any run");
});

test("a pi run on keyless Exa past its free limit: Exa is asked once more and its results answer; past it again, the model and the timeline read our words, never Exa's fix", { timeout: 90_000 }, async (t) => {
  const { seen } = await setting(t, { AGENT_MODEL_BASE_URL: "https://gateway.example/v1", AGENTRUN_TEST_FAUX_EXA: "limited,ok" });
  const { api } = await serve(t, FAUX);
  const retried = await research(api, "limited-once", {});
  assert.match(retried.results.web_search, /^\{"provider":"exa-keyless","objective":"widgets","queries":\["widgets"\],"results":\[\{"url":"http:\/\/public\.example\/"/);
  assert.equal((await seen()).exa.filter((call) => call.method === "tools/call").length, 2, "Exa's notice, then the one more search");

  process.env.AGENTRUN_TEST_FAUX_EXA = "limited";
  const limited = await research(api, "limited-twice", {});
  const row = limited.rows.find((entry) => entry.kind === "tool_result" && entry.tool_name === "web_search");
  assert.deepEqual([row.tool_status, row.tool_result_preview], ["failed", JSON.stringify({ error: RATE_LIMITED })], "the model reads our words, as {error}");
  assert.equal(row.summary, `Searched the web for "widgets": failed: ${RATE_LIMITED}`);
  for (const entry of limited.rows) assert.doesNotMatch(JSON.stringify(entry), EXA_FIX, `row ${entry.id} holds none of Exa's fix`);
  assert.equal((await seen()).exa.filter((call) => call.method === "tools/call").length, 4, "two searches each run, no more");
  assert.deepEqual((await seen()).parallel, [], "no Parallel key here, so nothing else is searched");
});

test("with a Parallel key saved on Tool keys, auto's order reaches Parallel behind keyless Firecrawl (left out under --faux with no fake): a pi run behind a gateway searches through Parallel and is billed its fee, keyless Exa never asked; an agent that picked exa-keyless still searches keyless", { timeout: 90_000 }, async (t) => {
  const { seen } = await setting(t, { AGENT_MODEL_BASE_URL: "https://gateway.example/v1", AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const { api } = await serve(t, FAUX);
  assert.deepEqual((await resolves(api)).web_search, each("firecrawl"), "no key yet: auto's order, keyless Firecrawl first");
  assert.equal((await api("PUT", "/settings/tool-keys/parallel", { values: { PARALLEL_API_KEY: PARALLEL_CANARY } })).status, 204);
  const checked = (await seen()).parallel.length; // the save checks the key against Parallel first (#1508): the run's requests are the ones after
  assert.deepEqual((await resolves(api)).web_search, each("firecrawl"), "the saved key, with no restart: auto's order holds Parallel before keyless Exa, on claude-agent too");
  assert.match((await api("GET", "/capabilities")).body.tools.find((tool) => tool.name === "web_search").why.pi, /then Parallel on your Parallel key \(saved\)/, "its why names the saved key");
  assert.deepEqual((await resolves(api)).web_fetch, each("firecrawl"), "web_fetch on auto: the same order, Parallel in it, on the saved key");
  const run = await research(api, "auto-parallel", {});
  assert.match(run.results.web_search, /^\{"provider":"parallel","objective":"widgets","queries":\["widgets"\],"results":\[\{"url":"https:\/\/registry\.example\/widgets"/);
  assert.deepEqual(run.rows.filter((row) => row.kind === "phase" && row.tool_name === "web_search").map((row) => row.summary), ["Tool cost: parallel charged $0.0010 for web_search"], "its fee booked");
  let calls = await seen();
  assert.deepEqual([calls.parallel.slice(checked).map((call) => [call.path, call.authorized]), calls.exa], [[["/v1/search", true], ["/v1/extract", true]], []], "Parallel on the saved key, its search and its fetch's extract; Exa never asked");
  const keyless = await research(api, "picked-exa", { tool_settings: { web_search: { provider: "exa-keyless" } } });
  assert.match(keyless.results.web_search, /^\{"provider":"exa-keyless"/, "a pick of exa-keyless is keyless, the key held or not");
  calls = await seen();
  assert.deepEqual([calls.parallel.slice(checked + 2).map((call) => call.path), calls.exa.filter((call) => call.method === "tools/call").length], [["/v1/extract"], 1], "its search on keyless Exa; its fetch on auto, Parallel's extract");
});

test("a capped pi run whose search is Parallel (picked: Parallel alone), under a cap just short of one search's price, is refused in the cap's words before anything is sent: no request reaches Parallel, and none goes to keyless Exa in its place", { timeout: 90_000 }, async (t) => {
  const { seen } = await setting(t, { AGENT_MODEL_BASE_URL: "https://gateway.example/v1", AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const { api } = await serve(t, FAUX);
  assert.equal((await api("PUT", "/settings/tool-keys/parallel", { values: { PARALLEL_API_KEY: PARALLEL_CANARY } })).status, 204);
  const checked = (await seen()).parallel.length; // the save checks the key against Parallel first (#1508): the run's requests are the ones after
  // Refused for room, the run pauses at its cap (paid-pause.test.mjs), the search's figures its pending ones.
  // Picked, Parallel is the search's whole order. Under auto it is behind keyless Firecrawl with keyless Exa after it, so a
  // cap that refuses Parallel there leaves the search to the free provider after it.
  const run = await research(api, "auto-capped", { tool_settings: { web_search: { provider: "parallel" } } }, { max_cost_usd: 0.0009 }, ["input_required", "completed"]);
  const paused = (await api("GET", `/runs/${run.runId}`)).body;
  assert.deepEqual([paused.status, paused.state, paused.pending?.kind, paused.pending?.needs_usd], ["input_required", "waiting", "budget", 0.001], JSON.stringify(paused));
  assert.equal(run.results.web_search, JSON.stringify({ error: "spend_cap_reached: Not sent: this run has spent $0 of its $0.0009 cap, and the next step, Parallel's search, could cost up to $0.001 (Parallel's list price for a fast search). Raise the cap to at least $0.01 to continue." }));
  const calls = await seen();
  assert.deepEqual([calls.parallel.slice(checked), calls.exa], [[], []], "nothing sent to Parallel, nor to Exa instead");
});

test("a capped claude-agent run on auto never sends Claude's own search: it resolves to auto's order, searching through Parallel where the server holds the key, else keyless Exa, and its adapter is opened with no WebSearch, web_search a host tool", { timeout: 120_000 }, async (t) => {
  // A server whose environment holds Parallel's key, then one whose holds none (a server reads its environment as it starts).
  for (const [id, keyed] of [["capped-claude-keyed", true], ["capped-claude-keyless", false]]) {
    const { seen } = await setting(t, keyed ? { PARALLEL_API_KEY: PARALLEL_CANARY } : {});
    const { api, store } = await serve(t, FAUX);
    const run = await research(api, id, { harness: "claude-agent", instructions: HARNESS_RESEARCH }, { max_cost_usd: 1 });
    const calls = await seen();
    assert.deepEqual(calls.opened.filter((line) => line.harness), [{ harness: "claude-agent", options: {} }], `${id}: no WebSearch on the adapter`);
    assert.deepEqual(calls.opened.filter((line) => line.tools).map((line) => line.tools), [["web_search", "web_fetch", "write", "codemode"]], `${id}: web_search a host tool`);
    // The run's resolved plane, as its start wrote it on the run's launch in the store (the runner reads it at the claim).
    assert.equal((await store.runs.launch(run.runId))?.body?.plane?.web_search, "firecrawl");
    // Keyless Firecrawl's fake is not named here, so under --faux it is never asked: keyless Exa behind it answers.
    assert.match(run.results.web_search, keyed ? /^\{"provider":"parallel"/ : /^\{"provider":"exa-keyless"/);
    assert.deepEqual([calls.parallel.map((call) => call.path), calls.exa.filter((call) => call.method === "tools/call").length], keyed ? [["/v1/search", "/v1/extract"], 0] : [[], 1], `${id}: one search, on its provider, and keyed, the fetch's extract on Parallel`);
  }
});

test("a pi run whose model goes through a gateway searches keyless Exa, as claude-agent on auto does; a pick of Parallel without its key is unavailable, and refused", { timeout: 60_000 }, async (t) => {
  const { seen } = await setting(t, { AGENT_MODEL_BASE_URL: "https://gateway.example/v1" });
  const { api } = await serve(t, FAUX);
  assert.deepEqual((await resolves(api)).web_search, each("firecrawl"));
  // Keyless Firecrawl's fake is not named here, so under --faux it is never asked: keyless Exa behind it answers.
  const run = await research(api, "gateway-pi", {});
  assert.match(run.results.web_search, /^\{"provider":"exa-keyless","objective":"widgets","queries":\["widgets"\],"results":\[\{"url":"http:\/\/public\.example\/","title":"Public page","snippet":"The answer is forty-two\. See the registry for more\.","published":"2026-10-01T00:00:00.000Z"\},\{"url":"https:\/\/result\.example\/2","title":"Result 2 for widgets","snippet":"Excerpt 2\."\}\]\}\nCite the URL of each result you rely on\.$/);
  assert.match(run.report, /Public page, http:\/\/public\.example\//);
  const exa = (await seen()).exa;
  assert.deepEqual(exa.map((call) => [call.method, call.session, call.keyed]), [["initialize", null, false], ["notifications/initialized", "sess-faux-exa-1", false], ["tools/call", "sess-faux-exa-1", false]], "one MCP exchange, no key");
  assert.deepEqual([exa[2].url, exa[2].tool, exa[2].arguments], ["https://mcp.exa.ai/mcp", "web_search_exa", { query: "widgets", numResults: 2 }]);

  assert.equal((await api("PUT", "/settings/tools", { web_search: { provider: "parallel" } })).status, 200);
  assert.deepEqual((await resolves(api)).web_search, each("unavailable: parallel picked, no PARALLEL_API_KEY"));
  const refused = await api("POST", "/agents/gateway-pi/runs", { input: { content: "Research widgets on the web and write report.md." } });
  assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.details?.missing], [409, "agent_not_runnable", { web_search: ["PARALLEL_API_KEY"] }]);
  assert.match(refused.body.error.message, /web_search\ does\ not\ run\ here\ on\ pi:\ parallel\ is\ picked,\ and\ it\ needs\ a\ Parallel\ key:\ save\ one\ in\ Settings\ →\ API\ Keys\ \(or\ set\ PARALLEL_API_KEY\ where\ the\ server\ starts\)/);
});

test("a pi run with no key behind a gateway searches and reads through keyless Firecrawl (the server's fake, handed to the run): no key sent, keyless Exa never asked, the page never fetched directly", { timeout: 60_000 }, async (t) => {
  const { seen } = await setting(t, { AGENT_MODEL_BASE_URL: "https://gateway.example/v1" });
  const firecrawl = await firecrawlServer(t);
  const { api } = await serve(t, { ...FAUX, fauxFirecrawl: firecrawl.url });
  assert.deepEqual(await resolves(api), { web_search: each("firecrawl"), web_fetch: each("firecrawl") });
  const run = await research(api, "firecrawl-pi", {});
  assert.match(run.results.web_search, /^\{"provider":"firecrawl-keyless","objective":"widgets","queries":\["widgets"\],"results":\[\{"url":"https:\/\/first\.example\/widgets"/);
  assert.match(run.results.web_fetch, /"via":"firecrawl-keyless"/);
  assert.match(run.report, /The answer is forty-two \(Read by Firecrawl, http:\/\/public\.example\/\)/);
  assert.deepEqual(firecrawl.toolCalls().map((call) => [call.body.params.name, call.body.params.arguments]), [["firecrawl_search", { query: "widgets", limit: 2, objective: "widgets", scrapeOptions: { formats: ["markdown"], onlyMainContent: true } }], ["firecrawl_scrape", { url: "http://public.example/", formats: ["markdown"] }]]);
  for (const { headers } of firecrawl.got) assert.equal(headers.authorization, undefined);
  const calls = await seen();
  assert.deepEqual([calls.exa, calls.dialled], [[], []], "Exa not asked, nothing dialled directly");
});

test("on a server whose web_fetch is kernel and web_search native, an agent's pick of keyless Firecrawl, keyless Exa or auto is kept on the server: its claude-agent run sends nothing to Firecrawl or Exa, its search is Claude's own and its fetch the guarded direct one", { timeout: 180_000 }, async (t) => {
  const { seen } = await setting(t);
  const firecrawl = await firecrawlServer(t);
  const { api, store } = await serve(t, { ...FAUX, fauxFirecrawl: firecrawl.url });
  assert.equal((await api("PUT", "/settings/tools", { web_search: { provider: "native" }, web_fetch: { provider: "kernel" } })).status, 200);
  const picks = [["firecrawl-keyless", "firecrawl-keyless"], ["exa-keyless", "auto"], ["auto", "firecrawl-keyless"]];
  for (const [search, fetch] of picks) {
    const id = `kept-${search}-${fetch}`;
    const before = (await seen()).opened.length;
    const run = await research(api, id, { harness: "claude-agent", instructions: HARNESS_RESEARCH, tool_settings: { web_search: { provider: search }, web_fetch: { provider: fetch } } });
    assert.deepEqual((await store.runs.launch(run.runId))?.body?.plane, { web_search: "native", web_fetch: "kernel", model: "anthropic/claude-sonnet-5-5" }, `${id}: the run's plane, kept on the server`);
    const opened = (await seen()).opened.slice(before);
    assert.doesNotMatch(run.results.web_search ?? "", /keyless/, `${id}: no keyless search answered`);
    assert.deepEqual(opened.filter((line) => line.harness), [{ harness: "claude-agent", options: { webSearch: true, webSearchAllowance: 200_000 } }], `${id}: opened with Claude's own search`);
    assert.match(run.results.web_fetch, /"via":"direct"/, `${id}: the guarded direct fetch`);
  }
  assert.deepEqual(firecrawl.got, [], "no request reached Firecrawl");
  const calls = await seen();
  assert.deepEqual([calls.exa, calls.dialled], [[], [PAGE, PAGE, PAGE]], "none reached Exa; each fetch dialled the page directly");
});

test("a run saved on keyless Firecrawl, followed up after the server is set to kernel for web_fetch and native for web_search: its claim follows the server's setting now, so the follow-up's fetch is the guarded direct one and nothing more reaches Firecrawl or Exa", { timeout: 120_000 }, async (t) => {
  const { seen } = await setting(t);
  const firecrawl = await firecrawlServer(t);
  const { api, store } = await serve(t, { ...FAUX, fauxFirecrawl: firecrawl.url });
  const run = await research(api, "saved-keyless", { tool_settings: { web_search: { provider: "firecrawl-keyless" }, web_fetch: { provider: "firecrawl-keyless" } } });
  assert.deepEqual((await store.runs.launch(run.runId))?.body?.plane, { web_search: "firecrawl-keyless", web_fetch: "firecrawl-keyless" }, "saved on keyless Firecrawl");
  assert.match(run.results.web_fetch, /"via":"firecrawl-keyless"/);
  const before = firecrawl.got.length;
  assert.equal((await api("PUT", "/settings/tools", { web_search: { provider: "native" }, web_fetch: { provider: "kernel" } })).status, 200);
  assert.equal((await api("POST", `/runs/${run.runId}/messages`, { content: "Fetch again." })).status, 202);
  const { rows } = await follow(api, run.runId, ["completed", "failed"], { deadlineMs: 55_000 });
  const fetched = rows.filter((row) => row.kind === "tool_result" && row.tool_name === "web_fetch").at(-1);
  assert.match(fetched.tool_result_preview, /"via":"direct"/, "the follow-up's fetch: the guarded direct one");
  assert.equal(firecrawl.got.length, before, "nothing more reached Firecrawl");
  const calls = await seen();
  assert.deepEqual([calls.exa, calls.dialled], [[], [PAGE]], "none reached Exa; the page was dialled directly, once");
});
