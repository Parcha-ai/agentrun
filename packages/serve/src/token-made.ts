// When a GitHub installation token was made, by when it expires: GitHub gives each one hour. A text read before a token
// was made can't hold it, so a cut that found nothing in that text stays good once the token is held too
// (store-reads/journal.ts carryCuts), and so does an answer built before then (kept-answers.ts).
import { createHash } from "node:crypto";

/** When `value` was made (ms since the epoch), or undefined where that is not known. */
export type MadeAt = (value: string) => number | undefined;

/** How long GitHub makes an installation token work. */
const TOKEN_LIFE_MS = 60 * 60_000;
/** How far this server's clock and GitHub's may be apart. */
export const CLOCK_SLACK_MS = 5 * 60_000;
/** How GitHub starts an installation token. A person's token, which another host may hand on, starts otherwise and may live
 *  eight hours: in its last one it would look just made. */
const INSTALLATION_TOKEN = "ghs_";
/** A shorter token could stand in an older text by chance. */
const TOKEN_MIN = 32;

/** When `token`, which expires at `expiresAt`, was made at the earliest: an hour before its expiry, less the clocks' slack.
 *  Undefined for one that is no installation token, for one that expires later than a token made now would (its life is not GitHub's hour), for one with no time,
 *  and for one too short. */
export function tokenMadeAt(token: string, expiresAt: number, now: number): number | undefined {
  const made = expiresAt - TOKEN_LIFE_MS;
  if (!token.startsWith(INSTALLATION_TOKEN) || token.length < TOKEN_MIN || !Number.isFinite(made) || made > now + CLOCK_SLACK_MS) return undefined;
  return made - CLOCK_SLACK_MS;
}

/** A set of held values, told apart: the digest of its lasting ones in their order, and each short-lived one's digest with
 *  when it was made; never a value. A value whose time is not known is a lasting one. */
export type HeldApart = { readonly lasting: string; readonly tokens: ReadonlyMap<string, number> };

export function heldApart(values: readonly string[], madeAt: MadeAt = () => undefined): HeldApart {
  const lasting: string[] = [];
  const tokens = new Map<string, number>();
  for (const value of values) {
    const at = madeAt(value);
    if (at === undefined) lasting.push(value);
    else tokens.set(createHash("sha256").update(value, "utf16le").digest("base64"), at);
  }
  return { lasting: createHash("sha256").update(JSON.stringify(lasting)).digest("base64"), tokens };
}
