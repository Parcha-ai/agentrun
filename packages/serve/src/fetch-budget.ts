// web_fetch's budget of new pages from one host: how many reads one run, and one workspace's runs together, may send to
// a destination host in a minute and in an hour. A run in no workspace whose start named a fetch group (fetch-group.ts)
// is counted with that group's runs as a workspace's are, under the same name: a backend names there the tenant whose
// run it starts on its own agent, and the tenant's runs and its workspace's share one budget. A refusal names whose
// budget it was: the run's, its workspace's runs', or, for a grouped run, its account's runs'. It bounds a fan-out
// shaped like a flood (a script or a wide map fetching one host as fast as it can) and a crawl of one site, while
// sitting far above what a run reading the web does.
// Only a read that would be sent counts: a part of a page the run's pages hold sends nothing and is never counted (web's
// Admit). Past a budget the read is refused unsent, and web_fetch answers a failed page whose words name the limit and
// when it lifts; the run goes on, and other hosts are fetched as before.
//
// The counts are this process's: the server's, for a run whose tools run in it; the runner's, for each run's own process,
// which asks its runner (askBudgetsVia, run-child.ts) and is never told its workspace, so a run cannot name another.
// Known limits: a runner in a process of its own counts its own runs alone, as its keyless holds are its own
// (web-holds.ts); a host is its whole hostname, so a site's subdomains are counted apart; a run in no workspace and no
// fetch group is held to its own budget alone; and the counters held are bounded (FETCH_COUNTERS_HELD), the least
// recently used going first.
// What it refuses is logged, `web_fetch_budget`, with ids and figures only: never the host or the URL asked.
//
// A remote MCP server's calls are counted on the same counters, under its pinned URL's host (mcp-gateway.ts `admit`,
// runner/mcp-run.ts): a run, or a workspace's runs, that calls one host's MCP tools and fetches its pages spends one
// budget. A call is not a page that can be read again later: one over a budget waits for room (wait) when room comes
// within the bound its gateway gives (over a minute's budget it does, but for a burst wider than a minute's room), and
// is refused unsent when it does not (a spent hour).
// A call that waited and is then refused before it leaves (its credential's custody, checked again after the wait) gives
// its count back (BudgetWait.release).
// Logged as `mcp_call_budget`, once a counter's lift, as web_fetch's are, and apart from them: neither event's line hides
// the other's. A server's listing at a save, and a meter's own read of its prices, are never counted.
import { setTimeout as sleepFor } from "node:timers/promises";
import { hostOf } from "@parcha/agentrun-web/server";
import { logLine } from "./print.js";

/** A budget of new pages from one host: at most `minute` in any minute and `hour` in any hour. */
export type HostBudget = { readonly minute: number; readonly hour: number };

/** One run's budget, per host. A model's own calls never come near it: each new page is a tool call answered with a part
 *  of up to 20,000 characters by default, and a part of a page the run holds is free. A workflow's map, 4 items at once
 *  by default, stays under it unless each read ends in under 0.4 s. What reaches it is a fan-out on one host (a script's
 *  loop, a map made wide) or a crawl of thousands of one site's pages. */
export const RUN_FETCH_BUDGET: HostBudget = { minute: 600, hour: 6_000 };
/** One workspace's runs' budget together, per host: two runs at a run's whole budget, shared by every run of the
 *  workspace at once. */
export const WORKSPACE_FETCH_BUDGET: HostBudget = { minute: 1_200, hour: 12_000 };
/** The most counters (a run's or a workspace's, for one host) a process keeps: past it, those an hour old go first,
 *  then the least recently used. */
export const FETCH_COUNTERS_HELD = 50_000;
/** The event a refusal is logged as, once a refusal (not once a call). */
export const FETCH_BUDGET_EVENT = "web_fetch_budget";
/** The event an MCP call over a budget is logged as: once a counter's lift, as it waits (`then=waits`) or is refused at
 *  once (`then=refused`), and once a minute a counter when calls that waited are refused (`waited_ms`). */
export const MCP_BUDGET_EVENT = "mcp_call_budget";

const MINUTE_MS = 60_000;
/** One count a minute, an hour of them. */
const MINUTES = 60;

