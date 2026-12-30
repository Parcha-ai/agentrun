// The routes that start no run: capabilities, the credential, Host, agents, idempotency, the error envelope.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { JEV_MODEL } from "@parcha/agentrun-web";
import { capabilities, ERROR_STATUS } from "../dist/index.js";
import { thinkingLevel } from "../dist/model.js";
import { agent, answerFlow, client, flowAgent, follow, scratch, serve, startRun, startServe, withEnv } from "./support.mjs";

test("capabilities answer without a credential and say what this server offers: local, no quotes, no home moves, uploads up to their limits", async (t) => {
  withEnv(t, {}, ["TYPESAFE_API_KEY", "OPENROUTER_API_KEY", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY", "PARALLEL_API_KEY"]);
  const { baseUrl } = await serve(t);
  const { status, body } = await client(baseUrl)("GET", "/capabilities");
  assert.equal(status, 200);
  assert.equal(body.backend, "local");
  assert.equal(body.contract, "agentrun.v2/0");
  assert.equal(body.limits.max_upload_bytes, 50 * 2 ** 20);
  assert.equal(body.limits.max_files_per_run, 20);
  assert.deepEqual(body.models, { source: "faux", route_prefix: null, fast: "faux/faux-1", default: "faux/faux-1", strong: "faux/faux-1", ready: true, needs: null, priced: true });
  assert.equal(body.features.quotes, false);
  assert.deepEqual(body.features.home, { export: false, import: false, check: false });
  assert.deepEqual(body.features.runs, { stop: true, cancel: true, kill: false, list: true, kinds: ["agentic", "workflow"], pause_workflow_runs: true, graph: true, recordings: true });
  assert.deepEqual(body.features.agents, { create: true, list: true, update: true, revisions: true });
  assert.equal(body.features.messages.steer_workflow_runs, false);
  assert.equal(body.features.timeline.live_workflow_rows, false);
  assert.equal(body.features.tool_permissions, true, "a tool setting carries a permission, which the tool gate holds every call to");
  const keyed = ["BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID"].filter((name) => !process.env[name]).length === 0 || !!process.env.KERNEL_API_KEY;
  assert.deepEqual(body.tools.map((t) => [t.name, t.available, t.nodes, t.calls]), [["read", true, true, false], ["write", true, false, false], ["edit", true, false, false], ["bash", false, false, false], ["bash_background", false, false, false], ["bash_output", false, false, false], ["bash_input", false, false, false], ["bash_signal", false, false, false], ["bash_list", false, false, false], ["ask_person", true, false, false], ["web_fetch", true, true, true], ["web_search", true, true, true], ["web_save", true, false, false], ["fal", false, false, false], ["email_search", true, false, false], ["email_read", true, false, false], ["email_draft", true, false, false], ["email_send", true, false, false], ["email_file", true, false, false], ["calendar_events", true, false, false], ["wake", false, false, false], ["team", false, false, false], ["offload", false, false, false], ["browser", keyed, false, false], ["subagent", true, false, false], ["pdf_pages", true, false, true], ["llm", true, false, true], ["tools_search", true, false, false], ["tools_call", true, false, false], ["codemode", true, false, false]], "the table, in order: what a revision may name, what a workflow's model node may, and what its call node may run; bash and the background tools run in no box on a server that has none");
  assert.ok(body.tools.every((t) => typeof t.summary === "string" && t.summary));
  // The browser runs on either vendor's keys, which no one list of variables says: its reason names both (tool-plane.ts).
  assert.match(body.tools.find((t) => t.name === "browser").reason ?? "", keyed ? /^$/ : /BROWSERBASE_API_KEY and BROWSERBASE_PROJECT_ID.*KERNEL_API_KEY/, "what browser lacks here, by name");
  assert.deepEqual(body.workflows.node_tools, ["read", "web_fetch", "web_search"]);
  // This server's environment sets no Jev key (the test clears both): typed questions do not run, and say why.
  assert.deepEqual({ ...body.workflows, decisions: undefined }, { nodes: ["agent", "decide", "extract", "report"], node_tools: ["read", "web_fetch", "web_search"], adapters: ["runNode", "runEffect"], decisions: undefined });
  assert.deepEqual(body.workflows.decisions.providers.map((p) => [p.id, p.available]), [["jev", false], ["parallel", false], ["openrouter", false]]);
  // And with TYPESAFE_API_KEY set, they do: runJudge is an adapter, and jev is available.
  process.env.TYPESAFE_API_KEY = "fake-test-key";
  const withJev = (await client((await serve(t)).baseUrl)("GET", "/capabilities")).body.workflows;
  assert.deepEqual([withJev.adapters, withJev.decisions.providers], [["runNode", "runEffect", "runJudge"], [{ id: "jev", available: true, models: ["jev-latest", JEV_MODEL, "jev-preview"] }, { id: "parallel", available: false, reason: withJev.decisions.providers[1]?.reason }, { id: "openrouter", available: false, reason: withJev.decisions.providers[2]?.reason }]]);
  assert.deepEqual(body.features.thinking, ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(body.features.files, { upload: true, read: true, range: true, during_run: true, content: true });
  assert.deepEqual(body.regions, [{ id: "local", jurisdiction: null, state: "live" }]);
});

test("capabilities say of each tool whether it reads or writes: web_fetch, web_search, pdf_pages and llm read, every other built-in writes", async (t) => {
  const { baseUrl } = await serve(t);
  const { tools } = (await client(baseUrl)("GET", "/capabilities")).body;
  assert.deepEqual(tools.filter((tool) => !("effect" in tool)).map((tool) => tool.name), [], "every row says its effect");
  assert.deepEqual(tools.filter((tool) => tool.effect === "read").map((tool) => tool.name).sort(), ["llm", "pdf_pages", "web_fetch", "web_search"]);
  for (const name of ["read", "write", "bash", "web_save", "email_send", "browser", "subagent", "codemode"]) assert.equal(tools.find((tool) => tool.name === name)?.effect, "write", name);
  assert.deepEqual([...new Set(tools.map((tool) => tool.effect))].sort(), ["read", "write"]);
});

test("without a default model a revision that names none is refused before it starts, and so is one whose model has no key here (409)", async (t) => {
  // No model key either: a provider's key gives the host a default (model.ts' MODEL_KEYS).
  withEnv(t, {}, ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"]);
  assert.deepEqual((await capabilities({})).models, { source: "providers", route_prefix: null, fast: null, default: null, strong: null, ready: false, needs: "key", priced: null });
  assert.deepEqual((await capabilities({ AGENT_MODEL_BASE_URL: "http://127.0.0.1:9", AGENT_MODEL: "m-1", AGENT_MODEL_FAST: "m-fast" })).models, { source: "gateway", route_prefix: "agent-model", fast: "agent-model/m-fast", default: "agent-model/m-1", strong: "agent-model/m-1", ready: true, needs: null, priced: false }, "a tier with no model of its own takes the default; m-1 has no price here");
  const { api } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("plain"))).status, 201);
  const refused = await api("POST", "/agents/plain/runs", { input: { content: "hi" } });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "agent_not_runnable");
  // A server that signs in with ChatGPT says so too: pi runs on the plan.
  assert.match(refused.body.error.message, /No model yet: start Ollama and pull a model with tools, or add a model key in Settings → Model keys, or set OPENROUTER_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY, PARTICLE_API_KEY, GEMINI_API_KEY, XAI_API_KEY or DEEPSEEK_API_KEY where AgentRun starts; or sign in with ChatGPT \(Settings → Model keys\) to run it on your ChatGPT plan\./);
  assert.doesNotMatch(refused.body.error.message, /--faux|AGENT_MODEL/, "a person's words: no operator flags");
  assert.equal((await api("POST", "/agents", agent("keyless", { model: "openai/gpt-6.1-sol" }))).status, 201);
  const keyless = await api("POST", "/agents/keyless/runs", { input: { content: "hi" } });
  assert.equal(keyless.body.error.code, "agent_not_runnable");
  assert.match(keyless.body.error.message, /No OpenAI key here for openai\/gpt-6\.1-sol: add one in Settings → Model keys, or set OPENAI_API_KEY where AgentRun starts\./);
  const unknown = await api("POST", "/agents", agent("unknown", { model: "openai/no-such-model" }));
  assert.equal(unknown.status, 422, "a model pi-ai does not know never runs here: refused at save (runnable.test.mjs)");
  assert.match(unknown.body.error.fields[0].message, /On pi, a model is <provider>\/<model id>, like .*: openai\/no-such-model is not a model pi runs here/);
  assert.deepEqual((await api("GET", "/runs")).body, { runs: [], next_cursor: null }, "nothing started");
});

