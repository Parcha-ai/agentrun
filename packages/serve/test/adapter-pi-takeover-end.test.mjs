// A pi run taken over by another runner ends as its last turn ended, for every input kind (silent continue, output
// retry, output-limit continuation, ended background process, client message id, command id) and for an end-of-run
// step. Each row runs with no runner loss and with the first runner lost as it writes the run's end, comparing status,
// end words, model requests, cost and usage.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { backgroundWatched, createRegistry } from "@parcha/agentrun-kernel/kernel";
import { closeOpenSessions, MODEL, openSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { cap } from "./adapter-pi-cap-support.mjs";
import { queue, STEADY_LEASE, stores, until, within } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop, hostLifecycle } = await import("../dist/runner/adapter-loop.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { HOLD_TURN, KINDS } = await import("../dist/runner/journal-kinds.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { runUsageOverStore } = await import("../dist/run-usage.js");
const { computeMeter } = await import("../dist/compute-cost.js");
const { runViewOverStore } = await import("../dist/store-view.js");

after(closeOpenSessions);

const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
const PRICED = Object.freeze({ id: MODEL, api: "anthropic-messages", price: { input: 0, output: 100, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 16_384 });
const ANSWER_USD = 0.002;
const CLIENT_ID = "11111111-2222-4333-8444-555555555555";
const eight = (n) => Math.round((n ?? 0) * 1e8) / 1e8;

/** Wrap a `piAdapter` so any session left open by `runner.kill()` is closed in `after(closeOpenSessions)`. */
function trackedPi(options) {
  const adapter = piAdapter(options);
  return {
    ...adapter,
    open: async (spec, io) => {
      const session = await adapter.open(spec, io);
      const close = session.close.bind(session);
      session.close = async () => {
        openSessions.delete(session);
        await close();
      };
      openSessions.add(session);
      return session;
    },
  };
}

const upstreamRefusal = () =>
  new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "refused upstream" } }), {
    status: 400,
    headers: { "content-type": "application/json" },
  });

/** A scripted origin where a step with `{ fail: true }` returns an upstream 400 error, and `{ stall: true }` streams
 *  partial text then waits for abort. */
