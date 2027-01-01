// A question to the person in the same answer as other calls: the other calls finish, each once, then the run waits for the
// person, showing every question it asked, and sends nothing until they answer. The same rows for every program, through
// the real store, runner and loop, against a stand-in model on loopback.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { after, describe, test } from "node:test";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { CODEX_SCRIPT, model, PROGRAMS, RUN, SECOND, until, WORDS } from "./message-programs.mjs";
import { release, runsOfLoops, stores } from "./runner-support.mjs";
import { atTestEnd } from "./store-target.mjs";
import { linkHarnesses } from "./support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { DATA_ENV } = await import("../dist/server-fs.js");
const { message } = await import("../dist/runs-over-store.js");
const { servedTimelineRows } = await import("../dist/run-timeline-served.js");
const { askPerson } = await import("../dist/tools.js");
const { WITHDRAWN_BY_STOP } = await import("../dist/store/store.js");
const { refusedMessagesOf, viewOverStore } = await import("../dist/store-view.js");
const { pendingOf, withAsks } = await import("../dist/run-view.js");
const { timelineOf } = await import("../dist/timeline/index.js");
const { askedInOpenTurn, childRow, piShaped, runTimeline, turnEndedOnAsk } = await import("../dist/store-reads/journal.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { runUsageOverStore } = await import("../dist/run-usage.js");
const { paidRequest } = await import("../dist/paid-calls.js");
const { parallelSearchFee } = await import("@parcha/agentrun-web/server");
const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
const { AppServer } = await import("../../run-adapters-codex/dist/app-server.js");
after(closeOpenSessions);

// Codex starts an answer's calls side by side, so the second can reach the run first: here it always does. A call whose
// arguments name `-early` is held, as it comes, until the next one of its thread has come and had time to go in; those
// after that one come behind it.
const turned = new Map();
const plainAnswer = AppServer.prototype.answer;
AppServer.prototype.answer = async function (request) {
  if (request.method !== "item/tool/call") return plainAnswer.call(this, request);
  const { threadId, arguments: input } = request.params;
  const thread = turned.get(threadId) ?? { come: Promise.withResolvers(), went: undefined, others: 0 };
  turned.set(threadId, thread);
  if (JSON.stringify(input).includes("-early")) {
    thread.went = Promise.withResolvers();
    await thread.come.promise;
    await new Promise((resolve) => setTimeout(resolve, 200));
    thread.went.resolve();
  } else if ((thread.others += 1) === 1) thread.come.resolve();
  else await thread.went?.promise;
  return plainAnswer.call(this, request);
};

// A question whose result comes only when `end` is called, by its name in the round: its first call, on any program.
const held = new Map();
const plainAsk = askPerson.execute;
askPerson.execute = async (args, ...rest) => {
  const one = held.get(args.question);
  if (one && (one.calls += 1) === 1) await one.gone;
  return plainAsk(args, ...rest);
};
/** Until the program's own transcript, kept with the run, names `path`: a call it had not written yet as its runner was
 *  lost is none the next claim knows of. */
/** The call on `path` is in the record, and in Pi's its result too: Pi keeps the call with the model's answer, before it runs. */
const kept = (run, path) => until(async () => {
  const record = await run.recordOf();
  const made = record.filter((one) => one.kind === "pi.assistant").flatMap((one) => (one.model ?? []).flatMap((said) => (Array.isArray(said.content) ? said.content : []))).find((one) => one.type === "toolCall" && one.arguments?.path === path);
  return made ? record.some((one) => one.kind === "pi.tool-result" && JSON.stringify(one).includes(`"${made.id}"`)) : JSON.stringify(record).includes(path);
}, `the call on ${path} kept`);
const late = (name) => {
  const one = { calls: 0 };
  one.gone = new Promise((resolve) => (one.end = resolve));
  held.set(`Which ${name}?`, one);
  return { end: () => one.end(), begun: () => one.calls > 0 };
};

/** `journal`, its calls written without the request they are of. Once a call's end is kept its runner is
 *  `lost`, and keeps nothing more. */
const withoutRequests = (journal, lost, gone = false) => new Proxy(journal, { get(target, property) {
  const value = Reflect.get(target, property, target);
  if (property !== "commit") return typeof value === "function" ? value.bind(target) : value;
  return async (batches, ...rest) => {
    if (gone) throw new Error("the runner is gone");
    const result = await value.call(target, batches.map((batch) => batch.map((write) => {
      if (write.value?.kind !== "agentrun.call.start") return write;
      const { request: _request, ...data } = write.value.data;
      return { ...write, value: { ...write.value, data } };
    })), ...rest);
    if (batches.flat().some((write) => write.value?.kind === "agentrun.call.end")) {
      gone = true;
      lost();
    }
    return result;
  };
} });

/** `journal`, its run's stopped end as an earlier version writes it: not who stopped the run, nor whether it was at work. */
const endsAsBefore = (journal) => new Proxy(journal, { get(target, property) {
  const value = Reflect.get(target, property, target);
  if (property !== "commit") return typeof value === "function" ? value.bind(target) : value;
  return (batches, ...rest) => value.call(target, batches.map((batch) => batch.map((write) => {
    if (write.value?.kind !== "agentrun.end") return write;
    const { byPerson: _byPerson, atWork: _atWork, ...data } = write.value.data;
    return { ...write, value: { ...write.value, data } };
  })), ...rest);
} });

/** `journal`, its reads without the entries of `kind`. */
const leavingOut = (journal, kind) => new Proxy(journal, { get(target, property) {
  const value = Reflect.get(target, property, target);
  if (property !== "scanEntries") return typeof value === "function" ? value.bind(target) : value;
  return async (...args) => {
    const page = await value.apply(target, args);
    return { ...page, items: page.items.filter((one) => one.kind !== kind) };
  };
} });

function removeRun(t, dir, remove = rmSync) {
  try {
    remove(dir, { recursive: true, force: true });
  } catch (error) {
    const entries = [];
    try {
      for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
        const path = relative(dir, join(entry.parentPath, entry.name));
        try {
          const { size, mtime } = lstatSync(join(dir, path));
          entries.push(`${JSON.stringify(path)} ${size} bytes mtime ${mtime.toISOString()}`);
        } catch {
          entries.push(`${JSON.stringify(path)} metadata unavailable`);
        }
      }
    } catch {
      entries.push("listing unavailable");
    }
    error.message += `\nremaining: ${entries.join("\n") || "none"}\nchildren: ${children()}`;
    // node:test stops at the first thrown after-hook. Postgres already has a final cleanup queue.
    const fail = () => { throw error; };
    if (!atTestEnd(fail, t)) t.after(fail);
  }
}

function children() {
  const ps = spawnSync("ps", ["-A", "-o", "ppid=,pid=,comm="], { encoding: "utf8" });
  if (ps.status !== 0) return "listing unavailable";
  const names = [];
  for (const line of ps.stdout.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
    if (match && Number(match[1]) === process.pid && Number(match[2]) !== ps.pid)
      names.push(`${match[2]} ${basename(match[3])}`);
  }
  return names.join(", ") || "none";
}

