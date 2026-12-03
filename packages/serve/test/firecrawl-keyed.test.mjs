// Firecrawl on the server's key, the first provider web_search's and web_fetch's `auto` asks: a server holding
// FIRECRAWL_API_KEY resolves both web tools to it, ahead of a Parallel key, and a run's Web reads the key from the
// environment its claim hands it, searches through /v2/search and reads a page through /v2/scrape, each one paid step
// booked on the run's ledger as Firecrawl's. Firecrawl is the faux module (fixtures/faux-firecrawl-keyed.mjs), the
// network a table (fixtures/fake-network.mjs): no socket leaves the machine, and the key is a canary.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { bookedIn } from "../dist/paid-calls.js";
import { planeFor, TOOL_PLANE_ENV } from "../dist/tool-plane.js";
import { fetchFor } from "../dist/web-fetch.js";
import { FAUX_FIRECRAWL_KEYED_ENV, ordersOf } from "../dist/web-run.js";
import { webSearchTool } from "../dist/web-search.js";
import { CANARY } from "./fixtures/faux-firecrawl-keyed.mjs";
import { network } from "./fixtures/fake-network.mjs";
import { FAUX, follow, scratch, serve, withEnv } from "./support.mjs";

const FAKE = new URL("./fixtures/faux-firecrawl-keyed.mjs", import.meta.url).pathname;
const PUBLIC = "http://public.example/";
/** The run's network under faux (fixtures/faux-web.mjs): public.example resolves to a public address, so the guard lets
 *  Firecrawl read it. */
const FAUX_WEB = new URL("./fixtures/faux-web.mjs", import.meta.url).pathname;

/** A run's env as its claim hands it on a server holding Firecrawl's key (and `extra`): its plane as the server resolves
 *  it, the key, and the fake in Firecrawl's place; and the calls the fake filed so far. */
