// The end of a run taken over after its CLI turn's end was stored and before its own was: it ends as that turn ended.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { claudeAgentAdapter, verifyClaudeAgent } from "@parcha/agentrun-harness-claude";
import { codexAdapter, verifyCodexBinary } from "@parcha/agentrun-harness-codex";
import * as cap from "@parcha/agentrun-kernel/kernel/cap";
import { observed, queue, recorder, release, sleep, STEADY_LEASE, stores, until, within } from "./runner-support.mjs";
const { findCodex } = await import("../../run-adapters-codex/dist/binary.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { runViewOverStore, timelineOverStore } = await import("../dist/store-view.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { HOLD_TURN, KINDS } = await import("../dist/runner/journal-kinds.js");
const { CONTINUE_WORDS } = await import("../dist/runner/loop-contract.js");
const STEADY = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };

function standIn(turns, sent, opened) {
  return {
    id: "stand-in-cli", capabilities: () => ({}), check: () => [],
    async open(_spec, io) {
      const log = await io.writer.read();
      let state = !log.some((record) => record.kind === "stand-in.sent") ? "new" : log.findLast((record) => record.kind.startsWith("stand-in.")).kind === "stand-in.sent" && turns[Math.min(sent.length, turns.length) - 1]?.halted ? "open_turn" : "idle";
      let turn;
      return {
        get state() { return state; },
        async send(text) {
          const { say, end, halted, run } = turns[Math.min(sent.length, turns.length - 1)];
          sent.push(text);
          await io.writer.append([{ kind: "stand-in.sent", data: null }]);
          state = halted ? "open_turn" : "idle";
          turn = (async () => {
            const over = (await run?.(io, opened)) ?? end;
            if (say) io.onEvent({ type: "text", delta: say });
            io.onEvent({ type: "turn_end", ...over });
            return over;
          })();
        },
        async recover() { await this.send("AGAIN"); }, async settleOpenTurn() { await io.writer.append([{ kind: "stand-in.settled", data: null }]); state = "idle"; }, turnEnd: () => turn, async interrupt() {}, async close() {},
      };
    },
  };
}

/** Runs the turns; with `lost`, the first runner dies once turn `lost`'s end is stored (`when`: once an entry it names
 *  is; `by`: once that says so) and a second one takes over. `spec` gives each claim's own fields of the run's spec, and
 *  `after` is what is done to the run once a runner has it. */
