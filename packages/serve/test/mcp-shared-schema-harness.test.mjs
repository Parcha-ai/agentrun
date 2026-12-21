// A tool whose input schema every harness's check refuses (toolSchemaProblems: a remote $ref, a root that is not an
// object, a schema that is not valid 2020-12) is refused at the save on each harness whose adapter's check() refuses it at
// a run's start: codex and opencode, as claude-agent always was. Before, those two saved such a grant and every run of
// the agent then failed when its adapter opened the session. pi checks no tool schema and keeps saving it.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { stranger } from "./fixtures/stranger.mjs";
import { raw } from "./store-target.mjs";
import { agent, retried, scratch, serve as serveOf, withEnv } from "./support.mjs";
import { fakeClock, firings, schedule, until } from "./trigger-support.mjs";
import { STORE_FILE } from "../dist/store/sqlite/store.js";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";

const TOKEN = `not-a-secret-${"mcp-bearer-0123456789"}`;
const REMOTE = "https://example.com/schema.json";
/** An input schema every harness's check refuses: a remote $ref at /properties/r. */
const REMOTE_REF = { type: "object", properties: { r: { $ref: REMOTE } } };
const FINE = { type: "object", properties: { r: { type: "string" } } };
/** What the save says of the grant of mcp:fake/ref on `harness`. */
const REFUSED = (harness) => `The tool mcp:fake/ref cannot be offered on ${harness}: /properties/r/$ref: a remote $ref (${JSON.stringify(REMOTE)}) is refused; only a local one ("#/$defs/...") is followed.`;

const serve = (t, options) => (withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }), serveOf(t, options));

/** The fake MCP server saved as `fake`, with a tool `ref` of `input`. */
async function addFake(t, api, input) {
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  fake.tools.ref = { description: "Reads r.", input, listedAsIs: true, run: () => ({ content: [{ type: "text", text: "read" }] }) };
  const saved = await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return fake;
}

for (const harness of ["codex", "opencode"]) {
  test(`${harness}: a save granting a tool whose schema holds a remote $ref is refused, naming the tool; the server's read says it; pi saves it`, async (t) => {
    const { api } = await serve(t);
    await addFake(t, api, REMOTE_REF);
    const refused = await retried(api)("POST", "/agents", agent(`${harness}-ref`, { harness, tools: ["mcp:fake/ref"] }));
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    const [issue, ...more] = refused.body.error.fields;
    assert.deepEqual(more, [], "one blocker for the one grant");
    assert.deepEqual([issue.field, issue.message], ["definition.tools[0]", REFUSED(harness)]);
    const listed = (await api("GET", "/settings/mcp-servers/fake")).body.tools.find((tool) => tool.name === "ref");
    assert.equal(listed.grant_problems?.[harness], REFUSED(harness), JSON.stringify(listed.grant_problems));
    assert.equal(listed.grant_problems?.pi, undefined, "pi refuses nothing of it");
    assert.equal((await retried(api)("POST", "/agents", agent("pi-ref", { tools: ["mcp:fake/ref"] }))).status, 201, "pi takes the schema whole");
  });
}

/** serve's gateway on loopback: each Responses request answered with the text it carries. */
async function echoGateway(t) {
  const server = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    let body = "";
    for await (const chunk of req) body += chunk;
    const text = JSON.parse(body || "{}").input?.[0]?.content?.[0]?.text ?? "";
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\ndata: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 10 } } })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

