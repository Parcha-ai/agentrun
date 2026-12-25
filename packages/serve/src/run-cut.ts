// A run's cut over the store: the ONE set of values everything served of a run is cut of (its view's words, its title,
// its Timeline's rows, its error), or `unreadable` when what the run was handed of its agent's browser sign-in can't be read back
// here, so nothing it said may be shown. The set is every secret this server never shows (serverSecrets: its own keys,
// the tool and model keys it keeps, trigger and source secrets), every sign-in pointer the run was handed, live or
// forgotten, read back by the hashes its row keeps, and what its caller handed it (its MCP credentials, its own model key
// and tool keys) while its launch holds them sealed (handed-values.ts launchValuesOf). Its end erases those, so from then
// its files are cut by its census instead (`census`, run-census.ts), which says where in each file they sat. And what
// the scrubber cuts of what a person said to the run (person-text.ts personSaid: its input, its title, every message
// after and an imported session's later ones), which no end erases. Read anew at each call: a key rotated or a seal key restored is honoured at once.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { handedValuesOf, launchRowOf, launchValuesOf } from "./handed-values.js";
import { keyRefusal, runKeyOf } from "./key-refusal.js";
import { MIN_SECRET } from "./redact/secrets.js";
import { censusDigest } from "./run-census.js";
import { ApiError } from "./errors.js";
import { ScrubFailed } from "./first-read.js";
import { importedTexts, passes, personSaid, personSaidBy, personScrubFailed, personTexts } from "./person-text.js";
import { journalEntries } from "./runner/journal-reader.js";
import { servedSince } from "./store-reads/journal.js";
import { type RunLaunch, readLaunchBody } from "./run-launch.js";
import { type SignInReader, shownOf } from "./run-view.js";
import { type RunRow, type Store } from "./store/store.js";

/** Run `runId`'s cut set: the values everything served of it is cut of (its view's words, its title, its Timeline's
 *  rows, its error, its files), and `censusDigest`, its launch's census's digest when an end erased what its caller
 *  handed it (the census is the one cut of its files that says where those sat, run-census.ts censusCut, read by the one
 *  read that cuts a file by it); or `unreadable` when what it was handed
 *  can't be read back here (a sign-in's pointer, handed-values.ts handedValuesOf; its launch's sealed part, which
 *  doesn't open under `sealKey`, launchValuesOf; a launch row that can't be read), so it is withheld. `known`: its row
 *  and launch, when the caller has read them. */
export async function runCutValues(deps: { serverSecrets: () => string[]; signIns?: SignInReader; sealKey: Buffer | undefined }, store: Pick<Store, "runs" | "commands" | "readJournal">, runId: string, known?: { readonly runRow: RunRow; readonly launch: RunLaunch | undefined }): Promise<RunCut> {
  // Taken before the person's words are read: a purge after it keeps nothing of what they held (person-text.ts).
  const since = servedSince(store as Store);
  const row = await launchRowOf(store, runId);
  if (row === "unreadable") return "unreadable";
  const runRow = known ? known.runRow : await store.runs.get(runId).catch(() => undefined);
  if (!runRow) return "unreadable";
  const handed = await handedValuesOf(deps, store, runId, { runRow, launch: known ? known.launch : row.body });
  if (handed === "unreadable") return "unreadable";
  const launch = launchValuesOf(deps.sealKey, runId, row.sealed);
  if (launch === "unreadable") return "unreadable";
  // A launch no end has counted yet (census null) has no census to cut its files by: the values cut them. Every other
  // census does, live or ended: an earlier turn's, which says where what that turn's caller handed sat; or a marker, or
  // text this build doesn't read, which says nothing, so the files are withheld (censusCut).
  const census = row.census ?? undefined;
  // What the person said to the run that the scrubber cuts (person-text.ts personSaid): held as any value is, so their
  // words and every echo of them are cut on every read.
  // Its launch's input and title never change once written and its messages are only added, so their count and last id
  // say whether its texts moved (person-text.ts personSaidBy): an unmoved run's texts are neither gathered nor digested.
  // An imported run's later person words are in its journal too, which its messages don't count: its journal is read
  // on every read and its texts are part of what the kept set is keyed by (personSaid), so a word that lands in its
  // journal alone is held on the next read, never only when its messages move.
  // A count of the person's words not made leaves them unknown, so the run is never served under a cut that misses them.
  // One refused for a reason that passes (person-text.ts passes: the first-read worker's deadline or failure, the scrub's
  // time budget) answers "read it again" (CutNotReadYet). One the scrubber failed (ScrubFailed: it can't load, a rule
  // threw) is said once (personScrubFailed) and the cut is unreadable: the run is withheld, and no client is told to retry
  // what won't pass on its own. Nothing is kept either way, so the next read counts again.
  const commands = await store.commands(runId, 0);
  let said: readonly string[];
  try {
    said = runRow.importedFrom
      ? await personSaid(store, runId, [...personTexts(row.body, commands), ...importedTexts(await journalEntries(store.readJournal(runId), BACKGROUND_CONTEXT))], since)
      : await personSaidBy(store, runId, `${row.body ? 1 : 0} ${commands.length} ${commands.at(-1)?.id ?? 0}`, () => personTexts(row.body, commands), since);
  } catch (error) {
    if (passes(error)) throw new CutNotReadYet();
    if (error instanceof ScrubFailed) {
      personScrubFailed(error);
      return "unreadable";
    }
    throw error;
  }
  return { values: [...deps.serverSecrets(), ...handed.refs.filter((ref) => ref.length >= MIN_SECRET), ...launch, ...said], ...(census !== undefined ? { censusDigest: censusDigest(census) } : {}) };
}

