// An agent's learning settings as every agent-level reader takes them: the newer of its newest run that asked to learn
// (its launch's `learning.settings`, RunCreate `learning: {settings}`) and its current revision (its definition's
// `learning`). A revision saved after that run started wins (one saying `learning: false`, or none, reads as not
// learning); a run that asks after that save wins again. One rule, read here alone: the agent view's pending count, the
// promotions and loop reads, an owner's replay and an audit's hold. So an agent whose revision has no learning never reads
// empty while a run of it learns. A run's own loop reads its own launch first (learning-setting.ts runLearningOf); this is
// the agent's.
//
// The runs that asked are named in one settings row per agent (`agent.run_learning.<agent id>`: `{runs: [{run, at}]}`,
// each run's id and the time its start named it), each written before its run is made (runs-over-store.ts startRun): a
// write that fails refuses the start, nothing made. A reader takes the newest named run that is there (its launch reads),
// so a name whose run was never made, or was purged, is passed over for the one before it. Every start adds its own name
// and a start that makes no run takes back only its own, each a compare-and-set of the row, so starts that overlap never
// undo each other's (no name is ever put back from memory).
//
// The row names every asking run of the agent that is there, older ones too: once the newer ones are purged (DELETE
// /v2/runs/{id}), the newest left is read again. A run's purge takes its name out (agent-delete.ts purgeRun, unnameRun),
// and a start takes out any name whose run reads purged (that take-out failed). A start never takes out a name with no
// run: that run may be a start's still to be made, and a start that makes none takes its own back. So the row grows with
// the agent's asking runs that are there (plus a name a server stopped between a start's name and its create left), and
// it has no cap: a cap would drop an older run that is there.
import { type LearningLoop, runLearningOf } from "./learning-setting.js";
import { readLaunchBody } from "./run-launch.js";
import type { Settings, Store } from "./store/store.js";
import { isObject } from "./validate.js";

/** The settings row naming agent `agentId`'s runs that asked to learn. */
export const agentRunLearningKey = (agentId: string): string => `agent.run_learning.${agentId}`;

type Asked = { readonly run: string; readonly at: number };
const askedOf = (value: unknown): Asked | undefined => (isObject(value) && typeof value.run === "string" && typeof value.at === "number" ? { run: value.run, at: value.at } : undefined);
/** Newest first: the later time, a tie to the greater run id. */
const newerFirst = (a: Asked, b: Asked): number => b.at - a.at || (a.run < b.run ? 1 : a.run > b.run ? -1 : 0);
/** The names a row holds, newest first. */
const namedOf = (value: unknown): Asked[] => (isObject(value) && Array.isArray(value.runs) ? value.runs.map(askedOf).filter((one): one is Asked => one !== undefined) : []).sort(newerFirst);
const rowOf = (named: readonly Asked[]) => ({ runs: named.map(({ run, at }) => ({ run, at })) });

/** The settings run `runId`'s start asked to learn with (its launch's `learning.settings`); undefined when it asked none,
 *  or no run of that id is there (never made, or purged), or its launch can't be read. */
const settingsOfRun = (store: { readonly runs: Pick<Store["runs"], "launch"> }, runId: string): Promise<LearningLoop | undefined> =>
  Promise.resolve().then(() => store.runs.launch(runId)).then((one) => readLaunchBody(one.body)?.learning?.settings, () => undefined);

/** A run named among its agent's runs that asked; `undo` takes back its own name alone (its start failed: no run of that
 *  id was made), whatever other starts named meanwhile. */
export type RunLearningNamed = { readonly undo: () => Promise<void> };

/** Whether run `runId` reads purged (its tombstone); false when it is there, has no row, or can't be read. */
const purgedRun = (store: { readonly runs: Pick<Store["runs"], "get"> }, runId: string): Promise<boolean> =>
  Promise.resolve().then(() => store.runs.get(runId)).then((row) => row !== undefined && row.purgedAt !== null, () => false);

