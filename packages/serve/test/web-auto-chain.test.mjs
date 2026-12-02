// web_search's and web_fetch's `auto` chain: Firecrawl on the server's Firecrawl key, then Parallel on the server's key,
// then keyless Firecrawl and Exa (search) or the guarded direct fetch (fetch); keyless only where no Firecrawl key is
// held. An error or hold passes the call down the chain. An explicit pick of Parallel stays Parallel: its failure is the
// answer, and nothing else is asked. Each case runs a run's Web (web-run.ts webOf) against fakes: Parallel's API
// (faux-parallel.mjs), Firecrawl's keyed API (fake-keyed.mjs) and keyless MCP endpoint (fake-firecrawl.mjs). No socket
// leaves this machine and no real key is used.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { CANARY as PARALLEL_KEY, resetFauxParallel } from "./fixtures/faux-parallel.mjs";
import { FIRECRAWL_CANARY as FIRECRAWL_KEY, FIRECRAWL_HITS, firecrawlPage, firecrawlResults, keyedServer, refused } from "../../web/test/fixtures/fake-keyed.mjs";
import { firecrawlServer } from "./fixtures/fake-firecrawl.mjs";
import { toolLedger } from "./support.mjs";

const { fetchOptions, webOf, withHeld } = await import("../dist/web-run.js");
const { claimPlane, explainCapability, explainsView, handsFirecrawl, handsParallel, NO_PARALLEL_KEY, planeFor, recheckPlane, TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
const { decisionKeysFor } = await import("../dist/decisions.js");
const { bookedIn } = await import("../dist/paid-calls.js");
const { forgetHolds, noteHold } = await import("../dist/web-holds.js");
const { claimSecrets } = await import("../dist/runner/claim-secrets.js");
const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { putSealedKey } = await import("../dist/server-keys.js");

const FAUX_PARALLEL = new URL("./fixtures/faux-parallel.mjs", import.meta.url).pathname;
const FAUX_WEB = new URL("./fixtures/faux-web.mjs", import.meta.url).pathname;
const WEB = ["web_search", "web_fetch"];

beforeEach(() => (forgetHolds(), resetFauxParallel()));

/** Sets the faux Parallel's modes (it reads them from process.env) for test `t`, restored after it. */
function parallelMode(t, { search, extract } = {}) {
  const before = { search: process.env.AGENTRUN_TEST_FAUX_PARALLEL_SEARCH, extract: process.env.AGENTRUN_TEST_FAUX_PARALLEL_EXTRACT };
  const put = (name, value) => (value === undefined ? delete process.env[name] : (process.env[name] = value));
  put("AGENTRUN_TEST_FAUX_PARALLEL_SEARCH", search);
  put("AGENTRUN_TEST_FAUX_PARALLEL_EXTRACT", extract);
  t.after(() => (put("AGENTRUN_TEST_FAUX_PARALLEL_SEARCH", before.search), put("AGENTRUN_TEST_FAUX_PARALLEL_EXTRACT", before.extract)));
}

/** A keyed Firecrawl fake: its search answers FIRECRAWL_HITS, its scrape the page, unless `answer` says otherwise. */
const keyedFirecrawl = (t, answer) => keyedServer(t, (path, body, n) => answer?.(path, body, n) ?? (path === "/v2/search" ? firecrawlResults(FIRECRAWL_HITS) : firecrawlPage(body.url, "# Read by keyed Firecrawl\n\nThe answer is forty-two.")));

/** A run's claim environment under --faux on a server holding `keys`, its plane resolved there for `settings` (auto by
 *  default), Firecrawl's keyed API at `firecrawl`'s fake, its keyless endpoint at `keyless`'s and keyless Exa at `exa`'s. */
function runEnv(keys, { settings = {}, firecrawl, keyless, exa } = {}) {
  const plane = planeFor(keys, { tools: WEB }, settings);
  return {
    plane,
    env: {
      AGENTRUN_SERVE_FAUX: "1",
      AGENTRUN_SERVE_FAUX_PARALLEL: FAUX_PARALLEL,
      AGENTRUN_SERVE_FAUX_WEB: FAUX_WEB,
      ...(firecrawl ? { AGENTRUN_SERVE_FAUX_FIRECRAWL_API: firecrawl.url } : {}),
      ...(keyless ? { AGENTRUN_SERVE_FAUX_FIRECRAWL: keyless.url } : {}),
      ...(exa ? { AGENTRUN_SERVE_FAUX_EXA: exa.url } : {}),
      ...keys,
      [TOOL_PLANE_ENV]: JSON.stringify(plane),
    },
  };
}

/** `fn` on a fresh tool ledger, as a run's call is. */
async function onLedger(fn) {
  const ledger = await toolLedger();
  return bookedIn({ call: "test-call", paid: { admit: (request) => ledger.admit(request), settle: (id, usd, options) => ledger.settle(id, usd, options) } }, fn);
}

const search = (env) => onLedger(() => webOf(env).search("widgets delaware", { n: 3 }));
const read = async (env) => onLedger(async () => webOf(env).fetch("http://public.example/", await fetchOptions(env, "AGENTRUN_SERVE_FAUX")));
const tries = (receipt) => receipt.tries.map((one) => `${one.provider}:${one.outcome}`);

const BOTH = { PARALLEL_API_KEY: PARALLEL_KEY, FIRECRAWL_API_KEY: FIRECRAWL_KEY };

test("auto's order by the keys the server holds: Firecrawl on our key, then Parallel, keyless only with no Firecrawl key; an explicit pick of Parallel keeps Parallel alone", () => {
  // Under --faux a provider with no fake is left out; these name one each, never called (destinations asks nothing).
  const fakes = { firecrawl: { url: "http://127.0.0.1:9/" }, keyless: { url: "http://127.0.0.1:9/" }, exa: { url: "http://127.0.0.1:9/" } };
  const order = (keys, settings) => {
    const { env } = runEnv(keys, { settings, ...fakes });
    const { search: s, fetch: f } = webOf(env).destinations();
    return { search: s.map((one) => one.id), fetch: f.map((one) => one.id) };
  };
  assert.deepEqual(order(BOTH), { search: ["firecrawl", "parallel"], fetch: ["firecrawl", "parallel", "direct"] }, "both keys: keyed Firecrawl, then Parallel; no keyless");
  assert.deepEqual(order({ PARALLEL_API_KEY: PARALLEL_KEY }), { search: ["parallel", "firecrawl-keyless", "exa-keyless"], fetch: ["parallel", "direct"] }, "Parallel's key alone: keyless search behind it, the direct fetch behind its extract");
  assert.deepEqual(order({ FIRECRAWL_API_KEY: FIRECRAWL_KEY }), { search: ["firecrawl"], fetch: ["firecrawl", "direct"] }, "Firecrawl's key alone: keyed Firecrawl, never keyless");
  assert.deepEqual(order({}), { search: ["firecrawl-keyless", "exa-keyless"], fetch: ["firecrawl-keyless", "direct"] }, "no key: keyless, as before");
  const picked = { web_search: { provider: "parallel" }, web_fetch: { provider: "parallel" } };
  assert.deepEqual(order(BOTH, picked), { search: ["parallel"], fetch: ["parallel", "direct"] }, "an explicit pick of Parallel: Parallel alone, Firecrawl never behind it");

  assert.deepEqual(planeFor(BOTH, { tools: WEB }, {}), { web_search: "firecrawl", web_fetch: "firecrawl", auto: ["web_search", "web_fetch"] }, "auto's plane says which tools are auto");
  assert.deepEqual(planeFor({ PARALLEL_API_KEY: PARALLEL_KEY }, { tools: WEB }, {}), { web_search: "parallel", web_fetch: "parallel", auto: ["web_search", "web_fetch"] });
  assert.deepEqual(planeFor(BOTH, { tools: WEB }, picked), { web_search: "parallel", web_fetch: "parallel" }, "a pick's plane names no auto");
  assert.deepEqual(planeFor({ FIRECRAWL_API_KEY: FIRECRAWL_KEY }, { tools: WEB }, {}), { web_search: "firecrawl", web_fetch: "firecrawl", auto: ["web_search", "web_fetch"] });
});

test("capabilities say each step of auto's chain, and an explicit pick names Parallel alone", () => {
  const why = (env, settings = {}) => {
    const view = explainsView(env, settings);
    return { search: view.web_search.why["claude-agent"], fetch: view.web_fetch.why["claude-agent"], resolves: [view.web_search.resolves["claude-agent"], view.web_fetch.resolves["claude-agent"]] };
  };
  assert.deepEqual(why(BOTH), {
    search: "Firecrawl on your Firecrawl key (server), Parallel on your Parallel key (server) behind it; Claude's own search is an explicit pick",
    fetch: "Firecrawl on your Firecrawl key (server), Parallel's extract on your Parallel key (server) behind it, the guarded direct fetch behind that. web_fetch sends each URL to Firecrawl, and to Parallel where Firecrawl fails (never a private or local one); choose kernel to fetch directly",
    resolves: ["firecrawl", "firecrawl"],
  });
  assert.deepEqual(why({ PARALLEL_API_KEY: PARALLEL_KEY }), { search: "your Parallel key (server), keyless Firecrawl and keyless Exa behind it", fetch: "Parallel's extract on your Parallel key (server), the guarded direct fetch behind it", resolves: ["parallel", "parallel"] });
  const fc = why({ FIRECRAWL_API_KEY: FIRECRAWL_KEY });
  assert.deepEqual(fc.resolves, ["firecrawl", "firecrawl"]);
  assert.equal(fc.search, "Firecrawl on your Firecrawl key (server); Claude's own search is an explicit pick");
  assert.match(fc.fetch, /^Firecrawl on your Firecrawl key \(server\), the guarded direct fetch behind it\. web_fetch sends each URL to Firecrawl/);
  assert.equal(why(BOTH, { web_search: { provider: "parallel" } }).search, "Parallel, picked in settings: your Parallel key (server)", "a pick says Parallel alone");
});

test("auto with both keys: Firecrawl on our key answers first, on the server's key; Parallel and keyless are never asked", async (t) => {
  const firecrawl = await keyedFirecrawl(t);
  const keyless = await firecrawlServer(t);
  const { env } = runEnv(BOTH, { firecrawl, keyless });
  const { answer, receipt } = await search(env);
  assert.deepEqual([receipt.provider, tries(receipt)], ["firecrawl", ["firecrawl:ok"]]);
  assert.equal(answer.results[0].url, "https://first.example/widgets");
  assert.equal(firecrawl.got[0].headers.authorization, `Bearer ${FIRECRAWL_KEY}`, "on the server's Firecrawl key");
  assert.equal(receipt.cost.usd > 0, true, "priced: Firecrawl's credits at the plan's price");
  const page = await read(env);
  assert.deepEqual([page.receipt.provider, tries(page.receipt)], ["firecrawl", ["firecrawl:ok"]]);
  assert.deepEqual([firecrawl.calls("/v2/search"), firecrawl.calls("/v2/scrape"), keyless.toolCalls().length], [1, 1, 0]);
});

test("auto: a Firecrawl 5xx passes the search to Parallel on the server's key, which answers; keyless is never asked", async (t) => {
  const firecrawl = await keyedFirecrawl(t, (path) => (path === "/v2/search" ? refused(500) : undefined));
  const keyless = await firecrawlServer(t);
  const { env } = runEnv(BOTH, { firecrawl, keyless });
  const { receipt } = await search(env);
  assert.deepEqual([receipt.provider, tries(receipt)], ["parallel", ["firecrawl:error", "parallel:ok"]]);
  assert.equal(keyless.toolCalls().length, 0, "a Firecrawl key held: keyless never asked");
});

test("auto: Firecrawl held by its rate limit passes each search to Parallel, Firecrawl not asked again while it holds", async (t) => {
  const firecrawl = await keyedFirecrawl(t, (path) => (path === "/v2/search" ? refused(429, { error: "rate limited" }, { "retry-after": "600" }) : undefined));
  const { env } = runEnv(BOTH, { firecrawl });
  const first = await search(env);
  assert.deepEqual([first.receipt.provider, tries(first.receipt)], ["parallel", ["firecrawl:error", "parallel:ok"]]);
  const second = await search(env);
  assert.deepEqual([second.receipt.provider, tries(second.receipt)], ["parallel", ["firecrawl:held", "parallel:ok"]], "held: Firecrawl unsent, Parallel answers");
  assert.equal(firecrawl.calls("/v2/search"), 1);
});

test("auto with no Firecrawl key: Parallel first, and a Parallel 5xx passes the search to keyless Firecrawl", async (t) => {
  parallelMode(t, { search: "503" });
  const keyless = await firecrawlServer(t);
  const { env } = runEnv({ PARALLEL_API_KEY: PARALLEL_KEY }, { keyless });
  const { receipt } = await search(env);
  assert.deepEqual([receipt.provider, tries(receipt)], ["firecrawl-keyless", ["parallel:error", "firecrawl-keyless:ok"]]);
  assert.equal(keyless.calls("firecrawl_search"), 1);
});

test("auto with only a Firecrawl key: search and fetch go to Firecrawl on our key, keyless never asked", async (t) => {
  const firecrawl = await keyedFirecrawl(t);
  const keyless = await firecrawlServer(t);
  const { env } = runEnv({ FIRECRAWL_API_KEY: FIRECRAWL_KEY }, { firecrawl, keyless });
  const found = await search(env);
  assert.deepEqual([found.receipt.provider, tries(found.receipt)], ["firecrawl", ["firecrawl:ok"]]);
  const page = await read(env);
  assert.equal(page.receipt.provider, "firecrawl", JSON.stringify(page.receipt.tries));
  assert.match(page.answer.text, /Read by keyed Firecrawl/);
  assert.deepEqual([firecrawl.calls("/v2/search"), firecrawl.calls("/v2/scrape"), keyless.toolCalls().length], [1, 1, 0]);
});

test("auto: a Firecrawl scrape 5xx passes the fetch to Parallel's extract", async (t) => {
  const firecrawl = await keyedFirecrawl(t, (path) => (path === "/v2/scrape" ? refused(500) : undefined));
  const { env } = runEnv(BOTH, { firecrawl });
  const { receipt } = await read(env);
  assert.equal(receipt.provider, "parallel", JSON.stringify(receipt.tries));
  assert.deepEqual(tries(receipt).slice(0, 2), ["firecrawl:error", "parallel:ok"]);
});

test("auto: Firecrawl and Parallel both failing leave no keyless search behind them while a Firecrawl key is held", async (t) => {
  parallelMode(t, { search: "500" });
  const firecrawl = await keyedFirecrawl(t, (path) => (path === "/v2/search" ? refused(502) : undefined));
  const keyless = await firecrawlServer(t);
  const { env } = runEnv(BOTH, { firecrawl, keyless });
  const { answer, receipt } = await search(env);
  assert.deepEqual(tries(receipt), ["firecrawl:error", "parallel:error"]);
  assert.ok("error" in answer, "the search fails, in words");
  assert.equal(keyless.toolCalls().length, 0);
});

test("an explicit pick of Parallel: a Parallel 5xx is the answer, a clear error, and Firecrawl is never asked", async (t) => {
  parallelMode(t, { search: "500" });
  const firecrawl = await keyedFirecrawl(t);
  const keyless = await firecrawlServer(t);
  const { env, plane } = runEnv(BOTH, { settings: { web_search: { provider: "parallel" } }, firecrawl, keyless });
  assert.deepEqual(plane.auto, ["web_fetch"], "web_search picked, web_fetch still auto");
  const { answer, receipt } = await search(env);
  assert.deepEqual(tries(receipt), ["parallel:error"]);
  assert.match(answer.error, /Parallel/);
  assert.deepEqual([firecrawl.got.length, keyless.toolCalls().length], [0, 0]);
});

test("the keys are handed only where auto's chain asks them: a run on auto gets both, one that picked Parallel gets Parallel's alone", async (t) => {
  assert.equal(handsFirecrawl({ web_search: "parallel", auto: ["web_search"] }), true);
  assert.equal(handsFirecrawl({ web_fetch: "firecrawl", auto: ["web_fetch"] }), true);
  assert.equal(handsParallel({ web_fetch: "firecrawl", auto: ["web_fetch"] }), true, "auto's Firecrawl has Parallel behind it");
  assert.equal(handsParallel({ web_fetch: "firecrawl" }), false);
  assert.equal(handsFirecrawl({ web_search: "parallel", web_fetch: "parallel" }), false, "a pick of Parallel: no Firecrawl key");
  assert.equal(handsFirecrawl({ web_search: "firecrawl-keyless", auto: ["web_search"] }), false, "keyless: no key");
  const keys = (needs) => Object.keys(decisionKeysFor(BOTH, { providers: [], parallelWeb: false, ...needs })).sort();
  assert.deepEqual(keys({ firecrawlWeb: true }), ["FIRECRAWL_API_KEY"]);
  assert.deepEqual(keys({ parallelWeb: true }), ["PARALLEL_API_KEY"]);

  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "web-auto-chain-"));
  const store = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(async () => { await store.close().catch(() => {}); rmSync(dir, { recursive: true, force: true }); });
  const seal = randomBytes(32);
  await putSealedKey(store, seal, "FIRECRAWL_API_KEY", FIRECRAWL_KEY);
  await putSealedKey(store, seal, "PARALLEL_API_KEY", PARALLEL_KEY);
  const handed = async (plane) => {
    const env = await claimSecrets({ store, sealKey: seal, env: {}, redact: { carry() {} } }, { kind: "agentic", body: { tools: WEB } }, { plane });
    return { firecrawl: env.FIRECRAWL_API_KEY === FIRECRAWL_KEY ? "the key" : "none", parallel: env.PARALLEL_API_KEY === PARALLEL_KEY ? "the key" : "none" };
  };
  assert.deepEqual(await handed({ web_search: "firecrawl", web_fetch: "firecrawl", auto: WEB }), { firecrawl: "the key", parallel: "the key" });
  assert.deepEqual(await handed({ web_search: "parallel", web_fetch: "parallel", auto: WEB }), { firecrawl: "the key", parallel: "the key" });
  assert.deepEqual(await handed({ web_search: "parallel", web_fetch: "parallel" }), { firecrawl: "none", parallel: "the key" }, "a pick of Parallel: Parallel's key alone");
});

