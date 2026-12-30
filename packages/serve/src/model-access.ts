// A run on a model login its host supplies (RunCreate `model_access`, modellogin/1): the host names one of its own
// connections to a person's plan, `{ kind: "host_login", provider, connection_id, generation }`, and the run's model
// requests go to the plan's vendor on that login, never on a model key: `claude`, a Claude plan, to Anthropic from the
// claude-agent harness; `chatgpt`, a ChatGPT plan, to OpenAI from Codex; `opencode`, an OpenCode Go plan, to OpenCode Go
// from OpenCode. AgentRun keeps no credential for it: the connection is the host's, named by an opaque id and the
// generation the host holds it at.
//
// Such a run spends nothing on any key, so everything that would spend on one is refused rather than paid in silence: a
// model key beside it (which would otherwise win), a model other than the login's own (Anthropic's Claude; a ChatGPT
// plan's, `chatgpt/<model-id>`; an OpenCode Go plan's, `opencode-go/<model-id>`), a harness other than the login's, any
// other way of running (a workflow, a pane, a trigger's run, a held computer, a native, SDK or media run), learning (its compile turn and its learned workflows'
// tiers), sub-agents, and the fal tool. Its web tools are taken with Jev's ranking and picking off (tool-plane.ts
// planeFor hostLogin): only the server's safety check of what they read spends its key, booked to no run. Each refusal is
// a field issue at `model_access` with its own `code`, before anything is written. A claim checks the same again
// (claimRefusal), since a launch outlives the server
// that wrote it.
//
// Only a server token sets it (routes/run-create.ts), and only where the server has a launch hook (its host) and runs each
// run as a user of its own (run isolation `uid`): capabilities.features.model_login. The login itself is asked of the
// launch hook's host by the run's own process, sealed to a key pair it makes for its claim (runner/host-model-login.ts,
// model-login-envelope.ts), and reaches the run's model routes on the claim's model env: a Claude login through its own
// carrier (withHostModelLogin), never the local login's (claude-login.ts), so switching this machine's Claude Code login
// off never touches it, and it never falls back to the local one; a ChatGPT login as the env's plan reader
// (chatgpt-plan.ts withPlan, runner/host-model-login.ts hostPlanOf), in the place of this server's own sign-in, which the
// claim never reads (claim-secrets.ts); an OpenCode Go login as the same reader, carried as its own (opencode-go.ts
// withGoPlan).
import type { ClaudeLoginToken } from "@parcha/agentrun-harness-claude";
import type { InputIssue } from "./errors.js";
import { GO_DEFAULT_MODEL, GO_HARNESS, GO_HOST_LOGIN, GO_MODELS, GO_PROVIDER, goServes } from "./opencode-go.js";
import type { Json } from "./validate.js";

/** validate.ts isObject, kept here: provider.ts imports this module, and validate.ts at run time would close an import
 *  cycle back through model.ts (key-words.ts reads MODEL_KEYS while model.ts is still loading). */
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** The create body's field. */
export const MODEL_ACCESS_FIELD = "model_access";
/** Its one kind: a login the run's host supplies. */
export const HOST_LOGIN = "host_login";
/** The providers a host's login is taken for, and the harness that runs each. */
export const HOST_LOGIN_HARNESSES = Object.freeze({ claude: "claude-agent", chatgpt: "codex", [GO_HOST_LOGIN]: GO_HARNESS } as const);
export type HostLoginProvider = keyof typeof HOST_LOGIN_HARNESSES;
export const HOST_LOGIN_PROVIDERS = Object.freeze(Object.keys(HOST_LOGIN_HARNESSES)) as readonly HostLoginProvider[];
const isProvider = (value: unknown): value is HostLoginProvider => (HOST_LOGIN_PROVIDERS as readonly unknown[]).includes(value);
const GO_NAMES = Object.keys(GO_MODELS).map((id) => `${GO_PROVIDER}/${id}`);
/** What each provider's login and models are called in a refusal's words. */
const LOGIN_WORDS = Object.freeze({
  claude: { login: "Claude", models: "Anthropic's own Claude models (anthropic/claude-...)", own: "Anthropic's own Claude model", name: "an anthropic/claude-... model" },
  chatgpt: { login: "ChatGPT", models: "a ChatGPT plan's models (chatgpt/<model-id>)", own: "a ChatGPT plan's (chatgpt/<model-id>)", name: "a chatgpt/<model-id> model" },
  [GO_HOST_LOGIN]: { login: "OpenCode Go", models: `an OpenCode Go plan's models (${GO_NAMES.join(", ")})`, own: "one of an OpenCode Go plan's (opencode-go/<model-id>)", name: `one of ${GO_NAMES.join(", ")}` },
});
/** chatgpt-plan.ts PLAN_PROVIDER, kept here for isObject's reason. */
const CHATGPT_MODELS = "chatgpt";
/** A model id as OpenAI names one: it goes to OpenAI as it is. */
const CHATGPT_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** A connection id: opaque to AgentRun, a UUID or a host's own id. */
/** A host's connection id, as a run (`connection_id`) and the sealed login kept for it (model-login-store.ts) name it. */
export const CONNECTION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const ACCESS_KEYS = ["kind", "provider", "connection_id", "generation"] as const;

