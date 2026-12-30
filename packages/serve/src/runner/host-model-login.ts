// A run's model login its host supplies (RunCreate `model_access`, model-access.ts), as the run's own process (its
// worker, run-child.ts: a user of its own) takes it. For each claim the process makes one X25519 key pair
// (model-login-envelope.ts newWorkerKeys) whose private key never leaves it. Each time the run's CLI needs a token
// (its start, and a token the provider refused mid-turn), the process asks its runner (held.ts modelLogin) with the
// public key, and after a refusal with that token's fingerprint alone; the runner puts the ask to the launch hook's host
// with the run, the claim's epoch and turn, and the connection and generation from its own reads of the claim, and
// hands back the host's envelope as the host sealed it. Only this process opens it, bound to the ask it expects: its
// own claim (run, epoch, turn), its launch's connection and generation, its own public key, the ask's event id and the
// answer's expiry.
//
// Fail closed: a refusal, no answer, an envelope that does not open (sealed for another run, claim, turn, connection,
// generation or key, or changed on its way), an expiry passed or too near, a token not in its shape, or the very token
// the provider refused, each throws a typed refusal (HostModelLoginRefused: failure `harness_signin`, its code the first
// words). Nothing falls back to a key, and nothing runs on none.
//
// Held: each token joins this process's own redactors (`hold`: the claim's cut and the run's carry in this process, its
// native journals cut of it) before the CLI is handed it, never the runner's, which would keep it past the run. The
// release (the spec's) drops it; the process ends with its claim. The runner never renews: a refusal is one new ask, and
// the new token refused before the model answered on it ends the turn.
//
// A Claude login's token goes to the claude-agent CLI, which sends it itself. A ChatGPT login's (hostPlanOf) stays here:
// the run's model proxy reads it for each request it sends OpenAI, and Codex holds the proxy's session key alone. So does
// an OpenCode Go login's key, for OpenCode. That key lasts until its person cancels it, so its host says when it ends, at
// most HOST_KEY_MAX_MS off, and one with a later end is refused.
import type { ClaudeLoginToken } from "@parcha/agentrun-harness-claude";
import type { PlanRefusal } from "@parcha/agentrun-kernel";
import { CredentialUnavailable } from "@parcha/agentrun-kernel/host";
import type { PlanReader } from "../chatgpt-plan.js";
import { MIN_SECRET } from "../redact/secrets.js";
import { holdSecret } from "../secrets.js";
import { type HostLoginProvider, MODEL_LOGIN_FAILURES, type ModelAccess } from "../model-access.js";
import { GO_HOST_LOGIN } from "../opencode-go.js";
import { fingerprintShaped, newWorkerKeys, publicKeyShaped, tokenFingerprint, type WorkerKeys } from "../model-login-envelope.js";
import { type AskStore, type ModelLoginAnswer, modelLoginOf } from "../learning-judge.js";
import { logLine } from "../print.js";
import { ClaimRefused } from "./loop-contract.js";

/** A token is asked for again once it has this little left, and an answer that comes with this little left fails. */
export const HOST_LOGIN_MARGIN_MS = 60_000;

/** The furthest off a login's expiry may be, for a provider whose login is a long-lived key: a host lets no run hold one it
 *  gives a longer life, or none. A provider with none here hands out tokens that end by themselves. */
export const HOST_KEY_MAX_MS: Readonly<Partial<Record<HostLoginProvider, number>>> = { [GO_HOST_LOGIN]: 90 * 24 * 60 * 60_000 };

/** A token as the CLI is handed it: printable ASCII with no space, long enough for the redactor to cut, short enough to be
 *  a token. */
const TOKEN_SHAPE = /^[\x21-\x7e]+$/;
const TOKEN_MAX = 8 * 1024;
const tokenShaped = (token: string): boolean => token.length >= MIN_SECRET && token.length <= TOKEN_MAX && TOKEN_SHAPE.test(token);

/** A turn on its host's login that got no token: failure `harness_signin`, its code (MODEL_LOGIN_FAILURES) the first
 *  words of its message and its `code`; `host`, the host's own code where it gave one. The words hold nothing of a token. */
