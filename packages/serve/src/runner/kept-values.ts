// A value a run is handed while it works (its operator's GitHub token), kept sealed with what its launch handed it before
// anything of the run holds it. A server's cut of a run reads the launch (run-cut.ts runCutValues), and so does the count
// at the run's end (run-census.ts runCensus), which the end then erases: a value kept here is cut from the run's files as
// one it was launched with is. It is kept as `retired` (store/seal.ts RunLaunchSecrets): cut, and never used, so no
// command, program or later claim is handed it from there.
import { RETIRED_MAX } from "../handed-values.js";
import { openRunLaunch, sealRunLaunch } from "../store/seal.js";
import type { Store } from "../store/store.js";
import { launchSecrets } from "./store-secrets.js";

export type KeepDeps = { readonly store: { readonly runs?: Pick<Store["runs"], "keepSealed" | "get"> }; readonly sealKey?: Buffer | undefined };

/** The writes under way, by run: a run's end waits for them before it counts its files (keptValuesSettled), since an end
 *  whose launch changed after its count writes none. */
const underWay = new Map<string, Set<Promise<unknown>>>();

/** Why a value is not kept. */
export type Unkept = "this runner has no seal key" | "the claim is lost" | "the run's launch secrets do not open" | "the store failed";

/** Keeps `value` with claim `claim`'s run's launch secrets. Undefined once it is kept, else why it is not, and then nobody
 *  may be handed it. Past the most values a launch keeps (RETIRED_MAX) the launch says so instead (`lost`), as a message
 *  past it does: the run works on, and its files are withheld. Never throws. */
export function keepValue(deps: KeepDeps, claim: { readonly runId: string; readonly epoch: number }, value: string): Promise<Unkept | undefined> {
  const { store, sealKey } = deps;
  const { runId, epoch } = claim;
  if (!sealKey || !store.runs) return Promise.resolve("this runner has no seal key");
  // A write refused with nothing said here was refused by its fence.
  let why: Unkept = "the claim is lost";
  const next = (held: Uint8Array | null): Uint8Array | null | undefined => {
    const secrets = openRunLaunch(sealKey, runId, held);
    if (!secrets) return void (why = "the run's launch secrets do not open");
    if (secrets.lost || launchSecrets(JSON.stringify(secrets)).includes(value)) return held;
    const retired = [...(secrets.retired ?? []), value];
    return sealRunLaunch(sealKey, runId, { ...secrets, ...(retired.length > RETIRED_MAX ? { lost: true as const } : { retired }) });
  };
  const write = store.runs.keepSealed(runId, next, epoch).then((kept) => (kept ? undefined : why), (): Unkept => "the store failed");
  const writes = underWay.get(runId) ?? new Set();
  underWay.set(runId, writes.add(write));
  return write.finally(() => {
    writes.delete(write);
    if (!writes.size && underWay.get(runId) === writes) underWay.delete(runId);
  });
}

/** Resolves once every write of a value of run `runId` under way here has ended. */
export async function keptValuesSettled(runId: string): Promise<void> {
  await Promise.all(underWay.get(runId) ?? []);
}
