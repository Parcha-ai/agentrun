import { loadArchilSettings } from "../archil-settings.js";
import { KEY_TABLE, settingOptions, type KeyTable } from "../computer-keys.js";
import { computerOfPlace } from "../computer-setting.js";
import { ApiError } from "../errors.js";
import { keyReader, type KeyEnv } from "../key-meta.js";
import type { SourceSnapshot } from "../native/source-snapshot-types.js";
import { resolvePlace, type Place } from "../place.js";
import type { RunLaunch } from "../run-launch.js";
import type { AgenticBody } from "../store/agent-body.js";
import type { NewRevision, Store } from "../store/store.js";
import { withPaired } from "../workspace/attached-computers.js";
import { ArchilExecUnsupported } from "../workspace/archil-exec.js";
import { providerKeys, registryHere, resolveComputer, type KindRegistry } from "../workspace/resolve-computer.js";

/** A confirmed unsupported prerequisite is a refusal; an uncertain storage/exec outcome keeps its original error. */
export async function checkedSourcePreparation<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (error) {
    if (error instanceof ArchilExecUnsupported) throw new ApiError("agent_not_runnable", error.message,
      { details: { reason: "source_preparation_unsupported" } });
    throw error;
  }
}

/** Resolve the same current setting, credentials and mount as the claim, without starting a computer or command. */
export async function sourcePreparationMaterialization(
  store: Pick<Store, "settings" | "sealedKeys" | "pairedComputers">,
  revision: Pick<NewRevision, "kind" | "body">,
  snapshot: Pick<SourceSnapshot, "scope" | "project">,
  launch: Pick<RunLaunch, "place">,
  options: { readonly env: KeyEnv; readonly sealKey?: Buffer; readonly kinds: KindRegistry; readonly keyTable?: KeyTable },
): Promise<"sync" | undefined> {
  if (revision.kind !== "agentic" || snapshot.scope !== "setup" || snapshot.project.git !== null
    || !await loadArchilSettings(store, options.env)) return undefined;
  const body = revision.body as AgenticBody;
  const setting = body.computer ?? computerOfPlace(resolvePlace((body.place ?? launch.place) as Place | undefined, { mode: "runner" }));
  const keyOf = keyReader(store, options.sealKey, options.env);
  const kinds = await registryHere(withPaired(options.kinds, await store.pairedComputers.list()), keyOf,
    provider => settingOptions(provider, options.env, options.keyTable ?? KEY_TABLE));
  const resolved = await resolveComputer(setting, 2, kinds, {
    keysOf: providerKeys(kinds, keyOf), answers: async () => false,
    launch: async () => { throw new Error("Source readiness starts no computer."); },
  });
  if ("refused" in resolved) throw new ApiError("agent_not_runnable", resolved.refused);
  return resolved.folder === "sync" ? "sync" : undefined;
}
