import { commandState, missedCopy } from "./workspace/command-watch.js";
// The run READ routes over the one store (design 2.1): the functions the v2 read routes call to answer a run's files, its
// browser state, its graph and its timeline, over the store instead of a live per-run process. Each answers exactly what the
// route answers today — the same status codes, words and shapes. A run's files are read through the run's Workspace
// (workspace/, not a run directory the server owns); its browser state and its timeline read the run's launch, revision and
// journal. The live halves (a run's open browser viewer, the timeline's live stream) read the runner's live state through
// the store (live/timeline-wake.ts timelineWake) and the viewer handover, which the runner publishes.
import { tookBuild } from "./kept-answers.js";
import { graphFinished } from "@parcha/agentrun-dsl/graph";
import { type InFlight, type TimelineBookings, inFlightOf, toolsInFlight } from "./in-flight.js";
import type { Context } from "@earendil-works/chord/context";
import type { TimelineEvent } from "./timeline/index.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ApiError } from "./errors.js";
import { GRAPH_CACHE_BYTES, PartCache, servedGraphView } from "./graph-served.js";
import { runGraph } from "./graph-view.js";
import { checkedPath, decodedPath } from "./home-path.js";
import { CUT_MS, cutInWorker, CutUnserved } from "./cut-pool.js";
import { fileUnderCut } from "./file-under-cut.js";
import { cutFileText } from "./run-file-cut.js";
import { type RunCut, underCut } from "./run-cut.js";
import { folderUnsavedKey } from "./store/folder-unsaved-mark.js";
import { graphPaused } from "./run-pause-state.js";
import { CANCEL_PHASE_ID, type FolderSyncFailed, usageWordsOf, WITHHELD_SIGN_IN } from "./run-view.js";
import { ChangeClock, type Page, RowLog } from "./rows.js";
import { logLine } from "./log-line.js";
import { cutsAsText, fileEntry, FILE_LIST_CAP, PACK_VIEW, fileListOf, listFiles, RUN_FILE_CUT_MAX, sendFile, type FileView } from "./run-files.js";
import { typeOf } from "./file-types.js";
import { readLaunchBody, type RunLaunch } from "./run-launch.js";
import { costIsBooked } from "./runner/metrics.js";
import { runEntries, runTimeline } from "./store-reads/journal.js";
import type { RunStated } from "./store-view.js";
import { StoreLaunchMissing, type Store } from "./store/index.js";
import { isUnavailable, type Plane, recheckPlane, whyUnavailable } from "./tool-plane.js";
import { isWorkspaceError, type Workspace } from "./workspace/index.js";
import { RECORDINGS } from "./workspace/paths.js";

/** The store slice these reads need. */
export type RunReadsStore = Pick<Store, "runs" | "agents" | "settings">;

/** What the run read routes need beyond the store: the run's Workspace for a server-side read (Mode 1 local, Mode 2 Archil
 *  read, or null when the run has no folder), the environment the plane re-check reads, and the run's open browser viewer
 *  when its runner serves one. The switch wires the server's own. */
export interface RunReadsDeps {
  /** The run's Workspace for a server-side read (not the runner's claim-time openRunWorkspace): null when it has no folder
   *  (an imported run never has one). */
  runWorkspace(store: RunReadsStore, runId: string): Promise<Workspace | null>;
  /** The run's recordings folder on this machine, read-only (run-recordings.ts recordingsWorkspace): null when it recorded
   *  nothing. */
  recordings(store: RunReadsStore, runId: string): Promise<Workspace | null>;
  /** The 410 a read of the run's files answers once a purge of it has begun (agent-delete.ts purgeBegun: its own
   *  tombstone, or its agent's purge mark), or undefined. Unset: no read asks (unlessPurged). */
  gone?(store: RunReadsStore, runId: string): Promise<ApiError | undefined>;
  /** The environment the plane re-check reads (tool-plane.ts recheckPlane): the server's keys as it holds them. */
  readonly env: NodeJS.ProcessEnv;
  /** The run's open live browser viewer, when its runner serves one (its link), or undefined. The runner publishes the
   *  viewer handover to the store; until that lands, the switch leaves this unset and the live branch is never taken. */
  liveViewer?(runId: string): Promise<{ viewer: string } | undefined>;
  /** The run's facts (store-view.ts factsOverStore): its status, kind, revision, times and whether it is withheld, for the
   *  graph, with no word of the run served, so a graph read redacts nothing outside its own cached parts. */
  runFacts(store: RunReadsStore, runId: string): Promise<RunStated | undefined>;
  /** Whether the run's served output is withheld: its browser sign-in can't be read, so nothing it said is shown
   *  (store-view's `unshown`). The graph refuses when it is, as the route did. `seen` is told the launch it was read
   *  from, so a read that needs a fact of the launch reads it once. */
  withheld(store: RunReadsStore, runId: string, seen?: (launch: Pick<RunLaunch, "commandSeconds"> | undefined) => void): Promise<boolean>;
  /** The run's one cut (run-cut.ts runCutValues): the values everything served of it is cut of, its graph's parts among
   *  them, or `unreadable` when it is withheld. */
  cutValues(store: RunReadsStore, runId: string): Promise<RunCut>;
  /** A context for the journal reads (graph, timeline). */
  readonly context: Context;
  /** The server's seal key: a run's census names each file by a MAC under it (run-census.ts fileMac). */
  readonly sealKey: Buffer | undefined;
  /** How long a cut read waits for its file's cut, made in the cut worker (cut-pool.ts), before it is refused 503: CUT_MS
   *  unless a test names less. */
  readonly cutMs?: number;
  /** What makes a cut read's cut: the server's cut worker (cutInWorker) unless a test names another, to see that the read
   *  answers the worker's text and refuses what the worker refuses. */
  readonly cut?: typeof cutInWorker;
  /** The server's log: each list of a run's files says what it cost there. */
  readonly log?: (line: string) => void;
}

