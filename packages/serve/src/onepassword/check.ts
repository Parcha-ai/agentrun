// A 1Password service account token is checked before it is kept, as every key saved in Settings → API Keys is
// (key-check.ts), but by signing in with it through the SDK rather than with one HTTP call: a read that touches no
// secret (the vaults the token sees, vault.ts check). The SDK does not tell a refused token from 1Password out of reach,
// so any failure refuses the save, in 1Password's words: a token that could not be shown to work is not kept, and the
// person saves it again. Only a rate limit, or no answer in time, keeps it as not checked: neither says the token is
// wrong.
import type { CheckOutcome } from "../key-check.js";
import { failureOf, makerFor, vaultReader } from "./vault.js";

/** How long a sign-in and its read have to answer. The SDK's first sign-in in a process loads its core. */
export const VAULT_CHECK_MS = 15_000;

/** `token` checked against 1Password (or the fake `env` names), within `ms` and no longer than `stop` lets it wait. A
 *  refusal names the token as `name`. Never holds the token. */
export async function checkVaultToken(token: string, env: NodeJS.ProcessEnv, ms = VAULT_CHECK_MS, stop?: AbortSignal, name = "this token"): Promise<CheckOutcome> {
  const at = new Date().toISOString();
  const reader = vaultReader(token, await makerFor(env));
  // A stop already given (the server stopping) checks nothing: an aborted signal never fires its listener again.
  if (stop?.aborted) return { state: "not_checked", reason: "the check was stopped before 1Password was asked", at };
  const signal = stop ? AbortSignal.any([AbortSignal.timeout(ms), stop]) : AbortSignal.timeout(ms);
  const late = new Promise<"late">((resolve) => signal.addEventListener("abort", () => resolve("late"), { once: true }));
  try {
    const answer = await Promise.race([reader.check().then(() => "ok" as const), late]);
    if (answer === "late") return { state: "not_checked", reason: `1Password did not answer in ${ms / 1000} s`, at };
    return { state: "accepted", at };
  } catch (error) {
    const failure = failureOf(error);
    if (failure.kind === "rate_limited") return { state: "not_checked", reason: `1Password's rate limit: ${failure.message}`, at };
    const words = failure.message.includes(token) ? "its reason held the token, so it is not shown" : failure.message;
    return { state: "refused", message: `1Password refused ${name} (${words})` };
  }
}
