// A learning run on codex, one session claimed twice: its start, then a follow-up (POST /runs/{id}/messages) the harness
// resumes. Codex keeps a thread's first developer instructions on every resume (the stand-in plays that part:
// FAKE_CODEX_INSTRUCTIONS=history), so corrections the launch hook's host kept at the first claim and refused at the second
// would reach the model again on the same thread. A learned workflow is the same: a resumed thread keeps the dynamic tools
// it started with, so the learned_workflow tool's description would go on naming one the host refused. The harness starts a
// new thread then, given the conversation so far as a note, and the run's log says so. Text the host adds at the second claim keeps the thread: Codex not hearing it
// withholds it, which is no gap. The model is a loopback gateway that records each Responses request; the stand-in sends the
// thread's history and its tools in each.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { ended, made, overStore, runnerKnowsLearn, started } from "./learn-support.mjs";
import { landWorkflows, promoteChecked } from "./learned-workflow-seed-support.mjs";
import { agent, answerFlow, follow, scratch, serve } from "./support.mjs";
import { hookServer } from "./trigger-support.mjs";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { stranger } from "./fixtures/stranger.mjs";

const { LEARNING_JUDGE_KEY } = await import("../dist/learning-judge.js");
const { mintSecret } = await import("../dist/standard-webhooks.js");

const CORRECTION = "- Answer in tables from now on.\n";
const FIRST = "First question: what is the boiling point of water?";
const SECOND = "And once more, please.";
const FLOWS = [{ name: "brief", description: "Writes the weekly brief", workflow: { ...answerFlow(), name: "brief" } }, { name: "invoice", description: "Chases an overdue invoice", workflow: { ...answerFlow(), name: "invoice" } }];

/** A loopback model: each Responses request recorded, answered at once with one short text and its usage. */
async function gateway(t) {
  const seen = [];
  const server = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(JSON.parse(body || "{}"));
    const events = [{ type: "response.output_text.delta", delta: "Codex answered." }, { type: "response.completed", response: { usage: { input_tokens: 100, output_tokens: 10 } } }];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { seen, origin: `http://127.0.0.1:${server.address().port}` };
}

/** The keeper run claimed twice on codex, the host answering `first` then `second`: a verdict for the corrections, or one
 *  for each item by id (an item not named is kept). `flows`: the keeper has also learned FLOWS, promoted. `between`: done
 *  after the first claim ends, before the follow-up is sent. Each claim's model
 *  requests (their bodies, input and tools, as JSON text), the run's timeline rows, and how many asks the host had. */
