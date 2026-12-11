import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { bookedSpend } from "../dist/runner/metrics.js";
import { runEntries } from "../dist/store-reads/journal.js";
import { capRun, quiet, SONNET } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { storeOn } from "./store-helpers.mjs";

after(closeOpenSessions);

async function runAndReopen(t, options) {
  const clock = { get now() { return Date.now(); } };
  let file;
  const run = await capRun(t, {
    ...options,
    storesOf: async () => {
      const fixture = await storeOn(t, { clock });
      file = fixture.file;
      const { store } = await storeOn(t, { clock, file, role: "runner" });
      return { server: fixture.store, store };
    },
  });
  const { store: reader } = await storeOn(t, { clock, file, role: "runner" });
  const entries = await runEntries(reader, "run-1", BACKGROUND_CONTEXT);
  const errors = entries.filter((entry) => entry.kind === "pi.assistant")
    .map((entry) => entry.model?.[0]).filter((message) => message?.stopReason === "error");
  assert.equal(errors.length, 1, "one terminal assistant error was persisted");
  return { ...run, entries, error: errors[0] };
}

test("Pi persists the host's real before-send cap refusal through journal reopen", async (t) => {
  const { error, row, asked, sent } = await runAndReopen(t, {
    script: [{ say: "never sent" }],
    runCap: { capUsd: () => 1, modelOf: () => SONNET, spentUsd: () => null },
  });
  assert.equal(row.state, "failed");
  assert.equal(asked.length, 1);
  assert.match(asked[0]?.answer?.refuse ?? "", /^spend_cap_reached:/);
  assert.equal(sent.length, 0);
  assert.deepEqual(error.agentrunRequestOutcome, { kind: "refused", category: "cap" });
});

test("Pi persists a priced provider error as an answer despite cap-shaped response metadata", async (t) => {
  const script = [{ say: "unused" }];
  const specOf = (sent) => piAdapterSpec({ script, tools: {}, hooks: quiet }, {
    fetch: async () => {
      sent.push("provider");
      const error = { type: "agentrun_proxy", code: "spend_cap_reached", message: "Not sent: fixture message" };
      const body = `event: error\ndata: ${JSON.stringify({ type: "error", error })}\n\n`;
      return new Response(body, {
        headers: { "content-type": "text/event-stream", "x-litellm-response-cost": "0.02", "x-agentrun-request-outcome": "cap" },
      });
    },
  });
  const { error, entries, asked, sent } = await runAndReopen(t, {
    script, specOf, runCap: { capUsd: () => 1, modelOf: () => SONNET },
  });
  assert.deepEqual(sent, ["provider"]);
  assert.equal(asked.length, 1);
  assert.equal(asked[0]?.answer?.refuse, undefined);
  assert.match(error.errorMessage, /Not sent: fixture message/);
  const spend = bookedSpend(entries, "model");
  assert.deepEqual([spend.requests, spend.usd, error.usage?.cost?.total], [1, 0.02, 0.02]);
  assert.deepEqual(error.agentrunRequestOutcome, { kind: "answer" });
});
