// GET /v2/runs/{run_id}/computer's answer: the run's computer live view, one family for every kind (browser, desktop,
// phone). The viewer comes first: a run's open viewer is served even when its computer would resolve off here now (the
// run holds the keys it started with). With none open, the run's computer says `none` with its kind and where its session
// is (never opened, opening, closed), or `off` with why there is no computer here. `hold` is who drives now. A parked
// run's desktop or phone kept at its park is `closed` (the run's timeline says until when), then `ended` in the timeout's
// words once its time passed, or `ended` as not kept, with no reason, once its end began before that time.

import type { JournalEntry } from "./computer-commands.js";
import { KINDS } from "./runner/journal-kinds.js";
import type { ViewerKind } from "./store/store.js";
import { BROWSER_STEPS } from "./timeline/labels.js";
import { type Kept, lapsedWords, unkeptWords } from "./workspace/computer-kept.js";

export type { JournalEntry };

/** A run's computer: its agent's computer kind (`browser` for the browser tool), the store's viewer kind. */
export type ComputerKind = ViewerKind;
/** Who drives the run's computer now: the agent; `pending`, the person's Take over waits for the agent's step; the person. */
export type ComputerHold = "agent" | "pending" | "person";
/** Where a run's computer with no viewer open is: `unopened`, the run hasn't opened it so far; `opening`, it is being
 *  opened now; `closed`, the run opened one, which is not up now. */
export type ComputerSession = "unopened" | "opening" | "closed";
/** The run's computer as the server reads it: its kind, or why there is none here (in plain words). */
export type ComputerOf = { kind: ComputerKind } | { off: string };
/** The answer, as openapi.ts getRunComputer documents it. */
export type ComputerAnswer =
  | { state: "off"; hold: ComputerHold; why?: string }
  | { state: "none"; kind: ComputerKind; hold: ComputerHold; session: ComputerSession; ended?: { at: string; why: string } }
  | { state: "live"; kind: ComputerKind; viewer: string; hold: ComputerHold };

/** Why a parked run's kept computer of `kind` is not kept any more, from its keep's row (computer-kept.ts): its time
 *  passed, at that time, in words that name no length (its `until` may be a delivery's wait, not KEEP_MS); its end
 *  begun before its time (a claim that could not reach it gave its row back for its runner to end, or a later park kept
 *  nothing beside that runner's row), not kept with no reason, at
 *  `now` (its `until` is no time of this run's, and is still to come); nothing while it is kept, with no row, or with one
 *  of another kind (a sandbox's: it has no screen). Only for a run still parked: a resumed run's row, taken or left
 *  ended, says nothing. `now` is on the store's clock, the one the row's `until` was stamped on. */
export function lapsedOf(kind: ComputerKind, kept: Kept | undefined, now: number): { at: string; why: string } | undefined {
  if (!kept || kept.kind !== kind) return undefined;
  if (now >= kept.until) return { at: new Date(kept.until).toISOString(), why: lapsedWords(kind) };
  if (kept.ended || kept.ending) return { at: new Date(now).toISOString(), why: unkeptWords(kind) };
  return undefined;
}

/** The open viewer GET /computer may offer: a parked run's desktop or phone viewer, none. A parked run takes no take-over
 *  of those (its desktop or phone is kept, its screen closed), and its row says parked before its runner lets the view
 *  go, so a viewer still up in that gap is not offered. A browser's is offered as /browser offers it, parked or not. */
export function offeredViewer<T extends { kind: ComputerKind }>(open: T | undefined, parked: boolean): T | undefined {
  return parked && open !== undefined && open.kind !== "browser" ? undefined : open;
}