test("every other route needs the bearer token, which the data directory keeps at mode 0600 and the server keeps across restarts", async (t) => {
  const data = join(await scratch(t), "agents");
  const first = await serve(t, { data });
  const anonymous = await client(first.baseUrl)("GET", "/agents");
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.body.error.code, "unauthenticated");
  assert.equal(anonymous.headers.get("www-authenticate"), "Bearer");
  assert.equal((await client(first.baseUrl, "wrong")("GET", "/agents")).status, 401);
  assert.equal((await first.api("GET", "/agents")).status, 200);
  assert.equal((await stat(first.tokenFile)).mode & 0o777, 0o600);
  assert.equal((await stat(data)).mode & 0o777, 0o700);
  assert.match(first.token, /^ar_local_/);
  await first.close();
  const second = await startServe({ data, port: 0 });
  t.after(() => second.close());
  assert.equal(second.token, first.token);
});

test("a Host that is not a loopback name is refused, and no answer carries a CORS header", async (t) => {
  const { baseUrl, port, api } = await serve(t);
  const { request } = await import("node:http");
  const status = await new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/v2/capabilities", headers: { host: `evil.example:${port}` } }, (res) => (res.resume(), resolve(res.statusCode)));
    req.once("error", reject).end();
  });
  assert.equal(status, 403);
  const res = await fetch(`${baseUrl}/capabilities`, { headers: { origin: "https://evil.example" } });
  assert.equal(res.headers.get("access-control-allow-origin"), null);
  const preflight = await api("OPTIONS", "/agents", undefined, { origin: "https://evil.example", "access-control-request-method": "POST" });
  assert.equal(preflight.status, 405);
  assert.equal(preflight.headers.get("access-control-allow-origin"), null);
});

