// A run that ends failed says why, in the runner's log and on its error, wherever it failed: its run_ended line names
// the failure's class (`cause`), never the failure's words (they are the run's, served on its error under its own cut),
// and the run's error carries the same class as `details.reason` beside those words. Before, a failed run's run_ended line said
// only `status=failed`, and its error only "The run failed" or the words of whatever failed, so a run that failed before
// its harness answered could not be told from one its model refused.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";
import { fauxTable } from "./fixtures/faux-table.mjs";

const FAUX_HARNESS = new URL("./fixtures/faux-harness.mjs", import.meta.url).pathname;
/** The model a run here starts on, as its start pins it (provider/model). */
const MODEL = "faux/faux-1";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A logfmt line's fields: a quoted value holds no quote (print.ts value), so it ends at the next one.
const fields = (line) => Object.fromEntries([...line.matchAll(/([a-z_][a-z0-9_]*)=("[^"]*"|\S+)/g)].map(([, k, v]) => [k, v.replace(/^"|"$/g, "")]));

/** The fields of run `runId`'s run_ended line, once the runner has said it. */
async function endedLine(lines, runId) {
  for (let i = 0; i < 200; i++) {
    const line = lines.find((one) => / event=run_ended /.test(one) && one.includes(` run=${runId} `));
    if (line) return { ...fields(line), whole: line };
    await sleep(50);
  }
  assert.fail(`no run_ended line for ${runId}:\n${lines.join("\n")}`);
}

/** Runs agent `id` (made with `extra`) on `content` to its failed end; its run_ended line's fields and its view's error. */
async function failed(server, lines, id, content, extra = {}) {
  const { api } = server;
  assert.equal((await api("POST", "/agents", agent(id, extra))).status, 201);
  const run = await api("POST", `/agents/${id}/runs`, { input: { content } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  await follow(api, run.body.run_id, ["failed"], { deadlineMs: 55_000 });
  const line = await endedLine(lines, run.body.run_id);
  const view = (await api("GET", `/runs/${run.body.run_id}`)).body;
  return { line, error: view.error, runId: run.body.run_id };
}

test("a scoped run logs start and terminal outcome labels without workspace or failure text", { timeout: 90_000 }, async (t) => {
  const lines = [];
  const server = await serve(t, { apiOnly: true, harnessTable: fauxTable(FAUX_HARNESS), log: (line) => lines.push(line) });
  const workspace = "org:outcome-fixture";
  const scoped = (method, path, body) => server.api(method, path, body, { "agentrun-workspace": workspace });
  const created = await scoped("POST", "/agents", agent("outcome-fixture", {
    harness: "codex", instructions: "Fail with: fixture error words",
  }));
  assert.equal(created.status, 201, JSON.stringify(created.body));

  const queued = await scoped("POST", `/agents/${created.body.agent_id}/runs`, { input: { content: "hi" } });
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  const id = queued.body.run_id;
  await follow(scoped, id, ["failed"], { deadlineMs: 55_000 });
  const end = await endedLine(lines, id);
  const start = lines.find((line) => line.includes(" event=run_started ") && line.includes(` run=${id} `));
  assert.ok(start);
  assert.equal(fields(start).run_outcomes_v1, "1");
  assert.deepEqual([fields(start).analytics, fields(start).harness, fields(start).model], ["hosted", "codex", "unknown"]);
  assert.deepEqual([end.analytics, end.harness, end.model, end.failure_code, end.cause],
    ["hosted", "codex", "unknown", "run_failed", "harness_error"]);
  assert.ok(!start.includes(workspace) && !end.whole.includes(workspace) && !end.whole.includes("fixture error words"));
});

test("a run whose model's provider refused it: run_ended says model_error, and its error says it beside the provider's words", { timeout: 90_000 }, async (t) => {
  const lines = [];
  const server = await serve(t, { log: (line) => lines.push(line) });
  const gate = join(await scratch(t), "gate");
  await writeFile(gate, "");
  const { line, error } = await failed(server, lines, "refused", `Fail once ${gate} exists.`);
  assert.equal(line.status, "failed");
  assert.equal(line.cause, "model_error", JSON.stringify(line));
  assert.equal(line.said, undefined, "the line says no words of the run's");
  assert.equal(error.code, "run_failed");
  assert.match(error.message, /the provider refused the request/, JSON.stringify(error));
  // Beside the class, as data: the run's model as its start pinned it; no status, as the provider's words name none in
  // an envelope of a harness's.
  assert.deepEqual(error.details, { reason: "model_error", model: MODEL }, JSON.stringify(error));
});

test("a run whose CLI harness's turn ended on its own error: run_ended says harness_error, and its error the harness's words", { timeout: 90_000 }, async (t) => {
  const lines = [];
  const server = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS), log: (line) => lines.push(line) });
  const { line, error } = await failed(server, lines, "cli", "hi", { harness: "codex", instructions: "Fail with: the harness could not reach its door" });
  assert.equal(line.cause, "harness_error", JSON.stringify(line));
  assert.equal(line.said, undefined, "the line says no words of the run's");
  assert.match(error.message, /the harness could not reach its door/, JSON.stringify(error));
  assert.deepEqual(error.details, { reason: "harness_error", model: MODEL }, JSON.stringify(error));
});

test("a run whose provider refused it in the runner's own store-fault words: its error serves the class its end kept, model_error, not the words' platform", { timeout: 90_000 }, async (t) => {
  const lines = [];
  const server = await serve(t, { log: (line) => lines.push(line) });
  const { storeRefused } = await import("../dist/runner/run-death.js");
  const words = storeRefused("the provider wrote this");
  const { line, error } = await failed(server, lines, "store-words", `Fail in these words: ${words}`);
  assert.equal(line.cause, "model_error", JSON.stringify(line));
  assert.equal(error.message, words, JSON.stringify(error));
  // The class the run's end kept comes first; the runner's end words are read for a class only when its end kept none.
  assert.deepEqual(error.details, { reason: "model_error", model: MODEL }, JSON.stringify(error));
});

test("a pi run whose provider refused it for its length: its error says so in plain words before the provider's own, keeps the status as data, and the live timeline says the same", { timeout: 90_000 }, async (t) => {
  const lines = [];
  const server = await serve(t, { log: (line) => lines.push(line) });
  const { TOO_LONG } = await import("../dist/too-long.js");
  const { line, error, runId } = await failed(server, lines, "pi-too-long", "Fail in these words: 400 This model's maximum context length is 128000 tokens. raw provider detail");
  assert.equal(line.cause, "model_error", JSON.stringify(line));
  assert.equal(error.message, `400: ${TOO_LONG} The provider's words: This model's maximum context length is 128000 tokens. raw provider detail`, JSON.stringify(error));
  assert.deepEqual(error.details, { reason: "model_error", model: MODEL, status: 400 }, JSON.stringify(error));
  const stream = await fetch(`${server.baseUrl}/runs/${runId}/timeline`, { headers: { authorization: `Bearer ${server.token}`, accept: "text/event-stream" }, signal: AbortSignal.timeout(20_000) });
  assert.match(stream.headers.get("content-type"), /^text\/event-stream/);
  assert.ok((await stream.text()).includes(TOO_LONG), "the live stream's row says it in the same words");
});

test("a run whose Claude Code turn refused its input as too long for its window: run_ended says limit, not harness_error", { timeout: 90_000 }, async (t) => {
  const lines = [];
  const server = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS), log: (line) => lines.push(line) });
  // The CLI's own result text for such an input, as its turn ends before any request.
  const { line, error } = await failed(server, lines, "too-long", "hi", { harness: "claude-agent", instructions: "Fail with: Prompt is too long" });
  assert.equal(line.cause, "limit", JSON.stringify(line));
  assert.match(error.message, /Prompt is too long/, JSON.stringify(error));
  assert.deepEqual(error.details, { reason: "limit" }, JSON.stringify(error));
});

