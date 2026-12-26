// A model that keeps sending a tool call broken off before its arguments end, on each pinned agent itself (Codex, Claude
// Code, OpenCode, and pi on both its wires) and the run's own records: none of the calls runs, the fifth is the last one
// sent and booked, and the run a person reads ends in our words. What only looks like it (a call that runs and fails, ten in a row) goes
// on. The provider is scripted: no network, no key. Without a pinned binary its rows skip; CI has them all.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { claudeAgentAdapter } from "@parcha/agentrun-harness-claude";
import { codexAdapter } from "@parcha/agentrun-harness-codex";
import { sessionSpendOf } from "@parcha/agentrun-kernel";
import { BROKEN_CALLS } from "@parcha/agentrun-kernel/host";
import { capRun, quiet, sleep } from "./adapter-pi-cap-support.mjs";
import { hostTools } from "./conformance-pi-adapter.mjs";

const { sendCommand } = await import("../dist/runner/commands.js");
const { journalSessions } = await import("../dist/runner/sessions.js");
const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { subagentTool } = await import("../dist/runner/subagent.js");
const { openCodeAdapter } = await import("../dist/harness-opencode/index.js");
const { brokenRow, UNRUN_CALLS } = await import("../dist/harness-opencode/host/policy.js");
const { findOpenCode } = await import("../dist/harness-opencode/binary.js");
const { verifyOpenCodeBinary } = await import("../dist/harness-opencode/verify.js");
const { runViewOverStore } = await import("../dist/store-view.js");
const noOpenCode = verifyOpenCodeBinary(findOpenCode());
const skipOpenCode = noOpenCode instanceof Error && process.env.AGENTRUN_OPENCODE_REQUIRE_BINARY !== "1" ? noOpenCode.message : false;

const MESSAGES = { id: "claude-opus-5-6", api: "anthropic-messages", price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }, outputCeiling: 32_000 };
const RESPONSES = { id: "gpt-5.5", api: "openai-responses", price: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 }, outputCeiling: 32_000 };
const PROGRAMS = { codex: RESPONSES, claude: MESSAGES, opencode: RESPONSES, "pi on Messages": MESSAGES, "pi on Responses": RESPONSES };
const TOOL = { codex: "bash", claude: "mcp__hands__bash", opencode: "hands_bash", "pi on Messages": "bash", "pi on Responses": "bash" };
const CUT = '{"command":"echo a; echo b';
const WHOLE = '{"command":"echo a"}';
const streamOf = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