/** A run's files, through its Workspace (listRunFiles): every file, path-sorted, cut at the cap. A run with no folder lists
 *  none; a run whose output is withheld refuses (403), as its graph does. The same shape the route answered. With `cut`
 *  `run`, each file also has its `name`: its path under the run's own cut, as a cut read cuts a file's text (redactSecrets
 *  of deps.cutValues' values, read again after the names are cut: underCut), so a run that named a file by a held value
 *  (a cache keyed by a key) can be listed to a model by its names alone. Every file is named, whatever its type: a file a
 *  cut read doesn't answer (audio, an image) is one a grader is told of by its name. A run whose cut is its census's (its
 *  end erased what its caller handed it) names none. Where the run's last save of its folder did not land (its view's
 *  `folder_sync_failed`), the list says so and is not `complete`: asked before the folder is read and once more after,
 *  so a save that fails or lands while it is read never makes a list with files missing read as whole. Its message may
 *  name a file, so with `cut` it is cut as the names are, and left out where they are. */
export async function listRunFiles(store: RunReadsStore, runId: string, deps: RunReadsDeps, cut: string | null = null): Promise<{ run_id: string; note?: string; files: (FileView & { name?: string })[]; complete: boolean; truncated: boolean; folder_sync_failed?: Omit<FolderSyncFailed, "message"> & { message?: string } }> {
  if (cut !== null && cut !== "run") throw new ApiError("bad_request", `cut must be "run", not ${JSON.stringify(cut)}`);
  // Withheld (its browser sign-in this server can't read) refuses its files too, before any is read: a page it saved signed
  // in is what it saw (store-view's `unshown`), as the graph refuses and the base's filesShown did.
  // Only a run whose commands may go on past its turn is asked about them.
  let commands = false;
  if (await deps.withheld(store, runId, (launch) => { commands = launch?.commandSeconds !== undefined; })) throw new ApiError("forbidden", WITHHELD_SIGN_IN);
  // The run's journal is read for it only where a copy that did not land left its mark (store/folder-unsaved-mark.ts).
  const unsaved = async () => ((await store.settings.get(folderUnsavedKey(runId))) === undefined ? undefined : (await deps.runFacts(store, runId))?.folderSyncFailed);
  const before = await unsaved();
  const writing = commands && await commandState(store.settings, runId);
  let lastPack = false, incomplete = false;
  const { files, deep } = await unlessPurged(store, runId, deps, async () => {
    const workspace = await deps.runWorkspace(store, runId);
    // A folder the run made named recordings is not listed: the route's recordings/ is the run's recordings.
    if (!workspace) {
      deps.log?.(logLine("run_files_list", { run: runId, pages: 0, ms: 0 }));
      return { files: [] as FileView[], deep: false };
    }
    const began = performance.now();
    lastPack = workspace.lastPack === true;
    incomplete = workspace.packIncomplete === true;
    const found = await listFiles(workspace, FILE_LIST_CAP, { owned: (name) => name === RECORDINGS });
    deps.log?.(logLine("run_files_list", { run: runId, pages: found.pages, ms: Math.round(performance.now() - began) }));
    return found;
  });
  files.sort((a, b) => a.path.localeCompare(b.path));
  const { files: listed, truncated } = fileListOf(files, deep);
  const pending = writing || (commands && await commandState(store.settings, runId));
  const lost = before ?? await unsaved() ?? (commands ? await missedCopy(store, runId) : undefined);
  const state = (failed: Omit<FolderSyncFailed, "message"> & { message?: string } | undefined) => ({ ...(lastPack ? { note: PACK_VIEW } : {}), complete: !pending && !incomplete && !lastPack && failed === undefined, truncated, ...(failed === undefined ? {} : { folder_sync_failed: failed }) });
  if (cut === null) return { run_id: runId, files: listed, ...state(lost) };
  // Once the run's end erased what its caller handed it (censusDigest), its cut no longer holds those values: its census
  // says where they sat in each file's text, never in a name, so no file is named (a grader counts them, as from a server
  // that doesn't know `cut`).
  const named = await underCut(() => deps.cutValues(store, runId), async (held) => {
    if (held === "unreadable") return undefined;
    if (held.censusDigest !== undefined) return { files: listed, ...state(lost && { reason: lost.reason, at: lost.at, ...(lost.left_out === undefined ? {} : { left_out: lost.left_out }) }) };
    return { files: listed.map((file) => ({ ...file, name: cutFileText(file.path, held.values) })), ...state(lost && { ...lost, message: cutFileText(lost.message, held.values) }) };
  });
  if (named === undefined) throw new ApiError("forbidden", WITHHELD_SIGN_IN);
  return { run_id: runId, ...named };
}