/** The settings row that keeps the worker key a run's claim asked for its login with (model-login-claim.ts). It goes with
 *  the run's content. */
export const modelLoginKeyOf = (runId: string): string => `model-login-key.${runId}`;

/** A run's model access as its launch keeps it. */
export interface ModelAccess {
  readonly kind: typeof HOST_LOGIN;
  readonly provider: HostLoginProvider;
  /** The host's connection, opaque here. */
  readonly connectionId: string;
  /** The generation the host holds the connection at: a later one replaces it, and the host refuses an earlier one. */
  readonly generation: number;
  /** Set by the server that took the start, never by its body: it held a login's CLI to its provider (AGENTRUN_LOGIN_EGRESS
   *  `required`), so whichever runner claims the run does too, its own setting off or not (login-egress.ts). */
  readonly egress?: "required";
}

/** The typed codes of a refusal, each a field issue's `code`. */
export const MODEL_ACCESS_CODES = {
  shape: "model_access_invalid",
  serverToken: "model_access_server_token",
  noHost: "model_login_unsupported",
  isolation: "model_login_isolation",
  modelKey: "model_access_model_key",
  harness: "model_access_harness",
  model: "model_access_model",
  mode: "model_access_mode",
  learning: "model_access_learning",
  subagents: "model_access_subagents",
  paidTool: "model_access_paid_tool",
  noSource: "model_login_unavailable",
  egress: "model_login_egress",
  // A message's move to a model key, or to a newer sign-in of the run's connection (model-access-move.ts).
  moveKey: "model_access_key_missing",
  moveTurn: "model_access_turn",
  moveModel: "model_access_key_model",
  moveNoLogin: "model_access_no_login",
  moveConnection: "model_access_connection",
  moveGeneration: "model_access_generation",
  moved: "model_access_moved",
} as const;

/** Why a turn on its host's login got no token (runner/host-model-login.ts, learning-judge.ts modelLoginOf), or was
 *  refused on one it got: each a claim's typed refusal (failure `harness_signin`), its code the first words of its message. Never a fall to a key,
 *  never a retry later on none. */
export const MODEL_LOGIN_FAILURES = {
  /** The server has no launch hook to ask, or its row can't be read. */
  noHost: "model_login_no_host",
  /** The host does not know the `model_login` kind (it answered `unknown_kind`): an earlier host. */
  hostUnsupported: "model_login_host_unsupported",
  /** The host refused, under a code of its own (`host`). */
  refused: "model_login_refused",
  /** No answer in time, an answer not in its shape, or one the server did not seal for this ask. */
  unanswered: "model_login_unanswered",
  /** The envelope does not open for this run's ask: sealed for another run, claim, turn, connection, generation or key,
   *  or changed on its way. */
  unopened: "model_login_unopened",
  /** The answer's expiry has passed, or comes too soon to start on. */
  expired: "model_login_expired",
  /** The answer's expiry is further off than a login of this provider may last (runner/host-model-login.ts). */
  expiryTooFar: "model_login_expiry_too_far",
  /** The host answered with the very token the provider refused, or the provider refused the new one, too. */
  tokenRefused: "model_login_token_refused",
  /** A limit of the login's plan is reached: the run's `pending` names it and when it resets. */
  planLimit: "model_login_plan_limit",
  /** The provider answered 403: the login may not make the request, or its plan does not include the model. The answer
   *  does not say which. */
  forbidden: "model_login_forbidden",
  /** The provider answered 404 for the model: no such model, or none this login has. */
  modelUnavailable: "model_login_model_unavailable",
  /** What opened is not a token in its shape. */
  malformed: "model_login_malformed",
  /** The runner was asked for a run that is not on its host's login, or with a key not in its shape, or for a claim
   *  that names no turn. */
  notOnRun: "model_login_not_on_run",
  askInvalid: "model_login_ask_invalid",
  noTurn: "model_login_no_turn",
} as const;

