// web_search and web_fetch on `auto` (or picked by no one) for a run that carries its own Firecrawl key in `keys`
// (POST /agents/{id}/runs, runkeys/1) on a server that holds none: both resolve to Firecrawl on the run's own key, first
// in the order, as on a key the server holds, and the capability's why says it is the run's own. Without a run key the
// order is as before (Parallel on the server's key, else keyless Firecrawl), the server-wide view (no run) is unchanged,
// and an explicit pick is never moved by a run's Firecrawl key: parallel with no Parallel key here is still refused. The
// run's key is in no answer, file or log line. The relay is a local fake HTTP server; tokens are made at run time, never
// real.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { withCarried } from "../dist/run-keys.js";
import { explainsView, NO_PARALLEL_KEY, planeFor, SEARCH_OFF } from "../dist/tool-plane.js";
import { agent, follow, serve, withEnv } from "./support.mjs";

const CLEARED = ["FIRECRAWL_API_KEY", "PARALLEL_API_KEY", "MONID_API_KEY", "TYPESAFE_API_KEY", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY", "AGENTRUN_RUN_KEYS", "AGENTRUN_SEAL_KEY", "FIRECRAWL_PROXY_BASE_URL", "AGENTRUN_ABSORBED_PROVIDERS"];
const ENDED = ["completed", "failed", "cancelled", "input_required"];
const WEB = ["web_search", "web_fetch"];
const FIRECRAWL = "FIRECRAWL_API_KEY";
const PATH = "/relay/firecrawl-proxy";
const ROUTE = "c-run-key-1";
/** A Firecrawl web token as a host's backend mints one per turn (web-run.ts): the run owner's own account (fwt1). */
const newToken = () => ["fwt1", ROUTE, "1", String(Math.floor(Date.now() / 1000) + 3600), randomBytes(16).toString("hex"), randomBytes(32).toString("base64url").slice(0, 43)].join(".");
/** A server's own key, a canary: never a real one. */
const SERVER_KEY = `not-a-secret-${randomBytes(8).toString("hex")}`;

test("auto with the run's Firecrawl key and none on the server: both web tools resolve to Firecrawl, first, ahead of a Parallel key the server holds, and the why names the run's own key", () => {
  for (const server of [{}, { PARALLEL_API_KEY: SERVER_KEY }]) {
    const env = withCarried(server, [FIRECRAWL]);
    assert.deepEqual(planeFor(env, { tools: WEB }, {}, { run: true }), { web_search: "firecrawl", web_fetch: "firecrawl" }, JSON.stringify(Object.keys(server)));
    // Unpicked and picked auto, by the agent or the server, are one.
    assert.deepEqual(planeFor(env, { tools: WEB, overrides: { web_search: { provider: "auto" }, web_fetch: { provider: "auto" } } }, {}), { web_search: "firecrawl", web_fetch: "firecrawl" });
    assert.deepEqual(planeFor(env, { tools: WEB }, { web_search: { provider: "auto" }, web_fetch: { provider: "auto" } }), { web_search: "firecrawl", web_fetch: "firecrawl" });
    const view = explainsView(env, {});
    assert.equal(view.web_search.resolves.pi, "firecrawl");
    assert.match(view.web_search.why.pi, /Firecrawl's search on the run's own Firecrawl key$/);
    assert.match(view.web_fetch.why.pi, /^Firecrawl's scrape on the run's own Firecrawl key, the guarded direct fetch behind it/);
  }
  // A server that holds a key of its own: the run's is the one its claim hands it, and the why says so.
  const both = withCarried({ FIRECRAWL_API_KEY: SERVER_KEY }, [FIRECRAWL]);
  assert.match(explainsView(both, {}).web_search.why.pi, /on the run's own Firecrawl key$/);
  assert.ok(!JSON.stringify(explainsView(both, {})).includes(SERVER_KEY), "no why holds a key's value");
});

test("the server-wide view and a run with no Firecrawl key are unchanged: Parallel on the server's key, else keyless Firecrawl, and Firecrawl on the server's own key says so", () => {
  for (const env of [{ PARALLEL_API_KEY: SERVER_KEY }, withCarried({ PARALLEL_API_KEY: SERVER_KEY }, []), withCarried({ PARALLEL_API_KEY: SERVER_KEY }, ["PARALLEL_API_KEY"])]) {
    assert.deepEqual(planeFor(env, { tools: WEB }, {}), { web_search: "parallel", web_fetch: "parallel" });
    assert.match(explainsView(env, {}).web_search.why.pi, /your Parallel key \(server\)$/);
  }
  assert.deepEqual(planeFor({}, { tools: WEB }, {}), { web_search: "firecrawl-keyless", web_fetch: "firecrawl-keyless" });
  assert.match(explainsView({ FIRECRAWL_API_KEY: SERVER_KEY }, {}).web_search.why.pi, /Firecrawl's search on your Firecrawl key \(server\)$/);
});

test("an explicit pick is never moved by the run's Firecrawl key: parallel, exa-keyless, firecrawl-keyless, native, off and kernel resolve as they do without it", () => {
  const env = withCarried({ PARALLEL_API_KEY: SERVER_KEY }, [FIRECRAWL]);
  const bare = withCarried({}, [FIRECRAWL]);
  const plane = (on, search, fetch) => planeFor(on, { tools: WEB, overrides: { web_search: { provider: search }, web_fetch: { provider: fetch } } }, {});
  assert.deepEqual(plane(env, "parallel", "parallel"), { web_search: "parallel", web_fetch: "parallel" });
  assert.deepEqual(plane(bare, "parallel", "parallel"), { web_search: NO_PARALLEL_KEY, web_fetch: NO_PARALLEL_KEY }, "parallel with no Parallel key is unavailable, never Firecrawl");
  assert.deepEqual(plane(bare, "exa-keyless", "kernel"), { web_search: "exa-keyless", web_fetch: "kernel" });
  assert.deepEqual(plane(bare, "firecrawl-keyless", "firecrawl-keyless"), { web_search: "firecrawl-keyless", web_fetch: "firecrawl-keyless" });
  assert.equal(plane(bare, "off", "auto").web_search, SEARCH_OFF);
  assert.match(plane(bare, "native", "auto").web_search, /^native$|^unavailable: no native search/);
  // A server's kernel ceiling over the agent's auto still keeps every URL on the server.
  assert.equal(planeFor(bare, { tools: WEB }, { web_fetch: { provider: "kernel" } }).web_fetch, "kernel");
});

/** A fake relay below PATH: a search through it answers one result; every request kept. */
async function fakeRelay(t) {
  const got = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (!req.url.startsWith(`${PATH}/`)) return void res.writeHead(404, { "content-type": "application/json" }).end("{}");
    got.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    if (req.method !== "POST" || req.url !== `${PATH}/r/${ROUTE}/op/firecrawl_search`) return void res.writeHead(404, { "content-type": "application/json" }).end("{}");
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ success: true, data: { web: [{ url: "https://first.example/widgets", title: "Widgets", description: "All about widgets." }] }, creditsUsed: 2 }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { base: `http://127.0.0.1:${server.address().port}${PATH}`, got };
}

/** A --faux server that holds no Firecrawl or Parallel key, its relay a fake; every log line it and its runner wrote. */
async function setup(t) {
  const relay = await fakeRelay(t);
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), FIRECRAWL_PROXY_BASE_URL: relay.base }, CLEARED);
  const logs = [];
  const server = await serve(t, { log: (line) => logs.push(String(line)) });
  return { ...server, relay, logs };
}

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

