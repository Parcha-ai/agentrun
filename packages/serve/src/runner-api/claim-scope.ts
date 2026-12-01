// What a claim may reach of the store: one table, read by both ways a run's calls come in. A run's own process asks over
// its fd 4 channel (runner/run-child-host.ts), and the runner forwards those it may make; a runner in remote mode asks the
// server's runner API (routes.ts) for its own calls and its runs' alike, and the server checks them here again, against
// the claim the request's token proved. Every call is named here with what binds it to the claim (its run, its claim, its
// agent, an agent query); a call not here is refused, and every answer is data alone.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { browserHoldKey } from "../browser-hold.js";
import { waitEndedKey } from "../browser-wait-ended.js";
import { shadowRunId } from "../learn/audit.js";
import { ClaimRefused } from "../runner/loop-contract.js";
import type { Claim, JournalReads, Store } from "../store/store.js";
import { keptKeyOf } from "../workspace/computer-kept.js";

// ---------------------------------------------------------------------------------------------------------------------
// What crosses: data alone.

/** `value` as data: every function, symbol and class's method left out, so nothing the runner holds is handed by
 *  reference to the run's process unless a target hands it on purpose. */
export function dataOnly(value: unknown, seen = new Set<object>()): unknown {
  if (value === null || typeof value !== "object") return typeof value === "function" || typeof value === "symbol" ? undefined : value;
  if (ArrayBuffer.isView(value) || value instanceof Date || value instanceof RegExp || value instanceof ArrayBuffer) return value;
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => dataOnly(item, seen));
    if (value instanceof Map) return new Map([...value].map(([k, v]) => [dataOnly(k, seen), dataOnly(v, seen)]));
    if (value instanceof Set) return new Set([...value].map((v) => dataOnly(v, seen)));
    if (value instanceof Error) return Object.assign(new Error(value.message), { name: value.name });
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const member = (value as Record<string, unknown>)[key];
      if (typeof member === "function" || typeof member === "symbol") continue;
      Object.defineProperty(out, key, { value: dataOnly(member, seen), enumerable: true, writable: true, configurable: true });
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The store, as the run's process reads it: bound to the claim.

/** What the store target knows of the claim: its run and the run's agent and revision. */
export interface Bound {
  readonly claim: Claim;
  readonly agentId: string;
  readonly revisionId: string;
}

export type Check = (args: readonly unknown[], bound: Bound) => boolean;
const ownRun: Check = (args, bound) => args[0] === bound.claim.runId;
/** The claim's run, or its own audit's shadow run, whose spend its cap gates read beside it (learning-end.ts besideOf). */
const ownRunOrShadow: Check = (args, bound) => args[0] === bound.claim.runId || args[0] === shadowRunId(bound.claim.runId);
const ownAgent: Check = (args, bound) => args[0] === bound.agentId;
const ownClaim: Check = (args, bound) => {
  const claim = args[0] as Partial<Claim> | undefined;
  return claim?.runId === bound.claim.runId && claim.epoch === bound.claim.epoch;
};
const agentQuery: Check = (args, bound) => {
  const query = args[0] as { agentId?: unknown } | undefined;
  return typeof query === "object" && query !== null && query.agentId === bound.agentId;
};
const always: Check = () => true;

/** The settings a run's process may read, the server's own configuration its loop and tools read: its tool settings,
 *  its Archil settings (no credential), its MCP hosts and server names, its Claude-login mode and its approvers. */
const SHARED_SETTINGS: ReadonlySet<string> = new Set(["tool-settings", "archil", "mcp.private_oauth_hosts", "mcp.server_own", "claude_login", "approvers"]);

/** The rows of the claim's own run that its process writes, and removes, itself, each with its string fields (beside the
 *  claim's epoch): its browser's wait that ended (browser-wait-ended.ts) and its browser's take (browser-hold.ts), each
 *  the run's process's report of its own browser to the server's reads. No other row is its to write. */
const ownWrittenSettings = (bound: Bound): ReadonlyMap<string, readonly string[]> => new Map([
  [waitEndedKey(bound.claim.runId), ["at", "why"]],
  [browserHoldKey(bound.claim.runId), ["session", "at"]],
]);

/** The most one of those rows may take, as JSON bytes: a session's tag, a time and a timeline row's words fit many times
 *  over, and the server parses the row on every read of the run and every Screen poll. */
const OWN_ROW_MAX_BYTES = 4096;

/** The settings of the claim's own run and agent a run's process may read: its run's Archil disk, SDK record, kept
 *  computer, browser wait and browser take, and its agent's Archil disk. Every other row (another run's or agent's)
 *  is not its to read. */
const ownSettings = (bound: Bound): ReadonlySet<string> => new Set([
  `archil.run.${bound.claim.runId}`,
  `sdk-run:${bound.claim.runId}`,
  keptKeyOf(bound.claim.runId),
  ...ownWrittenSettings(bound).keys(),
  `archil.agent.${bound.agentId}`,
]);

