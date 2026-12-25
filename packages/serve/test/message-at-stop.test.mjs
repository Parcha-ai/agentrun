// A person's message accepted while a turn works, then a Stop: whether the program had been handed it or not, it is not
// lost. After the next message ("Go on.") the model has it exactly once, or the run says that it was not carried out
// (refused_messages). The same row for every program, through the real store, runner and loop. The model is a server on
// loopback that holds a request open until the Stop cuts it. Claude Code and Codex are the pinned programs; OpenCode is
// its stand-in.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { stranger } from "./fixtures/stranger.mjs";
import { release, stores } from "./runner-support.mjs";
import { linkHarnesses } from "./support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { DATA_ENV } = await import("../dist/server-fs.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { refusedMessagesOf } = await import("../dist/store-view.js");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
after(closeOpenSessions);

const RUN = "run-1";
const WORDS = "Waiting-words-42";
const SECOND = "Second-words-43";
const until = async (done, what, ms = 60_000) => {
  for (const end = Date.now() + ms; ; await new Promise((resolve) => setTimeout(resolve, 25))) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${typeof what === "function" ? what() : what}`);
  }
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

/** The model: `steps[n]` is what request n gets ("silent", "hold", "read", "fail", else an answer), the first one once `go` is called.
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

async function row(t, harness, options) {
  const seen = await play(t, harness, options);
  t.diagnostic(`${harness} ${JSON.stringify({ ...options, ...seen })}`);
  // A run parked at its cap has no totals yet.
  if (!options.capped) assert.equal(seen.booked.requests, seen.sent, "each request sent is booked once, one a Stop cut too");
  return seen;
}

/** What became of the waiting message. `handed`: the model had it in a request before the Stop. `alone`: sent for the turn
 *  in flight alone (`expect_mode` steer), so it never opens the run again. `second`: another message waits behind it.
 *  `atTaken`: the Stop comes the moment the row says taken, before the request that holds the message. `lost`: no Stop,
 *  the runner is lost instead and the next one goes on. `failed`: no Stop, the model refuses the turn's request while the
 *  message waits behind it. `capped`: the message is too long for what the run's cap leaves. */
async function play(t, harness, { handed, alone, kind = "stop", second = false, atTaken = false, lost = false, failed = false, capped = false }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "message-at-stop-"));
  const opened = await stores({ runners: 2 });
  const { server } = opened;
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    await release(opened);
    rmSync(dir, { recursive: true, force: true });
  });
  const program = PROGRAMS[harness];
  const llm = await model(t, failed ? ["fail"] : handed ? ["read", "hold"] : ["silent"]);
  if (harness !== "pi") await linkHarnesses(dir);
  await server.agents.create({ id: "agent-2", name: "Agent" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer briefly.", harness, tools: ["read"] } });
  await server.runs.create({ id: RUN, agentId: "agent-2", revisionId: "rev-2" }, { body: { input: { content: "Say hello." }, title: "t", place: { mode: "runner" }, harness, model: program.model, ...(capped ? { max_cost_usd: 0.15 } : harness === "pi" ? { max_cost_usd: 5 } : {}) } });
  await server.flush?.();
  const depsOn = (store) => ({
    env: { ...program.env(llm.url), [DATA_ENV]: dir }, data: dir, store, sealKey: Buffer.alloc(32, 7), journal: (claim) => store.journal(claim),
    routeOf: async () => ({ model: "faux-1", provider: { api: "anthropic-messages", origin: llm.url, credential: () => `routecredential${"r".repeat(12)}` }, fetch: globalThis.fetch, price: () => 0.1, cost: { input: 0, output: 50, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1_000 }),
    computerForClaim: async () => ({ release: async () => {} }),
  });
  const startOne = (name, store) => runners.push(startRunner({ store, name, leaseMs: lost ? 10_000 : 30_000, renewEveryMs: lost ? 1_000 : 5_000, stopMarginMs: lost ? 2_000 : 5_000, createLoop: createDispatchLoop({ launchOf: (id) => store.runs.launch(id), resolve: (name, given) => (name === harness ? createAdapterLoop((claim, run) => program.spec(given, run, depsOn(store), claim)) : undefined) }) }));
  startOne("runner-a", opened.runners[0]);
  const state = async () => JSON.stringify([await server.runs.get(RUN), llm.seen.length]);
  let last = "";
  const requests = (n) => until(async () => ((last = await state()), llm.seen.length >= n), () => `request ${n}: ${last}`);
  const settled = async (since = 0) => until(async () => { const now = await server.runs.get(RUN); last = await state(); return now.runner === null && ((capped && now.state === "parked") || (["ended", "failed", "stopped"].includes(now.state) && (now.endedAt ?? 0) > since)) && now; }, () => `the run settles: ${last}`);
  await requests(1);
  const waiting = await server.command(RUN, { kind: "steer", body: { text: capped ? `${WORDS} ${"x".repeat(300_000)}` : WORDS, message_id: "m-waiting", ...(alone ? { reopens: false } : {}) } });
  if (second) await server.command(RUN, { kind: "steer", body: { text: SECOND, message_id: "m-second", ...(alone ? { reopens: false } : {}) } });
  await server.flush?.();
  // The runner has read the row, and the program has it where it takes one mid-turn (the capped row's long one takes longer).
  await new Promise((resolve) => setTimeout(resolve, capped ? 7_000 : 2_000));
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
  }
  if (lost) {
    runners[0].kill();
    startOne("runner-b", opened.runners[1]);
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
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const end = await settled();
    watching = false;
    await watch;
    const claims = (await runTimeline(server, RUN, ctx)).filter((one) => one.kind === "phase" && /^Run by runner/.test(one.text ?? one.summary ?? "")).length;
    return { end: end.state, summary: end.summary, states: states.map((one) => one.split(" ")[0]), claims, booked: await booked(), sent: llm.seen.length, takenBefore, taken: await isTaken(), withIt: llm.seen.filter((text) => text.includes(WORDS)).length, inLastRequest: llm.seen.at(-1).split(WORDS).length - 1, refused: refusedMessagesOf((await server.commands(RUN, 0)).filter((one) => one.refused !== null), (text) => text).map((one) => one.reason) };
  }
  const before = llm.seen.length;
  assert.equal((await server.runs.get(RUN)).state, "running", `the turn is still open at the Stop, after ${before} requests`);
  const hadIt = llm.seen.some((text) => text.includes(WORDS));
  const rowAtStop = (await server.commands(RUN, 0)).find((one) => one.id === waiting.id);
  await sendCommand(server, RUN, { kind });
  await server.flush?.();
  await settled();
  llm.answerAll();
  // A message that opens the run again by itself has its turn first.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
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
    const seen = await row(t, harness, { handed, alone: false, lost: true });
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