/** One of a run's files, through its Workspace (readRunFile): streamed to `res` as the route streams it, with the route's
 *  path check and its 404 words; a withheld run refuses (403) before anything is streamed. A path under recordings/ is
 *  one of the run's recordings (its recordings folder, beside its Workspace's), never a file the run made. With
 *  `?cut=run`, the file's text under the run's own cut instead (cutRunFile). */
export async function readRunFile(store: RunReadsStore, runId: string, rawPath: string, req: IncomingMessage, res: ServerResponse, url: URL, deps: RunReadsDeps): Promise<void> {
  const cut = url.searchParams.get("cut");
  if (cut !== null && cut !== "run") throw new ApiError("bad_request", `cut must be "run", not ${JSON.stringify(cut)}`);
  if (await deps.withheld(store, runId)) throw new ApiError("forbidden", WITHHELD_SIGN_IN);
  if (res.destroyed) return;
  const rel = checkedPath(decodedPath(rawPath), "the run's own, not a file it wrote");
  const recording = rel.startsWith(`${RECORDINGS}/`) ? rel.slice(RECORDINGS.length + 1) : undefined;
  return unlessPurged(store, runId, deps, async () => {
    if (res.destroyed) return;
    const workspace = await (recording === undefined ? deps.runWorkspace : deps.recordings)(store, runId);
    if (res.destroyed) return;
    if (!workspace) throw new ApiError("not_found", "no such file");
    if (workspace.lastPack) res.setHeader("AgentRun-Files", PACK_VIEW);
    if (cut === "run") return cutRunFile(store, runId, workspace, recording ?? rel, req, res, deps);
    return sendFile(req, res, url, workspace, recording ?? rel, "a tool in the run's box");
  });
}

/** `read` of run `runId`'s files, as a purge of it allows (GREP-3P2): refused with the purge's 410 (deps.gone) when one
 *  began before it, so no folder is asked for on a disk its agent's purge deleted; and when its disk fails under it
 *  (UNAVAILABLE) and a purge began since, as an agent's purge deletes its disk before it writes its runs' tombstones. A
 *  410 is no fault: no Sentry issue. A disk failing with no purge begun, and any other failure, is the read's own. */
export async function unlessPurged<T>(store: RunReadsStore, runId: string, deps: RunReadsDeps, read: () => Promise<T>): Promise<T> {
  const before = await deps.gone?.(store, runId);
  if (before) throw before;
  try {
    return await read();
  } catch (error) {
    if (!isWorkspaceError(error, "UNAVAILABLE")) throw error;
    // The disk's failure stands when the store can't be asked again.
    const since = await deps.gone?.(store, runId).catch(() => undefined);
    throw since ?? error;
  }
}

