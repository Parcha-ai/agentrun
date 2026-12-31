// The server's notes about the run's computer, as every program's conversation holds them: said once, then in every later
// request at the same place, whether the turn goes on after an approval, the next message comes on another new computer, or
// the runner is lost with the note's request unanswered; and nowhere the person's own words. The same rows for every
// program, through the real store, runner and loop, against a stand-in model on loopback.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { model, PROGRAMS, RUN, until, WORDS } from "./message-programs.mjs";
import { release, runsOfLoops, stores } from "./runner-support.mjs";
import { linkHarnesses } from "./support.mjs";

const { structureProblem } = await import("@parcha/agentrun-harness-claude/testing");
const { startRunner } = await import("../dist/runner/runner.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { DATA_ENV } = await import("../dist/server-fs.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { computerFilesNote, computerReachNote, computerReplacedNote } = await import("../dist/workspace/computer-deps.js");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
after(closeOpenSessions);

const REPLACED = computerReplacedNote({ kind: "desktop" });
const FIRST = "Say hello.";
const NOTE = /AgentRun server note: [^<]*/g;

/** A run of `harness` against a model that takes `steps`; `replaced(n)`: the n-th claim's computer replaced another. */
async function open(t, harness, { steps, replaced, keep, leaseMs = 30_000 }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "computer-note-"));
  const opened = await stores({ runners: 2, t });
  const { server } = opened;
  const runners = [];
  const runs = runsOfLoops();
  // Before the clean-up, so that it closes first: a killed runner's run ends once the request it waits on is gone.
  const llm = await model(t, steps);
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
  if (harness !== "pi") await linkHarnesses(dir);
  await server.settings.put("approvers", { approvers: true });
  await server.agents.create({ id: "agent-2", name: "Agent" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer briefly.", harness, tools: ["read"], toolSettings: { read: { permission: "ask" } } } });
  await server.runs.create({ id: RUN, agentId: "agent-2", revisionId: "rev-2" }, { body: { input: { content: FIRST }, title: "t", place: { mode: "runner" }, harness, model: program.model, max_cost_usd: 5 } });
  await server.flush?.();
  let claims = 0;
  const notes = [];
  const logs = [];
  const start = (n) => {
    const store = opened.runners[n];
    keep?.(store);
    const deps = {
      log: line => logs.push(line),
      env: { ...program.env(llm.url), ...(keep ? { AGENTRUN_KEEP: "1" } : {}), [DATA_ENV]: dir }, data: dir, store, sealKey: Buffer.alloc(32, 7), journal: (claim) => store.journal(claim),
      routeOf: async () => ({ model: "faux-1", provider: { api: "anthropic-messages", origin: llm.url, credential: () => `routecredential${"r".repeat(12)}` }, fetch: globalThis.fetch, price: () => 0.1, cost: { input: 0, output: 50, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1_000 }),
      computerForClaim: async () => ({ release: async () => {} }),
    };
    const lasting = { computerReachNote: computerReachNote({ kind: "desktop", reach: "none" }), computerFilesNote: computerFilesNote({ kind: "desktop", screenshot: true, writes: true }) };
    notes.splice(0, notes.length, lasting.computerReachNote, lasting.computerFilesNote);
    const createLoop = createDispatchLoop({ launchOf: (id) => store.runs.launch(id), resolve: (name, given) => (name === harness ? createAdapterLoop(async (claim, run) => {
      claims += 1;
      return { ...(await program.spec(given, run, deps, claim)), ...lasting, ...(replaced(claims) ? { computerNote: REPLACED } : {}) };
    }) : undefined) });
    runners.push(startRunner({ store, name: `runner-${n}`, leaseMs, renewEveryMs: Math.min(5_000, leaseMs / 5), stopMarginMs: leaseMs / 5, createLoop: runs.of(createLoop) }));
    return runners.at(-1);
  };
  const rests = (state) => until(async () => {
    const row = await server.runs.get(RUN);
    assert.ok(row.runner !== null || [state, "queued", "running", "parked"].includes(row.state), JSON.stringify(row));
    return row.state === state && row.runner === null && row;
  }, `the run is ${state}`);
  const approve = async () => {
    const ask = (await journalRecords(server.readJournal(RUN), ctx)).entries.find((one) => one.kind === "agentrun.ask");
    await sendCommand(server, RUN, { kind: "approve", body: { approval: ask.data.callId } });
  };
  /** The notes in each request, in order: the message that holds each, and its words. */
  const held = () => llm.seen.map((text) => {
    const body = JSON.parse(text);
    return (body.messages ?? body.input).flatMap((message, at) => (JSON.stringify(message).match(NOTE) ?? []).map((words) => [at, words]));
  });
  return { server, llm, start, rests, approve, held, notes, logs, claims: () => claims };
}

/** What a request holds right after each call: its result, or a provider refuses the request. */
const afterCalls = (text) => {
  const body = JSON.parse(text);
  const parts = (body.messages ?? body.input).flatMap((message) => (Array.isArray(message.content) ? message.content.map((part) => part.type) : [message.type ?? message.role]));
  return parts.flatMap((type, at) => (type === "tool_use" || type === "function_call" ? [parts[at + 1]] : []));
};
/** Why a provider that holds a request to the Messages API's structure (roles in turn, a call's results first) refuses
 *  one of these. */
const refusals = (seen) => seen.flatMap((text) => structureProblem(JSON.parse(text).messages ?? [{ role: "user", content: "-" }]) ?? []);
/** Each request begins with the notes the one before it held, at the same places. */
const keepsPlaces = (held) => held.forEach((now, n) => n > 0 && assert.deepEqual(now.slice(0, held[n - 1].length), held[n - 1], `request ${n + 1} holds the earlier ones where they were: ${JSON.stringify(held)}`));

for (const harness of Object.keys(PROGRAMS)) describe(`${harness}: the notes about its computer`, { concurrency: 2 }, () => {
  test("a turn that goes on after an approval on a new computer, then a message on another: each note said once, kept where it was said, and never the person's words", { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, { steps: ["read"], replaced: (claim) => claim > 1 });
    run.start(0);
    run.llm.go();
    await run.rests("parked");
    await run.approve();
    await run.rests("ended");
    const before = run.llm.seen.length;
    await run.server.runs.reopen(RUN, { kind: "steer", body: { text: WORDS, message_id: "m-1" } });
    await until(() => run.llm.seen.length > before, "the message's request");
    await run.rests("ended");
    const held = run.held();
    keepsPlaces(held);
    assert.deepEqual(refusals(run.llm.seen), [], "a strict provider takes every request");
    assert.deepEqual(run.llm.seen.flatMap(afterCalls).filter((type) => type !== "tool_result" && type !== "function_call_output"), [], "a call's result comes right after it, the note behind them");
    assert.deepEqual(held.map((one) => one.map(([, words]) => words)), [run.notes, [...run.notes, REPLACED], [...run.notes, REPLACED, REPLACED]], "the reach and the files from the first request on, and each new computer from its own");
    const rows = await runTimeline(run.server, RUN, ctx, { settled: true });
    const told = rows.filter((row) => row.summary?.startsWith("AgentRun: "));
    assert.equal(told.length, 4, `a row each: ${JSON.stringify(told.map((row) => row.summary))}`);
    assert.doesNotMatch(JSON.stringify(rows.filter((row) => row.kind === "user_message")), /server note|was replaced|system-reminder/, "no person's row holds one");
    assert.deepEqual(rows.filter((row) => row.kind === "user_message").map((row) => row.text), [FIRST, WORDS], "the person's two messages, as sent");
  });

  test("its runner is lost with the note's request unanswered, and the next computer is new too: the note is there once", { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, { steps: ["silent"], replaced: () => true, leaseMs: 10_000 });
    const first = run.start(0);
    await until(() => run.llm.seen.length === 1, "the first request");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    first.kill();
    run.start(1);
    await run.rests("ended");
    const held = run.held();
    assert.deepEqual(refusals(run.llm.seen), [], "a strict provider takes every request");
    assert.deepEqual(held.at(-1).map(([, words]) => words).toSorted(), [...run.notes, REPLACED].toSorted(), JSON.stringify(held));
    const told = (await runTimeline(run.server, RUN, ctx, { settled: true })).filter((row) => row.summary?.startsWith("AgentRun: "));
    assert.equal(told.length, 3, `a row each: ${JSON.stringify(told.map((row) => row.summary))}`);
  });
});

