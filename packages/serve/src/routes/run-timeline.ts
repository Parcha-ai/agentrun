// One timeline reader per server serves both JSON pages and the event stream.
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { acceptsEventStream } from "../http-request.js";
import { abortOnClose, send, sendJson } from "../http-reply.js";
import { ApiError } from "../errors.js";
import { driverPin } from "../graph-view.js";
import { decidingNow, decisionPlaces, modelsInFlight, placesShown } from "../in-flight.js";
import { placesFull, RETRY_MS } from "../ended-builds.js";
import type { Asker, KeptAnswers } from "../kept-answers.js";
import { timelineWake } from "../live/timeline-wake.js";
import { runCutValues } from "../run-cut.js";
import { runTimelines, type TimelineDeps, type TimelinePage } from "../run-reads-over-store.js";
import type { ServedTimelineDeps } from "../run-timeline-served.js";
import { runEntries, servedSince } from "../store-reads/journal.js";
import { FINAL_STATES, type Store } from "../store/store.js";
import { CALLS_PAGE_ROWS } from "../timeline/index.js";
import type { ReadSources } from "./run-read.js";

export const MAX_WAIT_MS = 25_000;
export const PAGE_ROWS = 500;
/** How many pages of an ended run's timeline one build of its rows makes beyond the one asked for, so a reader that
 *  follows next_after has them without another build. */
export const PAGES_AHEAD = 64;
/** How long the event stream waits for its first page before it opens without it. A client or a proxy gives up on a
 *  stream whose head does not come (30 s and more), so one still being made is waited for with keepalives instead. In an
 *  object, so a test sets less. */
export const streamOpens = { ms: 10_000 };

function integerParam(value: string | null, name: string, max: number): number {
  if (value === null) return 0;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > max) throw new ApiError("bad_request", `${name} is an integer from 0 to ${max}`);
  return Number(value);
}

interface RunTimelineDeps extends Pick<TimelineDeps, "context" | "pollMs" | "timelineRows" | "runView"> {
  readonly store: Store;
  readonly servedTimelineDeps: ServedTimelineDeps;
  readonly keptAnswers: Pick<KeptAnswers<ReadSources>, "read">;
}

