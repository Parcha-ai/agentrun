// A pane's keys: the names the owner granted its agent (grants.ts), and their values for one command, resolved through
// the claim's lease (lease.ts, shared with the claim's MCP servers), carried into the run's redactor before the command
// starts, and each grant or refusal on the run's timeline (audit.ts) by name. What the pane's tool bridge asks
// (pane-bridge.ts `secrets`).
import type { SealedKeys, Settings } from "../store/index.js";
import { grantedTo, readGrants } from "./grants.js";
import type { Granted, VaultLease } from "./lease.js";
import { resolveSlots, type SecretAudit } from "./resolve.js";
import { SECRET_PROGRAM } from "./secret-command.js";
import { TOKEN_ENV } from "./vault.js";

/** A named setting combined with another or withheld during environment preparation. */
export type GrantChange = { outcome: "merged" } | { outcome: "refused"; reason: string };

/** The caller confirms whether it handed these keys to the command. Masking starts before handoff. */
export type PaneGrant = {
  readonly env: Record<string, string>;
  readonly audit: (delivered: Readonly<Record<string, string>> | undefined, reason?: string, changes?: ReadonlyMap<string, GrantChange>) => void;
  readonly recheck: (readKey?: SealedKeys["get"], settings?: Pick<Settings, "get">) => Promise<() => GrantStatus>;
};

export type GrantStatus = boolean | { refused: string; audit: () => void };

export class StaleGrant extends Error {
  constructor(message = "the 1Password connection could not be confirmed at dispatch") {
    super(message);
  }
}

/** Read the saved row under the claim and check the in-memory lease synchronously at process start. */
export type GrantGuard = (readKey?: SealedKeys["get"], checkClaim?: () => Promise<void>, settings?: Pick<Settings, "get">) => Promise<() => void>;

export function grantGuard(grant?: Partial<PaneGrant>): GrantGuard | undefined {
  if (!grant?.recheck) return undefined;
  const { recheck, audit } = grant;
  return async (readKey, checkClaim, settings) => {
    const current = await recheck(readKey, settings).catch(() => () => false);
    if (checkClaim) await checkClaim();
    return () => {
      const status = current();
      if (status === true) return;
      if (status) {
        status.audit();
        throw new StaleGrant(status.refused);
      }
      const error = new StaleGrant();
      audit?.(undefined, error.message);
      throw error;
    };
  };
}

export interface PaneSecrets {
  /** Present only for a host-authorized pane. Its commands ask even with no named grants. Aborted at pane end. */
  readonly tokenInBox?: AbortSignal;
  /** The names granted to the pane's agent, sorted: what `agentrun-secret ls` prints. */
  names(): Promise<string[]>;
  /** Reserve the command's audit order before waiting for the list of names. */
  beginGrant?(): number;
  /** `names`' values for one command, in its environment; or, when any is not granted or has no value, why (every one
   *  named) and the fix, in one line, and nothing is run. An answer after cancellation or the command's deadline
   *  (on the performance.now() clock) gives no value and is on the timeline as refused (LATE). */
  grant(names: readonly string[], signal?: AbortSignal, deadline?: number, request?: number): Promise<PaneGrant | { refused: string }>;
  /** Every value a command of the pane was given so far, and every value prime read: what the pane's views cut
   *  (screen-mask.ts). */
  shown(): readonly string[];
  /** Reads the value of every name granted to the pane's agent, before the claim serves anything, to cut it from the
   *  start: a command of an earlier claim or run may have saved one in the agent's workspace, which outlives both, where
   *  a plain read would show it. With `seesOtherAgents`, every grant's value, whichever agent's. Each is carried into the run's redactor and cut from the pane's views; none is given to
   *  a command (a command still asks), and none is on the timeline, which names what commands were given. Never
   *  rejects: what it could not read is named in `unread`. A missing connection alone refuses commands. Missing
   *  named masks also prevent an opted-in pane from starting. */
  prime(): Promise<{ held: string[]; unread: string[]; missingGrants?: boolean }>;
}