const keepKey = "offload_keep:" + RUN;
for (const harness of ["pi", "opencode"]) test(harness + " sees the kept computer before each turn and its end once", { timeout: 60000 }, async t => {
  const run = await open(t, harness, { steps: [], replaced: () => false, keep: () => {} });
  const at = Date.now();
  const living = { id: "keep_test", state: "living", name: "demo", because: "Show the page.", made_at: at, stood_at: at, until: at + 600000 };
  await run.server.settings.putIfAbsent(keepKey, living);
  run.start(0);
  await until(() => run.llm.seen.length === 1, "first request");
  await sendCommand(run.server, RUN, { kind: "steer", body: { text: "Second request.", message_id: "m-1", answers: false } });
  run.llm.go();
  await run.rests("ended");
  assert.equal(run.claims(), 1);
  const again = async (text, n) => {
    await run.server.runs.reopen(RUN, { kind: "steer", body: { text, message_id: "m-" + n } });
    await until(() => run.llm.seen.length > n, text);
    await run.rests("ended");
  };
  await again("After rest.", 2);
  await run.server.settings.replaceIf(keepKey, living, { ...living, state: "ended", why: "time" });
  await again("After end.", 3);
  await again("Once more.", 4);
  assert.equal(run.llm.seen.length, 5);
  for (const [i, text] of [FIRST, "Second request.", "After rest.", "After end."].entries()) {
    const request = run.llm.seen[i];
    const note = request.lastIndexOf("Kept computer demo");
    assert.ok(note >= 0 && note < request.lastIndexOf(text), "note before " + text);
    assert.equal((request.match(/Kept computer demo/g) ?? []).length, i + 1);
  }
  assert.equal((run.llm.seen[4].match(/Kept computer demo ended/g) ?? []).length, 1);
  assert.equal((await run.server.settings.get(keepKey)).noted, true);
});

test("a failed keep read lets the message through", async t => {
  let reads = 0;
  const run = await open(t, "pi", { steps: [], replaced: () => false, keep(store) {
    const get = store.settings.get.bind(store.settings);
    store.settings.get = async key => {
      if (key === keepKey) { reads++; throw Error("unavailable"); }
      return get(key);
    };
  } });
  run.start(0);
  run.llm.go();
  await run.rests("ended");
  assert.equal(run.llm.seen.length, 1);
  assert.equal(reads, 1);
  assert.equal(run.logs.filter(line => line.includes("kept computer")).length, 1);
});