test("on an address that is not loopback every Host name is served, and every route but capabilities still needs the token", async (t) => {
  const { port, token, url } = await serve(t, { host: "0.0.0.0" });
  assert.equal(url, `http://127.0.0.1:${port}`, "an address of every interface is shown as loopback");
  const { request } = await import("node:http");
  const get = (path, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path, headers: { host: "agents.example.com", ...headers } }, (res) => (res.resume(), resolve(res.statusCode)));
      req.once("error", reject).end();
    });
  assert.equal(await get("/v2/capabilities"), 200);
  assert.equal(await get("/v2/agents"), 401);
  assert.equal(await get("/v2/agents", { authorization: `Bearer ${token}` }), 200);
});

test("a token given in place of the data directory's is the one required, and no .token is written; a short one is refused", async (t) => {
  const data = join(await scratch(t), "agents");
  const token = `given_${createHash("sha256").update("a token").digest("hex")}`;
  const given = await serve(t, { data, token });
  assert.equal(given.token, token);
  assert.equal(given.tokenFile, null);
  assert.equal((await given.api("GET", "/agents")).status, 200);
  assert.equal((await client(given.baseUrl, "wrong")("GET", "/agents")).status, 401);
  await assert.rejects(stat(join(data, ".token")), { code: "ENOENT" });
  await assert.rejects(startServe({ data: join(data, "other"), port: 0, token: "too short" }), /32 characters or more/);
  await assert.rejects(startServe({ data: join(data, "other"), port: 0, token: `${token} spaced` }), /no whitespace/);
});

