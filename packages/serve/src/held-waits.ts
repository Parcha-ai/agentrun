// The webhook follower's waits (server.ts followChanges): each run waiting on its person, told once per ask to whoever
// hears run.needs_input (the outbound webhook, Slack). A run its runner lets go of comes with a change of the run-change
// feed; a run held in its claim (ask_person with its browser open, a browser hand-over) comes with none, so the follower
// reads the held ones again now and then: every AGENTRUN_HELD_WAIT_REREAD_MS, and never while no one would hear.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type EntryId, type EntryRecord, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { BROWSER_HAND_BACK } from "./browser-commands.js";
import { answersQuestion, holdsQuestion, waitingHandoverId } from "./runner/wait-cause.js";
import { LateReads, ReadLater } from "./late-reads.js";
import { LEARNING_LABEL } from "./learning.js";
import { HELD_WAITS, KINDS } from "./runner/journal-kinds.js";
import type { RunRow, Store } from "./store/index.js";
import { pauseMarkerOf, type RunNotice, stopMarkerOf, waitMarkerOf } from "./webhooks.js";

/** How often a held wait is read again when AGENTRUN_HELD_WAIT_REREAD_MS does not say, in ms. Only a candidate wait
 *  renders the view and, while it waits, its timeline. */
export const HELD_WAIT_REREAD_MS = 5_000;
/** The least AGENTRUN_HELD_WAIT_REREAD_MS sets: the run-change feed's own poll (server.ts RUN_CHANGES_POLL_MS). */
export const MIN_HELD_WAIT_REREAD_MS = 250;
/** The most AGENTRUN_HELD_WAIT_REREAD_MS sets: a busy follower may need several polls to visit every run. */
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
  store: Pick<Store, "readJournal" | "commands">;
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

const WAIT_KINDS = new Set(["question", "approval", "budget", "browser", "computer", "stopped", "model_key_spent"]);

// One root page per due claim per poll. Rotate even on a failed read or a long history,
// so neither can use the whole budget or starve another claim.
const RUNS_PER_POLL = 16;
const ENTRIES_PER_PAGE = 128;

type Held = {
  epoch: number;
  due: number;
  summary?: string | null;
  renderAt?: number;
  from: number;
  known: boolean;
  question?: string;
  browsers: Map<string, number>;
};

/** Keep only ids and expiry times. The view still decides what to show the person. */
function note(held: Held, entry: EntryRecord): void {
  const { kind } = entry;
  const data = (entry.data ?? {}) as Record<string, unknown>;
  if (kind === KINDS.end) {
    held.browsers.clear();
    delete held.question;
  } else if (kind === "pi.user" || kind === KINDS.input || (kind === KINDS.message && data.role === "person")) {
    delete held.question;
  } else if (kind === KINDS.personAsked && typeof data.callId === "string") {
    if (answersQuestion(data, data.callId)) {
      if (held.question === data.callId) delete held.question;
      held.known = true;
    } else if (holdsQuestion(data, data.callId) && typeof data.at === "number") {
      held.question = data.callId;
      held.known = true;
    }
  } else if (kind === KINDS.handover && typeof data.id === "string") {
    const id = waitingHandoverId(kind, data);
    if (id !== undefined && typeof data.expires_at === "string" && Number.isFinite(Date.parse(data.expires_at))) {
      held.browsers.set(id, Date.parse(data.expires_at));
      held.known = true;
    } else if (data.state === "done" || data.state === "cancelled" || data.state === "expired") {
      held.browsers.delete(data.id);
      held.known = true;
    }
  }
}

/** Do not publish a partial history. The next page may already contain the answer. */
async function probe(store: WaitsDeps["store"], row: RunRow, held: Held, now: number): Promise<"more" | "open" | "resolved" | "legacy"> {
  const journal = store.readJournal(row.id, { light: true, keep: 64, withoutState: true });
  try {
    if (held.from === 0 && !(await journal.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT))) return "legacy";
    const page = await journal.scanEntries({
      conversationId: ROOT_CONVERSATION_ID, order: "ascending", minEntryId: held.from as EntryId,
    }, ENTRIES_PER_PAGE, undefined, BACKGROUND_CONTEXT);
    for (const entry of page.items) {
      note(held, entry);
      held.from = Number(entry.id) + 1;
    }
    if (page.next !== undefined) return "more";
  } finally {
    await journal.close(BACKGROUND_CONTEXT);
  }
  for (const [id, until] of held.browsers) if (until <= now) held.browsers.delete(id);
  if (held.browsers.size) {
    for (const command of await store.commands(row.id, 0)) {
      if (command.kind !== BROWSER_HAND_BACK) continue;
      const body = command.body as { ask?: unknown; outcome?: unknown } | null;
      if (typeof body?.ask === "string" && (body.outcome === "done" || body.outcome === "cancelled")) held.browsers.delete(body.ask);
    }
  }
  if (held.question !== undefined || held.browsers.size) return "open";
  return held.known ? "resolved" : "legacy";
}

/** The waits the follower tells: one per ask, each to every subscriber. */
export class Waits {
  /** Each waiting run's row as it was last read for its wait (its state, epoch, runner and summary): a row that has not
   *  moved since is not read again, and a new wait comes with a new claim, so a new epoch. */
  private readonly read = new Map<string, string>();
  private readonly held = new Map<string, Held>();
  private readonly late: LateReads;
  private readonly now: () => number;

