// A run's browser sends: what its agent sends out through the browser tool (a form submitted, a post, a message, a
// signup), counted per run and, where the run's start set them, held to the operator's limits. What a send is, and how it
// is weighed before it leaves, is pi-browser's send watch (sends.ts): an agent input action followed within a few seconds
// by a request that is not a GET (a Document, an XHR or a fetch, to any site), one send per action. This file is the
// server's meter of them (browserSendMeter, BrowserExtensionOptions.sends).
//
// The limits are the operator's, never a definition's or a person's: a run's start names them in the AgentRun-Browser-Sends
// header (`run=<n>; day=<n>`), taken only from a server token (AGENTRUN_TOKENS) on a run's start, as the fetch group is
// (fetch-group.ts), and kept with the run's launch (`browser_sends`). `run` holds the run to that many sends; `day` holds
// the run's account (its workspace, else its fetch group: Runs.fetchScope, the name web_fetch's budget counts under) to
// that many sends a UTC day, across its runs that have a day limit, on every runner: a run with none doesn't count into it.
// AgentRun-Browser-Sends-Note gives the operator's own words to say after a refusal. With neither header the run's sends
// are counted and never refused. A send past a limit is failed before it leaves, the agent is told in the refusal's words, and the run goes on.
//
// What survives what: the run's count is its journal's (a BROWSER_SEND record on the root per send weighed), read again
// at each claim, so a restart or another runner keeps it. The day's count is one row of the store's settings per account
// and UTC day (dayKey), moved by compare-and-set, so the runners sharing a store share it; rows of days before yesterday
// are pruned. A day count that cannot be read or moved (the store unavailable) is skipped for that send, said in the log
// (`browser_sends_day_skipped`), and the run's own limit still holds.
//
// The log says the run's sends at each let-go of a run that sent anything (`browser_sends`): its id, the count, the
// refused count and the hosts the sends went to, each with its count (`hosts=forum.example:2,mail.example:1`). Hosts only: never a URL, a path or a body.
import { randomUUID } from "node:crypto";
import { ROOT_CONVERSATION_ID, type Tx } from "@earendil-works/pi-durable";
import type { IncomingMessage } from "node:http";
import { logLine } from "./print.js";
import type { RunFetchScope, Settings } from "./store/store.js";
import type { EntryLike } from "./timeline/index.js";
import { FETCH_GROUP_HEADER, FETCH_GROUP_ROUTES } from "./fetch-group.js";
import { WORKSPACE_HEADER } from "./workspace-scope.js";

/** The operator's limits on a run's browser sends, as its launch keeps them (`browser_sends`). Absent: counted only. */
export type BrowserSendLimits = {
  /** At most this many sends in the run. */
  readonly per_run?: number;
  /** At most this many sends a UTC day across the account's runs that have a day limit (its workspace, else its fetch group). */
  readonly per_day?: number;
  /** The operator's words said after a refusal's own. */
  readonly note?: string;
};

/** The headers a run's start names its limits and the operator's words in, as their words name them, and lower case. */
export const BROWSER_SENDS_NAME = "AgentRun-Browser-Sends";
export const BROWSER_SENDS_HEADER = "agentrun-browser-sends";
export const BROWSER_SENDS_NOTE_NAME = "AgentRun-Browser-Sends-Note";
export const BROWSER_SENDS_NOTE_HEADER = "agentrun-browser-sends-note";
/** The largest limit. */
export const MAX_BROWSER_SENDS = 100_000;
/** The operator's words, in characters. */
export const MAX_BROWSER_SENDS_NOTE = 300;
/** The run journal's record of one send weighed (on the root): its host, and `refused` when it was not made. */
export const BROWSER_SEND = "agentrun.browser_send";
/** The log's line of a run's sends, and of a day count skipped. */
export const BROWSER_SENDS_EVENT = "browser_sends";
export const BROWSER_SENDS_DAY_SKIPPED = "browser_sends_day_skipped";
/** The most hosts a run's count names; the sends to any more are counted under OTHER_HOSTS. */
export const MAX_SEND_HOSTS = 64;
export const OTHER_HOSTS = "(other hosts)";
/** How many times a day count's compare-and-set is tried when other runners move the row between its read and its write. */
const DAY_TRIES = 16;
/** The settings rows of the day counts. */
const DAY_PREFIX = "browser_sends_day:";
/** How many days before yesterday are pruned, once a process a day. */
const PRUNE_DAYS = 7;

