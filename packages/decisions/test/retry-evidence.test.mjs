import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";

const START = Date.parse("2026-12-11T12:00:00Z");
// Set the mock before importing the providers, which bind node:timers/promises at import time.
mock.timers.enable({ apis: ["Date", "setTimeout"], now: START });
// Use the same clock for the provider deadline and its wait, including on a loaded CI worker.
mock.method(AbortSignal, "timeout", (ms) => {
  const deadline = new AbortController();
  setTimeout(() => deadline.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms);
  return deadline.signal;
});
const { DecisionProviderError } = await import("@parcha/agentrun-dsl");
const { anthropicProvider, openrouterProvider, parallelProvider } = await import("../dist/index.js");

const key = "fixture-key";
const request = {
  label: "evidence", kind: "judge", state: { claim: "A widget exists." },
  questions: { holds: { type: "noul", instructions: "Does the claim hold?" } },
};
const answers = { holds: { type: "noul", noul: 0.8 } };
const refusal = { error: { ref_id: "retry-fixture" } };
const reported = { id: "gen-fixture", model: "liquid/d1", answers, usage: { input_tokens: 400, output_tokens: 0, cost: 0.000008 } };
const providers = {
  parallel: {
    build: parallelProvider,
    answer: { mode: "fast", decision_id: "decision-fixture", answers, usage: { input_tokens: 120, output_tokens: 0 } },
  },
  anthropic: {
    build: anthropicProvider,
    answer: {
      id: "msg-fixture", type: "message", model: "claude-haiku-5-5", stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify({ holds: 0.8 }) }], usage: { input_tokens: 1000, output_tokens: 50 },
    },
  },
  openrouter: {
    build: (options) => openrouterProvider({ model: "liquid/d1", takesImages: () => true, ...options }),
    answer: reported,
  },
};
const defaults = { apiKey: key, baseURL: "https://fake.invalid", retryBaseMs: 10, retryMaxMs: 50, maxAttempts: 3 };
const at = () => new Date().getTime() - START;
const flush = async () => {
  // Yield to pending response-body, retry and outcome work without advancing either clock.
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};
const advance = async (ms) => {
  mock.timers.tick(ms);
  await flush();
};
const limited = (header) => ({ status: 429, headers: header === undefined ? {} : { "retry-after": header }, body: refusal });
const success = { status: 200 };

function fixture(provider, replies, options = {}, budget = 5_000, events = []) {
  mock.timers.setTime(START);
  const { build, answer } = providers[provider];
  const sends = [];
  const abort = new AbortController();
  const fetch = async (input, init) => {
    const i = sends.length;
    const headers = [...new Headers(init.headers)].map(([name, value]) =>
      [name, name === "authorization" || name === "x-api-key" ? "<fixture credential>" : value]);
    const sent = { at: at(), url: String(input), method: init.method, headers, body: init.body, redirect: init.redirect };
    sends.push(sent);
    events.push(["send", sent.at]);
    const reply = replies[i];
    assert.ok(reply, `unexpected send ${i + 1}`);
    if ("error" in reply) throw reply.error;
    if (reply.holdSend) {
      return new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => {
          events.push(["send interrupted", at()]);
          reject(init.signal.reason);
        }, { once: true });
      });
    }
    const response = Response.json(reply.body ?? answer, { status: reply.status, headers: reply.headers });
    const cancel = response.body.cancel.bind(response.body);
    const text = response.text.bind(response);
    const json = response.json.bind(response);
    response.body.cancel = (...args) => {
      events.push(["cancel body", at()]);
      const cancelled = cancel(...args);
      return reply.cancelled ? cancelled.then(() => reply.cancelled) : cancelled;
    };
    response.text = async () => {
      events.push(["read text", at()]);
      if (reply.cut) throw new Error("answer body ended early");
      if (reply.holdRead) {
        return new Promise((_, reject) => {
          init.signal.addEventListener("abort", () => {
            events.push(["read interrupted", at()]);
            reject(init.signal.reason);
          }, { once: true });
        });
      }
      return text();
    };
    response.json = () => {
      events.push(["read JSON", at()]);
      return json();
    };
    return response;
  };
  let finished;
  const done = build({ ...defaults, ...options, fetch }).decide(request, {
    decisionId: "decision-fixture", deadlineMs: budget, signal: abort.signal,
  }).then(
    (outcome) => (finished = { outcome }),
    (error) => {
      assert.ok(error instanceof DecisionProviderError, String(error));
      const { code, message, attempts, status, refId, costUsd, costBasis, unsent } = error;
      return (finished = { error: { code, message, attempts, status, refId, costUsd, costBasis, unsent } });
    },
  );
  return { done, abort, sends, events, finished: () => finished };
}

