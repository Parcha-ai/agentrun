// A run's own Firecrawl key (`keys.FIRECRAWL_API_KEY`, the firecrawl row of key-words.ts): web_search on `auto` asks
// keyed Firecrawl first, at the server's Firecrawl endpoint (AGENTRUN_FIRECRAWL_API_URL), with the key as a bearer
// token. The key is its owner's Firecrawl account, which Firecrawl bills: the run's cap books each request at $0 by
// firecrawl, so a run whose cap is smaller than one priced search still searches. A key the server holds is priced at
// the plan. The value is in no store file, answer or log line. A run whose revision grants no web tool may not carry it
// (422). An endpoint the key may not go to stops the server's and the runner's start. Under --faux, Firecrawl is a local
// fake HTTP server; keys are made at run time, never real.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { firecrawlBaseOf } from "../dist/firecrawl-endpoint.js";
import { runnerMain } from "../dist/runner/main.js";
import { startServe } from "../dist/server.js";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";

/** Every variable a case here sets or must find unset: no key of the machine's reaches a run. */
const CLEARED = ["FIRECRAWL_API_KEY", "PARALLEL_API_KEY", "MONID_API_KEY", "TYPESAFE_API_KEY", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY", "AGENTRUN_RUN_KEYS", "AGENTRUN_SEAL_KEY", "AGENTRUN_FIRECRAWL_API_URL", "AGENTRUN_RUN_CARRIED_KEYS"];
const ENDED = ["completed", "failed", "cancelled", "input_required"];
const newKey = () => ["not-a-secret", "fc-run-key", randomBytes(8).toString("hex")].join("-");
const PATH = "/web/firecrawl";

/** A fake Firecrawl below PATH: /v2/search answers two results and reports 2 credits; every request kept. */
async function fakeFirecrawl(t) {
  const got = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    got.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body: raw ? JSON.parse(raw) : undefined });
    if (req.method !== "POST" || req.url !== `${PATH}/v2/search`) return void res.writeHead(404, { "content-type": "application/json" }).end("{}");
    const rows = [{ url: "https://first.example/widgets", title: "Widgets", description: "All about widgets." }, { url: "https://second.example/", title: "More", description: "More widgets." }];
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ success: true, data: { web: rows }, creditsUsed: 2 }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { base: `http://127.0.0.1:${server.address().port}${PATH}`, got };
}

/** A --faux server whose keyed Firecrawl goes to a fake, with `env` beside; every log line it and its runner wrote. */
async function setup(t, env = {}, options = {}) {
  const fc = await fakeFirecrawl(t);
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENTRUN_FIRECRAWL_API_URL: fc.base, ...env }, CLEARED);
  const logs = [];
  const server = await serve(t, { log: (line) => logs.push(String(line)), ...options });
  return { ...server, fc, logs };
}

