// A request a host's spend cap refused was never sent: it is no model request in the run's usage, and costs nothing.
// Its marks are its own start mark (capRefused) and pi's error entry for it, which the timeline shows as the refusal, in
// the cap's own words after the error's code ("Not sent: ..."). A run whose only request was refused says it sent none:
// "no model request sent", never "Cost so far: $0 over 1 model request".
import assert from "node:assert/strict";
import { test } from "node:test";
import { answeredRequests, runMetricsOf, REQUEST_STARTED, timelineOf } from "../dist/timeline/index.js";
import { TOO_LONG, withTooLongWords } from "../dist/too-long.js";
import { assistant, custom, user } from "./timeline-lib-support.mjs";

const rowsOf = (entries) => timelineOf(entries, { settled: true });
// As the server renders them: with its words beside a refusal's (too-long.ts).
const servedRows = (entries) => rowsOf(withTooLongWords(entries));
const usageOf = (entries) => rowsOf(entries).find((row) => row.kind === "usage");
const SAID = "Not sent: the next step needs at least $0.11, and this run's cap is $0.05. Raise the cap to at least $0.11 to continue.";
const refusal = () => [
  custom(REQUEST_STARTED, { capRefused: true }),
  assistant([], 0, { stopReason: "error", errorMessage: `spend_cap_reached (out of budget): ${SAID}`, usage: { input: 0, output: 0, cost: { total: 0 } } }),
];
const started = () => custom(REQUEST_STARTED, { heldUsd: 0.2 });
const priced = (text, usd = 0.01) => assistant([{ type: "text", text }], 0, { usage: { input: 10, output: 5, cost: { total: usd } } });

test("a run whose first request the cap refused has made no model request: its usage line says it sent none", () => {
  const row = usageOf([user("go"), ...refusal()]);
  assert.deepEqual([row?.summary, row?.usage], ["no model request sent", { usd: 0, requests: 0 }], JSON.stringify(row));
  for (const r of rowsOf([user("go"), ...refusal()])) assert.doesNotMatch(String(r.summary ?? ""), /over 1 model request/, JSON.stringify(r));
});

test("the refusal itself shows in the cap's own words: its row says why nothing was sent, its text keeps the error's code", () => {
  const rows = rowsOf([user("go"), ...refusal()]);
  const shown = rows.filter((row) => row.kind === "error");
  assert.deepEqual(shown.map((row) => [row.summary, row.text]), [[SAID, `spend_cap_reached (out of budget): ${SAID}`]], JSON.stringify(rows.map((row) => [row.kind, row.summary])));
});

test("a refusal after requests that were sent adds no request and no cost", () => {
  assert.deepEqual(usageOf([user("go"), started(), priced("one"), ...refusal()])?.usage, usageOf([user("go"), started(), priced("one")])?.usage);
  assert.equal(usageOf([user("go"), started(), priced("one"), ...refusal()])?.usage.requests, 1);
});

// The model proxy's own refusal of a request for the run's spend cap (run-adapters host/proxy.ts refuse): pi-ai writes its
// 400 as `400 <the proxy's JSON body>`. Read by the body's fields, it is no model failure: no row (the run's park at its cap
// says what happened), no request, no cost. A provider's own 400, or a proxy refusal of another kind, keeps its row.
const proxyRefused = (error) => assistant([], 0, { stopReason: "error", errorMessage: `400 ${JSON.stringify({ error })}`, usage: { input: 0, output: 0, cost: { total: 0 } } });
const CAP_BODY = { message: "refused before it was sent: Not sent: the next step needs at least $0.11, and this run's cap is $0.05.", type: "agentrun_proxy", code: "spend_cap_reached" };
const failedRows = (rows) => rows.filter((row) => row.kind === "error" && String(row.summary).startsWith("Model request failed"));

test("the model proxy's refusal of a request for the run's cap shows no Model request failed row, and adds no request or cost", () => {
  const rows = rowsOf([user("go"), started(), priced("one"), proxyRefused(CAP_BODY)]);
  assert.deepEqual(failedRows(rows).map((row) => row.summary), [], JSON.stringify(rows.map((row) => [row.kind, row.summary])));
  assert.deepEqual(usageOf([user("go"), started(), priced("one"), proxyRefused(CAP_BODY)])?.usage, usageOf([user("go"), started(), priced("one")])?.usage, "the refused request is no request and no cost");
});