export function runTimelineRoute({
  store, servedTimelineDeps, keptAnswers, context, pollMs, timelineRows, runView,
}: RunTimelineDeps) {
  const timelines = runTimelines({
    context,
    ...(pollMs !== undefined ? { pollMs } : {}),
    timelineRows,
    runView,
    // A live run's model requests sent and not answered (in-flight.ts), from its booking's records in its journal; a
    // workflow decision among them at the execution path its saved progress asks it at, read only while one is in flight.
    // The path is the run's own words (a route's branch names): one the run's cut would change is not given (placesShown).
    inFlight: async (forStore, runId, context, bookings) => {
      // A writer may have answered while the page rendered. Check the head now, as late as the old
      // scan, and fall back to a fresh read on any change (including a purge).
      const current = bookings && await forStore.runs.timelineActivity(runId);
      const entries = bookings && current && bookings.since === servedSince(forStore) && current.every((value, i) => value === bookings.activity[i])
        ? bookings.entries : await runEntries(forStore, runId, context);
      if (!decidingNow(entries)) return modelsInFlight(entries);
      const [pin, cut] = await Promise.all([driverPin(forStore, runId, context), runCutValues(servedTimelineDeps, forStore, runId)]);
      return modelsInFlight(entries, placesShown(decisionPlaces(pin), cut));
    },
  });

  /** `ended`: the run's row is in a final state, so its page may be a kept one (kept-answers.ts). */
  async function timeline(req: IncomingMessage, res: ServerResponse, url: URL, runId: string, ended: boolean, asker: Asker): Promise<void> {
    const after = integerParam(url.searchParams.get("after"), "after", Number.MAX_SAFE_INTEGER);
    const waitMs = integerParam(url.searchParams.get("wait_ms"), "wait_ms", MAX_WAIT_MS);
    // `calls=whole`: each call's arguments and its output too, whole to CALL_RESULT_CHARS (tool_input, tool_result_text), for a grader.
    const shape = url.searchParams.get("calls");
    if (shape !== null && shape !== "whole") throw new ApiError("bad_request", "calls is whole, or absent");
    const calls = shape === "whole";
    // This server's own: a page of at most `limit` rows, for a client that reads a little at a time (the MCP tool's). A
    // calls=whole page holds at most CALLS_PAGE_ROWS, as each row's result may be CALL_RESULT_CHARS long.
    const most = calls ? CALLS_PAGE_ROWS : PAGE_ROWS;
    const asked = url.searchParams.get("limit");
    if (asked !== null && !(/^\d+$/.test(asked) && Number(asked) >= 1 && Number(asked) <= most)) throw new ApiError("bad_request", `limit is an integer from 1 to ${most}${calls ? " with calls=whole" : ""}`);
    const limit = asked === null ? most : Number(asked);
    // The run's page from the store (runTimelines): run_id/status/state/reset/rows/drop/next_after/unchanged/has_more/final/
    // cost, byte-identical to the old live page. TODO(learning-row freshness): a learning row approved or retired since the
    // journal wrote it reads its journal state here (store-view owns the fresh learning view); folded in with learning-1.
    const bodyOf = (page: TimelinePage) => ({ ...page, poll_after_ms: page.final || page.has_more ? 0 : 1000 });
    const keyOf = (from: number) => `timeline ${from} ${limit} ${calls}`;
    /** The ended run's page after `after`: a kept one, or one built in its place (ended-builds.ts). It waits for no change. */
    const endedPage = (after: number, by: Asker = asker) => keptAnswers.read(runId, keyOf(after), async ({ store: from }) => {
      const ahead: { readonly key: string; readonly body: unknown }[] = [];
      const page = await timelines.page(from, runId, after, 0, limit, calls, {
        most: PAGES_AHEAD,
        take: (pages) => void ahead.push(...pages.map((one) => ({ key: keyOf(one.after), body: bodyOf(one.page) }))),
      });
      return { body: bodyOf(page), final: page.final, ahead };
    }, by);
    if (!acceptsEventStream(req)) {
      const deadline = Date.now() + waitMs;
      if (!ended) return send(res, 200, bodyOf(await timelines.page(store, runId, after, waitMs, limit, calls)));
      let page = await endedPage(after);
      // A final page answers at once, whatever the wait asked, so the wait is no part of which page it is. One of a run
      // that ended and is not settled yet is looked at again until the wait is over: each look has a place for itself
      // alone, or none is free and the page stands as it is.
      const waits = (one: Buffer) => {
        const { unchanged, final } = JSON.parse(one.toString()) as TimelinePage;
        return unchanged && !final;
      };
      while (Date.now() < deadline && !asker.signal?.aborted && waits(page)) {
        await sleep(Math.min(pollMs ?? 1_000, deadline - Date.now()));
        page = await endedPage(after, { ...asker, now: true, quiet: true }).catch((error: unknown) => {
          if (placesFull(error)) return page;
          throw error;
        });
      }
      return sendJson(res, 200, page);
    }
    const last = req.headers["last-event-id"];
    if (last !== undefined && !/^[0-9]+$/.test(String(last))) throw new ApiError("bad_request", "Last-Event-ID is a change number");
    let cursor = last !== undefined ? Number(last) : after;
    let beat: NodeJS.Timeout | undefined;
    const controller = abortOnClose(res);
    const open = () => {
      if (beat || controller.signal.aborted) return;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-content-type-options": "nosniff" });
      beat = setInterval(() => res.write(": keepalive\n\n"), 15_000);
    };
    // The stream opens with its first page made, so a run that can't be read now is answered its refusal (503) and not an
    // empty stream; or, that page slow, before it (streamOpens). A page that gets no place after that ends the stream with
    // `reconnect` and when to ask again, and the client reads on from its last event.
    const slow = setTimeout(() => {
      open();
      if (beat) res.write(": keepalive\n\n");
    }, streamOpens.ms);
    const { signal } = controller;
    const wake = timelineWake(store, runId, signal);
    try {
      let seen = await wake.mark();
      let over = ended;
      for (let first = true; !signal.aborted; first = false) {
        const { poll_after_ms: _, ...page } = over
          ? JSON.parse((await endedPage(cursor)).toString()) as ReturnType<typeof bodyOf>
          : bodyOf(await timelines.page(store, runId, cursor, 0, limit, calls));
        if (signal.aborted) break;
        open();
        if (first || !page.unchanged || page.final) res.write(`event: rows\nid: ${page.next_after}\ndata: ${JSON.stringify(page)}\n\n`);
        cursor = page.next_after;
        if (page.final && !page.has_more) {
          res.write(`event: end\ndata: ${JSON.stringify({ reason: "terminal" })}\n\n`);
          break;
        }
        // A terminal run can still have rows left to send. The page tells us when its last one has been sent.
        if (!page.final) {
          seen = await wake.wait(seen);
          // It may have gone on since.
          const row = over ? await store.runs.get(runId) : undefined;
          over = row !== undefined && FINAL_STATES.includes(row.state);
        }
      }
    } catch (error) {
      if (!beat || !placesFull(error)) throw error;
      res.write(`retry: ${RETRY_MS}\nevent: end\ndata: ${JSON.stringify({ reason: "reconnect" })}\n\n`);
    } finally {
      const gone = signal.aborted;
      clearTimeout(slow);
      clearInterval(beat);
      controller.abort();
      // Never opened: its refusal is answered by the caller.
      if (beat || gone) res.end();
    }
  }

  return timeline;
}