/** One scope's reads of one host: a count for each of the last MINUTES minutes, the newest `last` (in minutes since the
 *  epoch), and when what it last refused lifts, one for each event (it logs one line a refusal, not one a call): a web_fetch
 *  read's (`refusing`) and an MCP call's (`holding`), so a line of the one never hides the other's. Each minute's count
 *  stays at or under a budget's `minute`, so 16 bits hold it. */
type Counter = { last: number; counts: Uint16Array; refusing: number; holding: number; waitedOut?: number };

/** Who a read is counted for: its run, and the run's workspace (else its fetch group, under the same counters) where it
 *  has one. `grouped`: that name is the run's fetch group, not a workspace, so a refusal says it is its account's runs'
 *  budget; the counter is the same. */
export type FetchScope = { run: string; workspace?: string; grouped?: true };
/** The budgets a process keeps: `admit` counts a read of `host` for `scope` and answers undefined, or refuses it in words
 *  that name the limit and when it lifts, counting nothing. */
export type FetchBudgets = {
  admit(scope: FetchScope, host: string): string | undefined;
  /** An MCP call's admission: counted for `scope` once `host` has room, waiting for it (`sleep`) when it comes within
   *  `mostMs` of the call (over a minute's budget it does), refused at once when it does not (a spent hour). Answers how
   *  long it waited and, when it is refused, the words that say so; counted only when admitted. A stop (`signal`)
   *  throws its reason. One admitted after a wait answers `release` too. */
  wait(scope: FetchScope, host: string, options: { mostMs: number; signal?: AbortSignal }): Promise<BudgetWait>;
};
/** How an MCP call's wait (FetchBudgets.wait) ended: `waitedMs` waited, then admitted, or refused in `refused`'s words.
 *  `release`, on one admitted after a wait: gives its count back, once, for a call refused before it leaves after all
 *  (what its wait let change: its credential's custody, checked again). */
export type BudgetWait = { readonly waitedMs: number; readonly refused?: string; readonly release?: () => void };
/** A refusal as admit weighs it: whose budget, which window, its limit, and when a read fits again (epoch ms). */
type Over = { whose: "run" | "workspace" | "group"; window: "minute" | "hour"; limit: number; lift: number };

/** Whose budget a refusal names, as the model reads it. */
const WHOSE: Readonly<Record<Over["whose"], string>> = { run: "this run", workspace: "this workspace's runs together", group: "this account's runs together" };

/** When a read at `now` fits `limit` in `counter`'s last minute, or undefined when it fits now. The minute is a sliding
 *  one: this minute's count, and the last minute's weighted by how much of it is still within 60 s of `now`. */
function minuteLift(counter: Counter, now: number, limit: number): number | undefined {
  const start = counter.last * MINUTE_MS;
  const into = Math.min(Math.max((now - start) / MINUTE_MS, 0), 1);
  const current = counter.counts[counter.last % MINUTES]!;
  const before = counter.counts[(counter.last + MINUTES - 1) % MINUTES]!;
  if (before * (1 - into) + current + 1 <= limit) return undefined;
  // This minute has room once enough of the last one has slid out; else the next minute does, once enough of this one has.
  if (current + 1 <= limit) return start + Math.ceil(MINUTE_MS * (1 - (limit - 1 - current) / before));
  return start + MINUTE_MS + Math.ceil(MINUTE_MS * Math.max(0, 1 - (limit - 1) / current));
}

/** When a read fits `limit` in `counter`'s last hour (its MINUTES counts), or undefined when it fits now: as its oldest
 *  minutes leave the hour, each at its own end plus an hour. */
function hourLift(counter: Counter, limit: number): number | undefined {
  let sum = 0;
  for (const count of counter.counts) sum += count;
  if (sum + 1 <= limit) return undefined;
  for (let minute = counter.last - MINUTES + 1; minute <= counter.last; minute++) {
    sum -= counter.counts[minute % MINUTES]!;
    if (sum + 1 <= limit) return (minute + MINUTES) * MINUTE_MS;
  }
  return (counter.last + MINUTES) * MINUTE_MS;
}

/** `ms` from now in words a model reads: seconds under two minutes, else minutes, each rounded up. */
function inWords(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1_000));
  if (seconds < 120) return `about ${seconds} second${seconds === 1 ? "" : "s"}`;
  return `about ${Math.ceil(seconds / 60)} minutes`;
}