export class HostModelLoginRefused extends ClaimRefused {
  override name = "HostModelLoginRefused";
  readonly code: string;
  readonly host: string | undefined;
  constructor(code: string, words: string, host?: string) {
    super(`${code}: this run is on a model login its host supplies, and ${words}.`, { failure: "harness_signin" });
    this.code = code;
    this.host = host;
  }
}

/** The provider's refusal of a request on the login, its plan or model the reason, in this run's words. */
function planRefused(refusal: PlanRefusal): HostModelLoginRefused {
  if (refusal.why === "forbidden") return new HostModelLoginRefused(MODEL_LOGIN_FAILURES.forbidden, "the model's provider refused its request (HTTP 403): the login may not make it, or its plan does not include the model; the answer does not say which");
  if (refusal.why === "model_unavailable") return new HostModelLoginRefused(MODEL_LOGIN_FAILURES.modelUnavailable, `the model's provider has no such model for it (HTTP ${refusal.status ?? 404})`);
  const { limit, resetsAt, paidFrom } = refusal.limit;
  if (paidFrom === "balance") return new HostModelLoginRefused(MODEL_LOGIN_FAILURES.planLimit, "the plan stopped paying: an answer was paid from the person's own balance, and nothing more is asked on it");
  return new HostModelLoginRefused(MODEL_LOGIN_FAILURES.planLimit, `a limit of its plan is reached${limit === undefined ? "" : ` (${limit})`}${resetsAt === undefined ? "" : `, which resets at ${new Date(resetsAt).toISOString()}`}`);
}

/** What the process knows of its own claim, which every answer must be bound to. */
export interface HostLoginClaim {
  readonly runId: string;
  readonly epoch: number;
  readonly turn?: number;
}

/** The runner's ask (held.ts modelLogin). */
export type HostLoginAsk = (ask: { readonly workerPublicKey: string; readonly refusedFingerprint?: string }) => Promise<ModelLoginAnswer>;

/** The claim's login as its CLI reads it (the adapter's token mode), and its release. */
export type HostModelLogin = ClaudeLoginToken & Required<Pick<ClaudeLoginToken, "refused" | "refusedAgain">> & { planRefused(refusal: PlanRefusal): HostModelLoginRefused } & { release(): void };

/** Each claim's key pair, for every login made for it: a session made again in one claim (after a fault) asks with the key
 *  the claim asked with before, the only one the server takes from it (model-login-claim.ts). */
const claimKeys = new WeakMap<HostLoginClaim, WorkerKeys>();
function keysOf(claim: HostLoginClaim): WorkerKeys {
  const keys = claimKeys.get(claim) ?? newWorkerKeys();
  claimKeys.set(claim, keys);
  return keys;
}

