// A pi run's own web_search, resolved native (the model provider's hosted search), runs on the runner (#2458): one
// request to the run's provider with its hosted search tool, through the run's one route (the session's model proxy:
// its policy, key, price and cap), its search fee booked with its tokens, and the tool answers the search, never
// "no model to search on". The provider is a loopback stand-in: pi's own turns scripted (a faux gateway's Messages), the
// hosted search answered as Anthropic streams it (faux-upstream.mjs).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { fakeOllama } from "./fixtures/fake-ollama.mjs";
import { entriesOf } from "./learn-support.mjs";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";

const SEARCH_TOOL = "web_search_20250305";

/** pi's turn: a call of web_search once, then text. */
const script = ({ body }) => {
  const offers = (body?.tools ?? []).some((tool) => tool?.name === "web_search" && tool?.type !== SEARCH_TOOL);
  const answered = (body?.messages ?? []).some((m) => Array.isArray(m.content) && m.content.some((b) => b?.type === "tool_result"));
  return offers && !answered ? { name: "web_search", input: { objective: "the answer" } } : undefined;
};

/** A provider on loopback: a request offering the hosted search tool is answered as Anthropic's search (faux-upstream),
 *  filed in `calls`; any other goes to the faux gateway, which scripts pi's turns and keeps them in `turns`. */
async function provider(t) {
  const gw = await startFauxGateway({ call: script, text: "Done." });
  t.after(() => gw.close());
  const calls = join(await scratch(t), "upstream.jsonl");
  const send = (await import("./fixtures/faux-upstream.mjs")).default;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) : {};
    const hosted = (body.tools ?? []).some((tool) => tool?.type === SEARCH_TOOL);
    const answer = hosted
      ? await send(`http://upstream.invalid${req.url}`, { method: req.method, headers: req.headers, body: raw })
      // A GET (a models list, or a probe of this loopback port) goes on with no body, which a GET can't carry.
      : await fetch(`${gw.url}${req.url}`, { method: req.method, headers: { "content-type": "application/json", "x-api-key": String(req.headers["x-api-key"] ?? "") }, ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: raw }) });
    res.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "application/json" });
    res.end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, turns: gw.requests };
}

test("a pi run's own web_search, resolved native, searches on the runner through the run's route: the provider's hosted search, its fee booked, the tool answering the results", { timeout: 120_000 }, async (t) => {
  const { url, calls } = await provider(t);
  withEnv(t, { ANTHROPIC_API_KEY: ["not-a-secret", "anthropic"].join("-"), ANTHROPIC_BASE_URL: url, AGENT_MODEL: "anthropic/claude-sonnet-5-5", AGENTRUN_TEST_FAUX_UPSTREAM_CALLS: calls }, ["PARALLEL_API_KEY", "AGENT_MODEL_BASE_URL", "OPENROUTER_API_KEY", "AGENTRUN_TEST_FAUX_UPSTREAM"]);
  const { api, data } = await serve(t, { faux: undefined });
  assert.equal((await api("PUT", "/settings/tools", { web_search: { provider: "native" } })).status, 200);
  assert.equal((await api("POST", "/agents", agent("searcher", { harness: "pi", tools: ["web_search"], instructions: "Search for the answer." }))).status, 201);
  const started = await api("POST", "/agents/searcher/runs", { input: { content: "What is the answer?" }, max_cost_usd: 5 });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const { rows } = await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 90_000 });
  const result = rows.find((row) => row.kind === "tool_result" && row.tool_name === "web_search");
  assert.equal(result?.tool_status, "success", JSON.stringify(rows.map((row) => [row.kind, row.tool_name, row.summary])));
  assert.doesNotMatch(JSON.stringify(result), /no model to search on/);
  assert.match(JSON.stringify(result), /public\.example/, JSON.stringify(result));
  const sent = readFileSync(calls, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.deepEqual(sent.map((call) => call.path), ["/v1/messages"], "one request to the provider's hosted search");
  // Booked on the run's one route: a side request labelled web_search, its search ($0.01) on top of its tokens.
  const records = await entriesOf({ data }, started.body.run_id, ["runner.request", "runner.turn"]);
  const search = records.filter((entry) => entry.kind === "runner.request" && entry.host === "web_search");
  assert.equal(search.length, 1, JSON.stringify(records));
  const turn = records.find((entry) => entry.kind === "runner.turn" && entry.turn === search[0].turn);
  // claude-sonnet-5-5 at $2 and $10 a million: 20,000 in and 40 out, plus one search at $0.01.
  assert.ok(Math.abs(turn.usd - (20_000 * 2 / 1e6 + 40 * 10 / 1e6 + 0.01)) < 1e-9, `its tokens and its search: ${JSON.stringify(turn)}`);
});

