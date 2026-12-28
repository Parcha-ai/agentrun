import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { queue, STEADY_LEASE, stores, until } from "./runner-support.mjs";
import * as claude from "./conformance-claude-agent.mjs";
import * as codex from "./conformance-codex.mjs";
import * as opencode from "./conformance-opencode.mjs";
import * as pi from "./conformance-pi-adapter.mjs";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { startRunner } from "../dist/runner/runner.js";
import { runTimeline } from "../dist/store-reads/journal.js";

const large = "x".repeat(200_000);
const specs = { "claude-agent": claude.claudeAgentSpec, codex: codex.codexSpec, opencode: opencode.openCodeSpec, pi: pi.piAdapterSpec };

async function resultOf(t, harness, text, { takeover, contextWindow } = {}) {
  const { server, runners, clock } = await stores({ runners: takeover ? 2 : 1 });
  await queue(server, "run-1");
  const requests = [];
  const echo = harness === "claude-agent";
  // The Claude stand-in sends the tool's answer as the text of its remote model request.
  const spec = specs[harness]({
    script: [{ call: "lookup" }, echo ? { sayLastResult: true } : { say: "done" }],
    tools: { lookup: { name: "lookup", replaySafe: true, run: async () => text } },
    hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
  }, echo ? { fetch: pi.scriptedOrigin([{ say: "done" }], requests), price: () => 0 } : { requests });
  let held = false;
  const createLoop = createAdapterLoop(async (...args) => {
    const plan = await spec(...args);
    if (contextWindow) plan.session.contextWindow = contextWindow;
    if (takeover && !held) {
      const open = plan.adapter.open.bind(plan.adapter);
      plan.adapter.open = async (...args) => {
        const session = await open(...args);
        const end = session.turnEnd.bind(session);
        session.turnEnd = async () => {
          await end();
          held = true;
          return new Promise(() => {});
        };
        return session;
      };
    }
    return plan;
  });
  const start = (i) => startRunner({ store: runners[i], createLoop, name: "runner-" + i, ...STEADY_LEASE, pollMs: 20 });
  let runner = start(0);
  t.after(async () => {
    await runner.close();
    await ({ "claude-agent": claude, codex, opencode, pi })[harness].closeOpenSessions();
  });
  if (takeover) {
    await until(() => held, "first turn finished", 30_000);
    // The turn's end is known before its answer is on the record: a runner lost between the two has the model asked again.
    await until(async () => (await runTimeline(server, "run-1", BACKGROUND_CONTEXT)).some((row) => /done/.test(row.text ?? row.summary ?? "")), "the answer is on the record", 30_000);
    runner.kill();
    clock.skewMs += STEADY_LEASE.leaseMs * 2;
    runner = start(1);
  }
  await until(async () => {
    const run = await server.runs.get("run-1");
    return run.state === "ended" && run.runner === null;
  }, "run ended", 30_000);
  const rows = await runTimeline(server, "run-1", BACKGROUND_CONTEXT, { calls: { result: text.length } });
  const results = rows.filter((row) => row.kind === "tool_result");
  assert.equal(results.length, 1);
  const [row] = results;
  const kept = Math.max(...requests.map((request) => /x{20,}/.exec(JSON.stringify(request))?.[0].length ?? 0));
  if (harness !== "pi") assert.ok(row.tool_result_text === text);
  else {
    const result = requests.flatMap((request) => request.messages.flatMap((message) => message.content)).find((part) => part.type === "tool_result");
    const sent = typeof result.content === "string" ? result.content : result.content.map((part) => part.text).join("");
    assert.ok(row.tool_result_text === sent);
  }
  assert.ok(rows.every((other) => other === row || !("tool_result_cut" in other)));
  assert.equal(row.tool_result_size_bytes, Buffer.byteLength(row.tool_result_text));
  return { row, kept };
}