/** Whether a run's process may read setting `key`. */
export const settingReadable = (key: unknown, bound: Bound): boolean => typeof key === "string" && (SHARED_SETTINGS.has(key) || ownSettings(bound).has(key));
const readableSetting: Check = (args, bound) => settingReadable(args[0], bound);
/** Whether a run's process may remove setting `key`: only its own run's browser rows (ownWrittenSettings), and only one no
 *  later claim wrote (removeOwnRow, which reads the row). */
const removableSetting: Check = (args, bound) => typeof args[0] === "string" && ownWrittenSettings(bound).has(args[0]);

/** The remove of one of the claim's own browser rows (removableSetting): a row a later claim of the run wrote stays, as
 *  a write takes only the claim's own epoch (writableSetting), so a claim still closing never clears the take or the
 *  ended wait of the claim that holds the run now. The row goes only while it is the one read (Settings.removeIf), so a
 *  later claim's write that lands between the read and the remove stays too. A key with no row is left as it is. */
async function removeOwnRow(settings: Pick<Store["settings"], "get" | "removeIf">, key: string, bound: Bound, log: (line: string) => void): Promise<void> {
  const row = await settings.get(key);
  if (row === undefined) return;
  const epoch = typeof row === "object" && row !== null ? (row as { epoch?: unknown }).epoch : undefined;
  if (typeof epoch === "number" && epoch > bound.claim.epoch) {
    log(`run ${bound.claim.runId}: its process asked the store for settings.remove of ${key}, which a later claim (epoch ${epoch}) wrote and a run's process may not remove`);
    throw new ClaimRefused("a run's process may not call the store's settings.remove of a row a later claim wrote");
  }
  await settings.removeIf(key, row);
}
/** Whether a run's process may write `value` to setting `key`: one of its own run's browser rows, with that row's fields
 *  alone, each a string, the claim's own epoch, and at most OWN_ROW_MAX_BYTES. A row with a later epoch would be kept by
 *  every clear of this claim (browser-hold.ts), so a later claim would read a take nobody holds. */