/** Whether a turn's error is one of a host's login (MODEL_LOGIN_FAILURES, its first word): this server's own words, which
 *  the run's error keeps at its start and whose cause is `harness_signin`, mid-turn as before its CLI starts. */
export const endedOnModelLogin = (error: string | undefined): boolean => error !== undefined && Object.values(MODEL_LOGIN_FAILURES).some((code) => error.startsWith(`${code}: `));

/** Whether a turn's error is the held network's of its login's CLI (the adapter's EgressRefused): kept at the start of
 *  the run's error too, but no sign-in's fault, so its cause is the harness's. */
export const endedOnLoginEgress = (error: string): boolean => error.startsWith(`${MODEL_ACCESS_CODES.egress}: `);

/** The failures a person mends on the same connection, by waiting or by signing in again, and that only a turn under way
 *  can end on: the turn ends and the run stands as at a person's stop, so a message goes on with it. Every other one fails
 *  the run. An expired answer is among those: it refuses a claim before its turn takes its message, so a run left standing
 *  would be claimed for that message again at once. */
export const MODEL_LOGIN_STOPS: readonly string[] = [MODEL_LOGIN_FAILURES.planLimit, MODEL_LOGIN_FAILURES.tokenRefused];

/** The code of a turn's error, or of the summary of the end it gave its run, that leaves the run standing (MODEL_LOGIN_STOPS). */
export const modelLoginStop = (error: string | null | undefined): string | undefined => MODEL_LOGIN_STOPS.find((code) => error?.startsWith(`${code}: `));

/** The model access `value` names (a create body's, snake_case), or undefined where it is not one. */
export function modelAccessOf(value: unknown): ModelAccess | undefined {
  if (!isObject(value) || Object.keys(value).some((key) => !(ACCESS_KEYS as readonly string[]).includes(key))) return undefined;
  const { kind, provider, connection_id: id, generation } = value;
  if (kind !== HOST_LOGIN || !isProvider(provider)) return undefined;
  if (typeof id !== "string" || !CONNECTION_ID.test(id)) return undefined;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) return undefined;
  return { kind, provider, connectionId: id, generation };
}

/** `access` as a launch body keeps it. A build before `egress` can't read a launch that holds one, so it fails the claim
 *  and never runs the CLI on its open network. */
export const modelAccessBody = (access: ModelAccess): Json => ({ kind: access.kind, provider: access.provider, connection_id: access.connectionId, generation: access.generation, ...(access.egress ? { egress: access.egress } : {}) });

/** The model access a launch body keeps (modelAccessBody), or undefined where it is not one. */
export function keptModelAccessOf(value: unknown): ModelAccess | undefined {
  if (!isObject(value) || value.egress === undefined) return modelAccessOf(value);
  const { egress, ...named } = value;
  const access = modelAccessOf(named);
  return access && egress === "required" ? { ...access, egress } : undefined;
}

const issue = (code: string, message: string, reason = "not_allowed", fix?: string): InputIssue => ({ field: MODEL_ACCESS_FIELD, reason, code, message, ...(fix ? { fix } : {}) });

/** The refusal where `why`: a run on its host's login would share its user with other runs. */
export const isolationIssue = (why: string): InputIssue => issue(MODEL_ACCESS_CODES.isolation, `model_access needs each run to run as a user of its own (run isolation uid), so no other run reads its login, and ${why}.`, "not_allowed", "Remove model_access, or start the run on a server where capabilities.features.model_login is true.");

/** What this server lacks to take a run on its host's login: its host (a launch hook) and a user of its own per run. */
export type ModelLoginHost = { readonly launchHook: boolean; readonly isolation: "uid" | "process" };

/** Whether this server takes `model_access` (capabilities.features.model_login). */
export const modelLoginServed = (host: ModelLoginHost): boolean => host.launchHook && host.isolation === "uid";

/** What is wrong with a create body's `model_access` (`body`, its fields as sent) on `host`, each as a field issue: its
 *  shape, the server, and the body's own fields that would run it another way. Empty for a body without it. */