/** File `rel` of the run's `workspace` as UTF-8 text cut of everything the run's own cut holds (deps.cutValues, the set its
 *  timeline's calls are cut of: the server's keys, the keys a person saved, its secret stores' values, the sign-in refs
 *  the run was handed, and while its launch holds them what its caller handed it: its own model key, tool keys and MCP
 *  credentials), through cutFileText (run-file-cut.ts: redactSecrets over the whole text) in the cut worker
 *  (cut-pool.ts), off this server's event loop and under one deadline for the read (deps.cutMs, CUT_MS): past it, or
 *  when the worker fails, the read is 503
 *  (`unavailable`), never the text uncut. Each value and secret shape is replaced by "[redacted]" in
 *  place, and the text "[redacted]" whole when a value still shows in another form. A long run with no whitespace
 *  (compact JSON) is never blanked for its length. Once an end erased what its caller handed it, the run's census says
 *  where those sat (run-census.ts censusCut): a file still as counted is cut there too, and any other is withheld (403,
 *  WITHHELD_UNCOUNTED). The cut is read again after the text is cut (underCut), so a value saved meanwhile is cut too. An unreadable cut (the run withheld) is 403; a type that isn't text, or bytes that
 *  aren't UTF-8 or hold a NUL, 415; a file over RUN_FILE_CUT_MAX, 413. A Range header is not read: the answer is the
 *  whole file. */
async function cutRunFile(store: RunReadsStore, runId: string, workspace: Workspace, rel: string, req: IncomingMessage, res: ServerResponse, deps: RunReadsDeps): Promise<void> {
  const unreadable = () => new ApiError("system_file_forbidden", "This file was created private by a tool in the run's box: this server cannot read it.", { details: { reason: "unreadable" } });
  const entry = await fileEntry(workspace, rel);
  if (res.destroyed) return;
  if (!entry) throw new ApiError("not_found", "no such file");
  if (entry.unreadable) throw unreadable();
  const type = typeOf(rel);
  if (!cutsAsText(type)) throw new ApiError("unsupported_media_type", `a cut read answers text, and this file is ${type}`);
  if (entry.size > RUN_FILE_CUT_MAX) throw new ApiError("payload_too_large", `a cut read answers a file of at most ${RUN_FILE_CUT_MAX} bytes, and this one is ${entry.size}`);
  // A disk may list a link as an empty file, so an empty one is read too.
  const bytes = await workspace.read(rel, { offset: 0, length: entry.size }).catch((error: unknown) => {
    if (isWorkspaceError(error, "REFUSED")) throw unreadable();
    if (isWorkspaceError(error) && (error.code === "NOT_FOUND" || error.code === "ESCAPE")) throw new ApiError("not_found", "no such file");
    throw error;
  });
  if (res.destroyed) return;
  // The cut is made in the cut worker, off this server's event loop, under one deadline for the whole read: every cut
  // underCut asks for, and every read of the run's cut and census around them. Past it, or when the worker fails, the read
  // is refused 503, never answered uncut, and never answered late.
  const timeMs = deps.cutMs ?? CUT_MS;
  // Counted on the monotonic clock: a wall clock set on or back mid-read moves neither the deadline nor the time left.
  const until = performance.now() + timeMs;
  const unmade = (why: string) => new ApiError("unavailable", `this file's cut was not made (${why}), and it is never served uncut: read it again`);
  const lateRead = `the read did not finish within ${timeMs} ms`;
  const cutText = async (text: string, values: readonly string[], held: readonly (readonly [number, number])[] = []): Promise<string> => {
    // The reader left: its answer is dropped, so no worker is started for it.
    if (res.destroyed) return "";
    // Asked for past the deadline (the read has already been refused): no worker is started for it.
    const left = until - performance.now();
    if (left <= 0) throw unmade(lateRead);
    return (deps.cut ?? cutInWorker)(text, values, Buffer.byteLength(text), held, left).catch((error: unknown) => {
      if (error instanceof CutUnserved) throw unmade(error.message);
      throw error;
    });
  };
  let deadline: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    deadline = setTimeout(() => reject(unmade(lateRead)), timeMs);
  });
  // Once the reader leaves, before the cut is read or while it is, let fileUnderCut settle on a closed result without
  // another store read.
  const readCut = async (): Promise<RunCut> => {
    const cut = res.destroyed ? "unreadable" : await deps.cutValues(store, runId);
    return res.destroyed ? "unreadable" : cut;
  };
  const made = fileUnderCut(store, runId, { rel, bytes }, deps.sealKey, readCut, cutText);
  // Whichever settles first. A read refused at its deadline leaves underCut to finish on its own, its answer dropped.
  const shown = await Promise.race([made, late]).finally(() => clearTimeout(deadline));
  if (res.destroyed) return;
  if ("notText" in shown) throw new ApiError("unsupported_media_type", shown.notText === "not UTF-8" ? "a cut read answers UTF-8 text, and this file's bytes are not" : "a cut read answers text, and this file holds a NUL byte");
  if ("withheld" in shown) throw new ApiError("forbidden", shown.withheld);
  const body = Buffer.from(shown.text);
  res.writeHead(200, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": body.length,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    // The mark that this answer is the cut text: a server that doesn't know `cut` serves the raw bytes, without it.
    "x-agentrun-cut": "run",
  });
  res.end(req.method === "HEAD" ? undefined : body);
}