async function play(t, turns, { lost = 0, by, when, between, after, endOfRun, spec, opened: given } = {}) {
  const opened = await stores({ runners: 2 });
  given?.(opened);
  await queue(opened.server, "run-1");
  const sent = [];
  const own = await spec?.(t, sent);
  const createLoop = createAdapterLoop(() => ({
    adapter: standIn(turns, sent, opened),
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    input: "Say hello.", runCap: { capUsd: () => undefined, modelOf: () => undefined }, record: "loop", hooks: quiet, gate: () => "allow", ...(endOfRun ? { agentId: "agent-1", endOfRun } : {}), ...own?.(),
  }));
  const journalOf = async (row) => journalRecords(opened.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  const [died, takeover] = [recorder(), recorder()];
  const base = opened.runners[0];
  const journalHook = (claim) => new Proxy(base.journal(claim), {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== "commit") return typeof value === "function" ? value.bind(target) : value;
      return async (...args) => {
        const result = await value.apply(target, args);
        const entries = lost && !by ? (await journalOf(await opened.server.runs.get("run-1"))).entries : [];
        if (when ? entries.some(when) : lost && entries.filter((entry) => entry.kind === KINDS.turnEnd).length >= lost) died.dead = true;
        if (by?.(sent)) died.dead = true;
        return result;
      };
    },
  });
  const dying = new Proxy(base, { get: (target, property) => (property === "journal" ? journalHook : typeof target[property] === "function" ? target[property].bind(target) : target[property]) });
  const settled = async () => { let same = 0, seen = -1; await until(async () => { const now = await opened.server.runs.get("run-1"); same = ["ended", "failed", "stopped", "parked"].includes(now.state) && now.runner === null && seen === sent.length ? same + 1 : 0; seen = sent.length; return same > 8; }, "the run came to rest", 60_000); };
  const first = startRunner({ store: observed(dying, died), createLoop, name: "runner-a", ...STEADY });
  let last = first;
  t.after(async () => { await last.close(); await release(opened); });
  if (lost) {
    await until(async () => died.dead === true, "the turn ended on the record", 60_000);
    first.kill();
    assert.match((await opened.server.runs.get("run-1")).state, /^(running|parked)$/);
    await between?.(opened);
    opened.clock.skewMs += STEADY.leaseMs * 2;
    const released = Promise.withResolvers();
    last = startRunner({ store: observed(opened.runners[1], takeover), createLoop, name: "runner-b", onEvent: (event) => event.type === "released" && event.runId === "run-1" && released.resolve(), ...STEADY });
    if (after) await after(opened);
    else await within(released.promise, "runner-b released its claim", 60_000);
    await settled();
  } else {
    await after?.(opened);
    await settled();
  }
  const row = await opened.server.runs.get("run-1");
  const { entries } = await journalOf(row);
  const { view } = await runViewOverStore(opened.server, "run-1", { origin: "", serverSecrets: () => [], sealKey: undefined });
  const end = entries.findLast((entry) => entry.kind === KINDS.end)?.data;
  // Each claim's CLI asks its model through a port of its own, which some of its words name.
  const summary = row.summary?.replace(/127\.0\.0\.1:\d+/g, "127.0.0.1");
  return { state: row.state, outcome: end?.outcome, summary, cause: end?.cause, keySpent: end?.modelKeySpent?.said, status: view.status, answer: view.result?.final_answer ?? null, error: view.error?.message, cost: view.cost, usage: view.usage,
    sent: sent.map((one) => (one === CONTINUE_WORDS ? "GO ON" : one)), turnEnds: entries.filter((entry) => entry.kind === KINDS.turnEnd).map((entry) => entry.data.status), ends: entries.filter((entry) => entry.kind === KINDS.end).length,
    errorRows: entries.filter((entry) => entry.kind === "pi.assistant").length };
}

const failed = { status: "failed", error: "API Error: 500 the service gave no answer" };
const CASES = {
  "failed, half an answer": [{ say: "The first half", end: failed }],
  "failed, no text": [{ end: failed }],
  "failed with no words": [{ say: "The first half", end: { status: "failed" } }],
  "interrupted on its own": [{ say: "The first half", end: { status: "interrupted" } }],
  "failed, halted: its session reads it open": [{ say: "The first half", end: failed, halted: true }],
  "failed, halted, no text": [{ end: failed, halted: true }],
  "interrupted, its session reads it open": [{ say: "The first half", end: { status: "interrupted" }, halted: true }],
  "completed": [{ say: "Hello.", end: { status: "completed" } }],
  "completed, cut at the model's limit": [{ say: "Hello, and", end: { status: "completed", stopReason: "length", outputTokens: 10 } }],
  "the model login's limit": [{ say: "The first half", end: { status: "failed", error: "chatgpt_usage_limit_reached: your plan's limit is reached" } }],
};
for (const [name, turns] of Object.entries(CASES)) test(`taken over: ${name}`, async (t) => {
  const kept = await play(t, turns);
  const over = await play(t, turns, { lost: 1 });
  assert.deepEqual(over, kept);
});
test("taken over: a person's stop beats the turn's failure", async (t) => {
  const over = await play(t, CASES["failed, half an answer"], { lost: 1, between: (opened) => sendCommand(opened.server, "run-1", { kind: "stop" }) });
  assert.equal(over.state, "stopped");
});
test("taken over: no answer, then the go-on turn failed", async (t) => {
  const turns = [{ end: { status: "completed" } }, { end: failed }];
  const kept = await play(t, turns);
  const over = await play(t, turns, { lost: 2 });
  assert.deepEqual(over, kept);
});

