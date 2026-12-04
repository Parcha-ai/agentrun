// The webhook follower's waits (server.ts followChanges): each run waiting on its person, told once per ask to whoever
// hears run.needs_input (the outbound webhook, Slack). A run its runner lets go of comes with a change of the run-change
// feed; a run held in its claim (ask_person with its browser open, a browser hand-over) comes with none, so the follower
// reads the held ones again now and then: every AGENTRUN_HELD_WAIT_REREAD_MS, and never while no one would hear.
import { LEARNING_LABEL } from "./learning.js";
import { HELD_WAITS } from "./runner/journal-kinds.js";
import type { RunRow } from "./store/index.js";
import { type RunNotice, waitMarkerOf } from "./webhooks.js";

/** How often a held wait is read again when AGENTRUN_HELD_WAIT_REREAD_MS does not say, in ms. Each read renders the run's
 *  view and, while it waits, its timeline. */
export const HELD_WAIT_REREAD_MS = 5_000;
/** The least AGENTRUN_HELD_WAIT_REREAD_MS sets: the run-change feed's own poll (server.ts RUN_CHANGES_POLL_MS). */
export const MIN_HELD_WAIT_REREAD_MS = 250;
/** The most AGENTRUN_HELD_WAIT_REREAD_MS sets: a new ask in a held claim is told at most this late. */
export const MAX_HELD_WAIT_REREAD_MS = 60_000;

/** The held waits' reread interval from `env`: AGENTRUN_HELD_WAIT_REREAD_MS in ms, clamped to MIN_HELD_WAIT_REREAD_MS
 *  through MAX_HELD_WAIT_REREAD_MS; unset, empty or not a number, HELD_WAIT_REREAD_MS. */
export function heldWaitRereadMsOf(env: NodeJS.ProcessEnv): number {
  const said = env.AGENTRUN_HELD_WAIT_REREAD_MS?.trim();
  const ms = said ? Number(said) : Number.NaN;
  return Number.isNaN(ms) ? HELD_WAIT_REREAD_MS : Math.round(Math.min(Math.max(ms, MIN_HELD_WAIT_REREAD_MS), MAX_HELD_WAIT_REREAD_MS));
}

/** A run held in its claim waiting on its person (ask_person with its browser open, adapter-loop waitInClaim; or its
 *  browser hand-over, tools.ts), which its row's summary says (HELD_WAITS). Its row's state and runner do not move, so
 *  the feed has no change for it. */
export const heldWait = (row: RunRow): boolean => row.state === "running" && row.runner !== null && row.summary !== null && HELD_WAITS.has(row.summary);

/** A subscriber to the waits the follower reads (server.ts runNotices.onWaits). */
export type WaitSubscriber = {
  readonly tell: (run: RunNotice, wait: RunNotice["pending"], marker: string) => unknown;
  readonly hears: () => boolean;
};

export type WaitsDeps = {
  /** The run's view as GET /v2/runs/{id} serves it (store-view.ts viewOverStore). */
  view: (runId: string) => Promise<Record<string, unknown> | undefined>;
  /** The run's timeline rows as served (store-view.ts timelineOverStore). */
  timeline: (runId: string) => Promise<readonly { id: string; kind: string; agent_label?: string | null }[] | undefined>;
  /** The agent's name for a notice: its id when it has none. */
  agentName: (agentId: string) => Promise<string>;
  /** Who hears of a wait (the outbound webhook, Slack), each with whether it would hear one now (`hears`: set and on, and
   *  for Slack its run.needs_input event on). Read at each wait, so one set while the server runs is heard from the next
   *  pass; a wait is told only to those that hear it then. */
  subscribers: readonly WaitSubscriber[];
  /** Makes each call (one per subscriber that hears): false when one threw (said by the caller), so the run is told again. */
  toldAll: (runId: string, calls: ReadonlyArray<() => unknown>) => Promise<boolean>;
  /** An audit's shadow run (learn/audit.ts), which waits on no one. */
  shadow: (runId: string) => boolean;
  /** Says why a run's wait is not told yet (server.ts sayUnread). */
  unread: (runId: string, error: string) => void;
  /** How often a held wait is read again, in ms (heldWaitRereadMsOf). */
  rereadMs: number;
  /** The clock (a test's seam): Date.now. */
  now?: () => number;
};

const WAIT_KINDS = new Set(["question", "approval", "budget", "browser", "computer", "stopped"]);

/** The waits the follower tells: one per ask, each to every subscriber. */
export class Waits {
  /** Each waiting run's row as it was last read for its wait (its state, epoch, runner and summary): a row that has not
   *  moved since is not read again, and a new wait comes with a new claim, so a new epoch. */
  private readonly read = new Map<string, string>();
  /** When each held wait was last read again. */
  private readonly heldReadAt = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly deps: WaitsDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The subscribers that would hear a wait now. */
  private hearing(): WaitSubscriber[] {
    return this.deps.subscribers.filter((subscriber) => subscriber.hears());
  }

