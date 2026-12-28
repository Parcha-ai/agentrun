// Pi's compaction summary requests end with the summary-copy note explaining that `[... N more characters truncated]`
// shortens only the summary copy and the assistant read on past every such note. Normal requests before and after a
// summary do not carry it; a second summary carries it once; a second tier's summary carries it while an older tier
// model still falls back to the tier's current model; an existing Additional focus stays ahead of ours and Pi's input
// object is not mutated. Scripted provider, no credentials, no network.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { capRun, quiet } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, hostTools } from "./conformance-pi-adapter.mjs";
import { until } from "./runner-support.mjs";

const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { PI_WIRES } = await import("../dist/runner/adapter-run-spec.js");
const { tierProvider } = await import("../dist/port-models.js");
const { subagentTool } = await import("../dist/runner/subagent.js");
after(closeOpenSessions);

const MODEL = "unlisted-model";
const FAST_MODEL = "unlisted-fast-model";
const SUMMARY_COPY_NOTE =
  'Additional focus: Long tool results are shortened in this copy only, at each note "[... N more characters truncated]". The assistant read on past every such note. Record what it said about a result as it said it: the values it reported, and also where it said that a result was cut or incomplete. Never describe a result as truncated, or a value as unverified or not seen, because of such a note.';
const SUMMARY_COPY_PHRASE = "The assistant read on past every such note.";
const PI_TRUNCATION_NOTE = /\[\.\.\. \d+ more characters truncated\]/;

/** Text pi counts as `count` tokens (3.5 characters a token). */
const tokens = (count) => "word ".repeat(Math.round((count * 3.5) / 5));
const isSummary = (body) => JSON.stringify(body).includes("context summarization assistant");
const countOf = (text, needle) => text.split(needle).length - 1;

function userTextOf(body) {
  const input = Array.isArray(body.input) ? body.input : [];
  for (let i = input.length - 1; i >= 0; i -= 1) {
    const item = input[i];
    if (item?.role !== "user") continue;
    if (typeof item.content === "string") return item.content;
    if (Array.isArray(item.content)) {
      return item.content.filter((part) => typeof part?.text === "string").map((part) => part.text).join("\n");
    }
  }
  return "";
}

/** A Responses SSE answer with one output `item`. */
function answer(id, item, usage) {
  const text = item.content?.[0]?.text;
  const events = [
    { type: "response.created", response: { id } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, ...(item.content ? { content: [] } : {}), ...(item.arguments ? { arguments: "" } : {}) } },
    ...(text ? [
      { type: "response.content_part.added", output_index: 0, content_index: 0, item_id: item.id, part: { type: "output_text", text: "", annotations: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: text },
    ] : []),
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id, status: "completed", usage, output: [item] } },
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A scripted Responses fetch for one model, recording every request body and answering with `calls` then `doneText`. */
function scriptedFetch({ calls, doneText = "all done", summaryPrefix = "THE-SUMMARY", waitForSummaries = new Map() }) {
  const requests = [];
  let made = 0;
  let turns = 0;
  let summariesDone = 0;
  const fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const summary = isSummary(body);
    if (!summary) {
      turns += 1;
      const needed = waitForSummaries.get(turns);
      if (needed !== undefined) await until(() => summariesDone >= needed, `summary #${needed} before turn #${turns}`);
    }
    const id = `r${requests.length + 1}`;
    const sent = Math.ceil(JSON.stringify([body.instructions, body.tools, body.input]).length / 3.5);
    const output = 200;
    requests.push({ summary, model: body.model, body, text: userTextOf(body) });
    const say = (text) => ({ type: "message", role: "assistant", id: `m_${id}`, status: "completed", content: [{ type: "output_text", text, annotations: [] }] });
    const call = summary ? undefined : calls[made];
    if (call) made += 1;
    const item = summary
      ? say(`${summaryPrefix}-${(summariesDone += 1)}`)
      : call
        ? { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name: call.name, arguments: JSON.stringify(call.args), status: "completed" }
        : say(doneText);
    return answer(id, item, { input_tokens: sent, input_tokens_details: { cached_tokens: 0 }, output_tokens: output, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: sent + output });
  };
  return { fetch, requests };
}

async function routeFor(model) {
  return routeOf(undefined, { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL_GATEWAY_IDS: "bare", AGENT_MODEL: model, AGENT_MODEL_PRICE: "1,10,0.1" }, "default", PI_WIRES);
}

const RATE = { input: 1, output: 10, cacheRead: 0.1, cacheWrite: 0 };

