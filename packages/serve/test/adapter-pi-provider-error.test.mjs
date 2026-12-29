// A provider's error text never carries a secret into what the run keeps: on either wire, an upstream that answers an
// error echoing the provider's credential (as a provider does with a wrong key: "Incorrect API key provided: <key>")
// leaves no trace of the credential in the run's record (everything its store keeps on disk) or its summary.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { closeOpenSessions, hostTools, MODEL } from "./conformance-pi-adapter.mjs";
import { capRun, quiet, sleep, STEADY } from "./adapter-pi-cap-support.mjs";

const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { heldRedactor, secretRedactor } = await import("../dist/runner/redact.js");
const { PI_WIRES } = await import("../dist/runner/adapter-run-spec.js");
const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
after(closeOpenSessions);

/** A credential-shaped value, planted: the provider's key as the route holds it. */
const PLANTED = `sk-planted-${"q".repeat(8)}-a1b2c3d4e5f6a7b8c9d0`;

const sse = (events) => events.map((event) => `${event.name ? `event: ${event.name}\n` : ""}data: ${JSON.stringify(event.data)}\n\n`).join("");
/** An upstream that refuses every request with an error whose words echo the key it was given, as `wire`'s API says one:
 *  as an answer with an error status, and as an error event inside a streamed answer (each of the wire's). */
const ECHOING = {
  "anthropic-messages": {
    model: MODEL,
    answer: () => ({ type: "error", error: { type: "authentication_error", message: `invalid x-api-key: ${PLANTED}` } }),
    streams: [sse([{ name: "message_start", data: { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], usage: { input_tokens: 3, output_tokens: 1 } } } }, { name: "error", data: { type: "error", error: { type: "authentication_error", message: `upstream refused key ${PLANTED}` } } }])],
  },
  "openai-responses": {
    model: "gpt-6.1-sol",
    answer: () => ({ error: { message: `Incorrect API key provided: ${PLANTED}. You can find your API key at the provider.`, type: "invalid_request_error", code: "invalid_api_key" } }),
    streams: [
      sse([{ data: { type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } } }, { data: { type: "error", code: "invalid_api_key", message: `Incorrect API key provided: ${PLANTED}.` } }]),
      sse([{ data: { type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } } }, { data: { type: "response.failed", response: { id: "resp_1", status: "failed", error: { code: "invalid_api_key", message: `Incorrect API key provided: ${PLANTED}.` } } } }]),
    ],
  },
};

/** Every file under `dir`, its bytes as text. */
function filesUnder(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...filesUnder(path));
    else out.push({ path, text: readFileSync(path).toString("latin1") });
  }
  return out;
}

test("a provider's error that echoes its credential leaves the credential nowhere in the run's record or summary, on either wire", async (t) => {
  assert.deepEqual(Object.keys(ECHOING).sort(), [...PI_WIRES].sort(), "every wire pi speaks");
  for (const [wire, { model, answer, streams }] of Object.entries(ECHOING)) {
    const cases = [
      ["an error status", 401, JSON.stringify(answer()), "application/json"],
      ...streams.map((stream, i) => [`an error event in a stream (${i + 1})`, 200, stream, "text/event-stream"]),
    ];
    for (const [how, status, said, type] of cases) await t.test(`${wire}: ${how}`, async (t) => {
      const sent = [];
      const upstream = async (_url, init = {}) => {
        sent.push(JSON.parse(String(init.body ?? "{}")));
        return new Response(said, { status, headers: { "content-type": type } });
      };
      const { row, dir, store } = await capRun(t, {
        specOf: () => (_claim, run) => ({
          adapter: piAdapter({ redact: heldRedactor((text) => text), run, model, provider: { api: wire, origin: "https://faux.invalid", credential: () => PLANTED }, fetch: upstream, price: () => 0 }),
          session: { key: "root", label: "root", system: ["Answer."], tools: hostTools({}), context: "fresh" },
          input: "Answer.",
          hooks: quiet,
          gate: () => "allow",
        }),
        runCap: { capUsd: () => undefined, modelOf: () => undefined },
      });
      assert.ok(sent.length >= 1, "the provider was asked, and refused");
      assert.ok(!JSON.stringify(row).includes(PLANTED), `the run's row (its summary among it): ${JSON.stringify(row)}`);
      await store.flush?.();
      const leaked = filesUnder(dir).filter((file) => file.text.includes(PLANTED)).map((file) => file.path.slice(dir.length));
      assert.deepEqual(leaked, [], "no file of the run's store holds the credential");
    });
  }
});