test("a run of an agent on auto that carries its own Firecrawl key, on a server holding none: accepted, and its search goes to Firecrawl on the run's key; the key is in no answer, file or log line", { timeout: 120_000 }, async (t) => {
  const { api, data, relay, logs } = await setup(t);
  assert.equal((await api("POST", "/agents", agent("on-auto", { tools: WEB }))).status, 201);
  const token = newToken();
  const started = await api("POST", "/agents/on-auto/runs", { input: { content: "Search the web for widgets." }, keys: { [FIRECRAWL]: token } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const { last } = await follow(api, started.body.run_id, ENDED, { deadlineMs: 90_000 });
  const view = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.equal(last.status, "completed", JSON.stringify(view.error ?? view));
  assert.match(view.result.final_answer, /"provider":"firecrawl"/, "the run answered with what Firecrawl found");
  assert.deepEqual(relay.got.map((one) => [one.method, one.url, one.authorization]), [["POST", `${PATH}/r/${ROUTE}/op/firecrawl_search`, `Bearer ${token}`]], "one search, on the run's own key");
  assert.deepEqual(filesHolding(data, token), [], "no file of the store holds the key");
  for (const path of [`/runs/${started.body.run_id}`, `/runs/${started.body.run_id}/timeline`, `/runs/${started.body.run_id}/events`, `/runs/${started.body.run_id}/usage`]) assert.ok(!JSON.stringify((await api("GET", path)).body).includes(token), `${path} holds the key`);
  assert.ok(!logs.join("\n").includes(token), "no log line holds the key");
});

test("an agent that picks parallel for both web tools, on a server with no Parallel key: a run carrying its own Firecrawl key is still refused for the Parallel key, never echoed, nothing starts and nothing is sent", { timeout: 60_000 }, async (t) => {
  const { api, relay, logs } = await setup(t);
  assert.equal((await api("POST", "/agents", agent("on-parallel", { tools: WEB, tool_settings: { web_search: { provider: "parallel" }, web_fetch: { provider: "parallel" } } }))).status, 201);
  const token = newToken();
  const refused = await api("POST", "/agents/on-parallel/runs", { input: { content: "Search the web for widgets." }, keys: { [FIRECRAWL]: token } });
  assert.deepEqual([refused.status, refused.body.error?.code], [409, "agent_not_runnable"], JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error.details.missing, { web_search: ["PARALLEL_API_KEY"], web_fetch: ["PARALLEL_API_KEY"] });
  assert.ok(!JSON.stringify(refused.body).includes(token), "the refusal never echoes the key");
  assert.equal((await api("GET", "/runs?agent=on-parallel")).body.runs.length, 0, "no run was made");
  assert.deepEqual(relay.got, [], "nothing reached Firecrawl");
  assert.ok(!logs.join("\n").includes(token), "no log line holds the key");
});
