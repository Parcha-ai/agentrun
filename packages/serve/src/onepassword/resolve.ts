// The one way a value AgentRun holds by name becomes the value a run's consumer gets: each slot (an MCP server's header
// now; a stdio server's environment, a pane command's environment and a tool key slot next) holds a literal, passed
// through as it is, or a 1Password reference (refs.ts), alone or after `Bearer `, resolved through the claim's lease
// (lease.ts). It knows nothing of headers or environments: the caller names the slots and where the values go (`to`),
// and gets back the values, the slots refused, and one audit line per reference for the run's timeline (audit.ts),
// never a value.
//
// Every value resolved is carried into the run's redactor (redact.ts carry) before it is returned, so the run's journal,
// its rollout mirror and its screen mirror are cut of it from the first byte anything writes with it.
import type { Granted, VaultLease } from "./lease.js";
import { looksLikeRef } from "./refs.js";

/** The one scheme a slot may put before its reference: an Authorization header's (`Bearer op://…`), so a bearer token is
 *  saved as a reference too. Nothing else is a template: a slot is a literal, a reference, or this. */
const BEARER = "Bearer ";

/** The reference `text` holds, and what goes before its value: the whole text, or after `Bearer `. None for a literal. */
export function refIn(text: string): { prefix: string; ref: string } | undefined {
  if (looksLikeRef(text)) return { prefix: "", ref: text };
  if (text.startsWith(BEARER) && looksLikeRef(text.slice(BEARER.length))) return { prefix: BEARER, ref: text.slice(BEARER.length) };
  return undefined;
}

/** Record the slot and its destination, never its value or reference. */
type Slot = { name: string; to: string; source: "1password" };
type SlotAudit = Slot & ({ outcome: "granted" } | { outcome: "refused"; reason: string });

/** Only dispatch can tell whether a pane combined a granted value with another setting. */
export type SecretAudit = SlotAudit | (Slot & { outcome: "merged" });

export interface Resolved {
  /** Every slot that has a value: literals as given, references as resolved. */
  readonly values: Record<string, string>;
  /** A concurrent connection replacement discarded an in-flight read. */
  readonly replaced?: true;
  /** Each slot whose reference has no value, and why (no value, never the reference). */
  readonly refused: Record<string, string>;
  readonly audit: readonly SlotAudit[];
}

/** Whether any of `slots` is a reference: one with none never needs a lease. */
export const holdsRef = (slots: Readonly<Record<string, string>>): boolean => Object.values(slots).some((text) => refIn(text) !== undefined);

/** `slots` resolved for a run: literals as given, references through `lease` (none: each is refused, as not connected).
 *  `carry` takes every resolved value before this returns (the run's redactor); `to` names where they go. */
export async function resolveSlots(slots: Readonly<Record<string, string>>, { lease, carry, to, maskConnection }: { lease: VaultLease | undefined; carry: (values: readonly string[]) => void; to: string; maskConnection?: (token: string) => void }): Promise<Resolved> {
  // No prototype: a slot named `__proto__` is a slot like any other, never dropped.
  const values = Object.create(null) as Record<string, string>;
  const refused = Object.create(null) as Record<string, string>;
  const audit: SlotAudit[] = [];
  const refs: [name: string, held: { prefix: string; ref: string }][] = [];
  for (const [name, text] of Object.entries(slots)) {
    const held = refIn(text);
    if (held) refs.push([name, held]);
    else values[name] = text;
  }
  if (!refs.length) return { values, refused, audit };
  const got: Map<string, Granted> = lease ? await lease.grant(refs.map(([, held]) => held.ref), maskConnection) : new Map(refs.map(([, held]) => [held.ref, { refused: "no 1Password lease for this run" }]));
  const granted: string[] = [];
  let replaced = false;
  for (const [name, { prefix, ref }] of refs) {
    const answer = got.get(ref) ?? { refused: "1Password did not answer for it" };
    if ("value" in answer) {
      values[name] = prefix + answer.value;
      granted.push(answer.value);
      audit.push({ name, to, source: "1password", outcome: "granted" });
    } else {
      if (answer.replaced) replaced = true;
      refused[name] = answer.refused;
      audit.push({ name, to, source: "1password", outcome: "refused", reason: answer.refused });
    }
  }
  // Carried before anyone holds them: what the run writes with them is cut from its first byte.
  if (granted.length) carry(granted);
  return { values, refused, audit, ...(replaced ? { replaced: true } : {}) };
}
