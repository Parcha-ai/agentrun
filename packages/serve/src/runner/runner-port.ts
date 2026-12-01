// What a runner calls in place of the whole store (runner.ts): the part of module A's Store it names (RunnerPort), so no
// SQL, pragma or file reaches runner/. Two of them:
//   - LocalRunnerPort: the Store itself, for a runner beside its server and a runner that holds the store's URL;
//   - RemoteRunnerPort: the server's runner API (runner-api/routes.ts), over TLS pinned to the server's key, for a runner
//     in remote mode (remote-mode.ts), which holds no store URL, no seal key and no pg client. Each claim it takes comes
//     with a claim token, which it keeps for that claim alone and sends with every call of that run.
import { type Claim, type Command, CommandTaken, Fenced, type ReleasedState, type RunnerRow, type Store, StoreConstraint } from "../store/store.js";
import { Unanswered } from "../store/postgres/connection.js";
import type { Agent } from "undici";
import { fetch as undiciFetch } from "undici";
import { PinMismatch, pinnedAgent } from "../runner-api/tls.js";
import { decodeWire, encodeWire } from "../runner-api/wire.js";
import type { Journal, Staged } from "../store/store.js";
import { CLAIM_TOKEN_HEADER, RUNNER_API_PREFIX, RUNNER_NAME_HEADER } from "../runner-api/names.js";
import { CLAIM_EPOCH_HEADER } from "../runner-api/routes.js";

export type RunnerPort = Pick<Store, "leaseClock" | "claim" | "renew" | "renewMany" | "release" | "journal" | "flush" | "commands" | "commandsOf" | "take" | "retry" | "watchCommands"> & {
  readonly runs: Pick<Store["runs"], "claimMany" | "claimable" | "claimsOf" | "update"> & Partial<Pick<Store["runs"], "launch" | "get" | "learningDeadlines">>;
  /** The revision's kind, read for a run's start line (runner.ts). A store without it (a test's) says no start or end line. */
  readonly agents?: Pick<Store["agents"], "revision">;
  /** Writes a command row: the cancel of a learning child at its deadline (runner.ts cancelOverdue). A store without
   *  it (a test's) cancels none. */
  readonly command?: Store["command"];
  /** The runs' live view (run_live): the runner's live ticker writes each run's held state there. A store without it (a
   *  test's) has no live view. */
  readonly live?: Store["live"];
  /** The server's settings, for the one the runner removes at a run's end (browser-wait-ended.ts). A store without it (a
   *  test's) keeps none. */
  readonly settings?: Store["settings"];
  /** Every runner's word that it is there (runner/presence.ts): the runner keeps its own for as long as it runs. A store
   *  without it (a test's) keeps none. */
  readonly runners?: Pick<Store["runners"], "knows" | "put" | "renew" | "remove">;
  /** Each claim's turn and attempt: the runner says a claim it lost was cut by its lease's lapse. A store without it (a
   *  test's) keeps none. */
  readonly runAttempts?: Pick<Store["runAttempts"], "lapsed">;
};

/** The store's fence: a write under an epoch that moved. */
export function isFenced(error: unknown): boolean {
  return error instanceof Fenced;
}

/** The store itself, as a runner beside its server (or one holding the store's URL) reaches it. */
export const localRunnerPort = (store: Store): RunnerPort => store;

/** What the server's hello answers: the store's kind, its schema and runner floor, the lease the API's claims hold, and
 *  the caps. */
export interface RunnerHello {
  readonly runner: string;
  readonly server: { readonly version: string };
  readonly store: { readonly kind: string; readonly version: number; readonly runnerFloor: number | null };
  readonly leaseMs: number;
  readonly caps: { readonly maxClaims: number; readonly maxLive: number };
}