for (const [name, end] of Object.entries({ failed, interrupted: { status: "interrupted" }, completed: { status: "completed" } })) test(`taken over: the job done, its end-of-run turn ${name}`, async (t) => {
  const turns = [{ say: "Hello.", end: { status: "completed" } }, { say: "a note", end }];
  const endOfRun = async (input) => { await input.ask("What did you learn?", { origin: "reflect", deadlineMs: 5_000 }); return undefined; };
  const kept = await play(t, turns, { endOfRun });
  const over = await play(t, turns, { endOfRun, lost: 1, by: (sent) => sent.length >= 2 });
  assert.equal(kept.state, "ended");
  assert.deepEqual({ ...over, sent: 0, turnEnds: 0 }, { ...kept, sent: 0, turnEnds: 0 });
});
for (const halted of [false, true]) for (const [name, end] of Object.entries({ failed, interrupted: { status: "interrupted" }, completed: { status: "completed" } })) if (!(halted && name === "completed")) test(`taken over: a message waits behind a turn that ${name}${halted ? ", read open" : ""}`, async (t) => {
  const turns = [{ say: "The first half", end, halted }, { say: "Hello.", end: { status: "completed" } }];
  const over = await play(t, turns, { lost: 1, between: (opened) => sendCommand(opened.server, "run-1", { kind: "steer", body: { text: "and one more thing", message_id: "m1" } }) });
  assert.deepEqual({ state: over.state, sent: over.sent }, { state: "ended", sent: ["Say hello.", "and one more thing"] });
});

// Beside each failed row, the same turn answered well: a good answer never reads as a failed one.
for (const [name, [turn]] of Object.entries(CASES)) if (turn.end.status === "failed") test(`taken over: ${name}: the same turn answered well`, async (t) => {
  const turns = [{ say: turn.say ?? "Hello.", end: { status: "completed" } }];
  const kept = await play(t, turns);
  const over = await play(t, turns, { lost: 1 });
  assert.deepEqual(over, kept);
  assert.deepEqual([over.state, over.status, over.sent.length, over.answer], ["ended", "completed", 1, turns[0].say]);
});

const steer = (opened) => sendCommand(opened.server, "run-1", { kind: "steer", body: { text: "and one more thing", message_id: "m1" } });
const stop = (opened) => sendCommand(opened.server, "run-1", { kind: "stop" });
const good = { say: "Hello.", end: { status: "completed" } };
const ENDS = { failed, interrupted: { status: "interrupted" }, completed: { status: "completed" } };

for (const halted of [false, true]) for (const [name, end] of Object.entries(ENDS)) test(`taken over: a person's stop waits, the turn ${name}${halted ? ", read open" : ""}`, async (t) => {
  const over = await play(t, [{ say: "The first half", end, halted }], { lost: 1, between: stop });
  assert.deepEqual([over.state, over.sent], ["stopped", ["Say hello."]]);
});

test("taken over: a completed turn whose session still reads open is recovered", async (t) => {
  const over = await play(t, [{ say: "The first half", end: { status: "completed" }, halted: true }, good], { lost: 1 });
  assert.deepEqual([over.state, over.sent], ["ended", ["Say hello.", "AGAIN"]]);
});

// A message sent while the turn ran, which no turn has taken: the next turn, with or without the loss.
const during = async (_io, opened) => {
  await steer(opened);
  await sleep(200);
};
for (const [name, end] of Object.entries(ENDS)) for (const halted of [false, true]) if (!(halted && name === "completed")) test(`taken over: a message sent during a turn that ${name}${halted ? ", read open" : ""}`, async (t) => {
  const turns = [{ say: "The first half", end, halted, run: during }, good];
  const kept = await play(t, turns);
  const over = await play(t, turns, { lost: 1 });
  assert.deepEqual(over, kept);
  assert.deepEqual(over.sent, ["Say hello.", "and one more thing"]);
});

test("taken over: lost inside a later turn, an earlier turn's failure is not its end", async (t) => {
  const hang = () => new Promise(() => {});
  const turns = [{ say: "The first half", end: failed, run: during }, { halted: true, run: hang }, good];
  // Lost once the second turn's message is on the record.
  const over = await play(t, turns, { lost: 1, when: (entry) => entry.kind === KINDS.message && entry.data.text === "and one more thing" });
  assert.deepEqual([over.state, over.status, over.error, over.sent, over.turnEnds], ["ended", "completed", undefined, ["Say hello.", "and one more thing", "AGAIN"], ["failed", "completed"]]);
});

