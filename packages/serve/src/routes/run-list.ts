import type { IncomingMessage, ServerResponse } from "node:http";
import { send } from "../http-reply.js";
import type { Context } from "@earendil-works/chord/context";
import type { AgentEntry } from "../agents-store.js";
import { runComputerRead } from "../computer-held-routes.js";
import { ApiError } from "../errors.js";
import { observationOf } from "../factory-activity.js";
import { factoryRunsPage } from "../factory-runs.js";
import type { Lister } from "../run-listing.js";
import type { KeptListing, ListedFilter, RunRow, Store } from "../store/store.js";
import { builtOfNow, keptFactory, listedItem, liveOf, pageCut, type ViewDeps } from "../store-view.js";
import { archivedParam, checkRunFilterNames, failedSinceElsewhere, instantParam, nextCursor, pageOf } from "../http-list-params.js";
import { labelFilter } from "../run-labels.js";
import { isRunStatus, STATUSES } from "../run-status.js";
import { ID } from "../validate.js";
import type { RunCut } from "../run-cut.js";
import { workingSpend } from "../working-spend.js";
import { teamsOf } from "../run-team-view.js";
import { interrupted, runWakesOf } from "../run-wake-view.js";

/** GET /runs' `source`, once: a source's name (claude-code, codex, ...) keeps the runs imported from it, `live` the runs not imported. */
function sourceParam(url: URL): string | undefined {
  const given = url.searchParams.getAll("source");
  if (given.length === 0) return undefined;
  if (given.length > 1 || !/^[a-z][a-z0-9-]{0,31}$/.test(given[0]!)) throw new ApiError("bad_request", "source is one source's name (claude-code, codex, ...), or live; once");
  return given[0];
}

/** GET /runs' `from` and `to`, each once: ISO instants with a zone (the server reads no time zone of its own), the window
 *  [from, to) of the runs' starts, in ms. Either one alone; a `from` after `to` is 400, one equal to it an empty window. */
function windowParams(url: URL): { startedFrom?: number; startedBefore?: number } {
  const from = instantParam(url, "from"), to = instantParam(url, "to");
  if (from !== undefined && to !== undefined && from > to) throw new ApiError("bad_request", "from is at or before to: the window [from, to) of the runs' starts");
  return { ...(from !== undefined ? { startedFrom: from } : {}), ...(to !== undefined ? { startedBefore: to } : {}) };
}

/** GET /runs' `model`, once: a model as a run's metrics name it, `provider/model`. */
function modelParam(url: URL): string | undefined {
  const given = url.searchParams.getAll("model");
  if (given.length === 0) return undefined;
  if (given.length > 1 || !/^[^\u0000-\u001f\u007f]{1,256}$/.test(given[0]!)) throw new ApiError("bad_request", "model is one model as a run's metrics name it (provider/model); once");
  return given[0];
}

/** GET /runs' own filters: `source`, the window (`from`, `to`) and `model`. */
function runsOnly(url: URL): Pick<ListedFilter, "source" | "startedFrom" | "startedBefore" | "model"> {
  const source = sourceParam(url), model = modelParam(url);
  return { ...(source !== undefined ? { source } : {}), ...windowParams(url), ...(model !== undefined ? { model } : {}) };
}

function runListFilters(url: URL, filter: { agent?: string; revision?: string }) {
  const status = url.searchParams.get("status");
  if (status !== null && !isRunStatus(status)) throw new ApiError("bad_request", `status is one of ${STATUSES.join(", ")}`);
  for (const [key, value] of Object.entries(filter)) if (value !== undefined && !ID.test(value)) throw new ApiError("bad_request", `${key} is an id`);
  const archived = archivedParam(url);
  // `label=<key>:<value>`, once: only the runs holding it (run-labels.ts), filtered in the store.
  const labels = labelFilter(url.searchParams.getAll("label"));
  return { status, archived, labels };
}

/** The most rows a status-filtered list reads at once (runsPage): each read is the rows up to its page's end and the one
 *  match past it, at most this many. */
const STATUS_READ_MOST = 1_000;
/** Most builds of one run's listing a list makes when writes keep moving its mark (runsPage listNow). */
const LIST_TRIES = 3;
/** Time for recent lookups and builds on one page, in ms. A short page resumes at the first run left out. */
const LIST_BUILD_MS = 5_000;