  /** The wait of a run its runner left parked (or let go of), or holds in its claim, told once per ask: its marker the
   *  ask's own (webhooks.ts waitMarkerOf), its kind the pending card's (none when the run waits on no card). False when it
   *  is not done (a read that failed, or its notice not saved): it is read again. It is told only to the subscribers that
   *  hear it now: one that does not (unset, off) is never shown it, so it notes nothing it would later skip. While none
   *  hears, it is done with nothing read: a run held in its claim is told once one hears (readHeld, within an interval),
   *  and one let go is told at the next start, as before. */
  async tell(row: RunRow): Promise<boolean> {
    const seen = `${row.state}\n${row.epoch}\n${row.runner ?? ""}\n${row.summary ?? ""}`;
    // An audit's shadow run waits on no one (runner/audit.ts AUDIT_PARKED): the park it ends at once is no one's to answer.
    if (this.read.get(row.id) === seen || this.deps.shadow(row.id) || this.hearing().length === 0) return true;
    const view = await this.deps.view(row.id);
    if (view?.status !== "input_required") return (this.read.set(row.id, seen), true);
    const rows = (await this.deps.timeline(row.id)) ?? [];
    const card = (view.pending as { kind?: unknown } | null | undefined)?.kind;
    // A stop asked for and not yet taken reads stopped (store-view's stopAsked) before its row ends: it is told once the
    // runner's end commit ends the row (a change the feed brings), under the one marker that end gives it.
    if (card === "stopped" && row.endedAt === null) return true;
    // One marker per ask, so the held read and the let-go read of one ask agree, whatever row shows last. A stop's is when
    // its stop ended the row: rows its stopped turn still streams in (a late result, a charge) never move it.
    const marker = card === "stopped" && row.endedAt !== null ? `stopped:${new Date(row.endedAt).toISOString()}` : waitMarkerOf(rows, view.pending as Parameters<typeof waitMarkerOf>[1], view.state === "waiting", LEARNING_LABEL);
    if (!marker) return (this.read.set(row.id, seen), true);
    // Its kind is the read's own `pending.kind` (a stop's is stoppedTurn's), so the notice and GET never disagree; a wait
    // whose card is withheld is a question. A run idle on nothing named (its harness ended its turn on its own) names no kind.
    const kind = typeof card === "string" && WAIT_KINDS.has(card) ? card : view.state === "waiting" ? "question" : undefined;
    const wait = kind === undefined ? undefined : ({ kind } as NonNullable<RunNotice["pending"]>);
    const notice: RunNotice = { run_id: row.id, agent_id: row.agentId, agent_name: await this.deps.agentName(row.agentId), status: "input_required", title: typeof view.title === "string" ? view.title : "", ...(wait ? { pending: wait } : {}) };
    if (!(await this.deps.toldAll(row.id, this.hearing().map((subscriber) => () => subscriber.tell(notice, wait, marker))))) return false;
    this.read.set(row.id, seen);
    return true;
  }

  /** The held waits among `running` (the runs the store holds as running, read only when someone would hear), the feed
   *  having no change for them. A held run's next ask in the same claim reads the same row as its last (state, epoch,
   *  runner, summary), and the answer between may come and go within one read: so each is read again every `rereadMs`,
   *  and told once per ask all the same, each ask's notice keyed to the ask itself (webhooks.ts waitMarkerOf), never to
   *  the row that shows last. With no one to hear, nothing is read: the store's running runs are not listed and no run
   *  is rendered, and the first pass after someone is heard reads each held wait whose last read is `rereadMs` old.
   *  Calls `left` with each run whose wait is not told yet. */
  async readHeld(running: () => Promise<readonly RunRow[]>, closing: () => boolean, left: (runId: string) => void): Promise<void> {
    if (this.hearing().length === 0) return;
    for (const row of await running()) {
      if (closing()) return;
      if (!heldWait(row)) continue;
      const now = this.now();
      if (now - (this.heldReadAt.get(row.id) ?? Number.NEGATIVE_INFINITY) >= this.deps.rereadMs) {
        this.heldReadAt.set(row.id, now);
        this.read.delete(row.id);
      }
      if (!(await this.tell(row).catch((error: Error) => (this.deps.unread(row.id, error.message), false)))) left(row.id);
    }
  }

  /** A run that ended: nothing of its waits is kept. */
  forget(runId: string): void {
    this.read.delete(runId);
    this.heldReadAt.delete(runId);
  }
}
