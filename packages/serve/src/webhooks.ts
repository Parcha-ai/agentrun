// The webhook a person sets through /v2/settings/webhook: one URL this server POSTs to when a run comes to need its
// person (`run.needs_input`, its status input_required) and when it ends (`run.ended`: completed, failed or cancelled,
// once carried back). Each message is signed by the Standard Webhooks spec (standardwebhooks.com), so a receiver checks
// it with any of that spec's libraries: `webhook-id` (the same on every try: the receiver's idempotency key),
// `webhook-timestamp` (Unix seconds) and `webhook-signature: v1,<base64 HMAC-SHA256 of "{id}.{timestamp}.{body}">`
// under the secret `whsec_<base64 of 32 bytes>`, which this server makes at the first PUT and shows once. A message not
// answered 2xx is tried again on the spec's schedule, cut at about a day; a 410 turns the webhook off.
//
// Everything it keeps is in the one store, so nothing reads a file: its URL and state in settings (WEBHOOK_SETTING), its
// secret sealed in trigger_settings (adapter WEBHOOK_CHANNEL, the server's scope, a replaced one kept retired so a run that
// echoes it is still cut), its messages in channel_posts, each try in channel_attempts, and what each run was told in
// channel_told (channel WEBHOOK_CHANNEL). A run's moment is queued with its told row in one transaction, once, by whichever
// server sees it; a start queues each end the store holds that the ledger does not (catchUp). A write the store refuses
// is told to the caller (`unsaved`), which tells it again.
//
// The operator may set the webhook where the server starts instead (webhookFromEnv): AGENTRUN_WEBHOOK_URL with
// AGENTRUN_WEBHOOK_SECRET, a whsec_ secret the operator makes. That URL and secret are then the webhook, held in this
// process alone, and every message is signed with that secret. A read says so (`signing: "env"`, its secret's `source`
// env) and never shows the secret; a PUT, a rotation and a removal are refused (409 key_set_by_server) to the token and
// the console alike: the webhook is changed where the server starts. A webhook a PUT saved before stays in the store as
// it was, unread, and is the webhook again once the server starts without the variables. A 410 turns the environment's
// webhook off until the server starts again.
import { isDeepStrictEqual } from "node:util";
import { createHash, randomBytes } from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
import { ApiError, type ErrorCode, invalid } from "./errors.js";
import { SERVER_SCOPE, sealedSettingsOverStore, type SealedSettingsOverStore, type SettingsSpec } from "./sealed-settings-store.js";
import type { ComputerUnavailable } from "./run-failure.js";
import { answerOf, keyBytes, MIN_KEY_BYTES, SECRET_PREFIX, signedRequest } from "./standard-webhooks.js";
import type { ChannelAttemptRow, ChannelPostRow, Store } from "./store/index.js";
import { webhookSecretMeta } from "./trigger-secrets-shown.js";
import type { TriggerFailed } from "./triggers.js";
import { restartToAllow, WEBHOOK_PRIVATE_TARGETS_ENV } from "./start-switches.js";
import { isObject, unknownFields } from "./validate.js";
import { BODY_FIELDS } from "./body-fields.js";
import type { ChannelOutcome } from "./store/store.js";
import { isPersonShellRow } from "./timeline/origin.js";

/** A run's two notices, which the server's run-change follower tells. */
export const RUN_EVENTS = ["run.needs_input", "run.ended"] as const;
/** Every event sent to the signed webhook. */
export const WEBHOOK_EVENTS = [...RUN_EVENTS, "trigger.failed", "computer.released", "computer.process_exited"] as const;
/** The event types and the test send's. */
export const MESSAGE_TYPES = [...WEBHOOK_EVENTS, "webhook.test"] as const;
type MessageType = (typeof MESSAGE_TYPES)[number];
/** The file an earlier version kept the webhook in, beside its store: never read, only said at a start when it is left. */
export const WEBHOOK_FILE = "webhook.json";
/** The webhook's channel in the store (channel_posts, channel_attempts, channel_told) and its secret's adapter in
 *  trigger_settings. */
export const WEBHOOK_CHANNEL = "webhook-out";
/** The store setting that holds the webhook's URL, when its secret was made, and why it is off. */
export const WEBHOOK_SETTING = "webhook-out";
/** The waits before each try again, after the first at once: the Standard Webhooks schedule, cut at about a day. */
export const RETRY_MS: readonly number[] = [5_000, 300_000, 1_800_000, 7_200_000, 18_000_000, 36_000_000];
/** The bound on one try, its name's lookup included (WebhooksOptions.timeoutMs changes it). */
const TIMEOUT_MS = 15_000;
/** How far back an end's run.ended is still queued: past the retries (RETRY_MS, about a day), a notice would not be sent
 *  any more. */
const END_NOTICE_WINDOW_MS = 24 * 3_600_000;
/** How many attempts the log keeps, and with them the messages they tried, for a redelivery. */
export const ATTEMPTS_KEPT = 50;
const MAX_URL = 2048;
/** The webhook the operator sets where the server starts: its URL, and its whsec_ signing secret, held by the launcher
 *  as every secret is (by name). Both, or neither. */
export const WEBHOOK_URL_ENV = "AGENTRUN_WEBHOOK_URL";
export const WEBHOOK_SECRET_ENV = "AGENTRUN_WEBHOOK_SECRET";
/** The scope the environment's secret stands under in a Config: no sealed setting has it. */
const ENV_SCOPE = "env";
/** The environment's webhook: its URL and its signing secret. */
export type EnvWebhook = { url: string; secret: string };
/** Why a write of the environment's webhook is refused: it is changed where the server starts. */
const SET_BY_ENV = `This server is started with ${WEBHOOK_URL_ENV} and ${WEBHOOK_SECRET_ENV}: its webhook is changed where the server is started, not here.`;
/** The store setting that holds when this server first used the environment's webhook at its URL: `{ url, since }`.
 *  A restart with the same URL keeps that time as the webhook's `updated_at`, so an end a runner wrote while the server
 *  was down is still due (due). Never the secret. */
const ENV_SINCE_SETTING = "webhook-out:env";
/** What a send to the environment's webhook a 410 turned off says: only a start puts it on again. */
const envOffWith = (reason: string) => `the webhook is off (${reason}): it is set where the server starts (${WEBHOOK_URL_ENV}), so start the server again to turn it back on`;
/** Plain http is for the server's own machine alone (127.0.0.0/8, ::1, localhost), as the launch hook's is. */
const loopbackHost = (hostname: string): boolean => hostname === "localhost" || hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(hostname);

/** The webhook `given` sets (the URL from the environment, the secret as the server holds its own), or undefined when
 *  neither is set. Throws, in words that never hold the secret, when one is set without the other, the URL is not an
 *  https address of at most MAX_URL characters (http only to loopback) or holds a user or password, or the secret is not
 *  a `whsec_` secret of MIN_KEY_BYTES or more. */
export function webhookFromEnv(given: { url?: string | undefined; secret?: string | undefined }): EnvWebhook | undefined {
  const url = given.url?.trim() || undefined;
  const secret = given.secret?.trim() || undefined;
  if (!url && !secret) return undefined;
  if (!secret) throw new Error(`${WEBHOOK_URL_ENV} is set without ${WEBHOOK_SECRET_ENV}: the webhook signs every message it sends. Set both, or neither.`);
  if (!url) throw new Error(`${WEBHOOK_SECRET_ENV} is set without ${WEBHOOK_URL_ENV}: the webhook needs its receiver's URL. Set both, or neither.`);
  const parsed = url.length <= MAX_URL ? URL.parse(url) : null;
  if (!parsed) throw new Error(`${WEBHOOK_URL_ENV} is not a URL of at most ${MAX_URL} characters: give the receiver's https address.`);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error(`${WEBHOOK_URL_ENV} is an http or https address, not ${parsed.protocol}`);
  if (parsed.protocol === "http:" && !loopbackHost(parsed.hostname)) throw new Error(`${WEBHOOK_URL_ENV} is http to ${parsed.hostname}: a webhook off this machine is https. Plain http is for 127.0.0.0/8, ::1 or localhost alone.`);
  if (parsed.username || parsed.password) throw new Error(`${WEBHOOK_URL_ENV} holds no user or password: the receiver checks the signature.`);
  if (!secret.startsWith(SECRET_PREFIX)) throw new Error(`${WEBHOOK_SECRET_ENV} is a Standard Webhooks secret: ${SECRET_PREFIX} and its key in base64.`);
  if (keyBytes(secret) < MIN_KEY_BYTES) throw new Error(`${WEBHOOK_SECRET_ENV}'s key is shorter than ${MIN_KEY_BYTES} bytes: make one of 32 random bytes.`);
  return { url: parsed.href, secret };
}
/** The secret's one field in trigger_settings: minted here, never given. */
const SECRET_FIELD = "secret";
/** Where its secret is kept in trigger_settings (adapter WEBHOOK_CHANNEL): the server's one scope, one minted field. */
export const WEBHOOK_SECRET_SPEC = { scope: "server" as const, fields: { [SECRET_FIELD]: { mint: true as const } } };
/** Where an outbox keeps what it sends and what it says, beside the webhook's own: its channel in the store, its setting,
 *  the sealed field that holds its credential (the webhook's minted secret; Slack's URL, slack.ts), its test message's
 *  type, and its words. */