export type PaneSecretsDeps = {
  readonly agentId: string;
  readonly tokenInBox?: AbortSignal;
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
export const STALE_CONNECTION = "the 1Password connection changed or is unavailable";
export const INTERRUPTED = "1Password answered after the command was interrupted";

/** Why a key that answered is refused with its command, when another key the command asked for is refused. */
const NOT_DELIVERED = "another key requested by the command was refused";

/** Why a name a command of the claim was given is refused once its grant is taken back. */
export const WITHDRAWN = "its grant was taken back";
const notGranted = (missing: string[]) => `${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} not granted to this agent: its owner grants keys in ${GRANTS_PAGE}`;

/** Where the timeline says a pane's keys went. */
export const PANE_TO = "pane";

export function paneSecrets(deps: PaneSecretsDeps): PaneSecrets {
  // Each name's last outcome on the timeline: a line when it changes (a first grant, a refusal, a grant again), never at
  // every command that asks for it again.
  const audited = new Map<string, string>();
  let nextRequest = 0;
  const beginGrant = () => ++nextRequest;
  const lastGrant = new Map<string, number>();
  const record = (request: number, audit: readonly SecretAudit[], reason?: string, dispatched = false) => {
    const lines = reason ? audit.map((line): SecretAudit => (line.outcome === "granted" ? { ...line, outcome: "refused", reason } : line)) : audit;
    const changed = lines.filter((line) => {
      // An interrupted handoff can finish its read after a newer command has received this key.
      // Remember even repeat deliveries that need no new line on the timeline.
      const last = lastGrant.get(line.name) ?? 0;
      // An older request can observe a real refusal, or dispatch, after a newer delivery. Ignore only what never dispatched.
      if (request < last && !dispatched && (line.outcome !== "refused" || line.reason === LATE || line.reason === INTERRUPTED)) return false;
      if (line.outcome !== "refused" && request > last) lastGrant.set(line.name, request);
      const outcome = line.outcome === "refused" ? `refused:${line.reason}` : line.outcome;
      if (audited.get(line.name) === outcome) return false;
      audited.set(line.name, outcome);
      return true;
    });
    if (changed.length) deps.audit(changed);
  };
  const given = new Set<string>();
  const held = new Set<string>();
  const { tokenInBox } = deps;
  const maskConnection = (value: string) => {
    if (!held.has(value)) deps.carry([value]);
    held.add(value); // Keep earlier values masked across rotations.
  };
  const connection = async (lease: VaultLease): Promise<Granted> => {
    const ended = { refused: "the pane has ended" };
    if (!tokenInBox || tokenInBox.aborted) return ended;
    const got = await lease.paneToken();
    if (tokenInBox.aborted) return ended;
    if ("value" in got) maskConnection(got.value);
    return got;
  };
  return {
    ...(tokenInBox ? { tokenInBox } : {}),
    shown: () => [...new Set([...given, ...held])],
    async prime() {
      const heldNames: string[] = [];
      const unread: string[] = [];
      const primeNamed = async () => {
        const grants = await readGrants(deps.settings);
        const own = grantedTo(grants, deps.agentId);
        // Also mask other agents' grants, including any shadowed by this agent's own grant of the same name.
        const others = new Map<string, string>();
        if (deps.seesOtherAgents) for (const grant of grants) if (own.get(grant.name) !== grant.reference) others.set(`${grant.name} (agent ${grant.agent})`, grant.reference);
        // Carry this agent's keys first so a slow read for another agent cannot delay them past startup.
        for (const slots of [own, others]) {
          if (!slots.size) continue;
          const lease = deps.lease();
          const got = await resolveSlots(Object.fromEntries(slots), { lease, carry: deps.carry, to: PANE_TO });
          if (!tokenInBox) lease.maskConnectedToken(maskConnection);
          for (const value of Object.values(got.values)) held.add(value);
          heldNames.push(...Object.keys(got.values));
          unread.push(...Object.keys(got.refused));
        }
      };
      // Both reads share one startup deadline. Each carries its values as they arrive.
      const primeConnection = async () => tokenInBox ? connection(deps.lease()) : deps.lease().maskPaneToken(maskConnection);
      const [, token] = await Promise.all([
        primeNamed().catch(() => unread.push("(the grants could not be read)")),
        primeConnection().catch(() => undefined),
      ]);
      const missingGrants = unread.length > 0;
      if (tokenInBox) (token && "value" in token ? heldNames : unread).push(TOKEN_ENV);
      return { held: heldNames.sort(), unread: unread.sort(), ...(tokenInBox && missingGrants ? { missingGrants } : {}) };
    },
    async names() {
      return [...grantedTo(await readGrants(deps.settings), deps.agentId).keys()].sort();
    },
    beginGrant,
    grant: async function grant(names, signal, deadline, request = beginGrant(), retry?: { lease: VaultLease; generation: number }): ReturnType<PaneSecrets["grant"]> {
      if (tokenInBox?.aborted) return { refused: "the pane has ended" };
      if (tokenInBox && names.includes(TOKEN_ENV)) return { refused: `${TOKEN_ENV} is reserved for this pane's 1Password connection` };
      const granted = names.length ? grantedTo(await readGrants(deps.settings), deps.agentId) : new Map<string, string>();
      const missing = names.filter((name) => !granted.has(name));
      if (missing.length) {
        // A grant taken back since a command of this claim was given the name: a refusal on the timeline, so it no longer
        // reads as granted, and a grant given back shows again. A name never granted here stays off the timeline (an
        // agent guessing names writes nothing there).
        const withdrawn = missing.filter((name) => audited.get(name) === "granted" || audited.get(name) === "merged");
        if (withdrawn.length) record(request, withdrawn.map((name) => ({ name, to: PANE_TO, source: "1password", outcome: "refused", reason: WITHDRAWN })));
        return { refused: notGranted(missing) };
      }
      // Generations are local to a lease. Keep the same one across the retry.
      const lease = retry?.lease ?? deps.lease();
      const generation = retry?.generation ?? lease.connectionGeneration;
      const got = await resolveSlots(Object.fromEntries(names.map((name) => [name, granted.get(name)!])), { lease, carry: deps.carry, to: PANE_TO });
      const audit = [...got.audit];
      // A lookup can finish after its deadline before the timer's callback gets a turn.
      const stopped = () => signal?.aborted || (deadline !== undefined && performance.now() >= deadline);
      // A discarded read has no named values to pair with a token. It shares the one retry allowed
      // when rotation is first observed by the token lookup below.
      const canRetry = () => !retry && lease.directlyReplaces(generation);
      if (got.replaced && !stopped() && canRetry()) {
        return grant(names, signal, deadline, request, { lease, generation: lease.connectionGeneration });
      }
      if (tokenInBox && !Object.keys(got.refused).length && !stopped()) {
        let token = await connection(lease);
        // Rotation purges the lease, but the named values above may still belong to the previous account.
        // Recheck the owner's grants and both reads once, within the original command's deadline.
        if (names.length && "value" in token && generation !== lease.connectionGeneration && !stopped()) {
          if (canRetry()) return grant(names, signal, deadline, request, { lease, generation: lease.connectionGeneration });
          token = { refused: "the 1Password connection changed again while reading the named keys" };
        }
        const slot = { name: TOKEN_ENV, to: PANE_TO, source: "1password" as const };
        if ("value" in token) {
          got.values[TOKEN_ENV] = token.value;
          audit.push({ ...slot, outcome: "granted" });
        } else {
          got.refused[TOKEN_ENV] = token.refused;
          audit.push({ ...slot, outcome: "refused", reason: token.refused });
        }
      }
      if (tokenInBox?.aborted) return { refused: "the pane has ended" };
      // A command that needs the connection gets all requested keys and the token together, or none of them.
      const late = stopped();
      const refused = Object.entries(got.refused);
      const reason = late ? LATE
        : refused.length ? got.refused[TOKEN_ENV] ?? NOT_DELIVERED
        : undefined;
      // Only a delivered grant can suppress a later grant of the same name.
      if (late || refused.length) record(request, audit, reason);
      if (late) return { refused: `1Password answered after the command was refused: ${audit.map((line) => line.name).join(", ")} given to no command` };
      if (refused.length) return { refused: `1Password refused ${refused.map(([name, why]) => `${name} (${why})`).join(", ")}: its owner checks the connection and each grant's reference in ${GRANTS_PAGE}` };
      // Each value is cut from what the pane is shown before the command that gets it runs.
      for (const value of Object.values(got.values)) given.add(value);
      const issued = lease.connectionGeneration;
      const token = tokenInBox ? got.values[TOKEN_ENV] : undefined;
      return {
        env: got.values,
        audit: (delivered, why, changes) => {
          if (!delivered) return record(request, audit, why ?? LATE);
          // Environment preparation can replace a named value before the sandbox receives it.
          record(request, audit.flatMap((line): SecretAudit[] => {
            const change = changes?.get(line.name);
            if (change) return [{ ...line, ...change }];
            return delivered[line.name] === got.values[line.name] ? [line] : [];
          }), undefined, true);
        },
        async recheck(readKey, settings = deps.settings) {
          const current = await lease.connectionCheck(issued, token, readKey);
          const valid = () => !tokenInBox?.aborted && deps.lease() === lease && current();
          if (names.length) {
            const latest = grantedTo(await readGrants(settings), deps.agentId);
            const changed = names.filter((name) => latest.get(name) !== granted.get(name));
            if (changed.length) return () => ({
              refused: `${SECRET_PROGRAM}: ${notGranted(changed)}`,
              audit: () => {
                record(request, audit.filter((line) => changed.includes(line.name)), WITHDRAWN);
                // The command gets none of its keys: none of them reads as given to it.
                record(request, audit.filter((line) => !changed.includes(line.name)), valid() ? NOT_DELIVERED : STALE_CONNECTION);
              },
            });
          }
          return valid;
        },
      };
    },
  };
}