test("a run whose Muse Code turn ended because its model's service did not answer: run_ended and its error say model_not_answering; another failure of Muse's, and another harness's in the same words, stay harness_error", { timeout: 90_000 }, async (t) => {
  const lines = [];
  const server = await serve(t, { harnessTable: new URL("./fixtures/faux-muse-table.mjs", import.meta.url).pathname, log: (line) => lines.push(line) });
  const { STEP_FAILED, STEP_FAILED_CODE, STEP_LIMIT, STEP_LIMIT_CODE } = await import("@parcha/agentrun-harness-acp");
  const { stalledWords } = await import("@parcha/agentrun-kernel/host");
  const kept = `${STEP_FAILED_CODE}: ${STEP_FAILED}`;
  for (const [id, harness, words, reason] of [
    ["muse-kept-failing", "muse", kept, "model_not_answering"],
    ["muse-silent", "muse", stalledWords(240_000), "model_not_answering"],
    ["muse-other", "muse", "the harness could not reach its door", "harness_error"],
    ["muse-output-limit", "muse", `${STEP_LIMIT_CODE}: ${STEP_LIMIT}`, "harness_error"],
    ["muse-quoted", "muse", `the tool said: it failed with ${STEP_FAILED_CODE}`, "harness_error"],
    ["muse-quoted-silence", "muse", `the tool said: it failed as ${stalledWords(240_000)}`, "harness_error"],
    ["codex-same-words", "codex", kept, "harness_error"],
  ]) {
    const { line, error, runId } = await failed(server, lines, id, "hi", { harness, instructions: `Fail with: ${words}` });
    assert.equal(line.cause, reason, `${id}: ${JSON.stringify(line)}`);
    // The timeline's row for the turn it failed in says the same class as data, on that row alone.
    const { rows: items } = (await server.api("GET", `/runs/${runId}/timeline`)).body;
    assert.deepEqual(items.filter((row) => row.kind === "error").map((row) => row.reason), [reason], JSON.stringify(items));
    assert.ok(items.every((row) => row.kind === "error" || !Object.hasOwn(row, "reason")), JSON.stringify(items));
    assert.ok(error.message.includes(words), JSON.stringify(error));
    assert.equal(error.details?.reason, reason, JSON.stringify(error));
    assert.match(error.details?.model ?? "", /^[^/]+\/.+/, `it names the run's model: ${JSON.stringify(error)}`);
  }
});

