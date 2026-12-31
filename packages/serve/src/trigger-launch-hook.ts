// The launch hook: a server started with AGENTRUN_LAUNCH_HOOK_URL and AGENTRUN_LAUNCH_HOOK_SECRET hands each trigger firing
// that would start a run to the host behind it instead (triggers.ts drive), and starts no run of its own for it. The host
// starts the run through the API (POST /v2/agents/{agent_id}/runs with `trigger_firing` and its own model_key, keys and
// max_cost_usd: the firing's run, under its key, on its trigger's target, triggers.ts handedStart) and answers 2xx,
// before or after that start (after: within LAUNCH_HOOK_LATE_START_MS of that 2xx, the firing's start_by). Any other
// answer, or none within LAUNCH_HOOK_TIMEOUT_MS, is a failed try of the firing under its trigger's retry policy
// (HookFailed), unless the host started its run. Unset, nothing changes.
// A 503 with a Retry-After (seconds, or an HTTP-date) asks for a moment: the firing is asked again after that time, and it
// is no try of it, for an hour from the first such answer (triggers.ts failedTry). A wake answered with a `wake` word goes
// by that word instead (run-wakes-host.ts).
// Off this machine the hook is https: a firing's input can carry a person's data, and the signature proves who sent it,
// not that no one else read it.
// The POST is signed as the outbound webhook's messages are (standard-webhooks.ts): `webhook-id` (the firing's id, the
// same each time it is handed), `webhook-timestamp` (Unix seconds) and `webhook-signature: v1,<base64 HMAC-SHA256 of
// "{id}.{timestamp}.{body}">` under the secret's key, so a host checks it with any Standard Webhooks library.
// With the hook set the install delivers no trigger message itself either: a message_run firing, and each later event of
// a conversation (triggers.ts send and converse), is handed to the same URL, signed the same way, as kind "message":
//   { kind: "message", firing_id, trigger_id, agent_id, run_id, conversation, input, fired_at }
// run_id is the run the trigger's target or the conversation's row names, conversation the conversation's key (null for
// a message_run firing), input what the run would be told (the payload in the same <trigger-payload untrusted> block a
// start carries). A start carries no kind. The host admits it and delivers it through POST /v2/runs/{run_id}/messages with
// `trigger_firing` { trigger_id, firing_id } (triggers.ts handedMessage), written with the trigger's origin, never the
// caller's. The answers: a 2xx records the firing sent to run_id, and the host may still deliver it within
// LAUNCH_HOOK_LATE_START_MS of that answer (its start_by); a 429, a 5xx or no answer is a failed try under the trigger's
// retry policy, as a start's (a 503 with a Retry-After waits as a start's does); any other is final, and the firing is
// skipped with the host's `code` (its JSON body's, else hook_failed and the status) as its reason. Nothing is ever
// delivered here instead: a host that does not know kind "message" answers 4xx (unknown_kind), and the event is skipped.
// A run's own wake (run-wakes.ts) says so: made_by_run true, from the server's own row alone, and earlier_firing_ids, the
// firings of it the host took and never delivered (run-wakes-host.ts, which also says how a wake's answer is read). A
// lead's says what of its runs woke it as `news` too (wake-run.ts RunNews), so a host reads no line of the text.
// A run's team (team.ts) says so: team { lead, name }, on a lead's start of a worker (agent_id's, input the task) and on
// a message to one, there with from, "lead" or the worker that wrote it. It is the server's own row's alone, never a
// request's. A message's input is the writer's words as they are: the host marks them as another agent's. A start's
// final no is told to the lead, by the answer's code and message; so is a message's. A message answered RUN_ASKS (4xx)
// waits and is handed again: its run waits on its person, whose answer it never is.
// Who delivers: trigger_firing on a message is taken only from a request a server token (AGENTRUN_TOKENS) opened naming
// no person (no AgentRun-Caller): the host's. A key made in the console, a console or owner session, or a server token
// with AgentRun-Caller is 403 forbidden at trigger_firing (server.ts byHost). RunCreate's trigger_firing keeps its rule:
// a host's start may name the person it starts the run for. A firing handed as kind "message" starts no run: RunCreate
// given it is 422 not_due (triggers.ts startRoom).
// Order: a conversation's events are handed in order. Its next event is handed only once the one before it was
// answered, 2xx or final: while an earlier one is due (being handed, or waiting after a 429, a 5xx or no answer),
// the next waits behind it (waits_on, BEHIND_EARLIER), store state that a restart keeps. Another conversation's events
// are not held by it. The hook is called for one firing of a trigger at a time (its drives run in line), so a host that
// holds its answer holds that trigger's next hand, start or message.
// Room: under max_active_runs, a message the host took for a run that has ended holds the trigger's room until it is
// delivered or its start_by passes (the store's reopensRun), as a start it took does: the delivery opens that run again.
import { fetch as undiciFetch } from "undici";
import { answerOf, keyBytes, MIN_KEY_BYTES, SECRET_PREFIX, signedRequest } from "./standard-webhooks.js";
import { type HostWake, hostWakeOf, takenWakeOf } from "./run-wakes-host.js";
import { isObject, type Json } from "./validate.js";
import type { RunNews } from "./wake-run.js";

