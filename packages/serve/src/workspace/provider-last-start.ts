// A computer provider's last start, as the provider list shows it beside `ready` (computers.ts ProviderView.last_start).
// `ready` says the provider is set up here (its keys, its settings, its daemon); it says nothing of whether a start of
// it works. Each start a claim asks of a provider (computer-for-claim.ts: providerLaunch at the claim or at a lazy
// sandbox's first call, the agent's own computer found or made, a lost sandbox made again) keeps how it ended, past its
// tries, in one settings row a provider: when, and on a failure serve's sentence for it (provider-error-words.ts), never a
// word of the provider's own. Started means the provider made or gave back a computer and it connected; what serve does
// with it after (its folder, the run) is not the provider's start. Only a failure the provider answered is kept (a
// provider error, a refusal for capacity, or serve's words over one, as a failed rebuild of a lost image): a start this
// server stopped or refused itself (a cancel, the run's stop, a tripwire, its cap, its store, a server that can't take its
// machines' dial) is no start of the provider's and leaves the row as it was. A key saved, or a passing account test after
// a key refused, clears it (computers.ts, archil-routes.ts): the row then holds when it was cleared, so a start that began
// before is not kept after, nor after a later start replaces the clear (its row keeps the clear's time, `clearedAt`).
// Every `at` is the clock of the process that wrote it (a claim's runner, the server): the order
// of two ends is as good as those clocks agree, best effort.
import { CAPACITY_WORDS, CapacityRefused, isRateLimited, RATE_LIMITED_WORDS, RateLimited } from "../computer-capacity.js";
import type { Settings } from "../store/index.js";
import { isProviderError, providerErrorWords, type ProviderErrorClass } from "./provider-error-words.js";

/** Marks an error a provider's call threw as it is (an SDK's raw throw, never its Result's failure): read here alone, so
 *  the error is passed on unchanged in every other way. */
const RAISED = Symbol.for("agentrun.serve.providerRaised");

/** `call` (a provider's method) as it answers, or what it throws, marked as the provider's (`RAISED`) where it can be. */
export async function byProvider<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (typeof error === "object" && error !== null && Object.isExtensible(error) && !Object.hasOwn(error, RAISED)) Object.defineProperty(error, RAISED, { value: true });
    throw error;
  }
}

const raisedByProvider = (error: unknown): boolean => typeof error === "object" && error !== null && (error as Record<symbol, unknown>)[RAISED] === true;

/** The settings key a provider's last start is kept under (its registry id): one row a provider, replaced at each end. */
export const lastStartKey = (provider: string): string => `computer.last_start.${provider}`;

const PREFIX = lastStartKey("");

/** How a failed start is sorted: the provider's error class, a refusal for capacity, or its rate limit past the waits. */
export type LastStartClass = ProviderErrorClass | "capacity" | "rate_limited";

/** A provider's last start as it is kept: when it ended (ms), and on a failure serve's words for it and its class. A row
 *  written over a clear keeps when the clear was (`clearedAt`), so a start under the keys before it is still not kept. */
export type LastStart = ({ readonly at: number; readonly ok: true } | { readonly at: number; readonly ok: false; readonly words: string; readonly class: LastStartClass }) & { readonly clearedAt?: number };

/** The row once its provider's keys are saved, or a key refused is past its account test: when (ms). No last start. */
type Cleared = { readonly at: number; readonly cleared: true };

/** A provider's last start as the provider list shows it: when it ended, whether it started, and why not. */
export type LastStartView = { readonly at: string; readonly ok: boolean; readonly words: string | null };

/** Where a start's end is kept: the store's settings (absent: nowhere), the provider's registry id and label, the kind
 *  it was asked for, the claim's signal (a start it cut is not the provider's), the clock and where a failed write is said. */
export type StartNote = {
  readonly settings?: Pick<Settings, "get" | "putIfAbsent" | "replaceIf">;
  readonly provider: string;
  readonly label: string;
  readonly kind: string;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  /** When the keys the start uses were read (ms): a row cleared after it (keys saved since) is not undone by the start.
   *  Absent, when the start began. */
  readonly keysAt?: number;
  readonly log?: (line: string) => void;
};

