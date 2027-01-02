// A run's own process (run-child-host.ts starts it, one per claim): `node --max-semi-space-size=N --import
// dist/runner/run-child-oom.js --import dist/secrets.js dist/runner/run-child.js`, or the runner bundle's three
// (childArgv), as its slot's uid where the image's helper can switch. secrets.js has read the run's own keys from
// descriptor 3 and closed it before this module loads; descriptor 4 is the channel to its runner (run-channel.ts).
//
// It runs the claim's loop as the runner would have in its own process (the dispatch, the run's harness loop), with what
// the runner holds asked over the channel: the run's journal (the runner's, behind its fence), the store's reads of the
// claim (bound to it by the runner), and what the seal key opens for the claim (held.ts). It holds no seal key, no store
// connection and no other run's anything. It ends when its loop ended and the runner closed the channel, or at once when
// the channel closes under it (its runner gone). A stop signal sent to it (SIGTERM, SIGINT, SIGHUP) ends nothing: its
// runner ends it (ignoredStops).
// First: its OOM score raised above its runner's (run-child-oom.ts), before any module that starts a process loads. Its
// start's `--import` (childArgv) runs it sooner, before this module's graph is read, and before a split bundle's chunks.
import "./run-child-oom.js";
// Then this package's undici as the global dispatcher, before anything calls out (run-dispatcher.ts).
import "./run-dispatcher.js";
import { Socket } from "node:net";
import { takeJevPayer } from "../absorbed.js";
import { setHeld, type Held } from "./held.js";
import { createDispatchLoop } from "./dispatch.js";
import { resolveRunnerLoop } from "./harness-loops.js";
import { type Claim, type Command, type HeldState, type Journal, type Loop, type LoopDeps, recoveriesDone, type StopReason } from "./loop-contract.js";
import { monotonicAt } from "./process-close.js";
import { cutCarriedWrites, runProcessRedactor, type Redact } from "./redact.js";
import { commitWithin, journalReaderOf as readerOf, ReadsBusy, startAnswer } from "./big-reads.js";
import { Channel, TurnTooLarge } from "./run-channel.js";
import { childDeps, cutAnswers, type ChildInit } from "./run-child-deps.js";
import { liveTick } from "./run-child-live.js";
import { registerRunErrors } from "./run-errors.js";
import { surviveClosedPipes } from "../closed-pipes.js";
import { carriedLedger } from "../paid-calls.js";
import { reportHoldsTo } from "../web-holds.js";
import { askBudgetsVia } from "../fetch-budget.js";
import { askBrowserSendDayVia } from "../browser-sends.js";
import type { Store } from "../store/store.js";
import { stepLine } from "../step-marks.js";
import { readLaunchBody } from "../run-launch.js";
import { startSecretlint } from "../secret-cut.js";
import { holdOpenRouterData } from "../openrouter-data.js";
import { handedOpenRouterOwn } from "../secrets.js";

/** When this module's body began, after every import (secrets.js's too), on the process's own clock from its start
 *  (performance.timeOrigin): its `child.import` step, said at the claim's start, once the run's id is known. */
const importedMs = performance.now();
// The runner's OpenRouter data rule (its environment) and which keys are its own (its pipe), before anything is sent.
holdOpenRouterData(process.env, undefined, handedOpenRouterOwn());
// Who pays for the run's Jev, as its runner said, taken off this environment before anything of the run's starts.
takeJevPayer();
// The key scan a checkpoint runs (secret-cut.ts secretsIn) loads secretlint apart: started now, once the imports are done,
// and not waited for, so it loads while the claim starts; the first checkpoint waits for it, and refuses if it failed.
startSecretlint();

/** How often the run's process reads its loop's held state (LoopDeps.live) and posts it to its runner when it moved: the
 *  runner's live ticker reads the newest it was posted. */
const LIVE_POLL_MS = 200;

registerRunErrors();
// Its stdout and stderr are its runner's (inherited): a reader of them gone (a machine stopping takes its log reader
// with it) loses the lines written after, never this process and the turn it runs.
surviveClosedPipes();