test("under one native setting, a pi run is offered web_search by what its model has: one with a hosted search is offered it and searches on its provider; one with none runs without the tool, its launch saying why, and a call of it reaches no provider", { timeout: 180_000 }, async (t) => {
  const { url, calls, turns } = await provider(t);
  // A model with no hosted search, which calls web_search all the same, then answers.
  const local = "synth-tools:2b";
  const ollama = await fakeOllama(t, { reply: (_body, n) => (n === 1 ? { calls: [{ name: "web_search", arguments: { objective: "the answer" } }] } : { text: "Done." }) });
  // The suites turn every Ollama off (support.mjs); this test asks its own fake alone.
  withEnv(t, { ANTHROPIC_API_KEY: ["not-a-secret", "anthropic"].join("-"), ANTHROPIC_BASE_URL: url, AGENT_MODEL: "anthropic/claude-sonnet-5-5", OLLAMA_HOST: ollama.host, AGENTRUN_TEST_FAUX_UPSTREAM_CALLS: calls }, ["AGENTRUN_SERVE_FAUX_NO_OLLAMA", "PARALLEL_API_KEY", "FIRECRAWL_API_KEY", "AGENT_MODEL_BASE_URL", "OPENROUTER_API_KEY", "AGENTRUN_TEST_FAUX_UPSTREAM"]);
  // Nothing leaves this machine: a request for any other host is refused and noted.
  const real = globalThis.fetch;
  const outside = [];
  globalThis.fetch = (input, init) => {
    const to = new URL(input instanceof Request ? input.url : String(input));
    if (["127.0.0.1", "localhost", "[::1]"].includes(to.hostname)) return real(input, init);
    outside.push(`${to.hostname}${to.pathname}`);
    return Promise.reject(new Error(`the test refuses a request to ${to.hostname}`));
  };
  t.after(() => void (globalThis.fetch = real));
  const { api, store } = await serve(t, { faux: undefined });
  assert.equal((await api("PUT", "/settings/tools", { web_search: { provider: "native" } })).status, 200);
  const runOn = async (id, model) => {
    const saved = await api("POST", "/agents", agent(id, { harness: "pi", model, tools: ["web_search"], instructions: "Search for the answer." }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    const started = await api("POST", `/agents/${id}/runs`, { input: { content: "What is the answer?" }, max_cost_usd: 5 });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const { rows } = await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 90_000 });
    const view = (await api("GET", `/runs/${started.body.run_id}`)).body;
    assert.equal(view.status, "completed", JSON.stringify(view.error));
    return { launch: (await store.runs.launch(started.body.run_id)).body, results: rows.filter((row) => row.kind === "tool_result" && row.tool_name === "web_search") };
  };
  const hosted = () => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean).length : 0);
  // The server's own read of a public model catalog, refused above as well, is no run's request.
  const elsewhere = () => outside.filter((to) => to !== "openrouter.ai/api/v1/models");
  const offered = (bodies) => bodies.map((body) => (body?.tools ?? []).some((tool) => (tool?.name ?? tool?.function?.name) === "web_search"));

  // None: the launch leaves the tool out, no request of the run offers it, and the model's own call of it is no search.
  const without = await runOn("local", `ollama/${local}`);
  assert.equal(without.launch.plane?.web_search, undefined, JSON.stringify(without.launch.plane));
  assert.match((without.launch.tools_left_out ?? []).find((one) => one.tool === "web_search")?.why ?? "", new RegExp(`no native search for ollama/${local}`), JSON.stringify(without.launch.tools_left_out));
  assert.deepEqual(offered(ollama.got.chat), [false, false], "neither of the run's two requests offers web_search");
  assert.ok(without.results.every((row) => row.tool_status !== "success"), JSON.stringify(without.results));
  assert.equal(hosted(), 0, "no hosted search was sent for a model that has none");
  assert.deepEqual([turns.length, elsewhere()], [0, []], "and no other provider was asked in its place");

  // One: offered on the run's own turns, and its call is one request to the provider's hosted search.
  const having = await runOn("hosted", "anthropic/claude-sonnet-5-5");
  assert.deepEqual([having.launch.plane?.web_search, having.launch.plane?.model], ["native", "anthropic/claude-sonnet-5-5"], JSON.stringify(having.launch.plane));
  assert.deepEqual(offered(turns.map((turn) => turn.body)), [true, true], "each of the run's two turns offers web_search");
  assert.deepEqual(having.results.map((row) => row.tool_status), ["success"], JSON.stringify(having.results));
  assert.match(JSON.stringify(having.results), /public\.example/, "it answers the provider's results");
  assert.equal(hosted(), 1, "one request to the provider's hosted search");
  assert.deepEqual(elsewhere(), [], "nothing else was asked");
});
