// A conversation whose request for a summary the model refuses for its length, on the pinned Codex and OpenCode: made in a
// session with a large window, then opened at 128,000 tokens. The programs are real, behind the headless session's own
// proxy; the provider is a scripted fetch that refuses what is over its limit. No credentials, no network.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { codexAdapter, verifyCodexBinary } from "@parcha/agentrun-harness-codex";
import { SUMMARY_SHORTENED, SUMMARY_TOO_LONG } from "@parcha/agentrun-kernel/host";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { findCodex } from "../../run-adapters-codex/dist/binary.js";
import { findOpenCode } from "../dist/harness-opencode/binary.js";
import { openCodeAdapter } from "../dist/harness-opencode/index.js";
import { verifyOpenCodeBinary } from "../dist/harness-opencode/verify.js";

const ROOT = mkdtempSync(join(tmpdir(), "agentrun-summary-too-long-"));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const WINDOW = 128_000;
const FILE = "word ".repeat(32_000);
/** Long enough to lie across the place where a text of a call is cut, wherever its program begins it. */
const SECRET = `sk-${"a-secret-the-model-wrote-".repeat(12)}`;
const PROGRAMS = [
  { name: "codex", adapter: codexAdapter, tool: "write", binary: verifyCodexBinary(findCodex()), required: process.env.AGENTRUN_CODEX_REQUIRE_BINARY, isSummary: (body) => /CONTEXT CHECKPOINT COMPACTION/.test(JSON.stringify(body.input.at(-1))) },
  { name: "opencode", adapter: openCodeAdapter, tool: "hands_write", binary: verifyOpenCodeBinary(findOpenCode()), required: process.env.AGENTRUN_OPENCODE_REQUIRE_BINARY, isSummary: (body) => !body.tools?.length },
];

const stream = (events) => new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
const created = (id) => ({ type: "response.created", response: { id, status: "in_progress", output: [] } });
/** How a provider refuses a request for its length: at once, in its own words alone, and inside a stream begun with a 200. */
const ERROR = { message: "Your input exceeds the context window of this model. Please adjust your input and try again.", type: "invalid_request_error", param: "input", code: "context_length_exceeded" };
const REFUSALS = {
  code: () => Response.json({ error: ERROR }, { status: 400 }),
  words: () => Response.json({ error: { message: "prompt is too long: 140000 tokens > 128000 maximum", type: "invalid_request_error" } }, { status: 400 }),
  stream: (id) => stream([created(id), { type: "response.failed", response: { id, status: "failed", output: [], error: { code: ERROR.code, message: ERROR.message } } }]),
};

/** A long conversation, opened again at WINDOW: `send` a message there, and what the provider and the host saw since.
 *  `answer(request)`: the provider's answer in place of the usual one. `calls`: how many, with `text` in each. */
async function conversation(t, program, { refusal = "code", answer = () => undefined, before = async () => {}, after: booked = async () => {}, calls = 4, text = FILE, most = WINDOW, redact } = {}) {
  const dir = mkdtempSync(join(ROOT, `${program.name}-`));
  const requests = [], events = [], order = [];
  let made = false, step = 0, n = 0;
  const fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const id = `r${++n}`;
    const whole = JSON.stringify([body.instructions, body.tools, body.input]);
    const tokens = Math.ceil(whole.length / 4);
    const request = { n: requests.length + 1, summary: program.isSummary(body), whole, tokens, body };
    const refused = made && tokens > most;
    if (made) {
      requests.push(request);
      order.push(`${request.summary ? "summary" : "turn"} ${request.n}`);
      const given = await answer(request, id);
      if (given) return given;
    }
    if (refused) return REFUSALS[refusal](id);
    const call = !made && step < calls;
    const said = call ? undefined : request.summary ? "THE-SUMMARY" : made ? "ANSWERED." : "Made.";
    const item = call
      ? { type: "function_call", id: `f_${id}`, call_id: `c_${id}`, name: program.tool, arguments: JSON.stringify({ file: ++step, text: `STEP-${step} ${text}` }), status: "completed" }
      : { type: "message", role: "assistant", id: `m_${id}`, status: "completed", content: [{ type: "output_text", text: said, annotations: [] }] };
    return stream([
      created(id),
      { type: "response.output_item.added", output_index: 0, item: call ? { ...item, arguments: "" } : { ...item, content: [] } },
      ...(call ? [] : [{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: said }]),
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id, status: "completed", usage: { input_tokens: tokens, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: tokens + 10 } } },
    ]);
  };
  const adapter = program.adapter({ model: "gpt-5.5", provider: { origin: "https://provider.invalid", credential: () => "provider-secret" }, price: (_model, usage) => ((usage.input ?? 0) * 5 + (usage.output ?? 0) * 30) / 1e6, sessionsDir: join(dir, "sessions"), fetch, ...(redact ? { redact } : {}) });
  const tools = [{ name: "write", description: "Write a file.", inputSchema: { type: "object", properties: { file: { type: "number" }, text: { type: "string" } } }, replay: "never", call: async () => ({ text: "ok" }) }];
  const store = memorySessionStore();
  const cwd = mkdtempSync(join(dir, "work-"));
  const bills = [];
  let held = 0;
  const models = {
    beforeRequest: async (asked) => {
      if (!made) return;
      await before(asked, held + 1);
      order.push(`hold ${++held}`);
      return held;
    },
    afterRequest: async (usage, ticket) => {
      if (!made) return;
      await booked(usage, ticket);
      bills.push(usage.usd);
      order.push(`booked ${ticket}`);
    },
  };
  const open = async (contextWindow) => adapter.open({ key: "s1", label: "root", system: ["HOST RULES"], tools, context: "fresh", contextWindow }, { writer: await store.open("s1"), signal: new AbortController().signal, models, cwd, onEvent: (event) => events.push(event), gate: async () => "allow" });
  const first = await open(1_000_000);
  await first.send("FIRST-TASK write the files.");
  assert.equal((await first.turnEnd()).status, "completed");
  await first.close();
  made = true;
  events.length = 0;
  const session = await open(WINDOW);
  t.after(() => session.close());
  const send = async (message) => {
    await session.send(message);
    return session.turnEnd();
  };
  return { session, send, requests, bills, order, summaries: () => requests.filter((one) => one.summary), notices: () => events.filter((event) => event.type === "notice").map((event) => event.text) };
}
/** Every hold is closed before the next is made. */
const oneAtATime = (order) => {
  const marks = order.filter((one) => /^(hold|booked)/.test(one));
  assert.deepEqual(marks, Array.from({ length: marks.length / 2 }, (_, i) => [`hold ${i + 1}`, `booked ${i + 1}`]).flat());
};

