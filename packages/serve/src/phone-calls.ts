// The server makes a run's calls to a phone's vendor. With AGENTRUN_PHONE_CALLS=1 only the server holds the provider's
// key: a runner's provider is given a `fetch` (phoneFetchOf) that turns each request into an ask of the relay
// (learning-judge.ts, kind `phone_call`, a pool and prefix of its own), and the answer into a Response. The ask names an
// operation from a closed list (the provider descriptor's `calls`: create, read-request, read, end, adb-on, adb-off, list,
// credit), never a URL, a method or a header; the server builds the request from the descriptor's fixed base, checks each
// id against a strict pattern, and makes only the calls a claim may make.
//
// What the server checks, before the call and again before it hands the answer on (as model-login-claim.ts does):
//   - create: the claim (run and epoch) holds the run, the run's agent has a phone from this provider, the key is the run's
//     (its first use binds it, another run's use is refused), the run has made no more than MAX_KEYS_PER_RUN in an hour, and the life
//     asked for is within the provider's longest;
//   - read-request, read (full), adb-on, adb-off: the claim holds the run, and the key or session is the run's;
//   - end: the session is one this server bound to a run, and no claim other than the asker's holds that run now, read in
//     the store at the moment of the end, which is logged before the call (run, session, the runner that asks by the name
//     it gives, the run's claim holder from the store, whether a claim held it), and its status or its loss after it;
//   - read with no claim: the session's state alone (no address), for a session bound or in the provider's ledger;
//   - list: the account's sessions that the provider's ledger names, bound by the server to a run that no live claim holds
//     but the asker's own, each as its id, state, expiry and request key (a ledger or claim that cannot be read is no
//     answer, never a shorter list; a ledger row left out is read by its id);
//   - credit: the balance in cents alone.
// A session is bound to its run by the server, from the vendor's answer to a create (or to a read of its request); the
// runner's ask and the ledger row a runner writes never bind one. A create whose runner is gone, or whose claim was lost
// meanwhile, is bound all the same, so the janitor ends that phone. An ask with no answer is a lost request to the
// provider (its fetch rejects), never a clean refusal. The answer holds the vendor's status and body as they came,
// sealed under the server's seal key (the body may hold the way to a phone), and the row is removed once read.
//
// A phone made before the switch is bound to no run, so it is neither listed nor ended here: the switch is turned on, or
// off, while no phone is up.
//
// The records these checks read are the store's, which every runner shares: they say what the server has seen.
import { randomUUID } from "node:crypto";
import { fetch as undiciFetch } from "undici";
import { CALL_OPERATIONS, type CallOperationName, PROVIDERS, type ProviderCalls, type ProviderEntry } from "@parcha/agentrun-computer";
import { type AskStore, asked, type HostAsk, type HostVerdict, PHONE_ANSWER_POLL_MS } from "./learning-judge.js";
import { PHONE_CALLS_ENV } from "./env-switch.js";
import { logLine } from "./print.js";
import { seal, unseal } from "./sealing.js";
import { readLaunchBody } from "./run-launch.js";
import { settingOf } from "./workspace/computer-for-claim.js";
import type { ComputerSetting } from "./computer-setting.js";
import type { Claim, Settings, Store } from "./store/index.js";

/** The store.settings key of whether this server makes the calls: `{ v: 1, on }`, written at its start; a runner reads it at each claim. */
export const PHONE_CALLS_KEY = "phone_calls";
/** One call's bound, from the runner's ask to its answer (the provider's own requestMs is 30 s). */
export const PHONE_CALL_MS = 30_000;
/** The most bytes of the vendor's answer read, and of a list's. */
const ANSWER_MAX = 64 * 1024;
const LIST_MAX = 512 * 1024;
/** The most distinct create keys (phones) one run may bind within KEYS_WINDOW_MS: a phone outlives no hour, so this bounds
 *  the ones up at once, and a long run that takes a phone at each wake is not refused for good. */
