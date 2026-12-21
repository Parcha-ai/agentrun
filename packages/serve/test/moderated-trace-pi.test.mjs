// A pi run the provider's content filter stopped ends its trace's invoke_agent span `moderated`, the code its run read
// serves, in the runner's own process and in a run's own process alike. pi's turn fails with no words of its own (its
// model error is its journal's alone), so its end says only that the run gave no answer; the run read finds the model
// error in the journal (store-view.ts endErrorOf), and the trace reads the same answer's words, held beside the end for
// the trace alone (loop-trace.ts withModelError). Nothing else changes: the end the journal keeps and a run's process
// posts, the run read, its error's code and words are what they were. Any other model error stays `run-failed`. The faux
// model (fixtures/faux-model.mjs) and the SDK's in-memory exporter: no key, no network, no OTLP endpoint reached.
import assert from "node:assert/strict";
import { test } from "node:test";
import { serialize } from "node:v8";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CONTENT_FILTERED } from "@parcha/agentrun-kernel";
import { agent, follow, journalOf, scratch, serve } from "./support.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";

const FAUX_HARNESS = new URL("./fixtures/faux-harness.mjs", import.meta.url).pathname;
const WEB_HOLD = new URL("./fixtures/faux-web-hold.mjs", import.meta.url).pathname;

const { genAiTracing } = await import("../dist/otel/tracer.js");
const { traceFailure, withModelError } = await import("../dist/runner/loop-trace.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");

// Only turns tracing on: the exporter is the one spans go to.
const ON = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://otlp.invalid:4318" };
const ERROR = 2; // SpanStatusCode.ERROR
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const WORDS = "The model provider stopped this answer (its content filter). Rephrase the request, or try another model.";
/** pi-ai's words for a content-filter stop on each API, as the faux model ends its answer with them. */
const SAID = { responses: "Response incomplete: content_filter", completions: "Provider finish_reason: content_filter", anthropic: "The model refused to complete the request" };
/** A model error that is no content filter, on the same path (pi's turn fails with no words of its own): a provider
 *  that refused the key, which is never retried. */
const OTHER = "Fail with a refused key";
/** The end a pi run's failed turn is journaled with, for both: its model error is the journal's alone. */
const PI_END = { state: "failed", summary: "the run gave no answer (failed)", cause: "model_error" };
/** The fields that end has, its cost and metrics beside them. */
const END_FIELDS = ["cause", "costUsd", "metrics", "state", "summary"];

function memoryTracing() {
  const exporter = new InMemorySpanExporter();
  return { exporter, tracing: genAiTracing(ON, { exporter, log: () => {} }) };
}

/** The run's invoke_agent span, once it has ended. */
async function runSpan(exporter, runId, ms = 30_000) {
  for (const end = Date.now() + ms; ; await sleep(25)) {
    const span = exporter.getFinishedSpans().find((one) => one.attributes["gen_ai.operation.name"] === "invoke_agent" && one.attributes["gen_ai.conversation.id"] === runId);
    if (span) return span;
    assert.ok(Date.now() < end, `${runId}: no invoke_agent span ended`);
  }
}

/** One pi run of agent `name` asked `content`, to its failed end: its run read, its journaled end and its span. In the
 *  runner's process, or (`own`) a process of its own whose trace its runner makes from what it posts. */