const LIMIT = /^(run|day)=([1-9][0-9]{0,5})$/;
/** Printable ASCII, as a header carries it. */
const NOTE = /^[\x20-\x7e]+$/;

/** The limits, null for an explicit `none`, or the words that refuse the header. */
export function parseBrowserSends(value: string): BrowserSendLimits | null | string {
  if (value === "none") return null;
  const said = `The ${BROWSER_SENDS_NAME} header is "run=<n>", "day=<n>" or both ("run=10; day=50"), each a whole number from 1 to ${MAX_BROWSER_SENDS.toLocaleString("en-US")}, or "none" alone, sent once.`;
  const limits: { per_run?: number; per_day?: number } = {};
  for (const part of value.split(";").map((one) => one.trim())) {
    const found = LIMIT.exec(part);
    if (!found) return said;
    const field = found[1] === "run" ? "per_run" : "per_day";
    const most = Number(found[2]);
    if (limits[field] !== undefined || most > MAX_BROWSER_SENDS) return said;
    limits[field] = most;
  }
  return limits;
}

/** Why the request `req` for `operation` (undefined: no route) may not carry the browser send headers it carries, in
 *  words, or undefined when it may. `serverToken`: a server token opened it. As the fetch group's rule: a run's start
 *  alone, from a server token; a `day` limit needs the account it counts under named on the same start (a workspace or
 *  a fetch group). */
export function browserSendsRefusal(req: IncomingMessage, operation: string | undefined, serverToken: boolean): string | undefined {
  const limits = req.headers[BROWSER_SENDS_HEADER];
  const note = req.headers[BROWSER_SENDS_NOTE_HEADER];
  if (limits === undefined && note === undefined) return undefined;
  if (operation === undefined || !FETCH_GROUP_ROUTES.has(operation)) return `The ${BROWSER_SENDS_NAME} and ${BROWSER_SENDS_NOTE_NAME} headers are taken only on a run's start (POST /agents/{agent_id}/runs or POST /runs): send this request without them.`;
  if (!serverToken) return `The ${BROWSER_SENDS_NAME} and ${BROWSER_SENDS_NOTE_NAME} headers are taken only on a request a server token (AGENTRUN_TOKENS) opens: a run's browser send limits are its operator's.`;
  if (limits === undefined) return `The ${BROWSER_SENDS_NOTE_NAME} header is said after a refusal of the ${BROWSER_SENDS_NAME} limits: send it with them.`;
  if (typeof limits !== "string") return `The ${BROWSER_SENDS_NAME} header is sent once.`;
  const parsed = parseBrowserSends(limits);
  if (typeof parsed === "string") return parsed;
  if (parsed === null) return note === undefined ? undefined : `Send ${BROWSER_SENDS_NAME} "none" without ${BROWSER_SENDS_NOTE_NAME}.`;
  if (note !== undefined && (typeof note !== "string" || !NOTE.test(note) || note.length > MAX_BROWSER_SENDS_NOTE)) return `The ${BROWSER_SENDS_NOTE_NAME} header is 1 to ${MAX_BROWSER_SENDS_NOTE} printable ASCII characters, sent once.`;
  if (parsed.per_day !== undefined && req.headers[WORKSPACE_HEADER] === undefined && req.headers[FETCH_GROUP_HEADER] === undefined) return `A ${BROWSER_SENDS_NAME} day limit counts an account's runs together: name the account on the same start (AgentRun-Workspace or AgentRun-Fetch-Group), or send only a run limit.`;
  return undefined;
}

/** The limits `req` names, once browserSendsRefusal took them; undefined for none. */
export function browserSendsOf(req: IncomingMessage): BrowserSendLimits | undefined {
  const limits = req.headers[BROWSER_SENDS_HEADER];
  if (typeof limits !== "string") return undefined;
  const parsed = parseBrowserSends(limits);
  if (parsed === null || typeof parsed === "string") return undefined;
  const note = req.headers[BROWSER_SENDS_NOTE_HEADER];
  return { ...parsed, ...(typeof note === "string" ? { note } : {}) };
}

