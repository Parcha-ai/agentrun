// Push notifications to a person's phone (PUT /v2/push/devices/{device_id}): when a run comes to wait on a question, each
// registered device gets one message through Expo's push service. The message says a run waits and carries its id, and
// nothing else, ever: no title, no question, no agent name, since it passes through Expo and Apple or Google and shows on a
// locked screen. The app reads the rest from this server with its own credential.
//
// Off unless the operator starts the server with AGENTRUN_PUSH_DEVICES=1.
//
// A device is one row in the store's settings (PUSH_DEVICE_SETTING), its token sealed under the server's seal key, with the
// credential that registered it (run-caller.ts) and a mark of that credential's secret. Only that credential replaces
// or removes it, and once it is gone (a key revoked, a server token removed or given another value) the device gets
// nothing and another may take its row. A push token is one app on one phone, so it has one row, the last one
// registered, whoever did: a phone handed on hears nothing more for the person before, whose other devices stay. A
// person a backend names under its own token (AgentRun-Caller) is no credential here: one it shuts out goes on hearing
// until it sends the DELETE in their name.
//
// A device hears of every run on the server, whoever started it, but only of a question asked after it was registered: a
// phone signed in today is not told of all that already waits.
//
// Sending rides the channel outbox the webhook uses (webhooks.ts), under its own channel: one post for each question,
// queued with its told row in one transaction, so a restart sends it once; claimed, tried, and tried again (RETRY_MS)
// after a 429, a 5xx or no answer. A question answered before its post is sent is dropped. Expo answers a ticket
// per message and, later, a receipt per ticket: the receipts are read by a second post, due after RECEIPTS_AFTER_MS, and a
// device either one says is not registered is removed. Nothing here writes to a run.
//
// Delivery is at least once: a server killed between Expo's answer and the write of it sends that post again.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { fetch as undiciFetch } from "undici";
import { ApiError, invalid, unsupported } from "./errors.js";
import { registerNotSecretWrite } from "./secret-writes.js";
import { seal, unseal } from "./sealing.js";
import type { ChannelOutcome } from "./store/store.js";
import type { Store } from "./store/index.js";
import { BODY_FIELDS } from "./body-fields.js";
import { isObject, unknownFields } from "./validate.js";
import { type Emitted, type RunNotice } from "./webhooks.js";

// The token is kept sealed and never answered, but it is the device's own, sent by the device with its API key: not a
// secret only the owner's signed-in session may write.
registerNotSecretWrite("registerPushDevice", "A device registers its own Expo push token with its API key.");

/** The switch that turns push on. */
export const PUSH_DEVICES_ENV = "AGENTRUN_PUSH_DEVICES";
/** The push channel in the store's outbox (channel_posts, channel_attempts, channel_told). */
export const PUSH_CHANNEL = "push-out";
/** A device's row in the store's settings: this prefix, then its id. */
export const PUSH_DEVICE_SETTING = "push_device:";
/** The most devices a server keeps. Also the most messages Expo takes in one request, so a question is one request. */
export const PUSH_DEVICES_LIMIT = 100;
export const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push";
export const PUSH_TITLE = "AgentRun";
export const PUSH_BODY = "A run needs your answer.";
export const PUSH_PLATFORMS = ["ios", "android"] as const;
export const DEVICE_ID = /^[A-Za-z0-9._-]{8,128}$/;
export const EXPO_TOKEN = /^Expo(nent)?PushToken\[[A-Za-z0-9_:-]{1,180}\]$/;
/** Expo's advice: read a message's receipt about this long after its ticket. */
export const RECEIPTS_AFTER_MS = 15 * 60_000;
/** How long a closing server waits for the push service to answer what it was sent. */
const CLOSE_MS = 2_000;
/** The waits between tries: a person is waiting for this, so the first ones are short. The question is read again before
 *  each, so a late one is never about a question already answered. */
const RETRY_MS: readonly number[] = [1_000, 5_000, 30_000, 300_000, 1_800_000, 7_200_000];
const TIMEOUT_MS = 5_000;
/** Longer than a try takes, and short: a server killed in a try leaves its post waiting this out. */
const CLAIM_MS = 20_000;
const RESCAN_MS = 60_000;
const STORE_RETRY_MS = 5_000;
const ATTEMPTS_KEPT = 50;
const QUESTION = "run.needs_input";
const RECEIPTS = "push.receipts";

