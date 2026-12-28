// A reference loop for the harness conformance suite: the smallest kernel that follows the rule every edge follows
// (intent before anything runs, a flush before a side effect, route, result) on the run's real journal, with a model that
// plays the suite's script. The suite is proven on it first; each case's mutant (CONFORMANCE_MUTANT) breaks the one
// property its case checks.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";

const { callsOf, journalEntries, messagesOf } = await import("../dist/runner/journal-reader.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");
const { cutAtLimit, deniedText, noteOf, OUTPUT_LIMIT, stopEnd } = await import("../dist/runner/loop-contract.js");
const { MAX_RESTARTS } = await import("../dist/runner/conformance/harness.js");
const { RUN_RESUMED } = await import("../dist/timeline/index.js");

/** A task that kept faulting: the run fails, saying so. */
class RestartsRanOut extends Error {}
/** The reference's own bookkeeping entry: a commit that carries a run patch and no call or message. */
const TURN_END = "reference.turn.end";

const context = BACKGROUND_CONTEXT;
const ROOT = 1;
const MUTANT = process.env.CONFORMANCE_MUTANT ?? "";

/** What the reference's model was told by its newest answer: a denied call's refusal, in the kernel's words. */
function lastResult(entries) {
  const answer = [...entries].reverse().find((entry) => entry.kind === KINDS.answer);
  if (!answer || answer.data.approved) return "";
  const ask = entries.find((entry) => entry.kind === KINDS.ask && entry.data.callId === answer.data.callId);
  return deniedText(ask?.data.tool ?? "the call", answer.data.note);
}

/** A steer row as the message the reference records: its text, and who wrote it when the person did not. */
const steerData = (steer) => ({ role: "steer", text: steer.body.text, ...(steer.body.origin ? { origin: steer.body.origin } : {}) });

/** The subject the suite runs: reference loops for `setup`. */
export const referenceSubject = {
  name: "reference",
  process: { module: import.meta.url, export: "referenceSubject" },
  createLoop: (setup) => (deps) => referenceLoop(setup, deps),
  metaTools: false,
  unsupported: {
    "end-of-run-answer": "the reference loop has no end-of-run step (ConformanceSetup.endOfRun): it writes its end after the job's turn",
  },
};