/** serve with codex on a copy of the repo's stand-in for Codex's app-server (no Codex binary); `options` the server's. */
async function codexServe(t, options = {}) {
  const dir = await scratch(t);
  const standIn = join(dir, "codex-stand-in.mjs");
  await copyStandIn(standIn);
  withEnv(t, {
    AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"),
    AGENTRUN_CODEX_STANDIN: "1",
    AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote" } }),
    AGENT_MODEL_BASE_URL: await echoGateway(t),
    AGENT_MODEL: "gpt-test",
    AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`,
  }, ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"]);
  return serveOf(t, { faux: undefined, ...options });
}

/** A codex agent `name` granted mcp:fake/ref, saved while the tool's schema was fine; then the server lists the remote $ref
 *  and the agent's pin holds it, as a save made before the refusal would have pinned it. Its view as saved. */
async function pinnedBeforeTheRefusal(api, data, fake, name) {
  assert.equal((await retried(api)("POST", "/agents", agent(name, { harness: "codex", tools: ["mcp:fake/ref"] }))).status, 201);
  fake.tools.ref.input = REMOTE_REF;
  assert.equal((await api("POST", "/settings/mcp-servers/fake/refresh", {})).status, 200);
  const view = (await api("GET", `/agents/${name}`)).body;
  const db = await raw(join(data, STORE_FILE));
  try {
    const row = await db.get("SELECT id, mcp_pin FROM revisions WHERE id = ?", view.revision);
    const stored = JSON.parse(row.mcp_pin);
    stored.fake.tools = stored.fake.tools.map((tool) => ({ ...tool, inputSchema: REMOTE_REF }));
    assert.equal((await db.run("UPDATE revisions SET mcp_pin = ? WHERE id = ?", JSON.stringify(stored), row.id)).changes, 1);
  } finally {
    await db.close();
  }
  assert.deepEqual((await api("GET", `/agents/${name}`)).body.mcp_pin.fake.tools.map((tool) => tool.input_schema), [REMOTE_REF], "the pin holds the remote $ref");
  return view;
}

/** What a start of that agent is refused with: the save's words for the grant. */
const NOT_RUNNABLE = REFUSED("codex");

test("codex: an agent saved with such a grant before the save refused it: its runs are refused at the start in the save's words, its next save is refused naming the tool, and a save without the tool runs", { timeout: 90_000 }, async (t) => {
  const { api, data } = await codexServe(t);
  const fake = await addFake(t, api, FINE);
  const before = await pinnedBeforeTheRefusal(api, data, fake, "old");

  // A run of it is refused at its start (before, a 202 whose run then failed when the adapter opened, in its words of the
  // same remote $ref): the tool and the $ref named, no run made, nothing sent.
  const run = await retried(api)("POST", "/agents/old/runs", { input: { content: "Hello." } });
  assert.deepEqual([run.status, run.body.error?.code, run.body.error?.message], [409, "agent_not_runnable", NOT_RUNNABLE], JSON.stringify(run.body));
  assert.deepEqual(run.body.error.details.unbound, ["mcp:fake/ref"]);
  assert.equal((await api("GET", "/agents/old/runs")).body.runs.length, 0, "no run made");

  // Its next save is refused, naming the tool; the agent keeps its revision.
  const definition = { ...before.definition };
  delete definition.version;
  const resaved = await api("PUT", "/agents/old/definition", { definition });
  assert.equal(resaved.status, 422, JSON.stringify(resaved.body));
  assert.equal(resaved.body.error.fields.find((issue) => issue.field === "definition.tools[0]")?.message, REFUSED("codex"), JSON.stringify(resaved.body));
  assert.equal((await api("GET", "/agents/old")).body.revision, before.revision, "the revision as saved");

  // The person's fix: save it without that tool, and it runs.
  const without = await api("PUT", "/agents/old/definition", { definition: { ...definition, tools: [] } });
  assert.equal(without.status, 200, JSON.stringify(without.body));
  assert.equal((await retried(api)("POST", "/agents/old/runs", { input: { content: "Hello." } })).status, 202);
  assert.equal(calls(fake).length, 0, "nothing was sent to the server");
});

/** A receiver on loopback for the outbound webhook: each POST's body, kept. */
async function receiver(t) {
  const got = [];
  const server = createServer((req, res) => {
    if (stranger(req, res, { own: (at) => at === "/hook" })) return;
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => (got.push(JSON.parse(body)), res.writeHead(200).end()));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.close(resolve), server.closeAllConnections())));
  return { url: `http://127.0.0.1:${server.address().port}/hook`, got };
}

test("codex: a schedule on such an agent fails each firing in the save's words, and five in a row turn it off, the fifth trigger.failed saying so", { timeout: 120_000 }, async (t) => {
  const hook = await receiver(t);
  const clock = fakeClock("2026-06-01T00:00:00Z");
  const { api, data } = await codexServe(t, { webhookPrivateTargets: true, triggerClock: clock });
  assert.equal((await api("PUT", "/settings/webhook", { url: hook.url })).status, 201);
  const fake = await addFake(t, api, FINE);
  await pinnedBeforeTheRefusal(api, data, fake, "old");
  // No spend cap: the stand-in's model has no price here, which a cap would refuse on its own.
  const nightly = schedule("old", { every_s: 60, start_at: "2026-06-01T00:01:00Z" });
  delete nightly.target.max_cost_usd;
  const { body } = await api("POST", "/triggers", nightly);
  assert.ok(body.id, JSON.stringify(body));
  for (const n of [1, 2, 3, 4, 5]) {
    clock.to(`2026-06-01T00:0${n}:00Z`);
    const [firing] = await firings(api, body.id, n);
    assert.deepEqual([firing.status, firing.error?.code, firing.error?.message], ["failed", "agent_not_runnable", NOT_RUNNABLE], JSON.stringify(firing));
  }
  const off = (await api("GET", `/triggers/${body.id}`)).body;
  assert.deepEqual([off.enabled, off.failures_in_a_row, off.disabled?.reason], [false, 5, "auto_paused"]);
  const failed = await until(() => {
    const got = hook.got.filter((message) => message.type === "trigger.failed");
    return got.length === 5 && got;
  }, 30_000, "five trigger.failed messages");
  assert.deepEqual(failed.map((message) => [message.data.error.message, message.data.auto_paused]).sort(([, a], [, b]) => Number(a) - Number(b)), [...Array(4).fill([NOT_RUNNABLE, false]), [NOT_RUNNABLE, true]], "each names the tool; the fifth says it turned the trigger off");
  assert.equal(calls(fake).length, 0, "nothing was sent to the server");
});

const calls = (fake) => fake.log.filter((entry) => entry.method === "tools/call");