test("a run whose Claude Code turn ended because the connection to its model broke off at every try: run_ended and its error say model_not_answering; a provider's own status stays model_error, and the same words quoted stay harness_error", { timeout: 90_000 }, async (t) => {
  const lines = [];
  const server = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS), log: (line) => lines.push(line) });
  // The pinned CLI's words (run-adapters-claude-agent's lost-connection-real.test.mjs has it say them).
  const lost = "API Error: Connection to the API was lost (ECONNRESET). This is usually temporary — try again.";
  for (const [id, harness, words, reason] of [
    ["claude-lost", "claude-agent", lost, "model_not_answering"],
    ["claude-status", "claude-agent", "API Error: 502 the provider did not answer", "model_error"],
    ["claude-quoted", "claude-agent", `the tool said: ${lost}`, "harness_error"],
    ["codex-same-words", "codex", lost, "harness_error"],
  ]) {
    const { line, error } = await failed(server, lines, id, "hi", { harness, instructions: `Fail with: ${words}` });
    assert.equal(line.cause, reason, `${id}: ${JSON.stringify(line)}`);
    assert.equal(error.details?.reason, reason, JSON.stringify(error));
  }
});

test("a run whose Codex turn ended because its model's service refused every try or broke off its answer says so, never harness_error", { timeout: 90_000 }, async (t) => {
  const lines = [];
  const server = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS), log: (line) => lines.push(line) });
  // The pinned Codex's words (run-adapters-codex's model-not-answering.test.mjs has it say them).
  for (const [id, words, reason] of [
    ["codex-busy", "We\u2019re currently experiencing high demand, which may cause temporary errors.", "model_not_answering"],
    ["codex-cut", "stream disconnected before completion: stream closed before response.completed", "model_not_answering"],
    ["codex-capacity", "Selected model is at capacity. Please try a different model.", "model_not_answering"],
    ["codex-limited", "exceeded retry limit, last status: 429 Too Many Requests. Try again later. If this keeps happening, check your provider's rate limits.", "model_error"],
  ]) {
    const { line, error } = await failed(server, lines, id, "hi", { harness: "codex", instructions: `Fail with: ${words}` });
    assert.equal(line.cause, reason, `${id}: ${JSON.stringify(line)}`);
    assert.equal(error.details?.reason, reason, JSON.stringify(error));
  }
});

