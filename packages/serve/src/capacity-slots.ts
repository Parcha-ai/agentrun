// A run's capacity: how many computers and browser sessions its account's runs may hold at once, as the server's operator
// launched the run (RunCreate `capacity`, a server token's alone, as `network` is). The account is the run's fetch scope
// (Runs.fetchScope): its workspace, else the fetch group its start named; a run in neither is counted alone (only its
// `browsers_per_run`). A launch that names no capacity holds nothing: the engine's default is no cap.
//
// Each live computer and browser session is one settings row (a slot), taken with Settings.putIfAbsent under its
// account's prefix and limit, so a count and its insert never interleave with another's, on any store and across runners:
//   capacity:computer:<scope>:<run>                 the run's computer (a sandbox, desktop or phone; never a person's paired one)
//   capacity:browser:<scope>:<run>:<tag>            one of the run's browser sessions, by its tag
//   capacity:browser-run:<run>:<tag>                the same session, under the run's own limit
// Each part is URI-encoded, so no scope's prefix is another's. A row stays live while its run is claimed (a runner holds it
// and its lease has not run out), or, for a computer, while a park keeps the run's computer (computer-kept.ts), or, for a
// browser session, while a person holds the run's browser (browser-hold.ts). A take that finds its account full first lets
// go of the rows no live run holds, then tries once more; the runner lets go of a run's rows as it releases its claim.
//
// Over the computer limit a claim makes nothing: the runner gives it back with a backoff (runner.ts), its state as it was,
// and a later poll tries again. Its wait is one more row, capacity-wait:<run> (when it began, and the backoff its latest
// give-back set), which the run's read says as `waiting_for` while no runner holds it. Over a browser limit the browser tool is answered rate_limited, retryable, in capacity
// words. A row an existing key holds wins even at the limit: a claim taking back its kept computer, or a session
// opened again under its tag, is never refused for itself.
import { randomUUID } from "node:crypto";
import type { InputIssue } from "./errors.js";
import type { Json } from "./validate.js";
import { type Claim, FINAL_STATES, type RunRow, type Settings, type Store, StoreLaunchMissing } from "./store/store.js";
import type { ClaimBrowser } from "./workspace/resolve-computer.js";
import { browserHeld } from "./browser-hold.js";
import { KEPT_DELETE_MS, keptKeyOf, keptOf } from "./workspace/computer-kept.js";

/** A run's capacity as its operator launched it (run-launch.ts capacity): each a positive integer; absent is no limit. */
export interface RunCapacity {
  /** The computers (sandboxes, desktops, phones) the run's account's runs may hold at once. */
  readonly computers?: number;
  /** The browser sessions the run's account's runs may have open at once. */
  readonly browsers?: number;
  /** The browser sessions this run alone may have open at once. */
  readonly browsersPerRun?: number;
}

/** The most any one limit may be: past it, a limit is no limit worth a row count. */
export const CAPACITY_MAX = 10_000;
const WIRE: ReadonlyArray<readonly [string, keyof RunCapacity]> = [["computers", "computers"], ["browsers", "browsers"], ["browsers_per_run", "browsersPerRun"]];

const isLimit = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= CAPACITY_MAX;

/** Each issue of a run create's `capacity`, as runBodyIssues says them: an object of `computers`, `browsers` and
 *  `browsers_per_run`, each a whole number from 1 to CAPACITY_MAX, at least one of them. */
export function capacityIssues(value: unknown): InputIssue[] {
  if (value === undefined) return [];
  const shape = `capacity is an object of computers, browsers and browsers_per_run, each a whole number from 1 to ${CAPACITY_MAX}`;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [{ field: "capacity", reason: "wrong_type", message: shape }];
  const given = value as Record<string, unknown>;
  const issues: InputIssue[] = [];
  for (const key of Object.keys(given)) if (!WIRE.some(([wire]) => wire === key)) issues.push({ field: `capacity.${key}`, reason: "unknown_field", message: shape });
  for (const [wire] of WIRE) if (given[wire] !== undefined && !isLimit(given[wire])) issues.push({ field: `capacity.${wire}`, reason: "wrong_type", message: `capacity.${wire} is a whole number from 1 to ${CAPACITY_MAX}` });
  if (issues.length === 0 && WIRE.every(([wire]) => given[wire] === undefined)) issues.push({ field: "capacity", reason: "wrong_type", message: shape });
  return issues;
}

