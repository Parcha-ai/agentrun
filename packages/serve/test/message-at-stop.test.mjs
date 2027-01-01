// A person's message accepted while a turn works, then a Stop: whether the program had been handed it or not, it is not
// lost. After the next message ("Go on.") the model has it exactly once, or the run says that it was not carried out
// (refused_messages). The same row for every program, through the real store, runner and loop. The model is a server on
// loopback that holds a request open until the Stop cuts it. Claude Code and Codex are the pinned programs; OpenCode is
// its stand-in.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { FileTail, NativeJournal } from "@parcha/agentrun-kernel/process";
import { AppServer } from "../../run-adapters-codex/dist/app-server.js";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { stranger } from "./fixtures/stranger.mjs";
import { release, runsOfLoops, stores } from "./runner-support.mjs";
import { onPostgres } from "./store-target.mjs";
import { linkHarnesses } from "./support.mjs";

/** How many rows run side by side. Many play two runs, each with a store for its server and one for every runner: on
 *  Postgres four such rows hold most of the connections the test database allows. */
const AT_ONCE = onPostgres ? 2 : 4;

const { startRunner } = await import("../dist/runner/runner.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { DATA_ENV } = await import("../dist/server-fs.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { refusedMessagesOf } = await import("../dist/store-view.js");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
after(closeOpenSessions);

/** The pinned programs' installs, one for every row. A program's check (its sha256, then its `--version`) is kept for the
 *  process by the real path of its binary: the first row that runs it checks it, as a server's first run does. */
const INSTALLS = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "message-at-stop-installs-"));
after(() => rmSync(INSTALLS, { recursive: true, force: true }));
await linkHarnesses(INSTALLS);
/** Puts those installs in a row's own data directory, each by a link. */
const installPrograms = (data) => {
  mkdirSync(join(data, "harnesses"), { mode: 0o755 });
  for (const id of readdirSync(join(INSTALLS, "harnesses"))) symlinkSync(join(INSTALLS, "harnesses", id), join(data, "harnesses", id));
};

