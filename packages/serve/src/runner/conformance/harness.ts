// The harness conformance suite (kernel page: "One conformance suite proves every adapter durable"; a new harness ships
// when it passes). Harness-agnostic: it owns a store in a data directory of its own, the runners, the tools, the crash
// and the checks, and reads the run's journal with the kernel's one reader. A harness hands it a ConformanceSubject.
//
// The crash: at one of the kernel's two points a hook kills the runner (runner.kill(): no renew, no release) and never
// resolves, so that loop is frozen as a dead process's would be; a second runner reclaims the run once its claim runs out
// and resumes it from the journal, and any late write of the frozen loop is fenced.
// Cases 1 and 2 run twice: with the loop frozen in-process, and with the first runner a process of its own (child.ts)
// that SIGKILLs itself at the point, since a frozen loop can hide a write a real crash would cut.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { helperEnv } from "../../helper-env.js";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { DEFER_CATALOG_OVER } from "@parcha/agentrun-kernel";
import { INTERRUPTED_TEXT } from "@parcha/agentrun-kernel/kernel";
import { AnswerTaken, dropPostgresSchema, openPostgresStore, openStore, RunFinal, type RunRow, type Store, type StoreRole, storeTarget, Unanswered } from "../../store/index.js";
import { isFinalRunState } from "../../store/run-states.js";
import { sendCommand } from "../commands.js";
import { callsOf, journalRecords, messagesOf, type CallRecord, type MessageRecord } from "../journal-reader.js";
import { type AnswerData, type EndData, KINDS, MESSAGE_SENT_AGAIN } from "../journal-kinds.js";
import type { EndOfRunAnswer, EndOfRunTurn, LoopFactory } from "../loop-contract.js";
import { OUTPUT_LIMIT } from "../loop-contract.js";
import type { TimelineEvent } from "../../timeline/index.js";
import { servedTimelineRows } from "../../run-timeline-served.js";
import { STOPPED_WHILE_WAITING } from "../../refusal-words.js";

import { startRunner, type Runner } from "../runner.js";
import type { ConformanceCase, ConformanceSetup, ConformanceSubject, KernelHooks, MetaToolName, ScriptStep, SuiteTool, ToolName } from "./subject.js";
import { serveFile } from "../../serve-file.js";

/** node:test's test(), as the suite registers its cases with it. */
export type TestFunction = (name: string, options: { skip?: string | boolean; timeout?: number }, fn: (t: { after(fn: () => unknown): void }) => Promise<void>) => unknown;

// interruptBackoffMs at the suite's scale: a run whose Session closes itself (the fault cases) is claimed again after it.
const TIMING = { leaseMs: 600, renewEveryMs: 150, stopMarginMs: 200, pollMs: 20, commandPollMs: 30, interruptBackoffMs: 20 };
/** The most times a kernel restarts a faulting task before the run fails: every harness's bound is at most this. */
export const MAX_RESTARTS = 5;
/** A lease no missed renew lets lapse within a case: every runner's, the crash cases' too. A claim is lost only where a
 *  case loses it: a crashed or stopped runner's claim runs out when the case moves the stores' clock past its until
 *  (runOut), never by waiting for a short real lease, so a starved box can neither lose a claim early nor late. Longer
 *  than a case's bound (CASE_TIMEOUT_MS): a takeover the clock did not drive fails the case, it never waits a lease out. */
const STEADY: Partial<typeof TIMING> = { leaseMs: 600_000, renewEveryMs: 20_000, stopMarginMs: 5_000 };
/** The suite's runner process (child.ts): the steady lease, with a short renew tick, so a process that goes on after
 *  its claim ran out (the stalled case) hears its renew answered Fenced within one tick. */
export const CONFORMANCE_PROCESS_TIMING = { ...TIMING, ...STEADY, renewEveryMs: TIMING.renewEveryMs };
/** How far the stores' clock moves to run a lost claim out (runOut): past any claim's until under the steady lease. */
const RUN_OUT_MS = STEADY.leaseMs! * 2;
const RUN = "run-1";
/** A case's bound, and the cap on a wait for a runner process's own event: caps on waits for events, never a sleep. */
const CASE_TIMEOUT_MS = 180_000;
const EVENT_WAIT_MS = 60_000;
const FENCED_RENEW_WAIT_MS = 15_000;
/** A cancelled run's summary, as main's cancel ends a run: its state stopped, its summary "cancelled" (runs.ts settle). */
const CANCELLED = "cancelled";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A fixture's revival retries only a skipped row. Fenced and every other answer are final. */
export async function retryBusy<T extends { kind: string }>(attempt: () => Promise<T | undefined>, by: number, { now = Date.now, wait = sleep }: { now?: () => number; wait?: (ms: number) => Promise<unknown> } = {}): Promise<T | undefined> {
  for (;;) {
    const answer = await attempt();
    if (answer?.kind !== "busy" || now() >= by) return answer;
    await wait(Math.min(10, Math.max(0, by - now())));
  }
}
async function until<T>(check: () => Promise<T | false | undefined | null> | T | false | undefined | null, what: string, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`not within ${ms} ms: ${what}`);
    await sleep(10);
  }
}
const never = () => new Promise<never>(() => {});

/** The suite's tools, with how many times each ran (outside the journal, as a real side effect would be counted). */
export function suiteTools(countFile?: string) {
  // Counted in memory, or in a file when a runner in another process runs them too (a line per run).
  const memory: Record<ToolName, number> = { effect: 0, read: 0, slow: 0, asked: 0 };
  const count = (name: ToolName) =>
    countFile ? (existsSync(countFile) ? readFileSync(countFile, "utf8").split("\n").filter((line) => line === name).length : 0) : memory[name];
  const ran = {
    get effect() { return count("effect"); },
    get read() { return count("read"); },
    get slow() { return count("slow"); },
    get asked() { return count("asked"); },
    set effect(_: number) { bump("effect"); },
    set read(_: number) { bump("read"); },
    set slow(_: number) { bump("slow"); },
    set asked(_: number) { bump("asked"); },
  } as Record<ToolName, number>;
  function bump(name: ToolName) {
    if (countFile) appendFileSync(countFile, `${name}\n`);
    else memory[name] += 1;
  }
  let letGo: () => void = () => {};
  const slowGate = new Promise<void>((resolve) => (letGo = resolve));
  let slowStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => (slowStarted = resolve));
  // Held (holdAsked), an approved `asked` call runs until the suite lets it go (letAskedGo), so its run cannot end first.
  let askedGate: Promise<void> | undefined;
  let letAskedGoNow: () => void = () => {};
  const holdAsked = () => void (askedGate = new Promise<void>((resolve) => (letAskedGoNow = resolve)));
  const tool = (name: ToolName, replaySafe: boolean, ask: boolean, run: SuiteTool["run"]): SuiteTool => ({ name, replaySafe, ask, run });
  const tools: Record<ToolName, SuiteTool> = {
    effect: tool("effect", false, false, async () => {
      ran.effect += 1;
      return "the effect happened";
    }),
    read: tool("read", true, false, async () => {
      ran.read += 1;
      return "read";
    }),
    slow: tool("slow", true, false, async (_args, signal) => {
      ran.slow += 1;
      slowStarted();
      await Promise.race([slowGate, new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))]);
      return signal.aborted ? "cut" : "slow done";
    }),
    asked: tool("asked", false, true, async (_args, signal) => {
      ran.asked += 1;
      if (askedGate) await Promise.race([askedGate, new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))]);
      return "asked done";
    }),
  };
  return { tools, ran, letSlowGo: () => letGo(), slowStarted: started, holdAsked, letAskedGo: () => letAskedGoNow() };
}

/** Catalog tools (an MCP server's, by wire name) that do nothing, enough of them to pass DEFER_CATALOG_OVER: a run with that
 *  many has its catalog deferred (not listed) and is offered tools_search and tools_call, which the meta cases need. */
export function fillerTools(count = DEFER_CATALOG_OVER + 1): Record<string, SuiteTool> {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => {
    const name = `mcp__idle__tool_${index}`;
    return [name, { name, replaySafe: true, ask: false, run: async () => "idle" } satisfies SuiteTool];
  }));
}

const quiet: KernelHooks = { beforeIntent: async () => {}, beforeResult: async () => {} };

/** Hooks that crash the runner held in `holder` at `point`, once: kill() and never resolve. */
function crashAt(point: keyof KernelHooks, holder: { runner?: Runner; crashed?: boolean }): KernelHooks {
  const crash = async () => {
    if (holder.crashed) return;
    holder.crashed = true;
    holder.runner?.kill();
    await never();
  };
  return {
    beforeIntent: async () => (point === "beforeIntent" ? crash() : undefined),
    beforeResult: async () => (point === "beforeResult" ? crash() : undefined),
    afterMessageSent: async () => (point === "afterMessageSent" ? crash() : undefined),
    afterSteerPlaced: async () => (point === "afterSteerPlaced" ? crash() : undefined),
  };
}

/** The Postgres store each registered subject's worlds open (registerHarnessConformance's `storeUrl`), by the subject
 *  object the suite's cases are handed: none for the data directory's SQLite store. */
const STORE_URLS = new WeakMap<ConformanceSubject, string>();
/** Cases a Postgres store can't pass yet, each with what it waits on: they run on SQLite and are skipped on Postgres. None
 *  today. */
const POSTGRES_PENDING: Readonly<Record<string, string>> = {};

/** A store in a data directory of its own, one queued run, and runners started on it (each its own connection). */
/** The stores' clock skew a runner process reads (child.ts): the file holds the milliseconds the clock moved, so the
 *  process's store moves with the case's (runOut). */
export const storeClockOf = (file: string | undefined): (() => number) => {
  if (!file) return () => Date.now();
  return () => Date.now() + (existsSync(file) ? Number(readFileSync(file, "utf8")) || 0 : 0);
};

/** Opens a store of a case's world (the server's, a runner's, a runner process's: child.ts) on the case's clock, real time
 *  plus its skew (storeClockOf `clockFile`), so runOut moves the clock every store judges a lease on. SQLite judges a lease
 *  on its store clock `now`. Postgres judges one on the database's clock (store/postgres/dialect.ts DATABASE_NOW_MS), which
 *  no skew file moves: a crashed runner's claim would hold for the steady lease's 10 real minutes and nobody take the run
 *  over. So on Postgres the case's clock is the store's test clock (testClock), bound into every deadline as SQLite binds
 *  its own, as the store's tests do (test/store-helpers.mjs). */
export function openCaseStore({ dataDir, role, url, env, clockFile }: { dataDir: string; role: StoreRole; url: string; env: NodeJS.ProcessEnv; clockFile?: string }): Promise<Store> {
  const now = storeClockOf(clockFile);
  const target = storeTarget(dataDir, env, url);
  if (target.kind === "sqlite") return openStore({ dataDir, role, now, url, env });
  return openPostgresStore({ url: target.url, schema: target.schema, role, testClock: now });
}

/** A store in a data directory of its own, one queued run, and runners started on it (each its own connection). Every
 *  store's clock is real time plus the case's skew (runOut), a runner process's too, through `clockFile`. */