export const MAX_KEYS_PER_RUN = 4;
const KEYS_WINDOW_MS = 60 * 60_000;
/** What a runner's provider holds in place of the key: no secret. */
export const PHONE_KEY_PLACEHOLDER = "the-server-makes-the-calls";

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const KEY = /^[A-Za-z0-9_-]{16,128}$/;
const STATES = new Set(["provisioning", "ready", "error", "closing"]);

/** One call a runner asks the server for: the provider's id, an operation of its `calls`, and what the operation takes. */
export type PhoneCallQuestion = { readonly kind: "phone_call"; readonly provider: string; readonly op: string; readonly run_id?: string; readonly epoch?: number; /** The asking runner's name, as it gives it: said in an end's line, and checked for nothing. */ readonly runner?: string; readonly session?: string; readonly key?: string; readonly body?: unknown };

/** Whether the server makes the calls, by its row now: unreadable is a failure the caller says in words. */
export async function readPhoneCalls(settings: Pick<Settings, "get">): Promise<"on" | "off" | "unreadable"> {
  try {
    const row = (await settings.get(PHONE_CALLS_KEY)) as { on?: unknown } | undefined | null;
    return row === undefined ? "off" : row !== null && typeof row === "object" && row.on === true ? "on" : row !== null && typeof row === "object" && row.on === false ? "off" : "unreadable";
  } catch {
    return "unreadable";
  }
}

/** Writes the row at the server's start: on, or, where a row is there, off (a server never switched on writes none). */
export async function writePhoneCalls(settings: Pick<Settings, "get" | "put">, on: boolean): Promise<void> {
  if (on || (await settings.get(PHONE_CALLS_KEY)) !== undefined) await settings.put(PHONE_CALLS_KEY, { v: 1, on });
}

/** The provider entries whose calls the server makes. */
const callable = (entries: readonly Pick<ProviderEntry, "id" | "calls" | "keys" | "label">[] = PROVIDERS) => entries.filter((entry) => entry.calls !== undefined);

/** The keys the server holds alone while it makes the calls: never asked of a runner (runner-check.ts). */
export const phoneCallKeys = (): string[] => callable().flatMap((entry) => entry.keys.map((key) => key.name));

/** Why the server cannot make the calls, in words, or undefined: it needs each such provider's key. */
export async function phoneCallsKeyGap(keyOf: (name: string) => Promise<string | undefined>, entries?: readonly Pick<ProviderEntry, "id" | "calls" | "keys" | "label">[]): Promise<string | undefined> {
  for (const entry of callable(entries)) {
    const name = entry.keys[0]!.name;
    if (!(await keyOf(name))) return `${PHONE_CALLS_ENV}=1 makes the calls of ${entry.label} on this server, and it holds no ${name}: set ${name} here (or save it in Settings → Computers), or leave ${PHONE_CALLS_ENV} unset`;
  }
  return undefined;
}

// --- the runner's side -------------------------------------------------------------------------------------------------

const callAad = (eventId: string): string => `phone_call|${eventId}`;
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The operation a request is, by the descriptor's method and path templates, and the id or key it names; undefined for any other. */
function operationOf(calls: ProviderCalls, method: string, url: URL): { op: CallOperationName; id?: string } | undefined {
  const base = new URL(calls.base);
  if (url.origin !== base.origin || url.search !== "" || url.hash !== "") return undefined;
  for (const op of CALL_OPERATIONS) {
    const want = calls.operations[op];
    if (want.method !== method) continue;
    const parts = (base.pathname.replace(/\/$/, "") + want.path).split("/");
    const got = url.pathname.split("/");
    if (parts.length !== got.length) continue;
    let id: string | undefined;
    if (parts.every((part, i) => (part.startsWith(":") ? ID.test((id = got[i]!)) : part === got[i]))) return { op, ...(id === undefined ? {} : { id }) };
  }
  return undefined;
}

