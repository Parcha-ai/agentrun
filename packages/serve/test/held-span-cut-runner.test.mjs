// The runner's own redactor reaches pi's bound on a tool result (SessionIO.crosses): a held value across the cut reaches
// the model in no part, a host tool's result (piTool) and a pi-native tool's (the after-tool hook) alike. Made-up values.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { defineTool } from "@earendil-works/pi-durable";
import { closeOpenSessions, hostTools, MODEL, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { queue, STEADY_LEASE, stores, until } from "./runner-support.mjs";
import { specFor } from "./runner-spec-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { secretRedactor } = await import("../dist/runner/redact.js");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
after(closeOpenSessions);

const VALUE = "Qz7kvTn4w2Rm8Jx9Lp3Hd6Ys1Nc5";
const TOTAL = 40_000;
const holding = (start) => `${"f".repeat(start)}${VALUE}${"f".repeat(TOTAL - start - VALUE.length)}`;

/** A tool registered with defineTool, as serve's web_fetch is. */
const native = (answer) => defineTool({
  name: "native_read",
  description: "A native tool that answers long text.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  execute: async () => ({ output: [{ type: "text", text: answer }] }),
});

/** A run of pi through the adapter whose model calls `call` once and then answers; the session's window is
 *  `contextWindow` (none: unknown). The text of the one tool result the model read. */
async function resultRead(t, { call, answer }) {
  const { server, runners: [store] } = await stores({ runners: 1 });
  await queue(server, "run-1");
  const requests = [];
  const tools = hostTools({ host_read: { name: "host_read", replaySafe: true, run: async () => answer } });
  const loop = createAdapterLoop(async (_claim, run) => ({
    adapter: piAdapter({ run, redact: run.redact, model: MODEL, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"x"}` }, fetch: scriptedOrigin([{ call }, { say: "done" }], requests), price: () => 0, tools: [native(answer)] }),
    session: { key: "root", label: "root", system: ["Follow the script."], tools, context: "fresh", contextWindow: 16_384 },
    input: "Follow the script.",
    hooks: quiet,
    gate: () => "allow",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
  }), { restartLimit: MAX_RESTARTS });
  const runner = startRunner({ store, createLoop: loop, name: "runner-a", redact: secretRedactor([VALUE]), ...TIMING });
  t.after(() => runner.close());
  const row = await until(async () => {
    const now = await server.runs.get("run-1");
    return now.state === "ended" && now.runner === null && now;
  }, "the run ended", 30_000);
  assert.equal(row.state, "ended");
  const results = requests.flatMap((body) => (body.messages ?? []).flatMap((message) => (Array.isArray(message.content) ? message.content : []))).filter((part) => part.type === "tool_result");
  assert.ok(results.length > 0, "a tool result reached the model");
  const last = results.at(-1);
  const blocks = typeof last.content === "string" ? [{ type: "text", text: last.content }] : last.content ?? [];
  return blocks.filter((block) => block.type === "text").map((block) => block.text).join("");
}

for (const call of ["host_read", "native_read"]) {
  test(`pi through the runner, ${call}: a held value across the cut reaches the model in no part`, async (t) => {
    // Where the cut of this run falls (its bound shares the turn's room), read from a result that holds nothing.
    const kept = Number(/\[kept (\d+) of/.exec(await resultRead(t, { call, answer: "f".repeat(TOTAL) }))[1]);
    const text = await resultRead(t, { call, answer: holding(kept - 14) });
    assert.ok(text.startsWith(`${"f".repeat(kept - 14)}\n[kept ${kept - 14} of ${TOTAL} characters`), JSON.stringify(text.slice(kept - 60)));
  });
}