/** The stop signals this process says it was sent and runs on through. A platform that stops a machine may signal every
 *  process on it, not only the runner. The runner's stop drains: a turn in flight finishes within its drain, and the
 *  runner ends this process itself after (its channel closed, then SIGKILL), or the channel's close ends it if the
 *  runner is gone. Node's default end on these would cut the turn at once, a model request in flight with it, and hand
 *  it back to be paid for again. A script's host holds on as this process does (script-host.ts); a tool it started, or a
 *  harness's CLI, ends as the signal says. Each is said once. */
const ignoredStops = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
const saidStops = new Set<string>();
for (const name of ignoredStops) {
  process.on(name, () => {
    if (saidStops.has(name)) return;
    saidStops.add(name);
    process.stderr.write(`agentrun-serve run: the run's process (pid ${process.pid}) was sent ${name}: it runs on, and its runner ends it\n`);
  });
}

const socket = new Socket({ fd: 4, readable: true, writable: true });
const channel = new Channel(socket, {
  // The runner closed the channel (the loop's end answered) or is gone: nothing of the run's goes on but a lost create's
  // recovery under way here (its browser released, to its own bound and the release's margin: recoveriesDone), then the
  // process exits. Its trace is the runner's to send (postedTracing): nothing here waits on a collector.
  onClose: () => void recoveriesDone(Date.now(), 0, Infinity, releaseMarginMs).finally(() => setImmediate(() => process.exit(0))),
  // Each call carries the ledger of the tool call it is made in: what the runner does for it (an MCP tool's call, a
  // computer's) books on the run's one ledger, as it would in the run's own process.
  context: carriedLedger,
  // A handed object the runner calls back while it serves one of this process's calls (a computer client given to a
  // Workspace) runs in that call's context: its own calls are still the tool call's.
  reenters: true,
});
// A keyless hold the run meets is the server's (web-holds.ts): handed to the runner, whose server keeps it. An end JSON
// cannot carry (none named) goes as null.
reportHoldsTo((hold) => channel.post("runner", "webHold", [{ ...hold, until: Number.isFinite(hold.until) ? hold.until : null }]));
// web_fetch's budget of new pages from one host is the runner's to keep (fetch-budget.ts): it counts this run and its
// workspace, which it reads itself, and answers whether the read may go.
askBudgetsVia((host) => channel.call("runner", "fetchBudget", [host]));
// A browser send's day count is the runner's to keep (browser-sends.ts): it reads the run's account and day limit itself.
askBrowserSendDayVia((at, back) => channel.call("runner", "browserSendDay", [at, back]));

/** The first of the claim's journal calls refused, a commit past the channel's frame (commitWithin) or a read with no
 *  room for its answer (heldReads): the claim's start answers for it (startAnswer). */
let refusal: TurnTooLarge | ReadsBusy | undefined;
const refused = (error: unknown): never => {
  if (error instanceof TurnTooLarge || error instanceof ReadsBusy) refusal ??= error;
  throw error;
};

/** The cut of what the run carries, once the start of a run on a model login its host supplies made it, read at each use:
 *  that login is held in this process alone, so what leaves it is cut here. Any other run's values its runner holds too,
 *  and cuts. */
let carried: () => Redact | undefined = () => undefined;

/** The run's journal, the runner's of the claim: every write and read made there, under its fence. */
function remoteJournal(claim: Claim): Journal {
  // With nothing carried the write goes as it is.
  const cutOf = <T>(given: T): T => {
    const cut = carried();
    return cut ? cutCarriedWrites(given, cut) : given;
  };
  return {
    ...readerOf(claim.runId, (read, args) => channel.call("journal", read, args).catch(refused)),
    async commit(batches, receive) {
      const { result, seqs } = (await commitWithin(() => channel.call("journal", "commit", [cutOf(batches)])).catch(refused)) as { result: Awaited<ReturnType<Journal["commit"]>>; seqs: [number, never][] };
      for (const [index, seq] of seqs) receive(index, seq);
      return result;
    },
    publishing: (publish) => publish(),
    // Posted, in order before the commit it rides with; a refusal of it fails that commit (run-child-host.ts).
    stage: (staged) => channel.post("journal", "stage", [cutOf(staged)]),
    mintId: () => channel.call("journal", "mintId", []) as Promise<never>,
  } as Journal;
}

