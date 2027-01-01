// Run notices for the change feed and catch-up. The outboxes own durable delivery.
import { LateReads, ReadLater } from "../late-reads.js";
import { COMPUTER_LABEL, type computerEnd } from "../computers-held.js";
import type { runComputerRead } from "../computer-held-routes.js";
import { type WaitSubscriber, Waits, type WaitsDeps } from "../held-waits.js";
import { asksQuestion } from "../host-pause.js";
import { isShadowRun } from "../learn/audit.js";
import { LEARNING_LABEL } from "../learning.js";
import { loopDoing } from "../loop-doing.js";
import { logLine } from "../print.js";
import type { Push } from "../push.js";
import type { SlackPosts } from "../slack.js";
import type { RunRow, Store } from "../store/index.js";
import { isStopCandidate } from "../store/run-life.js";
import { FINAL_STATES } from "../store/store.js";
import { type RunNotice, waitMarkerOf, type Webhooks } from "../webhooks.js";

type NoticeDeps = Pick<WaitsDeps, "view" | "timeline" | "rereadMs"> & {
  store: Pick<Store, "runs" | "agents" | "readJournal" | "commands">;
  webhooks: Pick<Webhooks, "emit" | "emitComputer" | "hears">;
  slack: Pick<SlackPosts, "emit" | "hears">;
  push: Pick<Push, "emit" | "hears">;
  /** The run that started a run, where it waits for it (triggers.ts starterWake, ranNews). Absent where no run is woken. */
  starter?: {
    awaits(runId: string): Promise<boolean>;
    tell(run: RunNotice, marker: string, waits?: string): Promise<void>;
  };
  summary: WaitsDeps["view"];
  computer(id: string, summary: Record<string, unknown>): ReturnType<typeof runComputerRead>;
  endComputer(run: Parameters<typeof computerEnd>[1]): ReturnType<typeof computerEnd>;
  log: ((line: string) => void) | undefined;
};

