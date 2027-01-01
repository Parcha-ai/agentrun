// The runs' listings (store/schema.ts RUN_LISTING_COLUMNS): what a runs list shows of each run, kept on its row so a list
// reads rows alone, whatever the number of runs and however long their journals. Every write that can change a run's view
// moves its row's mark in that write's own transaction (the journal's commits, the row, its commands, its learning), so a
// row whose listing is behind says so. This lister, in the server's process (the one that holds what a view is cut of:
// its secrets, its saved keys, its agents' sign-ins and learning), builds each behind run's listing from its view
// (store-view.ts listingOverStore) and writes it at the mark it read first: a write that lands meanwhile leaves it behind
// again, so it is built once more.
//
// A run no runner holds (parked, waiting on its person, ended) is built at once, so a list reads it as its view does within
// one pass: such runs come first in each pass, ahead of every run a runner holds. A run a runner holds and works on moves on
// every commit: it is built at most once per LISTING_MIN_MS (AGENTRUN_LISTING_MIN_MS), or four times its last build's time
// when that is longer, so a long run's work never turns into a view built per commit; the one built longest ago goes first.
// Its end releases it, so its final listing is never held back. A pass stops once its builds took PASS_MS
// (AGENTRUN_LISTER_PASS_MS), yields to the event loop between builds, and the next starts no sooner than LISTER_IDLE_MS
// or twice the last pass's time: the lister never fills the process by itself, however many runs work at once. Two things outside a run's writes also move its listing: the server's keys (a
// failed run's error names a refused key by them; relist on a key's save, and at a start where they moved since the last
// start that relisted: KEYS_SETTING) and an agent's learning (a learning held for its owner's OK reads as it stands there;
// read for the agents that have such runs, each pass, and at a start for those FOLDERS_SETTING names: only an agent whose
// learning moved since has its held listings relisted). A list that finds a listing behind builds it
// through the lister too (Lister.build), so every build of a held listing hands the lister the folder state it read, and
// a list never builds a run beside another build of it at the same mark: it joins that build, and a pass passes over a run
// a list is building. A working run's last build is a list's too, for as long as a pass would leave the run alone, and never
// longer than LISTING_KEPT_MS (Lister.recent): however often lists are read, one run at work is built no more often.
// A listing goes out of date with no write of its run too: the server's lasting secrets changed since its build, or a
// newer server's item carries a field it lacks (builtOfNow). After start(), and after those secrets change, the passes walk
// the runs for such listings, newest first, archived ones after the others, and build them (renew): behind rows go first,
// one build at a time, and never while a list is building. A pass that tried no behind row goes on with the walk; runs at
// work are behind again and again, so a pass that built some also makes one renewal build after them, once RENEW_EVERY_MS
// passed since the last (one still working through ended runs makes none: that queue ends). The walk's place is kept in
// memory alone: a later start walks again, and what was renewed costs it only its read.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Definition, settingOfDefinition } from "./computer-setting.js";
import { ASK_TOOL } from "./tools.js";
import { heldWait } from "./held-waits.js";
import { harnessTable } from "./harness-table.js";
import { runKeyOf } from "./key-refusal.js";
import { MODEL_KEYS, MODEL_PROVIDER } from "./model.js";
import type { ItemStatus } from "./learning.js";
import { runCutValues } from "./run-cut.js";
import { COMPUTER_HANDOVER_KIND } from "./computer-commands.js";
import { newestRootEntryId, rootEntriesSince } from "./runner/journal-reader.js";
import { KINDS } from "./runner/journal-kinds.js";
import { LIGHT_JOURNAL } from "./store-reads/journal.js";
import type { RunListing, RunRow, Store } from "./store/store.js";
import { LISTING_HELD, LISTING_KEYED } from "./store/schema.js";
import { builtOfNow, LISTING_RETRY_MS, listingOverStore, liveOf, pageCut, type ViewDeps } from "./store-view.js";
import { loopDoing } from "./loop-doing.js";

/** What run `run`'s listing may be shown under after its build (createLister `keepOf`): a digest of every value the run is cut
 *  of but the passing ones (a list cuts those as it serves: listedItem), so one saved since has the list build it again.
 *  Undefined where its cut can't be read, and for a run with a desktop or a phone: its agent can ask its person there, and
 *  its row does not say so. */