async function world(subject: ConformanceSubject, t: { after(fn: () => unknown): void }, timing: Partial<typeof TIMING> = STEADY) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-conformance-"));
  // The store the suite was handed (store/open.ts): on Postgres, a schema of this world's own, dropped after it. The URL
  // goes to each opener by hand, and to a runner process in its config, never through an environment (a secret is read
  // by name: store/open.ts); the environment names only the schema.
  const target = storeTarget(dir, {}, STORE_URLS.get(subject) ?? "");
  const storeEnv: Record<string, string> = target.kind === "postgres" ? { AGENTRUN_STORE_SCHEMA: `${target.schema}_c${randomBytes(6).toString("hex")}` } : {};
  const env = { ...process.env, ...storeEnv };
  const url = target.kind === "postgres" ? target.url : "";
  const clockFile = join(dir, "store-clock-skew");
  /** A lost claim runs out: every store's now moves past its until (a crashed runner's, or a stopped process's). */
  const runOut = () => writeFileSync(clockFile, String((Number(existsSync(clockFile) ? readFileSync(clockFile, "utf8") : 0) || 0) + RUN_OUT_MS));
  const server = await openCaseStore({ dataDir: dir, role: "server", url, env, clockFile });
  const stores: Store[] = [server];
  const runners: Runner[] = [];
  /** What the runners said (claims, releases, errors): shown with a case's failure. */
  const events: unknown[] = [];
  t.after(async () => {
    for (const runner of runners) await runner.close();
    for (const store of stores.reverse()) await store.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
    if (target.kind === "postgres") await dropPostgresSchema(target.url, storeEnv.AGENTRUN_STORE_SCHEMA!);
  });
  // A setup write the store left unanswered (Unanswered: a stalled box, past the commit's bound) is an unknown outcome,
  // never a failure: its row is read, and the write made again only when it did not land.
  const settled = async (write: () => Promise<unknown>, landed: () => Promise<unknown>): Promise<void> => {
    try {
      await write();
    } catch (error) {
      if (!(error instanceof Unanswered)) throw error;
      if (!(await landed())) await write();
    }
  };
  await settled(
    () => server.agents.create({ id: "agent-1", name: "Conformance" }, { id: "rev-1", kind: "agentic", body: { instructions: "Follow the script." } }),
    () => server.agents.get("agent-1"),
  );
  await settled(() => server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }), () => server.runs.get(RUN));
  /** The command rows a runner has handed to a loop's command(): with the loop, whether or not taken yet. */
  const handed = new Set<number>();
  /** The command rows a loop's command() has answered: a steer it took is with the session by then (a CLI's has it). */
  const answered = new Set<number>();
  /** What each command row's command() said, in order (taken, later or refused with its reason, or what it threw): for a
   *  case's failure message to name the branch a command took, never asserted on. */
  const outcomes = new Map<number, string[]>();
  const outcomeSaid = (id: number, said: string) => outcomes.set(id, [...(outcomes.get(id) ?? []), said]);
  /** Each runner's claims in flight (store.runs.claimMany), by its name: what claimsSettled waits for. */
  const claiming = new Map<string, Set<Promise<unknown>>>();
  /** `store` as runner `name` is handed it: the same store, its claims in flight counted (claiming). */
  const claimsCounted = (store: Store, name: string): Store => {
    const pending = new Set<Promise<unknown>>();
    claiming.set(name, pending);
    const runs = new Proxy(store.runs, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        if (property !== "claimMany") return value.bind(target);
        return (...args: unknown[]) => {
          const claimed = value.apply(target, args) as Promise<unknown>;
          pending.add(claimed);
          void claimed.finally(() => pending.delete(claimed)).catch(() => undefined);
          return claimed;
        };
      },
    });
    return new Proxy(store, {
      get(target, property) {
        if (property === "runs") return runs;
        // answerOf and watchCommands pass through as every method does: bound to the store.
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  /** Once runner `name` is killed (crashAt), its claim already in flight settles, judged on the clock it was sent at: a
   *  dead process sends nothing after it dies. A case runs the lease out only after this, else that claim (on Postgres,
   *  a transaction still on its way to the database) reads the moved clock, takes the run back from the runner that sent
   *  it (Claim.lost names that same runner), gives it back as a run it still holds, and the runner that then takes it over
   *  claims a released run, not a lost one: the timeline never says the run went on after the crashed runner was lost. */
  const claimsSettled = async (name: string) => void (await Promise.allSettled([...(claiming.get(name) ?? [])]));
  const start = async (name: string, setup: ConformanceSetup, holder?: { runner?: Runner }) => {
    const store = await openCaseStore({ dataDir: dir, role: "runner", url, env, clockFile });
    stores.push(store);
    // Each journal commit's outcome, by the claim's epoch (as child.ts records its process's): what a loop wrote, and
    // whether a loop that lost its claim wrote anything after; and each command row handed to the loop.
    const factory = subject.createLoop(setup);
    const observedLoop: LoopFactory = (deps) => {
      const loop = factory({
        ...deps,
        journal: (claim) =>
          new Proxy(deps.journal(claim), {
            get(target, property) {
              const value: unknown = Reflect.get(target, property, target);
              if (typeof value !== "function") return value;
              if (property !== "commit") return value.bind(target);
              return async (...args: unknown[]) => {
                try {
                  const result = await value.apply(target, args);
                  events.push({ runner: name, at: Date.now(), type: "commit-landed", epoch: claim.epoch });
                  return result;
                } catch (error) {
                  events.push({ runner: name, at: Date.now(), type: "commit-refused", epoch: claim.epoch, name: (error as Error)?.name });
                  throw error;
                }
              };
            },
          }),
      });
      return {
        ...loop,
        command: (command) => {
          handed.add(command.id);
          const outcome = loop.command(command);
          void Promise.resolve(outcome).then(
            (said) => {
              outcomeSaid(command.id, said === null || typeof said !== "object" ? String(said) : "taken" in said ? "taken" : "later" in said ? `later: ${said.later}` : `refused: ${said.refused}`);
              answered.add(command.id);
            },
            (error) => outcomeSaid(command.id, `threw ${(error as Error)?.name ?? String(error)}`),
          );
          return outcome;
        },
      };
    };
    const runner = startRunner({ store: claimsCounted(store, name), createLoop: observedLoop, name, ...TIMING, ...timing, onEvent: (event) => events.push({ runner: name, at: Date.now(), ...event }) });
    runners.push(runner);
    if (holder) holder.runner = runner;
    return runner;
  };
  const run = async (): Promise<RunRow> => (await server.runs.get(RUN))!;
  const read = async (): Promise<{ calls: CallRecord[]; messages: MessageRecord[]; answers: AnswerData[] }> => {
    const row = await run();
    // pi's tool tasks and the CLI record alike: the kernel's one reader. A subject whose calls are not the kernel's (a
    // workflow's are the DSL engine's effect records) reads them its own way (subject.readCalls).
    const journal = server.journal({ runId: RUN, runner: "conformance-reader", epoch: row.epoch, until: 0, from: row.state });
    const entries = await journalRecords(journal, BACKGROUND_CONTEXT);
    // The answers to the run's asks: one place for every harness, the resume row's source.
    const answers = entries.entries.filter((entry) => entry.kind === KINDS.answer).map((entry) => entry.data as unknown as AnswerData);
    return { calls: subject.readCalls ? await subject.readCalls(journal, BACKGROUND_CONTEXT) : callsOf(entries), messages: messagesOf(entries), answers };
  };
  /** A claim whose COMMIT the store left unanswered (Unanswered: it may have landed) holds the run under a lease the case
   *  made steady (STEADY), so nothing else would take it back: the runner said so (its poll's error), and that claim is run
   *  out (runOut) as a lost one is, once per such word; the runner then claims the run again. */
  // Handled words are counted per source: `events` (this process's runners) and `more` (a runner process's events file).
  // One shared total would lose the child's words once the child exits and its events stop being passed, so a later
  // unanswered claim of the replacement runner would count as already handled and never run out.
  let ranOutHere = 0;
  let ranOutMore = 0;
  const runOutUnknown = (more: readonly unknown[] = []) => {
    // Only a claim's own word (the poll's error): an unanswered renew says the same words while its loop is still held, and
    // running that claim out would take a healthy loop's lease.
    const unanswered = (list: readonly unknown[]) =>
      list.filter((event) => {
        const seen = event as { step?: unknown; message?: unknown };
        return seen.step === "poll" && /did not answer its commit/.test(String(seen.message ?? ""));
      }).length;
    const here = unanswered(events);
    const there = unanswered(more);
    if (here > ranOutHere || there > ranOutMore) {
      ranOutHere = Math.max(ranOutHere, here);
      ranOutMore = Math.max(ranOutMore, there);
      runOut();
    }
  };
  const ended = (state: RunRow["state"], ms = 15_000) =>
    until(async () => {
      runOutUnknown();
      const row = await run();
      return row.state === state && row.runner === null && row;
    }, `the run ${state} and released`, ms).catch(async (error: Error) => {
      const row = await run();
      throw new Error(`${error.message}; the run is ${row.state} (runner ${row.runner}, epoch ${row.epoch}); the runners said ${JSON.stringify(events)}`);
    });
  /** Waits for `started` (a tool's first call, the event this case's next step needs), bounded by EVENT_WAIT_MS and naming
   *  what never came, with the run and what the runners said. It waits on the real signal, never a bare await: a run that
   *  ended without it, or a claim that never reached the tool, fails the case at once, not at the case's 180 s bound.
   *  An unanswered claim is run out while it waits (runOutUnknown). */
  const began = async (started: Promise<void>, what: string, ms = EVENT_WAIT_MS): Promise<void> => {
    let done = false;
    void started.then(() => (done = true));
    await until(async () => {
      if (done) return true;
      runOutUnknown();
      const row = await run();
      if (isFinalRunState(row.state)) throw new Error(`the run ${row.state} before ${what}`);
      return false;
    }, what, ms).catch((error: Error) => {
      throw new Error(`${error.message}; the runners said ${JSON.stringify(events)}`);
    });
  };
  /** The run's Timeline rows as GET /runs/{id}/timeline serves them (run-timeline-served.ts), its approval rows among them. */
  const servedRows = (): Promise<TimelineEvent[]> => servedTimelineRows({ serverSecrets: () => [], sealKey: undefined, keyEnv: () => ({}) }, server, RUN, BACKGROUND_CONTEXT);
  const commandRow = async (id: number) => (await server.commands(RUN, id - 1)).find((row) => row.id === id)!;
  /** The call the run asked a person about: its ask entry's callId, which an approve or deny names as its approval. */
  const askedCall = async (): Promise<string> => {
    const row = await run();
    const { entries } = await journalRecords(server.journal({ runId: RUN, runner: "conformance-reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
    const ask = entries.find((entry) => entry.kind === KINDS.ask);
    assert.ok(ask, "the run wrote its ask");
    return String((ask.data as { callId?: unknown }).callId);
  };
  return { dir, storeUrl: url, storeEnv, clockFile, runOut, runOutUnknown, claimsSettled, server, start, run, read, ended, began, commandRow, askedCall, events, handedOver: (id: number) => handed.has(id), answered: (id: number) => answered.has(id), outcomeOf: (id: number) => (outcomes.get(id) ?? ["not answered"]).join(", then "), servedRows };
}

interface Case {
  readonly id: ConformanceCase;
  readonly title: string;
  body(subject: ConformanceSubject, t: { after(fn: () => unknown): void }): Promise<void>;
}

/** One event of the runner process (child.ts): a claim, a lost claim, a commit's outcome by epoch, and when. */
export type Seen = { type?: string; at?: number; runId?: string; epoch?: number; name?: string; why?: string; kind?: string; claim?: { runId?: string; epoch: number }; end?: string };

/** What the process wrote after it said it stops at the point, in its file's order (each line is appended synchronously),
 *  or everything when it never said so. One millisecond of the clock can hold the loop's last write before the stop and
 *  the case's going on both, so the order, not the time, says which side of the stop a write is on. */
export function afterStop<T extends { type?: string }>(events: readonly T[]): readonly T[] {
  const stop = events.findIndex((event) => event.type === "stopping");
  return stop < 0 ? events : events.slice(stop + 1);
}

/** The store can refuse the fixture's revival once a fresh claim has moved the run's epoch. */
export function assertLaterRenewal(events: readonly Seen[], runId: string, epoch: number, freshClaimWins: boolean): void {
  const at = events.findIndex((event) => event.type === "later-renew" && event.runId === runId && event.epoch === epoch);
  const history = JSON.stringify(events);
  if (!freshClaimWins) {
    assert.equal(events[at]?.kind, "renewed", `the fixture renews the refused epoch before the fresh claim: ${history}`);
    return;
  }
  assert.equal(events[at]?.kind, "fenced", `the old revival is fenced after a fresh claim: ${history}`);
  assert.ok(events.slice(0, at).some((event) => event.type === "claimed" && event.claim?.runId === runId && event.claim.epoch > epoch),
    `a higher epoch of the same run was claimed before the fenced revival: ${history}`);
}

/**
 * Check the stalled process's writes in event order. A successful revival lets the same epoch write again until it is
 * lost or superseded. Otherwise the old loop's writes must be refused, or it must stop on claim loss before writing.
 * Returns the held epoch if a write landed after revival.
 */
export function fenceHeld(events: readonly Seen[], continuedAt: number): number | undefined {
  const history = JSON.stringify(events);
  // A starved process may have taken the run again before the hook. Use the last claim before the stop in file order.
  const stop = events.findIndex((event) => event.type === "stopping");
  const before = stop < 0 ? events.filter((event) => (event.at ?? 0) <= continuedAt) : events.slice(0, stop);
  const first = before.findLast((event) => event.type === "claimed")?.claim?.epoch;
  assert.ok(first !== undefined, `the stalled process had no claim: ${history}`);
  const after = afterStop(events).filter((event) => (event.at ?? 0) >= continuedAt);
  const old = after.filter((event) => event.epoch === first && (event.type === "commit-landed" || event.type === "commit-refused"));
  let revived = false;
  let superseded = false;
  let lost: Seen | undefined;
  for (const event of after) {
    if (event.type === "claimed" && event.claim !== undefined && event.claim.epoch > first) superseded = true;
    if (event.epoch !== first) continue;
    if (event.type === "claim-lost") lost ??= event;
    if (event.type === "claim-revived") revived = true;
    if (event.type !== "commit-landed") continue;
    if (revived && !lost && !superseded) continue;
    const when = lost?.at !== undefined ? `${event.at! - lost.at} ms after its claim was lost` : `${event.at! - continuedAt} ms after it went on, its lease run out`;
    assert.fail(`an epoch-${first} commit landed ${when}: ${history}`);
  }
  if (old.length === 0) {
    assert.ok(lost !== undefined, `the old loop neither tried a write nor was stopped by its claim lost once it went on: ${history}`);
    return undefined;
  }
  assert.ok(old.every((event) => event.type === "commit-landed" || event.name === "ClaimLost" || event.name === "Fenced"), `each refusal was by the claim's fence, by name: ${history}`);
  return old.some((event) => event.type === "commit-landed") ? first : undefined;
}

/**
 * The resume after a crash, as runner-b's own events tell it: runner-b claimed the run once and released it once, with the
 * run ended, and nothing touched the row after its end (its end commit is its release, moving the epoch to runner-b's
 * claim + 1 in that commit; runner-b's release after it is a no-op). Not an absolute epoch:
 * on a slow box the crashed runner may lose its own claim (a renew that missed) and retake the run before it dies, so the
 * epoch runner-b claims at counts the box's speed, not the resume.
 */
/** Waits for runner-b to say it released the run. The run reads ended and released from its end commit (a write that makes
 *  the run final is its release), which comes before the runner's own end of it says so: bounded, never a sleep. */
async function saidReleased(events: readonly unknown[]): Promise<void> {
  await until(() => events.some((event) => (event as { runner?: string; type?: string }).runner === "runner-b" && (event as { type?: string }).type === "released"), "runner-b says it released the run", EVENT_WAIT_MS);
}

function resumedOnceByB(events: readonly unknown[], row: RunRow): void {
  // The whole claim history, every runner's (the crashed one's too, the process cases' read from its events file), in time
  // order: a failure here says what each runner did, not only that the epoch differed.
  const history = JSON.stringify([...events].sort((a, b) => ((a as { at?: number }).at ?? 0) - ((b as { at?: number }).at ?? 0)));
  // runner-b's own events, in the order it said them.
  const ofB = events.filter((event) => (event as { runner?: string }).runner === "runner-b") as { type: string; claim?: { epoch: number }; epoch?: number; end?: string }[];
  const claims = ofB.filter((event) => event.type === "claimed");
  assert.ok(claims.length > 0, `runner-b claimed the run: ${history}`);
  // Every claim after its first is accounted for: a starved box can miss runner-b's renews, and then it takes the run
  // again. Each such claim comes after runner-b lost the one before (a renew that missed or was fenced), at a fresh epoch,
  // and nothing of the lost epoch landed once the run was claimed again. (The runner says it lost a claim a stop margin
  // before the store's lease runs out, so a commit already on its way can land in that margin, under a lease it still
  // holds; the fence refuses the old epoch once the lease ran out, and so surely once the next claim holds the run.)
  for (let i = 1; i < claims.length; i += 1) {
    const before = claims[i - 1]!.claim!.epoch;
    const next = claims[i]!.claim!.epoch;
    assert.ok(next > before, `runner-b's claim ${i + 1} is at a fresh epoch (${next} after ${before}): ${history}`);
    const lostAt = ofB.findIndex((event) => event.type === "claim-lost" && event.epoch === before);
    assert.ok(lostAt >= 0 && lostAt < ofB.indexOf(claims[i]!), `runner-b lost its claim at epoch ${before} before it claimed again: ${history}`);
    assert.deepEqual(ofB.slice(ofB.indexOf(claims[i]!)).filter((event) => event.type === "commit-landed" && event.epoch === before), [], `nothing of runner-b's lost epoch ${before} landed once it claimed the run again: ${history}`);
  }
  const last = claims[claims.length - 1]!.claim!.epoch;
  const releases = ofB.filter((event) => event.type === "released");
  assert.deepEqual(releases.map((event) => [event.epoch, event.end]), [[last, "ended"]], `runner-b released it once, ended, under its last claim: ${history}`);
  assert.equal(row.epoch, last + 1, `nothing touched the run after runner-b's end: ${history}`);
}

/** The crashed runner process's events, appended to `file` as JSON lines (child.ts): each one, or none when it wrote none. */
function childEvents(file: string): unknown[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => {
    try {
      return JSON.parse(line) as unknown;
    } catch {
      return { runner: "runner-process", unreadable: line };
    }
  });
}

/** The run's live timeline says it went on after `runner` was lost: the loop that took it over wrote it (Claim.lost). */
function saidTakenOver(rows: readonly TimelineEvent[], runner: string): void {
  const said = rows.filter((row) => row.kind === "phase" && /^Resumed after its runner/.test(row.summary ?? "")).map((row) => row.summary);
  assert.ok(said.includes(`Resumed after its runner (${runner}) was lost`), `the timeline says the run went on after ${runner} was lost: ${JSON.stringify(said)}; its rows ${JSON.stringify(rows.map((row) => [row.kind, row.summary]))}`);
}

/** A crash at `point` during a call of `tool`, then a second runner's resume: the run ends. */
async function crashThenResume(subject: ConformanceSubject, t: { after(fn: () => unknown): void }, tool: ToolName, point: keyof KernelHooks, script: ScriptStep[] = [{ call: tool }, { say: "done" }]) {
  const w = await world(subject, t);
  const { tools, ran } = suiteTools();
  const holder: { runner?: Runner; crashed?: boolean } = {};
  await w.start("runner-a", { script, tools, hooks: crashAt(point, holder) }, holder);
  // An unanswered first claim is run out while it waits: it never reaches the crash point otherwise.
  await until(() => (w.runOutUnknown(), holder.crashed), `the crash at ${point}`, EVENT_WAIT_MS);
  // The crashed runner's claim runs out (the stores' clock moves past its until), and runner-b takes the run over. First
  // the claim its poll had in flight when it died settles, on the clock it was sent at (claimsSettled).
  await w.claimsSettled("runner-a");
  w.runOut();
  await w.start("runner-b", { script, tools, hooks: quiet });
  const row = await w.ended("ended", EVENT_WAIT_MS);
  await saidReleased(w.events);
  resumedOnceByB(w.events, row);
  saidTakenOver(await w.servedRows(), "runner-a");
  return { ...(await w.read()), ran, w };
}

/** How processStopped reads a process's state: /proc/<pid>/stat's text (throws where there is no /proc), and `ps -o
 *  state=`'s answer for it. For the suite's own test, which takes /proc away. */
export type ProcessReaders = { readonly stat?: (pid: number) => string; readonly ps?: (pid: number) => string };

/** Whether process `pid` is stopped (SIGSTOP), by the kernel's own word, on every platform the suite runs on: the state
 *  field of /proc/<pid>/stat is "T" where there is a /proc (Linux); elsewhere (macOS) `ps -o state=` answers a state that
 *  starts with "T". */
export function processStopped(
  pid: number,
  { stat = (at) => readFileSync(`/proc/${at}/stat`, "utf8"), ps = (at) => execFileSync("ps", ["-o", "state=", "-p", String(at)], { encoding: "utf8", env: helperEnv() }) }: ProcessReaders = {},
): boolean {
  let text: string;
  try {
    text = stat(pid);
  } catch {
    try {
      return ps(pid).trim().startsWith("T");
    } catch {
      return false;
    }
  }
  // The state follows the command name, which is in parentheses and may itself hold spaces or parentheses.
  return text.slice(text.lastIndexOf(")") + 1).trim().split(" ")[0] === "T";
}

/** The runner process the process cases start (child.ts), and its environment: never a test runner's own. */
const CHILD = fileURLToPath(serveFile("dist/runner/conformance/child.js"));

/** How a process case starts its runner process: its config (`config`) on argv, and the store's URL, which may hold a
 *  password, on stdin, never argv or the environment, which another process of the user reads (ps, /proc). */
export function processLaunch(config: object, storeUrl: string): { args: string[]; stdin: string } {
  return { args: [CHILD, JSON.stringify(config)], stdin: `${JSON.stringify({ storeUrl })}\n` };
}
const childEnv = () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
};

/** As crashThenResume, with the first runner a process of its own that SIGKILLs itself at `point`: nothing it had not
 *  committed survives, as in a real crash. The tools count their runs in a file both processes append to. */
async function processCrashThenResume(subject: ConformanceSubject, t: { after(fn: () => unknown): void }, tool: ToolName, point: keyof KernelHooks, { stall = false, freshClaimWins = false }: { stall?: boolean; freshClaimWins?: boolean } = {}) {
  const w = await world(subject, t);
  const countFile = join(w.dir, "tool-runs");
  const { tools, ran } = suiteTools(countFile);
  const eventsFile = join(w.dir, "runner-process-events.jsonl");
  const config = {
    dataDir: w.dir,
    storeEnv: w.storeEnv,
    module: subject.process!.module,
    export: subject.process!.export,
    tool,
    point,
    countFile,
    eventsFile,
    clockFile: w.clockFile,
    ...(freshClaimWins ? { freshClaimWins } : {}),
    // The stalled case resumes between renews on purpose: its first write reaches the expired lease before a periodic
    // renew can decide the claim, as a process paused at any point in its renew interval can.
    // After the stale write is refused, the fixture tries to revive that epoch. The child orders the revival and the
    // next claim explicitly, so the case can check either store outcome without relying on the poll's timing.
    ...(stall ? { stopOnce: true, renewEveryMs: STEADY.renewEveryMs, pollMs: 1_000, renewAfterFencedMs: 250, renewAfterFencedWaitMs: FENCED_RENEW_WAIT_MS } : {}),
  };
  const launch = processLaunch(config, w.storeUrl);
  const child = spawn(process.execPath, launch.args, { env: childEnv(), stdio: ["pipe", "ignore", "pipe"] });
  child.stdin!.end(launch.stdin);
  // Its end, listened for from its start: a process that ends while the case waits on something else (the fence's wait
  // returns on that end) is never missed by the wait for its death below.
  const exited = once(child, "exit").catch((error: unknown) => ["error", String(error)]) as Promise<[number | string | null, string | null]>;
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  // `stall`: the process stops itself at `point` (child.ts stopOnce) and is let go once its lease has run out (the stores'
  // clock moved past its until, the process's own store reading the same skew), before anyone has taken the run again.
  // Its old loop can write only after a successful revival. The clock jump stands in for the time a box paused it.
  let continuedAt = 0;
  if (stall) {
    await until(() => (w.runOutUnknown(childEvents(eventsFile)), childEvents(eventsFile).some((event) => (event as { type?: string }).type === "stopping")), `the runner process stops at ${point}`, EVENT_WAIT_MS);
    // Its word is not the stop: a SIGCONT sent between the two is lost, and the process stays stopped for good. It goes
    // on only once the kernel says it is stopped.
    await until(() => processStopped(child.pid!), `the runner process is stopped (its state "T") at ${point}`, EVENT_WAIT_MS);
    w.runOut();
    continuedAt = Date.now();
    child.kill("SIGCONT");
    // A write before the stop can share the millisecond in which the case went on. Only consider events after the stop.
    const outcome = (event: Seen) => (event.at ?? 0) >= continuedAt && (event.type === "commit-landed" || event.type === "commit-refused");
    await until(() => child.exitCode !== null || child.signalCode !== null || afterStop(childEvents(eventsFile) as Seen[]).some(outcome), "the old loop writes once it goes on, or the process ends", 15_000);
    const after = afterStop(childEvents(eventsFile) as Seen[]);
    const refused = after.find((event) => event.type === "commit-refused" && event.name === "Fenced");
    assert.ok(refused, `the controlled stale commit is refused by the store fence: ${JSON.stringify(childEvents(eventsFile))}`);
    assert.ok(refused.epoch !== undefined, "the refused commit names its epoch");
    const renewed = await until(
      () => {
        const events = afterStop(childEvents(eventsFile) as Seen[]);
        return events.some((event) => event.type === "later-renew" && event.runId === RUN && event.epoch === refused.epoch) && events;
      },
      "the fixture tries to revive the refused epoch",
      FENCED_RENEW_WAIT_MS,
    );
    assertLaterRenewal(renewed, RUN, refused.epoch, freshClaimWins);
    await until(
      () => afterStop(childEvents(eventsFile) as Seen[]).some((event) => event.type === "claim-lost" || event.type === "released" || event.type === "error" || (event.type === "claimed" && event.claim !== undefined && event.claim.epoch > refused.epoch!)),
      "the fenced commit records the claim lost",
      15_000,
    );
    const decided = afterStop(childEvents(eventsFile) as Seen[]).find((event) => event.type === "claim-lost" || event.type === "claim-revived" || event.type === "released" || event.type === "error");
    assert.deepEqual(
      decided && { type: decided.type, epoch: decided.epoch, why: decided.why },
      { type: "claim-lost", epoch: refused.epoch, why: "fenced" },
      `the fenced commit loses its claim before a revival or end: ${JSON.stringify(childEvents(eventsFile))}`,
    );
    const revivedEpoch = fenceHeld(childEvents(eventsFile) as Seen[], continuedAt);
    if (revivedEpoch !== undefined) {
      const finished = await until(async () => {
        const events = childEvents(eventsFile) as Seen[];
        const released = afterStop(events).filter((event) => event.type === "released");
        if (released.length === 0) return false;
        const row = await w.run();
        return row.state === "ended" && row.runner === null && { events, released, row };
      }, "the revived runner ends and releases the run", 15_000);
      assert.deepEqual(finished.released.map(({ epoch, end }) => [epoch, end]), [[revivedEpoch, "ended"]], "the revived epoch released exactly once, ended");
      assert.equal(finished.row.epoch, revivedEpoch + 1, "the end commit alone advanced the revived epoch");
      return { ...(await w.read()), ran, events: finished.events, continuedAt };
    }
  }
  // The process's unanswered first claim (its events file) is run out while the case waits for its death.
  let waiting = true;
  const recovering = (async () => {
    for (const until = Date.now() + EVENT_WAIT_MS; waiting && Date.now() < until; await sleep(50)) w.runOutUnknown(childEvents(eventsFile));
    return ["timeout", null];
  })();
  const exit = (await Promise.race([exited, recovering])) as [number | string | null, string | null];
  waiting = false;
  // What the process did, when it did not die where it should: its claims, lost claims, commits (landed or refused, by
  // epoch), the tool's runs and the run's row.
  if (exit[1] !== "SIGKILL") {
    const row = await w.run();
    assert.fail(`the runner process dies at ${point} (it ended ${JSON.stringify(exit)}); continued at ${continuedAt}; its events ${JSON.stringify(childEvents(eventsFile))}; the tool ran ${JSON.stringify(ran)}; the run ${JSON.stringify(row)}; stderr ${stderr}`);
  }
  // The dead process's claim runs out (the stores' clock moves past its until), and runner-b takes the run over.
  w.runOut();
  await w.start("runner-b", { script: [{ call: tool }, { say: "done" }], tools, hooks: quiet });
  const row = await w.ended("ended", EVENT_WAIT_MS);
  await saidReleased(w.events);
  resumedOnceByB([...childEvents(eventsFile), ...w.events], row);
  saidTakenOver(await w.servedRows(), "runner-process");
  return { ...(await w.read()), ran, events: childEvents(eventsFile) as { type?: string; at?: number; epoch?: number; name?: string; claim?: { epoch: number } }[], continuedAt };
}

async function stalledLease(subject: ConformanceSubject, t: Parameters<Case["body"]>[1], freshClaimWins = false): Promise<void> {
  const { calls, ran, events, continuedAt } = await processCrashThenResume(subject, t, "effect", "beforeIntent", { stall: true, freshClaimWins });
  // Check the whole history now, after the first outcome checked in the process helper.
  if (fenceHeld(events, continuedAt) === undefined) {
    const claims = events.filter((event) => event.type === "claimed").map((event) => event.claim!.epoch);
    assert.ok(claims.length >= 2 && claims[1]! > claims[0]!, `the process lost its claim and took the run back at a new epoch, with a fresh loop: ${JSON.stringify(events)}`);
  }
  assert.equal(ran.effect, 1, "the effect ran once");
  assert.deepEqual(calls.map((call) => [call.tool, call.status]), [["effect", "done"]]);
}

const CASES: readonly Case[] = [
  {
    id: "crash-before-intent",
    title: "crash before a tool's intent: resumes, runs it once",
    async body(subject, t) {
      const { calls, ran } = await crashThenResume(subject, t, "effect", "beforeIntent");
      assert.equal(ran.effect, 1, "the effect ran once");
      assert.deepEqual(calls.map((call) => [call.tool, call.status]), [["effect", "done"]]);
    },
  },
  {
    id: "crash-after-intent",
    title: "crash after intent, before result: interrupted",
    async body(subject, t) {
      const { calls, ran } = await crashThenResume(subject, t, "effect", "beforeResult");
      assert.equal(ran.effect, 1, "the effect ran once, never again after the crash");
      assert.deepEqual(calls.map((call) => [call.tool, call.status]), [["effect", "interrupted"]]);
    },
  },
  {
    id: "crash-before-intent-process",
    title: "a runner process killed before a tool's intent: another resumes, runs it once",
    async body(subject, t) {
      const { calls, ran } = await processCrashThenResume(subject, t, "effect", "beforeIntent");
      assert.equal(ran.effect, 1, "the effect ran once");
      assert.deepEqual(calls.map((call) => [call.tool, call.status]), [["effect", "done"]]);
    },
  },
  {
    id: "crash-after-intent-process",
    title: "a runner process killed after intent, before result: interrupted",
    async body(subject, t) {
      const { calls, ran } = await processCrashThenResume(subject, t, "effect", "beforeResult");
      assert.equal(ran.effect, 1, "the effect ran once, never again after the crash");
      assert.deepEqual(calls.map((call) => [call.tool, call.status]), [["effect", "interrupted"]]);
    },
  },
  {
    id: "stalled-past-lease-process",
    title: "a runner process paused past its lease before a tool's intent: a revived claim or a fresh loop runs the tool once",
    body: stalledLease,
  },
  {
    // #1933's read: a task restart re-ran a node's effects (pi's restartLimit masked it). A fault after the effect ran
    // (the process alive) restarts the task under the kernel's rule, and the effect never runs twice.
    id: "fault-effects-once",
    title: "a task that faults after its effect ran is restarted without running the effect again",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools, ran } = suiteTools();
      let faults = 0;
      const hooks: KernelHooks = {
        beforeIntent: async () => {},
        beforeResult: async () => {
          if (faults++ === 0) throw new Error("a fault in the task after its effect ran");
        },
      };
      await w.start("runner-a", { script: [{ call: "effect" }, { say: "done" }], tools, hooks });
      const row = await until(async () => {
        const now = await w.run();
        return ["ended", "failed"].includes(now.state) && now.runner === null && now;
      }, "the run ends after the fault");
      assert.equal(ran.effect, 1, "the effect ran once, never again on the restart");
      const { calls } = await w.read();
      const effect = calls.filter((call) => call.tool === "effect");
      assert.equal(effect.length, 1, `one call of the effect: ${JSON.stringify(calls)}`);
      assert.ok(effect[0]!.status === "interrupted" || effect[0]!.status === "failed", `the faulted call is not done: ${effect[0]!.status}`);
      assert.equal(row.state, "ended", "the run goes on past the fault and ends");
    },
  },
  {
    // The restart rule by name: a task that faults every time is restarted a bounded number of times, never forever, and
    // the run fails saying so. Removing the bound (or the rule that replaces pi's restartLimit) turns this red.
    id: "fault-restarts-bounded",
    title: "a task that faults every time is restarted a bounded number of times, then the run fails",
    async body(subject, t) {
      // On a lease no missed renew lets lapse: a claim lost between restarts would hand the run to a fresh loop, and the
      // restarts this case counts are one claim's.
      const w = await world(subject, t, STEADY);
      const { tools, ran } = suiteTools();
      const hooks: KernelHooks = {
        beforeIntent: async () => {},
        beforeResult: async () => {
          throw new Error("a fault in the task, every time");
        },
      };
      await w.start("runner-a", { script: [{ call: "read" }, { say: "done" }], tools, hooks });
      const row = await w.ended("failed");
      assert.ok(ran.read >= 2, `restarted at least once (a replay-safe call runs again): ran ${ran.read}`);
      assert.ok(ran.read <= MAX_RESTARTS + 1, `restarted at most ${MAX_RESTARTS} times: ran ${ran.read}`);
      assert.match(row.summary ?? "", /fault|restart/i, `the run says why it failed: ${JSON.stringify(row.summary)}`);
    },
  },
  {
    id: "replay-safe-rerun",
    title: "replay-safe tool reruns after a crash",
    async body(subject, t) {
      const { calls, ran } = await crashThenResume(subject, t, "read", "beforeResult");
      assert.equal(ran.read, 2, "the replay-safe call ran again after the crash");
      assert.deepEqual(calls.map((call) => [call.tool, call.status]), [["read", "done"]]);
    },
  },
  {
    id: "steer-mid-turn",
    title: "steer mid-turn reaches the next step",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools, letSlowGo, slowStarted } = suiteTools();
      // What the subject's model was handed, and at what priority, when it can say: a failure names it with the loop's
      // outcome for the steer, so the branch that placed it is on the record (a CLI's own turn after the call reads `echo:`).
      const received: { text: string; priority?: string }[] = [];
      await w.start("runner-a", { script: [{ call: "slow" }, { sayLastSteer: true }], tools, hooks: quiet, received: (message) => void received.push({ ...message }) });
      await w.began(slowStarted, "the slow tool to start");
      const steer = await sendCommand(w.server, RUN, { kind: "steer", body: { text: "check the totals" } });
      const why = () => `the loop's outcome for the steer: ${w.outcomeOf(steer.id)}; the model was handed: ${JSON.stringify(received)}`;
      // The tool goes on once the loop has answered the steer: the turn in flight has it, never a timer (as in
      // message-mid-turn-kept). A steer that reaches a CLI only after the tool's end is the next turn by its facts.
      await until(() => w.answered(steer.id), "the steer placed by the loop mid-turn");
      letSlowGo();
      await w.ended("ended");
      const { calls, messages } = await w.read();
      const slow = calls.find((call) => call.tool === "slow");
      const steered = messages.find((message) => message.role === "steer");
      assert.ok(slow?.endEntry !== undefined && slow.status === "done", `slow ran to its end: ${JSON.stringify(calls)}`);
      // Everything the model said once the call started. What it said with the call, before the call's row (a CLI's
      // "Calling slow."), is that step's, as deny-note reads it; the step after the call said only the steer.
      const said = messages.filter((message) => message.role === "model" && message.entry > slow.startEntry);
      assert.equal(steered?.text, "check the totals", `the steer is in the journal: ${JSON.stringify(messages)}; ${why()}`);
      assert.ok(steered.entry > slow.endEntry, `after the tool's end: mid-turn, not lost; ${why()}`);
      assert.deepEqual(said.map((message) => message.text), ["check the totals"], `the next step saw it: ${JSON.stringify(messages)}; ${why()}`);
      assert.ok(said[0]!.entry > steered.entry, why());
      assert.ok((await w.commandRow(steer.id)).takenAt !== null, `the steer row is taken; ${why()}`);
    },
  },
  {
    id: "message-mid-turn-kept",
    title: "messages sent mid-turn are never dropped: each is taken, in order, and the model answers each",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools, letSlowGo, slowStarted } = suiteTools();
      // A harness that steers places a message in the turn in flight (steer-mid-turn); one that does not (a CLI's: its
      // adapter's facts say steer false) sends each as a turn of its own once the turn ends, in the order they came. Either
      // way the model reads it, and its row is taken, never refused after the API accepted it (#2174).
      const steers = subject.facts?.steer !== false;
      const texts = steers ? ["check the totals"] : ["check the totals", "and the dates"];
      // The model's steps: the call, then what it says after it (the steer it read, when it steers), then, for each message
      // sent as a turn of its own, that message (the last the person sent).
      const script: ScriptStep[] = [{ call: "slow" }, { sayLastSteer: true }, ...(steers ? [] : texts.map((): ScriptStep => ({ sayLastSteer: true })))];
      await w.start("runner-a", { script, tools, hooks: quiet });
      await w.began(slowStarted, "the slow tool to start");
      const rows: { id: number }[] = [];
      for (const text of texts) rows.push(await sendCommand(w.server, RUN, { kind: "steer", body: { text } }));
      // The tool goes on once the loop has answered every message: the turn in flight has them, never a timer. (Handed to
      // the loop is not enough: a CLI's steer is with the CLI only once the loop's steer() returns.)
      await until(() => rows.every((row) => w.answered(row.id)), "the messages placed by the loop mid-turn");
      letSlowGo();
      await w.ended("ended");
      const { calls, messages } = await w.read();
      const slow = calls.find((call) => call.tool === "slow");
      assert.ok(slow?.endEntry !== undefined && slow.status === "done", `slow ran to its end: ${JSON.stringify(calls)}`);
      const sent = texts.map((text) => messages.find((message) => message.role !== "model" && message.text === text));
      assert.ok(sent.every((message) => message !== undefined), `each message is in the journal: ${JSON.stringify(messages)}`);
      for (const [i, message] of sent.entries()) {
        assert.ok(message!.entry > slow.endEntry!, `"${texts[i]}" comes after the call it was sent during: ${JSON.stringify(messages)}`);
        if (i > 0) assert.ok(message!.entry > sent[i - 1]!.entry, `in the order they came: ${JSON.stringify(messages)}`);
        const answered = messages.find((one) => one.role === "model" && one.entry > message!.entry && one.text.includes(texts[i]!));
        assert.ok(answered, `the model answered "${texts[i]}": ${JSON.stringify(messages)}`);
      }
      for (const row of rows) {
        const taken = await w.commandRow(row.id);
        assert.ok(taken.takenAt !== null && taken.refused === null, `its row is taken, not refused: ${JSON.stringify(taken)}`);
      }
    },
  },
  {
    id: "messages-waiting-together",
    title: "two messages that wait together when a runner takes the run: each is on the record once, and each one's row is taken",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools } = suiteTools();
      const texts = ["check the totals", "and the dates"];
      // Sent before any runner has the run: both wait while its first turn starts, which makes no call to take them after.
      // A harness may hand them to the model in that turn, each in a turn of its own, or as one message (Claude Code).
      const rows: { id: number }[] = [];
      for (const text of texts) rows.push(await sendCommand(w.server, RUN, { kind: "steer", body: { text } }));
      await w.start("runner-a", { script: [{ say: "ready" }, { sayLastSteer: true }, { sayLastSteer: true }], tools, hooks: quiet });
      await w.ended("ended");
      const { messages } = await w.read();
      const why = `on the record: ${JSON.stringify(messages)}`;
      assert.deepEqual(messages.filter((message) => message.role !== "model" && texts.includes(message.text)).map((message) => message.text), texts, why);
      for (const row of rows) {
        const taken = await w.commandRow(row.id);
        assert.ok(taken.takenAt !== null && taken.refused === null, `its row is taken, so no later runner sends it again: ${JSON.stringify(taken)}; ${why}`);
      }
    },
  },
  {
    id: "message-resent-after-crash",
    title: "a message sent as its own turn by a runner lost before its row was taken is sent again by the next, and the timeline says so",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools, letSlowGo, slowStarted } = suiteTools();
      const text = "check the totals";
      // The call, then the turn's words, then the message's turn (sent once by runner-a, again by runner-b), each saying
      // the message it was given.
      const script: ScriptStep[] = [{ call: "slow" }, { sayLastSteer: true }, { sayLastSteer: true }, { sayLastSteer: true }];
      const holder: { runner?: Runner; crashed?: boolean } = {};
      await w.start("runner-a", { script, tools, hooks: crashAt("afterMessageSent", holder) }, holder);
      await w.began(slowStarted, "the slow tool to start");
      const row = await sendCommand(w.server, RUN, { kind: "steer", body: { text } });
      await until(() => w.handedOver(row.id), "the message handed to the loop mid-turn");
      letSlowGo();
      // runner-a dies once the session holds the message, before the commit that records it and takes its row.
      await until(() => (w.runOutUnknown(), holder.crashed), "the crash after the message was sent", EVENT_WAIT_MS);
      assert.equal((await w.commandRow(row.id)).takenAt, null, "the row is untaken when runner-a is lost");
      await w.claimsSettled("runner-a");
      w.runOut();
      await w.start("runner-b", { script, tools, hooks: quiet });
      await w.ended("ended", EVENT_WAIT_MS);
      const { messages } = await w.read();
      const sent = messages.filter((message) => message.role !== "model" && message.text === text);
      assert.ok(sent.length >= 1, `the message is on the record: ${JSON.stringify(messages)}`);
      assert.ok(messages.some((message) => message.role === "model" && message.text.includes(text) && message.entry > sent[0]!.entry), `the model answered it: ${JSON.stringify(messages)}`);
      const taken = await w.commandRow(row.id);
      assert.ok(taken.takenAt !== null && taken.refused === null, `its row is taken once runner-b sent it: ${JSON.stringify(taken)}`);
      // Never silent: the timeline says the message went again, once, before it.
      const rows = await w.servedRows();
      const again = rows.filter((one) => one.summary === MESSAGE_SENT_AGAIN);
      const shown = JSON.stringify(rows.map((one) => [one.kind, one.summary]));
      assert.deepEqual(again.map((one) => one.kind), ["phase"], `one row says it was sent again: ${shown}`);
      // Just before the message it was said of: the person's row of it is the next message row.
      const at = rows.indexOf(again[0]!);
      const message = rows.findIndex((one, i) => i > at && one.kind === "user_message");
      assert.ok(message > at && rows[message]!.text === text, `the notice comes right before the message it was sent again: ${shown}`);
      assert.ok(!rows.slice(0, at).some((one) => one.kind === "user_message" && one.text === text), `no row of the message before the notice: ${shown}`);    },
  },
  {
    id: "steer-placed-crash",
    title: "a steer placed by a runner lost before its row was taken reaches the model once, and the next runner takes its row",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools, letSlowGo, slowStarted } = suiteTools();
      const text = "check the totals";
      // The call, then what the model says after it, then what it says on the resume that follows the crash: each the
      // steer it was given, when it was given one.
      const script: ScriptStep[] = [{ call: "slow" }, { sayLastSteer: true }, { sayLastSteer: true }];
      const holder: { runner?: Runner; crashed?: boolean } = {};
      await w.start("runner-a", { script, tools, hooks: crashAt("afterSteerPlaced", holder) }, holder);
      await w.began(slowStarted, "the slow tool to start");
      const row = await sendCommand(w.server, RUN, { kind: "steer", body: { text } });
      // runner-a dies once its session holds the steer, while the tool it was sent during still runs, before the commit
      // that records it and takes its row.
      await until(() => (w.runOutUnknown(), holder.crashed), "the crash after the steer was placed", EVENT_WAIT_MS);
      assert.equal((await w.commandRow(row.id)).takenAt, null, "the row is untaken when runner-a is lost");
      await w.claimsSettled("runner-a");
      w.runOut();
      letSlowGo();
      await w.start("runner-b", { script, tools, hooks: quiet });
      await w.ended("ended", EVENT_WAIT_MS);
      const { messages } = await w.read();
      const sent = messages.filter((message) => message.role !== "model" && message.text === text);
      assert.equal(sent.length, 1, `the steer is on the record once: ${JSON.stringify(messages)}`);
      assert.ok(messages.some((message) => message.role === "model" && message.text.includes(text) && message.entry > sent[0]!.entry), `the model answered it: ${JSON.stringify(messages)}`);
      const taken = await w.commandRow(row.id);
      assert.ok(taken.takenAt !== null && taken.refused === null, `its row is taken by runner-b: ${JSON.stringify(taken)}`);
    },
  },
  {
    id: "stop-ends-turn",
    title: "stop ends the turn; the run says why",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools, slowStarted } = suiteTools();
      await w.start("runner-a", { script: [{ call: "slow" }, { say: "never" }], tools, hooks: quiet });
      await w.began(slowStarted, "the slow tool to start");
      const stop = await sendCommand(w.server, RUN, { kind: "stop" });
      const row = await w.ended("stopped");
      const { calls, messages } = await w.read();
      assert.ok(calls.every((call) => call.status !== "pending"), `no call left pending: ${JSON.stringify(calls)}`);
      assert.equal(messages.some((message) => message.text === "never"), false, "the turn did not go on");
      // Why it stopped is on the run row, staged in the end commit: one place for every harness.
      assert.match(row.summary ?? "", /stopped/, `the run says why it stopped: ${JSON.stringify(row.summary)}`);
      // A person's stop, told from a cancel in the store: its turn is over, not the run (a message reopens it).
      assert.equal(row.outcome, "stopped", `the run's outcome says a person stopped it: ${JSON.stringify(row)}`);
      assert.ok(row.endedAt !== null, "its end commit stamped ended_at");
      assert.ok((await w.commandRow(stop.id)).takenAt !== null, "the stop row is taken");
      // tool_result_preview keeps the raw result by design (#1491).
      const rows = await w.servedRows();
      const leaked = rows.filter((one) => [one.summary, one.text].some((value) => typeof value === "string" && value.includes("<harness")));
      assert.deepEqual(leaked.map((one) => [one.kind, one.summary, one.tool_result_preview]), [], "no row shows a harness's markup");
    },
  },
  {
    id: "cancel-ends-for-good",
    title: "a cancel ends the run for good, cancelled in the server's words, and the run takes nothing more",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools, slowStarted } = suiteTools();
      await w.start("runner-a", { script: [{ call: "slow" }, { say: "never" }], tools, hooks: quiet });
      await w.began(slowStarted, "the slow tool to start");
      const cancel = await sendCommand(w.server, RUN, { kind: "cancel" });
      const row = await w.ended("stopped");
      const { calls, messages } = await w.read();
      assert.ok(calls.every((call) => call.status !== "pending"), `no call left pending: ${JSON.stringify(calls)}`);
      assert.equal(messages.some((message) => message.text === "never"), false, "the turn did not go on");
      // The end main's cancel writes: stopped, its summary "cancelled" and its outcome 'cancelled', staged in the end commit.
      assert.equal(row.summary, CANCELLED, `the run says it was cancelled: ${JSON.stringify(row)}`);
      assert.equal(row.outcome, "cancelled", `the run's outcome says it was cancelled: ${JSON.stringify(row)}`);
      const taken = await w.commandRow(cancel.id);
      assert.ok(taken.takenAt !== null && taken.refused === null, `the cancel row is taken, not refused: ${JSON.stringify(taken)}`);
      await assert.rejects(sendCommand(w.server, RUN, { kind: "steer", body: { text: "go on" } }), RunFinal, "a cancelled run takes no more messages");
    },
  },
  {
    id: "cancel-parked",
    title: "a cancel of a parked run ends it for good, the asked call never run",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools, ran } = suiteTools();
      await w.start("runner-a", { script: [{ call: "asked" }, { say: "done" }], tools, hooks: quiet });
      await w.ended("parked");
      const cancel = await sendCommand(w.server, RUN, { kind: "cancel" });
      const row = await w.ended("stopped");
      assert.equal(row.summary, CANCELLED, `the run says it was cancelled: ${JSON.stringify(row)}`);
      assert.equal(row.outcome, "cancelled", `the run's outcome says it was cancelled: ${JSON.stringify(row)}`);
      assert.equal(ran.asked, 0, "the asked call never ran");
      const taken = await w.commandRow(cancel.id);
      assert.ok(taken.takenAt !== null && taken.refused === null, `the cancel row is taken, not refused: ${JSON.stringify(taken)}`);
      await assert.rejects(sendCommand(w.server, RUN, { kind: "approve", body: { approval: "any" } }), RunFinal, "a cancelled run takes no answer");
    },
  },
  {
    id: "deny-note",
    title: "a deny's note is the person's words: on the answer, and in the refusal the model reads",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools, ran } = suiteTools();
      await w.start("runner-a", { script: [{ call: "asked" }, { sayLastResult: true }], tools, hooks: quiet });
      await w.ended("parked");
      const callId = await w.askedCall();
      await sendCommand(w.server, RUN, { kind: "deny", body: { approval: callId, note: "not on a Friday" } });
      await w.ended("ended");
      assert.equal(ran.asked, 0, "denied, it never ran");
      const { answers, messages, calls } = await w.read();
      // The fields this case is about; its time is the loop's clock's (adapter-pi-approval-entries pins it).
      assert.deepEqual(answers.map(({ callId: id, approved, decision, note }) => ({ callId: id, approved, decision, note })), [{ callId, approved: false, decision: "deny", note: "not on a Friday" }], "the answer is a deny that keeps the note");
      // What the model said after the asked call: its answer to the refusal. What it said with the call, before the gate
      // asked (a CLI's "Calling asked."), is on the record before the call's row, as pi keeps a call's text in its message.
      const asked = calls.find((call) => call.callId === callId);
      const said = messages.filter((message) => message.role === "model" && message.entry > (asked?.startEntry ?? -1)).map((message) => message.text);
      assert.equal(said.length, 1, `the model answered once: ${JSON.stringify(messages)}`);
      // Main's words for a call a person denied (tool-gate.ts refusedText), the note with them. The harness may frame a
      // refusal its own way (pi: a blocked call's error) around them.
      const refused = "The user denied this asked call. It was not run: nothing was sent and nothing was charged. Reason: not on a Friday";
      assert.ok(said[0]!.includes(refused), `the model read main's refusal with the person's reason: ${JSON.stringify(said)}`);
    },
  },
  {
    id: "steer-origin",
    title: "a steer's origin (a trigger's message) is kept on the message the run took",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools, letSlowGo, slowStarted } = suiteTools();
      await w.start("runner-a", { script: [{ call: "slow" }, { sayLastSteer: true }], tools, hooks: quiet });
      await w.began(slowStarted, "the slow tool to start");
      const origin = { kind: "trigger", trigger_id: "trigger-1", source: "webhook", owner: false };
      const steer = await sendCommand(w.server, RUN, { kind: "steer", body: { text: "a new order came in", origin } });
      // The tool goes on once the loop has answered the steer: the turn in flight has it, never a timer.
      await until(() => w.answered(steer.id), "the steer placed by the loop");
      letSlowGo();
      await w.ended("ended");
      const { calls, messages } = await w.read();
      const steered = messages.find((message) => message.text === "a new order came in" && message.role !== "model");
      assert.deepEqual(steered?.origin, origin, `the message keeps its origin: ${JSON.stringify(messages)}`);
      // Everything the model said once the call started (what it said with the call, before its row, is that step's, as in
      // steer-mid-turn): only its answer to the steer, after it.
      const slow = calls.find((call) => call.tool === "slow");
      assert.ok(slow, `slow is on the record: ${JSON.stringify(calls)}`);
      const said = messages.filter((message) => message.role === "model" && message.entry > slow.startEntry);
      assert.deepEqual(said.map((message) => message.text), ["a new order came in"], `the model read it as any message: ${JSON.stringify(messages)}`);
      assert.ok(said[0]!.entry > steered!.entry, `it answered after the steer: ${JSON.stringify(messages)}`);
    },
  },
  {
    id: "park-on-ask",
    title: "park on ask; resume on the command row",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools, ran } = suiteTools();
      await w.start("runner-a", { script: [{ call: "asked" }, { say: "done" }], tools, hooks: quiet });
      const parked = await w.ended("parked");
      assert.equal(ran.asked, 0, "the asked tool waits for its answer");
      const approve = await sendCommand(w.server, RUN, { kind: "approve", body: { approval: await w.askedCall() } });
      const row = await w.ended("ended");
      assert.ok(row.epoch > parked.epoch, "resumed under a new claim");
      assert.equal(ran.asked, 1, "approved, it ran once");
      assert.ok((await w.commandRow(approve.id)).takenAt !== null, "the approve row is taken");
      const { calls } = await w.read();
      assert.deepEqual(calls.map((call) => [call.tool, call.status]), [["asked", "done"]]);
    },
  },
  {
    id: "approval-names-its-call",
    title: "an approval that names another call is refused, never answers the waiting one, and the run parks again",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools, ran } = suiteTools();
      await w.start("runner-a", { script: [{ call: "asked" }, { say: "done" }], tools, hooks: quiet });
      await w.ended("parked");
      const callId = await w.askedCall();
      const stale = await sendCommand(w.server, RUN, { kind: "approve", body: { approval: `${callId}-another` } });
      const refused = await until(async () => {
        const row = await w.commandRow(stale.id);
        return row.takenAt !== null && row;
      }, "the other approval answered");
      assert.match(refused.refused ?? "", /approval/, `refused in words: ${JSON.stringify(refused)}`);
      assert.equal(ran.asked, 0, "the waiting call did not run on another call's approval");
      await w.ended("parked");
      const approve = await sendCommand(w.server, RUN, { kind: "approve", body: { approval: callId } });
      await w.ended("ended");
      assert.equal(ran.asked, 1, "approved by its own approval, it ran once");
      assert.equal((await w.commandRow(approve.id)).refused, null, "its approve row is taken, not refused");
      const { calls } = await w.read();
      assert.deepEqual(calls.map((call) => [call.tool, call.status]), [["asked", "done"]]);
    },
  },
  {
    id: "approval-double-click",
    title: "a double-clicked approval runs the call once: the first answers it, and the store refuses the second (one answer per approval)",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools, ran, holdAsked, letAskedGo } = suiteTools();
      // The approved call is held until the second click is answered, so the run cannot end first: a run that ended
      // refuses any command as final (RunFinal) before the one-answer index is reached, which is not this case.
      holdAsked();
      await w.start("runner-a", { script: [{ call: "asked" }, { say: "done" }], tools, hooks: quiet });
      await w.ended("parked");
      const callId = await w.askedCall();
      const first = await sendCommand(w.server, RUN, { kind: "approve", body: { approval: callId } });
      try {
        await assert.rejects(sendCommand(w.server, RUN, { kind: "approve", body: { approval: callId } }), AnswerTaken, "a second answer to one approval is never written: the store says it is answered already");
      } finally {
        letAskedGo();
      }
      await w.ended("ended");
      assert.equal(ran.asked, 1, "the call ran once");
      assert.equal((await w.commandRow(first.id)).refused, null, "the first approve answered it");
      const { calls } = await w.read();
      assert.deepEqual(calls.map((call) => [call.tool, call.status]), [["asked", "done"]]);
    },
  },
  {
    id: "approval-race",
    title: "an approve and a deny sent at once write one answer: the store refuses the other (one answer per approval), and the run acts on the one written",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools, ran } = suiteTools();
      await w.start("runner-a", { script: [{ call: "asked" }, { say: "done" }], tools, hooks: quiet });
      await w.ended("parked");
      const callId = await w.askedCall();
      // Both sent before either is awaited (on Postgres, each on its own pooled connection). Whichever is written first, the
      // store refuses the other: no order is imposed, so the case holds for either winner. The other meets the one-answer
      // index (AnswerTaken) or, when the winner's answer already ended the run, the run's end (RunFinal): which one is
      // timing, so either stands, and the index itself is approval-double-click's (its call held so the run cannot end).
      const settled = await Promise.allSettled([
        sendCommand(w.server, RUN, { kind: "approve", body: { approval: callId } }),
        sendCommand(w.server, RUN, { kind: "deny", body: { approval: callId } }),
      ]);
      const won = settled.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof sendCommand>>> => r.status === "fulfilled");
      const lost = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      assert.equal(won.length, 1, `one answer is written, not both: ${JSON.stringify(settled.map((r) => r.status))}`);
      assert.ok(lost[0]?.reason instanceof AnswerTaken || lost[0]?.reason instanceof RunFinal, `the other is refused by the store, answered already (AnswerTaken) or the run ended on the winner (RunFinal), never a bare constraint: ${String(lost[0]?.reason)}`);
      await w.ended("ended");
      const winner = won[0]!.value;
      assert.equal(ran.asked, winner.kind === "approve" ? 1 : 0, "the run acted on the answer written, never the other");
      assert.equal((await w.commandRow(winner.id)).refused, null, "the answer written stands");
    },
  },
  {
    id: "message-never-answers",
    title: "a message that answers nothing (a trigger's, answers: false) never answers a waiting call, whatever its words",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools, ran } = suiteTools();
      await w.start("runner-a", { script: [{ call: "asked" }, { say: "done" }], tools, hooks: quiet });
      await w.ended("parked");
      const callId = await w.askedCall();
      // A trigger's message: it says "yes", but it answers nothing (answers: false), so it resolves no approval.
      await sendCommand(w.server, RUN, { kind: "steer", body: { text: "yes", answers: false, origin: { kind: "trigger", trigger_id: "trigger-1", source: "webhook", owner: false } } });
      // Long enough for the message's row to reach the loop many times over (commandPollMs): this wait can only miss a
      // wrong answer, never fail a right one, and no lease runs out in it.
      await sleep(TIMING.commandPollMs * 40);
      assert.equal(ran.asked, 0, "the waiting call did not run on a message");
      const row = await w.run();
      const { entries } = await journalRecords(w.server.journal({ runId: RUN, runner: "conformance-reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
      assert.deepEqual(entries.filter((entry) => entry.kind === KINDS.answer), [], "no answer was written for the call");
      // Its own approval still answers it.
      await sendCommand(w.server, RUN, { kind: "approve", body: { approval: callId } });
      await w.ended("ended", 30_000);
      assert.equal(ran.asked, 1, "approved, it ran once");
    },
  },
  {
    // The end-of-run step's turn (loop-contract.ts EndOfRunTurn) through the run's own session: its answer is read from
    // the submission its request id names, whoever keeps the record (pi's adapter, or the loop for a CLI), so the step
    // gets it, never "unanswered"; and the loop's record never writes that turn as a message (its prompt as the person's,
    // its answer as the model's). Taking the CLI record's submission away turns this red for a CLI subject.
    id: "end-of-run-answer",
    title: "the end-of-run turn's answer is read, never unanswered, and the loop's record never shows that turn as a message",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools } = suiteTools();
      const prompt = "What did you learn?";
      const answers: EndOfRunAnswer[] = [];
      const endOfRun: EndOfRunTurn = async (input) => {
        answers.push(await input.ask(prompt, { origin: "reflect", deadlineMs: 10_000 }));
        return undefined;
      };
      await w.start("runner-a", { script: [{ say: "the job's answer" }, { say: "a note" }], tools, hooks: quiet, agentId: "agent-1", endOfRun });
      await w.ended("ended");
      assert.equal(answers.length, 1, "asked once");
      const answer = answers[0]!;
      assert.ok("ended" in answer && answer.answer !== "", `the step read the turn's answer: ${JSON.stringify(answers)}`);
      const row = await w.run();
      const { entries } = await journalRecords(w.server.journal({ runId: RUN, runner: "conformance-reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
      const shown = entries.filter((entry) => entry.kind === KINDS.message).map((entry) => (entry.data as { text?: string }).text);
      assert.ok(!shown.includes(prompt), `the step's prompt is not a message: ${JSON.stringify(shown)}`);
      assert.ok(!shown.includes(answer.answer), `the turn's answer is not a message: ${JSON.stringify(shown)}`);
    },
  },
  {
    // An answer the model's output limit cut (stopReason "length") is the run's answer, unfinished: the run ends on it,
    // and its end keeps that it was cut, read from the answer's stop, so its read says so (result.cut).
    id: "length-ends-completed",
    title: "a final answer the model cut at its output limit ends the run on that answer, its end keeping the cut",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools } = suiteTools();
      await w.start("runner-a", { script: ["The", " answer", " is"].map((say) => ({ say, cut: true })), tools, hooks: quiet });
      const row = await settledRun(w);
      assert.equal(row.state, "ended", `the run ends on its cut answer: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
      assert.equal(row.summary ?? null, null, "with no failure's words");
      // Its end keeps why, typed, read from the answer's stop: the run's read names it (result.cut) without its words.
      const { entries } = await journalRecords(w.server.journal({ runId: RUN, runner: "conformance-reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
      assert.equal((entries.findLast((entry) => entry.kind === KINDS.end)?.data as EndData | undefined)?.stop, OUTPUT_LIMIT, "its end keeps the output limit as its stop");
      const { messages } = await w.read();
      assert.deepEqual(messages.filter((message) => message.role === "model").map((message) => message.text), ["The", " answer", " is"], "each cut fragment is kept in the journal");
    },
  },
  {
    id: "length-mid-run",
    title: "a cut answer the run goes on from changes nothing: the run's end reads its last answer",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools } = suiteTools();
      await w.start("runner-a", { script: [{ say: "Part of it", cut: true }, { say: "done" }], tools, hooks: quiet });
      const row = await settledRun(w);
      assert.deepEqual([row.state, row.summary], ["ended", null], "the run ends as its last answer says");
      const { messages } = await w.read();
      assert.deepEqual(messages.filter((message) => message.role === "model").map((message) => message.text), ["Part of it", "done"]);
    },
  },
  {
    id: "meta-search",
    title: "tools_search finds the session's own tools by what they do, with their schemas, and never itself, tools_call or codemode",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools: suite } = suiteTools();
      const tools = { ...suite, ...fillerTools() };
      await w.start("runner-a", { script: [{ call: "tools_search", args: { query: "asked" } }, { sayLastResult: true }], tools, hooks: quiet });
      await w.ended("ended");
      const said = await modelSaid(w);
      const names = [...said.matchAll(/"name":\s*"([^"]+)"/g)].map((match) => match[1]);
      assert.equal(names[0], "asked", `the tool named in the query ranks first: ${said}`);
      assert.ok(names.every((name) => name! in tools), `only the session's own tools: ${said}`);
      assert.match(said, /"input_schema"/, `each with its input schema: ${said}`);
    },
  },
  {
    id: "meta-call-park",
    title: "tools_call is asked about as the tool it calls: an ask parks the run, and the approved call runs once",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools: suite, ran } = suiteTools();
      const tools = { ...suite, ...fillerTools() };
      await w.start("runner-a", { script: [{ call: "tools_call", args: { name: "asked", args: {} } }, { sayLastResult: true }], tools, hooks: quiet });
      const parked = await w.ended("parked");
      assert.equal(ran.asked, 0, "the asked tool waits for its answer");
      const callId = await w.askedCall();
      assert.match(callId, /\/call$/, `the ask is the nested call's own, under the calling one's id: ${callId}`);
      await nestedRowsShown(w, "tools_call", [{ tool: "asked", waits: true }]);
      await sendCommand(w.server, RUN, { kind: "approve", body: { approval: callId } });
      const row = await w.ended("ended");
      assert.ok(row.epoch > parked.epoch, "resumed under a new claim");
      assert.equal(ran.asked, 1, "approved, it ran once");
      assert.match(await modelSaid(w), /asked done/, "its outcome is tools_call's answer");
      await nestedRowsShown(w, "tools_call", [{ tool: "asked", result: /asked done/ }]);
    },
  },
  {
    id: "meta-call-deny",
    title: "a person's deny of a call made through tools_call refuses it in the gate's words: it never runs",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools: suite, ran } = suiteTools();
      const tools = { ...suite, ...fillerTools() };
      await w.start("runner-a", { script: [{ call: "tools_call", args: { name: "asked", args: {} } }, { sayLastResult: true }], tools, hooks: quiet });
      await w.ended("parked");
      await sendCommand(w.server, RUN, { kind: "deny", body: { approval: await w.askedCall(), note: "not now" } });
      await w.ended("ended");
      assert.equal(ran.asked, 0, "denied, it never ran");
      assert.match(await modelSaid(w), /The user denied this asked call\. It was not run: nothing was sent and nothing was charged\. Reason: not now/, "the model read the refusal of the tool it called");
    },
  },
  {
    id: "meta-codemode-park",
    title: "a codemode script's ask parks the run; approved, the script runs again with its recorded calls answered from their records, the asked call runs once, its outcome is the answer, and the rest of the script never runs",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools, ran } = suiteTools();
      const script = "const a = await tools.read({});\nconst b = await tools.asked({});\nawait tools.effect({});\nreturn [a, b];";
      await w.start("runner-a", { script: [{ call: "codemode", args: { script } }, { sayLastResult: true }], tools, hooks: quiet });
      await w.ended("parked");
      assert.deepEqual([ran.read, ran.asked, ran.effect], [1, 0, 0], "the script's read ran, and its asked call waits");
      await nestedRowsShown(w, "codemode", [{ tool: "read", result: /^read$/ }, { tool: "asked", waits: true }]);
      await sendCommand(w.server, RUN, { kind: "approve", body: { approval: await w.askedCall() } });
      await w.ended("ended");
      assert.deepEqual([ran.read, ran.asked, ran.effect], [1, 1, 0], "the read was answered from its record, the asked call ran once, and the effect after it never ran");
      const said = await modelSaid(w);
      assert.match(said, /asked done/, `the asked call's outcome is the script's answer: ${said}`);
      assert.match(said, /The rest of the script did not run/, `the answer says the rest did not run: ${said}`);
      await nestedRowsShown(w, "codemode", [{ tool: "read", result: /^read$/ }, { tool: "asked", result: /asked done/ }]);
    },
  },
  {
    id: "meta-codemode-stop",
    title: "a person's stop while a codemode script's call waits for its approval: the call reads that it was not run, never interrupted",
    async body(subject, t) {
      const w = await world(subject, t);
      const { tools, ran } = suiteTools();
      const script = "const a = await tools.read({});\nconst b = await tools.asked({});\nreturn [a, b];";
      await w.start("runner-a", { script: [{ call: "codemode", args: { script } }, { sayLastResult: true }], tools, hooks: quiet });
      await w.ended("parked");
      await sendCommand(w.server, RUN, { kind: "stop" });
      await w.ended("stopped");
      assert.equal(ran.asked, 0, "stopped while it waited, the asked call never ran");
      await nestedRowsShown(w, "codemode", [{ tool: "read", result: /^read$/ }, { tool: "asked", result: new RegExp(`^${STOPPED_WHILE_WAITING}`) }]);
    },
  },
  {
    id: "meta-codemode-crash",
    title: "a crash after a codemode script's call's intent: the script runs again, the call is told interrupted in the one wording every harness gives it, never run twice, and the script ends there",
    async body(subject, t) {
      const script = "await tools.effect({});\nawait tools.read({});\nreturn 'end';";
      const { ran, w } = await crashThenResume(subject, t, "effect", "beforeResult", [{ call: "codemode", args: { script } }, { say: "done" }]);
      assert.equal(ran.effect, 1, "the effect ran once, never again after the crash");
      assert.equal(ran.read, 0, "the script ended at the interrupted call: nothing after it ran");
      // Its row reads the kernel's words for an outcome not known (INTERRUPTED_TEXT), on pi, claude-agent and opencode alike.
      await nestedRowsShown(w, "codemode", [{ tool: "effect", result: new RegExp(`^${INTERRUPTED_TEXT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }]);
    },
  },
];

/** The one Timeline rule for a call that nests calls (tools_call, codemode), the same on every harness: the call's own row,
 *  then each call it made as its own rows (its id `<the call's id>/<key>`), a finished one's result row with its output,
 *  and one that waits for a person with its approval row, as a call the model made itself shows them. `nested`: each call
 *  it made, by tool, with what its result says (`result`) or that it waits (`waits`). */
async function nestedRowsShown(w: { servedRows(): Promise<TimelineEvent[]> }, parent: MetaToolName, nested: readonly { tool: ToolName; result?: RegExp; waits?: true }[]): Promise<void> {
  const rows = await w.servedRows();
  const seen = JSON.stringify(rows.map((row) => [row.kind, row.tool_use_id, row.summary]));
  const id = rows.find((row) => row.kind === "tool_use" && row.tool_name === parent)?.tool_use_id;
  assert.ok(id, `${parent} has its own row: ${seen}`);
  for (const one of nested) {
    const own = (kind: string) => rows.find((row) => row.kind === kind && row.tool_name === one.tool && row.tool_use_id?.startsWith(`${id}/`));
    const use = own("tool_use");
    assert.ok(use, `the ${one.tool} call ${parent} made has its own row, under ${parent}'s id: ${seen}`);
    if (one.result) assert.match(own("tool_result")?.tool_result_preview ?? "", one.result, `the ${one.tool} call ${parent} made has its result row: ${seen}`);
    if (one.waits) assert.ok(rows.some((row) => row.kind === "tool_approval_requested" && row.tool_use_id === use.tool_use_id && /^Waiting for your approval: /.test(row.summary ?? "")), `the ${one.tool} call ${parent} made waits with its approval row: ${seen}`);
  }
}

/** What the model said, all of it, in order: a case that says its last result reads it here. */
async function modelSaid(w: { read(): Promise<{ messages: MessageRecord[] }> }): Promise<string> {
  const { messages } = await w.read();
  return messages.filter((message) => message.role === "model").map((message) => message.text).join("\n");
}


const STEERS_IN_TURN = "it places a message sent mid-turn in the turn in flight, so it never sends one as a turn of its own (message-resent-after-crash; a runner lost after placing a steer is steer-placed-crash)";
const STEER_TAKEN_WITH_PLACEMENT = "it takes a steer's row in the commit that places it (its submission's), so no runner is lost between the placement and the take (steer-placed-crash)";
const CLI_NEVER_RERUNS ="a CLI never reruns a call that started; only the model calls again (its adapter's facts: rerunsStarted false)";

/** The cases a harness's declared facts rule out, each with why: what it does by design, not what it cannot model yet. */
export function factsRuleOut(facts: ConformanceSubject["facts"], ownCodemode?: boolean): Partial<Record<ConformanceCase, string>> {
  if (!facts) return {};
  const noSteer = `${facts.id} takes no message mid-turn (its adapter's facts: steer false), so a message sent while it works is never placed in the turn in flight: it is the run's next turn (message-mid-turn-kept)`;
  return {
    // steer-origin steers the turn in flight too: its message is taken mid-turn, or never.
    ...(facts.steer ? {} : { "steer-mid-turn": noSteer, "steer-origin": noSteer, "steer-placed-crash": noSteer }),
    ...(facts.rerunsStarted === false ? { "replay-safe-rerun": CLI_NEVER_RERUNS, "fault-restarts-bounded": CLI_NEVER_RERUNS } : {}),
    // A harness that resumes a cut answer itself never ends a turn on the cut; one whose cut ends its turn never goes on
    // from it in the same turn.
    ...(facts.recoversCutAnswers !== undefined && facts.recoversCutAnswers > 0
      ? { "length-ends-completed": `${facts.id} resumes an answer its output limit cut itself, up to ${facts.recoversCutAnswers} times in one turn (its adapter's facts: recoversCutAnswers ${facts.recoversCutAnswers})` }
      : {}),
    ...(facts.recoversCutAnswers === 0 ? { "length-mid-run": `a cut ends ${facts.id}'s turn, as pi's does (its adapter's facts: recoversCutAnswers 0)` } : {}),
    ...(facts.ownToolSearch ? { "meta-search": OWN_TOOL_SEARCH(facts.id), "meta-call-park": OWN_TOOL_SEARCH(facts.id), "meta-call-deny": OWN_TOOL_SEARCH(facts.id) } : {}),
    // A harness with a code mode of its own runs the subject's scripts there unless the subject says its sessions' model
    // is one it runs no code mode for (ConformanceSubject.ownCodemode false): then the host's codemode is offered.
    ...(facts.ownCodemode && ownCodemode !== false ? { "meta-codemode-park": OWN_CODEMODE(facts.id), "meta-codemode-stop": OWN_CODEMODE(facts.id), "meta-codemode-crash": OWN_CODEMODE(facts.id) } : {}),
  };
}

/** Why a harness that defers a run's MCP tools itself has no case of the host's tools_search or tools_call. */
const OWN_TOOL_SEARCH = (id: string) => `${id} defers a run's MCP tools behind a tool search of its own (its adapter's facts: ownToolSearch), so the host offers no tools_search or tools_call beside it`;
/** Why a harness that runs scripts itself has no case of the host's codemode (the cases' scripts are JavaScript). */
const OWN_CODEMODE = (id: string) => `${id} runs the model's JavaScript in its own code mode on this model (its adapter's facts and ownCodemode), so the host's codemode beside it runs Python alone`;
/** The cases of the host's tools over a session's tools (runner/meta-tools.ts), which only the adapter loop gives. */
const META_CASES: ReadonlySet<ConformanceCase> = new Set(["meta-search", "meta-call-park", "meta-call-deny", "meta-codemode-park", "meta-codemode-stop", "meta-codemode-crash"]);


/** The run once it is released in a final state, whichever: a case reads which. */
async function settledRun(w: { run(): Promise<RunRow> }): Promise<RunRow> {
  return until(async () => {
    const row = await w.run();
    return row.runner === null && isFinalRunState(row.state) && row;
  }, "the run ends and is released");
}

/** Registers the cases for `subject` with `test` (node:test). A case its facts rule out, or one it cannot model yet, is
 *  skipped with its reason, never passed. */
/** Registers the suite's cases for `subject` with `test`. `storeUrl`: the Postgres store every case's world opens (each
 *  in a schema of its own), handed by the caller; without it, the data directory's SQLite store. */
export function registerHarnessConformance(given: ConformanceSubject, { test, storeUrl, freshLeaseClaim = false }: { test: TestFunction; storeUrl?: string; freshLeaseClaim?: boolean }): void {
  // The subject object the cases are handed, which names the store their worlds open.
  const subject: ConformanceSubject = Object.create(given) as ConformanceSubject;
  if (storeUrl) STORE_URLS.set(subject, storeUrl);
  const ruledOut = factsRuleOut(subject.facts, subject.ownCodemode);
  for (const entry of CASES) {
    const processCase = entry.id.endsWith("-process");
    // A harness that steers (any whose facts do not say steer false, as message-mid-turn-kept reads them) places a message
    // in the turn in flight, its row taken in the commit of its submission: it never sends one as a turn of its own.
    // A harness that steers and is no CLI (whose started calls a restart may run again) takes a steer's row as it places it:
    // only a CLI's record, written once its model took the steer, leaves a runner to lose between the two.
    const byFacts = ruledOut[entry.id]
      ?? (entry.id === "message-resent-after-crash" && subject.facts?.steer !== false ? STEERS_IN_TURN : undefined)
      ?? (entry.id === "steer-placed-crash" && subject.facts?.rerunsStarted !== false && subject.cliRecord !== true ? STEER_TAKEN_WITH_PLACEMENT : undefined);
    const notYet = subject.unsupported?.[entry.id] ?? (processCase && !subject.process ? "it names no module a runner process can load (subject.process)" : undefined) ?? (subject.metaTools === false && META_CASES.has(entry.id) ? "its loop gives its sessions no tools_search, tools_call or codemode (they are the adapter loop's: runner/meta-tools.ts)" : undefined);
    const onPostgres = storeUrl ? POSTGRES_PENDING[entry.id] : undefined;
    const skip = byFacts ? `${subject.name} does not do this by design: ${byFacts}` : notYet ? `${subject.name} cannot model this yet: ${notYet}` : onPostgres ? `on Postgres, ${onPostgres}` : undefined;
    test(`${subject.name}: ${entry.title}`, { timeout: CASE_TIMEOUT_MS, ...(skip ? { skip } : {}) }, (t) => entry.body(subject, t));
    if (freshLeaseClaim && entry.id === "stalled-past-lease-process") {
      test(`${subject.name}: a runner process paused past its lease is fenced after a fresh claim wins`, { timeout: CASE_TIMEOUT_MS, ...(skip ? { skip } : {}) }, (t) => stalledLease(subject, t, true));
    }
  }
}
