// The email relay hook: a server started with AGENTRUN_EMAIL_HOOK_URL and AGENTRUN_EMAIL_HOOK_SECRET sends no mail of its
// own. Each email_send call of a run is handed to the host behind the hook instead (email/tools.ts), which decides whom
// it may go to and sends it from its own sender: the host owns the mailbox, the recipients it allows, its limits and its
// sender's reputation, as the launch hook's host owns a firing's start. The other email tools (search, read, draft,
// file) read and change a mailbox this server then has none of, so they are not offered (capabilities say why).
// Unset, nothing changes: the tools run on the server's one email account (email/account.ts).
//
// The POST is signed as the launch hook's are (standard-webhooks.ts), under the email hook's own secret, its webhook-id
// the call's `event_id` (`<run_id>:<call id>`), the same on a retry:
//   { kind: "email_send", event_id, run_id, agent_id, to, cc, subject, text, in_reply_to }
// The answers: 2xx `{ "message_id": "..." }`, sent; a 4xx `{ "code", "message", "fix"? }`, refused for good in the host's
// words (and its fix), never tried again; a 5xx, a redirect, no answer within EMAIL_HOOK_TIMEOUT_MS or no connection is
// tried once more after EMAIL_HOOK_RETRY_MS, then the send failed. Either way the run is told in the tool's answer, and
// the run ends failed in those words (paid-calls.ts stopRun): a run whose mail did not go never reads completed.
//
// The secret is the server's alone (runner/runner-check.ts SERVER_ONLY), so a runner never signs a send itself: it is
// put to the server's relay as the launch hook's asks are (learning-judge.ts emailSendOf), in its process when the runner
// is beside the server, else through the store.
import { fetch as undiciFetch } from "undici";
import { hostWordsOf, type EmailSendAsk, type HostVerdict } from "./learning-judge.js";
import { keyBytes, MIN_KEY_BYTES, SECRET_PREFIX, signedRequest } from "./standard-webhooks.js";
import { type LaunchHook, loopback } from "./trigger-launch-hook.js";

export const EMAIL_HOOK_URL_ENV = "AGENTRUN_EMAIL_HOOK_URL";
export const EMAIL_HOOK_SECRET_ENV = "AGENTRUN_EMAIL_HOOK_SECRET";
/** How long the host has to answer one try of a send, its connection included. */
export const EMAIL_HOOK_TIMEOUT_MS = 15_000;
/** How long a send waits before its one more try, after a 5xx or no answer. */
export const EMAIL_HOOK_RETRY_MS = 2_000;
/** The whole send's bound, from its ask to its answer: both tries and the wait between them, with room to spare. */
export const EMAIL_SEND_MS = 2 * EMAIL_HOOK_TIMEOUT_MS + EMAIL_HOOK_RETRY_MS + 3_000;
/** The most bytes of the host's answer read. */
const ANSWER_MAX_BYTES = 16 * 1024;
/** A code as the host may name it: lower case, digits and underscores; any other is left out. */
const CODE = /^[a-z0-9_]{1,64}$/;
/** The longest message id kept from the host's answer (RFC 5322's line). */
const MESSAGE_ID_MAX = 998;

/** The email hook `given` sets (the URL from the environment, the secret as the server holds its own), or undefined when
 *  neither is set. Throws, in words that never hold the secret, when one is set without the other, the URL is not https
 *  (http only to loopback) or holds a user or password, or the secret is not a `whsec_` secret of MIN_KEY_BYTES or more. */
export function emailHookFrom(given: { url?: string | undefined; secret?: string | undefined }): LaunchHook | undefined {
  const url = given.url?.trim() || undefined;
  const secret = given.secret?.trim() || undefined;
  if (!url && !secret) return undefined;
  if (!secret) throw new Error(`${EMAIL_HOOK_URL_ENV} is set without ${EMAIL_HOOK_SECRET_ENV}: the email hook signs every send it hands over. Set both, or neither.`);
  if (!url) throw new Error(`${EMAIL_HOOK_SECRET_ENV} is set without ${EMAIL_HOOK_URL_ENV}: the email hook needs the host's URL. Set both, or neither.`);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${EMAIL_HOOK_URL_ENV} is not a URL: give the host's http or https address for sends.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error(`${EMAIL_HOOK_URL_ENV} is an http or https address, not ${parsed.protocol}`);
  if (parsed.protocol === "http:" && !loopback(parsed.hostname)) {
    throw new Error(`${EMAIL_HOOK_URL_ENV} is http to ${parsed.hostname}: a send carries a person's mail, so a hook off this machine is https. Plain http is for 127.0.0.0/8, ::1 or localhost alone.`);
  }
  if (parsed.username || parsed.password) throw new Error(`${EMAIL_HOOK_URL_ENV} holds no user or password: the host checks the signature.`);
  if (!secret.startsWith(SECRET_PREFIX)) throw new Error(`${EMAIL_HOOK_SECRET_ENV} is a Standard Webhooks secret: ${SECRET_PREFIX} and its key in base64.`);
  if (keyBytes(secret) < MIN_KEY_BYTES) throw new Error(`${EMAIL_HOOK_SECRET_ENV}'s key is shorter than ${MIN_KEY_BYTES} bytes: make one of 32 random bytes.`);
  return { url, secret };
}