/** A runner API answer that is a refusal: its status, its code and its words. */
export class RunnerApiRefusal extends Error {
  override readonly name = "RunnerApiRefusal";
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

/** A call the runner API does not serve in this build: refused at once, in words, never sent. */
export class NotServedRemotely extends Error {
  override readonly name = "NotServedRemotely";
}

/** How long a call is tried again after a failure that may be the server's restart (no connection, a 502, 503 or 504),
 *  with its backoff, before it fails: a redeploy's handoff of the store's owner lock (design D2), inside the lease. */
export const REMOTE_RETRY_MS = 8_000;
const BACKOFF_FIRST_MS = 100;
const BACKOFF_MAX_MS = 2_000;

export interface RemoteRunnerPortOptions {
  /** The server's runner API (AGENTRUN_RUNNER_SERVER_URL). */
  readonly url: URL;
  /** The runner key (AGENTRUN_RUNNER_KEY). */
  readonly key: string;
  /** The server's pin (AGENTRUN_RUNNER_SERVER_PIN). */
  readonly pin: string;
  /** This runner's name: its runs' rows name it. */
  readonly runner: string;
  /** How long a call that may meet a restarting server is tried again (ms). Default REMOTE_RETRY_MS. */
  readonly retryMs?: number;
  /** How long a claims:wait asks the server to hold its request while there is nothing to claim (ms). */
  readonly waitMs?: number;
}

type Answer = Record<string, unknown>;
type ClaimAnswer = { claim: Claim; token: string; run: { agentId: string; revisionId: string } | null; envelope: Record<string, unknown> };

/** A connection that was never made: nothing of the call reached the server, so it is safe to send again. */
const NEVER_SENT = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);
const neverSent = (error: unknown): boolean => {
  for (let at: unknown = error; at instanceof Error; at = (at as Error & { cause?: unknown }).cause) {
    if (NEVER_SENT.has((at as Error & { code?: string }).code ?? "")) return true;
    if (at instanceof PinMismatch) return false;
  }
  return false;
};

/** The server's runner API as a RunnerPort. */
export class RemoteRunnerPort {
  readonly #options: RemoteRunnerPortOptions;
  readonly #agent: Agent;
  /** The token of each claim this runner holds, by run: sent with every call of that run, dropped at its release or loss. */
  readonly #tokens = new Map<string, { readonly epoch: number; readonly token: string }>();
  /** Aborts each claims:wait in flight: the runner's close stops waiting at once. */
  #waits = new AbortController();

  constructor(options: RemoteRunnerPortOptions) {
    this.#options = options;
    this.#agent = pinnedAgent(options.pin);
  }

  /** The claim token this runner holds for `claim`, or undefined. */
  tokenOf(claim: Pick<Claim, "runId" | "epoch">): string | undefined {
    const held = this.#tokens.get(claim.runId);
    return held?.epoch === claim.epoch ? held.token : undefined;
  }

