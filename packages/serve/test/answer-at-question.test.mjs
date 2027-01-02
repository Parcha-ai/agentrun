// A run asks the person something, and their message is there around that moment: it is the question's answer. The model
// reads it once, in the run's next request, and the run goes on: it neither waits for the person nor pauses. Each program
// (Claude Code and Codex pinned, OpenCode's stand-in, pi) against a stand-in model, with something held open for the
// person (`holding`: a browser's session is) and with nothing held.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { model, PROGRAMS, RUN, SECOND, until, WORDS } from "./message-programs.mjs";
import { release, STEADY_LEASE, runsOfLoops, stores } from "./runner-support.mjs";
import { linkHarnesses } from "./support.mjs";
const { sendCommand } = await import("../dist/runner/commands.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { DATA_ENV } = await import("../dist/server-fs.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
const { refusedMessagesOf } = await import("../dist/store-view.js");

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const TRIGGER = { answers: false, origin: { kind: "trigger", trigger_id: "t", source: "webhook", owner: false } };

/** When the message comes. `turn`: before the model asks. `asked`: as its question's call starts. `told`: then too, and the
 *  program says it has it only as its turn is stopped or ends. `cut`: as the turn is stopped there. `stored`: while the
 *  turn's end is written.
 *  `wait`: right before the run would wait. `placing`: sent in the turn, written after its end. `waiting`: written once the
 *  run waits. `resting`: sent in the turn, to pi at its question, written past the run's wait for a message on its way: 2 s after
 *  the turn's end, or as the run rests.
 *  `copying`: sent in the turn with a file, whose copy ends 4 s after the turn, past the run's wait for a message on its way.
 *  `event`: a trigger's message, not a person's. `then`: what comes right behind the message, a person's Stop or the loss
 *  of the runner, whose run another runner takes, or `hung`: its first placing never ends. `capped`: the run's cap has no room for the request after the question,
 *  until a raise. `again`: the first runner is lost while the run waits, the message comes right before the second one
 *  would wait on, and `then` comes as that one writes that the wait is over. */
async function play(t, harness, { when, holding = true, event = false, capped = false, again = false, then }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "answer-at-question-"));
  const opened = await stores({ runners: again ? 3 : 2, t });
  const { server } = opened;
  const runners = [];
  // The sessions still open: a lost runner closes none, and one left open keeps this file from ending.
  const sessions = new Set();
  // What a lost runner's run waits on for good, let go at the case's end: a commit held, a person's wait.
  const hung = [];
  const runs = runsOfLoops();
  // Before the clean-up, so that it closes first: a killed runner's run ends once the request it waits on is gone.
  const llm = await model(t, ["ask"]);
  t.after(async () => {
    for (const runner of runners) await runner.close().catch(() => {});
    for (const letGo of hung.splice(0)) letGo();
    for (const left of sessions) await left.close().catch(() => {});
    try {
      await runs.ended();
    } finally {
      await release(opened);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const program = PROGRAMS[harness];
  if (harness !== "pi") await linkHarnesses(dir);
  await server.agents.create({ id: "agent-2", name: "Agent" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer briefly.", harness, tools: ["read", "ask_person"] } });
  await server.runs.create({ id: RUN, agentId: "agent-2", revisionId: "rev-2" }, { body: { input: { content: "Say hello." }, title: "t", place: { mode: "runner" }, harness, model: program.model, max_cost_usd: 5 } });
  await server.flush?.();

  const once = (work) => { let done; return () => (done ??= work()); };
  const [steering, ended, held, rests, stopping, followed] = Array.from({ length: 6 }, () => Promise.withResolvers());
  const text = when === "copying" ? `${WORDS} inputs/copied.txt` : WORDS;
  const steerRows = async () => (await server.commands(RUN, 0)).filter((one) => one.kind === "steer");
  const send = once(async () => {
    await server.command(RUN, { kind: "steer", body: { text: WORDS, message_id: "m-answer", ...(event ? TRIGGER : {}), ...(when === "copying" ? { file_ids: ["file-1"] } : {}) } });
    await server.flush?.();
    // The runner has read the row.
    await pause(700);
  });
  let [holds, drops, claims, shut, copies, rested] = [0, 0, 0, capped, 0, false];
  /** The requests that had left as the runner was lost. */
  let out;
  const follow = once(async () => {
    if (then === "stop") {
      await sendCommand(server, RUN, { kind: "stop" });
      await server.flush?.();
      // On pi an answer placed before the Stop has ended the run is in the conversation: this one is placed after.
      if (when === "resting" && harness === "pi") await until(async () => (await server.runs.get(RUN)).state === "stopped", "the Stop ends the run");
      else await pause(300);
    }
    if (then === "cancel") {
      await sendCommand(server, RUN, { kind: "cancel" });
      await server.flush?.();
      await pause(300);
    }
    if (then === "lost") runners.at(-1).kill();
    followed.resolve();
    if (then === "lost") await new Promise((_, reject) => hung.push(() => reject(new Error("the runner died"))));
  });
  const personWait = async () => {
    holds++;
    held.resolve();
    return { lapsed: new Promise((resolve) => hung.push(resolve)), drop: () => void drops++, confirmed: () => {} };
  };
  // The run rests, its claim let go in a moment: what is being placed lands first.
  const letsGo = async () => {
    rests.resolve();
    await pause(500);
  };
  const watched = (journal, first) => new Proxy(journal, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (key !== "commit") return typeof value === "function" ? value.bind(target) : value;
    return async (batches, ...rest) => {
      const writes = batches.flat();
      const ends = writes.some((one) => (harness === "pi" ? one.type === "submission" && one.value.requestId === "agentrun:input" && one.value.status === "done" : one.type === "entry" && one.value.kind === "agentrun.turn.end"));
      if ((when === "asked" || when === "told") && writes.some((one) => one.type === "entry" && one.value.kind === "agentrun.call.start" && one.value.data?.tool === "ask_person")) await send();
      if (ends && when === "stored") await send();
      if (again && then && writes.some((one) => one.type === "entry" && one.value.data?.inClaim && one.value.data.answered)) await follow();
      const answer = await target.commit(batches, ...rest);
      if (ends) ended.resolve();
      if (first && then && when !== "wait" && when !== "resting" && writes.some((one) => one.type === "entry" && one.value.kind === "agentrun.message" && one.value.data?.role === "steer")) await follow();
      return answer;
    };
  } });
  let firstOpened;
  const session = (real) => sessions.add(real) && (firstOpened ??= real) && new Proxy(real, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function") return value;
    return (...args) => {
      if (key === "close") sessions.delete(target);
      if (key === "interrupt") stopping.resolve();
      if (key === "interrupt" && when === "cut") {
        const cutting = target.interrupt(...args);
        return send().then(() => cutting);
      }
      if (key === "steer" && when === "resting" && !rested) {
        rested = true;
        steering.resolve();
        if (then === "hung") return new Promise(() => {});
        return Promise.race([rests.promise, ended.promise.then(() => pause(2_000))]).then(() => then && follow()).then(() => target.steer(...args));
      }
      // A runner that died places nothing more.
      if (key === "steer" && when === "resting" && then === "lost" && real === firstOpened) throw new Error("the runner died");
      if (key === "steer" && (when === "placing" || when === "waiting")) {
        steering.resolve();
        return (when === "placing" ? ended : held).promise.then(() => pause(50)).then(() => target.steer(...args));
      }
      return value.apply(target, args);
    };
  } });
  const startOne = (n) => {
    const real = opened.runners[n];
    const store = new Proxy(real, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key === "journal") return (claim) => watched(target.journal(claim), n === 0);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const deps = {
      env: { ...program.env(llm.url), [DATA_ENV]: dir }, data: dir, store, sealKey: Buffer.alloc(32, 7), journal: (claim) => store.journal(claim),
      routeOf: async () => ({ model: "faux-1", provider: { api: "anthropic-messages", origin: llm.url, credential: () => `routecredential${"r".repeat(12)}` }, fetch: globalThis.fetch, price: () => 0.1, cost: { input: 0, output: 50, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1_000 }),
      computerForClaim: async () => ({ release: async () => {} }),
    };
    const loop = createDispatchLoop({ launchOf: (id) => store.runs.launch(id), resolve: (name, given) => (name === harness ? createAdapterLoop(async (claim, run) => {
      const spec = await program.spec(given, run, deps, claim);
      const open = async (options, io) => session(await spec.adapter.open(options, when !== "told" ? io : { ...io, onEvent: (one) => (one.type === "message_taken" ? void stopping.promise.then(() => io.onEvent(one)) : one.type === "turn_end" ? (stopping.resolve(), void stopping.promise.then(() => io.onEvent(one))) : io.onEvent(one)) }));
      const turnBudget = async () => ({ spentUsd: shut && llm.seen.length > 0 ? 5 : 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0, guardUsd: 1_000 });
      const messageFiles = async (command) => {
        if (n === 0 && copies++ === 0) {
          steering.resolve();
          await ended.promise;
          await pause(4_000);
        }
        return { ...command, body: { ...command.body, text } };
      };
      return { ...spec, ...(when === "copying" ? { messageFiles } : {}), ...(when === "resting" ? { stopSettleMs: 600, ...(then === "hung" ? { placingMs: 600 } : {}) } : {}), ...(capped ? { runCap: { ...spec.runCap, turnBudget } } : {}), adapter: { ...spec.adapter, open }, lifecycle: { ...spec.lifecycle, personWait: holding ? [personWait] : [], ...(when === "resting" && !then && n === 0 ? { beforeRelease: [...(spec.lifecycle?.beforeRelease ?? []), letsGo] } : {}) } };
    }, { beforePersonWait: async () => {
      if (when === "resting" && harness === "pi" && n === 0) {
        void send();
        return steering.promise;
      }
      if (when !== "wait" || (again && n === 0)) return;
      await send();
      if (then && !again && n === 0) await follow();
    } }) : undefined) });
    runners.push(startRunner({ store, name: `runner-${n}`, ...STEADY_LEASE, pollMs: 20, commandPollMs: 30, createLoop: runs.of((given) => (claims++, loop(given))) }));
  };
  startOne(0);

  await until(() => llm.seen.length >= 1, "the first request");
  if (when === "turn") {
    await send();
    await pause(800);
  }
  if (["placing", "waiting", "copying"].includes(when) || (when === "resting" && harness !== "pi")) {
    void send();
    await steering.promise;
  }
  llm.go();
  if (again) {
    await until(async () => (await server.runs.get(RUN)).summary === "Waiting for your reply" && holds > 0, "the run waits for the person");
    runners[0].kill();
    // What it held went with it.
    holds = 0;
    opened.clock.skewMs += 2 * STEADY_LEASE.leaseMs;
    startOne(1);
  }
  let last;
  const settled = (since = 0) => until(async () => {
    last = await server.runs.get(RUN);
    return last.runner === null && ["ended", "failed", "stopped"].includes(last.state) && (last.endedAt ?? 0) > since && last;
  }, () => `the run settles: ${JSON.stringify([last, llm.seen.length, holds, drops])}`, 30_000);
  // How often the run's record holds the question, and the message.
  const times = async (kind, is) => (await runTimeline(server, RUN, ctx)).filter((one) => one.kind === kind && is(one)).length;
  const asked = () => times("tool_use", (one) => one.tool_name === "ask_person");
  const read = () => llm.seen.map((seen) => seen.split(text).length - 1);
  if (event) {
    // It answers nothing: the run waits for the person, and the message for the run's next turn.
    await until(async () => (await server.runs.get(RUN)).summary === "Waiting for your reply" && (!holding || holds > 0), "the run waits for the person");
    await pause(500);
    return { asked: await asked(), state: (await server.runs.get(RUN)).state, requests: llm.seen.length, read: read(), taken: (await steerRows())[0].takenAt !== null };
  }
  if (then === "lost") {
    await followed.promise;
    // The message goes on the record as its request leaves, a moment before the model has it.
    if (when === "asked") await until(() => llm.seen.length === 2, "the request with the message at the model");
    opened.clock.skewMs += 2 * STEADY_LEASE.leaseMs;
    out = llm.seen.length;
    startOne(again ? 2 : 1);
  }
  let rest;
  if (capped) {
    const rests = async () => (last = await server.runs.get(RUN)).state === "parked" && last.runner === null;
    await until(rests, () => `the run rests at its cap: ${JSON.stringify([last, llm.seen.length])}`, 30_000);
    // One that would ask past its cap does so within a second.
    await pause(1_500);
    await until(rests, "the run still rests at its cap");
    rest = { cap: /cap/.test(last.summary), requests: llm.seen.length, refused: (await steerRows())[0].refused };
    shut = false;
    await sendCommand(server, RUN, { kind: "raise", body: { capUsd: 50 } });
    await server.flush?.();
  }
  const end = await settled();
  const rows = async () => refusedMessagesOf((await steerRows()).filter((one) => one.refused !== null), (text) => text).map((one) => one.message_id);
  if (then === "cancel") return { asked: await asked(), read: read(), named: await rows() };
  if (then === "stop") {
    // An answer no turn took is withdrawn by the Stop, and the run stays stopped. One the model has with the question waits
    // for the next message. On pi its own turn has taken it, unless the Stop comes before that turn: then the next message has it too.
    if (when === "wait") await until(async () => llm.seen.length === 2 || ((again || harness !== "pi") && (await server.runs.get(RUN)).state === "stopped"), "the answer's own turn, or the run stopped");
    const { endedAt } = await settled();
    await server.runs.reopen(RUN, { kind: "steer", body: { text: SECOND, message_id: "m-next" } });
    await server.flush?.();
    await settled(endedAt);
    assert.ok(llm.seen.at(-1).includes(SECOND), "the model reads the next message");
    return { asked: await asked(), read: read(), named: await rows() };
  }
  const said = await times("user_message", (one) => (one.text ?? one.summary)?.includes(WORDS));
  // The message is on the record as the request that carries it leaves: that one is made again.
  if (then === "lost" && when === "asked") {
    assert.deepEqual([out, llm.seen.length, end.metrics?.requests, read()], [2, 3, 3, [0, 1, 1]]);
    return { asked: await asked(), state: end.state, said, taken: (await steerRows()).map((one) => one.takenAt !== null) };
  }
  return { ...(rest && { rest }), asked: await asked(), state: end.state, summary: end.summary, claims, requests: llm.seen.length, booked: end.metrics?.requests, read: read(), said, taken: (await steerRows()).map((one) => one.takenAt !== null && one.refused === null), open: holds - drops };
}

const MOMENTS = {
  pi: ["turn", "placing", "stored", "wait", "waiting"],
  "claude-agent": ["turn", "asked", "told", "cut", "stored", "wait"],
  codex: ["asked", "told", "cut", "stored", "wait"], // One sent before its model's answer ends drops that answer, and the question.
  opencode: ["turn", "asked", "cut", "stored", "wait"],
};
const NAMES = { turn: "sent before the model asks", asked: "sent as the question's call starts", told: "sent then, said taken as the turn stops", cut: "sent as that turn stops", stored: "sent as its end is written", wait: "sent before the run waits", placing: "sent in the turn, placed after it", waiting: "placed once the run waits", resting: "placed as the run comes to rest" };
const answered = (claims = 1) => ({ asked: 1, state: "ended", summary: null, claims, requests: 2, booked: 2, read: [0, 1], said: 1, taken: [true], open: 0 });
/** An answer a Stop withdrew: neither its own turn nor the next message's has it, and the run names it. */
const WITHDRAWN = { asked: 1, read: [0, 0], named: ["m-answer"] };
for (const harness of Object.keys(PROGRAMS)) describe(`${harness}: a run's question and the person's message`, { concurrency: 3 }, () => {
  const row = (name, body) => test(name, { timeout: 90_000 }, body);
  for (const when of MOMENTS[harness]) row(`${NAMES[when]}: it is the answer, read once, and what was held is let go`, async (t) => assert.deepEqual(await play(t, harness, { when }), answered()));
  for (const when of [harness === "pi" ? "turn" : "asked", "wait"]) row(`${NAMES[when]}, nothing held: it is the answer, read once, and the run does not pause`, async (t) => assert.deepEqual(await play(t, harness, { when, holding: false }), answered()));
  for (const when of [harness === "pi" ? "turn" : "asked", "wait"]) row(`${NAMES[when]}, no room under the run's cap: nothing is sent past it, and after a raise the model reads the message once`, async (t) => assert.deepEqual(await play(t, harness, { when, capped: true }), { rest: { cap: true, requests: 1, refused: null }, ...answered(2) }));
  // OpenCode takes none in its turn: one sent then is the next turn.
  for (const holding of harness === "opencode" ? [] : [true, false]) {
    const held = holding ? "" : ", nothing held";
    row(`${NAMES.resting}${held}: it is the answer, read once`, async (t) => assert.deepEqual(await play(t, harness, { when: "resting", holding }), answered()));
    row(`${NAMES.resting}${held}, another runner takes the run then: it gives it to the model, once`, async (t) => assert.deepEqual(await play(t, harness, { when: "resting", holding, then: "lost" }), answered(2)));
    // Held, a message on its way keeps the wait: what is held lapses by its own bound.
    if (!holding) row(`${NAMES.resting}${held}, and its placing does not end: the next claim gives it to the model, once`, async (t) => assert.deepEqual(await play(t, harness, { when: "resting", holding, then: "hung" }), answered(2)));
    const withdrawn = harness === "pi";
    row(`${NAMES.resting}${held}, a Stop then: ${withdrawn ? "the Stop withdraws it" : "sent before the question, it is the next turn"}`, async (t) => assert.deepEqual(await play(t, harness, { when: "resting", holding, then: "stop" }), withdrawn ? WITHDRAWN : { asked: 1, read: [0, 1, 1], named: [] }));
  }
  row("sent in the turn with a file still copied as the run waits: it is the answer, read once with its file", async (t) => assert.deepEqual(await play(t, harness, { when: "copying" }), answered()));
  row("sent in the turn with a file still copied as the run would pause, nothing held: it is the answer, read once with its file", async (t) => assert.deepEqual(await play(t, harness, { when: "copying", holding: false }), answered(2)));
  row("a trigger's message answers nothing: the run waits for the person", async (t) => assert.deepEqual(await play(t, harness, { when: "stored", event: true }), { asked: 1, state: "running", requests: 1, read: [0], taken: false }));
  for (const [then, words, expected] of [
    [undefined, "", answered(2)],
    // On pi that one may have sent the turn's request already: the third sends it again, the message still in it once.
    ["lost", ", that one lost as well", ({ requests }) => (harness === "pi" && requests === 3 ? { ...answered(3), requests: 3, booked: 3, read: [0, 1, 1] } : answered(3))],
    // pi's session may have begun its turn by then or not. A Stop: the message is in that turn, or with the next one. On the
    // others no turn took it yet: the Stop withdraws it.
    ["stop", ", a Stop as its wait closes", ({ read }) => (harness === "pi" ? { asked: 1, read: read.length === 2 ? [0, 1] : [0, 1, 1], named: [] } : WITHDRAWN)],
    // A cancel: the model read the message, or it is named, never both.
    ["cancel", ", a cancel as its wait closes", ({ named }) => ({ asked: 1, ...(harness === "pi" && named.length === 0 ? { read: [0, 1], named: [] } : { read: [0], named: ["m-answer"] }) })],
  ]) row(`the runner lost while the run waits, the message sent as the next one takes the wait over${words}: read once or named, never neither`, async (t) => {
    const end = await play(t, harness, { when: "wait", again: true, then });
    assert.deepEqual(end, typeof expected === "function" ? expected(end) : expected);
  });
  for (const when of harness === "claude-agent" || harness === "codex" ? ["asked", "wait"] : ["wait"]) {
    row(`${NAMES[when]}, the runner lost right after: the next one ${when === "asked" ? "makes its request again" : "gives it to the model, once"}`, async (t) => assert.deepEqual(await play(t, harness, { when, then: "lost" }), when === "asked" ? { asked: 1, state: "ended", said: 1, taken: [true] } : answered(2)));
    const withdrawn = when === "wait" && harness !== "pi";
    row(`${NAMES[when]}, a Stop right after: ${withdrawn ? "the Stop withdraws it, so it is named and never read" : "it stands in the conversation once"}`, async (t) => assert.deepEqual(await play(t, harness, { when, then: "stop" }), withdrawn ? WITHDRAWN : { asked: 1, read: [0, 1, 1], named: [] }));
  }
});