let loop: Loop | undefined;
/** When the runner's close cuts the claim's tool hosts' release (LoopDeps.releaseBy), as its stop or closing said: kept on
 *  this process's monotonic clock from when it was said, and read back onto the wall clock each time it is asked for
 *  (monotonicAt), so a step of the wall clock after it moves the cut with the clock, as the runner's own reading does
 *  (ProcessClose.releaseByNow), and the runner's wait for its window's end still comes after it. */
let releaseBy: (() => number) | undefined;
/** The runner's margin on the release (LoopDeps.releaseMarginMs), once its start said one: a recovery's at the close too. */
let releaseMarginMs: number | undefined;
let made!: (loop: Loop) => void;
const loopMade = new Promise<Loop>((resolve) => (made = resolve));

/** The loop target the runner calls: the claim's start, then its commands and its stop. */
const loopCall = async (method: string, args: unknown[]): Promise<unknown> => {
  switch (method) {
    case "start": {
      if (loop) throw new Error("the run's process runs one claim");
      const init = args[0] as ChildInit;
      releaseMarginMs = init.releaseMarginMs;
      const held = channel.remote<Held>("held");
      setHeld(held);
      // Store.readJournal answers at once (a reader, its reads asynchronous): the process's own reader, each read one call.
      const readJournal = (runId: string) => readerOf(runId, (read, args) => channel.call("store", "readJournal", [runId, read, args]));
      const store = channel.remote<Store>("store", { where: init.where, readJournal });
      const own = runProcessRedactor(init.claim.runId);
      const launch = init.read && readLaunchBody(init.read.launchBody);
      if (!launch || launch.modelAccess) carried = () => own.redact.carried(init.claim.runId);
      const journal = remoteJournal(init.claim);
      const deps = childDeps(init, store, journal, held, channel, carried, own.redact);
      // The process's start to its first line (step-marks.ts), ended when its imports were: posted to its runner's log.
      const importedAt = Math.round(performance.timeOrigin + importedMs);
      deps.log?.(stepLine(init.claim.runId, "child.import", importedAt - Math.round(performance.timeOrigin), {}, importedAt));
      let read: (() => HeldState | undefined) | undefined;
      // Every secret this process holds, and the run's own tool keys carried as its runner carries them, read from what its
      // pipe handed it: its native journals cut them before they name a record.
      const loopDeps: LoopDeps = {
        journal: () => journal,
        flush: () => channel.call("runner", "flush", []) as Promise<void>,
        signal: init.signal,
        ...(init.pastDeadline ? { pastDeadline: init.pastDeadline } : {}),
        delivered: (channel.call("runner", "delivered", []) as Promise<void>).catch(() => undefined),
        stopFirst: () => channel.call("runner", "stopFirst", []) as Promise<boolean>,
        deliverNow: () => channel.call("runner", "deliverNow", []) as Promise<void>,
        // A channel that no longer answers is no answer: the run ends as it would have.
        closesUnder: async () => (await channel.call("runner", "closesUnder", []).catch(() => false)) === true,
        closing: async () => (await channel.call("runner", "closing", []).catch(() => false)) === true,
        closeToMessages: () => (channel.call("runner", "closeToMessages", []) as Promise<boolean>).catch(() => true),
        // A row this process's dispatch took for now and its loop then refused: written refused by the runner, under its claim.
        refuse: (commandId, reason) => channel.call("runner", "refuse", [commandId, carried()?.(reason) ?? reason]) as Promise<void>,
        take: (commandId) => channel.call("runner", "take", [commandId]) as Promise<void>,
        // The runner's fence on the claim, asked at the run's end: a channel that no longer answers is no answer (SpecHolds
        // sweeps nothing then).
        stillHolds: async () => (await channel.call("runner", "stillHolds", [])) === true,
        // The runner selects and books its own reports. This process supplies no figures.
        drainModelReports: async () => { await channel.call("runner", "drainModelReports", []); },
        // The runner's ledger written before the run's end reads its late stop (its runner's flush, bounded there).
        ledgerSettled: () => channel.call("runner", "ledgerSettled", []),
        heldForClients: (held) => channel.post("runner", "clients", [held]),
        turnEscaped: () => channel.post("runner", "escaped", []),
        live: (reader) => void (read = reader),
        // Its first model request, told to its runner's claim reserve (run-child-host.ts starting).
        modelAsked: () => channel.post("runner", "asked", []),
        redact: own.redact,
        ...(init.releaseBoundMs === undefined ? {} : { releaseBoundMs: init.releaseBoundMs }),
        ...(init.releaseMarginMs === undefined ? {} : { releaseMarginMs: init.releaseMarginMs }),
        releaseBy: () => releaseBy?.(),
        // Its runner's grace for a stop moves by as much (run-child-host.ts).
        releaseHeld: (ms) => channel.post("runner", "releaseHeld", [ms]),
      };
      // A carried name it was not handed fails closed (carriedRecordCut refuses every native journal write of the run);
      // said here, by name only.
      if (own.unhanded.length) deps.log?.(`run ${init.claim.runId}: its process was not handed ${own.unhanded.join(", ")}, which the run carries: no native journal record of it is written`);
      // The claim's launch as its runner read it for this start (ChildInit.read), once; any later read is the store's.
      let handed = init.read;
      const launchOf = async (runId: string) => {
        const read = handed;
        handed = undefined;
        return read && runId === init.claim.runId ? { body: read.launchBody } : await store.runs.launch(runId);
      };
      // Its runner counted the harness's key rows before it made this process (staysInRunner): never again here.
      loop = createDispatchLoop({ launchOf, resolve: resolveRunnerLoop(deps, { keysCounted: true, ...(init.notUser === undefined ? {} : { notUser: init.notUser }) }) })(loopDeps);
      made(loop);
      // The loop's held state and whether a plain stop keeps its computer, posted when either moved.
      const poll = setInterval(
        liveTick(channel, () => read?.(), () => loop?.keepsComputer?.({ kind: "command", commandId: 0 }) === true, carried),
        LIVE_POLL_MS,
      );
      try {
        const end = await startAnswer(loop.start(init.claim), () => refusal);
        // An end's repair crosses the channel as what its end wrote unknown, never its read of the metrics: this process
        // ends with its run, so its runner reads the cost again from the journal and says the metrics stay unknown.
        if ("endRepair" in end && end.endRepair?.metricsRead) return { ...end, endRepair: { cost: end.endRepair.cost, metrics: end.endRepair.metrics } };
        return end;
      } finally {
        clearInterval(poll);
      }
    }
    case "command":
      return (await loopMade).command(args[0] as Command);
    case "stop":
      // A shutdown's stop carries when the runner's close cuts the release (run-child-host.ts): the same clock, one host.
      if (typeof args[1] === "number") releaseBy = monotonicAt(args[1]);
      return (await loopMade).stop(args[0] as StopReason);
    case "closing":
      // The close's cut of the release, for a loop already stopping (run-child-host.ts closing).
      if (typeof args[0] === "number") releaseBy = monotonicAt(args[0]);
      return (await loopMade).closing?.();
    case "ping":
      // The runner's ask that this process answer (run-child-host.ts watch): answered at once, from its event loop, so a
      // process stopped, stuck in the kernel or spinning answers nothing, and its runner kills it and hands its run back.
      return true;
    default:
      throw new Error(`a run's loop has no ${method}`);
  }
};
channel.expose("loop", cutAnswers(loopCall, () => carried()));
