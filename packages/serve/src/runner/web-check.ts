import { webResultGuardFrom } from "../env-switch.js";
import { connectorResultCheckOf } from "../learning-judge.js";
import type { AdapterSpecDeps } from "./adapter-run-spec.js";

/** A child always carries the runner's decision, including an explicit undefined for a disabled check. */
export async function webCheckFor(deps: Pick<AdapterSpecDeps, "env" | "resultCheck" | "store" | "data">) {
  if (webResultGuardFrom(deps.env ?? {}) === "off") return undefined;
  if ("resultCheck" in deps) return deps.resultCheck;
  return connectorResultCheckOf(deps.store.settings, deps.data);
}
