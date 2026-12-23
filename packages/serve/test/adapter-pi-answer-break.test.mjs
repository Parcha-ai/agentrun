// An answer that breaks off 9.5 minutes or more after its request left for the provider is not asked for again by pi's
// own durable retry, which asks again on a break before that as it always has: on the host's gateway (OpenAI's Responses)
// and on a model the route translates (OpenRouter's Chat Completions), for a dropped connection and for a stream closed
// with no final event. The run ends failed in words that say so, no tool call of the broken answer runs, and its
// request is booked once. A subagent's child is held to the same. A person's stop past the bound ends the run as a stop
// does. The proxies' clock is the test's own (PiAdapterOptions.now).
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeOpenSessions, hostTools, MODEL } from "./conformance-pi-adapter.mjs";
import { capRun, quiet, rootEntries, sleep } from "./adapter-pi-cap-support.mjs";
import { timelineOf } from "../dist/timeline/index.js";

const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { modelRetryOf, PI_WIRES } = await import("../dist/runner/adapter-run-spec.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { subagentTool } = await import("../dist/runner/subagent.js");
after(closeOpenSessions);

const KEY = `not-a-secret-${"break"}`;
const LATE = (9 * 60 + 31) * 1_000;
const EARLY = (9 * 60 + 29) * 1_000;
const WORDS = "The model's answer broke off after 10 minutes, before it was finished. It was not asked for again. Ask for a shorter answer or split the task.";
const SAID = "Half of the answer";
const WHOLE = "The whole answer.";

const data = (value) => `data: ${JSON.stringify(value)}\n\n`;
const named = (event) => `event: ${event.type}\n${data(event)}`;
/** Each wire's answers, in frames: one whole, one cut after its text (and a tool call that looks whole, `call`). */
const RESPONSES = {
  whole: () => {
    const item = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: WHOLE, annotations: [] }] };
    return [
      data({ type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } }),
      data({ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } }),
      data({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: WHOLE }),
      data({ type: "response.output_item.done", output_index: 0, item }),
      data({ type: "response.completed", response: { id: "resp_1", status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } }),
    ];
  },
  cut: (call) => {
    const item = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: SAID, annotations: [] }] };
    const used = { type: "function_call", id: "fc_1", call_id: "call_1", name: "note", arguments: "{}", status: "completed" };
    return [
      data({ type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } }),
      data({ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } }),
      data({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: SAID }),
      ...(call ? [
        data({ type: "response.output_item.done", output_index: 0, item }),
        data({ type: "response.output_item.added", output_index: 1, item: { ...used, arguments: "", status: "in_progress" } }),
        data({ type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_1", delta: "{}" }),
        data({ type: "response.function_call_arguments.done", output_index: 1, item_id: "fc_1", arguments: "{}" }),
        data({ type: "response.output_item.done", output_index: 1, item: used }),
      ] : []),
    ];
  },
};
const CHAT = {
  whole: () => [
    data({ id: "c1", choices: [{ index: 0, delta: { content: WHOLE }, finish_reason: null }] }),
    data({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
    data({ id: "c1", choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
    "data: [DONE]\n\n",
  ],
  cut: (call) => [
    data({ id: "c1", choices: [{ index: 0, delta: { content: SAID }, finish_reason: null }] }),
    ...(call ? [data({ id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "note", arguments: "{}" } }] }, finish_reason: null }] })] : []),
  ],
};
const MESSAGES = {
  start: { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } },
  whole: (blocks = [{ type: "text", text: WHOLE }]) => [
    named(MESSAGES.start),
    ...blocks.flatMap((block, index) => [
      named({ type: "content_block_start", index, content_block: block.type === "text" ? { type: "text", text: "" } : { ...block, input: {} } }),
      named({ type: "content_block_delta", index, delta: block.type === "text" ? { type: "text_delta", text: block.text } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) } }),
      named({ type: "content_block_stop", index }),
    ]),
    named({ type: "message_delta", delta: { stop_reason: blocks.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }),
    named({ type: "message_stop" }),
  ],
  cut: () => [
    named(MESSAGES.start),
    named({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    named({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: SAID } }),
  ],
};

