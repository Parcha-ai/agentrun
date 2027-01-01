// A capped run whose process is replaced in the middle of a turn. The new process's first request is bounded by the last
// recorded bill, so the run goes on to its end under its cap, never resting far below it on the request's bytes. The
// harness that takes a turn up adds its "[Recovery]" words to the end of the conversation, so that request is the recorded
// one and what came since, and the provider's cache still holds it. The real pinned CLIs
// behind the session's own proxy; each provider is a local fake that counts nothing (a gateway) and bills a quarter of a
// token per character. No network.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claudeAgentAdapter, verifyClaudeAgent } from "@parcha/agentrun-harness-claude";
import { codexAdapter, verifyCodexBinary } from "@parcha/agentrun-harness-codex";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { o200kTokens } from "../../run-adapters/dist/host/index.js";
import { findCodex } from "../../run-adapters-codex/dist/binary.js";
import { cap, quiet, sleep, STEADY } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions, hostTools } from "./conformance-pi-adapter.mjs";
import { runsOfLoops } from "./runner-support.mjs";

const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { servedTimelineRows } = await import("../dist/run-timeline-served.js");

const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === "1";
let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }
const skip = problem && !required ? problem : false;
const codex = verifyCodexBinary(findCodex());
const codexSkip = codex instanceof Error && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== "1" ? codex.message : false;

const OPUS = "claude-opus-5-6";
const RATE = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
const OPUS_CAP = Object.freeze({ id: OPUS, api: "anthropic-messages", price: RATE, outputCeiling: 2_048 });
const price = (_model, usage) => ((usage.input ?? 0) * RATE.input + (usage.output ?? 0) * RATE.output + (usage.cacheRead ?? 0) * RATE.cacheRead + (usage.cacheWrite ?? 0) * RATE.cacheWrite) / 1e6;
const FILE = "word ".repeat(8_000);

/** A model Codex's policy has no tokenizer for, so no local count bounds its requests below the record. */
const OTHER = "glm-5.4";
const OTHER_CAP = Object.freeze({ id: OTHER, api: "openai-responses", price: RATE, outputCeiling: 2_048 });
/** One it counts, whose answers each seal their reasoning. */
const COUNTED = "gpt-6-classic-test";

/** Codex on `model`, each answer of it beginning with `sealed(n)` where given. */
const codexOn = (model, sealed) => ({
  model: { ...OTHER_CAP, id: model },
  async provider(next, bill) {
    let n = 0;
    const fetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      const tool = await next(body.input.filter((item) => item.type === "function_call").length);
      const text = JSON.stringify([body.instructions, body.tools, body.input.filter((item) => item.type !== "reasoning")]);
      // A counted model is billed by its tokenizer, and each answer's reasoning at that answer's output.
      const tokens = sealed ? (await o200kTokens(text)) + 200 * body.input.filter((item) => item.type === "reasoning").length : undefined;
      const { whole, read } = bill(text, JSON.stringify(body.input.filter((item) => item.role === "developer")), undefined, tokens);
      const id = `r${++n}`;
      const item = tool ? { type: "function_call", id: `c_${id}`, call_id: `call_${id}`, name: "read", arguments: "{}" } : { type: "message", role: "assistant", id: `m_${id}`, content: [{ type: "output_text", text: "all read" }] };
      const usage = { input_tokens: whole, input_tokens_details: { cached_tokens: read }, output_tokens: 200, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: whole + 200 };
      const items = [...(sealed ? [sealed(n)] : []), item];
      const events = [{ type: "response.created", response: { id } }, ...items.map((item, output_index) => ({ type: "response.output_item.done", output_index, item })), { type: "response.completed", response: { id, usage } }];
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    return { close: async () => {}, adapter: (sessionsDir, log) => codexAdapter({ model, provider: { origin: "https://provider.invalid", credential: () => "provider-secret" }, sessionsDir, price, fetch, log }) };
  },
});