// The same refusal through pi-ai's Messages client (the runner's pi route speaks Messages to the session's proxy): it
// writes `<api> API error (400): <the body>`, the proxy's fields at its top.
const messagesRefused = (body, api = "agentrun-session") => assistant([], 0, { stopReason: "error", errorMessage: `${api} API error (400): ${JSON.stringify(body)}`, usage: { input: 0, output: 0, cost: { total: 0 } } });

test("the proxy's cap refusal through pi-ai's Messages client is no request either: no Model request failed row, no request, no cost", () => {
  const rows = rowsOf([user("go"), started(), messagesRefused(CAP_BODY)]);
  assert.deepEqual(failedRows(rows).map((row) => row.summary), [], JSON.stringify(rows.map((row) => [row.kind, row.summary])));
  assert.equal(usageOf([user("go"), messagesRefused(CAP_BODY)])?.usage?.requests ?? 0, 0, "the refused request is no request");
  assert.deepEqual(usageOf([user("go"), started(), priced("one"), messagesRefused(CAP_BODY)])?.usage, usageOf([user("go"), started(), priced("one")])?.usage, "and adds none after one that was sent");
  // A provider named with a slash (a route's own name) is the same refusal: its body says whose it is.
  assert.deepEqual(failedRows(rowsOf([user("go"), started(), messagesRefused(CAP_BODY, "openrouter/anthropic")])), [], "any provider name");
  const provider = rowsOf([user("go"), started(), messagesRefused({ type: "invalid_request_error", message: "messages: roles must alternate" })]);
  assert.equal(failedRows(provider).length, 1, "a provider's own error in that form keeps its row");
});

test("a provider's own 400, and a proxy refusal with no cap code, keep their Model request failed row", () => {
  const provider = rowsOf([user("go"), started(), proxyRefused({ type: "invalid_request_error", message: "messages: roles must alternate" })]);
  assert.equal(failedRows(provider).length, 1, JSON.stringify(provider.map((row) => [row.kind, row.summary])));
  // The proxy's other refusals carry no code: the same words without the cap's code still show.
  const other = rowsOf([user("go"), started(), proxyRefused({ message: CAP_BODY.message, type: "agentrun_proxy" })]);
  assert.equal(failedRows(other).length, 1, "matched by the body's fields, never its words");
});

for (const [label, agentrunRequestOutcome] of [["an ordinary outcome", { kind: "answer" }], ["a malformed refusal", { kind: "refused" }]]) {
  test(`a current error with ${label} keeps its price and failure row despite legacy cap text`, () => {
    const errorMessage = `400 ${JSON.stringify({ error: CAP_BODY })}`;
    const entries = [user("go"), started(), assistant([], 0, {
      stopReason: "error", errorMessage, usage: { cost: { total: 0.02 } }, agentrunRequestOutcome,
    })];
    assert.deepEqual({
      usage: usageOf(entries)?.usage,
      errors: failedRows(rowsOf(entries)).length,
      answered: answeredRequests(entries).length,
    }, { usage: { usd: 0.02, requests: 1 }, errors: 1, answered: 1 });
  });
}

test("a current cap refusal with neutral words adds no model failure, request or cost", () => {
  const prior = [user("go"), started(), priced("one")];
  const entries = [...prior, assistant([], 0, {
    stopReason: "error",
    errorMessage: "The request was declined.",
    usage: { cost: { total: 0 } },
    agentrunRequestOutcome: { kind: "refused", category: "cap" },
  })];
  assert.deepEqual({
    usage: usageOf(entries)?.usage,
    errors: failedRows(rowsOf(entries)).length,
    answered: answeredRequests(entries).length,
  }, { usage: usageOf(prior)?.usage, errors: 0, answered: 1 });
});