async function twoClaims(t, { first, second, corrected = true, flows = false, between }) {
  const gw = await gateway(t);
  const dir = await scratch(t);
  const standIn = join(dir, "codex-stand-in.mjs");
  await copyStandIn(standIn);
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  Object.assign(process.env, {
    AGENTRUN_CODEX_STANDIN: "1",
    AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "responses", FAKE_CODEX_INSTRUCTIONS: "history" } }),
    AGENT_MODEL_BASE_URL: gw.origin,
    AGENT_MODEL: "gpt-test",
    AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`,
    AGENT_MODEL_PRICE: "1,2,0.5",
  });
  delete process.env.AGENT_MODEL_STRONG;
  let verdict = first;
  const hook = await hookServer(t, (res, sent) => {
    res.writeHead(200, { "content-type": "application/json" });
    const said = typeof verdict === "string" ? { corrections: verdict } : verdict;
    res.end(JSON.stringify(sent.kind === "learning_served" ? { verdicts: sent.items.map(({ id }) => ({ id, verdict: said[id] ?? "keep" })) } : { verdict: "keep" }));
  });
  const server = await serve(t, { learning: "on", faux: undefined, launchHook: { url: hook.url, secret: mintSecret() } });
  await runnerKnowsLearn(server.store);
  await made(server.api, agent("keeper", { learning: true, harness: "codex", instructions: "Answer the question." }));
  if (corrected) {
    const etag = (await server.api("GET", "/agents/keeper/learning/corrections")).headers.get("etag");
    assert.equal((await server.api("PUT", "/agents/keeper/learning/corrections", { text: CORRECTION }, { "if-match": etag })).status, 200);
  }
  if (flows) {
    await landWorkflows(server, "keeper", FLOWS);
    await promoteChecked(server, "keeper", FLOWS);
  }
  await server.store.settings.put(LEARNING_JUDGE_KEY, { v: 1, judged: true, relay: true });
  const runId = await started(server.api, "keeper", FIRST);
  assert.equal((await ended(server.api, runId, ["completed", "failed"])).view.status, "completed");
  const atFirst = gw.seen.length;
  verdict = second;
  await between?.(server);
  const sent = await server.api("POST", `/runs/${runId}/messages`, { content: SECOND });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await follow(server.api, runId, ["completed", "failed"], { deadlineMs: 90_000, done: () => gw.seen.length > atFirst });
  const { view, rows } = await ended(server.api, runId, ["completed", "failed"]);
  assert.equal(view.status, "completed", JSON.stringify(view).slice(0, 600));
  const claims = [gw.seen.slice(0, atFirst), gw.seen.slice(atFirst)].map((list) => list.map((body) => JSON.stringify({ input: body.input ?? [], tools: body.tools ?? [] })));
  assert.ok(claims[0].length && claims[1].length, `each claim asked the model: ${claims.map((c) => c.length)}`);
  const asks = hook.got.filter(({ sent: s }) => s.kind === "learning_served").length;
  return { claims, rows, asks };
}
const restarted = (rows) => JSON.stringify(rows).includes("This turn starts a new Codex conversation");
const all = (claim, text) => claim.every((input) => input.includes(text));
const none = (claim, text) => claim.every((input) => !input.includes(text));

test("codex, one session claimed twice, the host keeps the corrections and then refuses them: a new thread, the refused corrections in no request of the second claim, and the run's log says the conversation restarted", { timeout: 240_000 }, async (t) => {
  const { claims, rows, asks } = await twoClaims(t, { first: "keep", second: "refuse" });
  assert.equal(asks, 2, "one ask a claim");
  assert.ok(all(claims[0], "Answer in tables"), "setup: the first claim's thread carries the kept corrections");
  assert.ok(none(claims[1], "Answer in tables"), `the refused corrections are in no request of the second claim: ${claims[1][0]?.slice(0, 600)}`);
  assert.ok(all(claims[1], `- user: ${FIRST}`), "a new thread, given the first claim's turn as a note");
  assert.ok(restarted(rows), "the run's log says the conversation restarted");
});

test("the same refused and then kept: the same thread (Codex not hearing the added corrections withholds them)", { timeout: 240_000 }, async (t) => {
  const { claims, rows } = await twoClaims(t, { first: "refuse", second: "keep" });
  assert.ok(none(claims[0], "Answer in tables"));
  assert.ok(all(claims[1], FIRST), "the same thread: the first claim's turn is in it");
  assert.ok(!restarted(rows));
});

test("the same kept at both claims: the same thread", { timeout: 240_000 }, async (t) => {
  const { claims, rows } = await twoClaims(t, { first: "keep", second: "keep" });
  assert.ok(all(claims[1], FIRST) && all(claims[1], "Answer in tables"));
  assert.ok(!restarted(rows));
});

test("codex, an agent that learns and has learned nothing, claimed twice: the same thread", { timeout: 240_000 }, async (t) => {
  const { claims, rows, asks } = await twoClaims(t, { first: "keep", second: "keep", corrected: false });
  assert.equal(asks, 0);
  assert.ok(all(claims[1], FIRST));
  assert.ok(!restarted(rows));
});

test("codex, the host keeps a learned workflow and then refuses it: a new thread, whose learned_workflow tool neither names nor describes the refused one", { timeout: 240_000 }, async (t) => {
  const { claims, rows, asks } = await twoClaims(t, { first: {}, second: { "workflow:brief": "refuse" }, flows: true });
  assert.equal(asks, 2, "one ask a claim");
  assert.ok(all(claims[0], "Writes the weekly brief") && all(claims[0], "Chases an overdue invoice"), "setup: the first claim's tool describes both");
  assert.ok(none(claims[1], "Writes the weekly brief") && none(claims[1], '"brief"'), `the refused workflow is in no request of the second claim: ${claims[1][0]?.slice(0, 1200)}`);
  assert.ok(all(claims[1], "Chases an overdue invoice"), "the kept one is still on the tool");
  assert.ok(all(claims[1], `- user: ${FIRST}`), "a new thread, given the first claim's turn as a note");
  assert.ok(restarted(rows), "the run's log says the conversation restarted");
});

test("the same workflow refused and then kept: the same thread", { timeout: 240_000 }, async (t) => {
  const { claims, rows } = await twoClaims(t, { first: { "workflow:brief": "refuse" }, second: {}, flows: true });
  assert.ok(none(claims[0], "Writes the weekly brief"));
  assert.ok(all(claims[1], FIRST), "the same thread: the first claim's turn is in it");
  assert.ok(!restarted(rows));
});

test("codex, learned workflows and no corrections, both purged with the runs that wrote them before the second claim (its seed then holds neither): a new thread whose requests describe neither", { timeout: 240_000 }, async (t) => {
  const { claims, rows, asks } = await twoClaims(t, { first: {}, second: {}, corrected: false, flows: true, between: (server) => overStore(server, async (store) => {
    for (const runId of ["run-learned-1", "run-learned-2"]) await store.learning.purgeRun("keeper", runId);
  }) });
  assert.equal(asks, 1, "the second claim has nothing to ask about");
  assert.ok(all(claims[0], "Writes the weekly brief") && all(claims[0], "Chases an overdue invoice"), "setup: the first claim's tool describes both");
  assert.ok(none(claims[1], "Writes the weekly brief") && none(claims[1], "Chases an overdue invoice"), `no request of the second claim describes either: ${claims[1][0]?.slice(0, 1200)}`);
  assert.ok(none(claims[1], "learned_workflow"), `no request of the second claim names the learned_workflow tool, which it does not offer: ${claims[1][0]?.slice(-1200)}`);
  assert.ok(all(claims[1], `- user: ${FIRST}`), "a new thread, given the first claim's turn as a note");
  assert.ok(restarted(rows), "the run's log says the conversation restarted");
});