/** Run one pi run through the adapter loop while capturing runner log lines. */
async function loggedPiRun(t, { specOf, redact, runCap = { capUsd: () => undefined, modelOf: () => undefined }, ms = 20_000 }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-pi-log-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Log" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const lines = [];
  const createLoop = createAdapterLoop(async (claim, run) => ({
    ...(await specOf(claim, run)),
    runCap,
  }), { restartLimit: MAX_RESTARTS, log: (line) => lines.push(line) });
  runner = startRunner({ store, createLoop, name: "runner-a", ...STEADY, ...(redact ? { redact } : {}) });
  const from = Date.now();
  let row;
  for (;;) {
    row = await server.runs.get("run-1");
    if (row.state !== "running" && row.state !== "queued" && row.runner === null) break;
    if (Date.now() - from > ms) break;
    await sleep(20);
  }
  return { row, lines };
}

test("a pi provider 400 refusal logs only structured fields (status, code, model, request_id), never provider free text or secrets, and leaves the run record unchanged", async (t) => {
  const madeUpText = "opaque provider prose about rejected prompt content";
  const madeUpKey = ["sk", "madeup", "refusal", "9a8b7c6d5e4f"].join("-");
  const cases = [
    {
      name: "anthropic-messages",
      wire: "anthropic-messages",
      model: MODEL,
      code: "invalid_request_error",
      requestId: "req_anthropic_400_test",
      response: () => new Response(
        JSON.stringify({
          type: "error",
          error: { type: "invalid_request_error", message: `${madeUpText}: ${madeUpKey}` },
          request_id: "req_anthropic_400_test",
        }),
        { status: 400, headers: { "content-type": "application/json", "request-id": "req_anthropic_400_test" } },
      ),
    },
    {
      name: "openai-responses",
      wire: "openai-responses",
      model: "gpt-6.1-sol",
      code: "content_policy_violation",
      requestId: "req_openai_400_test",
      response: () => new Response(
        JSON.stringify({
          error: { type: "invalid_request_error", code: "content_policy_violation", message: `${madeUpText}: ${madeUpKey}` },
        }),
        { status: 400, headers: { "content-type": "application/json", "x-request-id": "req_openai_400_test" } },
      ),
    },
  ];
  for (const one of cases) await t.test(one.name, async (t) => {
    const { row, lines } = await loggedPiRun(t, {
      redact: secretRedactor([madeUpKey]),
      specOf: (_claim, run) => ({
        adapter: piAdapter({
          redact: heldRedactor((text) => text),
          run,
          model: one.model,
          provider: { api: one.wire, origin: "https://faux.invalid", credential: () => madeUpKey },
          fetch: async () => one.response(),
          price: () => 0,
        }),
        session: { key: "root", label: "root", system: ["Answer."], tools: hostTools({}), context: "fresh" },
        input: "Answer.",
        hooks: quiet,
        gate: () => "allow",
      }),
    });
    assert.equal(row.state, "failed", JSON.stringify(row));
    assert.equal(row.summary, "the run gave no answer (failed)", "run record summary is unchanged");
    const line = lines.find((entry) => entry.includes("turn failed"));
    assert.ok(line, `expected a turn-failed log line: ${JSON.stringify(lines)}`);
    assert.ok(line.includes("status=400"), `expected HTTP status in log line: ${line}`);
    assert.ok(line.includes(`code=${one.code}`), `expected error code/type in log line: ${line}`);
    assert.ok(line.includes(`model=${one.model}`), `expected model name in log line: ${line}`);
    assert.ok(line.includes(`request_id=${one.requestId}`), `expected request id in log line: ${line}`);
    assert.ok(!line.includes(madeUpText), `provider free text must not appear in log line: ${line}`);
    assert.ok(!line.includes(madeUpKey), `made-up key must not appear in log line: ${line}`);
  });
});