/** Runs agent `id` (web_search on auto) with `fields`, to its end: its id, its last status and its tool calls' fees. */
async function searched(api, id, fields) {
  assert.equal((await api("POST", "/agents", agent(id, { tools: ["web_search"] }))).status, 201);
  const started = await api("POST", `/agents/${id}/runs`, { input: { content: "Search the web for widgets." }, ...fields });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const { last } = await follow(api, started.body.run_id, ENDED, { deadlineMs: 90_000 });
  const view = (await api("GET", `/runs/${started.body.run_id}`)).body;
  return { runId: started.body.run_id, started, last, view };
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

// In the runner's process, and in a process of the run's own (run-child-host.ts childLoops), which holds no seal key: its
// runner tells it which of the keys it pipes the run carried (ChildInit.carriedKeys).
for (const [where, options] of [["in the runner's process", {}], ["in a process of the run's own", { childRuns: {} }]]) test(`a run's own Firecrawl key, ${where}: auto searches keyed Firecrawl first at the server's endpoint, booked $0 by firecrawl under a cap too small for one priced search; the key is in no file, answer or log`, { timeout: 120_000 }, async (t) => {
  const { api, data, fc, logs } = await setup(t, {}, options);
  const key = newKey();
  const run = await searched(api, "owner-paid", { keys: { FIRECRAWL_API_KEY: key }, max_cost_usd: 0.0001 });
  assert.equal(run.last.status, "completed", JSON.stringify(run.view.error ?? run.view));
  assert.match(run.view.result.final_answer, /^Found: /, "the run answered with what keyed Firecrawl found");
  assert.deepEqual(fc.got.map((one) => [one.method, one.url, one.authorization]), [["POST", `${PATH}/v2/search`, `Bearer ${key}`]], "one search, below the endpoint's path, on the run's key");
  assert.match(run.view.result.final_answer, /"provider":"firecrawl"/);
  const usage = (await api("GET", `/runs/${run.runId}/usage`)).body;
  assert.deepEqual(toolLines(usage), [{ provider: "firecrawl", charged_by: "firecrawl", quantity: 1, usd: 0 }], "one call, booked $0 by firecrawl");
  assert.deepEqual([run.view.cost.usd, run.view.cost.tools_usd, run.view.cost.cap_usd, run.view.pending], [0, 0, 0.0001, null], "cost and cap as they were: nothing held, nothing paused");

  assert.deepEqual(filesHolding(data, key), [], "no file of the store holds the key");
  for (const path of [`/runs/${run.runId}`, `/runs/${run.runId}/timeline`, `/runs/${run.runId}/events`, `/runs/${run.runId}/usage`]) {
    const answer = await api("GET", path);
    assert.ok(!JSON.stringify(answer.body).includes(key), `${path} holds the key`);
  }
  assert.ok(!logs.join("\n").includes(key), "no log line holds the key");
});

test("a Firecrawl key the server holds is priced at the plan, though the server's environment claims it carried: a cap too small for one search pauses the run before anything is sent", { timeout: 120_000 }, async (t) => {
  // Which keys a run carried is its claim's to say: a marker the runner inherits is dropped, never read.
  const { api, fc } = await setup(t, { FIRECRAWL_API_KEY: newKey(), AGENTRUN_RUN_CARRIED_KEYS: "FIRECRAWL_API_KEY" });
  const run = await searched(api, "server-paid", { max_cost_usd: 0.0001 });
  assert.deepEqual([run.view.pending?.kind, run.view.pending?.needs_usd], ["budget", 0.00198], JSON.stringify(run.view));
  assert.match(run.view.pending.said, /Firecrawl's search, could cost up to \$0\.00198 \(Firecrawl's most for a search of 2 results: 2 credits at the key's plan price\)/);
  assert.equal(fc.got.length, 0, "nothing sent on the server's key past the cap");

  const roomy = await searched(api, "server-paid-roomy", { max_cost_usd: 1 });
  assert.equal(roomy.last.status, "completed", JSON.stringify(roomy.view));
  assert.deepEqual(toolLines((await api("GET", `/runs/${roomy.runId}/usage`)).body), [{ provider: "firecrawl", charged_by: "firecrawl", quantity: 1, usd: 0.00198 }], "2 credits at the plan's price");
});

test("keys.FIRECRAWL_API_KEY on a run whose revision grants no web tool is 422 at keys.FIRECRAWL_API_KEY, never echoed, and nothing starts", { timeout: 60_000 }, async (t) => {
  const { api } = await setup(t);
  assert.equal((await api("POST", "/agents", agent("reader", { tools: ["read"] }))).status, 201);
  const key = newKey();
  const refused = await api("POST", "/agents/reader/runs", { input: { content: "Read." }, keys: { FIRECRAWL_API_KEY: key } });
  assert.deepEqual([refused.status, refused.body.error?.code], [422, "input_invalid"], JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error.fields.map((one) => [one.field, one.reason]), [["keys.FIRECRAWL_API_KEY", "not_an_option"]]);
  assert.ok(!JSON.stringify(refused.body).includes(key));
  assert.equal((await api("GET", "/runs?agent=reader")).body.runs.length, 0);
});

test("AGENTRUN_FIRECRAWL_API_URL: https or plain http to loopback is the base; anything else stops the server's and the runner's start, naming the variable", async (t) => {
  assert.equal(firecrawlBaseOf({}), "https://api.firecrawl.dev");
  assert.equal(firecrawlBaseOf({ AGENTRUN_FIRECRAWL_API_URL: "https://edge.example/web/firecrawl/" }), "https://edge.example/web/firecrawl");
  for (const local of ["http://127.0.0.1:4001/web/firecrawl", "http://localhost:4001/web/firecrawl", "http://[::1]:4001/web/firecrawl"]) assert.equal(firecrawlBaseOf({ AGENTRUN_FIRECRAWL_API_URL: local }), local);
  const secret = "not-a-secret";
  for (const bad of ["http://edge.example/web/firecrawl", "ftp://edge.example/", "not a url", ["https://u", `${secret}@edge.example/`].join(":"), `https://edge.example/?token=${secret}`]) {
    assert.throws(() => firecrawlBaseOf({ AGENTRUN_FIRECRAWL_API_URL: bad }), (error) => /^AGENTRUN_FIRECRAWL_API_URL /.test(error.message) && !error.message.includes(secret), bad);
  }
  const dir = await scratch(t);
  withEnv(t, { AGENTRUN_FIRECRAWL_API_URL: "http://edge.example/web/firecrawl" }, CLEARED);
  await assert.rejects(startServe({ data: join(dir, "server"), port: 0 }), /AGENTRUN_FIRECRAWL_API_URL must be https, or plain http to this machine's loopback alone \(it was http:\/\/edge\.example\)/);
  const said = [];
  const error = console.error;
  console.error = (line) => said.push(String(line));
  try {
    assert.equal(await runnerMain(["--data", join(dir, "runner")], { ...process.env }), 2);
  } finally {
    console.error = error;
  }
  assert.match(said.join("\n"), /agentrun-serve runner: AGENTRUN_FIRECRAWL_API_URL must be https/);
});
