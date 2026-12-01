// The runner API: the server's routes a runner in remote mode calls in place of the store, on a private port of their own
// (AGENTRUN_RUNNER_API_PORT, 8788), over TLS with a pinned key (tls.ts). Every request is refused unless it comes from one
// of the server's runners' hosts (AGENTRUN_RUNNER_HOSTS) and bears a runner key the server holds the hash of; a route of
// one run (scope "claim") also needs the token the server minted with that run's claim, checked against the store on the
// store's clock (Runs.claimTokenHeld: the run's epoch, its runner, its lease, its token). The table below is the whole
// surface: a request for any other path is refused, and the custody test enumerates it from here, so a route added without
// its row in that test fails it.
import { createServer as createHttpsServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ClaimRefused } from "../runner/loop-contract.js";
import { RUNNER_VERSION } from "../runner/presence.js";
import type { Staged } from "../store/store.js";
import { type Bound, readOf, RUNNER_CALLS, storeCall } from "./claim-scope.js";
import { decodeWire, encodeWire } from "./wire.js";
import { type EnvelopeDeps, envelopeFor, ServedHelds } from "./envelope.js";
import { cutDeep, runnerSecrets, secretRedactor } from "../runner/redact.js";
import { storeSecrets } from "../runner/store-secrets.js";
import { type Claim, CommandTaken, Fenced, type ReleasedState, RUNNER_STALE_MS, type Store, StoreConstraint } from "../store/store.js";
import { isClaimToken, mintClaimToken, type RunnerSources, runnerKeyOf, sha256Hex } from "./auth.js";
import { CLAIM_TOKEN_HEADER, RUNNER_API_PREFIX, RUNNER_NAME_HEADER } from "./names.js";
import { ArchilProxyRefused, type ArchilProxyDeps, censusOf, ServedArchil, startArchilJanitor } from "./archil.js";
import { McpProxyRefused, type McpProxyDeps, ServedMcp, StreamedAnswer } from "./mcp-proxy.js";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/** How long claims:wait holds a request open with nothing to claim, at most (ms): a runner asks again at once. */
export const CLAIMS_WAIT_MAX_MS = 20_000;
/** How often a waiting claims:wait looks at the store again with no word of a queued run (ms): a parked run's wake time
 *  passes without one. The runner's own poll on a store (runner.ts RUNNER_POLL_MS). */
export const CLAIMS_WAIT_POLL_MS = 1_000;
/** The most bytes a request body may hold: a journal commit of a long turn, as the run's own channel takes it
 *  (run-channel.ts MAX_FRAME). */
const BODY_MAX_BYTES = 32 * 1024 * 1024;
/** The header a claim route names the claim's epoch in. */
export const CLAIM_EPOCH_HEADER = "agentrun-claim-epoch";

/** A runner's name as it goes on a run's row: what runner.ts runnerName makes, or a name given with --name. */
const RUNNER_NAME = /^[A-Za-z0-9._:-]{1,200}$/;
/** A run's id in a path. */
const RUN_ID = /^[A-Za-z0-9_-]{1,100}$/;