export function modelAccessBodyIssues(body: Record<string, unknown>, host: ModelLoginHost): InputIssue[] {
  const value = body[MODEL_ACCESS_FIELD];
  if (value === undefined) return [];
  if (!modelAccessOf(value)) {
    return [issue(MODEL_ACCESS_CODES.shape, `model_access is { "kind": "${HOST_LOGIN}", "provider": ${HOST_LOGIN_PROVIDERS.map((one) => `"${one}"`).join(" or ")}, "connection_id": "<the host's connection id: 1 to 128 letters, digits, '.', '_', ':' or '-'>", "generation": <a whole number from 0> }.`, "wrong_type")];
  }
  const out: InputIssue[] = [];
  if (!host.launchHook) out.push(issue(MODEL_ACCESS_CODES.noHost, "model_access runs the run on a model login its host supplies, and this server has no host to supply one (no launch hook: AGENTRUN_LAUNCH_HOOK_URL and AGENTRUN_LAUNCH_HOOK_SECRET).", "not_allowed", "Remove model_access, or start the run on a server where capabilities.features.model_login is true."));
  if (host.isolation !== "uid") out.push(isolationIssue("this server runs every run as one user"));
  const modes = (["pane", "hold", "hold_minutes", "media_program", "trigger_firing"] as const).filter((field) => body[field] !== undefined);
  for (const field of modes) out.push(issue(MODEL_ACCESS_CODES.mode, `A run on its host's model login runs as one agent's run on the runner, so it takes no ${field}.`, "not_allowed", `Remove ${field}, or model_access.`));
  if (body.learning !== undefined) out.push(issue(MODEL_ACCESS_CODES.learning, "A run on its host's model login never learns: learning spends model requests on a key, never on the login.", "not_allowed", "Remove learning, or model_access."));
  if (isObject(body.subagents) && body.subagents.enabled !== false) out.push(issue(MODEL_ACCESS_CODES.subagents, "A run on its host's model login starts no sub-agents.", "not_allowed", 'Send subagents {"enabled": false}, or none.'));
  return out;
}

/** What a run's launch, as its start prepared it, must not be to run on its host's login. */
export interface ModelAccessRun {
  /** Whose login it is (absent: `claude`). */
  readonly provider?: HostLoginProvider;
  readonly kind: string;
  readonly harness: string;
  readonly model?: { readonly provider: string; readonly modelId: string } | undefined;
  /** The run hands a model key of its own (`model_key`). */
  readonly ownModelKey?: boolean;
  /** Another way of running than one agent's run on the runner, named (a native run, a trigger's, a learned workflow's). */
  readonly mode?: string | undefined;
  readonly learns?: boolean;
  readonly tools?: readonly string[];
}

/** The tool that spends on a key of the server's whatever the run's login, refused by name. */
const PAID_TOOLS = ["fal"] as const;
/** A start's readiness blocker the host's login answers (server.ts runnable): its model's, for want of a key or a
 *  route this server holds (runnable.ts Blocker.model), which the login replaces. A price a spend cap needs is no key,
 *  and stays a blocker. */
export const hostLoginAnswers = (blocker: { readonly model?: true; readonly unpriced?: true }): boolean => blocker.model === true && blocker.unpriced !== true;

/** The model a run of `model` on its host's Claude login runs: Anthropic's own Claude model, its id as Anthropic names it
 *  (dots as dashes). One the gateway names (`agent-model/<id>`, or `agent-model/anthropic/<id>`) whose id is a Claude
 *  model is pinned to Anthropic's own, so its requests never go to the gateway; any other is undefined. */
export function hostLoginModel(model: { readonly provider: string; readonly modelId: string } | undefined, gatewayProvider?: string): { provider: "anthropic"; modelId: string } | undefined {
  if (!model) return undefined;
  const gateway = gatewayProvider !== undefined && model.provider === gatewayProvider;
  if (gateway && model.modelId.includes("/") && !model.modelId.startsWith("anthropic/")) return undefined;
  const id = model.provider === "anthropic" ? model.modelId : gateway ? model.modelId.slice(model.modelId.lastIndexOf("/") + 1) : undefined;
  if (id === undefined) return undefined;
  const own = id.replaceAll(".", "-");
  return /^claude-[a-z0-9-]+$/.test(own) ? { provider: "anthropic", modelId: own } : undefined;
}

/** The model a run of `model` on its host's ChatGPT login runs: a ChatGPT plan's (`chatgpt/<model-id>`), as it is named.
 *  Any other, OpenAI's own and a gateway's included, is undefined: the reference says who is billed, so no other is ever
 *  read as one. */