/** The limits as a launch keeps them (`browser_sends`), or undefined for none set. */
export function browserSendsBody(limits: BrowserSendLimits | undefined): Record<string, number | string> | undefined {
  if (!limits || (limits.per_run === undefined && limits.per_day === undefined)) return undefined;
  return { ...(limits.per_run !== undefined ? { per_run: limits.per_run } : {}), ...(limits.per_day !== undefined ? { per_day: limits.per_day } : {}), ...(limits.note !== undefined ? { note: limits.note } : {}) };
}

const most = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_BROWSER_SENDS ? value : undefined);

/** A launch's `browser_sends` read back: undefined for none; null for one that cannot be read (the launch is then
 *  unreadable, as a kept tool quota that cannot be read makes it). */
export function readBrowserSends(stored: unknown): BrowserSendLimits | undefined | null {
  if (stored === undefined) return undefined;
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return null;
  const { per_run, per_day, note } = stored as Record<string, unknown>;
  const run = most(per_run);
  const day = most(per_day);
  if ((per_run !== undefined && run === undefined) || (per_day !== undefined && day === undefined) || (run === undefined && day === undefined)) return null;
  if (note !== undefined && (typeof note !== "string" || note.length > MAX_BROWSER_SENDS_NOTE)) return null;
  return { ...(run !== undefined ? { per_run: run } : {}), ...(day !== undefined ? { per_day: day } : {}), ...(typeof note === "string" ? { note } : {}) };
}

/** What the agent is told of a send past a limit: the limits, that it was not made, and what to do; then the operator's
 *  words, when it gave some. */
export function refusalWords(limits: BrowserSendLimits): string {
  const set = [limits.per_run !== undefined ? `${limits.per_run} per run` : undefined, limits.per_day !== undefined ? `${limits.per_day} per day` : undefined].filter(Boolean).join(", ");
  const words = `This account's browser send limit is reached (${set}). The send was not made. Continue without sending, or tell the user.`;
  return limits.note ? `${words} ${limits.note}` : words;
}

/** A run's sends as its journal holds them. */
export type SendCounts = { count: number; refused: number; hosts: Map<string, number> };

const countHost = (hosts: Map<string, number>, host: string): void => {
  const key = hosts.has(host) || hosts.size < MAX_SEND_HOSTS ? host : OTHER_HOSTS;
  hosts.set(key, (hosts.get(key) ?? 0) + 1);
};

/** The run's sends from its journal `entries`: the sends made (`count`, by host) and refused. */
export function sendCountsOf(entries: readonly EntryLike[]): SendCounts {
  const counts: SendCounts = { count: 0, refused: 0, hosts: new Map() };
  for (const entry of entries) {
    if (entry.kind !== BROWSER_SEND) continue;
    const data = (entry.data ?? {}) as { host?: unknown; refused?: unknown };
    if (data.refused === true) counts.refused += 1;
    else {
      counts.count += 1;
      if (typeof data.host === "string") countHost(counts.hosts, data.host);
    }
  }
  return counts;
}

/** The log line of a run's sends: its id, the count, the refused count, and each host with its count, most first, as
 *  `host:count` joined by commas (a host has no comma, space, quote or `=`); `-` for none. */
export function sendsLine(runId: string, counts: SendCounts): string {
  const hosts = [...counts.hosts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([host, count]) => `${host.replace(/[\s",=]/g, "_")}:${count}`);
  return logLine(BROWSER_SENDS_EVENT, { run: runId, count: counts.count, refused: counts.refused, hosts: hosts.join(",") || "-" });
}

/** The UTC day of `at`, YYYY-MM-DD. */
export const utcDay = (at: number): string => new Date(at).toISOString().slice(0, 10);
/** The settings row of an account's sends on a UTC day. */
export const dayKey = (day: string, scope: string): string => `${DAY_PREFIX}${day}:${scope}`;

/** The days whose rows a process has pruned. */
let pruned = "";

/** Counts one send for account `scope` on the UTC day of `at`, when the day holds fewer than `limit`: true when counted,
 *  false when the day is full. One row per account and day, moved by compare-and-set, so the runners sharing the store
 *  count one day; tried again when another moved it first. Throws when the store cannot be read or written. */