test("a token given on a data directory that has a .token from an earlier start removes that file, so nothing reads a token this server refuses", async (t) => {
  const data = join(await scratch(t), "agents");
  const first = await serve(t, { data });
  const old = first.token;
  await first.close();
  const token = `given_${createHash("sha256").update("another token").digest("hex")}`;
  const given = await serve(t, { data, token });
  assert.equal((await client(given.baseUrl, old)("GET", "/agents")).status, 401, "the earlier token is refused");
  await assert.rejects(stat(join(data, ".token")), { code: "ENOENT" }, "and the file that held it is gone");
  await given.close();
  const again = await serve(t, { data });
  assert.notEqual(again.token, old, "a start without one makes a new token and file");
  assert.equal((await stat(join(data, ".token"))).mode & 0o777, 0o600);
});

test("an agent is created from a definition and skills, read back with its ETag, and listed newest first, page by page", async (t) => {
  const { api, data } = await serve(t);
  const created = await api("POST", "/agents", { ...agent("reporter", { description: "Writes reports.", skills: ["cite"], model: "faux/faux-1", thinking: "high" }), skills: { "cite/SKILL.md": "# Cite\n" } });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get("location"), "/v2/agents/reporter");
  assert.equal(created.body.agent_id, "reporter");
  assert.deepEqual(created.body.runs, { count: 0, live: 0 });
  assert.deepEqual(created.body.skills, [{ path: "cite/SKILL.md", sha256: createHash("sha256").update("# Cite\n").digest("hex"), size_bytes: 7 }]);
  assert.equal(created.body.kind, "agentic");
  assert.match(created.body.revision, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "the store's revision id, a UUIDv7");
  assert.equal(created.body.revisions, 1);
  assert.equal(created.body.home_etag, `"${created.body.revision}"`, "the ETag is the current revision");
  assert.deepEqual(created.body.definition, { id: "reporter", version: 1, name: "reporter", description: "Writes reports.", instructions: "Answer.", model: "faux/faux-1", thinking: "high", harness: "pi", skills: ["cite"], tools: [], approvals: "ask" });
  const read = await api("GET", "/agents/reporter");
  assert.equal(read.status, 200);
  assert.equal(read.headers.get("etag"), read.body.home_etag);
  assert.equal(read.body.definition.description, "Writes reports.");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(data, "store.sqlite"), { readOnly: true });
  t.after(() => db.close());
  assert.deepEqual(db.prepare("SELECT id, name, current_revision FROM agents").all().map((r) => ({ ...r })), [{ id: "reporter", name: "reporter", current_revision: created.body.revision }], "one store, one row per agent");
  const minted = await api("POST", "/agents", { definition: { version: 1, name: "minted", instructions: "x", skills: [], tools: [] } });
  assert.match(minted.body.agent_id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "a UUIDv7 when the definition has no id");
  const page1 = await api("GET", "/agents?limit=1");
  assert.deepEqual(page1.body.agents.map((a) => a.agent_id), [minted.body.agent_id]);
  const page2 = await api("GET", `/agents?limit=1&cursor=${page1.body.next_cursor}`);
  assert.deepEqual(page2.body.agents.map((a) => a.agent_id), ["reporter"]);
  assert.equal(page2.body.next_cursor, null);
  assert.equal((await api("GET", "/agents/nobody")).status, 404);
});