/** What a refusal says on the page: whose limit, its figure and window, the host, and when it lifts. */
function refusalWords(over: Over, host: string, now: number): string {
  return `${WHOSE[over.whose]} reached web_fetch's limit of ${over.limit.toLocaleString("en-US")} new pages a${over.window === "hour" ? "n hour" : " minute"} from ${host}, so this page was not fetched. ${host} can be fetched again in ${inWords(over.lift - now)}. A part of a page this run already holds is still read, and other hosts are fetched as before.`;
}

/** A refusal's log fields: its run, the workspace's or group's name when that budget refused it, whose, which window,
 *  its limit and when it lifts. Never the host. */
function fieldsOf(scope: FetchScope, over: Over): Record<string, string | number> {
  return { run: scope.run, ...(over.whose !== "run" && scope.workspace !== undefined ? { [over.whose]: scope.workspace } : {}), scope: over.whose, window: over.window, limit: over.limit, until: new Date(over.lift).toISOString() };
}

/** What an MCP call refused by a budget says: whose limit, its figure and window, the host the call was for and that
 *  web_fetch's pages count there too, how long it waited, and when the host takes calls again. */
function callWords(over: Over, host: string, now: number, waitedMs: number): string {
  const waited = waitedMs > 0 ? ` after waiting ${inWords(waitedMs)} for room` : "";
  return `${WHOSE[over.whose]} reached the limit of ${over.limit.toLocaleString("en-US")} requests a${over.window === "hour" ? "n hour" : " minute"} to ${host} that MCP tool calls share with web_fetch's new pages, so this call was not sent${waited}. ${host} can be called again in ${inWords(over.lift - now)}; other hosts are called as before.`;
}

/** Budgets kept in memory: `run` for each run, `workspace` for each workspace's runs together, at most `held` counters,
 *  on the clock `now`, an MCP call's wait on `sleep`; each refusal logged once (`log`), by run, scope, window and limit. */