test("a pi provider refusal with only free text (no status, plain token code, or request id) logs our own words without provider text", async (t) => {
  const freeText = "provider custom prose that must never enter runner logs";
  const badToken = "not a plain token!";
  const stream = sse([{ name: "error", data: { type: "error", error: { type: badToken, message: freeText } } }]);
  const { row, lines } = await loggedPiRun(t, {
    specOf: (_claim, run) => ({
      adapter: piAdapter({
        redact: heldRedactor((text) => text),
        run,
        model: MODEL,
        provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "sk-test-unused" },
        fetch: async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
        price: () => 0,
      }),
      session: { key: "root", label: "root", system: ["Answer."], tools: hostTools({}), context: "fresh" },
      input: "Answer.",
      hooks: quiet,
      gate: () => "allow",
    }),
  });
  assert.equal(row.state, "failed", JSON.stringify(row));
  const line = lines.find((entry) => entry.includes("turn failed"));
  assert.ok(line, `expected a turn-failed log line: ${JSON.stringify(lines)}`);
  assert.ok(line.includes("the model's request failed and gave no status or code"), `expected own-words failure without status or code: ${line}`);
  assert.ok(line.includes(`model=${MODEL}`), `expected model name in log line: ${line}`);
  assert.ok(!line.includes(freeText), `provider free text must not appear in log line: ${line}`);
  assert.ok(!line.includes(badToken), `non-token error type must be omitted: ${line}`);
});

test("our own model proxy's answers (type agentrun_proxy) are named by status and code, never by their words", async (t) => {
  const cases = [
    {
      name: "model_key_spent",
      said: "status=422 code=model_key_spent",
      fetch: async () => new Response(
        JSON.stringify({ error: { type: "agentrun_proxy", code: "model_key_spent", message: "blocked by proxy" } }),
        { status: 422, headers: { "content-type": "application/json" } },
      ),
    },
    {
      name: "no code",
      said: "status=400 model=",
      fetch: async () => new Response(
        JSON.stringify({ error: { type: "agentrun_proxy", message: "blocked by proxy" } }),
        { status: 400, headers: { "content-type": "application/json" } },
      ),
    },
    {
      name: "content_filter",
      said: "status=403 code=content_filter",
      fetch: async () => new Response(
        JSON.stringify({ type: "error", error: { type: "agentrun_proxy", code: "content_filter", message: "blocked by proxy" } }),
        { status: 403, headers: { "content-type": "application/json" } },
      ),
    },
    {
      name: "spend_cap_reached",
      said: "status=402 code=spend_cap_reached",
      fetch: async () => new Response(
        JSON.stringify({ type: "error", error: { type: "agentrun_proxy", code: "spend_cap_reached", message: "blocked by proxy" } }),
        { status: 402, headers: { "content-type": "application/json" } },
      ),
    },
    {
      name: "content_filter (403: {...})",
      said: "status=403 code=content_filter",
      api: "openai-responses",
      fetch: async () => new Response(
        sse([{ name: "error", data: { type: "error", message: '403: {"type":"error","error":{"type":"agentrun_proxy","code":"content_filter","message":"blocked by proxy"}}' } }]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    },
  ];
  for (const one of cases) await t.test(one.name, async (t) => {
    const { row, lines } = await loggedPiRun(t, {
      specOf: (_claim, run) => ({
        adapter: piAdapter({
          redact: heldRedactor((text) => text),
          run,
          model: MODEL,
          provider: { api: one.api ?? "anthropic-messages", origin: "https://faux.invalid", credential: () => "sk-test-unused" },
          fetch: one.fetch,
          price: () => 0,
        }),
        session: { key: "root", label: "root", system: ["Answer."], tools: hostTools({}), context: "fresh" },
        input: "Answer.",
        hooks: quiet,
        gate: () => "allow",
      }),
    });
    assert.equal(row.state, "failed", JSON.stringify(row));
    const line = lines.find((entry) => entry.includes("turn failed"));
    assert.ok(line?.includes(`turn failed (the run ends failed): ${one.said}`), `the proxy's answer is named: ${line}`);
    assert.ok(line.includes(`model=${MODEL}`), line);
    assert.ok(!line.includes("blocked by proxy"), `its words stay out of the line: ${line}`);
  });
});

test("non-JSON text before braces or dots/dashes in code gives no code in the log line", async (t) => {
  const { row, lines } = await loggedPiRun(t, {
    specOf: (_claim, run) => ({
      adapter: piAdapter({
        redact: heldRedactor((text) => text),
        run,
        model: MODEL,
        provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "sk-test-unused" },
        fetch: async () => new Response(
          'bad {"code":"private-file-name.pdf"}',
          { status: 400, headers: { "content-type": "text/plain" } },
        ),
        price: () => 0,
      }),
      session: { key: "root", label: "root", system: ["Answer."], tools: hostTools({}), context: "fresh" },
      input: "Answer.",
      hooks: quiet,
      gate: () => "allow",
    }),
  });
  assert.equal(row.state, "failed", JSON.stringify(row));
  const line = lines.find((entry) => entry.includes("turn failed"));
  assert.ok(line, `expected a turn-failed log line: ${JSON.stringify(lines)}`);
  assert.ok(line.includes("status=400"), `expected status=400 in log line: ${line}`);
  assert.ok(!line.includes("code="), `must omit code for non-JSON prefix or dots/dashes: ${line}`);
  assert.ok(!line.includes("private-file-name.pdf"), `must not log file name: ${line}`);
});

test("words in responseModel do not stand in the log line, and answer.responseId is not logged as request_id", async (t) => {
  const providerModelWords = "provider-echoed-response-model-words";
  const answerId = "msg_answer_only_id";
  const stream = sse([
    {
      name: "message_start",
      data: {
        type: "message_start",
        message: {
          id: answerId,
          type: "message",
          role: "assistant",
          model: providerModelWords,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
    },
    { name: "error", data: { type: "error", error: { type: "invalid_request_error", message: "bad request" } } },
  ]);
  const { row, lines } = await loggedPiRun(t, {
    specOf: (_claim, run) => ({
      adapter: piAdapter({
        redact: heldRedactor((text) => text),
        run,
        model: MODEL,
        provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "sk-test-unused" },
        fetch: async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
        price: () => 0,
      }),
      session: { key: "root", label: "root", system: ["Answer."], tools: hostTools({}), context: "fresh" },
      input: "Answer.",
      hooks: quiet,
      gate: () => "allow",
    }),
  });
  assert.equal(row.state, "failed", JSON.stringify(row));
  const line = lines.find((entry) => entry.includes("turn failed"));
  assert.ok(line, `expected a turn-failed log line: ${JSON.stringify(lines)}`);
  assert.ok(line.includes(`model=${MODEL}`), `expected requested model in log line: ${line}`);
  assert.ok(!line.includes(providerModelWords), `responseModel must not appear in log line: ${line}`);
  assert.ok(!line.includes(answerId), `responseId must not appear as request_id: ${line}`);
});

test("x-litellm-call-id alone is logged as request_id", async (t) => {
  const callId = "litellm_call_98765";
  const { row, lines } = await loggedPiRun(t, {
    specOf: (_claim, run) => ({
      adapter: piAdapter({
        redact: heldRedactor((text) => text),
        run,
        model: MODEL,
        provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "sk-test-unused" },
        fetch: async () => new Response(
          JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "bad request" } }),
          { status: 400, headers: { "content-type": "application/json", "x-litellm-call-id": callId } },
        ),
        price: () => 0,
      }),
      session: { key: "root", label: "root", system: ["Answer."], tools: hostTools({}), context: "fresh" },
      input: "Answer.",
      hooks: quiet,
      gate: () => "allow",
    }),
  });
  assert.equal(row.state, "failed", JSON.stringify(row));
  const line = lines.find((entry) => entry.includes("turn failed"));
  assert.ok(line, `expected a turn-failed log line: ${JSON.stringify(lines)}`);
  assert.ok(line.includes(`request_id=${callId}`), `expected x-litellm-call-id as request_id: ${line}`);
});