function referenceLoop({ script, tools, hooks }, deps) {
  const inbox = [];
  let wake = () => {};
  let stopReason = null;
  /** Approve or deny rows refused because they named no call waiting for its answer. */
  let refusals = 0;
  const turn = new AbortController();
  deps.signal.addEventListener("abort", () => turn.abort(), { once: true });
  const waitForCommand = () => new Promise((resolve) => (wake = resolve));

  let journal;
  let rooted = false;
  const append = async (kind, data, staged) => {
    const writes = [];
    if (!rooted && !(await journal.conversation(ROOT, context))) writes.push({ type: "conversation", value: { id: ROOT } });
    const id = await journal.mintId();
    writes.push({ type: "entry", value: { id, conversationId: ROOT, kind, data } });
    // A run patch and a take are keyed to their effect: this commit's entry.
    if (staged) journal.stage({ ...staged, ...(staged.run || staged.also ? { effect: id } : {}), ...(staged.take ? { take: staged.take.map((command) => ({ command, effect: id })) } : {}) });
    await commitWrites(journal, writes, context);
    rooted = true;
  };
  /** The steers handed over so far, out of the inbox (an approve or deny stays for its ask). */
  const takeSteers = () => {
    const steers = inbox.filter((command) => command.kind === "steer");
    for (const steer of steers) inbox.splice(inbox.indexOf(steer), 1);
    return steers;
  };
  /** Steers handed over since the last step: into the journal, their rows taken in that commit. */
  const writeSteers = async () => {
    // any-row-answers leaves steers in the inbox too, for the ask to take as an answer.
    const steers = MUTANT === "steer-at-end" || MUTANT === "any-row-answers" ? [] : takeSteers();
    for (const steer of steers) await append(KINDS.message, steerData(steer), { take: [steer.id] });
  };
  /** The run ends stopped, why on its row (the end commit's summary), the stop or cancel row taken in the same commit. */
  const writeStop = async () => {
    const run = MUTANT === "stop-unwritten" ? { state: "stopped" } : stopEnd(stopReason.cancel);
    // The loop's end commit, as every loop writes it (KINDS.end): the live view reads the stop from it.
    await append(KINDS.end, run, { run, take: [stopReason.commandId] });
    return { state: "stopped" };
  };

  /** The rule: intent, a flush before a side effect, route, result. */
  const invoke = async (call) => {
    const tool = tools[call.tool];
    const start = { callId: call.callId, tool: call.tool, input: call.args, replaySafe: tool.replaySafe };
    if (MUTANT === "intent-unawaited") {
      // Its start sent and not waited for: a loop frozen in-process still lands it; a process killed at once does not.
      await hooks.beforeIntent(call);
      void append(KINDS.callStart, start).catch(() => {});
    } else if (MUTANT !== "intent-after-route") {
      await hooks.beforeIntent(call);
      await append(KINDS.callStart, start);
      if (!tool.replaySafe) await deps.flush();
    }
    // The restart rule: a fault in the task (the process alive) restarts it. A replay-safe call runs again, at most
    // MAX_RESTARTS times, then the run fails; any other call is not run again: it ends interrupted and the turn goes on.
    for (let restarts = 0; ; restarts++) {
      let output;
      try {
        output = await tool.run(call.args, turn.signal);
        if (MUTANT === "intent-after-route" && restarts === 0) {
          await hooks.beforeIntent(call);
          await append(KINDS.callStart, start);
        }
        await hooks.beforeResult(call, output);
      } catch (fault) {
        if (turn.signal.aborted) throw fault;
        const again = tool.replaySafe || MUTANT === "restart-reruns-effect";
        if (again && (restarts < MAX_RESTARTS || MUTANT === "restart-forever")) {
          // A restart waits a moment, as a kernel's does: never a busy loop that starves every other loop.
          await new Promise((resolve) => setTimeout(resolve, 10));
          continue;
        }
        if (again) {
          await append(KINDS.callEnd, { callId: call.callId, status: "failed" });
          throw new RestartsRanOut(`the ${call.tool} call faulted and was restarted ${restarts} times: ${fault.message}`);
        }
        await append(KINDS.callEnd, { callId: call.callId, status: "interrupted" });
        return;
      }
      const status = turn.signal.aborted ? "interrupted" : "done";
      await append(KINDS.callEnd, { callId: call.callId, status, output });
      return;
    }
  };

  return {
    async start(claim) {
      journal = deps.journal(claim);
      // Taken over from a runner whose lease ran out mid-run: said on the run's timeline (a mutant leaves it unsaid).
      if (claim.lost && MUTANT !== "takeover-unsaid") await append(RUN_RESUMED, { after: "runner_lost", runner: claim.lost.runner, at: Date.now() });
      let entries = await journalEntries(journal, context);
      // Recovery: an intent with no result. A replay-safe call runs again; any other is interrupted, never run twice.
      for (const call of callsOf(entries).filter((c) => c.status === "pending")) {
        const tool = tools[call.tool];
        const rerun = MUTANT === "rerun-any" || (tool.replaySafe && MUTANT !== "replay-safe-interrupted");
        if (rerun) {
          const output = await tool.run({}, turn.signal);
          await append(KINDS.callEnd, { callId: call.callId, status: "done", output });
        } else {
          await append(KINDS.callEnd, { callId: call.callId, status: "interrupted" });
        }
      }
      entries = await journalEntries(journal, context);
      const done = callsOf(entries).length + messagesOf(entries).filter((m) => m.role === "model").length;
      // A resume skips the step it crashed before (case 1's mutant: the call never runs).
      let step = MUTANT === "skip-replayed" && claim.from === "running" && done === 0 ? 1 : done;
      // The rows that waited for this claim are in the inbox before its first step.
      await deps.delivered;
      for (; step < script.length; step++) {
        if (stopReason?.kind === "command") return writeStop();
        if (stopReason) return { state: "interrupted" };
        await writeSteers();
        const next = script[step];
        if ("call" in next) {
          const callId = `call-${step}`;
          const tool = tools[next.call];
          if (tool.ask && MUTANT !== "ask-runs") {
            const answered = entries.some((entry) => entry.kind === KINDS.answer && entry.data.callId === callId);
            if (!answered) {
              const asked = entries.some((entry) => entry.kind === KINDS.ask && entry.data.callId === callId);
              if (!asked) {
                await append(KINDS.ask, { callId, tool: next.call }, { run: { state: "parked" } });
                return { state: "parked" };
              }
              // Resumed on the command row: wait for the answer the runner hands over, naming this call.
              let answer;
              // The mutant any-row-answers lets any row (a message's too) answer the call.
              while (!(answer = inbox.find((command) => (MUTANT === "any-row-answers" || command.kind === "approve" || command.kind === "deny") && (MUTANT === "approval-by-kind" || MUTANT === "any-row-answers" || command.body?.approval === callId)))) {
                if (stopReason) return stopReason.kind === "command" ? writeStop() : { state: "interrupted" };
                // The row that woke the run named no waiting call and was refused: ask again and park on it.
                if (refusals > 0 && MUTANT !== "approval-by-kind") {
                  await append(KINDS.ask, { callId, tool: next.call }, { run: { state: "parked" } });
                  return { state: "parked" };
                }
                await waitForCommand();
              }
              inbox.splice(inbox.indexOf(answer), 1);
              await append(KINDS.answer, { callId, approved: answer.kind === "approve", decision: answer.kind === "approve" ? "allow" : "deny", answeredAt: new Date().toISOString(), ...noteOf(answer) }, { take: [answer.id] });
              if (answer.kind === "deny") continue;
            }
          }
          try {
            await invoke({ callId, tool: next.call, args: next.args ?? {} });
          } catch (error) {
            if (!(error instanceof RestartsRanOut)) throw error;
            await append(TURN_END, {}, { run: { state: "failed", summary: error.message } });
            return { state: "failed", error: { code: "restarts", message: error.message } };
          }
          if (stopReason?.kind === "command") return writeStop();
          if (stopReason) return { state: "interrupted" };
        } else {
          const text = "say" in next ? next.say : "sayLastResult" in next ? lastResult(await journalEntries(journal, context)) : [...messagesOf(await journalEntries(journal, context))].reverse().find((m) => m.role === "steer")?.text ?? "";
          if (MUTANT === "steer-at-end") await writeSteersNow();
          const last = step === script.length - 1;
          // The run's last answer cut at the model's output limit is the run's answer, unfinished: the run ends on it (a
          // mutant, length-failed, fails it as before). One the run goes on from is a message like any other.
          // The answer keeps its stop, and the loop's end commit (KINDS.end) keeps why, typed, read from that stop and never
          // the words: the run's read names it (a mutant, length-no-stop, keeps none).
          if (last && next.cut) {
            await append(KINDS.message, { role: "model", text, stopReason: "length" });
            if (MUTANT === "length-failed") {
              const run = { state: "failed", summary: cutAtLimit() };
              await append(KINDS.end, { ...run, stop: OUTPUT_LIMIT }, { run });
              return { state: "failed", error: { code: "length", message: run.summary } };
            }
            const run = { state: "ended" };
            await append(KINDS.end, { ...run, ...(MUTANT === "length-no-stop" ? {} : { stop: OUTPUT_LIMIT }) }, { run });
            return { state: "ended" };
          }
          await append(KINDS.message, { role: "model", text }, last ? { run: { state: "ended" } } : undefined);
          if (last) return { state: "ended" };
        }
      }
      // Opened again past the script's end by a message: its row is taken before the run ends again.
      if (stopReason?.kind === "command") return writeStop();
      if (stopReason) return { state: "interrupted" };
      await writeSteers();
      await append(KINDS.message, { role: "model", text: "" }, { run: { state: "ended" } });
      return { state: "ended" };

      async function writeSteersNow() {
        for (const steer of takeSteers()) await append(KINDS.message, steerData(steer), { take: [steer.id] });
      }
    },
    async command(command) {
      // An answer names its approval, the asked call's id: one naming no call that waits is refused (the case's mutant
      // takes any approve or deny for the waiting call, by kind).
      if ((command.kind === "approve" || command.kind === "deny") && MUTANT !== "approval-by-kind") {
        const entries = journal ? await journalEntries(journal, context) : [];
        const approval = command.body?.approval;
        const waits = entries.some((entry) => entry.kind === KINDS.ask && entry.data.callId === approval) && !entries.some((entry) => entry.kind === KINDS.answer && entry.data.callId === approval);
        if (!waits) {
          refusals += 1;
          wake();
          return { refused: `no call of this run waits for approval ${JSON.stringify(approval ?? "")}` };
        }
      }
      inbox.push(command);
      wake();
      return { taken: true };
    },
    async stop(reason) {
      stopReason = reason;
      turn.abort();
      wake();
    },
  };
}