export async function listingKeepOf(store: Store, run: RunRow, deps: ViewDeps): Promise<string | undefined> {
  const [launch, revision] = await Promise.all([store.runs.launch(run.id), store.agents.revision(run.revisionId)]);
  const computer = (launch.body as { computer?: { kind?: string } } | null)?.computer ?? settingOfDefinition((revision?.body ?? {}) as Definition)?.computer;
  if (computer?.kind === "desktop" || computer?.kind === "phone") return undefined;
  const cut = await runCutValues(deps, store, run.id);
  if (cut === "unreadable") return undefined;
  const passing = new Set(deps.passingSecrets?.());
  return createHash("sha256").update(JSON.stringify([...new Set(cut.values)].filter((value) => !passing.has(value)).sort())).digest("hex");
}

/** What a run writes to its journal when its status may change while its row still reads running: its job's end, kept before
 *  its look-back; an ask of its person and its answer; a park at its cap, or a turn that ended at it, and a raise; a pause. */
const STATUS_KINDS: ReadonlySet<string> = new Set([KINDS.jobEnd, KINDS.end, KINDS.turnEnd, KINDS.ask, KINDS.answer, KINDS.personAsked, KINDS.handover, COMPUTER_HANDOVER_KIND, KINDS.budget, KINDS.raise, KINDS.turnFigure, KINDS.pause, KINDS.pausePending, KINDS.resume]);

/** Most rows one read of a pass reads. */
const PASS_ROWS = 32;
/** Most rows one read of the renewal walk reads. */
const RENEW_ROWS = 8;
/** The settings row holding what a failed run's error words read outside its run (the server's secrets, and the key each
 *  harness's route names by the server's settings and keys) as the last start that relisted them read it (keysOf). A
 *  start that reads the same rebuilds none of them: on a store of many failed runs, each start's (a crash loop's too)
 *  would otherwise build every one's view again, each a read on the store's pool. */
export const KEYS_SETTING = "run_listing_keys";
/** The fixed label keysOf's HMAC starts with. */
const KEYS_LABEL = "agentrun run listing keys v2";
/** A provider no model key row names: every such provider's route names the same key (key-refusal.ts runKeyOf). */
const OTHER_PROVIDER = "other";

/** What a failed run's error words read outside its run, as an HMAC under the server's seal key, which never lands in the
 *  store: the row holds no value, nor a plain hash a short secret could be found from offline (seal-key.ts keeps its own
 *  fingerprint so). Undefined with no seal key: every start then relists, as it did before this row.
 *  The words (run-cut.ts runErrorWordsOf) read the server's secrets, and the environment only through the key a refusal
 *  names: runKeyOf of the run's harness and model. So the fingerprint is that key for each harness this server knows (and
 *  none, the default) by each provider a model key row names, any other provider, and no model (the host's default),
 *  never the environment itself: a variable no word reads (each pod's HOSTNAME, a deploy's own) moves nothing. */
function keysOf(deps: ViewDeps): string | undefined {
  if (!deps.sealKey) return undefined;
  const env = (deps.keyEnv ?? (() => process.env))();
  const harnesses = [undefined, ...Object.keys(harnessTable(env)).sort()];
  const models = [undefined, ...[...new Set([...MODEL_KEYS.map((row) => row.id), MODEL_PROVIDER, OTHER_PROVIDER])].sort().map((provider) => `${provider}/model`)];
  const named = harnesses.map((harness) => [harness ?? null, models.map((model) => runKeyOf(env, harness, model) ?? null)]);
  return createHmac("sha256", deps.sealKey).update(`${KEYS_LABEL}\0`).update(JSON.stringify([...new Set(deps.serverSecrets())].sort())).update("\0").update(JSON.stringify(named)).digest("hex");
}

/** The settings row holding, for each agent with a listing that read a learning held for its owner's OK (LISTING_HELD),
 *  the fingerprint of its learning's statuses (foldersOf) that each such listing not behind was built over. A start
 *  relists the held listings of an agent whose statuses read otherwise now, and of every agent when the row is missing or
 *  unreadable: a start where no learning moved builds none of them. */
export const FOLDERS_SETTING = "run_listing_folders";

/** The fingerprint of an agent's learning statuses as a listing reads them (store-view.ts currentLearning): each workflow
 *  file's status, in file order. Workflow names and statuses only, no secret. Null when they could not be read: such an
 *  agent is relisted at every start. */
