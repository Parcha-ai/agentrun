import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { modelPortFor, RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { startModelProxy } from "@parcha/agentrun-kernel/host";
import { beforeRequestOf } from "@parcha/agentrun-kernel/kernel/cap";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { codexPolicy } from "@parcha/agentrun-harness-codex";
import { openCodePolicy } from "../dist/harness-opencode/host/policy.js";

const model = "parity-model";
const options = { model, tools: [], maxOutputTokens: 20_000 };
const key = "test-session-key";
const policies = { Codex: codexPolicy(options), OpenCode: openCodePolicy(options) };
const plan = codexPolicy({ ...options, plan: true });
const capture = (name, value) => {
  if (process.env.AGENTRUN_CAPTURE_RESPONSES_POLICY === "1") console.log(`RESPONSES_PARITY ${JSON.stringify([name, value])}`);
};
const event = (type, rest = {}) => `data: ${JSON.stringify({ type, ...rest })}\n\n`;

test("the Responses policies share their common callbacks", () => {
  for (const name of ["outputAsked", "effortOf", "reasoningBytesOf", "contentBytesOf", "contentTokensOf", "limitOutput", "addNote"]) {
    assert.equal(policies.OpenCode[name], policies.Codex[name], `${name} must use one implementation`);
  }
});

test("the Responses policies preserve their own reasoning bounds and request bytes", () => {
  const observed = Object.fromEntries(Object.entries(policies).map(([name, p]) => [name, p.outputLeast({ reasoning: { effort: "medium" } }, { most: 900 })]));
  assert.deepEqual(observed, { Codex: 2_824, OpenCode: 9_216 });
  assert.equal(plan.limitOutput, undefined, "Codex plan requests omit the clamp");
  const input = [{ role: "user", content: "Look." }];
  const samples = [];
  for (const [name, p] of Object.entries(policies)) {
    const efforts = [
      [undefined, 1_024, 20_000], ["", 1_024, 20_000], ["unknown", 1_024, 20_000], ["none", 1_024, 0],
      ["minimal", 2_048, 1_024], ["low", 3_072, 2_048], ["medium", 9_216, 8_192], ["high", 17_408, 16_384], ["xhigh", 17_408, 16_384],
    ];
    for (const [effort, minimum, hidden] of efforts) {
      const body = effort === undefined ? {} : { reasoning: { effort } };
      const facts = [p.effortOf(body), p.outputLeast(body), p.reasoningHidden(body)];
      assert.deepEqual(facts, [effort || undefined, minimum, hidden], `${name} at effort ${effort}`);
      samples.push({ name, body, facts });
    }
    for (const invalid of [undefined, 0, -1, 1.5, "200", Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(p.outputAsked({ max_output_tokens: invalid }), undefined);
      assert.equal(p.limitOutput({ max_output_tokens: invalid }, 2_048).max_output_tokens, 2_048);
    }
    assert.deepEqual(p.limitOutput({ input, max_output_tokens: 512 }, 1_024), { input, max_output_tokens: 512 }, "a clamp never raises the ask");
    assert.equal(p.reasoningHidden({ max_output_tokens: 512 }), 512);
    assert.deepEqual(p.addNote({ input }, "Finish soon."), {
      input: [...input, { type: "message", role: "developer", content: [{ type: "input_text", text: "Finish soon." }] }],
    });
  }
  capture("reasoning-bounds", { observed, samples });
});

const stream = event("response.reasoning_summary_text.delta", { delta: "é🙂" })
  + event("response.reasoning_text.delta", { delta: "漢" })
  + event("response.output_text.delta", { delta: "✓" });

test("the Responses stream counters measure UTF-8 content and reasoning bytes", () => {
  const cases = [
    [event("response.reasoning_summary_text.delta", { delta: "é🙂" }), 6, 6],
    [event("response.reasoning_text.delta", { delta: "漢" }), 3, 3],
    [event("response.output_text.delta", { delta: "✓" }), 0, 3],
    [event("response.function_call_arguments.delta", { delta: "é" }), 0, 2],
    [event("response.custom_tool_call_input.delta", { delta: "🙂" }), 0, 4],
    [event("response.output_item.added", { delta: "metadata" }), 0, 0],
    ["data: [DONE]\n\n", 0, 0],
  ];
  for (const p of Object.values(policies)) {
    for (const [frame, reasoning, content] of cases) {
      assert.equal(p.reasoningBytesOf(frame), reasoning, `${p.id} UTF-8 reasoning bytes`);
      assert.equal(p.contentBytesOf(frame), content, `${p.id} UTF-8 content bytes`);
    }
    for (const read of [p.reasoningBytesOf, p.contentBytesOf]) {
      assert.throws(() => read("data: {bad JSON}\n\n"), SyntaxError);
    }
  }
});

test("the Responses policies estimate the tokens of reasoning, text and tool arguments", () => {
  const cases = [["response.reasoning_summary_text.delta", "abcd", 1], ["response.output_text.delta", "漢字", 1.25], ["response.function_call_arguments.delta", '{"a":"b"}', 2.25], ["response.output_item.added", "abcd", 0]];
  for (const p of Object.values(policies)) {
    for (const [type, delta, tokens] of cases) assert.equal(p.contentTokensOf(event(type, { delta })), tokens, `${p.id} ${type}`);
  }
});

const price = { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 };
const modelPrice = { id: model, api: "openai-responses", price, outputCeiling: options.maxOutputTokens, reasoning: true };
const body = { model, input: [{ role: "user", content: "Say a word." }], reasoning: { effort: "medium" }, max_output_tokens: 16_000, stream: true };
const usage = event("response.completed", {
  response: { object: "response", status: "completed", usage: {
    input_tokens: 64, output_tokens: 16, input_tokens_details: { cached_tokens: 8 }, output_tokens_details: { reasoning_tokens: 4 },
  } },
});

function send(url, stopped) {
  return new Promise((resolve, reject) => {
    const req = request(new URL("/v1/responses", url), {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "text/event-stream" },
    }, (res) => {
      const chunks = [];
      let size = 0;
      const answer = () => ({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") });
      res.on("data", (chunk) => {
        chunks.push(chunk);
        size += chunk.length;
        if (stopped && size >= Buffer.byteLength(stream, "utf8")) {
          resolve(answer());
          req.destroy();
        }
      });
      res.once("end", () => resolve(answer()));
      res.once("error", reject);
    });
    req.once("error", reject);
    req.end(JSON.stringify(body));
  });
}

async function proxyCase(t, policy, kind, capUsd) {
  const writer = await memorySessionStore().open("responses-parity");
  const now = () => 1_700_000_000_000;
  const booking = await modelPortFor(writer, {
    key: "responses-parity", now,
    beforeRequest: beforeRequestOf({ capUsd: () => capUsd, modelOf: () => modelPrice }),
  });
  const sent = [];
  const admitted = [];
  const reported = [];
  const reportedOnce = Promise.withResolvers();
  reportedOnce.promise.catch(() => {});
  const p = await startModelProxy({
    policy, model, now, origin: "https://provider.invalid", credential: () => "test-provider-key",
    price: (_model, tokens) => (tokens.input * price.input + tokens.output * price.output + tokens.cacheRead * price.cacheRead + tokens.cacheWrite * price.cacheWrite) / 1e6,
    hooks: {
      async beforeRequest({ signal, ...asked }) {
        const attempt = { asked };
        admitted.push(attempt);
        const ticket = await booking.models.beforeRequest({ ...asked, signal });
        attempt.ticket = ticket;
        return ticket;
      },
      note: () => "Finish soon.",
      async afterRequest(report, ticket, ended) {
        try {
          await booking.models.afterRequest(report, ticket, ended);
          reported.push({ report, ticket, ended });
          reportedOnce.resolve();
        } catch (error) {
          reportedOnce.reject(error);
          throw error;
        }
      },
    },
    async fetch(_url, init) {
      sent.push(String(init.body));
      const text = kind === "stopped" ? new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from(stream));
          init.signal.addEventListener("abort", () => controller.error(init.signal.reason), { once: true });
        },
      }) : stream + usage;
      return new Response(text, { headers: { "content-type": "text/event-stream", "x-request-id": "test-request" } });
    },
  }, key);
  t.after(() => p.close());
  const answer = await send(p.url, kind === "stopped");
  if (sent.length) await reportedOnce.promise;
  const records = (await writer.read())
    .filter(({ kind }) => kind === RUNNER_RECORDS.request || kind === RUNNER_RECORDS.turn)
    .map(({ kind, data }) => ({ kind, data }));
  return { answer, sent, admitted, reported, records, spentUsd: booking.spentUsd(), heldUsd: booking.heldUsd() };
}

