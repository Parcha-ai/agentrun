// AgentRun, as the bridge reaches it: its public API only. A Slack message is a signed POST to the webhook trigger
// (/v2/hooks/{trigger_id}, the Standard Webhooks scheme, under the secret the console showed once when the trigger was
// made); the firing it makes (GET /v2/triggers/{id}/firings/{key}) is read until it names its run, and the run is read,
// followed and stopped, with the API key through the typed client. Which run a thread has is the trigger's to keep: the
// bridge reads it (GET /v2/triggers/{id}/conversations/{key}) and keeps no copy.
import { createHmac } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { AgentRun, AgentRunRefused, AgentRunTimeout, AgentRunUnreachable, type GetRunResponse, type GetTriggerConversationResponse } from "@parcha/agentrun-client";
import type { Inbound } from "./inbound.js";

/** A thread's conversation, as the trigger keeps it: `open` with its run, `opening`, or `none`. */
export type Conversation = GetTriggerConversationResponse;

/** A firing, as the hook and the firing read answer it. */
export interface Firing {
  key: string;
  status: "due" | "started" | "sent" | "skipped" | "failed" | "missed";
  nominal_at: string;
  at: string;
  run_id: string | null;
  reason: string | null;
  error: { code: string; message: string } | null;
  conversation?: string;
}

export interface LinkOptions {
  /** The AgentRun address, the console's (`https://host`, or with a path prefix): its API is under /v2. */
  url: string;
  apiKey: string;
  triggerId: string;
  /** The trigger's signing secret (`whsec_...`). */
  secret: string;
  fetch?: typeof fetch;
}

/** The webhook-signature of `body` sent as `id` at `timestamp`, under `secret`: Standard Webhooks' v1, an HMAC-SHA256 of
 *  `{id}.{timestamp}.{body}` keyed by the secret's bytes (a `whsec_` secret's base64 after its prefix). */
export function signatureOf(secret: string, id: string, timestamp: string, body: string): string {
  const key = Buffer.from(secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret, "base64");
  return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}

/** The body the trigger is sent for `message`: its conversation, whether it may open a run, what the run is told, and
 *  who and where (kept as the firing's attrs). */
export const bodyOf = (message: Inbound): string =>
  JSON.stringify({ conversation: message.conversation, opens: message.opens, text: message.text, user: message.user, channel: message.channel, team: message.team });

/** Waits `ms`, or until `signal` aborts, whichever comes first; never throws. Node's own timer takes its abort listener
 *  off when it fires, so a long wait made of many pauses holds no finished pause's callback. */
export const pause = (ms: number, signal?: AbortSignal): Promise<void> => wait(ms, undefined, signal ? { signal } : undefined).catch(() => undefined);

/** A read that may yet answer if tried again: the server unreachable or late, busy (429) or failing (5xx). */
const passing = (error: unknown): boolean =>
  error instanceof AgentRunUnreachable || error instanceof AgentRunTimeout || (error instanceof AgentRunRefused && (error.status === 429 || error.status >= 500));

export class AgentRunLink {
  readonly client: AgentRun;
  readonly #origin: string;
  readonly #api: string;
  readonly #triggerId: string;
  readonly #secret: string;
  readonly #fetch: typeof fetch;