const RUN = "run-1";
const WORDS = "Waiting-words-42";
const SECOND = "Second-words-43";
/** Fast runner polling so claim pickup, command delivery and quiet checks do not wait out the 1 s / 500 ms defaults. */
const POLL = { pollMs: 50, commandPollMs: 50 };
/** Lease kept on killed-runner rows; the test moves the store's clock past it instead of sleeping wall time. */
const LOST_LEASE = { leaseMs: 10_000, renewEveryMs: 1_000, stopMarginMs: 2_000 };
/** Quiet windows that prove nothing more opens the run after it settles: 7 and 10 full runner poll cycles at POLL.pollMs. */
const QUIET_MS = 350;
const FAILED_QUIET_MS = 500;
const until = async (done, what, ms = 60_000) => {
  for (const end = Date.now() + ms; ; await new Promise((resolve) => setTimeout(resolve, 25))) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${typeof what === "function" ? what() : what}`);
  }
};
/** Wraps an inner loop factory so the test knows once `command()` has handled each row (`delivered`), and can poll its
 *  live state (`onLive`) to observe pi's streamed text without a fixed sleep. */
const watchLoop = (factory, { delivered, onLive } = {}) => (loopDeps) => {
  const inner = factory(onLive ? { ...loopDeps, live: (read) => { onLive(read); loopDeps.live?.(read); } } : loopDeps);
  return {
    ...inner,
    async command(command) {
      const outcome = await inner.command(command);
      delivered?.add(command.id);
      return outcome;
    },
  };
};
/** Whether Codex's steer loop has placed each steer's submission id into its in-flight turn (`kernel.start` + `kernel.end`). */
const codexPlaced = async (server, ids) => {
  const { entries } = await journalRecords(server.readJournal(RUN), ctx);
  const done = new Set(entries.filter((one) => one.kind === "kernel.end").map((one) => one.data?.stepId));
  const placed = new Set(entries.filter((one) => one.kind === "kernel.start" && done.has(one.data?.stepId)).flatMap((one) => one.data?.placed ?? []));
  return ids.every((id) => placed.has(id));
};
const frames = (events) => events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
/** The name the program offers the host's read tool under. */
const readTool = (body) => (body.tools ?? []).flatMap((tool) => [tool, ...(tool.tools ?? [])]).map((tool) => tool.name).find((name) => /read$/i.test(name ?? ""));

const anthropic = (body, n, step) => {
  const start = { type: "message_start", message: { id: `msg_${n}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } };
  if (step === "hold") return [start, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Half" } }];
  const [block, delta] = step === "read" ? [{ type: "tool_use", id: `toolu_${n}`, name: readTool(body), input: {} }, { type: "input_json_delta", partial_json: '{"path":"notes.md"}' }] : [{ type: "text", text: "" }, { type: "text_delta", text: "Answered." }];
  return [start, { type: "content_block_start", index: 0, content_block: block }, { type: "content_block_delta", index: 0, delta }, { type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: step === "read" ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }, { type: "message_stop" }];
};
const responses = (body, n, step) => {
  const response = { id: `resp_${n}`, object: "response", created_at: 1, model: body.model, status: "in_progress", output: [] };
  const item = step === "read" ? { type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: readTool(body), arguments: '{"path":"notes.md"}', status: "completed" } : { type: "message", id: `m_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: "Answered.", annotations: [] }] };
  const open = [{ type: "response.created", response }, { type: "response.output_item.added", output_index: 0, item: item.type === "message" ? { ...item, content: [] } : { ...item, arguments: "" } }];
  if (step === "hold") return [...open, { type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }, { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "Half" }];
  return [...open, ...(item.type === "message" ? [{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "Answered." }] : []), { type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response: { ...response, status: "completed", usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 } } }];
};

/** The model: `steps[n]` is what request n gets ("silent", "hold", "read", "fail", "break", else an answer), the first one once `go` is called.
 *  After `answerAll` every request is answered, so a step the Stop came before never holds the next turn. */
async function model(t, steps) {
  const seen = [];
  let go;
  let all = false;
  const gone = new Promise((resolve) => (go = resolve));
  const server = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => /messages|responses/.test(path) })) return;
    let text = "";
    for await (const chunk of req) text += chunk;
    if (/count_tokens/.test(req.url)) return void res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":10}');
    const body = JSON.parse(text || "{}");
    const n = seen.push(text) - 1;
    if (n === 0 && steps[0] !== "silent") await gone;
    const step = all ? undefined : steps[n];
    // No byte of an answer: once one began, Codex cuts it for a message and asks again with it.
    if (step === "silent") return;
    if (step === "fail") return void res.writeHead(400, { "content-type": "application/json" }).end('{"error":{"type":"invalid_request_error","message":"refused by the test"}}');
    res.writeHead(200, { "content-type": "text/event-stream" });
    const events = frames((/responses/.test(req.url) ? responses : anthropic)(body, n, step));
    if (step === "hold") return void res.write(events);
    if (step === "break") return void res.end(frames([...anthropic(body, n, "hold"), { type: "error", error: { type: "invalid_request_error", message: "refused by the test" } }]));
    res.end(events);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (go(), server.closeAllConnections(), server.close(resolve))));
  return { seen, go, answerAll: () => (all = true), url: `http://127.0.0.1:${server.address().port}` };
}

const gateway = (url) => ({ AGENT_MODEL_BASE_URL: url, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, AGENT_MODEL_PRICE: "1,2,0.5" });
const PROGRAMS = {
  pi: { model: { provider: "anthropic", modelId: "claude-sonnet-5.5" }, env: () => ({}), spec: adapterRunSpecFromLaunch },
  "claude-agent": { model: { provider: "anthropic", modelId: "claude-haiku-5-5" }, env: (url) => ({ ANTHROPIC_API_KEY: `not-a-secret-${"anthropic"}`, ANTHROPIC_BASE_URL: url }), spec: cliRunSpecFromLaunch },
  codex: { model: { provider: "openai", modelId: "gpt-test" }, env: gateway, spec: cliRunSpecFromLaunch },
  opencode: { model: { provider: "openai", modelId: "gpt-test" }, env: (url) => ({ ...gateway(url), AGENTRUN_SERVE_OPENCODE_STANDIN: JSON.stringify({ command: process.execPath, args: [fileURLToPath(new URL("./fixtures/fake-opencode-serve.mjs", import.meta.url))] }) }), spec: cliRunSpecFromLaunch },
};
process.env.AGENTRUN_OPENCODE_STANDIN = "1";

const origin = { kind: "trigger", trigger_id: "trigger-1", source: "webhook", owner: false };
const EVENTS = { "a conversation's event": { origin }, "a trigger's event": { origin, answers: false } };

async function row(t, harness, options) {
  const seen = await play(t, harness, options);
  t.diagnostic(`${harness} ${JSON.stringify({ ...options, ...seen })}`);
  // A run parked at its cap has no totals yet.
  // A Stop at the moment of "taken" can cut the request that holds the message on its way: it has left, so it is booked, and the model never read it.
  const cutOnItsWay = options.atTaken && !seen.hadIt && seen.booked.unmetered === 1 && seen.booked.requests === seen.sent + 1;
  if (!options.capped && !cutOnItsWay) assert.equal(seen.booked.requests, seen.sent, "each request sent is booked once, one a Stop cut too");
  return seen;
}

/** What became of the waiting message. `handed`: the model had it in a request before the Stop. `alone`: sent for the turn
 *  in flight alone (`expect_mode` steer), so it never opens the run again. `second`: another message waits behind it.
 *  `atTaken`: the Stop comes the moment the row says taken, before the request that holds the message.
 *  `recovery`: lose the runner, hand over cleanly or kill Codex in the same runner.
 *  `failed`: no Stop, the model refuses the turn's request while the message waits behind it.
 *  `capped`: the message is too long for what the run's cap leaves.
 *  `event`: a trigger's, not a person's: one that goes on with the run's conversation, or one that answers nothing.
 *  `samePass`: the Stop is written right behind it, for the runner to read both at once. */
async function play(t, harness, { handed, alone, kind = "stop", second = false, atTaken = false, recovery, failed = false, capped = false, event, samePass = false, beforeLoss }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "message-at-stop-"));
  const opened = await stores({ runners: 2, t });
  const { server } = opened;
  const runners = [];
  const runs = runsOfLoops();
  // Before the clean-up, so that it closes first: a killed runner's run ends once the request it waits on is gone.
  const llm = await model(t, failed ? ["fail"] : handed ? ["read", "hold"] : ["silent"]);
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    try {
      await runs.ended();
    } finally {
      await release(opened);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const program = PROGRAMS[harness];
  if (harness !== "pi") installPrograms(dir);
  await server.agents.create({ id: "agent-2", name: "Agent" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer briefly.", harness, tools: ["read"] } });
  await server.runs.create({ id: RUN, agentId: "agent-2", revisionId: "rev-2" }, { body: { input: { content: "Say hello." }, title: "t", place: { mode: "runner" }, harness, model: program.model, ...(capped ? { max_cost_usd: 0.15 } : harness === "pi" ? { max_cost_usd: 5 } : {}) } });
  await server.flush?.();
  const depsOn = (store) => ({
    env: { ...program.env(llm.url), [DATA_ENV]: dir }, data: dir, store, sealKey: Buffer.alloc(32, 7), journal: (claim) => store.journal(claim),
    routeOf: async () => ({ model: "faux-1", provider: { api: "anthropic-messages", origin: llm.url, credential: () => `routecredential${"r".repeat(12)}` }, fetch: globalThis.fetch, price: () => 0.1, cost: { input: 0, output: 50, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1_000 }),
    computerForClaim: async () => ({ release: async () => {} }),
  });
  const delivered = new Set();
  let readLive;
  let streamed = "";
  const specOf = async (given, run, store, claim) => {
    const spec = await program.spec(given, run, depsOn(store), claim);
    if (kind !== "cancel") return spec;
    return {
      ...spec,
      adapter: {
        ...spec.adapter,
        open: (sessionSpec, io) => spec.adapter.open(sessionSpec, {
          ...io,
          onEvent: (event) => {
            io.onEvent(event);
            if (event.type === "text" && typeof event.delta === "string") streamed += event.delta;
          },
        }),
      },
    };
  };
  const starts = recovery === "codex" ? t.mock.method(AppServer.prototype, "initialize").mock : undefined;
  const lease = recovery === "runner" ? LOST_LEASE : { leaseMs: 30_000, renewEveryMs: 5_000, stopMarginMs: 5_000 };
  const startOne = (name, store) => runners.push(startRunner({ store, name, ...POLL, ...lease, createLoop: runs.of(createDispatchLoop({ launchOf: (id) => store.runs.launch(id), resolve: (name, given) => (name === harness ? watchLoop(createAdapterLoop((claim, run) => specOf(given, run, store, claim)), { delivered, onLive: (read) => (readLive = read) }) : undefined) })) }));
  startOne("runner-a", opened.runners[0]);
  const state = async () => JSON.stringify([await server.runs.get(RUN), llm.seen.length]);
  let last = "";
  const requests = (n) => until(async () => ((last = await state()), llm.seen.length >= n), () => `request ${n}: ${last}`);
  const settled = async (since = 0) => until(async () => { const now = await server.runs.get(RUN); last = await state(); return now.runner === null && ((capped && now.state === "parked") || (["ended", "failed", "stopped"].includes(now.state) && (now.endedAt ?? 0) > since)) && now; }, () => `the run settles: ${last}`);
  await requests(1);
  const waiting = await server.command(RUN, { kind: "steer", body: { text: capped ? `${WORDS} ${"x".repeat(300_000)}` : WORDS, message_id: "m-waiting", ...(alone ? { reopens: false } : {}), ...EVENTS[event] } });
  const waitIds = [waiting.id];
  const steerIds = EVENTS[event]?.answers === false ? [] : ["m-waiting"];
  if (samePass) await sendCommand(server, RUN, { kind });
  if (second) {
    waitIds.push((await server.command(RUN, { kind: "steer", body: { text: SECOND, message_id: "m-second", ...(alone ? { reopens: false } : {}) } })).id);
    steerIds.push("m-second");
  }
  await server.flush?.();
  // The runner has read the row, and the program has it where it takes one mid-turn (Codex's steer loop places it asynchronously).
  if (!samePass) {
    await until(() => waitIds.every((id) => delivered.has(id)), "the waiting message reached the runner");
    if (harness === "codex" && steerIds.length > 0) await until(() => codexPlaced(server, steerIds), "Codex placed the waiting message");
  }
  // What the run's own figures count: the requests booked with a usage, and those cut before one.
  const booked = async () => (({ requests = 0, unmetered = 0 } = {}) => ({ requests, unmetered }))((await server.runs.get(RUN)).metrics ?? undefined);
  const isTaken = async () => (await server.commands(RUN, 0)).find((one) => one.id === waiting.id).takenAt !== null;
  if (atTaken) {
    llm.go();
    await until(isTaken, "the row says taken");
  } else if (handed) {
    llm.go();
    await requests(2);
    // Claude Code writes its own record of the message a moment after the request that holds it is out.
    await until(isTaken, "the row of a message the model has says taken");
    // A cancel before the answer's first word names the message (message-at-cancel.test.mjs): here the words are read first.
    if (kind === "cancel") await until(() => streamed.includes("Half") || Boolean(readLive?.()?.partial?.text?.includes("Half")), "the answer's first word reached the runner");
  }
  if (recovery) {
    await beforeLoss?.();
    if (starts) {
      starts.calls.at(-1).this.proc.kill("SIGKILL");
    } else {
      if (recovery === "handover") await runners[0].close();
      else {
        runners[0].kill();
        opened.clock.skewMs += LOST_LEASE.leaseMs + 1;
      }
      startOne("runner-b", opened.runners[1]);
    }
    const end = await settled();
    const last = llm.seen.at(-1);
    return { end: end.state, booked: await booked(), sent: llm.seen.length, inLastRequest: last.split(WORDS).length - 1, taken: await isTaken(), refused: refusedMessagesOf((await server.commands(RUN, 0)).filter((one) => one.refused !== null), (text) => text).map((one) => one.reason) };
  }
  if (failed) {
    const takenBefore = await isTaken();
    // Each state the run reads, in order: an end between the two requests is one a host may settle the turn on.
    const states = ["running"];
    let watching = true;
    const watch = (async () => {
      for (; watching; await new Promise((resolve) => setTimeout(resolve, 5))) {
        const now = await server.runs.get(RUN);
        const read = now.endedAt ? `${now.state} at ${now.endedAt}` : now.state;
        if (states.at(-1) !== read) states.push(read);
      }
    })();
    llm.go();
    // A message that opens the run again by itself has its turn after the failed one.
    await settled();
    await new Promise((resolve) => setTimeout(resolve, FAILED_QUIET_MS));
    const end = await settled();
    watching = false;
    await watch;
    const claims = (await runTimeline(server, RUN, ctx)).filter((one) => one.kind === "phase" && /^Run by runner/.test(one.text ?? one.summary ?? "")).length;
    return { end: end.state, summary: end.summary, states: states.map((one) => one.split(" ")[0]), claims, booked: await booked(), sent: llm.seen.length, takenBefore, taken: await isTaken(), withIt: llm.seen.filter((text) => text.includes(WORDS)).length, inLastRequest: llm.seen.at(-1).split(WORDS).length - 1, refused: refusedMessagesOf((await server.commands(RUN, 0)).filter((one) => one.refused !== null), (text) => text).map((one) => one.reason) };
  }
  const before = llm.seen.length;
  if (!samePass) assert.equal((await server.runs.get(RUN)).state, "running", `the turn is still open at the Stop, after ${before} requests`);
  const hadIt = llm.seen.some((text) => text.includes(WORDS));
  const rowAtStop = (await server.commands(RUN, 0)).find((one) => one.id === waiting.id);
  if (!samePass) await sendCommand(server, RUN, { kind });
  await server.flush?.();
  await settled();
  llm.answerAll();
  // A message that opens the run again by itself has its turn first.
  await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
  const stopped = await settled();
  const byItself = llm.seen.length - before;
  assert.notEqual(stopped.state, "failed", `the Stop left the run open to a message: ${JSON.stringify([stopped, (await server.commands(RUN, 0)).map((one) => [one.kind, one.takenAt !== null, one.refused])])}`);
  const named = async () => refusedMessagesOf((await server.commands(RUN, 0)).filter((one) => one.refused !== null), (text) => text).filter((one) => one.message_id === "m-waiting").map((one) => one.reason);
  const said = async () => (await runTimeline(server, RUN, ctx)).filter((one) => one.kind === "user_message" && (one.text ?? one.summary)?.includes(WORDS)).length;
  if (kind === "cancel") return { end: stopped.state, booked: await booked(), sent: llm.seen.length, hadIt, takenAtStop: rowAtStop.takenAt !== null, byItself, inTranscript: await said(), refused: await named() };
  await server.runs.reopen(RUN, { kind: "steer", body: { text: "Go on.", message_id: "m-next" } });
  await server.flush?.();
  const end = await settled(stopped.endedAt);
  const next = llm.seen.at(-1);
  return {
    end: end.state, booked: await booked(), sent: llm.seen.length, hadIt, takenAtStop: rowAtStop.takenAt !== null, byItself, after: llm.seen.length - before,
    inNextRequest: next.split(WORDS).length - 1,
    inTranscript: await said(),
    refused: await named(),
    last: next.includes("Go on."),
    ...(second ? { second: next.split(SECOND).length - 1, inOrder: next.indexOf(WORDS) < next.indexOf(SECOND) && next.indexOf(SECOND) < next.indexOf("Go on.") } : {}),
  };
}

/** `journal` whose first commit that `cuts` picks calls `lose` and is never written (`written`: it is, first): the runner
 *  is gone at that very commit. */
const lostAt = (journal, cuts, lose, written = false) => {
  let done = false;
  return new Proxy(journal, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key !== "commit") return value.bind(target);
      return async (batches, ...rest) => {
        if (done || !cuts(batches.flat())) return value.call(target, batches, ...rest);
        done = true;
        if (written) await value.call(target, batches, ...rest);
        lose();
        throw new Error("the runner is lost at this commit");
      };
    },
  });
};
/** Where a runner is lost: as it writes the run's end, or once it took a message back from pi. */
const CUTS = {
  end: { cuts: (writes) => writes.some((one) => one.type === "entry" && one.value?.kind === "agentrun.end") },
  "take-back": { cuts: (writes) => writes.some((one) => one.type === "submission" && one.value?.status === "unanswered" && one.value.entry === undefined), written: true },
};