test("a kept auto plane follows the server's keys at a later launch; a kept pick of Parallel with its key gone is unavailable, as before", () => {
  const auto = { web_search: "firecrawl", web_fetch: "firecrawl", auto: WEB };
  assert.deepEqual(recheckPlane(auto, BOTH), auto, "both keys still held: kept");
  assert.deepEqual(recheckPlane(auto, { PARALLEL_API_KEY: PARALLEL_KEY }), { web_search: "parallel", web_fetch: "parallel", auto: WEB }, "Firecrawl's key gone: auto is Parallel");
  assert.deepEqual(recheckPlane(auto, {}), { web_search: "firecrawl-keyless", web_fetch: "firecrawl-keyless" }, "no key left: keyless, whose chain is the same picked or not");
  assert.deepEqual(recheckPlane({ web_search: "parallel", auto: ["web_search"] }, { FIRECRAWL_API_KEY: FIRECRAWL_KEY }), { web_search: "firecrawl", auto: ["web_search"] }, "Parallel's key gone: auto is Firecrawl on ours");
  assert.deepEqual(recheckPlane({ web_search: "parallel" }, {}), { web_search: NO_PARALLEL_KEY }, "a pick of Parallel stays Parallel: unavailable, never something else");
  assert.equal(explainCapability("web_search", { parallelKey: false, firecrawlKey: true, browserKeys: {} }).resolves, "firecrawl");
  // A ceiling the server sets (web_fetch kernel) keeps a kept auto Firecrawl from the run, as it keeps Parallel.
  const ceiled = claimPlane({ web_fetch: "firecrawl", auto: ["web_fetch"] }, { FIRECRAWL_API_KEY: FIRECRAWL_KEY }, { tools: ["web_fetch"] }, { web_fetch: { provider: "kernel" } });
  assert.deepEqual(ceiled, { web_fetch: "kernel" }, "past the ceiling: the direct fetch, no auto chain");
});

test("capabilities' held names the holds on the chain the server's choice asks: keyless on auto with no Firecrawl key, none on auto with it or on a pick of Parallel", () => {
  const now = Date.now();
  noteHold({ provider: "firecrawl-keyless", tool: "search", kind: "rate", until: now + 60_000 }, now);
  const view = (provider, resolved) => ({ name: "web_search", provider, resolves: { pi: resolved, codex: resolved } });
  const heldOn = (tool) => (withHeld([tool], now)[0].held ?? []).map((one) => one.provider);
  assert.deepEqual(heldOn(view("auto", "parallel")), ["firecrawl-keyless"], "auto on Parallel's key alone: keyless is behind it, so its hold shows");
  assert.deepEqual(heldOn(view("auto", "firecrawl-keyless")), ["firecrawl-keyless"], "auto on no key: keyless first");
  assert.deepEqual(heldOn(view("auto", "firecrawl")), [], "auto on Firecrawl's key: keyless is never asked, so its hold does not show");
  assert.deepEqual(heldOn(view("parallel", "parallel")), [], "a pick of Parallel: Parallel alone");
});