test("PUT .../definition changes the description: the answer, GET, the list and the revisions carry it; one that leaves it out keeps it; a stale If-Match changes nothing; the name stays fixed", async (t) => {
  const { api } = await serve(t);
  const made = await api("POST", "/agents", agent("larkspur", { description: "/opt/code/larkspur-web" }));
  assert.equal(made.status, 201);
  const edited = await api("PUT", "/agents/larkspur/definition", agent("larkspur", { version: 2, description: "Builds the Larkspur site." }), { "if-match": made.headers.get("etag") });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.definition.description, "Builds the Larkspur site.");
  assert.equal(edited.body.revisions, 2, "a description-only edit makes a revision");
  assert.notEqual(edited.headers.get("etag"), made.headers.get("etag"));
  const read = await api("GET", "/agents/larkspur");
  assert.deepEqual([read.body.definition.description, read.body.revisions], ["Builds the Larkspur site.", 2]);
  assert.equal((await api("GET", "/agents")).body.agents.find((a) => a.agent_id === "larkspur").definition.description, "Builds the Larkspur site.");
  // A stale If-Match with a new description: 412, and the description is the one before.
  const stale = await api("PUT", "/agents/larkspur/definition", agent("larkspur", { version: 3, description: "On a stale read." }), { "if-match": made.headers.get("etag") });
  assert.equal(stale.status, 412);
  assert.equal((await api("GET", "/agents/larkspur")).body.definition.description, "Builds the Larkspur site.");
  // An edit that leaves the description out keeps it.
  const left = await api("PUT", "/agents/larkspur/definition", agent("larkspur", { version: 3, instructions: "Answer briefly." }));
  assert.deepEqual([left.status, left.body.definition.description, left.body.revisions], [200, "Builds the Larkspur site.", 3]);
  // The contract's body (the definition itself) changes it too.
  const contract = await api("PUT", "/agents/larkspur/definition", { ...agent("larkspur", { version: 4, instructions: "Answer briefly.", description: "Builds and ships the Larkspur site." }).definition }, { "if-match": left.headers.get("etag") });
  assert.deepEqual([contract.status, contract.body.definition.description, contract.body.revisions], [200, "Builds and ships the Larkspur site.", 4]);
  // A changed name is still input_invalid on definition.name alone, and changes nothing.
  const renamed = await api("PUT", "/agents/larkspur/definition", agent("larkspur", { version: 5, instructions: "Answer briefly.", name: "Renamed", description: "With a new name." }));
  assert.equal(renamed.status, 422);
  assert.equal(renamed.body.error.code, "input_invalid");
  assert.deepEqual(renamed.body.error.fields.map((f) => [f.field, f.reason]), [["definition.name", "not_allowed"]]);
  const after = await api("GET", "/agents/larkspur");
  assert.deepEqual([after.body.definition.name, after.body.definition.description, after.body.revisions], ["larkspur", "Builds and ships the Larkspur site.", 4]);
});

test("a definition field the store does not keep is refused by name, and an id already here is agent_exists", async (t) => {
  const { api } = await serve(t);
  const kept = await api("POST", "/agents", agent("m", { input_shape: {} }));
  assert.equal(kept.status, 422);
  assert.equal(kept.body.error.code, "input_invalid");
  assert.deepEqual(kept.body.error.fields.map((f) => [f.field, f.reason]), [["definition.input_shape", "not_allowed"]]);
  assert.deepEqual((await api("POST", "/agents", agent("m", { thinking: "off" }))).body.error.fields.map((f) => [f.field, f.reason]), [["definition.thinking", "not_an_option"]], "thinking is never off");
  assert.deepEqual((await api("POST", "/agents", flowAgent("fm", answerFlow(), { thinking: "high" }))).body.error.fields.map((f) => [f.field, f.reason]), [["definition.thinking", "not_allowed"]]);
  assert.deepEqual((await api("POST", "/agents", agent("m", { model: "gpt" }))).body.error.fields.map((f) => [f.field, f.reason]), [["definition.model", "bad_format"]]);
  const missing = await api("POST", "/agents", { definition: { version: 0, name: "", skills: ["a", "a"] } });
  assert.deepEqual(new Set(missing.body.error.fields.map((f) => f.field)), new Set(["definition.instructions", "definition.version", "definition.name", "definition.skills"]));
  const both = await api("POST", "/agents", agent("both", { workflow: answerFlow() }));
  assert.deepEqual(both.body.error.fields.map((f) => [f.field, f.reason]), [["definition.workflow", "not_allowed"]]);
  const flowModel = await api("POST", "/agents", flowAgent("fm", answerFlow(), { model: "faux/faux-1" }));
  assert.deepEqual(flowModel.body.error.fields.map((f) => [f.field, f.reason]), [["definition.model", "not_allowed"]]);
  const unnamed = await api("POST", "/agents", { ...agent("sk", { skills: ["cite"] }), skills: { "other/SKILL.md": "x" } });
  assert.deepEqual(unnamed.body.error.fields.map((f) => [f.field, f.reason]), [["skills.cite/SKILL.md", "missing"], ["skills.other/SKILL.md", "not_allowed"]]);
  assert.deepEqual((await api("POST", "/agents", agent("v", { version: 2 }))).body.error.fields.map((f) => [f.field, f.reason]), [["definition.version", "not_an_option"]]);
  assert.equal((await api("POST", "/agents", agent("same"))).status, 201);
  const again = await api("POST", "/agents", agent("same"));
  assert.equal(again.status, 409);
  assert.equal(again.body.error.code, "agent_exists");
  assert.equal((await api("POST", "/agents", agent("../up"))).body.error.fields[0].field, "definition.id");
});