/** The test's clock and a stream of `frames` that, when it is to break, breaks once the clock reads `openMs` past the
 *  request: its connection `dropped`, or its stream `closed` with no final event. */
function clocked() {
  let ahead = 0;
  const now = () => Date.now() + ahead;
  const encoder = new TextEncoder();
  const answer = (frames, breaks) => {
    let next = 0;
    return new Response(new ReadableStream({
      async pull(controller) {
        if (next < frames.length) return controller.enqueue(encoder.encode(frames[next++]));
        if (!breaks) return controller.close();
        // What was sent is read before the clock moves: a break loses nothing that came.
        await sleep(100);
        ahead += breaks.openMs;
        if (breaks.how === "closed") controller.close();
        else controller.error(new TypeError("terminated"));
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  return { now, answer };
}

const GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL_API_KEY: KEY, AGENT_MODEL: "team-model", AGENT_MODEL_PRICE: "1,2" };
const ROUTES = {
  "the gateway's model (Responses)": { frames: RESPONSES, route: (upstream) => routeOf(undefined, GATEWAY, "default", PI_WIRES, upstream) },
  "a translated model (Chat Completions)": { frames: CHAT, route: (upstream) => routeOf("openrouter/deepseek/deepseek-chat", { OPENROUTER_API_KEY: KEY }, "default", PI_WIRES, upstream) },
};

/** One pi run on `route` whose first answer breaks off `how` after `openMs`, every later one whole. */
async function brokenRun(t, { frames, route: routed }, { how, openMs, call = false }) {
  const { now, answer } = clocked();
  let calls = 0;
  const upstream = async () => (++calls === 1 ? answer(frames.cut(call), { how, openMs }) : answer(frames.whole()));
  const route = await routed(upstream);
  const ran = [];
  const broken = [];
  const note = { name: "note", description: "Take a note.", inputSchema: { type: "object", properties: {} }, run: async () => (ran.push("note"), { ok: true, text: "noted" }) };
  const result = await capRun(t, {
    specOf: () => (_claim, run) => ({
      adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: route.model, provider: route.provider, like: route.like, price: route.price ?? (() => 0), fetch: route.fetch ?? upstream, now, answerBroken: (said) => broken.push(said) }),
      session: { key: "root", label: "root", system: ["Answer."], tools: call ? hostTools({ note }) : [], context: "fresh" },
      input: "Write the report.",
      hooks: quiet,
      gate: () => "allow",
      ...modelRetryOf([route]),
    }),
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    ms: 30_000,
  });
  assert.deepEqual(modelRetryOf([route]), {}, "pi's own retry is on for this route");
  const rows = timelineOf(await rootEntries(result.store), { settled: true });
  return { ...result, rows, ran, broken, calls: () => calls };
}
const failures = (rows) => rows.filter((row) => row.kind === "error" && String(row.summary ?? "").startsWith("Model request failed")).map((row) => row.summary.replace(/ \(its cost is unknown.*$/, ""));

for (const [name, wire] of Object.entries(ROUTES)) {
  for (const how of ["dropped", "closed"]) {
    test(`${name}, ${how} at 9:31: asked once, the run fails in the words, and no tool call of it runs`, { timeout: 60_000 }, async (t) => {
      const { row, rows, ran, broken, calls } = await brokenRun(t, wire, { how, openMs: LATE, call: true });
      assert.equal(calls(), 1, "pi did not ask again");
      assert.equal(row.state, "failed", JSON.stringify(row));
      assert.equal(row.runner, null, "its claim was let go");
      assert.deepEqual(failures(rows), [`Model request failed: ${WORDS}`], JSON.stringify(rows.map((r) => [r.kind, r.summary])));
      assert.deepEqual(ran, [], "the broken answer's tool call never ran");
      assert.deepEqual(rows.filter((r) => r.kind === "text_block").map((r) => r.text), [SAID], "what it wrote stays readable");
      assert.equal(rows.find((r) => r.kind === "usage")?.usage?.requests, 1, "the request is booked once");
      assert.deepEqual(broken.map((said) => [said.how, said.seconds, Object.keys(said).sort()]), [[how, 571, ["code", "how", "model", "seconds"]]]);
      assert.ok(!JSON.stringify(broken).includes(SAID) && !JSON.stringify(broken).includes(KEY), "the log line has no text and no key");
    });
  }

  test(`${name}, dropped at 9:29: pi asks again, as it always has, and the run ends`, { timeout: 60_000 }, async (t) => {
    const { row, broken, calls } = await brokenRun(t, wire, { how: "dropped", openMs: EARLY });
    assert.equal(calls(), 2, "the break was asked for again");
    assert.equal(row.state, "ended", JSON.stringify(row));
    assert.deepEqual(broken, []);
  });
}

/** One pi run on Messages whose model starts a subagent, the child's first answer breaking off `how` after `openMs`. */
async function subagentRun(t, { how, openMs }) {
  const { now, answer } = clocked();
  const asked = { child: 0, own: 0 };
  const tool = subagentTool({ granted: [], sessionNames: () => [], tier: () => ({ why: "none here" }) });
  const fetch = async (_url, init = {}) => {
    const child = JSON.stringify(JSON.parse(String(init.body)).system ?? "").includes("You are a subagent.");
    const count = ++asked[child ? "child" : "own"];
    if (child) return count === 1 ? answer(MESSAGES.cut(), { how, openMs }) : answer(MESSAGES.whole());
    return answer(count === 1 ? MESSAGES.whole([{ type: "tool_use", id: "toolu_1", name: "subagent", input: { prompt: "Say hi" } }]) : MESSAGES.whole());
  };
  const result = await capRun(t, {
    specOf: () => (_claim, run) => ({
      adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: MODEL, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => KEY }, fetch, price: () => 0, tools: [tool], now }),
      session: { key: "root", label: "root", system: ["Answer."], tools: hostTools({}), context: "fresh" },
      input: "Delegate it.",
      hooks: quiet,
      gate: () => "allow",
    }),
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    ms: 30_000,
  });
  return { ...result, asked, entries: JSON.stringify(await rootEntries(result.store)) };
}