test("a pi provider failure with a held secret in request_id redacts it before logging", async (t) => {
  const held = ["req", "secret", "Zm83Qx2Lp"].join("_");
  const { lines } = await loggedPiRun(t, {
    redact: secretRedactor([held]),
    specOf: (_claim, run) => ({
      adapter: piAdapter({
        redact: heldRedactor((text) => text),
        run,
        model: MODEL,
        provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "sk-test-unused" },
        fetch: async () => new Response(
          JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "bad request" }, request_id: held }),
          { status: 400, headers: { "content-type": "application/json", "request-id": held } },
        ),
        price: () => 0,
      }),
      session: { key: "root", label: "root", system: ["Answer."], tools: hostTools({}), context: "fresh" },
      input: "Answer.",
      hooks: quiet,
      gate: () => "allow",
    }),
  });
  const line = lines.find((entry) => entry.includes("turn failed"));
  assert.ok(line, `expected a turn-failed log line: ${JSON.stringify(lines)}`);
  assert.ok(!line.includes(held), `held secret must be redacted from structured fields: ${line}`);
  assert.ok(line.includes("status=400"), `other structured fields remain: ${line}`);
});

test("a pi turn that failed with no model error says pi's own reason, where it is a plain word; with none, 'no error given'", async (t) => {
  for (const [reason, said] of [["restart_limit", "pi ended it with no answer (reason=restart_limit)"], ["Not a plain word", "no error given"], [undefined, "no error given"]]) await t.test(String(reason), (t) => emptyFailure(t, reason, said));
});

