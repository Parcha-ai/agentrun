// A computer protocol call as a run's record keeps it: its method, when it started, whether it answered, how long it
// took, its error's code, the app it named, and for ui.act each step's kind, what it acted on as a person reads it, the
// route it ran by and whether a readback showed it took. Never a typed or set value and never an answer's bytes: no
// screenshot is in it, and no text a step set or typed (a secure field's included). What a step acted on is the element's
// role and name as the run's own ui.observe answers showed them (the words on the screen, never a field's value), a key
// step's chord (one with a modifier, or a named key: never a lone character, which may be a password's), a nav step's
// place.
//
// The record has two homes. The owner's calls (the computer call channel, computer-channel.ts) are `computer.call`
// entries on the run's journal. The agent's calls are the `computer_calls` of the tool call that made them, on its
// tool_result row (timeline/timeline.ts): the adapter loop runs each tool call inside recordingCalls (a pi-native tool's
// through the session's io: pi.ts; a codemode script's computer call is a call of its own, on its own row), and the run's computer client (recordedClient, made at the
// claim) records each call made inside one. The scope is the process's that runs the loop: a run in a process of its own
// records its calls there (run-child-deps.ts computerHere), since the runner's client sees each arrive over the channel.
import { AsyncLocalStorage } from "node:async_hooks";
import type { ComputerClient, ComputerError, Result } from "@parcha/agentrun-computer";
import { stepOf, type ComputerCallRow, type ComputerStepRow } from "./timeline/computer.js";

/** Network none's tripwire on a computer its provider just made (CreatedComputer.tripwire: the provider proved network
 *  none from inside before create answered, and tries the outside addresses beside the run's first calls), watched from
 *  the create's answer on, before the claim connects to it: a tripwire that fails fast deletes the computer under a
 *  connect still out. Once it failed, `stop` is told its words once, whether or not the computer was connected or called:
 *  the run's end. A tripwire that throws is a failure, never a pass. `settled`: undefined once it passed, else its
 *  failure (code refused, never gone or deleted, so the claim never makes the sandbox again in its place: lostAware), set
 *  in `failed()` before `stop` answers. */
export type TripwireWatch = { readonly settled: Promise<ComputerError | undefined>; failed(): ComputerError | undefined };

export function tripwireWatch(tripwire: Promise<Result<void>>, stop: (words: string) => Promise<void>): TripwireWatch {
  let refused: ComputerError | undefined;
  const settled = tripwire
    .then(
      (read): ComputerError | undefined => (read.ok ? undefined : { code: "refused", message: read.error.message }),
      (error: unknown): ComputerError => ({ code: "refused", message: `network none's tripwire did not settle in a result: ${error instanceof Error ? error.message : String(error)}` }),
    )
    .then(async (failed) => {
      refused = failed;
      if (failed) await stop(failed.message).catch(() => undefined);
      return failed;
    });
  return { settled, failed: () => refused };
}

/** A start that failed because its computer's tripwire failed (tripwireWatch): its words are the tripwire's, said as they
 *  are (code computer_unavailable, serve's own words, never reworded as the provider's), and the run was stopped in them
 *  already, so whoever catches it stops nothing again and makes nothing in its place. */
export class TripwireRefused extends Error {
  readonly code = "computer_unavailable";
}

/** `client` held by its computer's tripwire (tripwireWatch). Each call goes out at once and its answer is held until the
 *  tripwire settles: once it passed, each answers as the computer gave it; once it failed, each answers its refusal. A
 *  call whose signal aborts while its answer is held answers aborted at once, so a cancel or a stop never waits on the
 *  tripwire. Once it failed, a call made after is refused in its words before it is sent, so it never reaches the
 *  computer: the provider's delete may have failed and left the sandbox up. A release awaits `watch.settled`, so the
 *  computer is let go after its tripwire ends, never under it. */