/** The `fetch` a runner's provider is given: each request is an ask of the server (put to its relay through the store),
 *  its answer the vendor's status and body as the server sealed them. A request that is no listed operation is a 403 and
 *  asks nothing; a refusal is a 403 in the server's words; an ask with no answer rejects, as a request the vendor never
 *  answered does. `claim`: the run and epoch of the claim that makes the provider, absent outside a claim. */
export function phoneFetchOf(deps: { readonly settings: AskStore; readonly sealKey: Buffer; readonly provider: string; readonly calls: ProviderCalls; readonly claim?: { readonly runId: string; readonly epoch: number }; /** The runner's name. */ readonly runner?: string; readonly now?: () => number; readonly sleep?: (ms: number) => Promise<void>; /** One call's bound; default PHONE_CALL_MS. */ readonly callMs?: number }): typeof fetch {
  const now = deps.now ?? Date.now;
  return async (input, init) => {
    const method = init?.method ?? "GET";
    const found = operationOf(deps.calls, method, new URL(String(input instanceof Request ? input.url : input)));
    if (found === undefined) return json(403, { error: "the server makes no such call for a phone" });
    const headers = new Headers(init?.headers);
    let body: unknown;
    try {
      body = typeof init?.body === "string" && init.body !== "" ? JSON.parse(init.body) : undefined;
    } catch {
      return json(400, { error: "the request body is not JSON" });
    }
    const key = headers.get("idempotency-key") ?? undefined;
    const ask: HostAsk = {
      kind: "phone_call", event_id: `phn_${randomUUID().replaceAll("-", "")}`, provider: deps.provider, op: found.op,
      ...(deps.claim ? { run_id: deps.claim.runId, epoch: deps.claim.epoch } : {}), ...(deps.runner ? { runner: deps.runner } : {}),
      ...(found.id === undefined ? {} : found.op === "read-request" ? { key: found.id } : { session: found.id }),
      ...(key === undefined || found.op !== "create" ? {} : { key }), ...(body === undefined ? {} : { body }),
    };
    const lost = (): never => { throw new TypeError("fetch failed: the server gave no answer to the call"); };
    const signal = init?.signal;
    if (signal?.aborted) lost();
    const waiting = asked(deps.settings, undefined, ask, now() + (deps.callMs ?? PHONE_CALL_MS), { now, ...(deps.sleep ? { sleep: deps.sleep } : {}), pollMs: PHONE_ANSWER_POLL_MS });
    const cut = signal ? new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason ?? new TypeError("fetch failed: aborted")), { once: true })) : undefined;
    const verdict = await (cut ? Promise.race([waiting, cut]) : waiting);
    if ("keep" in verdict && verdict.sealed_call !== undefined) {
      try {
        const call = JSON.parse(unseal(deps.sealKey, Buffer.from(verdict.sealed_call, "base64"), callAad(ask.event_id)).toString("utf8")) as { status: number; body: string };
        return new Response(call.body === "" ? null : call.body, { status: call.status, headers: { "content-type": "application/json" } });
      } catch {
        return lost();
      }
    }
    if ("refused" in verdict) return json(403, { error: verdict.message ?? "the server refused the call", ...(verdict.category ? { code: verdict.category } : {}) });
    return lost();
  };
}

// --- the server's side -------------------------------------------------------------------------------------------------

export interface PhoneCallsDeps {
  readonly store: Pick<Store, "runs" | "agents" | "computerLedger"> & { readonly settings: Pick<Settings, "get" | "putIfAbsent" | "replaceIf" | "remove"> };
  /** The provider key by name, as the server reads it (key-meta.ts keyReader). */
  readonly keyOf: (name: string) => Promise<string | undefined>;
  readonly sealKey: Buffer | undefined;
  readonly entries?: readonly ProviderEntry[];
  /** The vendor's fetch: undici's; a test's stand-in. */
  readonly fetch?: typeof undiciFetch;
  readonly now?: () => number;
  /** Where an end is said, one line each (print.ts logLine). */
  readonly log?: (line: string) => void;
}

