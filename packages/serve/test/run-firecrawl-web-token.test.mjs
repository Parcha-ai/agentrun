// A run on keyed Firecrawl through the host's relay (web_search and web_fetch set to `firecrawl`): it carries a Firecrawl
// web token in `keys.FIRECRAWL_API_KEY`, and with FIRECRAWL_PROXY_BASE_URL set (the host's own relay) its search goes to
// `<base>/r/<route>/op/firecrawl_search`, the route the token's own and the token, unchanged, its bearer. A token of the
// run owner's own connection (fwt1) is forwarded on that account, which Firecrawl bills: the run's cap books each request
// at $0 by firecrawl, so a run whose cap is smaller than one priced search still searches. A platform token (fwp1) is
// forwarded on the host's own Firecrawl key: each request is booked under firecrawl at Firecrawl's credits, held against
// the run's cap unless the server absorbs firecrawl (AGENTRUN_ABSORBED_PROVIDERS). A key that is no web token is never
// sent to the relay. The token is in no store file, answer or log line. The relay is a local fake HTTP server; tokens are
// made at run time, never real.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { FIRECRAWL_CREDIT_USD, FIRECRAWL_SEARCH_CREDITS } from "@parcha/agentrun-web/server";
import { agent, follow, serve, withEnv } from "./support.mjs";

/** Every variable a case here sets or must find unset: no key of the machine's reaches a run. */
const CLEARED = ["FIRECRAWL_API_KEY", "PARALLEL_API_KEY", "MONID_API_KEY", "TYPESAFE_API_KEY", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY", "AGENTRUN_RUN_KEYS", "AGENTRUN_SEAL_KEY", "FIRECRAWL_PROXY_BASE_URL", "AGENTRUN_ABSORBED_PROVIDERS"];
const ENDED = ["completed", "failed", "cancelled", "input_required"];
const PATH = "/grep/agentrun/firecrawl-proxy";
const ROUTE = "c-preview-1234";
/** A web token as a host's backend mints one per turn: <kind>.<route>.<generation>.<expiry>.<job id>.<signature>, its kind
 *  fwt1 (the run owner's own Firecrawl account) or fwp1 (the host's own Firecrawl key). */
const newToken = (kind = "fwt1") => [kind, ROUTE, "3", String(Math.floor(Date.now() / 1000) + 3600), randomBytes(16).toString("hex"), randomBytes(32).toString("base64url").slice(0, 43)].join(".");
const BOTH = { web_search: { provider: "firecrawl" }, web_fetch: { provider: "firecrawl" } };

/** A fake relay below PATH: a search through it answers two results and reports 2 credits; every request kept. */
async function fakeRelay(t) {
  const got = [];
  const stray = [];
  t.after(() => assert.deepEqual(stray.filter((one) => one.authorization !== undefined), [], "no request outside the relay's base carried a credential"));
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    // A request outside PATH is none of a run's (a run sends only below the relay's base): a probe of the port by some
    // other process on the machine. Kept apart, and none may carry a credential.
    if (!req.url.startsWith(`${PATH}/`)) {
      stray.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
      return void res.writeHead(404, { "content-type": "application/json" }).end("{}");
    }
    got.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body: raw ? JSON.parse(raw) : undefined });
    if (req.method !== "POST" || req.url !== `${PATH}/r/${ROUTE}/op/firecrawl_search`) return void res.writeHead(404, { "content-type": "application/json" }).end("{}");
    const rows = [{ url: "https://first.example/widgets", title: "Widgets", description: "All about widgets." }, { url: "https://second.example/", title: "More", description: "More widgets." }];
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ success: true, data: { web: rows }, creditsUsed: 2 }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { base: `http://127.0.0.1:${server.address().port}${PATH}`, got };
}

/** A --faux server whose relay is a fake; every log line it and its runner wrote. */
async function setup(t, options = {}, env = {}) {
  const relay = await fakeRelay(t);
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), FIRECRAWL_PROXY_BASE_URL: relay.base, ...env }, CLEARED);
  const logs = [];
  const server = await serve(t, { log: (line) => logs.push(String(line)), ...options });
  return { ...server, relay, logs };
}

/** Runs agent `id` (both web tools on Firecrawl) with `fields`, to its end. */
async function searched(api, id, fields) {
  assert.equal((await api("POST", "/agents", agent(id, { tools: ["web_search", "web_fetch"], tool_settings: BOTH }))).status, 201);
  const started = await api("POST", `/agents/${id}/runs`, { input: { content: "Search the web for widgets." }, ...fields });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const { last } = await follow(api, started.body.run_id, ENDED, { deadlineMs: 90_000 });
  const view = (await api("GET", `/runs/${started.body.run_id}`)).body;
  return { runId: started.body.run_id, last, view };
}