function record(t, name, run, result, extra = {}) {
  if (process.env.DECISIONS_RETRY_TRACE) {
    t.diagnostic("retry-trace " + JSON.stringify({ name, sends: run.sends, events: run.events, result, ...extra }));
  }
}

test("the same 429 waits 101 ms on all three providers", async (t) => {
  for (const name of Object.keys(providers)) {
    const run = fixture(name, [limited("0.1006"), success]);
    await flush();
    assert.deepEqual(run.sends.map((send) => send.at), [0], name);
    await advance(100);
    assert.deepEqual(run.sends.map((send) => send.at), [0], name);
    await advance(1);
    assert.deepEqual(run.sends.map((send) => send.at), [0, 101], name);
    const result = await run.done;
    assert.deepEqual(result.outcome?.answers, answers, name);
    record(t, name, run, result);
  }
});

async function onlyAt(run, ...times) {
  await flush();
  assert.deepEqual(run.sends.map((send) => send.at), [0]);
  let elapsed = 0;
  for (const [index, time] of times.entries()) {
    if (time > elapsed) {
      await advance(time - elapsed - 1);
      assert.equal(run.sends.length, index + 1, "the retry has not sent before its wait ends");
      await advance(1);
    } else {
      await advance(0);
    }
    assert.deepEqual(run.sends.map((send) => send.at), [0, ...times.slice(0, index + 1)]);
    elapsed = time;
  }
  assert.ok(run.finished(), "the last scripted reply finishes the decision");
  return run.done;
}

test("429 header dates use the wall clock, and the deadline edge never sends", async (t) => {
  const future = new Date(START + 1_000).toUTCString();
  const elapsed = new Date(START - 1_000).toUTCString();
  const rows = [
    { name: "fractional delta inside deadline", header: " 0.1006 ", budget: 102, wait: 101, clockReads: 2 },
    { name: "absolute date inside deadline", header: future, budget: 1_001, wait: 1_000, clockReads: 3 },
    { name: "past date", header: elapsed, budget: 5_000, wait: 0, clockReads: 3 },
    { name: "deadline equality", header: "0.101", budget: 101, clockReads: 2 },
    { name: "absent header", budget: 5_000, clockReads: 1 },
    { name: "invalid header", header: "try again later", budget: 5_000, clockReads: 1 },
  ];
  for (const provider of Object.keys(providers)) {
    for (const { name, header, budget, wait, clockReads } of rows) {
      const calls = [];
      // Only Date.now reads count. Capturing the fake send uses new Date() instead.
      const clock = t.mock.method(Date, "now", () => {
        calls.push(at());
        return START + at();
      });
      try {
        const run = fixture(provider, [limited(header), success], {}, budget);
        const result = await onlyAt(run, ...(wait === undefined ? [] : [wait]));
        assert.equal(calls.length, clockReads, `${provider} ${name} clock reads`);
        if (wait === undefined) {
          assert.equal(result.error?.code, "rate_limited");
          assert.equal(result.error.attempts, 1);
          assert.equal(result.error.status, 429);
          assert.equal(result.error.refId, provider === "parallel" ? "retry-fixture" : undefined);
        } else {
          assert.deepEqual(result.outcome?.answers, answers);
        }
        record(t, `${provider} ${name}`, run, result, { clockReads: calls });
      } finally {
        clock.mock.restore();
      }
    }
  }
});

const caused = (depth, code = "ECONNREFUSED") => {
  let error = Object.assign(new Error("connect failed"), { code });
  for (let i = 0; i < depth; i++) error = new TypeError("fetch failed", { cause: error });
  return error;
};

function assertCost(provider, error) {
  assert.equal(error.costUsd, provider === "parallel" ? 0.001 : null, provider);
  assert.equal(error.costBasis, provider === "parallel" ? "estimate" : "unknown", provider);
}