/** Whether what run `runId` was handed can't be read back here, so it is withheld whatever its person's words are
 *  (runCutValues' `unreadable`, told without counting those words). */
export async function handedUnreadable(deps: { serverSecrets: () => string[]; signIns?: SignInReader; sealKey: Buffer | undefined }, store: Pick<Store, "runs">, runId: string): Promise<boolean> {
  const row = await launchRowOf(store, runId);
  if (row === "unreadable") return true;
  const runRow = await store.runs.get(runId).catch(() => undefined);
  if (!runRow) return true;
  return (await handedValuesOf(deps, store, runId, { runRow, launch: row.body })) === "unreadable" || launchValuesOf(deps.sealKey, runId, row.sealed) === "unreadable";
}

/** How long a client waits before it reads a run whose cut was not read in time again (CutNotReadYet). */
export const CUT_RETRY_MS = 5_000;
/** A run's cut not read in time (runCutValues: a count of its person's words refused for a reason that passes): 503,
 *  retryable, with Retry-After. Nothing of the run is served uncut. Its view (store-view.ts) is served withheld
 *  instead to a start or a message, which answer with it; a reader that takes the run's result from it gets this. */
export class CutNotReadYet extends ApiError {
  constructor() {
    super("unavailable", "This run's cut of the secrets its person typed was not read in time, so nothing of it is served: read it again.", { retry_after_ms: CUT_RETRY_MS }, { "retry-after": String(CUT_RETRY_MS / 1000) });
  }
}

/** A run's cut (runCutValues): `censusDigest` names the census its files are cut by (run-census.ts censusDigest). */
export type RunCut = { values: string[]; censusDigest?: string } | "unreadable";

/** How many times `underCut` builds again against a cut that grew while it built, before it gives up and withholds. */
const CUT_TRIES = 5;

/** `build` against run `runId`'s cut, and the cut read again once it is built: `build` is made again, under the cut as it then
 *  stood, until the cut it ran under is the cut after it. The cut only grows (a value saved stays held), so a cut that is the
 *  same after a build holds every value saved before that build's reads, and what `build` rendered under it is cut of all
 *  of them. A cut that keeps growing past CUT_TRIES builds fails closed: `build` is made under `unreadable`, the run withheld. */
export async function underCut<T>(read: () => Promise<RunCut>, build: (cut: RunCut) => Promise<T>): Promise<T> {
  const same = (a: RunCut, b: RunCut) =>
    a === "unreadable" || b === "unreadable" ? a === b : a.censusDigest === b.censusDigest && new Set(a.values).size === new Set([...a.values, ...b.values]).size && new Set(b.values).size === new Set(a.values).size;
  let cut = await read();
  for (let tries = 1; ; tries++) {
    const built = await build(cut);
    const now = await read();
    if (same(cut, now)) return built;
    if (tries >= CUT_TRIES) return build("unreadable");
    cut = now;
  }
}

/** Run `runId`'s error words: how its error text reads wherever it is served (its view's error, its Timeline's error
 *  rows), main's errorWords: a refused key in plain words (key-refusal.ts keyRefusal, the key its harness's route sends
 *  by this server's settings and keys), else the text by the one rule (shownOf); `unreadable` when the run is withheld.
 *  A workflow's nodes run on their own tiers' models and its error doesn't say which failed, so its words are never
 *  turned to a key's (`workflow`). `keyEnv`: the environment the run's key is read from, with the keys a person saved. */
export async function runErrorWordsOf(
  deps: { serverSecrets: () => string[]; signIns?: SignInReader; sealKey: Buffer | undefined; keyEnv: () => NodeJS.ProcessEnv },
  store: Pick<Store, "runs" | "commands" | "readJournal">,
  runId: string,
  { workflow }: { workflow: boolean },
): Promise<((text: string) => string) | "unreadable"> {
  const cut = await runCutValues(deps, store, runId);
  if (cut === "unreadable") return "unreadable";
  const shown = shownOf(cut.values);
  if (workflow) return shown;
  const launch = await store.runs.launch(runId).then((row) => readLaunchBody(row.body), () => undefined);
  const key = runKeyOf(deps.keyEnv(), launch?.harness, launch?.model ? `${launch.model.provider}/${launch.model.modelId}` : undefined);
  return (text) => shown(keyRefusal(text, key, cut.values) ?? text);
}