type Row = { v: 1; id: string; platform: (typeof PUSH_PLATFORMS)[number]; token: string; owner: string; credential: string; created_at: string; updated_at: string };
type Device = Row & { plain: string };
/** A ticket whose receipt is still to read: its device, and the row's updated_at when sent, so a device that has
 *  registered a new token since is left alone. */
type Ticket = { id: string; device: string; registered: string };

export type PushOptions = {
  /** Whether the server pushes at all. */
  enabled: boolean;
  /** What opens this server as `owner` (run-caller.ts) now: a server token's value, or a key's id, whose secret never
   *  changes. Undefined once nothing does. */
  secretOf: (owner: string) => string | undefined;
  /** A test's push service, in place of Expo's: an http address on this machine. */
  target?: string;
  retryMs?: readonly number[];
  receiptsAfterMs?: number;
};

/** The question a run waits on now, by its mark (webhooks.ts waitMarkerOf) and when it was asked; undefined when it waits
 *  on none, "unreadable" while it waits on what this server cannot read now. */
export type Asking = (runId: string) => Promise<{ marker: string | undefined; askedAt: string } | "unreadable" | undefined>;

type PushStore = Pick<Store, "settings" | "channels" | "flush">;

const full = () => new ApiError("push_devices_full", `This server keeps at most ${PUSH_DEVICES_LIMIT} push devices. Sign one out, then register this one.`);
const notYours = () => new ApiError("forbidden", "Another credential registered this device: only it can change or remove the registration.");

/** `target` as a base URL: a test's seam, so on this machine alone. */
function loopbackBase(target: string): string {
  const url = URL.parse(target);
  if (!url || url.protocol !== "http:" || !(url.hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(url.hostname))) throw new Error("a push test target is an http address on this machine (127.0.0.0/8 or ::1)");
  return url.href.replace(/\/+$/, "");
}

export class Push {
  private readonly base: string;
  private readonly retryMs: readonly number[];
  private readonly receiptsAfterMs: number;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly trying = new Map<string, Promise<void>>();
  private readonly stop = new AbortController();
  private asking?: Asking;
  private rescan?: NodeJS.Timeout;
  private closed = false;

  constructor(
    private readonly store: PushStore,
    private readonly key: Buffer,
    private readonly say: (fields: Record<string, string | number>) => void,
    private readonly options: PushOptions,
  ) {
    this.base = options.target === undefined ? EXPO_PUSH_URL : loopbackBase(options.target);
    this.retryMs = options.retryMs ?? RETRY_MS;
    this.receiptsAfterMs = options.receiptsAfterMs ?? RECEIPTS_AFTER_MS;
  }

  get enabled(): boolean {
    return this.options.enabled;
  }

  /** PUT: the device's platform and token, under the caller's credential. */
  async register(owner: string | undefined, id: string, body: unknown): Promise<void> {
    this.on();
    if (owner === undefined) throw notYours();
    if (!isObject(body)) throw invalid([{ field: "body", reason: "wrong_type", message: "The body is an object: {\"platform\": \"ios\" or \"android\", \"token\": \"...\"}." }]);
    const issues = unknownFields(body, BODY_FIELDS.registerPushDevice);
    const platform = PUSH_PLATFORMS.find((p) => p === body.platform);
    // No word of an issue repeats what was sent: a token is never answered.
    if (!DEVICE_ID.test(id)) issues.push({ field: "device_id", reason: "invalid", message: "device_id is 8 to 128 letters, digits, `.`, `_` or `-`." });
    if (!platform) issues.push({ field: "platform", reason: "not_an_option", message: "platform is ios or android." });
    if (typeof body.token !== "string" || !EXPO_TOKEN.test(body.token)) issues.push({ field: "token", reason: "invalid", message: "token is the device's Expo push token, ExponentPushToken[...]." });
    if (issues.length) throw invalid(issues);
    const token = body.token as string;
    const name = PUSH_DEVICE_SETTING + id;
    const now = new Date().toISOString();
    const made = (created_at: string): Row => ({ v: 1, id, platform: platform!, token: seal(this.key, Buffer.from(token, "utf8"), name).toString("base64"), owner, credential: this.credential(owner) ?? "", created_at, updated_at: now });
    // Twice: a row written or removed between the read and the write is read again.
    for (let tries = 0; tries < 2; tries++) {
      const kept = await this.row(id);
      if (kept) {
        const live = this.live(kept);
        if (kept.owner !== owner && live) throw notYours();
        // The same registration again (an app registers at each start) writes nothing, unless another holds the token too.
        if (live && kept.platform === platform && this.open(kept) === token && (await this.holding(token)).length === 1) return;
        // A new token of a device that still hears is the same registration; a sign-in anew is a new one.
        if (await this.store.settings.replaceIf(name, kept, made(live ? kept.created_at : now))) break;
      } else {
        const add = () => this.store.settings.putIfAbsent(name, made(now), { prefix: PUSH_DEVICE_SETTING, limit: PUSH_DEVICES_LIMIT });
        if ((await add()) !== undefined) break;
        // Full: rows whose credential is gone make room, and the row this one takes over.
        for (const row of await this.rows()) if (!this.live(row) || this.open(row) === token) await this.store.settings.remove(PUSH_DEVICE_SETTING + row.id);
        if ((await add()) !== undefined) break;
        if (!(await this.row(id))) throw full();
      }
    }
    await this.keepLast(token);
    await this.store.flush();
  }