export function tripwireHeld(client: ComputerClient, watch: TripwireWatch): ComputerClient {
  const { settled } = watch;
  // Bound: a provider's DaemonClient reads its own fields through `this`.
  const send = client.call.bind(client) as (method: string, params: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;
  return {
    call: (async (method: string, params: unknown, options?: { signal?: AbortSignal }) => {
      const refused = watch.failed();
      if (refused) return { ok: false, error: refused };
      const signal = options?.signal;
      const answer = send(method, params, options);
      // An answer left unread (the tripwire failed, or the call was cancelled) never rejects unhandled.
      answer.catch(() => undefined);
      const aborted = { code: "aborted", message: "the call was cancelled while network none's tripwire was still out" } as const;
      let quit: (() => void) | undefined;
      const cancelled = new Promise<"aborted">((resolve) => {
        if (signal?.aborted) return resolve("aborted");
        quit = () => resolve("aborted");
        signal?.addEventListener("abort", quit, { once: true });
      });
      try {
        const failed = await Promise.race([settled, cancelled]);
        if (failed === "aborted") return { ok: false, error: aborted };
        if (failed) return { ok: false, error: failed };
        return await answer;
      } finally {
        if (quit) signal?.removeEventListener("abort", quit);
      }
    }) as ComputerClient["call"],
    close: () => client.close(),
  };
}

/** The element a step acted on, as the run's ui.observe answers named it: its role, and its name when it has one. */
export type ComputerTarget = NonNullable<ComputerStepRow["on"]>;

/** One step of a ui.act call: its kind (press, set, click, type, key, ...), what it acted on (`on`, a key step's `keys`,
 *  a nav step's `nav`), and how it ran (its route, and whether a readback showed it took) or the kind of error that
 *  refused it. */
export type ComputerStepRecord = ComputerStepRow;

/** One computer call, as a run's record keeps it: its method, when it started (`started_at`, ISO, so a reader places each
 *  call of a tool call on the run's own clock), the app it named (apps.launch's and apps.terminate's id, a ui call's
 *  target app; for a ui.observe that named none, the app its answer showed), whether it answered and in how long, the error's code when it failed, and a ui.act's steps and whether
 *  its expect held. */
export type ComputerCallRecord = ComputerCallRow;

/** The most calls one tool call's record keeps (a code-mode script may make many); past it, `dropped` counts the rest. */
export const MAX_RECORDED_CALLS = 200;

/** The journal entry kind of one tool call's computer calls, kept beside the call on the run's root: `{ call, calls,
 *  dropped? }`, `call` the tool call's id. */
export const COMPUTER_CALLS = "computer.calls";

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj | undefined => (value && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : undefined);

/** A record as an entry kept it, or undefined when it is not one (an entry another build wrote). */
function recordOf(value: unknown): ComputerCallRecord | undefined {
  const one = obj(value);
  if (!one || typeof one.method !== "string" || typeof one.ok !== "boolean" || typeof one.ms !== "number") return undefined;
  if (typeof one.started_at !== "string") return undefined;
  const steps = Array.isArray(one.steps) ? one.steps.flatMap((step) => {
    const s = obj(step);
    if (!s || typeof s.do !== "string") return [];
    const on = targetOf(s.on);
    return [{
      do: s.do,
      ...(on ? { on } : {}),
      ...(typeof s.keys === "string" ? { keys: s.keys } : {}),
      ...(typeof s.nav === "string" ? { nav: s.nav } : {}),
      ...(typeof s.route === "string" ? { route: s.route } : {}),
      ...(typeof s.verified === "boolean" ? { verified: s.verified } : {}),
      ...(typeof s.error === "string" ? { error: s.error } : {}),
    }];
  }) : undefined;
  return {
    method: one.method, started_at: one.started_at, ...(typeof one.app === "string" ? { app: one.app } : {}), ok: one.ok, ms: one.ms,
    ...(typeof one.code === "string" ? { code: one.code } : {}),
    ...(steps ? { steps } : {}),
    ...(one.expect === "met" || one.expect === "unmet" ? { expect: one.expect } : {}),
  };
}

/** Each tool call's computer calls, by the call's id, from a run's COMPUTER_CALLS entries: its records, and how many it
 *  dropped. */
export function computerCallsOf(entries: readonly { readonly kind: string; readonly data?: unknown }[]): Map<string, { readonly calls: readonly ComputerCallRecord[]; readonly dropped: number }> {
  const out = new Map<string, { calls: readonly ComputerCallRecord[]; dropped: number }>();
  for (const entry of entries) {
    if (entry.kind !== COMPUTER_CALLS) continue;
    const data = obj(entry.data);
    if (typeof data?.call !== "string" || !Array.isArray(data.calls)) continue;
    const calls = data.calls.flatMap((call) => recordOf(call) ?? []);
    out.set(data.call, { calls, dropped: typeof data.dropped === "number" ? data.dropped : 0 });
  }
  return out;
}

/** A ComputerTarget as an entry kept it. */
function targetOf(value: unknown): ComputerTarget | undefined {
  const one = obj(value);
  if (!one || typeof one.role !== "string") return undefined;
  return { role: one.role, ...(typeof one.name === "string" ? { name: one.name } : {}) };
}

/** The longest element name a row shows: past it, cut with "…" (shownName), after the run's redaction read it whole. */
export const MAX_TARGET_NAME = 60;
/** The longest element name a record keeps, whole. A longer one (no control's name on a screen is that long) is kept as
 *  no name at all: a part of it could hold part of a secret the redaction no longer recognizes. */
export const MAX_KEPT_NAME = 1000;

/** An element's name as a row shows it: through the run's redaction whole, then cut at MAX_TARGET_NAME. Cut first, a
 *  held secret across the cut would show its first part. */
export function shownName(name: string, redact?: (text: string) => string): string {
  const said = redact ? redact(name) : name;
  return said.length > MAX_TARGET_NAME ? `${said.slice(0, MAX_TARGET_NAME - 1)}…` : said;
}

/** What a ui.act step's ref names, as the run's ui.observe answers showed it. */
export type TargetNames = (ref: string) => ComputerTarget | undefined;

/** A ui.act step's record: what it acted on from its params (stepOf, the element by `names`), how it ran from its
 *  result. */
function stepRecord(step: unknown, result: unknown, names: TargetNames): ComputerStepRecord {
  const what = stepOf(step, names);
  const ran = obj(result);
  const error = obj(ran?.error);
  if (error) return { ...what, error: typeof error.kind === "string" ? error.kind : "error" };
  return { ...what, ...(typeof ran?.route === "string" ? { route: ran.route } : {}), ...(typeof ran?.verified === "boolean" ? { verified: ran.verified } : {}) };
}

/** The app a call of `method` names: apps.launch's and apps.terminate's id, a ui call's target app. */
function appOf(method: string, params: unknown): string | undefined {
  const given = obj(params);
  const app = method.startsWith("apps.") ? given?.id : method.startsWith("ui.") ? obj(given?.target)?.app : undefined;
  return typeof app === "string" && app ? app : undefined;
}

/** The record of a call of `method` with `params`, started at `startedAt` (ms since the epoch), that answered `answer`
 *  (`{ ok, value }` or `{ ok: false, error }`) after `ms`. Reads the params only for the app they name and a ui.act's
 *  steps (each step's element by `names`); keeps no typed or set value. */
export function callRecordOf(method: string, params: unknown, answer: unknown, ms: number, startedAt: number, names: TargetNames = () => undefined): ComputerCallRecord {
  const said = obj(answer);
  const ok = said?.ok === true;
  // A look that names no app looks at the one in front: the answer names it.
  const shown = method === "ui.observe" && ok ? obj(obj(said?.value)?.app)?.id : undefined;
  const app = appOf(method, params) ?? (typeof shown === "string" && shown ? shown : undefined);
  const base = { method, started_at: new Date(startedAt).toISOString(), ...(app ? { app } : {}), ok, ms: Math.max(0, Math.round(ms)) };
  if (!ok) {
    const code = obj(said?.error)?.code;
    return { ...base, code: typeof code === "string" ? code : "error" };
  }
  if (method !== "ui.act") return base;
  const value = obj(said?.value);
  const results = Array.isArray(value?.steps) ? value.steps : [];
  const asked = Array.isArray(obj(params)?.steps) ? (obj(params)!.steps as unknown[]) : [];
  return {
    ...base,
    steps: results.map((result, index) => stepRecord(asked[index], result, names)),
    ...(value?.expect === "met" || value?.expect === "unmet" ? { expect: value.expect } : {}),
  };
}

/** The most refs a client keeps the names of: past it, the ones learned first go. */
const MAX_NAMED_REFS = 10_000;

/** The names a client's ui.observe answers gave each ref: role and name (never a value), the name whole up to
 *  MAX_KEPT_NAME (the row cuts it, after the redaction: shownName).
 *  Each observe's nodes are learned again (a ref's element keeps its ref across states, so its newest name wins). */
export class RefNames {
  readonly #byRef = new Map<string, ComputerTarget>();
  learn(answer: unknown): void {
    const nodes = obj(obj(answer)?.value)?.nodes;
    if (!Array.isArray(nodes)) return;
    for (const node of nodes) {
      const one = obj(node);
      if (typeof one?.ref !== "string" || typeof one.role !== "string") continue;
      const name = typeof one.name === "string" ? one.name.replace(/\s+/g, " ").trim() : "";
      this.#byRef.delete(one.ref);
      this.#byRef.set(one.ref, { role: one.role, ...(name && name.length <= MAX_KEPT_NAME ? { name } : {}) });
    }
    for (const ref of this.#byRef.keys()) {
      if (this.#byRef.size <= MAX_NAMED_REFS) break;
      this.#byRef.delete(ref);
    }
  }
  readonly of: TargetNames = (ref) => this.#byRef.get(ref);
}

/** What a scope holds: its records, and how many it dropped past MAX_RECORDED_CALLS. */
type Scope = { readonly calls: ComputerCallRecord[]; dropped: number };
const scope = new AsyncLocalStorage<Scope>();

/** Runs `work` with every call a recordedClient makes inside it recorded, in the order the calls were made, and hands
 *  the records (with how many past MAX_RECORDED_CALLS were dropped) to `keep` once it settled, thrown or not, when it
 *  made any. `keep` is waited for and never fails the work. A scope inside another records into the inner one only. */
export async function recordingCalls<T>(work: () => Promise<T>, keep: (calls: readonly ComputerCallRecord[], dropped: number) => Promise<void>): Promise<T> {
  const mine: Scope = { calls: [], dropped: 0 };
  try {
    return await scope.run(mine, work);
  } finally {
    if (mine.calls.length > 0) await keep(mine.calls, mine.dropped).catch(() => undefined);
  }
}

/** Runs `work` outside any recordingCalls scope: its calls are recorded on no tool call (the owner's, through the
 *  channel, which the runner writes a record of its own for). */
export function unrecorded<T>(work: () => T): T {
  return scope.exit(work);
}

/** `client`, with each call made inside a recordingCalls scope recorded there when it settles. A call outside any scope
 *  (the owner's, through the channel, or the runner's own) is recorded nowhere; its ui.observe answer still names the
 *  refs a later recorded step acts on. */
export function recordedClient(client: ComputerClient): ComputerClient {
  const names = new RefNames();
  // Bound: a provider's DaemonClient reads its own fields through `this`.
  const send = client.call.bind(client) as (method: string, params: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;
  return {
    call: (async (method: string, params: unknown, options?: { signal?: AbortSignal }) => {
      const into = scope.getStore();
      if (!into) {
        const answer = await send(method, params, options);
        if (method === "ui.observe") names.learn(answer);
        return answer;
      }
      // Its place is kept when it starts, so calls made together read in the order they were made, and the bound keeps
      // the first ones made. A call still going when its tool call ended reads unfinished.
      const startedAt = Date.now();
      const app = appOf(method, params);
      const open = { method, started_at: new Date(startedAt).toISOString(), ...(app ? { app } : {}), ok: false };
      const slot = into.calls.length < MAX_RECORDED_CALLS ? into.calls.push({ ...open, ms: 0, code: "unfinished" }) - 1 : undefined;
      if (slot === undefined) into.dropped += 1;
      const started = performance.now();
      const answer = await send(method, params, options).catch((error: unknown) => {
        if (slot !== undefined) into.calls[slot] = { ...open, ms: Math.round(performance.now() - started), code: "gone" };
        throw error;
      });
      if (method === "ui.observe") names.learn(answer);
      if (slot !== undefined) into.calls[slot] = callRecordOf(method, params, answer, performance.now() - started, startedAt, names.of);
      return answer;
    }) as ComputerClient["call"],
    close: () => client.close(),
  };
}

/** How a call of a run's end went unanswered (claimCutClient): "silent", it ran out of its own time or its connection was
 *  gone; "cut", a cut of ours ended it (a close's), which says nothing of the computer. */
export type Unanswered = "silent" | "cut";

/** `client` with each call cut by the claim's `signal` (beside the call's own signal, which still cuts it) until
 *  `release()`: a call in flight when it aborts ends then, and one made after it is refused before it is sent. A run's
 *  tools and their setup take the claim's signal (LoopDeps.signal: a lost claim, or the runner's shutdown once its drain
 *  is over), so a call to a daemon that never answers ends with the loop that made it, and the runner's close goes on at
 *  once instead of sitting out its whole stop window. From `release(then)` on (the run's end: its background processes
 *  ended, its scratch swept through the computer), no call is cut by the claim's signal: each, one in flight included,
 *  is cut by `then` instead (the end's own cut, at the close's releaseBy), so a daemon that never answers holds the end
 *  only until then and the claim's release still lands in the close's window. With no `then`, no call is cut at all.
 *  `unanswered`: what the last of those calls to be over found, where it got no answer (Unanswered): the computer is not
 *  asked for that step again before it is let go (spec-holds.ts). An error it answered is an answer. `waiting`: whether
 *  one of them is still out.
 *  `givenUp` (release's second): once it aborts, no call is handed to `client` at all, so what is laid over it does
 *  nothing for one (a synced folder's client saves the folder after a signal, one it refused too).
 *  `signal`: the cut itself, aborted with the claim's until `release(then)` and with `then` after it, for a call of the
 *  computer's that is not the client's (its mount's read-back, AttachableComputer.readBack). */
export function claimCutClient(client: ComputerClient, signal: AbortSignal): { readonly client: ComputerClient; readonly signal: AbortSignal; release(then?: AbortSignal, givenUp?: AbortSignal): void; unanswered(): Unanswered | undefined; waiting(): boolean } {
  // Bound: a provider's DaemonClient reads its own fields through `this`.
  const send = client.call.bind(client) as (method: string, params: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;
  const cut = new AbortController();
  let released = false;
  /** What cuts the calls from the release on: the end's own cut, or none. */
  let after: AbortSignal | undefined;
  /** Once aborted, a call made from the release on is answered here and never handed to `client` (release's `givenUp`). */
  let dropped: AbortSignal | undefined;
  /** What the last call made from the release on to be over found (unanswered), and how many are still out. */
  let unheard: Unanswered | undefined;
  let out = 0;
  const heard = (sent: Promise<unknown>): Promise<unknown> => {
    out += 1;
    return sent.then(
      (answer) => {
        out -= 1;
        const code = (answer as { error?: { code?: string } }).error?.code;
        // A cut that is the end's own time (a TimeoutError, runner/loop/release.ts endCut) is the computer's silence; any other
        // of ours may have come before it could answer.
        const ranOut = code === "timeout" || (code === "aborted" && (after?.reason as { name?: unknown } | undefined)?.name === "TimeoutError");
        unheard = ranOut || code === "gone" ? "silent" : code === "aborted" ? "cut" : undefined;
        return answer;
      },
      (error: unknown) => {
        out -= 1;
        unheard = undefined;
        throw error;
      },
    );
  };
  const onAbort = () => {
    if (!released) cut.abort(signal.reason);
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  // A signal of the call's own (AbortSignal.any holds its sources weakly): what listens for it, the run channel's
  // stand-in across the process among them, never piles up on the one cut's signal call after call.
  const cutBy = (by: AbortSignal, options: { signal?: AbortSignal } | undefined) => ({ ...options, signal: AbortSignal.any(options?.signal ? [options.signal, by] : [by]) });
  return {
    client: {
      call: ((method: string, params: unknown, options?: { signal?: AbortSignal }) => {
        if (!released) return send(method, params, cutBy(cut.signal, options));
        if (dropped?.aborted) return heard(Promise.resolve({ ok: false, error: { code: "aborted", message: `${method} was not sent: the step that asked for it was given up` } }));
        return heard(after ? send(method, params, cutBy(after, options)) : send(method, params, options));
      }) as ComputerClient["call"],
      close: () => client.close(),
    },
    signal: cut.signal,
    unanswered: () => unheard,
    waiting: () => out > 0,
    release: (then?: AbortSignal, givenUp?: AbortSignal) => {
      if (released) return;
      released = true;
      dropped = givenUp;
      signal.removeEventListener("abort", onAbort);
      if (!then) return;
      after = then;
      // A call in flight from before (the claim's signal not aborted, so its cut is not either) ends at `then` too.
      if (cut.signal.aborted) return;
      if (then.aborted) cut.abort(then.reason);
      else then.addEventListener("abort", () => cut.abort(then.reason), { once: true });
    },
  };
}
