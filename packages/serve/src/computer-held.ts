// A held computer: a run started with `hold: true` claims its computer and waits, its agent not started, until its owner
// starts it (POST /runs/{id}/start); after the agent ends, the run keeps the computer until the owner releases it (POST
// /runs/{id}/computer/release) or the hold times out. Meanwhile the owner sends the computer protocol calls of their own
// through the computer call channel (computer-channel.ts, POST /runs/{id}/computer/call): to set a task up before the
// agent starts, and to check what it left after. A benchmark is the user: it sets a task up, starts the agent, reads the
// computer after, then lets it go.
//
// A person's stop ends the agent, not the hold: before the start or while the agent works, the hold moves to "ended" and
// the run keeps its computer until the release or the lapse, then ends stopped. A cancel ends the run and lets the
// computer go at once.
//
// A held run's create does not refuse it for its model (no key for it here, its harness refusing it or lacking only a
// model key here, no price under a cap): a benchmark that only calls the computer and lets it go never needs one. Those words ride its launch (hold.refused),
// and its start and every message are refused in them (heldRefused), so its agent never runs; its computer still takes
// calls until the release or the lapse. On pi and on every CLI harness, its model's route chooses no model and reads no
// key: its provider is a stand-in that refuses every model request in those words, sending none (provider.ts
// heldRefusedProvider), so a host with no key for it holds the computer all the same. Its claim lays only the keys any
// claim of the run lays (its tools', a key handed with it), in a run's own process too (run-child-host.ts: no model key,
// no saved gateway key), routes no subagent tier and takes no learning step. Every other blocker still refuses the create.
//
// A computer held with no agent (hold.agent false) is one POST /v2/computers/held made (computers-held.ts): never a
// create body's. Its hold is refused in NO_AGENT's words from its create, and its computer holds no run's folder in either
// mode on any provider (resolve-computer.ts noFolder): its claim takes no Archil disk, opens the local Workspace and writes
// nothing in it, so its run's files are none. Bytes reach its computer only through its owner's calls.
//
// Like the take-over (computer-commands.ts), it runs over the one store: the server writes command rows, the run's
// runner applies them to the computer it holds (runner/held-run.ts), and commits what came of each to the run's journal.
// The server reads the journal, never anything in its own memory.
//
// The journal contract (the runner writes it; the server reads it):
//   computer.held, `{ state, at, minutes, by?, why?, kept? }`: "waiting" (the computer is up, the agent not started), "started"
//     (row `by` started it), "ended" (the agent is done or was stopped; the run keeps the computer), "released" (row `by` released it, or
//     `why`: "timeout" when no call came for `minutes`, "lost" when the claim that held it was lost and its computer with it,
//     "cap" when a computer held with no agent reached its `cap_at`, the launch's). A release the runner made itself
//     (timeout, cap) carries `ends`: the end of each process the owner started on the computer, read before it went
//     (computer-exec.ts endsBefore: one still running killed, its end said as the cap's or the idle hold's).
//     An entry of the state it already has, with `kept` (how many), starts the count again from its `at`: no call came
//     for `minutes`, but processes the owner started in the background (process.start) still ran, or (`kept` 0) the
//     last of them had ended since the last check (runner/held-run.ts).
//   computer.call (the channel's, computer-channel.ts): each owner call starts the hold's `minutes` again from its `at`.
// The rows: computer_start `{}`, computer_release `{}`.
import { CALL_KIND } from "./computer-channel.js";
import type { JournalEntry } from "./computer-commands.js";
import type { ComputerKind } from "./computer-setting.js";
import { ApiError, type InputIssue } from "./errors.js";
import type { HeldRefusal } from "./run-launch.js";

/** The journal entry kind the runner commits for each change of the hold. */
export const HELD_KIND = "computer.held";
/** The command row kinds the server writes. */
export const COMPUTER_START = "computer_start";
export const COMPUTER_RELEASE = "computer_release";
export const HELD_COMMANDS: ReadonlySet<string> = new Set([COMPUTER_START, COMPUTER_RELEASE]);