test("taken over: refused at the cap, then the cap raised, the run goes on", async (t) => {
  const MODEL = { id: "stand-in-model", api: "openai-responses", price: { input: 10, output: 10 }, outputCeiling: 4_096 };
  const ask = async (io) => {
    try {
      for (let i = 0; i < 2; i += 1) {
        const ticket = await io.models.beforeRequest({ key: "root", label: "root", model: MODEL.id, turn: 1, maxTurns: null, spentUsd: 0, inFlight: [], inputTokensMax: 1_000, outputTokensAsked: 1_000, outputTokensLeast: 1_000 });
        await io.models.afterRequest({ input: 1_000, output: 1_000, cacheRead: 0, usd: 0.02 }, ticket);
      }
    } catch (error) {
      return { status: "failed", error: error.message };
    }
  };
  const run = async (lost) => {
    let capUsd = 0.03;
    const spec = () => () => ({
      cap: { get capUsd() { return capUsd; }, park: (refusal) => cap.parkOf(refusal, capUsd), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf },
      runCap: { capUsd: () => capUsd, modelOf: () => MODEL },
    });
    const after = async (opened) => {
      // Raised once no claim is still deciding on the refusal.
      await until(async () => { const row = await opened.server.runs.get("run-1"); return row.state === "parked" && (row.runner === null || lost); }, "the run parks at its cap", 60_000);
      await sleep(500);
      capUsd = 1;
      await sendCommand(opened.server, "run-1", { kind: "raise", body: { capUsd } });
      await until(async () => (await opened.server.runs.get("run-1")).state === "ended", "the raised run ends", 60_000);
    };
    return play(t, [{ say: "The first half", end: failed, run: ask }, good], { lost, spec, after });
  };
  const kept = await run(0);
  const over = await run(1);
  assert.deepEqual(over, kept);
  assert.equal(over.state, "ended");
});

test("taken over: a run that waits on a fresh model key still stops for it", async (t) => {
  const spec = () => () => ({ waitsOnSpentKey: true, modelKey: { everHeld: () => true } });
  const turns = [{ say: "The first half", end: failed, run: (io) => void io.models.keySpent("Budget has been exceeded") }];
  const kept = await play(t, turns, { spec });
  const over = await play(t, turns, { spec, lost: 1 });
  assert.deepEqual(over, kept);
  assert.deepEqual([over.state, over.keySpent, over.sent.length], ["stopped", "Budget has been exceeded", 1]);
});

// The usage could not be read afresh while the turn ran: the run pauses at the turn's end, and a message goes on with it.
for (const halted of [false, true]) for (const [where, when] of [
  ["before its pause", undefined],
  ["as it pauses", (entry) => entry.kind === "agentrun.phase" && entry.data.summary?.startsWith("Usage is stale")],
]) test(`taken over: a turn with stale usage${halted ? ", read open" : ""}, lost ${where}`, async (t) => {
  const turns = [{ say: "The first half", end: failed, halted, run: (io) => io.models.beforeRequest({ model: "m", inputTokens: 1 }).then(() => undefined, () => undefined) }, good];
  const run = async (lost) => {
    let stale = true;
    const spec = () => () => ({ runCap: { capUsd: () => undefined, modelOf: () => undefined, async turnBudget() {
      if (stale) throw Object.assign(new Error("no fresh cut"), { name: "UsageCutUnavailable" });
      return { spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0, guardUsd: 1000 };
    } } });
    let paused;
    const after = async (opened) => {
      paused = await until(async () => { const row = await opened.server.runs.get("run-1"); return row.state === "parked" && row; }, "the run pauses for fresh usage", 60_000);
      // A message wakes it: by then the runner that had it has let it go, or is lost.
      await sleep(300);
      stale = false;
      await steer(opened);
      await until(async () => (await opened.server.runs.get("run-1")).state === "ended", "the woken run ends", 60_000);
    };
    const end = await play(t, turns, { lost, when: lost ? when : undefined, spec, after });
    return [paused.summary, end];
  };
  assert.deepEqual(await run(1), await run(0));
});