const writableSetting: Check = ([key, value], bound) => {
  const fields = typeof key === "string" ? ownWrittenSettings(bound).get(key) : undefined;
  if (!fields || typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return Object.keys(row).length === fields.length + 1 && row.epoch === bound.claim.epoch && fields.every((field) => typeof row[field] === "string")
    && Buffer.byteLength(JSON.stringify(row)) <= OWN_ROW_MAX_BYTES;
};

/** The store's methods a run's loop calls, each with what binds it to the claim. A method not here is refused, and the
 *  refusal is said on the runner's log. Reads of the claim's run, its launch, its commands and its agent's revisions;
 *  of what was spent beside it (its learning grades, its own audit's shadow run's row and launch, which its cap gates
 *  read; the replays it started on its own key are summed by its runner, Held.keyedBeside); of the agent's own runs (its
 *  learning reads its past runs); the server's settings its tools read and the claim's own rows (settingReadable).
 *  Writes only under the claim. */
const STORE_CALLS: ReadonlyMap<string, Check> = new Map<string, Check>([
  ["flush", always],
  ["runs.get", ownRunOrShadow],
  ["runs.launch", ownRunOrShadow],
  ["runs.list", agentQuery],
  ["runs.ofAgent", ownAgent],
  ["runs.update", ownClaim],
  ["runs.metrics", ownRun],
  ["runs.children", ownRun],
  ["commands", ownRun],
  ["answerOf", ownRun],
  ["take", ownClaim],
  ["retry", ownClaim],
  ["agents.get", ownAgent],
  ["agents.revision", always],
  ["agents.revisions", ownAgent],
  ["settings.get", readableSetting],
  ["settings.put", writableSetting],
  ["settings.remove", removableSetting],
  // Its rows filtered to the readable ones (storeCall).
  ["settings.all", always],
  ["mcp.pin", ownRun],
  ["readJournal", ownRun],
  ["learning.proposal", ownRun],
  ["learning.spentBeside", ownRun],
  ["learning.proposals", ownAgent],
  ["learning.list", ownAgent],
  ["learning.get", always],
  // Its agent's learning at a save (learning-seed.ts layLearningSeed): read only, its agent's alone.
  ["learning.itemsAt", ownAgent],
  ["computerLedger.book", ownClaim],
  ["computerLedger.list", ownRun],
  ["live.put", ownClaim],
]);

/** The claim's run at the claim's own epoch: a lapse the runner says of its own claim alone. */
const ownRunEpoch: Check = (args, bound) => args[0] === bound.claim.runId && args[1] === bound.claim.epoch;

/** The calls a runner in remote mode makes for a claim it holds, through the runner API: every call a run's own process
 *  may make (STORE_CALLS, which it forwards), and the runner's own few around a run, each bound the same way: the run's
 *  live view dropped at its end, the run's workspace, and the lapse of its own claim said on its attempt. */
export const RUNNER_CALLS: ReadonlyMap<string, Check> = new Map<string, Check>([
  ...STORE_CALLS,
  ["live.drop", ownClaim],
  ["runs.workspace", ownRun],
  ["runAttempts.lapsed", ownRunEpoch],
]);

/** After a call: an answer that names another agent is refused (a revision is read by its id alone). */
const answerBound = (method: string, answer: unknown, bound: Bound): boolean => {
  if (method !== "agents.revision" || answer === undefined || answer === null) return true;
  return (answer as { agentId?: unknown }).agentId === bound.agentId;
};

/** The store target: a call of `method` (`a.b`) with `args`, bound to the claim, if `table` (a run's process's calls, by
 *  default) names it with a check its arguments pass. */
export async function storeCall(store: object, method: string, args: unknown[], bound: Bound, log: (line: string) => void, table: ReadonlyMap<string, Check> = STORE_CALLS): Promise<unknown> {
  const check = table.get(method);
  if (!check || !check(args, bound)) {
    log(`run ${bound.claim.runId}: its process asked the store for ${method}, which a run's process may not`);
    throw new ClaimRefused(`a run's process may not call the store's ${method}${check ? " of another run or agent" : ""}`);
  }
  if (method === "readJournal") return journalRead(store as Store, args);
  if (method === "settings.remove") return removeOwnRow((store as Store).settings, args[0] as string, bound, log);
  const path = method.split(".");
  let target: unknown = store;
  for (const part of path.slice(0, -1)) target = (target as Record<string, unknown>)[part];
  const fn = (target as Record<string, unknown> | undefined)?.[path.at(-1)!];
  if (typeof fn !== "function") throw new ClaimRefused(`the store has no ${method}`);
  const answer = await (fn as (...a: unknown[]) => unknown).apply(target, args);
  if (!answerBound(method, answer, bound)) {
    log(`run ${bound.claim.runId}: its process asked for another agent's revision`);
    throw new ClaimRefused("a run's process may read only its own agent's revisions");
  }
  if (method === "settings.all") return dataOnly((answer as readonly { key: unknown }[]).filter((row) => settingReadable(row.key, bound)));
  return dataOnly(answer);
}

/** One read of the run's own journal (Store.readJournal of the claim's run, checked above), as the run's process asks
 *  it: `[runId, read, args]`. Store.readJournal is synchronous, so the process's reader (run-child.ts readerOf) is its
 *  own, each read of it one call here, on a reader opened for it and closed after. */
export async function journalRead(store: Store, args: readonly unknown[]): Promise<unknown> {
  const [runId, read, rest] = args;
  if (typeof runId !== "string" || !Array.isArray(rest)) throw new ClaimRefused("a run's process reads its journal by a run, a read and its arguments");
  const reads = store.readJournal(runId);
  try {
    return await readOf(reads, read, rest);
  } finally {
    await reads.close(BACKGROUND_CONTEXT);
  }
}

/** One of a journal's reads, `method` with the arguments the run's process passed (it passes no context: the read is made
 *  with the runner's own), its answer data alone. Anything but a read is refused. */
export async function readOf(reads: JournalReads, method: unknown, args: readonly unknown[]): Promise<unknown> {
  switch (method) {
    case "conversation":
    case "task":
    case "submission":
      return dataOnly(await (reads[method] as (id: unknown, context: unknown) => Promise<unknown>)(args[0], BACKGROUND_CONTEXT));
    case "entry":
      return dataOnly(args.length >= 2 ? await reads.entry(args[0] as never, args[1] as never, BACKGROUND_CONTEXT) : await reads.entry(args[0] as never, BACKGROUND_CONTEXT));
    case "findLatestHeadMarker":
      return dataOnly(await reads.findLatestHeadMarker(args[0] as never, args[1] as never, BACKGROUND_CONTEXT));
    case "scanConversations":
    case "scanEntries":
    case "scanTasks":
    case "scanSubmissions":
    case "scanDocuments":
      return dataOnly(await (reads[method] as (q: unknown, l: unknown, c: unknown, x: unknown) => Promise<unknown>)(args[0], args[1], args[2], BACKGROUND_CONTEXT));
    case "submissionByRequest":
      return dataOnly(await reads.submissionByRequest(args[0] as never, args[1] as never, BACKGROUND_CONTEXT));
    case "findDocument":
    case "document":
      return dataOnly(await (reads[method] as (a: unknown, b: unknown, c: unknown) => Promise<unknown>)(args[0], args[1], BACKGROUND_CONTEXT));
    case "commitsAfter":
      return dataOnly(await reads.commitsAfter(args[0] as never, args[1] as never, BACKGROUND_CONTEXT));
    default:
      throw new ClaimRefused(`a run's journal has no read ${String(method)}`);
  }
}