/** A create body's `capacity` (capacityIssues took it) as a launch keeps it; undefined for none. */
export function capacityOfBody(value: unknown): RunCapacity | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const given = value as Record<string, unknown>;
  const read: Record<string, number> = {};
  for (const [wire, own] of WIRE) if (isLimit(given[wire])) read[own] = given[wire];
  return Object.keys(read).length ? (read as RunCapacity) : undefined;
}

/** A launch's capacity as its row keeps it (run-launch.ts launchBody). */
export const capacityBody = (capacity: RunCapacity): Json => Object.fromEntries(WIRE.flatMap(([wire, own]) => (capacity[own] === undefined ? [] : [[wire, capacity[own]!]])));

/** A launch row's capacity as read back. One kept that is not an object, or a limit that is not a whole number in range
 *  (a corrupt row, another version's), is the tightest, 1: read as absent, the run would hold what its operator never gave
 *  it. */
export function readCapacity(stored: unknown): RunCapacity | undefined {
  if (stored === undefined || stored === null) return undefined;
  if (typeof stored !== "object" || Array.isArray(stored)) return { computers: 1, browsers: 1 };
  const given = stored as Record<string, unknown>;
  const read: Record<string, number> = {};
  for (const [wire, own] of WIRE) if (given[wire] !== undefined) read[own] = isLimit(given[wire]) ? given[wire] : 1;
  return Object.keys(read).length ? (read as RunCapacity) : { computers: 1, browsers: 1 };
}

const part = (text: string): string => encodeURIComponent(text);
/** The account a run's slots are counted under, from its fetch scope (Runs.fetchScope): its name, so a fetch group and the
 *  workspace of the same name are one account, as web_fetch's budgets count them (a backend names its tenant's workspace
 *  as the group of its runs on its own agents); null for a run in neither. */
export const slotScope = (named: { readonly name: string; readonly by: "workspace" | "group" } | null | undefined): string | null => named?.name ?? null;
export const computerSlotPrefix = (scope: string): string => `capacity:computer:${part(scope)}:`;
export const computerSlotKey = (scope: string, runId: string): string => `${computerSlotPrefix(scope)}${part(runId)}`;
export const browserSlotPrefix = (scope: string): string => `capacity:browser:${part(scope)}:`;
export const browserSlotKey = (scope: string, runId: string, tag: string): string => `${browserSlotPrefix(scope)}${part(runId)}:${part(tag)}`;
export const runBrowserPrefix = (runId: string): string => `capacity:browser-run:${part(runId)}:`;
export const runBrowserKey = (runId: string, tag: string): string => `${runBrowserPrefix(runId)}${part(tag)}`;

/** What a slot's row holds: its run, when it was taken, and a nonce that tells its taker's insert from a row there before. */
type Slot = { readonly run: string; readonly at: number; readonly nonce: string };
const runOf = (value: unknown): string | undefined => {
  const run = (value as { run?: unknown } | null)?.run;
  return typeof run === "string" ? run : undefined;
};

/** The store a slot is taken and let go on: its settings, and its runs' rows (whose claims keep a slot live), judged at
 *  `now` (the runner's clock; Date.now unless told). */
export type SlotStore = {
  readonly settings: Pick<Settings, "get" | "putIfAbsent" | "removeIf" | "all">;
  readonly runs: { get(id: string): Promise<Pick<RunRow, "runner" | "claimedUntil"> | undefined> };
  readonly now?: () => number;
};

/** Whether run `runId` is claimed at `at`: a runner holds it and its lease has not run out. */
async function claimed(store: SlotStore, runId: string, at: number): Promise<boolean> {
  const row = await store.runs.get(runId);
  return row !== undefined && row.runner !== null && (row.claimedUntil ?? 0) > at;
}

/** Whether a park keeps run `runId`'s computer at `at`: its kept row not ended, and not past its keep and the time its
 *  delete is given (KEPT_DELETE_MS), so a keep whose end was never written frees its slot all the same. */
