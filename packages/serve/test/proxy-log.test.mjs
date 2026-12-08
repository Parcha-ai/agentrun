// A model proxy's line in a run's log is its message and its fields as one JSON object, whole: a long field is
// shortened, never the line, so a reader parses every line and finds every field after a long one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PROXY_LOG_FIELD_MAX, proxyLogLine } from "../dist/runner/proxy-log.js";

const PREFIX = "agy-attach run 01a00000-0000-7000-8000-000000000001 model: ";

test("a refusal's line, with its 200-character path and its whole words, parses whole: every figure after them is there", () => {
  const words = "spend_cap_reached (out of budget): Not sent: this run has spent $0.28 and holds $0.02 for steps still running, of its $0.35 cap, and the next step needs at least $1.00. Raise the cap to at least $1.28 to continue.";
  const detail = { status: 200, code: "spend_cap_reached", request: 3, bound: 286_086, by: "earlier", again: 1_042, spentUsd: 0.2758, needsUsd: 1.0004, leastCapUsd: 1.28, method: "POST", path: `/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse&${"x".repeat(140)}`, reason: words };
  const line = proxyLogLine(PREFIX, "model proxy (agy-gemini): refused, answered in the client's words", detail);
  assert.ok(line.startsWith(`${PREFIX}model proxy (agy-gemini): refused, answered in the client's words {`), line);
  assert.ok(line.length > 300, "longer than the 300 characters a line was cut at");
  assert.deepEqual(JSON.parse(line.slice(line.indexOf("{"))), detail);
});

test("a string field past the most a line keeps is shortened, the line's JSON whole; numbers and short fields as they are", () => {
  const line = proxyLogLine(PREFIX, "model proxy (agy-gemini): refused", { status: 403, reason: "r".repeat(5_000), request: 4 });
  const fields = JSON.parse(line.slice(line.indexOf("{")));
  assert.deepEqual(fields, { status: 403, reason: "r".repeat(PROXY_LOG_FIELD_MAX), request: 4 });
  assert.equal(proxyLogLine(PREFIX, "model proxy (agy-gemini): cut"), `${PREFIX}model proxy (agy-gemini): cut`, "no fields: the message alone");
});