const hostPlanModel = (model: { readonly provider: string; readonly modelId: string } | undefined): { provider: string; modelId: string } | undefined =>
  model?.provider === CHATGPT_MODELS && CHATGPT_MODEL_ID.test(model.modelId) ? { provider: model.provider, modelId: model.modelId } : undefined;

/** The model a run of `model` on its host's OpenCode Go login runs: one of the plan's this server lists
 *  (opencode-go.ts GO_MODELS), as it is named; any other is undefined, by hostPlanModel's rule. */
const hostGoModel = (model: { readonly provider: string; readonly modelId: string } | undefined): { provider: string; modelId: string } | undefined =>
  model?.provider === GO_PROVIDER && goServes(model.modelId) ? { provider: model.provider, modelId: model.modelId } : undefined;

/** The model a run of `model` on its host's `provider` login runs, or undefined where the login runs no such model. */
export const hostLoginModelOf = (provider: HostLoginProvider, model: { readonly provider: string; readonly modelId: string } | undefined, gatewayProvider?: string): { provider: string; modelId: string } | undefined =>
  provider === "chatgpt" ? hostPlanModel(model) : provider === GO_HOST_LOGIN ? hostGoModel(model) : hostLoginModel(model, gatewayProvider);

/** The model a revision's `model` names for a run on its host's ChatGPT or OpenCode Go login, read from the reference
 *  alone: this server's own sign-in, keys and gateway choose nothing for it, and a server with none of them takes the run.
 *  A reference with no provider names none. An agent that names no model runs Go's default on an OpenCode Go login, and
 *  none on a ChatGPT one. */
export function planModelNamed(provider: Exclude<HostLoginProvider, "claude">, model: unknown): { provider: string; modelId: string } | undefined {
  if (provider === GO_HOST_LOGIN && model === undefined) return { provider: GO_PROVIDER, modelId: GO_DEFAULT_MODEL };
  const slash = typeof model === "string" ? model.indexOf("/") : -1;
  return slash > 0 ? { provider: (model as string).slice(0, slash), modelId: (model as string).slice(slash + 1) } : undefined;
}

/** What of `run` keeps it from its host's login, each as a field issue at `model_access`; empty where nothing does. */
export function modelAccessRunIssues(run: ModelAccessRun, gatewayProvider: string): InputIssue[] {
  const out: InputIssue[] = [];
  if (run.ownModelKey) out.push(issue(MODEL_ACCESS_CODES.modelKey, "A run on its host's model login takes no model_key: its model requests go on the login alone, never on a key.", "not_allowed", "Remove model_key, or model_access."));
  if (run.kind !== "agentic") out.push(issue(MODEL_ACCESS_CODES.mode, "A workflow run's model nodes go on a key: only an agent's run runs on its host's model login.", "not_allowed", "Remove model_access."));
  if (run.mode !== undefined) out.push(issue(MODEL_ACCESS_CODES.mode, `A ${run.mode} never runs on its host's model login.`, "not_allowed", "Remove model_access."));
  const provider = run.provider ?? "claude";
  const harness = HOST_LOGIN_HARNESSES[provider];
  const words = LOGIN_WORDS[provider];
  if (run.harness !== harness) out.push(issue(MODEL_ACCESS_CODES.harness, `A run on its host's ${words.login} login runs on the ${harness} harness, and this agent's is ${run.harness}.`, "not_allowed", `Remove model_access, or start an agent on ${harness}.`));
  if (run.kind === "agentic" && !hostLoginModelOf(provider, run.model, gatewayProvider)) {
    const named = run.model ? `${run.model.provider}/${run.model.modelId}` : "none";
    out.push(issue(MODEL_ACCESS_CODES.model, `A run on its host's ${words.login} login runs ${words.models}, and this run's model is ${named}.`, "not_allowed", `Name ${words.name} on the agent, or remove model_access.`));
  }
  if (run.learns) out.push(issue(MODEL_ACCESS_CODES.learning, "This agent learns, and learning spends model requests on a key, never on its host's login.", "not_allowed", "Turn learning off for the agent, or remove model_access."));
  for (const tool of PAID_TOOLS) if (run.tools?.includes(tool)) out.push(issue(MODEL_ACCESS_CODES.paidTool, `The ${tool} tool spends on a key of the server's, never on its host's login.`, "not_allowed", `Remove ${tool} from the agent's tools, or model_access.`));
  return out;
}