/** Whether the run's revision grants the browser tool: an agentic revision whose tools name it. */
async function grantsBrowser(store: RunReadsStore, revisionId: string): Promise<boolean> {
  const revision = await store.agents.revision(revisionId);
  const body = revision?.body as { tools?: unknown } | undefined;
  return revision?.kind === "agentic" && Array.isArray(body?.tools) && body.tools.includes("browser");
}

/** A run's browser state (getRunBrowser): `live` with its viewer's link when its runner serves one; else `off` with why
 *  when the run has no browser or its browser is unavailable here now (the kept plane re-checked, as a launch would); else
 *  `none`. The same words and shapes the route answered. */
export async function runBrowserState(store: RunReadsStore, runId: string, deps: RunReadsDeps): Promise<{ state: "live"; viewer: string } | { state: "off"; reason: string } | { state: "none" }> {
  // The run's open viewer first, when its runner serves one (the viewer handover the runner publishes to the store).
  const live = await deps.liveViewer?.(runId);
  if (live) return { state: "live", viewer: live.viewer };
  const run = await store.runs.get(runId);
  if (!run) throw new ApiError("not_found", `There is no run ${runId}.`);
  const launch = await store.runs.launch(runId).then((row) => readLaunchBody(row.body), (error) => (error instanceof StoreLaunchMissing ? undefined : Promise.reject(error)));
  const plane = launch?.plane as Plane | undefined;
  // The run's kept browser plane, or Browserbase where its revision grants the tool and the launch named no plane (a run
  // from before the plane). None means the run has no browser.
  const kept = plane?.browser ?? ((await grantsBrowser(store, run.revisionId)) ? "browserbase" : undefined);
  const browser = kept === undefined ? undefined : recheckPlane({ browser: kept }, deps.env).browser;
  if (browser === undefined || isUnavailable(browser)) return { state: "off", reason: browser === undefined ? "this run's agent has no browser tool" : whyUnavailable(browser) };
  return { state: "none" };
}

/** Every store-path run's graph as served, part by part: one LRU by bytes across runs, as the file path's (runs.ts). */
const graphParts = new PartCache(GRAPH_CACHE_BYTES);

/** A workflow run's graph (getRunGraph): its nodes, decisions and calls, from its journal over the store (graph-view's
 *  runGraph, the store path). An agentic run has none (404, the route's words); a run whose output is withheld is refused
 *  (403 WITHHELD_SIGN_IN), as the route refused it, before anything of it is served. */
export async function runGraphView(store: Store, runId: string, deps: RunReadsDeps): Promise<Record<string, unknown>> {
  // The run's facts, never its served view: the view serves the run's words (its output, its title), each a redaction
  // pass on every read, and the graph needs none of them. Its own parts are redacted once per held set (servedGraphView).
  const facts = await deps.runFacts(store, runId);
  if (!facts) throw new ApiError("not_found", `There is no run ${runId}.`);
  if (facts.kind !== "workflow") throw new ApiError("not_found", `the run ${runId} is an agentic run; only a workflow run has a graph`);
  if (facts.unshown) throw new ApiError("forbidden", WITHHELD_SIGN_IN);
  const revision = await store.agents.revision(facts.revision);
  const workflow = (revision?.body as { workflow?: unknown } | undefined)?.workflow;
  const status = facts.status;
  const ended = graphFinished(status, facts.endedAt);
  const launch = await store.runs.launch(runId).then((row) => readLaunchBody(row.body), (error) => (error instanceof StoreLaunchMissing ? undefined : Promise.reject(error)));
  // The run's model-node cost from its rows once it ended (0 before), as the old graph read it from run.rows: a workflow's
  // usage row is its booking's (store-reads/journal.ts bookedUsage), its model nodes', its `llm` calls' and its paid
  // tools', never its decisions', which the graph sums from their receipts. Its `llm` calls' answers are then all in it
  // (llmRead), never counted again from the node log.
  const rows = ended ? await runTimeline(store, runId, deps.context) : [];
  const booked = ended && costIsBooked(await runEntries(store, runId, deps.context), false);
  // Every field it serves is cut by the run's one cut (graph-served.ts servedGraphView): its nodes, decisions and calls by
  // servedPart, and every other field (its workflow, its structure, any added later) whole.
  const cut = await deps.cutValues(store, runId);
  if (cut === "unreadable") throw new ApiError("forbidden", WITHHELD_SIGN_IN);
  // Requested and applied pause come from the same run snapshot as status. A finish masks both in factsOverStore.
  const paused = graphPaused(facts.pause);
  return servedGraphView(await runGraph({
    run: { id: runId, agent: facts.agentId, revision: facts.revision, status, paused, startedAt: facts.createdAt, endedAt: facts.endedAt },
    ended,
    workflow,
    input: launch?.input ?? {},
    // Its usage row's cost in its own words (a bound with its exact part), for the graph's join; none before it ended or
    // before any request (nothing spent), unknown for a row that says nothing.
    modelCost: ended ? usageWordsOf(rows) : undefined,
    llmRead: booked ? Number.MAX_SAFE_INTEGER : 0,
    store,
    context: deps.context,
  }), cut.values, graphParts);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { const t = setTimeout(resolve, Math.max(0, ms)); t.unref?.(); });

