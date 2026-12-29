// A run paused because the run's usage could not be read afresh: the person's message wakes it, its answer ends the run
// completed, with one request and one booking. The same rows for every program, through the real store, runner and loop,
// against a stand-in model on loopback.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { model, PROGRAMS, RUN, SECOND, until, WORDS } from "./message-programs.mjs";
import { release, stores } from "./runner-support.mjs";
import { linkHarnesses } from "./support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { DATA_ENV } = await import("../dist/server-fs.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
after(closeOpenSessions);

const LEASE_MS = 10_000;
/** What a program's record holds by the time its runner goes mid request, beyond the request itself: the messages its own
 *  log has (`logged`), and whether its loop places the second one on the record (`places`). */
const KEPT = { pi: {}, "claude-agent": { logged: [WORDS, SECOND], places: true }, codex: { logged: [WORDS], places: true }, opencode: { logged: [WORDS] } };

/** The journal whose first commit `cuts` names is never written: the runner is lost there (`lose`). */
const lostAt = (journal, cuts, lose) => {
  let done = false;
  return new Proxy(journal, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key !== "commit") return value.bind(target);
      return async (batches, ...rest) => {
        if (done || !cuts(batches.flat())) return value.call(target, batches, ...rest);
        done = true;
        lose();
        throw new Error("the runner is lost at this commit");
      };
    },
  });
};

/** A run paused as its usage was not to be had, then woken by a person's message. `at`: paused before its first request
 *  ("start"), after a round of calls ("round"), at the follow-up of a raise of its spent cap ("raised"), or at a message after its first answer ("later"). `lost`: the woken claim's
 *  runner is lost as its end is written ("end"), or with its request sent and no answer yet ("middle"). `second`: another
 *  message waits when it is lost. `fails`: the woken turn's request is refused. */
