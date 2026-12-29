// A run's process that dies under its runner (run-child-host.ts): killed by a signal, by the kernel's OOM kill, crashed,
// or hung and killed by its runner. Its run is handed back as interrupted and resumed from its journal, by the journal's
// own recovery rule (a call with an intent and no outcome is never run again), as a drain's hand-back is: at most
// RUN_DEATH_RESUMES times a turn of the run, counted in the store across every runner (each death's hand-back says so on
// its claim's attempt, run_attempts.died, and each claim counts its turn's: Claim.deaths), so a run whose process dies
// every time can't hop the fleet or outlive a runner's restart. The death after those ends the run failed for good, in
// words that name the cause (RunProcessDied; an OOM kill's in the machine's words, run-child-host.ts OOM_KILLED), so such
// a run ends, never loops. Its OOM-kill count is memory-pressure.ts oomKills. Per turn, so a long conversation that met
// deaths weeks ago is not ended by one now: each new turn is a person's new ask.
import { readdirSync, readFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import type { FailureCause } from "./failure-cause.js";

/** How many times in one turn a run whose process died is handed back to resume from its journal, across every runner,
 *  before the turn's next death ends it failed. */
export const RUN_DEATH_RESUMES = 2;

/** How many times in one turn a run whose step the store failed with a fault a retry can mend (store/fault.ts: a
 *  deadline, a lock, a lost connection) is handed back to resume from its journal, across every runner, before the turn's
 *  next such fault ends it failed. A separate cause from a death, with its own count (Claim.storeFaults, run_attempts.fault)
 *  read in the same statement: per turn, so a long run that meets one blip an hour never runs out, while a store down for
 *  the whole turn ends it after these, spaced by the interrupted backoff (runner.ts). */
export const RUN_STORE_FAULT_RESUMES = 3;

/** The words a run ends in when the store failed its step `faults` times in its turn, the last in `words` (the store's
 *  own), and it was resumed after each of the first `resumes`. */
export const storeFailedForGood = (words: string, faults: number, resumes: number): string =>
  `the store failed this run's step ${faults === 1 ? "once" : `${faults} times`} in this turn, the last: ${words}. ${resumes === 0 ? "Its runner resumes no run the store failed" : `It was resumed from its journal after each of the first ${resumes}`}, so the runner ends it here rather than try it again on any runner.`;

/** The words a run ends in when the store failed its step with a fault no retry mends (store/fault.ts), in its own. */
export const storeRefused = (words: string): string => `the store failed this run's step with a fault no retry mends: ${words}`;

/** How many times in one turn a run whose harness Session closed itself (its loop ended interrupted on its own: no stop
 *  asked of it, no death of its process, no store fault seen) is handed back to resume from its journal, across every
 *  runner, before the turn's next such close ends it failed. A death's budget: a Session that closes under its run unasked
 *  is the harness ending under it, for no cause the runner can read and so none a retry is known to mend, unlike a store
 *  fault's deadline or lock (RUN_STORE_FAULT_RESUMES). Its own count (Claim.selfCloses: the turn's claims handed back cut
 *  retry with neither a death nor a store fault), read in the statement that counts the other two. Before, such a run was
 *  handed back for ever, spaced only by the interrupted backoff (runner.ts). */
export const RUN_SELF_CLOSE_RESUMES = RUN_DEATH_RESUMES;

/** The words a run ends in when its harness Session closed itself `closes` times in its turn, and it was resumed after
 *  each of the first `resumes`. */
export const closedForGood = (closes: number, resumes: number): string =>
  `the run's harness session closed itself ${closes === 1 ? "once" : `${closes} times`} in this turn, with no stop asked of it and no store fault seen. ${resumes === 0 ? "Its runner resumes no run whose session closed itself" : `It was resumed from its journal after each of the first ${resumes}`}, so the runner ends it here rather than try it again on any runner.`;

/** How many times in one turn a run whose computer could not be started on a claim that resumes its cut turn (a provider
 *  at capacity, not reached, rate-limiting or refusing the start: run-failure.ts computerStartRefused) is handed back to
 *  try again, across every runner, before the turn's next such refusal ends it failed in the computer's words. Counted in
 *  the turn's hand-backs cut retry with neither a death nor a store fault (Claim.selfCloses), the count a self-closed
 *  Session reads too, so the two causes share it and no turn hands back more than this many times for either. Each
 *  hand-back waits COMPUTER_REFUSED_BACKOFF_MS, doubling (runner.ts). */
export const RUN_COMPUTER_REFUSED_RESUMES = 3;

/** The wait before a run handed back for its computer's refused start is claimable again, doubling for each such
 *  hand-back of its turn: 30 s, 60 s, 120 s, about 3.5 min in all, so a provider's short outage or rate limit passes
 *  before the run ends. Unless told (RunnerOptions.computerBackoffMs). */
export const COMPUTER_REFUSED_BACKOFF_MS = 30_000;

/** The count of the turn's deaths, store faults or self-closes this one makes: the store's count before this claim
 *  (`stored`, read in its transaction) and this one, or, on a store that keeps no attempts, this runner's own count
 *  (`here`, this one included), which knows no turns. */
export const turnCount = (stored: number | undefined, here: number): number => (stored === undefined ? here : stored + 1);

/** How often a runner asks a run's process to answer (its channel's loop.ping), ms. */
export const RUN_PING_EVERY_MS = 10_000;

/** How long a run's process may leave a ping unanswered before its runner holds it hung, kills it and hands its run back,
 *  ms. A busy process still answers: the hammer's loaded 1-vCPU ramps put a runner's event-loop delay p95 under 200 ms,
 *  and the worst stall it saw on the shared host (the 40-min soak, every process stalled) was 5.8 s. 60 s is ten times
 *  that stall, so only a process that is stopped (SIGSTOP, state T), stuck in the kernel (state D) or spinning on its
 *  event loop for a minute trips it; a hung one holds its slot about a minute more before it is resumed. */
export const RUN_HUNG_MS = 60_000;

/** The same bound before a run's process has answered once: it is still loading its modules and opening its claim, which
 *  on a loaded 1-vCPU pod takes 11-19 s to the first model request (the hammer's codex ramps), so it is given longer. */
export const RUN_START_HUNG_MS = 120_000;

/** How many runs' deaths a runner keeps count of at once (RunDeaths): the oldest is forgotten past it. */
const DEATHS_KEPT = 1_000;

/** Why a run's process ended before its loop did. */
export type RunDeath =
  | { readonly kind: "oom-kill" }
  | { readonly kind: "signal"; readonly signal: string }
  | { readonly kind: "crash"; readonly code: number }
  | { readonly kind: "hung"; readonly ms: number }
  | { readonly kind: "gone" };

/** The signals a machine's stop sends every process in the container (a runtime that signals them all, the run's beside
 *  its runner's), before any SIGKILL, which by then takes the runner too. */
const STOP_SIGNALS: ReadonlySet<string> = new Set(["SIGTERM", "SIGINT", "SIGHUP"]);

/** Whether a child process's failure (`execFile`'s error, or an error whose `cause` holds one) is a death by a machine's
 *  stop (STOP_SIGNALS): its own `signal`, or a child of its own that died so, which a shell exits with as 128 plus the
 *  signal's number (bash's 143 for SIGTERM, saying "Terminated"). Never a kill its parent made (`killed`: execFile's
 *  timeout, a child.kill): that is the step's own failure. */
export function stopSignalled(error: unknown): boolean {
  for (let at = error, depth = 0; at !== null && typeof at === "object" && depth < 8; at = (at as { cause?: unknown }).cause, depth++) {
    const { signal, code, killed } = at as { signal?: unknown; code?: unknown; killed?: unknown };
    if (killed === true) return false;
    if (typeof signal === "string" && STOP_SIGNALS.has(signal)) return true;
    if (typeof code === "number" && STOP_EXIT_CODES.has(code)) return true;
  }
  return false;
}

/** The exit codes a shell gives for a child of its own a stop's signal ended (STOP_SIGNALS): 128 plus its number. */
const STOP_EXIT_CODES: ReadonlySet<number> = new Set([...STOP_SIGNALS].map((name) => 128 + osConstants.signals[name as NodeJS.Signals]));

/** Whether `death` is one a machine's stop makes (STOP_SIGNALS): one while the run's runner closes is the close's, handed
 *  back cut drain and counted as no death of the run's (runner.ts closesUnder). A SIGKILL, an OOM kill, a crash or a hang
 *  is never a stop's: it stays counted, whenever it comes. */
export const stopDeath = (death: RunDeath): boolean => death.kind === "signal" && STOP_SIGNALS.has(death.signal);

/** What a run's process's exit (`how`, undefined when none was seen) says of its death: hung when its runner killed it
 *  for that (`hungMs`); an OOM kill when it ended on SIGKILL while the cgroup's count of OOM kills rose past the one at its
 *  spawn (`oomBefore`, `oomNow`); else the signal it ended on, or its exit code. */
export function deathOf(how: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | undefined, oomBefore: number | undefined, oomNow: number | undefined, hungMs?: number): RunDeath {
  if (hungMs !== undefined) return { kind: "hung", ms: hungMs };
  if (!how) return { kind: "gone" };
  if (how.signal === "SIGKILL" && oomBefore !== undefined && oomNow !== undefined && oomNow > oomBefore) return { kind: "oom-kill" };
  if (how.signal) return { kind: "signal", signal: how.signal };
  if (how.code !== null) return { kind: "crash", code: how.code };
  return { kind: "gone" };
}

/** A death in the words the run's timeline and the runner's log say it. */
export function deathWords(death: RunDeath): string {
  switch (death.kind) {
    case "oom-kill":
      return "an OOM kill: its machine ran out of memory, and the kernel ended the run's process to free it";
    case "signal":
      return `a signal: the run's process was killed by ${death.signal}, sent by none of its runner's`;
    case "crash":
      return `a crash: the run's process exited with code ${death.code} before its loop ended`;
    case "hung":
      return `a hang: the run's process answered its runner nothing for ${Math.round(death.ms / 1000)} s (stopped, or stuck), so its runner killed it`;
    case "gone":
      return "a lost process: the run's channel to its process closed before its loop ended";
  }
}

/** The words a run ends in when its process died `deaths` times in its turn, the last of `death`, and was resumed after
 *  each of the first `resumes`. */
export const diedForGood = (death: RunDeath, deaths: number, resumes: number): string =>
  `the run's process died ${deaths === 1 ? "once" : `${deaths} times`} in this turn, the last by ${deathWords(death)}. ${resumes === 0 ? "Its runner resumes no run whose process died" : `It was resumed from its journal after each of the first ${resumes}`}, so the runner ends it here rather than start it again on any runner.`;

/** The state letter of process `pid` (/proc/<pid>/stat: R, S, D, T, Z...), undefined when it can't be read. */
export function procState(pid: number | undefined, read: (path: string) => string = (path) => readFileSync(path, "utf8")): string | undefined {
  if (pid === undefined) return undefined;
  try {
    const stat = read(`/proc/${pid}/stat`);
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] || undefined;
  } catch {
    return undefined;
  }
}

