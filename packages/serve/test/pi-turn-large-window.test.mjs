import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { hostToolDefs } from "@parcha/agentrun-kernel/kernel";
import { o200kTokens } from "@parcha/agentrun-kernel/host";
import { defineTool } from "@earendil-works/pi-durable";
import { MODEL, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { queue, STEADY_LEASE, stores, until } from "./runner-support.mjs";
import { rootEntries } from "./adapter-pi-cap-support.mjs";
const { sendCommand } = await import("../dist/runner/commands.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { piAdapter } = await import("../dist/runner/adapters/pi.js");

const WINDOW = 100_000;
const CHARS_PER_TOKEN = 2.5;

function textOf(content) {
  if (typeof content === "string") return content;
  return (content ?? []).map((part) => {
    if (part.type === "tool_result") return textOf(part.content);
    if (part.type === "tool_use") return part.name + JSON.stringify(part.input);
    return part.text ?? "";
  }).join("");
}

const fixedChars = (body) => textOf(body.system).length + JSON.stringify(body.tools ?? []).length;

async function inputOf(body, encoded) {
  let chars = fixedChars(body);
  let tokens = 0;
  for (const message of body.messages) {
    for (const part of Array.isArray(message.content) ? message.content : [{ text: message.content }]) {
      const text = textOf([part]);
      if (part.type === "tool_result" && (encoded || text.startsWith("語"))) {
        tokens += Math.max(await o200kTokens(text), text.startsWith("語") ? text.length : 0);
      } else {
        chars += text.length;
      }
    }
  }
  return tokens + Math.ceil(chars / CHARS_PER_TOKEN);
}

// Fixed bytes give the provider the same encoded text on every run.
function encodedText(encoding) {
  let seed = 17;
  const bytes = Buffer.alloc(encoding === "hex" ? 30_000 : 45_000);
  for (let i = 0; i < bytes.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    bytes[i] = seed >>> 24;
  }
  return bytes.toString(encoding);
}

const resultOf = (n, size) => `result ${n} `.padEnd(size, "r");

// Count answers outside the conversation so a summary never starts the script over.
async function runPi(t, {
  contextWindow = WINDOW, held = 0, rounds = 1, calls = 1, size = 30_000, park = false,
  largePrompt = false, shortFirst = false, dense = false, encoded, result = resultOf, usage, name = "read_big", reader,
} = {}) {
  const { server, runners: [store] } = await stores({ runners: 1 });
  await queue(server, "run-1");
  const trace = [];
  const received = [];
  const ran = [];
  // When usage is unknown, keep every call open until the last has claimed its result.
  const started = usage === 0 && !park ? Promise.withResolvers() : undefined;
  let summaries = 0;
  let answers = 0;
  let claims = 0;
  // Keep the initial request the same size with either prompt.
  const extra = largePrompt ? (25_000 - 740) * CHARS_PER_TOKEN : 0;
  const system = "Follow the script." + "s".repeat(extra);
  const tool = {
    name: reader?.name ?? name, description: "Reads a block of text.",
    inputSchema: reader?.parameters ?? { type: "object", properties: { n: { type: "number" } } },
    replay: "safe",
    call: async (args) => {
      const n = reader ? Number(args.path) : args.n;
      ran.push(n);
      if (started) {
        if (ran.length === calls) started.resolve();
        await started.promise;
      }
      return { text: dense ? "語".repeat(size) : result(n, size) };
    },
  };
  const asked = { ...tool, name: "read_asked" };
  // Run the short calls first so their unused shares are available to the final call in this answer.
  const short = defineTool({
    name: "read_short", description: "Reads a short block.", parameters: tool.inputSchema,
    executionMode: "sequential", replay: "safe",
    async execute({ n }) {
      ran.push(n);
      return { output: [{ type: "text", text: resultOf(n, 100) }] };
    },
  });
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const tokens = await inputOf(body, encoded);
    const summary = textOf(body.system).includes("context summarization assistant");
    const last = body.messages.at(-1).content;
    const results = Array.isArray(last) ? last.filter((part) => part.type === "tool_result").map((part) => textOf(part.content)) : [];
    trace.push({ request: summary ? "summary" : "turn", tokens, fixed: Math.ceil(fixedChars(body) / CHARS_PER_TOKEN), lengths: results.map((s) => s.length) });
    if (tokens > contextWindow) {
      return Response.json({ type: "error", error: { type: "invalid_request_error", message: `prompt is too long: ${tokens} tokens > ${contextWindow} maximum` } }, { status: 400 });
    }
    let next;
    if (summary) {
      summaries++;
      next = { say: "Earlier blocks were read.".padEnd(largePrompt ? 4_000 * CHARS_PER_TOKEN : 0, "s") };
    } else {
      received.push(...results);
      const round = answers++;
      next = round < rounds ? { calls: Array.from({ length: calls }, (_, i) => ({
        call: park && i === 0 ? asked.name : shortFirst && i < calls - 1 ? short.name : tool.name,
        args: reader ? { path: String(round * calls + i), offset: 431 } : { n: round * calls + i },
      })) } : { say: "done" };
    }
    const step = body.messages.filter((m) => m.role === "assistant").length;
    return scriptedOrigin(Array(step + 1).fill(next), [], { inputOf: () => usage ?? tokens })(url, init);
  };
  const loop = createAdapterLoop(async (_claim, run) => {
    claims++;
    return {
      adapter: piAdapter({
        run, redact: run.redact, model: MODEL, like: { contextWindow },
        provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"x"}` },
        fetch, price: () => 0, tools: shortFirst ? [short] : [],
      }),
      session: { key: "root", label: "root", system: [system], tools: park ? [asked, tool] : [tool], context: "fresh", contextWindow },
      input: "Follow the script.".padEnd(held * CHARS_PER_TOKEN - extra, "p"),
      hooks: { beforeIntent: async () => {}, beforeResult: async () => {} },
      // The approval is asked for once the other calls ran: asked first, it parks the run and they do not begin.
      gate: async (call) => {
        if (call.tool !== asked.name) return "allow";
        await until(() => ran.length === calls - 1, "the other calls to run");
        return "ask";
      },
      runCap: { capUsd: () => undefined, modelOf: () => undefined },
    };
  });
  const runner = startRunner({ store, createLoop: loop, name: "runner-a", ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 });
  t.after(() => runner.close());
  const settled = (states) => until(async () => {
    const now = await server.runs.get("run-1");
    return states.includes(now.state) && now.runner === null && now;
  }, "the run to settle", 30_000);
  if (park) {
    const parked = await settled(["parked", "ended", "failed"]);
    assert.equal(parked.state, "parked");
    assert.deepEqual(ran.toSorted(), Array.from({ length: calls - 1 }, (_, i) => i + 1));
    const records = await journalRecords(server.journal({ runId: "run-1", runner: "reader", epoch: parked.epoch, until: 0, from: parked.state }), BACKGROUND_CONTEXT);
    const ask = records.entries.find((entry) => entry.kind === "agentrun.ask").data;
    assert.equal(ask.tool, asked.name);
    await sendCommand(server, "run-1", { kind: "approve", body: { approval: ask.callId } });
  }
  const end = await settled(["ended", "failed"]);
  t.diagnostic(JSON.stringify(trace));
  if (end.state === "failed") {
    const entries = await rootEntries(server);
    const lengths = entries.flatMap((entry) => entry.model ?? []).filter((m) => m.role === "toolResult").map((m) => textOf(m.content).length);
    t.diagnostic(JSON.stringify({ lengths, entries: entries.map(({ kind, model, data }) =>
      [kind, model?.[0]?.errorMessage ?? data?.message?.errorMessage ?? data?.errorMessage ?? data?.reason]) }));
  }
  assert.equal(end.state, "ended", end.summary);
  if (park) assert.equal(claims, 2);
  assert.equal(answers, rounds + 1);
  assert.deepEqual(ran.toSorted((a, b) => a - b), Array.from({ length: rounds * calls }, (_, i) => i));
  return { received, summaries, trace };
}

test("Pi at 100,000 tokens receives all 19 successive results whole across summaries", async (t) => {
  const { received, summaries } = await runPi(t, { rounds: 19 });
  assert.ok(summaries > 0);
  assert.deepEqual(received.map((text) => text.length), Array(19).fill(30_000));
  for (const [n, text] of received.entries()) assert.equal(text, resultOf(n, 30_000));
});

test("Pi at 99,999 tokens still cuts successive results to their shares", async (t) => {
  const rounds = 6;
  const { received, trace } = await runPi(t, { contextWindow: 99_999, rounds });
  // The previous request still determines how much of the next result fits.
  const turns = trace.filter(({ request }) => request === "turn");
  const expected = turns.slice(0, rounds).map(({ tokens }) => Math.min(30_000, Math.floor((99_999 - tokens) * 3 / 4)));
  assert.deepEqual(received.map((text) => text.length), expected);
  assert.ok(received.some((text) => text.length < 30_000));
});

test("Pi at 100,000 tokens cuts a single result at 75,000 characters including its note", async (t) => {
  const { received: [text] } = await runPi(t, { size: 80_000 });
  assert.equal(text.length, 75_000);
  assert.match(text, /\n\[kept \d+ of 80000 characters: [^\n]*context window[^\n]*\]$/);
});

test("Pi at 100,000 tokens reopens a turn and returns both results whole", async (t) => {
  const { received } = await runPi(t, { held: 62_000, calls: 2, park: true });
  assert.deepEqual(received.map((text) => text.length), [30_000, 30_000]);
  for (const [n, text] of received.entries()) assert.equal(text, resultOf(n, 30_000));
});

function assertShares({ received, trace, summaries }, calls, rounds = 1) {
  assert.ok(summaries > 0);
  assert.ok(trace.every(({ tokens }) => tokens <= WINDOW));
  assert.deepEqual(received.map((text) => text.length), Array(calls * rounds).fill(150_000 / calls));
  for (const [i, text] of received.entries()) {
    assert.ok(text.startsWith(`result ${i} `));
    assert.match(text, /\n\[kept \d+ of 60000 characters: [^\n]*context window[^\n]*\]$/);
  }
}

for (const held of [60_000, 82_000]) {
  for (const calls of [5, 10]) {
    for (const largePrompt of [false, true]) {
      test(`Pi with ${held + 740} tokens held splits half the window over ${calls} calls${largePrompt ? " with 25,000 fixed tokens and a 4,000-token summary" : ""}`, async (t) => {
        const run = await runPi(t, { held, calls, size: 60_000, largePrompt });
        assert.equal(run.trace[0].tokens, held + 740);
        if (largePrompt) assert.equal(run.trace[0].fixed, 25_000);
        assertShares(run, calls);
      });
    }
  }
}

test("Pi returns two 60,000-character results whole", async (t) => {
  const { received } = await runPi(t, { held: 60_000, calls: 2, size: 60_000 });
  assert.deepEqual(received.map((text) => text.length), [60_000, 60_000]);
  for (const [i, text] of received.entries()) assert.equal(text, resultOf(i, 60_000));
});

test("Pi returns a long result whole after four short results give back their unused shares", async (t) => {
  const { received } = await runPi(t, { held: 60_000, calls: 5, size: 60_000, shortFirst: true });
  assert.deepEqual(received.map((text) => text.length), [100, 100, 100, 100, 60_000]);
  for (const [i, text] of received.entries()) assert.equal(text, resultOf(i, i < 4 ? 100 : 60_000));
});

test("Pi counts the four results already returned when a fifth call resumes", async (t) => {
  assertShares(await runPi(t, { held: 60_000, calls: 5, size: 60_000, park: true }), 5);
});

test("Pi gives each of three successive answers the same half of the window", async (t) => {
  assertShares(await runPi(t, { held: 60_000, calls: 5, size: 60_000, rounds: 3 }), 5, 3);
});

test("Pi completes after five dense results at one token per character", async (t) => {
  const { trace, received } = await runPi(t, { held: 60_000, calls: 5, size: 60_000, dense: true });
  assert.equal(trace[0].tokens, 60_740);
  assert.ok(trace.filter(({ tokens }) => tokens > WINDOW).length <= 1);
  assert.ok(trace.filter(({ request }) => request === "summary").length <= 1);
  // The kept length takes fewer digits in the note than the limit.
  assert.deepEqual(received.map((text) => text.length), Array(5).fill(9_998));
  for (const text of received) assert.match(text, /^語+\n\[kept \d+ of 60000 characters: [^\n]*context window[^\n]*\]$/);
});

for (const encoding of ["base64", "hex"]) {
  test(`Pi splits five ${encoding} results at their measured density`, async (t) => {
    const block = encodedText(encoding);
    assert.equal(block.length, 60_000);
    const { trace, received } = await runPi(t, { held: 60_000, calls: 5, result: () => block, encoded: true });
    assert.equal(trace[0].tokens, 60_740);
    const share = Math.floor(10_000 * block.length / await o200kTokens(block));
    assert.deepEqual(received.map((text) => text.length), Array(5).fill(share));
    for (const text of received) assert.match(text, /\n\[kept \d+ of 60000 characters: [^\n]*context window[^\n]*\]$/);
  });
}

test("Pi keeps the other four shares whole beside a dense result", async (t) => {
  const result = (n) => n === 0 ? "語".repeat(60_000) : resultOf(n, 60_000);
  const { received } = await runPi(t, { held: 60_000, calls: 5, result });
  assert.deepEqual(received.map((text) => text.length), [9_998, 30_000, 30_000, 30_000, 30_000]);
});

test("Pi counts a dense result against the same share when reopening a turn", async (t) => {
  // The waiting call gets the room left by the plain results and the dense text.
  const result = (n) => n === 1 ? "語".repeat(10_000) : resultOf(n, n === 0 ? 60_000 : 22_000);
  const { received } = await runPi(t, { held: 60_000, calls: 5, result, park: true });
  assert.deepEqual(received.map((text) => text.length), [54_000, 10_000, 22_000, 22_000, 22_000]);
});

test("Pi lets a single dense result use the full 50,000 tokens", async (t) => {
  const { received } = await runPi(t, { size: 60_000, dense: true });
  assert.deepEqual(received.map((text) => text.length), [50_000]);
  assert.match(received[0], /^語+\n\[kept \d+ of 60000 characters: [^\n]*context window[^\n]*\]$/);
});

test("Pi returns both plain results whole after an 82,000-token first message", async (t) => {
  const { received } = await runPi(t, { held: 82_000, calls: 2 });
  assert.deepEqual(received.map((text) => text.length), [30_000, 30_000]);
  for (const [n, text] of received.entries()) assert.equal(text, resultOf(n, 30_000));
});

test("Pi completes with a 45,000-character dense result after a 60,000-token first message", async (t) => {
  const { received } = await runPi(t, { held: 60_000, size: 45_000, dense: true });
  assert.deepEqual(received.map((text) => text.length), [45_000]);
  assert.equal(received[0], "語".repeat(45_000));
});

for (const calls of [5, 10]) {
  for (const denseFirst of [true, false]) {
    test(`Pi shares the window across ${calls} results with dense text at the ${denseFirst ? "start" : "end"}`, async (t) => {
      const dense = encodedText("base64").slice(0, (denseFirst ? 100_000 : 200_000) / calls);
      const plain = "".padEnd((denseFirst ? 500_000 : 100_000) / calls, "plain words go here ");
      const block = denseFirst ? dense + plain : plain + dense;
      const { received, trace } = await runPi(t, {
        held: 60_000, largePrompt: true, calls, encoded: true, result: () => block,
      });
      assert.equal(trace[0].fixed, 25_000);
      assert.equal(received.length, calls);
      let tokens = 0;
      for (const text of received) {
        assert.ok(text.startsWith(block.slice(0, 100)));
        assert.match(text, /\n\[kept \d+ of \d+ characters: [^\n]*context window[^\n]*\]$/);
        tokens += Math.max(text.length / 3, await o200kTokens(text));
      }
      t.diagnostic(`Results used ${tokens} tokens`);
      assert.ok(tokens <= WINDOW / 2 * 1.06, `results used ${tokens} tokens`);
    });
  }
}

test("Pi returns both parallel results whole when the provider reports zero input tokens", async (t) => {
  const { received } = await runPi(t, { usage: 0, calls: 2 });
  assert.deepEqual(received.map((text) => text.length), [30_000, 30_000]);
  for (const [n, text] of received.entries()) assert.equal(text, resultOf(n, 30_000));
});

test("Pi cuts parallel dense results to fit the window when the provider reports zero input tokens", async (t) => {
  const { received } = await runPi(t, { usage: 0, calls: 2, size: 60_000, dense: true });
  assert.equal(received.length, 2);
  for (const text of received) {
    assert.ok(text.length < 60_000);
    assert.match(text, /^語+\n\[kept \d+ of 60000 characters: [^\n]*context window[^\n]*\]$/);
  }
});

test("Pi cuts parallel dense results to the same texts after a pause when the provider reports zero input tokens", async (t) => {
  const { received: direct } = await runPi(t, { usage: 0, calls: 2, size: 60_000, dense: true });
  const { received: resumed } = await runPi(t, { usage: 0, calls: 2, size: 60_000, dense: true, park: true });
  assert.deepEqual(resumed, direct);
  for (const text of resumed) {
    assert.match(text, /^語+\n\[kept \d+ of 60000 characters: [^\n]*context window[^\n]*\]$/);
  }
});

for (const [contextWindow, character] of [[36_667, "x"], [100_000, "x"], [100_000, "語"]]) {
  test(`Pi read at ${contextWindow} tokens keeps whole lines and the next offset for rows of ${character}`, async (t) => {
    const line = character.repeat(63) + "\n";
    const calls = contextWindow === 100_000 ? 5 : 1;
    const reader = hostToolDefs({ shell: "none", maxExecS: 60 }).find((def) => def.name === "read");
    const { received } = await runPi(t, { reader, contextWindow, calls, result: () => line.repeat(750) });
    assert.equal(received.length, calls);
    for (const text of received) {
      const note = /\[kept lines 431-(\d+): the rest was cut to fit this model's context window\. Use offset=(\d+) to continue\.\]$/.exec(text);
      assert.ok(note, text.slice(-160));
      assert.equal(Number(note[2]), Number(note[1]) + 1);
      assert.equal(text.slice(0, note.index), line.repeat(Number(note[1]) - 430));
      assert.ok(text.length <= (calls === 1 ? 27_500 : 30_000));
      if (character === "語") assert.ok(await o200kTokens(text) <= 10_000, "the recut and its note fit the token share");
    }
  });
}

test("Pi preserves character cuts for a custom read without line paging", async (t) => {
  const { received } = await runPi(t, { name: "read", contextWindow: 36_667, result: () => "custom\n".repeat(7_000) });
  assert.equal(received.length, 1);
  assert.match(received[0].slice(-200), /\[kept \d+ of 49000 characters: .*read on from character \d+ where the tool takes an offset\.\]$/);
});
