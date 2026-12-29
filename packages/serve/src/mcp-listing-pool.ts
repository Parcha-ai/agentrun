// An MCP listing's check (mcp-listing-check.ts heldIn) off the request path, in a WorkerPool (worker-pool.ts) of its own:
// one worker thread (mcp-listing-worker.ts), kept for the next listing, that checks one listing at a time, so listings
// never take the workers that cut run files, check held files or parse feeds (each pool has its own). A listing whose
// check is estimated at a few milliseconds never comes here (mcp-probe.ts unechoedOff checks it inline).
//
// Checks come in two kinds by their estimate (mcp-probe.ts LIGHT_CHECK_MS): light ones, which the worker takes ahead of
// heavy ones, and heavy ones. Within each kind the worker is shared by every account and workspace (workspace-scope.ts
// accountNow and workspaceNow; every unscoped request is one), so its checks are taken in turns two deep, each by the
// worker's time: first by turn key (turnKey: the account a request named, else its workspace), then by workspace within
// the key. The next check is the oldest of the waiting workspace whose checks of that kind have taken the least of it,
// within the waiting key whose checks have, while the kind has had checks (a key or workspace that starts waiting starts
// level with the one the worker last took a check of, so time it was idle buys it nothing). So the workspaces of one
// account share one turn, and a backend that names no account has a turn per workspace. So that heavy checks are not held back for good, the worker takes one heavy check once light checks have had
// LIGHT_TURN_MS of it while heavy ones wait. A light check so waits at most for the one check the worker holds (at most
// LISTING_CHECK_MS), the light checks ahead of it in turn, one per other turn key with light checks waiting, and one
// heavy check for each LIGHT_TURN_MS of those: however many keys have heavy checks waiting, a light check with no other
// light check ahead of it waits for the one check the worker holds at most. A workspace has at most
// LISTING_CHECKS_PER_WORKSPACE checks waiting or running, of both kinds; one more is refused at once, as one to send again
// (429 rate_limited, with Retry-After: the longest one check runs). A request that lists many servers (inListingTurns)
// holds LISTINGS_AT_ONCE of them from its first check to its end, so two such requests of a workspace both finish and a
// third is refused at once. A check waits for the
// worker within the time its listing has left, and from when the worker takes it runs for at most LISTING_CHECK_MS, or
// what its listing has left when that is less. Past either, or past the worker's heap limit, the listing is refused
// (upstream_failed, the words a listing that could not be read takes), never answered unchecked: a check still waiting is
// dropped, and one running is stopped by terminating its worker. A check that ran short because it waited is refused as
// one to send again, naming the wait; one that ran out of its own time, with what to grant instead.
//
// A listing past LISTING_THREAD_BYTES is checked, in its same turn and time, in a process of its own (worker-apart.ts),
// and refused when the memory left does not hold that process.
import { AsyncLocalStorage } from "node:async_hooks";
import { ApiError } from "./errors.js";
import type { Held } from "./mcp-listing-check.js";
import type { ListingReply } from "./mcp-listing-worker.js";
import type { Listed } from "./mcp-probe.js";
import { serveFile } from "./serve-file.js";
import { heapWithin, memoryNow, processWorker } from "./worker-apart.js";
import { type PoolOptions, WorkerPool } from "./worker-pool.js";
import { logLine } from "./print.js";
import { accountNow, workspaceNow } from "./workspace-scope.js";

/** The longest the worker runs one check, whatever its listing: the bound on the worker's time each check takes. It is
 *  counted on the clock, not in the worker's CPU time, so which listings it refuses depends on the host's speed and load:
 *  an idle host checks about 3 times as fast as one under heavy load, and a listing of 1,332 tools checked in under a
 *  second alone took 2.73 s on one CPU shared with other work. */
export const LISTING_CHECK_MS = 3_000;

/** The checks one workspace has waiting or running at once, at most, of both kinds. */
export const LISTING_CHECKS_PER_WORKSPACE = 8;

/** The servers one request lists at once (inListingTurns), at most: half a workspace's checks, so two such requests of a
 *  workspace fit within them. */
export const LISTINGS_AT_ONCE = LISTING_CHECKS_PER_WORKSPACE / 2;

