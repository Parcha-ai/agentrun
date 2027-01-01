// The deps a run's own process (run-child.ts) runs its loop with: the runner's, each thing it holds asked over the
// channel, and the options the runner handed in its start (ChildInit), the plane it capped among them. Apart from
// run-child.ts, whose module opens the process's pipes, so a test reads what a start's init becomes.
import { readBackOf } from "@parcha/agentrun-computer";
import { recordedClient } from "../computer-calls.js";
import { heldInstall, type HeldComputerAsk, type Held } from "./held.js";
import type { ComputeLedger } from "../compute-cost.js";
import { cutError } from "./plane-browser.js";
import { cutDeep, type Redact } from "./redact.js";
import type { Claim, Journal } from "./loop-contract.js";
import { routeOf } from "./model-route.js";
import type { Channel, Dispatch } from "./run-channel.js";
import { remoteSaveSlots } from "./save-slots.js";
import { GUARD_CHARS } from "@parcha/agentrun-web/server";
import type { PageAnswers } from "@parcha/agentrun-web";
import { childJev, type HostedJev } from "../jev-operator.js";
import { runEnv } from "./run-env.js";
import { harnessLogTo } from "../harness-log-sink.js";
import { heldHands, type ComputerHold, type HoldAsk, type HoldEvent, type HoldState } from "../workspace/computer-hold.js";
import type { ClaimComputer } from "../workspace/computer-for-claim.js";
import type { AdapterSpecDeps, ClaimRead } from "./adapter-run-spec.js";
import type { Store } from "../store/store.js";
import { postedTracing } from "../otel/tracer.js";
import { logLine } from "../print.js";
import type { Recording, RecordWatch } from "../computer-record.js";
import { KNOWS_NOTHING } from "../claude-skill-args.js";
import type { ConnectorResultAnswer } from "../result-guard.js";
import type { HostVerdict } from "../learning-judge.js";

/** What the runner hands the run's process at the start (run-child-host.ts): the claim, the data directory, the claim's
 *  abort and the options of the runner's own deps. */
export interface ChildInit {
  readonly childIsolation?: "uid" | "process";
  /** The user this process must not be: its runner's, for a harness that needs a user of its own (harness-own-user.ts). */
  readonly notUser?: number;
  readonly testModelLoginBaseUrl?: string;
  readonly claim: Claim;
  readonly data: string;
  readonly signal: AbortSignal;
  /** A learning child's deadline (LoopDeps.pastDeadline), aborted by its runner. */
  readonly pastDeadline?: AbortSignal;
  readonly where?: unknown;
  readonly mcpLoopback?: true;
  readonly resultCheck?: true;
  /** The runner decides whether commands may receive service tokens before starting the child. */
  readonly commandGrants: boolean;
  readonly jev?: Omit<HostedJev, "guard">;
  readonly mcpOwn?: readonly string[];
  readonly githubApi?: string;
  readonly githubWeb?: string;
  readonly githubMcpOrigin?: string;
  readonly composioMcpOrigin?: string;
  /** The runner traces its runs: this run's trace is posted to it (tracer.ts postedTracing). */
  readonly traced?: true;
  /** The runner keeps its runs' content on their traces (otel/content.ts): this run's loop gives it, and its posts carry
   *  it. Only the runner reads the variable that opts in; no run is handed it. */
  readonly content?: true;
  /** The runner's bound on the claim's tool hosts' release (LoopDeps.releaseBoundMs), when it sets one. */
  readonly releaseBoundMs?: number;
  /** The runner's margin on that release and its cut's booking (LoopDeps.releaseMarginMs), when it sets one. */
  readonly releaseMarginMs?: number;
  /** The plane the runner capped and chose this process's keys by (run-child-host.ts): the claim's, as it is. */
  readonly plane?: AdapterSpecDeps["claimedPlane"];
  /** The runner found that its server serves its owner alone (serves-others.ts, from its AdapterSpecDeps.serverFacts).
   *  Absent, this process counts it as serving others (claude-skill-args.ts KNOWS_NOTHING). */
  readonly servesOwner?: true;
  /** The runner is told that its server lets a person share where they are while the agent works
   *  (AdapterSpecDeps.serverFacts). Absent, no question asks for that and nothing reads one. */
  readonly livePlaces?: true;
  /** The folder the runner laid for this claim's harness (cli-run-spec.ts sweepAtStart), as it decided it. */
  readonly harnessFolder?: string;
  /** What its runner read of the claim's run at the claim, after its seed was read again (learning-reseed.ts): its launch's
   *  body (not its sealed bytes), its row and its revision, each as the process's own read of it would answer. The
   *  dispatch's launch read, its loop's choice and its spec take them from here (AdapterSpecDeps.claimRead). */
  readonly read?: ClaimRead & { readonly launchBody: unknown };
}