export function createRunNotices(deps: NoticeDeps) {
  const { store, webhooks, slack, push, log } = deps;
  const final = (row: { state: string }) => (FINAL_STATES as readonly string[]).includes(row.state);
  /** A row its stop ended (stopEnd), which may stand at the person's stop (store.ts stoppedByPerson: an agentic run, its
   *  status input_required and idle, a message continues it) and not have ended: its view says which. */
  const stopRow = isStopCandidate;
  const endOf = (row: RunRow) => ({ id: row.id, state: final(row) ? row.state : "running", ...(final(row) && row.endedAt !== null ? { endedAt: new Date(row.endedAt).toISOString() } : {}), ...(stopRow(row) ? { stop: true } : {}) });
  /** Agent `agentId`'s name as the store holds it now, for a webhook notice: its id when it has none, or is gone. */
  const agentNameOf = async (agentId: string): Promise<string> => (await store.agents.get(agentId))?.name || agentId;
  /** The reads of the runs that ended, so a late one holds back no other run's notice (late-reads.ts). */
  const lateEnds = new LateReads((id, error) => sayUnread(id, error));
  /** The run as the store holds it now, with its notice (the run list's own view of it); null when there is no such run.
   *  Work `notice <run>` while it builds, for every caller (a change the feed read, a start's catch-up), so a stall during
   *  its view's build names it (loop-doing.ts). */
  const endNotice = (id: string) => loopDoing.around(`notice ${id}`, async () => {
    const row = await store.runs.get(id);
    // An ended run's summary stays true, so one that comes late is told from on a later round (late-reads.ts).
    const summary = row && (await lateEnds.of(id, () => deps.summary(id), row.endedAt === null ? undefined : `${row.epoch} ${row.endedAt}`));
    if (!row || !summary) return null;
    const status = String(summary.status);
    // The view is read after the row. A run that went on in between is no end: it is read again on a later round, and its
    // later end has its own time. One whose row stands is said, and tried again: no end is told with a status that is none.
    // A cancel between the reads replaces a stop's time with its own. Never tell the end under the stop's time.
    const active = status === "working" || status === "queued";
    if ((row.endedAt !== null && active) || (stopRow(row) && status !== "input_required")) {
      const now = await store.runs.get(id);
      if (now?.endedAt !== row.endedAt || now.epoch !== row.epoch) throw new ReadLater();
      if (active) throw new Error(`its row says that it ended, its view that it is ${status}`);
    }
    // This read also runs during webhook catch-up. Save the computer's notices before run.ended
    // so an interrupted write is retried on the next read, including after a restart.
    if (row.endedAt !== null && row.labels[COMPUTER_LABEL.key] === COMPUTER_LABEL.value && webhooks.hears("computer.released")) {
      const at = new Date(row.endedAt).toISOString();
      const end = await deps.endComputer({ run_id: id, labels: row.labels, status, ...await deps.computer(id, summary) });
      if (end) {
        for (const { process_id, exit_code, signal, ended_by } of end.processes) {
          const exited = { id, process_id, exit_code, signal, ended_by };
          if (await webhooks.emitComputer("computer.process_exited", exited, at) === "unsaved") throw new Error("its computer.process_exited is not saved yet");
        }
        if (await webhooks.emitComputer("computer.released", end.released, at) === "unsaved") throw new Error("its computer.released is not saved yet");
      }
    }
    return { ...endOf(row), notice: { run_id: id, agent_id: row.agentId, agent_name: await agentNameOf(row.agentId), status, title: typeof summary.title === "string" ? summary.title : "" } };
  });
  const toldEnds = new Map<string, string>();
  /** Who hears of each run's end and each wait the follower reads (runNotices): the outbound webhook first. Each is called
   *  once a run reads final (onEnded) or is let go waiting on a person (onWaits), and again on a later read while any of
   *  them threw (said once, run_notice_unread): so at least once, and the same moment always comes with the same `marker`
   *  (an end's time, a wait's ask), on which each dedupes in a ledger of its own. */
  const endedSubscribers: Array<(run: RunNotice, marker: string) => unknown> = [];
  /** Each wait subscriber with whether it hears a wait now (`hears`): a wait is told to those that do, and while none does,
   *  no wait is read (Waits). */
  const waitSubscribers: WaitSubscriber[] = [];
  const runNotices = {
    onEnded: (tell: (run: RunNotice, marker: string) => unknown) => void endedSubscribers.push(tell),
    onWaits: (tell: (run: RunNotice, wait: RunNotice["pending"], marker: string) => unknown, hears: () => boolean) => void waitSubscribers.push({ tell, hears }),
  };
  runNotices.onEnded(async (run, marker) => {
    if ((await webhooks.emit("run.ended", run, marker)) === "unsaved") throw new Error("its run.ended is not saved yet");
  });
  runNotices.onWaits(async (run, _wait, marker) => {
    if ((await webhooks.emit("run.needs_input", run, marker)) === "unsaved") throw new Error("its run.needs_input is not saved yet");
  }, () => webhooks.hears("run.needs_input"));
  // Slack hears the same moments, under its own ledger (slack.ts).
  runNotices.onEnded(async (run, marker) => {
    if ((await slack.emit("run.ended", run, marker)) === "unsaved") throw new Error("its Slack run.ended is not saved yet");
  });
  runNotices.onWaits(async (...told) => {
    const [run, , marker] = await asAsked(...told);
    if ((await slack.emit("run.needs_input", run, marker)) === "unsaved") throw new Error("its Slack run.needs_input is not saved yet");
  }, () => slack.hears("run.needs_input"));
  // A phone hears of a question alone (push.ts).
  runNotices.onWaits(async (...told) => {
    if ((await push.emit(...(await asAsked(...told)))) === "unsaved") throw new Error("its push notification is not saved yet");
  }, () => push.hears());
  const { starter } = deps;
  if (starter) {
    runNotices.onEnded((run, marker) => starter.tell(run, marker));
    runNotices.onWaits((run, wait, marker) => starter.tell(run, marker, wait?.kind ?? ""), () => true);
  }
  /** A wait as its person hears of it: a question the run was paused at is that question, under the mark it had while it was
   *  open, so one that was told is not told again. */
  const asAsked = async (run: RunNotice, wait: RunNotice["pending"], marker: string): Promise<[RunNotice, RunNotice["pending"], string]> => {
    if (wait?.kind === "question" || !asksQuestion(wait)) return [run, wait, marker];
    const pending = { kind: "question" as const };
    return [{ ...run, pending }, pending, waitMarkerOf((await deps.timeline(run.run_id)) ?? [], pending, true, LEARNING_LABEL) ?? marker];
  };
  /** The question run `id` waits on now, its mark and when it was asked, as the follower marks it (held-waits.ts): push
   *  drops a message whose question was answered before it was sent. */
  const asking = async (id: string): Promise<{ marker: string | undefined; askedAt: string } | "unreadable" | undefined> => {
    const view = await deps.view(id);
    const pending = view?.pending as { kind?: unknown; asked_at?: unknown } | null | undefined;
    // A run whose words cannot be read says that it waits, not on what (store-view.ts runViewOverStore).
    if (view?.status === "input_required" && view.state === "waiting" && !pending) return "unreadable";
    if (view?.status !== "input_required" || !asksQuestion(pending)) return undefined;
    const paused = pending?.kind !== "question";
    if (typeof pending?.asked_at !== "string") return paused ? "unreadable" : undefined;
    const marker = waitMarkerOf((await deps.timeline(id)) ?? [], { kind: "question" }, paused || view.state === "waiting", LEARNING_LABEL);
    return { marker, askedAt: pending.asked_at };
  };
  /** The waits the follower tells (held-waits.ts), each once per ask to every wait subscriber that hears one now. A held
   *  wait is read again every AGENTRUN_HELD_WAIT_REREAD_MS (read at start), and not at all while no subscriber hears. */
  const waits = new Waits({
    store,
    view: deps.view,
    timeline: deps.timeline,
    agentName: agentNameOf,
    subscribers: waitSubscribers,
    toldAll: (id, calls) => toldAll(id, calls),
    shadow: isShadowRun,
    unread: (id, error) => sayUnread(id, error),
    rereadMs: deps.rereadMs,
  });
  const tellWait = (row: RunRow) => waits.tell(row);
  /** Every call of `calls` made: false when one threw (said once for the run), so the run is told again. */
  const toldAll = async (id: string, calls: ReadonlyArray<() => unknown>): Promise<boolean> => {
    let done = true;
    for (const call of calls) {
      try {
        await call();
      } catch (error) {
        sayUnread(id, (error as Error).message);
        done = false;
      }
    }
    return done;
  };
  /** Why a run's notice is not done yet, said once for the run (until it is done): one that stays undone shows. */
  const unreadSaid = new Set<string>();
  const sayUnread = (id: string, error: string) => {
    if (unreadSaid.has(id)) return;
    unreadSaid.add(id);
    log?.(logLine("webhook", { condition: "run_notice_unread", run: id, error, level: "error" }));
  };
  /** A run's end, told once the run reads final. False when it is not done (a read that failed, or its notice not saved). */
  const tellEnd = async (id: string): Promise<boolean> => {
    // An audit's shadow run is no host's run (learn/audit.ts): it sends no notice of any kind; its cost reaches a host as
    // the audited run's cost.learning_usd alone.
    if (isShadowRun(id)) return true;
    const now = await endNotice(id).catch((error: Error) => (error instanceof ReadLater || sayUnread(id, error.message), undefined));
    if (now === undefined) return false;
    // A person's stop of an agentic run ends its row but not the run: it reads input_required (pending kind stopped), so
    // it is told as that wait, run.needs_input, never as an end.
    if (now?.notice.status === "input_required") {
      const row = await rowNow(id);
      if (row === UNREAD) return (sayUnread(id, "its row could not be read"), false);
      const told = row === undefined || (await tellWait(row).catch((error: Error) => (sayUnread(id, error.message), false)));
      if (told) unreadSaid.delete(id);
      return told;
    }
    waits.forget(id);
    if (!now?.endedAt || toldEnds.get(id) === now.endedAt) return (unreadSaid.delete(id), true);
    if (!(await toldAll(id, endedSubscribers.map((tell) => () => tell(now.notice, now.endedAt!))))) return false;
    toldEnds.set(id, now.endedAt);
    unreadSaid.delete(id);
    return true;
  };
  /** An end from while no server was up, told to the run that waits for it alone: the ledgers that bring the other
   *  notices back after a restart don't hold this one. False when it is not done. */
  const tellStarter = async (id: string): Promise<boolean> => {
    try {
      if (!starter || !(await starter.awaits(id))) return true;
      const now = await endNotice(id);
      if (now?.endedAt && now.notice.status !== "input_required") await starter.tell(now.notice, now.endedAt);
      return true;
    } catch (error) {
      if (!(error instanceof ReadLater)) sayUnread(id, (error as Error).message);
      return false;
    }
  };
  /** A run's row as the store holds it now: undefined when there is no such run, UNREAD when the read failed. */
  const UNREAD = Symbol("unread");
  const rowNow = (id: string) => store.runs.get(id).catch((): typeof UNREAD => UNREAD);
  /** A run waiting on its person: let go by its runner. Held runs go through readHeld, including the first poll after catch-up. */
  const letGo = (row: RunRow) => row.state === "parked" || (row.state === "running" && row.runner === null);
  /** The wait of run `id` if it is let go now: false when not done (its read failed, or its wait not told). */
  const tellLetGo = async (id: string): Promise<boolean> => {
    const row = await rowNow(id);
    if (row === UNREAD) return (sayUnread(id, "its row could not be read"), false);
    if (row === undefined || !(letGo(row) || stopRow(row))) return true;
    const told = await tellWait(row).catch((error: Error) => (sayUnread(id, error.message), false));
    if (told) unreadSaid.delete(id);
    return told;
  };

  return { final, stopRow, endOf, endNotice, tellEnd, tellStarter, tellWait, letGo, tellLetGo, waits, sayUnread, asking };
}