for (const how of ["dropped", "closed"]) {
  test(`a subagent's answer ${how} at 9:31 is asked once: its call fails in the words and its agent goes on`, { timeout: 60_000 }, async (t) => {
    const { row, asked, entries } = await subagentRun(t, { how, openMs: LATE });
    assert.deepEqual(asked, { child: 1, own: 2 });
    assert.equal(row.state, "ended", JSON.stringify(row));
    assert.match(entries, /subagent: it stopped before it answered: /);
    assert.ok(entries.includes(WORDS), entries.slice(-2_000));
  });
}

test("a subagent's answer dropped at 9:29 is asked again, as it always has been", { timeout: 60_000 }, async (t) => {
  const { row, asked } = await subagentRun(t, { how: "dropped", openMs: EARLY });
  assert.deepEqual(asked, { child: 2, own: 2 });
  assert.equal(row.state, "ended", JSON.stringify(row));
});

test("a person's stop past 9.5 minutes ends the run stopped, as a stop does, and is never read as a broken answer", { timeout: 60_000 }, async (t) => {
  let ahead = 0;
  let calls = 0;
  const broken = [];
  let streaming;
  const begun = new Promise((resolve) => (streaming = resolve));
  const fetch = async (_url, init = {}) => {
    calls++;
    return new Response(new ReadableStream({
      start(controller) {
        for (const frame of MESSAGES.cut()) controller.enqueue(new TextEncoder().encode(frame));
        init.signal?.addEventListener("abort", () => controller.error(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
        streaming();
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const { row, store } = await capRun(t, {
    specOf: () => (_claim, run) => ({
      adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: MODEL, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => KEY }, fetch, price: () => 0, now: () => Date.now() + ahead, answerBroken: (said) => broken.push(said) }),
      session: { key: "root", label: "root", system: ["Answer."], tools: [], context: "fresh" },
      input: "Take your time.",
      hooks: quiet,
      gate: () => "allow",
    }),
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    during: async (server) => {
      await begun;
      await sleep(100);
      ahead = LATE;
      await sendCommand(server, "run-1", { kind: "stop", body: {} });
    },
  });
  assert.equal(row.state, "stopped", JSON.stringify(row));
  assert.equal(calls, 1);
  assert.deepEqual(broken, []);
  assert.ok(!JSON.stringify(await rootEntries(store)).includes("broke off"));
});