/** A request listing many servers (inListingTurns): its workspace, the checks it may have at once, and whether it holds
 *  them, which it takes with its first check that comes to the worker (one checked inline takes none). */
type Turns = { readonly workspace: string; readonly account: string | undefined; readonly slots: number; held: boolean };
const turnsNow = new AsyncLocalStorage<Turns>();
/** Each workspace's checks waiting or running, and those its requests listing many servers hold: together at most
 *  LISTING_CHECKS_PER_WORKSPACE. */
const holding = new Map<string, number>();
const add = (workspace: string, by: number) => {
  const now = (holding.get(workspace) ?? 0) + by;
  if (now > 0) holding.set(workspace, now);
  else holding.delete(workspace);
};

/** `list` for each of `servers`, at most LISTINGS_AT_ONCE at once, holding that many of `workspace`'s checks (the one
 *  the request lists for, whatever scope each listing is read in; unscoped: null) from its first that comes to the worker
 *  until every listing it started has ended: a request that lists many servers (an agent's save pinning every server it
 *  grants) so never takes more of them, and never has its own refused for checks another request takes meanwhile; one
 *  that finds them taken is refused at once (429 rate_limited) before it holds any. Its checks take `workspace`'s turns,
 *  within `account`'s (the request's, when it lists for the request's own workspace; none for another, a start no request
 *  made: that workspace's turns alone).
 *  Rejects with the first failure once the listings already started have ended, starting no more. */
