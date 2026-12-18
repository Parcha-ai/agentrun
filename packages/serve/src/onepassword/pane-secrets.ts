// A pane's keys: the names the owner granted its agent (grants.ts), and their values for one command, resolved through
// the claim's lease (lease.ts, shared with the claim's MCP servers), carried into the run's redactor before the command
// starts, and each command's keys on the run's timeline (audit.ts) by name: a refusal when it is refused, and each key
// given when its command starts with it (`delivered`), never before. What the pane's tool bridge asks (pane-bridge.ts
// `secrets`). In host-keys mode the host's (host-secrets.ts), with the same timeline.
import type { Settings } from "../store/index.js";
import { grantedTo, readGrants } from "./grants.js";
import type { VaultLease } from "./lease.js";
import { resolveSlots, type SecretAudit } from "./resolve.js";

export interface PaneSecrets {
  /** The names granted to the pane's agent, sorted: what `agentrun-secret ls` prints. */
  names(): Promise<string[]>;
  /** `names`' values for one command, in its environment; or, when any is not granted or has no value, why (every one
   *  named) and the fix, in one line, and nothing is run. `signal`: aborted once the command was refused without them
   *  (the Codex relay's deadline). An answer after that gives no value, and is on the timeline as refused (LATE). */
  grant(names: readonly string[], signal?: AbortSignal): Promise<Granted | { refused: string }>;
  /** Every value a command of the pane was given so far, and every value prime read: what the pane's views cut
   *  (screen-mask.ts). */
  shown(): readonly string[];
  /** Reads the value of every name granted to the pane's agent, before the claim serves anything, to cut it from the
   *  start: a command of an earlier claim or run may have saved one in the agent's workspace, which outlives both, where
   *  a plain read would show it. With `seesOtherAgents`, every grant's value, whichever agent's. Each is carried into the run's redactor and cut from the pane's views; none is given to
   *  a command (a command still asks), and none is on the timeline, which names what commands were given. Never
   *  rejects: what it could not read is named in `unread`. */
  prime(): Promise<{ held: string[]; unread: string[] }>;
}

/** A command's keys, granted: `env`, for its own process's environment, and `delivered`, called with the environment it
 *  starts with once the sandbox answers its start (pane-bridge.ts /exec, codex-secrets.ts): each name whose value that
 *  environment still holds is on the timeline as given. A start the sandbox refused or never answered calls none; a
 *  name a later step replaced there (the run's operator GitHub token over GH_TOKEN) is not on it. */
export type Granted = { readonly env: Record<string, string>; readonly delivered: (env: Readonly<Record<string, string | undefined>>) => void };

/** The timeline's lines for a command that starts with `env`: each of `values` it holds as given. */
export function deliveredLines(values: Readonly<Record<string, string>>, env: Readonly<Record<string, string | undefined>>, audit: (lines: readonly SecretAudit[]) => void): void {
  const lines = Object.keys(values).filter((name) => env[name] === values[name]).map((name): SecretAudit => ({ name, to: PANE_TO, source: "1password", outcome: "granted" }));
  if (lines.length) audit(lines);
}

export type PaneSecretsDeps = {
  readonly agentId: string;
  readonly settings: Pick<Settings, "get">;
  readonly lease: () => VaultLease;
  readonly carry: (values: readonly string[]) => void;
  readonly audit: (lines: readonly SecretAudit[]) => void;
  /** The pane reads other agents' workspaces (a workspace disk's /ws, mount-archil.ts WORKSPACE_VIEW), where a command of
   *  another agent may have saved a value granted to that agent alone. prime() then reads every grant's value, whichever
   *  agent it is granted to, to cut it from this pane's views. It is never given to a command here: grant() still asks
   *  this agent's grants alone. */
  readonly seesOtherAgents?: boolean;
};

/** Where a pane's owner fixes a refusal: the grants and the connection's page. */
export const GRANTS_PAGE = "Settings → API Keys → 1Password";

/** Why a name is refused when 1Password answered after its command was refused at its deadline (codex-secrets.ts). */
export const LATE = "1Password answered after its command was refused at its deadline";

