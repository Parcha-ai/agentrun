// A long pi conversation on an unlisted gateway model, summarised by pi itself: the summary is asked for with the room its
// text and reasoning need, is booked once at its own price, and stays under the run's spend cap. A shell command whose
// output is longer than a tool result keeps the end of it and names the file with the whole, through each way serve runs
// pi's shell. The provider is a scripted fetch that bills what it was sent. No credentials, no network.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { sessionSpendOf } from "@parcha/agentrun-kernel";
import { capRun, quiet, specCap } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, hostTools } from "./conformance-pi-adapter.mjs";
import { hostToolsOf } from "./host-tools-of.mjs";
import { until } from "./runner-support.mjs";

const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { PI_WIRES } = await import("../dist/runner/adapter-run-spec.js");
const { journalSessions } = await import("../dist/runner/sessions.js");
const { localWorkspace, shellEnv } = await import("../dist/workspace/index.js");
const { bashTool, piEnv } = await import("../dist/workspace/pi-env.js");
const { answerText, piExecutor } = await import("../dist/workspace/executors.js");
after(closeOpenSessions);

const MODEL = "unlisted-model";
/** USD per million tokens. */
const RATE = { input: 1, output: 10, cacheRead: 0.1, cacheWrite: 0 };
const priceOf = (_model, usage) => ((usage.input ?? 0) * RATE.input + (usage.output ?? 0) * RATE.output + (usage.cacheRead ?? 0) * RATE.cacheRead) / 1e6;
/** Text pi counts as `count` tokens (3.5 characters a token). */
const tokens = (count) => "word ".repeat(Math.round((count * 3.5) / 5));
const isSummary = (body) => JSON.stringify(body).includes("context summarization assistant");