  constructor(options: LinkOptions) {
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.client = new AgentRun({ baseUrl: options.url, apiKey: options.apiKey, fetch: this.#fetch });
    this.#api = this.client.baseUrl;
    this.#origin = this.#api.replace(/\/v2$/, "");
    this.#triggerId = options.triggerId;
    this.#secret = options.secret;
  }

  /** The run's page in the console. */
  consoleUrl(runId: string): string {
    return `${this.#origin}/#/runs/${encodeURIComponent(runId)}`;
  }

  /** The trigger's page in the console: its firings, for a message whose run this bridge could not see. */
  triggerUrl(): string {
    return `${this.#origin}/#/triggers/${encodeURIComponent(this.#triggerId)}`;
  }

  /** `message` sent to the trigger, signed: the firing it made, or undefined for a request the trigger already took (a
   *  duplicate it ignored, or one it answers again with its firing, `idempotent-replayed`: Slack sent the event again, and
   *  the first delivery is the one followed). Throws with the server's words when it refuses the request. */
  async send(message: Inbound): Promise<Firing | undefined> {
    const body = bodyOf(message);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const response = await this.#fetch(`${this.#api}/hooks/${encodeURIComponent(this.#triggerId)}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "agentrun-slack",
        "webhook-id": message.webhookId,
        "webhook-timestamp": timestamp,
        "webhook-signature": signatureOf(this.#secret, message.webhookId, timestamp, body),
      },
      body,
      signal: AbortSignal.timeout(30_000),
    });
    const answer = (await response.json().catch(() => undefined)) as (Firing & { ok?: string; error?: { code?: string; message?: string } }) | undefined;
    if (!response.ok) throw new Error(`the trigger refused the message (${response.status}${answer?.error?.code ? ` ${answer.error.code}` : ""}${answer?.error?.message ? `: ${answer.error.message}` : ""})`);
    if (response.headers.get("idempotent-replayed") === "true") return undefined;
    if (!answer || answer.ok === "duplicate" || typeof answer.key !== "string") return undefined;
    return answer;
  }

  /** The trigger's firing `key`, read again. */
  async firing(key: string, signal?: AbortSignal): Promise<Firing> {
    return (await this.client.local.getTriggerFiring(this.#triggerId, key, signal ? { signal } : undefined)) as Firing;
  }

  /** The trigger's conversation `key` (a thread), read: its run while it is `open`. */
  async conversation(key: string, signal?: AbortSignal): Promise<Conversation> {
    return this.client.local.getTriggerConversation(this.#triggerId, key, signal ? { signal } : undefined);
  }

  /** The run `firing` reached and how it settled, read again while it is due, for at most `timeoutMs` (default: until it
   *  settles; a firing past its trigger's max_active_runs waits for as long as a run of the trigger does), more slowly
   *  the longer it waits. A continuation's answer names its run at once but is still due: the run may yet refuse it
   *  (skipped, in the run's words), so a run_id alone settles nothing; a firing still due is answered as it stands. A
   *  read that fails and may yet answer (the server unreachable, busy or restarting) is tried again on the same backoff,
   *  since the firing was taken and its run may still start; any other failure is thrown. */
  async runOf(firing: Firing, { timeoutMs = Infinity, signal }: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<{ runId?: string; firing: Firing }> {
    let current = firing;
    for (let tries = 0, end = Date.now() + timeoutMs; current.status === "due" && Date.now() < end && !signal?.aborted; tries++) {
      await pause(Math.min(200 * 2 ** tries, 5_000), signal);
      if (signal?.aborted) break;
      try {
        current = await this.firing(current.key, signal);
      } catch (error) {
        if (signal?.aborted) break;
        if (!passing(error)) throw error;
      }
    }
    return current.run_id ? { runId: current.run_id, firing: current } : { firing: current };
  }

  /** Run `runId`, read through an unreachable, late, busy or failing server on runOf's backoff (the run has something
   *  to show: a message AgentRun took, a question it waits on, so an outage is waited out until `signal` aborts); any
   *  other failure is thrown. */
  async run(runId: string, signal?: AbortSignal): Promise<GetRunResponse> {
    for (let tries = 0; ; tries++) {
      try {
        return await this.client.runs.get(runId, signal ? { signal } : undefined);
      } catch (error) {
        if (signal?.aborted || !passing(error)) throw error;
      }
      await pause(Math.min(200 * 2 ** tries, 5_000), signal);
    }
  }

  /** When run `runId` was made, read as run() reads it. */
  async runCreatedAt(runId: string, signal?: AbortSignal): Promise<number> {
    return Date.parse((await this.run(runId, signal)).created_at);
  }
}
