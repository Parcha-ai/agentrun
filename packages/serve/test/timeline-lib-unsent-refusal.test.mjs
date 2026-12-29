// A request the session's model proxy refused before it was sent (its policy's refusal: ModelProxyOptions.onRefused)
// never reached a provider, so nothing can bill it. A pane's runner journals that fact (MODEL_REQUEST_UNSENT) as the
// proxy refuses; the CLI's own error for it, in its transcript, is then the refusal's row: not sent, costing nothing,
// never "its cost is unknown ... may still bill it". A failure the provider answered keeps that note.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODEL_REQUEST_UNSENT, timelineOf } from "../dist/timeline/index.js";
import { assistant, custom, user } from "./timeline-lib-support.mjs";

const rowsOf = (entries) => timelineOf(entries, { settled: true });
const usageOf = (entries) => rowsOf(entries).find((row) => row.kind === "usage");
const errorsOf = (entries) => rowsOf(entries).filter((row) => row.kind === "error").map((row) => row.summary);
const WORDS = "the model is not this session's";
const refused = (message = WORDS) => custom(MODEL_REQUEST_UNSENT, { status: 403, message, at: 1 });
// Claude Code's own words for the proxy's 403, as its transcript keeps them: no price, no usage.
const cliError = (said = `Please run /login · API Error: 403 ${WORDS}`) => assistant([], 0, { stopReason: "error", errorMessage: said, usage: { input: 0, output: 0, cost: {} } });
const priced = (text, usd = 0.01) => assistant([{ type: "text", text }], 0, { usage: { input: 10, output: 5, cost: { total: usd } } });

test("a request the proxy refused unsent reads as not sent and costing nothing, never as a cost the provider may still bill", () => {
  assert.deepEqual(errorsOf([user("go"), refused(), cliError()]), [`Not sent: the runner refused this model request before it went out, so it costs nothing (403: ${WORDS})`]);
});

test("a refused, unsent request is no model request and no cost", () => {
  assert.deepEqual(usageOf([user("go"), refused(), cliError()])?.usage, { usd: 0, requests: 0 });
  assert.deepEqual(usageOf([user("go"), priced("one"), refused(), cliError()])?.usage, usageOf([user("go"), priced("one")])?.usage);
});

test("a failure the provider answered keeps its note: its cost is unknown and the provider may still bill it", () => {
  assert.match(errorsOf([user("go"), cliError("API Error: 529 Overloaded")])[0], /its cost is unknown: the provider sent no price and may still bill it/);
});

test("a refusal pairs only with the error that carries its words: another failure after it keeps its note", () => {
  const rows = errorsOf([user("go"), refused(), cliError("API Error: 529 Overloaded")]);
  assert.match(rows[0], /may still bill it/);
  // The refusal still answers its own error when that one comes next.
  assert.deepEqual(errorsOf([user("go"), refused(), cliError("API Error: 529 Overloaded"), cliError()]).map((summary) => summary.startsWith("Not sent:")), [false, true]);
});