/** A run's served timeline page: the change page (reset/rows/drop/next_after/unchanged/has_more) with the run's status,
 *  state, whether it is final, and its cost as the run view serves it. `cost` is the run's whole Cost object (usd, basis,
 *  cap_usd and the rest, as GET /runs/{id} answers), not a bare number, so the timeline page and the run read agree. */
export interface TimelinePage {
  readonly run_id: string;
  readonly status: string;
  readonly state: string;
  readonly reset: boolean;
  readonly rows: Page["rows"];
  readonly drop: readonly string[];
  readonly next_after: number;
  readonly unchanged: boolean;
  readonly has_more: boolean;
  readonly final: boolean;
  readonly cost: Record<string, unknown> | null;
  /** What the run waits on now (in-flight.ts): each model request sent and not answered, each tool call not returned, from
   *  when it was sent; empty once the run is final. */
  readonly in_flight: readonly InFlight[];
}

/** What the timeline reader needs beyond the store: a context, the run's timeline rows and its view (status/state/cost). */
export interface TimelineDeps {
  readonly context: Context;
  /** The run's timeline rows over the store (store-reads/journal.ts runTimeline); `calls`, each call's whole (TimelineOptions.calls). */
  timelineRows(store: Store, runId: string, context: Context, calls: boolean, bookings?: (read: TimelineBookings) => void): Promise<TimelineEvent[]>;
  /** The run's view (viewOverStore), for its status, state, cost and whether it is final. */
  runView(store: Store, runId: string): Promise<Record<string, unknown> | undefined>;
  /** How often the store is re-read while a page waits (default 1000 ms, the old poll). */
  readonly pollMs?: number;
  /** The model requests a live run has in flight (in-flight.ts modelsInFlight over its journal); read only while it is
   *  not final. None: a page names its tool calls in flight alone. */
  inFlight?(store: Store, runId: string, context: Context, bookings?: TimelineBookings): Promise<InFlight[]>;
  /** About how many characters of rows the runs' logs may keep between reads (default TIMELINE_LOGS_BUDGET). */
  readonly logsBudget?: number;
}

/** About how many characters of rows the timeline reader keeps across its runs' logs: past it, the logs read least
 *  lately go (the one just read always stays), and a reader of one that went gets every row again, with `reset`. */
export const TIMELINE_LOGS_BUDGET = 64 * 1024 * 1024;

/** For a final page with more after it: how many of the pages that follow to cut from the same build (`most`), and who takes
 *  them (`take`), each with the `after` it answers. */
export interface PagesAhead {
  readonly most: number;
  take(pages: readonly { readonly after: number; readonly page: TimelinePage }[]): void;
}

/** The run timeline reader over the store (getTimeline): one RowLog per run, its change numbers stable across this server's
 *  polls (as the old live run's log was across a process's life), synced from the run's journal on each read. `page` is the
 *  old route's page, byte-identical, with the long-poll wait: it returns at once when the page changed, the run is final, or
 *  `waitMs` passed; else it re-reads the journal every `pollMs` until one of those. The route frames the SSE stream around it,
 *  and uses timelineWake to know when to re-read the page.
 *
 *  Not folded in here: the learning row's freshness (the old rowsNow re-read of a learning row approved or retired since) —
 *  the switch/store-view applies it to the rows, as it owns the learning view. */