for (const [name, policy] of Object.entries(policies)) {
  test(`${name} Responses admission and booking through the proxy`, { timeout: 30_000 }, async (t) => {
    const refused = await proxyCase(t, policy, "refused", 0.001);
    assert.equal(refused.sent.length, 0);
    assert.equal(refused.admitted.length, 1);
    assert.equal(refused.spentUsd, 0);

    for (const [kind, capUsd] of [["clamped", 0.025], ["stopped", 0.025], ["completed", 1]]) {
      const seen = await proxyCase(t, policy, kind, capUsd);
      assert.equal(seen.answer.status, 200);
      assert.equal(seen.sent.length, 1);
      assert.equal(seen.reported.length, 1);
      assert.equal(seen.records.filter(({ kind }) => kind === RUNNER_RECORDS.turn).length, 1);
      assert.equal(seen.heldUsd, 0);
      if (kind === "stopped") {
        assert.equal(seen.reported[0].report.stoppedAfterBytes, 12);
        assert.equal(seen.reported[0].report.stoppedReasoningBytes, 9);
        assert.equal(seen.reported[0].ended.end, "stopped");
        assert.ok(seen.spentUsd > 0);
      } else assert.equal(seen.spentUsd, 0.000092);
      if (kind === "clamped") assert.ok(JSON.parse(seen.sent[0]).max_output_tokens < body.max_output_tokens);
      capture(`${name} ${kind}`, seen);
    }
    capture(`${name} refused`, refused);
  });
}
