// x-landed, a root keyword of an agent's output schema (landed.ts): an agentic run whose agent was given one of the named
// tools, and whose journal holds no call of one that landed, gets a review with the schema's `unless`: a run that would
// read Completed reads "Needs review", a failed one stays failed. Billing does not move.
// Pi with a faux model and claude-agent with a fake Anthropic API, both against the fake MCP server. No key, no network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { withToolSearch } from "./fixtures/claude-tool-search.mjs";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { KEY } from "./fixtures/faux-monid.mjs";
import { agent, follow, responsesEndpoint, retried, serve as serveOf, withEnv } from "./support.mjs";
import { wireName } from "../dist/catalog.js";

const FAUX = new URL("./fixtures/faux-landed.mjs", import.meta.url).pathname;
const TOKEN = `not-a-secret-${"mcp-bearer-0123456789"}`;
const serve = (t, options) => (withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }), serveOf(t, options));

const UNLESS = "The review was never posted.";
const LANDED = { any_of: [{ tool: "post_review", args: { event: "COMMENT" } }, { tool: "post_review_in_a_thread_whose_name_is_too_long_for_a_wire_name" }], unless: UNLESS };
const SCHEMA = { type: "object", required: ["verdict"], properties: { verdict: { type: "string" } }, "x-landed": LANDED };
const POST = "post_review";
const LONG = LANDED.any_of[1].tool;

const tool = {
  description: "Post a review.",
  input: { type: "object", properties: { body: { type: "string" }, event: { type: "string" }, fail: { type: "boolean" } }, required: ["body"] },
  run: ({ fail }) => ({ content: [{ type: "text", text: fail ? "refused" : "posted" }], ...(fail ? { isError: true } : {}) }),
};

async function setUp(t, options = {}) {
  const server = await serve(t, { faux: FAUX, harnesses: true, ...options });
  const fake = await startFakeMcp({ token: TOKEN });
  fake.tools[POST] = tool;
  fake.tools[LONG] = tool;
  t.after(() => fake.close());
  const saved = await server.api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return { ...server, fake };
}