  /** The rows under `token`, the last registration first. */
  private async holding(token: string): Promise<Row[]> {
    const at = (row: Row) => `${row.updated_at} ${row.id}`;
    return (await this.rows()).filter((row) => this.open(row) === token).sort((a, b) => (at(a) < at(b) ? 1 : -1));
  }

  /** Of the rows under `token` only the last registration stays, this call's own or not. Each registration looks after it
   *  wrote, so of two at once the one that writes last sees both. */
  private async keepLast(token: string): Promise<void> {
    for (const row of (await this.holding(token)).slice(1))
      if ((await this.row(row.id))?.updated_at === row.updated_at) await this.store.settings.remove(PUSH_DEVICE_SETTING + row.id);
  }

  /** DELETE: the device gone. One not there is gone already. */
  async unregister(owner: string | undefined, id: string): Promise<void> {
    this.on();
    const kept = DEVICE_ID.test(id) ? await this.row(id) : undefined;
    if (!kept) return;
    if (kept.owner !== owner && this.live(kept)) throw notYours();
    await this.store.settings.remove(PUSH_DEVICE_SETTING + id);
    await this.store.flush();
  }

  private on(): void {
    if (!this.options.enabled) throw unsupported("push_devices", `Push notifications are off on this server: its operator turns them on by starting it with ${PUSH_DEVICES_ENV}=1.`);
  }

  /** The mark of `owner`'s secret now, under the seal key: the row names the secret that registered it, and tells nobody
   *  what it is. */
  private credential(owner: string): string | undefined {
    const secret = this.options.secretOf(owner);
    return secret === undefined ? undefined : createHmac("sha256", this.key).update(`agentrun push device credential\0${owner}\0${secret}`).digest("base64url");
  }

  /** Whether the credential that registered `row` still opens this server, with the same secret. */
  private live(row: Row): boolean {
    const now = this.credential(row.owner);
    return now !== undefined && row.credential === now;
  }

  private async row(id: string): Promise<Row | undefined> {
    const kept = await this.store.settings.get(PUSH_DEVICE_SETTING + id);
    return isObject(kept) && kept.v === 1 ? (kept as unknown as Row) : undefined;
  }

  private async rows(): Promise<Row[]> {
    return (await this.store.settings.all({ prefix: PUSH_DEVICE_SETTING })).map((row) => row.value).filter((value): value is Row => isObject(value) && value.v === 1);
  }

  /** The row's token, or undefined when this seal key does not open it. */
  private open(row: Row): string | undefined {
    try {
      return unseal(this.key, Buffer.from(row.token, "base64"), PUSH_DEVICE_SETTING + row.id).toString("utf8");
    } catch {
      return undefined;
    }
  }

  /** The devices a question asked at `askedAt` goes to now: registered before it, the credential still taken, and each
   *  token once. */
  private async devices(askedAt: string): Promise<Device[]> {
    const byToken = new Map<string, Device>();
    for (const row of await this.rows()) {
      const plain = Date.parse(row.created_at) <= Date.parse(askedAt) && this.live(row) ? this.open(row) : undefined;
      if (plain !== undefined) byToken.set(plain, { ...row, plain });
    }
    return [...byToken.values()].slice(0, PUSH_DEVICES_LIMIT);
  }

  /** Whether the server's follower reads waits for push (held-waits.ts). */
  hears(): boolean {
    return this.options.enabled && !this.closed;
  }