// A run its computer's start stopped (paid-calls.ts stopRun) is refused in that end's words, whose own code leads them
// (computer-capacity.ts unreachedEnd): its row says the words alone, the way the cap's are said, its text keeps both codes.
test("a refusal in a computer end's words shows those words without its code, its text kept whole", () => {
  const END = "Daytona could not start a sandbox computer: Daytona couldn't be reached. Try again, or pick another place in Settings.";
  const error = `spend_cap_reached: computer_unavailable: ${END}`;
  const rows = rowsOf([user("go"), custom(REQUEST_STARTED, { capRefused: true }), assistant([], 0, { stopReason: "error", errorMessage: error, usage: { input: 0, output: 0, cost: { total: 0 } } })]);
  const shown = rows.filter((row) => row.kind === "error");
  assert.deepEqual(shown.map((row) => [row.summary, row.text]), [[`Not sent: ${END}`, error]], JSON.stringify(rows.map((row) => [row.kind, row.summary])));
});

test("a request the provider refused for its length reads in plain words before the provider's own; one the host did not send keeps its own", () => {
  const raw = `agentrun-session API error (400): ${JSON.stringify({ message: "Context Window exceeded for given call.\nraw provider detail" })}`;
  const refused = (errorMessage, more = {}) => assistant([], 0, { stopReason: "error", errorMessage, usage: { input: 0, output: 0, cost: { total: 0 } }, ...more });
  const [row, ...rest] = failedRows(servedRows([user("go"), started(), refused(raw)]));
  assert.deepEqual([rest.length, row.text], [0, `400: ${TOO_LONG} The provider's words: Context Window exceeded for given call.`], "the provider's status, our words, then the first line of its own");
  assert.ok(row.summary.startsWith(`Model request failed: 400: ${TOO_LONG.slice(0, 40)}`), row.summary);
  assert.doesNotMatch(JSON.stringify(row), /raw provider detail/);
  const [own] = failedRows(servedRows([user("go"), started(), refused("Not sent: maximum context length is 9000 tokens.", { refusal: "context_window" })]));
  assert.match(own.text, /^Not sent: /);
  const [other] = failedRows(servedRows([user("go"), started(), refused("429 Too many requests, please wait before trying again.")]));
  assert.match(other.text, /^429 Too many requests/);
  const [bare] = failedRows(servedRows([user("go"), started(), refused("Context Window exceeded for given call.")]));
  assert.equal(bare.text, `${TOO_LONG} The provider's words: Context Window exceeded for given call.`, "no status in the provider's words: none in ours");
  // Another program's turn, and an imported session's, are not pi's: no summary of pi's follows.
  for (const api of ["agentrun-adapter", "imported"]) {
    const [cli] = failedRows(servedRows([user("go"), started(), refused("Prompt is too long", { api })]));
    assert.equal(cli.text, "Prompt is too long", api);
  }
});

for (const state of ["ended", "parked"]) {
  const message = `refused before it was sent: the run ${state} before the request could be sent`;
  const closed = { type: "agentrun_proxy", message };

  test(`a request held back when the run ${state} adds no error, request or cost`, () => {
    const prior = [user("go"), started(), priced("one")];
    for (const error of [proxyRefused(closed), messagesRefused(closed)]) {
      const entries = [...prior, error];
      assert.deepEqual(rowsOf(entries), rowsOf(prior));
      assert.deepEqual(runMetricsOf(entries), runMetricsOf(prior));
      assert.deepEqual(answeredRequests(entries), answeredRequests(prior));
    }
  });

  test(`a provider quoting the ${state} refusal and other proxy refusals keep their error text`, () => {
    for (const error of [
      proxyRefused({ type: "invalid_request_error", message }),
      proxyRefused({ ...closed, message: message + "." }),
      proxyRefused({ ...closed, message: "refused before it was sent: model unavailable" }),
    ]) {
      const rows = rowsOf([user("go"), error]);
      assert.deepEqual(failedRows(rows).map((row) => row.text), [error.model[0].errorMessage]);
    }
  });
}

test("a sent request keeps a provider error even with the proxy's exact type and words", () => {
  const error = proxyRefused({ type: "agentrun_proxy", message: "refused before it was sent: the run ended before the request could be sent" });
  error.model[0].agentrunRequestOutcome = { kind: "answer" };
  const entries = [user("go"), started(), error];
  assert.deepEqual(failedRows(rowsOf(entries)).map((row) => row.text), [error.model[0].errorMessage]);
  assert.equal(runMetricsOf(entries).requests, 1);
});
