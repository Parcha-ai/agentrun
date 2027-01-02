// The host's judge of what an agent learns, on an API-only server (AGENTRUN_API_ONLY): before a run's learning end keeps
// a correction line or a compiled workflow, the launch hook's host is asked whether it may (trigger-launch-hook.ts: the
// same URL and secret, the same Standard Webhooks signature), with `kind` in the signed body saying which:
//   - `learning_correction`: corrections.md as the merge would save it (`file`, served to every later run under
//     `# Learned`) and the line this round adds to it (`line`);
//   - `learning_workflow`: a compiled draft that passed every other check, its workflow.json and README.md, and the
//     README's description (its front matter's), the line a run's learned_workflow tool shows the model.
// The host answers 2xx with `{"verdict": "keep"}` or `{"verdict": "refuse", "category": "..."}`. Any other answer, none
// within LEARNING_JUDGE_MS, or no hook on an API-only server is unjudged, and unjudged is refused for the learned text:
// nothing of it is kept. Never for the run: a learning run reads completed before its learning end asks anything.
//
// The same hook, signature, bound and paths carry a third kind, on any server with a launch hook: `tool_check`, one call
// of a run's tool that a tool quota checks (tool-quotas.ts `check`), asked once the call would run, with the tool as its
// settings key asks it, the call's arguments, and the run's labels (the host's own names for whose run it is). The host
// answers `{"verdict": "allow"}` or `{"verdict": "refuse", "message": "..."}`, its message the words the refusal says;
// anything else is unjudged, and an unjudged call is refused, never run (runner/adapter-run-spec.ts).
//
// And a fourth, on an API-only server with a launch hook: `learning_served`, what a run is about to be given of what its
// agent learned, asked at each claim before the run is given any of it (runner/learning-served.ts): its corrections as
// its # Learned section would hold them, and each learned workflow its tool would run (name, its README's description,
// its workflow.json), all in one ask, with the run's labels. Text kept before its server judged learning, or before this
// kind, is put to the host as any other. The host answers `{"verdicts": [{"id": "...", "verdict": "keep" | "refuse"}]}`;
// an item it does not keep, or any other answer, is withheld from the run, which runs on without it. Any other server
// asks nothing (a hook there may be a trigger receiver alone), and its runs are given what their agents learned as they
// always were.
//
// The secret is the server's alone (runner/runner-check.ts SERVER_ONLY), so a runner never signs the ask itself:
//   - a runner beside the server, in its process, asks the server's judge directly (besideLearningJudge);
//   - a runner apart writes the ask as a settings row under its pool's prefix and waits for its answer there, which the
//     server's relay (startLearningRelay) writes once the host answered.
// The same relay carries the email hook's sends (email-hook.ts), kind `email_send`, to that hook's own URL under its own
// secret: a run's email_send on a server with an email hook is put to the relay by emailSendOf, as a tool check is, and
// its answer (sent, refused, or not delivered) is the call's.
// Approval asks are not that path: they are a run's parked calls, refused once the run is final (as it is at its learning
// end), shown in its owner's queue and answered by a person, and their answer is an approval.
//
// And a sixth, on any server with a launch hook: `github_token`, a run started with `github: "operator"` asking for its
// GitHub token before a shell command (runner/operator-github.ts), with the run's id, its agent and its labels. The host
// answers `{"token": "...", "expires_at": "<ISO-8601>"}`, or `{"unavailable": "<code>"}` for none; any other answer, or
// none within LAUNCH_HOOK_TIMEOUT_MS, is none too. The token is never put in a verdict's words, a log or an error. Through
// the store (a runner apart), the relay writes it sealed under the server's seal key (sealToken), which the runner opens
// with its own: the settings row never holds it in the clear, and the row is removed once read.
//
// And an eighth, on any server with a launch hook: `model_login`, a run on a model login its host supplies (RunCreate
// `model_access`, model-access.ts) asking for its login token, from its own process (runner/host-model-login.ts): the
// run's id, its claim's epoch and turn, its connection and generation, the public key its process made for the claim,
// and after a token the model's provider refused, that token's fingerprint alone. The host answers 200 with the token
// sealed to that key (model-login-envelope.ts) and when it expires, `{"envelope": {...}, "expires_at": "<RFC 3339>"}`,
// or `{"error": "<code>"}`; a host that does not know the kind answers 422 `{"code": "unknown_kind"}`, read as a refusal
// of its own (`unknown_kind`). The envelope crosses the relay and the runner as it came: none of them can open it. A
// verdict the relay writes for it is sealed as a message check's is (sealVerdict), so a runner takes only an answer
// the server gave for the ask it made. The server asks only for a claim that still holds the run (model-login-claim.ts).
//
// And a seventh, on a server with a launch hook and AGENTRUN_MESSAGE_CHECK=1 (message-check.ts): `message_check`, a
// person's message to a run before it is written (a Codex client's turn, or a message a console key or session sends),
// with the run's id, its agent, its workspace, the person, the run's labels, where it came from and its text. The host
// answers `{"verdict": "allow"}` or `{"verdict": "refuse", "message": "...", "category": "..."}`; anything else is
// unjudged, and an unjudged message is not written.
//
// And a ninth, on any server with a launch hook: `computer_needed`, a run on a machine somebody else made
// (workspace/existing-computer.ts) that finds it not running: the run's id, its agent and its labels, the machine
// (`provider`, `computer_id`) and the `state` its vendor reads. The host answers `{"verdict": "ready"}`, `"waiting"` (it is
// asked again) or `"gone"`; anything else, or none within LAUNCH_HOOK_TIMEOUT_MS, is no answer, and it is asked again too.
// A host that does not know the kind answers 422 `{"code": "unknown_kind"}`, as for a model login.
//
// Which servers judge is one settings row (LEARNING_JUDGE_KEY) the server writes at its start, as the approvers row is
// (server-approvers.ts): a runner may run on another machine, with no server environment to read. A missing row (a
// server from before it) judges nothing, as a self-hosted server judges nothing: what it learns is kept as it always was.
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { seal, unseal } from "./sealing.js";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fetch as undiciFetch } from "undici";
import type { ConnectorResultAnswer, ConnectorResultQuestion, ResultGuardDeps } from "./result-guard.js";
import { LONE_SURROGATE } from "./run-labels.js";
import { signedRequest } from "./standard-webhooks.js";
import { EMAIL_SEND_MS, sendToEmailHost } from "./email-hook.js";
import { LAUNCH_HOOK_TIMEOUT_MS, type LaunchHook } from "./trigger-launch-hook.js";
import { until as untilAbort } from "./until.js";
import type { Settings } from "./store/index.js";
import { envelopeOf, type ModelLoginEnvelope } from "./model-login-envelope.js";
import type { ModelLoginCheck } from "./model-login-claim.js";
import type { PhoneCallQuestion, PhoneCalls } from "./phone-calls.js";

/** The store.settings key of whether this server judges what its agents learn: `{ v: 1, judged, relay }`. */
export const LEARNING_JUDGE_KEY = "learning_judge";
/** The store.settings prefix of a runner apart's non-result asks, each `learning_ask:<event_id>`. */
export const LEARNING_ASK_PREFIX = "learning_ask:";
/** The whole ask's bound, from its write to its answer: past it, the learned text is unjudged. */
export const LEARNING_JUDGE_MS = 10_000;
/** The most asks waiting at once: one more is unjudged at once, never queued without bound. */
export const LEARNING_ASKS_MAX = 64;
/** How long an ask no one took back (its runner gone) stays past its bound before the relay removes it. */
export const LEARNING_ASK_SWEEP_MS = 60_000;
/** How often the relay reads the asks waiting, and how often a runner apart reads its own ask's answer. */
export const LEARNING_RELAY_POLL_MS = 500;
export const LEARNING_ANSWER_POLL_MS = 200;
/** The most non-result asks the relay has at the host at once. */
const RELAY_IN_FLIGHT_MAX = 8;
/** Separate row and request limits keep result checks out of the slots for calls waiting to run. */
export const RESULT_CHECK_MS = 30_000;
export const RESULT_SLOTS = 8;
const RESULT_POOL = { prefix: "result_ask:", limit: RESULT_SLOTS };
const HOST_POOL = { prefix: LEARNING_ASK_PREFIX, limit: LEARNING_ASKS_MAX };
/** The phone calls' own pool (phone-calls.ts): its rows, the vendor calls the relay has in flight, and its polls, so a phone's start never waits behind another ask. */
export const PHONE_ASKS_MAX = 32;
export const PHONE_IN_FLIGHT_MAX = 8;
export const PHONE_RELAY_POLL_MS = 100;
export const PHONE_ANSWER_POLL_MS = 50;
const PHONE_POOL = { prefix: "phone_ask:", limit: PHONE_ASKS_MAX };
const poolFor = (ask: HostAsk) => ask.kind === "connector_result" ? RESULT_POOL : ask.kind === "phone_call" ? PHONE_POOL : HOST_POOL;
const RESULT_BUSY = "the result check pool is full";
/** A result check with less than this left stops waiting for a slot: too little to ask in, and its caller still hears busy. */
const RESULT_ANSWER_MS = 1_000;
/** The most bytes of the host's answer read. */
const ANSWER_MAX_BYTES = 16 * 1024;
/** A category as the host may name it: lower case, digits and underscores; any other is left out. */
const CATEGORY = /^[a-z0-9_]{1,64}$/;
/** The most characters of the host's words for a refusal that are kept. */
export const MAX_HOST_WORDS = 500;
/** The word the host answers yes with, by the ask's kind. */
const YES: Readonly<Record<HostQuestion["kind"], string>> = { learning_correction: "keep", learning_workflow: "keep", tool_check: "allow", connector_result: "allow", learning_served: "keep", email_send: "sent", github_token: "token", pull_request: "claimed", connection: "claimed", message_check: "allow", model_login: "envelope", phone_call: "keep", computer_needed: "ready", computer_check: "allow", computer_ended: "allow", computer_keep: "allow", computer_kept_ended: "allow" };
/** The most items one `learning_served` answer is read for. */
const SERVED_ITEMS_MAX = 256;

