// An operation that shipped taking (path parameters, options) before it had query parameters, as the document marks it
// (x-agentrun-options-second): a call written that way still passes its options, and the new call passes its parameters
// and then its options. DELETE /templates/{template} took `sha` after it shipped.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentRun, AgentRunUnreachable } from "../dist/index.js";
import { listener } from "./helpers.mjs";

const SHA = "a".repeat(64);

test("template.delete(id, options) still passes its options; template.delete(id, {sha}, options) sends ?sha= and its options", { timeout: 60_000 }, async (t) => {
  const held = [];
  const server = await listener(t, (req, res) => {
    if (req.url.startsWith("/v2/templates/slow")) return void held.push(res);
    return [204, {}, ""];
  });
  t.after(() => held.forEach((res) => res.destroy()));
  const client = new AgentRun({ baseUrl: server.base, apiKey: "test-key", maxRetries: 0 });

  // Options second: its 200 ms try timeout holds (the client's own is 60 s), and nothing of it is read as a query.
  const started = Date.now();
  await assert.rejects(client.template.delete("slow", { timeoutMs: 200 }), (error) => error instanceof AgentRunUnreachable && /\(timeout\)/.test(error.message));
  assert.ok(Date.now() - started < 10_000, "the timeout given second was used");
  const aborted = new AbortController();
  const pending = client.template.delete("slow", { signal: aborted.signal });
  // Aborted once the server holds it, so the request is on the wire first.
  while (held.length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
  aborted.abort(new Error("stopped by the caller"));
  await assert.rejects(pending, /stopped by the caller/);

  await client.template.delete("upload:notes", { sha: SHA }, { timeoutMs: 5_000 });
  await client.template.delete("upload:notes");
  await client.template.delete("upload:notes", {});
  assert.deepEqual(server.requests.map((r) => `${r.method} ${r.url}`), [
    "DELETE /v2/templates/slow",
    "DELETE /v2/templates/slow",
    `DELETE /v2/templates/upload%3Anotes?sha=${SHA}`,
    "DELETE /v2/templates/upload%3Anotes",
    "DELETE /v2/templates/upload%3Anotes",
  ]);
});