/** Each program: how its provider fake answers and bills, and its adapter. `next(reads)`: a tool call or the last words. */
const PROGRAMS = {
  claude: {
    model: OPUS_CAP,
    async provider(next, bill) {
      const fake = await fakeAnthropic({
        reply: async (request) => ((await next(JSON.stringify(request.messages).match(/"type":"tool_use"/g)?.length ?? 0)) ? { tool: { name: "mcp__hands__read", input: {} } } : { text: "all read" }),
        usage: (request) => {
          const { whole, read } = bill(request.text, JSON.stringify(request.body.messages), request.body);
          return { input_tokens: 0, cache_read_input_tokens: read, cache_creation_input_tokens: whole - read, output_tokens: 200 };
        },
      });
      return { close: () => fake.close(), adapter: (sessionsDir, log) => claudeAgentAdapter({ model: OPUS, provider: { origin: fake.url, credential: () => "provider-secret" }, sessionsDir, price, log }) };
    },
  },
  codex: codexOn(OTHER),
  sealed: codexOn(COUNTED, (n) => ({ type: "reasoning", id: `rs_${n}`, summary: [], encrypted_content: String(n).repeat(20_000) })),
};

/** A run of file reads and an answer, its runner killed once three requests are billed, in the middle of the turn: while
 *  the third read runs (`during: "tool"`), or while the fourth request is open at the provider (`during: "request"`).
 *  `again`: the second runner is killed too, while the read after its own first request runs. `raised`: the cap is
 *  `lowered` to when the runner is lost, so the run rests, and then raised to this. */
