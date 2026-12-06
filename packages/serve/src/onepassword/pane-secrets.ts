// A pane's keys: the names the owner granted its agent (grants.ts), and their values for one command, resolved through
// the claim's lease (lease.ts, shared with the claim's MCP servers), carried into the run's redactor before the command
// starts, and each grant or refusal on the run's timeline (audit.ts) by name. What the pane's tool bridge asks
// (pane-bridge.ts `secrets`).
import type { Settings } from "../store/index.js";
import { grantedTo, readGrants } from "./grants.js";
import type { VaultLease } from "./lease.js";
import { resolveSlots, type SecretAudit } from "./resolve.js";

export interface PaneSecrets {
  /** The names granted to the pane's agent, sorted: what `agentrun-secret ls` prints. */
  names(): Promise<string[]>;
  /** `names`' values for one command, in its environment; or, when any is not granted or has no value, why (every one
   *  named), and nothing is run. */
  grant(names: readonly string[]): Promise<{ env: Record<string, string> } | { refused: string }>;
}

export type PaneSecretsDeps = {
  readonly agentId: string;
  readonly settings: Pick<Settings, "get">;
  readonly lease: () => VaultLease;
  readonly carry: (values: readonly string[]) => void;
  readonly audit: (lines: readonly SecretAudit[]) => void;
};

/** Where the timeline says a pane's keys went. */
export const PANE_TO = "pane";

export function paneSecrets(deps: PaneSecretsDeps): PaneSecrets {
  // Each name's last outcome on the timeline: a line when it changes (a first grant, a refusal, a grant again), never at
  // every command that asks for it again.
  const audited = new Map<string, string>();
  return {
    async names() {
      return [...grantedTo(await readGrants(deps.settings), deps.agentId).keys()].sort();
    },
    async grant(names) {
      const granted = grantedTo(await readGrants(deps.settings), deps.agentId);
      const missing = names.filter((name) => !granted.has(name));
      if (missing.length) return { refused: missing.map((name) => `${name} is not granted to this agent (its owner grants keys in Settings → API Keys → 1Password)`).join("; ") };
      const got = await resolveSlots(Object.fromEntries(names.map((name) => [name, granted.get(name)!])), { lease: deps.lease(), carry: deps.carry, to: PANE_TO });
      const changed = got.audit.filter((line) => {
        const outcome = line.outcome === "granted" ? "granted" : `refused:${line.reason}`;
        if (audited.get(line.name) === outcome) return false;
        audited.set(line.name, outcome);
        return true;
      });
      if (changed.length) deps.audit(changed);
      const refused = Object.entries(got.refused);
      if (refused.length) return { refused: refused.map(([name, why]) => `${name} from 1Password was refused (${why})`).join("; ") };
      return { env: got.values };
    },
  };
}