// A Claude Code run whose CLI refused its input itself, before any request (its own "Prompt is too long"): its adapter
// keeps the CLI's error out of what the model said, so the run shows no model message, booked nothing and spent $0,
// known: never unknown, as a model message with no request booked reads. What a person sees still says why, once: the
// run's error on its read, one error row on its timeline. Before, the adapter wrote the CLI's words as the model's answer
// first (the echo case): that answer with no request booked read as the model at work past its proxy, cost unknown.
test("a Claude Code run whose CLI refused its input itself, before any request: $0 known, no model message, the reason said once as the run's error", { timeout: 90_000 }, async (t) => {
  const lines = [];
  const server = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS), log: (line) => lines.push(line) });
  const read = async (id, instructions) => {
    const { line, error } = await failed(server, lines, id, "hi", { harness: "claude-agent", instructions });
    const run = line.run;
    const view = (await server.api("GET", `/runs/${run}`)).body;
    const usage = (await server.api("GET", `/runs/${run}/usage`)).body;
    const rows = (await server.api("GET", `/runs/${run}/timeline`)).body.rows;
    return { line, error, view, usage, said: rows.filter((row) => JSON.stringify([row.summary, row.text]).includes(TOO_LONG)) };
  };
  const TOO_LONG = "Prompt is too long";
  const refused = await read("refused-locally", `Refuse locally with: ${TOO_LONG}`);
  assert.equal(refused.line.cause, "limit", JSON.stringify(refused.line));
  assert.equal(refused.view.cost.usd, 0, `nothing was spent, and that is known: ${JSON.stringify(refused.view.cost)}`);
  assert.equal(refused.view.cost.tokens?.requests ?? 0, 0, `no request was sent: ${JSON.stringify(refused.view.cost)}`);
  assert.deepEqual([refused.usage.reason, refused.usage.lines, refused.usage.total], [null, [], { usd: 0 }], `its usage: nothing, known: ${JSON.stringify(refused.usage)}`);
  assert.match(refused.error.message, /Prompt is too long/, "the run's error says why");
  assert.deepEqual(refused.said.map((row) => row.kind), ["error"], `the reason once on its timeline, as its error row, never as the model's answer: ${JSON.stringify(refused.said)}`);
  // The same refusal with the CLI's words written as the model's answer first, as before: the run reads cost unknown.
  const echoed = await read("echoed-locally", `Echo and refuse locally with: ${TOO_LONG}`);
  assert.equal(echoed.view.cost.usd, null, `the echo reads as the model at work with no request booked: ${JSON.stringify(echoed.view.cost)}`);
  assert.ok(echoed.said.length > 1, "and says the reason twice, once as the model's answer");
});