async function keptLive(store: SlotStore, runId: string, at: number): Promise<boolean> {
  const kept = keptOf(await store.settings.get(keptKeyOf(runId)));
  return kept !== undefined && kept.ended !== true && at < kept.until + KEPT_DELETE_MS;
}

/** Whether a computer slot of run `runId` is live: the run is claimed, or a park keeps its computer. */
export const computerLive = (store: SlotStore, now: () => number = store.now ?? Date.now) => async (runId: string): Promise<boolean> =>
  (await claimed(store, runId, now())) || (await keptLive(store, runId, now()));

/** Whether a browser slot of run `runId` is live: the run is claimed, or a person holds its browser. */
export const browserLive = (store: SlotStore, now: () => number = store.now ?? Date.now) => async (runId: string): Promise<boolean> =>
  (await claimed(store, runId, now())) || (await browserHeld(store.settings, runId));

/** Lets go of each row under `prefix` whose run `live` says holds nothing now (a row of another shape too); answers how
 *  many went. A row changed since it was read stays (removeIf). */
export async function sweepSlots(store: SlotStore, prefix: string, live: (runId: string) => Promise<boolean>): Promise<number> {
  let freed = 0;
  for (const row of await store.settings.all({ prefix })) {
    const run = runOf(row.value);
    if (run !== undefined && (await live(run))) continue;
    if (await store.settings.removeIf(row.key, row.value)) freed += 1;
  }
  return freed;
}

/** Takes the slot `key` under `prefix` for run `runId`, at most `limit` under it: "taken" (inserted now), "held" (the run's
 *  row there already), or "full". A full count first lets go of the rows no live run holds, then tries once more. */
export async function takeSlot(store: SlotStore, key: string, prefix: string, limit: number, runId: string, live: (runId: string) => Promise<boolean>): Promise<"taken" | "held" | "full"> {
  const mine: Slot = { run: runId, at: (store.now ?? Date.now)(), nonce: randomUUID() };
  const put = async (): Promise<"taken" | "held" | undefined> => {
    const saved = await store.settings.putIfAbsent(key, mine, { prefix, limit });
    if (saved === undefined) return undefined;
    return (saved as Partial<Slot>).nonce === mine.nonce ? "taken" : "held";
  };
  const first = await put();
  if (first) return first;
  if ((await sweepSlots(store, prefix, live)) === 0) return "full";
  return (await put()) ?? "full";
}

/** A run's computer slot for its claim: "free" where the run takes none (no computer limit, or no account), "taken" or
 *  "held" where it has one, or "full". */
export async function takeComputerSlot(store: SlotStore, { scope, runId, capacity }: { readonly scope: string | null | undefined; readonly runId: string; readonly capacity: RunCapacity | undefined }): Promise<"free" | "taken" | "held" | "full"> {
  if (!capacity?.computers || !scope) return "free";
  return takeSlot(store, computerSlotKey(scope, runId), computerSlotPrefix(scope), capacity.computers, runId, computerLive(store));
}

/** Takes the slots of run `runId`'s browser session `tag`: its account's (with `browsers` and an account) and its own
 *  (with `browsersPerRun`). True when it may open; false when either is full, and then a slot it took now for the other
 *  is let go again, as it is when the second take throws. */
export async function takeBrowserSlots(store: SlotStore & { readonly settings: Pick<Settings, "remove"> }, { scope, runId, tag, capacity }: { readonly scope: string | null | undefined; readonly runId: string; readonly tag: string; readonly capacity: RunCapacity | undefined }): Promise<boolean> {
  const live = browserLive(store);
  let tookAccount = false;
  if (capacity?.browsers && scope) {
    const account = await takeSlot(store, browserSlotKey(scope, runId, tag), browserSlotPrefix(scope), capacity.browsers, runId, live);
    if (account === "full") return false;
    tookAccount = account === "taken";
  }
  if (capacity?.browsersPerRun) {
    let own: "taken" | "held" | "full";
    try {
      own = await takeSlot(store, runBrowserKey(runId, tag), runBrowserPrefix(runId), capacity.browsersPerRun, runId, live);
    } catch (error) {
      // A take that failed (the store away) opens nothing, so the account slot taken for it now is let go again, as a
      // full one's is: kept, it would count a session the vendor was never asked for until the run's claim is released.
      if (tookAccount && scope) await store.settings.remove(browserSlotKey(scope, runId, tag)).catch(() => undefined);
      throw error;
    }
    if (own === "full") {
      if (tookAccount && scope) await store.settings.remove(browserSlotKey(scope, runId, tag));
      return false;
    }
  }
  return true;
}