/** The person's hold on the claim's computer (computer-hold.ts), as the run's loop reads it here: the runner's hold, where
 *  the live viewer takes and gives it, mirrored. What the loop reads at once (who drives, the take, the epoch, the open
 *  ask, whether the run is ending) is the runner's as its last change left it; each change the runner's hold makes comes
 *  here as its event, the mirror read again before this process's listeners hear it. A take, a hand-back or an answer
 *  the loop makes is the runner's to apply, answered here as the runner's hold answers it from the same state. */
export async function mirroredHold(remote: ComputerHold): Promise<ComputerHold> {
  type Seen = { state: HoldState; current: string | undefined; epoch: number; asked: HoldAsk | undefined; finishing: boolean };
  const read = async (): Promise<Seen> => {
    const [state, current, epoch, asked, finishing] = await Promise.all([remote.state(), remote.current(), remote.epoch(), remote.asked(), remote.finishing()]);
    return { state, current, epoch, asked, finishing };
  };
  let seen = await read();
  const listeners = new Set<(event: HoldEvent) => void>();
  let heard: Promise<void> = Promise.resolve();
  await remote.on((event) => {
    heard = heard.then(async () => {
      seen = await read().catch(() => seen);
      for (const listener of [...listeners]) {
        try {
          listener(event);
        } catch {
          // A listener's error is not the hold's.
        }
      }
    });
  });
  const forward = (made: unknown): void => void Promise.resolve(made).catch(() => undefined);
  return {
    state: () => seen.state,
    current: () => seen.current,
    epoch: () => seen.epoch,
    asked: () => seen.asked,
    finishing: () => seen.finishing,
    take(options) {
      if (seen.finishing || seen.state !== "agent") return false;
      seen = { ...seen, state: "pending", current: options?.by !== undefined ? `c${options.by}` : seen.current, epoch: seen.epoch + 1 };
      forward(remote.take(options));
      return true;
    },
    finish() {
      seen = { ...seen, finishing: true };
      forward(remote.finish());
    },
    give(why, options) {
      if (seen.state === "agent") return false;
      seen = { ...seen, state: "agent", current: undefined, epoch: seen.epoch + 1 };
      forward(remote.give(why, options));
      return true;
    },
    away: () => forward(remote.away()),
    touched: () => forward(remote.touched()),
    ask: (request, signal) => remote.ask(request, signal),
    answer(id, outcome, options) {
      if (seen.asked?.id !== id) return false;
      seen = { ...seen, asked: undefined, ...(seen.state !== "agent" ? { state: "agent" as const, current: undefined, epoch: seen.epoch + 1 } : {}) };
      forward(remote.answer(id, outcome, options));
      return true;
    },
    enter: (signal) => remote.enter(signal),
    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: () => forward(remote.close()),
  };
}

/** What `error` says, for a log line: its message, or itself as a string; never a throw. */
function reasonOf(error: unknown): string {
  try {
    return error instanceof Error ? String(error.message) : String(error);
  } catch {
    return "it cannot be read";
  }
}