export type Outbound = {
  channel: string; setting: string; spec: SettingsSpec; field: string; testType: string;
  words: { removed: string; off: string; unset: string; offWith: (reason: string) => string; unreadable: string };
  offCode: ErrorCode;
};
/** The webhook's own: every message type and word as they always were. */
export const WEBHOOK_OUTBOUND: Outbound = {
  channel: WEBHOOK_CHANNEL, setting: WEBHOOK_SETTING, spec: WEBHOOK_SECRET_SPEC, field: SECRET_FIELD, testType: "webhook.test",
  words: {
    removed: "the webhook was removed", off: "the webhook is off", unset: "no webhook is set: PUT /v2/settings/webhook sets one",
    offWith: (reason) => `the webhook is off (${reason}): set it again with PUT /v2/settings/webhook`,
    unreadable: "the secret does not open here (unreadable): set the webhook again",
  },
  offCode: "webhook_off",
};
/** What a receiver's answer turns off: the reason the outbox keeps, and the words its queued messages are dropped with. */
export type Gone = { reason: string; drop: string };
/** How long a try's claim on its message holds (Store.channels.claim): past the try's own bound (TIMEOUT_MS, or the
 *  option's, which the constructor holds under this). */
const CLAIM_MS = 60_000;
/** Names that are this machine or its own network, whatever they resolve to. */
const LOCAL_NAME = /^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i;
/** How a refusal of a private network or this machine is lifted: the operator's switch, at a restart (start-switches.ts). */
const RESTART_WORDS = restartToAllow(WEBHOOK_PRIVATE_TARGETS_ENV);
/** The words a URL on a private network or this machine is refused in, at its PUT. */
const PRIVATE_WORDS = `url is on a private network or this machine, which this server does not send to; ${RESTART_WORDS}`;
/** The words a try refuses `host` in, when it or an address its name resolves to now is not public. */
const notPublic = (host: string) => `refused: ${host} is not a public host; ${RESTART_WORDS}`;

/** The webhook's URL as the server shows it (GET, its log): its origin and the last four characters of its path, never
 *  the whole URL, which can be a credential itself (a chat service's incoming-hook URL). */
export function shownUrl(url: string): string {
  const parsed = URL.parse(url);
  if (!parsed) return "";
  const rest = `${parsed.pathname}${parsed.search}`.replace(/^\/$/, "");
  return rest.length > 4 ? `${parsed.origin}/…${rest.slice(-4)}` : `${parsed.origin}${rest}`;
}

/** What the webhook takes beside its store: `retryMs`, the waits between tries; `privateTargets`, whether it may send to a
 *  private network or this machine (the operator's AGENTRUN_WEBHOOK_PRIVATE_TARGETS, never the API's); `lookup`, every
 *  address a name resolves to (the system resolver by default); `storeRetryMs`, the wait before a try the store failed is
 *  tried again (STORE_RETRY_MS by default); `timeoutMs`, the bound on one try (TIMEOUT_MS by default), under the claim a
 *  try holds its message by (CLAIM_MS), so no try outlives its claim; `rescanMs`, how often it looks for messages no timer
 *  here holds (RESCAN_MS by default). */
export type WebhooksOptions = { rescanMs?: number; retryMs?: readonly number[]; privateTargets?: boolean; lookup?: (host: string) => Promise<string[]>; storeRetryMs?: number; timeoutMs?: number; fromEnv?: EnvWebhook };
/** How soon a try the store failed (its read or its claim threw) is tried again. */
const STORE_RETRY_MS = 5_000;
/** How often the outbox is read again for messages no timer here holds: one another server on the store queued, or was
 *  sending, when it went down. */
const RESCAN_MS = 60_000;
/** The least wait before a queued message whose claim was refused is tried again. */
const RE_ARM_MS = 20;

/** A told row's marker, by what it marks: an end (its time) or a wait (its ask's mark, waitMarkerOf). */
const ENDED = "ended:";
const WAIT = "wait:";
/** How many of a run's waits the ledger keeps: a run asks again with a new mark, so only an old ask read again (a stale
 *  read of the run) needs its mark, and that is one of its last few. */
const WAITS_KEPT = 20;

/** What `emit` did with a notice: `queued`, in the store (or already there, or counted as sent); `unsaved`, the store
 *  refused the write, so the caller tells it again; `off`, no webhook set, or one a 410 turned off, so nothing is to be
 *  sent; `closed`, the server is stopping. */
export type Emitted = "queued" | "unsaved" | "off" | "closed";
/** What a notice says of its run: never its tools' arguments, its output or its input, which a receiver reads through the API.
 *  `agent_name`: its agent's name as the notice is built (server.ts agentNameOf), its id when the agent has no name. */
export type RunNotice = { run_id: string; agent_id: string; agent_name: string; status: string; title: string; pending?: { kind: "question" | "approval" | "stopped" | "model_key_spent" | "budget" | "browser" | "computer"; reason?: string; at_computer?: true; at?: string; pause?: string; broke_off?: true; computer_unavailable?: ComputerUnavailable } };
/** The webhook as the store keeps it, but its secret: `secret_at`, when the secret was made (the same URL keeps it);
 *  `secret_scope`, the scope its secret is sealed under in trigger_settings, one of its own for each secret made, so the
 *  setting names the one secret that signs for its URL, and the two go live in the setting's one write. */
export type OutboundConfig = Config;
type Config = { url: string; secret_at: string; secret_scope: string; updated_at: string; disabled?: { at: string; reason: string } };
/** What the ledger holds of one run: its end (its time), and the waits it was told of (each its ask's mark, waitMarkerOf;
 *  the one it stands at last), kept until the run moves past them: they go with the end that came after them, once that
 *  end is no longer due. */
type Noticed = { ended?: string; waits?: string[]; computer?: Set<string> };
export type Attempt = { webhook_id: string; type: MessageType; at: string; status_code: number | null; latency_ms: number; error: string | null; retry_at: string | null; redelivery: boolean };
/** Whether the secret signs here: sealed, or not, for a seal key it does not open under (or damaged); or the secret the
 *  server was started with (env). */
type Signing = "sealed" | "unreadable" | "env";

const iso = (ms: number) => new Date(ms).toISOString();

/** `work`'s result, or `signal`'s reason the moment it aborts: a lookup that never answers is given up on, not waited out.
 *  `work` is always followed to its end, so one that fails after the abort (a name that answers NXDOMAIN once the server
 *  is stopping) is no unhandled rejection. */
const abortable = <T>(work: Promise<T>, signal: AbortSignal): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
export { signatureOf } from "./standard-webhooks.js";

/** The mark of a run that stands at its stop, ended at `endedAt` by its row: the same however often, and by whom, it is told. */
export const stopMarkerOf = (endedAt: number): string => `stopped:${new Date(endedAt).toISOString()}`;
/** The mark of a run its host paused at `endedAt`: another than its stop's, so a stop of the paused run is told too. */
export const pauseMarkerOf = (endedAt: number): string => `paused:${new Date(endedAt).toISOString()}`;

/** The mark of the wait a run stands at, its webhook-id's marker: one per ask, however often or whenever the run is read,
 *  so every read of the same ask makes the same webhook-id. A question's is its waiting row (run-view.ts withAsks: the
 *  asked call's result, `:waiting`); an approval's, the call it holds; a budget pause's, its time and its cap; a hand-over's, when it
 *  was asked; a stop, which waits on no ask, the last row that shows (not usage, a phase or learning's). Never the last
 *  row for an ask: a run read between the person's answer and its runner's take of it shows the answer last, and a
 *  marker from that row would tell the same ask twice, under two ids. Undefined when there is none. */
