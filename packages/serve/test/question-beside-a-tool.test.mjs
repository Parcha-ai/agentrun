// A question to the person in the same answer as other calls: the other calls finish, each once, then the run waits for the
// person, showing every question it asked, and sends nothing until they answer. The same rows for every program, through
// the real store, runner and loop, against a stand-in model on loopback.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { model, PROGRAMS, RUN, until, WORDS } from "./message-programs.mjs";
import { release, stores } from "./runner-support.mjs";
import { linkHarnesses } from "./support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { DATA_ENV } = await import("../dist/server-fs.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { askedInOpenTurn, runTimeline, turnEndedOnAsk } = await import("../dist/store-reads/journal.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
after(closeOpenSessions);

/** A run whose first answer makes the calls of `round`. `approval`: its writes ask a person first. `cap`: the run's cap is
 *  spent once that answer is in. `lose`: its runner can be lost (a short lease). `hang`: the first runner's writes never
 *  end. `origin`: what started the run, when no person did. */
async function open(t, harness, round, { approval = false, cap = false, lose = false, hang = false, origin } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "question-beside-"));
  const opened = await stores({ runners: 2, t });
  const { server } = opened;
  const runners = [];
  const hung = [];
  t.after(async () => {
    for (const letGo of hung) letGo();
    for (const runner of runners) await runner.close().catch(() => {});
    await release(opened);
    rmSync(dir, { recursive: true, force: true });
  });
  const program = PROGRAMS[harness];
  const llm = await model(t, [round]);
  if (harness !== "pi") await linkHarnesses(dir);
  await server.settings.put("approvers", { approvers: true });
  await server.agents.create({ id: "agent-2", name: "Agent" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer briefly.", harness, tools: ["read", "write", "ask_person"], toolSettings: { write: { permission: approval ? "ask" : "allow" } } } });
  await server.runs.create({ id: RUN, agentId: "agent-2", revisionId: "rev-2" }, { body: { input: { content: "Say hello." }, ...(origin ? { input_origin: origin, trigger: { id: origin.trigger_id } } : {}), title: "t", place: { mode: "runner" }, harness, model: program.model, max_cost_usd: 5 } });
  await server.flush?.();
  let shut = cap;
  const startOne = (n) => {
    const store = opened.runners[n];
    const deps = {
      env: { ...program.env(llm.url), [DATA_ENV]: dir }, data: dir, store, sealKey: Buffer.alloc(32, 7), journal: (claim) => store.journal(claim),
      routeOf: async () => ({ model: "faux-1", provider: { api: "anthropic-messages", origin: llm.url, credential: () => `routecredential${"r".repeat(12)}` }, fetch: globalThis.fetch, price: () => 0.1, cost: { input: 0, output: 50, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 8192 }),
      computerForClaim: async () => ({ release: async () => {} }),
    };
    const createLoop = createDispatchLoop({ launchOf: (id) => store.runs.launch(id), resolve: (name, given) => (name === harness ? createAdapterLoop(async (claim, run) => {
      const made = await program.spec(given, run, deps, claim);
      const spec = !hang || n > 0 ? made : { ...made, session: { ...made.session, tools: made.session.tools.map((tool) => (tool.name === "write" ? { ...tool, call: () => new Promise((resolve) => hung.push(() => resolve({ text: "let go" }))) } : tool)) } };
      if (!cap) return spec;
      return { ...spec, runCap: { ...spec.runCap, turnBudget: async () => ({ spentUsd: shut && llm.seen.length >= 1 ? 5 : 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0, guardUsd: 1000 }) } };
    }) : undefined) });
    const times = lose ? { leaseMs: 10_000, renewEveryMs: 1_000, stopMarginMs: 2_000 } : { leaseMs: 30_000, renewEveryMs: 5_000, stopMarginMs: 5_000 };
    runners.push(startRunner({ store, name: `runner-${n}`, ...times, createLoop }));
  };
  startOne(0);
  const recordOf = async () => (await journalRecords(server.readJournal(RUN), ctx)).entries;
  const rest = (what) => {
    let last;
    let quiet = 0;
    return until(async () => {
      last = await server.runs.get(RUN);
      const now = ["parked", "ended", "failed", "stopped"].includes(last.state) && last.runner === null;
      quiet = now ? quiet || Date.now() : 0;
      return now && Date.now() - quiet >= 1_200 && last;
    }, () => `${what}: ${JSON.stringify([last?.state, last?.summary, last?.runner, llm.seen.length])}`, 60_000);
  };
  const timeline = () => runTimeline(server, RUN, ctx);
  const now = async () => ({ view: await viewOverStore(server, RUN, { origin: "https://run.test", serverSecrets: () => [] }), rows: await timeline() });
  const look = async (what) => {
    const row = await rest(what);
    const { view, rows } = await now();
    const seen = {
      state: row.state, status: view.status, pending: view.pending?.kind, question: view.pending?.question, sent: llm.seen.length,
      calls: rows.filter((one) => one.kind === "tool_result").map((one) => `${one.tool_name}:${one.tool_status}`).sort(),
      said: rows.filter((one) => ["text_block", "final_answer"].includes(one.kind)).length,
      words: llm.seen.map((body) => body.split(WORDS).length - 1),
    };
    t.diagnostic(`${harness} ${round} ${what}: ${JSON.stringify(seen)}`);
    return seen;
  };
  const command = async (kind, body) => {
    await sendCommand(server, RUN, { kind, body });
    await server.flush?.();
  };
  await until(() => llm.seen.length >= 1, "the first request");
  llm.go();
  return {
    llm, look, command, recordOf, hung, now, timeline,
    loseRunner: () => (runners[0].kill(), startOne(1)),
    answer: () => command("steer", { text: WORDS, message_id: "m-1" }),
    raise: async () => ((shut = false), command("raise", { capUsd: 50 })),
    decide: async (kind) => {
      const ask = (await recordOf()).findLast((one) => one.kind === "agentrun.ask");
      await command(kind, { approval: ask.data.callId });
    },
  };
}
const QUESTION = { alone: "Which ask-1?", both: "Which ask-1?\n\nWhich ask-2?" };
const waits = (seen, question, calls) => assert.deepEqual([seen.state, seen.status, seen.question, seen.sent, seen.calls, seen.said], ["parked", "input_required", question, 1, calls, 0], "it waits for the person, each call finished once, nothing sent or said after");
const goesOn = (seen, calls) => assert.deepEqual([seen.state, seen.words, seen.calls], ["ended", [0, 1], calls], "the answer is in the next request, once, and no call ran again");
const ASKED = "ask_person:success";
const WROTE = "write:success";

for (const harness of Object.keys(PROGRAMS)) describe(`${harness}: a question beside another call`, { concurrency: 3 }, () => {
  for (const [name, round, question, calls] of [
    ["first", ["ask-1", "write-1"], QUESTION.alone, [ASKED, WROTE]],
    ["last", ["write-1", "ask-1"], QUESTION.alone, [ASKED, WROTE]],
    ["in the middle", ["write-1", "ask-1", "write-2"], QUESTION.alone, [ASKED, WROTE, WROTE]],
    ["beside a call that fails", ["ask-1", "read-1"], QUESTION.alone, [ASKED, "read:failed"]],
    ["twice", ["ask-1", "ask-2"], QUESTION.both, [ASKED, ASKED]],
    ["twice, a call between", ["ask-1", "write-1", "ask-2"], QUESTION.both, [ASKED, ASKED, WROTE]],
  ]) test(`${name}: the calls finish, the run waits, the answer is asked once`, { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, round);
    waits(await run.look("waits"), question, calls);
    await run.answer();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    goesOn(await run.look("answered"), calls);
  });

  // OpenCode makes an answer's calls one after another: a question behind a call that waits for an approval has not reached
  // the run when it parks, so only the question before it is a row of its.
  for (const [name, round] of [["first", ["ask-1", "write-1"]], ...(harness === "opencode" ? [] : [["last", ["write-1", "ask-1"]]])]) test(`${name}, beside a call that needs an approval: the approval first, then the question`, { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, round, { approval: true });
    const asked = await run.look("at the approval");
    assert.deepEqual([asked.state, asked.pending, asked.sent], ["parked", "approval", 1]);
    await run.decide("approve");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const seen = await run.look("approved");
    assert.deepEqual([seen.state, seen.pending, seen.question], ["parked", "question", QUESTION.alone]);
    assert.deepEqual(seen.calls, [ASKED, WROTE]);
    await run.answer();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const end = await run.look("answered");
    assert.deepEqual([end.state, end.words.at(-1), end.words.filter(Boolean).length, end.calls], ["ended", 1, 1, [ASKED, WROTE]]);
  });

  test("the runner lost while it waits: still waiting, then the answer is asked once", { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, ["ask-1", "write-1"], { lose: true });
    waits(await run.look("waits"), QUESTION.alone, [ASKED, WROTE]);
    run.loseRunner();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    waits(await run.look("on another runner"), QUESTION.alone, [ASKED, WROTE]);
    await run.answer();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    goesOn(await run.look("answered"), [ASKED, WROTE]);
  });

  test("beside a call a person declines: the question stands, and its answer is asked once", { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, ["ask-1", "write-1"], { approval: true });
    assert.equal((await run.look("at the approval")).pending, "approval");
    await run.decide("deny");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    waits(await run.look("declined"), QUESTION.alone, [ASKED, "write:failed"]);
    await run.answer();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    goesOn(await run.look("answered"), [ASKED, "write:failed"]);
  });

  test("the runner lost with the other call still running: the call reads cut, the run waits, the answer is asked once", { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, ["ask-1", "write-1"], { lose: true, hang: true });
    await until(async () => run.hung.length > 0 && (await run.timeline()).some((one) => one.kind === "tool_result" && one.tool_name === "ask_person"), "the question asked, the other call running");
    const { view } = await run.now();
    assert.notEqual(view.pending?.kind, "question", "it does not wait for the person while a call still runs");
    run.loseRunner();
    waits(await run.look("on another runner"), QUESTION.alone, [ASKED, "write:failed"]);
    await run.answer();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    goesOn(await run.look("answered"), [ASKED, "write:failed"]);
  });

  // The person writes once they see the question, while the other call still runs. `lost`: its runner is lost then too.
  for (const lost of [false, true]) test(`answered with the other call still running${lost ? ", its runner lost then" : ""}: it does not wait, the answer is asked once, the call runs once`, { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, ["ask-1", "write-1"], { lose: lost, hang: true });
    await until(async () => run.hung.length > 0 && (await run.timeline()).some((one) => one.kind === "tool_result" && one.tool_name === "ask_person"), "the question asked, the other call running");
    await run.answer();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal(run.llm.seen.length, 1, "nothing is asked while the call runs");
    if (lost) run.loseRunner();
    else for (const letGo of run.hung) letGo();
    await until(() => run.llm.seen.length >= 2, "the answer's request");
    const calls = [ASKED, lost ? "write:failed" : WROTE];
    goesOn(await run.look("answered"), calls);
    assert.equal(run.hung.length, 1, "the call ran once");
    const record = await run.recordOf();
    const turns = (kind) => record.filter((one) => one.kind === kind).map((one) => one.data.turn).sort();
    assert.deepEqual([turns("runner.request").length, turns("runner.turn")], [2, turns("runner.request")], "each request is booked once");
  });

  test("a run no person started: it waits as it does on a question alone", { timeout: 120_000 }, async (t) => {
    const origin = { kind: "trigger", trigger_id: "trigger-1", source: "schedule", owner: true };
    const alone = await (await open(t, harness, ["ask-1"], { origin })).look("alone");
    const beside = await (await open(t, harness, ["ask-1", "write-1"], { origin })).look("beside a call");
    waits(beside, QUESTION.alone, [ASKED, WROTE]);
    assert.deepEqual({ ...beside, calls: [] }, { ...alone, calls: [] });
  });

  test("a stop while it waits: stopped, nothing sent", { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, ["ask-1", "write-1"]);
    waits(await run.look("waits"), QUESTION.alone, [ASKED, WROTE]);
    await run.command("stop", {});
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const seen = await run.look("stopped");
    assert.deepEqual([seen.state, seen.sent, seen.calls], ["stopped", 1, [ASKED, WROTE]]);
  });

  test("its cap spent: it waits for the answer, then for the cap, and asks the answer once after a raise", { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, ["ask-1", "write-1"], { cap: true });
    waits(await run.look("waits"), QUESTION.alone, [ASKED, WROTE]);
    await run.answer();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const capped = await run.look("answered at the cap");
    assert.deepEqual([capped.state, capped.sent, capped.calls], ["parked", 1, [ASKED, WROTE]]);
    await run.raise();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    goesOn(await run.look("raised"), [ASKED, WROTE]);
  });
});