async function replaced(t, program, { during = "tool", capUsd, again = false, lowered, raised }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-replaced-cap-"));
  const clock = { skewMs: 0 };
  const now = () => Date.now() + clock.skewMs;
  const server = await openSqliteStore({ dataDir: dir, role: "server", now });
  const stores = [];
  for (let i = 0; i < 3; i++) stores.push(await openSqliteStore({ dataDir: dir, role: "runner", now }));
  const runners = [];
  let release = () => {};
  const held = new Promise((resolve) => (release = resolve));
  /** How many runners were lost: what a request and a bill say sent them. */
  let generation = 0;
  let lost;
  const loss = () => new Promise((resolve) => (lost = resolve));
  let atLoss = loss();
  const reads = again ? 4 : 3;
  let provider;
  const runs = runsOfLoops();
  t.after(async () => {
    release();
    for (const runner of runners) await runner.close().catch(() => {});
    await closeOpenSessions();
    // A killed runner's run ends once the request it waits on is gone.
    await provider?.close();
    try {
      await runs.ended();
    } finally {
      for (const store of stores) await store.close().catch(() => {});
      await server.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
  let holding = false;
  let cached = 0;
  const bills = [];
  provider = await PROGRAMS[program].provider(
    async (asked) => {
      if (asked < reads) return true;
      if (during === "request" && generation === 0 && !holding) {
        holding = true;
        lost();
        await held;
      }
      return false;
    },
    (text, prompt, body, tokens) => {
      const whole = tokens ?? Math.ceil(text.length / 4);
      // A replaced process's first request: all of it newly written to the cache.
      const read = bills.at(-1)?.generation === generation ? Math.min(cached, whole) : 0;
      cached = whole;
      bills.push({ generation, whole, read, bytes: Buffer.byteLength(text), prompt, body });
      return { whole, read };
    },
  );
  let files = 0;
  const read = {
    name: "read", replaySafe: true,
    run: async () => {
      files += 1;
      if (during === "tool" && ((files === 3 && generation === 0) || (again && generation === 1 && bills.at(-1).generation === 1))) {
        lost();
        await held;
      }
      return `FILE-${files}. ${FILE}`;
    },
  };
  await server.agents.create({ id: "agent-1", name: "Cap" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const asked = [];
  const lines = [];
  let limit = capUsd;
  const loopOf = (sessionsDir) => createAdapterLoop(async () => ({
    adapter: provider.adapter(sessionsDir, (message, fields) => lines.push({ generation, message, ...fields })),
    session: { key: "root", label: "root", system: ["Answer briefly."], tools: hostTools({ read }), context: "fresh", contextWindow: 128_000 },
    input: "Read the files.",
    hooks: quiet,
    gate: () => "allow",
    cap: { get capUsd() { return limit; }, park: (refusal) => cap.parkOf(refusal, limit), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf },
    runCap: { capUsd: () => limit, modelOf: () => PROGRAMS[program].model, judged: (request, answer) => void asked.push({ request, answer, generation }) },
  }), { restartLimit: MAX_RESTARTS });
  const start = () => runners.push(startRunner({ store: stores[runners.length], createLoop: runs.of(loopOf(join(dir, `sessions-${runners.length}`))), name: `runner-${runners.length}`, ...STEADY }));
  const lose = () => {
    runners.at(-1).kill();
    generation += 1;
    clock.skewMs += STEADY.leaseMs * 2;
  };
  const within = (promise, what) => Promise.race([promise, sleep(40_000).then(() => Promise.reject(new Error(`${what}: ${bills.length} billed, ${files} reads`)))]);
  const settled = async () => {
    const from = Date.now();
    for (;;) {
      const row = await server.runs.get("run-1");
      // A parked run's claim may have run out before its runner let it go (the store's clock is moved past claims).
      if (row.state !== "running" && row.state !== "queued" && (row.runner === null || row.state === "parked")) return row;
      if (Date.now() - from > 40_000) return row;
      await sleep(20);
    }
  };
  start();
  await within(atLoss, "the turn never got there");
  assert.equal(bills.length, 3, "three requests are billed when the process goes");
  if (again) atLoss = loss();
  lose();
  if (lowered !== undefined) limit = lowered;
  start();
  if (again) {
    await within(atLoss, "the second process's read never ran");
    lose();
    start();
  }
  let row = await settled();
  if (raised !== undefined) {
    assert.equal(row.state, "parked", JSON.stringify(row));
    limit = raised;
    await sendCommand(server, "run-1", { kind: "raise", body: { capUsd: raised } });
    const from = Date.now();
    while ((await server.runs.get("run-1")).state === "parked" && Date.now() - from < 10_000) await sleep(20);
    row = await settled();
  }
  // What a person is shown of the run, and what a share or an export is made of.
  const served = JSON.stringify([
    await viewOverStore(server, "run-1", { origin: "https://run.test", serverSecrets: () => [] }),
    await servedTimelineRows({ serverSecrets: () => [], keyEnv: () => ({}) }, server, "run-1", BACKGROUND_CONTEXT),
  ]);
  return { row, asked, bills, lines, capUsd, served };
}

/** The first input bound each replaced process gave a request, with the bill of that request. */
function firstBounds({ bills, lines }) {
  const bounds = lines.filter((line) => /input bound$/.test(line.message));
  return [...new Set(bills.map((bill) => bill.generation))].filter((generation) => generation > 0).map((generation) => ({
    ...bounds.find((line) => line.generation === generation), bill: bills.find((bill) => bill.generation === generation),
  }));
}

function boundedByTheRecord(t, ran, by, processes = 1) {
  assert.equal(ran.row.state, "ended", JSON.stringify(ran.row));
  const spent = ran.bills.reduce((sum, bill) => sum + price("", { cacheRead: bill.read, cacheWrite: bill.whole - bill.read, output: 200 }), 0);
  t.diagnostic(`spent ${spent.toFixed(4)} USD of ${ran.capUsd}`);
  assert.ok(spent <= ran.capUsd, "its cap is not passed");
  assert.match(ran.served, /was lost/, "the takeover is on its timeline");
  assert.doesNotMatch(ran.served, /\[Recovery\]|system-reminder/, "the run's page, its share and its export say nothing of the note");
  const first = firstBounds(ran);
  assert.equal(first.length, processes);
  for (const { bound, by: said, bill } of first) {
    t.diagnostic(`bound ${bound} (${said}), billed ${bill.whole}, bytes ${bill.bytes}`);
    assert.equal(said, by);
    assert.ok(bound >= bill.whole, "never below the bill");
    assert.ok(bound < bill.bytes, "below the bytes");
    assert.match(bill.prompt, /\[Recovery\]/);
  }
  for (const one of ran.asked.filter((one) => one.generation > 0 && ran.asked.find((other) => other.generation === one.generation) === one)) {
    assert.equal(one.request.inputTokensCached, undefined, "nothing of it is expected read from the cache");
    // The provider's cache is gone and all of it is billed as newly written: what was set aside for it covers that.
    const billed = price("", { cacheWrite: ran.bills.find((bill) => bill.generation === one.generation).whole, output: 200 });
    t.diagnostic(`held ${one.answer.holdUsd.toFixed(4)} USD, billed ${billed.toFixed(4)} USD`);
    assert.ok(one.answer.holdUsd >= billed, `held ${one.answer.holdUsd}, billed ${billed}`);
  }
}

for (const [during, words, capUsd] of [["tool", "while a tool runs", 0.6], ["request", "while a request is open", 0.9]]) {
  test(`Claude: a capped run whose process is replaced ${words} bounds its next request by the last bill and ends under its cap`, { skip, timeout: 90_000 }, async (t) => {
    boundedByTheRecord(t, await replaced(t, "claude", { during, capUsd }), "recorded");
  });
  test(`Codex: a capped run whose process is replaced ${words} bounds its next request by the last bill and ends under its cap`, { skip: codexSkip, timeout: 90_000 }, async (t) => {
    boundedByTheRecord(t, await replaced(t, "codex", { during, capUsd }), "recorded");
  });
}

test("Codex: a replaced process counts the reasoning that the run's answers sealed as the one before it did", { skip: codexSkip, timeout: 90_000 }, async (t) => {
  const ran = await replaced(t, "sealed", { capUsd: 0.6 });
  assert.equal(ran.row.state, "ended", JSON.stringify(ran.row));
  const [{ bound, bill, sealed, matched, local }] = firstBounds(ran);
  t.diagnostic(`bound ${bound}, by itself ${local}, billed ${bill.whole}`);
  assert.deepEqual([sealed, matched], [3, 3], "each at its answer's output");
  assert.ok(bound >= bill.whole && local >= bill.whole, "never below the bill");
});

test("Claude: a process replaced a second time in the same turn is bounded by the last bill again", { skip, timeout: 90_000 }, async (t) => {
  boundedByTheRecord(t, await replaced(t, "claude", { capUsd: 1.2, again: true }), "recorded", 2);
});

test("Claude: a replaced run that rests for its cap and is raised ends, its requests bounded by the record", { skip, timeout: 90_000 }, async (t) => {
  // Lowered to what was spent and a little: no room for the fourth request.
  const ran = await replaced(t, "claude", { capUsd: 0.6, lowered: 0.2, raised: 2 });
  assert.equal(ran.row.state, "ended", JSON.stringify(ran.row));
  const bounds = ran.lines.filter((line) => /input bound$/.test(line.message) && line.generation === 1);
  t.diagnostic(JSON.stringify(bounds.map(({ bound, by, refused }) => [bound, by, refused ?? false])));
  assert.deepEqual(bounds.map(({ by }) => by).slice(0, 2), ["recorded", "recorded"]);
  assert.equal(bounds[0].refused, true);
  assert.ok(bounds[1].bound >= ran.bills.at(-1).whole);
});

/** What a provider's cache reads of `body` after `before`: the characters the two begin with alike, in the order the cache
 *  takes them (tools, system, messages), its marks aside. */
function alike(before, body) {
  const blocks = (key, value) => (key === "cache_control" ? undefined : key === "content" && typeof value === "string" ? [{ type: "text", text: value }] : value);
  const [was, now] = [before, body].map(({ tools, system, messages }) => JSON.stringify([tools, system, messages], blocks));
  let at = 0;
  while (at < was.length && was[at] === now[at]) at += 1;
  return { read: at, was: was.length, now: now.length };
}

test("Claude: the first request of a process that takes a turn up begins with the whole of the last one, so only what came since is billed as new", { skip, timeout: 90_000 }, async (t) => {
  const { bills } = await replaced(t, "claude", { during: "tool", capUsd: 2 });
  const at = bills.findIndex((bill) => bill.generation === 1);
  const { read, was, now } = alike(bills[at - 1].body, bills[at].body);
  const usd = (cached) => ((cached * RATE.cacheRead + (now - cached) * RATE.cacheWrite) / 4 / 1e6).toFixed(4);
  t.diagnostic(`last request ${was} characters, the next ${now}, of which ${read} as before: ${usd(read)} USD, and with nothing read ${usd(0)} USD`);
  assert.ok(read > was * 0.99, `${read} of ${was}`);
});