/** What the host is asked, less its id: a correction (corrections.md as it would be saved, and its new line) or a
 *  compiled workflow, of run `run_id`'s end (`round`, its first 1) on agent `agent_id`. */
export type LearningQuestion =
  | { readonly kind: "learning_correction"; readonly agent_id: string; readonly run_id: string; readonly round: number; readonly correction: { readonly line: string; readonly file: string } }
  | { readonly kind: "learning_workflow"; readonly agent_id: string; readonly run_id: string; readonly round: number; readonly workflow: { readonly name: string; readonly workflow: string; readonly readme: string; readonly description: string } };
/** What the host is asked about one call of run `run_id`'s tool that a tool quota checks, before it runs: `tool`, the
 *  settings key the call is asked as (`email_send`, `mcp:<server>/<tool>`), `arguments`, as the model made the call, and
 *  `labels`, the run's as its start gave them. */
export type ToolCheckQuestion = { readonly kind: "tool_check"; readonly agent_id: string; readonly run_id: string; readonly labels: Readonly<Record<string, string>>; readonly tool: string; readonly arguments: unknown };
/** One thing a run is about to be given of what its agent learned: its corrections, as its # Learned section would hold
 *  them (`text`), or one learned workflow its learned_workflow tool would run (its name, the line its README says what it
 *  does with, and its workflow.json whole; `draft` true on an unchecked draft, which the agent may call and nothing serves
 *  first). `id`: `corrections`, or `workflow:<name>`. */
export type ServedItem =
  | { readonly id: string; readonly kind: "corrections"; readonly text: string }
  | { readonly id: string; readonly kind: "workflow"; readonly name: string; readonly description: string; readonly workflow: string; readonly draft?: true };
/** What the host is asked before run `run_id` of agent `agent_id` is given what its agent learned: every item at once,
 *  and the run's labels, as its start gave them. */
export type ServedQuestion = { readonly kind: "learning_served"; readonly agent_id: string; readonly run_id: string; readonly labels: Readonly<Record<string, string>>; readonly items: readonly ServedItem[] };
/** One email_send call of run `run_id` of agent `agent_id`, put to the email hook's host (email-hook.ts): its recipients,
 *  subject and text as the model made the call, and the Message-ID it answers (`in_reply_to`, null for none). */
export type EmailSendQuestion = { readonly kind: "email_send"; readonly agent_id: string; readonly run_id: string; readonly to: readonly string[]; readonly cc: readonly string[]; readonly subject: string; readonly text: string; readonly in_reply_to: string | null };
/** A run started with `github: "operator"` asking for its GitHub token (runner/operator-github.ts): run `run_id` of agent
 *  `agent_id`, and the run's labels, as its start gave them. */
export type GithubTokenQuestion = { readonly kind: "github_token"; readonly agent_id: string; readonly run_id: string; readonly labels: Readonly<Record<string, string>> };
/** A run of `workspace` that sets a wake on a pull request (runner/wake-rows.ts), put to the host that hears of them:
 *  whether pull request `number` of `repository` is run `run_id`'s own. `branch_code`: what the name of its branch has to hold
 *  (wake-pull-request.ts branchCode). */
export type PullRequestQuestion = { readonly kind: "pull_request"; readonly agent_id: string; readonly run_id: string; readonly labels: Readonly<Record<string, string>>; readonly workspace: string; readonly repository: string; readonly number: number; readonly branch_code: string };
/** A run of `workspace` that sets a wake on an event at a connection (runner/wake-rows.ts), put to the host that hears of
 *  them: whether the run may wait for `event` at the connection `name`, of the conversation `thread` alone when it names
 *  one. `wake`: the wake's id, which each event handed over names. `until`: its last day. */
export type ConnectionQuestion = { readonly kind: "connection"; readonly agent_id: string; readonly run_id: string; readonly labels: Readonly<Record<string, string>>; readonly workspace: string; readonly wake: string; readonly name: string; readonly event: string; readonly thread?: string; readonly until: string };
/** A run on a model login its host supplies asking for its login token (runner/host-model-login.ts): run `run_id`, the
 *  claim's `epoch` and `turn`, the run's connection (`provider`, `connection_id`, `generation`: its launch's
 *  model_access), the X25519 public key its own process made for the claim (`worker_public_key`, base64url), and after a
 *  token the provider refused, that token's fingerprint alone (`refused_fingerprint`, model-login-envelope.ts
 *  tokenFingerprint). */
export type ModelLoginQuestion = { readonly kind: "model_login"; readonly run_id: string; readonly epoch: number; readonly turn: number; readonly provider: string; readonly connection_id: string; readonly generation: number; readonly worker_public_key: string; readonly refused_fingerprint?: string };
/** A person's message to run `run_id` of agent `agent_id`, put to the host before it is written (message-check.ts): the
 *  run's workspace and the person (null where the server names none), the run's labels as its start gave them, where it
 *  came from (`attach`, a Codex client's turn; `api`, POST /runs/{id}/messages) and its text, cut of what the run holds.
 *  `probe`: no message, only whether the host answers now (an attach's check, message-check.ts messageCheckProbe). */
export type MessageCheckQuestion = { readonly kind: "message_check"; readonly agent_id: string; readonly run_id: string; readonly workspace: string | null; readonly caller: string | null; readonly labels: Readonly<Record<string, string>>; readonly source: "attach" | "api"; readonly text: string; readonly probe?: true };
/** What the vendor reads of a machine a run needs, that does not run: `gone` where it has none under that id. */
export type ComputerNeededState = "paused" | "stopped" | "starting" | "failed" | "gone";
/** Run `run_id` of agent `agent_id` needs machine `computer_id` at `provider`, which its host made and which does not run
 *  (workspace/existing-computer.ts): `state`, and the run's labels as its start gave them. */
export type ComputerNeededQuestion = { readonly kind: "computer_needed"; readonly agent_id: string; readonly run_id: string; readonly labels: Readonly<Record<string, string>>; readonly provider: string; readonly computer_id: string; readonly state: ComputerNeededState };
/** A second computer a run would take for one heavy command, put to the host before it is made (offload-check.ts): its
 *  provider and size, and the longest it lives. A workspace, caller or call this server doesn't know is left out. */
export type ComputerCheckQuestion = { readonly kind: "computer_check"; readonly run_id: string; readonly workspace?: string; readonly caller?: string; readonly call_id?: string; readonly provider: string; readonly cpus: number; readonly memory_mb: number; readonly max_seconds: number };
/** That computer is gone: a note, its answer read by nobody. `seconds`: the time of it the run is billed for, as its usage
 *  lines count it, to the nearest whole second; left out where that is not final or not known, and where none was made. */
export type ComputerEndedQuestion = Pick<ComputerCheckQuestion, "run_id" | "workspace" | "call_id" | "provider"> & { readonly kind: "computer_ended"; readonly seconds?: number };
export type KeepTerms = { paid_to: number; latest: number; usd_per_hour: number | string };
type KeepIdentity = { keep_id: string; run_id: string; workspace: string | null };
export type KeepQuestion = KeepIdentity & (
  | { kind: "computer_keep"; caller?: string; message_id?: string; wake_id?: string; call_id: string; name: string; because: string; provider: string; cpus: number; memory_mb: number; piece: number; made_at?: number; stood_at?: number; alive_at?: number; until: number }
  | { kind: "computer_kept_ended"; stood_at: number | null; ended_at: number | null; why: string }
);
export type HostQuestion = KeepQuestion | PhoneCallQuestion | LearningQuestion | ToolCheckQuestion | ConnectorResultQuestion | ServedQuestion | EmailSendQuestion | GithubTokenQuestion | PullRequestQuestion | ConnectionQuestion | MessageCheckQuestion | ModelLoginQuestion | ComputerNeededQuestion | ComputerCheckQuestion | ComputerEndedQuestion;
/** One ask as it is sent: its question and `event_id`, which is its `webhook-id` too. */
export type HostAsk = HostQuestion & { readonly event_id: string };
export type LearningAsk = LearningQuestion & { readonly event_id: string };
export type EmailSendAsk = EmailSendQuestion & { readonly event_id: string };

/** The host's answer: yes (`keep`: the learned text kept, the call run, the mail sent; to a `learning_served` ask, an
 *  answer in its shape, its verdict on each item it named in `items`; to an `email_send` ask, the sent message's
 *  `message_id`, the host's, when it gave one); refused (`category`, the host's name for why, when it gave one in CATEGORY's shape; `message`, its words for
 *  it, on one line; `fix`, an `email_send` host's words for what would send it); or unjudged, in words that say why (no
 *  hook, a status, no answer in time). */
