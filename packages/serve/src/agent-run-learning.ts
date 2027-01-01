// An agent's learning settings as every agent-level reader takes them: the newer of its newest run that asked to learn
// (its launch's `learning.settings`, RunCreate `learning: {settings}`) and its current revision (its definition's
// `learning`). A revision saved after that run started wins (one saying `learning: false`, or none, reads as not
// learning); a run that asks after that save wins again. One rule, read here alone: the agent view's pending count, the
// promotions and loop reads, an owner's replay and an audit's hold. So an agent whose revision has no learning never reads
// empty while a run of it learns. A run's own loop reads its own launch first (learning-setting.ts runLearningOf); this is
// the agent's.
//
// Each run that asked is named in a settings key of its own (`agent.run_learning.<agent id>.<run id>`: `{run, at}`, the
// run's id and the time its start named it), written before its run is made (runs-over-store.ts startRun): a write that
// fails refuses the start, nothing made. A start writes its own key alone and reads no other name and no other run, so
// starts of one agent never contend, however many asking runs it has or starts at once. A start that makes no run removes
// its own key; a run's purge removes its key (agent-delete.ts purgeRun, unnameRun); an agent's purge removes every key it
// owns (forgetRunLearning). A reader lists the agent's keys and takes the newest named run that is there (its launch
// reads), so a name whose run was never made (a server stopped between a start's name and its create) or whose take-out
// failed is passed over for the one before it. The keys grow with the agent's asking runs that are there, with no cap: a
// cap would drop an older run that is there, which is read again once the newer ones are purged.
//
// Agent ids may hold dots and a run id never does, so a key is the agent's only when what follows the agent's prefix is a
// whole run id: agent `a` never reads or removes agent `a.b`'s names.
import { type LearningLoop, runLearningOf } from "./learning-setting.js";
import { readLaunchBody } from "./run-launch.js";
import type { Settings, Store } from "./store/store.js";
import { isObject } from "./validate.js";

/** A run id a name's key ends in: no dot, so what follows an agent's prefix names one run of that agent alone. */
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** The prefix of every key naming agent `agentId`'s runs that asked to learn (a key under it is the agent's only when the
 *  rest is a whole run id: namesOf). */
const prefixOf = (agentId: string): string => `agent.run_learning.${agentId}.`;

/** The settings key naming run `runId` among agent `agentId`'s runs that asked to learn; undefined for an id no start
 *  makes (a dot, or a character outside a run id's). */
export const agentRunLearningKey = (agentId: string, runId: string): string | undefined => (RUN_ID.test(runId) ? `${prefixOf(agentId)}${runId}` : undefined);

type Asked = { readonly run: string; readonly at: number };
type Named = Asked & { readonly key: string };
/** Newest first: the later time, a tie to the greater run id. */
const newerFirst = (a: Asked, b: Asked): number => b.at - a.at || (a.run < b.run ? 1 : a.run > b.run ? -1 : 0);

/** The names agent `agentId` holds, newest first, each with its key: every key under its prefix whose rest is a whole run
 *  id, its time read from its value. Throws when the keys can't be listed. */
async function namesOf(settings: Pick<Settings, "all">, agentId: string): Promise<Named[]> {
  const prefix = prefixOf(agentId);
  const named: Named[] = [];
  for (const row of await settings.all({ prefix })) {
    const run = row.key.slice(prefix.length);
    if (RUN_ID.test(run) && isObject(row.value) && typeof row.value.at === "number") named.push({ key: row.key, run, at: row.value.at });
  }
  return named.sort(newerFirst);
}

/** Agent `agentId`'s runs that asked to learn as named (`{run, at}`), newest first. Throws when the keys can't be listed. */
export const runLearningNamesOf = async (settings: Pick<Settings, "all">, agentId: string): Promise<Asked[]> => (await namesOf(settings, agentId)).map(({ run, at }) => ({ run, at }));

/** The settings run `runId`'s start asked to learn with (its launch's `learning.settings`); undefined when it asked none,
 *  or no run of that id is there (never made, or purged), or its launch can't be read. */
const settingsOfRun = (store: { readonly runs: Pick<Store["runs"], "launch"> }, runId: string): Promise<LearningLoop | undefined> =>
  Promise.resolve().then(() => store.runs.launch(runId)).then((one) => readLaunchBody(one.body)?.learning?.settings, () => undefined);

/** A run named among its agent's runs that asked; `undo` removes its own name (its start failed: no run of that id was
 *  made). */
export type RunLearningNamed = { readonly undo: () => Promise<void> };

/** Names run `runId` (its start at `at`, ms) among agent `agentId`'s runs that asked to learn, before it is made: one put
 *  of its own key, no other name or run read. Throws when the key can't be written, or the id can't end a key: its start
 *  is refused before anything is made. */
export async function noteRunLearning(store: { readonly settings: Pick<Settings, "put" | "remove"> }, agentId: string, runId: string, at: number): Promise<RunLearningNamed> {
  const { settings } = store;
  const key = agentRunLearningKey(agentId, runId);
  if (key === undefined) throw new Error(`The run ${runId}'s learning settings could not be named for its agent ${agentId}: a run id holds letters, digits, "_" and "-" alone.`);
  await settings.put(key, { run: runId, at });
  return { undo: () => settings.remove(key) };
}

/** Removes run `runId`'s name among agent `agentId`'s, as its purge does once its rows are gone (agent-delete.ts
 *  purgeRun); a run never named is left as it is. Throws when the key can't be removed. */
export async function unnameRun(settings: Pick<Settings, "remove">, agentId: string, runId: string): Promise<void> {
  const key = agentRunLearningKey(agentId, runId);
  if (key !== undefined) await settings.remove(key);
}

/** Removes every name agent `agentId` holds, as its purge does (server.ts forgetAgent); another agent's whose id is this
 *  one's and more (`a.b` of `a`) is left as it is. Throws when the keys can't be listed or removed. */
export async function forgetRunLearning(settings: Pick<Settings, "all" | "remove">, agentId: string): Promise<void> {
  for (const { key } of await namesOf(settings, agentId)) await settings.remove(key);
}

type SaveTime = number | (() => Promise<number | undefined>);

/** The settings agent `agentId`'s newest named run that is there started with (its launch's `learning.settings`), when it
 *  was named no earlier than `savedAt` (its current revision's save, ms; a revision saved later wins); undefined when
 *  none asked, a later revision wins, or its names can't be listed. */
export async function askedLearningOf(store: Pick<Store, "settings" | "runs">, agentId: string, saveTime?: SaveTime): Promise<LearningLoop | undefined> {
  const named = await Promise.resolve().then(() => namesOf(store.settings, agentId)).catch((): Named[] => []);
  const savedAt = typeof saveTime === "function" ? await saveTime() : saveTime;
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
 *  at the current revision's save, read after the names so a late name cannot outrank a newer save). */
export async function learningOfAgentNow(store: Pick<Store, "settings" | "runs">, agentId: string, revision: { readonly body: unknown; readonly createdAt: number } | null | undefined, savedAt: SaveTime | undefined = revision?.createdAt): Promise<unknown> {
  const settings = await askedLearningOf(store, agentId, savedAt);
  return runLearningOf(settings ? { learning: { settings } } : undefined, revision?.body);
}