/** Lets go of run `runId`'s browser session `tag`'s slots, its account's and its own. */
export async function freeBrowserSlots(store: { readonly settings: Pick<Settings, "remove"> }, { scope, runId, tag }: { readonly scope: string | null | undefined; readonly runId: string; readonly tag: string }): Promise<void> {
  if (scope) await store.settings.remove(browserSlotKey(scope, runId, tag));
  await store.settings.remove(runBrowserKey(runId, tag));
}

/** As a runner releases run `runId`'s claim: lets go of each of its slots no live hold keeps (a park's kept computer, a
 *  person's hold of its browser keep theirs). */
export async function settleRunSlots(store: SlotStore, runId: string, scope: string | null | undefined): Promise<void> {
  const prefixes = [runBrowserPrefix(runId), ...(scope ? [computerSlotKey(scope, runId), `${browserSlotPrefix(scope)}${part(runId)}:`] : [])];
  for (const prefix of prefixes) {
    const live = prefix.startsWith("capacity:computer:") ? computerLive(store) : browserLive(store);
    // A prefix that is a key may match a longer run id's rows too: only this run's are its to let go.
    await sweepSlots(store, prefix, async (run) => run !== runId || (await live(run)));
  }
}

/** The wait before a claim given back for its account's computers is claimable again: 5 s, doubling for each such give-back
 *  in a row, to at most 30 s, less up to a fifth at random, so the runs that wait on one account do not all come back at
 *  once. A run waits at most about 30 s past the slot it waits for coming free. */
export const CAPACITY_BACKOFF_MS = 5_000;
export const CAPACITY_BACKOFF_MAX_MS = 30_000;
export const capacityBackoffMs = (inARow: number, random: () => number = Math.random): number =>
  Math.round(Math.min(CAPACITY_BACKOFF_MAX_MS, CAPACITY_BACKOFF_MS * 2 ** Math.max(0, Math.min(inARow - 1, 10))) * (1 - 0.2 * random()));

/** The settings row of run `runId`'s wait for its account's computers, which its read says (`waiting_for`, capacityWaitOf):
 *  when the wait began and the backoff its latest give-back set. The give-back writes it before it releases the claim
 *  (markCapacityWait); a claim that passes the gate, and an end with no loop (a stop or cancel of a run that waits),
 *  delete it (clearCapacityWait). A claim's write and delete are fenced by that claim (the store's epoch and lease check,
 *  in the write's own transaction): a runner that lost the run writes and deletes nothing of a later claim's wait. */
export const capacityWaitKey = (runId: string): string => `capacity-wait:${part(runId)}`;
/** A wait's row: `since`, when its first give-back in a row was written (kept by the ones after); `retryAt`, the
 *  backoff_until its latest give-back released the run with. */
type CapacityWait = { readonly since: number; readonly retryAt: number };
const capacityWaitOfRow = (value: unknown): CapacityWait | undefined => {
  const { since, retryAt } = (value ?? {}) as { since?: unknown; retryAt?: unknown };
  return Number.isSafeInteger(since) && Number.isSafeInteger(retryAt) ? { since: since as number, retryAt: retryAt as number } : undefined;
};

/** How many times a wait's write or delete reads the row again when another writer changed it in between. */
const WAIT_WRITE_TRIES = 5;

/** Records that `claim`'s run waits for its account's computers until `retryAt` (the backoff its give-back is about to
 *  release it with), at `at`: its `since` kept from a wait already recorded, so it says when the wait began. Written only
 *  while `claim` still holds the run, in one transaction with that check (Settings.putIfAbsent and replaceIf under a
 *  claim): a runner that paused past its lease, the run claimed and given back by another since, throws Fenced and writes
 *  nothing, so the later claim's wait (the backoff the run's row carries) is the one its read says. */
