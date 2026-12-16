// An MCP listing's check (mcp-listing-check.ts heldIn) off the request path, in a WorkerPool (worker-pool.ts) of its own:
// one worker thread (mcp-listing-worker.ts), kept for the next listing, that checks one listing at a time, so listings
// never take the workers that cut run files, check held files or parse feeds (each pool has its own). A listing whose
// check is estimated at a few milliseconds never comes here (mcp-probe.ts unechoedOff checks it inline), and one estimated
// past listingCheck.maxEstimateMs is refused before it is queued (too_large_to_check).
//
// Checks come in two kinds by their estimate (mcp-probe.ts LIGHT_CHECK_MS): light ones, which the worker takes ahead of
// heavy ones, and heavy ones. Within each kind the worker is shared by every workspace (workspace-scope.ts workspaceNow;
// every unscoped request is one), so its checks are taken in turns by workspace, by the worker's time: the next check is
// the oldest of the waiting workspace whose checks of that kind have taken the least of it while the kind has had checks
// (one that starts waiting starts level with the workspace the worker last took a check of, so time it was idle buys it
// nothing). So that heavy checks are not held back for good, the worker takes one heavy check once light checks have had
// LIGHT_TURN_MS of it while heavy ones wait. A light check so waits at most for the one check the worker holds (at most
// LISTING_CHECK_MS), the light checks ahead of it in turn, one per other workspace with light checks waiting, and one
// heavy check for each LIGHT_TURN_MS of those: however many workspaces have heavy checks waiting, a light check with no
// other light check ahead of it waits for the one check the worker holds at most. A workspace has at most
// LISTING_CHECKS_PER_WORKSPACE checks waiting or running, of both kinds; one more is refused at once. A check waits for the
// worker within the time its listing has left, and from when the worker takes it runs for at most LISTING_CHECK_MS, or
// what its listing has left when that is less. Past either, or past the worker's heap limit, the listing is refused
// (upstream_failed, the words a listing that could not be read takes), never answered unchecked: a check still waiting is
// dropped, and one running is stopped by terminating its worker.
import { ApiError } from "./errors.js";
import type { Held } from "./mcp-listing-check.js";
import type { ListingReply } from "./mcp-listing-worker.js";
import type { Listed } from "./mcp-probe.js";
import { serveFile } from "./serve-file.js";
import { WorkerPool } from "./worker-pool.js";
import { workspaceNow } from "./workspace-scope.js";

/** The longest the worker runs one check. A check is estimated at most MAX_CHECK_MS (mcp-probe.ts) before it is queued;
 *  this stops one whose estimate read short. */
export const LISTING_CHECK_MS = 3_000;

/** The checks one workspace has waiting or running at once, at most, of both kinds. */
export const LISTING_CHECKS_PER_WORKSPACE = 8;

/** The worker's time light checks take, while heavy ones wait, before it takes one heavy check. */
export const LIGHT_TURN_MS = 3_000;

/** The worker's heap: a listing is at most 4 MiB (mcp-probe.ts MAX_SNAPSHOT_BYTES), and one whose check needs more is refused. */
const HEAP_MB = 1_024;

/** What is in force, each of which a test changes: the longest one check runs (LISTING_CHECK_MS), the worker's heap
 *  (HEAP_MB, read when a worker is made), the longest estimate of a check that is queued (mcp-probe.ts MAX_CHECK_MS), and
 *  light checks' time before a heavy one is taken (LIGHT_TURN_MS). */
export const listingCheck = { ms: LISTING_CHECK_MS, heapMb: HEAP_MB, maxEstimateMs: 2_000, lightTurnMs: LIGHT_TURN_MS };

const refused = (why: string) => new ApiError("upstream_failed", `The MCP server's listing could not be checked: ${why}. Try again.`);

let pool: WorkerPool<{ listed: Listed; sent: readonly string[] }, Held> | undefined;
const poolOf = () =>
  (pool ??= new WorkerPool<{ listed: Listed; sent: readonly string[] }, Held>(serveFile("dist/mcp-listing-worker.js"), {
    noun: "check of the listing",
    unserved: refused,
    answer: (reply) => {
      const answer = reply as ListingReply;
      return "held" in answer ? { value: answer.held } : { failed: answer.failed };
    },
    get resourceLimits() {
      return { maxOldGenerationSizeMb: listingCheck.heapMb };
    },
  }));

/** A light check is estimated under mcp-probe.ts LIGHT_CHECK_MS; a heavy one, at that or more. */
export type CheckKind = "light" | "heavy";