export function waitMarkerOf(
  rows: readonly { id: string; kind: string; agent_label?: string | null; source?: string }[],
  pending: { kind?: unknown; id?: unknown; at?: unknown; asked_at?: unknown; cap_usd?: unknown } | null | undefined,
  waiting: boolean,
  learningLabel: string,
): string | undefined {
  // A person's own command's rows (isPersonShellRow) are no step of the run's: a stop's mark never moves for them.
  const last = () => rows.findLast((r) => r.kind !== "usage" && r.kind !== "phase" && r.agent_label !== learningLabel && !isPersonShellRow(r))?.id;
  if (!waiting) return last();
  const kind = pending?.kind;
  if (kind === "approval" && typeof pending?.id === "string") return `approval:${pending.id}`;
  // A pause at the cap, by when it came and the cap it waits at: waits at one cap are one pause, told once, and a raise that
  // still does not cover the step pauses the run anew at the higher cap, told again (the runner writes no row for the
  // refused step, so its time alone would not move).
  if (kind === "budget" && typeof pending?.at === "string") return `budget:${pending.at}${typeof pending.cap_usd === "number" ? `:${pending.cap_usd}` : ""}`;
  if ((kind === "browser" || kind === "computer") && typeof pending?.asked_at === "string") return `${kind}:${pending.asked_at}`;
  return rows.findLast((r) => r.kind === "waiting")?.id ?? last();
}

/** The store slice the webhook reads and writes. */
export type WebhooksStore = Pick<Store, "settings" | "triggerSettings" | "channels" | "flush">;

const attemptView = (row: ChannelAttemptRow): Attempt => ({
  webhook_id: row.postId, type: row.moment as MessageType, at: iso(row.at), status_code: row.statusCode, latency_ms: row.latencyMs, error: row.error,
  retry_at: row.retryAt === null ? null : iso(row.retryAt), redelivery: row.redelivery,
});

export class Webhooks {
  protected readonly secrets: SealedSettingsOverStore;
  protected config?: Config;
  /** The ledger, by run, as channel_told holds it (this server is its one writer), and the waits seen while nothing is
   *  sent, held here only. */
  private readonly notices = new Map<string, Noticed>();
  /** The runs told of since this server started: their ledger entries are this server's news, which a start's catch-up
   *  never drops. */
  private readonly told = new Set<string>();
  protected base = "";
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** The tries in flight, which close() stops and waits for: nothing is written once it is closed. */
  private readonly trying = new Set<Promise<Attempt>>();
  /** The messages with a try in flight, and how many: a settle keeps each in the store until it lands, so one whose
   *  earlier attempts left the log meanwhile can still be redelivered. */
  private readonly sending = new Map<string, number>();
  private readonly stop = new AbortController();
  private closed = false;
  /** What reads the webhook and then writes it (a PUT, a DELETE, a try's outcome and its 410), one after another: each
   *  reads it as the last one left it, so a 410 never turns off a webhook a PUT set again meanwhile, and two first PUTs
   *  never each show a secret the other replaced. */
  private changing: Promise<unknown> = Promise.resolve();
  /** A DELETE under way: no notice is queued meanwhile, so none slips past its drop of the queued messages. */
  private removing = false;
  /** The tries' writes the store refused, each waiting to be written again (resettle), by its timer: the close writes each
   *  at once instead. */
  private readonly rewriting = new Map<NodeJS.Timeout, () => Promise<void>>();
  /** Those writes under way, which the close waits for, so each lands before the store closes. */
  private readonly rewrites = new Set<Promise<void>>();
  /** The message writes in flight (posted), each settled or not: a DELETE, and a 410's turn-off, waits for them before its drop. */
  private readonly posting = new Set<Promise<void>>();

  /** The claims of the tries this server's stop cut, let go once they have ended (close). */
  private readonly cut = new Set<string>();
  private rescan?: NodeJS.Timeout;
  private readonly rescanMs: number;
  private readonly retryMs: readonly number[];
  private readonly privateTargets: boolean;
  private readonly lookup: (host: string) => Promise<string[]>;
  private readonly storeRetryMs: number;
  private readonly timeoutMs: number;
  /** The webhook the server was started with (webhookFromEnv): the webhook while it is set, never written to the store. */
  private readonly fromEnv?: EnvWebhook;

  /** `key` is the server's seal key; `say` takes a log line's fields. */
  constructor(
    private readonly store: WebhooksStore,
    key: Buffer,
    protected readonly say: (fields: Record<string, string | number>) => void,
    options: WebhooksOptions = {},
    /** Which outbox this is: the webhook's (WEBHOOK_OUTBOUND), or another destination's over the same machinery. */
    protected readonly outbound: Outbound = WEBHOOK_OUTBOUND,
  ) {
    this.timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
    // Whole milliseconds: AbortSignal.timeout takes no other, and would throw at every send, after its claim.
    if (!(Number.isInteger(this.timeoutMs) && this.timeoutMs > 0 && this.timeoutMs < CLAIM_MS)) throw new RangeError(`a webhook try's bound is whole milliseconds between 0 and ${CLAIM_MS} (its claim), not ${this.timeoutMs}`);
    this.secrets = sealedSettingsOverStore(store, outbound.channel, outbound.spec, key, say);
    this.retryMs = options.retryMs ?? RETRY_MS;
    this.rescanMs = options.rescanMs ?? RESCAN_MS;
    this.storeRetryMs = options.storeRetryMs ?? STORE_RETRY_MS;
    this.privateTargets = options.privateTargets ?? false;
    this.lookup = options.lookup ?? (async (host) => (await dns.lookup(host, { all: true })).map((a) => a.address));
    if (options.fromEnv) this.fromEnv = options.fromEnv;
  }

  /** Whether the webhook is the one the server was started with: a PUT, a rotation and a removal are refused. */
  setByEnv(): boolean {
    return this.fromEnv !== undefined;
  }

  /** Refuses a write of the webhook while the server was started with one (409 key_set_by_server), naming the variables
   *  and never their values. */
  refuseIfSetByEnv(): void {
    if (this.fromEnv) throw new ApiError("key_set_by_server", SET_BY_ENV, { details: { fields: [WEBHOOK_URL_ENV, WEBHOOK_SECRET_ENV] } });
  }

  /** Reads the saved secrets alone (signingSecrets), writing nothing and sending nothing: a share host's start, which
   *  sends no message but still holds every value this server saved, so an upload carrying one is refused. */
  async readSecrets(): Promise<void> {
    await this.secrets.load();
  }

  /** Reads the webhook, its secret and its ledger once, and goes on with the messages an earlier server left queued, each
   *  at its next try's time, then looks for more every RESCAN_MS. Awaited once at start. */
  async load(): Promise<void> {
    await this.secrets.load();
    if (this.fromEnv) {
      // The environment's webhook: the saved one (its setting and its secret) is left as it was, unread. Its cutoff is
      // when this server first used it at this URL, kept across restarts, so a restart loses no end written meanwhile.
      const since = await this.envSince(this.fromEnv.url);
      this.config = { url: this.fromEnv.url, secret_at: since, secret_scope: ENV_SCOPE, updated_at: since };
    } else {
      this.config = await this.stored();
      // A secret no setting names (one made by a PUT whose setting never landed, or the one a later PUT replaced and could
      // not remove) signs nothing: it goes, retired, still cut from what runs say.
      for (const scope of this.secrets.scopes()) {
        if (scope !== this.config?.secret_scope) await this.secrets.remove(scope).catch((error: Error) => this.say({ condition: "secret_unremoved", error: error.message, level: "error" }));
      }
    }
    for (const row of await this.store.channels.told(this.outbound.channel)) {
      const noticed = this.notices.get(row.runId) ?? {};
      if (row.marker.startsWith(ENDED)) noticed.ended = row.marker.slice(ENDED.length);
      else if (row.marker.startsWith(WAIT)) noticed.waits = [...(noticed.waits ?? []), row.marker.slice(WAIT.length)];
      else if (row.marker.startsWith("computer.")) (noticed.computer ??= new Set()).add(row.marker);
      this.notices.set(row.runId, noticed);
    }
    if (this.config && !this.config.disabled) await this.adopt();
    this.rescanLater();
  }