/** How long a held computer waits with no call from its owner, before the start and after the agent ends: the default,
 *  and the most a run may ask for (`hold_minutes`). */
export const HOLD_MINUTES = 30;
export const HOLD_MAX_MINUTES = 120;

/** The kinds of computer a run may hold: those that speak the protocol. A browser is driven through its own tool. */
export const HELD_KINDS: readonly ComputerKind[] = ["sandbox", "desktop", "phone"];

/** A run create body's `hold` and `hold_minutes`, each issue: hold is a boolean; hold_minutes a whole number from 1 to
 *  HOLD_MAX_MINUTES, given only with hold: true. */
export function holdIssues(body: Record<string, unknown>): InputIssue[] {
  const issues: InputIssue[] = [];
  if (body.hold !== undefined && typeof body.hold !== "boolean") issues.push({ field: "hold", reason: "wrong_type", message: "hold is true or false: true claims the run's computer and holds it for its owner, the agent waiting for POST /runs/{run_id}/start" });
  if (body.hold_minutes !== undefined) {
    if (!(Number.isSafeInteger(body.hold_minutes) && (body.hold_minutes as number) >= 1 && (body.hold_minutes as number) <= HOLD_MAX_MINUTES)) {
      issues.push({ field: "hold_minutes", reason: "not_an_option", message: `hold_minutes is a whole number from 1 to ${HOLD_MAX_MINUTES}: how long the held computer waits with no call from its owner (default ${HOLD_MINUTES})` });
    } else if (body.hold !== true) {
      issues.push({ field: "hold_minutes", reason: "not_an_option", message: "hold_minutes is how long a held computer waits, and this run holds none: give hold: true with it", fix: "Remove hold_minutes, or add hold: true." });
    }
  }
  return issues;
}

/** The hold a run create body asks for, for a computer of `kind`: none without hold: true; else its minutes. A run whose
 *  agent has no computer that speaks the protocol holds none: its issue. */
export function holdOf(body: Record<string, unknown>, kind: ComputerKind): { minutes: number } | InputIssue | undefined {
  if (body.hold !== true) return undefined;
  if (!HELD_KINDS.includes(kind)) {
    return { field: "hold", reason: "not_an_option", message: `hold holds the run's computer for its owner, and this agent's computer is ${kind === "none" ? "none" : `a ${kind}`}: a run holds only a sandbox, a desktop or a phone` };
  }
  return { minutes: typeof body.hold_minutes === "number" ? body.hold_minutes : HOLD_MINUTES };
}

/** The refusal of a held run whose model kept it from running when it was created (run-launch.ts hold.refused), for its
 *  start and every message: 409 agent_not_runnable, in the words, fields and details its create would have answered.
 *  Read from its launch, never checked again: a key saved since runs a new run, never this one. */
export const heldRefused = (refused: HeldRefusal): ApiError => new ApiError("agent_not_runnable", refused.message, { fields: [...refused.fields], details: { ...refused.details } });

/** The refusal a computer held with no agent (run-launch.ts hold.agent false: POST /v2/computers/held) answers every
 *  start and message in, as hold.refused: its agent never starts, so its claim opens no MCP and no model key either. */
export const NO_AGENT: HeldRefusal = { message: "This computer has no agent: it was started with POST /v2/computers/held for its owner's calls alone, so nothing starts on it. Start a run of an agent to run one.", fields: [], details: { reason: "no_agent" } };

/** A computer held with no agent, as POST /v2/computers/held's own create asks for it (in-process.ts AGENTLESS,
 *  runs-over-store.ts StartOptions.agentless): its lifetime cap, when its start gave `limits.max_seconds` (let go at
 *  `at`, ms, by its runner: runner/held-run.ts). */
export type Agentless = {
  readonly cap?: { readonly at: number; readonly seconds: number };
  /** Server-only binding, never part of a provider setting, label or agent revision. */
  readonly heldUsage?: { readonly hostScope: import("./host-scope.js").HostScope; readonly digest: string };
  /** The network rule its start began with (its first attempt's launch: box_allow, and whether the operator set it). A
   *  later attempt's launch keeps it, or what this server's own rule still allows of it. */
  readonly startedWith?: { readonly boxAllow: readonly string[] | "none"; readonly set: boolean };
};