export async function inListingTurns<T>(
  servers: readonly T[],
  list: (server: T) => Promise<void>,
  workspace: string | null | undefined = workspaceNow(),
  account: string | undefined = (workspace ?? undefined) === workspaceNow() ? accountNow() : undefined,
): Promise<void> {
  const turns: Turns = { workspace: workspace ?? "", account: workspace ? account : undefined, slots: Math.min(LISTINGS_AT_ONCE, servers.length), held: false };
  let next = 0;
  let failure: { readonly error: unknown } | undefined;
  const lane = async () => {
    while (!failure && next < servers.length) {
      const server = servers[next++]!;
      try {
        await list(server);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  try {
    await turnsNow.run(turns, () => Promise.all(Array.from({ length: turns.slots }, lane)));
  } finally {
    if (turns.held) add(turns.workspace, -turns.slots);
  }
  if (failure) throw failure.error;
}

/** The worker's time light checks take, while heavy ones wait, before it takes one heavy check. */
export const LIGHT_TURN_MS = 3_000;

/** The worker's heap, and the most a process's: a listing is at most 4 MiB (mcp-probe.ts MAX_SNAPSHOT_BYTES), and one
 *  whose check needs more is refused. */
const HEAP_MB = 1_024;
/** The most of a listing, as JSON, the thread checks. */
export const LISTING_THREAD_BYTES = 1024 * 1024;
/** The least heap a process checks a larger one in (MiB): what one at the most a listing may be takes. */
const LEAST_HEAP_MB = 256;

/** What is in force, each of which a test changes: the longest one check runs (LISTING_CHECK_MS), the worker's heap
 *  (HEAP_MB, read when a worker is made), light checks' time before a heavy one is taken (LIGHT_TURN_MS), and the
 *  memory a process is made within. */
export const listingCheck = { ms: LISTING_CHECK_MS, heapMb: HEAP_MB, lightTurnMs: LIGHT_TURN_MS, memory: memoryNow };

const refused = (why: string) => new ApiError("upstream_failed", `The MCP server's listing could not be checked: ${why}. Try again.`);

/** A check refused for time alone: its wait for other listings' checks, or its own run past the ceiling. Which listings
 *  run out depends on the host's load when they are checked, so the same listing may pass when it is checked again. */
export class ListingCheckLate extends ApiError {}

/** A check its wait cut short or dropped: one to send again. */
const waitedOut = (why: string): ApiError => new ListingCheckLate("upstream_failed", `The MCP server's listing could not be checked: ${why}. Try again.`);

/** A workspace's check past LISTING_CHECKS_PER_WORKSPACE: to send again once one of its checks ends, within the longest
 *  one check runs. */
function busy(): ApiError {
  const seconds = Math.ceil(listingCheck.ms / 1000);
  return new ApiError(
    "rate_limited",
    `This workspace already has ${LISTING_CHECKS_PER_WORKSPACE} MCP server listings being checked, the most it can have at once: try again in ${seconds} s.`,
    { retry_after_ms: seconds * 1000 },
    { "retry-after": String(seconds) },
  );
}

const NOUN = "check of the listing";

/** A check that ran out of its own time may run out again: what to do instead, as a listing too large to check takes it. */
const ranOut = (why: string): ApiError =>
  new ListingCheckLate("upstream_failed", `The MCP server's listing could not be checked: ${why}. Grant this server's tools by name (mcp:<server>/<tool>), so only those are checked, or try again.`);

type Ask = { listed: Listed; sent: readonly string[] };
const OPTIONS: PoolOptions<Held> = {
  noun: NOUN,
  unserved: refused,
  late: ranOut,
  answer: (reply) => {
    const answer = reply as ListingReply;
    return "held" in answer ? { value: answer.held } : { failed: answer.failed };
  },
};
const FILE = serveFile("dist/mcp-listing-worker.js");
let pool: WorkerPool<Ask, Held> | undefined;
const poolOf = () =>
  (pool ??= new WorkerPool<Ask, Held>(FILE, {
    ...OPTIONS,
    get resourceLimits() {
      return { maxOldGenerationSizeMb: listingCheck.heapMb };
    },
  }));
let apart: WorkerPool<Ask, Held> | undefined;
const apartOf = () =>
  (apart ??= new WorkerPool<Ask, Held>(FILE, {
    ...OPTIONS,
    make: (url) => processWorker(url, heapWithin(listingCheck.memory(), Math.min(LEAST_HEAP_MB, listingCheck.heapMb), listingCheck.heapMb)),
    once: true,
  }));

/** A light check is estimated under mcp-probe.ts LIGHT_CHECK_MS; a heavy one, at that or more. */
export type CheckKind = "light" | "heavy";

type Check = {
  /** Whose turns it takes (turnKey), and its workspace's among them. */
  readonly key: string;
  readonly workspace: string;
  readonly listed: Listed;
  readonly sent: readonly string[];
  readonly kind: CheckKind;
  /** Past LISTING_THREAD_BYTES: checked in a process of its own. */
  readonly large: boolean;
  /** When its listing's time runs out (performance.now()). */
  readonly endsAt: number;
  /** When it started waiting for the worker (performance.now()): the turns line's longest wait alone, never in a
   *  refusal's words. */
  readonly queued: number;
  /** The time it would have had, taken when it started waiting for the worker (ms). */
  readonly full: number;
  readonly resolve: (held: Held) => void;
  readonly reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
};

/** Turns among some of one kind's checks, by name: each name's checks waiting, the names in the order they started
 *  waiting; the worker's time each name's checks have taken (ms); and that of the name it took a check of last, when it
 *  took it: where a name that starts waiting starts. */
type Rota<Waiting> = { readonly waiting: Map<string, Waiting>; readonly spent: Map<string, number>; level: number };
const rotaOf = <Waiting>(): Rota<Waiting> => ({ waiting: new Map(), spent: new Map(), level: 0 });

/** One kind's checks, in turns two deep: by turn key (turnKey: an account, else a workspace that named none), and within
 *  each key by workspace, `within` keeping each key's workspaces' times. The times start over when the kind has no check
 *  waiting or running. `keys`, `worst` and `taken`: the keys that had checks of the kind since then, the longest one of
 *  them waited for the worker (ms), and how many the worker took, said when the times start over (turnsLine). */
type Lane = Rota<Rota<Check[]>> & { readonly within: Map<string, Rota<Check[]>>; readonly keys: Set<string>; worst: number; taken: number };
const laneOf = (): Lane => ({ ...rotaOf<Rota<Check[]>>(), within: new Map(), keys: new Set(), worst: 0, taken: 0 });
const lanes: Record<CheckKind, Lane> = { light: laneOf(), heavy: laneOf() };
/** The check the worker holds: its turn key, workspace and kind. */
let current: { readonly key: string; readonly workspace: string; readonly kind: CheckKind } | undefined;

/** Whose turns a check takes: its account's (`a|<account>`), else, in a workspace that named none, the workspace's
 *  (`w|<workspace>`), else the unscoped requests' (""). The two prefixes keep an account and a workspace of one name apart. */
export const turnKey = (account: string | undefined, workspace: string): string =>
  account !== undefined ? `a|${account}` : workspace !== "" ? `w|${workspace}` : "";

/** `name` waiting in `turns` with `waiting` when it was not: level with the name the worker took last, or where it was. */
function startWaiting<Waiting>(turns: Rota<Waiting>, name: string, waiting: Waiting): void {
  turns.waiting.set(name, waiting);
  turns.spent.set(name, Math.max(turns.spent.get(name) ?? 0, turns.level));
}

/** The waiting name whose checks have taken the least of the worker's time (of two level, the one that started waiting
 *  first). */
function leastOf<Waiting>(turns: Rota<Waiting>): string {
  let least: string | undefined;
  for (const [one] of turns.waiting) if (least === undefined || turns.spent.get(one)! < turns.spent.get(least)!) least = one;
  return least!;
}

/** The line said when a kind's times start over after more than one turn key had checks of it: how many, how many checks
 *  the worker took, and the longest one waited. Counts alone: no key, account or workspace. */
function turnsLine(kind: CheckKind, lane: Lane): void {
  if (lane.keys.size > 1) console.warn(logLine("mcp_listing_turns", { kind, keys: lane.keys.size, checks: lane.taken, worst_wait_ms: Math.round(lane.worst) }));
  lane.keys.clear();
  lane.worst = 0;
  lane.taken = 0;
}
/** The worker's time light checks have taken while heavy ones waited, since it last took a heavy one (ms). */
let lightTurn = 0;

/** What `listed` holds of `sent`, checked in the listing worker in its workspace's turn among checks of its `kind`, or
 *  refused: at once (ApiError rate_limited) when its workspace has LISTING_CHECKS_PER_WORKSPACE checks waiting or
 *  running, and (ApiError upstream_failed) past `timeMs` (what the listing has left; listingCheck.ms when not given) waiting
 *  for the worker or running, or past listingCheck.ms running. `bytes`: its size as JSON, which picks the thread or a
 *  process of its own. */
export function heldOffPath(listed: Listed, sent: readonly string[], timeMs: number = listingCheck.ms, kind: CheckKind = "heavy", bytes = 0): Promise<Held> {
  // A check of a request listing many servers takes that request's workspace's turns (a shared server's listing is read
  // unscoped) and counts toward the checks the request holds, taken with its first; any other, its workspace's own.
  const turns = turnsNow.getStore();
  const workspace = turns ? turns.workspace : (workspaceNow() ?? "");
  const key = turnKey(turns ? turns.account : workspace ? accountNow() : undefined, workspace);
  const counted = turns ? undefined : workspace;
  if (turns && !turns.held) {
    if ((holding.get(turns.workspace) ?? 0) + turns.slots > LISTING_CHECKS_PER_WORKSPACE) return Promise.reject(busy());
    add(turns.workspace, turns.slots);
    turns.held = true;
  }
  if (counted !== undefined) {
    if ((holding.get(counted) ?? 0) >= LISTING_CHECKS_PER_WORKSPACE) return Promise.reject(busy());
    add(counted, 1);
  }
  let settled = false;
  const release = () => {
    if (!settled && counted !== undefined) add(counted, -1);
    settled = true;
  };
  return new Promise<Held>((resolve, reject) => {
    const check: Check = {
      key,
      workspace,
      listed,
      sent,
      kind,
      large: bytes > LISTING_THREAD_BYTES,
      endsAt: performance.now() + timeMs,
      queued: performance.now(),
      full: Math.min(listingCheck.ms, timeMs),
      resolve: (held) => (release(), resolve(held)),
      reject: (error) => (release(), reject(error)),
    };
    check.timer = setTimeout(() => dropped(check), timeMs);
    const lane = lanes[kind];
    let within = lane.within.get(key);
    if (!within) lane.within.set(key, (within = rotaOf()));
    if (!lane.waiting.has(key)) startWaiting(lane, key, within);
    let queue = within.waiting.get(workspace);
    if (!queue) startWaiting(within, workspace, (queue = []));
    queue.push(check);
    lane.keys.add(key);
    next();
  });
}

/** The words of a check its wait cut short. No duration: the wait is other listings' checks, of any workspace. */
const WAITED = "it waited for other listings' checks";

/** A check whose listing's time ran out before the worker took it. */
function dropped(check: Check): void {
  const lane = lanes[check.kind];
  const within = lane.waiting.get(check.key);
  const queue = within?.waiting.get(check.workspace);
  const at = queue?.indexOf(check) ?? -1;
  if (!queue || at < 0) return;
  queue.splice(at, 1);
  if (queue.length === 0) within!.waiting.delete(check.workspace);
  if (within!.waiting.size === 0) lane.waiting.delete(check.key);
  // Its wait counts toward the turns line's longest: the log's alone, never the refusal's words.
  lane.worst = Math.max(lane.worst, performance.now() - check.queued);
  check.reject(waitedOut(WAITED));
}

/** The kind the worker takes next: light while any wait, but heavy once light checks have had listingCheck.lightTurnMs
 *  while heavy ones waited. */
function kindNext(): CheckKind | undefined {
  const light = lanes.light.waiting.size > 0;
  const heavy = lanes.heavy.waiting.size > 0;
  if (light && !(heavy && lightTurn >= listingCheck.lightTurnMs)) return "light";
  return heavy ? "heavy" : undefined;
}

/** The worker, when free, takes the oldest check of the waiting workspace whose checks of the kind it takes (kindNext)
 *  have taken the least of its time (of two level, the one that started waiting first). */
function next(): void {
  if (current) return;
  for (const [kind, lane] of Object.entries(lanes) as [CheckKind, Lane][])
    if (lane.waiting.size === 0) {
      turnsLine(kind, lane);
      lane.spent.clear();
      lane.within.clear();
      lane.level = 0;
    }
  const kind = kindNext();
  if (kind === undefined) {
    lightTurn = 0;
    return;
  }
  const lane = lanes[kind];
  // The turn key whose checks have had the least of the worker, then its workspace that has.
  const key = leastOf(lane);
  const within = lane.waiting.get(key)!;
  const workspace = leastOf(within);
  const queue = within.waiting.get(workspace)!;
  const check = queue.shift()!;
  if (queue.length === 0) within.waiting.delete(workspace);
  if (within.waiting.size === 0) lane.waiting.delete(key);
  current = { key, workspace, kind };
  lane.level = lane.spent.get(key)!;
  within.level = within.spent.get(workspace)!;
  if (kind === "heavy") lightTurn = 0;
  clearTimeout(check.timer);
  const started = performance.now();
  lane.taken++;
  lane.worst = Math.max(lane.worst, started - check.queued);
  // The worker's deadline in whole milliseconds: what its listing has left, the ceiling at most.
  const ms = Math.max(1, Math.round(Math.min(listingCheck.ms, check.endsAt - started)));
  // A check its wait left a tenth or more short of the time it would have had: past that, the wait is what to name, and
  // the listing is one to send again. Short of that, it ran out of its own time and would run out again: what to grant.
  // Either names the time it would have had (the ceiling in force), never what its wait left of it, which would give the
  // wait back: other listings' checks, of any workspace.
  const full = Math.max(1, Math.floor(check.full));
  const late =
    check.full - ms >= check.full / 10
      ? () => waitedOut(`${WAITED}, and the ${NOUN} did not finish within what its listing had left of ${full} ms`)
      : () => ranOut(`the ${NOUN} did not finish within ${full} ms`);
  void (check.large ? apartOf() : poolOf())
    .run({ listed: check.listed, sent: check.sent }, ms, late)
    .then(check.resolve, check.reject)
    .finally(() => {
      const took = performance.now() - started;
      current = undefined;
      lane.spent.set(key, (lane.spent.get(key) ?? lane.level) + took);
      let mine = lane.within.get(key);
      if (!mine) lane.within.set(key, (mine = rotaOf()));
      mine.spent.set(workspace, (mine.spent.get(workspace) ?? mine.level) + took);
      if (kind === "light") lightTurn = lanes.heavy.waiting.size > 0 ? lightTurn + took : 0;
      next();
    });
}