/** The CLI of a run on its host's login where its network is held (login-egress.ts), in words. */
export const LOGIN_CLI_WORDS: Readonly<Record<HostLoginProvider, string>> = {
  claude: "its Claude CLI only where its network is held to Anthropic alone",
  chatgpt: "its Codex only where its network is held to the run's own model proxy alone",
  [GO_HOST_LOGIN]: "its OpenCode only where its network is held to the run's own model proxy and tools alone",
};

/** What a claim of a run on its host's login knows of itself. */
export interface ModelAccessClaim {
  /** Whose login its launch names (absent: `claude`). */
  readonly provider?: HostLoginProvider;
  readonly isolation: "uid" | "process";
  readonly harness: string;
  /** The run would stay in the runner's own process (an SDK, native, CLI-learning or pane run, or the learning harness). */
  readonly inRunner: boolean;
  readonly personStarted: boolean;
  readonly learns: boolean;
  readonly subagents: boolean;
  readonly model?: { readonly provider: string; readonly modelId: string } | undefined;
  /** The run holds a model key of its own. */
  readonly modelKey: boolean;
  /** This runner can fetch the run's login from its host: its server has a launch hook (its learning_judge row's relay). */
  readonly source: boolean;
  /** Why this runner can't hold the CLI's network to its provider, where it is set to (login-egress.ts). */
  readonly egress?: string | undefined;
}

/** Why a claim of a run on its host's login is refused, in words, or undefined where it may run. Checked in this order, so
 *  the words name the first: a launch outlives the server that wrote it (a hand-edited one, a runner moved since). */
export function claimRefusal(claim: ModelAccessClaim): { readonly code: string; readonly words: string } | undefined {
  const refuse = (code: string, words: string) => ({ code, words: `This run is on a model login its host supplies, and ${words}` });
  if (claim.isolation !== "uid") return refuse(MODEL_ACCESS_CODES.isolation, "this runner runs every run as its own user, where another run could read the login: it runs only where each run is a user of its own.");
  const provider = claim.provider ?? "claude";
  const harness = HOST_LOGIN_HARNESSES[provider];
  if (claim.harness !== harness || claim.inRunner) return refuse(MODEL_ACCESS_CODES.harness, `it runs only as a ${harness} run in a process of its own.`);
  if (!claim.personStarted) return refuse(MODEL_ACCESS_CODES.mode, "a trigger's run or a learned workflow's never runs on it.");
  if (claim.modelKey) return refuse(MODEL_ACCESS_CODES.modelKey, "it holds a model key too: it never runs on a key in the login's place.");
  if (claim.learns) return refuse(MODEL_ACCESS_CODES.learning, "it learns, which spends on a key.");
  if (claim.subagents) return refuse(MODEL_ACCESS_CODES.subagents, "it starts sub-agents.");
  if (!hostLoginModelOf(provider, claim.model)) return refuse(MODEL_ACCESS_CODES.model, `its model is not ${LOGIN_WORDS[provider].own}.`);
  if (claim.egress !== undefined) return refuse(MODEL_ACCESS_CODES.egress, `it runs ${LOGIN_CLI_WORDS[provider]}: ${claim.egress}.`);
  if (!claim.source) return refuse(MODEL_ACCESS_CODES.noSource, "its server has no launch hook to fetch it from.");
  return undefined;
}

const HOST_MODEL_LOGIN = Symbol.for("agentrun.host-model-login");

/** `env` (a claim's model env) carrying `login`, its host's login for the run (none: carrying none), as a symbol: a spread
 *  keeps it, a spawn never sees it (it is no variable), and it holds a reader of the token, never the token. Its own
 *  carrier, apart from this machine's Claude Code login (claude-login.ts withClaudeLogin), so that login's switch never
 *  turns it off, and a run never falls back from one to the other. */
export function withHostModelLogin<T extends object>(env: T, login: ClaudeLoginToken | undefined): T {
  if (login) Object.defineProperty(env, HOST_MODEL_LOGIN, { value: Object.freeze({ ...login }), enumerable: true, configurable: true, writable: false });
  else delete (env as Record<symbol, unknown>)[HOST_MODEL_LOGIN];
  return env;
}

/** The host's login `env` carries for its run, if any (providerFor puts the run's requests on it). */
export function hostModelLoginOf(env: object): ClaudeLoginToken | undefined {
  const login = (env as Record<symbol, unknown>)[HOST_MODEL_LOGIN];
  return login !== undefined && typeof (login as { token?: unknown }).token === "function" ? (login as ClaudeLoginToken) : undefined;
}