test("transport retry evidence uses the provider's existing cause depth", async (t) => {
  const cyclic = new Error("unknown transport phase");
  cyclic.cause = cyclic;
  const rows = [
    ["root", caused(0), ["anthropic", "openrouter"]],
    ["immediate cause", caused(1), Object.keys(providers)],
    ["depth four", caused(4, "EAI_AGAIN"), ["anthropic", "openrouter"]],
    ["depth five", caused(5), []],
    ["missing cause", new Error("fetch failed"), []],
    ["cyclic cause", cyclic, []],
  ];
  for (const provider of Object.keys(providers)) {
    for (const [name, error, retry] of rows) {
      const run = fixture(provider, [{ error }, success]);
      const allowed = retry.includes(provider);
      const result = await onlyAt(run, ...(allowed ? [10] : []));
      if (allowed) {
        assert.deepEqual(result.outcome?.answers, answers, `${provider} ${name}`);
      } else {
        assert.equal(result.error?.code, "outcome_unknown", `${provider} ${name}`);
        assert.equal(result.error.attempts, 1);
        assertCost(provider, result.error);
      }
      record(t, `${provider} ${name}`, run, result);
    }
  }
});

test("a possibly billed attempt is never replayed, even with a retry header", async (t) => {
  const rows = [
    ["reset", { error: caused(1, "ECONNRESET") }, undefined],
    ["cut after headers", { status: 200, cut: true }, undefined],
    ["HTTP 408", { status: 408, headers: { "retry-after": "0" } }, 408],
    ["HTTP 503", { status: 503, headers: { "retry-after": "0" } }, 503],
  ];
  for (const provider of Object.keys(providers)) {
    for (const [name, reply, status] of rows) {
      const run = fixture(provider, [reply, success]);
      const result = await onlyAt(run);
      assert.equal(result.error?.code, "outcome_unknown", `${provider} ${name}`);
      assert.equal(result.error.attempts, 1);
      assert.equal(result.error.status, status);
      assertCost(provider, result.error);
      record(t, `${provider} ${name}`, run, result);
    }
    const denied = fixture(provider, [{ status: 402, headers: { "retry-after": "0" } }, success]);
    const result = await onlyAt(denied);
    assert.equal(result.error?.code, "payment_required");
    assert.equal(result.error.attempts, 1);
    assert.equal(result.error.status, 402);
    assert.equal(result.error.costUsd, undefined);
    record(t, `${provider} HTTP 402`, denied, result);
  }
});

test("abort during a rate-limit wait sends once and the attempt ceiling is respected", async (t) => {
  for (const provider of Object.keys(providers)) {
    const cancelled = fixture(provider, [limited("1"), success]);
    await flush();
    assert.equal(cancelled.finished(), undefined);
    await advance(999);
    cancelled.abort.abort();
    await advance(1);
    const stopped = await cancelled.done;
    assert.equal(stopped.error?.code, "aborted");
    assert.equal(stopped.error.attempts, 1);
    assert.equal(cancelled.sends.length, 1);
    record(t, `${provider} aborted`, cancelled, stopped);

    const unreachable = () => ({ error: caused(1) });
    const capped = fixture(provider, [unreachable(), unreachable(), unreachable()]);
    const result = await onlyAt(capped, 10, 30);
    assert.equal(result.error?.code, "connection");
    assert.equal(result.error.attempts, 3);
    assert.equal(result.error.costUsd, undefined);
    record(t, `${provider} max attempts`, capped, result);
  }
});

test("the Parallel route through OpenRouter retains the same refusal and retry as OpenRouter", async (t) => {
  const routed = fixture("parallel", [limited("0.025"), { status: 200, body: reported }], {
    openrouter: { apiKey: key, baseURL: "https://fake.invalid" },
  });
  const direct = fixture("openrouter", [limited("0.025"), success], { model: "parallel/decisions-fast", takesImages: () => false });
  // Both requests start at the same clock instant and use a separately scripted vendor reply.
  await flush();
  assert.equal(routed.sends.length, 1);
  assert.equal(direct.sends.length, 1);
  await advance(24);
  assert.equal(routed.sends.length, 1);
  assert.equal(direct.sends.length, 1);
  await advance(1);
  assert.deepEqual(routed.sends.map((send) => send.at), [0, 25]);
  assert.deepEqual(direct.sends.map((send) => send.at), [0, 25]);
  const routedResult = await routed.done;
  const directResult = await direct.done;
  assert.deepEqual(routedResult.outcome?.answers, answers);
  assert.deepEqual(routedResult, directResult);
  assert.deepEqual(routed.events, direct.events);
  assert.deepEqual(routed.sends, direct.sends);
  record(t, "parallel routed through openrouter", routed, routedResult);
  record(t, "openrouter direct control", direct, directResult);
});