/** A Responses answer of one output `item`; `cut`: stopped at the output limit it was asked for with. */
function answer(id, item, usage, cut) {
  const type = cut ? "response.incomplete" : "response.completed";
  const text = item.content?.[0].text;
  const events = [
    { type: "response.created", response: { id } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, ...(item.content ? { content: [] } : {}), ...(item.arguments ? { arguments: "" } : {}) } },
    ...(text ? [
      { type: "response.content_part.added", output_index: 0, content_index: 0, item_id: item.id, part: { type: "output_text", text: "", annotations: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: text },
    ] : []),
    { type: "response.output_item.done", output_index: 0, item },
    { type, response: { id, status: cut ? "incomplete" : "completed", ...(cut ? { incomplete_details: { reason: "max_output_tokens" } } : {}), usage, output: [item] } },
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A run of `calls` (one tool call an answer, then "all done") at high effort. `summaryTokens`: what a whole summary takes
 *  in output; one asked for with less is cut at what it was given. `summaryBeside`: the turn pi sends a summary beside, by
 *  its number: `tools` gets a wait that holds that turn's call until the summary is answered. Past it, the conversation
 *  comes so near the window that pi asks for a second summary while the first is on its way; `twoSummaries` makes sure of
 *  that, the first answered once the second is asked for. Returns the run, what each request was billed, and what the run
 *  booked. */
async function run(t, { input, tools, calls, summaryTokens = 200, summaryBeside, twoSummaries, capUsd, note }) {
  const bills = [];
  let made = 0;
  let turns = 0;
  let summariesAsked = 0;
  const fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const summary = isSummary(body);
    if (!summary) turns += 1;
    else if ((summariesAsked += 1) === 1 && twoSummaries) await until(() => summariesAsked > 1, "a second summary asked for beside the first", 30_000);
    const id = `r${bills.length + 1}`;
    const sent = Math.ceil(JSON.stringify([body.instructions, body.tools, body.input]).length / 3.5);
    const output = summary ? Math.min(summaryTokens, body.max_output_tokens) : 200;
    const cut = summary && output < summaryTokens;
    bills.push({ summary, asked: body.max_output_tokens, input: body.input, usd: priceOf(MODEL, { input: sent, output }) });
    const say = (text) => ({ type: "message", role: "assistant", id: `m_${id}`, status: "completed", content: [{ type: "output_text", text, annotations: [] }] });
    const call = summary ? undefined : calls[made];
    if (call) made += 1;
    const item = cut ? { type: "reasoning", id: `rs_${id}`, summary: [] }
      : summary ? say("THE-SUMMARY")
        : call ? { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name: call.name, arguments: JSON.stringify(call.args), status: "completed" }
          : say("all done");
    return answer(id, item, { input_tokens: sent, input_tokens_details: { cached_tokens: 0 }, output_tokens: output, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: sent + output }, cut);
  };
  const summarised = async () => {
    if (turns === summaryBeside) await until(() => bills.some((bill) => bill.summary), "the summary beside the turn to be answered", 30_000);
  };
  const route = await routeOf(undefined, { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL_GATEWAY_IDS: "bare", AGENT_MODEL: MODEL, AGENT_MODEL_PRICE: "1,10,0.1" }, "default", PI_WIRES);
  const ran = await capRun(t, {
    specOf: () => (_claim, held) => ({
      adapter: piAdapter({ redact: heldRedactor((text) => text), run: held, model: route.model, provider: route.provider, ...(route.like ? { like: route.like } : {}), price: priceOf, fetch }),
      session: { key: "root", label: "root", system: ["Answer."], tools: tools(summarised), context: "fresh", thinking: "high" },
      input,
      ...(note ? { computerReachNote: note } : {}),
      hooks: quiet,
      gate: () => "allow",
    }),
    ...(capUsd ? { cap: specCap(capUsd) } : {}),
    runCap: { capUsd: () => capUsd, modelOf: () => ({ id: MODEL, api: "openai-responses", price: RATE, outputCeiling: 32_000 }) },
    ms: 60_000,
  });
  const row = await ran.store.runs.get("run-1");
  const harness = await Harness.open(ran.store.journal({ runId: "run-1", runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
  const booked = [];
  try {
    const sessions = journalSessions(harness, ctx, ran.store);
    for (const key of await sessions.keys()) booked.push(...sessionSpendOf(await sessions.read(key)).figures.map((figure) => figure.usd));
  } finally {
    await harness.close(ctx);
  }
  return { row: ran.row, bills, booked, refused: ran.asked.map((ask) => ask.answer?.refuse).filter(Boolean) };
}
const sum = (figures) => figures.reduce((total, usd) => total + usd, 0);
const near = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);

/** Three pages of 20,000 tokens after a message of 60,000: past the point where pi summarises in a 128,000-token window,
 *  which the second turn's request is the first to pass (the third's under a cap this near, where the first page is not
 *  read). */
const LONG = {
  summaryBeside: 2,
  input: tokens(60_000),
  tools: (summarised) => hostTools({ read: { name: "read", replaySafe: true, run: async () => (await summarised(), tokens(20_000)) } }),
  calls: Array.from({ length: 3 }, () => ({ name: "read", args: {} })),
};

test("a conversation at high effort whose summary takes 20,000 output tokens is summarised in one request, booked once at its price, and goes on", { timeout: 90_000 }, async (t) => {
  const { row, bills, booked } = await run(t, { ...LONG, summaryTokens: 20_000 });
  const summaries = bills.filter((bill) => bill.summary);
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.equal(summaries.length, 1, `one summary: ${summaries.map((bill) => bill.asked)}`);
  assert.ok(summaries[0].asked >= 20_000, `asked for ${summaries[0].asked} output tokens`);
  assert.ok(JSON.stringify(bills.at(-1).input).includes("THE-SUMMARY"), "the next requests carry the summary");
  near(sum(booked), sum(bills.map((bill) => bill.usd)), "what the run booked");
  assert.equal(booked.filter((usd) => Math.abs(usd - summaries[0].usd) < 1e-9).length, 1, "the summary is booked once");
});

test("a summary still on its way when the conversation comes near its window: pi asks for a second, and each is booked once at its own price", { timeout: 90_000 }, async (t) => {
  const { row, bills, booked } = await run(t, { ...LONG, summaryBeside: undefined, twoSummaries: true });
  const summaries = bills.filter((bill) => bill.summary);
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.equal(summaries.length, 2);
  assert.equal(booked.length, bills.length, "each request is booked once");
  for (const { usd } of summaries) assert.equal(booked.filter((one) => Math.abs(one - usd) < 1e-9).length, 1, `the summary of ${usd} is booked once`);
  near(sum(booked), sum(bills.map((bill) => bill.usd)), "what the run booked");
});

for (const capUsd of [0.45, 0.5]) {
  test(`with too little of a $${capUsd} cap left for the whole summary, the run waits at its cap in the cap's words, and nothing passes the cap`, { timeout: 90_000 }, async (t) => {
    const { row, bills, booked, refused } = await run(t, { ...LONG, summaryBeside: 3, summaryTokens: 20_000, capUsd });
    assert.equal(row.state, "parked", JSON.stringify(row));
    assert.match(String(refused.at(-1)), /spend_cap_reached.*Raise the cap to at least \$\d/s);
    const summaries = bills.filter((bill) => bill.summary);
    assert.equal(summaries.length, 1);
    assert.ok(summaries[0].asked < 20_000, `the cap's own limit on its output: ${summaries[0].asked}`);
    near(sum(booked), sum(bills.map((bill) => bill.usd)), "what the run booked");
    assert.ok(sum(booked) <= capUsd, `$${sum(booked)} of $${capUsd}`);
  });
}

test("a server's note about the computer is in what the summary is made from, as every message before it, and is not said again after", { timeout: 90_000 }, async (t) => {
  const note = "AgentRun server note: this desktop is configured for no internet access.";
  const { row, bills } = await run(t, { ...LONG, note });
  assert.equal(row.state, "ended", JSON.stringify(row));
  const at = bills.findIndex((bill) => bill.summary);
  const said = bills.map((bill) => JSON.stringify(bill.input).split(note).length - 1);
  assert.ok(at > 0 && at < bills.length - 1, `a summary among the requests: ${at} of ${bills.length}`);
  assert.deepEqual(said.slice(0, at + 1), bills.slice(0, at + 1).map(() => 1), `once in each request up to the summary's own: ${said}`);
  assert.equal(said.at(-1), 0, `the summary stands for it from there on: ${said}`);
});

/** A shell on a folder of its own, as a run's work folder is mounted. */
function shell(t) {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-long-output-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "work");
  mkdirSync(root);
  return { root, env: piEnv(localWorkspace(root), { cwd: "/workspace", env: shellEnv(), defaultTimeoutS: 120 }) };
}
const COMMAND = "seq 1 20000";
/** `text` is the end of the output and the name of a file, with no failure's words between; the file in `root` has the whole. */
function assertKept(text, root) {
  assert.match(text, /\n19999\n20000\s+Full output: \S+\.log\s*$/);
  assert.doesNotMatch(text, /^1\n2\n3$/m);
  const file = /\.agentrun\/output\/[0-9a-f]+\.log/.exec(text)?.[0];
  assert.ok(file, `names no file: ${text.slice(-300)}`);
  assert.equal(readFileSync(join(root, file), "utf8"), Array.from({ length: 20_000 }, (_, i) => `${i + 1}\n`).join(""));
}

test("a shell command's output too long for a tool result: the run gets its end and the file with the whole, books each request once, and goes on", { timeout: 90_000 }, async (t) => {
  const { root, env } = shell(t);
  const tools = hostToolsOf({ env: async () => env }, ["bash"], ctx, new Map(), [bashTool()]);
  const { row, bills, booked } = await run(t, { input: "Count.", tools: () => tools, calls: [{ name: "bash", args: { command: COMMAND } }] });
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.equal(bills.length, 2, "the call, then the answer");
  assertKept(bills[1].input.find((item) => item.type === "function_call_output").output, root);
  assert.equal(booked.length, 2);
  near(sum(booked), sum(bills.map((bill) => bill.usd)), "what the run booked");
});

test("the same output through a workspace's own shell executor is an answer, not a failure", { timeout: 30_000 }, async (t) => {
  const { root, env } = shell(t);
  const said = await piExecutor(bashTool(), env, ctx)({ command: COMMAND }, {});
  assert.notEqual(said.isError, true, said.error);
  assertKept(answerText(said), root);
});