/** A run's usage lines for its paid tool calls. */
const toolLines = (usage) => usage.lines.filter((line) => line.meter === "tools").map(({ provider, charged_by, quantity, usd }) => ({ provider, charged_by, quantity, usd }));

/** Every file under `root` whose bytes hold `value`. */
function filesHolding(root, value) {
  const out = [];
  const walk = (at) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      const stat = statSync(path, { throwIfNoEntry: false });
      if (stat?.isDirectory()) walk(path);
      else if (stat?.isFile() && readFileSync(path).includes(value)) out.push(path);
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

// In the runner's process, and in a process of the run's own (run-child-host.ts), which reads its keys over its pipe.
for (const [where, options] of [["in the runner's process", {}], ["in a process of the run's own", { childRuns: {} }]]) test(`a run's Firecrawl web token, ${where}: its search goes to the relay's route for the token, the token its bearer, booked $0 by firecrawl under a cap too small for one priced search; the token is in no file, answer or log`, { timeout: 120_000 }, async (t) => {
  const { api, data, relay, logs } = await setup(t, options);
  const token = newToken();
  const run = await searched(api, "connected", { keys: { FIRECRAWL_API_KEY: token }, max_cost_usd: 0.0001 });
  assert.equal(run.last.status, "completed", JSON.stringify(run.view.error ?? run.view));
  assert.match(run.view.result.final_answer, /"provider":"firecrawl"/, "the run answered with what Firecrawl found");
  assert.deepEqual(relay.got.map((one) => [one.method, one.url, one.authorization]), [["POST", `${PATH}/r/${ROUTE}/op/firecrawl_search`, `Bearer ${token}`]], "one search, to the token's route, on the token");
  assert.equal(relay.got[0].body.query, "widgets", "the body is Firecrawl's search body");
  const usage = (await api("GET", `/runs/${run.runId}/usage`)).body;
  assert.deepEqual(toolLines(usage), [{ provider: "firecrawl", charged_by: "firecrawl", quantity: 1, usd: 0 }], "one call, booked $0 by firecrawl");
  assert.deepEqual([run.view.cost.usd, run.view.cost.tools_usd, run.view.cost.cap_usd, run.view.pending], [0, 0, 0.0001, null], "cost and cap as they were: nothing held, nothing paused");

  assert.deepEqual(filesHolding(data, token), [], "no file of the store holds the token");
  for (const path of [`/runs/${run.runId}`, `/runs/${run.runId}/timeline`, `/runs/${run.runId}/events`, `/runs/${run.runId}/usage`]) {
    const answer = await api("GET", path);
    assert.ok(!JSON.stringify(answer.body).includes(token), `${path} holds the token`);
  }
  assert.ok(!logs.join("\n").includes(token), "no log line holds the token");
});

/** What one search on Firecrawl's plan costs: the 2 credits the fake relay reports, at the plan price. */
const SEARCH_USD = Math.round(FIRECRAWL_SEARCH_CREDITS * FIRECRAWL_CREDIT_USD * 1e6) / 1e6;

test("a platform token (fwp1) on a server that absorbs firecrawl (AGENTRUN_ABSORBED_PROVIDERS): its search goes through the relay on the token, is booked under firecrawl at Firecrawl's 2 credits, and is never held against the run's cap, which is smaller than the search", { timeout: 120_000 }, async (t) => {
  const { api, relay, logs } = await setup(t, {}, { AGENTRUN_ABSORBED_PROVIDERS: "jev,typesafe,parallel,exa,firecrawl" });
  const token = newToken("fwp1");
  const run = await searched(api, "platform-absorbed", { keys: { FIRECRAWL_API_KEY: token }, max_cost_usd: 0.0001 });
  assert.equal(run.last.status, "completed", JSON.stringify(run.view.error ?? run.view));
  assert.deepEqual(relay.got.map((one) => [one.method, one.url, one.authorization]), [["POST", `${PATH}/r/${ROUTE}/op/firecrawl_search`, `Bearer ${token}`]], "one search, to the token's route, on the token");
  const usage = (await api("GET", `/runs/${run.runId}/usage`)).body;
  assert.deepEqual(toolLines(usage), [{ provider: "firecrawl", charged_by: "firecrawl", quantity: 1, usd: SEARCH_USD }], "one call, booked under firecrawl at 2 credits");
  assert.equal(run.view.pending, null, "nothing paused for the cap");
  assert.ok(!logs.join("\n").includes(token), "no log line holds the token");
});

test("a platform token (fwp1) on a server that absorbs nothing (the default): the run's cap holds the search; a cap smaller than one search refuses it unsent, and a cap that holds it books it under firecrawl at 2 credits, in the run's cost", { timeout: 120_000 }, async (t) => {
  const { api, relay } = await setup(t);
  const small = await searched(api, "platform-small-cap", { keys: { FIRECRAWL_API_KEY: newToken("fwp1") }, max_cost_usd: 0.0001 });
  assert.equal(small.last.status, "input_required", JSON.stringify(small.view.error ?? small.view));
  assert.deepEqual([small.view.pending?.kind, small.view.pending?.needs_usd, small.view.pending?.spent_usd], ["budget", SEARCH_USD, 0], `the run waits for a raise, the search's 2 credits its need: ${JSON.stringify(small.view.pending)}`);
  assert.deepEqual(relay.got, [], "the cap refused the search: nothing reached the relay");
  const token = newToken("fwp1");
  const held = await searched(api, "platform-held", { keys: { FIRECRAWL_API_KEY: token }, max_cost_usd: 1 });
  assert.equal(held.last.status, "completed", JSON.stringify(held.view.error ?? held.view));
  assert.deepEqual(relay.got.map((one) => [one.url, one.authorization]), [[`${PATH}/r/${ROUTE}/op/firecrawl_search`, `Bearer ${token}`]]);
  const usage = (await api("GET", `/runs/${held.runId}/usage`)).body;
  assert.deepEqual(toolLines(usage), [{ provider: "firecrawl", charged_by: "firecrawl", quantity: 1, usd: SEARCH_USD }], "one call, booked under firecrawl at 2 credits");
  assert.deepEqual([held.view.cost.usd, held.view.cost.tools_usd], [SEARCH_USD, SEARCH_USD], "the search is the run's cost (the faux model is $0)");
});

test("the run owner's own token (fwt1) on a server that absorbs firecrawl is still booked $0 by firecrawl", { timeout: 120_000 }, async (t) => {
  const { api, relay } = await setup(t, {}, { AGENTRUN_ABSORBED_PROVIDERS: "firecrawl" });
  const run = await searched(api, "owner-absorbed", { keys: { FIRECRAWL_API_KEY: newToken() }, max_cost_usd: 0.0001 });
  assert.equal(run.last.status, "completed", JSON.stringify(run.view.error ?? run.view));
  assert.equal(relay.got.length, 1);
  const usage = (await api("GET", `/runs/${run.runId}/usage`)).body;
  assert.deepEqual(toolLines(usage), [{ provider: "firecrawl", charged_by: "firecrawl", quantity: 1, usd: 0 }]);
  assert.deepEqual([run.view.cost.usd, run.view.cost.tools_usd], [0, 0]);
});

test("with the relay set, a Firecrawl key that is no web token (a Route bearer, a plain key) is never sent: the relay hears nothing, and the key is in no answer or log", { timeout: 120_000 }, async (t) => {
  const { api, relay, logs } = await setup(t);
  const nearMiss = (kind) => newToken("fwt1").replace(/^fwt1/, kind);
  for (const [id, key] of [["route-bearer", ["cfr1", ROUTE, "1", randomBytes(32).toString("base64url").slice(0, 43)].join(".")], ["plain-key", ["not-a-secret", "fc", randomBytes(8).toString("hex")].join("-")], ["fwp2", nearMiss("fwp2")], ["fwt2", nearMiss("fwt2")]]) {
    const run = await searched(api, id, { keys: { FIRECRAWL_API_KEY: key } });
    assert.ok(ENDED.includes(run.last.status));
    assert.ok(!JSON.stringify(run.view).includes(key), "the run's view holds no key");
    assert.ok(!logs.join("\n").includes(key), "no log line holds the key");
  }
  assert.deepEqual(relay.got, [], "nothing reached the relay");
});

test("keys.FIRECRAWL_API_KEY on a run whose revision grants no web tool is 422 at keys.FIRECRAWL_API_KEY, never echoed, and nothing starts", { timeout: 60_000 }, async (t) => {
  const { api } = await setup(t);
  assert.equal((await api("POST", "/agents", agent("reader", { tools: ["read"] }))).status, 201);
  const token = newToken();
  const refused = await api("POST", "/agents/reader/runs", { input: { content: "Read." }, keys: { FIRECRAWL_API_KEY: token } });
  assert.deepEqual([refused.status, refused.body.error?.code], [422, "input_invalid"], JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error.fields.map((one) => [one.field, one.reason]), [["keys.FIRECRAWL_API_KEY", "not_an_option"]]);
  assert.ok(!JSON.stringify(refused.body).includes(token));
  assert.equal((await api("GET", "/runs?agent=reader")).body.runs.length, 0);
});