/** The provider's `n`th answer: `words`, then one call with `args` (its id by `id`, else its own), or words alone. */
function messagesAnswer(n, name, { words, args, id = n }) {
  const blocks = [...(words ? [[{ type: "text", text: "" }, { type: "text_delta", text: words }]] : []), ...(args === undefined ? [] : [[{ type: "tool_use", id: `toolu_${id}`, name, input: {} }, { type: "input_json_delta", partial_json: args }]])];
  return streamOf([
    { type: "message_start", message: { id: `msg_${n}`, type: "message", role: "assistant", model: MESSAGES.id, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } },
    ...blocks.flatMap(([content_block, delta], index) => [{ type: "content_block_start", index, content_block }, { type: "content_block_delta", index, delta }, { type: "content_block_stop", index }]),
    { type: "message_delta", delta: { stop_reason: args === undefined ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 10 } }, { type: "message_stop" },
  ]);
}
function responsesAnswer(n, name, { words, args, id = n }) {
  const response = { id: `resp_${n}`, object: "response", created_at: 1, model: RESPONSES.id };
  const items = [
    ...(words ? [{ type: "message", id: `msg_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: words, annotations: [] }] }] : []),
    ...(args === undefined ? [] : [{ type: "function_call", id: `fc_${n}`, call_id: `call_${id}`, name, arguments: args, status: "completed" }]),
  ];
  return streamOf([
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    ...items.flatMap((item, output_index) => item.type === "message"
      ? [{ type: "response.output_item.added", output_index, item: { ...item, content: [] } }, { type: "response.content_part.added", item_id: item.id, output_index, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }, { type: "response.output_text.delta", item_id: item.id, output_index, content_index: 0, delta: words }, { type: "response.output_item.done", output_index, item }]
      : [{ type: "response.output_item.added", output_index, item: { ...item, arguments: "" } }, { type: "response.function_call_arguments.delta", item_id: item.id, output_index, delta: args }, { type: "response.output_item.done", output_index, item }]),
    { type: "response.completed", response: { ...response, status: "completed", output: items, usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } },
  ]);
}

/** One run of `program` whose provider answers `answerOf(n, body)` (a call of `tool`, else of bash): what was sent, what the records say, how it ended. */
async function runOf(t, program, answerOf, { bash = async () => "a", stopAt } = {}) {
  const model = PROGRAMS[program];
  const dir = mkdtempSync(join(tmpdir(), "agentrun-broken-calls-"));
  let sent = 0;
  let ran = 0;
  let released = 0;
  let stopped = Infinity;
  const answer = async (body) => {
    if (stopAt) await sleep(300);
    const n = ++sent;
    const next = answerOf(n, body);
    return (model === MESSAGES ? messagesAnswer : responsesAnswer)(n, next.tool ?? TOOL[program], next);
  };
  const provider = { origin: "https://provider.invalid", credential: () => "provider-secret" };
  const own = { model: model.id, price: (_model, usage) => ((usage.input ?? 0) * model.price.input + (usage.output ?? 0) * model.price.output) / 1e6 };
  const fetch = async (_url, init) => new Response(await answer(String(init?.body)), { status: 200, headers: { "content-type": "text/event-stream" } });
  let adapterOf;
  if (program === "claude") {
    const origin = createServer(async (req, res) => {
      for await (const _ of req);
      if (req.method !== "POST" || req.url.includes("count_tokens")) return void res.writeHead(404).end();
      res.writeHead(200, { "content-type": "text/event-stream" }).end(await answer());
    });
    await new Promise((resolve) => origin.listen(0, "127.0.0.1", resolve));
    t.after(() => { origin.closeAllConnections(); origin.close(); });
    const adapter = claudeAgentAdapter({ ...own, provider: { ...provider, origin: `http://127.0.0.1:${origin.address().port}` }, sessionsDir: dir });
    adapterOf = () => adapter;
  } else if (program === "codex" || program === "opencode") {
    const adapter = (program === "codex" ? codexAdapter : openCodeAdapter)({ ...own, provider, sessionsDir: dir, fetch });
    adapterOf = () => adapter;
  } else adapterOf = (run) => piAdapter({ ...own, run, redact: run.redact, tools: [subagentTool({ granted: ["bash"], sessionNames: (name) => [name], tier: () => ({ why: "none here" }) })], provider: { ...provider, api: model.api }, fetch });
  const tools = hostTools({ bash: { name: "bash", replaySafe: false, run: async () => (ran++, bash()) } });
  const specOf = () => (_claim, run) => ({ adapter: adapterOf(run), session: { key: "root", label: "root", system: ["Answer briefly."], tools, context: "fresh", contextWindow: 200_000 }, input: "Start the server.", hooks: quiet, gate: () => "allow", release: async () => void released++ });
  const during = async (server) => {
    while (sent < stopAt) await sleep(5);
    await sendCommand(server, "run-1", { kind: "stop", body: {} });
    stopped = sent;
  };
  const run = await capRun(t, { specOf, runCap: { capUsd: () => undefined, modelOf: () => model }, ms: 60_000, ...(stopAt ? { during } : {}) });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const row = await run.store.runs.get("run-1");
  const journal = await Harness.open(run.store.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
  try {
    const sessions = journalSessions(journal, ctx, run.store);
    const spend = sessionSpendOf(await sessions.read((await sessions.keys())[0]));
    return { sent, ran, released, sentAfterStop: Math.max(0, sent - stopped), booked: spend.figures.length, open: spend.openHolds.size, state: run.row.state, summary: JSON.stringify((await runViewOverStore(run.store, "run-1", { origin: "", serverSecrets: () => [], sealKey: undefined })).view) };
  } finally {
    await journal.close(ctx);
  }
}

for (const program of Object.keys(PROGRAMS)) {
  const options = { timeout: 90_000, skip: program === "opencode" ? skipOpenCode : false };
  for (const [name, answerOf] of [
    ["inside a string", () => ({ args: CUT })],
    ["after the last quote, each beside a sentence", (n) => ({ words: `Try ${n}.`, args: `${CUT} ${n}"` })],
  ]) test(`${program}: calls broken off ${name}: five sent and booked, none run, the run ends in our words`, options, async (t) => {
    const got = await runOf(t, program, (n) => (n > 20 ? { words: "Gave up." } : answerOf(n)));
    assert.deepEqual({ ...got, summary: got.summary.includes(BROKEN_CALLS) }, { sent: 5, ran: 0, released: 1, sentAfterStop: 0, booked: 5, open: 0, state: "failed", summary: true }, got.summary.slice(0, 600));
  });
  test(`${program}: a whole call between starts the count again`, options, async (t) => {
    const got = await runOf(t, program, (n) => ({ args: n === 5 ? WHOLE : CUT }));
    assert.deepEqual([got.sent, got.ran, got.booked, got.state], [10, 1, 10, "failed"], got.summary.slice(0, 600));
  });
  test(`${program}: a stop in the middle holds`, options, async (t) => {
    const got = await runOf(t, program, () => ({ args: CUT }), { stopAt: 3 });
    // An answer under way as the stop is asked may be followed by one more request before the runner reads it.
    assert.ok(got.sent <= 5 && got.sentAfterStop <= 1, JSON.stringify([got.sent, got.sentAfterStop]));
    assert.deepEqual([got.ran, got.open, got.released], [0, 0, 1]);
    assert.ok(!got.summary.includes(BROKEN_CALLS), got.summary.slice(0, 600));
  });
  test(`${program}: a call that runs and fails, or has a wrong field, ten in a row, is never counted`, options, async (t) => {
    const fails = await runOf(t, program, (n) => (n > 10 ? { words: "Done." } : { args: WHOLE }), { bash: async () => { throw new Error("no"); } });
    assert.deepEqual([fails.sent, fails.ran], [11, 10], fails.summary.slice(0, 600));
    const wrong = await runOf(t, program, (n) => (n > 10 ? { words: "Done." } : { args: '{"wrong":"echo a"}' }));
    assert.equal(wrong.sent, 11, wrong.summary.slice(0, 600));
  });
}

test("opencode: a call of its own tool \"invalid\", five in a row: none run, the run ends and does not call them incomplete", { timeout: 90_000, skip: skipOpenCode }, async (t) => {
  const got = await runOf(t, "opencode", (n) => (n > 20 ? { words: "Gave up." } : { tool: "invalid", args: n % 2 ? "{}" : '{"tool":"hands_bash","error":"x"}' }));
  assert.deepEqual({ ...got, summary: got.summary.includes(UNRUN_CALLS) }, { sent: 5, ran: 0, released: 1, sentAfterStop: 0, booked: 5, open: 0, state: "failed", summary: true }, got.summary.slice(0, 600));
});

// What brokenRow reads: a pinned version that sends a call back in another form is seen here first.
test("opencode: the forms a call that did not run comes back in", { timeout: 90_000, skip: skipOpenCode }, async (t) => {
  let last;
  const calls = [{ args: CUT }, { args: '{"wrong":"echo a"}' }, { tool: "hands_nosuch", args: WHOLE }, { tool: "invalid", args: "{}" }];
  await runOf(t, "opencode", (n, body) => ((last = JSON.parse(body)), calls[n - 1] ?? { words: "Done." }));
  const back = last.input.filter((item) => item.type === "function_call").map((item) => [item.name, JSON.parse(item.arguments)]);
  const allowed = back[0][0] === "invalid"; // its tool `invalid`, allowed or denied
  assert.deepEqual(back.map(([name]) => name), [allowed ? "invalid" : "hands_bash", "hands_bash", allowed ? "invalid" : "hands_nosuch", "invalid"]);
  assert.deepEqual(back[1][1], { wrong: "echo a" });
  if (!allowed) return assert.deepEqual([back[0][1], back[2][1]], [{ value: CUT }, JSON.parse(WHOLE)]);
  assert.deepEqual([back[0][1].tool, back[2][1].tool], ["hands_bash", "hands_nosuch"]);
  assert.match(back[0][1].error, /^Invalid input for tool hands_bash: JSON parsing failed/);
});

// The forms OpenCode 1.19.5 sends such calls back in: under the tool's name, or, allowed its tool `invalid`, as a call of that.
test("opencode: both forms of a broken call count as one row, and a call that ran ends it", () => {
  const cutText = `JSON parsing failed: Text: ${CUT}.\nError message: JSON Parse error: Unterminated string`;
  const FORMS = {
    value: ["hands_bash", { value: CUT }], cut: ["invalid", { tool: "hands_bash", error: `Invalid input for tool hands_bash: ${cutText}` }],
    unknown: ["invalid", { tool: "hands_nosuch", error: "Model tried to call unavailable tool 'hands_nosuch'. Available tools: hands_bash, invalid." }],
    own: ["invalid", {}], ownCut: ["invalid", { tool: "invalid", error: `Invalid input for tool invalid: ${cutText}` }], ran: ["hands_bash", { command: "echo a" }], wrong: ["hands_bash", { wrong: "echo a" }], text: ["hands_bash", { value: "abc" }],
  };
  const bash = { type: "function", name: "hands_bash", parameters: { properties: { command: {} } } };
  const rowOf = (forms, more = [], tools = [bash, ...more]) => brokenRow({ tools, input: [{ role: "user", content: "go" }, ...forms.flatMap((form, i) => [{ type: "function_call", call_id: `c${i}`, name: FORMS[form][0], arguments: JSON.stringify(FORMS[form][1]) }, { type: "function_call_output", call_id: `c${i}`, output: "not run" }])] });
  assert.deepEqual(rowOf(["value", "cut", "value", "cut"]), { row: 4, cut: true });
  assert.deepEqual(rowOf(["cut", "unknown", "value"]), { row: 3, cut: false });
  for (const other of ["own", "ownCut"]) assert.deepEqual(rowOf([other, "cut"]), { row: 2, cut: false }, other);
  for (const whole of ["ran", "wrong", "text"]) assert.deepEqual(rowOf(["unknown", "cut", whole, "cut", "value"]), { row: 2, cut: true }, whole);
  // A tool that ran and is offered no more, by a server that dropped out or a summary's request: no good call turns broken.
  assert.equal(rowOf(["ran", "ran", "ran", "ran", "ran"], [], []).row, 0);
  assert.equal(rowOf(["own", "own"], [{ type: "function", name: "invalid" }]).row, 0, "a tool of that name the request offers");
});

// pi's own message alone says which call was broken, by an id the model chose: one it uses again makes no whole call broken.
for (const program of ["pi on Messages", "pi on Responses"]) {
  test(`${program}: ten whole calls and a broken one, all under one id: the run goes on`, { timeout: 90_000 }, async (t) => {
    const got = await runOf(t, program, (n) => (n > 12 ? { words: "Done." } : { args: n === 11 ? CUT : WHOLE, id: "same" }));
    assert.deepEqual([got.sent, got.ran, got.booked, got.open, got.state], [13, 11, 13, 0, "ended"], got.summary.slice(0, 600));
  });
  test(`${program}: broken calls all under one id: the fifth is the last`, { timeout: 90_000 }, async (t) => {
    const got = await runOf(t, program, (n) => (n > 20 ? { words: "Gave up." } : { args: CUT, id: "same" }));
    assert.deepEqual([got.sent, got.ran, got.booked, got.open, got.state, got.summary.includes(BROKEN_CALLS)], [5, 0, 5, 0, "failed", true], got.summary.slice(0, 600));
  });
  test(`${program}: a sub-agent's broken call under an id the main conversation uses for whole ones: nothing is refused`, { timeout: 90_000 }, async (t) => {
    const asked = { child: 0, main: 0 };
    const got = await runOf(t, program, (_n, body) => {
      if (body.includes("You are a subagent.")) return ++asked.child === 1 ? { args: CUT, id: "same" } : { words: "Child done." };
      const n = ++asked.main;
      return n === 1 ? { tool: "subagent", args: '{"prompt":"Work.","tools":["bash"]}' } : n < 10 ? { args: WHOLE, id: "same" } : { words: "Done." };
    });
    assert.deepEqual([asked, got.ran, got.open, got.state], [{ child: 2, main: 10 }, 8, 0, "ended"], got.summary.slice(0, 600));
  });
}