async function piRun(t, name, content, { own = false } = {}) {
  const { exporter, tracing } = memoryTracing();
  const server = await serve(t, own ? { childRuns: { tracing } } : { runTracing: tracing });
  assert.equal((await server.api("POST", "/agents", agent(name, {}))).status, 201);
  const started = await server.api("POST", `/agents/${name}/runs`, { input: { content } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(server.api, runId, ["failed"], { deadlineMs: 50_000 });
  const read = (await server.api("GET", `/runs/${runId}`)).body;
  const end = journalOf(server.data, runId).findLast((entry) => entry.kind === KINDS.end);
  const span = await runSpan(exporter, runId);
  return { read, end: end?.data, span: { status: span.status.code, type: span.attributes["error.type"] ?? null } };
}

for (const [api, said] of Object.entries(SAID)) {
  test(`pi in the runner's process: a content-filter stop (pi-ai's words on the ${api} API) ends the run's span moderated, as its run read serves it`, { timeout: 90_000 }, async (t) => {
    const { read, span } = await piRun(t, `trace-filtered-${api}`, `Stop on the content filter (${api}).`);
    assert.deepEqual([read.status, read.error?.code], ["failed", "moderated"], JSON.stringify(read.error));
    assert.deepEqual(span, { status: ERROR, type: "moderated" }, `${api}: ${said}`);
  });
}

test("pi in the runner's process: any other model error (a refused key) ends the run's span run-failed, its run read run_failed", { timeout: 90_000 }, async (t) => {
  const { read, span } = await piRun(t, "trace-other", OTHER);
  assert.deepEqual([read.status, read.error?.code], ["failed", "run_failed"], JSON.stringify(read.error));
  assert.deepEqual(span, { status: ERROR, type: "run-failed" });
});

test("pi in a run's own process: its posted trace ends the span moderated for a content-filter stop, run-failed for any other model error", { timeout: 180_000 }, async (t) => {
  const filtered = await piRun(t, "own-filtered", "Stop on the content filter (anthropic).", { own: true });
  assert.deepEqual([filtered.read.error?.code, filtered.span], ["moderated", { status: ERROR, type: "moderated" }], JSON.stringify(filtered.read.error));
  const other = await piRun(t, "own-other", OTHER, { own: true });
  assert.deepEqual([other.read.error?.code, other.span], ["run_failed", { status: ERROR, type: "run-failed" }], JSON.stringify(other.read.error));
});

test("the served read and the journaled end are what they were: the end's words, its class and fields, the run's error, in each process", { timeout: 240_000 }, async (t) => {
  for (const own of [false, true]) {
    const filtered = await piRun(t, `same-filtered-${own}`, "Stop on the content filter (responses).", { own });
    const other = await piRun(t, `same-other-${own}`, OTHER, { own });
    for (const [what, run] of [["filtered", filtered], ["other", other]]) {
      const { state, summary, cause } = run.end;
      assert.deepEqual({ state, summary, cause }, PI_END, `${what}, own process ${own}: the journaled end's state, words and class`);
      assert.deepEqual(Object.keys(run.end).sort(), END_FIELDS, `${what}, own process ${own}: and no field besides`);
      assert.ok(!JSON.stringify(run.end).includes(SAID.responses), `${what}: the provider's words are not on the end`);
    }
    assert.deepEqual(filtered.read.error, { code: "moderated", message: WORDS, retryable: false }, `own process ${own}`);
    assert.deepEqual(other.read.error, { code: "run_failed", message: '401: {"message":"User not found","code":401}', retryable: false, details: { reason: "model_error", model: "faux/faux-1", status: 401 } }, `own process ${own}`);
  }
});

test("the model error held for a trace is never on the end: its JSON, a V8 copy (a run's process posts its end so) and a structured clone are the bare end's", () => {
  const bare = () => ({ state: "failed", error: { code: "run-failed", message: PI_END.summary, cause: "model_error" } });
  const held = withModelError(bare(), SAID.responses);
  assert.deepEqual(held, bare());
  assert.equal(JSON.stringify(held), JSON.stringify(bare()));
  assert.deepEqual(serialize(held), serialize(bare()));
  assert.deepEqual(structuredClone(held), bare());
  assert.equal(traceFailure(held), "moderated", "the trace reads it");
  assert.equal(traceFailure(structuredClone(held)), "run-failed", "a copy carries none of it");
  assert.equal(traceFailure(withModelError(bare(), "500 the provider failed")), "run-failed", "any other model error keeps the end's code");
  assert.equal(traceFailure(withModelError(bare(), undefined)), "run-failed");
  assert.equal(traceFailure(withModelError({ state: "ended" }, SAID.anthropic)), undefined, "an end that did not fail has no failure");
});

// A CLI's turn that fails with no words of its own reads no earlier turn's error: the held turn failed on the content
// filter with a message queued behind it (its error answer stays in the journal), the follow-up's turn then failed with
// no words. Its run read serves run_failed (the newest row is no error), and its span ends run-failed with it.
test("a CLI run whose earlier queued turn failed on the content filter, its last turn failing with no words, ends its span run-failed, as its run read serves", { timeout: 90_000 }, async (t) => {
  const { exporter, tracing } = memoryTracing();
  const server = await serve(t, { runTracing: tracing, harnessTable: fauxTable(FAUX_HARNESS), fauxWeb: WEB_HOLD });
  const go = join(await scratch(t), "go");
  const phrase = `Fail a turn held until ${go} with: ${CONTENT_FILTERED}, then the follow-up's with no words.`;
  assert.equal((await server.api("POST", "/agents", agent("cli-behind", { harness: "codex", instructions: phrase, tools: ["web_fetch"] }))).status, 201);
  const started = await server.api("POST", "/agents/cli-behind/runs", { input: { content: "hi" } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  await follow(server.api, runId, ["working"], { deadlineMs: 30_000 });
  for (const end = Date.now() + 30_000; !(await server.api("GET", `/runs/${runId}/timeline`)).body.rows.some((row) => row.kind === "user_message"); await sleep(50)) assert.ok(Date.now() < end, "the first turn has the person's message");
  const sent = await server.api("POST", `/runs/${runId}/messages`, { content: "and then?" });
  // Codex steers mid-turn (its facts), so the API answers steer; this faux session takes no steer, so the runner still
  // sends it as the turn behind the failed one.
  assert.deepEqual([sent.status, sent.body.mode], [202, "steer"], JSON.stringify(sent.body));
  await writeFile(go, "");
  await follow(server.api, runId, ["failed"], { deadlineMs: 50_000 });
  const read = (await server.api("GET", `/runs/${runId}`)).body;
  const answers = journalOf(server.data, runId).filter((entry) => entry.kind === "pi.assistant").map((entry) => entry.model?.[0]?.errorMessage);
  assert.ok(answers.some((words) => words?.endsWith(CONTENT_FILTERED)), `the earlier turn's error answer is in the journal: ${JSON.stringify(answers)}`);
  assert.equal(read.error?.code, "run_failed", JSON.stringify(read.error));
  const span = await runSpan(exporter, runId);
  assert.deepEqual({ status: span.status.code, type: span.attributes["error.type"] }, { status: ERROR, type: "run-failed" });
});