/** One try's outcome: a verdict (sent, or refused for good), or `again`, words for why another try may land. */
type Try = { readonly verdict: HostVerdict } | { readonly again: string };

/** The host's answer body, its first ANSWER_MAX_BYTES, as JSON; undefined when there is none, it is longer, or it does
 *  not read. */
async function bodyOf(res: Awaited<ReturnType<typeof undiciFetch>>): Promise<Record<string, unknown> | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (const reader = res.body?.getReader(); reader; ) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.length) > ANSWER_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** One signed POST of `ask` to `hook`, cut at `left` ms or by `stop`. A redirect is not followed. Never throws. */
async function tryOnce(hook: LaunchHook, ask: EmailSendAsk, left: number, stop: AbortSignal | undefined, now: () => number): Promise<Try> {
  const body = JSON.stringify(ask);
  const headers = signedRequest(hook.secret, ask.event_id, String(Math.floor(now() / 1000)), body, "agentrun-serve-email-hook/1");
  const signal = AbortSignal.any([AbortSignal.timeout(left), ...(hook.bound ? [hook.bound(left)] : []), ...(stop ? [stop] : [])]);
  let res: Awaited<ReturnType<typeof undiciFetch>>;
  try {
    res = await undiciFetch(hook.url, { method: "POST", redirect: "manual", signal, headers, body });
  } catch (error) {
    if (stop?.aborted) return { verdict: { unjudged: "the server stopped before the host answered" } };
    if ((error as Error).name === "TimeoutError" || signal.aborted) return { again: `the host did not answer within ${Math.round(left / 1000)} s` };
    return { again: "the host was not reached" };
  }
  if (res.status >= 200 && res.status <= 299) {
    const answer = await bodyOf(res);
    const id = answer?.message_id;
    return { verdict: { keep: true, ...(typeof id === "string" && id.length > 0 && id.length <= MESSAGE_ID_MAX ? { message_id: id } : {}) } };
  }
  if (res.status >= 400 && res.status <= 499) {
    const answer = (await bodyOf(res)) ?? {};
    const message = hostWordsOf(answer.message) ?? `the host refused it (${res.status})`;
    const fix = hostWordsOf(answer.fix);
    return { verdict: { refused: true, message, ...(typeof answer.code === "string" && CODE.test(answer.code) ? { category: answer.code } : {}), ...(fix ? { fix } : {}) } };
  }
  await res.body?.cancel().catch(() => undefined);
  return { again: res.status >= 300 && res.status < 400 ? `the host answered ${res.status}, a redirect, which is not followed` : `the host answered ${res.status}` };
}

/** `ask` sent to `hook`'s host: its answer as a verdict (sent: `keep`, with the host's `message_id`; refused for good: `refused`, the host's words, its
 *  code as `category` and its `fix`), or, after a second try that did not land either, `unjudged` in words that say why.
 *  Both tries end by `until` (ms on `now`'s clock), each within EMAIL_HOOK_TIMEOUT_MS, and `stop` cuts them. Never throws. */
export async function sendToEmailHost(hook: LaunchHook, ask: EmailSendAsk, until: number, stop?: AbortSignal, now: () => number = Date.now, sleep: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms))): Promise<HostVerdict> {
  let why = "the host was not asked in time";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) {
      if (stop?.aborted) return { unjudged: "the server stopped before the host answered" };
      await sleep(Math.min(EMAIL_HOOK_RETRY_MS, Math.max(0, until - now())));
    }
    const left = Math.min(EMAIL_HOOK_TIMEOUT_MS, until - now());
    if (left <= 0) break;
    const tried = await tryOnce(hook, ask, left, stop, now);
    if ("verdict" in tried) return tried.verdict;
    why = tried.again;
  }
  return { unjudged: why };
}

/** The tools with a mailbox of their own (email_search, email_read, email_draft, email_file), which a server that sends
 *  through its host has none of. */
const MAILBOX_TOOLS: ReadonlySet<string> = new Set(["email_search", "email_read", "email_draft", "email_file"]);
/** Why a mailbox tool is unavailable on a server with an email hook, as capabilities say it. */
export const MAILBOX_UNAVAILABLE = "This server sends mail through its host (its email hook) and has no mailbox to read, draft in or file in: connect a mail app such as Gmail to read and file mail.";

/** `tools` (capabilities.tools) as a server with an email hook offers them: the mailbox tools unavailable, saying why;
 *  email_send and every other tool as they were. */
export function emailHookTools<T extends { readonly name: string; readonly available: boolean }>(tools: readonly T[]): T[] {
  return tools.map((tool) => (MAILBOX_TOOLS.has(tool.name) ? ({ ...tool, available: false, reason: MAILBOX_UNAVAILABLE } as T) : tool));
}