export function fetchBudgets({ now = Date.now, sleep = (ms: number, signal?: AbortSignal) => sleepFor(ms, undefined, signal ? { signal } : {}), run = RUN_FETCH_BUDGET, workspace = WORKSPACE_FETCH_BUDGET, held = FETCH_COUNTERS_HELD, log = (line: string) => void process.stderr.write(`agentrun-serve: ${line}\n`) }: { now?: () => number; sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>; run?: HostBudget; workspace?: HostBudget; held?: number; log?: (line: string) => void } = {}): FetchBudgets {
  const counters = new Map<string, Counter>();
  /** The counter of `key`, moved to minute `minute` (each minute since its last emptied) and to the end of the map. */
  const counterOf = (key: string, minute: number): Counter => {
    let counter = counters.get(key);
    if (counter) counters.delete(key);
    else {
      if (counters.size >= held) {
        for (const [old, kept] of counters) if (kept.last <= minute - MINUTES) counters.delete(old);
        for (const old of counters.keys()) {
          if (counters.size < held) break;
          counters.delete(old);
        }
      }
      counter = { last: minute, counts: new Uint16Array(MINUTES), refusing: 0, holding: 0 };
    }
    // A clock that went back counts in the newest minute it saw.
    for (let next = counter.last + 1; next <= minute && next <= counter.last + MINUTES; next++) counter.counts[next % MINUTES] = 0;
    counter.last = Math.max(counter.last, minute);
    counters.set(key, counter);
    return counter;
  };
  /** Who `scope`'s read of `host` at `at` is over, by the latest lift of its windows; or, when none, each counter it was
   *  counted in and that count's minute. `said(over, fields)` logs a refusal's line, once a counter's lift for its event:
   *  `lifting` names the counter's mark of that event's lift (web_fetch's `refusing`, an MCP call's `holding`). */
  const weigh = (scope: FetchScope, host: string, at: number, lifting: "refusing" | "holding", said: (over: Over, fields: Record<string, string | number>) => void): { over: Over & { counter: Counter } } | { counted: { counter: Counter; minute: number }[] } => {
    const minute = Math.floor(at / MINUTE_MS);
    const checks = [
      { whose: "run" as const, budget: run, counter: counterOf(`run\n${scope.run}\n${host}`, minute) },
      // A group's runs and the workspace of its name share one counter; only the words differ.
      ...(scope.workspace === undefined ? [] : [{ whose: scope.grouped ? ("group" as const) : ("workspace" as const), budget: workspace, counter: counterOf(`workspace\n${scope.workspace}\n${host}`, minute) }]),
    ];
    let over: (Over & { counter: Counter }) | undefined;
    for (const { whose, budget, counter } of checks) {
      for (const [window, lift, limit] of [["minute", minuteLift(counter, at, budget.minute), budget.minute], ["hour", hourLift(counter, budget.hour), budget.hour]] as const) {
        if (lift !== undefined && (!over || lift > over.lift)) over = { whose, window, limit, lift, counter };
      }
    }
    if (over) {
      if (at >= over.counter[lifting]) said(over, fieldsOf(scope, over));
      over.counter[lifting] = over.lift;
      return { over };
    }
    for (const { counter } of checks) counter.counts[counter.last % MINUTES] = counter.counts[counter.last % MINUTES]! + 1;
    return { counted: checks.map(({ counter }) => ({ counter, minute: counter.last })) };
  };
  /** Gives back, once, a count weigh made (`counted`): from each counter's minute it was counted in, unless that minute
   *  has left the counter's hour since. */
  const giveBack = (counted: readonly { counter: Counter; minute: number }[]) => {
    let given = false;
    return () => {
      if (given) return;
      given = true;
      for (const { counter, minute } of counted) {
        const at = minute % MINUTES;
        if (counter.last - minute < MINUTES && counter.counts[at]! > 0) counter.counts[at] = counter.counts[at]! - 1;
      }
    };
  };
  return {
    admit(scope, host) {
      const at = now();
      const weighed = weigh(scope, host, at, "refusing", (_over, fields) => log(logLine(FETCH_BUDGET_EVENT, fields)));
      return "over" in weighed ? refusalWords(weighed.over, host, at) : undefined;
    },
    async wait(scope, host, { mostMs, signal }) {
      const began = now();
      const deadline = began + mostMs;
      for (;;) {
        signal?.throwIfAborted();
        const at = now();
        const weighed = weigh(scope, host, at, "holding", (seen, fields) => log(logLine(MCP_BUDGET_EVENT, { ...fields, then: seen.lift > deadline ? "refused" : "waits" })));
        // Admitted. One that waited may be refused after all by what changed meanwhile (mcp-gateway.ts checks it again),
        // and then gives its count back.
        if (!("over" in weighed)) return at > began ? { waitedMs: at - began, release: giveBack(weighed.counted) } : { waitedMs: 0 };
        const { over } = weighed;
        // Room that comes within the wait's bound is waited for: a minute's does (it is at most a minute and a call's
        // share of one away), a spent hour's seldom. Room past it refuses the call now, never after a wait that could not
        // end in it.
        if (over.lift > deadline) {
          // One that waited and found the room taken (a map wider than a minute's room) is logged once a minute a counter.
          if (at > began && at >= (over.counter.waitedOut ?? 0)) {
            over.counter.waitedOut = at + MINUTE_MS;
            log(logLine(MCP_BUDGET_EVENT, { ...fieldsOf(scope, over), then: "refused", waited_ms: at - began }));
          }
          return { waitedMs: at - began, refused: callWords(over, host, at, at - began) };
        }
        await sleep(Math.max(1, over.lift - at), signal);
      }
    },
  };
}

/** This process's budgets: the server's for the runs whose tools run in it, a runner's for its runs' processes. */
let budgets: FetchBudgets = fetchBudgets();
/** What a restart does: every count forgotten (a test's fresh server). */
export function forgetFetchBudgets(options?: Parameters<typeof fetchBudgets>[0]): void {
  budgets = fetchBudgets(options);
}

/** Where a run's Web asks: this process's budgets, counting the run its Web names; in a run's own process, its runner. */
let asker: (host: string, run: string) => Promise<string | undefined> = async (host, run) => budgets.admit({ run }, host);

/** Where a claim's environment names its run (withFetchRun): a symbol, so no spawn, no JSON and no list of the
 *  environment's variables carries it, and enumerable, so a copy of the environment (a call node's) keeps it, as
 *  decisions.ts JEV_RUN_KEY does. */