// A CLI harness's turn that ended on its model request's failed status, as each one words it: run_ended says
// model_error, as pi's does, and its error carries the status and its model as data, its words as they came. The model
// proxy's own words for a provider's refusal of the model (the kernel's modelRefusedWords) are one, on every CLI harness.
for (const [harness, words, status] of [
  ["codex", "unexpected status 404 Not Found: the model api error (500) is not deployed", 404],
  ["claude-agent", "API Error: 404 There's an issue with the selected model (faux-1). It may not exist or you may not have access to it.", 404],
  ["claude-agent", "the model provider does not serve faux-1 (HTTP 404): name a model it serves", 404],
  ["codex", "the model provider does not serve faux-1 (HTTP 400): name a model it serves", 400],
  ["opencode", "the model provider does not serve faux-1 (HTTP 404): name a model it serves", 404],
]) {
  test(`a ${harness} run whose model request failed with ${status} (${words.slice(0, 40)}…): run_ended says model_error, and its error carries the status and its model as data, beside its words`, { timeout: 90_000 }, async (t) => {
    const lines = [];
    const server = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS), log: (line) => lines.push(line) });
    const { line, error } = await failed(server, lines, "missing", "hi", { harness, instructions: `Fail with: ${words}` });
    assert.equal(line.cause, "model_error", JSON.stringify(line));
    assert.equal(error.code, "run_failed");
    assert.ok(error.message.endsWith(words), JSON.stringify(error));
    assert.deepEqual(error.details, { reason: "model_error", model: MODEL, status }, JSON.stringify(error));
  });
}

test("a run whose own process exited before its loop ended: run_ended says child_exit, and its error the exit code", { timeout: 90_000 }, async (t) => {
  const lines = [];
  const server = await serve(t, { childRuns: {}, log: (line) => lines.push(line) });
  const { line, error } = await failed(server, lines, "crash", "Crash after one request.", { tools: ["write"] });
  assert.equal(line.cause, "child_exit", JSON.stringify(line));
  assert.equal(line.said, undefined, "the line says no words of the run's");
  assert.match(error.message, /code 3/, JSON.stringify(error));
  assert.deepEqual(error.details, { reason: "child_exit" }, JSON.stringify(error));
});

test("the run_ended line of a completed run is as before: no cause, no words", async () => {
  const { runLine } = await import("../dist/print.js");
  const line = runLine({ type: "ended", runId: "r1", agent: "a", status: "ended", costUsd: 0 });
  assert.ok(!/ cause=| said=/.test(line), line);
});

test("a failed run's run_ended line holds none of its words, so none of what they quote", { timeout: 90_000 }, async (t) => {
  const key = "not-a-secret-held-model-key-0123456789";
  withEnv(t, { OPENROUTER_API_KEY: key });
  const lines = [];
  const server = await serve(t, { harnessTable: fauxTable(FAUX_HARNESS), log: (line) => lines.push(line) });
  const { line } = await failed(server, lines, "echo", "hi", { harness: "codex", instructions: `Fail with: the provider refused key ${key} for this run` });
  assert.equal(line.cause, "harness_error", JSON.stringify(line));
  assert.ok(!line.whole.includes("refused key") && !line.whole.includes(key.slice(0, 20)), `no words of the run's in ${line.whole}`);
});

test("a failure's class is read off its type or its setup code, never its words; a class a run's process names is taken only when it is one", async () => {
  const { failureOf } = await import("../dist/runner/failure-of.js");
  const { causeOfEnd } = await import("../dist/runner/failure-cause.js");
  const { ClaimRefused, RunProcessDied, RunProcessGone } = await import("../dist/runner/loop-contract.js");
  const { ChannelClosed, FrameTooLarge } = await import("../dist/runner/run-channel.js");
  assert.equal(failureOf(Object.assign(new Error("Claude Agent SDK not installed"), { code: "CLAUDE_AGENT_NOT_INSTALLED" })), "harness_install");
  assert.equal(failureOf(Object.assign(new Error("not the pinned build"), { code: "CODEX_PIN_MISMATCH" })), "harness_install");
  // A code-mode Codex session a runner refused because it can't jail its host: the runner's install is the fix.
  const { CodexHostJailNotInstalled } = await import("@parcha/agentrun-harness-codex");
  assert.equal(failureOf(new CodexHostJailNotInstalled("the run user could change Codex: / is the run user's (uid 1001)")), "harness_install");
  assert.equal(failureOf(new ClaimRefused("a handed sign-in will not read back", { failure: "harness_signin" })), "harness_signin");
  assert.equal(failureOf(new ClaimRefused("an MCP pin was refused")), "refused");
  // One made again across the channel (run-channel.ts) has only the fields it was sent: an unknown one reads refused.
  assert.equal(failureOf(Object.assign(Object.create(ClaimRefused.prototype), { failure: "anything" })), "refused");
  assert.equal(failureOf(new RunProcessGone("exited (code 3)", true)), "child_exit");
  assert.equal(failureOf(new RunProcessGone("it broke its channel")), "protocol");
  assert.equal(failureOf(new RunProcessDied("died past its resumes")), "child_exit");
  assert.equal(failureOf(new ChannelClosed("a frame did not read")), "protocol");
  assert.equal(failureOf(new FrameTooLarge("too big")), "protocol");
  assert.equal(failureOf(new Error("harness not installed: sign in again")), "internal", "words are never read");
  assert.equal(failureOf(new Error("x"), "setup"), "setup");
  assert.equal(causeOfEnd({ error: { code: "run-failed", cause: "model_error" } }), "model_error");
  assert.equal(causeOfEnd({ error: { code: "run-failed", cause: "level=error injected" } }), undefined, "no class it does not know");
  assert.equal(causeOfEnd({ error: { code: "workflow-failed" } }), "workflow_failed");
});

