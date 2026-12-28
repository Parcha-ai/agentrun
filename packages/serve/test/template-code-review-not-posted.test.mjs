// The code-review template's answer schema names the call its run is for (`x-landed`, landed.ts): a review posted on the
// pull request, in one call or as a pending review then submitted. A run that ends without one reads Needs review. On pi
// with a faux model and on Codex's stand-in, both against a fake GitHub MCP server. No key, no network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { stranger } from "./fixtures/stranger.mjs";
import { agent, follow, retried, scratch, serve, withEnv } from "./support.mjs";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { wireName } from "../dist/catalog.js";

const LANDED = JSON.parse(readFileSync(new URL("../templates/code-review/skills/review/findings.schema.json", import.meta.url), "utf8"))["x-landed"];
const UNLESS = "No review was posted. Treat this pull request as not looked at.";
// The rule alone, over an answer both stand-ins can give.
const SCHEMA = { type: "object", required: ["verdict"], properties: { verdict: { type: "string" } }, "x-landed": LANDED };
const TOKEN = `not-a-secret-${"code-review-not-posted"}`;
const WRITE = "pull_request_review_write", READ = "get_file_contents";
const PLACE = { owner: "example", repo: "shop", pullNumber: 7 };
const ONE_CALL = { ...PLACE, method: "create", event: "COMMENT", body: "Looks right." };
const PENDING = { ...PLACE, method: "create" };
const SUBMIT = { ...PLACE, method: "submit_pending", event: "COMMENT", body: "Looks right." };
const DELETE = { ...PLACE, method: "delete_pending" };

/** The gateway Codex's stand-in asks: each request answered whole, with its use. */
async function gateway(t) {
  const server = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    for await (const _ of req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\ndata: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 10 } } })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => (server.closeAllConnections(), new Promise((resolve) => server.close(resolve))));
  return `http://127.0.0.1:${server.address().port}`;
}

async function setUp(t, id, harness) {
  const { api } = await serve(t, harness === "codex" ? { faux: undefined } : { faux: new URL("./fixtures/faux-landed.mjs", import.meta.url).pathname, harnesses: true });
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  // Codex's stand-in answers with what the tool said, so the tool says an answer that meets the schema.
  const run = () => ({ content: [{ type: "text", text: 'Done.\n\n```json\n{"verdict":"ok"}\n```' }] });
  for (const name of [WRITE, READ]) fake.tools[name] = { description: name, input: { type: "object", properties: {} }, run };
  assert.equal((await api("PUT", "/settings/mcp-servers/github", { url: fake.url, auth: { type: "bearer", token: TOKEN } })).status, 200);
  const made = await retried(api)("POST", "/agents", agent(id, { ...(harness ? { harness } : {}), tools: [`mcp:github/${WRITE}`, `mcp:github/${READ}`], tool_settings: { "mcp:github/*": { permission: "allow" } }, output_schema: SCHEMA }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const ran = async (content) => {
    const started = await retried(api)("POST", `/agents/${id}/runs`, { input: { content } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
    return (await api("GET", `/runs/${started.body.run_id}`)).body;
  };
  return { ran, fake };
}
const reads = (run, reason) => {
  assert.equal(run.status, "completed", JSON.stringify(run));
  assert.equal(run.review?.reason, reason, JSON.stringify(run.review));
};

test("the package names both ways its reviewer posts, each a COMMENT, and what a run without one says", () => {
  assert.deepEqual(LANDED, {
    any_of: [{ tool: WRITE, args: { method: "create", event: "COMMENT" } }, { tool: WRITE, args: { method: "submit_pending", event: "COMMENT" } }],
    unless: UNLESS,
  });
});

test("pi: a review posted or submitted completes; none, one left pending or one deleted reads Needs review", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const { ran } = await setUp(t, "reviewer");
  const call = (args) => `Call ${wireName(`mcp:github/${WRITE}`)} with ${JSON.stringify(args)}`;
  reads(await ran(call(ONE_CALL)), undefined);
  reads(await ran(call(SUBMIT)), undefined);
  for (const content of ["Answer only.", call(PENDING), call(DELETE)]) reads(await ran(content), UNLESS);
});

test("codex: a review posted completes; one left pending, or a run that only read, reads Needs review", { timeout: 120_000 }, async (t) => {
  const standIn = join(await scratch(t), "codex-stand-in.mjs");
  await copyStandIn(standIn);
  withEnv(t, {
    AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"),
    AGENTRUN_CODEX_STANDIN: "1",
    AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote" } }),
    AGENT_MODEL_BASE_URL: await gateway(t),
    AGENT_MODEL: "gpt-test",
    AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`,
  }, ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"]);
  const { ran, fake } = await setUp(t, "codex-reviewer", "codex");
  const call = (tool, args) => `call ${wireName(`mcp:github/${tool}`).replace(/^mcp__/, "mcp_")} ${JSON.stringify(args)}`;
  reads(await ran(call(WRITE, ONE_CALL)), undefined);
  reads(await ran(call(WRITE, PENDING)), UNLESS);
  reads(await ran(call(READ, PLACE)), UNLESS);
  assert.deepEqual(fake.log.filter((entry) => entry.method === "tools/call").map((entry) => entry.tool), [WRITE, WRITE, READ]);
});
