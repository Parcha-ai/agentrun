import { PROVIDERS } from "@parcha/agentrun-computer";

// A workspace may rent only the operator's explicitly enabled cloud computers. Freeze the policy at boot.
// Readiness, the requested size and other capabilities are checked separately, using the same registry.
export function workspaceHeldProviders(value: string | undefined): (kind: string, provider: string) => boolean {
  const allowed = new Map<string, Set<string>>();
  if (value) for (const group of value.split(";")) {
    const invalid = new Error("AGENTRUN_WORKSPACE_HELD_PROVIDERS expects distinct kind:provider,provider groups separated by ; using supported cloud providers.");
    const [kind, ids, extra] = group.split(":");
    if ((kind !== "sandbox" && kind !== "desktop") || !ids || extra !== undefined || allowed.has(kind)) throw invalid;
    const providers = new Set<string>();
    for (const id of ids.split(",")) {
      const entry = PROVIDERS.find((one) => one.id === id);
      if (!entry?.metered || entry.local || !entry.kinds.includes(kind) || providers.has(id)) throw invalid;
      providers.add(id);
    }
    allowed.set(kind, providers);
  }
  return (kind, provider) => allowed.get(kind)?.has(provider) === true;
}

export const unavailableHere = (kind: string): string =>
  `This provider is unavailable for a ${kind} computer in this workspace. Choose an available provider from GET /v2/computers/providers.`;