// The record's own rule. `request`: the main request whose answer holds the call; a run of an older version has none.
const record = (...steps) => steps.map(([kind, callId, tool, request], at) => ({
  id: at + 1, conversationId: 1, kind: `agentrun.call.${kind}`,
  data: kind === "start" ? { callId, tool, input: tool === "ask_person" ? { question: "Which one?" } : {}, replaySafe: false, ...(request === undefined ? {} : { request }) } : { callId, status: tool ?? "done", output: "ok" },
}));
const said = { id: 99, conversationId: 1, kind: "agentrun.message", data: { role: "model", text: "Going on." } };
test("the record: a round that asked waits once each of its calls has ended, whichever ended last", () => {
  const asked = [["start", "a", "ask_person", 4], ["start", "b", "write", 4], ["end", "a"]];
  assert.equal(turnEndedOnAsk(record(...asked)), undefined, "a call still runs");
  assert.equal(askedInOpenTurn(record(...asked)), "a", "the claim that takes the turn over cuts it at its next request");
  assert.equal(turnEndedOnAsk(record(...asked, ["end", "b"])), "a");
  assert.equal(turnEndedOnAsk(record(...asked, ["end", "b", "interrupted"])), "a", "a call cut with its runner has ended");
  assert.equal(turnEndedOnAsk(record(["start", "a", "ask_person", 4], ["end", "a", "failed"], ["start", "b", "write", 4], ["end", "b"])), undefined, "a question that failed asked nobody");
});
test("the record: a call of a later request went on past the question", () => {
  const later = record(["start", "a", "ask_person", 4], ["end", "a"], ["start", "b", "write", 5], ["end", "b"]);
  assert.equal(turnEndedOnAsk(later), undefined);
  assert.equal(askedInOpenTurn(later), undefined);
  assert.equal(turnEndedOnAsk([...record(["start", "a", "ask_person", 4], ["end", "a"]), said]), undefined);
});
test("the record of an older run, its calls naming no request, reads as it did: only a question that ended last waits", () => {
  const beside = record(["start", "a", "ask_person"], ["start", "b", "write"], ["end", "a"], ["end", "b"]);
  assert.equal(turnEndedOnAsk(beside), undefined);
  assert.equal(askedInOpenTurn(beside), undefined);
  assert.equal(turnEndedOnAsk(record(["start", "b", "write"], ["end", "b"], ["start", "a", "ask_person"], ["end", "a"])), "a");
});
