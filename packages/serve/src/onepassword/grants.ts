// The owner's grants of 1Password values to agents' panes: one list in the store (store.settings, SECRET_GRANTS_KEY), each
// grant an environment variable's NAME, the reference its value is read from, and the agent it is granted to (an agent's
// id, or `*` for every agent). Default: none, so a pane gets no value until the owner grants one. A pane's command asks
// for granted NAMEs (pane-secrets.ts); nothing else reads this list.
//
// Who writes it is the one secret-write gate's to decide (the PUT is a secret write as a whole): the owner's session
// alone, since a grant reads the operator's vault. The list holds references, never a value.
import { BODY_FIELDS } from "../body-fields.js";
import { invalid, type InputIssue } from "../errors.js";
import { registerSecretPage, registerSecretWrite } from "../secret-writes.js";
import type { Settings } from "../store/index.js";
import { ID, isObject, unknownFields } from "../validate.js";
import { hostManaged } from "../secret-hook.js";
import { parseRef } from "./refs.js";

// A write of the list is a secret write as a whole: the owner's session alone. Its page is the keys page's 1Password row.
registerSecretWrite("putSecretGrants", () => true);
registerSecretPage("putSecretGrants", "/#/settings/keys");

/** The store.settings key the list lives under: `{ grants: SecretGrant[] }`. */
export const SECRET_GRANTS_KEY = "onepassword.grants";
/** How many grants the list holds at most. */
export const MAX_GRANTS = 128;
/** A grant to every agent. */
export const EVERY_AGENT = "*";
/** An environment variable's name, as a pane's command is given it. */
export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** One grant: `name`'s value, read from `reference`, for `agent`'s panes (an id, or EVERY_AGENT). */
export type SecretGrant = { readonly agent: string; readonly name: string; readonly reference: string };

/** The grants as saved: none when nothing is. A row that does not read as a list is none (fail closed). */
export async function readGrants(settings: Pick<Settings, "get">): Promise<SecretGrant[]> {
  const saved = await settings.get(SECRET_GRANTS_KEY);
  const grants = isObject(saved) && Array.isArray(saved.grants) ? saved.grants : [];
  return grants.filter((grant): grant is SecretGrant => isObject(grant) && typeof grant.agent === "string" && typeof grant.name === "string" && typeof grant.reference === "string");
}

/** The names granted to `agentId`, each with its reference: an agent's own grant of a name over one to every agent. */
export function grantedTo(grants: readonly SecretGrant[], agentId: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const grant of grants) if (grant.agent === EVERY_AGENT && !out.has(grant.name)) out.set(grant.name, grant.reference);
  for (const grant of grants) if (grant.agent === agentId) out.set(grant.name, grant.reference);
  return out;
}

/** A PUT body `{ grants }` checked: the list as kept, or 422 naming every grant that is not one. */
export function checkGrants(body: Record<string, unknown>): SecretGrant[] {
  const issues: InputIssue[] = unknownFields(body, BODY_FIELDS.putSecretGrants);
  const { grants } = body;
  if (!Array.isArray(grants)) throw invalid([...issues, { field: "grants", reason: grants === undefined ? "missing" : "wrong_type", message: "grants is a list of {agent, name, reference} (an empty list grants nothing)." }]);
  if (grants.length > MAX_GRANTS) issues.push({ field: "grants", reason: "too_long", message: `grants holds at most ${MAX_GRANTS}; it holds ${grants.length}.` });
  const kept: SecretGrant[] = [];
  const seen = new Set<string>();
  grants.forEach((grant, i) => {
    const at = `grants[${i}]`;
    if (!isObject(grant)) return void issues.push({ field: at, reason: "wrong_type", message: `${at} is {agent, name, reference}.` });
    issues.push(...unknownFields(grant, ["agent", "name", "reference"]).map((issue) => ({ ...issue, field: `${at}.${issue.field}` })));
    const { agent, name, reference } = grant;
    if (typeof agent !== "string" || (agent !== EVERY_AGENT && !ID.test(agent))) issues.push({ field: `${at}.agent`, reason: "invalid", message: `${at}.agent is an agent's id, or * for every agent.` });
    if (typeof name !== "string" || !SECRET_NAME.test(name)) issues.push({ field: `${at}.name`, reason: "invalid", message: `${at}.name is an environment variable's name: a letter or _, then letters, digits or _ (64 at most).` });
    const parsed = typeof reference === "string" ? parseRef(reference) : { error: "it is text" };
    if ("error" in parsed) issues.push({ field: `${at}.reference`, reason: "invalid", message: `${at}.reference is not a 1Password reference: ${parsed.error}.` });
    if (typeof agent !== "string" || typeof name !== "string" || typeof reference !== "string" || "error" in parsed) return;
    const key = `${agent}\u0000${name}`;
    if (seen.has(key)) return void issues.push({ field: `${at}.name`, reason: "duplicate", message: `${name} is granted to ${agent === EVERY_AGENT ? "every agent" : agent} twice.` });
    seen.add(key);
    kept.push({ agent, name, reference });
  });
  if (issues.length) throw invalid(issues);
  return kept;
}

/** GET and PUT /v2/settings/secret-grants: the list read, or replaced whole. The PUT is a secret write (the owner's session
 *  alone reaches it). `hostKeys`: the server's runs take their values from its host (secret-hook.ts), whose grants are its
 *  own: the GET lists none here and the PUT is 409 host_managed. */
export async function secretGrantsRoute(settings: Pick<Settings, "get" | "put">, request: { method: "GET" } | { method: "PUT"; body: () => Promise<Record<string, unknown>> }, hostKeys = false): Promise<{ grants: SecretGrant[] }> {
  if (request.method === "GET") return { grants: hostKeys ? [] : await readGrants(settings) };
  if (hostKeys) throw hostManaged();
  const grants = checkGrants(await request.body());
  await settings.put(SECRET_GRANTS_KEY, { grants });
  return { grants };
}