export type HostVerdict = ({ readonly keep: true; readonly terms?: KeepTerms; /** A phone call's answer, status and body, sealed under the server's seal key (phone-calls.ts). */ readonly sealed_call?: string; readonly items?: readonly ItemVerdict[]; readonly message_id?: string; readonly token?: string; readonly sealed_token?: string; readonly expires_at?: number; readonly login?: SealedLogin } | { readonly refused: true; readonly category?: string; readonly message?: string; readonly fix?: string; readonly result?: ConnectorResultAnswer } | { readonly unjudged: string; readonly status?: number }) & {
  /** A `message_check` verdict's seal, as the server's relay writes it (message-check.ts sealVerdict): a runner takes
   *  the verdict only when it opens under its seal key, for its ask. */
  readonly seal?: string;
};
/** A `model_login` answer as it crosses the relay and the runner: the envelope as the host sealed it, and its expiry as
 *  the host wrote it (the envelope is bound to that text). */
export type SealedLogin = { readonly envelope: ModelLoginEnvelope; readonly expires_at: string };
/** The host's verdict on one item of a `learning_served` ask, by its id. */
export type ItemVerdict = { readonly id: string; readonly verdict: "keep" | "refuse" };
export type LearningVerdict = HostVerdict;

/** Asks the host about one question: undefined when this server judges nothing (the learned text is kept as it always
 *  was). Never throws: a failure is unjudged. */
export type LearningJudge = (question: LearningQuestion) => Promise<LearningVerdict | undefined>;

/** Whether this server judges (`judged`: API-only), whether it has a hook to ask (`relay`), and whether it sends its runs'
 *  mail through an email hook (`email`; absent on a row from before it: no). */
export type LearningJudgeRow = { readonly judged: boolean; readonly relay: boolean; readonly email?: boolean; /** The host checks each person's message first (message-check.ts). */ readonly message_check?: boolean };

/** What capabilities.learning says of what this server keeps of what its agents learn (learningKeptOf). */
export type LearningKept = { readonly kept: boolean; readonly judged_by: "host" | null; readonly not_kept?: "no_launch_hook" };

/** Whether this server keeps what its agents learn, and who judges it first. On an API-only server (`apiOnly`) the launch
 *  hook's host judges each correction and workflow draft before it is kept; with no hook (`hooked` false) nothing they
 *  learn is kept (`not_kept: "no_launch_hook"`). Any other server keeps what passes its own checks, judged by no host. */
export const learningKeptOf = (apiOnly: boolean, hooked: boolean): LearningKept =>
  !apiOnly ? { kept: true, judged_by: null } : hooked ? { kept: true, judged_by: "host" } : { kept: false, judged_by: "host", not_kept: "no_launch_hook" };

/** Writes whether this server judges what its agents learn: at its start, before any runner reads it. */
export async function writeLearningJudge(settings: Pick<Settings, "put">, row: LearningJudgeRow): Promise<void> {
  await settings.put(LEARNING_JUDGE_KEY, { v: 1, judged: row.judged, relay: row.relay, ...(row.email ? { email: true } : {}), ...(row.message_check ? { message_check: true } : {}) });
}

/** The row as the store says now: undefined when there is none (a server from before it: nothing judged); `unreadable`
 *  when the read failed, which judges as an ask that could not be made. */
export async function readLearningJudge(settings: Pick<Settings, "get">): Promise<LearningJudgeRow | undefined | "unreadable"> {
  let value: unknown;
  try {
    value = await settings.get(LEARNING_JUDGE_KEY);
  } catch {
    return "unreadable";
  }
  if (value === undefined) return undefined;
  const row = value as { judged?: unknown; relay?: unknown; email?: unknown; message_check?: unknown } | null;
  if (typeof row !== "object" || row === null || typeof row.judged !== "boolean" || typeof row.relay !== "boolean") return "unreadable";
  return { judged: row.judged, relay: row.relay, ...(row.email === true ? { email: true } : {}), ...(row.message_check === true ? { message_check: true } : {}) };
}

/** Whether the server has a launch hook, whose host may bring a wake's model key. A row that can't be read counts as one: its
 *  wake is set, and the reopen refuses it where no key comes. */
export const hooked = async (settings: Pick<Settings, "get">): Promise<boolean> => {
  const row = await readLearningJudge(settings);
  return row === "unreadable" || row?.relay === true;
};

const LONE_SURROGATES = new RegExp(LONE_SURROGATE.source, "gu");
/** The host's words for a refusal as a refusal says them: on one line, whole characters, at most MAX_HOST_WORDS of them;
 *  undefined for none (not text, or nothing left). */
export function hostWordsOf(value: unknown): string | undefined {
  return wordsOf(value, MAX_HOST_WORDS);
}

function wordsOf(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const line = value.replace(LONE_SURROGATES, "").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  const characters = [...line];
  return characters.length === 0 ? undefined : characters.length > max ? `${characters.slice(0, max - 1).join("")}…` : line;
}

function refusedResult(value: Partial<ConnectorResultAnswer>): HostVerdict {
  const text = wordsOf(value.text, 1_000);
  const reason = value.reason_class;
  return { refused: true, result: { verdict: "refuse", ...(text ? { text } : {}),
    ...(typeof reason === "string" && CATEGORY.test(reason) ? { reason_class: reason } : {}),
    ...(value.retryable === true ? { retryable: true } : {}) } };
}

/** A refusal's `category`, `message` and `fix` as the host gave them, each left out when it is not in its shape. */
function refusedOf(one: { category?: unknown; message?: unknown; fix?: unknown }): HostVerdict {
  const message = hostWordsOf(one.message);
  const fix = hostWordsOf(one.fix);
  return { refused: true, ...(typeof one.category === "string" && CATEGORY.test(one.category) ? { category: one.category } : {}), ...(message === undefined ? {} : { message }), ...(fix === undefined ? {} : { fix }) };
}

/** The verdicts of a `learning_served` answer, each item's first, in its shape (an id, and keep or refuse); any other
 *  entry is left out, and its item is unjudged. Undefined when it is not a list. */
function itemVerdictsOf(value: unknown): ItemVerdict[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const items: ItemVerdict[] = [];
  for (const one of value.slice(0, SERVED_ITEMS_MAX) as { id?: unknown; verdict?: unknown }[]) {
    if (typeof one !== "object" || one === null || typeof one.id !== "string" || (one.verdict !== "keep" && one.verdict !== "refuse") || seen.has(one.id)) continue;
    seen.add(one.id);
    items.push({ id: one.id, verdict: one.verdict });
  }
  return items;
}

/** A verdict as a row or an answer holds it (its `seal` kept beside it), or undefined when it is none. */
export function verdictOf(value: unknown): HostVerdict | undefined {
  const read = verdictRead(value);
  const sealed = (value as { seal?: unknown } | null)?.seal;
  return read && typeof sealed === "string" ? { ...read, seal: sealed } : read;
}

function termsOf(value: unknown): KeepTerms | undefined {
  const terms = value as KeepTerms;
  if (!Number.isSafeInteger(terms?.paid_to) || !Number.isSafeInteger(terms.latest)) return;
  const price = terms.usd_per_hour;
  if (!(typeof price === "number" || (typeof price === "string" && /^\d+(\.\d+)?$/.test(price))) || !Number.isFinite(Number(price)) || Number(price) < 0) return;
  return { paid_to: terms.paid_to, latest: terms.latest, usd_per_hour: Number(price) };
}

function verdictRead(value: unknown): HostVerdict | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const one = value as { keep?: unknown; message_id?: unknown; refused?: unknown; category?: unknown; message?: unknown; fix?: unknown; unjudged?: unknown; status?: unknown; items?: unknown; result?: unknown; sealed_token?: unknown; expires_at?: unknown; login?: unknown };
  if (one.keep === true) {
    const terms = termsOf((one as { terms?: unknown }).terms);
    if (terms) return { keep: true, terms };
    if (typeof (one as { sealed_call?: unknown }).sealed_call === "string") return { keep: true, sealed_call: (one as { sealed_call: string }).sealed_call };
    // A model login's envelope, as the host sealed it: ciphertext alone, which nothing here opens.
    if (one.login !== undefined) {
      const login = sealedLoginOf(one.login);
      return login ? { keep: true, login } : undefined;
    }
    // A run's GitHub token, as the relay writes it: sealed (sealToken), never in the clear.
    if (typeof one.sealed_token === "string" && typeof one.expires_at === "number") return { keep: true, sealed_token: one.sealed_token, expires_at: one.expires_at };
    const items = itemVerdictsOf(one.items);
    if (items) return { keep: true, items };
    return typeof one.message_id === "string" && one.message_id ? { keep: true, message_id: one.message_id } : { keep: true };
  }
  if (one.refused === true && one.result && typeof one.result === "object") return refusedResult(one.result);
  if (one.refused === true) return refusedOf(one);
  if (typeof one.unjudged === "string") {
    const { status } = one;
    return { unjudged: one.unjudged.slice(0, 300), ...(typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 && { status }) };
  }
  return undefined;
}

/** The host's answer body to an ask of `kind` read as a verdict: `{"verdict": <its yes word>}` (YES) or
 *  `{"verdict": "refuse", "category"?, "message"?}`; to a `learning_served` ask, `{"verdicts": [{"id", "verdict"}]}`. */