export function runTimelines(deps: TimelineDeps): { page(store: Store, runId: string, after: number, waitMs: number, limit: number, calls?: boolean, ahead?: PagesAhead): Promise<TimelinePage>; readonly kept: { readonly logs: number; readonly bytes: number } } {
  const clock = new ChangeClock();
  // A `calls` read's rows (each call's arguments and output's head too) are another log of the run's: a cursor is its own.
  // The logs are kept in the order last read, and only to a budget (logsBudget): every run a reader ever followed kept its
  // log for the process's life, so the heap grew with each run read since the start.
  const logs = new Map<string, RowLog>();
  const budget = deps.logsBudget ?? TIMELINE_LOGS_BUDGET;
  let keptBytes = 0;
  const logOf = (key: string): RowLog => {
    const log = logs.get(key) ?? new RowLog(clock);
    logs.delete(key);
    logs.set(key, log);
    return log;
  };
  /** After `key`'s log synced: the logs least lately read go until the rest fit the budget, `key`'s never. */
  const bound = (key: string): void => {
    let bytes = 0;
    for (const log of logs.values()) bytes += log.bytes;
    for (const [other, log] of logs) {
      if (bytes <= budget) break;
      if (other === key) continue;
      bytes -= log.bytes;
      logs.delete(other);
    }
    keptBytes = bytes;
  };
  // One build of a run's rows at a time (each key's): a request whose view was read after the build under way began
  // takes its rows; one whose view was read before it waits for the next build, which begins once that one ends and
  // which every request arriving meanwhile shares. A build reads the run's whole journal and renders every row, so a
  // long run's readers (a console following it, a caller that retries a read it gave up on) each building their own
  // held as many copies of it at once; now at most one is built and one waits per run.
  // A reader whose answer may be kept (kept-answers.ts) is told which build it took, and over which store (tookBuild).
  type Build = { readonly from: number; readonly store: Store; readonly rows: Promise<Awaited<ReturnType<typeof RowLog.prepare>> & { bookings?: TimelineBookings }> };
  const builds = new Map<string, { current?: Build; next?: Promise<Build> }>();
  let ticks = 0;
  const begin = (key: string, flight: { current?: Build; next?: Promise<Build> }, store: Store, runId: string, calls: boolean): Build => {
    let bookings: TimelineBookings | undefined;
    const build: Build = {
      from: ++ticks,
      store,
      rows: deps.timelineRows(store, runId, deps.context, calls, (read) => { bookings = read; }).then(async (rows) => ({
        ...await RowLog.prepare(rows, !logs.has(key)), bookings,
      })).finally(() => {
        if (flight.current !== build) return;
        flight.current = undefined;
        if (!flight.next) builds.delete(key);
      }),
    };
    flight.current = build;
    return build;
  };
  /** The build of the run's rows, begun after `viewed` (the tick its view was read at). */
  const rowsOf = (key: string, store: Store, runId: string, calls: boolean, viewed: number): Build | Promise<Build> => {
    let flight = builds.get(key);
    if (!flight) builds.set(key, (flight = {}));
    const under = flight.current;
    // Between one build's end and the start of the one waiting for it, a reader joins that one: it begins after this
    // reader's view was read, and never beside another.
    if (!under) return flight.next ?? begin(key, flight, store, runId, calls);
    if (under.from > viewed) return under;
    const waiting = flight;
    return (waiting.next ??= under.rows.then(() => undefined, () => undefined).then(() => {
      waiting.next = undefined;
      return begin(key, waiting, store, runId, calls);
    }));
  };
  // One build of a run's view at a time too, for the same reason: it reads the run's journal as the rows do. A request
  // that comes while one is under way waits for the next, which begins once that one ends, so the view it takes was read
  // after it asked, and which every request arriving meanwhile shares. `at`: the tick it was read by (rowsOf's `viewed`),
  // set as the first of them asks for its rows, so they all take the build that one begins.
  type Viewed = { readonly store: Store; readonly view: Record<string, unknown> | undefined; at?: number };
  const views = new WeakMap<Store, Map<string, { current?: Promise<Viewed>; next?: Promise<Viewed> }>>();
  const viewOf = (store: Store, runId: string): Promise<Viewed> => {
    // A store that names no origin stands for itself.
    const of = store.origin ?? store;
    let runs = views.get(of);
    if (!runs) views.set(of, (runs = new Map()));
    const under = runs;
    let flight = under.get(runId);
    if (!flight) under.set(runId, (flight = {}));
    const waiting = flight;
    const start = (): Promise<Viewed> => {
      const current: Promise<Viewed> = deps.runView(store, runId).then((view) => ({ store, view }));
      waiting.current = current;
      const over = () => {
        waiting.current = undefined;
        if (!waiting.next) under.delete(runId);
      };
      current.then(over, over);
      return current;
    };
    if (waiting.next) return waiting.next;
    if (!waiting.current) return start();
    return (waiting.next = waiting.current.then(() => undefined, () => undefined).then(() => {
      waiting.next = undefined;
      return start();
    }));
  };
  const pollMs = deps.pollMs ?? 1_000;

  async function once(store: Store, runId: string, after: number, limit: number, calls: boolean, ahead?: PagesAhead): Promise<TimelinePage | undefined> {
    // The view first, then the rows, never both at once: the journal only grows, so the rows read after the view hold
    // every entry its status was read from. Read together, a message committed between the two reads gave a page that
    // said working before the message row it works on (#2307), or a waiting status with its parked call's row still
    // missing. The rows may run ahead of the status, never behind it.
    const viewed = await viewOf(store, runId);
    const { view } = viewed;
    if (!view) throw new ApiError("not_found", `There is no run ${runId}.`);
    const key = calls ? `${runId}\0calls` : runId;
    const build = await rowsOf(key, store, runId, calls, (viewed.at ??= ++ticks));
    const { rows, apply, bookings } = await build.rows;
    await tookBuild(store, build.store);
    // Plain and calls=whole pages can share a view but build their rows separately.
    if (viewed.store !== build.store) await tookBuild(store, viewed.store);
    // A follower closes a stretch at a question. If cancellation committed between the reads, letting the
    // phase run ahead would consume it at that question. Retry both reads before advancing the cursor:
    // the phase is visible only after the run has committed its irreversible cancellation.
    if (view.status !== "cancelled" && rows.some((row) => row.id === CANCEL_PHASE_ID)) return undefined;
    const status = String(view.status);
    const state = String(view.state);
    // Final when the run is terminal and settled (the view says so with poll_after_ms 0, as the old final did).
    const final = view.poll_after_ms === 0;
    // What it waits on now, while it is live: a request sent or answered is a change, as a row is.
    const waiting = final ? inFlightOf([], []) : inFlightOf(deps.inFlight ? await deps.inFlight(store, runId, deps.context, build.store === store ? bookings : undefined) : [], toolsInFlight(rows));
    // A queued run reads queued whether a runner holds it or not (its first rows not shown yet), so whether one does (the
    // view's claim, true or false: never its renewal) is a change too: a long poll on a queued page ends when a claim
    // lapses or comes back, as a run read would tell. Only while queued, the one status that hides it: the pages of a run
    // that shows add no change at its claim's release, which a page reader (the console, follow) would read as nothing new.
    const held = status === "queued" ? (view.claim ? ":held" : ":unheld") : "";
    // A working run that holds its turn's answer for an attached client (store-view.ts turnHeld) starts to hold after the last
    // row, so that is a change too: its status and state read the same before and after.
    const answered = status === "working" && view.result != null ? ":answered" : "";
    // The log is taken after the last await, so it is synced, paged and bounded in one go: one taken before a read let
    // go meanwhile (bound, for another run) would page a log no later read finds.
    const log = logOf(key);
    // The run's rows as they stand now, then its status and what it waits on: a change to any is one more change the page carries.
    apply(log);
    log.setState(`${status}:${state}${held}${answered}${waiting.key ? `:${waiting.key}` : ""}`);
    const [page, ...following] = log.pages(after, limit, final && ahead ? 1 + ahead.most : 1);
    bound(key);
    // The run's whole Cost object, as GET /runs/{id} serves it (store-view costOfView): the page and the run read send the
    // same shape, so a reader need not read both to price the run.
    const cost = (view.cost as Record<string, unknown> | undefined) ?? null;
    const served = (one: Page): TimelinePage => ({ run_id: runId, status, state, reset: one.reset, rows: one.rows, drop: one.drop, next_after: one.next_after, unchanged: one.unchanged, has_more: one.has_more, final, cost, in_flight: waiting.list });
    let from = page!.next_after;
    if (following.length) ahead!.take(following.map((one) => {
      const next = { after: from, page: served(one) };
      from = one.next_after;
      return next;
    }));
    return served(page!);
  }

  return {
    async page(store, runId, after, waitMs, limit, calls = false, ahead) {
      const deadline = Date.now() + waitMs;
      for (;;) {
        const page = await once(store, runId, after, limit, calls, ahead) ?? await once(store, runId, after, limit, calls, ahead);
        if (!page) throw new ApiError("unavailable", "The run's cancellation is still being recorded. Try again.");
        if (!page.unchanged || page.final || Date.now() >= deadline) return page;
        await sleep(Math.min(pollMs, deadline - Date.now()));
      }
    },
    get kept() {
      return { logs: logs.size, bytes: keptBytes };
    },
  };
}