test("a pi request over its model's window, never sent, says so in the log line", async (t) => {
  const sent = [];
  const { row, lines } = await loggedPiRun(t, {
    specOf: (_claim, run) => ({
      adapter: piAdapter({
        redact: heldRedactor((text) => text), run, model: MODEL,
        provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret" },
        like: { contextWindow: 16_384 },
        fetch: async (url) => (sent.push(url), new Response("{}", { status: 500 })),
        price: () => 0,
      }),
      session: { key: "root", label: "root", system: ["Answer."], tools: hostTools({}), context: "fresh" },
      input: "word ".repeat(16_000),
      hooks: quiet,
      gate: () => "allow",
    }),
  });
  assert.equal(row.state, "failed", JSON.stringify(row));
  assert.deepEqual(sent, [], "no request was sent");
  const line = lines.find((entry) => entry.includes("turn failed"));
  assert.ok(line?.endsWith(": the request is over its model's window"), line);
});

test("the pi adapter's turn end carries pi's own reason", async (t) => {
  const ends = [];
  const { row } = await loggedPiRun(t, {
    specOf: (_claim, run) => {
      const adapter = piAdapter({
        redact: heldRedactor((text) => text), run, model: MODEL,
        provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret" },
        fetch: async () => new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "refused" } }), { status: 400, headers: { "content-type": "application/json" } }),
        price: () => 0,
      });
      return {
        adapter: {
          ...adapter,
          open: async (...args) => {
            const session = await adapter.open(...args);
            const turnEnd = session.turnEnd.bind(session);
            session.turnEnd = async () => {
              const end = await turnEnd();
              ends.push(end);
              return end;
            };
            return session;
          },
        },
        session: { key: "root", label: "root", system: ["Answer."], tools: hostTools({}), context: "fresh" },
        input: "Answer.",
        hooks: quiet,
        gate: () => "allow",
      };
    },
  });
  assert.equal(row.state, "failed", JSON.stringify(row));
  assert.deepEqual(ends.at(-1), { status: "failed", reason: "model_error" });
});

async function emptyFailure(t, reason, said) {
  const emptyFailureAdapter = {
    id: "pi",
    check: () => [],
    async open(_spec, io) {
      let turn;
      return {
        state: "new",
        async send() {
          turn = (async () => {
            io.onEvent({ type: "turn_end", status: "failed" });
            return { status: "failed", ...(reason === undefined ? {} : { reason }) };
          })();
        },
        async recover() {},
        async settleOpenTurn() {},
        turnEnd: () => turn,
        async interrupt() {},
        async close() {},
      };
    },
  };
  const { row, lines } = await loggedPiRun(t, {
    specOf: () => ({
      adapter: emptyFailureAdapter,
      session: { key: "root", label: "root", system: ["Answer."], tools: [], context: "fresh" },
      input: "Answer.",
      hooks: quiet,
    }),
  });
  assert.equal(row.state, "failed", JSON.stringify(row));
  const line = lines.find((entry) => entry.includes("turn failed"));
  assert.ok(line?.endsWith(`: ${said}`), line);
  assert.ok(!(row.summary ?? "").includes("restart_limit"), `the run's end does not read it: ${JSON.stringify(row)}`);
}

test("a refusal by this product's own check is left unchanged (no new turn-failed reason in log or record)", async (t) => {
  const reason = "blocked by own spend check";
  const { row, lines } = await loggedPiRun(t, {
    runCap: { capUsd: () => 0, modelOf: () => undefined, beforeRequest: () => ({ refuse: reason }) },
    specOf: (_claim, run) => ({
      adapter: piAdapter({
        redact: heldRedactor((text) => text),
        run,
        model: MODEL,
        provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "sk-test-unused" },
        fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
        price: () => 1,
      }),
      session: { key: "root", label: "root", system: ["Answer."], tools: hostTools({}), context: "fresh" },
      input: "Answer.",
      hooks: quiet,
      gate: () => "allow",
    }),
  });
  assert.equal(row.state, "failed", JSON.stringify(row));
  assert.ok((row.summary ?? "").includes("spend") || (row.summary ?? "").includes(reason) || (row.summary ?? "").includes("cap"), `own check refusal stays in run record: ${JSON.stringify(row)}`);
  assert.equal(lines.find((entry) => entry.includes("turn failed")), undefined, `no new turn-failed log line for product's own refusal: ${JSON.stringify(lines)}`);
});