/** Where a held computer is. */
export type HeldState = "waiting" | "started" | "ended" | "released";
export const HELD_STATES: readonly HeldState[] = ["waiting", "started", "ended", "released"];
/** Why a hold ended without its owner's release: no call for its minutes (`timeout`), its claim lost (`lost`), or its
 *  computer's lifetime cap reached (`cap`: a computer held with no agent started with `limits.max_seconds`). */
export type HeldLapse = "timeout" | "lost" | "cap";
const LAPSES: readonly string[] = ["timeout", "lost", "cap"];

/** The hold as the run's journal has it: its state, its minutes, when it lapses (ms; the last change or call, plus its
 *  minutes), why it was let go (`release`, its owner's row; else its lapse), and the ends of the processes its owner
 *  started that its runner kept as it let the computer go itself (`ends`, by process id: runner/held-run.ts). */
export type HeldRead = { readonly state: HeldState; readonly minutes: number; readonly until: number; readonly why?: HeldLapse | "release"; readonly ends?: Readonly<Record<string, Record<string, unknown>>> };

type Data = Record<string, unknown>;
const dataOf = (entry: JournalEntry): Data => (entry.data && typeof entry.data === "object" ? (entry.data as Data) : {});

/** The run's hold, from its journal: undefined until its computer first came up held. */
export function heldIn(entries: readonly JournalEntry[]): HeldRead | undefined {
  let read: { state: HeldState; minutes: number; last: number; why?: HeldLapse | "release"; ends?: Record<string, Data> } | undefined;
  for (const entry of entries) {
    const data = dataOf(entry);
    const at = typeof data.at === "number" ? data.at : 0;
    if (entry.kind === HELD_KIND && HELD_STATES.includes(data.state as HeldState)) {
      const minutes = typeof data.minutes === "number" ? data.minutes : (read?.minutes ?? HOLD_MINUTES);
      const why = LAPSES.includes(data.why as string) ? (data.why as HeldLapse) : data.state === "released" && typeof data.by === "number" ? ("release" as const) : undefined;
      const ends = data.ends && typeof data.ends === "object" && !Array.isArray(data.ends) ? (data.ends as Record<string, Data>) : undefined;
      read = { state: data.state as HeldState, minutes, last: at, ...(why ? { why } : {}), ...(ends ? { ends } : {}) };
    } else if (entry.kind === CALL_KIND && read) read.last = Math.max(read.last, at);
  }
  return read && { state: read.state, minutes: read.minutes, until: read.last + read.minutes * 60_000, ...(read.why ? { why: read.why } : {}), ...(read.ends ? { ends: read.ends } : {}) };
}

/** The Timeline's words for the hold's changes. */
export const heldWords = {
  waiting: (minutes: number) => `The computer is up and held: the agent starts when its owner starts it, within ${minutes} minutes`,
  started: "The owner started the agent",
  ended: (minutes: number) => `The agent is done. The run keeps its computer until its owner releases it, or ${minutes} minutes pass with no call`,
  stopped: (minutes: number) => `The agent was stopped. The run keeps its computer until its owner releases it, or ${minutes} minutes pass with no call`,
  released: "The owner released the computer",
  timeout: (minutes: number) => `The computer was let go: no call came from its owner for ${minutes} minutes`,
  kept: (minutes: number) => `The computer is kept: no call came from its owner for ${minutes} minutes, but a process they started in the background still runs. It is let go once none runs and no call came for ${minutes} minutes`,
  keptAfterEnd: (minutes: number) => `The computer is kept for ${minutes} more minutes: the processes its owner started in the background have ended, and they have that long to read what they left`,
  lost: "The computer was let go: the runner that held it lost the run",
  cap: (seconds: number) => `The computer was let go: it reached its limit of ${seconds} seconds`,
};