type Check = {
  readonly listed: Listed;
  readonly sent: readonly string[];
  readonly kind: CheckKind;
  /** When its listing's time runs out (performance.now()). */
  readonly endsAt: number;
  readonly resolve: (held: Held) => void;
  readonly reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
};

/** One kind's checks: each workspace's waiting, the workspaces in the order they started waiting; the worker's time each
 *  workspace's checks of the kind have taken (ms); and that of the workspace whose check of the kind it took last, when it
 *  took it: where a workspace that starts waiting starts. The times start over when the kind has no check waiting or running. */
type Lane = { readonly waiting: Map<string, Check[]>; readonly spent: Map<string, number>; level: number };
const lanes: Record<CheckKind, Lane> = {
  light: { waiting: new Map(), spent: new Map(), level: 0 },
  heavy: { waiting: new Map(), spent: new Map(), level: 0 },
};
/** The check the worker holds: its workspace and kind. */
let current: { readonly workspace: string; readonly kind: CheckKind } | undefined;
/** The worker's time light checks have taken while heavy ones waited, since it last took a heavy one (ms). */
let lightTurn = 0;

/** What `listed` holds of `sent`, checked in the listing worker in its workspace's turn among checks of its `kind`, or
 *  refused (ApiError upstream_failed): past `timeMs` (what the listing has left; listingCheck.ms when not given) waiting
 *  for the worker or running, or past listingCheck.ms running. */
export function heldOffPath(listed: Listed, sent: readonly string[], timeMs: number = listingCheck.ms, kind: CheckKind = "heavy"): Promise<Held> {
  const workspace = workspaceNow() ?? "";
  const held =
    (current?.workspace === workspace ? 1 : 0) +
    (lanes.light.waiting.get(workspace)?.length ?? 0) +
    (lanes.heavy.waiting.get(workspace)?.length ?? 0);
  if (held >= LISTING_CHECKS_PER_WORKSPACE) return Promise.reject(refused(`${held} other listings are already waiting for theirs`));
  return new Promise<Held>((resolve, reject) => {
    const check: Check = { listed, sent, kind, endsAt: performance.now() + timeMs, resolve, reject };
    check.timer = setTimeout(() => dropped(workspace, check, timeMs), timeMs);
    const lane = lanes[kind];
    let queue = lane.waiting.get(workspace);
    if (!queue) {
      lane.waiting.set(workspace, (queue = []));
      lane.spent.set(workspace, Math.max(lane.spent.get(workspace) ?? 0, lane.level));
    }
    queue.push(check);
    next();
  });
}

/** A check whose listing's time ran out before the worker took it. */
function dropped(workspace: string, check: Check, timeMs: number): void {
  const lane = lanes[check.kind];
  const queue = lane.waiting.get(workspace);
  const at = queue?.indexOf(check) ?? -1;
  if (!queue || at < 0) return;
  queue.splice(at, 1);
  if (queue.length === 0) lane.waiting.delete(workspace);
  check.reject(refused(`it waited ${(timeMs / 1000).toFixed(1)} s for other listings' checks`));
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
  for (const lane of Object.values(lanes))
    if (lane.waiting.size === 0) {
      lane.spent.clear();
      lane.level = 0;
    }
  const kind = kindNext();
  if (kind === undefined) {
    lightTurn = 0;
    return;
  }
  const lane = lanes[kind];
  let workspace: string | undefined;
  for (const [one] of lane.waiting) if (workspace === undefined || lane.spent.get(one)! < lane.spent.get(workspace)!) workspace = one;
  const queue = lane.waiting.get(workspace!)!;
  const check = queue.shift()!;
  if (queue.length === 0) lane.waiting.delete(workspace!);
  current = { workspace: workspace!, kind };
  lane.level = lane.spent.get(workspace!)!;
  if (kind === "heavy") lightTurn = 0;
  clearTimeout(check.timer);
  // Whole milliseconds, as the refusal words them.
  const ms = Math.max(1, Math.round(Math.min(listingCheck.ms, check.endsAt - performance.now())));
  const started = performance.now();
  void poolOf()
    .run({ listed: check.listed, sent: check.sent }, ms)
    .then(check.resolve, check.reject)
    .finally(() => {
      const took = performance.now() - started;
      current = undefined;
      lane.spent.set(workspace!, (lane.spent.get(workspace!) ?? lane.level) + took);
      if (kind === "light") lightTurn = lanes.heavy.waiting.size > 0 ? lightTurn + took : 0;
      next();
    });
}