const make = async (api, id, extra = {}) => {
  const made = await retried(api)("POST", "/agents", agent(id, { tools: [`mcp:fake/${POST}`, `mcp:fake/${LONG}`], tool_settings: { "mcp:fake/*": { permission: "allow" } }, output_schema: SCHEMA, ...extra }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
};
// The long tool's wire name is hashed (catalog.ts wireName): matched by its own name all the same.
const call = (name, args) => `Call ${wireName(`mcp:fake/${name}`)} with ${JSON.stringify(args)}`;
const GOOD = { body: "Looks right.", event: "COMMENT" };

async function ran(api, id, content, until = ["completed"]) {
  const started = await retried(api)("POST", `/agents/${id}/runs`, { input: { content } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(api, runId, until, { deadlineMs: 90_000 });
  return { runId, run: (await api("GET", `/runs/${runId}`)).body };
}

const needsReview = (run) => {
  assert.equal(run.status, "completed", JSON.stringify(run));
  assert.deepEqual({ ...run.review, at: undefined }, { kind: "not_landed", node: null, reason: UNLESS, at: undefined });
  assert.equal(run.review.at, run.ended_at);
  assert.equal(run.error, null);
  assert.deepEqual(run.result.output, { verdict: "ok" }, "its answer is kept");
};
/** A run that failed with its call never landed: failed as it would be, the review beside it. */
const failedNotLanded = (run) => {
  assert.equal(run.status, "failed", JSON.stringify(run));
  assert.ok(run.error?.message, JSON.stringify(run));
  assert.deepEqual({ ...run.review, at: undefined }, { kind: "not_landed", node: null, reason: UNLESS, at: undefined });
  assert.equal(run.review.at, run.ended_at);
};
/** What a run is billed and metered by: its status, cost and usage, without the times and ids that are its own. */
const billed = async (api, run) => {
  const own = /^(at|.*_at|.*_ms|.*Ms|run_id|id|seq|duration.*|turn_id)$/;
  const strip = (value) => JSON.parse(JSON.stringify(value ?? null, (key, one) => (own.test(key) ? undefined : one)));
  return { status: run.status, error: run.error, cost: strip(run.cost), metrics: strip(run.metrics), usage: strip((await api("GET", `/runs/${run.run_id}/usage`)).body) };
};
const completed = (run) => {
  assert.equal(run.status, "completed", JSON.stringify(run));
  assert.equal(run.review, null, JSON.stringify(run.review));
};

test("a call that landed reads Completed; none, an error result or other args reads Needs review with the reason", { timeout: 180_000 }, async (t) => {
  const { api, fake } = await setUp(t);
  await make(api, "reviewer");
  completed((await ran(api, "reviewer", call(POST, GOOD))).run);
  completed((await ran(api, "reviewer", call(LONG, { body: "In a thread." }))).run);
  const never = await ran(api, "reviewer", "Answer only.");
  needsReview(never.run);
  needsReview((await ran(api, "reviewer", call(POST, { ...GOOD, fail: true }))).run);
  needsReview((await ran(api, "reviewer", call(POST, { body: "No event." }))).run);
  needsReview((await ran(api, "reviewer", call(POST, { ...GOOD, event: "APPROVE" }))).run);
  assert.equal(fake.log.filter((entry) => entry.method === "tools/call").length, 5, "no run was asked to call again");
  const listed = (await api("GET", "/runs?scope=review")).body;
  const row = listed.runs.find((one) => one.run_id === never.runId);
  assert.equal(row?.review?.reason, UNLESS, JSON.stringify(listed));
  assert.equal(listed.runs.length, 4);
});

test("an agent given none of the named tools, or with no x-landed, completes as before", { timeout: 120_000 }, async (t) => {
  const { api } = await setUp(t);
  await make(api, "other", { tools: [] });
  await make(api, "plain", { output_schema: { type: "object" } });
  completed((await ran(api, "other", "Answer only.")).run);
  completed((await ran(api, "plain", "Answer only.")).run);
});

test("a granted tool whose server handed the run no credential was never offered, and the run needs review", { timeout: 120_000 }, async (t) => {
  const { api, fake } = await setUp(t);
  assert.equal((await api("PUT", "/settings/mcp-servers/later", { url: fake.url, auth: { type: "per_run", headers: { authorization: `Bearer ${TOKEN}` } } })).status, 200);
  await make(api, "unconnected", { tools: [`mcp:later/${POST}`], tool_settings: { "mcp:later/*": { permission: "allow" } } });
  needsReview((await ran(api, "unconnected", "Answer only.")).run);
  await make(api, "unconnected-whole-server", { tools: ["mcp:later/*"], tool_settings: { "mcp:later/*": { permission: "allow" } } });
  needsReview((await ran(api, "unconnected-whole-server", "Answer only.")).run);
  assert.equal(fake.log.filter((entry) => entry.method === "tools/call").length, 0);
});

test("a monid endpoint, named as it is granted, lands by its own name, its grant or its provider's", { timeout: 120_000 }, async (t) => {
  withEnv(t, { MONID_API_KEY: KEY });
  const { api } = await setUp(t, { fauxMonid: new URL("./fixtures/faux-monid.mjs", import.meta.url).pathname });
  const ENRICH = "monid:faux/person/enrich";
  const output_schema = { ...SCHEMA, "x-landed": { any_of: [{ tool: ENRICH }], unless: UNLESS } };
  for (const [id, grant] of [["endpoint", ENRICH], ["provider", "monid:faux/*"]]) {
    await make(api, id, { tools: [grant], tool_settings: { [grant]: { permission: "allow" } }, output_schema });
    completed((await ran(api, id, `Call ${wireName(ENRICH)} with ${JSON.stringify({ body: { name: "Ada" } })}`)).run);
    needsReview((await ran(api, id, "Answer only.")).run);
  }
});

test("a follow-up message to a run that needs review is taken, and a call that lands then clears it", { timeout: 120_000 }, async (t) => {
  const { api } = await setUp(t);
  await make(api, "reviewer");
  const { runId, run } = await ran(api, "reviewer", "Answer only.");
  needsReview(run);
  const follows = async (content) => {
    const before = (await api("GET", `/runs/${runId}`)).body.ended_at;
    const sent = await api("POST", `/runs/${runId}/messages`, { content });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    await follow(api, runId, ["completed"], { deadlineMs: 60_000, done: () => true });
    for (let i = 0; i < 600; i++) {
      const now = (await api("GET", `/runs/${runId}`)).body;
      if (now.status === "completed" && now.ended_at !== before) return now;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail("the follow-up's turn ends");
  };
  needsReview(await follows("Still only answer."));
  completed(await follows(call(POST, GOOD)));
  completed(await follows("Answer only."));
});

test("a run a person stopped is left as it was, with no review", { timeout: 120_000 }, async (t) => {
  const { api, fake } = await setUp(t);
  fake.tools.wait = { description: "Wait.", input: { type: "object", properties: {} }, run: (_args, extra) => new Promise((resolve) => { const timer = setTimeout(() => resolve({ content: [] }), 30_000); timer.unref(); extra?.signal?.addEventListener("abort", () => (clearTimeout(timer), resolve({ content: [] })), { once: true }); }) };
  assert.equal((await api("POST", "/settings/mcp-servers/fake/refresh")).status, 200);
  await make(api, "reviewer", { tools: [`mcp:fake/${POST}`, "mcp:fake/wait"] });
  const started = await retried(api)("POST", "/agents/reviewer/runs", { input: { content: call("wait", {}) } });
  const runId = started.body.run_id;
  for (let i = 0; !fake.log.some((entry) => entry.tool === "wait"); i++) {
    assert.ok(i < 600, "the call reaches the server");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal((await api("POST", `/runs/${runId}/stop`, {})).status, 200);
  await follow(api, runId, ["input_required", "cancelled"], { deadlineMs: 60_000 });
  const stopped = (await api("GET", `/runs/${runId}`)).body;
  assert.equal(stopped.status, "input_required", JSON.stringify(stopped));
  assert.equal(stopped.review, null);
});

test("a failed run stays failed with its error, and its review says the schema's reason and nothing else", { timeout: 120_000 }, async (t) => {
  const { api } = await setUp(t);
  await make(api, "reviewer");
  await make(api, "plain", { output_schema: { type: "object" } });
  for (const [content, code] of [["Fail", "run_failed"], ["Filter", "moderated"]]) {
    const run = (await ran(api, "reviewer", content, ["failed"])).run;
    failedNotLanded(run);
    assert.equal(run.error.code, code, JSON.stringify(run.error));
    const without = (await ran(api, "plain", content, ["failed"])).run;
    assert.deepEqual(run.error, without.error, "its error is as without the keyword");
    assert.equal(without.review, null);
  }
  const listed = (await api("GET", "/runs?scope=review")).body.runs.filter((row) => row.review);
  assert.deepEqual(listed.map((row) => [row.status, row.review.reason]), [["failed", UNLESS], ["failed", UNLESS]]);
});

test("a run cut at the model's output limit needs review with the same reason; one its cap cut stays failed with it", { timeout: 120_000 }, async (t) => {
  const endpoint = await responsesEndpoint(t, "The report so far", 10, { incomplete: true });
  withEnv(t, { AGENT_MODEL_BASE_URL: endpoint.url, AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, AGENT_MODEL: "cut-model", AGENT_MODEL_PRICE: "0,1" }, ["AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY", "AGENT_MODEL", "AGENT_MODEL_PRICE"]);
  const { api } = await setUp(t, { faux: undefined });
  await make(api, "reviewer");
  await make(api, "plain", { output_schema: { type: "object" } });
  const cut = (await ran(api, "reviewer", "Write the report.")).run;
  assert.equal(cut.status, "completed", JSON.stringify(cut));
  assert.equal(cut.result.cut?.reason, "output_limit", JSON.stringify(cut.result));
  assert.deepEqual({ ...cut.review, at: undefined }, { kind: "not_landed", node: null, reason: UNLESS, at: undefined });
  const whole = (await ran(api, "plain", "Write the report.")).run;
  assert.equal(whole.review, null);
  assert.ok(cut.cost.usd > 0, JSON.stringify(cut.cost));
  assert.deepEqual(await billed(api, cut), await billed(api, whole), "billed as without the keyword");
  const capped = async (id) => {
    const started = await retried(api)("POST", `/agents/${id}/runs`, { input: { content: "Write the report." }, max_cost_usd: 0.016 });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(api, started.body.run_id, ["failed"], { deadlineMs: 90_000 });
    return (await api("GET", `/runs/${started.body.run_id}`)).body;
  };
  const byCap = await capped("reviewer");
  failedNotLanded(byCap);
  assert.deepEqual(byCap.error.details, { reason: "cap_cut" }, JSON.stringify(byCap.error));
  const plain = await capped("plain");
  assert.equal(plain.review, null);
  assert.deepEqual(await billed(api, byCap), await billed(api, plain), "billed as without the keyword");
});

test("the same run with its call landed and not: the same served status, cost and usage", { timeout: 120_000 }, async (t) => {
  const { api } = await setUp(t);
  // The two schemas differ in one word of the same length, so the model is sent as much: one call lands it, one does not.
  const wanting = (event) => ({ ...SCHEMA, "x-landed": { any_of: [{ tool: POST, args: { event } }], unless: UNLESS } });
  await make(api, "met", { output_schema: wanting("COMMENT") });
  await make(api, "not", { output_schema: wanting("APPROVE") });
  const met = (await ran(api, "met", call(POST, GOOD))).run;
  const unmet = (await ran(api, "not", call(POST, GOOD))).run;
  completed(met);
  needsReview(unmet);
  const [a, b] = [await billed(api, met), await billed(api, unmet)];
  assert.equal(a.status, "completed");
  assert.ok(a.cost.tokens.input > 0 && a.usage.lines.length, JSON.stringify(a));
  assert.deepEqual(b, a);
});

test("a call made from a codemode script counts", { timeout: 120_000 }, async (t) => {
  const { api } = await setUp(t);
  await make(api, "scripted");
  const script = `return await tools.mcp__fake__${POST}(${JSON.stringify(GOOD)});`;
  completed((await ran(api, "scripted", `Call codemode with ${JSON.stringify({ script })}`)).run);
});

test("claude-agent: the CLI's mcp__hands__ spelling lands, and an error result does not", { timeout: 240_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  const wire = `mcp__hands__mcp__fake__${POST}`;
  const anthropic = await fakeAnthropic({
    reply: withToolSearch((request) => {
      if (JSON.stringify(request.body.messages).includes("Refuse this one")) return { refusal: { creditToken: "not-a-secret-credit" } };
      if (Object.keys(request.results).length || !request.tools.includes(wire)) return { text: 'Done.\n\n```json\n{"verdict":"ok"}\n```' };
      const fail = JSON.stringify(request.body.messages).includes("Post a bad review");
      return { tool: { name: wire, input: { ...GOOD, ...(fail ? { fail: true } : {}) } } };
    }),
  });
  t.after(() => anthropic.close());
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  delete process.env.AGENT_MODEL_BASE_URL;
  Object.assign(process.env, { ANTHROPIC_API_KEY: `not-a-secret-${"anthropic"}`, ANTHROPIC_BASE_URL: anthropic.url, AGENT_MODEL: "anthropic/claude-haiku-4-5" });
  const { api } = await setUp(t, { faux: undefined });
  await make(api, "claude-reviewer", { harness: "claude-agent", model: "anthropic/claude-haiku-4-5", tools: [`mcp:fake/${POST}`] });
  completed((await ran(api, "claude-reviewer", "Post a review.")).run);
  needsReview((await ran(api, "claude-reviewer", "Post a bad review.")).run);
  const refused = (await ran(api, "claude-reviewer", "Refuse this one.", ["failed"])).run;
  failedNotLanded(refused);
  assert.equal(refused.error.code, "moderated", JSON.stringify(refused.error));
});

test("a save refuses an x-landed of another shape, by field", { timeout: 60_000 }, async (t) => {
  const { api } = await serve(t);
  const one = { tool: "post_review" };
  const bad = [
    "post_review",
    { any_of: [one] },
    { unless: UNLESS },
    { any_of: [], unless: UNLESS },
    { any_of: Array(9).fill(one), unless: UNLESS },
    { any_of: [one], unless: "" },
    { any_of: [one], unless: "x".repeat(201) },
    { any_of: [one], unless: UNLESS, more: 1 },
    { any_of: ["post_review"], unless: UNLESS },
    { any_of: [{ args: {} }], unless: UNLESS },
    { any_of: [{ tool: "" }], unless: UNLESS },
    { any_of: [{ tool: "mcp:fake/post_review" }], unless: UNLESS },
    { any_of: [{ tool: "mcp__fake__post_review" }], unless: UNLESS },
    { any_of: [{ tool: "monid__faux__person__enrich" }], unless: UNLESS },
    { any_of: [{ ...one, args: [] }], unless: UNLESS },
    { any_of: [{ ...one, when: "x" }], unless: UNLESS },
  ];
  for (const [i, landed] of bad.entries()) {
    const refused = await api("POST", "/agents", agent(`bad-${i}`, { output_schema: { type: "object", "x-landed": landed } }));
    assert.deepEqual([refused.status, refused.body.error?.fields?.map((f) => [f.field, f.reason])], [422, [["definition.output_schema.x-landed", "bad_format"]]], JSON.stringify([landed, refused.body]));
  }
  const good = await api("POST", "/agents", agent("good", { output_schema: { type: "object", "x-landed": { any_of: [one, { tool: "send", args: { to: ["a"] } }], unless: "x".repeat(200) } } }));
  assert.equal(good.status, 201, JSON.stringify(good.body));
});
