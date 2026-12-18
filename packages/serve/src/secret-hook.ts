// The secret hook: a runner started with AGENTRUN_SECRET_HOOK_URL and AGENTRUN_SECRET_HOOK_SECRET takes the 1Password
// values its runs are granted from the host behind the hook, per run, and holds no 1Password token of its own (host-keys
// mode). The host keeps each workspace's own connection and grants; this install never reads OP_SERVICE_ACCOUNT_TOKEN,
// from its environment or from Settings, and never loads the 1Password SDK. A process started in this mode with
// OP_SERVICE_ACCOUNT_TOKEN set refuses to start (hostKeysRefusal).
//
// Each ask is a POST signed as the launch hook's are (standard-webhooks.ts), under the secret hook's own secret, its
// webhook-id the ask's `event_id` (`<run_id>:<claim_epoch>:<uuid>`, the same on its retry). Two kinds:
//   { kind: "secret_names", event_id, run_id, agent_id, claim_epoch }                     → { names: [...] }
//   { kind: "secret_values", event_id, run_id, agent_id, claim_epoch, purpose, names, refs } → { values, refs, mask, refused }
// `purpose` is `command` (values for one command), `mask` (values for the run's redactor and screen masks alone) or
// `mask_workspace` (every grant's value in the run's workspace, as bare `mask` values). Every name or ref asked is answered
// in exactly one of `values`, `refs` or `refused`; `refused` holds a code per name or ref. A value is kept only for what
// was asked, and only when it passes this install's own check (valueRefusal).
//
// Each try has SECRET_HOOK_TIMEOUT_MS. A 5xx, no answer or no connection is tried once more after SECRET_HOOK_RETRY_MS; a
// 4xx or a redirect is final. SECRET_ASK_MS bounds the whole ask, and the caller's signal cuts it sooner. At most
// SECRET_ANSWER_MAX_BYTES of an answer is read. Values never pass through the store: the runner that holds the claim asks.
import { randomUUID } from "node:crypto";
import { fetch as undiciFetch } from "undici";
import { ApiError } from "./errors.js";
import { MIN_SECRET } from "./redact/secrets.js";
import { secret } from "./secrets.js";
import { keyBytes, MIN_KEY_BYTES, SECRET_PREFIX, signedRequest } from "./standard-webhooks.js";
import { loopback } from "./trigger-launch-hook.js";

export const SECRET_HOOK_URL_ENV = "AGENTRUN_SECRET_HOOK_URL";
export const SECRET_HOOK_SECRET_ENV = "AGENTRUN_SECRET_HOOK_SECRET";
/** One try's bound, its connection included. */
export const SECRET_HOOK_TIMEOUT_MS = 10_000;
/** The wait before the one more try after a 5xx, no answer or no connection. */
export const SECRET_HOOK_RETRY_MS = 1_000;
/** The whole ask's bound: both tries, the wait between them, and room to spare. */
export const SECRET_ASK_MS = 2 * SECRET_HOOK_TIMEOUT_MS + SECRET_HOOK_RETRY_MS + 2_000;
/** The most bytes of an answer read. */
export const SECRET_ANSWER_MAX_BYTES = 256 * 1024;
/** The most bytes of an ask sent. */
export const SECRET_ASK_MAX_BYTES = 16 * 1024;
/** The most names, and the most refs, in one ask. */
export const SECRET_ASK_MAX_ITEMS = 32;
/** The longest value taken. */
const VALUE_MAX_BYTES = 64 * 1024;
/** A code as the host names it. */
const CODE = /^[a-z0-9_]{1,64}$/;

/** The hook a runner asks: where, the secret it signs with, and a test's seam that can cut a try sooner. */
export type SecretHook = { readonly url: string; readonly secret: string; readonly bound?: (ms: number) => AbortSignal };

/** Who asks: the run, its claim's epoch and its agent. */
export type SecretClaim = { readonly runId: string; readonly epoch: number; readonly agentId: string };

export type SecretPurpose = "command" | "mask" | "mask_workspace";

