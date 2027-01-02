// GET /runs/rest (runsrest/1): whether runs are at rest, up to `maxIds` in one call, so a host need not read each run
// whole. An item holds six of the run's fields, each with the meaning it has in GET /runs/{id}, read from the rows and
// the run's kept list item. A field this read can't tell is null and named in `not_known`, and the caller reads that run
// whole: a value is never guessed, and a failed store read is never answered as null, false or no. No view, Timeline or
// list item is built here, and the journal is read only for the notes on a folder copy that did not land.
//
// A run's fields are of one moment, read in one store snapshot. Its team is read once for all the runs, after the last
// field of the last of them, so a run whose row or newest message moved since its snapshot answers nothing.
//
// The call holds one of the places of ended runs' builds (ended-builds.ts) all along, reads one run after another, lets
// the event loop go on between two runs and between two pages of a scan, and stops reading at `budgetMs`. A call whose time
// ran out before it asked after its first run, as one that waited long for its place, is refused as one that got none.
import type { Context } from "@earendil-works/chord/context";
import { runComputerRead } from "./computer-held-routes.js";
import { filesMayBeMissing } from "./earlier-run.js";
import { readsFull } from "./ended-builds.js";
import { ApiError, invalid } from "./errors.js";
import { launchOf } from "./handed-values.js";
import { logLine } from "./print.js";
import { errorKindOf } from "./read-ahead.js";
import { COMPUTER_UNAVAILABLE_CODE } from "./computer-lost.js";
import { errorOfRow } from "./run-failure.js";
import { isRunStatus } from "./run-status.js";
import { teamsOf } from "./run-team-view.js";
import { type RunFacts, type RunView, type State, type Status, statusOf } from "./run-view.js";
import { runReadState } from "./store-reads/runs.js";
import { currentListing, notExportableOf, type PageCut, settledStatusOf } from "./store-view.js";
import { type Command, FINAL_STATES, type KeptListing, lastMessageId, type RunRow, type Store, StoreLaunchMissing } from "./store/store.js";
import { ID, isObject } from "./validate.js";
import { missedCopy } from "./workspace/command-watch.js";

/** The bounds in force (a test sets others): the most ids of one call, the time it reads runs for, counted from its
 *  start, and the clock that time is counted on. */
export const runsRest = { maxIds: 50, budgetMs: 10_000, now: (): number => performance.now() };

const FIELDS = ["status", "state", "team", "computer", "not_exportable", "folder_sync_failed"] as const;
type Field = (typeof FIELDS)[number];

type Team = { readonly lead: string | null; readonly workers: number | null };
type Computer = { readonly kind: string; readonly provider: string; readonly state: string; readonly existing: boolean };
type Known = {
  status: Status | null; state: State | null; team: Team | null; computer: Computer | null;
  not_exportable: string | null; folder_sync_failed: boolean | null; not_known: Field[];
};
export type RunRest = { run_id: string; found: "deleted" | "no" } | ({ run_id: string; found: "yes" | "not_known" } & Known);

const nothing = (): Known => ({ status: null, state: null, team: null, computer: null, not_exportable: null, folder_sync_failed: null, not_known: [] });
const unread = (run_id: string, found: "yes" | "not_known"): RunRest => ({ run_id, found, ...nothing(), not_known: [...FIELDS] });

/** The ids a call asks for: `run`, 1 to `maxIds` times, each once, and nothing else. */
export function restIdsOf(url: URL): string[] {
  const other = [...url.searchParams.keys()].find((key) => key !== "run");
  if (other !== undefined) throw invalid([{ field: other, reason: "unknown_field", message: "This read takes `run` alone, once for each run." }]);
  const ids = url.searchParams.getAll("run");
  const refuse = (reason: string, message: string) => invalid([{ field: "run", reason, message }]);
  if (ids.length === 0) throw refuse("missing", "Name at least one run: run=<id>.");
  if (ids.length > runsRest.maxIds) throw refuse("too_many", `Name at most ${runsRest.maxIds} runs in one call.`);
  if (ids.some((id) => id === "")) throw refuse("invalid", "Each `run` is a run's id.");
  if (new Set(ids).size !== ids.length) throw refuse("duplicate", "Name each run once.");
  return ids;
}

