// A provider's content filter stopping an answer fails the run `moderated` (the contract's own run error code), in plain
// words a person can act on, on every harness: pi (pi-ai's words for the stop on each API), and claude-agent and codex
// (the turn the harness ended with the kernel's content-filter text). The provider's own words stay on the Timeline's
// error row, the request's record, never in the run's error. Any other failure stays run_failed. The faux model and the
// faux harness, and the Claude CLI itself against a local endpoint: no key, no network.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { complete } from "@earendil-works/pi-ai/compat";
import { contentFiltered } from "../dist/content-filter.js";
import { agent, follow, serve } from "./support.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";

const FAUX_HARNESS = new URL("./fixtures/faux-harness.mjs", import.meta.url).pathname;
const WORDS = "The model provider stopped this answer (its content filter). Rephrase the request, or try another model.";
/** The text a claude-agent or codex turn the provider's content filter stopped ends with (the kernel's CONTENT_FILTERED). */
const FILTERED = "content_filter: the model provider stopped this answer";

async function failedRun(api, name, body, content) {
  assert.equal((await api("POST", "/agents", agent(name, body))).status, 201);
  const started = await api("POST", `/agents/${name}/runs`, { input: { content } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["failed"], { deadlineMs: 50_000 });
  const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
  const rows = (await api("GET", `/runs/${started.body.run_id}/timeline`)).body.rows ?? [];
  return { run, errors: rows.filter((r) => r.kind === "error").map((r) => r.text), reasons: rows.filter((r) => r.kind === "error").map((r) => r.reason) };
}

const SAID = { responses: "Response incomplete: content_filter", completions: "Provider finish_reason: content_filter", anthropic: "The model refused to complete the request" };
for (const [api, said] of Object.entries(SAID)) {
  test(`pi: a provider's content filter (pi-ai's words on the ${api} API) fails the run moderated, in plain words; the Timeline keeps the provider's`, { timeout: 60_000 }, async (t) => {
    const { api: call } = await serve(t);
    const { run, errors } = await failedRun(call, `filtered-${api}`, {}, `Stop on the content filter (${api}).`);
    assert.deepEqual([run.status, run.error?.code, run.error?.message, run.error?.retryable], ["failed", "moderated", WORDS, false], JSON.stringify(run.error));
    assert.ok(errors.some((text) => text?.includes(said)), `the provider's words on the Timeline: ${JSON.stringify(errors)}`);
  });
}

// OpenAI's refusal on a safety policy (cyber_policy, bio_policy: the kernel's PROVIDER_REFUSAL_CODES) ends a pi run in
// pi-ai's words for a Responses stream that ended response.failed, `<code>: <the provider's words>`, which tell the reader
// to apply for OpenAI's access program. Pinned on pi-ai itself, against a local Responses endpoint.
async function piFailedWith(code, words) {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const events = [
        { type: "response.created", response: { id: "resp_1", object: "response", status: "in_progress" } },
        { type: "response.failed", response: { id: "resp_1", object: "response", status: "failed", error: { code, message: words }, incomplete_details: null, usage: null } },
      ];
      res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const model = { id: "gpt-6.1-sol", name: "gpt-6.1-sol", api: "openai-responses", provider: "openai", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1_000 };
    const answer = await complete(model, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }, { apiKey: "not-a-secret" });
    assert.equal(answer.stopReason, "error");
    return answer.errorMessage;
  } finally {
    server.close();
  }
}

test("pi: OpenAI's refusal on a safety policy reads as a provider's content-filter stop, from pi-ai's own words for it, by its code alone", { timeout: 30_000 }, async () => {
  const said = "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. Apply for Daybreak access before retrying.";
  for (const code of ["cyber_policy", "bio_policy"]) {
    const message = await piFailedWith(code, said);
    assert.equal(message, `${code}: ${said}`, "pi-ai's words: the code, then the provider's");
    assert.equal(contentFiltered(message), true, message);
  }
  // A guard: any other failed answer, and a refusal's code anywhere but first, stay run_failed.
  assert.equal(contentFiltered(await piFailedWith("server_error", said)), false);
  assert.equal(contentFiltered(`the tool said cyber_policy: ${said}`), false);
  assert.equal(contentFiltered(`Cyber_policy: ${said}`), false);
});