// A client attached to the run stops a turn, and the runner is lost while the run holds for its clients.
for (const halted of [false, true]) for (const back of [true, false]) test(`taken over: a client's stop${halted ? ", read open" : ""}, lost while held, ${back ? "the client types on" : "nobody comes back"}`, async (t) => {
  const turns = [{ say: "The first half", end: { status: "interrupted" }, halted }, good];
  const run = async (lost) => {
    let here = true;
    const spec = () => () => ({ attached: { held: () => here, used: () => {} } });
    const entriesOfRun = async (opened) => (await journalRecords(opened.server.journal({ runId: "run-1", runner: "reader", epoch: (await opened.server.runs.get("run-1")).epoch, until: 0, from: "running" }), BACKGROUND_CONTEXT)).entries;
    const after = async (opened) => {
      await until(async () => (await entriesOfRun(opened)).some((entry) => entry.kind === HOLD_TURN), "the run holds", 60_000);
      await sleep(300);
      if (back) {
        await steer(opened);
        await until(async () => (await entriesOfRun(opened)).filter((entry) => entry.kind === KINDS.turnEnd).length === 2, "the client's turn", 60_000);
        await sleep(300);
      }
      here = false;
    };
    return play(t, turns, { lost, when: lost ? (entry) => entry.kind === HOLD_TURN : undefined, spec, after: lost && !back ? undefined : after, between: lost && !back ? () => void (here = false) : undefined });
  };
  const kept = await run(0);
  const over = await run(1);
  assert.deepEqual(over, kept);
  assert.deepEqual([over.state, over.sent.length], back ? ["ended", 2] : ["stopped", 1]);
});

// The pinned CLIs themselves against a scripted model, each claim's on a sessions folder of its own.
const skipOf = (problem, required) => (problem && process.env[required] !== "1" ? problem : false);
let noClaude;
try { verifyClaudeAgent({}); } catch (error) { noClaude = `${error.name}: ${error.message}`; }
const codexBinary = verifyCodexBinary(findCodex());
const SKIP = { claude: skipOf(noClaude, "AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY"), codex: skipOf(codexBinary instanceof Error ? codexBinary.message : undefined, "AGENTRUN_CODEX_REQUIRE_BINARY") };

const CLAUDE = { id: "claude-haiku-5-5", price: { input: 1, output: 5, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 8_192 };
const CODEX = { id: "gpt-5.5", api: "openai-responses", price: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 }, outputCeiling: 32_000 };
const stream = (events) => ({ status: 200, type: "text/event-stream", body: events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("") });
const refusal = (status, type) => ({ status, type: "application/json", body: JSON.stringify({ type: "error", error: { type, message: "refused by the test" } }) });
const messages = (text, reason) => stream([
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: CLAUDE.id, content: [], stop_reason: null, usage: { input_tokens: 1000, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }, { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 500 } }, { type: "message_stop" },
]);
const usage = { input_tokens: 1000, output_tokens: 500, total_tokens: 1500 };
const answer = { type: "message", id: "m_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Four.", annotations: [] }] };
const responses = stream([
  { type: "response.created", response: { id: "resp_1" } }, { type: "response.output_item.added", output_index: 0, item: { ...answer, content: [] } },
  { type: "response.output_text.delta", item_id: answer.id, output_index: 0, content_index: 0, delta: "Four." }, { type: "response.output_item.done", output_index: 0, item: answer },
  { type: "response.completed", response: { id: "resp_1", status: "completed", output: [answer], usage } },
]);
const filtered = stream([{ type: "response.created", response: { id: "resp_1" } }, { type: "response.incomplete", response: { id: "resp_1", status: "incomplete", incomplete_details: { reason: "content_filter" }, usage } }]);