function foldersOf(statuses: ReadonlyMap<string, ItemStatus> | undefined): string | null {
  if (statuses === undefined) return null;
  const entries = [...statuses].map(([file, { status }]) => [file, status]).sort(([a], [b]) => (a! < b! ? -1 : a! > b! ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

/** FOLDERS_SETTING's row as a map, or undefined when there is none or it is not one this server wrote. */
function savedFolders(row: unknown): Map<string, string | null> | undefined {
  if (typeof row !== "object" || row === null || Array.isArray(row)) return undefined;
  const entries = Object.entries(row);
  return entries.every(([, value]) => value === null || typeof value === "string") ? new Map(entries as [string, string | null][]) : undefined;
}

/** How often an idle lister looks again (ms), and the least time between two passes. */
export const LISTER_IDLE_MS = 400;
/** The least time between two builds of one run a runner holds (ms), unless AGENTRUN_LISTING_MIN_MS says. */
export const LISTING_MIN_MS = 2_000;
/** The least time since the last renewal build before a pass that built runs at work makes one more (ms). */
const RENEW_EVERY_MS = LISTING_MIN_MS;
/** The oldest a working run's last build may be when a list shows it (ms). Four times a long run's build can be more, and a
 *  person reading the list follows its cost: past this, the list builds the run again. */
export const LISTING_KEPT_MS = 10_000;
/** The most working runs whose last build is kept for lists. */
const KEPT_RUNS = 1_000;
/** The build time after which a pass stops (ms), unless AGENTRUN_LISTER_PASS_MS says. */
export const PASS_MS = 50;

/** AGENTRUN_LISTING_MIN_MS and AGENTRUN_LISTER_PASS_MS as ms (the defaults when unset), or the words of the one that is no
 *  number of ms, 0 or more. */
export function listerTimesOf(env: NodeJS.ProcessEnv): { minMs: number; passMs: number } | string {
  const read = (name: string, fallback: number): number | string => {
    const given = env[name];
    if (given === undefined || given === "") return fallback;
    const ms = Number(given);
    return Number.isFinite(ms) && ms >= 0 ? ms : `${name} is a number of milliseconds, 0 or more`;
  };
  const minMs = read("AGENTRUN_LISTING_MIN_MS", LISTING_MIN_MS);
  const passMs = read("AGENTRUN_LISTER_PASS_MS", PASS_MS);
  if (typeof minMs === "string") return minMs;
  if (typeof passMs === "string") return passMs;
  return { minMs, passMs };
}

export interface Lister {
  /** Starts its own passes: the first at once, then one each idle time (none with an idle time of Infinity). From here its
   *  passes also renew out-of-date listings (builtOfNow). */
  start(): void;
  /** A list request is building listings, until the returned function is called: no renewal build starts meanwhile,
   *  between that request's builds either. */
  listBuilding(): () => void;
  /** Builds at the given mark, joining a build of the same run and mark. A changed mark defeats the write. A held
   *  listing whose folder still needs enrollment or invalidation can answer the list before it can be kept. */
  build(runId: string, mark: number, deps: ViewDeps): Promise<{ listing: RunListing | undefined; written: boolean }>;
  /** The last build of run `row`, a run at work, when a list may still show it: built here less than its rebuild time ago
   *  (LISTING_MIN_MS, or four times its build; at most LISTING_KEPT_MS), and nothing but its work moved since. A build under
   *  way is waited for. Undefined, so the list builds it now, when a runner does not hold it (it ended, stopped, failed or
   *  parked), when it waits on its person (its row's summary: heldWait), when its journal says its job ended or asks its person, when a stop or a cancel is asked, when any secret
   *  it is cut of changed, and for a run `keepOf` keeps none of. */
  recent(row: RunRow, deps: ViewDeps): Promise<RunListing | undefined>;
  /** Resolves once a pass finds nothing it may build now: every run's listing is current, but for a held run built within
   *  its rebuild time (and, once started, the renewal walk has ended or a list is building). For tests and benchmarks; the
   *  server never waits on it. */
  settled(): Promise<void>;
  /** The server's keys or settings changed: every failed run's listing (its error words) is marked behind before this
   *  resolves, so the next list builds it again. */
  keysChanged(): Promise<void>;
  /** A person changed agent `agentId`'s learning (a workflow approved, retired or restored): each of its runs
   *  whose listing read a workflow held for the owner's OK is marked behind before this resolves, so the next list says what
   *  the folder says now. A change made outside the server is read by the next pass. */
  learningChanged(agentId: string): Promise<void>;
  /** Stops after the pass under way. */
  stop(): Promise<void>;
}

/** The lister over `store`, its passes not started (Lister.start): a list may build through it before they are. */
export function createLister(
  store: Store,
  depsOf: () => ViewDeps,
  options: {
    readonly log?: (line: string, error: Error) => void;
    /** Told once per start, after its first pass marked rows: whether it relisted the failed runs' listings (`keyed`:
     *  KEYS_SETTING moved, or the server has no seal key) and how many rows it marked behind (`marked`, held runs' too).
     *  A boolean and a count, never a value. */
    readonly relisted?: (fields: { keyed: boolean; marked: number }) => void;
    /** Told when a renewal walk that built something reaches the oldest run: how many entries it read and how many it
     *  built. */
    readonly renewed?: (fields: { read: number; built: number }) => void;
    readonly now?: () => number;
    readonly idleMs?: number;
    /** The least time between two builds of one run a runner holds (LISTING_MIN_MS). */
    readonly minMs?: number;
    /** The build time after which a pass stops (PASS_MS). */
    readonly passMs?: number;
    /** What a run's last build may be shown under later: a digest of the values the run is cut of (listingKeepOf), or
     *  undefined where a list must build the run each time. Without it no build is kept for a list. */
    readonly keepOf?: (run: RunRow, deps: ViewDeps) => Promise<string | undefined>;
  } = {},
): Lister {
  const now = options.now ?? Date.now;
  /** Infinity: no pass of its own, only those settled() asks for. */
  const idleMs = options.idleMs ?? LISTER_IDLE_MS;
  const minMs = options.minMs ?? LISTING_MIN_MS;
  const passMs = options.passMs ?? PASS_MS;
  let closing = false;
  let timer: NodeJS.Timeout | undefined;
  let pass: Promise<number> = Promise.resolve(0);
  /** A held run's last build: when, how long it took, and what a list may show of it (`keep`: options.keepOf, and `tip`: its
   *  root's newest entry, both read before it). */
  const built = new Map<string, { at: number; ms: number; listing: RunListing; keep: string | undefined; tip: number }>();
  /** The least time between two builds of a held run whose last one took `ms`. */
  const restOf = (ms: number): number => Math.max(minMs, 4 * ms);
  /** The agents with a run whose learning holds items for the owner's OK, with their folder's statuses as last read (for an
   *  agent first met in a build, as that build read them). */
  type Statuses = ReadonlyMap<string, ItemStatus> | undefined;
  const folders = new Map<string, Statuses>();
  /** When each run whose view failed to build last failed. */
  const failed = new Map<string, number>();
  /** The first pass marks behind each listing that read outside its run what moved while no server ran: the keys
   *  (KEYS_SETTING) and each agent's learning (FOLDERS_SETTING). */
  let relistKeys = true;
  const say = (what: string, error: unknown) => options.log?.(what, error instanceof Error ? error : new Error(String(error)));
  type Scope = Parameters<Store["runs"]["relist"]>[0];
  type Fingerprint = { name: string; value: string | Record<string, string | null> };
  let cacheWrites = Promise.resolve();
  const background = AsyncLocalStorage.snapshot();
  const queued = new Map<string, Promise<void>>();
  /** One pending move per scope, in addition to any move already in flight. A later event cannot join a write that
   *  may already have landed. The running move takes the current observation when it starts. */
  function queueMove(scope: string, run: () => Promise<void>): Promise<void> {
    const pending = queued.get(scope);
    if (pending) return pending;
    const done = cacheWrites.then(() => {
      queued.delete(scope);
      return background(run);
    });
    queued.set(scope, done);
    cacheWrites = done.catch(() => undefined);
    return done;
  }

  /** The only external cache writer. A changed fingerprint is acknowledged after its relist. Enrollment can add a
   *  missing fingerprint before a first held listing is published. */
  async function moveCache(event: "relist" | "enroll", scopes: readonly Scope[], save?: Fingerprint): Promise<number> {
    if (event === "relist" && save && scopes.length === 0) throw new Error("a moved listing fingerprint requires a relist");
    let marked = 0;
    for (const scope of scopes) marked += await store.runs.relist(scope);
    if (save) await store.settings.put(save.name, save.value);
    return marked;
  }

  const keyed = { flags: LISTING_KEYED };
  const heldFor = (agentId: string): Scope => ({ flags: LISTING_HELD, agentId });
  const relist = (scope: Scope): Promise<void> => queueMove(`relist:${scope.flags}:${scope.agentId ?? ""}`, async () => { await moveCache("relist", [scope]); });
  const heldWrites = new Map<string, number>();
  const movingFolders = new Set<string>();

  /** The build of each run under way, with the mark it builds at. */
  type Built = { listing: Awaited<ReturnType<typeof listingOverStore>>; written: boolean; deferred?: Promise<void> };
  const building = new Map<string, { mark: number; done: Promise<Built> }>();
  /** Lister.build: a list's build of a run's listing, or a pass's. A build asked for at the mark of the one under way is
   *  that build, so a list and a pass never build one run at once, each holding the loop as long; one at another mark
   *  starts once it ends. A pass passes over a run whose build is under way (buildRow), so it never waits on a list. */
  function build(id: string, mark: number, deps: ViewDeps): Promise<Built> {
    const under = building.get(id);
    if (under?.mark === mark) return under.done;
    const done = (under ? under.done.then(() => undefined, () => undefined) : Promise.resolve()).then(() => buildTimed(id, mark, deps));
    const entry = { mark, done };
    building.set(id, entry);
    const over = () => void (building.get(id) === entry && building.delete(id));
    done.then(over, over);
    return done;
  }

  /** One build, and its time noted for the next (built): a list's counts as a pass's does. */
  async function buildTimed(id: string, mark: number, deps: ViewDeps): Promise<Built> {
    // Read before the build, so a value saved while it builds reads as a change.
    const { held, keep, tip } = await loopDoing.around(`listing ${id}`, async () => {
      const row = await store.runs.get(id);
      const held = row !== undefined && liveOf(row, now());
      if (!held || !options.keepOf) return { held, keep: undefined, tip: 0 };
      const tip = await newestRootEntryId(store.readJournal(id, LIGHT_JOURNAL), BACKGROUND_CONTEXT).catch(() => undefined);
      return { held, keep: tip === undefined ? undefined : await options.keepOf(row, deps).catch(() => undefined), tip: tip ?? 0 };
    });
    const start = now();
    const result = await buildOnce(id, mark, deps);
    built.delete(id);
    if (held && result.listing) {
      built.set(id, { at: now(), ms: now() - start, listing: result.listing, keep: result.listing.questionInFlight ? undefined : keep, tip });
      if (built.size > KEPT_RUNS) built.delete(built.keys().next().value!);
    }
    return result;
  }

  /** Lister.recent. */
  async function recent(row: RunRow, deps: ViewDeps): Promise<RunListing | undefined> {
    if (!options.keepOf || row.state !== "running" || !liveOf(row, now()) || heldWait(row)) return undefined;
    await building.get(row.id)?.done.catch(() => undefined);
    const last = built.get(row.id);
    if (last?.keep === undefined || last.listing.status !== "working" || last.listing.item.kind !== "agentic") return undefined;
    if (now() - last.at >= Math.min(restOf(last.ms), LISTING_KEPT_MS)) return undefined;
    if (!builtOfNow(last.listing, pageCut(deps.serverSecrets(), deps.passingSecrets?.()))) return undefined;
    // A person's stop or cancel shows from its request on, before the runner takes it.
    const commands = await store.commands(row.id, 0);
    if (commands.some((command) => command.refused === null && (command.kind === "cancel" || (command.kind === "stop" && command.takenAt === null)))) return undefined;
    // Its status can change in its journal alone (STATUS_KINDS). More written since than one page is built again.
    const since = await rootEntriesSince(store.readJournal(row.id, LIGHT_JOURNAL), last.tip, BACKGROUND_CONTEXT).catch(() => undefined);
    if (!since) return undefined;
    for (const entry of since) {
      if (STATUS_KINDS.has(entry.kind)) return undefined;
      // A pi turn can settle on a question before the runner writes personAsked. A result already present
      // at build time prevented reuse above. A new one invalidates the working listing here.
      const result = entry.kind === "pi.tool-result" ? entry.model?.[0] : undefined;
      if (result?.role === "toolResult" && result.toolName === ASK_TOOL && !result.isError) return undefined;
    }
    return (await options.keepOf(row, deps).catch(() => undefined)) === last.keep ? last.listing : undefined;
  }

  /** One build of run `id`'s listing at `mark` (Lister.build). */
  async function buildOnce(id: string, mark: number, deps: ViewDeps): Promise<Built> {
    // The folder statuses this build read, by agent: the baseline a later pass compares against, never a read made after
    // it, which a person's approval landing before this listing's write would already hold.
    const read = new Map<string, Statuses>();
    const statuses = deps.statuses;
    const buildDeps: ViewDeps = statuses ? { ...deps, statuses: async (agentId) => { const seen = await statuses(agentId); if (!read.has(agentId)) read.set(agentId, seen); return seen; } } : deps;
    // Under way while it builds, for a stall's line (loop-doing.ts). Its renderings over the run's journal yield to the
    // loop as they go (timeline.ts timelineOfYielding), so a long run's build costs its own time, never one long hold.
    const listing = await loopDoing.around(`listing ${id}`, () => listingOverStore(store, id, buildDeps));
    if (!listing) return { listing, written: false };
    if (!(listing.flags & LISTING_HELD) || !statuses) return { listing, written: await store.runs.putListing(id, mark, listing) };
    const agentId = String(listing.item.agent_id);
    if (!folders.has(agentId)) {
      // The request may serve its build, but a restart must know which agent to relist before it can be kept.
      const started = startCache(depsOf());
      const deferred = queueMove(`enroll:${agentId}`, async () => {
        await started;
        if (folders.has(agentId)) return;
        const saved = savedFolders(await store.settings.get(FOLDERS_SETTING));
        const seen = read.get(agentId);
        if (saved && !saved.has(agentId)) {
          await moveCache("enroll", [], { name: FOLDERS_SETTING, value: { ...Object.fromEntries(saved), [agentId]: foldersOf(seen) } });
        }
        folders.set(agentId, seen);
      });
      return { listing, written: false, deferred };
    }
    if (movingFolders.has(agentId)) return { listing, written: false, deferred: cacheWrites };
    const seen = read.get(agentId);
    const latest = folders.get(agentId);
    if (seen !== latest && foldersOf(seen) !== foldersOf(latest)) {
      return { listing, written: false, deferred: observeFolder(agentId, deps) };
    }
    heldWrites.set(agentId, (heldWrites.get(agentId) ?? 0) + 1);
    try {
      const written = await store.runs.putListing(id, mark, listing);
      // An action's relist may have missed a row that had no held listing until this CAS landed.
      if (written && foldersOf(await statuses(agentId)) !== foldersOf(seen)) {
        return { listing, written, deferred: relist(heldFor(agentId)) };
      }
      return { listing, written };
    } finally {
      const left = (heldWrites.get(agentId) ?? 1) - 1;
      if (left === 0) heldWrites.delete(agentId);
      else heldWrites.set(agentId, left);
    }
  }

  /** The rows the start's relist marked behind. */
  let startMarked = 0;
  const marked = (count: number): void => void (startMarked += count);
  /** Read the restart fingerprints before any held listing is enrolled for this lister. */
  async function startFolders(deps: ViewDeps): Promise<void> {
    const statuses = deps.statuses;
    const saved = statuses ? savedFolders(await store.settings.get(FOLDERS_SETTING)) : undefined;
    const scopes: Scope[] = saved ? [] : [{ flags: LISTING_HELD }];
    const reads = new Map<string, Statuses>();
    const prints = new Map<string, string | null>();
    if (statuses) for (const agentId of saved?.keys() ?? []) {
      const read = await statuses(agentId);
      const print = foldersOf(read);
      reads.set(agentId, read);
      prints.set(agentId, print);
      if (print === null || saved?.get(agentId) !== print) scopes.push(heldFor(agentId));
    }
    const changed = !saved || [...prints].some(([agentId, print]) => saved.get(agentId) !== print);
    marked(await moveCache("relist", scopes, statuses && changed ? { name: FOLDERS_SETTING, value: Object.fromEntries(prints) } : undefined));
    for (const [agentId, read] of reads) folders.set(agentId, read);
  }

  function startCache(deps: ViewDeps): Promise<void> {
    if (!relistKeys) return Promise.resolve();
    return queueMove("start", async () => {
      if (!relistKeys) return;
      startMarked = 0;
      const keys = keysOf(deps);
      const moved = keys === undefined || (await store.settings.get(KEYS_SETTING)) !== keys;
      if (moved) marked(await moveCache("relist", [keyed], keys === undefined ? undefined : { name: KEYS_SETTING, value: keys }));
      await startFolders(deps);
      relistKeys = false;
      options.relisted?.({ keyed: moved, marked: startMarked });
    });
  }

  function observeFolder(agentId: string, deps: ViewDeps): Promise<void> {
    return queueMove(`observe:${agentId}`, async () => {
      const statuses = await deps.statuses?.(agentId);
      if (statuses === folders.get(agentId) || heldWrites.has(agentId)) return;
      // A build already writing can still publish the old observation. Keep the old fingerprint until its CAS and
      // recheck finish. New builds may serve during this move without publishing a competing kept row.
      movingFolders.add(agentId);
      try {
        const saved = deps.statuses ? savedFolders(await store.settings.get(FOLDERS_SETTING)) : undefined;
        const print = foldersOf(statuses);
        const save = saved && saved.get(agentId) !== print
          ? { name: FOLDERS_SETTING, value: { ...Object.fromEntries(saved), [agentId]: print } } : undefined;
        await moveCache("relist", [heldFor(agentId)], save);
        folders.set(agentId, statuses);
      } finally {
        movingFolders.delete(agentId);
      }
    });
  }

  /** Whether start() was called: only then do passes renew. */
  let renewing = false;
  /** The list requests and list builds under way. */
  let lists = 0;
  function listBuilding(): () => void {
    lists++;
    let ended = false;
    return () => {
      if (!ended) lists--;
      ended = true;
    };
  }
  /** The renewal walk for the lasting secrets `secrets` digests: the part it is in, the last row it passed, what it read
   *  and built, and the run whose build it asked again (renew). */
  let walk: { readonly secrets: string; archived: boolean; after?: { startedAt: number; id: string }; done: boolean; read: number; built: number; again?: string } | undefined;
  const lastingOf = (deps: ViewDeps): string => {
    const passing = new Set(deps.passingSecrets?.());
    return createHash("sha256").update(JSON.stringify([...new Set(deps.serverSecrets())].filter((value) => !passing.has(value)).sort())).digest("hex");
  };
  const turnOfLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
  /** When the last renewal build ended. */
  let renewedAt = -Infinity;

  /** One pass's part of the renewal walk: from where the last one stopped, builds each listing builtOfNow refuses (a behind
   *  row is left to the passes' own order), until its builds or its whole time took passMs, a list is building, or the
   *  oldest run is passed. Lasting secrets other than the walk's start it again from the newest. `afterBuilds`: the pass
   *  built behind rows already, so it yields first and makes one build at most. The reads it made. */
  async function renew(deps: ViewDeps, afterBuilds: boolean): Promise<number> {
    const secrets = lastingOf(deps);
    if (walk?.secrets !== secrets) walk = { secrets, archived: false, done: false, read: 0, built: 0 };
    const began = now();
    let reads = 0;
    let spent = 0;
    let tried = false;
    const most = afterBuilds ? 1 : Infinity;
    let builds = 0;
    while (!walk.done && !closing && lists === 0) {
      const { rows, more } = await store.runs.listed({ archived: walk.archived, limit: RENEW_ROWS, ...(walk.after ? { after: walk.after } : {}) });
      reads++;
      for (const { row, listing, listMark, behind } of rows) {
        if (!behind && listing && !builtOfNow(listing, pageCut(deps.serverSecrets(), deps.passingSecrets?.()))) {
          if (builds === most || (tried && spent >= passMs)) return reads;
          if (tried || afterBuilds) await turnOfLoop();
          if (closing || lists > 0) return reads;
          tried = true;
          builds++;
          const start = now();
          try {
            const result = await build(row.id, listMark, deps);
            await result.deferred;
            renewedAt = now();
            // A held listing whose agent was not enrolled yet is served, not written: it is built once more.
            if (!result.written && result.deferred && walk.again !== row.id) {
              walk.again = row.id;
              return reads;
            }
            if (result.listing) walk.built++;
          } catch (error) {
            renewedAt = now();
            say("run_listing_unbuilt", error);
          }
          spent += now() - start;
        }
        walk.read++;
        walk.after = { startedAt: row.startedAt, id: row.id };
      }
      if (!more) {
        if (!walk.archived) {
          walk.archived = true;
          delete walk.after;
        } else {
          walk.done = true;
          if (walk.built > 0) options.renewed?.({ read: walk.read, built: walk.built });
        }
      }
      if (walk.done || now() - began >= passMs) break;
      await turnOfLoop();
    }
    return reads;
  }

  /** One pass: what moved outside the runs' writes, then each behind row this pass may build, then the renewal walk: a part
   *  of it when the pass tried no row, one build of it when it built runs at work and the last is RENEW_EVERY_MS old. The
   *  rows it built, plus the walk's reads. */
  async function once(): Promise<number> {
    const deps = depsOf();
    await startCache(deps);
    for (const agentId of folders.keys()) await observeFolder(agentId, deps);
    // The rows no runner holds first, PASS_ROWS at a time in the store's order (Runs.behind), so a run that ended is built
    // ahead of every run still working; then the rows a runner holds, read whole (no more than the runs working now), the
    // one built longest ago first, so when the budget leaves rows for the next pass each working run waits its turn and
    // none is passed over pass after pass. The pass stops once its builds took passMs. A row passed over (a held run built
    // within its rebuild time, a run whose view failed to build and waits for its retry, one written meanwhile) stays
    // behind, so each read starts after every row passed over so far: such rows never hold up the rows after them.
    let count = 0;
    let passed = 0;
    let spent = 0;
    /** Whether this pass tried a build: each pass tries one, whatever its budget (0 included). */
    let tried = false;
    /** Whether it tried the build of a run a runner holds. */
    let atWork = false;
    const working: { id: string; mark: number }[] = [];
    /** Builds row `id` at `mark` unless this pass's budget is spent: false once it is. */
    const buildRow = async (id: string, mark: number, held: boolean): Promise<boolean> => {
      if (closing || (tried && spent >= passMs)) return false;
      const last = built.get(id);
      // A run a list is building now is passed over: its row stays behind if that build's write misses, for the next pass.
      if (building.has(id) || (held && last && now() - last.at < restOf(last.ms)) || (failed.get(id) ?? -Infinity) > now() - LISTING_RETRY_MS) {
        passed++;
        return true;
      }
      // Each build after the first waits its turn on the event loop: requests that came in meanwhile are served first.
      if (tried) await new Promise<void>((resolve) => setImmediate(resolve));
      if (closing) return false;
      tried = true;
      atWork ||= held;
      const start = now();
      let listing: RunListing | undefined;
      let written: boolean;
      try {
        const result = await build(id, mark, deps);
        ({ listing, written } = result);
        await result.deferred;
        failed.delete(id);
      } catch (error) {
        failed.set(id, now());
        spent += now() - start;
        say("run_listing_unbuilt", error);
        passed++;
        return true;
      }
      spent += now() - start;
      if (!written) passed++;
      if (!listing) return true;
      count++;
      return true;
    };
    for (;;) {
      const rows = await store.runs.behind({ limit: PASS_ROWS, offset: passed + working.length });
      for (const { id, mark, held } of rows) {
        if (held) working.push({ id, mark });
        else if (!(await buildRow(id, mark, false))) return count;
      }
      if (rows.length < PASS_ROWS) break;
    }
    const lastBuilt = (id: string): number => built.get(id)?.at ?? -Infinity;
    working.sort((a, b) => lastBuilt(a.id) - lastBuilt(b.id));
    for (const { id, mark } of working) if (!(await buildRow(id, mark, true))) break;
    if (!renewing || (tried && !(atWork && now() - renewedAt >= RENEW_EVERY_MS))) return count;
    return count + (await renew(deps, tried));
  }

  /** A pass after the one under way: one at a time, whoever asks. */
  const turn = (): Promise<number> => (pass = pass.then(() => (closing ? 0 : once())).catch((error: unknown) => (say("run_listing_unbuilt", error), 0)));
  /** The next pass after `delay`, and the one after it no sooner than idleMs, nor than twice the time this one took. */
  function next(delay: number): void {
    if (closing || !Number.isFinite(idleMs)) return;
    timer = setTimeout(() => {
      const start = now();
      void turn().then(() => next(Math.max(idleMs, 2 * (now() - start))));
    }, delay);
    timer.unref();
  }

  return {
    start() {
      renewing = true;
      next(0);
    },
    listBuilding,
    build(runId, mark, deps) {
      const end = listBuilding();
      const done = build(runId, mark, deps);
      done.then(end, end);
      return done;
    },
    recent,
    async settled() {
      while ((await turn()) > 0);
    },
    keysChanged: () => relist(keyed),
    learningChanged: (agentId) => relist(heldFor(agentId)),
    async stop() {
      closing = true;
      clearTimeout(timer);
      await pass;
      await Promise.allSettled([...building.values()].map(({ done }) => done));
      await cacheWrites;
    },
  };
}