/** Names run `runId` (its start at `at`, ms) among agent `agentId`'s runs that asked to learn, before it is made: one
 *  compare-and-set of the row, retried while another start changes it. Every other name stays but a purged run's, which
 *  goes with it. Throws when the row can't be written: its start is refused before anything is made. */
export async function noteRunLearning(store: { readonly settings: Pick<Settings, "get" | "putIfAbsent" | "replaceIf" | "removeIf">; readonly runs: Pick<Store["runs"], "get"> }, agentId: string, runId: string, at: number): Promise<RunLearningNamed> {
  const { settings } = store;
  const key = agentRunLearningKey(agentId);
  const me: Asked = { run: runId, at };
  for (let tries = 0; tries < 20; tries++) {
    const was = await settings.get(key);
    const kept: Asked[] = [];
    for (const one of namedOf(was)) if (one.run !== runId && !(await purgedRun(store, one.run))) kept.push(one);
    const next = rowOf([...kept, me].sort(newerFirst));
    const written = was === undefined ? namedOf(await settings.putIfAbsent(key, next)).some((one) => one.run === runId) : await settings.replaceIf(key, was, next);
    if (written) return { undo: () => unname(settings, key, runId) };
  }
  throw new Error(`The run's learning settings could not be named for its agent ${agentId}: the row kept changing under 20 tries.`);
}

/** Takes run `runId`'s name out of agent `agentId`'s row, as its purge does once its rows are gone (agent-delete.ts
 *  purgeRun): every other name left as it is now, the row gone with the last name. Throws when the row can't be read or
 *  written. */
export const unnameRun = (settings: Pick<Settings, "get" | "replaceIf" | "removeIf">, agentId: string, runId: string): Promise<void> => unname(settings, agentRunLearningKey(agentId), runId);

/** Takes run `runId`'s name out of row `key`, every other name left as it is now; the row goes with the last name. A row
 *  that kept changing under 20 tries keeps it (a name whose run is not there never reads). */
async function unname(settings: Pick<Settings, "get" | "replaceIf" | "removeIf">, key: string, runId: string): Promise<void> {
  for (let tries = 0; tries < 20; tries++) {
    const was = await settings.get(key);
    const named = namedOf(was);
    if (!named.some((one) => one.run === runId)) return;
    const rest = named.filter((one) => one.run !== runId);
    if (await (rest.length ? settings.replaceIf(key, was, rowOf(rest)) : settings.removeIf(key, was))) return;
  }
}

/** The settings agent `agentId`'s newest named run that is there started with (its launch's `learning.settings`), when it
 *  was named no earlier than `savedAt` (its current revision's save, ms; a revision saved later wins); undefined when
 *  none asked, a later revision wins, or its row can't be read. */
export async function askedLearningOf(store: Pick<Store, "settings" | "runs">, agentId: string, savedAt?: number): Promise<LearningLoop | undefined> {
  const named = namedOf(await Promise.resolve().then(() => store.settings.get(agentRunLearningKey(agentId))).catch(() => undefined));
  for (const one of named) {
    if (savedAt !== undefined && savedAt > one.at) return undefined;
    const settings = await settingsOfRun(store, one.run);
    if (settings) return settings;
  }
  return undefined;
}

/** The `learning` agent `agentId`'s agent-level readers take: its newest run that asked to learn's settings when that
 *  run was named no earlier than `revision` was saved (askedLearningOf), else `revision`'s definition's `learning`.
 *  `savedAt`: the save time to compare with, when not `revision`'s own (the hold reads the served run's revision, compared
 *  at the agent's current one's save). */
export async function learningOfAgentNow(store: Pick<Store, "settings" | "runs">, agentId: string, revision: { readonly body: unknown; readonly createdAt: number } | null | undefined, savedAt = revision?.createdAt): Promise<unknown> {
  const settings = await askedLearningOf(store, agentId, savedAt);
  return runLearningOf(settings ? { learning: { settings } } : undefined, revision?.body);
}