export const LAUNCH_HOOK_URL_ENV = "AGENTRUN_LAUNCH_HOOK_URL";
export const LAUNCH_HOOK_SECRET_ENV = "AGENTRUN_LAUNCH_HOOK_SECRET";
/** How long the host has to answer a firing, its connection included. */
export const LAUNCH_HOOK_TIMEOUT_MS = 10_000;
/** How long after its 2xx a host that answered without starting the firing's run may still start it (one start, under
 *  the firing: triggers.ts handedStart). From the answer, not from fired_at: a catch-up, a firing that waited on its
 *  trigger's max_active_runs, or one a stop cut short and the next start handed again reaches the host late, and its
 *  host gets the same 10 minutes as any. */
export const LAUNCH_HOOK_LATE_START_MS = 10 * 60_000;

/** A host this machine alone answers: localhost, 127.0.0.0/8 or ::1, as URL writes them (lower case, IPv4 in four parts,
 *  IPv6 in brackets and shortest form). */
export const loopback = (hostname: string): boolean => hostname === "localhost" || hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(hostname);

/** The hook a server hands its firings to: where, and the secret it signs with. `bound`: a test's seam, a signal that can
 *  cut a POST before LAUNCH_HOOK_TIMEOUT_MS, never after: the 10 s bound is always set as well. */
export type LaunchHook = { readonly url: string; readonly secret: string; readonly bound?: (ms: number) => AbortSignal };

/** What the host is sent for a firing: its id (the message's webhook-id too), its trigger, the agent and the revision a
 *  run would start on now, the run's input as the trigger gives it, the firing's time, and the trigger's cap: the most
 *  its run may cost, which the host's own max_cost_usd may lower and never raise. The firing keeps the lowest cap any
 *  hand of it told (FiringRow.hooked): a retry sends the lower of it and the target's cap by then, and the host's start
 *  runs under the lower of it and the target's cap at the start (toldCap), never past what the host was last told. A
 *  null means the agent's default when the host starts the run. */
export type HookFiring = { source_kind?: "device"; firing_id: string; trigger_id: string; agent_id: string; revision_id: string | null; input: Json; fired_at: string; max_cost_usd: number | null; /** A lead's start of a worker: the lead's run, and the worker's name. */ team?: { lead: string; name: string } };
/** What the host is sent for a message firing (the header's kind "message"): the run it is for, and the conversation it is
 *  an event of (null for a message_run firing). */
export type HookMessage = { kind: "message"; firing_id: string; trigger_id: string; agent_id: string; run_id: string; conversation: string | null; input: Json; fired_at: string; /** The run it is for set this wake itself. */ made_by_run?: true; /** The wake's firings the host took and never delivered, oldest first; left out when there are none. */ earlier_firing_ids?: readonly string[]; /** A lead's wake: each thing of its runs that woke it, oldest first. */ news?: readonly RunNews[]; /** A message in a team: the lead's run, the worker it is for, and who wrote it, "lead" or a worker's name. */ team?: { lead: string; name: string; from: string } };

/** A handed firing's cap: the lower of the lowest its hook told the host (`told`) and its target's now, so a target
 *  lowered after the hand lowers it and one raised after never raises it. A told null (the agent's default) takes the
 *  cap the target has gained since, which the agent's default still bounds at the host's start (TriggerTargets.start). */
