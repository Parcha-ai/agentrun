// An MCP listing's check (mcp-listing-check.ts heldIn) off the request path, in a WorkerPool (worker-pool.ts) of its own:
// one worker thread (mcp-listing-worker.ts), kept for the next listing, that checks one listing at a time, so listings
// never take the workers that cut run files, check held files or parse feeds (each pool has its own). A listing small
// enough to check in a few milliseconds never comes here (mcp-probe.ts unechoedOff checks it inline).
//
// The worker is shared by every workspace (workspace-scope.ts workspaceNow; every unscoped request is one), so its checks
// are taken in turns by workspace, by the worker's time: the next check is the oldest of the waiting workspace whose checks
// have taken the least of it while the worker has been busy (one that starts waiting starts level with the workspace the
// worker last took a check of, so time it was idle buys it nothing). One workspace's slow listings so delay another's
// checks by at most the one check the worker holds. A workspace has at most LISTING_CHECKS_PER_WORKSPACE checks waiting or running;
// one more is refused at once. A check waits for the worker within the time its listing has left, and from when the
// worker takes it runs for at most LISTING_CHECK_MS, or what its listing has left when that is less. Past either, or past
// the worker's heap limit, the listing is refused (upstream_failed, the words a listing that could not be read takes),
// never answered unchecked: a check still waiting is dropped, and one running is stopped by terminating its worker.
import { ApiError } from "./errors.js";
import type { Held } from "./mcp-listing-check.js";
import type { ListingReply } from "./mcp-listing-worker.js";
import type { Listed } from "./mcp-probe.js";
import { serveFile } from "./serve-file.js";
import { WorkerPool } from "./worker-pool.js";
import { workspaceNow } from "./workspace-scope.js";

/** The longest the worker runs one check: within the 30 s a listing takes in all (mcp-probe.ts PREVIEW_MS), which
 *  listServer holds it to as well. */
export const LISTING_CHECK_MS = 20_000;

/** The checks one workspace has waiting or running at once, at most. */
export const LISTING_CHECKS_PER_WORKSPACE = 8;

/** The worker's heap: a listing is at most 4 MiB (mcp-probe.ts MAX_SNAPSHOT_BYTES), and one whose check needs more is refused. */
const HEAP_MB = 1_024;

/** What is in force: the longest one check runs (LISTING_CHECK_MS) and the worker's heap (HEAP_MB, read when a worker is
 *  made), each of which a test changes. */
export const listingCheck = { ms: LISTING_CHECK_MS, heapMb: HEAP_MB };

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

type Check = {
  readonly listed: Listed;
  readonly sent: readonly string[];
  /** When its listing's time runs out (performance.now()). */
  readonly endsAt: number;
  readonly resolve: (held: Held) => void;
  readonly reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
};

/** Each workspace's checks waiting, the workspaces in the order they started waiting. */
const waiting = new Map<string, Check[]>();
/** The workspace whose check the worker holds, and its checks that came in since. */
let current: { readonly workspace: string; readonly rest: Check[] } | undefined;
/** The worker's time each workspace's checks have taken while it has been busy (ms), and that of the workspace whose
 *  check it took last, when it took it: where a workspace that starts waiting starts. Both start over when the worker is idle. */
const spent = new Map<string, number>();
let level = 0;

const queueOf = (workspace: string): Check[] | undefined => (current?.workspace === workspace ? current.rest : waiting.get(workspace));

/** What `listed` holds of `sent`, checked in the listing worker in its workspace's turn, or refused (ApiError
 *  upstream_failed): past `timeMs` (what the listing has left; listingCheck.ms when not given) waiting for the worker or
 *  running, or past listingCheck.ms running. */
export function heldOffPath(listed: Listed, sent: readonly string[], timeMs: number = listingCheck.ms): Promise<Held> {
  const workspace = workspaceNow() ?? "";
  const held = (current?.workspace === workspace ? 1 : 0) + (queueOf(workspace)?.length ?? 0);
  if (held >= LISTING_CHECKS_PER_WORKSPACE) return Promise.reject(refused(`${held} other listings are already waiting for theirs`));
  return new Promise<Held>((resolve, reject) => {
    const check: Check = { listed, sent, endsAt: performance.now() + timeMs, resolve, reject };
    check.timer = setTimeout(() => dropped(workspace, check, timeMs), timeMs);
    let queue = queueOf(workspace);
    if (!queue) {
      waiting.set(workspace, (queue = []));
      spent.set(workspace, Math.max(spent.get(workspace) ?? 0, level));
    }
    queue.push(check);
    next();
  });
}

/** A check whose listing's time ran out before the worker took it. */
function dropped(workspace: string, check: Check, timeMs: number): void {
  const queue = queueOf(workspace);
  const at = queue?.indexOf(check) ?? -1;
  if (!queue || at < 0) return;
  queue.splice(at, 1);
  if (queue.length === 0 && waiting.get(workspace) === queue) waiting.delete(workspace);
  check.reject(refused(`it waited ${(timeMs / 1000).toFixed(1)} s for other listings' checks`));
}

/** The worker, when free, takes the oldest check of the waiting workspace whose checks have taken the least of its time
 *  (of two level, the one that started waiting first). */
function next(): void {
  if (current) return;
  let workspace: string | undefined;
  for (const [one] of waiting) if (workspace === undefined || spent.get(one)! < spent.get(workspace)!) workspace = one;
  if (workspace === undefined) {
    spent.clear();
    level = 0;
    return;
  }
  const queue = waiting.get(workspace)!;
  waiting.delete(workspace);
  const check = queue.shift()!;
  current = { workspace, rest: queue };
  level = spent.get(workspace)!;
  clearTimeout(check.timer);
  // Whole milliseconds, as the refusal words them.
  const ms = Math.max(1, Math.round(Math.min(listingCheck.ms, check.endsAt - performance.now())));
  const started = performance.now();
  void poolOf()
    .run({ listed: check.listed, sent: check.sent }, ms)
    .then(check.resolve, check.reject)
    .finally(() => {
      const { rest } = current!;
      current = undefined;
      spent.set(workspace, spent.get(workspace)! + (performance.now() - started));
      if (rest.length) waiting.set(workspace, rest);
      next();
    });
}