async function runSession(t, { input, tools, calls, waitForSummaries, tiers, nativeTools }) {
  const main = scriptedFetch({ calls, waitForSummaries });
  const route = await routeFor(MODEL);
  let capturedModels;
  const ran = await capRun(t, {
    specOf: () => (_claim, held) => {
      const origSetModels = held.setModels.bind(held);
      held.setModels = (m) => {
        capturedModels = m;
        return origSetModels(m);
      };
      return {
        adapter: piAdapter({
          redact: heldRedactor((text) => text),
          run: held,
          model: route.model,
          provider: route.provider,
          ...(route.like ? { like: route.like } : {}),
          ...(nativeTools ? { tools: nativeTools } : {}),
          ...(tiers ? { tiers } : {}),
          price: () => 0,
          fetch: main.fetch,
        }),
        session: { key: "root", label: "root", system: ["Answer."], tools, context: "fresh" },
        input,
        hooks: quiet,
        gate: () => "allow",
      };
    },
    runCap: {
      capUsd: () => undefined,
      modelOf: (model) => ({ id: model ?? MODEL, api: "openai-responses", price: RATE, outputCeiling: 32_000 }),
    },
    ms: 60_000,
  });
  return { row: ran.row, requests: main.requests, models: capturedModels };
}

test("a session with a 10,000-character tool result that summarises: the summary request holds Pi's truncation note and ends with the summary-copy note once; requests before and after do not hold it", { timeout: 90_000 }, async (t) => {
  let reads = 0;
  const tools = hostTools({
    read: {
      name: "read",
      replaySafe: true,
      run: async () => {
        reads += 1;
        if (reads === 1) return "A".repeat(10_000);
        return reads <= 3 ? tokens(25_000) : "ok";
      },
    },
  });
  const { row, requests } = await runSession(t, {
    input: tokens(60_000),
    tools,
    calls: Array.from({ length: 4 }, () => ({ name: "read", args: {} })),
    waitForSummaries: new Map([[4, 1]]),
  });
  assert.equal(row.state, "ended", JSON.stringify(row));
  const summaryAt = requests.findIndex((req) => req.summary);
  assert.ok(summaryAt > 0, `expected a summary after at least one normal request, got ${requests.length} requests`);
  const summaries = requests.filter((req) => req.summary);
  assert.ok(summaries.length >= 1, `expected at least 1 summary, got ${summaries.length}`);

  // Row 5: Pi still writes the truncation note with its character count.
  assert.match(summaries[0].text, PI_TRUNCATION_NOTE, "summary request still holds Pi's truncation note");
  // Row 1: every summary request ends with the sentence, once.
  for (const [index, summary] of summaries.entries()) {
    assert.ok(summary.text.endsWith(SUMMARY_COPY_NOTE), `summary #${index + 1} ends with the summary-copy note`);
    assert.equal(countOf(summary.text, SUMMARY_COPY_NOTE), 1, `summary #${index + 1} holds the summary-copy note once`);
  }

  // Row 2: requests before and after the summary do not hold the sentence.
  const before = requests.slice(0, summaryAt);
  const afterSummary = requests.slice(summaryAt + 1).filter((req) => !req.summary);
  assert.ok(before.length >= 1, "at least one request before the summary");
  assert.ok(afterSummary.length >= 1, "at least one request after the summary");
  assert.ok(JSON.stringify(afterSummary.at(-1).body.input).includes("THE-SUMMARY-1"), "post-summary request carries the summary");
  for (const req of [...before, ...afterSummary]) {
    assert.equal(countOf(JSON.stringify(req.body), SUMMARY_COPY_PHRASE), 0, "non-summary request must not hold the summary-copy note");
  }
});

test("a second summary in the same session holds the summary-copy note once, not twice", { timeout: 90_000 }, async (t) => {
  const tools = hostTools({
    read: {
      name: "read",
      replaySafe: true,
      run: async () => tokens(25_000),
    },
  });
  const { row, requests } = await runSession(t, {
    input: tokens(60_000),
    tools,
    calls: Array.from({ length: 10 }, () => ({ name: "read", args: {} })),
    waitForSummaries: new Map([[4, 1], [10, 2]]),
  });
  assert.equal(row.state, "ended", JSON.stringify(row));
  const summaries = requests.filter((req) => req.summary);
  assert.ok(summaries.length >= 2, `expected at least 2 summaries, got ${summaries.length}`);
  for (const [index, summary] of summaries.entries()) {
    assert.ok(summary.text.endsWith(SUMMARY_COPY_NOTE), `summary #${index + 1} ends with the summary-copy note`);
    assert.equal(countOf(summary.text, SUMMARY_COPY_NOTE), 1, `summary #${index + 1} holds the summary-copy note once, not twice`);
  }
});