/** The claim's host login over `ask`. `hold`: each token, before the CLI is handed it. `keys`: a test's fixed pair. */
export function hostModelLogin(options: { readonly ask: HostLoginAsk; readonly claim: HostLoginClaim; readonly access: ModelAccess; readonly hold: (values: string[]) => void; readonly now?: () => number; readonly keys?: WorkerKeys }): HostModelLogin {
  const now = options.now ?? Date.now;
  const keys = options.keys ?? keysOf(options.claim);
  const { claim, access } = options;
  const refusedOnes = new Set<string>();
  let refusedLast: string | undefined;
  let held: { readonly token: string; readonly expiresAt: number } | undefined;
  let asking: Promise<string> | undefined;
  let released = false;
  const refuse = (code: string, words: string, host?: string): never => {
    throw new HostModelLoginRefused(code, words, host);
  };
  const askOnce = async (): Promise<string> => {
    if (claim.turn === undefined) refuse(MODEL_LOGIN_FAILURES.noTurn, "its claim names no turn, which the login is bound to");
    const after = refusedLast;
    const refusedBefore = new Set(refusedOnes);
    let answer: ModelLoginAnswer;
    try {
      answer = await options.ask({ workerPublicKey: keys.publicKey, ...(after !== undefined ? { refusedFingerprint: after } : {}) });
    } catch {
      return refuse(MODEL_LOGIN_FAILURES.unanswered, "its runner gave no answer to its ask");
    }
    if (released) return refuse(MODEL_LOGIN_FAILURES.unanswered, "its claim was let go before the answer came");
    if (typeof answer !== "object" || answer === null) return refuse(MODEL_LOGIN_FAILURES.unanswered, "its runner's answer is not in its shape");
    if ("code" in answer) return refuse(typeof answer.code === "string" && answer.code.startsWith("model_login_") ? answer.code : MODEL_LOGIN_FAILURES.unanswered, typeof answer.words === "string" ? answer.words : "its host gave none", typeof answer.host === "string" ? answer.host : undefined);
    const { eventId, login } = answer as { eventId?: unknown; login?: { envelope?: unknown; expires_at?: unknown } };
    if (typeof eventId !== "string" || typeof login?.expires_at !== "string" || typeof login.envelope !== "object" || login.envelope === null) return refuse(MODEL_LOGIN_FAILURES.unanswered, "its runner's answer is not in its shape");
    let token: string;
    try {
      token = keys.open(login.envelope as Parameters<WorkerKeys["open"]>[0], {
        eventId, runId: claim.runId, epoch: claim.epoch, turn: claim.turn!, provider: access.provider, connectionId: access.connectionId,
        generation: access.generation, workerPublicKey: keys.publicKey, expiresAt: login.expires_at,
      });
    } catch {
      return refuse(MODEL_LOGIN_FAILURES.unopened, "its host's answer does not open for this run's ask (sealed for another run, claim, turn, connection, generation or key, or changed on its way)");
    }
    if (!tokenShaped(token)) return refuse(MODEL_LOGIN_FAILURES.malformed, "what its host sealed is not a token in its shape");
    // Held before anything else can see it, even one refused below: a word that names it is cut either way.
    holdSecret(token);
    options.hold([token]);
    const fingerprint = tokenFingerprint(token);
    // Refused while this ask was out (one for the token's near end): the host was not told, and may have given the same
    // token a later end. It is told once, by an ask that names the token.
    if (refusedOnes.has(fingerprint) && !refusedBefore.has(fingerprint)) return askOnce();
    if (refusedOnes.has(fingerprint)) return refuse(MODEL_LOGIN_FAILURES.tokenRefused, "its host answered with the very token the model's provider refused");
    const expiresAt = Date.parse(login.expires_at);
    if (!Number.isFinite(expiresAt) || expiresAt - now() <= HOST_LOGIN_MARGIN_MS) return refuse(MODEL_LOGIN_FAILURES.expired, "its host's answer has expired, or expires within a minute");
    const most = HOST_KEY_MAX_MS[access.provider];
    if (most !== undefined && expiresAt - now() > most) return refuse(MODEL_LOGIN_FAILURES.expiryTooFar, `its host's answer expires more than ${most / 86_400_000} days from now, longer than a run may hold such a login`);
    if (released) return refuse(MODEL_LOGIN_FAILURES.unanswered, "its claim was let go before the answer came");
    // Asked once after the refusal: the next ask, if any, names no refused token unless another is refused.
    if (refusedLast === after) refusedLast = undefined;
    held = { token, expiresAt };
    return token;
  };
  return {
    token: async () => {
      if (released) return refuse(MODEL_LOGIN_FAILURES.unanswered, "its claim was let go");
      if (held && held.expiresAt - now() > HOST_LOGIN_MARGIN_MS) return held.token;
      held = undefined;
      asking ??= askOnce().finally(() => (asking = undefined));
      return asking;
    },
    refused: async (sent: string) => {
      const fingerprint = tokenFingerprint(sent);
      refusedOnes.add(fingerprint);
      refusedLast = fingerprint;
      if (held?.token === sent) held = undefined;
    },
    refusedAgain: () => new HostModelLoginRefused(MODEL_LOGIN_FAILURES.tokenRefused, "the model's provider refused the new token its host gave after a refusal, too"),
    planRefused,
    release: () => {
      released = true;
      held = undefined;
      refusedLast = undefined;
    },
  };
}

/** A claim's ChatGPT or OpenCode Go `login` as its run's plan reader (chatgpt-plan.ts; opencode-go.ts GoPlan), for its one
 *  model `modelId`: the run's model proxy asks it for a token at each request, as it asks this server's own ChatGPT sign-in
 *  on a run without one. A token near its end is asked for again (token); one the plan's vendor answered 401 to is one new
 *  ask, whose token that same request goes again on; and a second 401 ends the turn. So does a refusal for the plan or the model (a limit reached, a 403, no such model), which
 *  no new token mends: the host is not asked for one. Every refusal ends the turn in its typed words (CredentialUnavailable endsTurn), and is this
 *  claim's last: a request still on its way is refused in the same words, and the host is asked nothing more. A login is
 *  bound to one turn's claim, so the run's next message asks afresh. */