  /** The webhook's setting as the store holds it, or undefined when none is set. */
  private async stored(): Promise<Config | undefined> {
    const kept = await this.store.settings.get(this.outbound.setting);
    return isObject(kept) && typeof kept.url === "string" && typeof kept.secret_scope === "string" && typeof kept.updated_at === "string" ? (kept as unknown as Config) : undefined;
  }

  /** The webhook held here brought in step with the store's: another server on the store may have set, changed or removed
   *  it since, and a message sent on the old one would go to a receiver it is no longer for. Among this server's own
   *  changes, so it never reads one half made. */
  private refresh(): Promise<void> {
    if (this.fromEnv) return Promise.resolve();
    return this.change(async () => {
      const kept = await this.stored();
      const held = this.config;
      if (isDeepStrictEqual(kept, held)) return;
      // One a 410 turned off here, which the store would not write, stays off until it is set again.
      if (held?.disabled && kept && !kept.disabled && kept.url === held.url && kept.updated_at === held.updated_at) return;
      if (kept && kept.secret_scope !== held?.secret_scope) await this.secrets.load();
      this.config = kept;
    });
  }

  /** Arms every message still to send that no timer or try here holds. One claimed is armed for when its claim runs out,
   *  never before: another server may still be sending it. A test send is tried once, so one left untried failed. */
  private async adopt(): Promise<void> {
    for (const post of await this.store.channels.queued(this.outbound.channel)) {
      if (this.closed) return;
      if (this.timers.has(post.id) || this.sending.has(post.id)) continue;
      const claimed = post.state === "sending" ? post.claimedUntil ?? 0 : 0;
      if (post.moment !== this.outbound.testType) this.schedule(post.id, Math.max(0, (claimed ? claimed + RE_ARM_MS : post.nextAt) - Date.now()));
      else if (claimed < Date.now()) await this.store.channels.settle(post.id, { state: "dropped", reason: "a test send is tried once" });
    }
  }

  private rescanLater(): void {
    if (this.closed) return;
    this.rescan = setTimeout(() => {
      // Off or unset, nothing is taken up: a try would drop it.
      const reading = this.refresh().then(() => (this.config && !this.config.disabled ? this.adopt() : undefined));
      reading.catch((error: Error) => this.say({ condition: "outbox_unread", error: error.message, level: "error" })).finally(() => this.rescanLater());
    }, this.rescanMs);
    this.rescan.unref();
  }

  /** When this server first used the environment's webhook at `url`: the time the store keeps for that URL, else now,
   *  kept for the next start. A store that does not read or keep it gives now, and the start goes on. */
  private async envSince(url: string): Promise<string> {
    const now = new Date().toISOString();
    try {
      const kept = await this.store.settings.get(ENV_SINCE_SETTING);
      if (isObject(kept) && kept.url === url && typeof kept.since === "string" && Number.isFinite(Date.parse(kept.since))) return kept.since;
      await this.store.settings.put(ENV_SINCE_SETTING, { url, since: now });
      await this.store.flush();
    } catch (error) {
      this.say({ condition: "webhook_env_since_unkept", error: (error as Error).message, level: "warn" });
    }
    return now;
  }

  /** Where the page is, for each notice's link to its run. */
  attach(base: string): void {
    this.base = base.replace(/\/+$/, "");
  }

  /** The secret, and each one this webhook held before (removed by a DELETE, or replaced: kept retired in the store), for
   *  the server's list of its own secrets (server-secrets.ts): a run that echoes an old one is cut all the same. */
  signingSecrets(): string[] {
    return this.fromEnv ? [...this.secrets.values(), this.fromEnv.secret] : this.secrets.values();
  }

  /** GET: the URL, whether the secret signs here, and why the webhook is off, if it is; its secret's metadata, never the
   *  secret. */
  view() {
    const config = this.config;
    if (!config) return { configured: false as const, secret: webhookSecretMeta(false, null) };
    const secret = this.fromEnv ? webhookSecretMeta(true, null, "env") : webhookSecretMeta(true, config.secret_at);
    return { configured: true as const, url: shownUrl(config.url), signing: this.signing(), secret, disabled: config.disabled ?? null, updated_at: config.updated_at };
  }

  /** PUT: the URL, and the webhook on again. The first makes the secret and answers it, once, and so does one that changes
   *  the URL: a new receiver gets a new secret, so no one who may set the URL can have messages signed for another
   *  receiver. One that keeps the URL keeps the secret. A URL on a private network or this machine is refused (unless the
   *  operator allows it), by name or by any address its name resolves to; each try checks again (tryOnce). */
  async save(body: Record<string, unknown>): Promise<{ created: boolean; view: ReturnType<Webhooks["view"]>; secret?: string }> {
    this.refuseIfSetByEnv();
    const issues = unknownFields(body, BODY_FIELDS.saveWebhook);
    const url = typeof body.url === "string" && body.url.length <= MAX_URL ? URL.parse(body.url) : null;
    if (body.url === undefined) issues.push({ field: "url", reason: "missing", message: "url is the http or https address to POST each message to" });
    else if (!url || !["http:", "https:"].includes(url.protocol)) issues.push({ field: "url", reason: "invalid", message: `url is an http or https address of at most ${MAX_URL} characters` });
    else if (url.username || url.password) issues.push({ field: "url", reason: "invalid", message: "url holds no user or password: the receiver checks the signature" });
    else if ((await this.privateAt(url)) !== undefined) issues.push({ field: "url", reason: "invalid", message: PRIVATE_WORDS });
    if (issues.length) throw invalid(issues);
    return this.change(() => this.saveNow(url!.href));
  }

  /** The PUT's change, once every change before it has landed: the webhook as the last one left it, then the new one. */
  private async saveNow(href: string): Promise<{ created: boolean; view: ReturnType<Webhooks["view"]>; secret?: string }> {
    const was = this.config;
    const now = new Date().toISOString();
    // A new URL gets a new secret, and so does one whose secret does not open here (sealed under another key).
    const rotates = !was || was.url !== href || this.signingSecret() === undefined;
    // A new secret is sealed under a scope of its own before the setting that names it is written: until that write lands,
    // the webhook is the one it was, its URL with its secret, and a try signs with that.
    const scope = rotates ? `${SERVER_SCOPE}:${randomBytes(8).toString("hex")}` : was!.secret_scope;
    const secret = rotates ? await this.secrets.mint(scope, SECRET_FIELD) : undefined;
    try {
      await this.write({ url: href, secret_at: rotates ? now : was!.secret_at, secret_scope: scope, updated_at: now });
    } catch (error) {
      // A secret made here and never shown signs nothing: removed (retired, still cut), so the next PUT that needs one makes
      // one and shows it, and no one keeps a secret no one was given.
      await this.putBack(was, secret ? scope : undefined);
      throw error;
    }
    // The secret it replaces goes, retired: a run that echoes it is still cut. One not removed now is removed at the next
    // start (load).
    if (rotates && was && was.secret_scope !== scope) await this.secrets.remove(was.secret_scope).catch((removal: Error) => this.say({ condition: "secret_unremoved", error: removal.message, level: "error" }));
    return { created: !was, view: this.view(), ...(secret ? { secret } : {}) };
  }

  /** After a change whose write failed. The store may hold the new setting all the same (a put that landed, its flush
   *  failed), and every server on the store would take it up (refresh). The old one, or none, goes back first, and only
   *  once it is durable does the new secret (`scope`) go: the store never names a secret that is gone. If it can't go
   *  back, the new secret stays, and the next start removes whichever secret the setting does not name (load). */
  private async putBack(was: Config | undefined, scope: string | undefined): Promise<void> {
    const restored = await (was ? this.write(was) : this.unwrite()).then(() => true, () => false);
    if (restored && scope) await this.secrets.remove(scope).catch((removal: Error) => this.say({ condition: "secret_unremoved", error: removal.message, level: "error" }));
  }