export function toldCap(told: number | null, now: number | undefined): number | null {
  if (now === undefined) return told;
  return told === null ? now : Math.min(told, now);
}

/** The host's answer: taken (2xx); or `stopped`, the server's stop cut it short and the firing is left as it was. Any
 *  other answer, or none, is a HookFailed. */
export type Handed = { taken: true; /** A wake's: the host will bring it to the run no more, for nobody can say whether the run heard it. */ missed?: true; /** A wake's: the turn the host made for it is still open, and it is asked again after this. */ openMs?: number } | { stopped: true };

/** Why the hook did not take a firing, a failed try of it (triggers.ts answered): `failure` is the status the host
 *  answered, `timeout` or `unreachable`. No answer, no connection, a 5xx or a 429 is `retryable`, tried again under the
 *  trigger's retry policy; any other answer fails the firing. Its code is hook_failed, and its words begin with it and
 *  the failure, so a firing's error and reason say which. */
/** `retryAfterMs`: how long a 503's Retry-After asks to wait, when it names a wait.
 *  `hostCode`: the `code` of the host's JSON answer to a 4xx, when it gave one (a short snake_case word); `wake`: what it
 *  said of a run's own wake, whatever the status, with its `code` beside it (`wakeCode`); `hostWords`: a 4xx's `message`,
 *  the words a lead reads of its start or message (team.ts). */
export class HookFailed extends Error {
  override name = "HookFailed";
  readonly code = "hook_failed";
  readonly retryable: boolean;
  constructor(readonly failure: number | "timeout" | "unreachable", why: string, readonly hostCode?: string, readonly wake?: HostWake, readonly wakeCode?: string, readonly hostWords?: string, readonly retryAfterMs?: number) {
    super(`hook_failed (${failure}): the launch hook ${why}, so its host did not take this firing.`);
    this.retryable = typeof failure !== "number" || failure >= 500 || failure === 429;
  }
}

/** The launch hook `given` sets (the URL from the environment, the secret as the server holds its own), or undefined when
 *  neither is set. Throws, in words that never hold the secret, when one is set without the other, the URL is not https
 *  (http only to loopback) or holds a user or password, or the secret is not a `whsec_` secret of MIN_KEY_BYTES or more. */
export function launchHookFrom(given: { url?: string | undefined; secret?: string | undefined }): LaunchHook | undefined {
  const url = given.url?.trim() || undefined;
  const secret = given.secret?.trim() || undefined;
  if (!url && !secret) return undefined;
  if (!secret) throw new Error(`${LAUNCH_HOOK_URL_ENV} is set without ${LAUNCH_HOOK_SECRET_ENV}: the launch hook signs every firing it hands over. Set both, or neither.`);
  if (!url) throw new Error(`${LAUNCH_HOOK_SECRET_ENV} is set without ${LAUNCH_HOOK_URL_ENV}: the launch hook needs the host's URL. Set both, or neither.`);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${LAUNCH_HOOK_URL_ENV} is not a URL: give the host's http or https address for firings.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error(`${LAUNCH_HOOK_URL_ENV} is an http or https address, not ${parsed.protocol}`);
  if (parsed.protocol === "http:" && !loopback(parsed.hostname)) {
    throw new Error(`${LAUNCH_HOOK_URL_ENV} is http to ${parsed.hostname}: a firing's input can carry a person's data, so a hook off this machine is https. Plain http is for 127.0.0.0/8, ::1 or localhost alone.`);
  }
  if (parsed.username || parsed.password) throw new Error(`${LAUNCH_HOOK_URL_ENV} holds no user or password: the host checks the signature.`);
  if (!secret.startsWith(SECRET_PREFIX)) throw new Error(`${LAUNCH_HOOK_SECRET_ENV} is a Standard Webhooks secret: ${SECRET_PREFIX} and its key in base64.`);
  if (keyBytes(secret) < MIN_KEY_BYTES) throw new Error(`${LAUNCH_HOOK_SECRET_ENV}'s key is shorter than ${MIN_KEY_BYTES} bytes: make one of 32 random bytes.`);
  return { url, secret };
}

/** Where `hook` sends, for the start's banner: its origin alone, never a path or query that may hold a token. */
export const hookOrigin = (hook: LaunchHook): string => new URL(hook.url).origin;

