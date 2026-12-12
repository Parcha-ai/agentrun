// The Standard Webhooks spec (standardwebhooks.com), once, for every message this server signs and every request it
// checks: a secret is `whsec_` and its bytes in base64, and a signature is `v1,<base64 HMAC-SHA256 of
// "{id}.{timestamp}.{body}">` under those bytes. The outbound webhook (webhooks.ts) and the launch hook
// (trigger-launch-hook.ts) sign with it and read their receiver's answer the same way; a pushed trigger source (the
// webhook trigger) verifies with it.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** How far a request's `webhook-timestamp` may be from this server's clock, either way. */
export const HOOK_TOLERANCE_S = 300;
/** The fewest bytes a verification key may have (the spec's secrets are 24 to 64; this server makes 32): a shorter one,
 *  an empty one above all, signs nothing. It is the floor for keys a request is verified with alone: a sealed setting
 *  that is such a key declares `minBytes: MIN_KEY_BYTES` (sealed-settings-store.ts); a token that is no HMAC key (a bot's)
 *  sets its own floor, or none. */
export const MIN_KEY_BYTES = 24;
/** A webhook-id: printable ASCII with no space, as the spec's `msg_...` ids are; it goes into a firing's key and history. */
export const HOOK_ID = /^[\x21-\x7e]{1,255}$/;
/** The longest `webhook-signature` list read: room for many keys during a rotation, never an unbounded loop. */
const MAX_SIGNATURES_CHARS = 2048;

/** What a secret starts with, before its key in base64. */
export const SECRET_PREFIX = "whsec_";

/** A new secret: `whsec_` and 32 random bytes in base64. */
export const mintSecret = (): string => `${SECRET_PREFIX}${randomBytes(32).toString("base64")}`;

/** The bytes a secret signs with: a `whsec_` secret's key, after its prefix; any other value, as base64. */
const keyOf = (secret: string): Buffer => Buffer.from(secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret, "base64");
/** How many bytes `value` holds as a key: a `whsec_` secret's decoded key, any other value's UTF-8. */
export const keyBytes = (value: string): number => (value.startsWith(SECRET_PREFIX) ? keyOf(value).length : Buffer.byteLength(value, "utf8"));

const hmacWith = (key: Buffer, id: string, timestamp: string, body: string | Buffer): Buffer =>
  createHmac("sha256", key).update(`${id}.${timestamp}.`).update(body).digest();
const hmacOf = (secret: string, id: string, timestamp: string, body: string | Buffer): Buffer => hmacWith(keyOf(secret), id, timestamp, body);

/** Each spelling of `value` a cut needs beyond the ones redaction derives of any text (redact/secrets.ts redactSecrets:
 *  as written, its hex, its base64): for a `whsec_` secret, itself, its key as written after the prefix, that key as
 *  base64url (- and _ for + and /, no padding), and the key's bytes as hex, in either case; each padded one printed
 *  without its trailing = too (openssl base64 | tr -d =, Python's rstrip(b"=")); and each that holds a / as a JSON
 *  encoder that escapes / writes it. Any other value, itself. The one derivation the server's list of its own secrets
 *  (server-secrets.ts) and so an import's cut use. */
export const secretForms = (value: string): string[] => {
  if (!value.startsWith(SECRET_PREFIX)) return [value];
  const key = keyOf(value);
  const hex = key.toString("hex");
  const spelled = [value, value.slice(SECRET_PREFIX.length), key.toString("base64url"), hex, hex.toUpperCase()];
  const forms = [...spelled, ...spelled.map((form) => form.replace(/=+$/, ""))];
  return [...new Set([...forms, ...forms.filter((form) => form.includes("/")).map((form) => form.replaceAll("/", "\\/"))])];
};

/** The signature header of `body`, sent as message `id` at `timestamp` (Unix seconds), under `secret` (`whsec_...`). */
export const signatureOf = (secret: string, id: string, timestamp: string, body: string | Buffer): string => `v1,${hmacOf(secret, id, timestamp, body).toString("base64")}`;

/** The headers of a signed POST of JSON `body` as message `id`, stamped `timestamp` (Unix seconds, from the sender's own
 *  clock) and signed with `secret`, sent as `agent`: the outbound webhook's and the launch hook's. */
export const signedRequest = (secret: string, id: string, timestamp: string, body: string, agent: string): Record<string, string> => ({
  "content-type": "application/json",
  "user-agent": agent,
  "webhook-id": id,
  "webhook-timestamp": timestamp,
  "webhook-signature": signatureOf(secret, id, timestamp, body),
});

/** What a receiver's answer `res` says, its body never read: undefined for a 2xx, else why it did not land ("answered
 *  503"; a redirect is not followed). */
export async function answerOf(res: { readonly status: number; readonly body: { cancel(): Promise<void> } | null }): Promise<string | undefined> {
  await res.body?.cancel().catch(() => undefined);
  if (res.status >= 200 && res.status <= 299) return undefined;
  return res.status >= 300 && res.status < 400 ? `answered ${res.status}: a redirect is not followed` : `answered ${res.status}`;
}

/** Why a request's webhook headers are refused before its body is read, or undefined when they may be checked:
 *  present, a webhook-id of printable ASCII, a bounded signature list, a timestamp within HOOK_TOLERANCE_S. */
export function headersRefusal(headers: Record<string, string | string[] | undefined>, nowMs: number): string | undefined {
  const [id, timestamp, signatures] = ["webhook-id", "webhook-timestamp", "webhook-signature"].map((name) => headers[name]);
  if (typeof id !== "string" || typeof timestamp !== "string" || typeof signatures !== "string") return "missing_headers";
  if (!HOOK_ID.test(id) || signatures.length > MAX_SIGNATURES_CHARS) return "malformed_headers";
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(nowMs / 1000 - Number(timestamp)) > HOOK_TOLERANCE_S) return "stale_timestamp";
  return undefined;
}

/** Why a request is not signed by `secret`, or undefined when it is: `webhook-signature` lists signatures, space
 *  separated, and any one that matches passes; the timestamp is within HOOK_TOLERANCE_S; the key has MIN_KEY_BYTES. */
export const verify = (secret: string, headers: Record<string, string | string[] | undefined>, body: Buffer, nowMs: number): string | undefined => verifyWithKey(keyOf(secret), headers, body, nowMs);

/** `verify` under key bytes the caller derived from its secret: Standard Webhooks' are the secret's decoded `whsec_`
 *  key; a sender that signs the same message under the secret string's UTF-8 bytes (Composio's) passes those. */
export function verifyWithKey(key: Buffer, headers: Record<string, string | string[] | undefined>, body: Buffer, nowMs: number): string | undefined {
  const early = headersRefusal(headers, nowMs);
  if (early) return early;
  const [id, timestamp, signatures] = ["webhook-id", "webhook-timestamp", "webhook-signature"].map((name) => headers[name] as string);
  const expected = hmacWith(key, id!, timestamp!, body);
  // Compared all the same, so a short key costs what a good one does; it fails after.
  const matched = signatures!.split(" ").some((part) => {
    const [version, signature] = part.split(",");
    const given = Buffer.from(signature ?? "", "base64");
    return version === "v1" && given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (key.length < MIN_KEY_BYTES) return "short_key";
  return matched ? undefined : "bad_signature";
}