for (const program of PROGRAMS) {
  const problem = program.binary instanceof Error ? program.binary.message : undefined;
  const options = { skip: problem && program.required !== "1" ? problem : false, timeout: 60_000 };
  describe(program.name, { concurrency: 3 }, () => {
    for (const refusal of Object.keys(REFUSALS)) test(`refused by ${refusal}: the summary is asked for once more, shortened, and the conversation goes on`, options, async (t) => {
      // A slow booking of the refused request: the next is not held before it.
      const run = await conversation(t, program, { refusal, after: async (_usage, ticket) => { if (ticket === 1) await new Promise((resolve) => setTimeout(resolve, 400)); } });
      assert.equal((await run.send("And now?")).status, "completed");
      assert.equal((await run.send("And again?")).status, "completed");
      assert.deepEqual(run.requests.map((one) => (one.summary ? "S" : "T")).join(""), "SSTT");
      const [refused, second, turn] = run.requests;
      assert.ok(refused.tokens > WINDOW && second.tokens < WINDOW, `${refused.tokens} then ${second.tokens}`);
      assert.doesNotMatch(refused.whole, /characters left out/);
      assert.match(second.whole, /\[\.\.\. [\d,]+ characters left out \.\.\.\]/);
      assert.match(second.whole, /FIRST-TASK write the files\./);
      assert.match(turn.whole, /THE-SUMMARY/);
      assert.match(turn.whole, /And now\?/);
      oneAtATime(run.order);
      assert.equal(run.bills[0], 0, "a refused request costs nothing");
      assert.ok(run.bills.slice(1).every((usd) => usd > 0));
      assert.deepEqual(run.notices(), [SUMMARY_SHORTENED]);
    });

    test("refused both times: two requests, and the turn ends in plain words", options, async (t) => {
      const run = await conversation(t, program, { most: 1_000 });
      const end = await run.send("And now?");
      assert.equal(end.status, "failed");
      assert.ok(end.error.includes(SUMMARY_TOO_LONG), end.error);
      assert.equal(run.requests.length, 2);
      assert.deepEqual(run.bills, [0, 0]);
      assert.deepEqual(run.notices(), []);
      oneAtATime(run.order);
    });

    test("a busy provider in between is asked again as ever, and the second request stays the second", options, async (t) => {
      let busy = 0;
      const run = await conversation(t, program, { answer: ({ summary, tokens }) => (summary && tokens <= WINDOW && busy++ === 0 ? Response.json({ error: { message: "The server is overloaded.", type: "server_error", code: "server_is_overloaded" } }, { status: 503 }) : undefined) });
      assert.equal((await run.send("And now?")).status, "completed");
      assert.equal(run.summaries().filter((one) => one.tokens > WINDOW).length, 1, "sent whole once");
      assert.equal(run.summaries().length, 3);
      oneAtATime(run.order);
    });

    test("stopped after the refusal: no second request", options, async (t) => {
      let stopped;
      const run = await conversation(t, program, { after: async (_usage, ticket) => {
        if (ticket !== 1) return;
        stopped = run.session.interrupt();
        await new Promise((resolve) => setTimeout(resolve, 300));
      } });
      await run.session.send("And now?");
      const end = await run.session.turnEnd();
      await stopped;
      assert.equal(end.status, "interrupted");
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(run.requests.length, 1);
      assert.deepEqual(run.bills, [0]);
      oneAtATime(run.order);
    });

    test("no room under the cap for the second: it is not sent; with room the conversation goes on", options, async (t) => {
      let full = true;
      const run = await conversation(t, program, { before: async (_asked, next) => { if (full && next > 1) throw new Error("over what is left"); } });
      assert.equal((await run.send("And now?")).status, "failed");
      assert.equal(run.requests.length, 1);
      assert.deepEqual(run.bills, [0]);
      full = false;
      assert.equal((await run.send("And again?")).status, "completed");
      assert.match(run.requests.at(-1).whole, /And again\?/);
      assert.ok(run.summaries().length <= 3);
      oneAtATime(run.order);
    });

    test("a secret in a text that is shortened never goes out in halves", options, async (t) => {
      const run = await conversation(t, program, { calls: 32, text: `${"word ".repeat(160)}${SECRET}${"word ".repeat(4_000)}`, redact: (text) => text.replaceAll(SECRET, "[cut]") });
      assert.equal((await run.send("And now?")).status, "completed");
      const [refused, second] = run.summaries();
      assert.ok(refused.whole.includes(SECRET) && second.tokens < WINDOW);
      assert.match(second.whole, /characters left out/);
      assert.match(second.whole, /\[cut\]/);
      assert.doesNotMatch(second.whole.replaceAll(SECRET, ""), /the-model-wrote/);
    });
  });
}