interface RunListDeps {
  readonly store: Store;
  readonly ctx: Context;
  readonly lister: Pick<Lister, "build" | "recent"> & Partial<Pick<Lister, "listBuilding">>;
  viewDepsFor(origin: string): ViewDeps;
  serverSecrets(): string[];
  /** A run's cut (run-cut.ts runCutValues), which the names in its spend are cut by. */
  runCut(runId: string): Promise<RunCut>;
  /** Runs are woken here (AGENTRUN_RUN_WAKES): a completed run that will wake says so. */
  readonly wakes?: boolean;
  /** This server asks a launch hook's host of a wake (runWakesOf). */
  readonly hooked?: boolean;
  /** Runs lead teams here (AGENTRUN_RUN_TEAMS): a run says how many workers it started, or whose it is. */
  readonly teams?: boolean;
  scopeOf(): { workspace?: string };
  needAgent(id: string): Promise<AgentEntry>;
  linkOrigin(req: IncomingMessage): string;
  /** The clock LIST_BUILD_MS is measured on, in ms. */
  clock?: () => number;
}

export function runListRoutes({
  store, ctx, lister, viewDepsFor, serverSecrets, runCut, scopeOf, needAgent, linkOrigin, wakes = false, hooked = false, teams = false, clock = () => performance.now(),
}: RunListDeps) {
  /** `work`, which calls `begin` before it builds a listing: from there to its end the lister renews none. */
  async function building<T>(work: (begin: () => void) => Promise<T>): Promise<T> {
    let end: (() => void) | undefined;
    try {
      return await work(() => void (end ??= lister.listBuilding?.()));
    } finally {
      end?.();
    }
  }

  /** A page of runs from the store, newest first: `agent`, `revision` and `status` narrow it. `res` is the answer it is
   *  for: once that is closed (its client left), no further listing is built. */
  async function runsPage(begin: () => void, res: ServerResponse, url: URL, filter: { agent?: string; revision?: string }, origin: string, only: Pick<ListedFilter, "source" | "startedFrom" | "startedBefore" | "model"> = {}) {
    const vd = viewDepsFor(origin);
    // The Agent Factory's page, from the rows too: each run's list item and what its listing keeps for the factory
    // (store-view.ts KeptFactory), built once per change of the run as the list below builds them, so a refresh builds no
    // view of a run that has not moved, however many runs the board holds and however long they ran. Two reads for the
    // page (the listings, the runners' ticks), then per run only what is read as it stands now: who observes it
    // (observationOf) and its computer (runComputerRead, which reads a journal only for a desktop or phone that is up,
    // or a computer held for its owner). A listing behind, cut of other secrets, or built before listings kept the
    // factory's part is built first, once: the page shows that build whether or not its write landed (a run that moved
    // again meanwhile stays behind, for the lister or the next page), so a busy run costs one build a page, never the
    // several a status filter makes below (listNow), which this page has no need of.
    if (url.searchParams.has("scope")) return factoryRunsPage(store, url, { ...filter, ...scopeOf() }, async (rows) => {
      const page = pageCut(serverSecrets(), vd.passingSecrets?.());
      const now = vd.now ?? Date.now;
      const ids = rows.map((row) => row.id);
      const kept = new Map((await store.runs.listings(ids)).map((read) => [read.id, read]));
      const ticks = new Map((await store.live.read(ids)).map((tick) => [tick.runId, tick.updatedAt]));
      const runs: Record<string, unknown>[] = [];
      for (const row of rows) {
        if (res.destroyed) break;
        const read = kept.get(row.id);
        // A run purged since the page's rows were read has no listing to show (Runs.listings).
        if (!read) continue;
        const held = read.listing !== null && !read.behind && builtOfNow(read.listing, page) && keptFactory(read.listing, page) ? read.listing : undefined;
        if (!held) begin();
        const listing = held ?? (await lister.build(row.id, read.listMark, vd)).listing;
        const factory = listing && keptFactory(listing, page);
        if (!listing || !factory) continue;
        const observation = await observationOf(store, factory.observed, liveOf(row, now()), ticks.get(row.id), now);
        const summary = { ...listedItem(listing, origin, row.archivedAt ?? read.agentArchivedAt, page, read.agentName), factory: { ...factory.activity, observation } };
        runs.push({ ...summary, ...(await runComputerRead(store, row.id, summary, { context: ctx, existing: factory.existingComputer })) });
      }
      return runs;
    }, Date.now, wakes && runCut, hooked);
    if (url.searchParams.has("failed_since")) throw failedSinceElsewhere();
    const { limit, offset } = pageOf(url);
    const { status, archived, labels } = runListFilters(url, filter);
    // The page from the runs' rows alone (store/schema.ts RUN_LISTING_COLUMNS): filtered (`status` on the listing's status),
    // ordered and cut to the page in one query, so a list costs the same at ten runs and at thousands, however long their
    // journals. An audit's shadow run is no row of the list (learn/audit.ts): it is read by id, and its cost is its served
    // run's. A run's archive is its own or its agent's.
    const where = { ...(filter.agent !== undefined ? { agentId: filter.agent } : {}), ...(filter.revision !== undefined ? { revisionId: filter.revision } : {}), ...(labels ? { labels } : {}), ...only, archived, ...scopeOf() };
    const started = clock();
    let rows = 0, skippedBeforeFirst = 0, builds = 0;
    let storeMs = 0, recentMs = 0, buildMs = 0, longestBuildMs = 0;
    const spent = () => recentMs + buildMs >= LIST_BUILD_MS;
    const readPage = async (filter: ListedFilter) => {
      const start = clock();
      const page = await store.runs.listed(filter);
      storeMs += clock() - start;
      rows += page.rows.length;
      return page;
    };
    const recentOf = async (row: RunRow) => {
      const start = clock();
      const listing = await lister.recent(row, vd);
      recentMs += clock() - start;
      return listing;
    };
    const build = async (row: RunRow, mark: number) => {
      const start = clock();
      const result = await lister.build(row.id, mark, vd);
      const ms = clock() - start;
      builds++;
      buildMs += ms;
      longestBuildMs = Math.max(longestBuildMs, ms);
      return result;
    };
    // null ends the page before this row. An absent listing (undefined) still consumes the row.
    // A plain cursor counts rows. A status cursor counts matches, so even past the budget we must
    // reach the first match after the offset or the next request would repeat this page.
    const listNow = async (row: RunRow, read: number, progress: number) => {
      const stop = () => res.destroyed || (progress > 0 && spent());
      if (stop()) return null;
      const held = await recentOf(row);
      if (held) return held;
      if (stop()) return null;
      begin();
      // A status page takes one build. A plain page retries a lost write while the run keeps moving.
      for (let mark: number | undefined = read, tries = 1; ; tries++) {
        const { listing, written } = await build(row, mark);
        if (status !== null || !listing || written || tries === LIST_TRIES) return listing;
        const moved = await store.runs.get(row.id);
        if (stop()) return null;
        const recent = moved && (await recentOf(moved));
        if (recent) return recent;
        if ((mark = await store.runs.listMark(row.id)) === undefined) return listing;
        if (stop()) return null;
      }
    };
    const covering = pageCut(serverSecrets(), vd.passingSecrets?.());
    const runs: Record<string, unknown>[] = [];
    const finish = (next_cursor: string | null, early = false) => {
      const ms = clock() - started;
      if (ms > 2_000) console.warn("slow run list " + JSON.stringify({
        ms: Math.round(ms), filtered: Number(status !== null), limit, rows, skipped: skippedBeforeFirst, listed: runs.length,
        builds, buildMs: Math.round(buildMs), longestBuildMs: Math.round(longestBuildMs),
        recentMs: Math.round(recentMs), storeMs: Math.round(storeMs), early: Number(early),
      }));
      return { runs, next_cursor };
    };
    // A status filter: only a run still going whose listing is behind can show another status than its row says (a
    // settled run's list_status is set by the write that settled it, and a current listing's by its build), so the rows
    // the status names are read together with those runs (orStale), in the list's order, and only those are built, once
    // each, as far as the page reaches. A build whose write a newer write beat still shows the run as it read it. What a
    // page costs is its matches and the runs still going ahead of its end, never the scope's whole history, and never a
    // pass over every run still going: the lister's passes write the rest back.
    if (status !== null) {
      // The offset counts matches as their fresh builds say, so it is applied here, not in the read. Each read is the rows
      // after the last one read (ListedFilter.after), never an offset: a build in between moves a row out of the set. With
      // nothing behind, one read of the page's rows answers it, as the plain page does.
      let skipped = 0, scanned = 0;
      const batch = Math.min(offset + limit, STATUS_READ_MOST);
      for (let after: { startedAt: number; id: string } | undefined; ; ) {
        const read = await readPage({ ...where, status, orStale: true, limit: batch, ...(after ? { after } : {}) });
        // A full page with a row past it has a next page. That row may be a run whose fresh build says another status, so
        // the next page can come back short, never one that leaves out a match.
        const full = () => finish(nextCursor(offset + limit, Infinity));
        for (const { row, agentArchivedAt, agentName, listing, listMark, listStatus, behind } of read.rows) {
          if (runs.length === limit) return full();
          scanned++;
          // A row the offset skips is built only when its row may not say its status: an ended or failed run's does.
          if (skipped < offset && listStatus === status && (row.state === "ended" || row.state === "failed")) { skipped++; continue; }
          const kept = listing === null || behind || !builtOfNow(listing, covering)
            ? await listNow(row, listMark, runs.length) : listing;
          if (kept === null) return finish(nextCursor(offset + runs.length, Infinity), true);
          if (!kept || kept.item.status !== status) continue;
          if (skipped < offset) { skipped++; continue; }
          if (runs.length === 0) skippedBeforeFirst = scanned - 1;
          runs.push(listedItem(kept, origin, row.archivedAt ?? agentArchivedAt, covering, agentName));
        }
        const last = read.rows.at(-1)?.row;
        if (!read.more || !last) {
          if (!runs.length) skippedBeforeFirst = scanned;
          return finish(null);
        }
        if (runs.length === limit) return full();
        after = { startedAt: last.startedAt, id: last.id };
      }
    }
    const page = await readPage({ ...where, limit, offset });
    for (const [i, { row, agentArchivedAt, agentName, listing, listMark, behind }] of page.rows.entries()) {
      // One cut of other secrets (a secret saved since, or the server's own keys at another start) is built again too: at most the page's `limit` builds, and each writes
      // its listing back, so the next list finds it current.
      const kept = listing === null || behind || !builtOfNow(listing, covering)
        ? await listNow(row, listMark, i) : listing;
      if (kept === null) return finish(nextCursor(offset + i, Infinity), true);
      if (!kept && runs.length === 0) skippedBeforeFirst++;
      if (kept) runs.push(listedItem(kept, origin, row.archivedAt ?? agentArchivedAt, covering, agentName));
    }
    return finish(nextCursor(offset + limit, offset + limit + (page.more ? 1 : 0)));
  }

  /** GET /runs?status=working&view=light (runslight/1): the runs last listed working, from their rows alone
   *  (Runs.lastWorking), for a host that polls which of its runs still work. Where the full list builds every working run
   *  whose listing is behind, which is nearly all of them while they work, this builds none. */
  async function lightRunsPage(url: URL) {
    if (url.searchParams.has("failed_since")) throw failedSinceElsewhere();
    const taken = new Set(["view", "status", "limit", "cursor", "spend"]);
    const keys = [...url.searchParams.keys()];
    if (url.searchParams.get("view") !== "light" || url.searchParams.get("status") !== "working" || (url.searchParams.has("spend") && url.searchParams.get("spend") !== "true") || keys.some((key) => !taken.has(key)) || new Set(keys).size !== keys.length) {
      throw new ApiError("bad_request", "view is light, with status=working, and takes no other filter but spend=true, limit and cursor; each once");
    }
    const { limit, offset } = pageOf(url);
    const { rows, more } = await store.runs.lastWorking({ ...scopeOf(), limit, offset });
    const spends = url.searchParams.has("spend") ? await workingSpend(store, rows.map((run) => run.id), runCut) : undefined;
    const working = rows.map((run) => ({ run_id: run.id, agent_id: run.agentId, status: "working", state: run.state, cost: { usd: run.costUsd, cap_usd: run.capUsd }, behind: run.behind, held: run.held, ...(run.idlePaused ? { idle_paused: true } : {}), ...(spends && { spend: spends.get(run.id) }) }));
    return { runs: [], working, next_cursor: nextCursor(offset + limit, offset + limit + (more ? 1 : 0)) };
  }

  /** `page` with each run's next wake and missed one (run-wake-view.ts), and how many workers it leads or whose it is
   *  (run-team-view.ts), each read once for them all. */
  async function withWakes<P extends { runs: Record<string, unknown>[] }>(page: P): Promise<P> {
    // needs_person and wake_missed already read the wakes that determined membership.
    const [next, led] = await Promise.all([wakes && !("scope" in page && (page.scope === "needs_person" || page.scope === "wake_missed")) ? runWakesOf(store, page.runs, runCut, hooked) : undefined, teams ? teamsOf(store, page.runs) : undefined]);
    if (!next?.size && !led?.size) return page;
    return { ...page, runs: page.runs.map((run) => ({ ...run, ...next?.get(String(run.run_id)), ...led?.get(String(run.run_id)) })) };
  }

  async function listRuns(req: IncomingMessage, res: ServerResponse, url: URL, id: string) {
    checkRunFilterNames(url, "agent");
    await needAgent(id);
    return send(res, 200, await withWakes(await building((begin) => runsPage(begin, res, url, { agent: id }, linkOrigin(req)))));
  }

  async function listAllRuns(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (url.searchParams.has("view")) return send(res, 200, await lightRunsPage(url));
    checkRunFilterNames(url, "all");
    const agent = url.searchParams.get("agent") ?? undefined;
    const revision = url.searchParams.get("revision") ?? undefined;
    return send(res, 200, await withWakes(await building((begin) => runsPage(begin, res, url, { ...(agent ? { agent } : {}), ...(revision ? { revision } : {}) }, linkOrigin(req), runsOnly(url)))));
  }

  /** How the runs of each of `agentIds` stand (Runs.standing), as an agent's `runs` says it: the numbers, when its newest
   *  run started, and the one run to show (`top`), as the runs list lists it. That run's listing is built when it is behind
   *  or cut of other secrets, and if it then says another status, the runs are read again: another may be the one to show,
   *  and the numbers are of the same moment as it. Each run is built once at most, all within LIST_BUILD_MS: past it, `top`
   *  is left out rather than waited for. */
  async function standingOf(begin: () => void, agentIds: readonly string[], origin: string): Promise<Map<string, Record<string, unknown>>> {
    const vd = viewDepsFor(origin);
    const page = pageCut(serverSecrets(), vd.passingSecrets?.());
    const shown = new Map<string, KeptListing | undefined>();
    const saysOf = (listing: KeptListing | null | undefined) => {
      const item = listing?.item;
      const pending = item?.pending as { kind?: unknown; pause?: unknown } | null | undefined;
      return JSON.stringify([item?.status, pending?.kind, pending?.pause, item && interrupted(item)]);
    };
    let began: number | undefined;
    let standing: Awaited<ReturnType<typeof store.runs.standing>>;
    for (let moved = true; moved; ) {
      moved = false;
      standing = await store.runs.standing(agentIds, scopeOf());
      const tops = [...standing.values()].flatMap(({ top }) => (top === undefined || shown.has(top) ? [] : [top]));
      for (const read of await store.runs.listings(tops)) {
        let listing: KeptListing | undefined = read.listing ?? undefined;
        if (!listing || read.behind || !builtOfNow(listing, page)) {
          const row = read.behind ? await store.runs.get(read.id) : undefined;
          listing = row && (await lister.recent(row, vd));
          if (!listing && (began === undefined || clock() - began < LIST_BUILD_MS)) {
            began ??= clock();
            begin();
            listing = (await lister.build(read.id, read.listMark, vd)).listing;
          }
          if (listing && saysOf(listing) !== saysOf(read.listing)) moved = true;
        }
        shown.set(read.id, listing);
      }
    }
    const out = new Map<string, Record<string, unknown>>();
    for (const agentId of agentIds) {
      const { lastAt, top, ...counts } = standing!.get(agentId) ?? { asks: 0, waiting: 0, working: 0, queued: 0, lastAt: null, top: undefined };
      const listing = top === undefined ? undefined : shown.get(top);
      const { run_id, title, status, pending } = listing ? listedItem(listing, origin, null, page) : {};
      out.set(agentId, { ...counts, last_at: lastAt === null ? null : new Date(lastAt).toISOString(), top: run_id === undefined ? null : { run_id, title, status, pending } });
    }
    return out;
  }

  return { listRuns, listAllRuns, standingOf: (agentIds: readonly string[], origin: string) => building((begin) => standingOf(begin, agentIds, origin)) };
}