test("a session with a second tier: its summary holds the summary-copy note too, and a child on an older tier model still finds its model", { timeout: 90_000 }, async (t) => {
  const fastRoute = await routeFor(FAST_MODEL);
  const fast = scriptedFetch({
    calls: Array.from({ length: 4 }, () => ({ name: "read", args: {} })),
    doneText: "child done",
    summaryPrefix: "FAST-SUMMARY",
    waitForSummaries: new Map([[4, 1]]),
  });
  const fastTier = {
    provider: fastRoute.provider,
    model: fastRoute.model,
    ...(fastRoute.like ? { like: fastRoute.like } : {}),
    price: () => 0,
    fetch: fast.fetch,
  };
  let reads = 0;
  const tools = hostTools({
    read: {
      name: "read",
      replaySafe: true,
      run: async () => {
        reads += 1;
        if (reads === 1) return "B".repeat(10_000);
        return reads <= 3 ? tokens(25_000) : "ok";
      },
    },
  });
  const nativeTools = [
    subagentTool({
      granted: ["read"],
      sessionNames: (name) => [name],
      tier: (name) => (name === "fast" ? { ref: { provider: tierProvider("fast"), modelId: FAST_MODEL } } : { why: "none here" }),
    }),
  ];
  const { row, models } = await runSession(t, {
    input: "Delegate the long read to fast.",
    tools,
    nativeTools,
    tiers: new Map([["fast", fastTier]]),
    calls: [{ name: "subagent", args: { prompt: tokens(60_000), tools: ["read"], model: "fast" } }],
  });
  assert.equal(row.state, "ended", JSON.stringify(row));

  // Second tier's summaries have the note, once, and normal requests on the tier do not.
  const fastSummaries = fast.requests.filter((req) => req.summary);
  assert.ok(fastSummaries.length >= 1, `expected at least 1 summary on fast tier, got ${fastSummaries.length}`);
  assert.match(fastSummaries[0].text, PI_TRUNCATION_NOTE, "fast tier summary holds Pi's truncation note");
  for (const [index, summary] of fastSummaries.entries()) {
    assert.ok(summary.text.endsWith(SUMMARY_COPY_NOTE), `fast tier summary #${index + 1} ends with the summary-copy note`);
    assert.equal(countOf(summary.text, SUMMARY_COPY_NOTE), 1, `fast tier summary #${index + 1} holds the note once`);
  }
  for (const req of fast.requests.filter((r) => !r.summary)) {
    assert.equal(countOf(JSON.stringify(req.body), SUMMARY_COPY_PHRASE), 0, "fast tier non-summary request must not hold the note");
  }

  // A child on an older tier model still finds the tier's current model, never across providers.
  assert.ok(models, "sessionOn passed models to run.setModels");
  const fallback = models.getModel(tierProvider("fast"), "older-fast-model");
  assert.equal(fallback?.id, FAST_MODEL, "older tier model falls back to the tier's current model");
  assert.equal(models.getModel(tierProvider("fast"), FAST_MODEL)?.id, FAST_MODEL, "current tier model resolves directly");
  assert.equal(models.getModel("other-provider", "older-fast-model"), undefined, "never falls back across providers");
});

test("an existing Additional focus stays ahead of the summary-copy note, and the context object Pi handed in is not mutated", { timeout: 60_000 }, async (t) => {
  const { row, requests, models } = await runSession(t, {
    input: "hi",
    tools: hostTools({}),
    calls: [],
  });
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.ok(models, "sessionOn passed models to run.setModels");

  // Capture what models.completeSimple sends without hitting a closed proxy: use onPayload to inspect the built payload.
  const model = models.getModel("agentrun-session", MODEL);
  assert.ok(model, "session model is registered");
  const originalText = "<conversation>\n[User]: hi\n</conversation>\n\nSummarize.\n\nAdditional focus: Keep the file list.";
  const piContext = {
    messages: [
      { role: "system", content: "You are a context summarization assistant.", timestamp: 1 },
      { role: "user", content: [{ type: "text", text: originalText }], timestamp: 2 },
    ],
  };
  const before = structuredClone(piContext);
  let built;
  const stop = new Error("captured");
  await models.completeSimple(model, piContext, {
    onPayload(payload) {
      built = payload;
      throw stop;
    },
  }).catch(() => undefined);

  assert.deepEqual(piContext, before, "the context object Pi handed in is not mutated");
  assert.ok(built, "payload was built");
  const sentText = userTextOf(built);
  assert.equal(sentText, `${originalText}\n\n${SUMMARY_COPY_NOTE}`, "existing Additional focus stays and our note follows it");
});