/** Why a name a command of the claim was given is refused once its grant is taken back. */
export const WITHDRAWN = "its grant was taken back";

/** Where the timeline says a pane's keys went. */
export const PANE_TO = "pane";

export function paneSecrets(deps: PaneSecretsDeps): PaneSecrets {
  // The names a command of this claim was given: one whose grant is taken back is refused as WITHDRAWN on the timeline,
  // once; one never given stays off it.
  const givenNames = new Set<string>();
  const given = new Set<string>();
  const held = new Set<string>();
  return {
    shown: () => [...new Set([...given, ...held])],
    async prime() {
      try {
        const grants = await readGrants(deps.settings);
        const own = grantedTo(grants, deps.agentId);
        // Seeing other agents' workspaces, every other grant too (another agent's, or one this agent's own grant of the
        // name shadows), under `NAME (agent <id>)`: two grants of one name are both read, and this agent's keep their names.
        const others = new Map<string, string>();
        if (deps.seesOtherAgents) for (const grant of grants) if (own.get(grant.name) !== grant.reference) others.set(`${grant.name} (agent ${grant.agent})`, grant.reference);
        const heldNames: string[] = [];
        const unread: string[] = [];
        // This agent's own first, carried as soon as they are read: another agent's slow read never holds them back past
        // the pane's start (pane-loop.ts PRIME_MS).
        for (const slots of [own, others]) {
          if (!slots.size) continue;
          const got = await resolveSlots(Object.fromEntries(slots), { lease: deps.lease(), carry: deps.carry, to: PANE_TO });
          for (const value of Object.values(got.values)) held.add(value);
          heldNames.push(...Object.keys(got.values));
          unread.push(...Object.keys(got.refused));
        }
        return { held: heldNames.sort(), unread: unread.sort() };
      } catch {
        return { held: [], unread: ["(the grants could not be read)"] };
      }
    },
    async names() {
      return [...grantedTo(await readGrants(deps.settings), deps.agentId).keys()].sort();
    },
    async grant(names, signal) {
      const granted = grantedTo(await readGrants(deps.settings), deps.agentId);
      const missing = names.filter((name) => !granted.has(name));
      if (missing.length) {
        // A grant taken back since a command of this claim was given the name: a refusal on the timeline, so it no longer
        // reads as granted, and a grant given back shows again. A name never granted here stays off the timeline (an
        // agent guessing names writes nothing there).
        const withdrawn = missing.filter((name) => givenNames.delete(name));
        if (withdrawn.length) deps.audit(withdrawn.map((name) => ({ name, to: PANE_TO, source: "1password", outcome: "refused", reason: WITHDRAWN })));
        return { refused: `${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} not granted to this agent: its owner grants keys in ${GRANTS_PAGE}` };
      }
      const got = await resolveSlots(Object.fromEntries(names.map((name) => [name, granted.get(name)!])), { lease: deps.lease(), carry: deps.carry, to: PANE_TO });
      // Its command was refused before 1Password answered: no command gets a value, so none is on the timeline as given.
      const late = signal?.aborted === true;
      // A refused command is on the timeline now, as refused: each name 1Password refused, or all of them when it answered
      // late. A command given its keys is on it when it starts (`delivered`).
      const refused = Object.entries(got.refused);
      if (late) {
        deps.audit(names.map((name): SecretAudit => ({ name, to: PANE_TO, source: "1password", outcome: "refused", reason: LATE })));
        return { refused: `1Password answered after the command was refused: ${names.join(", ")} given to no command` };
      }
      if (refused.length) {
        deps.audit(got.audit.filter((line) => line.outcome === "refused"));
        return { refused: `1Password refused ${refused.map(([name, why]) => `${name} (${why})`).join(", ")}: its owner checks the connection and each grant's reference in ${GRANTS_PAGE}` };
      }
      // Each value is cut from what the pane is shown before the command that gets it runs.
      for (const value of Object.values(got.values)) given.add(value);
      for (const name of names) givenNames.add(name);
      return { env: got.values, delivered: (env) => deliveredLines(got.values, env, deps.audit) };
    },
  };
}