  /** A run's wait, told by the follower each time it sees it: a question queued once. */
  async emit(run: RunNotice, wait: RunNotice["pending"], marker: string): Promise<Emitted> {
    if (this.closed) return "closed";
    if (!this.options.enabled || wait?.kind !== "question") return "off";
    const id = `push_${createHash("sha256").update(`${run.run_id}\n${marker}`).digest("hex").slice(0, 32)}`;
    try {
      if ((await this.store.channels.told(PUSH_CHANNEL, run.run_id)).some((row) => row.marker === marker)) return "queued";
      if (!(await this.rows()).length) return "off";
      await this.store.channels.post({ id, channel: PUSH_CHANNEL, runId: run.run_id, moment: QUESTION, body: JSON.stringify({ run_id: run.run_id, marker }), nextAt: Date.now() }, { runId: run.run_id, marker });
      await this.store.flush();
    } catch (error) {
      this.say({ condition: "push_unwritable", run: run.run_id, error: (error as Error).message, level: "error" });
      return "unsaved";
    }
    this.schedule(id, 0);
    return "queued";
  }

  /** Starts sending, once the server can read a run's wait (`asking`), and takes up what an earlier server left queued. */
  start(asking: Asking): void {
    if (!this.options.enabled || this.closed) return;
    this.asking = asking;
    void this.adopt();
  }

  private async adopt(): Promise<void> {
    try {
      for (const post of await this.store.channels.queued(PUSH_CHANNEL)) {
        if (this.closed) return;
        if (this.timers.has(post.id) || this.trying.has(post.id)) continue;
        this.schedule(post.id, Math.max(0, (post.state === "sending" ? (post.claimedUntil ?? 0) + 1 : post.nextAt) - Date.now()));
      }
    } catch (error) {
      this.say({ condition: "push_outbox_unread", error: (error as Error).message, level: "error" });
    }
    if (this.closed) return;
    clearTimeout(this.rescan);
    this.rescan = setTimeout(() => void this.adopt(), RESCAN_MS);
    this.rescan.unref();
  }

  private schedule(id: string, delayMs: number): void {
    // Not started: the post waits in the store for start's read of it.
    if (this.closed || !this.asking) return;
    clearTimeout(this.timers.get(id));
    const timer = setTimeout(() => {
      this.timers.delete(id);
      if (this.trying.has(id)) return;
      const trying = this.attempt(id)
        .catch((error: Error) => {
          this.say({ condition: "push_attempt_failed", id, error: error.message, level: "error" });
          this.schedule(id, STORE_RETRY_MS);
        })
        .finally(() => this.trying.delete(id));
      this.trying.set(id, trying);
    }, delayMs);
    timer.unref();
    this.timers.set(id, timer);
  }

  /** One try of a post: claimed, sent, and its outcome written under the claim. */
  private async attempt(id: string): Promise<void> {
    const now = Date.now();
    const claim = randomBytes(12).toString("hex");
    const post = await this.store.channels.claim(id, now, CLAIM_MS, claim);
    if (!post) {
      const standing = await this.store.channels.get(id);
      if (standing?.state === "queued") this.schedule(id, Math.max(standing.nextAt - Date.now(), 20));
      return;
    }
    const sent: Sent = { status: null };
    let outcome: Outcome;
    try {
      const body = JSON.parse(post.body) as { run_id: string; marker: string; tickets: Ticket[] };
      outcome = post.moment === RECEIPTS ? await this.receipts(body.tickets, sent) : await this.question(id, body, sent);
    } catch (error) {
      // No answer (the network, the bound, or one that is no JSON), or a read that failed: tried again.
      outcome = { retry: (error as Error).name === "TimeoutError" ? `no answer in ${TIMEOUT_MS / 1000} s` : `failed: ${(error as { cause?: { code?: string } }).cause?.code ?? (error as Error).name}` };
    }
    // Cut by close(), which lets the claim go: the next server looks at it anew. One the push service has taken is written
    // below, or the next server would tell the same person again.
    if (this.closed && !("sent" in outcome)) return void (await this.store.channels.release(PUSH_CHANNEL, [claim]));
    const attempts = post.attempts + 1;
    const wait = "retry" in outcome ? this.retryMs[attempts - 1] : undefined;
    const delay = wait === undefined ? undefined : Math.round(wait * (0.8 + 0.4 * Math.random()));
    const reason = "retry" in outcome ? outcome.retry : "drop" in outcome ? outcome.drop : null;
    const to: ChannelOutcome = delay !== undefined ? { state: "queued", attempts, nextAt: Date.now() + delay, reason } : { state: "sent" in outcome ? "sent" : "dropped", attempts, reason };
    await this.store.channels.settle(id, to, {
      tryId: claim, postId: id, moment: post.moment, at: now, statusCode: sent.status, latencyMs: Date.now() - now, error: reason, retryAt: to.nextAt ?? null, redelivery: false,
    }, { claim, kept: ATTEMPTS_KEPT, sending: [...this.trying.keys()] });
    if (delay !== undefined) this.schedule(id, delay);
    else if (to.state === "dropped") this.say({ condition: "push_dropped", id, attempts, reason: reason ?? "", level: "warn" });
  }