test("a failed removal reports the late file after later cleanups run", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "question-cleanup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hooks = [];
  const row = { after: (hook) => hooks.push(hook) };
  let closed = false;
  row.after(() => removeRun(row, dir, (path) => {
    writeFileSync(join(path, "late.txt"), "private");
    rmdirSync(path);
  }));
  row.after(async () => { closed = true; });
  await assert.rejects(async () => {
    for (const hook of hooks) await hook();
  }, (error) => {
    assert.equal(error.code, "ENOTEMPTY");
    assert.equal(closed, true);
    assert.match(error.message, /late[.]txt.*7 bytes.*mtime/);
    assert.match(error.message, /children/);
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
});

/** A run whose first answer makes the calls of `round`. `approval`: its writes ask a person first. `cap`: the run's cap is
 *  spent once that answer is in. `lose`: its runner can be lost (a short lease). `hang`: the first runner's writes never
 *  end; `paid`: after a paid request its provider charged. `then`: what the second request gets. `origin`: what started the run, when no person did.
 *  `held`: for a call's tool, what the first runner's gate waits for before it is asked about that call.
 *  `older`: the first runner's record names no request for its calls, as an earlier version's does not, and that runner is
 *  lost as the first call's end is kept. `beside`: how long a call beside the question may keep its turn waiting.
 *  `stopped`: the first write (with `approval` the first read) goes on until its turn is stopped, and ends well a moment later; the run's terminal is attached
 *  while `here.now`. `unread`: a kind of entry the first runner's reads leave out. `oldEnd`: the first
 *  runner writes the run's end as an earlier version does. */
async function open(t, harness, round, { approval = false, cap = false, lose = false, hang = false, paid = false, then, origin, held: waitsFor, older = false, stopped = false, beside, settleMs, parkSiblingsMs, copied, unread, oldEnd = false } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "question-beside-"));
  const opened = await stores({ runners: 2, t });
  const { server } = opened;
  const runners = [];
  const runs = runsOfLoops();
  const hung = [];
  const ran = [];
  const here = { now: false, session: undefined };
  t.after(async () => {
    for (const letGo of hung) letGo();
    for (const runner of runners) await runner.close().catch(() => {});
    try {
      await runs.ended();
    } finally {
      await release(opened);
      removeRun(t, dir);
    }
  });
  const program = round.script ? CODEX_SCRIPT : PROGRAMS[harness];
  const llm = await model(t, [round, then]);
  if (harness !== "pi") await linkHarnesses(dir);
  await server.settings.put("approvers", { approvers: true });
  await server.agents.create({ id: "agent-2", name: "Agent" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer briefly.", harness, tools: ["read", "write", "ask_person", ...(harness === "pi" ? ["subagent"] : [])], toolSettings: { write: { permission: approval ? "ask" : "allow" } } } });
  await server.runs.create({ id: RUN, agentId: "agent-2", revisionId: "rev-2" }, { body: { input: { content: "Say hello." }, ...(origin ? { input_origin: origin, trigger: { id: origin.trigger_id } } : {}), title: "t", place: { mode: "runner" }, harness, model: program.model, max_cost_usd: 5 } });
  await server.flush?.();
  let shut = cap;
  let idlePolls = 0;
  const delivered = new Set();
  /** `late`: this runner's first read of the run's rows is done only once this is, and gives what is there by then. */
  const startOne = (n, late) => {
    const store = opened.runners[n];
    // Count only polls that could have picked this run up and came back empty.
    const claimMany = store.runs.claimMany.bind(store.runs);
    store.runs.claimMany = async (name, count, options) => {
      const claims = await claimMany(name, count, options);
      if (!options?.except?.includes(RUN) && !claims.length) idlePolls++;
      return claims;
    };
    if (late) {
      const plainRows = store.commands.bind(store);
      let held;
      store.commands = async (...args) => {
        const rows = await plainRows(...args);
        if (!rows.length || held) return rows;
        await (held = late());
        return plainRows(...args);
      };
    }
    if (unread && n === 0) {
      const plainJournal = store.journal.bind(store);
      store.journal = (claim) => leavingOut(plainJournal(claim), unread);
    }
    if (oldEnd && n === 0) {
      const plainJournal = store.journal.bind(store);
      store.journal = (claim) => endsAsBefore(plainJournal(claim));
    }
    if (older && n === 0) {
      const plainJournal = store.journal.bind(store);
      store.journal = (claim) => withoutRequests(plainJournal(claim), () => runners[0].kill());
    }
    const deps = {
      env: { ...program.env(llm.url), [DATA_ENV]: dir }, data: dir, store, sealKey: Buffer.alloc(32, 7), journal: (claim) => store.journal(claim),
      routeOf: async () => ({ model: "faux-1", provider: { api: "anthropic-messages", origin: llm.url, credential: () => `routecredential${"r".repeat(12)}` }, fetch: globalThis.fetch, price: () => 0.1, cost: { input: 0, output: 50, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 8192 }),
      serverFacts: () => ({ host: "127.0.0.1" }),
      computerForClaim: async () => ({ release: async () => {} }),
    };
    const dispatch = createDispatchLoop({ launchOf: (id) => store.runs.launch(id), resolve: (name, given) => (name === harness ? createAdapterLoop(async (claim, run) => {
      const plain = { ...(await program.spec(given, run, deps, claim)), ...(settleMs ? { stopSettleMs: settleMs } : {}) };
      if (parkSiblingsMs !== undefined) plain.parkSiblingsMs = parkSiblingsMs;
      if (beside !== undefined) plain.besideQuestionMs = beside;
      if (copied) plain.messageFiles = async (one) => (copied.push(one.body.message_id), { ...one, body: { ...one.body, text: `${one.body.text}\n\nFiles for this message:\n- ${fileOf(one.body.message_id)} (8 B)` } });
      const made = !waitsFor || n > 0 ? plain : { ...plain, gate: Object.assign(async (call, ...rest) => (await waitsFor[call.tool]?.(server), plain.gate(call, ...rest)), plain.gate) };
      const spec = !hang || n > 0 ? made : { ...made, session: { ...made.session, tools: made.session.tools.map((tool) => (tool.name === "write" ? { ...tool, call: async () => {
        if (paid) await paidRequest(parallelSearchFee(10), async () => ({ billed: true }));
        return new Promise((resolve) => hung.push(() => resolve({ text: "let go" })));
      } } : tool)) } };
      if (stopped) return {
        ...spec, attached: { held: () => here.now, used: () => {} },
        adapter: { ...spec.adapter, open: async (...with_) => (here.session = await spec.adapter.open(...with_)) },
        session: { ...spec.session, tools: spec.session.tools.map((tool) => ((tool.name === "write" || (approval && tool.name === "read")) ? { ...tool, call: async (args, context, ...rest) => {
          if (ran.push(args.path) > 1 || tool.name !== (approval ? "read" : "write")) return tool.call(args, context, ...rest);
          await new Promise((resolve) => (hung.push(resolve), context.signal.addEventListener("abort", () => setTimeout(resolve, 200), { once: true })));
          return { text: "written as the stop came" };
        } } : tool)) },
      };
      if (!cap) return spec;
      return { ...spec, runCap: { ...spec.runCap, turnBudget: async () => ({ spentUsd: shut && llm.seen.length >= 1 ? 5 : 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0, guardUsd: 1000 }) } };
    }) : undefined) });
    // A message can wait behind a tool without being taken in the store yet.
    const createLoop = (deps) => {
      const loop = dispatch(deps);
      return { ...loop, async command(row) {
        const result = await loop.command(row);
        delivered.add(row.id);
        return result;
      } };
    };
    const times = lose ? { leaseMs: 10_000, renewEveryMs: 1_000, stopMarginMs: 2_000 } : { leaseMs: 30_000, renewEveryMs: 5_000, stopMarginMs: 5_000 };
    runners.push(startRunner({ store, name: `runner-${n}`, ...times, pollMs: 100, createLoop: runs.of(createLoop) }));
  };
  startOne(0);
  const recordOf = async () => (await journalRecords(server.readJournal(RUN), ctx)).entries;
  /** The messages Pi was given, one still waiting in its queue included. */
  const submitted = async () => (await journalRecords(server.readJournal(RUN), ctx)).submissions.filter((one) => one.type === "input");
  // After a command at a park, the previous park is still visible until the next claim.
  let resumeFrom;
  const rest = (what) => {
    let last;
    let quiet;
    return until(async () => {
      last = await server.runs.get(RUN);
      const now = last.epoch !== resumeFrom && ["parked", "ended", "failed", "stopped"].includes(last.state) && last.runner === null;
      // A spurious resume would claim the run on the next poll. Allow for one already in flight.
      if (!now || quiet?.epoch !== last.epoch) quiet = now ? { epoch: last.epoch, polls: idlePolls } : undefined;
      return quiet && idlePolls >= quiet.polls + 2 && last;
    }, () => `${what}: ${JSON.stringify([last?.state, last?.summary, last?.runner, llm.seen.length])}`, 60_000);
  };
  const timeline = () => runTimeline(server, RUN, ctx);
  /** The rows as a reader is served them. */
  const served = () => servedTimelineRows({ serverSecrets: () => [], sealKey: Buffer.alloc(32, 7), keyEnv: () => ({}) }, server, RUN, ctx);
  const now = async () => ({ view: await viewOverStore(server, RUN, { origin: "https://run.test", serverSecrets: () => [] }), rows: await timeline() });
  /** `until`, and past its limit the error says where the run stood: each change it saw, once a second, by its second. Kinds
   *  and ids only. */
  const untilSeen = (done, what) => {
    const from = Date.now();
    const seen = [];
    let next = from;
    return until(async () => {
      if (Date.now() >= next) {
        const row = await server.runs.get(RUN);
        const { entries, tasks } = await journalRecords(server.readJournal(RUN), ctx);
        const calls = tasks.filter((one) => one.kind === "pi.tool" && one.state.status !== "terminal").map((one) => [one.id, one.input?.callId, one.state.status, one.state.checkpoint?.phase].filter(Boolean).join(" "));
        const one = JSON.stringify({ state: row.state, runner: row.runner, epoch: row.epoch, pending: (await now()).view.pending?.kind ?? null, open: calls, records: entries.length, last: entries.slice(-5).map((entry) => `${entry.id} ${entry.kind}`) });
        if (seen.at(-1)?.one !== one) seen.push({ at: Math.round((Date.now() - from) / 1_000), one });
        next = Date.now() + 1_000;
      }
      return done();
    }, () => `${typeof what === "function" ? what() : what}; the run, by the second:${seen.map(({ at, one }) => `\n  ${at} s ${one}`).join("")}`);
  };
  const look = async (what) => {
    const row = await rest(what);
    const { view, rows } = await now();
    const seen = {
      state: row.state, status: view.status, pending: view.pending?.kind, question: view.pending?.question, sent: llm.seen.length,
      calls: rows.filter((one) => one.kind === "tool_result").map((one) => `${one.tool_name}:${one.tool_status}`).sort(),
      said: rows.filter((one) => ["text_block", "final_answer"].includes(one.kind)).length,
      words: llm.seen.map((body) => body.split(WORDS).length - 1),
    };
    t.diagnostic(`${harness} ${round.script ? "script" : round} ${what}: ${JSON.stringify(seen)}`);
    return seen;
  };
  const command = async (kind, body) => {
    const run = await server.runs.get(RUN);
    if (run.state === "parked" && run.runner === null) resumeFrom = run.epoch;
    const row = await sendCommand(server, RUN, { kind, body });
    await server.flush?.();
    return row;
  };
  await until(() => llm.seen.length >= 1, "the first request");
  llm.go();
  return {
    ran, here,
    stop: async () => {
      await command("stop", {});
      await until(async () => (await server.runs.get(RUN)).state === "stopped", "the run stopped", 30_000);
    },
    reopen: () => server.runs.reopen(RUN, { kind: "steer", body: { text: WORDS, message_id: "m-1" } }), llm, look, untilSeen, command, recordOf, submitted, hung, now, timeline, served, usage: () => runUsageOverStore(server, RUN),
    /** `meanwhile`: done once the runner is gone and before the next one starts. */
    loseRunner: async (late, meanwhile) => {
      runners[0].kill();
      // A parked run may already have released its claim. Otherwise change only its deadline,
      // leaving the runner and epoch in place for the ordinary takeover.
      const [claim] = await server.runs.claimsOf(runners[0].name);
      if (claim) await server.renew(claim, { leaseMs: 0 });
      await meanwhile?.();
      startOne(1, late);
    },
    answerWhileRunning: async (id = "m-1", more = {}) => {
      const row = await command("steer", { text: WORDS, message_id: id, ...more });
      await until(() => delivered.has(row.id), "the answer handed to the running loop", 20_000);
    },
    answer: (id = "m-1", text = WORDS, more = {}) => command("steer", { text, message_id: id, ...more }),
    state: async () => (await server.runs.get(RUN)).state,
    /** Another runner takes the parked run and is gone at once, nothing written. */
    claimAndLose: async () => {
      const claim = await server.claim(RUN, "runner-gone", { leaseMs: 30_000 });
      assert.equal(claim?.from, "parked");
      await server.renew(claim, { leaseMs: 0 });
    },
    refused: async () => refusedMessagesOf(await server.refusedMessages(RUN), (text) => text),
    raise: async () => ((shut = false), command("raise", { capUsd: 50 })),
    // The message as the API's route takes it while an approval waits.
    messageAtApproval: async (text) => {
      const ask = (await recordOf()).findLast((one) => one.kind === "agentrun.ask");
      const said = await message(server, { id: RUN, agentId: "agent-2", kind: "agentic", cancelled: false, terminal: false, working: false, waitsOnPerson: true, waitingApprovalId: ask.data.callId }, text);
      assert.equal(said.mode, "answer");
      await server.flush?.();
    },
    decide: async (kind) => {
      const ask = (await recordOf()).findLast((one) => one.kind === "agentrun.ask");
      await command(kind, { approval: ask.data.callId });
    },
  };
}
const fileOf = (id) => `inputs/${id}/plan.txt`;
const QUESTION = { alone: "Which ask-1?", both: "Which ask-1?\n\nWhich ask-2?" };
const waits = (seen, question, calls) => assert.deepEqual([seen.state, seen.status, seen.question, seen.sent, seen.calls, seen.said], ["parked", "input_required", question, 1, calls, 0], "it waits for the person, each call finished once, nothing sent or said after");
const goesOn = (seen, calls) => assert.deepEqual([seen.state, seen.words, seen.calls], ["ended", [0, 1], calls], "the answer is in the next request, once, and no call ran again");
const bookedOnce = (record) => {
  const turns = (kind) => record.filter((one) => one.kind === kind).map((one) => one.data.turn).sort();
  assert.deepEqual([turns("runner.request").length, turns("runner.turn")], [2, turns("runner.request")], "two requests, each booked once");
};
const ASKED = "ask_person:success";
const WROTE = "write:success";

for (const harness of Object.keys(PROGRAMS)) describe(`${harness}: a question beside another call`, { concurrency: 3 }, () => {
  for (const [name, round, question, calls] of [
    ["alone", ["ask-1"], QUESTION.alone, [ASKED]],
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
    goesOn(await run.look("answered"), calls);
  });

  // OpenCode makes an answer's calls one after another: a question behind a call that waits for an approval has not reached
  // the run when it parks, so only the question before it is a row of its.
  for (const [name, round] of [["first", ["ask-1", "write-1"]], ...(harness === "opencode" ? [] : [["last", ["write-1", "ask-1"]]]), ...(harness === "codex" ? [["first, reaching the run last", ["ask-early", "write-1"]]] : [])]) test(`${name}, beside a call that needs an approval: the approval first, then the question`, { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, round, { approval: true });
    const asked = await run.look("at the approval");
    assert.deepEqual([asked.state, asked.pending, asked.sent], ["parked", "approval", 1]);
    await run.decide("approve");
    const seen = await run.look("approved");
    assert.deepEqual([seen.state, seen.pending, seen.question], ["parked", "question", `Which ${round.find((one) => one.startsWith("ask-"))}?`]);
    assert.deepEqual(seen.calls, [ASKED, WROTE]);
    await run.answer();
    const end = await run.look("answered");
    assert.deepEqual([end.state, end.words.at(-1), end.words.filter(Boolean).length, end.calls], ["ended", 1, 1, [ASKED, WROTE]]);
  });

  if (harness === "codex") for (const [name, round, question, calls] of [
    ["two questions", ["ask-early", "ask-2"], "Which ask-early?\n\nWhich ask-2?", [ASKED, ASKED]],
    ["two calls that change something, then a question", ["write-early", "write-2", "ask-1"], QUESTION.alone, [ASKED, WROTE, WROTE]],
  ]) test(`${name}, the second reaching the run first: they go in as the model made them, each once`, { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, round);
    waits(await run.look("waits"), question, calls);
    const begun = (await run.recordOf()).filter((one) => one.kind === "agentrun.call.start").map((one) => JSON.stringify(one.data.input));
    assert.deepEqual(begun.map((input) => round.findIndex((one) => input.includes(one))), round.map((_one, at) => at), begun.join(" "));
    await run.answer();
    goesOn(await run.look("answered"), calls);
  });

  test("the runner lost while it waits: still waiting, then the answer is asked once", { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, ["ask-1", "write-1"], { lose: true });
    waits(await run.look("waits"), QUESTION.alone, [ASKED, WROTE]);
    await run.loseRunner();
    waits(await run.look("on another runner"), QUESTION.alone, [ASKED, WROTE]);
    await run.answer();
    goesOn(await run.look("answered"), [ASKED, WROTE]);
  });

  test("beside a call a person declines: the question stands, and its answer is asked once", { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, ["ask-1", "write-1"], { approval: true });
    assert.equal((await run.look("at the approval")).pending, "approval");
    await run.decide("deny");
    waits(await run.look("declined"), QUESTION.alone, [ASKED, "write:failed"]);
    await run.answer();
    goesOn(await run.look("answered"), [ASKED, "write:failed"]);
  });

  for (const [ask, how] of [["ask-1", ""], ...(harness === "codex" ? [["ask-early", ", which reached the run first"]] : [])]) test(`the runner lost with the other call still running${how}: the call reads cut, the run waits, the answer is asked once`, { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, [ask, "write-1"], { lose: true, hang: true });
    await until(async () => run.hung.length > 0 && (await run.timeline()).some((one) => one.kind === "tool_result" && one.tool_name === "ask_person"), "the question asked, the other call running");
    const { view } = await run.now();
    assert.notEqual(view.pending?.kind, "question", "it does not wait for the person while a call still runs");
    await run.loseRunner();
    waits(await run.look("on another runner"), `Which ${ask}?`, [ASKED, "write:failed"]);
    const cut = (await run.timeline()).filter((one) => one.kind === "tool_result" && one.tool_name === "write");
    assert.deepEqual(cut.map((one) => one.interrupted), [true], "the call reads interrupted, not failed by itself");
    await run.answer();
    goesOn(await run.look("answered"), [ASKED, "write:failed"]);
    assert.equal(run.hung.length, 1, "the call ran once");
    bookedOnce(await run.recordOf());
  });

  // Pi runs an answer's calls side by side, so a question's result can come after the others'. The other programs run them
  // one after another: there, a call that waits for an approval, or whose runner is lost, is one the question behind it has
  // not begun at, and the claim that takes the run over runs the question and then the calls after it.
  if (harness === "pi") test("twice, the first one's result last: the questions stand in the order asked", { timeout: 120_000 }, async (t) => {
    const ask = late("ask-slow");
    t.after(ask.end);
    const run = await open(t, harness, ["ask-slow", "ask-2"]);
    await until(async () => ask.begun() && (await run.timeline()).some((one) => one.kind === "tool_result"), "the second one's result");
    ask.end();
    waits(await run.look("waits"), "Which ask-slow?\n\nWhich ask-2?", [ASKED, ASKED]);
    await run.answer();
    goesOn(await run.look("answered"), [ASKED, ASKED]);
  });
  const answered = async (run, question, calls) => {
    waits(await run.look("taken over"), question, calls);
    await run.answer();
    goesOn(await run.look("answered"), calls);
    bookedOnce(await run.recordOf());
  };
  if (harness === "pi") for (const [decide, wrote] of [["approve", WROTE], ["deny", "write:failed"]]) test(`the question's result not written when the other call's approval parks the run (${decide}): the question stands once, the answer is asked once`, { timeout: 120_000 }, async (t) => {
    const ask = late(`ask-${decide}`);
    t.after(ask.end);
    const run = await open(t, harness, [`ask-${decide}`, "write-1"], { approval: true, parkSiblingsMs: 3_000, held: { write: () => until(() => ask.begun(), "the question begun") } });
    await run.untilSeen(async () => ask.begun() && (await run.now()).view.pending?.kind === "approval", "the approval asked, the question begun");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    ask.end();
    const parked = await run.look("at the approval");
    assert.deepEqual([parked.state, parked.pending, parked.sent, parked.calls], ["parked", "approval", 1, []]);
    await run.decide(decide);
    await answered(run, `Which ask-${decide}?`, [ASKED, wrote]);
  });
  if (harness === "pi") for (const [decide, wrote] of [["approve", WROTE], ["deny", "write:failed"]]) test(`the question not begun when the other call's approval parks the run (${decide}): the approval first, then the question stands, the answer is asked once`, { timeout: 120_000 }, async (t) => {
    const approvalAsked = async (server) => (await journalRecords(server.readJournal(RUN), ctx)).entries.some((one) => one.kind === "agentrun.ask");
    const run = await open(t, harness, ["ask-1", "write-1"], { approval: true, held: { ask_person: (server) => until(() => approvalAsked(server), "the approval asked") } });
    const parked = await run.look("at the approval");
    assert.deepEqual([parked.state, parked.pending, parked.sent, parked.calls], ["parked", "approval", 1, []]);
    await run.decide(decide);
    await answered(run, QUESTION.alone, [ASKED, wrote]);
  });
  test("the question's result not written when its runner is lost: the question stands once, the answer is asked once", { timeout: 120_000 }, async (t) => {
    const name = `ask-lost-${harness}`;
    const ask = late(name);
    t.after(ask.end);
    const run = await open(t, harness, [name, "write-1"], { lose: true });
    await until(() => ask.begun(), "the question begun");
    if (harness !== "opencode") await kept(run, "write-1.md");
    await run.loseRunner();
    // OpenCode's answer is read back with the calls that had begun, so the one behind the question is none of them.
    await answered(run, `Which ${name}?`, harness === "opencode" ? [ASKED] : [ASKED, WROTE]);
  });
  if (harness !== "opencode") {
    const round = ["write-1", "ask-1", "read-1"];
    for (const [decide, wrote] of [["approve", WROTE], ["deny", "write:failed"]]) test(`between a call that needs an approval and another (${decide}): the approval first, then the question stands, the answer is asked once`, { timeout: 120_000 }, async (t) => {
      const run = await open(t, harness, round, { approval: true });
      const parked = await run.look("at the approval");
      assert.deepEqual([parked.state, parked.pending, parked.sent], ["parked", "approval", 1]);
      await run.decide(decide);
      await answered(run, QUESTION.alone, [ASKED, "read:failed", wrote]);
    });
    for (const [first, how] of [["write-1", ""], ...(harness === "codex" ? [["write-early", ", the question reaching the run first"]] : [])]) test(`between a call whose runner is lost and another${how}: the question stands, the answer is asked once`, { timeout: 120_000 }, async (t) => {
      const run = await open(t, harness, [first, ...round.slice(1)], { lose: true, hang: true });
      await until(() => run.hung.length > 0, "the first call running");
      await kept(run, "read-1.md");
      await run.loseRunner();
      await answered(run, QUESTION.alone, [ASKED, "read:failed", "write:failed"]);
      assert.equal(run.hung.length, 1, "the call cut with its runner did not run again");
    });
    test("the runner lost with a call running behind the question, and another behind that: each finishes once, then the question stands", { timeout: 120_000 }, async (t) => {
      const run = await open(t, harness, ["ask-1", "write-1", "read-1"], { lose: true, hang: true });
      await until(async () => run.hung.length > 0 && (await run.timeline()).some((one) => one.kind === "tool_result" && one.tool_name === "ask_person"), "the question asked, the other call running");
      await kept(run, "read-1.md");
      await run.loseRunner();
      await answered(run, QUESTION.alone, [ASKED, "read:failed", "write:failed"]);
      assert.equal(run.hung.length, 1, "the call cut with its runner did not run again");
    });
  }

  if (harness !== "pi") test("the runner lost as the question's result is kept, the record of an earlier version: the question stands, nothing is sent until the answer", { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, ["ask-1"], { lose: true, older: true });
    await until(async () => (await run.recordOf()).some((one) => one.kind === "agentrun.call.end"), "the question's result kept");
    const starts = (await run.recordOf()).filter((one) => one.kind === "agentrun.call.start");
    assert.deepEqual([starts.length, starts.filter((one) => "request" in one.data)], [1, []]);
    await run.loseRunner();
    await answered(run, QUESTION.alone, [ASKED]);
  });

  // The person writes once they see the question, while the other call still runs. `lost`: its runner is lost then too.
  for (const lost of [false, true]) test(`answered with the other call still running${lost ? ", its runner lost then" : ""}: it does not wait, the answer is asked once, the call runs once`, { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, ["ask-1", "write-1"], { lose: lost, hang: true });
    await until(async () => run.hung.length > 0 && (await run.timeline()).some((one) => one.kind === "tool_result" && one.tool_name === "ask_person"), "the question asked, the other call running");
    await run.answer();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.equal(run.llm.seen.length, 1, "nothing is asked while the call runs");
    if (lost) await run.loseRunner();
    else for (const letGo of run.hung) letGo();
    await until(() => run.llm.seen.length >= 2, "the answer's request");
    const calls = [ASKED, lost ? "write:failed" : WROTE];
    goesOn(await run.look("answered"), calls);
    assert.equal(run.hung.length, 1, "the call ran once");
    bookedOnce(await run.recordOf());
  });

  // The next runner goes on with the cut-off turn while the person's rows are still on their way to it: they are held for a
  // time that turn needs to come to its next request, or (`ms`) only until its session is open, its CLI yet to say it took one.
  for (const [name, sent, before, ms = 3_000] of [
    ["", ["m-1"], true],
    [" by less than its turn takes to begin", ["m-1"], true, 700],
    [", no turn holding it yet", ["m-1"], false],
    [", the same words sent twice", ["m-1", "m-2"], true],
  ]) test(`answered with the other call still running, its runner lost then, the answer late to the next one${name}: each message is asked once`, { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, ["ask-1", "write-1"], { lose: true, hang: true });
    await until(async () => run.hung.length > 0 && (await run.timeline()).some((one) => one.kind === "tool_result" && one.tool_name === "ask_person"), "the question asked, the other call running");
    const answer = async () => {
      for (const id of sent) await run.answer(id);
    };
    if (before) for (const id of sent) await run.answerWhileRunning(id);
    await run.loseRunner(async () => {
      await until(async () => (await run.recordOf()).some((one) => one.kind === "agentrun.run_resumed"), "the next runner goes on");
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
    if (!before) await answer();
    await until(() => run.llm.seen.length >= 2, "the answer's request");
    const seen = await run.look("answered");
    const record = await run.recordOf();
    const messages = record.filter((one) => one.kind === "agentrun.message" && one.data.text === WORDS).length;
    t.diagnostic(JSON.stringify([record.filter((one) => one.kind === "runner.request").length, messages]));
    assert.deepEqual([seen.state, seen.words[0], seen.words.at(-1), seen.calls], ["ended", 0, sent.length, [ASKED, "write:failed"]], "each message is there once, and no call ran again");
    assert.equal(run.hung.length, 1, "the call ran once");
    if (sent.length === 1) bookedOnce(record);
  });

  for (const lost of [false, true]) test(`answered with a file, the other call still running${lost ? ", its runner lost then" : ""}: the agent reads the words and the file's place once`, { timeout: 120_000 }, async (t) => {
    const copied = [];
    const run = await open(t, harness, ["ask-1", "write-1"], { lose: lost, hang: true, copied });
    await until(async () => run.hung.length > 0 && (await run.timeline()).some((one) => one.kind === "tool_result" && one.tool_name === "ask_person"), "the question asked, the other call running");
    await run.answerWhileRunning("m-1", { file_ids: ["f-1"] });
    if (lost) await run.loseRunner();
    else run.hung[0]();
    await until(() => run.llm.seen.length >= 2, "the answer's request");
    const seen = await run.look("answered with a file");
    const record = await run.recordOf();
    assert.deepEqual([seen.state, seen.words[0], seen.words.at(-1), seen.calls], ["ended", 0, 1, [ASKED, lost ? "write:failed" : WROTE]], "the message is there once, and no call ran again");
    assert.ok(copied.length >= 1 && copied.every((id) => id === "m-1"), `its file copied before it was given: ${copied}`);
    assert.equal(run.llm.seen.at(-1).split(fileOf("m-1")).length - 1, 1, "the file's place is read once");
    assert.equal((await run.timeline()).filter((one) => one.kind === "user_message" && one.text.includes(WORDS)).length, 1, "the person sees it once");
    assert.equal(run.hung.length, 1, "the call ran once");
    bookedOnce(record);
  });

  for (const lost of [false, true]) test(`choices, answered in the person's own words with the other call still running${lost ? ", its runner lost then" : ""}: the message's row says so, and the next one's does not`, { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, ["ask-choice", "write-1"], { lose: lost, hang: true });
    await until(async () => run.hung.length > 0 && (await run.timeline()).some((one) => one.kind === "tool_result" && one.tool_name === "ask_person"), "the question asked, the other call running");
    await run.answerWhileRunning();
    if (lost) await run.loseRunner();
    else run.hung[0]();
    await until(() => run.llm.seen.length >= 2, "the answer's request");
    await run.look("answered");
    const said = async () => (await run.served()).filter((row) => row.kind === "user_message" && row.text?.includes(WORDS));
    const first = await said();
    assert.ok(first.length >= 1 && first.every((row) => row.of === 1 && row.answers === undefined), JSON.stringify(first.map((row) => [row.id, row.of])));
    await run.reopen();
    await until(async () => (await said()).length > first.length, "the next message's row");
    assert.deepEqual((await said()).slice(first.length).map((row) => row.of), [undefined], "nothing was asked then");
  });

  /** A run whose question was answered with its other call still running, its runner lost then: the next one's rows are on
   *  their way until `ms` after it goes on, and `meanwhile` runs once its turn has had time to wait on them. */
  const lateRows = async (t, options, ms, meanwhile = async () => {}) => {
    const run = await open(t, harness, ["ask-1", "write-1"], { lose: true, hang: true, ...options });
    await until(async () => run.hung.length > 0 && (await run.timeline()).some((one) => one.kind === "tool_result" && one.tool_name === "ask_person"), "the question asked, the other call running");
    await run.answerWhileRunning();
    await run.loseRunner(async () => {
      await until(async () => (await run.recordOf()).some((one) => one.kind === "agentrun.run_resumed"), "the next runner goes on");
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      await meanwhile(run);
      await new Promise((resolve) => setTimeout(resolve, ms - 3_000));
    });
    return run;
  };
  const wordsOf = (run, text) => run.llm.seen.map((body) => body.split(text).length - 1);

  if (harness !== "pi") test("the answer later than a turn waits for it: the run goes on with it, and nothing is asked again", { timeout: 120_000 }, async (t) => {
    const run = await lateRows(t, { settleMs: 3_000 }, 14_000);
    await until(() => run.llm.seen.length >= 2, "the answer's request");
    const seen = await run.look("answered");
    assert.deepEqual([seen.state, seen.pending, seen.calls], ["ended", undefined, [ASKED, "write:failed"]]);
    assert.ok(seen.words.at(-1) >= 1, `the model has the answer: ${seen.words}`);
    assert.equal(run.hung.length, 1, "the call ran once");
  });

  test("a second answer while the first is on its way to the next runner: each is there once", { timeout: 120_000 }, async (t) => {
    const run = await lateRows(t, {}, 4_000, (one) => one.answer("m-2", SECOND));
    await until(() => wordsOf(run, SECOND).at(-1) > 0, "the second answer's request");
    const seen = await run.look("answered");
    assert.deepEqual([seen.state, seen.words.at(-1), wordsOf(run, SECOND).at(-1), seen.calls], ["ended", 1, 1, [ASKED, "write:failed"]]);
  });

  test("a stop while the answer is on its way to the next runner: the run stops, and nothing more is sent", { timeout: 120_000 }, async (t) => {
    let stoppedAt;
    const run = await lateRows(t, {}, 4_000, async (one) => ((stoppedAt = Date.now()), one.command("stop", {})));
    await run.untilSeen(async () => (await run.state()) === "stopped", "the run stopped");
    const took = Date.now() - stoppedAt;
    const seen = await run.look("stopped");
    t.diagnostic(`stopped after ${took} ms, requests ${seen.sent}`);
    assert.deepEqual([seen.state, seen.calls], ["stopped", [ASKED, "write:failed"]]);
    assert.ok(took < 6_000, `stopped ${took} ms after it was asked for`);
  });

  // The stop comes before the next runner has read any row, so no turn has the answer.
  describe("stop after an answer", { concurrency: 8 }, () => {
    for (let play = 1; play <= (harness === "codex" ? 50 : 1); play++) for (const first of [undefined, SECOND]) test(`play ${play} answered, then stopped before the answer reached the turn${first ? ", a message sent while the question is held" : ""}: the answer is not used, ${first ? "the message is the next turn" : "the run stays stopped"}`, { timeout: 120_000 }, async (t) => {
      const name = first ? `ask-stop-${harness}-${play}` : "ask-1";
      const ask = first && late(name);
      if (ask) t.after(ask.end);
      const run = await open(t, harness, [name, "write-1"], { lose: true, hang: true });
      if (ask) {
        await until(ask.begun, "the question begun");
        await run.answerWhileRunning("m-0", { text: first });
        ask.end();
      }
      let questionSeen = false;
      await run.untilSeen(async () => {
        questionSeen = (await run.timeline()).some((one) => one.kind === "tool_result" && one.tool_name === "ask_person");
        return questionSeen && run.hung.length > 0;
      }, () => `the question asked, the other call running (question result seen: ${questionSeen}, other call begun: ${run.hung.length > 0}, model requests: ${run.llm.seen.length})`);
      await run.answerWhileRunning();
      await run.loseRunner(() => run.command("stop", {}));
      if (first) await until(() => run.llm.seen.length >= 2, "the message's request");
      const seen = await run.look("stopped");
      assert.deepEqual([seen.state, seen.sent, seen.words.at(-1)], first ? ["ended", 2, 0] : ["stopped", 1, 0], "no request has the answer");
      if (first) assert.equal(wordsOf(run, first).at(-1), 1, "the message is asked once");
      assert.deepEqual((await run.refused()).map((one) => [one.message_id, one.reason, one.content]), [["m-1", WITHDRAWN_BY_STOP, WORDS]], "the answer is named as not used, with its words");
      assert.equal(run.hung.length, 1, "the call ran once");
    });
  });

  if (harness !== "opencode") test("the request with the answer finds the model busy: it is asked again with the answer, once", { timeout: 120_000 }, async (t) => {
    const run = await lateRows(t, { then: "busy" }, 4_000);
    await until(() => run.llm.seen.length >= 3, "asked again");
    const seen = await run.look("answered");
    assert.deepEqual([seen.state, seen.words[0], seen.words.slice(1).every((times) => times === 1), seen.calls], ["ended", 0, true, [ASKED, "write:failed"]], `${seen.words}`);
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
    const seen = await run.look("stopped");
    assert.deepEqual([seen.state, seen.sent, seen.calls], ["stopped", 1, [ASKED, WROTE]]);
  });

  test("its cap spent: it waits for the answer, then for the cap, and asks the answer once after a raise", { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, ["ask-1", "write-1"], { cap: true });
    waits(await run.look("waits"), QUESTION.alone, [ASKED, WROTE]);
    await run.answer();
    const capped = await run.look("answered at the cap");
    assert.deepEqual([capped.state, capped.sent, capped.calls], ["parked", 1, [ASKED, WROTE]]);
    await run.raise();
    goesOn(await run.look("raised"), [ASKED, WROTE]);
  });
});

