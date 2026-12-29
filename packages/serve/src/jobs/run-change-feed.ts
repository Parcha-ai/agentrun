// Follow the store's run changes for outbound notices. The cursor and retries live only in this process.
import { isShadowRun } from "../learn/audit.js";
import { logLine } from "../print.js";
import type { SlackPosts } from "../slack.js";
import type { RunRow, Store } from "../store/index.js";
import { RUN_CHANGES_PAGE, type RunChange, type RunChangeCursor } from "../store/store.js";
import type { Webhooks } from "../webhooks.js";
import type { createRunNotices } from "./run-notices.js";

type FeedDeps = {
  usageChanged?(runId: string): void;
  store: Pick<Store, "runs">;
  webhooks: Pick<Webhooks, "catchUp">;
  slack: Pick<SlackPosts, "catchUp">;
  notices: Pick<ReturnType<typeof createRunNotices>,
    "final" | "stopRow" | "endOf" | "endNotice" | "tellEnd" | "tellStarter" | "tellWait" | "letGo" | "tellLetGo" | "waits" | "sayUnread">;
  watchStartedProcesses(rows: readonly RunRow[]): Promise<void>;
  closing(): boolean;
  log: ((line: string) => void) | undefined;
};

export function createRunChangeFeed(deps: FeedDeps) {
  const { store, webhooks, slack, notices, watchStartedProcesses, closing, log } = deps;
  // A run's end and its wait are the outbound webhook's run.ended and run.needs_input (webhooks.ts). The runners write them
  // to the store and this server runs no run, so it follows the store's run-change feed (Store.runs.changedSince): every
  // run reaching a final state, or let go by its runner (parked, or running with none), once, in order, under a cursor
  // kept in this process. It tells each end once the run reads final, and each wait of a run let go once it reads
  // input_required. The markers are an end's time and a wait's ask (webhooks.ts waitMarkerOf), so each webhook-id is the
  // same on every read, and the ledger tells each once across restarts. The feed is read every 250 ms; a store that woke its readers on a
  // change would be the next seam.
  const RUN_CHANGES_POLL_MS = 250;
  /** One change of the feed, handled: an end told, a wait told, or nothing to tell. One not done goes to endsLeft or
   *  waitsLeft, by its run, which each read tries first until it is: a run that stays undone holds back no other. A wait is
   *  read from the run as it is now (a run gone since, or moved on, has none to tell). */
  const handle = async (change: RunChange): Promise<void> => {
    deps.usageChanged?.(change.id);
    if (notices.final(change)) {
      if (!(await notices.tellEnd(change.id))) endsLeft.add(change.id);
      return;
    }
    if (change.state === "parked" || (change.state === "running" && change.runner === null)) {
      if (!(await notices.tellLetGo(change.id))) waitsLeft.add(change.id);
    }
  };
  /** Where the feed is read on from: past each page once its changes are handled, each told or left in endsLeft or
   *  waitsLeft. None is dropped (a run left is tried again on each read), none is skipped, and none is read twice. */
  let changesCursor: RunChangeCursor | undefined;
  /** The runs whose end, or whose wait, is not told yet (a read that failed, or a notice not saved): from the feed, or from
   *  the start. Each read tries them first, until each is done. */
  const endsLeft = new Set<string>();
  const waitsLeft = new Set<string>();
  /** The ends found at the start that the run which waits for them is not told yet (tellStarter). */
  const startersLeft = new Set<string>();
  const readChanges = async (): Promise<void> => {
    for (const id of [...endsLeft]) {
      if (closing()) return;
      if (await notices.tellEnd(id)) endsLeft.delete(id);
    }
    for (const id of [...startersLeft]) {
      if (closing()) return;
      if (await notices.tellStarter(id)) startersLeft.delete(id);
    }
    for (const id of [...waitsLeft]) {
      if (closing()) return;
      if (await notices.tellLetGo(id)) waitsLeft.delete(id);
    }
    for (;;) {
      if (closing()) return;
      const page = await store.runs.changedSince(changesCursor, { limit: RUN_CHANGES_PAGE });
      for (const change of page.changes) await handle(change);
      changesCursor = page.next;
      if (page.changes.length < RUN_CHANGES_PAGE) break;
    }
    // The held waits, which the feed has no change for (held-waits.ts readHeld): each read again every
    // AGENTRUN_HELD_WAIT_REREAD_MS while someone hears, none read while no one does.
    await notices.waits.readHeld(() => store.runs.list({ state: "running" }), closing, (id) => waitsLeft.add(id));
  };
  let endsTimer: NodeJS.Timeout | undefined;
  let endsRead: Promise<void> = Promise.resolve();
  /** Whether the start (startFollowing) is done: until it is, each turn runs it again before it reads the feed, so the ends
   *  and waits from while no server was up are told whatever failed it. Said once. */
  let started = false;
  let startSaid = false;
  const followChanges = () => {
    if (closing()) return;
    const turn = started
      ? readChanges()
      : startFollowing().then(
          () => ((started = true), readChanges()),
          (error: Error) => void (startSaid || ((startSaid = true), log?.(logLine("webhook", { condition: "catch_up_unread", error: error.message, level: "error" })))),
        );
    endsRead = turn
      .catch((error: Error) => log?.(logLine("webhook", { condition: "run_changes_unread", error: error.message, level: "error" })))
      .finally(() => {
        if (!closing()) (endsTimer = setTimeout(followChanges, RUN_CHANGES_POLL_MS)).unref();
      });
  };
  /** The start, in this order, so no change is lost between its steps: the feed's head first (one read, untold),
   *  then what the store holds now (the ends the ledger lacks, webhooks.ts catchUp, and the waits of the runs let go: the
   *  feed has none from before its table, and none from a time no server read it), then the feed from that head. A change
   *  after the head is read by the feed even when the store's rows already showed it, and the ledger tells it once. */
  const startFollowing = async () => {
    changesCursor = await store.runs.changesHead();
    const rows = await store.runs.list({});
    // An end catchUp cannot read, or whose notice the store refused, is said there and left for each read to try
    // (endsLeft): it is before the feed's head, so no change of the feed brings it back.
    const ends = rows.filter((row) => !row.importedFrom && !isShadowRun(row.id)).map((row) => notices.endOf(row));
    const unsaved = await webhooks.catchUp(ends, (id) => notices.endNotice(id).catch((error: Error) => (endsLeft.add(id), Promise.reject(error))));
    for (const id of unsaved) endsLeft.add(id);
    for (const id of await slack.catchUp(ends, (id) => notices.endNotice(id).catch((error: Error) => (endsLeft.add(id), Promise.reject(error))))) endsLeft.add(id);
    for (const row of rows) if (!closing() && notices.final(row) && !(await notices.tellStarter(row.id))) startersLeft.add(row.id);
    await watchStartedProcesses(rows);
    // A run that stands at a person's stop waits too (tellWait reads its view: one its stop ended reads no wait).
    for (const row of rows) if (!closing() && (notices.letGo(row) || notices.stopRow(row)) && !(await notices.tellWait(row).catch((error: Error) => (notices.sayUnread(row.id, error.message), false)))) waitsLeft.add(row.id);
  };

  return {
    follow: followChanges,
    stop() {
      clearTimeout(endsTimer);
      return endsRead;
    },
  };
}