/** A folder for one claim's session files, gone after the test. */
function folders(t) {
  const made = [];
  t.after(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
  return () => (made.push(mkdtempSync(join(tmpdir(), "taken-over-"))), made.at(-1));
}
const priced = (model) => (_id, used) => (used.input * model.price.input + used.output * model.price.output) / 1e6;
/** The reply to the next request: one for all, or each in turn, the last for the rest. */
const replyTo = (reply, sent) => [reply].flat()[Math.min(sent.length, [reply].flat().length - 1)];
/** One given as a function is made when its request comes. */
const made = async (one) => (typeof one === "function" ? one() : one);
/** Claude Code on a key, or on a login's token (`login`, made for each run). Each model request is counted in `sent`, and
 *  its body given to `asked`. */
const claude = (reply, login, asked) => async (t, sent) => {
  const server = createServer((req, res) => {
    const body = [];
    req.on("data", (part) => body.push(part));
    req.on("end", async () => {
      if (req.method !== "POST" || !req.url.startsWith("/v1/messages")) return void res.writeHead(404).end();
      if (req.url.includes("count_tokens")) return void res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":10}');
      const next = replyTo(reply, sent);
      sent.push("request");
      asked?.push(Buffer.concat(body).toString());
      const one = await made(next);
      res.writeHead(one.status, { "content-type": one.type }).end(one.body);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))));
  const url = `http://127.0.0.1:${server.address().port}`;
  const folder = folders(t);
  const signIn = login?.();
  return () => ({
    adapter: claudeAgentAdapter({ model: CLAUDE.id, sessionsDir: folder(), price: priced(CLAUDE), ...(signIn ? { login: { testBaseUrl: url, ...signIn } } : { provider: { origin: url, credential: () => "not-a-secret-key" } }) }),
    runCap: { capUsd: () => undefined, modelOf: () => CLAUDE },
  });
};
const codex = (reply, asked) => async (t, sent) => {
  const folder = folders(t);
  const fetch = async (url, init) => {
    const next = replyTo(reply, sent);
    sent.push("request");
    asked?.push(await new Request(url, init).text());
    const one = await made(next);
    return new Response(one.body, { status: one.status, headers: { "content-type": one.type } });
  };
  return () => ({
    adapter: codexAdapter({ model: CODEX.id, sessionsDir: folder(), price: priced(CODEX), fetch, provider: { origin: "https://provider.invalid", credential: () => "not-a-secret-key" } }),
    runCap: { capUsd: () => undefined, modelOf: () => CODEX },
  });
};
const TOKEN = "not-a-secret-login";
/** A login whose provider refuses its token, with no newer one there. */
const noNewer = () => ({ token: async () => TOKEN, refused: async () => {} });
/** A host's login that answers the ask after a refusal in its own words. */
const hostRefuses = () => {
  let refused = false;
  return {
    token: async () => {
      if (!refused) return TOKEN;
      refused = false;
      throw new Error("model_login_token_refused: the sign-in was refused");
    },
    refused: async () => void (refused = true),
  };
};
for (const [program, name, spec, expected] of [
  ["claude", "an answer", claude(messages("Four.", "end_turn")), "ended"],
  ["claude", "a content-filter stop", claude(messages("Half", "refusal")), "failed"],
  ["claude", "a refused key", claude(refusal(401, "authentication_error")), "failed"],
  ["claude", "a lost sign-in", claude(refusal(401, "authentication_error"), noNewer), "failed"],
  ["claude", "a host's refused sign-in", claude(refusal(401, "authentication_error"), hostRefuses), "stopped"],
  ["codex", "an answer", codex(responses), "ended"],
  ["codex", "a content-filter stop", codex(filtered), "failed"],
  ["codex", "a 400", codex(refusal(400, "invalid_request_error")), "failed"],
  ["codex", "a 401", codex(refusal(401, "authentication_error")), "failed"],
]) test(`taken over, ${program}: ${name}`, { skip: SKIP[program], timeout: 200_000 }, async (t) => {
  const kept = await play(t, [], { spec });
  const over = await play(t, [], { spec, lost: 1 });
  // The same requests as the run with no loss (its CLI's own retries among them), so none of the claim that took it over.
  assert.deepEqual(over, kept);
  assert.equal(over.state, expected);
  // An answered and a filtered turn are priced: sent once, at what the first runner's request used.
  if (name === "an answer" || name === "a content-filter stop") assert.deepEqual([over.sent.length, over.cost.usd > 0, over.cost.tokens.requests], [1, true, 1]);
});

// Their adapters take a message into a turn under way. One no turn took is the next turn, never put into the ended one.
for (const [program, name, spec, answered] of [
  ["claude", "a content-filter stop", (asked) => claude([messages("Half", "refusal"), messages("Five.", "end_turn")], undefined, asked), "Five."],
  ["codex", "a content-filter stop", (asked) => codex([filtered, responses], asked), "Four."],
  ["codex", "a 400", (asked) => codex([refusal(400, "invalid_request_error"), responses], asked), "Four."],
]) test(`taken over, ${program}: a message waits behind ${name}`, { skip: SKIP[program], timeout: 200_000 }, async (t) => {
  const asked = [];
  const over = await play(t, [], { spec: spec(asked), lost: 1, between: steer });
  assert.deepEqual([over.state, over.status, over.answer, over.sent.length], ["ended", "completed", answered, 2]);
  // The ended turn is told as ended: the message's request has the message, and no word of a turn that was cut off.
  assert.deepEqual([asked[1].includes("and one more thing"), asked[1].includes("[Recovery]")], [true, false]);
});

// No runner is lost below: a message sent while a model request is in flight, whose turn then fails.
const WORDS = "and one more thing";
/** Runs `replies`, the message sent while the first request waits for its reply. */
async function steeredRun(t, program, replies, spec, lost = 0) {
  const [asked, running] = [[], Promise.withResolvers()];
  let store;
  const first = async () => {
    store = (await running.promise).server;
    await steer({ server: store });
    // Long enough for the runner to hand it to the CLI.
    await sleep(1_000);
    return replies[0];
  };
  const own = (program === "claude" ? claude([first, ...replies.slice(1)], undefined, asked) : codex([first, ...replies.slice(1)], asked));
  // With `lost`, the store is known before the run starts playing: the runner that takes over is never asked for it first.
  const over = await play(t, [], { spec: spec ? spec(own) : own, lost, opened: (opened) => running.resolve(opened), after: (opened) => running.resolve(opened) });
  const message = (await store.commands("run-1", 0)).find((one) => one.kind === "steer");
  // How often each request holds the message.
  const rows = () => timelineOverStore(store, "run-1", { origin: "", serverSecrets: () => [], sealKey: undefined });
  return { ...over, message, rows, held: asked.map((body) => body.split(WORDS).length - 1) };
}
const halfFiltered = { claude: messages("Half", "refusal"), codex: filtered };
const good2 = { claude: messages("Five.", "end_turn"), codex: responses };
/** A call of a tool neither CLI has: its error goes back to the model, with the message sent meanwhile. */
const toolCall = {
  claude: stream([
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: CLAUDE.id, content: [], stop_reason: null, usage: { input_tokens: 1000, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "no_such_tool", input: {} } }, { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 500 } }, { type: "message_stop" },
  ]),
  codex: stream([
    { type: "response.created", response: { id: "resp_1" } },
    { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "no_such_tool", arguments: "{}" } },
    { type: "response.completed", response: { id: "resp_1", status: "completed", output: [], usage } },
  ]),
};
/** The same call again, under ids of its own. */
const again = (reply) => ({ ...reply, body: reply.body.replace(/(toolu|call|fc|resp|msg)_1\b/g, "$1_2") });
const later = (reply) => async () => (await sleep(1_000), reply);
const costly = {
  claude: stream([
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: CLAUDE.id, content: [], stop_reason: null, usage: { input_tokens: 1000, output_tokens: 1 } } },
    { type: "message_delta", delta: { stop_reason: "refusal", stop_sequence: null }, usage: { output_tokens: 1_000_000 } }, { type: "message_stop" },
  ]),
  codex: stream([{ type: "response.created", response: { id: "resp_1" } }, { type: "response.incomplete", response: { id: "resp_1", status: "incomplete", incomplete_details: { reason: "content_filter" }, usage: { input_tokens: 1000, output_tokens: 1_000_000, total_tokens: 1_001_000 } } }]),
};
for (const [program, answered] of [["claude", "Five."], ["codex", "Four."]]) {
  const options = { skip: SKIP[program], timeout: 200_000 };
  test(`${program}: a message sent during a turn a content filter ends is the run's next turn`, options, async (t) => {
    const over = await steeredRun(t, program, [halfFiltered[program], good2[program]]);
    assert.deepEqual([over.state, over.status, over.answer, over.turnEnds.at(-1), over.ends], ["ended", "completed", answered, "completed", 1]);
    assert.deepEqual([over.held, over.message.takenAt != null, over.message.refused ?? null], [[0, 1], true, null]);
  });
  test(`${program}: the runner lost after the failed turn's end, the message handed over and unread: answered once`, options, async (t) => {
    const over = await steeredRun(t, program, [halfFiltered[program], good2[program]], undefined, 1);
    assert.deepEqual([over.state, over.status, over.answer, over.held, over.message.takenAt != null, over.message.refused ?? null], ["ended", "completed", answered, [0, 1], true, null]);
  });
  test(`${program}: a message's own turn fails too, with nothing waiting: the run ends failed`, options, async (t) => {
    const over = await steeredRun(t, program, [halfFiltered[program], halfFiltered[program]]);
    assert.deepEqual([over.state, over.held, over.message.refused ?? null], ["failed", [0, 1], null]);
  });
  test(`${program}: a message the model read before its turn failed is not sent again`, options, async (t) => {
    // The message's request is answered (another call), and the one after it fails.
    // As slow as a model: Claude Code, ended at once on a filter stop, has written what it read by then.
    const over = await steeredRun(t, program, [toolCall[program], later(again(toolCall[program])), later(halfFiltered[program]), good2[program]]);
    assert.deepEqual([over.state, over.held, over.message.takenAt != null, over.message.refused ?? null], ["failed", [0, 1, 1], true, null]);
  });
  // Codex writes a message into its history before it asks the model with it. Claude Code writes it moments after, and is ended
  // at once on a filter stop: where it had not written the message, that is the run's next turn; where it had, the run ends as
  // that turn did. Either way it is asked once more or not at all, never lost beside a run that ends well.
  test(`${program}: a message whose first request fails is ${program === "claude" ? "the run's next turn, unless Claude Code had written it down" : "on the thread, not sent again"}`, options, async (t) => {
    const over = await steeredRun(t, program, [toolCall[program], halfFiltered[program], good2[program]]);
    assert.deepEqual([over.state, over.held, over.message.takenAt != null, over.message.refused ?? null], program === "claude" && over.state === "ended" ? ["ended", [0, 1, 1], true, null] : ["failed", [0, 1], true, null]);
  });
  test(`${program}: no message waits behind a turn a content filter ends: the run ends failed`, options, async (t) => {
    const over = await play(t, [], { spec: program === "claude" ? claude(halfFiltered.claude) : codex(halfFiltered.codex) });
    assert.deepEqual([over.state, over.sent.length], ["failed", 1]);
  });
  test(`${program}: a turn over the run's cap ends the run in the cap's words, a message waiting or not`, options, async (t) => {
    const capped = (own) => async (...given) => {
      const fields = await own(...given);
      const rule = { capUsd: 1, park: (refusal) => cap.parkOf(refusal, 1), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf };
      return () => ({ ...fields(), cap: rule, runCap: { capUsd: () => 1, modelOf: () => (program === "claude" ? CLAUDE : CODEX) } });
    };
    const over = await steeredRun(t, program, [costly[program], good2[program]], capped);
    assert.deepEqual([over.state, over.cause, over.sent.length], ["failed", "limit", 1]);
    assert.match(over.summary, /cap/);
  });
}

test("claude: the timeline says which message a refused request left unanswered, before the next one's answer", { skip: SKIP.claude, timeout: 200_000 }, async (t) => {
  // Claude Code asks a refused request again by itself: the turn fails once its fourth try is refused too.
  const refused = refusal(400, "invalid_request_error");
  const over = await steeredRun(t, "claude", [refused, refused, refused, refused, good2.claude]);
  assert.deepEqual([over.state, over.answer, over.sent.length], ["ended", "Five.", 5]);
  const rows = await over.rows();
  const said = rows.map((row) => row.text ?? row.summary ?? "");
  const lines = said.filter((words) => words.startsWith("This message was not answered"));
  assert.equal(lines.length, 1, JSON.stringify(said));
  assert.match(lines[0], /^This message was not answered: API Error: 400 .*refused by the test.* The run goes on with the next one\.$/);
  const at = (words) => said.findIndex((one) => one.includes(words));
  assert.ok(at("Say hello.") < at(lines[0]) && at(lines[0]) < at("Five.") && at(WORDS) < at("Five."), JSON.stringify(said));
});