// A program that calls its tools from a script asks its model again once the script is given back, finished or, after
// `yieldMs`, not: long enough here for the first script of a process to have asked its question by then.
const script = (calls, { yieldMs = 4_000, after = "" } = {}) => ({ script: `// @exec: {"yield_time_ms": ${yieldMs}}\nawait Promise.all([${calls.join(", ")}]);\n${after}text("done");` });
const sleep = (ms) => `await new Promise((resolve) => setTimeout(resolve, ${ms}));\n`;
const toAsk = 'tools.ask_person({ question: "Which ask-1?" })';
const toWrite = 'tools.write({ path: "write-1.md", content: "write-1" })';
const inAMoment = (call, ms = 300) => `new Promise((resolve) => setTimeout(resolve, ${ms})).then(() => ${call})`;
/** The run's calls that are no script's own row: a script given back unfinished has no result. */
const ofTools = (seen) => ({ ...seen, calls: seen.calls.filter((one) => !one.startsWith("exec:")) });
const oneEnd = async (run) => assert.equal((await run.recordOf()).filter((one) => one.kind === "agentrun.end").length, 1, "the run ended once");
const besideRunning = (run) => until(async () => run.hung.length > 0 && (await run.timeline()).some((one) => one.kind === "tool_result" && one.tool_name === "ask_person"), "the question asked, the other call running");
/** Past the yield, the question asked, the other call still running: the request that came is held. */
const heldBeside = async (run) => {
  await besideRunning(run);
  await new Promise((resolve) => setTimeout(resolve, 6_000));
  const { view } = await run.now();
  assert.deepEqual([run.llm.seen.length, view.status], [1, "working"], "nothing is asked of the model, and the run is not over, while the call runs");
};
describe("codex: a question asked from a script", { concurrency: 3 }, () => {
  for (const [name, round, calls] of [
    // Never given back before it has asked, however slow the machine: a second request here is one sent past the question.
    ...[1, 2, 3].map((n) => [`alone, ${n} of 3`, script([toAsk], { yieldMs: 30_000 }), [ASKED]]),
    ["alone, the script ending after it was given back", script([toAsk], { after: sleep(5_000) }), [ASKED]],
    ["alone, the script never ending", script([toAsk], { after: sleep(600_000) }), [ASKED]],
    ["beside a call that ends after it", script([toAsk, inAMoment(toWrite)]), [ASKED, WROTE]],
    ["beside a call begun once the script was given back", script([toAsk, inAMoment(toWrite, 5_000)]), [ASKED, WROTE]],
  ]) test(`${name}: the run waits, the answer is asked once`, { timeout: 120_000 }, async (t) => {
    const run = await open(t, "codex", round);
    waits(ofTools(await run.look("waits")), QUESTION.alone, calls);
    await run.answer();
    goesOn(ofTools(await run.look("answered")), calls);
    bookedOnce(await run.recordOf());
    await oneEnd(run);
  });

  test("beside a call still running: nothing is asked until it ends, then the run waits", { timeout: 120_000 }, async (t) => {
    const run = await open(t, "codex", script([toWrite, toAsk]), { hang: true });
    await heldBeside(run);
    for (const letGo of run.hung) letGo();
    waits(ofTools(await run.look("waits")), QUESTION.alone, [ASKED, WROTE]);
    await run.answer();
    goesOn(ofTools(await run.look("answered")), [ASKED, WROTE]);
    assert.equal(run.hung.length, 1, "the call ran once");
    bookedOnce(await run.recordOf());
    await oneEnd(run);
  });

  test("its call done, the script's next one still to come: both finish, then the run waits", { timeout: 120_000 }, async (t) => {
    const run = await open(t, "codex", script([toAsk, `${toWrite}.then(() => ${inAMoment(toWrite, 1_200)})`]), { hang: true });
    await heldBeside(run);
    run.hung[0]();
    await until(() => run.hung.length > 1, "the script's next call");
    run.hung[1]();
    waits(ofTools(await run.look("waits")), QUESTION.alone, [ASKED, WROTE, WROTE]);
    await run.answer();
    goesOn(ofTools(await run.look("answered")), [ASKED, WROTE, WROTE]);
    bookedOnce(await run.recordOf());
  });

  test("answered while the call beside it runs: the call finishes once, then the next request has the answer", { timeout: 120_000 }, async (t) => {
    const run = await open(t, "codex", script([toWrite, toAsk]), { hang: true });
    await heldBeside(run);
    await run.answer();
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    assert.equal(run.llm.seen.length, 1, "no request without the answer");
    for (const letGo of run.hung) letGo();
    goesOn(ofTools(await run.look("answered")), [ASKED, WROTE]);
    assert.equal(run.hung.length, 1, "the call ran once");
    bookedOnce(await run.recordOf());
    await oneEnd(run);
  });

  test("answered before the script is given back, the call beside it running: the next request has the answer", { timeout: 120_000 }, async (t) => {
    const run = await open(t, "codex", script([toWrite, toAsk], { yieldMs: 9_000 }), { hang: true });
    await besideRunning(run);
    await run.answer();
    await new Promise((resolve) => setTimeout(resolve, 12_000));
    for (const letGo of run.hung) letGo();
    goesOn(ofTools(await run.look("answered")), [ASKED, WROTE]);
    assert.equal(run.hung.length, 1, "the call ran once");
    bookedOnce(await run.recordOf());
    await oneEnd(run);
  });

  test("answered beside a call that does not end: past the bound the next request has the answer", { timeout: 120_000 }, async (t) => {
    const run = await open(t, "codex", script([toWrite, toAsk]), { hang: true, beside: 10_000 });
    await heldBeside(run);
    await run.answer();
    const seen = await run.look("answered");
    assert.deepEqual([seen.state, seen.words, run.hung.length], ["ended", [0, 1], 1]);
    bookedOnce(await run.recordOf());
    await oneEnd(run);
  });

  test("a stop while the call beside it runs: stopped, nothing sent", { timeout: 120_000 }, async (t) => {
    const run = await open(t, "codex", script([toWrite, toAsk]), { hang: true });
    await heldBeside(run);
    await run.command("stop", {});
    for (const letGo of run.hung) letGo();
    const seen = await run.look("stopped");
    assert.deepEqual([seen.state, seen.sent], ["stopped", 1]);
    await oneEnd(run);
  });

  test("beside a call that does not end: past the bound the run waits on its question", { timeout: 120_000 }, async (t) => {
    const run = await open(t, "codex", script([toWrite, toAsk]), { hang: true, beside: 3_000 });
    await besideRunning(run);
    const seen = await run.look("waits");
    assert.deepEqual([seen.state, seen.status, seen.question, seen.sent, seen.said], ["parked", "input_required", QUESTION.alone, 1, 0]);
    await run.answer();
    const end = await run.look("answered");
    assert.deepEqual([end.state, end.words], ["ended", [0, 1]]);
    assert.equal(run.hung.length, 1, "the call did not run again");
    bookedOnce(await run.recordOf());
  });

  test("the runner lost while the call beside it runs: the run waits, the answer is asked once", { timeout: 120_000 }, async (t) => {
    const run = await open(t, "codex", script([toWrite, toAsk]), { hang: true, lose: true });
    await heldBeside(run);
    await run.loseRunner();
    const seen = await run.look("on another runner");
    assert.deepEqual([seen.state, seen.status, seen.question, seen.sent], ["parked", "input_required", QUESTION.alone, 1]);
    await run.answer();
    const end = await run.look("answered");
    assert.deepEqual([end.state, end.words], ["ended", [0, 1]]);
    assert.equal(run.hung.length, 1, "the call cut with its runner did not run again");
    bookedOnce(await run.recordOf());
  });

  for (const [name, round] of [["begun with it", script([toWrite, toAsk])], ["begun after it", script([toAsk, inAMoment(toWrite)])]]) for (const [decide, wrote] of [["approve", WROTE], ["deny", "write:failed"]]) test(`beside a call that needs an approval, ${name} (${decide}): the approval first, then the question`, { timeout: 120_000 }, async (t) => {
    // Its gate asks once the question is in: a park before that leaves a question the run was never asked.
    const questionIn = (server) => until(async () => (await runTimeline(server, RUN, ctx)).some((one) => one.kind === "tool_result" && one.tool_name === "ask_person"), "the question asked");
    const run = await open(t, "codex", round, { approval: true, held: { write: questionIn } });
    const asked = await run.look("at the approval");
    assert.deepEqual([asked.state, asked.pending, asked.sent], ["parked", "approval", 1]);
    await run.decide(decide);
    waits(ofTools(await run.look("decided")), QUESTION.alone, [ASKED, wrote]);
    await run.answer();
    goesOn(ofTools(await run.look("answered")), [ASKED, wrote]);
  });

  test("its cap spent while the call beside it runs: it waits for the answer, then for the cap", { timeout: 120_000 }, async (t) => {
    const run = await open(t, "codex", script([toAsk, inAMoment(toWrite, 5_000)]), { cap: true });
    waits(ofTools(await run.look("waits")), QUESTION.alone, [ASKED, WROTE]);
    await run.answer();
    const capped = await run.look("answered at the cap");
    assert.deepEqual([capped.state, capped.sent], ["parked", 1]);
    await run.raise();
    goesOn(ofTools(await run.look("raised")), [ASKED, WROTE]);
    await oneEnd(run);
  });
});