test("a pane's start that fails before its session keeps the class of what it threw; only an error of no class of its own is setup", async () => {
  const { failureOf } = await import("../dist/runner/failure-of.js");
  const { ClaimRefused, PaneUnprepared, PaneUnstarted } = await import("../dist/runner/loop-contract.js");
  const { SignInHandedTo, SignInMissing, StoreBusy, StoreClosed, StoreConstraint, StoreDeadline, StoreLaunchMissing, StoreWorkerLost } = await import("../dist/store/store.js");
  const coded = (code) => Object.assign(new Error("the harness's setup refused"), { code });
  // [what the start threw, its class]: each wrapped as pane-loop.ts wraps a failed driver.start, and read as it reads it.
  const rows = {
    "SignInMissing": [new SignInMissing("agent-1", "openai"), "harness_signin"],
    "SignInHandedTo": [new SignInHandedTo("run-1"), "harness_signin"],
    "ClaimRefused harness_signin": [new ClaimRefused("a handed sign-in will not read back", { failure: "harness_signin" }), "harness_signin"],
    "ClaimRefused": [new ClaimRefused("an MCP pin was refused"), "refused"],
    "*_NOT_INSTALLED": [coded("CLAUDE_AGENT_NOT_INSTALLED"), "harness_install"],
    "*_PIN_MISMATCH": [coded("CODEX_PIN_MISMATCH"), "harness_install"],
    "PaneUnprepared": [new PaneUnprepared(new Error("Codex 0.172.0 on the runner: exit 4")), "harness_install"],
    "StoreBusy": [new StoreBusy("the store is busy"), "platform"],
    "StoreClosed": [new StoreClosed(), "platform"],
    "StoreConstraint": [new StoreConstraint("the store's constraint failed"), "platform"],
    "StoreDeadline": [new StoreDeadline(8000), "platform"],
    "StoreWorkerLost": [new StoreWorkerLost("exited"), "platform"],
    // Of no class of their own but setup's: a plain Error, and the one store error failure-of.ts classes setup itself.
    "Error": [new Error("the pane's jail failed its probe"), "setup"],
    "StoreLaunchMissing": [new StoreLaunchMissing("run-1"), "setup"],
  };
  const read = (cause) => failureOf(new PaneUnstarted(cause), "harness_error");
  assert.deepEqual(
    Object.fromEntries(Object.entries(rows).map(([name, [cause]]) => [name, read(cause)])),
    Object.fromEntries(Object.entries(rows).map(([name, [, expected]]) => [name, expected])),
  );
});

test("a failed run looking back serves its job's class, as its job's end kept it", async () => {
  const { keptEndOf } = await import("../dist/runner/feedback-round.js");
  const { KINDS } = await import("../dist/runner/journal-kinds.js");
  const kept = keptEndOf([{ kind: KINDS.jobEnd, data: { end: { state: "failed", summary: "401 from the provider", cause: "model_error" }, endedAt: 1_000 } }], []);
  assert.equal(kept?.cause, "model_error", JSON.stringify(kept));
});