test("Idempotency-Key: the same body replays the first answer, marked; another body is idempotency_mismatch", async (t) => {
  const { api } = await serve(t);
  const key = { "idempotency-key": "k-1" };
  const first = await api("POST", "/agents", agent("idem"), key);
  const replay = await api("POST", "/agents", agent("idem"), key);
  assert.equal(replay.status, 201);
  assert.deepEqual(replay.body, first.body);
  assert.equal(replay.headers.get("idempotent-replayed"), "true");
  assert.equal(first.headers.get("idempotent-replayed"), null);
  const other = await api("POST", "/agents", agent("idem-2"), key);
  assert.equal(other.status, 409);
  assert.equal(other.body.error.code, "idempotency_mismatch");
});

test("the error envelope: each code with its one status, 405 with Allow, 404 outside the contract, 400, 415 and 413 on bodies", async (t) => {
  const { api, baseUrl, token } = await serve(t);
  const check = (res, code) => {
    assert.equal(res.body.error.code, code);
    assert.equal(res.status, ERROR_STATUS[code]);
    assert.equal(typeof res.body.error.message, "string");
    assert.equal(typeof res.body.error.retryable, "boolean");
  };
  const wrongMethod = await api("DELETE", "/agents");
  check(wrongMethod, "method_not_allowed");
  assert.equal(wrongMethod.headers.get("allow"), "POST, GET");
  check(await api("GET", "/nothing"), "not_found");
  check(await api("GET", "/runs/missing"), "not_found");
  const notJson = await fetch(`${baseUrl}/agents`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{" });
  check({ status: notJson.status, body: await notJson.json() }, "bad_request");
  const text = await fetch(`${baseUrl}/agents`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" }, body: "{}" });
  check({ status: text.status, body: await text.json() }, "unsupported_media_type");
  const big = await fetch(`${baseUrl}/agents`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ definition: { instructions: "x".repeat(1 << 20) } }) });
  check({ status: big.status, body: await big.json() }, "payload_too_large");
  check(await api("GET", "/agents?limit=0"), "bad_request");
});

test("quotes, declared off, answer 501 unsupported_here naming it, before any lookup", async (t) => {
  const { api, baseUrl } = await serve(t);
  const caps = (await client(baseUrl)("GET", "/capabilities")).body;
  assert.equal(caps.features.quotes, false, "quotes are declared off");
  const quote = await api("POST", "/quotes", { agent_id: "x" });
  assert.equal(quote.status, 501);
  assert.deepEqual([quote.body.error.code, quote.body.error.capability], ["unsupported_here", "quotes"]);
});