/** The host's words for each refusal code, as a command's refusal line says them. */
export const REFUSAL_WORDS: Readonly<Record<string, string>> = {
  not_enabled: "1Password is not enabled for this workspace",
  not_connected: "this workspace has no 1Password connected",
  not_granted: "it is not granted to this agent",
  connection_failed: "1Password refused the workspace's connection",
  rate_limited: "1Password's rate limit",
  unreachable: "1Password was not reached",
  value_refused: "its value was refused (too short, too long, or shaped like a credential no command is given)",
  unsupported: "this kind of reference is not supported here",
  unresolved: "1Password did not find it (its item or field was renamed or deleted)",
  // An ask's one retry under the same webhook-id, after the host had already answered the first try: that answer was lost
  // on the way (a slow 1Password read past the try's time), and the host gives no second.
  replayed: "the host already answered this ask; the first answer was lost (a slow 1Password read?)",
};

/** Words for `code`, ending with the code itself, never the host's free text. */
export const refusalWords = (code: string): string => (Object.hasOwn(REFUSAL_WORDS, code) ? `${REFUSAL_WORDS[code]} (${code})` : `the host refused it (${CODE.test(code) ? code : "no code"})`);

/** A 1Password service account token anywhere in a value: never held, whatever the host answers. */
const ACCOUNT_TOKEN = /ops_[A-Za-z0-9_-]{20,}/;
/** The inference credentials (a model provider's key) no command is given: at a value's start, or after a scheme or a
 *  separator (`Bearer sk-ant-…`, `key=sk-proj-…`), where a header or a variable carries one. */
const INFERENCE = /(?:^|[^A-Za-z0-9_-])(?:sk-(?:ant-|proj-|svcacct-)|sk-[A-Za-z0-9_-]{40,}|AIza|xai-|gsk_|r8_|hf_|pplx-|fw_)/;

/** Why this install refuses `value` (a code of REFUSAL_WORDS), or undefined when it is kept. `forMask`: a value held only
 *  to mask it, never given to a command, so an inference credential's shape is kept (masked) there. */
export function valueRefusal(value: unknown, forMask = false): string | undefined {
  if (typeof value !== "string" || value.length < MIN_SECRET || Buffer.byteLength(value) > VALUE_MAX_BYTES) return "value_refused";
  return ACCOUNT_TOKEN.test(value) || (!forMask && INFERENCE.test(value)) ? "value_refused" : undefined;
}

/** The hook `given` sets, or undefined when neither is set. Throws, in words that never hold the secret, when one is set
 *  without the other, the URL is not https (http only to loopback) or holds a user or password, or the secret is not a
 *  `whsec_` secret of MIN_KEY_BYTES or more. */
export function secretHookFrom(given: { url?: string | undefined; secret?: string | undefined }): SecretHook | undefined {
  const url = given.url?.trim() || undefined;
  const key = given.secret?.trim() || undefined;
  if (!url && !key) return undefined;
  if (!key) throw new Error(`${SECRET_HOOK_URL_ENV} is set without ${SECRET_HOOK_SECRET_ENV}: the secret hook signs every ask. Set both, or neither.`);
  if (!url) throw new Error(`${SECRET_HOOK_SECRET_ENV} is set without ${SECRET_HOOK_URL_ENV}: the secret hook needs the host's URL. Set both, or neither.`);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${SECRET_HOOK_URL_ENV} is not a URL: give the host's https address.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error(`${SECRET_HOOK_URL_ENV} is an http or https address, not ${parsed.protocol}`);
  if (parsed.protocol === "http:" && !loopback(parsed.hostname)) throw new Error(`${SECRET_HOOK_URL_ENV} is http to ${parsed.hostname}: an answer carries secret values, so a hook off this machine is https. Plain http is for 127.0.0.0/8, ::1 or localhost alone.`);
  if (parsed.username || parsed.password) throw new Error(`${SECRET_HOOK_URL_ENV} holds no user or password: the host checks the signature.`);
  if (!key.startsWith(SECRET_PREFIX)) throw new Error(`${SECRET_HOOK_SECRET_ENV} is a Standard Webhooks secret: ${SECRET_PREFIX} and its key in base64.`);
  if (keyBytes(key) < MIN_KEY_BYTES) throw new Error(`${SECRET_HOOK_SECRET_ENV}'s key is shorter than ${MIN_KEY_BYTES} bytes: make one of 32 random bytes.`);
  return { url, secret: key };
}

