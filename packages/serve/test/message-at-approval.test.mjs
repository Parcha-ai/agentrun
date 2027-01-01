// A person's message that meets a parked run which cannot use it yet: at an approval, at its cap, without fresh usage. The
// run must not wake for it again and again, and the message must not keep an approval from being carried out. The same
// rows for every program, through the real store, runner and loop, against a stand-in model on loopback.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { model, PROGRAMS, RUN, SECOND, until, WORDS } from "./message-programs.mjs";
import { release, runsOfLoops, stores } from "./runner-support.mjs";
import { linkHarnesses } from "./support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { DATA_ENV } = await import("../dist/server-fs.js");
const { openAsk } = await import("../dist/runner/loop/turn-messages.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { RunFinal, STOPPED_WHILE_SENDING, WITHDRAWN_BY_STOP } = await import("../dist/store/store.js");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
after(closeOpenSessions);

/** The run parks (`rest`: a call that needs an approval, a question, its cap, no fresh usage) with a person's message its
 *  program could not use yet, sent while the turn worked ("before"), as the run went to rest ("park") or once it rested ("after"). `lost`: the runner
 *  the message woke is lost. `atOnce`: the answer comes right behind the message. `second`: another message waits behind it, sent at once or, `second: "rested"`, when the run has parked again. Then what the rest waits
 *  for comes (`refuses`: the program never takes the first message as a steer): an `answer` (approve, deny), a cancel or a stop, a raise, the next message. A run its stop ended has one more message (`next`), with
 *  `other` from another runner. `behind`: that message is sent right behind the stop. `slow`: the store takes its time over the first message.
 *  `inClaim`: a tool host keeps something open for the person, so the run waits for its answer in its claim. */
async function restPlay(t, harness, { rest, when, lost = false, atOnce = false, second = lost, answer = "approve", refuses = false, other = false, behind = false, slow = false, inClaim = false }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "message-at-approval-"));
  const opened = await stores({ runners: 2, t });
  const { server } = opened;
  const runners = [];
  const runs = runsOfLoops();
  const letGo = Promise.withResolvers();
  // Before the clean-up, so that it closes first: a killed runner's run ends once the request it waits on is gone.
  const llm = await model(t, [rest === "question" ? "ask" : "read"]);
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    letGo.resolve();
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
  await server.agents.create({ id: "agent-2", name: "Agent" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer briefly.", harness, tools: ["read", "ask_person"], toolSettings: { read: { permission: rest === "approval" ? "ask" : "allow" } } } });
  await server.runs.create({ id: RUN, agentId: "agent-2", revisionId: "rev-2" }, { body: { input: { content: "Say hello." }, title: "t", place: { mode: "runner" }, harness, model: program.model, max_cost_usd: 5 } });
  await server.flush?.();
  let shut = rest === "stale" || rest === "cap";
  let claims = 0;
  let slowed = 0;
  const dies = lost || (inClaim && other);
  const startOne = (n) => {
    const store = opened.runners[n];
    // The message's write is under way until the run's record has been read once more after it, three seconds at most.
    if (slow && n === 0) {
      const open = store.journal.bind(store);
      store.journal = (claim) => {
        const journal = open(claim);
        const read = Promise.withResolvers();
        return new Proxy(journal, { get(target, key) {
          const value = Reflect.get(target, key, target);
          if (typeof value !== "function") return value;
          if (key === "commit") return async (batches, ...rest) => {
            if (!slowed && batches.flat().some((one) => one.type === "entry" && one.value.kind === "pi.user" && JSON.stringify(one.value).includes(WORDS))) {
              slowed = 1;
              await Promise.race([read.promise, new Promise((resolve) => setTimeout(resolve, 3_000))]);
              slowed = 2;
            }
            return target.commit(batches, ...rest);
          };
          if (key === "scanTasks") return async (...args) => {
            const page = await target.scanTasks(...args);
            if (slowed === 1) read.resolve();
            return page;
          };
          return value.bind(target);
        } });
      };
    }
    const deps = {
      env: { ...program.env(llm.url), [DATA_ENV]: dir }, data: dir, store, sealKey: Buffer.alloc(32, 7), journal: (claim) => store.journal(claim),
      routeOf: async () => ({ model: "faux-1", provider: { api: "anthropic-messages", origin: llm.url, credential: () => `routecredential${"r".repeat(12)}` }, fetch: globalThis.fetch, price: () => 0.1, cost: { input: 0, output: 50, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1_000 }),
      computerForClaim: async () => ({ release: async () => {} }),
    };
    const loop = createDispatchLoop({ launchOf: (id) => store.runs.launch(id), resolve: (name, given) => (name === harness ? createAdapterLoop(async (claim, run) => {
      const spec = await program.spec(given, run, deps, claim);
      if (refuses) {
        const open = spec.adapter.open;
        spec.adapter.open = async (...args) => {
          const session = await open(...args);
          const steer = session.steer.bind(session);
          session.steer = (text, ...rest) => (text === WORDS ? Promise.reject(new Error("not placed")) : steer(text, ...rest));
          return session;
        };
      }
      if (inClaim) return { ...spec, lifecycle: { ...spec.lifecycle, personWait: [() => ({ drop() {}, lapsed: letGo.promise })] } };
      if (rest !== "stale" && rest !== "cap") return spec;
      return { ...spec, runCap: { ...spec.runCap, async turnBudget() {
        const none = shut && llm.seen.length >= 1;
        if (none && rest === "stale") throw Object.assign(new Error("no fresh cut"), { name: "UsageCutUnavailable" });
        return { spentUsd: none ? 5 : 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0, guardUsd: 1000 };
      } } };
    }) : undefined) });
    const createLoop = (given) => {
      claims++;
      if (lost && n === 0 && claims === 2) setImmediate(() => {
        runners[0].kill();
        startOne(1);
      });
      return loop(given);
    };
    runners.push(startRunner({ store, name: `runner-${n}`, leaseMs: dies ? 10_000 : 30_000, renewEveryMs: dies ? 1_000 : 5_000, stopMarginMs: dies ? 2_000 : 5_000, createLoop: runs.of(createLoop) }));
  };
  startOne(0);
  const send = async (text, id) => {
    await server.command(RUN, { kind: "steer", body: { text, message_id: id } });
    await server.flush?.();
  };
  const rests = (states, what) => {
    let last;
    let quiet = 0;
    return until(async () => {
      last = await server.runs.get(RUN);
      const now = states.includes(last.state) && last.runner === null;
      quiet = now ? quiet || Date.now() : 0;
      return now && Date.now() - quiet >= 1_500 && last;
    }, () => `${what}: ${JSON.stringify([last.state, last.summary, last.runner, claims, llm.seen.length])}`, 40_000);
  };
  const recordOf = async () => (await journalRecords(server.readJournal(RUN), ctx)).entries;
  const decide = async () => {
    if (answer === "cancel" || answer === "stop") return void (await sendCommand(server, RUN, { kind: answer, body: {} }));
    const ask = (await recordOf()).find((one) => one.kind === "agentrun.ask");
    await sendCommand(server, RUN, { kind: answer === "approve, stop" ? "approve" : answer, body: { approval: ask.data.callId } });
    if (answer === "approve, stop") await sendCommand(server, RUN, { kind: "stop", body: {} });
  };
  const look = async () => {
    const entries = await recordOf();
    const turns = (kind) => entries.filter((one) => one.kind === kind).map((one) => one.data.turn);
    const booked = new Set(turns("runner.turn"));
    const has = (words) => llm.seen.map((body) => body.split(words).length - 1);
    return {
      ...(slow ? { slowed } : {}), sent: llm.seen.length, booked: booked.size, held: turns("runner.request").filter((turn) => !booked.has(turn)).length, words: has(WORDS).at(-1), second: has(SECOND).at(-1),
      // What a message of a turn stopped at work is marked with: none at a run that rested.
      marked: has("stopped before any work").at(-1),
      rows: (await server.commands(RUN, 0)).filter((one) => one.kind === "steer").map((one) => (one.takenAt === null ? "waiting" : one.refused === null ? "taken" : "named")),
      refused: (await server.commands(RUN, 0)).find((one) => one.body.text === WORDS)?.refused ?? null,
      order: has(WORDS).at(-1) && has(SECOND).at(-1) ? llm.seen.at(-1).indexOf(WORDS) < llm.seen.at(-1).indexOf(SECOND) : undefined,
      // The file is not there: a call that ran says so, one declined or withdrawn does not.
      ran: (await runTimeline(server, RUN, ctx)).filter((one) => one.kind === "tool_result" && /ENOENT|no such file/i.test(JSON.stringify(one))).length,
    };
  };
  const sendNext = async () => {
    try {
      await send(SECOND, "m-second");
    } catch (error) {
      if (!(error instanceof RunFinal)) throw error;
      await server.runs.reopen(RUN, { kind: "steer", body: { text: SECOND, message_id: "m-second" } });
      await server.flush?.();
    }
  };
  await until(() => llm.seen.length >= 1, "the first request");
  if (when === "before") {
    await send(WORDS, "m-waiting");
    // The runner has read the row, and the program has it where it takes one mid-turn.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  llm.go();
  if (when === "park") {
    await until(async () => (await recordOf()).some((one) => one.kind === "agentrun.ask"), "the call is asked about");
    await send(WORDS, "m-waiting");
  }
  if (inClaim) {
    await until(async () => (await recordOf()).some(({ kind, data }) => kind === "agentrun.person.asked" && data.inClaim), "the run waits in its claim");
    if (other) runners[0].kill();
    if (atOnce) await send(WORDS, "m-waiting");
    await decide();
    if (other) startOne(1);
    const end = await rests(["ended", "failed", "stopped"], "the run stops");
    const then = { end: end.state, atWork: (await recordOf()).findLast(({ kind }) => kind === "agentrun.end").data.atWork, ...(await look()) };
    await sendNext();
    const next = { end: (await rests(["ended", "failed"], "the next message is answered")).state, ...(await look()), told: llm.seen.at(-1).split("The person stopped the work").length - 1 };
    t.diagnostic(`${harness} ${JSON.stringify({ rest, inClaim, other, atOnce, slow, then, next })}`);
    return { then, next };
  }
  const parked = await rests(["parked", "ended", "failed"], "the run rests");
  const first = claims;
  if (when === "after") await send(WORDS, "m-waiting");
  if (second === "rested") {
    await until(() => claims > first, "the first message wakes the run");
    await rests(["parked", "ended", "failed"], "the run rests with the first message");
  }
  if (second) await send(SECOND, "m-second");
  if (atOnce) await decide();
  if (behind) await sendNext();
  if (!atOnce) {
    if (when === "after" || second) await until(() => claims > first + (lost ? 1 : 0), "the message wakes the run");
    // A run that wakes again and again does so within a second.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  }
  const still = atOnce ? undefined : { state: (await rests(["parked", "ended", "failed"], "the run rests again")).state, wakes: claims - first, ...(await look()) };
  if (!atOnce && still.state !== "parked") return { still };
  shut = false;
  llm.answerAll();
  if (rest === "approval" && !atOnce) await decide();
  else if (rest === "cap") await sendCommand(server, RUN, { kind: "raise", body: { capUsd: 50 } });
  else if (!atOnce) await send(SECOND, "m-second");
  await server.flush?.();
  const end = await rests(behind ? ["ended", "failed"] : ["ended", "failed", "stopped"], "the run goes on");
  const seen = { parked: parked.state, still, then: { end: end.state, ...(await look()) } };
  if (end.state === "stopped" && answer === "stop") {
    if (other) {
      await runners[0].close();
      startOne(1);
    }
    await sendNext();
    seen.next = { end: (await rests(["ended", "failed"], "the next message is answered")).state, ...(await look()) };
  }
  t.diagnostic(`${harness} ${JSON.stringify({ rest, when, lost, atOnce, second, answer, ...seen })}`);
  return seen;
}

// A parked run has a message it cannot use yet. It wakes for it once at most, rests again with nothing sent, held or run,
// and goes on when what it waits for comes: the message is asked once, and each request is booked once. Codex reads a
// message before the call it cuts, and one right behind its question: no rest there.
for (const harness of Object.keys(PROGRAMS)) describe(`${harness}: a parked run with a message it cannot use yet`, { concurrency: 4 }, () => {
  const none = { codex: ["approval", "question"] }[harness] ?? [];
  const waits = ({ state, sent, booked, held, ran, rows }) => [state, sent, booked, held, ran, rows];
  for (const rest of ["approval", "cap", "stale"]) for (const when of ["before", "after"]) if (when === "after" || !none.includes(rest)) {
    test(`${rest}, the message sent ${when} it: one wake at most, then asked once`, { timeout: 120_000 }, async (t) => {
      const { still, then } = await restPlay(t, harness, { rest, when });
      assert.ok(still.wakes <= 1, `woken once at most: ${JSON.stringify(still)}`);
      assert.deepEqual([still.state, still.sent, still.booked, still.held, still.rows.includes("named")], ["parked", 1, 1, 0, false]);
      if (rest === "approval") assert.deepEqual([still.ran, then.ran, still.rows], [0, 1, ["waiting"]], "the call runs once, and never before its approval");
      assert.deepEqual([then.words, then.booked, then.held, new Set(then.rows)], [1, then.sent, 0, new Set(["taken"])]);
      // pi's run woken from a stale pause says "failed" beside its answer, with or without a message there.
      if (harness !== "pi" || rest !== "stale") assert.equal(then.end, "ended");
    });
  }
  test("question, the message sent before it: the turn goes on with it, and it is asked once", { timeout: 120_000 }, async (t) => {
    const { still } = await restPlay(t, harness, { rest: "question", when: "before" });
    assert.ok(still.wakes <= 1, `woken once at most: ${JSON.stringify(still)}`);
    assert.deepEqual([still.state, still.sent, still.booked, still.held, still.words, still.rows], ["ended", 2, 2, 0, 1, ["taken"]]);
  });
  // OpenCode takes no message mid-turn: there is no steer to refuse.
  if (harness !== "opencode") test("approval, a message its program never takes as a steer: one wake at most while the approval is open, then asked once", { timeout: 120_000 }, async (t) => {
    const { still, then } = await restPlay(t, harness, { rest: "approval", when: "after", refuses: true });
    assert.ok(still.wakes <= 1, `woken once at most: ${JSON.stringify(still)}`);
    assert.deepEqual(waits(still), ["parked", 1, 1, 0, 0, ["waiting"]]);
    assert.deepEqual([then.end, then.ran, then.words, then.booked, then.held, then.rows], ["ended", 1, 1, then.sent, 0, ["taken"]]);
  });
  if (harness === "pi") test("question, a message pi never takes: the run rests without waking again and again, the message is named, and the next one is asked once", { timeout: 120_000 }, async (t) => {
    const { still, then } = await restPlay(t, harness, { rest: "question", when: "before", refuses: true });
    assert.deepEqual([still.state, still.wakes, still.sent, still.booked, still.held, still.rows], ["parked", 0, 1, 1, 0, ["named"]]);
    assert.deepEqual([then.end, then.words, then.second, then.sent, then.booked, then.held, then.rows], ["ended", 0, 1, 2, 2, 0, ["named", "taken"]]);
  });
  // Sent as the run goes to rest, a message can meet the program with its turn still open.
  if (harness === "pi") for (const when of ["park", "after"]) for (const answer of when === "park" ? ["approve", "deny", "stop", "cancel"] : ["approve", "deny"]) test(`approval, the message sent ${when === "park" ? "as the run goes to rest" : "after it"}, then ${answer}: one wake at most, and the message is ${answer === "cancel" ? "named" : "asked once"}`, { timeout: 120_000 }, async (t) => {
    const { still, then } = await restPlay(t, harness, { rest: "approval", when, answer });
    assert.ok(still.wakes <= 1, `woken once at most: ${JSON.stringify(still)}`);
    assert.deepEqual([still.state, still.sent, still.booked, still.held, still.ran, still.rows], ["parked", 1, 1, 0, 0, ["waiting"]]);
    if (answer === "cancel") assert.deepEqual([then.end, then.sent, then.ran, then.booked, then.held, then.rows], ["stopped", 1, 0, 1, 0, ["named"]]);
    else assert.deepEqual([then.end, then.sent, then.ran, then.words, then.booked, then.held, then.rows], ["ended", 2, answer === "approve" ? 1 : 0, 1, 2, 0, ["taken"]]);
  });
  test("approval, the runner the message woke is lost and another message comes: the call waits, then runs once, each message asked once", { timeout: 120_000 }, async (t) => {
    const { still, then } = await restPlay(t, harness, { rest: "approval", when: "after", lost: true });
    assert.deepEqual(waits(still), ["parked", 1, 1, 0, 0, ["waiting", "waiting"]]);
    assert.ok(still.wakes <= 3, `each message wakes once at most, and the lost claim once more: ${JSON.stringify(still)}`);
    assert.deepEqual([then.end, then.ran, then.words, then.second, then.booked, then.held, then.rows], ["ended", 1, 1, 1, then.sent, 0, ["taken", "taken"]]);
  });
  for (const second of ["rested", "at once"]) test(`approval, two messages wait${second === "rested" ? "" : ", the second sent right behind the first"}: the call runs once, both are asked once, in order`, { timeout: 120_000 }, async (t) => {
    const { still, then } = await restPlay(t, harness, { rest: "approval", when: "after", second });
    assert.deepEqual(waits(still), ["parked", 1, 1, 0, 0, ["waiting", "waiting"]]);
    assert.ok(still.wakes <= 2, `each message wakes once at most: ${JSON.stringify(still)}`);
    assert.deepEqual([then.end, then.ran, then.words, then.second, then.order, then.booked, then.held], ["ended", 1, 1, 1, true, then.sent, 0]);
  });
  // The second message is sent once the run has rested on the first again, and the answer after it: at once, or when the
  // run has rested once more.
  for (const answer of ["approve", "deny", "stop"]) for (const atOnce of [false, true]) if (answer !== "approve" || atOnce) test(`approval, a second message once the run rests with the first, then ${answer}${atOnce ? " right behind it" : ""}: both are asked once, in order`, { timeout: 120_000 }, async (t) => {
    const { then } = await restPlay(t, harness, { rest: "approval", when: "after", second: "rested", atOnce, answer });
    assert.deepEqual([then.end, then.ran, then.words, then.second, then.order, then.booked, then.held, then.rows], ["ended", answer === "approve" ? 1 : 0, 1, 1, true, then.sent, 0, ["taken", "taken"]]);
  });
  test("approval, given right behind a message: the call runs once and the message is asked once", { timeout: 120_000 }, async (t) => {
    const { then } = await restPlay(t, harness, { rest: "approval", when: "after", atOnce: true });
    assert.deepEqual([then.end, then.ran, then.words, then.booked, then.held, then.rows], ["ended", 1, 1, then.sent, 0, ["taken"]]);
  });
  for (const atOnce of [false, true]) test(`approval, declined ${atOnce ? "right behind the message" : "while a message waits"}: the call never runs and the message is asked once`, { timeout: 120_000 }, async (t) => {
    const { then } = await restPlay(t, harness, { rest: "approval", when: "after", atOnce, answer: "deny" });
    assert.deepEqual([then.end, then.ran, then.words, then.booked, then.held, then.rows], ["ended", 0, 1, then.sent, 0, ["taken"]]);
  });
  for (const atOnce of [false, true]) test(`approval, a stop ${atOnce ? "right behind the message" : "while a message waits"}: the call never runs and the message is asked once`, { timeout: 120_000 }, async (t) => {
    const { then } = await restPlay(t, harness, { rest: "approval", when: "after", atOnce, answer: "stop" });
    assert.deepEqual([then.end, then.ran, then.words, then.marked, then.booked, then.held, then.rows], ["ended", 0, 1, 0, then.sent, 0, ["taken"]]);
  });
  // A stop can overtake the message before the program takes it. Only a taken message travels with the next one.
  function assertStoppedMessage(then, next = then) {
    const taken = then.refused === null;
    if (!taken) assert.ok(then.refused === STOPPED_WHILE_SENDING || (harness === "pi" && then.refused === WITHDRAWN_BY_STOP), then.refused);
    const first = taken ? "taken" : "named";
    if (next !== then) assert.deepEqual(then.rows, [first]);
    assert.deepEqual([next.end, next.sent, next.booked, next.held, next.second, next.rows], ["ended", 2, 2, 0, 1, [first, "taken"]]);
    assert.deepEqual([next.words, next.marked], taken ? [1, 1] : [0, 0]);
    if (taken) assert.ok(next.order, "the stopped message stands before the next one");
  }
  // A question ends its turn: the message is the next one, and the stop is that turn's.
  for (const other of harness === "pi" ? [false, true] : [false]) test(`question, a stop right behind the message: the message stays stopped, and the next one's request${other ? ", from another runner," : ""} carries it, once, as stopped`, { timeout: 120_000 }, async (t) => {
    const { then, next } = await restPlay(t, harness, { rest: "question", when: "after", atOnce: true, answer: "stop", other });
    assert.deepEqual([then.end, then.sent, then.booked, then.held], ["stopped", 1, 1, 0]);
    assertStoppedMessage(then, next);
  });
  if (harness === "pi") test("question, a stop right behind a message the store is slow to take: the message stays stopped, and the next one's request carries it, once, as stopped", { timeout: 120_000 }, async (t) => {
    const { then, next } = await restPlay(t, harness, { rest: "question", when: "after", atOnce: true, answer: "stop", slow: true });
    assert.deepEqual([then.end, then.sent, then.booked, then.held, then.rows, then.slowed], ["stopped", 1, 1, 0, ["taken"], 2]);
    assert.deepEqual([next.end, next.sent, next.booked, next.held, next.words, next.second, next.marked, next.order, next.rows], ["ended", 2, 2, 0, 1, 1, 1, true, ["taken", "taken"]]);
  });
  if (harness === "pi") test("question, a stop right behind the message and another message right behind the stop: one request, the first as stopped and the second as it was sent", { timeout: 120_000 }, async (t) => {
    const { then } = await restPlay(t, harness, { rest: "question", when: "after", atOnce: true, answer: "stop", behind: true });
    assertStoppedMessage(then);
  });
  if (harness === "pi") for (const other of [false, true]) test(`question held in the run's claim, then a stop: the run was at rest, and the next message${other ? ", from another runner," : ""} is asked once`, { timeout: 120_000 }, async (t) => {
    const { then, next } = await restPlay(t, harness, { rest: "question", answer: "stop", inClaim: true, other });
    assert.deepEqual([then.end, then.atWork, then.sent, then.booked, then.held], ["stopped", undefined, 1, 1, 0]);
    assert.deepEqual([next.end, next.sent, next.booked, next.held, next.second, next.marked, next.rows], ["ended", 2, 2, 0, 1, 0, ["taken"]]);
    if (other) assert.equal(next.told, 0, "nothing was at work for the stop to end");
  });
  if (harness === "pi") test("question held in the run's claim, a stop right behind its answer: the answer stays stopped, and the next one's request carries it, once, as stopped", { timeout: 120_000 }, async (t) => {
    const { then, next } = await restPlay(t, harness, { rest: "question", answer: "stop", inClaim: true, atOnce: true, slow: true });
    assert.deepEqual([then.end, then.atWork, then.booked, then.held, then.rows, then.slowed], ["stopped", true, then.sent, 0, ["taken"], 2]);
    assert.deepEqual([next.end, next.sent, next.booked, next.held, next.words, next.second, next.marked, next.order, next.rows], ["ended", then.sent + 1, next.sent, 0, 1, 1, 1, true, ["taken", "taken"]]);
  });
  for (const atOnce of [false, true]) test(`approval, the runner the message woke is lost, another message comes and a stop ${atOnce ? "right behind them" : "while both wait"}: the call never runs and each message is asked once`, { timeout: 120_000 }, async (t) => {
    const { then } = await restPlay(t, harness, { rest: "approval", when: "after", lost: true, atOnce, answer: "stop" });
    assert.deepEqual([then.end, then.ran, then.words, then.second, then.marked, then.booked, then.held, then.rows], ["ended", 0, 1, 1, 0, then.sent, 0, ["taken", "taken"]]);
  });
  test("approval, given and then a stop, both right behind two messages whose runner is lost: the call runs once at most, and each message is asked once", { timeout: 120_000 }, async (t) => {
    const { then } = await restPlay(t, harness, { rest: "approval", when: "after", lost: true, atOnce: true, answer: "approve, stop" });
    assert.ok(then.ran <= 1, `the call runs once at most: ${JSON.stringify(then)}`);
    assert.deepEqual([then.end, then.words, then.second, then.booked, then.held, then.rows], ["ended", 1, 1, then.sent, 0, ["taken", "taken"]]);
  });
  for (const atOnce of [false, true]) test(`approval, the run cancelled ${atOnce ? "right behind the message" : "while a message waits"}: nothing is sent and the message is named`, { timeout: 120_000 }, async (t) => {
    const { then } = await restPlay(t, harness, { rest: "approval", when: "after", atOnce, answer: "cancel" });
    assert.deepEqual([then.end, then.sent, then.ran, then.held, then.rows], ["stopped", 1, 0, 0, ["named"]]);
  });
});

test("a call waits for its approval until it is answered or ended: one a failed run left with no answer holds no later turn", () => {
  const ask = { kind: "agentrun.ask", data: { callId: "call-1" } };
  const open = (entries, ended = []) => openAsk(entries, (callId) => ended.includes(callId));
  assert.equal(open([]), false);
  assert.equal(open([ask]), true);
  assert.equal(open([ask, { kind: "agentrun.answer", data: { callId: "call-1", approved: false, decision: "withdrawn" } }]), false);
  assert.equal(open([ask], ["call-1"]), false);
  assert.equal(open([ask, { kind: "agentrun.ask", data: { callId: "call-2" } }], ["call-1"]), true);
});