  /** One call of the API: tried again while the server may be restarting (D2: a redeploy hands the store's owner lock
   *  over), up to the retry budget, unless `once`. A call that may have reached the server and changed something (a
   *  `write`: a commit, a take, a release, a store call) is sent again only when its connection was never made; any other
   *  failure of it is Unanswered, so its caller reads back what landed, as it does a Postgres commit that went unanswered. */
  async #call(method: "GET" | "POST", path: string, body: unknown, options: { readonly claim?: Pick<Claim, "runId" | "epoch">; readonly signal?: AbortSignal; readonly once?: boolean; readonly write?: boolean } = {}): Promise<Answer> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.#options.key}`, [RUNNER_NAME_HEADER]: this.#options.runner, "content-type": "application/json" };
    if (options.claim) {
      const token = this.tokenOf(options.claim);
      if (token === undefined) throw new Fenced(options.claim.runId, options.claim.epoch);
      headers[CLAIM_TOKEN_HEADER] = token;
      headers[CLAIM_EPOCH_HEADER] = String(options.claim.epoch);
    }
    const url = new URL(`${RUNNER_API_PREFIX}${path}`, this.#options.url);
    // Tried again up to the retry budget, or for a call of a claim up to the claim's own lease if that is later: a server
    // back within the lease finds the claim still held (D2), and past it the runner's own deadline has stopped the loop.
    const leased = options.claim ? (this.#untils.get(options.claim.runId) ?? 0) : 0;
    const until = Math.max(Date.now() + (this.#options.retryMs ?? REMOTE_RETRY_MS), leased);
    let backoff = BACKOFF_FIRST_MS;
    for (;;) {
      let response: Awaited<ReturnType<typeof undiciFetch>>;
      try {
        response = await undiciFetch(url, { method, headers, dispatcher: this.#agent, ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }), ...(options.signal ? { signal: options.signal } : {}) });
      } catch (error) {
        if (options.signal?.aborted) throw error;
        if (error instanceof Error && (error.cause instanceof PinMismatch || error instanceof PinMismatch)) throw error.cause instanceof PinMismatch ? error.cause : error;
        // No answer: the server may be between two processes. A call that may have landed (anything but a connection
        // never made) is said as Unanswered once the budget is spent, or at once for a write.
        if (options.once || (options.write && !neverSent(error)) || Date.now() + backoff > until) throw new Unanswered(`${method} ${path} (${(error as Error).message}${(error as Error & { cause?: Error }).cause ? `: ${(error as Error & { cause?: Error }).cause!.message}` : ""})`, this.#options.retryMs ?? REMOTE_RETRY_MS);
        await new Promise((resolve) => setTimeout(resolve, backoff));
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
        continue;
      }
      const text = await response.text();
      if (response.status >= 502 && response.status <= 504 && !options.once && Date.now() + backoff <= until) {
        await new Promise((resolve) => setTimeout(resolve, backoff));
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
        continue;
      }
      let answer: Answer;
      try {
        answer = text === "" ? {} : (JSON.parse(text) as Answer);
      } catch {
        throw new RunnerApiRefusal(response.status, "unreadable", `the runner API answered ${method} ${path} with ${response.status} and no JSON`);
      }
      if (response.ok) return answer;
      const error = (answer.error ?? {}) as { code?: string; message?: string; runId?: string; commandId?: number };
      if (response.status === 409 && error.code === "fenced" && options.claim) {
        this.#forget(options.claim);
        throw new Fenced(options.claim.runId, options.claim.epoch);
      }
      // The store's refusals, as the server's store threw them.
      if (response.status === 409 && error.code === "command_taken") throw new CommandTaken(String(error.runId), Number(error.commandId));
      if (response.status === 409 && error.code === "constraint") throw new StoreConstraint(error.message ?? "the store refused the write");
      if (response.status === 422 && error.code === "store_error") throw decodeWire((answer.error as { error?: unknown }).error) as Error;
      throw new RunnerApiRefusal(response.status, error.code ?? "refused", `the runner API refused ${method} ${path} (${response.status}): ${error.message ?? text}`);
    }
  }

  #forget(claim: Pick<Claim, "runId" | "epoch">): void {
    if (this.#tokens.get(claim.runId)?.epoch !== claim.epoch) return;
    this.#tokens.delete(claim.runId);
    this.#runs.delete(claim.runId);
    this.#untils.delete(claim.runId);
  }

  /** When each claim this runner holds runs out, as the server last stamped it (its claim or its renewal). */
  readonly #untils = new Map<string, number>();

  /** The run's agent and revision of each claim this runner holds, as the server named them with the claim. */
  readonly #runs = new Map<string, { readonly agentId: string; readonly revisionId: string }>();

  /** One call of the API for `claim`, with its token: `path` under its run, `body` encoded for the wire and the answer's
   *  `field` decoded. A write is sent again only when its connection was never made (#call). */
  async callClaim(claim: Pick<Claim, "runId" | "epoch">, path: string, body: Record<string, unknown>, field: string | null, write: boolean): Promise<unknown> {
    const answer = await this.#call("POST", `/claims/${encodeURIComponent(claim.runId)}${path}`, body, { claim, write });
    return field === null ? answer : decodeWire(answer[field]);
  }

  /** One call of the API for `claim` whose answer is read as it streams (an MCP server's answer, which the server proxies:
   *  runner-api/mcp-proxy.ts): sent once, never again (an MCP request may not be safe to repeat), and handed back as the
   *  server answered it when the server marks it proxied (`proxied`, its header). Any other answer is the API's own
   *  refusal, thrown as #call throws it. */
  async streamClaim(claim: Pick<Claim, "runId" | "epoch">, path: string, body: Record<string, unknown>, proxied: string, signal?: AbortSignal): Promise<Response> {
    const token = this.tokenOf(claim);
    if (token === undefined) throw new Fenced(claim.runId, claim.epoch);
    const headers: Record<string, string> = { authorization: `Bearer ${this.#options.key}`, [RUNNER_NAME_HEADER]: this.#options.runner, "content-type": "application/json", [CLAIM_TOKEN_HEADER]: token, [CLAIM_EPOCH_HEADER]: String(claim.epoch) };
    const url = new URL(`${RUNNER_API_PREFIX}/claims/${encodeURIComponent(claim.runId)}${path}`, this.#options.url);
    const response = await undiciFetch(url, { method: "POST", headers, dispatcher: this.#agent, body: JSON.stringify(body), ...(signal ? { signal } : {}) });
    if (response.headers.get(proxied) === "1") return response as unknown as Response;
    const text = await response.text();
    let error: { code?: string; message?: string } = {};
    try {
      error = ((JSON.parse(text) as Answer).error ?? {}) as typeof error;
    } catch {
      throw new RunnerApiRefusal(response.status, "unreadable", `the runner API answered POST ${path} with ${response.status} and no JSON`);
    }
    if (response.status === 409 && error.code === "fenced") {
      this.#forget(claim);
      throw new Fenced(claim.runId, claim.epoch);
    }
    throw new RunnerApiRefusal(response.status, error.code ?? "refused", error.message ?? `the runner API refused POST ${path} (${response.status})`);
  }

  /** The claim this runner holds of `runId`, at its epoch, or undefined. */
  claimOf(runId: string): Pick<Claim, "runId" | "epoch"> | undefined {
    const held = this.#tokens.get(runId);
    return held ? { runId, epoch: held.epoch } : undefined;
  }

  /** The claim a store call of a run's work is made under, read from its arguments as the server's scope reads them
   *  (claim-scope.ts): its run (or that run's audit shadow), its claim, its agent, an agent query; a call that names
   *  none of them (a shared setting, a revision by id) is made under any claim this runner holds. */
  claimForCall(args: readonly unknown[]): Pick<Claim, "runId" | "epoch"> | undefined {
    const first = args[0] as unknown;
    const byRun = (runId: unknown) => (typeof runId === "string" ? this.claimOf(runId) ?? this.claimOf(runId.replace(/^shadow-/, "")) : undefined);
    const byAgent = (agentId: unknown) => {
      if (typeof agentId !== "string") return undefined;
      for (const [runId, run] of this.#runs) if (run.agentId === agentId) return this.claimOf(runId);
      return undefined;
    };
    if (typeof first === "string") return byRun(first) ?? byAgent(first) ?? this.#anyClaim();
    if (typeof first === "object" && first !== null) {
      const { runId, agentId } = first as { runId?: unknown; agentId?: unknown };
      return byRun(runId) ?? byAgent(agentId) ?? this.#anyClaim();
    }
    return this.#anyClaim();
  }

  #anyClaim(): Pick<Claim, "runId" | "epoch"> | undefined {
    const [first] = this.#tokens;
    return first ? { runId: first[0], epoch: first[1].epoch } : undefined;
  }

  /** The store as a run's work reaches it through the API: every method of it (a.b) a call of that name, made under the
   *  claim its arguments name (claimForCall) and checked by the server against the claim's scope (claim-scope.ts
   *  RUNNER_CALLS). A call no claim this runner holds can be made under is refused here, unsent. */
  storeFor(): Store {
    const call = async (method: string, args: unknown[]): Promise<unknown> => {
      const claim = this.claimForCall(args);
      if (!claim) throw new NotServedRemotely(`the store's ${method}: a runner in remote mode reaches the store only for a claim it holds, and it holds none`);
      return this.callClaim(claim, `/store/${method}`, { args: encodeWire(args) }, "answer", true);
    };
    const level = (path: string): unknown => new Proxy(function stub() {}, {
      get: (_target, prop) => {
        if (typeof prop !== "string" || prop === "then") return undefined;
        // A method called the long way round (fn.apply, fn.call, fn.bind) is still that method.
        if (path !== "" && prop === "apply") return (_this: unknown, args: unknown[] = []) => call(path, [...args]);
        if (path !== "" && prop === "call") return (_this: unknown, ...args: unknown[]) => call(path, args);
        if (path !== "" && prop === "bind") return () => (...args: unknown[]) => call(path, args);
        if (path === "" && prop === "journal") return (claim: Claim) => this.journal(claim);
        if (path === "" && prop === "readJournal") return undefined;
        return level(path ? `${path}.${prop}` : prop);
      },
      apply: (_target, _this, args: unknown[]) => call(path, args),
    });
    return level("") as Store;
  }

  /** The runner's start: refused in words when the key, the source or the live cap refuses it. */
  async hello(): Promise<RunnerHello> {
    return (await this.#call("POST", "/hello", {})) as unknown as RunnerHello;
  }

  /** Stops every claims:wait in flight: the runner is closing. The server claims nothing for a wait whose request closed. */
  stopWaiting(): void {
    this.#waits.abort();
    this.#waits = new AbortController();
  }

  /** Lets go of the connections. */
  async close(): Promise<void> {
    this.stopWaiting();
    this.#watchStop.abort();
    await this.#watching;
    await this.#agent.close();
  }

  // The store's surface the runner calls (RunnerPort).

  readonly leaseClock = undefined;

  readonly runs: RunnerPort["runs"] = {
    claimMany: async (_runner: string, k: number, options: { leaseMs?: number; except?: readonly string[] } = {}): Promise<Claim[]> => {
      const signal = this.#waits.signal;
      let answer: Answer;
      try {
        answer = await this.#call("POST", "/claims:wait", { free: k, except: options.except ?? [], waitMs: this.#options.waitMs ?? 0 }, { signal, once: true });
      } catch (error) {
        if (signal.aborted) return [];
        throw error;
      }
      const claims = (answer.claims as ClaimAnswer[] | undefined) ?? [];
      for (const one of claims) {
        this.#tokens.set(one.claim.runId, { epoch: one.claim.epoch, token: one.token });
        this.#untils.set(one.claim.runId, one.claim.until);
        if (one.run) this.#runs.set(one.claim.runId, one.run);
      }
      if (claims.length > 0) this.#watchAgain();
      return claims.map((one) => one.claim);
    },
    claimable: async () => {
      throw new NotServedRemotely("a runner in remote mode claims by count (claims:wait), never one waiting run at a time");
    },
    claimsOf: async (_runner: string): Promise<Claim[]> => {
      const answer = await this.#call("POST", "/claims:held", {});
      return (answer.claims as Claim[] | undefined) ?? [];
    },
    update: async () => {
      throw new NotServedRemotely("the runner API in this build serves no run update");
    },
  };

  claim = async (): Promise<Claim | null> => {
    throw new NotServedRemotely("a runner in remote mode claims by count (claims:wait), never one waiting run at a time");
  };

  renew = async (claim: Claim, options: { leaseMs?: number } = {}): Promise<Claim> => {
    const [one] = await this.renewMany([claim], options);
    if (one instanceof Fenced) throw one;
    return one!;
  };

  renewMany = async (claims: readonly Claim[], options: { leaseMs?: number; revive?: boolean } = {}): Promise<(Claim | Fenced)[]> => {
    if (claims.length === 0) return [];
    const asked = claims.map((claim) => ({ runId: claim.runId, epoch: claim.epoch, token: this.tokenOf(claim) ?? "" }));
    const answer = await this.#call("POST", "/claims:renew", { claims: asked, ...(options.revive ? { revive: true } : {}) });
    const byRun = new Map(((answer.claims as { runId: string; epoch: number; until?: number; fenced?: boolean }[] | undefined) ?? []).map((one) => [`${one.runId}:${one.epoch}`, one]));
    return claims.map((claim) => {
      const one = byRun.get(`${claim.runId}:${claim.epoch}`);
      if (one === undefined || one.fenced || typeof one.until !== "number") {
        this.#forget(claim);
        return new Fenced(claim.runId, claim.epoch);
      }
      this.#untils.set(claim.runId, one.until);
      return { ...claim, until: one.until };
    });
  };

  release = async (claim: Claim, options: { state?: ReleasedState; wakeAt?: number | null; backoffUntil?: number | null; cut?: "drain" | "retry" } = {}): Promise<void> => {
    await this.#call("POST", `/claims/${encodeURIComponent(claim.runId)}:release`, options, { claim, write: true });
    this.#forget(claim);
  };

  /** The claim's journal through the API: each commit with the stages made since the last one, in one request, so they
   *  land in that commit's transaction on the server, under its fence. */
  journal = (claim: Claim): Journal => new RemoteJournal(this, claim) as unknown as Journal;

  /** Every write through the API is committed on the server before it answers: nothing is left to flush. */
  flush = async (): Promise<void> => {};

  /** The run's command rows above `after`, under the claim this runner holds of it. */
  commands = async (runId: string, after: number): Promise<Command[]> => {
    const held = this.#tokens.get(runId);
    if (held === undefined) throw new Fenced(runId, -1);
    const answer = await this.#call("POST", `/claims/${encodeURIComponent(runId)}/commands`, { after }, { claim: { runId, epoch: held.epoch } });
    return (answer.commands as Command[] | undefined) ?? [];
  };

  /** Every held run's command rows above its cursor, in one call; a run this runner holds no token for, or whose token
   *  the server no longer holds, is absent, as a run with no rows is. */
  commandsOf = async (cursors: readonly { runId: string; after: number }[]): Promise<Map<string, Command[]>> => {
    const asked = cursors.flatMap(({ runId, after }) => {
      const held = this.#tokens.get(runId);
      return held ? [{ runId, epoch: held.epoch, token: held.token, after }] : [];
    });
    if (asked.length === 0) return new Map();
    const answer = await this.#call("POST", "/claims:commands", { claims: asked });
    return new Map(Object.entries((answer.commands as Record<string, Command[]> | undefined) ?? {}));
  };

  take = async (claim: Claim, commandId: number, outcome?: "taken" | "refused", reason?: string): Promise<void> => {
    await this.#call("POST", `/claims/${encodeURIComponent(claim.runId)}/commands/${commandId}:take`, { ...(outcome ? { outcome } : {}), ...(reason !== undefined ? { reason } : {}) }, { claim, write: true });
  };

  retry = async (claim: Claim, commandId: number): Promise<number> => {
    const answer = await this.#call("POST", `/claims/${encodeURIComponent(claim.runId)}/commands/${commandId}:retry`, {}, { claim, write: true });
    return Number(answer.tries);
  };

  /** A command row written for a run this runner holds wakes its listeners, as the store's in-process bus does a runner
   *  beside its server: a long poll of the server (claims:watch) over every claim held, asked again as each answer comes.
   *  A run queued on the server is claimed by the next claims:wait, which the server holds open until one is. */
  watchCommands = (listener: (event: { readonly runId: string; readonly what: "written" | "answered" | "queued" }) => void): (() => void) => {
    this.#listeners.add(listener);
    this.#watchAgain();
    return () => void this.#listeners.delete(listener);
  };

  readonly #listeners = new Set<(event: { readonly runId: string; readonly what: "written" | "answered" | "queued" }) => void>();
  #watching: Promise<void> | undefined;
  #watchStop = new AbortController();

  /** Starts the watch's long poll while there are listeners and claims, once. */
  #watchAgain(): void {
    if (this.#watching || this.#listeners.size === 0 || this.#tokens.size === 0 || this.#watchStop.signal.aborted) return;
    this.#watching = (async () => {
      while (this.#listeners.size > 0 && this.#tokens.size > 0 && !this.#watchStop.signal.aborted) {
        const claims = [...this.#tokens].map(([runId, held]) => ({ runId, epoch: held.epoch, token: held.token }));
        try {
          const answer = await this.#call("POST", "/claims:watch", { claims, waitMs: this.#options.waitMs ?? 0 }, { signal: this.#watchStop.signal, once: true });
          for (const runId of (answer.woken as string[] | undefined) ?? []) for (const listener of this.#listeners) listener({ runId, what: "written" });
          if (((answer.woken as string[] | undefined) ?? []).length === 0 && (this.#options.waitMs ?? 0) === 0) await new Promise((resolve) => setTimeout(resolve, 1_000));
        } catch {
          if (this.#watchStop.signal.aborted) return;
          // The runner's own poll reads its commands meanwhile; the watch only hurries it.
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
      }
    })().finally(() => {
      this.#watching = undefined;
    });
  }

  /** This runner's word that it is there, written by the server on its behalf (presence:put, renew, remove). */
  #knows = 0;
  /** The store's schema version this build knows, of the store's kind hello named: said on this runner's presence row. */
  knowsSchema(version: number): void {
    this.#knows = version;
  }

  readonly runners: Pick<Store["runners"], "knows" | "put" | "renew" | "remove"> = ((port: RemoteRunnerPort) => ({
    get knows(): number {
      return port.#knows;
    },
    put: async (row: Parameters<Store["runners"]["put"]>[0], options?: { readonly unlessLiveMs?: number }) => {
      const answer = await port.#call("POST", "/presence:put", { row, ...(options?.unlessLiveMs !== undefined ? { unlessLiveMs: options.unlessLiveMs } : {}) });
      return answer.put === true;
    },
    renew: async (_runner: string, incarnation: string) => {
      const answer = await port.#call("POST", "/presence:renew", { incarnation });
      return answer.renewed === true;
    },
    remove: async (_runner: string, incarnation: string) => {
      await port.#call("POST", "/presence:remove", { incarnation });
    },
  }))(this);
}

export type { RunnerRow };

/** A claim's journal on the server, through the runner API (RemoteRunnerPort.journal): pi-durable's Storage for the run.
 *  Stages wait here for the next commit and go with it, so they land in that commit's one transaction on the server, as a
 *  journal on the store lands them. A commit whose answer was lost is Unanswered (its outcome unknown), never sent again.
 *  Every read's last argument is its context, which stays here: the server reads with its own. */
class RemoteJournal {
  readonly runId: string;
  readonly #port: RemoteRunnerPort;
  readonly #claim: Claim;
  #staged: Staged[] = [];
  constructor(port: RemoteRunnerPort, claim: Claim) {
    this.#port = port;
    this.#claim = claim;
    this.runId = claim.runId;
  }
  stage(staged: Staged): void {
    this.#staged.push(staged);
  }
  async commit(batches: readonly unknown[], receive: (index: number, seq: never) => void): Promise<unknown> {
    const staged = this.#staged;
    this.#staged = [];
    const answer = (await this.#port.callClaim(this.#claim, "/journal:commit", { staged: encodeWire(staged), batches: encodeWire(batches) }, null, true)) as { result: unknown; seqs: unknown };
    for (const [index, seq] of decodeWire(answer.seqs) as [number, never][]) receive(index, seq);
    return decodeWire(answer.result);
  }
  async mintId(): Promise<never> {
    return (await this.#port.callClaim(this.#claim, "/journal:mintId", {}, "id", false)) as never;
  }
  async close(): Promise<void> {
    await this.#port.callClaim(this.#claim, "/journal:close", {}, null, false);
  }
  /** One of the journal's reads (claim-scope.ts readOf names them), its context left out. */
  read(method: string, args: readonly unknown[]): Promise<unknown> {
    return this.#port.callClaim(this.#claim, "/journal:read", { method, args: encodeWire(args.slice(0, -1)) }, "answer", false);
  }
}
for (const read of ["conversation", "scanConversations", "entry", "findLatestHeadMarker", "scanEntries", "task", "scanTasks", "submission", "scanSubmissions", "submissionByRequest", "findDocument", "document", "scanDocuments", "commitsAfter"] as const) {
  Object.defineProperty(RemoteJournal.prototype, read, {
    value(this: RemoteJournal, ...args: unknown[]) {
      return this.read(read, args);
    },
  });
}
