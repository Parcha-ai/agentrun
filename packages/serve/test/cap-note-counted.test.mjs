// What a run keeps back is counted from its records, whichever process reads them: a second runner that takes a capped run
// up goes on with its work, and that alone brings on no "finish now" note and refuses no tool call for the budget.
// Claude Code, Codex and pi themselves, over the real loop and store; the provider is a local stand-in that counts nothing
// ahead of time (as a gateway doesn't) and bills an earlier request's input as read from the cache. No network, no key.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { claudeAgentAdapter, verifyClaudeAgent } from "@parcha/agentrun-harness-claude";
import { codexAdapter, verifyCodexBinary } from "@parcha/agentrun-harness-codex";
import { findCodex } from "../../run-adapters-codex/dist/binary.js";
import { cap, quiet, rootEntries, sleep, specCap, STEADY } from "./adapter-pi-cap-support.mjs";
import { runsOfLoops } from "./runner-support.mjs";

const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");

const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === "1";
let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }
const skip = problem && !required ? problem : false;
const binary = verifyCodexBinary(findCodex());
const codexProblem = binary instanceof Error ? binary.message : undefined;
const codexSkip = codexProblem && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== "1" ? codexProblem : false;

const MESSAGES = { id: "claude-opus-5-6", api: "anthropic-messages", price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }, outputCeiling: 32_000 };
const RESPONSES = { id: "gpt-5.5", api: "openai-responses", price: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 }, outputCeiling: 32_000 };
/** Each agent with a cap its first request is no reason to say anything of: a Responses model's keeps back more to reason. */
const PROGRAMS = {
  "Claude Code": { model: MESSAGES, capUsd: 0.55, tool: "mcp__hands__bash", adapter: (own) => claudeAgentAdapter(own) },
  Codex: { model: RESPONSES, capUsd: 0.8, tool: "bash", adapter: (own) => codexAdapter(own) },
  Pi: { model: MESSAGES, capUsd: 0.55, tool: "bash", adapter: ({ provider, sessionsDir: _, ...own }, run) => piAdapter({ ...own, run, redact: run.redact, provider: { ...provider, api: MESSAGES.api } }) },
};
const priceOf = ({ price: rate }) => (_model, usage) => ((usage.input ?? 0) * rate.input + (usage.output ?? 0) * rate.output + (usage.cacheRead ?? 0) * rate.cacheRead + (usage.cacheWrite ?? 0) * rate.cacheWrite) / 1e6;
const STEPS = 6;
/** The size of each step's result: large ones first, so the conversation is long by the time a second runner takes it up. */
const SIZES = (n) => (n <= 3 ? 13_500 : 1_500);
const NOTE = /finish now with your answer/;
const doneIn = (text) => Array.from({ length: STEPS }, (_, i) => i + 1).filter((n) => text.includes(`STEP-${n}-IS-DONE`));
const streamOf = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
/** The provider's `n`th answer on each API: a call of `tool` with `command`, or `text`. */
const ANSWERS = {
  "anthropic-messages": (n, { tool, command, text, read, fresh, output }) => streamOf([
    { type: "message_start", message: { id: `msg_${n}`, type: "message", role: "assistant", model: MESSAGES.id, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, cache_read_input_tokens: read, cache_creation_input_tokens: fresh, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: command ? { type: "tool_use", id: `toolu_${n}`, name: tool, input: {} } : { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: command ? { type: "input_json_delta", partial_json: JSON.stringify({ command }) } : { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: command ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: output } },
    { type: "message_stop" },
  ]),
  "openai-responses": (n, { tool, command, text, read, fresh, output }) => {
    const response = { id: `resp_${n}`, object: "response", created_at: 1, model: RESPONSES.id };
    const item = command
      ? { type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: tool, arguments: JSON.stringify({ command }), status: "completed" }
      : { type: "message", id: `msg_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
    return streamOf([
      { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: command ? { ...item, arguments: "" } : { ...item, content: [] } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { ...response, status: "completed", output: [item], usage: { input_tokens: read + fresh, input_tokens_details: { cached_tokens: read }, output_tokens: output, output_tokens_details: { reasoning_tokens: 40 }, total_tokens: read + fresh + output } } },
    ]);
  },
};

/** A run of six steps, one command each, under `capUsd`. A second runner takes it up once, while step `lostAt`'s command is at work
 *  (`during` "command") or its request is at the model ("request"); undefined: never. The model does the next step not
 *  done yet, and answers at once when it is told to finish, as real models do. `resultBytes`, `output`: the size of a
 *  step's result, and the output tokens its answer is billed. `laterMs`: how much later the second runner's clock is.
 *  `cacheLost`: the provider reads nothing of the cache for the second runner's first request. `missesAt`: the request that finds nothing in the cache, and leaves itself there. `ignores`: the model goes on
 *  with its steps though told to finish. `dense`: the bytes a token takes, as the provider counts. */
async function sixSteps(t, program, { capUsd, capPricing, laterMs, cacheLost, missesAt, ignores, dense, lostAt, during, resultBytes = SIZES, output = () => 150 }) {
  const { model, tool, adapter: adapterOf } = PROGRAMS[program];
  const price = priceOf(model);
  const dir = mkdtempSync(join(tmpdir(), "agentrun-cap-counted-"));
  const seen = { asked: [], sent: 0, noted: 0, bounds: [], ran: [], bills: [], bodies: [] };
  let cached = 0;
  let reached;
  const atLoss = new Promise((resolve) => { reached = resolve; });
  let lost = false;
  let missed = false;
  const origin = createServer(async (req, res) => {
    let text = "";
    for await (const piece of req) text += piece;
    if (req.method !== "POST" || req.url.includes("count_tokens")) return void res.writeHead(404).end();
    const n = ++seen.sent;
    const body = JSON.parse(text);
    const words = JSON.stringify(body.messages ?? body.input);
    const done = doneIn(words);
    const next = done.length + 1;
    if (during === "request" && next === lostAt && !lost) return void reached();
    const told = NOTE.test(words);
    if (told) seen.noted += 1;
    // What the provider bills: its own count, a part of the bytes, what an earlier request had read from the cache.
    const whole = Math.ceil(Buffer.byteLength(text) / (dense ?? (model === MESSAGES ? 3.2 : 4.6)));
    const read = (lost && cacheLost && !missed) || n === missesAt ? 0 : Math.min(cached, whole);
    missed ||= lost;
    cached = whole;
    const billed = { read, fresh: whole - read, output: output(next) };
    seen.bodies.push({ body, billed: whole, claim: runners.length });
    seen.bills.push(price(model.id, model === MESSAGES ? { cacheRead: read, cacheWrite: billed.fresh, output: billed.output } : { cacheRead: read, input: billed.fresh, output: billed.output }));
    const does = told && !ignores ? { text: "STOPPED EARLY" } : next <= STEPS ? { command: `step ${next}` } : { text: "ALL SIX DONE" };
    res.writeHead(200, { "content-type": "text/event-stream" }).end(ANSWERS[model.api](n, { tool, ...does, ...billed }));
  });
  await new Promise((resolve) => origin.listen(0, "127.0.0.1", resolve));
  const clock = { skewMs: 0 };
  const now = () => Date.now() + clock.skewMs;
  const server = await openSqliteStore({ dataDir: dir, role: "server", now });
  const store = await openSqliteStore({ dataDir: dir, role: "runner", now });
  const runners = [];
  const sessions = [];
  const runs = runsOfLoops();
  /** Lets go each command held at its runner's loss. */
  const hung = [];
  t.after(async () => {
    for (const session of sessions) await session.close().catch(() => {});
    await Promise.all(runners.map((runner) => runner.close().catch(() => {})));
    // A killed runner's run ends once the command or request it waits on is gone.
    for (const letGo of hung) letGo();
    origin.closeAllConnections();
    origin.close();
    try {
      await runs.ended();
    } finally {
      await store.close().catch(() => {});
      await server.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
  await server.agents.create({ id: "agent-1", name: "Cap" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const bash = {
    name: "bash", description: "Run a command.", replay: "never",
    inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    call: async ({ command }) => {
      const n = Number(command.split(" ")[1]);
      if (during === "command" && n === lostAt && !lost) {
        reached();
        await new Promise((resolve) => hung.push(resolve));
      }
      seen.ran.push(n);
      return { text: `STEP-${n}-IS-DONE\n${`line of step ${n}: 0123456789 abcdef\n`.repeat(Math.ceil(resultBytes(n) / 35))}` };
    },
  };
  const run = () => {
    const claim = runners.length + 1;
    // Each runner has a folder of its own, as on two machines.
    const own = {
      model: model.id, price, provider: { origin: `http://127.0.0.1:${origin.address().port}`, credential: () => "provider-secret" }, sessionsDir: join(dir, `sessions-${claim}`),
      log: (message, fields) => { if (/input bound$/.test(message)) seen.bounds.push({ claim, ...fields }); },
    };
    const kept = (made) => ({ ...made, open: async (spec, io) => { const session = await made.open(spec, io); sessions.push(session); return session; } });
    const createLoop = createAdapterLoop((_claim, run) => ({
      adapter: kept(adapterOf(own, run)), input: "Do the six steps, one command each.", hooks: quiet, gate: () => "allow",
      session: { key: "root", label: "root", system: ["Work through the steps."], tools: [bash], context: "fresh", contextWindow: 200_000 },
      ...(capUsd === undefined ? {} : { cap: specCap(capUsd) }),
      runCap: { ...(capPricing ? { capPricing } : {}), capUsd: () => capUsd, modelOf: () => model, judged: (request, answer) => void seen.asked.push({ claim, request, answer }) },
    }));
    runners.push(startRunner({ store, createLoop: runs.of(createLoop), name: `runner-${claim}`, ...STEADY }));
  };
  run();
  const ends = Date.now() + (laterMs ?? 0) + 90_000;
  if (lostAt !== undefined) {
    await Promise.race([atLoss, sleep(60_000).then(() => assert.fail(`step ${lostAt} was never reached: ${JSON.stringify(seen.ran)}`))]);
    runners.at(-1).kill();
    lost = true;
    clock.skewMs += STEADY.leaseMs * 2;
    if (laterMs) {
      const wall = Date.now;
      Date.now = () => wall() + laterMs;
      t.after(() => { Date.now = wall; });
    }
    run();
  }
  let row;
  for (; ; await sleep(20)) {
    row = await server.runs.get("run-1");
    if (row.state !== "running" && row.state !== "queued" && row.runner === null) break;
    if (Date.now() > ends) break;
  }
  const entries = await rootEntries(store);
  const said = JSON.stringify(await rootEntries(store, undefined, "root"));
  return { ...seen, row, entries, told: entries.filter((e) => e.kind === "agentrun.cap_wrapup").map((e) => e.data), refused: entries.filter((e) => e.kind === "agentrun.cap_refused").map((e) => e.data), all: JSON.stringify(entries), said };
}

/** What a row's figures were, for whoever reads a red. */
function figures(t, got) {
  t.diagnostic(`${got.row.state}: ${got.row.summary}; ${got.sent} sent, steps run ${got.ran.join(" ")}, ${got.noted} told to finish, told ${JSON.stringify(got.told.map(({ leftUsd, capUsd }) => ({ leftUsd, capUsd })))}, ${got.refused.length} calls refused`);
  for (const { claim, request, answer } of got.asked) t.diagnostic(`runner ${claim}: bound ${request.inputTokensMax} (${request.inputTokensCached ?? 0} cached), least ${request.outputTokensLeast}, held $${answer?.holdUsd ?? "-"}${answer?.refuse ? ` refused ${JSON.stringify(answer.refuse).slice(0, 160)}` : ""}`);
  t.diagnostic(`billed ${got.bills.map((usd) => usd.toFixed(4)).join(" ")}; bounds ${got.bounds.map(({ claim, bound, by }) => `${claim}: ${bound} by ${by}`).join(", ")}`);
  const at = got.bodies.findIndex(({ claim }) => claim === 2);
  if (at > 0) t.diagnostic(`the second runner's first request, beside the last one billed before it: ${beside(got.bodies[at - 1], got.bodies[at])}`);
}
const talk = (body) => body.messages ?? body.input;
const bytes = (body) => Buffer.byteLength(JSON.stringify(body));
/** What of a later request differs from an earlier one, by name and place. */
function beside(before, after) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const names = [...new Set([...Object.keys(before.body), ...Object.keys(after.body)])].filter((name) => name !== "messages" && name !== "input" && !same(before.body[name], after.body[name]));
  const messages = talk(before.body).flatMap((message, i) => (same(message, talk(after.body)[i]) ? [] : [i]));
  return `${bytes(before.body)} then ${bytes(after.body)} bytes, billed ${before.billed} then ${after.billed}; other fields changed: ${names.join(", ") || "none"}; ${talk(before.body).length} then ${talk(after.body).length} messages, the earlier ones changed: ${messages.join(", ") || "none"}`;
}

/** The run did its whole task: every step, its own end, and nothing of a budget said to its model or its tools. */
function wholeTask(got) {
  assert.equal(got.noted, 0, "no request told the model to finish");
  assert.equal(got.refused.length, 0, "no tool call was refused for the budget");
  assert.deepEqual([...new Set(got.ran)].sort(), [1, 2, 3, 4, 5, 6], "every step was done");
  assert.equal(got.row.state, "ended", JSON.stringify(got.row));
}
/** The run stands at its cap for a raise and says so: it never ends as if its work were done, and nothing more is sent. */
function waitsAtItsCap(got) {
  assert.equal(got.row.state, "parked", JSON.stringify(got.row));
  assert.match(got.row.summary, /^Not sent: .*Raise the cap to at least \$[\d.]+ to continue\.$/);
  assert.equal(got.sent, 4, "the second runner sent nothing");
}
const rows = (title, options, check, programs = Object.keys(PROGRAMS)) => {
  for (const program of programs) test(`${program}: ${title}`, { skip: program === "Claude Code" ? skip : program === "Codex" ? codexSkip : false, timeout: 120_000 }, async (t) => {
    const got = await sixSteps(t, program, { capUsd: PROGRAMS[program].capUsd, ...options });
    figures(t, got);
    check(got, program);
  });
};
const GREW = (n) => (n === 3 ? 27_000 : SIZES(n));
/** Step 3's answer costs so much that another two like the last few would not fit, whoever counts the next request. */
const DEAR = (n) => (n === 3 ? 9_850 : 150);

// Each row mostly waits, so they run beside each other.
describe("the cap's note, counted from the run's records", { concurrency: 6 }, () => {
rows("a run far from its cap does all its steps, with no note and no call refused", {}, wholeTask);
rows("a run a second runner takes up while a command is at work does all its steps, with no note and no call refused", { lostAt: 4, during: "command" }, (got, program) => {
  wholeTask(got);
  if (program !== "Codex") return;
  // Codex sends its conversation on unchanged: the second runner's first request is held at the last answer the records say was billed.
  const { bound, by, billed } = got.bounds.find(({ claim }) => claim === 2);
  assert.equal(by, "recorded");
  assert.ok(bound >= billed, `held at ${bound}, billed ${billed}`);
});
rows("a run whose conversation grew a lot since its last answer does all its steps", { resultBytes: GREW }, wholeTask);
rows("a run a second runner takes up after its conversation grew a lot does all its steps", { resultBytes: GREW, lostAt: 4, during: "command" }, wholeTask);
rows("a run with no cap that a second runner takes up is told nothing of a budget", { capUsd: undefined, lostAt: 4, during: "command" }, wholeTask);
rows("a run really near its cap that a second runner takes up is told to finish, once, and does", { output: DEAR, lostAt: 3, during: "command" }, (got) => {
  assert.equal(got.noted, 1, "one request told the model to finish");
  assert.equal(got.row.state, "ended", JSON.stringify(got.row));
  assert.equal(got.told.length, 1, "and the run's record has it");
  assert.deepEqual(got.ran, [1, 2], "no step was begun after it");
});
rows("a run a second runner takes up with a request at the model, held at nearly all that was left, waits at its cap and says so", { lostAt: 4, during: "request" }, waitsAtItsCap);
// A known limit: how much of an answer was reasoning is in no record, so one long answer can stand for much of it.
rows("a run that gave one long answer before a second runner took it up may be told to finish, and says that it was", { output: (n) => (n === 2 ? 4_200 : 150), lostAt: 4, during: "command" }, (got) => {
  assert.equal(got.row.state, "ended", JSON.stringify(got.row));
  assert.equal(got.noted, 1, "one request told the model to finish");
  assert.equal(got.told.length, 1, "and the run's record has it");
}, ["Codex"]);
});

// One large result since the last answer: the bound counts each of its bytes as a token, the bill about one in three.
const LARGE = (n) => (n === 4 ? 400_000 : n < 4 ? 30_000 : 1_500);
const last = (got) => got.asked.at(-1);
const spent = (got) => got.bills.reduce((sum, usd) => sum + usd, 0);
rows("a run far from its cap goes on after one large result", { capUsd: 1.2, capPricing: "expected", resultBytes: LARGE }, wholeTask, ["Pi", "Claude Code"]);
rows("a run whose large result leaves room for its next request alone is told to finish, and has its last words", { capUsd: 0.83, capPricing: "expected", resultBytes: LARGE }, (got) => {
  assert.equal(got.row.state, "ended", JSON.stringify(got.row));
  assert.equal(got.noted, 1, "one request told the model to finish");
  assert.ok(last(got).answer.holdUsd > 0, "and it was sent");
  assert.ok(spent(got) <= 0.83, "within the cap");
}, ["Pi"]);
// Text with fewer than two bytes a token bills more than it counts at here: its hold, at every byte, still bounds it.
const DENSE = { capPricing: "expected", resultBytes: (n) => (n === 4 ? 400_000 : 1_500), dense: 1.3 };
rows("a run whose large result has more tokens than half its bytes stays within its cap", { ...DENSE, capUsd: 0.75 }, (got) => {
  assert.equal(got.row.state, "ended", JSON.stringify(got.row));
  assert.ok(spent(got) <= 0.75, "within the cap");
}, ["Pi"]);
rows("a run with no room for such a result at every byte waits at its cap and says so", { ...DENSE, capUsd: 0.62 }, (got) => {
  assert.equal(got.row.state, "parked", JSON.stringify(got.row));
  assert.match(got.row.summary, /^Not sent: .*Raise the cap to at least \$[\d.]+ to continue\.$/);
  assert.equal(got.sent, 4, "the request it had no room for was not sent");
}, ["Pi"]);

// A run whose cap counts what its provider reads from the cache (`capPricing` "expected"), with less left than twice its
// conversation costs uncached: whether the second runner's first request counts as cached decides what it is told.
const LONG = (n) => (n <= 5 ? 30_000 : 1_500);
const TIGHT = { capUsd: 0.66, capPricing: "expected", resultBytes: LONG };
const second = (got) => got.asked.find(({ claim }) => claim === 2);
rows("a run a second runner takes up with its conversation still cached does all its steps, its first request held as if nothing were cached", { ...TIGHT, lostAt: 6, during: "command" }, (got, program) => {
  wholeTask(got);
  const { request, answer } = second(got);
  assert.equal(request.inputTokensCached, undefined, "its admission is told of no cache");
  assert.ok(answer.holdUsd >= (request.inputTokensMax * 5 + 1_024 * PROGRAMS[program].model.price.output) / 1e6, `held at $${answer.holdUsd}`);
});
// Its conversation is still short: a longer one, held as if nothing were cached, has no room for the request that would tell it.
rows("a run near its cap that a second runner takes up is told to finish in the message that tells of the interruption, and has its last words", { capPricing: "expected", output: DEAR, lostAt: 3, during: "command" }, (got) => {
  assert.equal(got.row.state, "ended", JSON.stringify(got.row));
  assert.equal(got.noted, 1, "one request told the model to finish");
  const { body } = got.bodies.find(({ claim }) => claim === 2);
  const lastSent = JSON.stringify(body.messages.findLast(({ role }) => role === "user"));
  assert.match(lastSent, /\[Recovery\]/);
  assert.match(lastSent, NOTE);
  assert.equal(got.told.length, 1, "and the run's record has it");
  assert.deepEqual(got.ran, [1, 2], "no step was begun after it");
  assert.ok(got.said.includes("STOPPED EARLY"), "its last words are kept");
  assert.ok(got.bills.reduce((sum, usd) => sum + usd, 0) <= PROGRAMS["Claude Code"].capUsd, "within the cap");
}, ["Claude Code"]);
// A Responses answer reports no write: what its request left in the cache is its whole input, though it read none itself.
rows("a run a second runner takes up right after a request that missed the cache does all its steps", { ...TIGHT, capUsd: 0.8, lostAt: 6, during: "command", missesAt: 6 }, wholeTask, ["Codex"]);
rows("a run far from its cap that a second runner takes up is held at its first request's whole price uncached", { ...TIGHT, capUsd: 3, lostAt: 6, during: "command" }, (got, program) => {
  wholeTask(got);
  const { request, answer } = second(got);
  const { input, cacheWrite, output } = PROGRAMS[program].model.price;
  assert.ok(Math.abs(answer.holdUsd - (request.inputTokensMax * Math.max(input, cacheWrite) + 32_000 * output) / 1e6) < 1e-9, `held at $${answer.holdUsd}, its bound ${request.inputTokensMax}`);
}, ["Codex"]);
rows("a run a second runner takes up whose cache the provider lost after all is told to finish by its next request, never past its cap", { ...TIGHT, output: () => 400, lostAt: 6, during: "command", cacheLost: true }, (got) => {
  assert.equal(got.row.state, "ended", JSON.stringify(got.row));
  assert.equal(got.noted, 1, "one request told the model to finish");
  assert.ok(got.asked.filter(({ claim }) => claim === 2).length === 2, "the second runner's second request, which had its last words");
  assert.ok(got.bills.reduce((sum, usd) => sum + usd, 0) <= TIGHT.capUsd, "never past the cap");
}, ["Codex"]);
rows("a run told to finish before a second runner takes it up is not told again", { ...TIGHT, capUsd: 0.72, resultBytes: (n) => (n <= 4 ? 45_000 : 1_500), ignores: true, lostAt: 5, during: "command" }, (got) => {
  assert.equal(got.told.length, 1, "told once, on the first runner");
  assert.equal(got.noted, 1);
}, ["Codex"]);
rows("a run a second runner takes up with no room for its first request uncached waits at its cap and says so, though its cache is warm", { ...TIGHT, capUsd: 0.72, resultBytes: (n) => (n <= 5 ? 35_000 : 1_500), output: (n) => (n === 6 ? 2_200 : 150), lostAt: 6, during: "command" }, (got) => {
  assert.equal(got.row.state, "parked", JSON.stringify(got.row));
  assert.match(got.row.summary, /^Not sent: .*Raise the cap to at least \$[\d.]+ to continue\.$/);
  assert.equal(got.sent, 6, "the second runner sent nothing");
}, ["Codex"]);
// Its clock is the whole process's, so nothing runs beside it.
rows("a run a second runner takes up once that cache has gone cold is told to finish, once", { ...TIGHT, lostAt: 6, during: "command", laterMs: 5 * 60_000 }, (got) => {
  assert.equal(got.noted, 1, "one request told the model to finish");
  assert.equal(got.row.state, "ended", JSON.stringify(got.row));
});