/** A request the API refused, with its status and words. `code` is the reason the refusal is counted under. */
export class RunnerApiError extends Error {
  override readonly name = "RunnerApiError";
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

/** What a route's handler is given: the runner the request names (its header), the key it bore (the hash the server holds
 *  of it), its body, and on a claim route the claim it proved it holds. */
export interface RouteRequest {
  readonly runner: string;
  readonly key: string;
  readonly body: Record<string, unknown>;
  readonly params: Readonly<Record<string, string>>;
  readonly claim?: Pick<Claim, "runId" | "epoch" | "runner">;
  /** Aborted when the request's connection closes before its answer: a claims:wait claims nothing after that. */
  readonly signal: AbortSignal;
}

/** One route of the API. `scope`: "runner" takes the runner key alone; "claim" takes the runner key and the claim token of
 *  the run in its path, at the epoch its header names. */
export interface RunnerRoute {
  readonly method: "GET" | "POST" | "PUT";
  readonly path: string;
  readonly scope: "runner" | "claim";
  handle(request: RouteRequest): Promise<unknown>;
}

/** The caps (design 4.2): the most claims one runner holds through the API, and the most runners one key keeps live. */
export interface RunnerCaps {
  readonly maxClaims: number;
  readonly maxLive: number;
}

/** What the routes are built over. */
export interface RunnerApiDeps {
  readonly store: Store;
  readonly caps: RunnerCaps;
  /** The lease every claim made or renewed through the API holds (ms). */
  readonly leaseMs: number;
  /** Told each refusal, in one line: the operator alerts on these. */
  readonly log: (line: string) => void;
  /** The schema version this build knows of the store (its newest migration, or SQLite's version) and the store's kind,
   *  which hello hands the runner so it refuses a store it can't run beside. */
  readonly schema: { readonly kind: string; readonly known: number };
  /** For tests: how long a claims:wait with nothing to claim waits, at most. */
  readonly waitMaxMs?: number;
  /** Where each refusal is counted, by its code. */
  readonly refusals?: Refusals;
  /** What the server opens a claim's material with (envelope.ts): its seal key, its run environment, its data directory.
   *  Without it the envelope and Held routes answer that this server opens nothing for a runner. */
  readonly opens?: Omit<EnvelopeDeps, "store" | "log">;
  /** How the server's Archil and MCP proxies (archil.ts, mcp-proxy.ts) reach Archil and MCP servers: the server's loopback
   *  opt-in and own addresses for MCP, a test's fakes, and how often its Archil janitor sweeps. */
  readonly proxies?: {
    readonly mcp?: Omit<McpProxyDeps, "store" | "sealKey" | "env" | "log">;
    readonly archil?: Pick<ArchilProxyDeps, "makeDisk" | "control">;
    readonly janitorEveryMs?: number;
  };
}

/** How long the server's whole secret set, which its second pass cuts a runner's staged writes with, is kept (ms). */
const SECOND_PASS_MS = 60_000;

/** Counts of the refusals, by code, for the operator's alerts and the tests. */
export type Refusals = Map<string, number>;

/** The runners each key keeps live: by the key's hash, each runner's name and when it was last heard (ms). */
class LiveRunners {
  readonly #byKey = new Map<string, Map<string, number>>();
  constructor(readonly maxLive: number) {}
  /** Marks `runner` heard under `key` now; false, nothing marked, when it is new and the key already keeps maxLive live. */
  touch(key: string, runner: string, now = Date.now()): boolean {
    const runners = this.#byKey.get(key) ?? new Map<string, number>();
    for (const [name, at] of runners) if (now - at > RUNNER_STALE_MS) runners.delete(name);
    if (!runners.has(runner) && runners.size >= this.maxLive) return false;
    runners.set(runner, now);
    this.#byKey.set(key, runners);
    return true;
  }
  forget(key: string, runner: string): void {
    this.#byKey.get(key)?.delete(runner);
  }
}

const intIn = (value: unknown, min: number, max: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const stringOr = (value: unknown, otherwise: null): string | null => (typeof value === "string" ? value : otherwise);
const RELEASED: readonly string[] = ["queued", "running", "parked"];

/** A claim as the API hands it out: the claim, its token, and the run's agent and revision, which the runner's calls of
 *  the claim name. */
const claimAnswer = (claim: Claim, token: string, run: { readonly agentId: string; readonly revisionId: string } | undefined) => ({ claim, token, run: run ? { agentId: run.agentId, revisionId: run.revisionId } : null, envelope: {} });
/** A store method's name as a path names it: `a` or `a.b`. */
const CALL = /^[A-Za-z]{1,40}(?:\.[A-Za-z]{1,40})?$/;
/** A journal read's name. */
const JOURNAL_READ = /^[A-Za-z]{1,40}$/;

/** The routes, over `deps`, and the close of what they watch. Each route is listed here and nowhere else. */
export function runnerRoutes(deps: RunnerApiDeps): { readonly routes: readonly RunnerRoute[]; close(): void } {
  const { store, caps, leaseMs } = deps;
  const live = new LiveRunners(caps.maxLive);
  /** Each waiting claims:wait, woken when a run is queued through this server's store, so it claims it at once. */
  const waiting = new Set<() => void>();
  const queued = (): { readonly woken: Promise<void>; done(): void } => {
    let wake!: () => void;
    const woken = new Promise<void>((resolve) => (wake = resolve));
    waiting.add(wake);
    return { woken, done: () => void waiting.delete(wake) };
  };
  /** Each waiting claims:watch, by the runs it watches: woken when a command row of one is written or answered. */
  const watching = new Map<string, Set<(runId: string) => void>>();
  const unwatch = store.watchCommands(({ runId, what }) => {
    if (what === "queued") {
      for (const wake of waiting) wake();
      waiting.clear();
      return;
    }
    for (const wake of watching.get(runId) ?? []) wake(runId);
  });
  const opens = deps.opens ? { ...deps.opens, store, log: deps.log } : undefined;
  const helds = opens ? new ServedHelds(opens) : undefined;
  // The claim's Archil disk and MCP servers, called through the server, which alone holds their keys (archil.ts,
  // mcp-proxy.ts); and the Archil janitor's sweep of the removes claims left.
  const archil = opens ? new ServedArchil({ ...opens, ...deps.proxies?.archil }) : undefined;
  const mcp = opens ? new ServedMcp({ ...opens, ...deps.proxies?.mcp }) : undefined;
  const census = opens ? censusOf({ ...opens, ...deps.proxies?.archil }) : undefined;
  const janitor = opens ? startArchilJanitor({ ...opens, ...deps.proxies?.archil }, deps.proxies?.janitorEveryMs) : undefined;
  const opening = (): EnvelopeDeps => {
    if (!opens) throw new RunnerApiError(503, "no_opener", "this server opens no claim's material for a runner: start it with its seal key");
    return opens;
  };
  /** The server's second pass (design 4.5): every secret it holds, the store's sealed rows opened with its seal key and its
   *  own environment's, which a runner's staged writes (a run's row, its summary, the rows beside it) are cut with before
   *  they are stored. Kept for SECOND_PASS_MS. */
  let secondPass: { at: number; cut: Promise<(text: string) => string> } | undefined;
  const serverCut = (): Promise<(text: string) => string> => {
    if (!opens) return Promise.resolve((text: string) => text);
    if (!secondPass || Date.now() - secondPass.at > SECOND_PASS_MS) secondPass = { at: Date.now(), cut: storeSecrets(store, opens.sealKey, opens.data).then((stored) => secretRedactor(runnerSecrets(opens.env, stored))) };
    return secondPass.cut;
  };
  /** The claim a route of one run proved it holds, as the store's calls take it. */
  const claimOf = (request: RouteRequest): Claim => ({ ...request.claim!, until: 0, from: "running" });
  /** The claim's run's agent and revision: what binds a call of it (claim-scope.ts). */
  const boundOf = async (request: RouteRequest): Promise<Bound> => {
    const run = await store.runs.get(request.claim!.runId);
    if (!run) throw new RunnerApiError(404, "no_run", `run ${request.claim!.runId} is not in the store`);
    return { claim: claimOf(request), agentId: run.agentId, revisionId: run.revisionId };
  };
  /** The tokens a runner-scope call names, each checked: the runs whose token holds, and those whose does not. */
  const heldOf = async (request: RouteRequest, asked: unknown, what: string): Promise<{ held: { runId: string; after: number }[]; fenced: string[] }> => {
    if (!Array.isArray(asked) || asked.length > 100_000) throw new RunnerApiError(400, "bad_request", `${what} takes { claims: [{ runId, epoch, token }] }`);
    const checked = await Promise.all(asked.map(async (one: unknown) => {
      const { runId, epoch, token, after = 0 } = (one ?? {}) as Record<string, unknown>;
      const ok = typeof runId === "string" && RUN_ID.test(runId) && intIn(epoch, 0, Number.MAX_SAFE_INTEGER) && isClaimToken(token) && intIn(after, 0, Number.MAX_SAFE_INTEGER);
      return { runId: String(runId), after: ok ? (after as number) : 0, held: ok && (await store.runs.claimTokenHeld({ runId: runId as string, epoch: epoch as number, runner: request.runner }, sha256Hex(token as string))) };
    }));
    const fenced = checked.filter((one) => !one.held).map((one) => one.runId);
    if (fenced.length > 0) count(deps, "claim_token", `runner ${request.runner}: ${what} named ${fenced.length} claim(s) whose token it does not hold`);
    return { held: checked.filter((one) => one.held).map(({ runId, after }) => ({ runId, after })), fenced };
  };
  const heard = (request: RouteRequest) => {
    if (!live.touch(request.key, request.runner)) throw new RunnerApiError(429, "live_cap", `this runner key already keeps ${caps.maxLive} runners live (AGENTRUN_RUNNER_MAX_LIVE): runner ${request.runner} is refused until one of them stops`);
  };
  const route = (method: RunnerRoute["method"], path: string, scope: RunnerRoute["scope"], handle: RunnerRoute["handle"]): RunnerRoute => ({ method, path: `${RUNNER_API_PREFIX}${path}`, scope, handle });
  const routes: RunnerRoute[] = [
    // The runner's start: the store's schema and floor, the lease and the caps, and its name taken among the key's live
    // runners (the live cap).
    route("POST", "/hello", "runner", async (request) => {
      heard(request);
      const state = await store.schemaState?.();
      return {
        runner: request.runner,
        server: { version: RUNNER_VERSION },
        store: { kind: deps.schema.kind, version: state?.version ?? deps.schema.known, runnerFloor: state?.runnerFloor ?? null },
        leaseMs,
        caps,
      };
    }),
    // The runner's word that it is there (runner/presence.ts over the API): its own row alone.
    route("POST", "/presence:put", "runner", async (request) => {
      heard(request);
      const row = request.body.row as Record<string, unknown> | undefined;
      if (typeof row !== "object" || row === null || row.runner !== request.runner) throw new RunnerApiError(400, "bad_request", "presence:put takes { row } for the runner the request names");
      if (typeof row.incarnation !== "string") throw new RunnerApiError(400, "bad_request", "presence:put's row names its incarnation");
      const unlessLiveMs = request.body.unlessLiveMs;
      const put = await store.runners.put({
        runner: request.runner, incarnation: row.incarnation, refused: stringOr(row.refused, null),
        host: null, port: null, version: stringOr(row.version, null), slots: intIn(row.slots, 0, 100_000) ? row.slots : null, knows: intIn(row.knows, 0, 100_000) ? row.knows : null,
      }, intIn(unlessLiveMs, 0, 3_600_000) ? { unlessLiveMs } : undefined);
      return { put };
    }),
    route("POST", "/presence:renew", "runner", async (request) => {
      heard(request);
      if (typeof request.body.incarnation !== "string") throw new RunnerApiError(400, "bad_request", "presence:renew takes { incarnation }");
      return { renewed: await store.runners.renew(request.runner, request.body.incarnation, null) };
    }),
    route("POST", "/presence:remove", "runner", async (request) => {
      if (typeof request.body.incarnation !== "string") throw new RunnerApiError(400, "bad_request", "presence:remove takes { incarnation }");
      await store.runners.remove(request.runner, request.body.incarnation);
      live.forget(request.key, request.runner);
      return {};
    }),
    // Up to `free` runs claimed for the runner, each with its claim token, held open up to `waitMs` while there is none.
    route("POST", "/claims:wait", "runner", async (request) => {
      heard(request);
      const { free, waitMs = 0 } = request.body;
      const except = Array.isArray(request.body.except) ? request.body.except.filter((one): one is string => typeof one === "string") : [];
      if (!intIn(free, 1, 100_000)) throw new RunnerApiError(400, "bad_request", "claims:wait takes { free }: how many runs the runner has room for, 1 or more");
      if (!intIn(waitMs, 0, 600_000)) throw new RunnerApiError(400, "bad_request", "claims:wait's waitMs is a whole number of ms");
      const until = Date.now() + Math.min(waitMs, deps.waitMaxMs ?? CLAIMS_WAIT_MAX_MS);
      for (;;) {
        // A runner that stopped waiting (its close) is handed nothing: a claim made now would reach no one.
        if (request.signal.aborted) return { claims: [] };
        // The claim cap: what the runner already holds counts against it, whatever it says it has room for.
        const held = (await store.runs.claimsOf(request.runner)).length;
        const k = Math.min(free, caps.maxClaims - held);
        if (k <= 0) throw new RunnerApiError(429, "claim_cap", `runner ${request.runner} holds ${held} claims, the most one runner holds through the runner API (AGENTRUN_RUNNER_MAX_CLAIMS ${caps.maxClaims})`);
        const tokens = Array.from({ length: k }, () => mintClaimToken());
        const claims = await store.runs.claimMany(request.runner, k, { leaseMs, except, tokenHashes: tokens.map((one) => one.hash) });
        // claimMany answers its claims in the order the runs were picked, the order the tokens were written in.
        if (claims.length > 0) {
          const runs = await Promise.all(claims.map((claim) => store.runs.get(claim.runId)));
          return { claims: claims.map((claim, i) => claimAnswer(claim, tokens[i]!.token, runs[i])) };
        }
        const left = until - Date.now();
        if (left <= 0) return { claims: [] };
        const next = queued();
        await Promise.race([next.woken, sleep(Math.min(left, CLAIMS_WAIT_POLL_MS))]).finally(() => next.done());
      }
    }),
    // Every claim the runner names, each with its token, renewed in one transaction; one whose token is not held is
    // answered fenced and nothing is written to it.
    route("POST", "/claims:renew", "runner", async (request) => {
      heard(request);
      const asked = request.body.claims;
      const revive = request.body.revive === true;
      if (!Array.isArray(asked) || asked.length > 100_000) throw new RunnerApiError(400, "bad_request", "claims:renew takes { claims: [{ runId, epoch, token }] }");
      const checked = await Promise.all(asked.map(async (one: unknown) => {
        const { runId, epoch, token } = (one ?? {}) as Record<string, unknown>;
        if (typeof runId !== "string" || !RUN_ID.test(runId) || !intIn(epoch, 0, Number.MAX_SAFE_INTEGER) || !isClaimToken(token)) return { runId: String(runId), epoch: Number(epoch), held: false };
        const claim = { runId, epoch, runner: request.runner };
        return { ...claim, held: await store.runs.claimTokenHeld(claim, sha256Hex(token), revive ? { revive } : undefined) };
      }));
      const renewable = checked.filter((one) => one.held).map(({ runId, epoch }) => ({ runId, epoch, runner: request.runner, until: 0, from: "running" as const }));
      const renewed = new Map((await store.renewMany(renewable, { leaseMs, revive })).map((one) => [`${one.runId}:${one.epoch}`, one]));
      if (checked.some((one) => !one.held)) count(deps, "claim_token", `runner ${request.runner}: claims:renew named ${checked.filter((one) => !one.held).length} claim(s) whose token it does not hold`);
      return {
        claims: checked.map((one) => {
          const answer = renewed.get(`${one.runId}:${one.epoch}`);
          return answer === undefined || answer instanceof Fenced ? { runId: one.runId, epoch: one.epoch, fenced: true } : { runId: one.runId, epoch: one.epoch, until: answer.until };
        }),
      };
    }),
    // The claims the runner holds now, read back after a call whose answer was lost: no token in them.
    route("POST", "/claims:held", "runner", async (request) => {
      heard(request);
      return { claims: await store.runs.claimsOf(request.runner) };
    }),
    // The new command rows of every claim the runner names, each with its token, in one read: a runner's poll of all it
    // holds. A claim whose token is not held is answered fenced, and none of its rows is read.
    route("POST", "/claims:commands", "runner", async (request) => {
      heard(request);
      const { held, fenced } = await heldOf(request, request.body.claims, "claims:commands");
      const rows = await store.commandsOf(held);
      return { commands: Object.fromEntries(rows), fenced };
    }),
    // A long poll over the runner's claims: answered once a command row of one of them is written or answered (the runner
    // then reads it), or after `waitMs` with none. A claim whose token is not held is answered fenced at once.
    route("POST", "/claims:watch", "runner", async (request) => {
      heard(request);
      const { held, fenced } = await heldOf(request, request.body.claims, "claims:watch");
      const { waitMs = 0 } = request.body;
      if (!intIn(waitMs, 0, 600_000)) throw new RunnerApiError(400, "bad_request", "claims:watch's waitMs is a whole number of ms");
      if (fenced.length > 0 || held.length === 0) return { woken: [], fenced };
      const woken = await new Promise<string[]>((resolve) => {
        const runs = held.map((one) => one.runId);
        let timer: NodeJS.Timeout | undefined;
        const done = (found: string[]) => {
          clearTimeout(timer);
          request.signal.removeEventListener("abort", onAbort);
          for (const runId of runs) watching.get(runId)?.delete(wake);
          resolve(found);
        };
        const wake = (runId: string) => done([runId]);
        const onAbort = () => done([]);
        for (const runId of runs) {
          const set = watching.get(runId) ?? new Set();
          set.add(wake);
          watching.set(runId, set);
        }
        request.signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => done([]), Math.min(waitMs, deps.waitMaxMs ?? CLAIMS_WAIT_MAX_MS));
      });
      for (const runId of held.map((one) => one.runId)) if (watching.get(runId)?.size === 0) watching.delete(runId);
      return { woken, fenced: [] };
    }),
    // One call of the store for the claim, checked against the claim's scope (claim-scope.ts RUNNER_CALLS): the call a run's
    // own process may make, or the runner's own around its run, each bound to the claim's run, claim or agent.
    route("POST", "/claims/{run}/store/{call}", "claim", async (request) => {
      const call = request.params.call!;
      if (!CALL.test(call)) throw new RunnerApiError(400, "bad_request", `a store call is named a or a.b, not ${JSON.stringify(call)}`);
      const args = decodeWire(request.body.args);
      if (!Array.isArray(args)) throw new RunnerApiError(400, "bad_request", "a store call takes { args: [...] }");
      return { answer: encodeWire(await storeCall(store, call, args, await boundOf(request), deps.log, RUNNER_CALLS)) };
    }),
    // The claim's journal (store/journal: every commit fenced by the claim), its stages landing with the commit they are
    // sent with, in that commit's one transaction.
    route("POST", "/claims/{run}/journal:commit", "claim", async (request) => {
      const staged = decodeWire(request.body.staged ?? []);
      const batches = decodeWire(request.body.batches);
      if (!Array.isArray(staged) || !Array.isArray(batches)) throw new RunnerApiError(400, "bad_request", "journal:commit takes { staged: [...], batches: [[...]] }");
      const journal = store.journal(claimOf(request));
      const cut = await serverCut();
      for (const one of staged) journal.stage(cutDeep(one as Staged, cut));
      const seqs: [number, unknown][] = [];
      const result = await journal.commit(batches as never, (index, seq) => void seqs.push([index, seq]), BACKGROUND_CONTEXT);
      return { result: encodeWire(result), seqs: encodeWire(seqs) };
    }),
    route("POST", "/claims/{run}/journal:mintId", "claim", async (request) => ({ id: encodeWire(await store.journal(claimOf(request)).mintId()) })),
    route("POST", "/claims/{run}/journal:read", "claim", async (request) => {
      const { method } = request.body;
      const args = decodeWire(request.body.args ?? []);
      if (typeof method !== "string" || !JOURNAL_READ.test(method) || !Array.isArray(args)) throw new RunnerApiError(400, "bad_request", "journal:read takes { method, args }");
      return { answer: encodeWire(await readOf(store.journal(claimOf(request)), method, args)) };
    }),
    route("POST", "/claims/{run}/journal:close", "claim", async (request) => {
      await store.journal(claimOf(request)).close(BACKGROUND_CONTEXT);
      return {};
    }),
    // The claim's run's command rows above `after`.
    route("POST", "/claims/{run}/commands", "claim", async (request) => {
      const { after = 0 } = request.body;
      if (!intIn(after, 0, Number.MAX_SAFE_INTEGER)) throw new RunnerApiError(400, "bad_request", "commands takes { after }: a command id");
      return { commands: await store.commands(request.claim!.runId, after) };
    }),
    // A command of the claim's run taken (or refused, with its reason), once.
    route("POST", "/claims/{run}/commands/{id}:take", "claim", async (request) => {
      const { outcome, reason } = request.body;
      if (outcome !== undefined && outcome !== "taken" && outcome !== "refused") throw new RunnerApiError(400, "bad_request", "a take's outcome is taken or refused");
      if (reason !== undefined && typeof reason !== "string") throw new RunnerApiError(400, "bad_request", "a take's reason is words");
      await store.take({ ...request.claim!, until: 0, from: "running" }, Number(request.params.id), outcome as "taken" | "refused" | undefined, reason as string | undefined);
      return {};
    }),
    // A failed resume counted on the command that woke the claim's run: its tries.
    route("POST", "/claims/{run}/commands/{id}:retry", "claim", async (request) => ({ tries: await store.retry({ ...request.claim!, until: 0, from: "running" }, Number(request.params.id)) })),
    // The claim given back.
    route("POST", "/claims/{run}:release", "claim", async (request) => {
      const { state, wakeAt = null, backoffUntil = null, cut } = request.body;
      if (state !== undefined && !(typeof state === "string" && RELEASED.includes(state))) throw new RunnerApiError(400, "bad_request", "a release's state is queued, running or parked");
      if (wakeAt !== null && !intIn(wakeAt, 0, Number.MAX_SAFE_INTEGER)) throw new RunnerApiError(400, "bad_request", "a release's wakeAt is a time in ms, or null");
      if (backoffUntil !== null && !intIn(backoffUntil, 0, Number.MAX_SAFE_INTEGER)) throw new RunnerApiError(400, "bad_request", "a release's backoffUntil is a time in ms, or null");
      if (cut !== undefined && cut !== "drain" && cut !== "retry") throw new RunnerApiError(400, "bad_request", "a release's cut is drain or retry");
      const claim = { ...request.claim!, until: 0, from: "running" as const };
      await store.release(claim, { ...(state !== undefined ? { state: state as ReleasedState } : {}), wakeAt, backoffUntil, ...(cut !== undefined ? { cut } : {}) });
      helds?.forget(claim.runId);
      archil?.forget(claim.runId);
      mcp?.forget(claim.runId);
      return {};
    }),
    // The claim's envelope (envelope.ts): its run's own keys, opened by the server, and what the runner's redactor holds.
    route("POST", "/claims/{run}/envelope", "claim", async (request) => ({ envelope: encodeWire(await envelopeFor(opening(), claimOf(request))) })),
    // One Held call of the claim's run's process, answered by the server's Held for the claim (envelope.ts ServedHelds): a
    // sealed read or write of the claim's own rows alone.
    route("POST", "/claims/{run}/held/{call}", "claim", async (request) => {
      opening();
      const method = request.params.call!;
      const args = decodeWire(request.body.args ?? []);
      if (!CALL.test(method) || !Array.isArray(args)) throw new RunnerApiError(400, "bad_request", "a Held call is named, with { args: [...] }");
      return { answer: encodeWire(await helds!.call(claimOf(request), method, args)) };
    }),
    // The claim's own Archil disk (archil.ts): what the runner is told of it, each call of its file API and exec, its run's
    // mount credential, and its census, all with the server's key.
    route("POST", "/claims/{run}/archil:open", "claim", proxied(async (request) => {
      opening();
      return { archil: encodeWire(await archil!.open(claimOf(request))) };
    })),
    route("POST", "/claims/{run}/archil/{call}", "claim", proxied(async (request) => {
      opening();
      const args = decodeWire(request.body.args ?? []);
      if (!Array.isArray(args)) throw new RunnerApiError(400, "bad_request", "an Archil call takes { disk, args: [...] }");
      return { answer: encodeWire(await archil!.call(claimOf(request), request.body.disk, request.params.call!, args)) };
    })),
    route("POST", "/claims/{run}/archil:stage", "claim", proxied(async (request) => {
      opening();
      return { size: await archil!.stage(claimOf(request), request.body.upload, decodeWire(request.body.bytes)) };
    })),
    route("POST", "/claims/{run}/archil:unstage", "claim", proxied(async (request) => {
      opening();
      await archil!.unstage(claimOf(request), request.body.upload);
      return {};
    })),
    route("POST", "/claims/{run}/archil:mount", "claim", proxied(async (request) => {
      opening();
      return { token: await archil!.mount(claimOf(request)) };
    })),
    route("POST", "/claims/{run}/archil:revoke", "claim", proxied(async (request) => {
      opening();
      await archil!.revoke(claimOf(request));
      return {};
    })),
    route("POST", "/claims/{run}/archil:inherit", "claim", proxied(async (request) => {
      opening();
      await archil!.inherit(claimOf(request));
      return {};
    })),
    route("POST", "/claims/{run}/census", "claim", async (request) => {
      opening();
      return { census: encodeWire(await census!(request.claim!.runId)) };
    }),
    // The claim's MCP servers (mcp-proxy.ts): its pin and each server's state, a server checked before a call, its
    // credentials opened again, and each request of a granted server sent with its credential, which never leaves here.
    route("POST", "/claims/{run}/mcp:open", "claim", proxied(async (request) => {
      opening();
      return { mcp: encodeWire(await mcp!.open(claimOf(request))) };
    })),
    route("POST", "/claims/{run}/mcp:check", "claim", proxied(async (request) => {
      opening();
      if (typeof request.body.server !== "string") throw new RunnerApiError(400, "bad_request", "mcp:check takes { server }");
      return { mcp: encodeWire(await mcp!.check(claimOf(request), request.body.server, request.signal)) };
    })),
    route("POST", "/claims/{run}/mcp:fresh", "claim", proxied(async (request) => {
      opening();
      return { mcp: encodeWire(await mcp!.fresh(claimOf(request))) };
    })),
    route("POST", "/claims/{run}/mcp/{call}", "claim", proxied(async (request) => {
      opening();
      const { method, headers, body } = request.body;
      const named = typeof headers === "object" && headers !== null && !Array.isArray(headers) ? Object.entries(headers as Record<string, unknown>) : undefined;
      if (typeof method !== "string" || !named || named.some(([, value]) => typeof value !== "string") || (body !== undefined && typeof body !== "string")) {
        throw new RunnerApiError(400, "bad_request", "an MCP request takes { method, headers: { name: value }, body? }");
      }
      return mcp!.forward(claimOf(request), request.params.call!, { method, headers: Object.fromEntries(named.map(([name, value]) => [name.toLowerCase(), value as string])), ...(body !== undefined ? { body } : {}) }, request.signal);
    })),
  ];
  return {
    routes,
    close: () => {
      unwatch();
      janitor?.close();
      archil?.close();
      mcp?.close();
    },
  };
}

/** A proxy route's handler, its proxy's refusals answered as the API's own (status and code). */
function proxied(handle: RunnerRoute["handle"]): RunnerRoute["handle"] {
  return async (request) => {
    try {
      return await handle(request);
    } catch (error) {
      if (error instanceof McpProxyRefused || error instanceof ArchilProxyRefused) throw new RunnerApiError(error.status, error.code, error.message);
      throw error;
    }
  };
}

/** Says a refusal and counts it under `code`. */
function count(deps: { log: (line: string) => void; refusals?: Refusals }, code: string, words: string): void {
  deps.refusals?.set(code, (deps.refusals.get(code) ?? 0) + 1);
  deps.log(`runner API refused (${code}): ${words}`);
}

/** A route's path as a pattern: `{run}` takes one run id. */
function matcherOf(path: string): RegExp {
  const escaped = path.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace("{run}", "(?<run>[^/:]+)").replace("{id}", "(?<id>[1-9][0-9]{0,15})").replace("{call}", "(?<call>[^/:]+)");
  return new RegExp(`^${escaped}$`);
}

async function bodyOf(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > BODY_MAX_BYTES) throw new RunnerApiError(413, "too_large", `a runner API request body holds at most ${BODY_MAX_BYTES} bytes`);
    chunks.push(chunk);
  }
  if (size === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RunnerApiError(400, "bad_request", "a runner API request body is JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new RunnerApiError(400, "bad_request", "a runner API request body is a JSON object");
  return parsed as Record<string, unknown>;
}

/** What answers each request: the source check, the runner key, the route, the claim token on a claim route, then the
 *  route's handler. Every refusal is counted and said. */
export function runnerApiHandler(routes: readonly RunnerRoute[], deps: { readonly store: Pick<Store, "runs">; readonly sources: RunnerSources; readonly keyHashes: readonly string[]; readonly log: (line: string) => void; readonly refusals: Refusals }): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const compiled = routes.map((route) => ({ route, match: matcherOf(route.path) }));
  const answer = (res: ServerResponse, status: number, body: unknown) => {
    if (res.headersSent) return void res.end();
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "content-length": Buffer.byteLength(text) }).end(text);
  };
  return async (req, res) => {
    /** The run of a claim route whose token held: its handler's own errors are the store's, said to the runner. */
    let claimed: string | undefined;
    try {
      // A source that is none of the runners' hosts gets nothing past this, not even whether its key is good.
      if (!(await deps.sources.allows(req.socket.remoteAddress))) throw new RunnerApiError(403, "source", `a request from ${req.socket.remoteAddress ?? "an unknown source"}, which AGENTRUN_RUNNER_HOSTS does not name`);
      const key = runnerKeyOf(req.headers.authorization, deps.keyHashes);
      if (key === undefined) throw new RunnerApiError(401, "runner_key", `a request with no runner key the server takes, from ${req.socket.remoteAddress}`);
      const url = new URL(req.url ?? "/", "https://runner-api");
      let found: { route: RunnerRoute; params: Record<string, string> } | undefined;
      for (const { route, match } of compiled) {
        const matched = match.exec(url.pathname);
        if (matched && route.method === req.method) found = { route, params: { ...matched.groups } };
      }
      if (!found) throw new RunnerApiError(404, "no_route", `${req.method} ${url.pathname}, which the runner API does not serve`);
      const runner = req.headers[RUNNER_NAME_HEADER];
      if (typeof runner !== "string" || !RUNNER_NAME.test(runner)) throw new RunnerApiError(400, "bad_request", `a runner API request names its runner in ${RUNNER_NAME_HEADER}`);
      let claim: RouteRequest["claim"];
      if (found.route.scope === "claim") {
        const runId = found.params.run;
        const token = req.headers[CLAIM_TOKEN_HEADER];
        const epoch = Number(req.headers[CLAIM_EPOCH_HEADER]);
        if (typeof runId !== "string" || !RUN_ID.test(runId)) throw new RunnerApiError(400, "bad_request", "a claim route names its run in its path");
        if (!isClaimToken(token) || !Number.isSafeInteger(epoch) || epoch < 0) throw new RunnerApiError(401, "claim_token", `runner ${runner} called ${found.route.path} for run ${runId} with no claim token and epoch`);
        claim = { runId, epoch, runner };
        if (!(await deps.store.runs.claimTokenHeld(claim, sha256Hex(token)))) throw new RunnerApiError(409, "fenced", `runner ${runner} called ${found.route.path} for run ${runId} at epoch ${epoch} with a claim token that does not hold the run`);
        claimed = runId;
      }
      const body = req.method === "GET" ? {} : await bodyOf(req);
      const closed = new AbortController();
      res.once("close", () => closed.abort());
      const out = await found.route.handle({ runner, key, body, params: found.params, signal: closed.signal, ...(claim ? { claim } : {}) });
      // An answer streamed as it comes (an MCP server's, mcp-proxy.ts): its status and headers, then its body; a body
      // that fails partway ends the connection, so the runner reads it cut off, never whole.
      if (out instanceof StreamedAnswer) {
        res.writeHead(out.status, { ...out.headers, "cache-control": "no-store" });
        if (!out.body) return void res.end();
        await pipeline(Readable.fromWeb(out.body as never), res).catch(() => res.destroy());
        return;
      }
      answer(res, 200, out);
    } catch (error) {
      if (error instanceof RunnerApiError) {
        count(deps, error.code, error.message);
        return answer(res, error.status, { error: { code: error.code, message: error.message } });
      }
      if (error instanceof Fenced) {
        count(deps, "fenced", error.message);
        return answer(res, 409, { error: { code: "fenced", message: error.message } });
      }
      // The store's own refusals of a write, answered as they were thrown, so the runner reads the same error.
      if (error instanceof ClaimRefused) {
        count(deps, "claim_scope", error.message);
        return answer(res, 403, { error: { code: "claim_scope", message: error.message } });
      }
      if (error instanceof CommandTaken) return answer(res, 409, { error: { code: "command_taken", message: error.message, runId: error.runId, commandId: error.commandId } });
      if (error instanceof StoreConstraint) return answer(res, 409, { error: { code: "constraint", message: error.message } });
      // A call of a claim the runner holds, past every check, that the store refused in its own words (a run with no
      // launch record, a constraint): the runner hears the store's error as its own store would throw it.
      if (claimed) {
        deps.log(`runner API: run ${claimed}: the store refused a call: ${error instanceof Error ? error.message : String(error)}`);
        return answer(res, 422, { error: { code: "store_error", message: error instanceof Error ? error.message : String(error), error: encodeWire(error) } });
      }
      deps.log(`runner API failed: ${error instanceof Error ? error.message : String(error)}`);
      answer(res, 500, { error: { code: "failed", message: "the runner API could not answer: the server's log says why" } });
    }
  };
}