const FETCH_RUN = Symbol.for("agentrun.fetch-budget.run");
/** `env`, the environment a claim of run `runId` hands its tools (claim-secrets.ts claimSecrets), naming that run: a Web
 *  made for it (web-run.ts webOf) counts its reads for the run, and a refusal's log line names it. */
export function withFetchRun<E extends NodeJS.ProcessEnv>(env: E, runId: string): E {
  Object.defineProperty(env, FETCH_RUN, { value: runId, enumerable: true, configurable: true, writable: true });
  return env;
}
/** The run `env` was claimed for (withFetchRun); undefined for an environment no claim made. */
export const fetchRunOf = (env: NodeJS.ProcessEnv): string | undefined => {
  const run = (env as Record<symbol, unknown>)[FETCH_RUN];
  return typeof run === "string" ? run : undefined;
};

/** A run's own process asks its runner (run-child.ts), whose answer (runnerAdmit) is the refusal's words or none;
 *  anything else is a failure, and web refuses the read for it. */
export function askBudgetsVia(ask: (host: string) => Promise<unknown>): void {
  asker = async (host) => {
    const said = await ask(host);
    if (said === undefined || said === null) return undefined;
    if (typeof said === "string") return said;
    throw new Error("web_fetch's budget answered neither words nor nothing");
  };
}

/** A run's Web's admission (web's Admit), counting for `run` (webOf: the run its claim names, else its Web's own id)
 *  where this process counts. */
export const admitFetchOf = (run: string) => (host: string): Promise<string | undefined> => asker(host, run);

/** The name a runner's run is counted under with other runs' (Runs.fetchScope: its workspace, else its fetch group),
 *  read once from the store (`scopeOf`) for all of the claim's reads and calls; a read that failed is tried again next
 *  time, and throws now. */
type RunScopeOf = () => Promise<{ readonly name: string; readonly by: "workspace" | "group" } | null | undefined>;
function scopeReader(runId: string, scopeOf: RunScopeOf): () => Promise<FetchScope> {
  let read: ReturnType<RunScopeOf> | undefined;
  return async () => {
    read ??= scopeOf().catch((error: unknown) => {
      read = undefined;
      throw error;
    });
    const named = await read;
    return { run: runId, ...(named ? { workspace: named.name, ...(named.by === "group" ? { grouped: true as const } : {}) } : {}) };
  };
}

/** A runner's answer to its run's process asking for `host` (run-child-host.ts "fetchBudget"): counted for the claim's
 *  run, `runId`, and its workspace, else its fetch group, read once from the store by the runner (`scopeOf`,
 *  Runs.fetchScope: the name and whether a workspace or a group gave it); a run in neither is held to its own budget
 *  alone. A host that is not a hostname's length of text, or a scope that could not be read, throws, and the read is
 *  refused. */
export function runnerAdmit(runId: string, scopeOf: RunScopeOf): (host: unknown) => Promise<string | undefined> {
  const scope = scopeReader(runId, scopeOf);
  return async (host) => {
    if (typeof host !== "string" || host === "" || host.length > 255) throw new Error("web_fetch's budget was asked for no host");
    return budgets.admit(await scope(), host);
  };
}

/** The host an MCP server's URL is counted under: web_fetch's own key for a page's URL (web's hostOf: its hostname,
 *  without a trailing dot), so a server's calls and its site's pages share a counter whatever port either names.
 *  Undefined for a URL that names no http(s) host. */
export const budgetHost = (url: string): string | undefined => hostOf(url);

/** A claim's MCP calls' admission on the runner (runner/mcp-run.ts, mcp-gateway.ts `admit`): each call counted for the
 *  claim's run, `runId`, and its workspace, else its fetch group (`scopeOf`, read once, as runnerAdmit reads it), on the
 *  same counters as the run's web_fetch reads, waiting for room up to `mostMs` (FetchBudgets.wait). A scope that could
 *  not be read throws, and the gateway refuses the call unsent. */
export function runnerWait(runId: string, scopeOf: RunScopeOf): (host: string, options: { mostMs: number; signal?: AbortSignal }) => Promise<BudgetWait> {
  const scope = scopeReader(runId, scopeOf);
  return async (host, options) => budgets.wait(await scope(), host, options);
}