/** A browser's record (ClaimBrowser.record) as the run's process has it: across the channel a call, whose answer is a
 *  promise of the runner's recording, never the recording. What this answers is one the caller can stop at once, as in
 *  one process: its stop waits for the runner's recording and stops it. Neither throws, as a Recording's stop never does:
 *  a record that failed (the recording never started) or a stop that failed is said once on `log`, at warn, with the
 *  session and why, and the stop resolves. */
export function recordHere(record: (id: string, watch: RecordWatch) => unknown, log: (line: string) => void): (id: string, watch: RecordWatch) => Pick<Recording, "stop"> {
  const warn = (session: string, step: "record" | "stop", error: unknown): void => log(logLine("browser_recording_failed", { session, step, reason: reasonOf(error), level: "warn" }));
  return (id, watch) => {
    const made = new Promise<unknown>((resolve) => resolve(record(id, watch))).then(
      (recording) => recording as Pick<Recording, "stop">,
      (error: unknown) => void warn(id, "record", error),
    );
    return {
      stop: async (why) => {
        const recording = await made;
        if (!recording) return;
        await new Promise<void>((resolve) => resolve(recording.stop(why))).catch((error: unknown) => warn(id, "stop", error));
      },
    };
  };
}

/** The claim's computer as the runner made it (Held.computer), with what must run here put back: the record of each
 *  computer call a tool call makes (computer-calls.ts recordedClient: the tool call's recordingCalls scope is this
 *  process's, and the runner's client sees each call arrive across the channel outside any), the mount check attach
 *  runs at once (the computer package's read-back, by its epoch, of a synced folder where it is one) and the person's hold over the computer's port (the
 *  runner's hold, mirrored: mirroredHold), and a browser's record made one its caller can stop (recordHere: each failure
 *  said on `log`). */
export async function computerHere(got: ClaimComputer, log: (line: string) => void = () => {}): Promise<ClaimComputer> {
  const made = got as ClaimComputer & { computer?: { check?: { epoch?: number; sync?: true; packed?: true } } };
  const given = made.computer;
  const recorded =
    given && "computer" in given
      ? { ...given, computer: { ...given.computer, client: recordedClient(given.computer.client) } }
      : given?.kind === "browser" && typeof given.browser.record === "function"
        ? { ...given, browser: { ...given.browser, record: recordHere(given.browser.record, log) } }
        : given;
  const check = made.computer?.check;
  const computer = recorded && check ? { ...recorded, check: { readBackOf, ...(check.epoch !== undefined ? { epoch: check.epoch } : {}), ...(check.packed ? { packed: true as const } : {}), ...(check.sync ? { sync: true as const } : {}) } } : recorded;
  const hold = got.held ? await mirroredHold(got.held.hold) : undefined;
  return {
    ...got,
    ...(computer ? { computer: computer as ClaimComputer["computer"] } : {}),
    ...(got.held && hold ? { held: { kind: got.held.kind, hold }, hold: (ports: Parameters<NonNullable<ClaimComputer["hold"]>>[0]) => heldHands(ports as never, hold) } : {}),
  } as ClaimComputer;
}

/** `call` with its answer, or the error it threw, cut of what the run carries: an end's words, and an error's, are the
 *  runner's to write (runner.ts), and it never holds a login this process alone does. */
export const cutAnswers = (call: Dispatch, carried: () => Redact | undefined): Dispatch => async (method, args) => {
  try {
    const answer = await call(method, args);
    const cut = carried();
    return cut ? cutDeep(answer, cut) : answer;
  } catch (error) {
    const cut = carried();
    throw cut ? cutError(error, cut) : error;
  }
};