function answerVerdict(text: string, kind: HostQuestion["kind"]): HostVerdict {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { unjudged: "the host's answer is not JSON" };
  }
  if (kind === "github_token") return githubAnswerOf(body);
  if (kind === "pull_request" || kind === "connection") return claimAnswerOf(body);
  if (kind === "model_login") return modelLoginAnswerOf(body);
  if (kind === "learning_served") {
    const items = itemVerdictsOf((body as { verdicts?: unknown } | null)?.verdicts);
    return items ? { keep: true, items } : { unjudged: "the host's answer names no verdicts" };
  }
  const verdict = (body as { verdict?: unknown } | null)?.verdict;
  if (kind === "computer_keep") {
    const terms = termsOf(body);
    if (verdict === "allow" && terms) return { keep: true, terms };
    const why = (body as { why?: string })?.why;
    if (verdict === "refuse" && why && ["refused", "time", "limit", "balance"].includes(why)) return { refused: true, category: why };
    return { unjudged: "missing computer terms" };
  }
  if (verdict === YES[kind]) return { keep: true };
  if (kind === "computer_needed") return verdict === "waiting" || verdict === "gone" ? { refused: true, category: verdict } : { unjudged: "the host's answer says nothing of the machine" };
  if (kind === "connector_result" && verdict === "refuse") return refusedResult(body as ConnectorResultAnswer);
  if (verdict === "refuse") return refusedOf(body as { category?: unknown; message?: unknown });
  return { unjudged: "the host's answer names no verdict" };
}

/** The operator's answer to a `github_token` ask: `{"token", "expires_at"}` with a token and a time that parses, kept
 *  (expires_at in ms); `{"unavailable": "<code>"}` or anything else, none, in words that hold nothing of the answer. */
function githubAnswerOf(body: unknown): HostVerdict {
  const one = (typeof body === "object" && body !== null ? body : {}) as { token?: unknown; expires_at?: unknown; unavailable?: unknown };
  const expiresAt = typeof one.expires_at === "string" ? Date.parse(one.expires_at) : Number.NaN;
  if (typeof one.token === "string" && one.token !== "" && Number.isFinite(expiresAt)) return { keep: true, token: one.token, expires_at: expiresAt };
  return { unjudged: typeof one.unavailable === "string" ? "the host has no GitHub token for this run" : "the host's answer names no GitHub token" };
}

/** The host's answer to a `pull_request` or a `connection` ask: `{"claimed": true}`, or `{"unavailable": "<code>"}`, a refusal under it. */
function claimAnswerOf(body: unknown): HostVerdict {
  const one = (typeof body === "object" && body !== null ? body : {}) as { claimed?: unknown; unavailable?: unknown };
  if (one.claimed === true) return { keep: true };
  return typeof one.unavailable === "string" ? refusedOf({ category: one.unavailable }) : { unjudged: "the host's answer claims nothing" };
}

/** The longest expiry text a model login's answer may write. */
const EXPIRY_MAX = 64;
/** A model login's envelope and expiry as an answer or a row holds them, or undefined where they are not in shape: an
 *  expiry that parses as a time, written on one line. */
function sealedLoginOf(value: unknown): SealedLogin | undefined {
  const one = (typeof value === "object" && value !== null ? value : {}) as { envelope?: unknown; expires_at?: unknown };
  const envelope = envelopeOf(one.envelope);
  const expiry = one.expires_at;
  if (!envelope || typeof expiry !== "string" || !expiry || expiry.length > EXPIRY_MAX || /[\n\r]/.test(expiry) || !Number.isFinite(Date.parse(expiry))) return undefined;
  return { envelope, expires_at: expiry };
}

/** The host's answer to a `model_login` ask: `{"envelope", "expires_at"}` kept as it came (sealed: nothing here opens
 *  it); `{"error": "<code>"}` a refusal under that code (CATEGORY's shape, else `refused`); anything else unjudged, in
 *  words that hold nothing of the answer. */
function modelLoginAnswerOf(body: unknown): HostVerdict {
  const one = (typeof body === "object" && body !== null ? body : {}) as { envelope?: unknown; expires_at?: unknown; error?: unknown };
  if (one.envelope !== undefined) {
    const login = sealedLoginOf(one);
    return login ? { keep: true, login } : { unjudged: "the host's answer holds no model login envelope in its shape" };
  }
  if (one.error !== undefined) return { refused: true, category: typeof one.error === "string" && CATEGORY.test(one.error) ? one.error : "refused" };
  return { unjudged: "the host's answer names no model login" };
}

/** The key a message check's verdicts are sealed with, from the server's seal key: never the seal key itself. */
const verdictKey = (sealKey: Buffer): Buffer => createHmac("sha256", sealKey).update("agentrun message_check verdict/1").digest();
/** What a `message_check` ask says, in one order: its id, run, agent, workspace, person, labels, source, text and its
 *  probe flag as stored (any value a host could read as a probe changes it), as a SHA-256 digest. A verdict's seal covers it, so an ask rewritten in the store between its ask and
 *  its answer is judged as what it became, and its verdict opens for no other. */