/** `root` and every process under it, by parent (each of its threads' /proc/<pid>/task/<tid>/children, down the tree),
 *  with each one's process group: read at once, no walk of every process on the machine, so a runner's close can kill a
 *  run's whole tree in the moment it has left. A run's process is its tree's subreaper (subreaper.ts), so what its
 *  children left is its child too. */
export function treeNow(root: number, read: (path: string) => string = (path) => readFileSync(path, "utf8"), list: (path: string) => readonly string[] = (path) => readdirSync(path)): { readonly pid: number; readonly pgid: number }[] {
  const out: { pid: number; pgid: number }[] = [];
  const seen = new Set<number>();
  const pending = [root];
  while (pending.length > 0) {
    const pid = pending.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    let stat: string;
    try {
      stat = read(`/proc/${pid}/stat`);
    } catch {
      continue;
    }
    const pgid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
    out.push({ pid, pgid });
    let tasks: readonly string[] = [];
    try {
      tasks = list(`/proc/${pid}/task`);
    } catch {
      // Gone meanwhile.
    }
    for (const tid of tasks) {
      try {
        for (const child of read(`/proc/${pid}/task/${tid}/children`).split(" ")) if (/^\d+$/.test(child)) pending.push(Number(child));
      } catch {
        // Gone meanwhile.
      }
    }
  }
  return out;
}