async function keyedRun(t, extra = {}) {
  const calls = join(await scratch(t), "firecrawl.jsonl");
  withEnv(t, { AGENTRUN_TEST_FAUX_FIRECRAWL_CALLS: calls });
  const server = { FIRECRAWL_API_KEY: CANARY, ...extra };
  const plane = planeFor(server, { tools: ["web_search", "web_fetch"] }, {});
  const env = { [TOOL_PLANE_ENV]: JSON.stringify(plane), AGENTRUN_SERVE_FAUX: FAUX, [FAUX_FIRECRAWL_KEYED_ENV]: FAKE, FIRECRAWL_API_KEY: CANARY };
  const filed = async () => (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { plane, env, filed };
}

/** A ledger that admits every paid step and keeps what it was asked and what each was settled with. */
function ledger() {
  const admitted = [];
  const settled = [];
  return { admitted, settled, booked: { call: "call-1", paid: { admit: async (request) => void admitted.push(request), settle: async (...args) => void settled.push(args) } } };
}

test("a server holding Firecrawl's key resolves both web tools to it, ahead of Parallel's; the run's Web asks Firecrawl on its key alone for search, Firecrawl then the guarded direct fetch for fetch", async (t) => {
  const { plane, env } = await keyedRun(t, { PARALLEL_API_KEY: "not-a-secret" });
  assert.deepEqual(plane, { web_search: "firecrawl", web_fetch: "firecrawl" });
  assert.deepEqual(ordersOf(env), { search: ["firecrawl"], fetch: ["firecrawl", "direct"] });
});

test("web_search on Firecrawl's key: one /v2/search on the key, its results in the one search shape, booked on the run's ledger as Firecrawl's", async (t) => {
  const { env, filed } = await keyedRun(t);
  const { admitted, booked } = ledger();
  const tool = webSearchTool(env);
  const result = await bookedIn(booked, () => tool.execute({ query: "widgets" }, { callId: "call-1" }, {}));
  const found = JSON.parse(result.output[0].text.split("\n")[0]);
  assert.equal(found.provider, "firecrawl");
  assert.deepEqual(found.results.map((hit) => hit.url), ["https://first.example/widgets", "https://second.example/gadgets"]);
  const calls = await filed();
  assert.deepEqual(calls.map((call) => [call.path, call.authorized]), [["/v2/search", true]], "one search, on the key");
  assert.equal(calls[0].body.query, "widgets");
  assert.equal(admitted.length, 1, `one paid step: ${JSON.stringify(admitted)}`);
  assert.equal(admitted[0].chargedBy, "firecrawl", JSON.stringify(admitted[0]));
  assert.ok(!JSON.stringify(result).includes(CANARY), "the key never reaches the model");
});

test("web_fetch on Firecrawl's key: one /v2/scrape of the URL asked, the page its markdown, via firecrawl, nothing dialled directly", async (t) => {
  const { env, filed } = await keyedRun(t);
  const { admitted, settled, booked } = ledger();
  const net = network();
  const page = await bookedIn(booked, () => fetchFor(env, PUBLIC, net));
  assert.equal(page.via, "firecrawl");
  assert.equal(page.ok, true);
  assert.match(page.text, /Read by keyed Firecrawl/);
  const calls = await filed();
  assert.deepEqual(calls.map((call) => [call.path, call.authorized, call.body.url]), [["/v2/scrape", true, PUBLIC]]);
  assert.deepEqual(net.dialled, [], "the guard checked the URL without dialling it");
  assert.equal(admitted.length, 1, `one paid step: ${JSON.stringify(admitted)}`);
  assert.equal(admitted[0].chargedBy, "firecrawl");
  assert.ok(JSON.stringify(settled).includes("0.00099"), `settled at the 1 credit Firecrawl reported, never the PDF pages held: ${JSON.stringify(settled)}`);
});

test("a server run with Firecrawl's key saved in Settings → API Keys: the save is checked with Firecrawl's free call, both web tools resolve to it, and a run's search and page read go to Firecrawl on the key, each booked as Firecrawl's", { timeout: 60_000 }, async (t) => {
  const calls = join(await scratch(t), "firecrawl.jsonl");
  withEnv(t, { AGENTRUN_TEST_FAUX_FIRECRAWL_CALLS: calls }, ["FIRECRAWL_API_KEY", "PARALLEL_API_KEY"]);
  const filed = async () => (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const { api } = await serve(t, { fauxFirecrawlKeyed: FAKE, fauxWeb: FAUX_WEB });
  assert.equal((await api("PUT", "/settings/tool-keys/firecrawl", { values: { FIRECRAWL_API_KEY: CANARY } })).status, 204);
  const tools = (await api("GET", "/capabilities")).body.tools.filter((tool) => tool.name === "web_search" || tool.name === "web_fetch");
  assert.deepEqual(tools.map((tool) => [tool.name, tool.key, tool.resolves.pi]), [["web_fetch", "firecrawl", "firecrawl"], ["web_search", "firecrawl", "firecrawl"]]);
  assert.equal((await api("POST", "/agents", { definition: { id: "keyed", name: "keyed", instructions: "Research.", tools: ["web_search", "web_fetch", "write"] } })).status, 201);
  const started = await api("POST", "/agents/keyed/runs", { input: { content: "Research widgets on the web and write report.md." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const { rows } = await follow(api, started.body.run_id, ["completed"]);
  assert.deepEqual((await filed()).map((call) => [call.path, call.authorized]), [["/v2/team/credit-usage", true], ["/v2/search", true], ["/v2/scrape", true]], JSON.stringify(rows.filter((row) => row.tool_name === "web_fetch").map((row) => [row.kind, row.tool_input_preview, row.tool_result_preview])));
  const costs = rows.filter((row) => row.kind === "phase" && row.summary.startsWith("Tool cost")).map((row) => [row.tool_name, /^Tool cost: firecrawl charged /.test(row.summary)]);
  assert.deepEqual(costs, [["web_search", true], ["web_fetch", true]], JSON.stringify(rows.filter((row) => row.kind === "phase").map((row) => row.summary)));
  assert.ok(!JSON.stringify(rows).includes(CANARY), "the key never reaches the run's rows");
});

test("a web tool's key row in capabilities follows its provider: Firecrawl's on auto with no key or with Firecrawl's, Parallel's where Parallel is resolved or picked, so a missing key links the row that fixes it", async (t) => {
  const keyRows = async (api) => (await api("GET", "/capabilities")).body.tools.filter((tool) => tool.name === "web_search" || tool.name === "web_fetch").map((tool) => [tool.name, tool.key, tool.missing ?? null]);
  withEnv(t, {}, ["FIRECRAWL_API_KEY", "PARALLEL_API_KEY"]);
  const none = await serve(t);
  assert.deepEqual(await keyRows(none.api), [["web_fetch", "firecrawl", null], ["web_search", "firecrawl", null]], "auto, no key: Firecrawl's, the key auto asks for first");
  assert.equal((await none.api("PUT", "/settings/tools", { web_search: { provider: "parallel" }, web_fetch: { provider: "parallel" } })).status, 200);
  assert.deepEqual(await keyRows(none.api), [["web_fetch", "parallel", ["PARALLEL_API_KEY"]], ["web_search", "parallel", ["PARALLEL_API_KEY"]]], "Parallel picked with no key: its own row, beside its missing key");
  await none.close();
  withEnv(t, { PARALLEL_API_KEY: "not-a-secret" }, ["FIRECRAWL_API_KEY"]);
  const parallel = await serve(t);
  assert.deepEqual(await keyRows(parallel.api), [["web_fetch", "parallel", null], ["web_search", "parallel", null]], "auto on Parallel's key: Parallel's row");
  await parallel.close();
  withEnv(t, { PARALLEL_API_KEY: "not-a-secret", FIRECRAWL_API_KEY: "not-a-secret" });
  const both = await serve(t);
  assert.deepEqual(await keyRows(both.api), [["web_fetch", "firecrawl", null], ["web_search", "firecrawl", null]], "auto on both keys: Firecrawl's, the one used");
});
