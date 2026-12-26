// A run whose conversation outgrew its model: made with a large window, then its model has 128,000 tokens. Its request for
// a summary is refused for its length and asked for once more, shortened: under the run's spend cap, raised to exactly the
// figure the run names each time it rests, and across a lost runner. The pinned Codex and OpenCode through the adapter
// loop and the store; the provider is a scripted fetch. No credentials, no network.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { codexAdapter, verifyCodexBinary } from "@parcha/agentrun-harness-codex";
import { findCodex } from "../../run-adapters-codex/dist/binary.js";
import { findOpenCode } from "../dist/harness-opencode/binary.js";
import { openCodeAdapter } from "../dist/harness-opencode/index.js";
import { verifyOpenCodeBinary } from "../dist/harness-opencode/verify.js";
import { cap, quiet, sleep, STEADY } from "./adapter-pi-cap-support.mjs";
import { hostTools } from "./conformance-pi-adapter.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { journalSessions } = await import("../dist/runner/sessions.js");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");

const MODEL = "gpt-5.5";
const RATE = { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 };
const price = (_model, usage) => ((usage.input ?? 0) * RATE.input + (usage.output ?? 0) * RATE.output + (usage.cacheRead ?? 0) * RATE.cacheRead) / 1e6;
const WINDOW = 128_000;
const FILES = 4;
const FILE = "word ".repeat(32_000);
const PROGRAMS = [
  { name: "codex", adapter: codexAdapter, tool: "write", counts: true, binary: verifyCodexBinary(findCodex()), required: process.env.AGENTRUN_CODEX_REQUIRE_BINARY, isSummary: (body) => /CONTEXT CHECKPOINT COMPACTION/.test(JSON.stringify(body.input.slice(-2))) },
  { name: "opencode", adapter: openCodeAdapter, tool: "hands_write", binary: verifyOpenCodeBinary(findOpenCode()), required: process.env.AGENTRUN_OPENCODE_REQUIRE_BINARY, isSummary: (body) => !body.tools?.length },
];

/** A run that reads FILES long files with a large window, resting at `capUsd` or not, and goes on at WINDOW from its next
 *  claim. `requests`: what the provider got, and what it billed. */