for (const harness of Object.keys(specs)) {
  test(harness + ": the timeline counts the original characters in the model request", async (t) => {
    const { row, kept } = await resultOf(t, harness, large);
    assert.ok(kept > 0 && kept < large.length);
    assert.deepEqual(row.tool_result_cut, { kept, whole: large.length });
  });
}

test("a result too long for the model kept no characters", async (t) => {
  const { row, kept } = await resultOf(t, "pi", large, { contextWindow: 100 });
  assert.equal(kept, 0);
  assert.deepEqual(row.tool_result_cut, { kept: 0, whole: large.length });
});

test("a replacement runner leaves one result with its cut", async (t) => {
  const { row, kept } = await resultOf(t, "codex", large, { takeover: true });
  assert.ok(kept > 0);
  assert.deepEqual(row.tool_result_cut, { kept, whole: large.length });
});

test("a short result has no cut", async (t) => {
  const { row } = await resultOf(t, "codex", "short");
  assert.equal("tool_result_cut" in row, false);
});

test("only the result carries the cut after the timeline adds approval rows", async () => {
  const { withApprovalRows } = await import("../dist/run-view.js");
  const result = { id: "result", kind: "tool_result", tool_use_id: "c1", tool_status: "success", tool_result_cut: { kept: 10, whole: 50 } };
  const asks = new Map([["c1", { id: "c1", call_id: "c1", tool: "lookup", args_json: "{}" }]]);
  const rows = withApprovalRows([result], asks, { c1: { decision: "allow" } }, (text) => text);
  assert.deepEqual(rows.filter((row) => "tool_result_cut" in row).map((row) => row.kind), ["tool_result"]);
});

test("a second Pi cut keeps the original length and counts only the final prefix", async () => {
  const { boundPiResult } = await import("../dist/runner/adapters/pi.js");
  const first = await boundPiResult({ output: [{ type: "text", text: large }] });
  const second = await boundPiResult(first, 16_384);
  const kept = /^x+/.exec(second.output[0].text)[0].length;
  assert.ok(kept < first.details.agentrunResultCut.kept);
  assert.deepEqual(second.details.agentrunResultCut, { kept, whole: large.length });
});

test("a notice in external output is no evidence of a cut by the bridge", async (t) => {
  const { row } = await resultOf(t, "opencode", "hello\n[cut at 5 of 200000 characters]");
  assert.equal("tool_result_cut" in row, false);
});

test("a cut delivered to a script stays off its nested call's model timeline", async () => {
  const { piShaped } = await import("../dist/store-reads/journal.js");
  const entries = [
    { kind: "agentrun.call.start", data: { callId: "inner", tool: "lookup", parent: "script" } },
    { kind: "agentrun.call.end", data: { callId: "inner", status: "done", output: large } },
    { kind: "kernel.start", data: { name: "bound", key: "bound:inner", stepId: "bound:inner#0" } },
    { kind: "kernel.end", data: { stepId: "bound:inner#0", status: "completed", output: { kept: 0, whole: large.length, max: 100 } } },
  ];
  const result = piShaped(entries).find((entry) => entry.kind === "pi.tool-result");
  assert.equal(result.model[0].details?.agentrunResultCut, undefined);
});

test("a long error counts its first line even when the rest cannot fit", async () => {
  const { boundPiResult } = await import("../dist/runner/adapters/pi.js");
  const text = "Permission denied\n" + large;
  const result = await boundPiResult({ isError: true, output: [{ type: "text", text }] }, 100);
  assert.match(result.output[0].text, /^Permission denied\n\[the rest of this error/);
  assert.deepEqual(result.details.agentrunResultCut, { kept: "Permission denied".length, whole: text.length });
});

test("a clipped error counts only the prefix before the ellipsis", async () => {
  const { boundTo } = await import("@parcha/agentrun-kernel/process");
  const { text, bound } = boundTo(large, 100, { error: true });
  const prefix = /^(x+)…\n\[the rest of this error/.exec(text)[1];
  assert.equal(bound.kept, prefix.length);
});