/** The runner API, listening. */
export interface RunnerApi {
  readonly port: number;
  /** The pin of its certificate (tls.ts spkiPinOf), which its runners set as AGENTRUN_RUNNER_SERVER_PIN. */
  readonly pin: string;
  readonly refusals: Refusals;
  close(): Promise<void>;
}

/** Starts the runner API on `port` (0: any free one) at `host`, serving TLS with `tls`. */
export async function startRunnerApi(options: Omit<RunnerApiDeps, "log"> & { readonly log: (line: string) => void; readonly sources: RunnerSources; readonly keyHashes: readonly string[]; readonly tls: { readonly key: string; readonly cert: string; readonly pin: string }; readonly port: number; readonly host?: string }): Promise<RunnerApi> {
  const refusals: Refusals = new Map();
  const { routes, close: unwatch } = runnerRoutes({ ...options, refusals });
  const handle = runnerApiHandler(routes, { store: options.store, sources: options.sources, keyHashes: options.keyHashes, log: options.log, refusals });
  const server: Server = createHttpsServer({ key: options.tls.key, cert: options.tls.cert, minVersion: "TLSv1.3" }, (req, res) => void handle(req, res));
  server.keepAliveTimeout = 65_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host ?? "0.0.0.0", () => (server.off("error", reject), resolve()));
  });
  return {
    port: (server.address() as AddressInfo).port,
    pin: options.tls.pin,
    refusals,
    close: () => new Promise<void>((resolve) => {
      unwatch();
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
