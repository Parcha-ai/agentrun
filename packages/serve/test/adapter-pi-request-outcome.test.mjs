import { AdmissionClosed } from "@parcha/agentrun-kernel";
import { sendCommand } from "../dist/runner/commands.js";
import { runMetricsOf, timelineOf } from "../dist/timeline/index.js";
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { bookedSpend } from "../dist/runner/metrics.js";
import { runEntries } from "../dist/store-reads/journal.js";
import { capRun, quiet, SONNET } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { storeOn } from "./store-helpers.mjs";

after(closeOpenSessions);

const OUTCOME_HEADER = "x-agentrun-request-outcome";
const CAP_OUTCOME = "cap";

function messagesReplies(t) {
  const replies = [];
  const incoming = channel("http.server.request.start");
  const observe = ({ request, response }) => {
    if (request.method !== "POST" || request.url.split("?")[0] !== "/v1/messages") return;
    const writeHead = response.writeHead;
    response.writeHead = function (status, headers, ...rest) {
      replies.push({ status, outcome: new Headers(typeof headers === "string" ? rest[0] : headers).get(OUTCOME_HEADER) });
      return writeHead.call(this, status, headers, ...rest);
    };
  };
  // The channel is process-wide. The tests in this file run sequentially.
  incoming.subscribe(observe);
  t.after(() => incoming.unsubscribe(observe));
  return replies;
}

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
  const replies = messagesReplies(t);
  const { error, row, asked, sent } = await runAndReopen(t, {
    script: [{ say: "never sent" }],
    runCap: { capUsd: () => 1, modelOf: () => SONNET, spentUsd: () => null },
  });
  assert.equal(row.state, "failed");
  assert.equal(asked.length, 1);
  assert.match(asked[0]?.answer?.refuse ?? "", /^spend_cap_reached:/);
  assert.equal(sent.length, 0);
  assert.deepEqual({ replies, outcome: error.agentrunRequestOutcome }, {
    replies: [{ status: 400, outcome: CAP_OUTCOME }], outcome: { kind: "refused", category: "cap" },
  });
});

test("Pi persists a priced provider error as an answer despite cap-shaped response metadata", async (t) => {
  const script = [{ say: "unused" }];
  const specOf = (sent) => piAdapterSpec({ script, tools: {}, hooks: quiet }, {
    fetch: async () => {
      sent.push("provider");
      const error = { type: "agentrun_proxy", code: "spend_cap_reached", message: "Not sent: fixture message" };
      const body = `event: error\ndata: ${JSON.stringify({ type: "error", error })}\n\n`;
      return new Response(body, {
        headers: { "content-type": "text/event-stream", "x-litellm-response-cost": "0.02", [OUTCOME_HEADER]: CAP_OUTCOME },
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

test("the proxy ignores the outcome header on an upstream HTTP refusal whose body matches the host's format", async (t) => {
  const replies = messagesReplies(t);
  const script = [{ say: "unused" }];
  const specOf = (sent) => piAdapterSpec({ script, tools: {}, hooks: quiet }, {
    fetch: async () => {
      sent.push("provider");
      const error = { type: "agentrun_proxy", code: "spend_cap_reached", message: "Not sent: upstream fixture message" };
      return Response.json({ error }, { status: 400, headers: { [OUTCOME_HEADER]: CAP_OUTCOME } });
    },
  });
  const { error, entries, asked, sent } = await runAndReopen(t, { script, specOf, runCap: { capUsd: () => 1, modelOf: () => SONNET } });
  assert.deepEqual(sent, ["provider"]);
  assert.equal(asked.length, 1);
  assert.equal(asked[0]?.answer?.refuse, undefined);
  assert.match(error.errorMessage, /Not sent: upstream fixture message/);
  const spend = bookedSpend(entries, "model");
  assert.deepEqual([spend.requests, spend.usd], [1, 0]);
  assert.deepEqual({ replies, outcome: error.agentrunRequestOutcome }, {
    replies: [{ status: 400, outcome: null }], outcome: { kind: "answer" },
  });
});

test("Stop holds back Pi's next request without a timeline error or an extra request", { timeout: 30_000 }, async (t) => {
  const waiting = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const script = [{ call: "read" }, { say: "done" }];
  const specOf = (sent) => (claim, run) => {
    const spec = piAdapterSpec({ script, tools: { read: { name: "read", run: () => "ok" } }, hooks: quiet }, { requests: sent })(claim, run);
    const open = spec.adapter.open;
    spec.adapter.open = async (session, io) => {
      const models = { ...io.models, async beforeRequest(request) {
        if (!sent.length) return io.models.beforeRequest(request);
        waiting.resolve();
        await stopped.promise;
        throw new AdmissionClosed("the run ended before the request could be sent");
      } };
      const pi = await open(session, { ...io, models });
      const interrupt = pi.interrupt.bind(pi);
      pi.interrupt = async () => {
        // Let Pi persist the proxy's refusal before the interrupt can abort its stream.
        stopped.resolve();
        await pi.turnEnd();
        await interrupt();
      };
      return pi;
    };
    return spec;
  };
  const { entries, row, sent } = await runAndReopen(t, {
    specOf, runCap: { capUsd: () => 1, modelOf: () => SONNET },
    async during(server) {
      await waiting.promise;
      await sendCommand(server, "run-1", { kind: "stop", body: {} });
    },
  });
  assert.equal(row.state, "stopped");
  assert.equal(sent.length, 1);
  const rows = timelineOf(entries, { settled: true });
  assert.deepEqual({
    errors: rows.filter((row) => row.kind === "error").map((row) => row.summary),
    requests: rows.find((row) => row.kind === "usage")?.usage.requests,
    metrics: runMetricsOf(entries).requests,
  }, { errors: [], requests: 1, metrics: 1 });
});