/** Whether `env` turns host-keys mode on: its hook URL set. A lease in such a process never reads a token, even when
 *  it was handed no hook (then it refuses every reference). */
export const hostKeysOn = (env: NodeJS.ProcessEnv): boolean => Boolean(env[SECRET_HOOK_URL_ENV]?.trim());

/** What a write of this server's own 1Password connection or grants is told in host-keys mode. */
export const HOST_MANAGED = "1Password keys on this server come from its host, per run: there is no token or grant to save here.";
/** The 409 a write of this server's own 1Password connection or grants answers in host-keys mode. */
export const hostManaged = (): ApiError => new ApiError("host_managed", HOST_MANAGED);

let processHook: { readonly hook: SecretHook | undefined } | undefined;
/** This process's hook: its URL from its environment and its secret as the process holds its own (secrets.ts). Read
 *  once; a start checks it first (cli.ts, runner/main.ts), so a malformed one stops there. One that does not parse here
 *  is none, and a lease in host-keys mode with no hook refuses every reference. */
export function processSecretHook(): SecretHook | undefined {
  try {
    processHook ??= { hook: secretHookFrom({ url: process.env[SECRET_HOOK_URL_ENV], secret: secret(SECRET_HOOK_SECRET_ENV) }) };
  } catch {
    processHook = { hook: undefined };
  }
  return processHook.hook;
}

/** Why a process must not start, in words that hold no value, or undefined: its secret hook half set or malformed
 *  (secretHookFrom), or set with the 1Password token `tokenName` beside it, read as the process holds it (`read`). */
export function hostKeysRefusal(read: (name: string) => string | undefined, tokenName: string): string | undefined {
  let hook: SecretHook | undefined;
  try {
    hook = secretHookFrom({ url: read(SECRET_HOOK_URL_ENV), secret: read(SECRET_HOOK_SECRET_ENV) });
  } catch (error) {
    return (error as Error).message;
  }
  if (!hook || !read(tokenName)?.trim()) return undefined;
  return `${tokenName} is set, and this process takes 1Password values per run from its host (${SECRET_HOOK_URL_ENV}): it holds no 1Password token of its own. Unset ${tokenName} where it starts.`;
}

/** What an ask answers: the host's JSON object, or why there is none (`code`: the host's own, for a 4xx). */
export type HostAnswer = { readonly answer: Record<string, unknown> } | { readonly failed: string; readonly code?: string; readonly late?: true };

type Try = HostAnswer | { readonly again: string };

/** The first SECRET_ANSWER_MAX_BYTES of `res` as a JSON object; undefined when it is longer, empty or not one; `cut`
 *  when the body stopped before its end (the connection closed, or the try's time ran out, while it was read). */
async function bodyOf(res: Awaited<ReturnType<typeof undiciFetch>>): Promise<Record<string, unknown> | "cut" | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (const reader = res.body?.getReader(); reader; ) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.length) > SECRET_ANSWER_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    return "cut";
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

async function tryOnce(hook: SecretHook, id: string, body: string, left: number, stop: AbortSignal | undefined, now: () => number): Promise<Try> {
  const headers = { ...signedRequest(hook.secret, id, String(Math.floor(now() / 1000)), body, "agentrun-serve-secret-hook/1"), "cache-control": "no-store" };
  const signal = AbortSignal.any([AbortSignal.timeout(left), ...(hook.bound ? [hook.bound(left)] : []), ...(stop ? [stop] : [])]);
  let res: Awaited<ReturnType<typeof undiciFetch>>;
  try {
    res = await undiciFetch(hook.url, { method: "POST", redirect: "manual", signal, headers, body });
  } catch {
    if (stop?.aborted) return { failed: "the ask was cut before the host answered", late: true };
    return { again: signal.aborted ? `the host did not answer within ${Math.round(left / 1000)} s` : "the host was not reached" };
  }
  if (res.status >= 200 && res.status <= 299) {
    const answer = await bodyOf(res);
    if (stop?.aborted) return { failed: "the ask was cut before the host answered", late: true };
    // A body cut part way is no answer the host gave: tried again, as a try that got none, within the ask's time.
    if (answer === "cut") return { again: signal.aborted ? `the host did not answer within ${Math.round(left / 1000)} s` : "the host's answer was cut off" };
    return answer ? { answer } : { failed: `the host's answer was not a JSON object of at most ${SECRET_ANSWER_MAX_BYTES / 1024} KiB` };
  }
  if (res.status >= 400 && res.status <= 499) {
    const read = await bodyOf(res);
    const code = typeof read === "object" ? read.code : undefined;
    if (typeof code !== "string" || !CODE.test(code)) return { failed: `the host refused the ask (${res.status})` };
    return { failed: Object.hasOwn(REFUSAL_WORDS, code) ? refusalWords(code) : `the host refused the ask (${code})`, code };
  }
  await res.body?.cancel().catch(() => undefined);
  if (res.status >= 300 && res.status <= 399) return { failed: `the host answered ${res.status}, a redirect, which is not followed` };
  return { again: `the host answered ${res.status}` };
}