// The contract's packed home (exportHome, importHome) and a run's kill (killRun): declared off, and each answered as the
// contract answers a feature a backend does not offer, 501 unsupported_here naming its capability. Before any lookup: an
// agent or run that is here, one that is not, and a purged one get the same answer, so the route tells nothing of which ids
// exist. The token is checked first, as on every route.
const NOT_OFFERED = {
  "home.export": "This server packs no home: an agent's home is read file by file, with GET /agents/{id}/home/files.",
  "home.import": "This server takes no packed home: an agent's home is written file by file, with PUT /agents/{id}/home/files/{path}.",
  "runs.kill": "This server does not kill and restart a run: POST /runs/{id}/stop ends its turn, and POST /runs/{id}/cancel ends the run.",
};

test("the contract's packed home and a run's kill, declared off, answer 501 unsupported_here naming the capability in its words, for an agent or run here, a missing one and a purged one alike; 401 without the token", async (t) => {
  const { api, baseUrl } = await serve(t);
  const { run_id: here } = await startRun(api, "keeper", "hi");
  const { run_id: purged } = await startRun(api, "gone", "hi");
  await follow(api, purged, ["completed", "failed", "cancelled"]);
  const purge = await api("DELETE", `/runs/${purged}`);
  assert.ok(purge.status < 300, JSON.stringify(purge.body));
  assert.equal((await api("POST", "/agents/gone/archive")).status, 200);
  const drop = await api("DELETE", "/agents/gone");
  assert.ok(drop.status < 300, JSON.stringify(drop.body));
  assert.deepEqual([(await api("GET", `/runs/${purged}`)).status >= 400, (await api("GET", "/agents/gone")).status >= 400], [true, true], "the purged run and the deleted agent are no longer served");
  const asked = [
    ["home.export", "GET", (agent) => `/agents/${agent}/home`, undefined, { accept: "application/json" }],
    ["home.export", "GET", (agent) => `/agents/${agent}/home`, undefined, { accept: "application/vnd.agentrun.home+tar" }],
    ["home.import", "PUT", (agent) => `/agents/${agent}/home`, {}],
    ["home.import", "PUT", (agent) => `/agents/${agent}/home?check=1`, {}],
    ["runs.kill", "POST", (run) => `/runs/${run}/kill`, {}],
  ];
  for (const [capability, method, path, body, headers] of asked) {
    const ids = capability === "runs.kill" ? [here, "run_nobody", purged, "not an id"] : ["keeper", "nobody", "gone", "not an id"];
    const answers = [];
    for (const id of ids) {
      const res = await api(method, path(encodeURIComponent(id)), body, headers);
      assert.equal(res.status, 501, `${method} ${path(id)}: ${JSON.stringify(res.body)}`);
      const { request_id: _, ...error } = res.body.error;
      assert.deepEqual(error, { code: "unsupported_here", message: NOT_OFFERED[capability], retryable: false, capability }, `${method} ${path(id)}`);
      answers.push(JSON.stringify(error));
    }
    assert.equal(new Set(answers).size, 1, `${method}: the same answer whatever the id`);
    const anon = await client(baseUrl)(method, path(capability === "runs.kill" ? here : "keeper"), body);
    assert.deepEqual([anon.status, anon.body.error.code], [401, "unauthenticated"], `${method} without the token`);
  }
  const caps = (await client(baseUrl)("GET", "/capabilities")).body;
  assert.deepEqual([caps.features.home.export, caps.features.home.import, caps.features.runs.kill], [false, false, false], "still declared off");
  assert.equal((await api("GET", "/agents/keeper")).status, 200, "the agent is still here");
  assert.equal((await api("GET", `/runs/${here}`)).status, 200, "and its run");
});