/** SIGKILLs `root`'s process group, and every process under it with its group (treeNow), at once: never this process or
 *  its own group. What a runner's close does to a run's processes still alive at the end of its window. */
export function killTreeNow(root: number, tree: (root: number) => readonly { readonly pid: number; readonly pgid: number }[] = treeNow, kill: (pid: number, signal: NodeJS.Signals) => void = (pid, signal) => void process.kill(pid, signal)): void {
  const rows = tree(root);
  let own: number | undefined;
  try {
    own = Number(readFileSync("/proc/self/stat", "utf8").replace(/^.*\) /s, "").split(" ")[2]);
  } catch {
    // No procfs: only this process is spared.
  }
  const groups = new Set([root, ...rows.map((row) => row.pgid)].filter((group) => Number.isInteger(group) && group > 1 && group !== process.pid && group !== own));
  for (const group of groups) {
    try {
      kill(-group, "SIGKILL");
    } catch {}
  }
  for (const row of rows) {
    try {
      if (row.pid !== process.pid) kill(row.pid, "SIGKILL");
    } catch {}
  }
}

/** SIGSTOPs `root` and every process under it (treeNow), at once, and again what a read finds that the one before did not
 *  (started while it was read), until nothing is new: none of them runs or starts another from then on. What an end for
 *  memory does before its kill. A SIGKILL ends a stopped process as any other. Never this process. */