export async function admitDay(settings: Pick<Settings, "get" | "putIfAbsent" | "replaceIf" | "all" | "remove">, scope: string, limit: number, at: number = Date.now()): Promise<boolean> {
  const day = utcDay(at);
  const key = dayKey(day, scope);
  for (let tries = 0; tries < DAY_TRIES; tries++) {
    const was = await settings.get(key);
    // Each write carries its own mark, so a writer tells its insert from another's of the same count.
    const mark = randomUUID();
    if (was === undefined) {
      if ((await settings.putIfAbsent(key, { sent: 1, mark }) as { mark?: unknown } | undefined)?.mark !== mark) continue;
      await prune(settings, day).catch(() => undefined);
      return true;
    }
    const kept = (was as { sent?: unknown } | null)?.sent;
    const sent = typeof kept === "number" && Number.isSafeInteger(kept) && kept >= 0 ? kept : 0;
    if (sent >= limit) return false;
    if (await settings.replaceIf(key, was, { sent: sent + 1, mark })) return true;
  }
  throw new Error("the day's browser send count kept moving under this runner");
}

/** Gives back one send of account `scope`'s count on the UTC day of `at`: a send counted and then not made (its journal
 *  did not keep it). Never below zero. Throws when the store cannot be read or written. */
export async function releaseDay(settings: Pick<Settings, "get" | "replaceIf">, scope: string, at: number = Date.now()): Promise<void> {
  const key = dayKey(utcDay(at), scope);
  for (let tries = 0; tries < DAY_TRIES; tries++) {
    const was = await settings.get(key);
    const kept = (was as { sent?: unknown } | null | undefined)?.sent;
    if (was === undefined || typeof kept !== "number" || kept <= 0) return;
    if (await settings.replaceIf(key, was, { sent: kept - 1, mark: randomUUID() })) return;
  }
  throw new Error("the day's browser send count kept moving under this runner");
}

/** Removes the day counts of the days before yesterday, once a process a day. */
async function prune(settings: Pick<Settings, "all" | "remove">, day: string): Promise<void> {
  if (pruned === day) return;
  pruned = day;
  const today = Date.parse(`${day}T00:00:00Z`);
  for (let back = 2; back <= PRUNE_DAYS + 1; back++) {
    for (const row of await settings.all({ prefix: `${DAY_PREFIX}${utcDay(today - back * 86_400_000)}:` })) await settings.remove(row.key);
  }
}

/** What a day count came to: counted, the day full, or skipped (the store could not count it, or the run has no account). */
export type DayAnswer = "admitted" | "refused" | "skipped";

/** On a runner: the day count of one send of run `runId` weighed at `at`, under the account its store names
 *  (Runs.fetchScope), held to `limit`; with `back`, that count given back on the UTC day of `at` (releaseDay), which is the
 *  day it was counted on. Skipped, with its log line, when the run has no account or the store fails. */
export async function runnerSendDay(store: { readonly runs: { fetchScope(id: string): Promise<RunFetchScope | null | undefined> }; readonly settings: Pick<Settings, "get" | "putIfAbsent" | "replaceIf" | "all" | "remove"> }, runId: string, limit: number, log: (line: string) => void = (line) => void process.stderr.write(`agentrun-serve: ${line}\n`), { at = Date.now(), back = false }: { at?: number; back?: boolean } = {}): Promise<DayAnswer> {
  try {
    const scope = await store.runs.fetchScope(runId);
    if (!scope) {
      log(logLine(BROWSER_SENDS_DAY_SKIPPED, { run: runId, why: "no_account" }));
      return "skipped";
    }
    if (back) {
      await releaseDay(store.settings, scope.name, at);
      return "admitted";
    }
    return (await admitDay(store.settings, scope.name, limit, at)) ? "admitted" : "refused";
  } catch {
    log(logLine(BROWSER_SENDS_DAY_SKIPPED, { run: runId, why: "store" }));
    return "skipped";
  }
}

/** Where a run's process asks its runner for a send's day count, or to give one back (`back`) (run-child.ts): unset, the
 *  run's own store is asked. */