/** The requests a turn makes before a refusal ends it: Claude Code asks a refused one three times more by itself. */
const FAILS = { "claude-agent": 4 };

/** A turn (pi's, or `harness`'s) ends with a message waiting in it (`ends`: it fails, is answered, or a person's stop or cancel), and each runner in turn
 *  is lost where `cut` says, before the run's end is written. `message`: none, one for that turn alone, or a free one.
 *  `more`: that many others behind it. `behind`: another message sent after the Stop. `gap`: one sent while no runner is there. Then the run rests, and a
 *  stopped one is sent "Go on." and the waiting
 *  message's words again. */
async function cutPlay(t, { ends, cut, message, behind = false, gap = false, more = 0, harness = "pi" }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "message-at-stop-"));
  const opened = await stores({ runners: cut.length + 1, t });
  const { server } = opened;
  const runners = [];
  const runs = runsOfLoops();
  // Before the clean-up, so that it closes first: a killed runner's run ends once the request it waits on is gone.
  const llm = await model(t, ends === "failed" ? Array(FAILS[harness] ?? 1).fill("fail") : [ends === "answered" ? "text" : "silent"]);
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    try {
      await runs.ended();
    } finally {
      await release(opened);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  if (harness !== "pi") installPrograms(dir);
  let released = 0;
  let made = 0;
  await server.agents.create({ id: "agent-2", name: "Agent" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer briefly.", harness, tools: ["read"] } });
  await server.runs.create({ id: RUN, agentId: "agent-2", revisionId: "rev-2" }, { body: { input: { content: "Say hello." }, title: "t", place: { mode: "runner" }, harness, model: PROGRAMS[harness].model, ...(harness === "pi" ? { max_cost_usd: 5 } : {}) } });
  await server.flush?.();
  let lostLast = 0;
  const delivered = new Set();
  const startOne = (n) => {
    const store = opened.runners[n];
    const at = CUTS[cut[n]];
    const lose = () => {
      lostLast = opened.now();
      runners[n].kill();
      const ready = gap && n === 0 ? send(SECOND, "m-gap").then(() => server.flush?.()) : Promise.resolve();
      void ready.then(() => {
        opened.clock.skewMs += LOST_LEASE.leaseMs + 1;
        startOne(n + 1);
      });
    };
    const deps = {
      env: { ...PROGRAMS[harness].env(llm.url), [DATA_ENV]: dir }, data: dir, store, sealKey: Buffer.alloc(32, 7), journal: (claim) => store.journal(claim),
      routeOf: async () => ({ model: "faux-1", provider: { api: "anthropic-messages", origin: llm.url, credential: () => `routecredential${"r".repeat(12)}` }, fetch: globalThis.fetch, price: () => 0.1, cost: { input: 0, output: 50, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1_000 }),
      computerForClaim: async () => (made++, { release: async () => void released++ }),
    };
    const loop = createDispatchLoop({ launchOf: (id) => store.runs.launch(id), resolve: (name, given) => (name === harness ? watchLoop(createAdapterLoop((claim, run) => PROGRAMS[harness].spec(given, run, deps, claim)), { delivered }) : undefined) });
    // The journal the loop itself writes: the runner hands it over.
    const createLoop = (given) => loop(at ? { ...given, journal: (claim) => lostAt(given.journal(claim), at.cuts, lose, at.written) } : given);
    runners.push(startRunner({ store, name: `runner-${n}`, ...POLL, ...LOST_LEASE, createLoop: runs.of(createLoop) }));
  };
  startOne(0);
  // At rest: ended, and with nothing that opens it again by itself.
  const settled = async (since = 0) => {
    let quiet = 0;
    return until(async () => {
      const now = await server.runs.get(RUN);
      const rests = now.runner === null && ["ended", "failed", "stopped"].includes(now.state) && (now.endedAt ?? 0) > since && runners.length === cut.length + 1;
      quiet = rests ? quiet || Date.now() : 0;
      return rests && Date.now() - quiet > QUIET_MS && now;
    }, "the run rests", 40_000 * (cut.length + 1));
  };
  await until(() => llm.seen.length >= 1, "the turn's request");
  const send = (text, id, more = {}) => server.command(RUN, { kind: "steer", body: { text, message_id: id, ...more } });
  if (message !== "none") {
    const waitIds = [(await send(WORDS, "m-waiting", message === "alone" ? { reopens: false } : {})).id];
    const steerIds = ["m-waiting"];
    for (let n = 1; n <= more; n++) {
      waitIds.push((await send(`Also this, ${n}.`, `m-more-${n}`)).id);
      steerIds.push(`m-more-${n}`);
    }
    await server.flush?.();
    // The runner has read the row, and the program has it queued.
    await until(() => waitIds.every((id) => delivered.has(id)), "the waiting message reached the runner");
    if (harness === "codex") await until(() => codexPlaced(server, steerIds), "Codex placed the waiting message");
  }
  if (ends === "stop" || ends === "cancel") await sendCommand(server, RUN, { kind: ends });
  if (behind) await send(SECOND, "m-second");
  await server.flush?.();
  llm.go();
  let end = await settled();
  const restMs = lostLast ? end.endedAt - lostLast : undefined;
  const count = (words) => llm.seen.map((body) => body.split(words).length - 1);
  const booked = async () => (await server.runs.get(RUN)).metrics?.requests ?? 0;
  const named = refusedMessagesOf((await server.commands(RUN, 0)).filter((one) => one.refused !== null), (text) => text).map((one) => [one.message_id, one.reason]);
  const rest = { end: end.state, summary: end.summary, bodies: count(WORDS), ...(behind || gap ? { second: count(SECOND) } : {}), booked: await booked(), named };
  const later = [];
  if (ends === "stop") for (const [text, id] of [["Go on.", "m-next"], [WORDS, "m-again"]]) {
    await server.runs.reopen(RUN, { kind: "steer", body: { text, message_id: id } });
    await server.flush?.();
    end = await settled(end.endedAt);
    const last = llm.seen.at(-1);
    later.push({ end: end.state, words: last.split(WORDS).length - 1, last: last.includes("Go on."), booked: await booked(), sent: llm.seen.length });
  }
  // An exact figure of the clock is no part of what two rows compare.
  t.diagnostic(`${harness} ${JSON.stringify({ ends, cut, message, behind, restMs, made, released, ...rest, later })}`);
  // A failed run is over for good: no later message can carry the named one along.
  if (end.state === "failed") await assert.rejects(server.runs.reopen(RUN, { kind: "steer", body: { text: "Go on.", message_id: "m-next" } }), { name: "RunFinal" });
  // The next runner waits out the lost one's claim (10 s), then the run rests by itself.
  if (lostLast) assert.ok(restMs < 30_000, `the run rests within 30 s of its last lost runner: ${restMs} ms`);
  assert.equal(released, made, "no computer is still held after the end");
  return { ...rest, later };
}

describe("a message at a Stop", { concurrency: AT_ONCE }, () => {
  for (const harness of Object.keys(PROGRAMS)) for (const handed of [false, true]) for (const alone of [false, true]) {
    // OpenCode takes no message mid-turn: there is no request of the turn in flight that could hold it.
    if (harness === "opencode" && handed) continue;
    test(`${harness}: a message ${handed ? "the model had read" : "the model had not read yet"} at a Stop${alone ? ", sent for that turn alone," : ""} reaches the next request once or is named as refused`, { timeout: 180_000 }, async (t) => {
      const seen = await row(t, harness, { handed, alone });
      assert.equal(seen.end, "ended");
      assert.equal(seen.last, true, "the next message reached the model");
      assert.equal(seen.hadIt, handed, "the row is the one it says it is");
      if (handed) assert.deepEqual(seen.refused, [], "a message the model had is not named as refused");
      assert.equal(seen.inNextRequest + seen.refused.length, 1, `once in the next request, or named as refused: ${JSON.stringify(seen)}`);
    });
  }
});

// Whoever wrote it, and whether the runner read it before the Stop or with it.
for (const harness of Object.keys(PROGRAMS)) describe(`${harness}: what waits at a Stop`, { concurrency: AT_ONCE }, () => {
  for (const event of [undefined, ...Object.keys(EVENTS)]) for (const samePass of [false, true]) for (const alone of [false, true]) {
    if (!event && !samePass) continue;
    test(`${event ?? "a message"} ${samePass ? "read together with" : "waiting at"} the Stop${alone ? ", sent for that turn alone, is named" : " is asked once"}`, { timeout: 180_000 }, async (t) => {
      const seen = await row(t, harness, { handed: false, alone, event, samePass });
      assert.deepEqual([seen.end, seen.hadIt, seen.last, seen.inNextRequest, seen.byItself, seen.refused.length], ["ended", false, true, alone ? 0 : 1, alone ? 0 : 1, alone ? 1 : 0], JSON.stringify(seen));
    });
  }
  for (const event of Object.keys(EVENTS)) for (const samePass of [false, true]) test(`${event} ${samePass ? "read together with" : "waiting at"} a cancel is named`, { timeout: 180_000 }, async (t) => {
    const seen = await row(t, harness, { handed: false, alone: false, kind: "cancel", event, samePass });
    assert.deepEqual([seen.end, seen.hadIt, seen.byItself, seen.refused.length], ["stopped", false, 0, 1], JSON.stringify(seen));
  });
});

describe("a message at a cancel, a lost runner or a failed turn", { concurrency: AT_ONCE }, () => {
  // A cancel ends the run for good, so there is no next request: a message the model never had is named.
  for (const harness of Object.keys(PROGRAMS)) {
    test(`${harness}: a message the model had not read yet at a cancel is named as refused`, { timeout: 180_000 }, async (t) => {
      const seen = await row(t, harness, { handed: false, alone: true, kind: "cancel" });
      assert.equal(seen.hadIt, false, "the row is the one it says it is");
      assert.equal(seen.inTranscript, 0, "a run that carries this one's conversation on is not told the person said it");
      assert.equal(seen.refused.length, 1, `named as refused: ${JSON.stringify(seen)}`);
    });
  }

  for (const harness of ["pi", "claude-agent", "codex"]) {
    test(`${harness}: a message the model had read at a cancel is not named as refused`, { timeout: 180_000 }, async (t) => {
      const seen = await row(t, harness, { handed: true, alone: true, kind: "cancel" });
      assert.deepEqual([seen.hadIt, seen.inTranscript, seen.refused.length], [true, 1, 0]);
    });
  }

  // The programs that take a message mid-turn from a queue of their own.
  for (const harness of ["pi", "codex"]) {
    test(`${harness}: two messages waiting at a Stop reach the next request once each, in the order they were sent`, { timeout: 180_000 }, async (t) => {
      const seen = await row(t, harness, { handed: false, alone: false, second: true });
      assert.deepEqual([seen.end, seen.inNextRequest, seen.second, seen.inOrder, seen.refused.length], ["ended", 1, 1, true, 0]);
    });

    for (const handed of [false, true]) test(`${harness}: a runner lost ${handed ? "after the model had" : "while"} a message ${handed ? "" : "waits "}leaves it to the next runner once`, { timeout: 180_000 }, async (t) => {
      const seen = await row(t, harness, { handed, alone: false, recovery: "runner" });
      assert.deepEqual([seen.end, seen.inLastRequest, seen.taken, seen.refused.length], ["ended", 1, true, 0]);
    });
  }

  // The Stop falls between the program's word that it placed the message and its request: taken, so never named as refused.
  for (const harness of ["pi", "claude-agent", "codex"]) test(`${harness}: a message placed the moment a Stop comes is in the next request once, never named as refused`, { timeout: 180_000 }, async (t) => {
    const seen = await row(t, harness, { handed: true, alone: true, atTaken: true });
    assert.deepEqual([seen.end, seen.last, seen.takenAtStop, seen.inNextRequest, seen.refused.length], ["ended", true, true, 1, 0]);
  });

  // The turn fails by itself with a message waiting in it, no Stop. A program that holds the message asks once more with it
  // inside the same open run, before any end of it is read; it is never asked after an end, one sent for that turn alone too.
  for (const harness of ["pi", "claude-agent", "codex"]) for (const alone of [false, true]) {
    test(`${harness}: a message${alone ? " sent for that turn alone" : ""} waiting in a turn that fails by itself is asked once before the run's end, or named as refused`, { timeout: 180_000 }, async (t) => {
      const seen = await row(t, harness, { handed: false, alone, failed: true });
      assert.equal(seen.withIt + seen.refused.length, 1, `in one request, or named as refused: ${JSON.stringify(seen)}`);
      if (alone) assert.deepEqual([seen.states.length, seen.claims], [2, 1], `one claim and one end, after every request: ${JSON.stringify(seen)}`);
    });
  }

  // The same turn, with no room under the run's cap for a request that holds the message: nothing is sent past the cap.
  test("codex: a message waiting in a turn that fails by itself is not sent past the run's cap", { timeout: 180_000 }, async (t) => {
    const seen = await row(t, "codex", { handed: false, alone: true, failed: true, capped: true });
    assert.deepEqual([seen.end, seen.sent, seen.withIt, seen.states.length, seen.claims], ["parked", 1, 0, 2, 1], JSON.stringify(seen));
    assert.match(seen.summary, /this run's cap is \$0\.15/, "refused at the cap, for no other reason");
  });
});

// Each of these replaces methods on prototypes that every Codex row of this process uses, so none runs beside another row.
for (const [recovery, what] of [
  ["runner", "a runner lost"],
  ["codex", "Codex killed"],
  ["handover", "a clean handover"],
]) test(`codex: ${what} between reading a message and its receipt leaves it in the next request once`, { timeout: 180_000 }, async (t) => {
  const appends = t.mock.method(NativeJournal.prototype, "append").mock;
  const read = FileTail.prototype.read;
  let first;
  let pending = [];
  let receipt;
  t.mock.method(FileTail.prototype, "read", function () {
    // Only the first drive stops here. Its replacement reads its own restored rollout.
    if (this === first) {
      receipt ??= pending[0] ?? read.call(this)[0];
      return [];
    }
    const lines = read.call(this);
    if (first) return lines;
    const at = lines.findIndex((line) => line.includes(WORDS) && JSON.parse(line).payload?.role === "user");
    if (at < 0) return lines;
    first = this;
    pending = lines.slice(at + 1);
    return lines.slice(0, at + 1);
  });
  const seen = await row(t, "codex", {
    handed: true, alone: false, recovery,
    beforeLoss: async () => {
      await until(() => receipt, "the receipt waits for the next read");
      assert.equal(JSON.parse(receipt).payload.item.client_id, "m-waiting");
      // Let everything the first read queued reach the log before the cut.
      const rollout = appends.calls.find((call) => call.arguments[0].startsWith("rollout:"));
      await rollout.this.flush();
    },
  });
  assert.equal(seen.end, "ended");
  assert.equal(seen.sent, 3, "one new request followed the interrupted one");
  assert.equal(seen.inLastRequest, 1);
});

/** pi's request finds no fresh usage and the run pauses for it; a person's message wakes it. `lost`: the runner that woke
 *  is lost as it places that message ("place") or as it writes the run's end ("end"). `fails`: the turn of that message
 *  fails so ("fail", "break") with another message waiting in it. */
async function wokenPlay(t, { lost, fails }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "message-at-stop-"));
  const opened = await stores({ runners: 3, t });
  const { server } = opened;
  const runners = [];
  const runs = runsOfLoops();
  // Before the clean-up, so that it closes first: a killed runner's run ends once the request it waits on is gone.
  const llm = await model(t, [fails]);
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    try {
      await runs.ended();
    } finally {
      await release(opened);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  if (!fails) llm.go();
  await server.agents.create({ id: "agent-2", name: "Agent" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer briefly.", harness: "pi", tools: ["read"] } });
  await server.runs.create({ id: RUN, agentId: "agent-2", revisionId: "rev-2" }, { body: { input: { content: "Say hello." }, title: "t", place: { mode: "runner" }, harness: "pi", model: PROGRAMS.pi.model, max_cost_usd: 5 } });
  await server.flush?.();
  let stale = true;
  let armed = false;
  const delivered = new Set();
  const startOne = (n) => {
    const store = opened.runners[n];
    const deps = {
      env: { [DATA_ENV]: dir }, data: dir, store, sealKey: Buffer.alloc(32, 7), journal: (claim) => store.journal(claim),
      routeOf: async () => ({ model: "faux-1", provider: { api: "anthropic-messages", origin: llm.url, credential: () => `routecredential${"r".repeat(12)}` }, fetch: globalThis.fetch, price: () => 0.1, cost: { input: 0, output: 50, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1_000 }),
      computerForClaim: async () => ({ release: async () => {} }),
    };
    const loop = createDispatchLoop({ launchOf: (id) => store.runs.launch(id), resolve: (name, given) => (name === "pi" ? watchLoop(createAdapterLoop(async (claim, run) => {
      const spec = await PROGRAMS.pi.spec(given, run, deps, claim);
      return { ...spec, runCap: { ...spec.runCap, async turnBudget() {
        if (stale) throw Object.assign(new Error("no fresh cut"), { name: "UsageCutUnavailable" });
        return { spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0, guardUsd: 1000 };
      } } };
    }), { delivered }) : undefined) });
    const lose = () => {
      runners[n].kill();
      opened.clock.skewMs += LOST_LEASE.leaseMs + 1;
      startOne(n + 1);
    };
    const cuts = (writes) => armed && (lost === "end" ? CUTS.end.cuts(writes) : writes.some((one) => one.type === "submission" && String(one.value?.requestId ?? "").startsWith("agentrun:command:")));
    const createLoop = (given) => loop(lost && n === 0 ? { ...given, journal: (claim) => lostAt(given.journal(claim), cuts, lose) } : given);
    runners.push(startRunner({ store, name: `runner-${n}`, ...POLL, ...LOST_LEASE, createLoop: runs.of(createLoop) }));
  };
  startOne(0);
  const parked = await until(async () => { const now = await server.runs.get(RUN); return now.state === "parked" && now.runner === null && now; }, "the run pauses for fresh usage", 60_000);
  assert.match(parked.summary, /usage.*stale/i);
  stale = false;
  armed = true;
  await server.command(RUN, { kind: "steer", body: { text: WORDS, message_id: "m-waiting" } });
  await server.flush?.();
  if (fails) {
    await until(() => llm.seen.length >= 1, "the woken turn's request");
    const waiting = await server.command(RUN, { kind: "steer", body: { text: SECOND, message_id: "m-second", reopens: false } });
    await server.flush?.();
    // The runner has read the row, and pi has it queued.
    await until(() => delivered.has(waiting.id), "the waiting message reached the runner");
    llm.go();
  }
  let last;
  const end = await until(async () => { last = await server.runs.get(RUN); return ["ended", "failed", "stopped"].includes(last.state) && last.runner === null && last; }, () => `the woken run rests: ${JSON.stringify([last.state, last.summary])}`, 60_000);
  // Each request the run's money was held for is booked: nothing is held after the end.
  const { entries } = await journalRecords(server.readJournal(RUN), ctx);
  const turns = (kind) => entries.filter((one) => one.kind === kind).map((one) => one.data.turn);
  const booked = new Set(turns("runner.turn"));
  const seen = { end: end.state, summary: end.summary, bodies: llm.seen.map((body) => body.split(WORDS).length - 1), second: llm.seen.map((body) => body.split(SECOND).length - 1), booked: end.metrics?.requests ?? 0, held: turns("runner.request").filter((turn) => !booked.has(turn)), named: (await server.commands(RUN, 0)).filter((one) => one.refused !== null).map((one) => one.body.message_id) };
  t.diagnostic(`pi woken ${JSON.stringify({ lost, fails, runners: runners.length, ...seen })}`);
  if (lost) assert.equal(runners.length, 2, "the runner was lost");
  return seen;
}

describe("another program's runner lost at the end of a failed turn", { concurrency: AT_ONCE }, () => {
  // The other programs' turn fails with a message waiting in it, and the runner is lost as it writes the run's end.
  for (const harness of Object.keys(PROGRAMS).filter((one) => one !== "pi")) for (const message of ["alone", "free"]) {
    test(`${harness}: the turn failed, the message ${message}, its runner lost at the end: the message is asked once, or named`, { timeout: 180_000 }, async (t) => {
      const seen = await cutPlay(t, { harness, ends: "failed", cut: ["end"], message });
      assert.deepEqual(seen.bodies.slice(0, FAILS[harness] ?? 1), Array(FAILS[harness] ?? 1).fill(0), "no request of the failed turn held it");
      assert.equal(seen.booked, seen.bodies.length, "each request booked once");
      assert.equal(seen.bodies.filter((one) => one > 0).length + seen.named.length, 1, `in one request, or named as refused: ${JSON.stringify(seen)}`);
    });
  }
});

// A turn of pi's is over, and its runner is lost before the run's end is written: the next one writes that end. The
// message that waited is the row's to say, never pi's to ask, and the run rests as it does with no message.
describe("pi: a runner lost before the end of a turn a message waited in", { concurrency: AT_ONCE }, () => {
  for (const message of ["alone", "free"]) for (const cut of [["end"], ["end", "take-back"], ["end", "end"]]) {
    test(`the turn failed, the message ${message}, lost at ${cut.join(" and ")}: failed, one request, the message named`, { timeout: 180_000 }, async (t) => {
      const [seen, twin] = await Promise.all([cutPlay(t, { ends: "failed", cut, message }), cutPlay(t, { ends: "failed", cut: ["end"], message: "none" })]);
      assert.deepEqual([seen.end, seen.summary, seen.bodies, seen.booked], [twin.end, twin.summary, twin.bodies, twin.booked]);
      assert.deepEqual([seen.end, seen.bodies, seen.booked], ["failed", [0], 1]);
      assert.deepEqual(seen.named.map(([id]) => id), ["m-waiting"]);
    });
  }

  test("the turn failed, twelve messages waiting, lost at the end: no request, all named", { timeout: 180_000 }, async (t) => {
    const seen = await cutPlay(t, { ends: "failed", cut: ["end"], message: "alone", more: 11 });
    assert.deepEqual([seen.end, seen.bodies, seen.booked, seen.named.length], ["failed", [0], 1, 12]);
  });

  for (const message of ["alone", "free"]) for (const cut of [["end"], ["end", "end"]]) {
    test(`a person's Stop, the message ${message}, lost at ${cut.join(" and ")}: as a Stop whose end was written`, { timeout: 180_000 }, async (t) => {
      const [seen, twin] = await Promise.all([cutPlay(t, { ends: "stop", cut, message }), cutPlay(t, { ends: "stop", cut: [], message })]);
      assert.deepEqual(seen, twin);
      assert.equal(seen.booked, seen.bodies.length, "each request booked once, the one the Stop cut too");
      // Alone: named, in no request, the next message's included, until the person sends it again.
      if (message === "alone") assert.deepEqual([seen.end, seen.bodies, seen.named.map(([id]) => id), seen.later.map((one) => one.words)], ["stopped", [0], ["m-waiting"], [0, 1]]);
      // Free: it opens the run again by itself, once.
      else assert.deepEqual([seen.end, seen.bodies, seen.named, seen.later[0].words], ["ended", [0, 1], [], 1]);
    });
  }

  test("a person's Stop and a message sent after it, lost at the end: each asked once, in order", { timeout: 180_000 }, async (t) => {
    const [seen, twin] = await Promise.all([cutPlay(t, { ends: "stop", cut: ["end"], message: "free", behind: true }), cutPlay(t, { ends: "stop", cut: [], message: "free", behind: true })]);
    assert.deepEqual([seen.bodies.at(-1), seen.second.at(-1), seen.named], [1, 1, []]);
    assert.ok(Math.max(...seen.bodies, ...seen.second) === 1, JSON.stringify(seen));
    assert.deepEqual(seen, twin);
  });

  test("the turn answered, lost at the end: the message is asked once and not named", { timeout: 180_000 }, async (t) => {
    const seen = await cutPlay(t, { ends: "answered", cut: ["end"], message: "alone" });
    assert.deepEqual([seen.end, seen.bodies, seen.booked, seen.named], ["ended", [0, 1], 2, []]);
  });

  test("the turn answered, another message sent while no runner is there: each asked once, none named", { timeout: 180_000 }, async (t) => {
    const seen = await cutPlay(t, { ends: "answered", cut: ["end"], message: "alone", gap: true });
    assert.deepEqual([seen.end, seen.bodies.at(-1), seen.second.at(-1), seen.booked, seen.named], ["ended", 1, 1, seen.bodies.length, []]);
  });

  test("the turn failed, another message sent while no runner is there: no request, both named", { timeout: 180_000 }, async (t) => {
    const seen = await cutPlay(t, { ends: "failed", cut: ["end"], message: "alone", gap: true });
    assert.deepEqual([seen.end, seen.bodies, seen.second, seen.booked, seen.named.map(([id]) => id)], ["failed", [0], [0], 1, ["m-waiting", "m-gap"]]);
  });

  test("a run paused for fresh usage is woken by a message, its runner lost as it places it: as with no runner lost", { timeout: 180_000 }, async (t) => {
    const [seen, twin] = await Promise.all([wokenPlay(t, { lost: "place" }), wokenPlay(t, {})]);
    assert.deepEqual(seen, twin);
    assert.deepEqual([seen.bodies, seen.booked, seen.held, seen.named], [[1], 2, [], []]);
  });

  for (const fails of ["fail", "break"]) test(`a run paused for fresh usage is woken by a message, that turn ${fails === "fail" ? "is refused" : "breaks off"} with another message waiting, lost at the end: failed, no request more, the waiting one named`, { timeout: 180_000 }, async (t) => {
    const [seen, twin] = await Promise.all([wokenPlay(t, { lost: "end", fails }), wokenPlay(t, { fails })]);
    assert.deepEqual(seen, twin);
    assert.deepEqual([seen.end, seen.bodies, seen.second, seen.booked, seen.held, seen.named], ["failed", [1], [0], 2, [], ["m-second"]]);
  });

  for (const cut of [["end"], ["end", "end"]]) test(`a cancel, lost at ${cut.join(" and ")}: nothing is asked, the message is named`, { timeout: 180_000 }, async (t) => {
    const [seen, twin] = await Promise.all([cutPlay(t, { ends: "cancel", cut, message: "free" }), cutPlay(t, { ends: "cancel", cut: [], message: "free" })]);
    assert.deepEqual([seen.bodies, seen.booked, seen.named.map(([id]) => id)], [[0], 1, ["m-waiting"]]);
    assert.deepEqual(seen, twin);
  });
});