/** How long a start's end waits on its row's write before it answers; the write goes on past it. */
export const KEEP_WAIT_MS = 2_000;

/** Tries of the row's compare-and-set while another end writes it at once. */
const KEEP_TRIES = 3;

/** How deep a failure's causes are read for the provider's. */
const CAUSE_DEPTH = 5;

/** How a start's failure is kept, or undefined for one that is no failure of the provider's: a capacity refusal in
 *  serve's capacity words, and one for its rate limit in serve's rate-limit words; the provider's failure (its Result's failure, marked; what its call threw, byProvider; or
 *  either as the cause of serve's words over it) in its class's sentence; anything else none. */
function failedOf(error: unknown, note: StartNote): { readonly words: string; readonly class: LastStartClass } | undefined {
  if (error instanceof CapacityRefused) return { words: `${note.label} could not start a ${note.kind} computer: ${CAPACITY_WORDS}.`, class: "capacity" };
  if (error instanceof RateLimited) return { words: `${note.label} could not start a ${note.kind} computer: ${RATE_LIMITED_WORDS}.`, class: "rate_limited" };
  let provider: unknown;
  for (let at = error, depth = 0; at !== undefined && at !== null && depth < CAUSE_DEPTH; at = (at as { cause?: unknown }).cause, depth++) {
    if (isProviderError(at) || raisedByProvider(at)) {
      provider = at;
      break;
    }
  }
  if (provider === undefined) return undefined;
  if (isRateLimited(provider)) return { words: `${note.label} could not start a ${note.kind} computer: ${RATE_LIMITED_WORDS}.`, class: "rate_limited" };
  const said = providerErrorWords(provider, { provider: note.label, kind: note.kind });
  return { words: said.words, class: said.class };
}

/** When a kept row ended, or undefined for a row that is no last start. */
const keptAt = (kept: unknown): number | undefined => {
  const at = (kept as { at?: unknown } | null | undefined)?.at;
  return typeof kept === "object" && kept !== null && typeof at === "number" && Number.isFinite(at) ? at : undefined;
};

const isCleared = (kept: unknown): boolean => keptAt(kept) !== undefined && (kept as { cleared?: unknown }).cleared === true;

/** When a kept row's provider was last cleared (ms): a Cleared row's own time, or the time a start written over one
 *  kept; undefined for a row never cleared. */
const clearedAtOf = (kept: unknown): number | undefined => {
  if (isCleared(kept)) return keptAt(kept);
  const at = keptAt(kept) === undefined ? undefined : (kept as { clearedAt?: unknown }).clearedAt;
  return typeof at === "number" && Number.isFinite(at) ? at : undefined;
};

/** `kept` (a start under keys read at `began`) written under `key` unless the row holds a later end, or was cleared after
 *  those keys were read: of two starts that end at once the later stays, and one under keys saved since is not kept,
 *  even after a start under the new keys has replaced the clear (it carries the clear's time on). */
async function keep(settings: NonNullable<StartNote["settings"]>, key: string, kept: LastStart, began: number): Promise<void> {
  for (let tries = 0; tries < KEEP_TRIES; tries++) {
    const was = await settings.get(key);
    const clearedAt = clearedAtOf(was);
    if (clearedAt !== undefined && clearedAt > began) return;
    if (!isCleared(was) && (keptAt(was) ?? Number.NEGATIVE_INFINITY) > kept.at) return;
    const row: LastStart = clearedAt === undefined ? kept : { ...kept, clearedAt };
    if (was === undefined) {
      if (JSON.stringify(await settings.putIfAbsent(key, row)) === JSON.stringify(row)) return;
    } else if (await settings.replaceIf(key, was, row)) return;
  }
  throw new Error(`its row changed under each of ${KEEP_TRIES} tries`);
}

/** `launching` (a provider's start, past its tries) as it ends, its end kept under the provider's key: the value it
 *  answers, or what it throws. The write is waited on up to KEEP_WAIT_MS; one that fails is said on `log`, and changes
 *  neither. With no `note` (a start that is no provider's: a paired computer) nothing is kept. */