export type PhoneAsk = PhoneCallQuestion & { readonly event_id: string };
export type PhoneCalls = (ask: PhoneAsk, until: number, stop?: AbortSignal) => Promise<HostVerdict>;

const keySlot = (key: string) => `phone_key:${key}`;
const runSlot = (run: string) => `phone_run:${run}`;
const sessionSlot = (id: string) => `phone_session:${id}`;
type Bound = { readonly v: 1; readonly run: string; readonly key?: string };
type RunKeys = { readonly v: 1; readonly keys: readonly { readonly key: string; readonly at: number }[] };

class Refused extends Error {}
const refuse = (words: string): never => { throw new Refused(words); };

/** The calls the server makes for a runner (see the head of this file), as the relay's phone handler. Never throws. */
export function phoneCallsOf(deps: PhoneCallsDeps): PhoneCalls {
  const { store } = deps;
  const settings = store.settings;
  const now = deps.now ?? Date.now;
  const vendorFetch = deps.fetch ?? undiciFetch;
  const live = (run: string) => store.runs.heldAt(run);

  /** The session's run: the server's binding, else (read from the vendor) the run its request key is bound to, bound then. */
  const runOf = async (id: string, read?: () => Promise<Response | undefined>): Promise<string | undefined> => {
    const bound = (await settings.get(sessionSlot(id))) as Bound | undefined;
    if (bound) return bound.run;
    const got = await read?.();
    const session = got?.ok ? ((await got.json().catch(() => undefined)) as { id?: unknown; request_key?: unknown } | undefined) : undefined;
    if (session?.id !== id || typeof session.request_key !== "string" || !KEY.test(session.request_key)) return undefined;
    const keyed = (await settings.get(keySlot(session.request_key))) as Bound | undefined;
    if (keyed) await bind(id, keyed.run, session.request_key);
    return keyed?.run;
  };
  const bind = async (id: string, run: string, key?: string): Promise<void> => void (await settings.putIfAbsent(sessionSlot(id), { v: 1, run, ...(key ? { key } : {}) } satisfies Bound));

  const phoneOf = async (run: string, provider: string): Promise<boolean> => {
    const row = await store.runs.get(run);
    if (!row) return false;
    const launch = await store.runs.launch(run).then((one) => readLaunchBody(one.body), () => undefined);
    const computer = (launch as { computer?: ComputerSetting } | undefined)?.computer;
    const setting = await settingOf({ revisionId: row.revisionId, ...(computer ? { computer } : {}), ...(launch?.place ? { place: launch.place } : {}) }, store);
    return setting?.kind === "phone" && setting.provider === provider;
  };

  /** One vendor call, built from the descriptor alone. Rejects (a lost request) on a failure, a redirect or an answer too large. */
  const vendor = async (entry: ProviderEntry, op: CallOperationName, apiKey: string, part: { id?: string; key?: string; body?: unknown; idempotency?: string }, until: number, stop: AbortSignal | undefined, max = ANSWER_MAX): Promise<{ status: number; text: string }> => {
    const calls = entry.calls!;
    const path = calls.operations[op].path.replace(":id", encodeURIComponent(part.id ?? "")).replace(":key", encodeURIComponent(part.key ?? ""));
    const left = Math.min(PHONE_CALL_MS, until - now());
    if (left <= 0) throw new Error("the call was not made in time");
    const res = await vendorFetch(calls.base.replace(/\/$/, "") + path, {
      method: calls.operations[op].method, redirect: "manual", signal: AbortSignal.any([AbortSignal.timeout(left), ...(stop ? [stop] : [])]),
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json", ...(part.body === undefined ? {} : { "Content-Type": "application/json" }), ...(part.idempotency ? { "Idempotency-Key": part.idempotency } : {}) },
      ...(part.body === undefined ? {} : { body: JSON.stringify(part.body) }),
    });
    if (res.status >= 300 && res.status < 400) { await res.body?.cancel().catch(() => undefined); throw new Error("the vendor answered a redirect"); }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (const reader = res.body?.getReader(); reader; ) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.length) > max) { await reader.cancel().catch(() => undefined); throw new Error("the vendor's answer is too large"); }
      chunks.push(value);
    }
    return { status: res.status, text: Buffer.concat(chunks).toString("utf8") };
  };

  const sealed = (ask: PhoneAsk, status: number, text: string): HostVerdict =>
    deps.sealKey ? { keep: true, sealed_call: seal(deps.sealKey, Buffer.from(JSON.stringify({ status, body: text }), "utf8"), callAad(ask.event_id)).toString("base64") } : { unjudged: "the server has no seal key to answer a phone call with" };
  const trimmed = (one: unknown): Record<string, unknown> | undefined => {
    const s = one as { id?: unknown; state?: unknown; expires_at?: unknown; request_key?: unknown } | null;
    if (typeof s !== "object" || s === null || typeof s.id !== "string" || !ID.test(s.id) || typeof s.state !== "string" || !STATES.has(s.state)) return undefined;
    return { id: s.id, state: s.state, ...(typeof s.expires_at === "number" && Number.isFinite(s.expires_at) ? { expires_at: s.expires_at } : {}), ...(typeof s.request_key === "string" && KEY.test(s.request_key) ? { request_key: s.request_key } : {}) };
  };
  const trimmedBody = (text: string): string => { try { const one = trimmed(JSON.parse(text)); return JSON.stringify(one ?? {}); } catch { return "{}"; } };

  const handle = async (ask: PhoneAsk, until: number, stop: AbortSignal | undefined): Promise<HostVerdict> => {
    const entry = (deps.entries ?? PROVIDERS).find((one) => one.id === ask.provider && one.calls !== undefined);
    if (!entry) return refuse("the server makes no calls for that provider");
    const op = CALL_OPERATIONS.find((name) => name === ask.op);
    if (!op) return refuse("that is not a call the server makes");
    const apiKey = await deps.keyOf(entry.keys[0]!.name);
    if (!apiKey) return { unjudged: "the server holds no key to make the call with" };
    const run = ask.run_id, epoch = ask.epoch;
    const claimed = typeof run === "string" && ID.test(run) && Number.isSafeInteger(epoch);
    const holds = async () => claimed && (await live(run!)) === epoch;
    const id = ask.session, key = ask.key;
    if (id !== undefined && !ID.test(id)) return refuse("that is not a session id");
    if (key !== undefined && !KEY.test(key)) return refuse("that is not a request key");
    const call = (part: Parameters<typeof vendor>[3], max?: number) => vendor(entry, op, apiKey, part, until, stop, max);
    const withheld = { unjudged: "the claim that asked no longer holds the run, so the answer was not handed on" } as const;

    if (op === "credit" || op === "list") {
      const got = await call({}, op === "list" ? LIST_MAX : undefined);
      if (got.status < 200 || got.status > 299) return sealed(ask, got.status, trimmedErrorOf(got.text));
      const parsed = JSON.parse(got.text) as unknown;
      if (op === "credit") {
        const cents = (parsed as { balance_cents?: unknown } | null)?.balance_cents;
        return sealed(ask, got.status, JSON.stringify(typeof cents === "number" && Number.isFinite(cents) ? { balance_cents: cents } : {}));
      }
      if (!Array.isArray(parsed)) return { unjudged: "the vendor's list was not a list" };
      const rows = await store.computerLedger.list(entry.id);
      const ids = new Set(rows.map((row) => row.sessionId));
      const requests = new Set(rows.flatMap((row) => (typeof row.detail.request === "string" ? [row.detail.request] : [])));
      // Only a session whose run the server bound it to, and that no live claim holds but the asker's own: never another
      // runner's phone. A phone left out is not gone: the provider reads each ledger row it cannot see by its id.
      const held = new Map<string, number | undefined>();
      const visible = async (s: Record<string, unknown>): Promise<boolean> => {
        const bound = ((await settings.get(sessionSlot(s.id as string))) ?? (s.request_key === undefined ? undefined : await settings.get(keySlot(s.request_key as string)))) as Bound | undefined;
        if (!bound) return false;
        if (!held.has(bound.run)) held.set(bound.run, await live(bound.run));
        const holder = held.get(bound.run);
        return holder === undefined || (claimed && bound.run === run && holder === epoch);
      };
      const mine: Record<string, unknown>[] = [];
      for (const one of parsed as unknown[]) {
        const s = trimmed(one);
        if (s && (ids.has(s.id as string) || requests.has(s.request_key as string)) && (await visible(s))) mine.push(s);
      }
      return sealed(ask, got.status, JSON.stringify(mine));
    }
    if (op === "create") {
      if (!claimed) return refuse("a create needs the claim of its run");
      const body = ask.body as { platform?: unknown; kind?: unknown; timeout_seconds?: unknown } | undefined;
      if (key === undefined || typeof body !== "object" || body === null || body.platform !== "android" || body.kind !== "emulator" || !Number.isSafeInteger(body.timeout_seconds) || (body.timeout_seconds as number) < 1 || (body.timeout_seconds as number) > entry.calls!.maxSessionSeconds || Object.keys(body).length !== 3) return refuse("that is not a phone this server rents");
      if (!(await phoneOf(run!, entry.id))) return refuse("the run's agent has no phone from this provider");
      await bindKey(run!, epoch!, key);
      const got = await call({ body: { platform: "android", kind: "emulator", timeout_seconds: body.timeout_seconds }, idempotency: key });
      const made = got.status >= 200 && got.status <= 299 ? (JSON.parse(got.text) as { id?: unknown } | null)?.id : undefined;
      // Bound from the vendor's answer, before the claim is looked at again: the phone is the run's whatever comes of it.
      if (typeof made === "string" && ID.test(made)) await bind(made, run!, key);
      if (await holds()) return sealed(ask, got.status, got.text);
      if (typeof made === "string" && ID.test(made) && (await live(run!)) === undefined) await vendor(entry, "end", apiKey, { id: made }, until, stop).catch(() => undefined);
      return withheld;
    }
    if (op === "read-request") {
      if (!claimed || key === undefined) return refuse("a read of a request needs the claim of its run");
      const bound = (await settings.get(keySlot(key))) as Bound | undefined;
      if (bound?.run !== run || !(await holds())) return refuse("that request is not this claim's run's");
      const got = await call({ key });
      const found = got.status >= 200 && got.status <= 299 ? (JSON.parse(got.text) as { id?: unknown } | null)?.id : undefined;
      if (typeof found === "string" && ID.test(found)) await bind(found, run!, key);
      return (await holds()) ? sealed(ask, got.status, got.text) : withheld;
    }
    if (id === undefined) return refuse("that call names no session");
    if ((op === "adb-on" || op === "adb-off") && !claimed) return refuse("that call needs the claim of its run");
    const own = (await runOf(id, async () => {
      const got = await vendor(entry, "read", apiKey, { id }, until, stop).catch(() => undefined);
      return got ? new Response(got.text, { status: got.status }) : undefined;
    }));
    if (op === "read") {
      // A read in the claim that holds the run is whole; any other is the session's state alone.
      const inClaim = own !== undefined && own === run && (await holds());
      if (claimed && own !== undefined && own !== run) return refuse("that session is not this claim's run's");
      if (!inClaim && own === undefined && !(await store.computerLedger.get(entry.id, id))) return refuse("that session is not one this server made for a run");
      const got = await call({ id });
      if (got.status === 404) await settings.remove(sessionSlot(id));
      if (inClaim) return (await holds()) ? sealed(ask, got.status, got.text) : withheld;
      return sealed(ask, got.status, got.status >= 200 && got.status <= 299 ? trimmedBody(got.text) : trimmedErrorOf(got.text));
    }
    if (own === undefined) return refuse("that session is not one this server made for a run");
    if (op === "end") {
      const holder = await live(own);
      if (holder !== undefined && !(run === own && holder === epoch)) return refuse("another claim holds the run that phone belongs to");
      // The holder is the store's claim on the run; the asker is the runner's own word, which nothing is decided by.
      const said = { run: own, session: id, asker: typeof ask.runner === "string" && ask.runner !== "" ? ask.runner.slice(0, 128) : "unnamed" };
      deps.log?.(logLine("phone_call_end", { ...said, holder: (await store.runs.get(own))?.runner ?? "none", claim_held: String(holder !== undefined) }));
      const got = await call({ id }).catch((error: unknown) => { deps.log?.(logLine("phone_call_ended", { ...said, status: "lost" })); throw error; });
      deps.log?.(logLine("phone_call_ended", { ...said, status: got.status }));
      if (got.status === 404) await settings.remove(sessionSlot(id));
      return sealed(ask, got.status, got.status >= 200 && got.status <= 299 ? trimmedBody(got.text) : trimmedErrorOf(got.text));
    }
    // adb-on, adb-off: the claim that holds the run, for its own session.
    if (own !== run || !(await holds())) return refuse("that session is not this claim's run's");
    const got = await call({ id });
    return (await holds()) ? sealed(ask, got.status, got.text) : withheld;
  };

  /** The create key bound to the run, and counted in its keys, under the claim's fence (the store's own: a stale claim throws). */
  const bindKey = async (run: string, epoch: number, key: string): Promise<void> => {
    const claim: Claim = { runId: run, epoch, runner: "", until: 0, from: "running" };
    const kept = (await settings.get(keySlot(key))) as Bound | undefined;
    if (kept && kept.run !== run) refuse("that request key belongs to another run");
    for (let tries = 0; tries < 5; tries++) {
      const rec = (await settings.get(runSlot(run))) as RunKeys | undefined;
      const keys = (rec?.keys ?? []).filter((one) => one.at > now() - KEYS_WINDOW_MS);
      const known = keys.some((one) => one.key === key);
      if (!known && keys.length >= MAX_KEYS_PER_RUN) refuse("the run has made all the phones it may in an hour");
      const next: RunKeys = known ? (rec as RunKeys) : { v: 1, keys: [...keys, { key, at: now() }] };
      if (rec === undefined ? JSON.stringify(await settings.putIfAbsent(runSlot(run), next, undefined, claim)) === JSON.stringify(next) : await settings.replaceIf(runSlot(run), rec, next, claim)) {
        const stored = (await settings.putIfAbsent(keySlot(key), { v: 1, run } satisfies Bound)) as Bound;
        if (stored.run !== run) refuse("that request key belongs to another run");
        return;
      }
    }
    refuse("another ask for the run came at the same time");
  };

  return async (ask, until, stop) => {
    try {
      return await handle(ask, until, stop);
    } catch (error) {
      if (error instanceof Refused) return { refused: true, category: "phone_call_refused", message: error.message };
      if ((error as { kind?: unknown } | null)?.kind === "fenced") return { refused: true, category: "phone_call_refused", message: "the claim that asked no longer holds the run" };
      return { unjudged: "the call was not made, or its answer was not read" };
    }
  };
}

/** A vendor's error answer as `{error, code}` alone, each cut: what the provider reads of a refusal, and nothing else. */
function trimmedErrorOf(text: string): string {
  try {
    const one = JSON.parse(text) as { error?: unknown; code?: unknown; retry_after_seconds?: unknown; session_limit?: unknown } | null;
    return JSON.stringify({
      ...(typeof one?.error === "string" ? { error: one.error.slice(0, 200) } : {}), ...(typeof one?.code === "string" ? { code: one.code.slice(0, 64) } : {}),
      ...(typeof one?.retry_after_seconds === "number" ? { retry_after_seconds: one.retry_after_seconds } : {}), ...(typeof one?.session_limit === "number" ? { session_limit: one.session_limit } : {}),
    });
  } catch {
    return "{}";
  }
}