  /** POST .../secret: a new secret for the URL set now, answered once; the webhook is otherwise as it was (its URL, when
   *  it was set, and off if a 410 turned it off). The secret it replaces goes at once, retired (still cut from what a run
   *  says): every try from then on, of a message queued before it too, is signed with the new one, since a try signs with
   *  the secret the setting names when it sends (tryOnce). A try already sending was signed with the old one. As a PUT
   *  does, the new secret is sealed under a scope of its own before the setting that names it is written, and a write
   *  that fails leaves the old secret signing, after a restart too. */
  rotate(): Promise<{ view: ReturnType<Webhooks["view"]>; secret: string }> {
    this.refuseIfSetByEnv();
    return this.change(async () => {
      const was = this.config;
      if (!was) throw new ApiError("not_found", "no webhook is set: PUT /v2/settings/webhook sets one");
      const scope = `${SERVER_SCOPE}:${randomBytes(8).toString("hex")}`;
      const secret = await this.secrets.mint(scope, SECRET_FIELD);
      try {
        await this.write({ ...was, secret_at: new Date().toISOString(), secret_scope: scope });
      } catch (error) {
        await this.putBack(was, scope);
        throw error;
      }
      await this.secrets.remove(was.secret_scope).catch((removal: Error) => this.say({ condition: "secret_unremoved", error: removal.message, level: "error" }));
      return { view: this.view(), secret };
    });
  }

  /** DELETE: the webhook gone, its queued messages with it, and its secret (retired: still cut from what a run says); the
   *  log of attempts stays. In that order: shut to new notices, its queued messages dropped, the setting removed, then
   *  every secret of the webhook, on every DELETE (none once gone), so a removal of a secret that failed is finished by
   *  the next DELETE, and whatever fails, nothing of the removed webhook is left to send, to it or to a later one. */
  remove(): Promise<void> {
    this.refuseIfSetByEnv();
    return this.change(async () => {
      if (this.config) {
        this.removing = true;
        try {
          // Every message whose write passed the check before the DELETE began lands first (on Postgres another pooled
          // connection may commit it later): then the drop takes it too, and none outlives the DELETE.
          await Promise.all([...this.posting]);
          await this.drop(this.outbound.words.removed, true);
          await this.store.settings.remove(this.outbound.setting);
          await this.store.flush();
          this.config = undefined;
        } finally {
          this.removing = false;
        }
      }
      for (const scope of this.secrets.scopes()) await this.secrets.remove(scope);
    });
  }

  /** `work`, once every change of the webhook asked for before it has settled, failed or not. */
  protected change<T>(work: () => Promise<T>): Promise<T> {
    const done = this.changing.then(work, work);
    this.changing = done.then(() => undefined, () => undefined);
    return done;
  }

  /** GET .../deliveries: the last attempts, newest first. */
  async attemptsView(): Promise<{ attempts: Attempt[] }> {
    return { attempts: (await this.store.channels.attempts(this.outbound.channel, ATTEMPTS_KEPT)).map(attemptView) };
  }

  /** Whether a run's `type` notice would be queued now: a webhook set and on. The server's follower reads a run held in its
   *  claim waiting on its person only while something hears it (held-waits.ts); read at each of its passes, so a webhook
   *  set, set again after a 410 turned it off, or removed counts from the next. */
  hears(_type: (typeof WEBHOOK_EVENTS)[number]): boolean {
    return !this.closed && this.config !== undefined && !this.config.disabled;
  }

  /** A run's moment, told by the server each time it sees it (a wait reached, an end the store has): queued once, when a
   *  webhook is set and on, with its ledger row in the same transaction. `marker` makes its webhook-id: the same moment,
   *  seen again after a restart, has the same id, which is a receiver's idempotency key. An end before the webhook was
   *  set, or past the day, counts as sent. */
  async emit(type: (typeof RUN_EVENTS)[number], run: RunNotice, marker: string): Promise<Emitted> {
    if (this.closed) return "closed";
    this.told.add(run.run_id);
    const ends = type === "run.ended";
    const seen = this.notices.get(run.run_id);
    // One message per (run, wait): a wait the run was told of already, last or earlier, is never queued again.
    if (ends ? seen?.ended === marker : seen?.waits?.includes(marker)) return "queued";
    // The waits told, this one newest; the oldest go past WAITS_KEPT.
    const waits = [...(seen?.waits ?? []), marker];
    const kept = waits.slice(-WAITS_KEPT);
    const config = this.config;
    // Off, or being removed (a DELETE under way): nothing is to be sent, so nothing is queued past its drop.
    if (!config || config.disabled || this.removing) {
      // A wait seen while nothing is to be sent is noted here, never written: told again, it reads nothing.
      if (!ends) this.notices.set(run.run_id, { waits: kept });
      return "off";
    }
    if (ends && !this.due(marker, config)) return "queued";
    const id = this.messageId(`${run.run_id}\n${type}\n${marker}`);
    const data = { run_id: run.run_id, agent_id: run.agent_id, agent_name: run.agent_name, status: run.status, title: run.title, url: `${this.base}/#/runs/${encodeURIComponent(run.run_id)}`, ...(run.pending ? { pending: run.pending } : {}) };
    // A new wait goes beside the run's earlier waits and replaces its end (one after an end is a continued run's, past that
    // end); an end replaces the run's last end and keeps its waits.
    const told = ends ? { runId: run.run_id, marker: `${ENDED}${marker}`, replacing: ENDED } : { runId: run.run_id, marker: `${WAIT}${marker}`, replacing: ENDED };
    let added: boolean;
    try {
      added = await this.posted({ id, channel: this.outbound.channel, runId: run.run_id, moment: type, body: this.body(type, data), nextAt: Date.now() }, told);
    } catch (error) {
      this.say({ condition: "outbox_unwritable", webhook_id: id, error: (error as Error).message, level: "error" });
      return "unsaved";
    }
    this.notices.set(run.run_id, ends ? { ...this.notices.get(run.run_id), ended: marker } : { waits: kept });
    // The waits past WAITS_KEPT leave the store's ledger too; one not forgotten now is forgotten with the next.
    if (!ends && waits.length > kept.length) await this.store.channels.forget(this.outbound.channel, waits.slice(0, waits.length - kept.length).map((gone) => ({ runId: run.run_id, marker: `${WAIT}${gone}` }))).catch(() => undefined);
    await this.prune(config);
    // A message already there (an earlier telling whose durable commit failed after its write) is armed too, unless it is.
    if (added || !this.timers.has(id)) this.schedule(id, 0);
    return "queued";
  }

  /** One release per held computer and one exit per process, even when the release reads an exit already
   *  told while the computer was up. Their markers live beside the run's until its end ages out. */
  async emitComputer(type: "computer.released" | "computer.process_exited", data: { id: string; process_id?: string }, at: string): Promise<Emitted> {
    if (this.closed) return "closed";
    if (!this.config || this.config.disabled || this.removing) return "off";
    const runId = data.id;
    const marker = data.process_id === undefined ? type : `${type}:${data.process_id}`;
    if (!this.due(at, this.config) || this.notices.get(runId)?.computer?.has(marker)) return "queued";
    const id = this.messageId(`${runId}\n${type}\n${data.process_id ?? runId}`);
    try {
      const added = await this.posted({ id, channel: this.outbound.channel, runId, moment: type, body: this.body(type, data), nextAt: Date.now() }, { runId, marker });
      const seen = this.notices.get(runId) ?? {};
      (seen.computer ??= new Set()).add(marker);
      this.notices.set(runId, seen);
      if (added || !this.timers.has(id)) this.schedule(id, 0);
    } catch (error) {
      this.say({ condition: "outbox_unwritable", webhook_id: id, error: (error as Error).message, level: "error" });
      return "unsaved";
    }
    return "queued";
  }

  /** A trigger's failed firing (triggers.ts), queued once: its webhook-id is made from the firing's key, so the same
   *  failure told again, by a later server too, is the same message. Its trigger keeps whether it was queued. */
  async emitTrigger(failed: TriggerFailed, firingKey: string): Promise<Emitted> {
    if (this.closed) return "closed";
    if (!this.config || this.config.disabled || this.removing) return "off";
    const id = this.messageId(`trigger.failed\n${firingKey}`);
    try {
      if ((await this.posted({ id, channel: this.outbound.channel, moment: "trigger.failed", body: this.body("trigger.failed", failed), nextAt: Date.now() })) || !this.timers.has(id)) this.schedule(id, 0);
    } catch (error) {
      this.say({ condition: "outbox_unwritable", webhook_id: id, error: (error as Error).message, level: "error" });
      return "unsaved";
    }
    return "queued";
  }