test("the providers share one owner for retry evidence", () => {
  for (const provider of Object.keys(providers)) {
    const source = readFileSync(new URL(`../src/${provider}.ts`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /\bBEFORE_SENDING\b|function retryAfterMs\(|headers.get\("retry-after"\)/,
      `${provider} still defines the transport evidence`);
    assert.match(source, /import \{ isConnectFailure, retryAfterMs \} from "\.\/retry-evidence\.js"/);
  }
});

test("clock sampling and response cancellation stay in provider order", async (t) => {
  for (const provider of Object.keys(providers)) {
    const events = [];
    const clock = t.mock.method(Date, "now", () => {
      events.push(["clock", at()]);
      return START + at();
    });
    try {
      const run = fixture(provider, [limited("0.025"), success], {}, 100, events);
      const result = await onlyAt(run, 25);
      const first = [["clock", 0], ["send", 0]];
      const beforeRetry = provider === "anthropic" ? [["cancel body", 0], ["clock", 0]] : [["clock", 0], ["cancel body", 0]];
      assert.deepEqual(events, [...first, ...beforeRetry, ["send", 25], ["read text", 25]], provider);
      assert.deepEqual(result.outcome?.answers, answers);
      record(t, `${provider} cancel and clock order`, run, result);
    } finally {
      clock.mock.restore();
    }
  }
});

test("only Parallel waits for response cancellation before starting its retry wait", async (t) => {
  for (const provider of Object.keys(providers)) {
    const cancel = Promise.withResolvers();
    const run = fixture(provider, [{ ...limited("0.025"), cancelled: cancel.promise }, success]);
    try {
      await flush();
      assert.deepEqual(run.events, [["send", 0], ["cancel body", 0]]);
      await advance(25);
      assert.deepEqual(run.sends.map(({ at }) => at), provider === "parallel" ? [0] : [0, 25], provider);
    } finally {
      cancel.resolve();
    }
    await flush();
    if (provider === "parallel") {
      await advance(24);
      assert.equal(run.sends.length, 1);
      await advance(1);
    }
    assert.deepEqual(run.sends.map(({ at }) => at), [0, provider === "parallel" ? 50 : 25]);
    const result = await run.done;
    assert.deepEqual(result.outcome?.answers, answers);
    record(t, `${provider} response cancellation blocked`, run, result);
  }
});

test("a cancelled response read finishes without retry", async (t) => {
  for (const provider of Object.keys(providers)) {
    const run = fixture(provider, [{ status: 200, holdRead: true }, success]);
    await flush();
    assert.deepEqual(run.events, [["send", 0], ["read text", 0]]);
    run.abort.abort();
    await flush();
    assert.equal(run.sends.length, 1);
    const result = await run.done;
    assert.equal(result.error?.code, "aborted");
    assert.equal(result.error.attempts, 1);
    assert.deepEqual(run.events, [["send", 0], ["read text", 0], ["read interrupted", 0]]);
    record(t, `${provider} abort while reading`, run, result);
  }
});

test("an invalid completed reply stays terminal with its existing cost evidence", async (t) => {
  for (const provider of Object.keys(providers)) {
    const bad = fixture(provider, [{ status: 200, body: { missing: "the answer" } }, success]);
    const result = await onlyAt(bad);
    assert.equal(result.error?.code, "invalid_response");
    assert.equal(result.error.attempts, 1);
    assertCost(provider, result.error);
    record(t, `${provider} invalid completed reply`, bad, result);
  }
});

test("unsent backoff and a later refusal share the same attempt ceiling", async (t) => {
  for (const provider of Object.keys(providers)) {
    const events = [];
    const clock = t.mock.method(Date, "now", () => {
      events.push(["clock", at()]);
      return START + at();
    });
    try {
      const run = fixture(provider, [{ error: caused(1) }, limited("0.025"), limited("0.025")], {}, 100, events);
      const result = await onlyAt(run, 10, 35);
      assert.equal(result.error?.code, "rate_limited");
      assert.equal(result.error.attempts, 3);
      assert.equal(result.error.status, 429);
      assert.equal(result.error.refId, provider === "parallel" ? "retry-fixture" : undefined);
      assert.deepEqual(events.filter(([kind]) => kind === "clock"), [["clock", 0], ["clock", 10]]);
      record(t, `${provider} mixed exhaustion`, run, result);
    } finally {
      clock.mock.restore();
    }
  }
});

test("the same deadline distinguishes an unsent wait from a sent request or body read", async (t) => {
  const cases = [
    {
      phase: "backoff",
      reply: { error: caused(1) },
      before: [],
      after: [],
      code: "timeout",
    },
    {
      phase: "send",
      reply: { holdSend: true },
      before: [],
      after: [["send interrupted", 5]],
      code: "outcome_unknown",
    },
    {
      phase: "body",
      reply: { status: 200, holdRead: true },
      before: [["read text", 0]],
      after: [["read interrupted", 5]],
      code: "outcome_unknown",
    },
  ];
  for (const provider of Object.keys(providers)) {
    for (const { phase, reply, before, after, code } of cases) {
      const run = fixture(provider, [reply, success], {}, 5);
      await flush();
      assert.deepEqual(run.events, [["send", 0], ...before], `${provider} ${phase}`);
      await advance(4);
      assert.equal(run.finished(), undefined, `${provider} ${phase} is still pending`);
      await advance(1);
      assert.deepEqual(run.events, [["send", 0], ...before, ...after]);
      assert.equal(run.sends.length, 1);
      assert.ok(run.finished());
      const result = await run.done;
      assert.equal(result.error?.code, code, `${provider} ${phase}`);
      assert.equal(result.error.attempts, 1);
      if (code === "outcome_unknown") assertCost(provider, result.error);
      else assert.equal(result.error.costUsd, undefined);
      record(t, `${provider} deadline during ${phase}`, run, result);
    }
  }
});

test("Parallel may finish cancellation after the deadline and still refuses to resend", async (t) => {
  const cancel = Promise.withResolvers();
  const run = fixture("parallel", [{ ...limited("0.025"), cancelled: cancel.promise }, success], {}, 30);
  try {
    await flush();
    assert.deepEqual(run.events, [["send", 0], ["cancel body", 0]]);
    await advance(30);
    assert.equal(run.sends.length, 1);
    assert.equal(run.finished(), undefined, "Parallel still awaits cancellation");
  } finally {
    cancel.resolve();
  }
  await flush();
  assert.ok(run.finished(), "the aborted wait finishes when cancellation settles");
  const result = await run.done;
  assert.equal(result.error?.code, "timeout");
  assert.equal(result.error.attempts, 1);
  assert.equal(result.error.costUsd, undefined);
  assert.deepEqual(run.sends.map((send) => send.at), [0]);
  record(t, "parallel deadline during cancellation", run, result);
});

test("terminal refusals preserve the clock, cancellation and reference-ID read order", async (t) => {
  const order = {
    parallel: { missing: ["read JSON"], equal: ["clock", "read JSON"] },
    anthropic: { missing: ["cancel body"], equal: ["cancel body", "clock"] },
    openrouter: { missing: ["cancel body"], equal: ["clock", "cancel body"] },
  };
  for (const provider of Object.keys(providers)) {
    for (const [name, header] of [["missing", undefined], ["equal", "0.1"]]) {
      const events = [];
      const clock = t.mock.method(Date, "now", () => {
        events.push(["clock", at()]);
        return START + at();
      });
      try {
        const run = fixture(provider, [limited(header), success], {}, 100, events);
        const result = await onlyAt(run);
        assert.deepEqual(events.map(([event]) => event), ["clock", "send", ...order[provider][name]]);
        assert.equal(result.error?.code, "rate_limited");
        assert.equal(result.error.attempts, 1);
        assert.equal(result.error.refId, provider === "parallel" ? "retry-fixture" : undefined);
        record(t, `${provider} terminal refusal ${name}`, run, result);
      } finally {
        clock.mock.restore();
      }
    }
  }
});