/** `ask` (its kind and fields; the claim's ids are added) sent to `hook`'s host: its answer, or why there is none, in
 *  words that never hold a value. Never throws. */
export async function askHost(hook: SecretHook, claim: SecretClaim, ask: { readonly kind: "secret_names" } | { readonly kind: "secret_values"; readonly purpose: SecretPurpose; readonly names: readonly string[]; readonly refs: readonly string[] }, stop?: AbortSignal, now: () => number = Date.now, sleep: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms))): Promise<HostAnswer> {
  const id = `${claim.runId}:${claim.epoch}:${randomUUID()}`;
  const body = JSON.stringify({ ...ask, event_id: id, run_id: claim.runId, agent_id: claim.agentId, claim_epoch: claim.epoch });
  if (Buffer.byteLength(body) > SECRET_ASK_MAX_BYTES) return { failed: `the ask is longer than ${SECRET_ASK_MAX_BYTES / 1024} KiB` };
  const until = now() + SECRET_ASK_MS;
  let why = "the host was not asked in time";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await sleep(Math.min(SECRET_HOOK_RETRY_MS, Math.max(0, until - now())));
    if (stop?.aborted) return { failed: "the ask was cut before the host answered", late: true };
    const left = Math.min(SECRET_HOOK_TIMEOUT_MS, until - now());
    if (left <= 0) break;
    const tried = await tryOnce(hook, id, body, left, stop, now);
    if (!("again" in tried)) return tried;
    why = tried.again;
  }
  return { failed: why };
}

/** A secret_values answer read against what was asked: each asked name and ref in exactly one of `values`, `refs` or
 *  `refused` (refused words), the bare `mask` values, and nothing that was not asked. A value this install refuses
 *  (valueRefusal; `forMask` for a mask purpose's) is refused; one asked and not answered is refused too. */
export function valuesOf(answer: Record<string, unknown>, asked: { readonly names: readonly string[]; readonly refs: readonly string[] }, forMask = false): { values: Record<string, string>; refs: Record<string, string>; mask: string[]; refused: Record<string, string> } {
  const record = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
  const given = { values: record(answer.values), refs: record(answer.refs), refused: record(answer.refused) };
  const values = Object.create(null) as Record<string, string>;
  const refs = Object.create(null) as Record<string, string>;
  const refused = Object.create(null) as Record<string, string>;
  const take = (key: string, from: Record<string, unknown>, into: Record<string, string>) => {
    if (Object.hasOwn(given.refused, key)) return void (refused[key] = refusalWords(String(given.refused[key])));
    if (!Object.hasOwn(from, key)) return void (refused[key] = "the host did not answer for it");
    const why = valueRefusal(from[key], forMask);
    if (why) refused[key] = refusalWords(why);
    else into[key] = from[key] as string;
  };
  for (const name of asked.names) take(name, given.values, values);
  for (const ref of asked.refs) take(ref, given.refs, refs);
  const mask = Array.isArray(answer.mask) ? answer.mask.filter((value): value is string => valueRefusal(value, true) === undefined) : [];
  return { values, refs, mask, refused };
}