export function stopTreeNow(root: number, tree: (root: number) => readonly { readonly pid: number }[] = treeNow, kill: (pid: number, signal: NodeJS.Signals) => void = (pid, signal) => void process.kill(pid, signal)): void {
  const stopped = new Set<number>([process.pid]);
  for (let found = true; found; ) {
    found = false;
    for (const { pid } of tree(root)) {
      if (stopped.has(pid)) continue;
      stopped.add(pid);
      found = true;
      try {
        kill(pid, "SIGSTOP");
      } catch {
        // Gone meanwhile.
      }
    }
  }
}

/** Each run's deaths on one runner (its child loops', childLoops): counted at each death, forgotten once a claim of the
 *  run ends with its process alive to its loop's end. At most DEATHS_KEPT runs, the oldest forgotten first. The count only
 *  on a store that keeps no attempts (no Claim.deaths): where the store counts, its per-turn count alone decides, and one
 *  runner's memory never bounds a run that hops runners. */
export class RunDeaths {
  readonly #deaths = new Map<string, number>();
  constructor(readonly resumes: number = RUN_DEATH_RESUMES) {}
  /** Counts one more death of `runId`'s process: the run's deaths so far, this one included. */
  died(runId: string): number {
    const deaths = (this.#deaths.get(runId) ?? 0) + 1;
    this.#deaths.delete(runId);
    this.#deaths.set(runId, deaths);
    if (this.#deaths.size > DEATHS_KEPT) this.#deaths.delete(this.#deaths.keys().next().value!);
    return deaths;
  }
  /** `runId`'s claim ended with its process alive to its loop's end: its count starts over. */
  lived(runId: string): void {
    this.#deaths.delete(runId);
  }
  /** `runId`'s deaths so far on this runner. */
  of(runId: string): number {
    return this.#deaths.get(runId) ?? 0;
  }
}

const ENDS_HERE = ", so the runner ends it here rather than try it again on any runner.";
const ENDS_HERE_START = ", so the runner ends it here rather than start it again on any runner.";
const COUNTED = "(?:once|[1-9][0-9]* times)";

/** The class of a run's end in one of the words above, as the runner gives that end (runner.ts storeFaulted: platform; a
 *  Session closed itself, with none: internal, its run_ended line's; run-child-host.ts RunProcessDied, failure-of.ts:
 *  child_exit), read from the words alone: a row whose journal refused its end keeps only them (runner.ts endRun).
 *  Undefined for any other summary. */
export function runnerEndClass(summary: string | null | undefined): FailureCause | undefined {
  if (typeof summary !== "string") return undefined;
  if (summary.startsWith("the store failed this run's step with a fault no retry mends: ")) return "platform";
  if (new RegExp(`^the store failed this run's step ${COUNTED} in this turn, the last: `).test(summary) && summary.endsWith(ENDS_HERE)) return "platform";
  if (new RegExp(`^the run's harness session closed itself ${COUNTED} in this turn, with no stop asked of it and no store fault seen\\. `).test(summary) && summary.endsWith(ENDS_HERE)) return "internal";
  if (new RegExp(`^the run's process died ${COUNTED} in this turn, the last by `).test(summary) && summary.endsWith(ENDS_HERE_START)) return "child_exit";
  return undefined;
}