test("a run's input is checked against the default schema {content: string} before anything starts, and an agent's tools against what is bound when it is saved", async (t) => {
  const { api } = await serve(t);
  await api("POST", "/agents", agent("plain"));
  const noContent = await api("POST", "/agents/plain/runs", { input: { question: "no content" } });
  assert.equal(noContent.status, 422);
  assert.deepEqual(noContent.body.error.fields.map((f) => [f.field, f.reason]), [["input.content", "missing"]]);
  const quote = await api("POST", "/agents/plain/runs", { input: { content: "x" }, quote_id: "q" });
  assert.deepEqual([quote.status, quote.body.error.capability], [501, "quotes"]);
  const unbound = await api("POST", "/agents", agent("shell", { tools: ["read", "bash"], place: { mode: "runner" } }));
  assert.deepEqual([unbound.status, unbound.body.error.fields.map((f) => f.field)], [422, ["definition.tools[1]"]]);
  assert.deepEqual((await api("GET", "/agents/plain/runs")).body, { runs: [], next_cursor: null });
});

test("a thinking level is one of the levels, exactly; never off", () => {
  assert.deepEqual(["low", "medium", "high", "xhigh", "max"].map(thinkingLevel), ["low", "medium", "high", "xhigh", "max"]);
  for (const value of ["off", "minimal", " high", "HIGH", "", undefined, 3]) assert.equal(thinkingLevel(value), undefined, String(value));
});

test("a tool's missing variables are named, never their values", async () => {
  const { toolsView, TOOLS } = await import("../dist/tools.js");
  assert.ok(Object.isFrozen(TOOLS));
  assert.deepEqual(toolsView({}).map((t) => [t.name, t.missing]), [["read", undefined], ["write", undefined], ["edit", undefined], ["bash", undefined], ["bash_background", undefined], ["bash_output", undefined], ["bash_input", undefined], ["bash_signal", undefined], ["bash_list", undefined], ["ask_person", undefined], ["web_fetch", undefined], ["web_search", undefined], ["web_save", undefined], ["fal", ["AGENT_MODEL_BASE_URL", "FAL_KEY"]], ["email_search", undefined], ["email_read", undefined], ["email_draft", undefined], ["email_send", undefined], ["email_file", undefined], ["calendar_events", undefined], ["wake", undefined], ["team", undefined], ["offload", undefined], ["browser", undefined], ["subagent", undefined], ["pdf_pages", undefined], ["llm", undefined], ["tools_search", undefined], ["tools_call", undefined], ["codemode", undefined]]);
  // web_search needs no key: on auto every harness searches keylessly (a harness's own search is an explicit pick);
  // Parallel picked without its key, missing.
  assert.deepEqual(toolsView({}).find((t) => t.name === "web_search").resolves, { pi: "firecrawl-keyless", "claude-agent": "firecrawl-keyless", codex: "firecrawl-keyless", opencode: "firecrawl-keyless" });
  assert.deepEqual(toolsView({}, { web_search: { provider: "parallel" } }).filter((t) => t.resolves && t.name !== "browser").map((t) => [t.name, t.available, t.missing]), [["web_fetch", true, undefined], ["web_search", false, ["PARALLEL_API_KEY"]]]);
  assert.deepEqual(toolsView({}, { web_search: { provider: "firecrawl" } }).filter((t) => t.resolves && t.name !== "browser").map((t) => [t.name, t.available, t.missing]), [["web_fetch", true, undefined], ["web_search", false, ["FIRECRAWL_API_KEY"]]]);
  // An unavailable tool always says why: a provider pick's own words, or the variables it needs.
  const off = toolsView({}, { web_search: { provider: "off" } }).find((t) => t.name === "web_search");
  assert.deepEqual([off.available, off.reason], [false, "web_search is turned off in settings"], "off: the server's reason, the one a client shows");
  assert.equal(toolsView({}, { web_search: { provider: "parallel" } }).find((t) => t.name === "web_search").reason, "parallel is picked, and it needs a Parallel key: save one in Settings → API Keys (or set PARALLEL_API_KEY where the server starts)");
  for (const t of toolsView({}, { web_search: { provider: "off" } })) assert.equal(typeof t.reason === "string" && t.reason.length > 0, !t.available, `${t.name}: a reason exactly when it is unavailable`);
});