/** `store`, which counts each read that failed in `failures`, one that its reader catches too: some of the shared rules
 *  read a failed store as "none", which this read must never answer. A run with no launch row is no failure. */
function watched(store: Store): { readonly store: Store; failures(): number } {
  let failures = 0;
  const failed = (error: unknown): never => {
    if (!(error instanceof StoreLaunchMissing)) failures++;
    throw error;
  };
  const wrap = <T extends object>(target: T): T => new Proxy(target, {
    get(of, name) {
      const value = Reflect.get(of, name, of) as unknown;
      // What readers keep things by is the store's own object.
      if (name === "origin") return value;
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          let answer: unknown;
          try {
            answer = Reflect.apply(value, of, args);
          } catch (error) {
            return failed(error);
          }
          return answer instanceof Promise ? answer.catch(failed) : answer;
        };
      }
      return value !== null && typeof value === "object" ? wrap(value) : value;
    },
  });
  return { store: wrap(store), failures: () => failures };
}

/** A field this read can't tell (its name goes to `not_known`), though nothing failed. */
class CantTell extends Error {}

const NO_FACTS: RunFacts = { budgetWaiting: () => false, paused: () => false, browserAsk: () => undefined };

/** A command that waits for the run's runner and carries a person's words, or opens a turn. */
const waits = (command: Command): boolean =>
  command.takenAt === null && command.refused === null &&
  (command.kind === "steer" || command.kind === "raise" || (command.kind === "deny" && isObject(command.body) && command.body.by === "message"));

/** The status of run `row` where its row settles it (statusOf over the row and its commands), else undefined: a run that
 *  is not over, is held, has a message waiting, or whose status its journal says. */
async function settledByRow(store: Store, row: RunRow, commands: readonly Command[]): Promise<{ status: Status; state: State } | undefined> {
  if (!FINAL_STATES.includes(row.state) || (row.runner !== null && row.claimedUntil !== null && row.claimedUntil >= Date.now()) || commands.some(waits)) return undefined;
  const kind = (await store.agents.revision(row.revisionId))?.kind === "workflow" ? "workflow" : "agentic";
  const settled = settledStatusOf(runReadState(row, kind));
  if (settled !== undefined) return statusOf({ outcome: settled } as RunView, NO_FACTS);
  // A person's stop of an agentic run: it stands where it was stopped, unless a cancel of it is on its way.
  const launch = await launchOf(store, row.id);
  if (!launch || launch.pane !== undefined || launch.mediaProgram) return undefined;
  const cancelled = commands.some((command) => command.kind === "cancel" && command.refused === null);
  return statusOf({ kind: "agentic", submitted: 0, rows: [], meta: { stop_ended: true, stopped_after: 0 }, ...(cancelled ? { finishing: "cancelled" as const } : {}) } as unknown as RunView, NO_FACTS);
}

/** What the run's row and newest message read as: a run that moved reads otherwise. A renewed claim is no move. */
const momentOfRows = ({ claimedUntil: _, ...row }: RunRow, commands: readonly Command[]): string => JSON.stringify([row, lastMessageId(commands) ?? null]);

/** The run's `computer`, by the run read's own rules (runComputerRead). `status`: undefined when this read can't tell it,
 *  which leaves only a run with no computer told. `listed`: the run's current list item, which has the run's error. */
async function computerOf(store: Store, context: Context, row: RunRow, status: Status | undefined, listed: KeptListing | undefined): Promise<Computer | null> {
  // A failed run reads `failed` where its computer could not be had: its list item says so, else its row may.
  let error: { code: string; message: string } | undefined;
  let errorUnknown = false;
  if (status === "failed") {
    if (listed) error = isObject(listed.item.error) ? { code: String(listed.item.error.code), message: "" } : undefined;
    else errorUnknown = errorOfRow(row.summary).code === COMPUTER_UNAVAILABLE_CODE;
  }
  const entries = () => Promise.reject(new CantTell());
  const { computer } = await runComputerRead(store, row.id, { status: status ?? "working", ...(error ? { error } : {}) }, { context, entries });
  if (!computer) return null;
  if (status === undefined || errorUnknown) throw new CantTell();
  const { kind, provider, state, existing } = computer as { kind: string; provider: string; state: string; existing?: boolean };
  return { kind, provider, state, existing: existing === true };
}