let dayAsker: ((at: number, back: boolean) => Promise<DayAnswer>) | undefined;
/** A run's own process asks its runner, which reads the run's limit and account itself (run-child-host.ts
 *  "browserSendDay"); an answer that is none of the three is a failure, and the day is skipped. */
export function askBrowserSendDayVia(ask: (at: number, back: boolean) => Promise<unknown>): void {
  dayAsker = async (at, back) => {
    const said = await ask(at, back).catch(() => "skipped");
    return said === "admitted" || said === "refused" ? said : "skipped";
  };
}
/** The day count of a send (and its give-back, `back`), as this process asks it: its runner, in a run's own process;
 *  else `local`. */
export const sendDayVia = (local: (at: number, back: boolean) => Promise<DayAnswer>): ((at: number, back?: boolean) => Promise<DayAnswer>) => (at, back = false) => (dayAsker ?? local)(at, back);

/** The server's meter of one run's sends (pi-browser's SendMeter): each send weighed against the run's limit, then the
 *  day's (`day`), one at a time, recorded on the run's root (`record`), and refused in refusalWords past either. With no
 *  limit it holds nothing, and every send is only counted. `seed` reads the run's sends of earlier claims from its
 *  journal; `line` is the log's line of the run's sends, or undefined when it sent nothing. */
export function browserSendMeter(options: {
  readonly runId: string;
  readonly limits?: BrowserSendLimits;
  /** The day's count of a send weighed at `at`; with `back` true, the count of that same `at`'s day given back. */
  readonly day?: (at: number, back?: boolean) => Promise<DayAnswer>;
  readonly record: (send: { host: string; refused?: true }) => Promise<void>;
  readonly log?: (line: string) => void;
}): { readonly meter: { readonly holds: boolean; admit(send: { host: string }): Promise<string | undefined> }; seed(entries: readonly EntryLike[]): void; counts(): SendCounts; line(): string | undefined } {
  const { runId, limits = {}, record } = options;
  const log = options.log ?? ((line: string) => void process.stderr.write(`agentrun-serve: ${line}\n`));
  let counts: SendCounts = { count: 0, refused: 0, hosts: new Map() };
  const words = refusalWords(limits);
  const holds = limits.per_run !== undefined || limits.per_day !== undefined;
  // One send at a time, so a run's limit is never passed by two weighed at once.
  let queue: Promise<unknown> = Promise.resolve();
  const weigh = async (host: string): Promise<string | undefined> => {
    let refused = limits.per_run !== undefined && counts.count >= limits.per_run;
    let dayCounted = false;
    // The moment the day is counted at: a count given back is given back on that day, not on the next.
    const at = Date.now();
    if (!refused && limits.per_day !== undefined && options.day) {
      const answer = await options.day(at);
      refused = answer === "refused";
      dayCounted = answer === "admitted";
    }
    // Recorded before it is counted or let go: a send the journal does not keep would be missing from the run's count at
    // its next claim. Under a limit an unrecorded send is refused (the throw: pi-browser fails it as unweighed); with none
    // it goes, counted here alone.
    let unrecorded = false;
    await record(refused ? { host, refused: true } : { host }).catch((error: unknown) => {
      unrecorded = true;
      log(logLine("browser_send_unrecorded", { run: runId, why: String((error as Error)?.message ?? error).slice(0, 200), level: "warn" }));
    });
    if (refused || (unrecorded && holds)) counts.refused += 1;
    else {
      counts.count += 1;
      countHost(counts.hosts, host);
    }
    if (unrecorded && holds && !refused) {
      // Not made, so the account's day gets its count back.
      if (dayCounted) await options.day?.(at, true).catch(() => undefined);
      throw new Error("the run's journal did not keep this send");
    }
    return refused ? words : undefined;
  };
  return {
    meter: {
      holds,
      admit: ({ host }) => {
        const answer = queue.then(() => weigh(host));
        queue = answer.catch(() => undefined);
        return answer;
      },
    },
    seed: (entries) => {
      counts = sendCountsOf(entries);
    },
    counts: () => counts,
    line: () => (counts.count + counts.refused > 0 ? sendsLine(runId, counts) : undefined),
  };
}

/** The record of a send on the run's root, in `tx`. */
export const recordSend = async (tx: Tx, send: { host: string; refused?: true }): Promise<void> => void (await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: BROWSER_SEND, data: send }));