  /** A question's message to every device, unless it was answered meanwhile. */
  private async question(id: string, { run_id, marker }: { run_id: string; marker: string }, sent: Sent): Promise<Outcome> {
    const asked = await this.asking!(run_id);
    if (asked === "unreadable") return { retry: "its question could not be read" };
    if (asked?.marker !== marker) return { drop: "answered before it was sent" };
    const devices = await this.devices(asked.askedAt);
    if (!devices.length) return { sent: true };
    const answer = await this.post("/send", devices.map((device) => ({ to: device.plain, title: PUSH_TITLE, body: PUSH_BODY, data: { run_id } })), sent);
    if (!("data" in answer)) return answer;
    const data = Array.isArray(answer.data) ? answer.data : [];
    const tickets: Ticket[] = [];
    for (const [i, device] of devices.entries()) {
      const ticket = data[i] as ExpoResult | undefined;
      if (ticket?.status === "ok" && typeof ticket.id === "string") tickets.push({ id: ticket.id, device: device.id, registered: device.updated_at });
      else await this.refused(ticket, { device: device.id, registered: device.updated_at });
    }
    if (tickets.length) {
      const receipts = `${id}_receipts`;
      await this.store.channels.post({ id: receipts, channel: PUSH_CHANNEL, moment: RECEIPTS, body: JSON.stringify({ tickets }), nextAt: Date.now() + this.receiptsAfterMs });
      this.schedule(receipts, this.receiptsAfterMs);
    }
    return { sent: true };
  }

  private async receipts(tickets: Ticket[], sent: Sent): Promise<Outcome> {
    const answer = await this.post("/getReceipts", { ids: tickets.map((t) => t.id) }, sent);
    if (!("data" in answer)) return answer;
    const data = isObject(answer.data) ? answer.data : {};
    let missing = 0;
    for (const ticket of tickets) {
      const receipt = data[ticket.id] as ExpoResult | undefined;
      if (receipt === undefined) missing++;
      else if (receipt.status !== "ok") await this.refused(receipt, ticket);
    }
    return missing ? { retry: `${missing} receipts not ready` } : { sent: true };
  }

  /** A ticket or receipt that is an error: a device not registered any more is removed; another is said by its code alone,
   *  since Expo's message may quote the token. */
  private async refused(result: ExpoResult | undefined, { device, registered }: { device: string; registered: string }): Promise<void> {
    const code = typeof result?.details?.error === "string" && /^[A-Za-z]{1,64}$/.test(result.details.error) ? result.details.error : "unknown";
    if (code !== "DeviceNotRegistered") return this.say({ condition: "push_refused", device, error: code, level: "warn" });
    if ((await this.row(device))?.updated_at !== registered) return;
    await this.store.settings.remove(PUSH_DEVICE_SETTING + device);
    this.say({ condition: "push_device_removed", device, reason: code, level: "info" });
  }

  private async post(path: string, body: unknown, sent: Sent): Promise<{ data: unknown } | Outcome> {
    if (this.closed) return { retry: "the server is closing" };
    const res = await undiciFetch(this.base + path, {
      method: "POST", redirect: "manual", signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), this.stop.signal]),
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    sent.status = res.status;
    if (res.status === 429 || res.status >= 500) return (await res.body?.cancel(), { retry: `the push service answered ${res.status}` });
    if (!res.ok) return (await res.body?.cancel(), { drop: `the push service answered ${res.status}` });
    const answer: unknown = await res.json();
    return { data: isObject(answer) ? answer.data : undefined };
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.rescan);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    // A message on its way may have arrived: its answer is waited for a moment, so that it is not sent twice.
    const cut = setTimeout(() => this.stop.abort(), CLOSE_MS);
    await Promise.allSettled([...this.trying.values()]);
    clearTimeout(cut);
  }
}

type Sent = { status: number | null };
type Outcome = { sent: true } | { retry: string } | { drop: string };
type ExpoResult = { status?: unknown; id?: unknown; details?: { error?: unknown } };