for (const code of ["cyber_policy", "bio_policy"]) {
  test(`pi: a run OpenAI refused on its ${code} fails moderated, in plain words, never the provider's; the Timeline keeps the provider's`, { timeout: 60_000 }, async (t) => {
    const { api } = await serve(t);
    const { run, errors } = await failedRun(api, `refused-${code.replace("_", "-")}`, {}, `Stop on the safety policy (${code}).`);
    assert.deepEqual([run.status, run.error?.code, run.error?.message, run.error?.retryable], ["failed", "moderated", WORDS, false], JSON.stringify(run.error));
    assert.ok(errors.some((text) => text?.startsWith(`${code}: `)), `the provider's words on the Timeline: ${JSON.stringify(errors)}`);
  });
}

test("pi: a guard: a failed answer with any other code stays run_failed, in its own words", { timeout: 60_000 }, async (t) => {
  const { api } = await serve(t);
  const { run } = await failedRun(api, "failed-server-error", {}, "Stop on the safety policy (server_error).");
  assert.deepEqual([run.status, run.error?.code], ["failed", "run_failed"], JSON.stringify(run.error));
});

for (const harness of ["claude-agent", "codex"]) {
  test(`${harness}: a turn the harness ended on the provider's content filter fails the run moderated, in plain words`, { timeout: 60_000 }, async (t) => {
    const { api } = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS) });
    const { run, reasons } = await failedRun(api, `filtered-${harness}`, { harness, instructions: `Fail with: ${FILTERED}` }, "What is 2 plus 2?");
    assert.deepEqual([run.status, run.error?.code, run.error?.message, run.error?.retryable], ["failed", "moderated", WORDS, false], JSON.stringify(run.error));
    // The run's error is moderated, with no class: its timeline row says none either, never a harness's failure.
    assert.deepEqual([run.error?.details?.reason, reasons], [undefined, [undefined]], JSON.stringify(run.error));
  });
}

/** An Anthropic Messages stream whose provider stopped the answer on its content filter (`stop_reason: "refusal"`). */
function refusedStream() {
  const usage = { input_tokens: 12, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 };
  const events = [
    ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, stop_sequence: null, usage } }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "refusal", stop_sequence: null }, usage }],
    ["message_stop", { type: "message_stop" }],
  ];
  return events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

test("claude-agent on the Claude CLI: a provider that stops every answer on its content filter ends the run moderated, after one request", { timeout: 120_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" }, async (t) => {
  // The CLI handles a refusal its own way (a retry, a fallback model) and would ask for the refused answer again; the
  // session's model proxy reads the stop and the harness ends the turn at the first.
  const asked = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const path = new URL(req.url, "http://x").pathname;
      if (req.method === "POST" && path === "/v1/messages/count_tokens") return void res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":12}');
      if (req.method !== "POST" || path !== "/v1/messages") return void res.writeHead(404).end();
      asked.push(path);
      res.writeHead(200, { "content-type": "text/event-stream" }).end(refusedStream());
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  delete process.env.AGENT_MODEL_BASE_URL;
  Object.assign(process.env, { ANTHROPIC_API_KEY: `not-a-secret-${"anthropic"}`, ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, AGENT_MODEL: "anthropic/claude-haiku-5-5" });
  const { api } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("filtered-cli", { harness: "claude-agent", model: "anthropic/claude-haiku-5-5" }))).status, 201);
  const started = await api("POST", "/agents/filtered-cli/runs", { input: { content: "What is 2 plus 2?" } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  // However the CLI ends it (failed, completed or waiting on the person), so a run that does not fail reads as such.
  await follow(api, started.body.run_id, ["failed", "completed", "cancelled", "input_required"], { deadlineMs: 90_000 });
  const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.deepEqual([run.status, run.error?.code, run.error?.message], ["failed", "moderated", WORDS], JSON.stringify(run.error));
  assert.equal(asked.length, 1, `one paid request reached the provider, not ${asked.length}`);
});

test("a guard: any other failure stays run_failed, with its own words", { timeout: 60_000 }, async (t) => {
  const { api } = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS) });
  const { run } = await failedRun(api, "fails-plainly", { harness: "claude-agent", instructions: "Fail with: the faux turn failed on purpose" }, "What is 2 plus 2?");
  assert.deepEqual([run.status, run.error?.code], ["failed", "run_failed"], JSON.stringify(run.error));
  assert.ok(!String(run.error?.message).includes("content filter"), run.error?.message);
});