function originOf(script, requests = []) {
  const base = scriptedOrigin(script, requests);
  const streamed = new Map();
  const fetch = async (url, init = {}) => {
    const body = JSON.parse(String(init.body ?? "{}"));
    const step = (body.messages ?? []).filter((m) => m.role === "assistant").length;
    const next = script[step];
    if (next?.fail) {
      requests.push(body);
      return upstreamRefusal();
    }
    if (next?.stall) {
      requests.push(body);
      const notify = streamed.get(step);
      const enc = new TextEncoder();
      const frame = (e) => enc.encode(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(frame({ type: "message_start", message: { id: `msg_${step}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 1 } } }));
          controller.enqueue(frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
          controller.enqueue(frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Half of one.md" } }));
          notify?.();
          const abort = () => controller.error(Object.assign(new Error("aborted"), { name: "AbortError" }));
          if (init.signal?.aborted) abort();
          else init.signal?.addEventListener("abort", abort, { once: true });
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return base(url, init);
  };
  const waitStreamed = (step) => new Promise((resolve) => streamed.set(step, resolve));
  return { fetch, waitStreamed };
}

/** A journal whose first commit of `agentrun.end` (while `armed()`) is dropped and kills the runner. */
const lostAtEnd = (journal, lose, armed = () => true) => {
  let done = false;
  return new Proxy(journal, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key !== "commit") return value.bind(target);
      return async (batches, ...rest) => {
        if (done || !armed() || !batches.flat().some((w) => w.type === "entry" && w.value?.kind === KINDS.end)) {
          return value.call(target, batches, ...rest);
        }
        done = true;
        lose();
        throw new Error("runner lost at end commit");
      };
    },
  });
};

/** Read status, end words, model requests, cost, usage, end count, and final text for a run. */
async function readOutcome(server, requests, runId = "run-1") {
  const row = await server.runs.get(runId);
  const { view } = await runViewOverStore(server, runId, { origin: "https://run.test", serverSecrets: () => [], sealKey: undefined });
  const usage = await runUsageOverStore(server, runId);
  const tokens = (usage?.lines ?? []).find((line) => line.meter === "tokens");
  const { entries } = await journalRecords(server.readJournal(runId), ctx);
  const ends = entries.filter((entry) => entry.kind === KINDS.end).length;
  return {
    state: row.state,
    status: view.status,
    words: row.summary,
    requests: requests.length,
    cost: eight(usage?.total?.usd ?? 0),
    usage: tokens
      ? {
          requests: tokens.requests,
          stopped: tokens.stopped_requests ?? 0,
          stoppedUsd: eight(tokens.stopped_usd ?? 0),
          usd: eight(tokens.usd ?? 0),
        }
      : null,
    ends,
    answer: view.result?.final_answer ?? null,
    ...(view.result?.output !== undefined && view.result?.output !== null ? { output: view.result.output } : {}),
  };
}

/** Run a pi scenario with no loss and with takeover at `agentrun.end`, returning both outcomes. */
async function runPair(t, label, runOne) {
  const noLoss = await runOne(t, false);
  const takenOver = await runOne(t, true);
  t.diagnostic(`${label} noLoss=${JSON.stringify(noLoss)}`);
  t.diagnostic(`${label} takenOver=${JSON.stringify(takenOver)}`);
  return { noLoss, takenOver };
}

/** Minimal single-or-takeover runner harness for straightforward scripted runs (rows 1, 2, 3). */
async function simpleRun(t, lost, { script, outputSchema }) {
  const opened = await stores({ runners: 2 });
  const { server, runners: [one, two] } = opened;
  await queue(server, "run-1");
  const requests = [];
  const { fetch } = originOf(script, requests);
  const base = piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch, price: () => ANSWER_USD });
  const spec = (claim, run) => ({
    ...base(claim, run),
    ...(outputSchema ? { outputSchema } : {}),
    runCap: { capUsd: () => 5, modelOf: () => PRICED },
  });
  const inner = createAdapterLoop(spec);
  let r1, r2;
  const lose = () => {
    r1.kill();
    opened.clock.skewMs += 120_000;
    r2 = startRunner({ store: two, createLoop: inner, name: "runner-b", ...TIMING });
  };
  r1 = startRunner({
    store: one,
    createLoop: lost ? (deps) => inner({ ...deps, journal: (claim) => lostAtEnd(deps.journal(claim), lose) }) : inner,
    name: "runner-a",
    ...TIMING,
  });
  t.after(async () => {
    if (!lost) await r1?.close().catch(() => {});
    await r2?.close().catch(() => {});
  });
  await until(async () => {
    const row = await server.runs.get("run-1");
    return ["ended", "failed", "stopped"].includes(row.state) && row.runner === null;
  }, "run end", 20_000);
  return readOutcome(server, requests);
}

// Row 1 & Row 7/1: "go on" (agentrun:continue) after a thinking-only turn.
for (const fails of [true, false]) {
  test(`row ${fails ? "1" : "7/1"}: silent continue turn ${fails ? "fails" : "answered well"}`, async (t) => {
    const script = [{ thinking: "considering..." }, fails ? { fail: true } : { say: "Final answer after thinking." }];
    const { noLoss, takenOver } = await runPair(t, `row-${fails ? "1" : "7-1"}`, (t, lost) => simpleRun(t, lost, { script }));
    assert.deepEqual(takenOver, noLoss);
    assert.equal(takenOver.status, fails ? "failed" : "completed");
    assert.equal(takenOver.ends, 1);
  });
}

// Row 2 & Row 7/2: output retry (agentrun:output-retry) after an answer misses outputSchema.
for (const fails of [true, false]) {
  test(`row ${fails ? "2" : "7/2"}: output retry turn ${fails ? "fails" : "answered well"}`, async (t) => {
    const outputSchema = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };
    const script = [{ say: "Not valid json." }, fails ? { fail: true } : { say: '```json\n{"ok":true}\n```' }];
    const { noLoss, takenOver } = await runPair(t, `row-${fails ? "2" : "7-2"}`, (t, lost) => simpleRun(t, lost, { script, outputSchema }));
    assert.deepEqual(takenOver, noLoss);
    assert.equal(takenOver.status, fails ? "failed" : "completed");
    assert.equal(takenOver.ends, 1);
  });
}

// Row 3 & Row 7/3: output-limit continue (agentrun:output-continue:1) with part of an answer already there.
for (const fails of [true, false]) {
  test(`row ${fails ? "3" : "7/3"}: output-limit continue turn ${fails ? "fails" : "answered well"}`, async (t) => {
    const script = [{ say: "Part one of the answer.", cut: true }, fails ? { fail: true } : { say: " Part two of the answer." }];
    const { noLoss, takenOver } = await runPair(t, `row-${fails ? "3" : "7-3"}`, (t, lost) => simpleRun(t, lost, { script }));
    assert.deepEqual(takenOver, noLoss);
    assert.equal(takenOver.status, fails ? "failed" : "completed");
    assert.equal(takenOver.ends, 1);
  });
}

// Row 4 & Row 7/4: turn on an ended background process (agentrun:background-ended:...) after a good answer.
function backgroundComputer() {
  const procs = [];
  const state = { procs };
  const processes = {
    async list() {
      return procs.map(({ log, ...info }) => info);
    },
    async read(handle, { offset, maxBytes }) {
      const log = Buffer.from(procs.find((p) => p.handle === handle).log);
      return { data: new Uint8Array(log.subarray(offset, offset + maxBytes)), size: log.length, capped: false };
    },
    async signal() { return {}; },
    async start({ argv }) {
      procs.push({ handle: `h${argv[4]}`, argv, running: true, exitCode: null, signal: null, startedAt: Date.now() - 65_000, pty: false, log: "" });
      return { handle: `h${argv[4]}`, pid: 1 };
    },
  };
  state.hands = { maxExecS: 600, processes, stat: async () => undefined };
  state.end = (id, exitCode, log) => Object.assign(procs.find((p) => p.argv[4] === id), { running: false, exitCode, endedAt: Date.now(), log });
  return state;
}

const bgRegistry = createRegistry({
  maxExecS: 600,
  shell: "computer",
  executors: Object.fromEntries(["read", "write", "edit", "bash"].map((n) => [n, async () => ({ text: "" })])),
});

for (const fails of [true, false]) {
  test(`row ${fails ? "4" : "7/4"}: background-ended turn ${fails ? "fails" : "answered well"} after a good answer`, async (t) => {
    const runBg = async (t, lost) => {
      const opened = await stores({ runners: 2 });
      const { server, runners: [one, two] } = opened;
      await queue(server, "run-1");
      const box = backgroundComputer();
      const requests = [];
      const script = [
        { call: "bash_background", args: { command: "echo hi" } },
        { say: "Started the background job." },
        fails ? { fail: true } : { say: "The background job finished." },
      ];
      const { fetch } = originOf(script, requests);
      const tools = ["bash_background", "bash_output"].map((name) => ({
        name,
        description: name,
        replay: "never",
        inputSchema: { type: "object", properties: { command: { type: "string" }, id: { type: "string" } } },
        call: async (args) => ({ text: (await bgRegistry.invoke(name, args, { hands: box.hands })).text }),
      }));
      let holds = 0;
      const spec = (_claim, run) => ({
        adapter: trackedPi({ redact: heldRedactor((x) => x), run, model: MODEL, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret-x" }, fetch, price: () => ANSWER_USD }),
        session: { key: "root", label: "root", system: ["Follow the script."], tools, context: "fresh" },
        input: "Run the background command.",
        hooks: quiet,
        gate: () => "allow",
        runCap: { capUsd: () => 5, modelOf: () => PRICED },
        attached: { held: () => backgroundWatched(box.hands), used: () => { holds += 1; }, promised: () => {} },
        hands: box.hands,
        backgroundLookMs: 20,
      });
      const inner = createAdapterLoop(spec);
      let r1, r2;
      const lose = () => {
        r1.kill();
        opened.clock.skewMs += 120_000;
        r2 = startRunner({ store: two, createLoop: inner, name: "runner-b", ...TIMING });
      };
      r1 = startRunner({
        store: one,
        createLoop: lost ? (deps) => inner({ ...deps, journal: (claim) => lostAtEnd(deps.journal(claim), lose) }) : inner,
        name: "runner-a",
        ...TIMING,
      });
      t.after(async () => {
        if (!lost) await r1?.close().catch(() => {});
        await r2?.close().catch(() => {});
      });
      await until(() => holds >= 1 && box.procs.length === 1, "holding for background process", 15_000);
      box.end("1", 0, "hi\n");
      await until(async () => {
        const row = await server.runs.get("run-1");
        return ["ended", "failed", "stopped"].includes(row.state) && row.runner === null;
      }, "run end after background ended", 20_000);
      return readOutcome(server, requests);
    };
    const { noLoss, takenOver } = await runPair(t, `row-${fails ? "4" : "7-4"}`, runBg);
    assert.deepEqual(takenOver, noLoss);
    assert.equal(takenOver.status, fails ? "failed" : "completed");
    assert.equal(takenOver.ends, 1);
  });
}

// Row 5 & Row 7/5: terminal's message under its own id (CLIENT_ID).
for (const fails of [true, false]) {
  test(`row ${fails ? "5" : "7/5"}: client message under its own id ${fails ? "fails" : "answered well"}`, async (t) => {
    const runClientMsg = async (t, lost) => {
      const opened = await stores({ runners: 2 });
      const { server, runners: [one, two] } = opened;
      await queue(server, "run-1");
      const requests = [];
      const script = [{ say: "First answer." }, fails ? { fail: true } : { say: "Client follow-up answered." }];
      const { fetch } = originOf(script, requests);
      let held = true;
      let holds = 0;
      const spec = (_claim, run) => ({
        adapter: trackedPi({ redact: heldRedactor((x) => x), run, model: MODEL, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret-x" }, fetch, price: () => ANSWER_USD }),
        session: { key: "root", label: "root", system: ["Follow the script."], tools: [], context: "fresh" },
        input: "First prompt.",
        hooks: quiet,
        gate: () => "allow",
        runCap: { capUsd: () => 5, modelOf: () => PRICED },
        attached: { held: () => held, used: () => { holds += 1; } },
      });
      const inner = createAdapterLoop(spec);
      let r1, r2;
      let killed = false;
      const lose = () => {
        killed = true;
        r1.kill();
        opened.clock.skewMs += 120_000;
        r2 = startRunner({ store: two, createLoop: inner, name: "runner-b", ...TIMING });
      };
      r1 = startRunner({
        store: one,
        createLoop: lost ? (deps) => inner({ ...deps, journal: (claim) => lostAtEnd(deps.journal(claim), lose) }) : inner,
        name: "runner-a",
        ...TIMING,
      });
      t.after(async () => {
        if (!killed) await r1?.close().catch(() => {});
        await r2?.close().catch(() => {});
      });
      await until(() => holds >= 1, "first hold", 15_000);
      await sendCommand(server, "run-1", { kind: "steer", body: { text: "Client follow-up.", message_id: CLIENT_ID } });
      if (!fails) {
        await until(() => holds >= 2, "second hold after client answer", 15_000);
        held = false;
      } else if (lost) {
        // If a broken takeover treats the failed turn as completed and holds for clients, release so it finishes.
        await until(async () => {
          const row = await server.runs.get("run-1");
          if (killed && holds >= 2) held = false;
          return ["ended", "failed", "stopped"].includes(row.state) && row.runner === null;
        }, "run end", 20_000);
      }
      await until(async () => {
        const row = await server.runs.get("run-1");
        return ["ended", "failed", "stopped"].includes(row.state) && row.runner === null;
      }, "run end", 20_000);
      return readOutcome(server, requests);
    };
    const { noLoss, takenOver } = await runPair(t, `row-${fails ? "5" : "7-5"}`, runClientMsg);
    assert.deepEqual(takenOver, noLoss);
    assert.equal(takenOver.status, fails ? "failed" : "completed");
    assert.equal(takenOver.ends, 1);
  });
}

// Row 6: attached client stops a turn under its own message id -> interrupted, the run holds for its clients.
test("row 6: attached client stops a turn under its own message id: interrupted, holds for clients", async (t) => {
  const runStoppedClient = async (t, lost) => {
    const opened = await stores({ runners: 2 });
    const { server, runners: [one, two] } = opened;
    await queue(server, "run-1");
    const requests = [];
    const script = [{ say: "First answer." }, { stall: true }];
    const origin = originOf(script, requests);
    const secondStreamed = origin.waitStreamed(1);
    let held = true;
    let holds = 0;
    let secondHeldChecks = 0;
    let session1;
    const specFor = (isFirst) => (_claim, run) => {
      const adapter = trackedPi({ redact: heldRedactor((x) => x), run, model: MODEL, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret-x" }, fetch: origin.fetch, price: () => ANSWER_USD });
      return {
        adapter: {
          ...adapter,
          open: async (s, io) => {
            const sess = await adapter.open(s, io);
            if (isFirst) session1 = sess;
            return sess;
          },
        },
        session: { key: "root", label: "root", system: ["Follow the script."], tools: [], context: "fresh" },
        input: "First prompt.",
        hooks: quiet,
        gate: () => "allow",
        runCap: { capUsd: () => 5, modelOf: () => PRICED },
        attached: {
          held: () => {
            if (!isFirst) secondHeldChecks += 1;
            return held;
          },
          used: () => { holds += 1; },
        },
      };
    };
    const r1 = startRunner({ store: one, createLoop: createAdapterLoop(specFor(true)), name: "runner-a", ...TIMING });
    let r2;
    let killed = false;
    t.after(async () => {
      held = false;
      if (!killed) await r1?.close().catch(() => {});
      await r2?.close().catch(() => {});
    });
    await until(() => holds >= 1, "first hold", 15_000);
    await sendCommand(server, "run-1", { kind: "steer", body: { text: "Slow client turn.", message_id: CLIENT_ID } });
    await secondStreamed;
    await session1.interrupt();
    await until(() => holds >= 2, "hold after interrupted client turn", 15_000);
    let heldOnSecond = true;
    if (lost) {
      killed = true;
      r1.kill();
      opened.clock.skewMs += 120_000;
      r2 = startRunner({ store: two, createLoop: createAdapterLoop(specFor(false)), name: "runner-b", ...TIMING });
      await until(async () => {
        const row = await server.runs.get("run-1");
        return secondHeldChecks >= 2 || (["ended", "failed", "stopped"].includes(row.state) && row.runner === null);
      }, "second runner holds or ends", 15_000);
      heldOnSecond = secondHeldChecks >= 2;
    }
    held = false;
    await until(async () => {
      const row = await server.runs.get("run-1");
      return ["ended", "failed", "stopped"].includes(row.state) && row.runner === null;
    }, "run end", 20_000);
    return { heldOnSecond, ...(await readOutcome(server, requests)) };
  };
  const { noLoss, takenOver } = await runPair(t, "row-6", runStoppedClient);
  assert.equal(takenOver.heldOnSecond, true, "second runner holds for attached clients");
  assert.deepEqual(takenOver, noLoss);
  assert.equal(takenOver.status, "input_required");
  assert.equal(takenOver.ends, 1);
});

// Row 8: job is done and runner is lost during its end-of-run turn -> the job's end stands.
test("row 8: job is done and runner is lost during its end-of-run turn: the job's end stands", async (t) => {
  const runEndOfRun = async (t, lost) => {
    const opened = await stores({ runners: 2 });
    const { server, runners: [one, two] } = opened;
    await queue(server, "run-1");
    const requests = [];
    const script = [{ say: "The job answer." }, { say: "A reflection note." }, { say: "A second reflection note." }];
    const { fetch } = originOf(script, requests);
    let asked;
    const firstAsked = new Promise((r) => (asked = r));
    const base = piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch, price: () => ANSWER_USD });
    const endOfRunFirst = async (input) => {
      await input.ask("What did you learn?", { origin: "reflect", deadlineMs: 10_000 });
      if (lost) {
        asked();
        await new Promise((r) => input.signal.addEventListener("abort", r, { once: true }));
        throw new Error("aborted");
      }
    };
    const endOfRunSecond = async (input) => {
      await input.ask("What did you learn?", { origin: "reflect", deadlineMs: 10_000 });
    };
    const specFor = (endOfRun) => (claim, run) => ({
      ...base(claim, run),
      agentId: "agent-1",
      endOfRun,
      runCap: { capUsd: () => 5, modelOf: () => PRICED },
    });
    const r1 = startRunner({ store: one, createLoop: createAdapterLoop(specFor(endOfRunFirst)), name: "runner-a", ...TIMING });
    let r2;
    let killed = false;
    t.after(async () => {
      if (!killed) await r1?.close().catch(() => {});
      await r2?.close().catch(() => {});
    });
    if (lost) {
      await firstAsked;
      killed = true;
      r1.kill();
      opened.clock.skewMs += 120_000;
      r2 = startRunner({ store: two, createLoop: createAdapterLoop(specFor(endOfRunSecond)), name: "runner-b", ...TIMING });
    }
    await until(async () => {
      const row = await server.runs.get("run-1");
      return ["ended", "failed", "stopped"].includes(row.state) && row.runner === null;
    }, "run end after endOfRun", 20_000);
    return readOutcome(server, requests);
  };
  const { noLoss, takenOver } = await runPair(t, "row-8", runEndOfRun);
  assert.deepEqual(takenOver, noLoss);
  assert.equal(takenOver.status, "completed");
  assert.equal(takenOver.answer, "The job answer.");
  assert.equal(takenOver.ends, 1);
});

// Row 9: command id (agentrun:command:*), failed and answered -> as today.
for (const fails of [true, false]) {
  test(`row 9 (${fails ? "failed" : "answered"}): command id turn`, async (t) => {
    const runCommand = async (t, lost) => {
      const opened = await stores({ runners: 2 });
      const { server, runners: [one, two] } = opened;
      await queue(server, "run-1");
      const requests = [];
      const script = [{ say: "First answer." }, fails ? { fail: true } : { say: "Command answered." }];
      const { fetch } = originOf(script, requests);
      const base = piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch, price: () => ANSWER_USD });
      const spec = (claim, run) => ({ ...base(claim, run), runCap: { capUsd: () => 5, modelOf: () => PRICED } });
      const inner = createAdapterLoop(spec);
      let armed = false;
      let r1, r2;
      const lose = () => {
        r1.kill();
        opened.clock.skewMs += 120_000;
        r2 = startRunner({ store: two, createLoop: inner, name: "runner-b", ...TIMING });
      };
      r1 = startRunner({
        store: one,
        createLoop: lost ? (deps) => inner({ ...deps, journal: (claim) => lostAtEnd(deps.journal(claim), lose, () => armed) }) : inner,
        name: "runner-a",
        ...TIMING,
      });
      t.after(async () => {
        if (!lost) await r1?.close().catch(() => {});
        await r2?.close().catch(() => {});
      });
      await until(async () => {
        const row = await server.runs.get("run-1");
        return row.state === "ended" && row.runner === null;
      }, "first answer", 15_000);
      armed = true;
      await server.runs.reopen("run-1", { kind: "steer", body: { text: "Command follow-up." } });
      await server.flush?.();
      await until(async () => {
        const row = await server.runs.get("run-1");
        return row.epoch >= 2 && ["ended", "failed", "stopped"].includes(row.state) && row.runner === null;
      }, "second turn end", 20_000);
      return readOutcome(server, requests);
    };
    const { noLoss, takenOver } = await runPair(t, `row-9-${fails ? "fail" : "ok"}`, runCommand);
    assert.deepEqual(takenOver, noLoss);
    assert.equal(takenOver.status, fails ? "failed" : "completed");
    assert.equal(takenOver.ends, 2);
  });
}

function computerClock() {
  let now = Date.UTC(2026, 0, 1);
  let from = now;
  return {
    advance(ms) { now += ms; },
    lifecycle(run) {
      const life = hostLifecycle();
      let starting = true;
      const meter = computeMeter({
        ledger: run.ledger,
        env: { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.00001" },
        now: () => starting ? from : now,
        every: () => () => {},
        booked: async (_provider, _id, ms) => { from += ms; },
      });
      life.register.beforeResume(async () => {
        await meter.start("daytona", "box", { cpus: 1, memoryMb: null, gpuType: null, gpuCount: null, diskGb: null });
        starting = false;
      });
      life.register.settle({
        ending: () => meter.ending(),
        settle: () => meter.stopAll(),
      });
      return life;
    },
  };
}

async function atRest(server, requests) {
  await until(async () => {
    const row = await server.runs.get("run-1");
    return ["ended", "failed", "stopped"].includes(row.state) && row.runner === null;
  }, "run end", 20_000);
  const { entries } = await journalRecords(server.readJournal("run-1"), ctx);
  const ends = entries.filter((entry) => entry.kind === KINDS.end);
  const marker = ends[0]?.data.modelKeySpent;
  const turnEnds = entries.filter((entry) => entry.kind === KINDS.turnEnd).length;
  if (marker) assert.ok(Number.isFinite(Date.parse(marker.at)));
  const usage = await runUsageOverStore(server, "run-1");
  const compute = usage.lines.filter((line) => line.meter === "compute_time");
  return { ...await readOutcome(server, requests), turnEnds, said: marker?.said, computer: eight(compute.reduce((sum, line) => sum + line.usd, 0)) };
}

for (const when of ["after", "never", "between"]) {
  test(`taken over after the first turn, next message: ${when}`, async (t) => {
    const { noLoss, takenOver } = await runPair(t, when, async (t, lost) => {
      const opened = await stores({ runners: 2 });
      const { server, runners: [one, two] } = opened;
      await queue(server, "run-1");
      const clock = computerClock();
      const requests = [];
      const script = [{ say: "Next answer." }];
      const answer = scriptedOrigin(script, requests);
      const fetch = (url, init) => {
        clock.advance(10_000);
        if (requests.length) return answer(url, init);
        requests.push(JSON.parse(init.body));
        return Response.json({ error: { type: "budget_exceeded", message: "Budget has been exceeded" } }, { status: 400 });
      };
      const base = piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch, price: () => ANSWER_USD });
      const ending = Promise.withResolvers();
      const proceed = Promise.withResolvers();
      const inner = createAdapterLoop((claim, run) => {
        const lifecycle = clock.lifecycle(run);
        if (claim.epoch === 1) lifecycle.register.beforeEnd(() => {
          ending.resolve();
          return proceed.promise;
        });
        return {
          ...base(claim, run),
          lifecycle,
          waitsOnSpentKey: true,
          modelKey: { everHeld: () => true, fresh: async () => {} },
          runCap: { capUsd: () => 5, modelOf: () => PRICED },
        };
      });
      let runner = startRunner({ store: one, createLoop: inner, name: "runner-a", ...TIMING });
      t.after(async () => {
        proceed.resolve();
        await runner.close();
      });
      await within(ending.promise, "first turn", 20_000);
      const { entries } = await journalRecords(server.readJournal("run-1"), ctx);
      const recorded = entries.findLast((entry) => entry.kind === KINDS.turnEnd)?.data.keySpent;
      if (lost) runner.kill();
      clock.advance(120_000);
      const next = { kind: "steer", body: { text: "Continue." } };
      if (when === "between") await sendCommand(server, "run-1", next);
      if (lost) {
        opened.clock.skewMs += 120_000;
        runner = startRunner({ store: two, createLoop: inner, name: "runner-b", ...TIMING });
      }
      proceed.resolve();
      const first = await atRest(server, requests);
      if (first.said) {
        const { entries } = await journalRecords(server.readJournal("run-1"), ctx);
        assert.deepEqual(entries.find((entry) => entry.kind === KINDS.end).data.modelKeySpent, recorded);
      }
      if (when !== "after" || first.state !== "stopped") return { first };
      await server.runs.reopen("run-1", next);
      await server.flush?.();
      return { first, last: await atRest(server, requests) };
    });
    assert.deepEqual(takenOver, noLoss);
    assert.equal(noLoss.first.turnEnds, 1);
    assert.equal(noLoss.first.said, "Budget has been exceeded");
    if (when !== "between") {
      assert.deepEqual([noLoss.first.state, noLoss.first.status, noLoss.first.requests], ["stopped", "input_required", 1]);
      assert.equal(noLoss.first.computer, 0.0013);
    }
    if (when !== "never") {
      const end = noLoss.last ?? noLoss.first;
      assert.deepEqual([end.state, end.answer, end.requests, end.ends], ["ended", "Next answer.", 2, 2]);
      assert.equal(end.computer, 0.0014);
    }
  });
}

for (const later of [false, true]) for (const client of ["present", "returning", "gone"]) {
  test(`taken over after a client stops the ${later ? "next" : "first"} turn, client ${client}`, async (t) => {
    const { noLoss, takenOver } = await runPair(t, client, async (t, lost) => {
      const opened = await stores({ runners: 2 });
      const { server, runners: [one, two] } = opened;
      await queue(server, "run-1");
      const clock = computerClock();
      const requests = [];
      const script = later ? [{ say: "First answer." }, { stall: true }] : [{ stall: true }];
      const origin = originOf(script, requests);
      const streamed = origin.waitStreamed(later ? 1 : 0);
      const base = piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch: origin.fetch, price: () => ANSWER_USD });
      let session;
      let holds = 0;
      let checks = 0;
      let here = true;
      let grace = false;
      const inner = createAdapterLoop((claim, run) => {
        const spec = base(claim, run);
        return {
          ...spec,
          adapter: { ...spec.adapter, open: async (...args) => (session = await spec.adapter.open(...args)) },
          lifecycle: clock.lifecycle(run),
          runCap: { capUsd: () => 5, modelOf: () => PRICED },
          attached: {
            held() { checks++; return here || grace; },
            used() { holds++; },
          },
        };
      });
      let runner = startRunner({ store: one, createLoop: inner, name: "runner-a", ...TIMING });
      t.after(async () => {
        here = grace = false;
        await runner.close();
      });
      if (later) {
        await until(() => holds === 1, "first hold", 20_000);
        await sendCommand(server, "run-1", { kind: "steer", body: { text: "Next turn.", message_id: CLIENT_ID } });
      }
      await within(streamed, "streaming", 20_000);
      clock.advance(10_000);
      await session.interrupt();
      const heldEntries = await until(async () => {
        const { entries } = await journalRecords(server.readJournal("run-1"), ctx);
        return entries.filter((entry) => entry.kind === HOLD_TURN).length === (later ? 2 : 1) && entries;
      }, "hold after stop", 20_000);
      const recorded = heldEntries.findLast((entry) => entry.kind === KINDS.turnEnd)?.data.status;
      if (lost) runner.kill();
      clock.advance(120_000);
      checks = 0;
      here = client === "present";
      grace = client === "returning";
      if (lost) {
        opened.clock.skewMs += 120_000;
        runner = startRunner({ store: two, createLoop: inner, name: "runner-b", ...TIMING });
      }
      const holding = async () => {
        await until(async () => checks >= 3 || (await server.runs.get("run-1")).runner === null, "hold or end", 20_000);
        return checks >= 3 && (await server.runs.get("run-1")).state === "running";
      };
      const held = client !== "gone" && await holding();
      if (grace && held) {
        checks = 0;
        here = true;
        grace = false;
        assert.ok(await holding());
      }
      here = grace = false;
      return { held, recorded, ...await atRest(server, requests) };
    });
    assert.deepEqual(takenOver, noLoss);
    assert.deepEqual([noLoss.held, noLoss.state, noLoss.status, noLoss.requests, noLoss.ends], [client !== "gone", "stopped", "input_required", later ? 2 : 1, 1]);
    assert.equal(noLoss.turnEnds, 1);
    assert.equal(noLoss.recorded, "interrupted");
    assert.equal(noLoss.computer, 0.0013);
  });
}

test("taken over after the first turn, the next turn answers", async (t) => {
  const { noLoss, takenOver } = await runPair(t, "next turn", async (t, lost) => {
    const opened = await stores({ runners: 2 });
    const { server, runners: [one, two] } = opened;
    await queue(server, "run-1");
    const clock = computerClock();
    const requests = [];
    const script = [{ say: "Next answer." }];
    const answer = scriptedOrigin(script, requests);
    let models;
    let said;
    const fetch = async (url, init) => {
      clock.advance(10_000);
      if (requests.length) return answer(url, init);
      requests.push(JSON.parse(init.body));
      await assert.rejects(models.beforeRequest({
        model: MODEL, side: true, inputTokensMax: 100, outputTokensAsked: 16_384, outputTokensLeast: 16_384,
      }), /spend_cap_reached/);
      return Response.json({ error: { type: "budget_exceeded", message: "Budget has been exceeded" } }, { status: 400 });
    };
    const base = piAdapterSpec({ script, tools: {}, hooks: quiet }, { fetch, price: () => ANSWER_USD });
    const ending = Promise.withResolvers();
    const proceed = Promise.withResolvers();
    const createLoop = createAdapterLoop((claim, run) => {
      const spec = base(claim, run);
      const lifecycle = clock.lifecycle(run);
      if (claim.epoch === 1) lifecycle.register.beforeEnd(async () => {
        if (!said) return;
        ending.resolve();
        await proceed.promise;
      });
      return {
        ...spec,
        adapter: {
          ...spec.adapter,
          open(session, io) {
            models = io.models;
            return spec.adapter.open(session, { ...io, models: { ...models, keySpent(words) {
              said = words;
              io.models.keySpent(words);
            } } });
          },
        },
        lifecycle,
        waitsOnSpentKey: true,
        modelKey: { everHeld: () => true, fresh: async () => {} },
        cap: { capUsd: 1, park: cap.parkOf, checkRaise: cap.checkRaise, followUpOf: cap.followUpOf },
        runCap: { capUsd: () => 1, modelOf: () => PRICED },
      };
    });
    let runner = startRunner({ store: one, createLoop, name: "runner-a", ...TIMING });
    t.after(async () => {
      proceed.resolve();
      await runner.close();
    });
    await within(ending.promise, "first turn", 20_000);
    assert.equal(said, "Budget has been exceeded");
    const paused = await server.runs.get("run-1");
    assert.equal(paused.state, "parked");
    if (lost) runner.kill();
    clock.advance(120_000);
    if (lost) opened.clock.skewMs += 120_000;
    await sendCommand(server, "run-1", { kind: "raise", body: { capUsd: 5 } });
    if (lost) runner = startRunner({ store: two, createLoop, name: "runner-b", ...TIMING });
    proceed.resolve();
    const end = await atRest(server, requests);
    assert.equal(JSON.stringify(requests[1].messages).split(cap.followUpOf(5).text).length - 1, 1);
    return { pause: paused.summary, ...end };
  });
  assert.deepEqual(takenOver, noLoss);
  assert.deepEqual([noLoss.state, noLoss.status, noLoss.answer, noLoss.requests, noLoss.ends], ["ended", "completed", "Next answer.", 2, 1]);
  assert.equal(noLoss.computer, 0.0014);
  assert.equal(noLoss.cost, eight(ANSWER_USD + noLoss.computer));
});