async function longRun(t, program, { capUsd, large = 1_000_000, leaves = 0.02, lostAfterRefusal = false }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-summary-too-long-run-"));
  const clock = { skewMs: 0 };
  const now = () => Date.now() + clock.skewMs;
  const server = await openSqliteStore({ dataDir: dir, role: "server", now });
  const stores = [], runners = [], requests = [];
  let claims = 0, read = 0, n = 0, cached = 0, epoch = 0;
  let lost = () => {}, release = () => {}, kept = () => {};
  const isLost = new Promise((resolve) => (lost = resolve));
  const held = new Promise((_, reject) => (release = () => reject(new Error("the test ended"))));
  held.catch(() => {});
  /** The program's own count of the last file's answer is in the run's record. Codex' is copied there every 2 s, and the
   *  next runner's Codex knows by it that a summary is due: `lostAfterRefusal` is a loss after that, however fast. */
  const isKept = new Promise((resolve) => (kept = resolve));
  /** The first runner's journal, `lostAfterRefusal`: nothing of it lands from the second request for a summary on. */
  const stopping = (journal) => new Proxy(journal, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function") return value;
    if (key !== "commit") return value.bind(target);
    return async (batches, ...rest) => {
      // Codex' own line, a string in the batch: the same batch can book this request beside the count of the one before.
      const counted = program.counts && read === FILES && JSON.stringify(batches).replaceAll("\\", "").includes(`"last_token_usage":{"input_tokens":${requests[FILES - 1].tokens},`);
      if (counted) return value.call(target, batches, ...rest).then((done) => (kept(), done));
      if (!requests.some((one) => one.refused) || !JSON.stringify(batches).includes('"runner.request"')) return value.call(target, batches, ...rest);
      lost();
      return held;
    };
  } });
  t.after(async () => {
    release();
    for (const runner of runners) await runner.close().catch(() => {});
    for (const store of [...stores, server]) await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "Long" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const id = `r${++n}`;
    const whole = JSON.stringify([body.instructions, body.tools, body.input]);
    const tokens = Math.ceil(whole.length / 5);
    const request = { summary: program.isSummary(body), whole, tokens, claim: claims, usd: 0 };
    requests.push(request);
    if ((claims > 1 || large === WINDOW) && request.summary && tokens > WINDOW) {
      if (lostAfterRefusal && claims === 1 && program.counts) await isKept;
      request.refused = true;
      return Response.json({ error: { message: "Your input exceeds the context window of this model.", type: "invalid_request_error", param: "input", code: "context_length_exceeded" } }, { status: 400 });
    }
    const hit = tokens < cached ? 0 : cached;
    cached = tokens;
    const call = !request.summary && claims === 1 && read < FILES;
    // The answer that asks for the last file spends what the cap has left but `leaves`.
    const before = requests.reduce((sum, one) => sum + one.usd, 0) + price(MODEL, { input: tokens - hit, cacheRead: hit });
    const output = leaves !== undefined && call && read === FILES - 1 ? Math.floor(((capUsd - before - leaves) * 1e6) / RATE.output) : 200;
    request.usd = price(MODEL, { input: tokens - hit, cacheRead: hit, output });
    const text = request.summary ? "THE-SUMMARY" : "ANSWERED.";
    const item = call
      ? { type: "function_call", id: `f_${id}`, call_id: `c_${id}`, name: program.tool, arguments: JSON.stringify({ file: ++read, text: FILE }), status: "completed" }
      : { type: "message", role: "assistant", id: `m_${id}`, status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
    const events = [
      { type: "response.created", response: { id, status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: call ? { ...item, arguments: "" } : { ...item, content: [] } },
      ...(call ? [] : [{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text }]),
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id, status: "completed", usage: { input_tokens: tokens, input_tokens_details: { cached_tokens: hit }, output_tokens: output, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: tokens + output } } },
    ];
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const write = { name: "write", replaySafe: true, run: async () => "ok" };
  const loop = createAdapterLoop(async () => {
    const contextWindow = ++claims === 1 ? large : WINDOW;
    return {
      adapter: program.adapter({ model: MODEL, contextWindow, provider: { origin: "https://provider.invalid", credential: () => "provider-secret" }, sessionsDir: join(dir, lostAfterRefusal ? `sessions-${claims}` : "sessions"), price, fetch }),
      session: { key: "root", label: "root", system: ["Answer briefly."], tools: hostTools({ write }), context: "fresh", contextWindow },
      input: "FIRST-TASK write the files.",
      hooks: quiet,
      gate: () => "allow",
      cap: { capUsd, park: (refusal, capNow = capUsd) => cap.parkOf(refusal, capNow), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf },
      runCap: { capUsd: () => capUsd, modelOf: () => ({ id: MODEL, api: "openai-responses", price: RATE, outputCeiling: 32_000 }) },
    };
  }, { restartLimit: MAX_RESTARTS });
  const start = async () => {
    stores.push(await openSqliteStore({ dataDir: dir, role: "runner", now }));
    runners.push(startRunner({ store: stores.at(-1), createLoop: lostAfterRefusal && runners.length === 0 ? (deps) => loop({ ...deps, journal: (claim) => stopping(deps.journal(claim)) }) : loop, name: `runner-${runners.length}`, ...STEADY }));
  };
  await start();
  /** The run once it rests or is over, and no runner has it. */
  const rests = async (ms = 60_000) => {
    for (const from = Date.now(); ; await sleep(20)) {
      const row = await server.runs.get("run-1");
      if (!["queued", "running"].includes(row.state) && row.runner === null) {
        epoch = row.epoch;
        return row;
      }
      if (Date.now() - from > ms) throw new Error(`still ${JSON.stringify(row)} after ${ms} ms; ${requests.length} requests`);
    }
  };
  /** The run's own records: each session record's kind and data, in order. */
  const records = async () => {
    const row = await server.runs.get("run-1");
    const harness = await Harness.open(stores.at(-1).journal({ runId: "run-1", runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
    try {
      return await journalSessions(harness, ctx, stores.at(-1)).read("root");
    } finally {
      await harness.close(ctx);
    }
  };
  return {
    requests, rests, records,
    raise: (usd) => sendCommand(server, "run-1", { kind: "raise", body: { capUsd: usd } }),
    /** The raise is taken up: the run no longer rests where it did. */
    taken: async () => {
      for (const from = Date.now(); (await server.runs.get("run-1")).epoch === epoch; await sleep(20)) if (Date.now() - from > 20_000) throw new Error("the raise was not taken within 20 s");
    },
    /** The run's runner is lost once its summary was refused, and another takes the run when the lost claim is over. */
    lose: async () => {
      await isLost;
      runners[0].kill();
      clock.skewMs += STEADY.leaseMs * 2;
      await start();
    },
  };
}
const figureOf = (row) => Number(/^Not sent: .* Raise the cap to at least \$([\d.]+) to continue\.$/.exec(row.summary)?.[1]);
/** What the run has spent: each request that went out is booked once, a refused one at nothing, and none is still held. */
const spentOf = async (run) => {
  const records = await run.records();
  const turns = (kind) => records.filter((one) => one.kind === kind).map((one) => one.data);
  const booked = turns("runner.turn");
  assert.deepEqual(booked.map((one) => one.turn), run.requests.map((_, at) => at + 1));
  assert.equal(turns("runner.request").length, booked.length);
  for (const [at, one] of booked.entries()) assert.ok(Math.abs(one.usd - run.requests[at].usd) < 1e-6, `request ${at + 1}: booked ${one.usd}, billed ${run.requests[at].usd}`);
  return booked.reduce((sum, one) => sum + one.usd, 0);
};
/** Raises the run to exactly the figure it names each time it rests, until it is over: what it named, and the requests
 *  the provider had refused by then. */
const raisedToTheEnd = async (t, run) => {
  const rests = [];
  for (;;) {
    const row = await run.rests();
    const spent = await spentOf(run);
    if (row.state !== "parked") {
      assert.equal(row.state, "ended", JSON.stringify(row));
      t.diagnostic(`rested at ${JSON.stringify(rests)}, spent ${spent.toFixed(2)}`);
      return rests;
    }
    const names = figureOf(row);
    assert.ok(names > (rests.at(-1)?.names ?? 0) && rests.length < 3, `${row.summary} after ${JSON.stringify(rests)}`);
    rests.push({ names, refused: run.requests.filter((one) => one.refused).length });
    await run.raise(names);
    await run.taken();
  }
};
/** The requests since the last file was written: S a refused summary, s one that was answered, T a turn. */
const lastOf = (run, files) => run.requests.slice(files).map((one) => (one.refused ? "S" : one.summary ? "s" : "T")).join("");

for (const program of PROGRAMS) {
  const problem = program.binary instanceof Error ? program.binary.message : undefined;
  const options = { skip: problem && program.required !== "1" ? problem : false, timeout: 110_000 };
  describe(program.name, { concurrency: 2 }, () => {
    test("its window lowered while it rests at its cap: raised to exactly what it names, it is summed up and goes on", options, async (t) => {
      const run = await longRun(t, program, { capUsd: 2 });
      const rests = await raisedToTheEnd(t, run);
      // It rests before the whole request alone, never between that and the shortened one, which is held at less. A new
      // process of Codex holds more input and output for any request than the one that named the first figure: it rests twice.
      assert.deepEqual(rests.map((one) => one.refused), program.name === "codex" ? [0, 0] : [0]);
      assert.equal(lastOf(run, FILES), "SsT");
      const [whole, shortened] = (await run.records()).filter((one) => one.kind === "runner.request").slice(FILES).map((one) => one.data.inputTokensMax);
      assert.ok(shortened < WINDOW && WINDOW < whole, `${whole}, then ${shortened}`);
    });

    test("its runner lost after the refusal: the next asks for the whole summary once more, then for the shortened one", options, async (t) => {
      const run = await longRun(t, program, { capUsd: 20, leaves: 10, large: WINDOW, lostAfterRefusal: true });
      await run.lose();
      assert.deepEqual(await raisedToTheEnd(t, run), []);
      assert.equal(lastOf(run, FILES), "SSsT");
      assert.deepEqual(run.requests.slice(FILES).map((one) => one.claim), [1, 2, 2, 2]);
      const [first, again, , turn] = run.requests.slice(FILES).map((one) => one.whole);
      for (const text of ["FIRST-TASK", "ok"]) assert.equal(again.split(text).length, first.split(text).length, `${text} as often as before`);
      assert.equal(turn.split("THE-SUMMARY").length, 2, "one summary");
    });
  });
}
