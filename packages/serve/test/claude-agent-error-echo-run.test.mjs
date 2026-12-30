// A whole run through serve's runner with the claude-agent adapter (the production CLI harness, its stand-in CLI on the
// scripted Agent SDK), where the CLI says an answer of its own (model `<synthetic>`) before its error result. After the
// run ends: what its usage reads, and how many times the CLI's words are in the journal. The CLI's echo of its own
// error is said once (as the error), a run that only failed locally reads $0 known, and a booked call keeps its figure.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { wakeTarget } from "../dist/run-wakes.js";
import { goalRowId } from "../dist/store/goal-row.js";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { facts as claudeFacts } from "@parcha/agentrun-harness-claude/facts";
import { fakeSdk } from "@parcha/agentrun-harness-claude/testing";
import { closeOpenSessions, MODEL } from "./conformance-claude-agent.mjs";
import { scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { productionCliHarness } from "./production-cli-adapter.mjs";
import { journalOf, serve } from "./support.mjs";

const { withoutSecrets } = await import("../dist/secrets.js");
const { offeredSecrets } = await import("../dist/runner/redact.js");
// The runner's redactor holds the secrets this process's environment names. The file starts with none, so every row reads
// the same on any machine. A launcher's own key is out of reach here: secrets.js holds it from the preload on.
const plainEnv = withoutSecrets(process.env);
for (const name of Object.keys(process.env)) if (!(name in plainEnv) || name.startsWith("OTEL_EXPORTER_OTLP_")) delete process.env[name];
const heldHere = offeredSecrets(process.env).length;

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { journalSessions } = await import("../dist/runner/sessions.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
const { runUsageOverStore } = await import("../dist/run-usage.js");
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
after(closeOpenSessions);
process.env.AGENTRUN_CLAUDE_AGENT_STANDIN = "1";

// Counts, never a value. Skipped, not failed, where the machine holds a key of its own: the rows below pass there too.
test("the rows of this file run with no secret held", { skip: heldHere > 0 && "this machine's environment holds a launcher key" }, () => {
  assert.equal(offeredSecrets({ ...process.env, EXAMPLE_API_KEY: "fake-test-key" }).length > 0, true);
  assert.equal(offeredSecrets(process.env).length, 0);
});

const TOO_LONG = "Prompt is too long";
const API_ERROR = "API Error: 500 upstream";
const WORDS = /Prompt is too long|No response requested\.|Reading the files now\.|API Error: 500 upstream/g;

/** The fake SDK, with `plan` said in place of the model's first message (after the first tool result when
 *  `afterToolResult`): `syn` an answer the CLI made itself, `stream` a real streamed answer, `result` an error result. */
function scripted(plan, opts = {}) {
  const inner = fakeSdk({ mirrorLagMs: 10, script: opts.script ?? (() => undefined), reply: () => "done" });
  const id = (prefix) => `${prefix}${Math.random().toString(36).slice(2, 8)}`;
  let spent = false;
  return {
    ...inner,
    query(params) {
      const q = inner.query(params);
      let sessionId = params.options?.resume ?? params.options?.sessionId ?? "s";
      let replaced = false;
      let armed = !opts.afterToolResult;
      async function* gen() {
        for (;;) {
          const r = await q.next();
          if (r.done) return;
          const m = r.value;
          if (m?.session_id) sessionId = m.session_id;
          if (!armed && m.type === "user" && JSON.stringify(m.message ?? {}).includes("tool_result")) {
            armed = true;
            yield m;
            continue;
          }
          if (armed && !replaced && !(opts.once && spent) && (m.type === "stream_event" || m.type === "assistant")) {
            replaced = true;
            spent = true;
            for (const step of plan) {
              if (step.syn !== undefined) {
                const message = { id: id("msg_syn"), model: "<synthetic>", role: "assistant", content: [{ type: "text", text: step.syn }] };
                yield { type: "assistant", parent_tool_use_id: null, uuid: id("u"), session_id: sessionId, message, ...(step.error ? { error: step.error } : {}) };
              } else if (step.call !== undefined) {
                await step.call();
              } else if (step.hang !== undefined) {
                const signal = params.options.abortController.signal;
                step.hang();
                await new Promise((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", resolve, { once: true })));
                throw signal.reason;
              } else if (step.stream !== undefined) {
                const mid = id("msg_r");
                yield { type: "stream_event", parent_tool_use_id: null, session_id: sessionId, event: { type: "message_start", message: { id: mid, role: "assistant", content: [] } } };
                yield { type: "stream_event", parent_tool_use_id: null, session_id: sessionId, event: { type: "content_block_delta", delta: { type: "text_delta", text: step.stream } } };
                const message = { id: mid, model: MODEL, role: "assistant", content: [{ type: "text", text: step.stream }] };
                yield { type: "assistant", parent_tool_use_id: null, uuid: id("u"), session_id: sessionId, message };
              } else if (step.result !== undefined) {
                yield { type: "result", subtype: "success", is_error: true, result: step.result, session_id: sessionId, queued_turn_count: 0 };
              }
            }
            for (;;) {
              const n = await q.next();
              if (n.done) return;
            }
          }
          yield m;
        }
      }
      const it = gen();
      return new Proxy(q, {
        get(target, key) {
          if (key === "next" || key === "return" || key === "throw") return it[key].bind(it);
          if (key === Symbol.asyncIterator) return () => it;
          const v = target[key];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
    },
  };
}

const UNKNOWN = { usd: null, so_far_usd: 0, unpriced: 1 };

/** Runs one whole run; `plan` null is a plain answer. Returns its end state, usage, booked requests and the journal's
 *  mentions of the CLI's words (one string per record, the words joined by `+`). */
async function run(t, plan, { booked = false, stopAt, commandPollMs, command, read, attached, once = attached !== undefined, goesOn, drive, slow, closing, woke } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "claude-echo-run-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  // `slow`: how long a commit of the journal waits first (`commit`, ms), and each close's wake told (`close`).
  if (slow) {
    const [journal, close] = [store.journal.bind(store), store.closeToMessages.bind(store)];
    store.closeToMessages = async (claim, options) => (slow.close?.(options?.wake), close(claim, options));
    if (slow.commit) store.journal = (...claim) => {
      const own = journal(...claim);
      const commit = own.commit.bind(own);
      own.commit = async (batches, ...more) => (await new Promise((resolve) => setTimeout(resolve, slow.commit(batches))), commit(batches, ...more));
      return own;
    };
  }
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await server.agents.create({ id: "agent-1", name: "E" }, { id: "rev-1", kind: "agentic", body: {} });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const upstream = [];
  let atBuild;
  const node = {
    name: "node",
    description: "A model node.",
    inputSchema: { type: "object", properties: {} },
    replay: "never",
    call: async () => {
      const models = await atBuild;
      await models.completeSimple(models.getModels()[0], { messages: [{ role: "user", content: "q", timestamp: Date.now() }] });
      return { text: "the node answered" };
    },
  };
  // `woke`: the run sets a wake on itself first, then `plan` is said.
  const wakes = { ...node, name: "wake", description: "Wake later.", call: async () => ({ text: "set" }) };
  const setsWake = (text) => (text.includes("Read the whole repository.") ? 'call wake {"action":"set","reason":"Look again.","in_s":60}' : undefined);
  const callsNode = (text) => (text.includes("Read the whole repository.") ? "call node {}" : undefined);
  const sdk = plan
    ? scripted(plan, woke ? { afterToolResult: true, script: setsWake } : booked ? { afterToolResult: true, script: callsNode } : { once })
    : fakeSdk({ mirrorLagMs: 10, script: () => undefined, reply: () => "done" });
  const harness = await productionCliHarness("claude-agent", {
    model: MODEL,
    sessionsDir: dir,
    fetch: scriptedOrigin([{ say: "the side answer" }], upstream),
    price: () => (booked ? 0.01 : 0),
    sdk,
  });
  t.after(() => harness.close());
  let session;
  let escape;
  const loop = createAdapterLoop(
    async (_claim, r) => {
      escape = r.escape;
      atBuild = r.ledger?.models("learned_workflow");
      return {
        adapter: { ...harness.adapter, open: async (...args) => {
          session = await harness.adapter.open(...args);
          // `closing`: awaited as the session closes, after its last turn is over and before the run's end is written.
          const close = session.close.bind(session);
          if (closing) session.close = async (...how) => (await closing({ server, escape }), close(...how));
          return session;
        } },
        ...(attached ? { attached: { held: () => true, used: () => {}, idle: () => false, ...attached } } : {}),
        ...(goesOn ? { goesOn } : {}),
        facts: claudeFacts,
        record: harness.record,
        session: { key: "root", label: "root", system: ["Go."], tools: woke ? [wakes] : booked ? [node] : [], context: "fresh" },
        input: "Read the whole repository.",
        runCap: { capUsd: () => undefined, modelOf: () => undefined },
        hooks: quiet,
        gate: () => "allow",
      };
    },
    { restartLimit: MAX_RESTARTS },
  );
  if (command) command.stop = () => server.command("run-1", { kind: "stop" });
  runner = startRunner({ store, createLoop: loop, name: "runner-a", ...TIMING, ...(commandPollMs ? { commandPollMs } : {}) });
  if (stopAt) await stopAt.then(() => server.command("run-1", { kind: "stop" }));
  await drive?.({ server, dir, escape: () => escape(), interrupt: () => session.interrupt() });
  const deadline = Date.now() + 60_000;
  let row;
  for (;;) {
    row = await server.runs.get("run-1");
    if (row.state !== "queued" && row.state !== "running" && row.runner === null) break;
    if (Date.now() > deadline) throw new Error(`the run did not end: ${JSON.stringify(row)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const usage = await runUsageOverStore(server, "run-1");
  const reader = await Harness.open(
    store.journal({ runId: "run-1", runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }),
    { models: createModels(), registry: createRegistry(), onReport: () => {} },
    ctx,
  );
  let mentions;
  let rows;
  try {
    // What the run's record shows: the model's text messages, its error rows, and its phase steps.
    const { entries } = await journalRecords(store.journal({ runId: "run-1", runner: "test-reader", epoch: row.epoch, until: 0, from: row.state }), ctx);
    const answers = entries.filter((e) => e.kind === "pi.assistant").map((e) => e.model[0]);
    rows = {
      text: entries.filter((e) => e.data?.role === "model").map((e) => e.data.text),
      errors: answers.filter((a) => a.stopReason === "error").map((a) => a.errorMessage),
      phases: entries.filter((e) => e.kind === "agentrun.phase").map((e) => e.data.summary),
    };
    const records = await journalSessions(reader, ctx, store).read("root");
    mentions = records.map((r) => (JSON.stringify(r.data).match(WORDS) ?? []).join("+")).filter(Boolean);
  } finally {
    await reader.close(ctx);
  }
  // `read` reads the store as a server of its own would, once this run's runner and stores are closed.
  if (read) {
    await runner.close();
    await store.close();
    await server.close();
    await read(dir);
  }
  return { state: row.state, usage, requests: upstream.length, mentions, rows };
}

test("a run the CLI failed locally says its error once and reads $0 known", { timeout: 120_000 }, async (t) => {
  const out = await run(t, [{ syn: TOO_LONG }, { result: TOO_LONG }]);
  assert.equal(out.state, "failed");
  assert.deepEqual(out.usage.total, { usd: 0 });
  assert.deepEqual(out.usage.lines, []);
  assert.equal(out.requests, 0);
  assert.deepEqual(out.mentions, [TOO_LONG]);
});

test("an answer the CLI made in other words is kept beside its error", { timeout: 120_000 }, async (t) => {
  const out = await run(t, [{ syn: "No response requested." }, { result: TOO_LONG }]);
  assert.equal(out.state, "failed");
  assert.deepEqual(out.usage.total, UNKNOWN);
  assert.deepEqual(out.mentions, [`No response requested.+${TOO_LONG}`]);
});

test("an answer one character off the error is kept", { timeout: 120_000 }, async (t) => {
  const out = await run(t, [{ syn: `${TOO_LONG}.` }, { result: TOO_LONG }]);
  assert.equal(out.state, "failed");
  assert.deepEqual(out.usage.total, UNKNOWN);
  assert.deepEqual(out.mentions, [`${TOO_LONG}+${TOO_LONG}`]);
});

test("the model's streamed words are kept and its cost stays unknown", { timeout: 120_000 }, async (t) => {
  const out = await run(t, [{ stream: "Reading the files now." }, { syn: TOO_LONG }, { result: TOO_LONG }]);
  assert.equal(out.state, "failed");
  assert.deepEqual(out.usage.total, UNKNOWN);
  assert.deepEqual(out.mentions, [`Reading the files now.+${TOO_LONG}`]);
});

test("a plain answer ends and its cost stays unknown (control)", { timeout: 120_000 }, async (t) => {
  const out = await run(t, null);
  assert.equal(out.state, "ended");
  assert.deepEqual(out.usage.total, UNKNOWN);
  assert.deepEqual(out.mentions, []);
});

for (const [name, words] of [
  ["the CLI's echo of its error", TOO_LONG],
  ["the CLI's echo of an API error", API_ERROR],
]) {
  test(`a booked paid call keeps its figure when ${name} follows`, { timeout: 120_000 }, async (t) => {
    const out = await run(t, [{ syn: words }, { result: words }], { booked: true });
    assert.equal(out.state, "failed");
    assert.equal(out.requests, 1);
    assert.deepEqual(out.usage.total, { usd: 0.01 });
    assert.equal(out.usage.lines.length, 1);
    assert.equal(out.usage.lines[0].usd, 0.01);
    assert.equal(out.usage.lines[0].requests, 1);
    assert.deepEqual(out.mentions, [words]);
  });
}

/** A run stopped between the CLI's own message and the result that would have said whether it was the turn's error. */
async function stopped(t, steps, options) {
  let hang;
  const stopAt = new Promise((resolve) => (hang = resolve));
  return run(t, [...steps, { hang }], { stopAt, ...options });
}

test("stopped after the CLI's own error message: one error row, and no answer", { timeout: 120_000 }, async (t) => {
  const out = await stopped(t, [{ syn: API_ERROR, error: "unknown" }]);
  assert.equal(out.state, "stopped");
  assert.deepEqual(out.rows.text, []);
  assert.deepEqual(out.rows.errors, [API_ERROR]);
  assert.ok(!out.rows.phases.includes(API_ERROR), JSON.stringify(out.rows.phases));
});

test("stopped after one paid call, then the CLI's own error: the call's figure stays, one error row, and no answer", { timeout: 120_000 }, async (t) => {
  const out = await stopped(t, [{ syn: API_ERROR, error: "unknown" }], { booked: true });
  assert.equal(out.state, "stopped");
  assert.deepEqual(out.usage.total, { usd: 0.01 });
  assert.equal(out.usage.lines.length, 1);
  assert.equal(out.usage.lines[0].usd, 0.01);
  assert.equal(out.usage.lines[0].requests, 1);
  assert.equal(out.requests, 1);
  // What the model said before its call stays; the CLI's words are the one error row and no text.
  assert.deepEqual(out.rows.text, ["Calling node."]);
  assert.ok(!out.rows.text.join("\n").includes(API_ERROR), JSON.stringify(out.rows.text));
  assert.deepEqual(out.rows.errors, [API_ERROR]);
});

test("stopped after the model's words and then that message: the words stay the answer, the error is one row", { timeout: 120_000 }, async (t) => {
  const out = await stopped(t, [{ stream: "Reading the files now." }, { syn: API_ERROR, error: "unknown" }]);
  assert.deepEqual(out.rows.text, ["Reading the files now."]);
  assert.deepEqual(out.rows.errors, [API_ERROR]);
});

test("stopped after a message the CLI made that reports no error: a step of the run, no answer and no error", { timeout: 120_000 }, async (t) => {
  const out = await stopped(t, [{ syn: "No response requested." }]);
  assert.deepEqual(out.rows.text, []);
  assert.deepEqual(out.rows.errors, []);
  assert.ok(out.rows.phases.includes("No response requested."), JSON.stringify(out.rows.phases));
});

// The stop is written after the error message and before its result, and the runner's next poll of commands is far off:
// the loop takes it up only after the turn has already failed, before it writes the run's end.
test("stopped after the turn has failed and before the run's end is written: the run ends stopped, with no error row and no answer", { timeout: 120_000 }, async (t) => {
  const command = {};
  const out = await run(t, [{ syn: API_ERROR, error: "unknown" }, { call: () => command.stop() }, { result: API_ERROR }], { command, commandPollMs: 60_000 });
  assert.equal(out.state, "stopped");
  assert.deepEqual(out.rows.text, []);
  assert.deepEqual(out.rows.errors, []);
});

test("stopped after a message the CLI made itself, unmarked: its step shows no secret-shaped value, on the page or the stream", { timeout: 120_000 }, async (t) => {
  // Made at run time: no credential-shaped literal for the source export.
  const made = ["sk", "ant", "api03", "Zq7".repeat(30)].join("-");
  let timeline;
  let stream = "";
  await stopped(t, [{ syn: `The key is ${made} here.` }], {
    read: async (dir) => {
      const app = await serve(t, { data: dir, runner: false });
      timeline = (await app.api("GET", "/runs/run-1/timeline")).body;
      // A stopped run can be continued, so its stream stays open: read to its first page of rows.
      const res = await fetch(`${app.baseUrl}/runs/run-1/timeline`, { headers: { accept: "text/event-stream", authorization: `Bearer ${app.token}` }, signal: AbortSignal.timeout(20_000) });
      const reader = res.body.getReader();
      while (!(stream.includes("event: rows") && stream.endsWith("\n\n"))) {
        const { value, done } = await reader.read();
        if (done) break;
        stream += Buffer.from(value).toString("utf8");
      }
      await reader.cancel();
      await app.close();
    },
  });
  assert.ok(timeline.rows.some((row) => row.kind === "phase" && row.summary === "The key is [redacted] here." && !("turn_error" in row)), JSON.stringify(timeline.rows));
  assert.ok(!JSON.stringify(timeline).includes(made));
  assert.ok(stream.includes("The key is [redacted] here.") && !stream.includes(made), stream.replaceAll(made, "<made>"));
});

/** A run a client holds, its turn interrupted while the CLI's own message is held back (an attached client's Escape): the
 *  run stays open. `open`: the state it is in then, or null where it goes on by itself and may have ended already.
 *  `then` goes on from there, and the run is stopped after it. Returns the run's end, and its page and
 *  stream read by a server of their own. */
async function escaped(t, then, { attached = {}, before, open = "running", end = "stopped" } = {}) {
  const made = ["sk", "ant", "api03", "Zq7".repeat(30)].join("-");
  let hang;
  const hung = new Promise((resolve) => (hang = resolve));
  const page = {};
  const out = await run(t, [{ syn: `Request refused for ${made}.`, error: "unknown" }, { hang: () => hang() }], {
    attached,
    drive: async ({ server, dir, interrupt }) => {
      const written = async () => {
        const entries = await journalOf(dir, "run-1");
        return {
          steps: entries.filter((e) => e.kind === "agentrun.phase" && e.data.summary.startsWith("Request refused")).length,
          said: entries.filter((e) => e.data?.role === "model").map((e) => e.data.text),
          errors: entries.filter((e) => e.kind === "pi.assistant" && e.model[0].stopReason === "error").length,
        };
      };
      const until = async (check, what) => {
        for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 50))) if (check(await written())) return;
        assert.fail(`${what}: ${JSON.stringify(await written())}`);
      };
      await hung;
      await before?.({ server, dir });
      await interrupt();
      await until((now) => now.steps === 1, "the step, while the run is open");
      const held = await server.runs.get("run-1");
      if (open) assert.equal(held.state, open, JSON.stringify(held));
      await then({ server, until });
      if (end === "stopped") await server.command("run-1", { kind: "stop" });
    },
    read: async (dir) => {
      const app = await serve(t, { data: dir, runner: false });
      page.rows = (await app.api("GET", "/runs/run-1/timeline")).body.rows;
      page.exported = (await app.api("GET", "/runs/run-1/export")).body;
      const res = await fetch(`${app.baseUrl}/runs/run-1/timeline`, { headers: { accept: "text/event-stream", authorization: `Bearer ${app.token}` }, signal: AbortSignal.timeout(20_000) });
      const reader = res.body.getReader();
      let stream = "";
      while (!(stream.includes("event: rows") && stream.endsWith("\n\n"))) {
        const { value, done } = await reader.read();
        if (done) break;
        stream += Buffer.from(value).toString("utf8");
      }
      await reader.cancel();
      await app.close();
      page.stream = stream;
    },
  });
  assert.equal(out.state, end);
  assert.deepEqual(out.rows.errors, []);
  assert.ok(!out.rows.text.join("\n").includes("Request refused"), JSON.stringify(out.rows.text));
  assert.deepEqual(out.rows.phases.filter((summary) => summary.startsWith("Request refused")), ["Request refused for [redacted]."]);
  assert.equal(page.rows.filter((row) => JSON.stringify(row).includes("Request refused")).length, 1, JSON.stringify(page.rows));
  assert.equal(page.stream.split("Request refused").length - 1, 1, page.stream.replaceAll(made, "<made>"));
  assert.ok(!page.stream.includes(made) && !JSON.stringify(page.rows).includes(made));
  // The step says it is a turn's error, on the page, the stream and, once the run has ended, the export.
  const marked = (rows) => rows.filter((row) => row.turn_error).map((row) => [row.kind, row.summary, row.turn_error]);
  assert.deepEqual(marked(page.rows), [["phase", "Request refused for [redacted].", true]]);
  assert.equal(page.stream.split('"turn_error":true').length - 1, 1);
  if (end === "ended") assert.deepEqual(marked(page.exported.rows ?? []), marked(page.rows), JSON.stringify(page.exported).slice(0, 400));
  return out;
}

test("interrupted with a client holding the run: the CLI's error is one step, no answer, also after the next message", { timeout: 120_000 }, async (t) => {
  const out = await escaped(t, async ({ server, until }) => {
    await server.command("run-1", { kind: "steer", body: { text: "go on", message_id: "message-2" } });
    await until((now) => now.said.some((said) => said.endsWith("go on")), "the next message's answer");
  });
  assert.ok(out.rows.text.some((said) => said.endsWith("go on")), JSON.stringify(out.rows.text));
});

test("interrupted with a client holding the run, then stopped with no new turn: the words are there once, as the step", { timeout: 120_000 }, async (t) => {
  await escaped(t, async () => {});
});

// With a client holding the run and with none left by the time the turn ends: the waiting message is the next turn.
for (const held of [true, false]) test(`interrupted with a message already waiting (${held ? "a client holds the run" : "no client left"}): the CLI's error is one step`, { timeout: 120_000 }, async (t) => {
  const before = async ({ server, dir }) => {
    await server.command("run-1", { kind: "steer", body: { text: "go on", message_id: "message-2" } });
    for (const end = Date.now() + 30_000; !(await journalOf(dir, "run-1")).some((e) => e.kind === "kernel.submission" && e.data.kind === "steer"); ) {
      assert.ok(Date.now() < end, "the message was never placed in the turn");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  await escaped(t, async ({ until }) => until((now) => now.said.some((said) => said.endsWith("go on")), "the waiting message's answer"), { before, attached: { held: () => held }, open: held ? "running" : null, end: held ? "stopped" : "ended" });
});

test("interrupted on a run that then pauses idle: the CLI's error is one step", { timeout: 120_000 }, async (t) => {
  await escaped(t, async () => {}, { attached: { held: () => false, idle: () => true }, open: "parked", end: "parked" });
});

// A run the server keeps going (going-on.ts): which interrupted turn broke off by itself, and which its person ended.
const goesOn = { all: true, ownWake: async () => false, aside: async () => ({ stopped: 0, host: [], input: false }) };
let looks = 0;
for (const [what, attached, pressed, ends] of [
  ["a person stopped at a terminal, which then closed, leaves no wake to bring the run back", { held: () => false }, 1, "stopped"],
  ["a person stopped twice, on a run that then pauses idle with its terminal open, leaves none either", { held: () => false, idle: () => true }, 2, "parked"],
  ["nobody stopped broke off by itself: its end sets the wake", { held: () => false }, 0, "stopped"],
  ["nobody stopped broke off by itself, its terminal open as it ended", { held: () => looks++ < 3 }, 0, "stopped"],
]) {
  test(`an interrupted turn ${what}`, { timeout: 120_000 }, async (t) => {
    looks = 0;
    let hang;
    const hung = new Promise((resolve) => (hang = resolve));
    let store;
    let atPress;
    const nextAt = Math.ceil(Date.now() / 1000) * 1000 + 1_800_000;
    const kept = async (dir) => (await journalOf(dir, "run-1")).filter(({ kind }) => kind === "agentrun.going_on").map(({ data }) => data.answer);
    let at;
    const out = await run(t, [{ hang: () => hang() }], {
      attached,
      goesOn,
      drive: async ({ server, dir, escape, interrupt }) => {
        [store, at] = [server, dir];
        await server.triggers.create({ id: goalRowId("run-1"), agentId: "agent-1", name: "wake", enabled: true, source: { kind: "schedule", at: new Date(nextAt).toISOString() }, target: wakeTarget("run-1", { by: "run", goal: true, reason: "Something is left." }), nextAt, catchupWindowS: 3600 });
        await hung;
        for (let n = 0; n < pressed; n++) await escape();
        // On the record, and the wake gone, while the turn still works: a runner lost here changes nothing of it.
        atPress = [await kept(dir), (await server.triggers.get(goalRowId("run-1"))).enabled];
        await interrupt();
      },
    });
    assert.deepEqual([out.state, atPress, await kept(at)], [ends, pressed ? [["esc"], false] : [[], true], pressed ? ["esc"] : ["unanswered"]]);
    if (ends === "parked") assert.ok((await store.command("run-1", { kind: "steer", body: { text: "go on", reopens: false } })).id > 0, "it takes a message that would open no ended run");
    const row = await store.triggers.get(goalRowId("run-1"));
    assert.deepEqual([row.enabled, row.target.wake.opens !== undefined, row.nextAt !== null && row.nextAt < nextAt], pressed ? [false, false, false] : [true, true, true]);
  });
}

for (const [road, awaited] of [["the stop waits for it a second or two, no longer", true], ["the stop does not wait for it", false]]) {
  test(`an interrupted turn whose Esc is slow to be written: ${road}, and the turn's end sets no wake`, { timeout: 120_000 }, async (t) => {
    let hang;
    const hung = new Promise((resolve) => (hang = resolve));
    const closes = [];
    let waited;
    const out = await run(t, [{ hang: () => hang() }], {
      goesOn,
      attached: { held: () => false },
      slow: { commit: (batches) => (JSON.stringify(batches).includes('"esc"') ? 8_000 : 0), close: (wake) => closes.push(wake) },
      drive: async ({ escape, interrupt }) => {
        await hung;
        const from = Date.now();
        const written = escape();
        if (awaited) await written;
        waited = Date.now() - from;
        await interrupt();
      },
    });
    assert.ok(waited < 5_000, `the stop waited ${waited} ms for the store`);
    assert.equal(out.state, "stopped");
    assert.ok(closes.some((wake) => wake?.clear), "its end takes the wake away");
    assert.deepEqual(closes.filter((wake) => wake?.set), []);
  });
}

test("an Esc while the reader reads, and the store fails to take the wake away then: the turn's end takes it, and sets none", { timeout: 120_000 }, async (t) => {
  let reads;
  const reading = new Promise((resolve) => (reads = resolve));
  let go;
  const freed = new Promise((resolve) => (go = resolve));
  const closes = [];
  let store;
  const nextAt = Math.ceil(Date.now() / 1000) * 1000 + 1_800_000;
  await run(t, null, {
    goesOn: { ...goesOn, reader: async () => { reads(); await freed; throw new Error("no route"); } },
    attached: { held: () => false },
    slow: { close: (wake) => { if (wake?.stays) throw new Error("the store is away"); closes.push(wake); } },
    drive: async ({ server, escape }) => {
      store = server;
      await server.triggers.create({ id: goalRowId("run-1"), agentId: "agent-1", name: "wake", enabled: true, source: { kind: "schedule", at: new Date(nextAt).toISOString() }, target: wakeTarget("run-1", { by: "run", goal: true, reason: "Something is left." }), nextAt, catchupWindowS: 3600 });
      await reading;
      await escape();
      go();
    },
  });
  assert.deepEqual([closes.filter((wake) => wake?.set), (await store.triggers.get(goalRowId("run-1"))).enabled], [[], false]);
});

test("an interrupted turn nobody stopped, after one a person did in the same claim, sets its wake", { timeout: 120_000 }, async (t) => {
  const hangs = [];
  const hung = [0, 1].map((n) => new Promise((resolve) => (hangs[n] = resolve)));
  let done = false;
  let at;
  let store;
  const out = await run(t, [{ hang: () => hangs.shift()() }], {
    once: false, // each turn hangs, not the first alone
    goesOn,
    attached: { held: () => !done, used: () => {} },
    drive: async ({ server, dir, escape, interrupt }) => {
      [store, at] = [server, dir];
      await hung[0];
      await escape();
      await interrupt();
      await server.command("run-1", { kind: "steer", body: { text: "Now the other one." } });
      await hung[1];
      done = true;
      await interrupt();
    },
  });
  assert.equal(out.state, "stopped");
  const entries = await journalOf(at, "run-1");
  assert.deepEqual(entries.filter(({ kind }) => kind === "agentrun.going_on").map(({ data }) => data.answer), ["esc", "unanswered"]);
  const [{ epoch }, row] = [await store.runs.get("run-1"), await store.triggers.get(goalRowId("run-1"))];
  assert.deepEqual([row.enabled, row.target.wake.opens], [true, epoch], "the last turn's end set one");
});

for (const [what, press, state] of [
  ["Esc", async ({ escape }) => escape(), "stopped"],
  ["Stop", async ({ server }) => server.command("run-1", { kind: "stop" }), "stopped"],
  ["cancel", async ({ server }) => server.command("run-1", { kind: "cancel" }), "stopped"],
  ["nothing", async () => {}, "stopped"],
]) {
  test(`${what} between the last word of a turn that broke off and the run's end: that end ${what === "nothing" ? "sets the wake" : "sets none"}`, { timeout: 120_000 }, async (t) => {
    let hang;
    const hung = new Promise((resolve) => (hang = resolve));
    let store;
    let pressed = 0;
    const out = await run(t, [{ hang: () => hang() }], {
      goesOn,
      attached: { held: () => false },
      closing: async (at) => { if (pressed++ === 0) await press(at); },
      drive: async ({ server, interrupt }) => {
        store = server;
        await hung;
        await interrupt();
      },
    });
    assert.deepEqual([out.state, pressed > 0], [state, true]);
    assert.equal((await store.triggers.get(goalRowId("run-1")))?.enabled ?? false, what === "nothing");
  });
}

test("a run whose end no reader may read asks the model nothing for it, and its wake comes all the same", { timeout: 120_000 }, async (t) => {
  let left;
  const out = await run(t, null, {
    goesOn,
    drive: async ({ server }) => { left = server; },
    read: async (dir) => { left = (await journalOf(dir, "run-1")).filter(({ kind }) => kind === "agentrun.going_on").map(({ data }) => [data.answer, data.model]); },
  });
  assert.deepEqual([out.state, out.requests, left], ["ended", 0, [["unread", undefined]]]);
});

for (const [what, press, marked] of [
  ["nobody stopped", async () => {}, true],
  ["a client stopped as it worked", async ({ escape }) => escape(), false],
  ["a person stopped as it ended", undefined, false],
]) {
  test(`a turn ${what}, of a run that set a wake: its end ${marked ? "says that it broke off" : "says no such thing"}, the server keeping no run going`, { timeout: 120_000 }, async (t) => {
    let hang;
    const hung = new Promise((resolve) => (hang = resolve));
    let ends;
    const out = await run(t, [{ hang: () => hang() }], {
      woke: true,
      attached: { held: () => false },
      ...(press ? {} : { closing: async ({ escape }) => escape() }),
      drive: async (at) => { await hung; await press?.(at); await at.interrupt(); },
      read: async (dir) => { ends = (await journalOf(dir, "run-1")).filter(({ kind }) => kind === "agentrun.end" || kind === "agentrun.going_on").map(({ kind, data }) => [kind, data.state, data.brokeOff, data.byItself]); },
    });
    assert.deepEqual([out.state, ends], ["stopped", [["agentrun.end", "stopped", marked ? true : undefined, marked ? true : undefined]]]);
  });
}

// The stop came before the message's turn, and was kept for it (unbegun-messages.ts): `begun` says so as the turn begins.
for (const [what, holds] of [["opens the run again", false], ["comes while its terminal holds the run", true]]) {
  test(`a message that ${what}, its person's stop kept for it: its turn's end does not say that it broke off`, { timeout: 120_000 }, async (t) => {
    let hang;
    const hung = new Promise((resolve) => (hang = resolve));
    let held = holds;
    let kept = 0;
    let ends;
    const out = await run(t, [{ hang: () => hang() }], {
      woke: true,
      attached: { held: () => held, stopped: () => false, begun: (id) => id === "early" && ((kept += 1), (held = false), true) },
      drive: async ({ server, interrupt }) => {
        const message = { kind: "steer", body: { text: "Read the whole repository. Once more.", message_id: "early" } };
        await hung;
        await interrupt();
        if (holds) return void (await server.command("run-1", message));
        for (const end = Date.now() + 30_000; (await server.runs.get("run-1")).endedAt === null; await new Promise((resolve) => setTimeout(resolve, 20))) assert.ok(Date.now() < end, "its first turn's end");
        await server.runs.reopen("run-1", message);
      },
      read: async (dir) => { ends = (await journalOf(dir, "run-1")).filter(({ kind }) => kind === "agentrun.end").map(({ data }) => [data.state, data.brokeOff, data.byItself]); },
    });
    assert.deepEqual([out.state, kept, ends], ["stopped", 1, [...(holds ? [] : [["stopped", true, true]]), ["stopped", undefined, undefined]]]);
  });
}

test("a run's very first turn that broke off, no wake ever set, says that it ended by itself, and that no wake opens it", { timeout: 120_000 }, async (t) => {
  let hang;
  const hung = new Promise((resolve) => (hang = resolve));
  let ends;
  await run(t, [{ hang: () => hang() }], {
    attached: { held: () => false },
    drive: async ({ interrupt }) => { await hung; await interrupt(); },
    read: async (dir) => { ends = (await journalOf(dir, "run-1")).filter(({ kind }) => kind === "agentrun.end").map(({ data }) => [data.brokeOff, data.byItself, data.summary]); },
  });
  assert.deepEqual(ends, [[undefined, true, "the turn was interrupted"]]);
});
