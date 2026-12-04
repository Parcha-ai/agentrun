// A run on its owner's connected Firecrawl (web_search and web_fetch set to `firecrawl`): it carries a Firecrawl web
// token in `keys.FIRECRAWL_API_KEY`, and with FIRECRAWL_PROXY_BASE_URL set (the host's own relay) its search
// goes to `<base>/r/<route>/op/firecrawl_search`, the route the token's own and the token, unchanged, its bearer. The
// relay forwards it on the connection's account, which Firecrawl bills: the run's cap books each request at $0 by
// firecrawl, so a run whose cap is smaller than one priced search still searches. A key that is no web token is never
// sent to the relay. The token is in no store file, answer or log line. The relay is a local fake HTTP server; tokens are
// made at run time, never real.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { agent, follow, serve, withEnv } from "./support.mjs";

/** Every variable a case here sets or must find unset: no key of the machine's reaches a run. */
const CLEARED = ["FIRECRAWL_API_KEY", "PARALLEL_API_KEY", "MONID_API_KEY", "TYPESAFE_API_KEY", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY", "AGENTRUN_RUN_KEYS", "AGENTRUN_SEAL_KEY", "FIRECRAWL_PROXY_BASE_URL"];
const ENDED = ["completed", "failed", "cancelled", "input_required"];
const PATH = "/grep/agentrun/firecrawl-proxy";
const ROUTE = "c-preview-1234";
/** A web token as a host's backend mints one per turn: fwt1.<route>.<generation>.<expiry>.<job id>.<signature>. */
const newToken = () => ["fwt1", ROUTE, "3", String(Math.floor(Date.now() / 1000) + 3600), randomBytes(16).toString("hex"), randomBytes(32).toString("base64url").slice(0, 43)].join(".");
const BOTH = { web_search: { provider: "firecrawl" }, web_fetch: { provider: "firecrawl" } };

/** A fake relay below PATH: a search through it answers two results and reports 2 credits; every request kept. */
async function fakeRelay(t) {
  const got = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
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
async function setup(t, options = {}) {
  const relay = await fakeRelay(t);
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), FIRECRAWL_PROXY_BASE_URL: relay.base }, CLEARED);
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

test("with the relay set, a Firecrawl key that is no web token (a Route bearer, a plain key) is never sent: the relay hears nothing, and the key is in no answer or log", { timeout: 120_000 }, async (t) => {
  const { api, relay, logs } = await setup(t);
  for (const [id, key] of [["route-bearer", ["cfr1", ROUTE, "1", randomBytes(32).toString("base64url").slice(0, 43)].join(".")], ["plain-key", ["not-a-secret", "fc", randomBytes(8).toString("hex")].join("-")]]) {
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