export interface RunRestDeps {
  readonly store: Store;
  readonly context: Context;
  /** What a list covers its items by now (store-view.ts pageCut). */
  page(): PageCut;
  /** Whether run `id` is outside the request's workspace, as GET /runs/{id} asks it. */
  runOutOfScope(id: string): Promise<boolean>;
  /** Runs lead teams here (AGENTRUN_RUN_TEAMS). */
  readonly teams: boolean;
  readonly log: ((line: string) => void) | undefined;
}

export function runRestReads({ store, context, page, runOutOfScope, teams, log }: RunRestDeps) {
  const say = (run: string, field: string, error: unknown) => {
    if (!(error instanceof CantTell)) log?.(logLine("runs_rest_unread", { run, field, why: errorKindOf(error), level: "warn" }));
  };
  /** Lets the event loop go on. */
  const goOn = () => new Promise<void>((resolve) => setImmediate(resolve));
  /** Ends a call its caller has left, which gives its place back. */
  const stillAsked = (signal: AbortSignal | undefined): void => {
    if (signal?.aborted) throw new ApiError("unavailable", "The client closed this request before it was answered.");
  };

  /** Whether run `id` is there for this caller, as GET /runs/{id} decides it: its row's `found`. */
  const foundOf = async (id: string): Promise<"yes" | "deleted" | "no"> => {
    if (!ID.test(id) || (await runOutOfScope(id))) return "no";
    const row = await store.runs.get(id);
    return !row ? "no" : row.purgedAt !== null ? "deleted" : "yes";
  };

  /** One run in `snapshot`: its item without its team, and what its rows read as then. */
  async function readIn(snapshot: Store, id: string, covering: PageCut, until: number, signal: AbortSignal | undefined): Promise<{ item: RunRest; moment?: string; labels?: RunRow["labels"] }> {
    const reads = watched(snapshot);
    const known = nothing();
    const unknown = (...fields: Field[]) => void known.not_known.push(...fields.filter((field) => !known.not_known.includes(field)));
    /** `read`'s answer; `fields` not known, and undefined, when it or any store read in it failed. */
    const tried = async <T>(fields: Field[], read: () => Promise<T>, said: string = fields[0]!): Promise<{ value: T } | undefined> => {
      const before = reads.failures();
      try {
        const value = await read();
        if (reads.failures() === before) return { value };
        say(id, said, new Error("a store read failed"));
      } catch (error) {
        say(id, said, error);
      }
      unknown(...fields);
      return undefined;
    };

    const got = await tried([...FIELDS], () => reads.store.runs.get(id));
    if (!got) return { item: { run_id: id, found: "yes", ...known } };
    const row = got.value;
    // Gone or purged since the call found it.
    if (!row || row.purgedAt !== null) return { item: { run_id: id, found: row ? "deleted" : "no" } };
    const commands = (await tried(["status", "state"], () => reads.store.commands(id, 0)))?.value;
    const listed = (await tried([], async () => {
      const [read] = await reads.store.runs.listings([id]);
      return read && currentListing(read, covering);
    }, "listing"))?.value;

    const stands = commands && (await tried(["status", "state"], async () => {
      const settled = await settledByRow(reads.store, row, commands);
      if (settled) return settled;
      const { status, state } = listed?.item ?? {};
      if (typeof status !== "string" || !isRunStatus(status) || typeof state !== "string") throw new CantTell();
      return { status, state: state as State };
    }))?.value;
    if (stands) Object.assign(known, stands);

    const computer = await tried(["computer"], () => computerOf(reads.store, context, row, stands?.status, listed));
    if (computer) known.computer = computer.value;

    const holds = await tried(["not_exportable"], async () => notExportableOf(reads.store, id, row.labels, await launchOf(reads.store, id)));
    if (holds) known.not_exportable = holds.value ?? null;

    const folder = await tried(["folder_sync_failed"], async () => {
      const inTime = async () => {
        await goOn();
        if (signal?.aborted || runsRest.now() >= until) throw new CantTell();
      };
      if (await filesMayBeMissing(reads.store, id, inTime)) return true;
      // The kept mark of a command's missed copy, which the run read shows of a completed run alone.
      if (!(await launchOf(reads.store, id))?.commandSeconds || !(await missedCopy(reads.store, id))) return false;
      if (!stands) throw new CantTell();
      return stands.status === "completed";
    });
    if (folder) known.folder_sync_failed = folder.value;

    return { item: { run_id: id, found: "yes", ...known }, ...(commands ? { moment: momentOfRows(row, commands) } : {}), labels: row.labels };
  }

  /** The teams of `runs`, and each run whose rows moved since it was read, or can't be read again, answers nothing. */
  async function withTeams(items: RunRest[], runs: readonly { at: number; id: string; moment?: string; labels?: RunRow["labels"] }[]): Promise<void> {
    if (!teams || runs.length === 0) return;
    const shown = await teamsOf(store, runs.map(({ id, labels }) => ({ run_id: id, labels })), { waiting: false }).catch((error: unknown) => void say(runs[0]!.id, "team", error));
    for (const { at, id, moment } of runs) {
      const item = items[at] as Extract<RunRest, Known>;
      const still = await Promise.all([store.runs.get(id), store.commands(id, 0)])
        .then(([row, commands]) => row !== undefined && moment === momentOfRows(row, commands), (error: unknown) => void say(id, "team", error));
      if (!still) items[at] = unread(id, "yes");
      else if (!shown) items[at] = { ...item, not_known: [...FIELDS].filter((field) => field === "team" || item.not_known.includes(field)) };
      else {
        const team = shown.get(id)?.team;
        items[at] = { ...item, team: team ? { lead: team.lead ?? null, workers: team.workers ?? null } : null };
      }
    }
  }

  /** The request's own check of the runs it names, outside the line, whose build keeps its own too. `look` asks it, before
   *  the line and again after a wait, from the request; `cover` puts over the build's answer each run a look refused, or
   *  couldn't tell. */
  function sightOf(ids: readonly string[]) {
    const refused = new Map<string, RunRest>();
    return {
      async look(): Promise<void> {
        for (const id of ids) {
          try {
            if (!ID.test(id) || (await runOutOfScope(id))) refused.set(id, { run_id: id, found: "no" });
          } catch (error) {
            say(id, "found", error);
            refused.set(id, unread(id, "not_known"));
          }
        }
      },
      cover: ({ runs }: { runs: RunRest[] }): { runs: RunRest[] } => ({ runs: runs.map((item) => refused.get(item.run_id) ?? item) }),
    };
  }

  /** The answer for `ids`, reading runs until `until` (runsRest.now's clock). `signal`: its caller has left. */
  async function read(ids: readonly string[], until: number, signal?: AbortSignal): Promise<{ runs: RunRest[] }> {
    const items: RunRest[] = ids.map((id) => unread(id, "not_known"));
    // Whether each run is there comes first: cheap, so a run the time does not reach still says it.
    for (const [at, id] of ids.entries()) {
      if (runsRest.now() >= until) {
        // Nothing asked yet: an answer of unknowns would send its caller to read every run whole.
        if (at === 0) throw readsFull();
        break;
      }
      try {
        const found = await foundOf(id);
        items[at] = found === "yes" ? unread(id, found) : { run_id: id, found };
      } catch (error) {
        say(id, "found", error);
      }
    }
    const asked: { at: number; id: string; moment?: string; labels?: RunRow["labels"] }[] = [];
    const covering = page();
    for (const [at, id] of ids.entries()) {
      if (items[at]!.found !== "yes") continue;
      await goOn();
      stillAsked(signal);
      if (runsRest.now() >= until) break;
      try {
        const { item, ...rows } = await store.snapshot((snapshot) => readIn(snapshot, id, covering, until, signal));
        items[at] = item;
        if (item.found === "yes") asked.push({ at, id, ...rows });
      } catch (error) {
        say(id, "snapshot", error);
      }
    }
    await withTeams(items, asked);
    return { runs: items };
  }

  return { read, sightOf };
}