  /** A start's catch-up, once its runs are read (`rows`, the store's: a row with no state is an ended one). First the
   *  ledger as the store now stands: a run the store no longer has goes, and a wait of a run it holds as ended goes (an
   *  end the webhook was off for never moved it past). Then each end the store holds that the ledger does not, and that is
   *  still due, is queued under the store's end time, so under the same webhook-id. `current` reads the run as the store
   *  holds it right before its end is queued, with its notice (null: no such run now): a run continued since the rows
   *  were read has moved past that end, which is not queued again. Answers the runs whose end the store refused to queue
   *  (`unsaved`): the caller tells each again until it is saved (server.ts endsLeft), since no feed change will. */
  async catchUp(rows: Iterable<{ id: string; state?: string; endedAt?: string; stop?: boolean }>, current: (id: string) => Promise<{ state?: string; endedAt?: string; notice: RunNotice } | null>): Promise<string[]> {
    const config = this.config;
    const unsaved: string[] = [];
    if (this.closed || !config || config.disabled) return unsaved;
    const store = new Map([...rows].map((row) => [row.id, row]));
    const forget: { runId: string; marker: string }[] = [];
    for (const [id, noticed] of this.notices) {
      const row = store.get(id);
      // A row a stop ended (`stop`) may stand at the person's stop, a wait: its waits are kept, so it is never told again.
      if (this.told.has(id) || (row && (row.state === "running" || row.stop || !noticed.waits?.length))) continue;
      for (const wait of noticed.waits ?? []) forget.push({ runId: id, marker: `${WAIT}${wait}` });
      if (!row) for (const marker of noticed.computer ?? []) forget.push({ runId: id, marker });
      if (!row && noticed.ended !== undefined) forget.push({ runId: id, marker: `${ENDED}${noticed.ended}` });
    }
    if (forget.length) {
      await this.store.channels.forget(this.outbound.channel, forget);
      for (const { runId } of forget) {
        const noticed = this.notices.get(runId);
        if (store.has(runId) && noticed?.ended !== undefined) this.notices.set(runId, { ...noticed, waits: [] });
        else this.notices.delete(runId);
      }
    }
    for (const { id, state, endedAt } of store.values()) {
      if (state === "running" || !endedAt || this.notices.get(id)?.ended === endedAt || !this.due(endedAt, config)) continue;
      const now = await current(id).catch((error: Error) => (this.say({ condition: "notice_unread", run: id, error: error.message, level: "error" }), undefined));
      if (now === undefined) continue;
      if (!now || now.state === "running" || now.endedAt !== endedAt) {
        this.say({ condition: "end_moved_on", run: id, ended: endedAt });
        continue;
      }
      // Stopped by a person, the run stands at that stop (input_required): its wait is told, run.needs_input, not an end.
      if (now.notice.status === "input_required") continue;
      if ((await this.emit("run.ended", now.notice, endedAt)) === "unsaved") unsaved.push(id);
    }
    return unsaved;
  }

  /** A moment's message id, made from `key` (the same moment, told again by a later server too, has the same id). The
   *  store keeps one message per id across every channel, so another outbox's ids are made under its channel too: Slack's
   *  message for a run's end is never the webhook's, whichever is written first. The webhook's ids are as they always were. */
  private messageId(key: string): string {
    const made = this.outbound.channel === WEBHOOK_CHANNEL ? key : `${this.outbound.channel}\n${key}`;
    return `msg_${createHash("sha256").update(made).digest("hex").slice(0, 32)}`;
  }

  /** POST .../test: a `webhook.test` message tried once now, never again; its attempt. */
  async test(): Promise<Attempt> {
    this.need();
    const id = `msg_${randomBytes(16).toString("hex")}`;
    await this.posted({ id, channel: this.outbound.channel, moment: this.outbound.testType, body: this.body(this.outbound.testType, {}), nextAt: Date.now() });
    return this.attempt(id, { retry: false, redelivery: false });
  }

  /** A message (and its ledger row, `told`) queued in one transaction, then made durable (the store's flush, as every write
   *  the server confirms is) before it is answered or tried: a crash of the machine never loses a message answered
   *  `queued`, nor the row that keeps it from being told twice. Tracked while in flight, so a DELETE waits for it. */
  private posted(post: Parameters<WebhooksStore["channels"]["post"]>[0], told?: Parameters<WebhooksStore["channels"]["post"]>[1]): Promise<boolean> {
    const writing = (async () => {
      const added = await this.store.channels.post(post, told);
      await this.store.flush();
      return added;
    })();
    const held = writing.then(() => undefined, () => undefined);
    this.posting.add(held);
    void held.then(() => this.posting.delete(held));
    return writing;
  }

  /** POST .../deliveries/{webhook_id}/redeliver: the message sent again once now, under its own webhook-id and body. */
  async redeliver(id: string): Promise<Attempt> {
    this.need();
    const post = await this.store.channels.get(id);
    if (!post || post.channel !== this.outbound.channel) throw new ApiError("not_found", `no message ${id} among the last ${ATTEMPTS_KEPT} attempts`);
    return this.attempt(id, { retry: false, redelivery: true });
  }