const askDigest = (ask: HostAsk): string => {
  if (ask.kind === "model_login") return createHash("sha256").update(JSON.stringify([ask.event_id, ask.kind, ask.run_id, ask.epoch, ask.turn, ask.provider, ask.connection_id, ask.generation, ask.worker_public_key, ask.refused_fingerprint ?? null])).digest("hex");
  if (ask.kind === "computer_check" || ask.kind === "computer_keep" || ask.kind === "computer_kept_ended") return createHash("sha256").update(canonicalJson(ask)).digest("hex");
  const one = ask as MessageCheckQuestion & { readonly event_id: string };
  const labels = Object.entries(one.labels ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify([one.event_id, one.run_id, one.agent_id, one.workspace, one.caller, labels, one.source, one.text, one.probe ?? null])).digest("hex");
};
/** A verdict's fields in one order, its seal aside, after its ask's id and digest: what its seal is over. */
const verdictText = (ask: HostAsk, verdict: HostVerdict): string => {
  const { seal: _seal, ...rest } = verdict as HostVerdict & Record<string, unknown>;
  // A model login's verdict nests its envelope: every level's keys sorted, so the seal covers each byte of it. A message
  // check's stays as it was, flat, so a runner and a server a release apart still agree on it.
  return `${ask.event_id}\n${askDigest(ask)}\n${ask.kind === "model_login" || ask.kind === "computer_keep" ? canonicalJson(rest) : JSON.stringify(rest, Object.keys(rest).sort())}`;
};
/** `value` as JSON with every object's keys sorted, at every level. */
const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) return `{${Object.keys(value).sort().filter((key) => (value as Record<string, unknown>)[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
};

/** The kinds whose verdicts the server seals for a runner (sealVerdict). */
const SEALED_KINDS: ReadonlySet<HostQuestion["kind"]> = new Set(["message_check", "model_login", "computer_check", "computer_keep", "computer_kept_ended"]);

/** `verdict` to ask `ask` as the server writes it for a runner: a `message_check` or `model_login` verdict sealed
 *  (HMAC-SHA256 over its ask's id, its ask's digest and its fields, under a key made from `sealKey`), so a runner takes
 *  only a verdict the server gave for the ask it made, as it made it, never one written into the store by anything else;
 *  with no key, unjudged. Any other kind as it is. */
export function sealVerdict(verdict: HostVerdict, ask: HostAsk, sealKey: Buffer | undefined): HostVerdict {
  if (!SEALED_KINDS.has(ask.kind)) return verdict;
  if (!sealKey) return { unjudged: `the server has no key to seal a ${ask.kind === "model_login" ? "model login's answer" : ask.kind === "computer_check" ? "computer check's verdict" : "message check's verdict"} with` };
  const { seal: _seal, ...plain } = verdict as HostVerdict & Record<string, unknown>;
  return { ...(plain as HostVerdict), seal: createHmac("sha256", verdictKey(sealKey)).update(verdictText(ask, plain as HostVerdict)).digest("base64") };
}

/** `verdict` to `ask`, the ask the runner made, as the runner takes it: its seal opened under `sealKey` (sealVerdict),
 *  else unjudged. */
export function openVerdict(verdict: HostVerdict, ask: HostAsk, sealKey: Buffer | undefined): HostVerdict {
  if (!sealKey || typeof verdict.seal !== "string") return { unjudged: "the check's answer carries no seal of this server's" };
  const want = createHmac("sha256", verdictKey(sealKey)).update(verdictText(ask, verdict)).digest();
  const given = Buffer.from(verdict.seal, "base64");
  if (given.length !== want.length || !timingSafeEqual(given, want)) return { unjudged: "the check's answer is not sealed by this server for this ask" };
  const { seal: _seal, ...plain } = verdict as HostVerdict & Record<string, unknown>;
  return plain as HostVerdict;
}

/** The AAD a run's GitHub token is sealed under in the relay's answer to ask `eventId`. */
const tokenAad = (eventId: string): string => `learning_ask|github_token|${eventId}`;

/** `verdict` as the relay writes it on ask `eventId`'s row: a GitHub token sealed under `sealKey`, never in the clear (no
 *  key: none at all, unjudged); any other verdict as it is. */
export function sealToken(verdict: HostVerdict, eventId: string, sealKey: Buffer | undefined): HostVerdict {
  if (!("keep" in verdict) || verdict.token === undefined) return verdict;
  if (!sealKey || verdict.expires_at === undefined) return { unjudged: "the relay has no key to seal a GitHub token with" };
  return { keep: true, sealed_token: seal(sealKey, Buffer.from(verdict.token, "utf8"), tokenAad(eventId)).toString("base64"), expires_at: verdict.expires_at };
}

/** `ask` POSTed to `hook`, signed with its id, cut at `until` (ms on `now`'s clock, bounded by the question kind) or
 *  by `stop`. A redirect is not followed. Never throws. */
export async function askHost(hook: LaunchHook, ask: HostAsk, until: number, stop?: AbortSignal, now: () => number = Date.now): Promise<HostVerdict> {
  const budget = ask.kind === "connector_result" ? RESULT_CHECK_MS : LAUNCH_HOOK_TIMEOUT_MS;
  const left = Math.min(budget, until - now());
  if (left <= 0) return { unjudged: `the host was not asked within ${budget / 1000} s` };
  const body = JSON.stringify(ask);
  const headers = signedRequest(hook.secret, ask.event_id, String(Math.floor(now() / 1000)), body, ask.kind === "tool_check" ? "agentrun-serve-tool-check/1" : ask.kind === "github_token" ? "agentrun-serve-github-token/1" : ask.kind === "message_check" ? "agentrun-serve-message-check/1" : ask.kind === "model_login" ? "agentrun-serve-model-login/1" : ask.kind === "computer_needed" ? "agentrun-serve-computer-needed/1" : "agentrun-serve-learning-judge/1");
  const signal = AbortSignal.any([AbortSignal.timeout(left), ...(hook.bound ? [hook.bound(left)] : []), ...(stop ? [stop] : [])]);
  try {
    const res = await undiciFetch(hook.url, { method: "POST", redirect: "manual", signal, headers, body });
    const resultStatus = ask.kind === "connector_result" ? { status: res.status } : {};
    // A host from before one of these kinds refuses it 422 `{"code": "unknown_kind"}`: a refusal of its own, read from a
    // bounded body, so the run's failure says the host does not supply model logins, or machines, yet.
    if ((ask.kind === "model_login" || ask.kind === "computer_needed") && res.status === 422) return await unknownKindOf(res);
    // A GitHub token, a claimed wake, a model login and a second computer come on 200 alone (githuboperator/1, modellogin/1); every other kind takes any 2xx.
    if (res.status < 200 || res.status > 299 || ((ask.kind === "github_token" || ask.kind === "pull_request" || ask.kind === "connection" || ask.kind === "model_login" || ask.kind === "computer_check" || ask.kind === "computer_keep" || ask.kind === "computer_kept_ended") && res.status !== 200)) {
      await res.body?.cancel().catch(() => undefined);
      return { unjudged: `the host answered ${res.status}`, ...resultStatus };
    }
    if (ask.kind === "computer_kept_ended") {
      await res.body?.cancel().catch(() => undefined);
      return { keep: true };
    }
    const text = await boundedText(res);
    if (text === undefined) return { unjudged: `the host answered more than ${ANSWER_MAX_BYTES} bytes`, ...resultStatus };
    const answer = answerVerdict(text, ask.kind);
    return "unjudged" in answer ? { ...answer, ...resultStatus } : answer;
  } catch (error) {
    if (stop?.aborted) return { unjudged: "the server stopped before the host answered" };
    if ((error as Error).name === "TimeoutError" || signal.aborted) return { unjudged: `the host did not answer within ${budget / 1000} s` };
    return { unjudged: "the host was not reached" };
  }
}

/** A host's answer body as text, read a chunk at a time and cancelled past ANSWER_MAX_BYTES (undefined then), so no
 *  answer, whatever its status, is buffered whole before its size is known. */
async function boundedText(res: Awaited<ReturnType<typeof undiciFetch>>): Promise<string | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (const reader = res.body?.getReader(); reader; ) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((size += value.length) > ANSWER_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** A host's 422 to a `model_login` or `computer_needed` ask: `{"code": "unknown_kind"}` refused under `unknown_kind`; any other unjudged. */
async function unknownKindOf(res: Awaited<ReturnType<typeof undiciFetch>>): Promise<HostVerdict> {
  const text = await boundedText(res).catch(() => undefined);
  if (text !== undefined) {
    try {
      if ((JSON.parse(text) as { code?: unknown } | null)?.code === "unknown_kind") return { refused: true, category: "unknown_kind" };
    } catch {
      // Not JSON: unjudged below.
    }
  }
  return { unjudged: "the host answered 422" };
}

export type AskStore = Pick<Settings, "get" | "putIfAbsent" | "removeIf" | "replaceIf">;
type AskBase = { readonly v: 1; readonly until: number; readonly ask: HostAsk };
type AskRow = AskBase & (
  | { readonly state: "asked" }
  | { readonly state: "taken" }
  | { readonly state: "cancelled" }
  | { readonly state: "answered"; readonly verdict: HostVerdict; readonly answeredAt: number }
);
type AskIn<S extends AskRow["state"]> = AskRow & { readonly state: S };
type TakenAsk = { readonly row: AskIn<"taken">; readonly raw: object };

type AskSnapshot = { readonly raw: object; readonly until: number; readonly ask: HostAsk } & (
  | { readonly state: "asked" | "cancelled" }
  | { readonly state: "taken" | "legacy-taken" }
  | { readonly state: "answered"; readonly verdict: unknown; readonly answeredAt: unknown }
);

function askRowOf(value: unknown): AskSnapshot | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const row = value as { v?: unknown; state?: unknown; until?: unknown; ask?: unknown; verdict?: unknown; answeredAt?: unknown };
  if (row.v !== 1 || typeof row.until !== "number" || typeof row.ask !== "object" || row.ask === null) return undefined;
  const snapshot = { raw: value, until: row.until, ask: row.ask as HostAsk };
  if (row.state === "asked" || row.state === "cancelled") return { ...snapshot, state: row.state };
  if (row.state === "taken") {
    // Extra answer fields on a legacy take carry no verdict. Its exact value still owns the take until expiry.
    return { ...snapshot, state: "verdict" in row || "answeredAt" in row ? "legacy-taken" : "taken" };
  }
  if (row.state === "answered") return { ...snapshot, state: "answered", verdict: row.verdict, answeredAt: row.answeredAt };
}

function sameAsk(row: AskSnapshot | undefined, expected: AskBase): row is AskSnapshot {
  return row?.ask.kind === expected.ask.kind && row.ask.event_id === expected.ask.event_id && row.until === expected.until;
}

type AskMove =
  | [kind: "reserve", settings: Pick<Settings, "putIfAbsent">, row: AskIn<"asked">]
  | [kind: "take", settings: Pick<Settings, "replaceIf">, was: AskSnapshot]
  | [kind: "answer", settings: Pick<Settings, "replaceIf">, taken: TakenAsk, verdict: HostVerdict, at: number]
  | [kind: "cancel", settings: AskStore, asked: AskIn<"asked">]
  | [kind: "remove", settings: Pick<Settings, "removeIf">, was: unknown];

/** Use the original stored value for comparisons, including fields outside the canonical phase shapes. */
async function moveAsk(key: string, ...move: AskMove): Promise<boolean | TakenAsk> {
  switch (move[0]) {
    case "reserve":
      return (await move[1].putIfAbsent(key, move[2], poolFor(move[2].ask))) !== undefined;
    case "take": {
      const [, settings, was] = move;
      if (was.state !== "asked") return false;
      const row: AskIn<"taken"> = { v: 1, state: "taken", until: was.until, ask: was.ask };
      const raw = { ...was.raw, state: row.state };
      return (await settings.replaceIf(key, was.raw, raw)) ? { row, raw } : false;
    }
    case "answer": {
      const [, settings, taken, verdict, answeredAt] = move;
      const row: AskIn<"answered"> = { ...taken.row, state: "answered", verdict, answeredAt };
      return settings.replaceIf(key, taken.raw, { ...taken.raw, ...row });
    }
    case "cancel": {
      const [, settings, asked] = move;
      // One attempt per possible phase: a take and then an answer may win the comparison.
      for (let attempt = 0; attempt < 3; attempt++) {
        const row = askRowOf(await settings.get(key));
        if (!sameAsk(row, asked)) return false;
        if (row.state === "cancelled") return true;
        // A result the relay took keeps its row, and so its slot, until the relay has dropped the request; any other ask's goes.
        if (asked.ask.kind === "connector_result" && (row.state === "taken" || row.state === "legacy-taken")) {
          if (await settings.replaceIf(key, row.raw, { ...row.raw, state: "cancelled" })) return true;
        } else if (await settings.removeIf(key, row.raw)) return true;
      }
      return false;
    }
    case "remove":
      return move[1].removeIf(key, move[2]);
  }
}

/** The last waiter in this process for a result slot, web and MCP apart so a backlog of one never holds the other. */
const slotQueues = new Map<boolean, Promise<unknown>>();

/** `reserve`, tried again each `poll` until it takes a slot, `until` or `stop`. Waiters in one process go in turn and only
 *  the first reads the store, so a long wait costs one reservation a poll however many wait. */
async function inSlotTurn(mcp: boolean, reserve: () => Promise<boolean>, until: number, now: () => number, poll: () => Promise<void>, stop?: AbortSignal): Promise<boolean> {
  const before = slotQueues.get(mcp) ?? Promise.resolve();
  let done!: () => void;
  // The map holds only the last link, which resolves to nothing: a link that resolved to the ones before would keep them all.
  slotQueues.set(mcp, Promise.all([before, new Promise<void>((resolve) => { done = resolve; })]).then(() => undefined));
  let first = false;
  void before.then(() => { first = true; });
  const last = until - RESULT_ANSWER_MS;
  try {
    // The first try is made whatever time is left: only waiting is bounded.
    await Promise.resolve();
    while (!stop?.aborted) {
      if (first && await reserve()) return true;
      if (now() >= last) break;
      const wait = first ? poll() : Promise.race([before, poll()]);
      if (stop) await untilAbort(wait, stop).catch(() => undefined);
      else await wait;
    }
    return false;
  } finally {
    done();
  }
}

/** A runner apart's ask: written as a row the server's relay answers, read until `until`, then taken back. A verdict the
 *  relay wrote past `until`, or with no time written, is unjudged however it is read. Never throws. */
export async function askThroughStore(settings: AskStore, ask: HostAsk, until: number, clock: { now?: () => number; sleep?: (ms: number) => Promise<void>; pollMs?: number } = {}, signal?: AbortSignal): Promise<HostVerdict> {
  const now = clock.now ?? Date.now;
  const sleep = clock.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const key = poolFor(ask).prefix + ask.event_id;
  // These two alone end with their asker: whatever the host does for one after that does no harm.
  const stop = ask.kind === "connector_result" || ask.kind === "computer_needed" ? signal : undefined;
  const cancelled = { unjudged: ask.kind === "connector_result" ? "the result check stopped" : "the run that asked stopped" };
  if (stop?.aborted) return cancelled;
  // The bound as words say it: the whole ask's, from now.
  const bound = `${Math.max(1, Math.round((until - now()) / 1000))} s`;
  const asked: AskIn<"asked"> = { v: 1, state: "asked", until, ask };
  const poll = () => sleep(Math.max(1, Math.min(clock.pollMs ?? LEARNING_ANSWER_POLL_MS, until - now())));
  const reserve = async () => (await moveAsk(key, "reserve", settings, asked)) === true;
  try {
    if (ask.kind === "connector_result") {
      if (!(await inSlotTurn(ask.tool.startsWith("mcp:"), reserve, until, now, poll, stop))) return stop?.aborted ? cancelled : { unjudged: RESULT_BUSY };
    } else if (!(await reserve())) return { unjudged: `${LEARNING_ASKS_MAX} asks are already waiting for the host` };
  } catch {
    return { unjudged: "the ask could not be written" };
  }
  const cancel = async () => {
    await moveAsk(key, "cancel", settings, asked).catch(() => false);
    return cancelled;
  };
  let seen: unknown = asked;
  const answered = async (value: unknown): Promise<HostVerdict | undefined> => {
    const row = askRowOf(value);
    if (ask.kind === "connector_result" && !sameAsk(row, asked)) return { unjudged: "the result ask is no longer present" };
    if (row?.state !== "answered") return undefined;
    await moveAsk(key, "remove", settings, value).catch(() => undefined);
    if (typeof row.answeredAt !== "number" || row.answeredAt > until) return { unjudged: `the host did not answer within ${bound}` };
    return verdictOf(row.verdict) ?? { unjudged: "the relay's answer could not be read" };
  };
  while (now() < until) {
    if (stop?.aborted) return cancel();
    const wait = poll();
    if (stop) await untilAbort(wait, stop).catch(() => undefined);
    else await wait;
    if (stop?.aborted) return cancel();
    const value = await settings.get(key).catch(() => seen);
    if (stop?.aborted) return cancel();
    if (value === undefined) return { unjudged: "the ask was gone before the host answered" };
    seen = value;
    const verdict = await answered(value);
    if (verdict) return verdict;
  }
  // Past the bound: taken back, so a relay still asking the host finds it gone and writes nothing.
  const last = await settings.get(key).catch(() => seen);
  if (stop?.aborted) return cancel();
  const late = await answered(last);
  if (late) return late;
  if (last !== undefined) await moveAsk(key, "remove", settings, last).catch(() => undefined);
  return { unjudged: `the host did not answer within ${bound}` };
}

/** `ask` put to its host: a send to the email hook's (`emailHook`), any other to the launch hook's (`hook`); unjudged
 *  where the server has no hook for it. A model login's ask goes only while `loginCheck` lets it, and its answer is
 *  dropped where the claim was lost meanwhile; with no check to make, it is never asked. Never throws. */
const hostAnswer = async (hooks: { readonly phone?: PhoneCalls | undefined; readonly hook?: LaunchHook | undefined; readonly emailHook?: LaunchHook | undefined; readonly loginCheck?: ModelLoginCheck | undefined }, ask: HostAsk, until: number, stop?: AbortSignal, now?: () => number): Promise<HostVerdict> => {
  if (ask.kind === "phone_call") return hooks.phone ? hooks.phone(ask, until, stop) : { unjudged: "this server makes no phone calls" };
  if (ask.kind === "email_send") return hooks.emailHook ? sendToEmailHost(hooks.emailHook, ask, until, stop, now) : { unjudged: "this server has no email hook to send mail with" };
  if (!hooks.hook) return { unjudged: "this server has no launch hook to ask" };
  if (ask.kind !== "model_login") return askHost(hooks.hook, ask, until, stop, now);
  const refusal = async () => (hooks.loginCheck ? hooks.loginCheck(ask) : "this server can't check the claim that asked");
  const before = await refusal();
  if (before !== undefined) return { unjudged: `the server did not ask it: ${before}` };
  const answer = await askHost(hooks.hook, ask, until, stop, now);
  const after = "keep" in answer ? await refusal() : undefined;
  return after === undefined ? answer : { unjudged: `the server dropped its answer: ${after}` };
};

/** The server's relay: every `pollMs` it reads the asks waiting, takes each one still in its bound (one relay, by compare
 *  and set), asks its host (`hook`, or for a send `emailHook`: hostAnswer), and writes the verdict on its row; an ask its
 *  runner never took back is removed LEARNING_ASK_SWEEP_MS past its bound. A read or write that fails is tried at the
 *  next poll; close() stops it and cuts the asks in flight. */
export function startLearningRelay(deps: { readonly settings: Pick<Settings, "all" | "get" | "replaceIf" | "removeIf">; readonly hook?: LaunchHook | undefined; readonly emailHook?: LaunchHook | undefined; /** The server's phone calls (phone-calls.ts): the relay answers that kind in a pool of its own. */ readonly phone?: PhoneCalls; /** The check a model login's ask passes first (model-login-claim.ts). */ readonly loginCheck?: ModelLoginCheck; readonly log?: (line: string, level?: "error") => void; readonly pollMs?: number; readonly now?: () => number; /** The server's seal key: a run's GitHub token is written sealed under it (sealToken), and a message check's verdict sealed with it (message-check.ts sealVerdict). */ readonly sealKey?: Buffer; /** Each GitHub token the host gave, and when it expires: the server's secret stores cut it while it lives. */ readonly seen?: (token: string, expiresAt: number) => void; /** Each ask the host answered, with its verdict (message-check.ts: a refusal forgets its person's attach probe). */ readonly answered?: (ask: HostAsk, verdict: HostVerdict) => void }): { close(): Promise<void> } {
  const calls = startPool(deps, LEARNING_ASK_PREFIX, RELAY_IN_FLIGHT_MAX);
  const results = deps.hook && startPool(deps, RESULT_POOL.prefix, RESULT_SLOTS);
  const phones = deps.phone && startPool(deps, PHONE_POOL.prefix, PHONE_IN_FLIGHT_MAX);
  return { close: async () => { await Promise.all([calls.close(), results?.close(), phones?.close()]); } };
}

// Poll independently so even a slow read of result rows cannot hold up a call.
function startPool(deps: Parameters<typeof startLearningRelay>[0], prefix: string, slots: number) {
  const now = deps.now ?? Date.now;
  const stopped = new AbortController();
  const results = prefix === RESULT_POOL.prefix;
  const inFlight = new Set<{ key: string; row: AskBase; stop: AbortController; done: Promise<void> }>();
  let timer: NodeJS.Timeout | undefined;
  let tick: Promise<void> = Promise.resolve();
  let failing = false;
  const answer = async (key: string, taken: TakenAsk, signal: AbortSignal): Promise<void> => {
    const answered = await hostAnswer(deps, taken.row.ask, taken.row.until, signal, now);
    if ("keep" in answered && answered.token !== undefined) deps.seen?.(answered.token, answered.expires_at ?? now());
    deps.answered?.(taken.row.ask, answered);
    const verdict = sealVerdict(sealToken(answered, taken.row.ask.event_id, deps.sealKey), taken.row.ask, deps.sealKey);
    // Its runner took it back past its bound: the verdict lands nowhere. One written past it is read as unjudged.
    await moveAsk(key, "answer", deps.settings, taken, verdict, now()).catch(() => false);
  };
  const pass = async (): Promise<void> => {
    let rows: Awaited<ReturnType<Settings["all"]>>;
    try {
      rows = await deps.settings.all({ prefix });
      if (failing) deps.log?.("learning judge: the relay reads its asks again");
      failing = false;
    } catch (error) {
      if (!failing) deps.log?.(`learning judge: the relay could not read its asks: ${error instanceof Error ? error.message : String(error)}`, "error");
      failing = true;
      return;
    }
    // Results can disappear when a caller stops. Drain those requests before admitting more in this poll.
    const snapshots = rows.map(({ key, value }) => ({ key, value, row: askRowOf(value) }));
    if (results && inFlight.size) {
      const live = new Map(snapshots.map(({ key, row }) => [key, row]));
      const cancelled = [];
      for (const job of inFlight) {
        const row = live.get(job.key);
        if (row?.state === "taken" && sameAsk(row, job.row)) continue;
        job.stop.abort();
        cancelled.push(job.done);
      }
      await Promise.all(cancelled);
    }
    for (const { key, value, row } of snapshots) {
      if (stopped.signal.aborted) return;
      if (row && poolFor(row.ask).prefix !== prefix) continue;
      if (results && row && key !== prefix + row.ask.event_id) continue;
      const at = now();
      if (!row || (results && row.state === "cancelled") || at > row.until + LEARNING_ASK_SWEEP_MS) {
        await moveAsk(key, "remove", deps.settings, value).catch(() => false);
        continue;
      }
      if (row.state !== "asked" || at >= row.until || inFlight.size >= slots) continue;
      const taken = await moveAsk(key, "take", deps.settings, row).catch(() => false);
      if (typeof taken !== "object") continue;
      if (results) {
        // A cancellation can land after the take and before the send.
        let current: AskSnapshot | undefined;
        try {
          current = askRowOf(await deps.settings.get(key));
        } catch {
          await moveAsk(key, "answer", deps.settings, taken, { unjudged: "the taken result could not be read" }, now()).catch(() => false);
          continue;
        }
        if (!sameAsk(current, taken.row)) continue;
        if (current.state === "cancelled") await moveAsk(key, "remove", deps.settings, current.raw).catch(() => false);
        if (current.state !== "taken") continue;
      }
      const stop = new AbortController();
      const signal = AbortSignal.any([stopped.signal, stop.signal]);
      const job = { key, row: taken.row, stop, done: answer(key, taken, signal).finally(() => inFlight.delete(job)) };
      inFlight.add(job);
    }
  };
  const arm = () => {
    timer = setTimeout(() => {
      tick = pass().finally(() => {
        if (!stopped.signal.aborted) arm();
      });
    }, deps.pollMs ?? (prefix === PHONE_POOL.prefix ? PHONE_RELAY_POLL_MS : LEARNING_RELAY_POLL_MS));
    timer.unref?.();
  };
  arm();
  return {
    close: async () => {
      stopped.abort();
      clearTimeout(timer);
      await tick;
      await Promise.all([...inFlight].map(job => job.done));
    },
  };
}

/** The host a server answers runners beside it with, in its process, by the data directory they share. */
const beside = new Map<string, (ask: HostAsk, until: number, signal?: AbortSignal) => Promise<HostVerdict>>();
const dataKey = (data: string): string => {
  try {
    return realpathSync(resolve(data));
  } catch {
    return resolve(data);
  }
};

/** Sets the judge runners beside a server on `data` ask in its process (the server's hooks: its launch hook, and for a
 *  send its email hook); answers its removal. */
export function besideLearningJudge(data: string, hook: LaunchHook | undefined, emailHook?: LaunchHook, seen?: (token: string, expiresAt: number) => void, answered?: (ask: HostAsk, verdict: HostVerdict) => void, sealKey?: Buffer, loginCheck?: ModelLoginCheck, phone?: PhoneCalls): () => void {
  const key = dataKey(data);
  const judge = async (ask: HostAsk, until: number, signal?: AbortSignal) => {
    const verdict = await hostAnswer({ hook, emailHook, loginCheck, phone }, ask, until, signal);
    if ("keep" in verdict && verdict.token !== undefined) seen?.(verdict.token, verdict.expires_at ?? Date.now());
    answered?.(ask, verdict);
    // Sealed as the relay's are, so a runner takes a message check's verdict on one rule whichever way it came.
    return sealVerdict(verdict, ask, sealKey);
  };
  beside.set(key, judge);
  return () => {
    if (beside.get(key) === judge) beside.delete(key);
  };
}

/** The judge a run's learning end on `data` asks, by the server's row read at each ask: none where the server judges
 *  nothing; where it judges, the server's judge in this process when the runner is beside it, else an ask through the
 *  store; unjudged where it judges with no hook to ask, or the row can't be read. */
export function learningJudgeOf(settings: AskStore, data: string, clock: { now?: () => number; sleep?: (ms: number) => Promise<void>; pollMs?: number } = {}): LearningJudge {
  const now = clock.now ?? Date.now;
  return async (question) => {
    const row = await readLearningJudge(settings);
    if (row === undefined || (row !== "unreadable" && !row.judged)) return undefined;
    if (row === "unreadable") return { unjudged: "whether this server checks what an agent learns could not be read" };
    if (!row.relay) return { unjudged: "this server checks what an agent learns with its launch hook's host, and it has no launch hook" };
    return asked(settings, data, { ...question, event_id: `lrn_${randomUUID().replaceAll("-", "")}` }, now() + LEARNING_JUDGE_MS, clock);
  };
}

/** `ask` put to the server's host: in this process when the runner is beside it, else through the store (always, with no
 *  `data` to find it by). */
export const asked = (settings: AskStore, data: string | undefined, ask: HostAsk, until: number, clock: { now?: () => number; sleep?: (ms: number) => Promise<void>; pollMs?: number }, signal?: AbortSignal): Promise<HostVerdict> => {
  const here = data === undefined ? undefined : beside.get(dataKey(data));
  return here ? here(ask, until, signal) : askThroughStore(settings, ask, until, clock, signal);
};

/** One result check per delivery. Only the launch hook's host sees the question, through the same relay as tool checks. */
export async function connectorResultCheckOf(
  settings: AskStore, data?: string,
  clock: { now?: () => number; sleep?: (ms: number) => Promise<void>; pollMs?: number } = {},
): Promise<ResultGuardDeps["check"]> {
  const row = await readLearningJudge(settings);
  if (row === "unreadable") return async () => ({ verdict: "unjudged" });
  if (!row?.relay) return undefined;
  return async (question, signal, deadline = Infinity) => {
    const until = Math.min(deadline, (clock.now ?? Date.now)() + RESULT_CHECK_MS);
    const answer = await asked(settings, data, { ...question, event_id: `res_${randomUUID().replaceAll("-", "")}` }, until, clock, signal);
    if ("keep" in answer) return { verdict: "allow" };
    if ("refused" in answer) return answer.result ?? { verdict: "refuse" };
    if (answer.unjudged === RESULT_BUSY) return { verdict: "unjudged", skipped: "busy" };
    return { verdict: "unjudged", ...(answer.status !== undefined && { status: answer.status }) };
  };
}

/** Asks the host about one call a tool quota checks. Never throws: a failure is unjudged, and so is a server with no
 *  hook to ask (or a row that can't be read): a checked call is never let through unasked. */
export type ToolCheck = (question: ToolCheckQuestion) => Promise<HostVerdict>;

/** The check a run's gate on `data` asks, by the server's row read at each ask (its `relay`: whether the server has a
 *  hook): the server's host in this process when the runner is beside it, else an ask through the store. */
export function toolCheckOf(settings: AskStore, data: string, clock: { now?: () => number; sleep?: (ms: number) => Promise<void>; pollMs?: number } = {}): ToolCheck {
  const now = clock.now ?? Date.now;
  return async (question) => {
    const row = await readLearningJudge(settings);
    if (row === "unreadable") return { unjudged: "whether this server has a host to check calls with could not be read" };
    if (row === undefined || !row.relay) return { unjudged: "this server has no launch hook to check calls with" };
    return asked(settings, data, { ...question, event_id: `chk_${randomUUID().replaceAll("-", "")}` }, now() + LEARNING_JUDGE_MS, clock);
  };
}

/** Asks the host about what a run is about to be given of what its agent learned. Undefined where the server has no hook
 *  to ask (or is from before the row): nothing is asked, and the run is given what its agent learned as it always was.
 *  Never throws: a failure, or a row that can't be read, is unjudged. */
export type ServedCheck = (question: ServedQuestion) => Promise<HostVerdict | undefined>;

/** The check a claim on `data` puts what its run is about to be given of what its agent learned to, by the server's row
 *  read at each ask: on an API-only server with a hook (`judged` and `relay`, the server whose host judges what its
 *  agents learn as it is kept), the server's host, in this process when the runner is beside it, else an ask through the
 *  store. Any other server asks nothing (undefined): a hook's host on a server not API-only was never told it judges
 *  learning, and would answer an ask it does not know with no verdict, which would withhold everything its agents learned. */
export function servedCheckOf(settings: AskStore, data: string, clock: { now?: () => number; sleep?: (ms: number) => Promise<void>; pollMs?: number } = {}): ServedCheck {
  const now = clock.now ?? Date.now;
  return async (question) => {
    const row = await readLearningJudge(settings);
    if (row === "unreadable") return { unjudged: "whether this server has a host to check what its agents learned with could not be read" };
    if (row === undefined || !row.judged || !row.relay) return undefined;
    return asked(settings, data, { ...question, event_id: `srv_${randomUUID().replaceAll("-", "")}` }, now() + LEARNING_JUDGE_MS, clock);
  };
}

/** Run `run`'s check of its calls, each by the settings key it is asked as and its arguments, put to `check`. */
export const runToolCheck = (check: ToolCheck, run: { readonly agentId: string; readonly runId: string; readonly labels: Readonly<Record<string, string>> }) => (tool: string, args: unknown): Promise<HostVerdict> =>
  check({ kind: "tool_check", agent_id: run.agentId, run_id: run.runId, labels: { ...run.labels }, tool, arguments: args });

/** Sends one email_send call through the server's email hook (email-hook.ts). Never throws: a failure, or a server with no
 *  email hook (or a row that can't be read), is unjudged, and an unjudged send did not go. */
export type EmailSend = (question: EmailSendQuestion, eventId: string) => Promise<HostVerdict>;

/** Where the server on this store sends its runs' mail, by its row read now: `host`, through its email hook; `account`,
 *  over its own account (no hook, or a row from before it); `unknown`, the row can't be read, which sends nothing: a
 *  send that may be the host's to check never goes another way. */
export type EmailMode = "host" | "account" | "unknown";
export async function emailModeOf(settings: Pick<Settings, "get">): Promise<EmailMode> {
  const row = await readLearningJudge(settings).catch(() => "unreadable" as const);
  if (row === "unreadable") return "unknown";
  return row?.email === true ? "host" : "account";
}

/** The send a run's email_send on `data` makes, by the server's row read at each send: the server's email hook's host,
 *  in this process when the runner is beside it, else through the store (always, with no `data`). `eventId`: the call's
 *  own (`<run_id>:<call id>`), its webhook-id, the same on a retry, so the host sends it once. */
export function emailSendOf(settings: AskStore, data: string | undefined, clock: { now?: () => number; sleep?: (ms: number) => Promise<void>; pollMs?: number } = {}): EmailSend {
  const now = clock.now ?? Date.now;
  return async (question, eventId) => {
    const row = await readLearningJudge(settings);
    if (row === "unreadable") return { unjudged: "whether this server sends mail through its host could not be read" };
    if (row === undefined || row.email !== true) return { unjudged: "this server has no email hook to send mail with" };
    return asked(settings, data, { ...question, event_id: eventId }, now() + EMAIL_SEND_MS, clock);
  };
}

/** Asks the operator's host for a run's GitHub token (runner/operator-github.ts): the token and when it expires (ms), or
 *  undefined for none. Never throws. */
export type GithubTokenAsk = (question: GithubTokenQuestion) => Promise<{ readonly token: string; readonly expiresAt: number } | undefined>;

/** The ask a claim on `data` makes for its run's GitHub token, by the server's row read at each ask: none where the server
 *  has no launch hook (`relay` false, or a row from before it); else the server's host, in this process when the runner is
 *  beside it, else through the store, its answer opened with `sealKey` (the runner's: the relay seals it under the
 *  server's). Its event id is a new UUID, its `webhook-id` too; its bound LAUNCH_HOOK_TIMEOUT_MS. */
export function githubTokenOf(settings: AskStore, data: string | undefined, options: { readonly sealKey?: Buffer | undefined; readonly now?: () => number; readonly sleep?: (ms: number) => Promise<void>; readonly pollMs?: number } = {}): GithubTokenAsk {
  const now = options.now ?? Date.now;
  return async (question) => {
    const row = await readLearningJudge(settings).catch(() => "unreadable" as const);
    if (row === "unreadable" || row === undefined || !row.relay) return undefined;
    const eventId = randomUUID();
    let verdict: HostVerdict;
    try {
      verdict = await asked(settings, data, { ...question, event_id: eventId }, now() + LAUNCH_HOOK_TIMEOUT_MS, options);
    } catch {
      return undefined;
    }
    if (!("keep" in verdict) || verdict.expires_at === undefined) return undefined;
    if (verdict.token !== undefined) return { token: verdict.token, expiresAt: verdict.expires_at };
    if (verdict.sealed_token === undefined || !options.sealKey) return undefined;
    try {
      return { token: unseal(options.sealKey, Buffer.from(verdict.sealed_token, "base64"), tokenAad(eventId)).toString("utf8"), expiresAt: verdict.expires_at };
    } catch {
      return undefined;
    }
  };
}

/** Asks the host whether a run may wait for what its wake names, a pull request or an event at a connection: claimed, or
 *  not, under the host's code where it gave one. Never throws. */
export type WakeAsk = (question: PullRequestQuestion | ConnectionQuestion) => Promise<{ readonly claimed: true } | { readonly claimed: false; readonly code?: string }>;

/** The ask a claim on `data` makes for what its run would wait for, by the server's row read at each ask: not
 *  claimed where the server has no launch hook; else the server's host, in this process when the runner is beside it, else
 *  through the store. Its bound is LAUNCH_HOOK_TIMEOUT_MS. */
export function wakeAskOf(settings: AskStore, data: string | undefined, clock: { now?: () => number; sleep?: (ms: number) => Promise<void>; pollMs?: number } = {}): WakeAsk {
  const now = clock.now ?? Date.now;
  return async (question) => {
    const row = await readLearningJudge(settings).catch(() => "unreadable" as const);
    if (row === "unreadable" || row === undefined || !row.relay) return { claimed: false };
    const verdict = await asked(settings, data, { ...question, event_id: `${question.kind === "connection" ? "connection" : "pull"}_${randomUUID().replaceAll("-", "")}` }, now() + LAUNCH_HOOK_TIMEOUT_MS, clock).catch((): HostVerdict => ({ unjudged: "the ask could not be made" }));
    if ("keep" in verdict) return { claimed: true };
    return { claimed: false, ...("refused" in verdict && verdict.category ? { code: verdict.category } : {}) };
  };
}

/** What the host said of a machine a run needs: `ready`, `waiting` or `gone`, its own words; `no_answer`, none of them;
 *  `no_host`, there is none to ask: this server has no launch hook, or its host does not know the kind. */
export type ComputerAnswer = "ready" | "waiting" | "gone" | "no_answer" | "no_host";

/** Asks the host for a machine a run needs, within LAUNCH_HOOK_TIMEOUT_MS. `signal`: the claim's, which ends the ask with
 *  `no_answer`. Never throws. */
export type ComputerAsk = (question: ComputerNeededQuestion, signal?: AbortSignal) => Promise<ComputerAnswer>;

/** The ask a claim on `data` makes for a machine its run needs, by the server's row read at each ask: the server's host,
 *  in this process when the runner is beside it, else through the store. The host is sent the question's own fields and no
 *  other its caller left on the object. */
export function computerAskOf(settings: AskStore, data: string | undefined, clock: { now?: () => number; sleep?: (ms: number) => Promise<void>; pollMs?: number } = {}): ComputerAsk {
  const now = clock.now ?? Date.now;
  return async ({ kind, agent_id, run_id, labels, provider, computer_id, state }, signal) => {
    const row = await readLearningJudge(settings).catch(() => "unreadable" as const);
    if (row === "unreadable") return "no_answer";
    if (row === undefined || !row.relay) return "no_host";
    const verdict = await asked(settings, data, { kind, agent_id, run_id, labels, provider, computer_id, state, event_id: `computer_${randomUUID().replaceAll("-", "")}` }, now() + LAUNCH_HOOK_TIMEOUT_MS, clock, signal).catch((): HostVerdict => ({ unjudged: "the ask could not be made" }));
    if ("keep" in verdict) return "ready";
    if (!("refused" in verdict)) return "no_answer";
    return verdict.category === "waiting" || verdict.category === "gone" ? verdict.category : verdict.category === "unknown_kind" ? "no_host" : "no_answer";
  };
}

/** What a `model_login` ask comes to on the runner: the host's envelope and expiry, as it sealed them, with the ask's
 *  event id (the envelope is bound to it), or a typed refusal (`code`: model-access.ts MODEL_LOGIN_FAILURES; `host`, the
 *  host's own code where it gave one) in words that hold nothing of the answer. Never a token: nothing here can open one. */
export type ModelLoginAnswer = { readonly eventId: string; readonly login: SealedLogin } | { readonly code: string; readonly host?: string; readonly words: string };

/** Asks the host for a run's model login (runner/host-model-login.ts). Never throws. */
export type ModelLoginAsk = (question: ModelLoginQuestion) => Promise<ModelLoginAnswer>;

/** The ask a claim on `data` makes for its run's model login, by the server's row read at each ask: refused where the
 *  server has no launch hook (`relay` false, a row from before it, or one that can't be read); else the server's host, in
 *  this process when the runner is beside it, else through the store, its verdict taken only once it opens under
 *  `sealKey` (the runner's: sealVerdict) for this ask. Its event id is a new UUID, its `webhook-id` too; its bound
 *  LAUNCH_HOOK_TIMEOUT_MS. A missing, late, unsealed or malformed answer is a refusal: never none, never a retry. */
export function modelLoginOf(settings: AskStore, data: string | undefined, options: { readonly sealKey?: Buffer | undefined; readonly now?: () => number; readonly sleep?: (ms: number) => Promise<void>; readonly pollMs?: number } = {}): ModelLoginAsk {
  const now = options.now ?? Date.now;
  return async (question) => {
    const row = await readLearningJudge(settings).catch(() => "unreadable" as const);
    if (row === "unreadable") return { code: "model_login_no_host", words: "whether this server has a host to supply its run's model login could not be read" };
    if (row === undefined || !row.relay) return { code: "model_login_no_host", words: "this server has no launch hook whose host could supply the run's model login" };
    const eventId = randomUUID();
    const ask: HostAsk = { ...question, event_id: eventId };
    let given: HostVerdict;
    try {
      given = await asked(settings, data, ask, now() + LAUNCH_HOOK_TIMEOUT_MS, options);
    } catch {
      given = { unjudged: "the ask could not be made" };
    }
    // Unsealed is the relay's words for a failure before it asked (no hook, no key): kept as they are.
    const verdict = "unjudged" in given && given.seal === undefined ? given : openVerdict(given, ask, options.sealKey);
    if ("keep" in verdict && verdict.login) return { eventId, login: verdict.login };
    if ("refused" in verdict && verdict.category === "unknown_kind") return { code: "model_login_host_unsupported", host: "unknown_kind", words: "the launch hook's host does not supply model logins (it answered unknown_kind)" };
    if ("refused" in verdict) return { code: "model_login_refused", ...(verdict.category ? { host: verdict.category } : {}), words: `the launch hook's host refused the run's model login${verdict.category ? ` (${verdict.category})` : ""}` };
    return { code: "model_login_unanswered", words: `the launch hook's host gave no model login: ${"unjudged" in verdict ? verdict.unjudged : "its answer names none"}` };
  };
}