export function hostPlanOf(login: HostModelLogin, modelId: string): PlanReader {
  let ended: CredentialUnavailable | undefined;
  /** Tokens the vendor refused, told to the login once each: two requests out on one token are one refusal. */
  const told = new Set<string>();
  const endedIn = (error: unknown): never => {
    if (error instanceof HostModelLoginRefused) ended ??= new CredentialUnavailable(error.message, { endsTurn: true });
    throw ended ?? error;
  };
  const token = async (): Promise<string> => {
    if (ended) throw ended;
    const given = await login.token().catch(endedIn);
    // Another request may have ended the turn while this one's ask was out.
    if (ended) throw ended;
    return given;
  };
  return {
    state: "signed_in",
    models: [modelId],
    token,
    refused: async (sent, refusal) => {
      if (refusal?.again) return endedIn(login.refusedAgain());
      const fingerprint = tokenFingerprint(sent);
      if (!told.has(fingerprint)) {
        told.add(fingerprint);
        await login.refused(sent);
      }
      return token();
    },
    // Each token joins the claim's redactors before the login hands it (`hold`).
    watch: () => {},
    hostLogin: {
      planRefused: (refusal) => (ended ??= new CredentialUnavailable(login.planRefused(refusal).message, { endsTurn: true })).message,
      ...(login.egress === undefined ? {} : { egress: login.egress }),
      ...(login.testBaseUrl === undefined ? {} : { testBaseUrl: login.testBaseUrl }),
    },
  };
}

/** What the runner asks a claim's model login through: the store's settings (the server's row, and the relay), its data
 *  directory (a runner beside the server asks it in its process), its seal key (it takes only a verdict the server sealed
 *  for its ask: learning-judge.ts sealVerdict) and its log. */
export type RunnerModelLoginDeps = { readonly settings: AskStore; readonly data: string | undefined; readonly sealKey: Buffer | undefined; readonly log?: (line: string) => void };

/** The runner's answer to its run's process's ask (held.ts modelLogin): the ask put to the launch hook's host with what
 *  the runner reads of `claim` itself (the run, its epoch and turn) and of its launch (`access`: the connection and
 *  generation), and from the process its public key and a refused token's fingerprint alone, each checked for its shape.
 *  What comes back is the host's envelope sealed to that key, or a typed refusal: the runner holds no key that opens it,
 *  carries nothing of it into its redactor (none would ever forget it) and logs the outcome's code alone. */
export async function runnerModelLogin(deps: RunnerModelLoginDeps, claim: HostLoginClaim, access: ModelAccess | undefined, ask: unknown): Promise<ModelLoginAnswer> {
  if (!access) return { code: MODEL_LOGIN_FAILURES.notOnRun, words: "this run is not on a model login its host supplies" };
  const key = (ask as { workerPublicKey?: unknown } | null)?.workerPublicKey;
  const refusedOne = (ask as { refusedFingerprint?: unknown } | null)?.refusedFingerprint;
  if (!publicKeyShaped(key) || (refusedOne !== undefined && !fingerprintShaped(refusedOne))) return { code: MODEL_LOGIN_FAILURES.askInvalid, words: "the run's process asked for its model login with no public key, or a refused token's fingerprint, in its shape" };
  if (claim.turn === undefined) return { code: MODEL_LOGIN_FAILURES.noTurn, words: "this claim names no turn of the run, which a model login is bound to" };
  const answer = await modelLoginOf(deps.settings, deps.data, { sealKey: deps.sealKey })({ kind: "model_login", run_id: claim.runId, epoch: claim.epoch, turn: claim.turn, provider: access.provider, connection_id: access.connectionId, generation: access.generation, worker_public_key: key, ...(refusedOne !== undefined ? { refused_fingerprint: refusedOne } : {}) });
  deps.log?.(logLine("model_login", { run: claim.runId, epoch: String(claim.epoch), outcome: "code" in answer ? answer.code : "sealed", ...("host" in answer && answer.host ? { host: answer.host } : {}), ...(refusedOne !== undefined ? { after: "refused" } : {}) }));
  return answer;
}
