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
// undo each other's (no name is ever put back from memory). A name older than a run that is there never reads again, so
// a start drops those as it names itself, and a start older than such a run names nothing.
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

/** Names run `runId` (its start at `at`, ms) among agent `agentId`'s runs that asked to learn, before it is made: one
 *  compare-and-set of the row, retried while another start changes it. Names older than the newest named run that is
 *  there go with it (they never read again); a start older than that run names nothing. Throws when the row can't be
 *  written: its start is refused before anything is made. */
export async function noteRunLearning(store: { readonly settings: Pick<Settings, "get" | "putIfAbsent" | "replaceIf" | "removeIf">; readonly runs: Pick<Store["runs"], "launch"> }, agentId: string, runId: string, at: number): Promise<RunLearningNamed> {
  const { settings } = store;
  const key = agentRunLearningKey(agentId);
  const me: Asked = { run: runId, at };
  for (let tries = 0; tries < 20; tries++) {
    const was = await settings.get(key);
    const kept: Asked[] = [];
    let made: Asked | undefined;
    for (const one of namedOf(was)) {
      if (one.run === runId) continue;
      kept.push(one);
      if (await settingsOfRun(store, one.run)) {
        made = one;
        break;
      }
    }
    if (made && newerFirst(me, made) > 0) return { undo: async () => {} };
    const next = rowOf([...kept, me].sort(newerFirst));
    const written = was === undefined ? namedOf(await settings.putIfAbsent(key, next)).some((one) => one.run === runId) : await settings.replaceIf(key, was, next);
    if (written) return { undo: () => unname(settings, key, runId) };
  }
  throw new Error(`The run's learning settings could not be named for its agent ${agentId}: the row kept changing under 20 tries.`);
}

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