export async function markCapacityWait(settings: Pick<Settings, "get" | "putIfAbsent" | "replaceIf">, claim: Claim, retryAt: number, at: number): Promise<void> {
  const key = capacityWaitKey(claim.runId);
  for (let tries = 0; tries < WAIT_WRITE_TRIES; tries++) {
    const raw = await settings.get(key);
    const value = { since: capacityWaitOfRow(raw)?.since ?? Math.round(at), retryAt };
    if (raw === undefined) {
      const saved = capacityWaitOfRow(await settings.putIfAbsent(key, value, undefined, claim));
      if (saved?.since === value.since && saved.retryAt === retryAt) return;
    } else if (await settings.replaceIf(key, raw, value, claim)) return;
  }
  throw new Error(`run ${claim.runId}'s capacity wait changed under each of ${WAIT_WRITE_TRIES} writes`);
}

/** Deletes run `runId`'s wait for its account's computers, if one is recorded. Under `claim` (a claim whose gate took the
 *  run's computer), only while that claim still holds the run: the row is first set to null under the claim's fence
 *  (Settings.replaceIf), then deleted only while it still holds that null (removeIf), so a runner that lost the run
 *  throws Fenced and deletes nothing, and a wait a later claim records in between stays. A null left behind reads as no
 *  wait. With no claim (an end with no loop, the run final, so its wait is never said again), deleted outright. */
export async function clearCapacityWait(settings: Pick<Settings, "get" | "replaceIf" | "removeIf" | "remove">, runId: string, claim?: Claim): Promise<void> {
  const key = capacityWaitKey(runId);
  if (!claim) return settings.remove(key);
  for (let tries = 0; tries < WAIT_WRITE_TRIES; tries++) {
    const raw = await settings.get(key);
    if (raw === undefined) return;
    if (raw === null || (await settings.replaceIf(key, raw, null, claim))) {
      await settings.removeIf(key, null);
      return;
    }
  }
  throw new Error(`run ${runId}'s capacity wait changed under each of ${WAIT_WRITE_TRIES} deletes`);
}

/** What the read of run `row` says of its wait for its account's computers (runcapacity/1 `waiting_for`): `since`, when it
 *  began, and `retry_at`, when its claim is tried again. Said only while no runner holds the run, it is not final, and the
 *  backoff its row carries is the one its latest give-back for capacity set: a recorded wait a delete missed never reads
 *  under a later interrupt's or resume's backoff, nor once a claim cleared the backoff. Nothing otherwise. */
export async function capacityWaitOf(settings: Pick<Settings, "get">, row: Pick<RunRow, "id" | "runner" | "state" | "backoffUntil">): Promise<{ readonly waiting_for?: { readonly reason: "capacity"; readonly since: string; readonly retry_at: string } }> {
  if (row.runner !== null || row.backoffUntil === null || FINAL_STATES.includes(row.state)) return {};
  const wait = capacityWaitOfRow(await settings.get(capacityWaitKey(row.id)));
  if (wait === undefined || wait.retryAt !== row.backoffUntil) return {};
  return { waiting_for: { reason: "capacity", since: new Date(wait.since).toISOString(), retry_at: new Date(row.backoffUntil).toISOString() } };
}

/** The browser tool's words when the run's account's (or the run's own) browser sessions are all open: retryable. */
export const BROWSER_SLOTS_WORDS = "the browser is at capacity: every browser session this account's runs may have open at once is open now. No session was started. Close a session you no longer need, or try again shortly.";
/** The browser tool's words when the browser provider refused a session for capacity twice, a few seconds apart: retryable. */
export const BROWSER_CAPACITY_WORDS = "the browser provider is at capacity. No session was started. Try again shortly.";
/** The code a browser open refused for capacity carries across the run's channel (browser-computer.ts reads it). */
export const BROWSER_CAPACITY_CODE = "capacity";