/** The wait a Retry-After asks for from `now`, in ms: its seconds, or until its HTTP-date. Undefined for none, one that
 *  does not read, or a wait of zero or less. */
function askedWait(said: string | null, now: number): number | undefined {
  const text = said?.trim() ?? "";
  // The shape first: Date.parse takes some of what is neither.
  const ms = /^\d+$/.test(text) ? Number(text) * 1000 : /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(text) ? Date.parse(text) - now : NaN;
  return ms > 0 ? ms : undefined;
}

/** `firing` handed to `hook`: one signed POST of it, stamped at `now` (the triggers' clock), within the hook's bound and
 *  cut by `stop`. A redirect is not followed. Throws HookFailed when the host does not take it. */
export async function handToHost(hook: LaunchHook, firing: HookFiring | HookMessage, stop: AbortSignal, now: () => number = Date.now): Promise<Handed> {
  const body = JSON.stringify(firing);
  const timestamp = String(Math.floor(now() / 1000));
  const headers = signedRequest(hook.secret, firing.firing_id, timestamp, body, "agentrun-serve-launch-hook/1");
  const signal = AbortSignal.any([AbortSignal.timeout(LAUNCH_HOOK_TIMEOUT_MS), ...(hook.bound ? [hook.bound(LAUNCH_HOOK_TIMEOUT_MS)] : []), stop]);
  let res: Awaited<ReturnType<typeof undiciFetch>>;
  try {
    res = await undiciFetch(hook.url, { method: "POST", redirect: "manual", signal, headers, body });
  } catch (error) {
    if (stop.aborted) return { stopped: true };
    if ((error as Error).name === "TimeoutError" || signal.aborted) throw new HookFailed("timeout", `did not answer in ${LAUNCH_HOOK_TIMEOUT_MS / 1000} s`);
    const code = (error as { cause?: { code?: unknown } }).cause?.code;
    throw new HookFailed("unreachable", `was not reached${typeof code === "string" ? ` (${code})` : ""}`);
  }
  // A 2xx's body is not read: the run the host started is found by the firing's key, never by what it says. A 4xx's
  // code is the reason a message firing is skipped with. A run's own wake has its answer read whatever the status.
  const ofWake = "made_by_run" in firing && firing.made_by_run === true;
  const refused = res.status >= 400 && res.status < 500;
  const said = ofWake || refused ? await saidOf(res) : undefined;
  const code = codeOf(said);
  const asked = res.status === 503 ? askedWait(res.headers.get("retry-after"), now()) : undefined;
  const failure = await answerOf(res);
  const wake = ofWake ? hostWakeOf(said) : undefined;
  if (failure === undefined && wake === undefined) return { taken: true, ...(ofWake ? takenWakeOf(said) : {}) };
  throw new HookFailed(res.status, failure ?? `answered "${wake!.kind}" of the wake`, refused ? code : undefined, wake, ofWake ? code : undefined, refused ? wordsOf(said) : undefined, asked);
}

/** The most of an answer's body read for its code. */
const CODE_BODY_BYTES = 4096;
/** The most of a host's words kept. */
const HOST_WORDS_MAX = 500;
/** The host's code for a message in a team whose run waits on its person, or at its cap. */
export const RUN_ASKS = "run_asks";

/** The `code` of a host's JSON answer: a snake_case word of 64 characters or fewer; undefined for any other. */
function codeOf(said: unknown): string | undefined {
  const code = isObject(said) ? said.code : undefined;
  return typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : undefined;
}

/** The `message` of a host's JSON answer, on one line and cut; undefined for any other. */
function wordsOf(said: unknown): string | undefined {
  const words = isObject(said) && typeof said.message === "string" ? said.message.replace(/\s+/g, " ").trim() : "";
  return words ? Array.from(words).slice(0, HOST_WORDS_MAX).join("") : undefined;
}

/** A host's JSON answer, of CODE_BODY_BYTES at most; undefined for any other body, or one that does not read. */
async function saidOf(res: Awaited<ReturnType<typeof undiciFetch>>): Promise<unknown> {
  const reader = res.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = (await reader.read()) as { done: boolean; value?: Uint8Array };
      if (done || !value) break;
      chunks.push(value);
      size += value.byteLength;
      if (size > CODE_BODY_BYTES) return undefined;
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return undefined;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