async function woken(t, harness, { at = "start", lost = false, second = false, fails = false } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "usage-pause-"));
  const opened = await stores({ runners: 2, t });
  const { server } = opened;
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    await release(opened);
    rmSync(dir, { recursive: true, force: true });
  });
  const program = PROGRAMS[harness];
  const llm = await model(t, [...(at === "start" ? [] : at === "round" || at === "raised" ? ["read"] : [undefined]), lost === "middle" ? "silent" : fails ? "fail" : undefined]);
  if (harness !== "pi") await linkHarnesses(dir);
  await server.settings.put("approvers", { approvers: true });
  await server.agents.create({ id: "agent-2", name: "Agent" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer briefly.", harness, tools: ["read"] } });
  await server.runs.create({ id: RUN, agentId: "agent-2", revisionId: "rev-2" }, { body: { input: { content: "Say hello." }, title: "t", place: { mode: "runner" }, harness, model: program.model, max_cost_usd: 5 } });
  await server.flush?.();
  const before = at === "start" ? 0 : 1;
  let stale = at !== "raised";
  let spent = at === "raised";
  let armed = false;
  let loseFirst;
  let secondHad = false;
  const startOne = (n) => {
    const store = opened.runners[n];
    const deps = {
      env: { ...program.env(llm.url), [DATA_ENV]: dir }, data: dir, store, sealKey: Buffer.alloc(32, 7), journal: (claim) => store.journal(claim),
      routeOf: async () => ({ model: "faux-1", provider: { api: "anthropic-messages", origin: llm.url, credential: () => `routecredential${"r".repeat(12)}` }, fetch: globalThis.fetch, price: () => 0.1, cost: { input: 0, output: 50, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 8192 }),
      computerForClaim: async () => ({ release: async () => {} }),
    };
    const loop = createDispatchLoop({ launchOf: (id) => store.runs.launch(id), resolve: (name, given) => (name === harness ? createAdapterLoop(async (claim, run) => {
      const spec = await program.spec(given, run, deps, claim);
      return { ...spec, runCap: { ...spec.runCap, async turnBudget() {
        if (stale && llm.seen.length >= before) throw Object.assign(new Error("no fresh cut"), { name: "UsageCutUnavailable" });
        return { spentUsd: spent && llm.seen.length >= before ? 5 : 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0, guardUsd: 1000 };
      } } };
    }) : undefined) });
    // The lost claim runs out on the store's clock, as time would have it, with nothing written.
    const lose = () => (runners[n].kill(), (opened.clock.skewMs += LEASE_MS), startOne(n + 1));
    if (n === 0) loseFirst = lose;
    const cuts = (writes) => armed && writes.some((one) => one.value?.kind === "agentrun.end");
    const createLoop = (one) => {
      const made = loop(lost === "end" && n === 0 ? { ...one, journal: (claim) => lostAt(one.journal(claim), cuts, lose) } : one);
      const command = made.command.bind(made);
      made.command = async (row) => {
        const outcome = await command(row);
        if (n === 0 && row.body?.message_id === "m-2") secondHad = true;
        return outcome;
      };
      return made;
    };
    runners.push(startRunner({ store, name: `runner-${n}`, leaseMs: LEASE_MS, renewEveryMs: 1_000, stopMarginMs: 2_000, createLoop }));
  };
  /** The woken turn's request is on the record with no booking yet, its message taken, and the second message with the runner. */
  const underWay = async () => {
    const { entries } = await journalRecords(server.readJournal(RUN), ctx);
    const done = new Set(entries.filter((one) => one.kind === "kernel.end").map((one) => one.data.stepId));
    const { logged = [], places } = KEPT[harness];
    const has = (words) => entries.some((one) => one.kind === "kernel.start" && done.has(one.data.stepId) && JSON.stringify(one.data.input?.streams ?? {}).includes(words));
    return entries.findLastIndex((one) => one.kind === "runner.request") > entries.findLastIndex((one) => one.kind === "runner.turn")
      && (await server.commands(RUN, 0)).some((row) => row.body?.message_id === "m-1" && row.takenAt !== null)
      && logged.filter((words) => second || words !== SECOND).every(has)
      && (!second || (secondHad && (!places || done.has("place:m-2#0"))));
  };
  startOne(0);
  llm.go();
  let last;
  if (at === "later") {
    await until(async () => ((last = await server.runs.get(RUN)), last.state === "ended" && last.runner === null), () => `the first answer: ${JSON.stringify([last?.state, last?.summary])}`);
    await server.runs.reopen(RUN, { kind: "steer", body: { text: "Refused words.", message_id: "m-0" } });
    await server.flush?.();
  }
  if (at === "raised") {
    await until(async () => ((last = await server.runs.get(RUN)), last.state === "parked" && last.runner === null), () => `the run parks at its cap: ${JSON.stringify([last?.state, last?.summary])}`);
    assert.doesNotMatch(last.summary, /usage.*stale/i);
    [spent, stale] = [false, true];
    await sendCommand(server, RUN, { kind: "raise", body: { capUsd: 50 } });
    await server.flush?.();
  }
  const parked = await until(async () => ((last = await server.runs.get(RUN)), last.state === "parked" && /stale/i.test(last.summary) && last.runner === null && last), () => `the run pauses for fresh usage: ${JSON.stringify([last?.state, last?.summary])}`);
  assert.match(parked.summary, /usage.*stale/i);
  assert.equal(llm.seen.length, before, "nothing was asked while the usage was not to be had");
  stale = false;
  armed = true;
  await sendCommand(server, RUN, { kind: "steer", body: { text: WORDS, message_id: "m-1" } });
  await server.flush?.();
  if (lost === "middle") {
    await until(() => llm.seen.length > before, "the woken turn's request");
    if (second) await sendCommand(server, RUN, { kind: "steer", body: { text: SECOND, message_id: "m-2" } });
    await server.flush?.();
    // The request is on the record as under way before its runner goes.
    await until(underWay, "the request under way on the record");
    loseFirst();
  }
  const end = await until(async () => ((last = await server.runs.get(RUN)), ["ended", "failed", "stopped"].includes(last.state) && last.runner === null && last), () => `the woken run rests: ${JSON.stringify([last?.state, last?.summary, llm.seen.length])}`);
  if (lost) assert.equal(runners.length, 2, "the runner was lost");
  const { entries } = await journalRecords(server.readJournal(RUN), ctx);
  const turns = (kind) => entries.filter((one) => one.kind === kind).map((one) => one.data.turn);
  const booked = new Set(turns("runner.turn"));
  const named = (await server.commands(RUN, 0)).filter((one) => one.refused).map((one) => one.body.message_id);
  const seen = {
    named, second: llm.seen.map((body) => body.split(SECOND).length - 1), state: end.state, summary: end.summary, status: (await viewOverStore(server, RUN, { origin: "https://run.test", serverSecrets: () => [] })).status,
    words: llm.seen.map((body) => body.split(WORDS).length - 1), input: llm.seen.map((body) => body.split("Say hello.").length - 1), booked: entries.filter((one) => one.kind === "runner.turn").map((one) => one.data.rule), held: turns("runner.request").filter((turn) => !booked.has(turn)).length,
    said: (await runTimeline(server, RUN, ctx)).filter((one) => ["text_block", "final_answer"].includes(one.kind)).length,
  };
  t.diagnostic(`${harness} ${JSON.stringify({ at, lost, fails, ...seen })}`);
  return { ...seen, words: seen.words.slice(before), second: seen.second.slice(before), booked: seen.booked.slice(before) };
}

const ANSWERED = ["ended", "completed", [1], 0];
const end = (seen) => [seen.state, seen.status, seen.words, seen.held];

for (const harness of Object.keys(PROGRAMS)) describe(`${harness}: a message wakes a run paused for fresh usage`, { concurrency: 3 }, () => {
  for (const [at, when] of [["start", "before its first request"], ["round", "after a round of calls"], ["raised", "at the follow-up of a raised cap"], ["later", "at a message after its first answer"]]) for (const lost of [false, "end"]) {
    test(`paused ${when}${lost ? ", the runner lost at the end" : ""}: the message is asked once, its answer ends the run completed`, { timeout: 120_000 }, async (t) => {
      const seen = await woken(t, harness, { at, lost });
      assert.deepEqual(end(seen), ANSWERED);
      assert.deepEqual(seen.booked, ["answered"], "its one request is booked");
      assert.equal(seen.said, at === "later" ? 2 : 1, "the answer shows once");
    });
    // A CLI asks a refused request again by itself, or keeps its own error: pi's end is the loop's to read.
    if (harness === "pi") test(`paused ${when}${lost ? ", the runner lost at the end" : ""}: the message's request refused, the run fails, asked once`, { timeout: 120_000 }, async (t) => {
      assert.deepEqual(end(await woken(t, harness, { at, lost, fails: true })), ["failed", "failed", [1], 0]);
    });
    if (lost) test(`paused ${when}, the runner lost with the message's request under way: the turn is taken up, asked again once, its answer ends the run completed`, { timeout: 120_000 }, async (t) => {
      const seen = await woken(t, harness, { at, lost: "middle" });
      assert.deepEqual(end(seen), ["ended", "completed", [1, 1], 0]);
      assert.deepEqual(seen.booked, ["cut", "answered"], "each request that was sent is booked once");
      assert.equal(seen.said, at === "later" ? 2 : 1, "the answer shows once");
    });
    if (lost) test(`paused ${when}, the runner lost with the message's request under way and a second message waiting: both are asked, the run ends completed`, { timeout: 120_000 }, async (t) => {
      const seen = await woken(t, harness, { at, lost: "middle", second: true });
      assert.deepEqual([seen.state, seen.status, seen.held, seen.named], ["ended", "completed", 0, []]);
      assert.equal(seen.words.at(-1), 1, "the last request holds the message that woke the run once");
      assert.equal(seen.second.at(-1), 1, "and the second message once");
    });
  }
});