  constructor(private readonly deps: WaitsDeps) {
    this.now = deps.now ?? Date.now;
    this.late = new LateReads(deps.unread, this.now);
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
    const got = await this.late.of(row.id, async () => {
      const view = await this.deps.view(row.id);
      return { view, rows: view?.status === "input_required" ? ((await this.deps.timeline(row.id)) ?? []) : [] };
    }).catch((error: unknown) => { if (error instanceof ReadLater) return undefined; throw error; });
    if (got === undefined) return false;
    const { view, rows } = got;
    if (view?.status !== "input_required") return (this.read.set(row.id, seen), true);
    const card = (view.pending as { kind?: unknown } | null | undefined)?.kind;
    // A stop asked for and not yet taken reads stopped (store-view's stopAsked) before its row ends: it is told once the
    // runner's end commit ends the row (a change the feed brings), under the one marker that end gives it.
    // A wait on a spent key is written by that same end: one seen here on a row read just before it is told the same way.
    const byEnd = card === "stopped" || card === "model_key_spent";
    // So is a turn that broke off by itself, read between its end and the run's, which gives it its name. A parked run's
    // unnamed wait (a terminal nobody is at) stands.
    const ending = card === undefined && view.state === "idle" && row.state === "running";
    if ((byEnd || ending) && row.endedAt === null) return true;
    // One marker per ask, so the held read and the let-go read of one ask agree, whatever row shows last. A stop's is when
    // its stop ended the row: rows its stopped turn still streams in (a late result, a charge) never move it.
    const pause = card === "stopped" ? (view.pending as { pause?: string }).pause : undefined;
    const marker = byEnd && row.endedAt !== null ? (pause === undefined ? stopMarkerOf : pauseMarkerOf)(row.endedAt) : waitMarkerOf(rows, view.pending as Parameters<typeof waitMarkerOf>[1], view.state === "waiting", LEARNING_LABEL);
    if (!marker) return (this.read.set(row.id, seen), true);
    // Its kind is the read's own `pending.kind` (a stop's is stoppedTurn's), so the notice and GET never disagree; a wait
    // whose card is withheld is a question. A run idle on nothing named (its harness ended its turn on its own) names no kind.
    const kind = typeof card === "string" && WAIT_KINDS.has(card) ? card : view.state === "waiting" ? "question" : undefined;
    // A turn the run's model login stopped says why, as the read does (end-evidence.ts loginStopOf).
    const reason = kind === "stopped" ? (view.pending as { reason?: string }).reason : undefined;
    // And one stopped at its computer says so from the event on (team.ts stoppedAtComputer).
    const there = kind === "stopped" ? (view.pending as { at_computer?: true; at?: string }) : undefined;
    // Nor did a person stop one that broke off by itself, a computer that could not be started included.
    const { broke_off, computer_unavailable } = (kind === "stopped" ? view.pending : {}) as NonNullable<RunNotice["pending"]>;
    const wait = kind === undefined ? undefined : ({ kind, ...(reason === undefined ? {} : { reason }), ...(there?.at_computer ? { at_computer: there.at_computer, at: there.at } : {}), ...(pause === undefined ? {} : { pause }), ...(broke_off ? { broke_off } : {}), ...(computer_unavailable ? { computer_unavailable } : {}) } as NonNullable<RunNotice["pending"]>);
    const notice: RunNotice = { run_id: row.id, agent_id: row.agentId, agent_name: await this.deps.agentName(row.agentId), status: "input_required", title: typeof view.title === "string" ? view.title : "", ...(wait ? { pending: wait } : {}) };
    if (!(await this.deps.toldAll(row.id, this.hearing().map((subscriber) => () => subscriber.tell(notice, wait, marker))))) return false;
    // A stop of a paused run moves nothing of its row: a paused one is read again at each change.
    if (pause === undefined) this.read.set(row.id, seen);
    return true;
  }

  /** The discovery budget never delays a visible wait. While its scan is queued or
   *  incomplete, check the full view on the original schedule. A completed scan can
   *  rule out stale summaries. Failed reads leave the last good cursor due. */
  async readHeld(running: () => Promise<readonly RunRow[]>, closing: () => boolean, left: (runId: string) => void): Promise<void> {
    if (this.hearing().length === 0) return;
    const live = new Map<string, RunRow>();
    for (const row of await running()) {
      if (row.state !== "running" || row.runner === null || this.deps.shadow(row.id)) continue;
      live.set(row.id, row);
      if (this.held.get(row.id)?.epoch !== row.epoch) {
        this.held.set(row.id, { epoch: row.epoch, from: 0, due: -Infinity, known: false, browsers: new Map() });
      }
    }
    for (const id of this.held.keys()) if (!live.has(id)) this.held.delete(id);
    let remaining = RUNS_PER_POLL;
    for (const [id, saved] of [...this.held]) {
      if (closing() || !this.hearing().length) return;
      const row = live.get(id)!;
      const now = this.now();
      const scan = remaining > 0 && now >= saved.due;
      const visible = heldWait(row);
      const render = now >= (saved.renderAt ?? -Infinity) || (visible && saved.summary !== row.summary);
      if (!scan && !(visible && render)) continue;
      try {
        const next = { ...saved, browsers: new Map(saved.browsers) };
        if (scan) {
          remaining--;
          this.held.delete(id);
          this.held.set(id, saved);
        }
        const state = scan ? await probe(this.deps.store, row, next, now) : "queued";
        if (state !== "queued" && state !== "more") next.due = now + this.deps.rereadMs;
        if (render && (state === "open" || visible)) {
          if (state !== "resolved") {
            this.read.delete(id);
            if (!(await this.tell(row))) {
              left(id);
              continue;
            }
          }
          next.summary = row.summary;
          next.renderAt = now + this.deps.rereadMs;
        }
        this.held.set(id, next);
      } catch (error) {
        this.deps.unread(id, (error as Error).message);
        left(id);
      }
    }
  }

  /** A run that ended: nothing of its waits is kept. */
  forget(runId: string): void {
    this.read.delete(runId);
    this.held.delete(runId);
    this.late.forget(runId);
  }
}