/** A browser open refused for capacity, in `words`, with code BROWSER_CAPACITY_CODE: nothing was made. */
export const browserCapacityError = (words: string): Error => Object.assign(new Error(words), { code: BROWSER_CAPACITY_CODE });

/** A run's browser sessions' slots as its browser opens and closes them (slottedBrowser): by session tag. */
export type BrowserSlots = {
  /** True when session `tag` may open (its slots taken, or the run holds no browser limit); false when they are full. */
  take(tag: string): Promise<boolean>;
  /** Lets go of session `tag`'s slots. */
  free(tag: string): Promise<void>;
};

/** Run `runId`'s browser slots over `store`: its launch's capacity and its account, read at its first open (again after a
 *  read that failed, which fails that open: nothing opens on a guess). A launch that names no browser limit takes none. */
export function runBrowserSlots(store: SlotStore & { readonly settings: Pick<Settings, "remove">; readonly runs: Pick<Store["runs"], "launch" | "fetchScope"> }, runId: string): BrowserSlots {
  let known: Promise<{ readonly capacity: RunCapacity | undefined; readonly scope: string | null }> | undefined;
  const read = async () => {
    let body: unknown;
    try {
      body = (await store.runs.launch(runId)).body;
    } catch (error) {
      if (error instanceof StoreLaunchMissing) return { capacity: undefined, scope: null };
      throw error;
    }
    const capacity = readCapacity((body as { capacity?: unknown } | null)?.capacity);
    const limits = capacity?.browsers !== undefined || capacity?.browsersPerRun !== undefined;
    return { capacity: limits ? capacity : undefined, scope: limits ? slotScope(await store.runs.fetchScope(runId)) : null };
  };
  const facts = () => (known ??= read().catch((error: unknown) => {
    known = undefined;
    throw error;
  }));
  return {
    async take(tag) {
      const { capacity, scope } = await facts();
      return capacity === undefined || (await takeBrowserSlots(store, { scope, runId, tag, capacity }));
    },
    async free(tag) {
      const { capacity, scope } = await facts();
      if (capacity !== undefined) await freeBrowserSlots(store, { scope, runId, tag });
    },
  };
}

/** `browser` with each session it opens held to `slots`: an open over them is refused in capacity words (code
 *  BROWSER_CAPACITY_CODE) before anything is asked of the vendor; a session's close, its vendor's word that it no longer
 *  runs, or an open the vendor refused (it made nothing), lets go of its slots. An open that failed any other way keeps
 *  them (it may have left a session running) until the run's claim is released (settleRunSlots). */
export function slottedBrowser(browser: ClaimBrowser, slots: BrowserSlots): ClaimBrowser {
  const tags = new Map<string, string>();
  /** Lets go of session `id`'s slots, once: by its tag, where this claim opened or found it. */
  const letGo = async (id: string): Promise<void> => {
    const tag = tags.get(id);
    if (tag === undefined) return;
    tags.delete(id);
    await slots.free(tag).catch(() => undefined);
  };
  return {
    ...browser,
    async open(tag, lifetimeS, spec, signal, endS) {
      if (!(await slots.take(tag))) throw browserCapacityError(BROWSER_SLOTS_WORDS);
      let id: string;
      try {
        id = await browser.open(tag, lifetimeS, spec, signal, endS);
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (code === "limit" || code === "denied" || code === BROWSER_CAPACITY_CODE) await slots.free(tag).catch(() => undefined);
        throw error;
      }
      tags.set(id, tag);
      return id;
    },
    // A session an earlier claim opened under its tag (held across a park) is known by its tag from here, so its close lets
    // go of its slots too.
    async find(tag, signal) {
      const ids = await browser.find(tag, signal);
      for (const id of ids) tags.set(id, tag);
      return ids;
    },
    // A session its vendor ended itself (its lifetime run out, an idle end) is never closed here: the browser tool finds
    // it gone by this answer and records it released (pi-browser's markEnded), then opens its next session under a new
    // tag. Its slots go as a close's do. A read that failed says nothing, and keeps them.
    async running(id, signal) {
      const runs = await browser.running(id, signal);
      if (!runs) await letGo(id);
      return runs;
    },
    async close(id) {
      await browser.close(id);
      await letGo(id);
    },
  };
}