// A sub-agent is a call like any other: its own request, and the rows that say it started and ended, are its call's.
// `then`: what its request gets.
for (const [name, round, then, status] of [
  ["last, it finishes", ["ask-1", "sub-1"], undefined, "success"],
  ["first, it finishes", ["sub-1", "ask-1"], undefined, "success"],
  ["its request refused", ["ask-1", "sub-1"], "fail", "failed"],
  ["cut off in its answer", ["ask-1", "sub-1"], "break", "failed"],
]) test(`pi: beside a sub-agent, ${name}: the run waits, the answer is asked once, each request is booked once`, { timeout: 120_000 }, async (t) => {
  const run = await open(t, "pi", round, { then });
  const calls = [ASKED, `subagent:${status}`];
  const booked = async () => (await run.recordOf()).filter((one) => one.kind === "runner.turn").map((one) => one.data.usd ?? 0);
  const seen = await run.look("waits");
  assert.deepEqual([seen.state, seen.status, seen.question, seen.sent, seen.calls], ["parked", "input_required", QUESTION.alone, 2, calls], "it waits for the person once the sub-agent has ended");
  const waiting = await booked();
  await run.answer();
  const end = await run.look("answered");
  assert.deepEqual([end.state, end.words, end.calls], ["ended", [0, 0, 1], calls], "the answer is in the next request, once, and the sub-agent ran once");
  const after = await booked();
  assert.deepEqual([waiting.length, after.length, after.slice(0, 2)], [2, 3, waiting], "the sub-agent's request is booked while the run waits, and the answer adds one request");
  assert.ok(after[2] > 0 && Math.abs((await run.usage()).total.usd - after.reduce((sum, usd) => sum + usd, 0)) < 1e-9, "the run's cost is what it was, and the new request");
  t.diagnostic(JSON.stringify([waiting, after]));
});