export async function noteStart<T>(launching: Promise<T>, note: StartNote | undefined): Promise<T> {
  if (!note) return launching;
  const now = note.now ?? Date.now;
  const began = note.keysAt ?? now();
  let kept: LastStart | undefined;
  try {
    const value = await launching;
    kept = { at: now(), ok: true };
    return value;
  } catch (error) {
    const failed = note.signal?.aborted ? undefined : failedOf(error, note);
    if (failed !== undefined) kept = { at: now(), ok: false, ...failed };
    throw error;
  } finally {
    if (kept && note.settings) {
      const [settings, row] = [note.settings, kept];
      const writing = Promise.resolve()
        .then(() => keep(settings, lastStartKey(note.provider), row, began))
        .catch((error: unknown) => (note.log ?? console.warn)(`${note.label}'s last start could not be kept for the provider list: ${String((error as Error)?.message ?? error).slice(0, 200)}`));
      let timer: NodeJS.Timeout | undefined;
      const waited = new Promise<void>((resolve) => (timer = setTimeout(resolve, KEEP_WAIT_MS)).unref?.());
      await Promise.race([writing, waited]).finally(() => clearTimeout(timer));
    }
  }
}

/** A kept row as the provider list shows it, or null where it is no last start (a row of another shape). */
function viewOf(kept: unknown): LastStartView | null {
  const at = keptAt(kept);
  // A time past what a Date holds (±8.64e15 ms) has no ISO form: the row is skipped, never the whole list.
  const date = at === undefined ? undefined : new Date(at);
  if (date === undefined || Number.isNaN(date.getTime())) return null;
  const { ok, words } = kept as { ok?: unknown; words?: unknown };
  if (ok === true) return { at: date.toISOString(), ok: true, words: null };
  if (ok === false && typeof words === "string") return { at: date.toISOString(), ok: false, words };
  return null;
}

/** Each provider's last start as the provider list shows it, by registry id, read in one listing: none where none is
 *  kept, what is kept is no last start, or the read fails. */
export async function lastStartsOf(settings: Pick<Settings, "all"> | undefined): Promise<ReadonlyMap<string, LastStartView>> {
  const views = new Map<string, LastStartView>();
  if (!settings) return views;
  const rows = await settings.all({ prefix: PREFIX }).catch(() => []);
  for (const row of rows) {
    const view = row.key.startsWith(PREFIX) ? viewOf(row.value) : null;
    if (view) views.set(row.key.slice(PREFIX.length), view);
  }
  return views;
}

/** A provider's last start row as it is kept, for an account test to read before it reads its keys (clearLastStart's
 *  `was`); undefined where none is kept or the read fails. */
export async function readLastStart(settings: Pick<Settings, "get"> | undefined, provider: string): Promise<unknown> {
  return await settings?.get(lastStartKey(provider)).catch(() => undefined);
}

/** A provider's last start cleared, best effort: `why` "keys" (its keys saved: what was kept was another setup's) clears
 *  any; "test" (an account test that passed: its key taken) a key refused alone, and only the one the test answers for:
 *  `was`, the row read before the test read its keys (readLastStart), while the row still holds it. A failure kept while
 *  the test ran (keys saved and refused since) is no failure the test answers for, and stays. A provider not reached may
 *  be its machine's connect, which an account read does not reach. The row then holds when it was cleared (Cleared), so a
 *  start that began before is not kept after (keep). A clear that fails is said on `log` and throws nothing: the save or
 *  the test it follows stands. */
export async function clearLastStart(
  settings: Pick<Settings, "put" | "replaceIf"> | undefined,
  provider: string,
  why: "keys" | "test",
  { now = Date.now, log = console.warn, was }: { readonly now?: () => number; readonly log?: (line: string) => void; readonly was?: unknown } = {},
): Promise<void> {
  if (!settings) return;
  const key = lastStartKey(provider);
  try {
    const cleared: Cleared = { at: now(), cleared: true };
    if (why === "keys") return await settings.put(key, cleared);
    const { ok, class: sorted } = (was ?? {}) as { ok?: unknown; class?: unknown };
    if (ok === false && sorted === "key") await settings.replaceIf(key, was, cleared);
  } catch (error) {
    log(`${provider}'s last start could not be cleared for the provider list: ${String((error as Error)?.message ?? error).slice(0, 200)}`);
  }
}