  /** Stops: no try starts, those in flight are cut and waited for, and nothing more is written but the tries' writes the
   *  store refused before (resettle), each written now and waited for, so a try's known outcome (a delivered message, a
   *  410's turn-off) lands before the store closes. A message cut here goes back to the queue, for the next server (its
   *  receiver may get it twice, under the same webhook-id). */
  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.rescan);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    const waiting = [...this.rewriting];
    this.rewriting.clear();
    for (const [timer, rewrite] of waiting) (clearTimeout(timer), void rewrite());
    this.stop.abort();
    await Promise.allSettled([...this.trying]);
    await Promise.allSettled([...this.rewrites]);
    const cut = [...this.cut];
    this.cut.clear();
    // Refused, the next server takes them once their claims run out.
    await this.store.channels.release(this.outbound.channel, cut).catch((error: Error) => this.say({ condition: "claims_unreleased", error: error.message, level: "warn" }));
  }

  /** Why `url` may not be sent to (a private address, by name or by what the name resolves to now), or undefined. A name
   *  that does not resolve passes here: the try resolves it again, and refuses then. */
  private async privateAt(url: URL): Promise<string | undefined> {
    if (this.privateTargets) return undefined;
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (LOCAL_NAME.test(host)) return host;
    const { isPrivateAddress } = await import("@parcha/pi-browser");
    if (net.isIP(host)) return isPrivateAddress(host) ? host : undefined;
    const addresses = await this.lookup(host).catch(() => [] as string[]);
    return addresses.find(isPrivateAddress);
  }

  /** The address a try dials for `url`, checked: every address its name resolves to now is public (unless the operator
   *  allows private ones), and the connection goes to the one checked, so a name that resolves again between the check
   *  and the connect cannot reach another. A refusal in words. */
  private async dialled(url: URL, signal: AbortSignal): Promise<{ dispatcher?: Agent } | { refused: string }> {
    if (this.privateTargets) return {};
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (LOCAL_NAME.test(host)) return { refused: notPublic(host) };
    const { isPrivateAddress, pinnedLookup } = await import("@parcha/pi-browser");
    let addresses: string[];
    try {
      addresses = net.isIP(host) ? [host] : await abortable(this.lookup(host), signal);
    } catch (error) {
      // The try's own bound, cut or the server stopping: the lookup is given up on, never waited out.
      if (signal.aborted) return { refused: (signal.reason as Error | undefined)?.name === "TimeoutError" ? `no answer in ${this.timeoutMs / 1000} s` : "not reached: the server is stopping" };
      return { refused: `not reached: ${(error as { code?: string }).code ?? "its name does not resolve"}` };
    }
    // A name that resolves to nothing is no switch's refusal: the operator's switch would not reach it either.
    if (!addresses.length) return { refused: `refused: ${host} is not a public host` };
    if (addresses.some(isPrivateAddress)) return { refused: notPublic(host) };
    return { dispatcher: new Agent({ connect: { lookup: pinnedLookup(addresses[0]!) } }) };
  }

  private signing(): Signing {
    if (this.fromEnv) return "env";
    return this.signingSecret() !== undefined ? "sealed" : "unreadable";
  }

  /** The secret the webhook's setting names, opened here (the environment's, for the environment's webhook); undefined
   *  when none is set, or it does not open here. */
  private signingSecret(config: Config | undefined = this.config): string | undefined {
    if (config && this.fromEnv && config.secret_scope === ENV_SCOPE) return this.fromEnv.secret;
    return config ? this.secrets.get(config.secret_scope, this.outbound.field) : undefined;
  }

  protected body(type: string, data: unknown): string {
    return JSON.stringify({ type, timestamp: new Date().toISOString(), data });
  }

  /** The setting written, then held here: a write the store refuses throws, and what was held stays held. */
  protected async write(config: Config): Promise<void> {
    // The environment's webhook is never written: a 410 turns it off in this process, until the server starts again.
    if (this.fromEnv) {
      this.config = config;
      return;
    }
    await this.store.settings.put(this.outbound.setting, config);
    // Durable before the PUT (or the 410 that turns it off) answers, as the store's other confirmed writes are.
    await this.store.flush();
    this.config = config;
  }

  /** The setting removed, durably, and none held here: a removal the store refuses throws, and what was held stays held. */
  protected async unwrite(): Promise<void> {
    await this.store.settings.remove(this.outbound.setting);
    await this.store.flush();
    this.config = undefined;
  }

  /** Whether an end's run.ended is still to be queued: at or after the webhook was set and the day began (a marker that
   *  names no time is not judged by one). The catch-up and the ledger's pruning read the same line, so the ledger never
   *  forgets an end a start would look for. */
  private due(endedAt: string, config: Config): boolean {
    const at = Date.parse(endedAt);
    return !Number.isFinite(at) || at >= Math.max(Date.parse(config.updated_at), Date.now() - END_NOTICE_WINDOW_MS);
  }

  /** The ledger's ends no longer due go (a start would not look for them). Waits with no end after them stay while the run
   *  stands at them, however long: never pruned by age, so the same question is never asked again. */
  private async prune(config: Config): Promise<void> {
    const stale = [...this.notices].filter(([, noticed]) => noticed.ended !== undefined && !this.due(noticed.ended, config));
    if (!stale.length) return;
    try {
      await this.store.channels.forget(this.outbound.channel, stale.flatMap(([runId, noticed]) => [`${ENDED}${noticed.ended}`, ...(noticed.computer ?? [])].map((marker) => ({ runId, marker }))));
    } catch {
      return;
    }
    for (const [runId, noticed] of stale) {
      if (!noticed.waits?.length) this.notices.delete(runId);
      else this.notices.set(runId, { waits: noticed.waits });
    }
  }

  private schedule(id: string, delayMs: number): void {
    if (this.closed) return;
    clearTimeout(this.timers.get(id));
    const timer = setTimeout(() => {
      this.timers.delete(id);
      // No try rejects unhandled, which would stop the server: one that throws (a store that failed its read or its claim)
      // is said, its message stays as it was, and it is tried again after STORE_RETRY_MS, as long as the message is queued:
      // its timer was its only one. A try of a message no longer queued (sent, dropped) claims nothing, and ends there.
      this.attempt(id, { retry: true, redelivery: false }).catch((error: unknown) => {
        try {
          this.say({ condition: "attempt_failed", webhook_id: id, error: error instanceof Error ? error.message : String(error), level: "error" });
        } catch {}
        this.schedule(id, this.storeRetryMs);
      });
    }, delayMs);
    timer.unref();
    this.timers.set(id, timer);
  }

  private attempt(id: string, how: { retry: boolean; redelivery: boolean }): Promise<Attempt> {
    this.sending.set(id, (this.sending.get(id) ?? 0) + 1);
    const trying = this.tryOnce(id, how).finally(() => {
      this.trying.delete(trying);
      const left = this.sending.get(id)! - 1;
      if (left) this.sending.set(id, left);
      else this.sending.delete(id);
    });
    this.trying.add(trying);
    return trying;
  }

  /** One try: POSTed, signed, to the URL set now; no redirect followed, at most 15 s. Not 2xx: tried again after the
   *  next wait (`retry`), else dropped, and the log says so. A 410 turns the webhook off. A redelivery is a try of its
   *  own: it marks a message sent when it lands, and never drops one. */
  private async tryOnce(id: string, how: { retry: boolean; redelivery: boolean }): Promise<Attempt> {
    let now = Date.now();
    const post = await this.store.channels.get(id);
    const attempt: Attempt = { webhook_id: id, type: (post?.moment ?? this.outbound.testType) as MessageType, at: iso(now), status_code: null, latency_ms: 0, error: null, retry_at: null, redelivery: how.redelivery };
    if (this.closed || !post) return attempt;
    // Before the claim: a store that fails this read leaves the message as it was, tried again by its timer.
    await this.refresh();
    if (this.closed) return attempt;
    // Read again: the claim runs from now, and a wait above behind a change being made would shorten it.
    now = Date.now();
    attempt.at = iso(now);
    // The try's own id: its claim's token, which fences its outcome's write (settleTry), and its row in the log, once.
    const tryId = randomBytes(12).toString("hex");
    // A message's own try claims it first (compare-and-set): a try already out, or one that settled it, holds it. The
    // claim answers the message as it took it, which its outcome counts from; a redelivery claims nothing.
    let claimed: ChannelPostRow | undefined;
    if (!how.redelivery) {
      claimed = await this.store.channels.claim(id, now, CLAIM_MS, tryId);
      if (!claimed) {
        // Not taken. One still queued was not due yet (its timer fired a little before its time) or lost a race with a
        // try that has settled it again since: armed again for its time, never left without a timer. One sent, dropped
        // or held by another try is not this try's.
        const standing = await this.store.channels.get(id);
        if (standing?.state === "queued") this.schedule(id, Math.max(standing.nextAt - Date.now(), RE_ARM_MS));
        return attempt;
      }
    }
    const config = this.config;
    // Signed with the secret this setting names: the URL and its secret, as the store holds them together.
    const secret = this.signingSecret(config);
    let failure: string | undefined;
    let gone: Gone | undefined;
    if (!config) failure = this.outbound.words.removed;
    else if (config.disabled) failure = this.outbound.words.off;
    else if (secret === undefined) failure = this.outbound.words.unreadable;
    else {
      const timestamp = String(Math.floor(now / 1000));
      const started = performance.now();
      const { url: target, headers } = this.request(config, secret, id, timestamp, post.body);
      // One bound for the whole try, its name's lookup included, and the server's stop cuts it all (close()).
      const signal = AbortSignal.any([AbortSignal.timeout(this.timeoutMs), this.stop.signal]);
      const dial = await this.dialled(target, signal);
      if ("refused" in dial) failure = dial.refused;
      else {
        try {
          const res = await undiciFetch(target, {
            method: "POST", redirect: "manual", signal,
            headers,
            body: post.body,
            ...(dial.dispatcher ? { dispatcher: dial.dispatcher } : {}),
          });
          attempt.status_code = res.status;
          ({ failure, gone } = await this.judged(res));
        } catch (error) {
          failure = (error as Error).name === "TimeoutError" ? `no answer in ${this.timeoutMs / 1000} s` : `not reached: ${(error as { cause?: { code?: string } }).cause?.code ?? (error as Error).message}`;
        } finally {
          await dial.dispatcher?.close().catch(() => undefined);
        }
      }
      attempt.latency_ms = Math.round(performance.now() - started);
    }
    // A failure's words never hold the credential (an outbox whose URL is its credential: Slack's).
    if (failure !== undefined && secret) failure = failure.split(secret).join("…");
    // In its words, written or not: a try the server's stop cut short still says why it ended.
    attempt.error = failure ?? null;
    if (this.closed) {
      if (claimed) this.cut.add(tryId);
      return attempt;
    }
    // What the try found is settled against the webhook as it stands once every change asked for before it (a PUT, a
    // DELETE, another try's 410) has landed: a 410 never turns off a webhook a PUT is setting again meanwhile.
    return this.change(() => this.settleTry(id, how, now, tryId, claimed, config, failure, attempt, gone));
  }

  /** What a try sends to (`url`) and with which headers, for the outbox's credential: the webhook's URL, signed with its
   *  secret. Slack's outbox sends to its sealed URL (slack.ts). */
  protected request(config: Config, credential: string, id: string, timestamp: string, body: string): { url: URL; headers: Record<string, string> } {
    return { url: new URL(config.url), headers: signedRequest(credential, id, timestamp, body, "agentrun-serve-webhook/1") };
  }

  /** What a receiver's answer says: why the try failed (none when it landed), and whether the receiver is gone, which
   *  turns the outbox off. The webhook's: 2xx lands; a redirect is not followed; a 410 is gone. */
  protected async judged(res: Awaited<ReturnType<typeof undiciFetch>>): Promise<{ failure?: string; gone?: Gone }> {
    const failure = await answerOf(res);
    if (failure === undefined) return {};
    return res.status === 410 ? { failure, gone: { reason: "the receiver answered 410 Gone", drop: "the webhook is off: its receiver answered 410" } } : { failure };
  }

  /** A try's outcome written: the message's new state and the try, in one transaction; its next try armed; a 410 that
   *  still names the webhook as it stands turns it off.
   *
   *  Every write of a message's state after a try is fenced, never worked out from a read of the message: a message's
   *  own try writes under its claim (`claimed`, taken by `tryId`), and the store writes it only while the message still
   *  holds that claim (Channels.settle), so a write that lands late, after a redelivery sent the message, a newer try
   *  claimed it or a DELETE dropped it, changes nothing and arms nothing. A redelivery claims nothing: a landed one writes
   *  sent, which no try's write undoes (sent is final), and a failed one writes no state at all, only its try. */
  private async settleTry(id: string, how: { retry: boolean; redelivery: boolean }, now: number, tryId: string, claimed: ChannelPostRow | undefined, config: Config | undefined, failure: string | undefined, attempt: Attempt, goneBy?: Gone): Promise<Attempt> {
    if (this.closed) {
      if (claimed) this.cut.add(tryId);
      return attempt;
    }
    // The schedule counts the message's own tries, from the count its claim took it at; a redelivery counts none.
    const attempts = claimed ? claimed.attempts + 1 : undefined;
    // A 410 turns off the webhook as this try found it: one set again or removed while the try waited is not its to turn
    // off, and the 410 is then a failure like any other.
    const standing = this.config;
    const gone = goneBy !== undefined && config !== undefined && standing !== undefined && standing.url === config.url && standing.updated_at === config.updated_at && !standing.disabled;
    let to: ChannelOutcome | undefined;
    let delay: number | undefined;
    if (attempts === undefined) {
      if (!failure) to = { state: "sent", reason: null };
    } else if (!failure) to = { state: "sent", attempts, reason: null };
    else {
      const wait = how.retry && config && !gone ? this.retryMs[attempts - 1] : undefined;
      if (wait !== undefined) {
        // Jitter, so messages that failed together do not all come back together.
        delay = Math.round(wait * (0.8 + 0.4 * Math.random()));
        attempt.retry_at = iso(Date.now() + delay);
        to = { state: "queued", attempts, nextAt: Date.now() + delay, reason: failure };
      } else to = { state: "dropped", attempts, reason: failure };
    }
    const row: ChannelAttemptRow = {
      tryId, postId: id, moment: attempt.type, at: now, statusCode: attempt.status_code, latencyMs: attempt.latency_ms, error: attempt.error,
      retryAt: attempt.retry_at === null ? null : Date.parse(attempt.retry_at), redelivery: how.redelivery,
    };
    // The same write each time it is tried: its fence and its values fixed here, so one whose outcome is unknown (the store
    // threw) is written again as it was, and lands once.
    const write = () => this.store.channels.settle(id, to, row, { kept: ATTEMPTS_KEPT, sending: [...this.sending.keys()], ...(claimed ? { claim: tryId } : {}) });
    const after = (written: boolean) => this.afterSettle(id, written, to, delay, attempt, attempts, failure, gone ? goneBy : undefined, standing);
    let written: boolean;
    try {
      written = await write();
    } catch (error) {
      this.say({ condition: "attempt_unsaved", webhook_id: id, error: (error as Error).message, level: "error" });
      // Not known to be written. This try's own outcome is known, so only its write is tried again, soon and until it
      // lands, never the send: a message its receiver has is not sent again when its claim runs out, and a failed one
      // keeps its schedule. A redelivery's try is recorded the same way, and its 410 still turns the webhook off.
      this.resettle(id, write, after);
      return attempt;
    }
    await after(written);
    return attempt;
  }

  /** What follows a try's write: its next try armed and its failure said, only when its state was written (`written`: a
   *  fenced write that found the message taken by something newer arms nothing), and a 410's turn-off of the webhook as it
   *  stands, whatever the message's state, since it is the receiver's answer. The 410 is checked again against the webhook
   *  as it stands now: one whose write landed late (resettle), after a PUT set another URL or a DELETE removed it, was the
   *  old URL's, and turns nothing off. */
  private async afterSettle(id: string, written: boolean, to: ChannelOutcome | undefined, delay: number | undefined, attempt: Attempt, attempts: number | undefined, failure: string | undefined, gone: Gone | undefined, standing: Config | undefined): Promise<void> {
    if (!written) {
      attempt.retry_at = null;
      if (to) this.say({ condition: "attempt_superseded", webhook_id: id, state: to.state });
    } else {
      if (delay !== undefined) this.schedule(id, Math.max(0, (to?.nextAt ?? Date.now()) - Date.now()));
      if (to?.state === "dropped") this.say({ condition: "delivery_failed", type: attempt.type, webhook_id: id, attempts: attempts ?? 0, ...(attempt.status_code !== null ? { status_code: attempt.status_code } : {}), error: failure!, level: "warn" });
    }
    const current = this.config;
    const stillGone = gone !== undefined && standing !== undefined && current !== undefined && !current.disabled && current.url === standing.url && current.secret_scope === standing.secret_scope && current.updated_at === standing.updated_at;
    if (stillGone) {
      // Gone: the receiver says this endpoint is no more. Off, its queued messages dropped, until a PUT sets it again. It is
      // the setting as it stands now that goes off (the same URL, secret and cutoff as the try's): a change since that
      // kept those (Slack's events, slack.ts) is kept, never written over by the try's older copy.
      const off = { ...current!, disabled: { at: attempt.at, reason: gone.reason } };
      try {
        await this.write(off);
      } catch (error) {
        // Off here all the same, and the next PUT writes the webhook whole.
        this.config = off;
        this.say({ condition: "webhook_unwritable", error: (error as Error).message, level: "error" });
      }
      this.say({ condition: "webhook_disabled", url: shownUrl(standing!.url), reason: off.disabled.reason, level: "warn" });
      // Every message whose write passed the check before the webhook went off lands first (as a DELETE waits, remove):
      // then the drop takes it too, and none reaches a receiver a later PUT sets.
      await Promise.all([...this.posting]);
      await this.drop(gone.drop);
    }
  }

  /** A try's write the store refused (`write`), written again after the store's wait until it lands, then what follows it
   *  (`after`, told whether the state was written), among the webhook's changes. Its own timer, beside the message's: the
   *  message keeps its schedule meanwhile. The write is the same one, under the same fence (settleTry): it reads nothing
   *  first, and a message's own try writes only while the message still holds its claim, so one a DELETE dropped, a
   *  redelivery sent or a newer try claimed meanwhile is left as that left it. One under way when the server closes is
   *  waited for, and one waiting is written at the close (close); one refused again then is left as the store holds it,
   *  for the next server. */
  private resettle(id: string, write: () => Promise<boolean>, after: (written: boolean) => Promise<void>): void {
    if (this.closed) return;
    const rewrite = (): Promise<void> => {
      const task = this.change(async () => {
        let written: boolean;
        try {
          written = await write();
        } catch {
          return this.resettle(id, write, after);
        }
        await after(written);
      }).catch((error: Error) => this.say({ condition: "attempt_unsaved", webhook_id: id, error: error.message, level: "error" }));
      this.rewrites.add(task);
      void task.finally(() => this.rewrites.delete(task));
      return task;
    };
    const timer = setTimeout(() => {
      this.rewriting.delete(timer);
      void rewrite();
    }, this.storeRetryMs);
    timer.unref();
    this.rewriting.set(timer, rewrite);
  }

  /** Every queued message dropped, with `why` in the log. `strict`: a drop the store refuses throws (a DELETE then fails
   *  before anything else of it is done); else it is let be, and a queued message's try finds the webhook off. */
  private async drop(why: string, strict = false): Promise<void> {
    let count = 0;
    try {
      count = await this.store.channels.dropAll(this.outbound.channel, why);
    } catch (error) {
      // Refused: a DELETE fails with the webhook still set, its messages still queued and their timers kept, so each is
      // tried on its schedule as before.
      if (strict) throw error;
    }
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    if (count) this.say({ condition: "messages_dropped", count, reason: why, level: "warn" });
  }

  /** The webhook, set and on: a test or a redelivery sends nothing to one a 410 turned off, as no try does. */
  private need(): Config {
    const config = this.config;
    if (!config) throw new ApiError("not_found", this.outbound.words.unset);
    if (config.disabled) throw new ApiError(this.outbound.offCode, this.fromEnv ? envOffWith(config.disabled.reason) : this.outbound.words.offWith(config.disabled.reason));
    return config;
  }
}