/** The deps the run's loop runs with in this process: the runner's, with each thing it holds asked over the channel. */
export function childDeps(init: ChildInit, store: Store, journal: Journal, held: Held, channel: Pick<Channel, "post" | "tryPost" | "call">, carried: () => Redact | undefined = () => undefined, own?: Redact): AdapterSpecDeps {
  // The initial values came down the runner's pipe. Track later values it
  // supplies here too. No value or digest is sent back across that boundary.
  const known = new Set(own?.heldValues?.());
  // What this process hands its runner of the run's own words (a log line, a span, a check's question) is cut of what the
  // run carries (a model login is held here alone), read at each use.
  const said = (line: string): string => carried()?.(line) ?? line;
  const cutOf = <T>(data: T): T => {
    const cut = carried();
    return cut ? cutDeep(data, cut, true) : data;
  };
  const computerForClaim = (async (_launch: unknown, _store: unknown, given: Record<string, unknown>) => {
    const recordings = given.recordings as { say?: (words: string) => void } | undefined;
    // The run's ledger is this process's: handed to the runner, whose meter books the claim's computers' time on it. Its
    // admit and settle alone, never its sums.
    const ledger = (given.compute as { ledger?: ComputeLedger } | undefined)?.ledger;
    const paid = ledger?.paid;
    const ask: HeldComputerAsk = {
      hadComputer: given.hadComputer as () => Promise<boolean>,
      ...(paid ? { compute: { paid: { admit: (request) => paid.admit(request), settle: (id, usd, options) => paid.settle(id, usd, options) }, ...(ledger.pause ? { pause: ledger.pause } : {}), judged: () => ledger.judged?.() ?? Promise.resolve() } } : {}),
      ...(typeof given.stopRun === "function" ? { stopRun: given.stopRun as HeldComputerAsk["stopRun"] } : {}),
      ...(typeof given.turnedOff === "string" ? { turnedOff: given.turnedOff } : {}),
      ...(given.signal instanceof AbortSignal ? { signal: given.signal } : {}),
      ...(recordings?.say ? { say: recordings.say } : {}),
      ...(typeof given.onImageWait === "function" ? { onImageWait: given.onImageWait as HeldComputerAsk["onImageWait"] } : {}),
      ...(typeof given.onStarting === "function" ? { onStarting: given.onStarting as HeldComputerAsk["onStarting"] } : {}),
      ...(typeof given.onConnected === "function" ? { onConnected: given.onConnected as HeldComputerAsk["onConnected"] } : {}),
      ...(typeof given.onSandbox === "function" ? { onSandbox: given.onSandbox as HeldComputerAsk["onSandbox"] } : {}),
      ...(typeof given.onComputerNote === "function" ? { onComputerNote: given.onComputerNote as HeldComputerAsk["onComputerNote"] } : {}),
      ...(typeof given.onMade === "function" ? { onMade: given.onMade as HeldComputerAsk["onMade"] } : {}),
      ...(typeof given.refusedLast === "function" ? { refusedLast: given.refusedLast as HeldComputerAsk["refusedLast"] } : {}),
      ...(typeof given.onRefused === "function" ? { onRefused: given.onRefused as HeldComputerAsk["onRefused"] } : {}),
      ...(typeof given.onSandboxLost === "function" ? { onSandboxLost: given.onSandboxLost as HeldComputerAsk["onSandboxLost"] } : {}),
      ...(given.startNow === true ? { startNow: true as const } : {}),
    };
    const got = await computerHere((await held.computer(ask)) as ClaimComputer, (line) => void channel.tryPost("runner", "log", [said(line)]));
    if (!got.keepCommands) return got;
    const keep = got.keepCommands;
    return { ...got, keepCommands: async (keys: readonly string[]) =>
      !!own?.heldValues?.().every(value => known.has(value)) && keep(keys) };
  }) as unknown as AdapterSpecDeps["computerForClaim"];
  // A harness's lines (its model proxy's) to the runner's log, as this process's own lines go: its stderr is collected
  // by no log. tryPost: a line past the channel's frame is not logged, never a throw into the writer.
  harnessLogTo((line) => void channel.tryPost("runner", "log", [said(line)]));
  return {
    ...(init.childIsolation ? { childIsolation: init.childIsolation } : {}),
    ...(init.harnessFolder ? { harnessFolder: init.harnessFolder } : {}),
    env: childJev(runEnv(process.env), init.jev && { ...init.jev, relayed: true,
      async guard(_url, _status, text, { signal }) {
        const verdict = await channel.call("runner", "jevPage", [text.slice(0, GUARD_CHARS), signal]) as Pick<PageAnswers, "wall" | "injection" | "disclosure">;
        return { ...verdict, model: null, tokens: null, cost: { usd: 0, basis: "none" }, questions_sha256: [], temperature_sent: null, temperature_applied: "unknown" };
      },
    }),
    data: init.data,
    commandGrants: init.commandGrants === true,
    journal: () => journal,
    store: store as AdapterSpecDeps["store"],
    sealKey: undefined,
    routeOf,
    log: (line) => void channel.tryPost("runner", "log", [said(line)]),
    // What its provider said of the server's own model key: told to its runner, which keeps it (run-child-host.ts keyHeard).
    keyHeardFor: () => (key, heard) => channel.post("runner", "keyHeard", [key, heard]),
    computerForClaim,
    knownToRunner: values => values.forEach(value => known.add(value)),
    computerDeps: {} as AdapterSpecDeps["computerDeps"],
    installForClaim: heldInstall as AdapterSpecDeps["installForClaim"],
    // web_save's download slots are the runner's, shared by all its runs (save-slots.ts).
    saveSlots: remoteSaveSlots(channel),
    // A checked tool call is put to the host by the runner (run-child-host.ts checkedCallOf): the rows its ask reads and
    // writes are the server's, which this process may not read. A channel that fails leaves the call unchecked, unrun.
    toolCheck: (question) =>
      (channel.call("runner", "toolCheck", [cutOf({ tool: question.tool, arguments: question.arguments })]) as Promise<HostVerdict>).catch(() => ({ unjudged: "the run's runner did not answer its check" })),
    // An absent hook leaves the check disabled. Never consult the runner's relay rows through the child store.
    resultCheck: init.resultCheck ? ({ tool, arguments: args, result_text }, signal) =>
      channel.call("runner", "resultCheck", [cutOf({ tool, arguments: args, result_text }), ...(signal ? [signal] : [])]) as Promise<ConnectorResultAnswer> : undefined,
    // And what the run is about to be given of what its agent learned (run-child-host.ts servedAskOf): a channel that fails
    // withholds it all.
    servedCheck: (question) =>
      (channel.call("runner", "servedCheck", [{ items: question.items }]) as Promise<HostVerdict | undefined>).catch(() => ({ unjudged: "the run's runner did not answer its check" })),
    ...(init.plane ? { claimedPlane: init.plane } : {}),
    ...(init.read ? { claimRead: { run: init.read.run, revision: init.read.revision } } : {}),
    ...(init.githubApi ? { githubApi: init.githubApi } : {}),
    ...(init.githubWeb ? { githubWeb: init.githubWeb } : {}),
    ...(init.testModelLoginBaseUrl ? { testModelLoginBaseUrl: init.testModelLoginBaseUrl } : {}),
    ...(init.githubMcpOrigin ? { githubMcpOrigin: init.githubMcpOrigin } : {}),
    ...(init.composioMcpOrigin ? { composioMcpOrigin: init.composioMcpOrigin } : {}),
    ...(init.mcpLoopback ? { mcpLoopback: true, mcpOwn: init.mcpOwn ?? [] } : {}),
    // Whom its server serves, as its runner found (ChildInit.servesOwner): no fact (servesOthers answers false for none)
    // where it serves its owner alone, which only `true` says (the init comes over a channel: a garbled value is no
    // answer); else a runner apart that knows nothing, serving others.
    serverFacts: () => ({ ...(init.servesOwner === true ? {} : KNOWS_NOTHING), livePlaces: init.livePlaces === true }),
    // The run's trace, posted to the runner, which exports it: never one of this process's own (no OTLP setting reaches
    // it, and nothing here flushes). tryPost: an event past the channel's frame is not traced, never a throw into the run.
    tracing: Promise.resolve(init.traced ? postedTracing((method, args) => void channel.tryPost("trace", method, cutOf(args)), init.content === true) : undefined),
  };
}