// The rule over pi's own record, and the waiting row the view adds by it: the two say the same.
const piAnswer = (id, ...calls) => ({ id, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "tool_use", content: calls.map(([callId, name]) => ({ type: "toolCall", id: callId, name, arguments: name === "ask_person" ? { question: "Which one?" } : { prompt: "Look.", reason: "to read the page" } })) }] });
const piResult = (id, callId, toolName, more = {}) => ({ id, conversationId: 1, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: callId, toolName, content: [{ type: "text", text: "ok" }], isError: false, ...more }] });
const piText = (id) => ({ id, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Going on." }] }] });
const shows = (entries, ofChild) => pendingOf(withAsks(timelineOf(entries)), ofChild)?.question;
for (const [other, more] of [["request_sign_in", {}], ["subagent", { details: { conversationId: 7 } }], ["subagent", { details: { conversationId: 7, spawnOnly: true } }]]) test(`pi's record: a question beside ${other}${more.details?.spawnOnly ? " whose work goes on" : ""}: the rows its result adds are the call's, the question stands`, () => {
  const [ask, beside] = [piResult(5, "a", "ask_person"), (id) => piResult(id, "b", other, more)];
  for (const entries of [[piAnswer(4, ["a", "ask_person"], ["b", other]), ask, beside(6)], [piAnswer(4, ["b", other], ["a", "ask_person"]), beside(5), { ...ask, id: 6 }]]) {
    assert.deepEqual([turnEndedOnAsk(entries), shows(entries)], ["a", "Which one?"]);
    assert.deepEqual([turnEndedOnAsk(entries.slice(0, 2)), shows(entries.slice(0, 2)) === "Which one?"], [undefined, false], "a call still runs");
    assert.deepEqual([turnEndedOnAsk([...entries, piText(9)]), shows([...entries, piText(9)]) === "Which one?"], [undefined, false], "the model said something after the round");
  }
});
test("two questions of one round stand in the order asked, whichever result came first", () => {
  const entries = [piAnswer(4, ["a", "ask_person"], ["b", "ask_person"]), piResult(5, "b", "ask_person"), piResult(6, "a", "ask_person")];
  entries[0].model[0].content.forEach((call, at) => (call.arguments = { question: `Which ask-${at + 1}?` }));
  assert.equal(shows(entries), QUESTION.both);
  assert.deepEqual(withAsks(timelineOf(entries)).filter((row) => row.kind === "waiting").map((row) => row.text), ["Which ask-1?", "Which ask-2?"]);
});
test("the record: a sub-agent the program started that ends after the question is no step of the turn", () => {
  const child = (id, state) => ({ id, conversationId: 1, kind: "agentrun.child", data: { id: "sub-1", title: "Look into it", conversation: 7, state } });
  const entries = [child(1, "running"), ...record(["start", "a", "ask_person", 4], ["start", "b", "write", 4], ["end", "a"], ["end", "b"]).map((one) => ({ ...one, id: one.id + 1 })), child(9, "idle")];
  assert.equal(turnEndedOnAsk(entries), "a");
  assert.equal(shows(piShaped(entries), childRow(entries)), "Which one?");
});

test("pi: beside a paid call its provider charged, the runner lost before the call ended: charged once, and not made again after the answer", { timeout: 120_000 }, async (t) => {
  const run = await open(t, "pi", ["ask-1", "write-1"], { lose: true, hang: true, paid: true });
  await until(async () => run.hung.length > 0 && (await run.timeline()).some((one) => one.kind === "tool_result" && one.tool_name === "ask_person"), "the question asked, the paid call running");
  await run.loseRunner();
  waits(await run.look("on another runner"), QUESTION.alone, [ASKED, "write:failed"]);
  await run.answer();
  goesOn(await run.look("answered"), [ASKED, "write:failed"]);
  assert.equal(run.hung.length, 1, "the call ran once");
  const usage = await run.usage();
  t.diagnostic(JSON.stringify(usage));
  const cost = (meter) => usage.lines.filter((line) => line.meter === meter).map((line) => [line.quantity, line.usd, line.billable]);
  const fee = parallelSearchFee(10).usd;
  assert.deepEqual(cost("tools"), [[1, fee, true]], "one paid call, charged once");
  const rest = usage.lines.filter((line) => line.meter !== "tools").reduce((sum, line) => sum + line.usd, 0);
  assert.ok(Math.abs(usage.total.usd - rest - fee) < 1e-9, "the run's cost is its requests and that one call");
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
  const scripted = beside.map((entry) => (entry.kind === "agentrun.call.start" ? { ...entry, data: { ...entry.data, parent: "s" } } : entry));
  assert.equal(turnEndedOnAsk([...record(["start", "s", "exec"]), ...scripted.map((entry) => ({ ...entry, id: entry.id + 1 }))]), undefined, "asked from a script");
});

// Calls a stopped turn had not begun: neither what comes next nor another runner runs one, and the program is told so. A
// call that had begun keeps its own end; the run's stop does not wait for that, and the call reads cut: it may have run. pi begins an answer's calls together, so only its approvals wait.
const NOT_RUN = "not run: the turn was stopped before this call ran";
const told = (run, words) => run.llm.seen.at(-1).split(words).length - 1;
for (const harness of Object.keys(PROGRAMS)) describe(`${harness}: a turn a person stopped`, { concurrency: 4 }, () => {
  const says = harness === "claude-agent" || harness === "codex";
  for (const round of [["write-1"], ["write-1", "write-2"]]) test(`${round.length} waiting for an approval: not run after the next message, nor asked about again`, { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, round, { approval: true, stopped: true });
    assert.equal((await run.look("asked")).pending, "approval");
    await run.stop();
    await run.look("stopped");
    await run.reopen();
    const after = await run.look("after the next message");
    assert.deepEqual([after.state, after.sent, run.ran], ["ended", 2, []]);
    assert.ok(after.calls.length > 0 && after.calls.every((one) => one === "write:failed"), `shown as not done: ${after.calls}`);
    if (says) assert.equal(told(run, NOT_RUN), round.length);
  });
  if (harness === "pi") for (const how of ["", ", the terminal still there", ", the next message on another runner", ", a message waiting", ", a message waiting in Pi's own queue"]) test(`an approval asked for beside a call that runs, its terminal's stop then${how}: the approval goes with the turn, and the next message is answered once`, { timeout: 120_000 }, async (t) => {
    // The approval is asked for once the other call runs: asked first, it parks the run and that call does not begin.
    let run;
    run = await open(t, harness, ["read-1", "write-1"], { approval: true, stopped: true, lose: how.includes("another"), held: { write: () => until(() => run?.ran.length === 1, "the other call running") } });
    await run.untilSeen(async () => run.ran.length === 1 && (await run.recordOf()).some((one) => one.kind === "agentrun.ask"), "asked, the other call running");
    run.here.now = true;
    if (how.includes("waiting")) await run.answer();
    if (how.includes("queue")) await until(async () => (await run.submitted()).length === 2, "the message in Pi's queue");
    await run.here.session.interrupt();
    run.here.now = how.includes("still");
    if (!how.includes("waiting")) {
      const stopped = await run.look("stopped");
      assert.deepEqual([stopped.state, stopped.pending, stopped.sent], ["stopped", "stopped", 1]);
      if (how.includes("another")) await run.loseRunner();
      await run.reopen();
      run.here.now = false;
    }
    const after = await run.look("after the next message");
    assert.deepEqual([after.state, after.words, run.ran, after.calls], ["ended", [0, 1], ["read-1.md"], ["read:failed", "write:failed"]]);
    bookedOnce(await run.recordOf());
  });
  if (harness === "pi") return;
  for (const how of ["the run's stop", "its terminal's", "its terminal's, the runner lost then", "its terminal's, a message waiting"]) for (const round of [["write-1", "write-2"], ["write-1", "write-2", "write-3"]]) {
    test(`${round.length - 1} waiting behind a call that runs (${how}): not run after the next message, and that call keeps its end`, { timeout: 120_000 }, async (t) => {
      const run = await open(t, harness, round, { stopped: true, lose: how.includes("lost") });
      await until(() => run.ran.length === 1, "the first call begun");
      if (harness !== "opencode") await kept(run, `${round.at(-1)}.md`);
      if (how === "the run's stop") {
        await run.stop();
        await run.look("stopped");
        await run.reopen();
      } else {
        run.here.now = true;
        if (how.includes("message waiting")) await run.answerWhileRunning();
        await run.here.session.interrupt();
        if (!how.includes("message waiting")) {
          await until(async () => (await run.now()).view.state === "idle", "the run between turns", 20_000);
          if (how.includes("lost")) await run.loseRunner();
          await run.answer();
        }
        await until(() => run.llm.seen.some((body) => body.includes(WORDS)), "the next message sent", 60_000);
        run.here.now = false;
      }
      const after = await run.look("after the next message");
      assert.deepEqual([after.state, after.words, run.ran, after.calls], ["ended", [0, 1], ["write-1.md"], [how === "the run's stop" ? "write:failed" : WROTE]]);
      if (says) assert.equal(told(run, NOT_RUN), round.length - 1);
    });
  }
  for (const how of ["", ", the runner lost then", ", a message waiting"]) test(`a call that needs approval behind one that runs (its terminal's${how}): not run after the next message, and nobody is asked about it`, { timeout: 120_000 }, async (t) => {
    const run = await open(t, harness, ["read-1", "write-1"], { approval: true, stopped: true, lose: how.includes("lost") });
    await until(() => run.ran.length === 1, "the first call begun");
    if (harness !== "opencode") await kept(run, "write-1.md");
    run.here.now = true;
    if (how.includes("message waiting")) await run.answerWhileRunning();
    await run.here.session.interrupt();
    if (!how.includes("message waiting")) {
      await until(async () => (await run.now()).view.state === "idle", "the run between turns", 20_000);
      if (how.includes("lost")) await run.loseRunner();
      await run.answer();
    }
    await until(() => run.llm.seen.some((body) => body.includes(WORDS)), "the next message sent", 60_000);
    run.here.now = false;
    const after = await run.look("after the next message");
    assert.deepEqual([after.state, after.words.at(-1), run.ran, after.calls], ["ended", 1, ["read-1.md"], ["read:success"]]);
    assert.equal((await run.recordOf()).filter((one) => one.kind === "agentrun.ask").length, 0, "nobody was asked");
    if (says) assert.equal(told(run, NOT_RUN), 1);
  });
});

// The round's second call reaches its gate's answer only once the run has parked on the first: it has not asked, nor begun.
const STOPPED_NOT_RUN = "Not run: the run was stopped while it waited";
const behindThePark = (round) => {
  let come = 0;
  const wait = async (server) => {
    if (++come === 2) await until(async () => (await server.runs.get(RUN)).state === "parked", "the run parked on the first call");
  };
  return { round, held: { write: wait, read: wait }, approval: true, stopped: true, parkSiblingsMs: 1_000 };
};
const resultsIn = (body) => (JSON.parse(body).messages ?? []).flatMap(({ content }) => (Array.isArray(content) ? content : [])).filter(({ type }) => type === "tool_result").map(({ content }) => (typeof content === "string" ? content : content.map(({ text }) => text).join("")));
const asks = async (run) => (await run.recordOf()).filter((one) => one.kind === "agentrun.ask").length;
describe("pi: a call whose turn was stopped before it began", { concurrency: 4 }, () => {
  const open_ = (t, { round, ...given }, more = {}) => open(t, "pi", round, { ...given, ...more });
  for (const [name, round] of [["that needs approval", ["write-1", "write-2"]], ["that needs none", ["write-1", "read-1"]]]) for (const where of ["", ", on another runner"]) test(`one ${name}: answered as not run with the next message${where}`, { timeout: 120_000 }, async (t) => {
    const run = await open_(t, behindThePark(round), { lose: where !== "" });
    assert.equal((await run.look("asked")).pending, "approval");
    assert.equal(await asks(run), 1, "the first call alone has asked");
    await run.stop();
    await run.look("stopped");
    if (where) await run.loseRunner();
    await run.reopen();
    const after = await run.look("after the next message");
    assert.deepEqual([after.state, after.words, run.ran, await asks(run)], ["ended", [0, 1], [], 1]);
    assert.ok(after.calls.length === 2 && after.calls.every((one) => one.endsWith(":failed")), `shown as not done: ${after.calls}`);
    assert.equal(told(run, STOPPED_NOT_RUN), 2, "both calls of the stopped turn");
  });
  for (const waiting of [false, true]) test(`a run claimed twice${waiting ? ", a message waiting" : ""}: both calls are answered as not run with the next message`, { timeout: 120_000 }, async (t) => {
    const run = await open_(t, behindThePark(["write-1", "write-2"]), { lose: true });
    await run.look("asked");
    await run.loseRunner(undefined, async () => {
      if (waiting) await run.answer();
      await run.command("stop", {});
      await run.claimAndLose();
    });
    // A message that waited opens the run again by itself.
    if (!waiting) {
      await run.look("stopped");
      await run.reopen();
    }
    await until(() => run.llm.seen.length === 2, "the model asked with the next message", 30_000);
    const after = await run.look("after the next message");
    assert.deepEqual([after.state, after.words, run.ran, await asks(run)], ["ended", [0, 1], [], 1]);
    assert.equal(told(run, STOPPED_NOT_RUN), 2, "both calls of the stopped turn");
  });
  for (const twice of [false, true]) test(`one that needs approval beside one that runs${twice ? ", the run claimed twice" : ""}: neither runs again, and the next message is asked once`, { timeout: 120_000 }, async (t) => {
    let run;
    run = await open(t, "pi", ["read-1", "write-1"], { approval: true, stopped: true, lose: true, held: { write: () => until(() => run?.ran.length === 1, "the other call running") } });
    await run.untilSeen(async () => run.ran.length === 1 && (await asks(run)) === 1, "asked, the other call running");
    await run.loseRunner(undefined, async () => {
      await run.command("stop", {});
      if (twice) await run.claimAndLose();
    });
    await run.look("stopped");
    await run.reopen();
    await until(() => run.llm.seen.length === 2, "the model asked with the next message", 30_000);
    const after = await run.look("after the next message");
    t.diagnostic(`the results the model was sent: ${JSON.stringify(resultsIn(run.llm.seen.at(-1)))}`);
    assert.deepEqual([after.state, after.words, run.ran, await asks(run)], ["ended", [0, 1], ["read-1.md"], 1]);
    assert.deepEqual(after.calls, ["read:failed", "write:failed"]);
    bookedOnce(await run.recordOf());
  });
  test("stopped by an earlier version, both calls are answered as not run with the next message", { timeout: 120_000 }, async (t) => {
    const run = await open_(t, behindThePark(["write-1", "write-2"]), { lose: true, oldEnd: true });
    await run.look("asked");
    await run.stop();
    await run.look("stopped");
    const { data } = (await run.recordOf()).findLast((one) => one.kind === "agentrun.end");
    assert.deepEqual([data.outcome, data.byPerson, data.atWork], ["stopped", undefined, undefined]);
    await run.loseRunner();
    await run.reopen();
    const after = await run.look("after the next message");
    assert.deepEqual([after.state, after.words, run.ran, await asks(run)], ["ended", [0, 1], [], 1]);
    assert.equal(told(run, STOPPED_NOT_RUN), 2, "both calls of the stopped turn");
  });
  test("a call of the turn after it is asked about, and runs once approved", { timeout: 120_000 }, async (t) => {
    const run = await open_(t, behindThePark(["write-1", "write-2"]), { then: ["write-3"] });
    await run.look("asked");
    await run.stop();
    await run.look("stopped");
    await run.reopen();
    const asked = await run.look("the next turn's call");
    assert.deepEqual([asked.state, asked.pending, run.ran, await asks(run)], ["parked", "approval", [], 2]);
    await run.decide("approve");
    const after = await run.look("approved");
    assert.deepEqual([after.state, run.ran], ["ended", ["write-3.md"]]);
  });
  for (const where of ["", ", on another runner"]) test(`with no stop, a call held while the run parks asks, and runs once approved${where}`, { timeout: 120_000 }, async (t) => {
    const run = await open_(t, behindThePark(["write-1", "write-2"]), { lose: where !== "" });
    await run.look("asked");
    if (where) await run.loseRunner();
    await run.decide("approve");
    assert.equal((await run.look("the second call")).pending, "approval");
    await run.decide("approve");
    const after = await run.look("both approved");
    assert.deepEqual([after.state, [...run.ran].sort(), after.calls], ["ended", ["write-1.md", "write-2.md"], [WROTE, WROTE]]);
  });
  for (const how of ["approve", "deny", "a message", "a message over the API"]) test(`an approval that stands for it, then ${how}: the call is answered as not run`, { timeout: 120_000 }, async (t) => {
    // A runner that does not read the stop asks about the call: what an earlier version's record can hold.
    const run = await open_(t, behindThePark(["write-1", "write-2"]), { unread: "agentrun.end", lose: true });
    await run.look("asked");
    await run.stop();
    await run.look("stopped");
    await run.reopen();
    assert.deepEqual([(await run.look("asked again")).pending, await asks(run)], ["approval", 2]);
    await run.loseRunner();
    if (how === "a message") await run.answer("m-2", "And this.");
    else if (how === "a message over the API") await run.messageAtApproval("And this.");
    else await run.decide(how);
    const after = await run.look(how);
    assert.deepEqual([after.state, run.ran, after.calls], ["ended", [], ["write:failed", "write:failed"]]);
    const answer = (await run.recordOf()).findLast((one) => one.kind === "agentrun.answer").data;
    // A person's own no stands, a message over the API among them (runs-over-store.ts message): its words reach the model.
    const no = how === "deny" || how === "a message over the API";
    assert.deepEqual([answer.approved, answer.decision, answer.superseded?.decision], [false, no ? "deny" : "withdrawn", how === "approve" ? "allow" : undefined]);
    if (how === "a message over the API") assert.deepEqual([answer.by, answer.note], ["message", "And this."]);
    if (how.startsWith("a message")) assert.equal(told(run, "And this."), 1, "the message is said to the model once");
    if (how === "a message over the API") assert.equal(told(run, "It was not run: nothing was sent and nothing was charged. Reason: And this."), 1);
    else assert.ok(told(run, no ? "The user denied this write call. It was not run" : STOPPED_NOT_RUN) >= 1);
  });
});