export async function computerView(deps: {
  /** The run's open viewer, the owner's link to it (its token in the fragment) and its computer's kind; none, undefined. */
  viewer(): Promise<{ kind: ComputerKind; viewer: string } | undefined>;
  /** The run's computer, read only when no viewer is open. */
  computer(): ComputerOf;
  /** Where the run's computer of `kind` is with no viewer open (sessionIn over the run's journal). */
  session(kind: ComputerKind): ComputerSession;
  /** Who drives now. */
  hold?(): ComputerHold;
  /** Why the run's browser is not up, read only for a `none` browser: let go while the run waited for its person, and none
   *  opened since (browser-wait-ended.ts), with when; undefined otherwise. */
  ended?(): Promise<{ at: string; why: string } | undefined>;
  /** Why a parked run's desktop or phone kept at its park is not kept any more (lapsedOf), read only for a `none` desktop
   *  or phone; undefined while it is kept or the run is not parked. */
  lapsed?(kind: ComputerKind): Promise<{ at: string; why: string } | undefined>;
}): Promise<ComputerAnswer> {
  const hold = deps.hold?.() ?? "agent";
  const open = await deps.viewer();
  if (open) return { state: "live", kind: open.kind, viewer: open.viewer, hold };
  const computer = deps.computer();
  if ("off" in computer) return { state: "off", hold: "agent", why: computer.off };
  const ended = computer.kind === "browser" ? await deps.ended?.() : await deps.lapsed?.(computer.kind);
  if (ended) return { state: "none", kind: computer.kind, hold, session: "closed", ended };
  return { state: "none", kind: computer.kind, hold, session: deps.session(computer.kind) };
}

/** The browser's steps that open a session when none is open: every one of them but its release and its hand-over to a
 *  person, which is refused with no session open (a run, a snapshot, an upload or a relaunch alike goes through the
 *  session, which the first call launches). */
const OPENS: ReadonlySet<string> = new Set([...BROWSER_STEPS].filter((name) => name !== "browser_release" && name !== "browser_request_handoff"));

type Obj = Record<string, unknown>;
const objOf = (value: unknown): Obj | undefined => (value && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : undefined);
const messageOf = (entry: JournalEntry): Obj | undefined => {
  const model = (entry as { model?: unknown }).model;
  return Array.isArray(model) ? objOf(model[0]) : undefined;
};

/** Where the run's computer of `kind` is, read from the run's journal `entries` (in order), for a run with no viewer
 *  open. A desktop or a phone is opened by the run's claim at its start and held to its end: opening until its viewer
 *  answers. A browser is opened by the agent's browser steps (OPENS): unopened with no such call in the run; opening
 *  while one has no result yet; closed otherwise (released, or let go with its process). An `ended` run's computer is
 *  opening nothing: a desktop or a phone closed with the run, and a browser step it ended under is closed. */
export function sessionIn(kind: ComputerKind, entries: readonly JournalEntry[], ended = false): ComputerSession {
  if (kind !== "browser") return ended ? "closed" : "opening";
  let asked = false;
  const waiting = new Set<string>();
  const called = (id: unknown, name: unknown): void => {
    if (typeof id !== "string" || typeof name !== "string" || !OPENS.has(name)) return;
    asked = true;
    waiting.add(id);
  };
  for (const entry of entries) {
    const message = messageOf(entry);
    const data = objOf(entry.data);
    // A pi run's calls are its assistant entries' toolCall blocks, answered by tool-result entries; a CLI harness's (Claude,
    // Codex) are its record's call start and end entries.
    if (entry.kind === "pi.assistant" && message && message.stopReason !== "error" && message.stopReason !== "aborted" && Array.isArray(message.content)) {
      for (const block of message.content.map(objOf)) if (block?.type === "toolCall") called(block.id, block.name);
    } else if (entry.kind === "pi.tool-result" && typeof message?.toolCallId === "string") waiting.delete(message.toolCallId);
    else if (entry.kind === KINDS.callStart) called(data?.callId, data?.tool);
    else if (entry.kind === KINDS.callEnd && typeof data?.callId === "string") waiting.delete(data.callId);
  }
  return !asked ? "unopened" : waiting.size && !ended ? "opening" : "closed";
}
