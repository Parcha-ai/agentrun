// Decision providers: the models a workflow's judge, pick, sift, route and ask nodes ask, through the DSL's `runJudge`.
// A hosted Jev route chooses the operator or per-run gateway account for decisions. Guards always use the operator.
// When unset, TypeSafe, OpenRouter and a gateway on the run's model key are tried in configuration order.
// The keys a run gets (decisionKeysFor): its workflow's decision providers' keys, Parallel's where one of its web tools
// resolves to Parallel and TypeSafe's where its web tools run Jev (tool-plane.ts handsParallel, handsJevWeb), and no
// other. The runner's claim reads them from the store and lays them on the claim's own environment
// (runner/claim-secrets.ts claimSecrets), the `ToolHost.env` its tools and providers read (parallelKeyOf,
// decisionProvidersIn, web-run.ts jevWebOf), a fresh object per claim, so no run sees another's. The run's shell is
// never given it (workspace/hands.ts shellEnv is fixed; the one variable set a command is handed beside it is the run's
// operator GitHub token, runner/operator-github.ts, never a decision key). On the OpenRouter route the Jev key is also the model
// gateway's key, which the claim holds for its model nodes.
import { pathToFileURL } from "node:url";
import { httpsBase } from "@parcha/agentrun-computer";
import { PARALLEL_MODES } from "@parcha/agentrun-decisions";
import { type DecisionProvider, DecisionProviderError } from "@parcha/agentrun-dsl";
import { openRouterApp } from "@parcha/agentrun-kernel/host";
import { JEV_MODEL } from "@parcha/agentrun-web";
import { pageGuardFrom, WEB_JEV_OFF_ENV, webJevOff, asksJevOfResults } from "./env-switch.js";
import { FAUX_ENV } from "./model.js";
import { keyNeeded } from "./key-words.js";
import { gatewayDecision, HOSTED_JEV_MODELS, hostedJev, hostedModelsOnly, jevGatewayBase } from "./jev-operator.js";
export { JEV_GATEWAY_PATH, jevGatewayBase } from "./jev-operator.js";

export const JEV_KEY_ENV = "TYPESAFE_API_KEY";
/** TypeSafe's base in `env`: TYPESAFE_BASE_URL, else TypeSafe's own, held to the rule for a URL a key goes to
 *  (httpsBase), which throws in words naming the variable and the URL's origin alone. A run's Jev provider and the key's
 *  check (key-check.ts) both send TYPESAFE_API_KEY to it, so the key goes where it was checked. */
export const typesafeBase = (env: NodeJS.ProcessEnv) => httpsBase(env.TYPESAFE_BASE_URL?.trim() || "https://api.typesafe.ai", "TYPESAFE_BASE_URL");
export const JEV_OPENROUTER_KEY_ENV = "OPENROUTER_API_KEY";
export const PARALLEL_KEY_ENV = "PARALLEL_API_KEY";
/** The provider a decision node that names none is answered by. */
export const DEFAULT_DECISION_PROVIDER = "jev";
/** The adapter a workflow's typed questions run through. */
export const DECISION_ADAPTER = "runJudge";
/** Under --faux only: a module whose default export is the fetch Jev's runner sends through, in place of TypeSafe's
 *  API (the tests' fake). */
export const FAUX_JEV_ENV = "AGENTRUN_SERVE_FAUX_JEV";
/** Under --faux only: a module whose default export is the fetch the Parallel provider sends through, in place of
 *  Parallel's API (the tests' fake). */
export const FAUX_PARALLEL_ENV = "AGENTRUN_SERVE_FAUX_PARALLEL";
/** Under `faux` only (startServe's `fauxOpenrouter`): a module whose default export is the fetch the OpenRouter decisions
 *  provider sends through, in place of OpenRouter's System One API (`@parcha/agentrun-decisions/testing/faux-system-one`
 *  is one). */
export const FAUX_OPENROUTER_ENV = "AGENTRUN_SERVE_FAUX_OPENROUTER";

/** One decision provider as capabilities lists it: whether this server runs it, when not why, what to know when it
 *  runs in a way the operator should hear of, and the models a node may name on it here (`models`, where it runs and
 *  some are known: openrouter's are laid on at each answer, from the catalog the server last read). */
/** `closed`: true, beside `models`, when they are the only models the provider takes here; absent where they are
 *  suggestions. */
export type DecisionOffer = { id: "jev" | "parallel" | "openrouter"; available: boolean; reason?: string; note?: string; route?: ParallelRoute; models?: string[]; closed?: boolean };
/** The models a node may name on Jev by TypeSafe's names: the alias of its latest, the version AgentRun's own web
 *  decisions pin (JEV_MODEL), and the preview alias. A hosted route has its own closed list (HOSTED_JEV_MODELS). */
export const JEV_MODELS: readonly string[] = ["jev-latest", JEV_MODEL, "jev-preview"];
/** The models a node may name on Parallel, one a mode, on either route: the only ones it takes. */
export const PARALLEL_MODELS: readonly string[] = PARALLEL_MODES.map((mode) => `parallel-${mode}`);
/** Where a node naming `parallel` is answered: Parallel's own API, or Parallel's model through OpenRouter. */
export type ParallelRoute = "parallel" | "openrouter";
/** Parallel's model on OpenRouter, the route a server with no Parallel key and an OpenRouter one takes. */
export const PARALLEL_ON_OPENROUTER = "parallel/decisions-fast";

/** The route `parallel` runs on here: Parallel's own key first, else the OpenRouter key Jev's OpenRouter route reads. */
export const parallelRoute = (env: NodeJS.ProcessEnv): ParallelRoute | undefined => (isSet(env[PARALLEL_KEY_ENV]) ? "parallel" : openRouterKeyEnv(env) ? "openrouter" : undefined);

const isSet = (value: string | undefined) => typeof value === "string" && value.trim() !== "";

/** The model gateway's key (model.ts), Jev's on the OpenRouter route when that gateway is OpenRouter. */
export const JEV_GATEWAY_KEY_ENV = "AGENT_MODEL_API_KEY";

/** AgentRun's OpenRouter app attribution for a Decisions provider on OpenRouter (the kernel's one helper names the app), or
 *  none where AGENTRUN_OPENROUTER_ATTRIBUTION=off. */
const appOf = (env: NodeJS.ProcessEnv): { app?: { url: string; title: string; categories: string } } => {
  const app = openRouterApp(env);
  return app ? { app: { ...app } } : {};
};

/** The variable Jev's OpenRouter key is in: OPENROUTER_API_KEY, else the model gateway's key when AGENT_MODEL_BASE_URL's
 *  host is exactly openrouter.ai. Jev sends it to openrouter.ai, so another host's key never goes there. */
function openRouterKeyEnv(env: NodeJS.ProcessEnv): string | undefined {
  if (isSet(env[JEV_OPENROUTER_KEY_ENV])) return JEV_OPENROUTER_KEY_ENV;
  const onOpenRouter = URL.parse(env.AGENT_MODEL_BASE_URL ?? "")?.hostname === "openrouter.ai";
  return onOpenRouter && isSet(env[JEV_GATEWAY_KEY_ENV]) ? JEV_GATEWAY_KEY_ENV : undefined;
}

/** The key Jev runs on here and its route: TypeSafe's API when its key is set, else OpenRouter's System One when an
 *  OpenRouter key is (openRouterKeyEnv). A key the server holds; the gateway route (jevGatewayBase) holds none. */
export function jevKey(env: NodeJS.ProcessEnv): { route: "typesafe" | "openrouter"; key: string } | undefined {
  if (hostedJev(env)) return undefined;
  if (isSet(env[JEV_KEY_ENV])) return { route: "typesafe", key: env[JEV_KEY_ENV]! };
  const name = openRouterKeyEnv(env);
  return name ? { route: "openrouter", key: env[name]! } : undefined;
}

/** Hosted configuration takes precedence over every saved key. */
export function jevRoute(env: NodeJS.ProcessEnv) {
  const hosted = hostedJev(env);
  if (hosted) return hosted.route === "unavailable" ? undefined : hosted.route === "run_gateway" ? "gateway" : "operator_gateway";
  return jevKey(env)?.route ?? (jevGatewayBase(env) ? "gateway" : undefined);
}

/** For a run on a model login its host supplies (model-access.ts): whether its web tools would spend a model on a key of
 *  the server's (`env`, the server's), read from the sources the run's web would use (web-run.ts jevWebOf and
 *  hostedGuard). Jev's page checks and ranking on the operator's route, or the page check on its operator key beside the
 *  run's gateway route, spend the operator's key; on TypeSafe's key the server holds, that key. On the gateway route
 *  with no operator key Jev spends only a run's own model key, which such a run holds none of; an OpenRouter key never
 *  runs the web's Jev; an unavailable route sends nothing. None while Jev is off for web tools, on the server or in the
 *  run's plane (`jevOff`): Jev then ranks and picks nothing, and the safety check, which runs for every run on the
 *  server's key and is billed to none, keeps no run from its host's login (claim-secrets.ts keeps that key from it). */
export function webModelSpends(env: NodeJS.ProcessEnv, jevOff: boolean): boolean {
  if (jevOff || webJevOff(env)) return false;
  const hosted = hostedJev(env);
  if (hosted) return hosted.route !== "unavailable" && (hosted.provider !== undefined || hosted.guard !== undefined);
  return handedKeyOf(env, JEV_KEY_ENV) !== undefined;
}

/** Where the server's own check goes under `env`, where `asked` of it at all. */
function checkRoute(env: NodeJS.ProcessEnv, asked: boolean) {
  const hosted = hostedJev(env);
  const available = hosted ? Boolean(hosted.guard) : isSet(env[JEV_KEY_ENV]);
  return !asked || !available ? "unavailable" : hosted ? "operator_gateway" : "direct";
}

export function pageGuardStatus(env: NodeJS.ProcessEnv) {
  const { mode } = pageGuardFrom(env);
  return { mode, route: checkRoute(env, !(webJevOff(env) && mode === "off")) } as const;
}

/** What judges an MCP result's injection under `env` (GET /capabilities' result_guard.injection): the result guard's own
 *  judge, whatever the page guard's mode. */
export const resultInjectionRoute = (env: NodeJS.ProcessEnv) => checkRoute(env, asksJevOfResults(env));

/** Where a claim's environment holds the run's own model key for Jev on the gateway route: a reader, asked at each
 *  request, never the key itself (claim-secrets.ts layJevRunKey lays it). A symbol, so no spawn, no JSON and no list of
 *  the environment's variables carries it, as the ChatGPT sign-in's reader (chatgpt-plan.ts withPlan). */
export const JEV_RUN_KEY = Symbol.for("agentrun.jev.run-key");
/** The run's own model key now, or undefined where it holds none (before a message hands one, after its turn's end). */
export type RunKeyReader = () => string | undefined;

/** `env` with `read`, the run's own model key, for Jev on the gateway route (JEV_RUN_KEY). */
export function withJevRunKey<E extends NodeJS.ProcessEnv>(env: E, read: RunKeyReader): E {
  Object.defineProperty(env, JEV_RUN_KEY, { value: read, enumerable: true, configurable: true, writable: true });
  return env;
}

/** The run's own model key reader `env` holds for Jev on the gateway route, if any. */
export const jevRunKeyOf = (env: NodeJS.ProcessEnv): RunKeyReader | undefined => {
  const read = (env as Record<symbol, unknown>)[JEV_RUN_KEY];
  return typeof read === "function" ? (read as RunKeyReader) : undefined;
};

/** Why Jev does not answer a run on the gateway route: it holds no model key of its own, and the server's key never pays. */
export const jevNoRunKey = `Jev runs on this server through the model gateway at AGENT_MODEL_BASE_URL, on each run's own model key (model_key), and this run holds none: its judge, pick, sift, route and ask nodes are not asked, and no key of the server's is sent in its place. Send model_key with the run, or set ${JEV_KEY_ENV} where the server starts.`;

/** The note on the gateway route: where Jev's requests go, on whose key, and how to use TypeSafe's API instead. */
export const jevGatewayRouteNote = (env: NodeJS.ProcessEnv) => `Jev runs through the model gateway's TypeSafe route (${jevGatewayBase(env)}), on each run's own model key (model_key), and is billed on that key; a run with no model key of its own gets no Jev. Set ${JEV_KEY_ENV} to use TypeSafe's API directly.`;

/** Why Jev stops for a run on the gateway route whose own model key has no budget left there: the gateway's budget refusal,
 *  and no other key is tried. */
export const jevRunKeyBudgetSpent = `Jev runs on this server through the model gateway at AGENT_MODEL_BASE_URL, on this run's own model key (model_key), and the gateway refused it: that key has no budget left. Its judge, pick, sift, route and ask nodes are not asked again, and no other key is tried in its place. Raise the key's budget, or send the run a model key with budget left.`;

/** A stand-in key for gatewayJevProvider's shape, never a key and never sent. */
const JEV_SHAPE_PROBE = "agentrun-jev-shape-probe";

export type JevFactory = (options: { apiKey?: string; baseURL?: string; fetch?: typeof fetch; longContext?: boolean }) => DecisionProvider;

/** Jev on the gateway route: TypeSafe's API at `base` (jevGatewayBase), each request on the run's own model key as `read`
 *  gives it then, so a message's new key is the next request's. With no key it refuses in words (jevNoRunKey) and sends
 *  nothing: never a key of the server's in its place. When the gateway refuses the key for its spent budget, the decision
 *  fails in words (jevRunKeyBudgetSpent, payment_required) and nothing else is sent, on that key or any other. No
 *  long-context header: the gateway's pass-through sends its own headers alone, so a state past Jev's default context is
 *  cut to fit, as on OpenRouter. `make`: Jev's provider (@parcha/agentrun-jev jevProvider). */
export function gatewayJevProvider(make: JevFactory, base: string, read: RunKeyReader | undefined, fetcher?: typeof fetch): DecisionProvider {
  const on = (apiKey: string, send?: typeof fetch) => make({ apiKey, baseURL: base, longContext: false, ...(send ? { fetch: send } : fetcher ? { fetch: fetcher } : {}) });
  // Its id, needs and capabilities, which no request reads: TypeSafe's own (its key's name pins Jev's model, web's
  // pinnedModel). Built on a stand-in that is never sent: shape.decide is never called.
  const shape = on(JEV_SHAPE_PROBE);
  return {
    ...shape,
    async decide(request, ctx) {
      const key = read?.();
      if (typeof key !== "string" || key.trim() === "") throw new DecisionProviderError("configuration", jevNoRunKey, { unsent: true });
      return gatewayDecision(fetcher ?? fetch, jevRunKeyBudgetSpent, send => on(key, send).decide(request, ctx));
    },
  };
}

/** The keys the server hands a workflow run's process, by name: Jev's, as TYPESAFE_API_KEY or, on the OpenRouter route,
 *  as OPENROUTER_API_KEY whichever variable holds it; an OpenRouter key (openRouterKeyEnv) as OPENROUTER_API_KEY for
 *  OpenRouter's Decisions models, on either Jev route; and Parallel's. */
export function decisionKeysOf(env: NodeJS.ProcessEnv): Record<string, string> {
  const jev = jevKey(env);
  const openrouter = openRouterKeyEnv(env);
  return {
    ...(jev ? { [jev.route === "typesafe" ? JEV_KEY_ENV : JEV_OPENROUTER_KEY_ENV]: jev.key } : {}),
    ...(openrouter ? { [JEV_OPENROUTER_KEY_ENV]: env[openrouter]! } : {}),
    ...(isSet(env[PARALLEL_KEY_ENV]) ? { [PARALLEL_KEY_ENV]: env[PARALLEL_KEY_ENV]! } : {}),
  };
}

/** What a run's decision keys are for: the providers of its workflow's typed questions (providersNamed), whether one
 *  of its web tools resolves to Parallel (tool-plane.ts' handsParallel), whose client reads Parallel's key (web-run.ts
 *  webOf), and whether one of them runs with Jev ranking its results (web-run.ts handsJevWeb), on TypeSafe's key. */
export type DecisionNeeds = { providers: readonly string[]; parallelWeb: boolean; jevWeb?: boolean };

/** What capabilities' why says of Jev on `tool` under the server's `env`: on, on TypeSafe's route or the gateway's, naming what the tool
 *  sends TypeSafe (a search: its objective and each result's URL, title, snippet and published date; a fetch given an objective: the
 *  page's text and the objective); ranking and picking off by AGENTRUN_WEB_JEV_OFF, naming the check that still runs; off with only an OpenRouter key (the web decider runs
 *  on TypeSafe's route alone). Nothing with no Jev key at all. */
export function jevWebWhy(env: NodeJS.ProcessEnv, tool: "web_search" | "web_fetch" | "browser" = "web_search"): string | undefined {
  const status = pageGuardStatus(env);
  const guards = status.mode !== "off" && status.route !== "unavailable";
  const off = webJevOff(env);
  if (off && !guards) return `Jev off (${WEB_JEV_OFF_ENV})`;
  const route = jevRoute(env);
  if (tool === "browser") {
    return guards ? `Each browser read or snapshot can send its URL and up to four windows of 16,000 characters each (64,000 total) of redacted content to TypeSafe for Jev (${JEV_MODEL}) at the operator's expense${status.route === "operator_gateway" ? " through the model gateway" : ""}. The same check applies to text and JSON results from run scripts only in gate mode.` : undefined;
  }
  const guard = status.mode === "gate"
    ? `Jev (${JEV_MODEL}) checks the URL, title and returned text and links or selected chunks in windows of up to 16,000 characters with TypeSafe at the operator's expense`
    : `Jev (${JEV_MODEL}) checks the URL and first 16,000 characters of each page read with TypeSafe at the operator's expense`;
  if (off) return `Jev ranking and picking off (${WEB_JEV_OFF_ENV}); ${guard}`;
  const plain = guards ? guard : "a fetch without an objective sends TypeSafe nothing";
  if (hostedJev(env)) {
    const payment = route === "operator_gateway" ? "the operator" : "the run's own model key when present";
    const ranking = tool === "web_search" ? "ranks search results, sending the objective or query and each result’s URL, title, snippet and date" : "selects passages by sending the page's text and the objective";
    const judged = guards && tool === "web_fetch" ? guard + " through the model gateway" : "";
    return [route ? `Jev (${JEV_MODEL}) ${ranking} to TypeSafe through the model gateway, billed to ${payment}` : "", judged].filter(Boolean).join(". ") || undefined;
  }
  if (route === "typesafe") {
    return tool === "web_search"
      ? `Jev (${JEV_MODEL}) ranks results against the objective, or the query when none is given; each search sends that and each result's URL, title, snippet and published date to TypeSafe, billed per request on the server's TypeSafe key`
      : `a fetch given an objective sends the page's text and the objective to TypeSafe for Jev (${JEV_MODEL}) to pick its chunks, billed per request on the server's TypeSafe key; ${plain}`;
  }
  if (route === "gateway") {
    return tool === "web_search"
      ? `Jev (${JEV_MODEL}) ranks results against the objective, or the query when none is given; each search sends that and each result's URL, title, snippet and published date to TypeSafe through the model gateway, billed per request on the run's own model key; a run with no model key of its own gets its results unranked`
      : `a fetch given an objective sends the page's text and the objective to TypeSafe through the model gateway for Jev (${JEV_MODEL}) to pick its chunks, billed per request on the run's own model key; ${plain}; a run with no model key of its own sends TypeSafe nothing`;
  }
  return route === "openrouter" ? "Jev off: no TypeSafe key" : undefined;
}

/** The decision keys the server hands a run's process for `needs`, of those it holds (decisionKeysOf): Jev's by its route
 *  (TypeSafe's, or OpenRouter's), OpenRouter's for an OpenRouter decision node, Parallel's for a Parallel one or for a
 *  web tool that resolves to Parallel, TypeSafe's for web tools Jev ranks (`jevWeb`; on TypeSafe's route only). None
 *  else: a run with no decision node, no web tool on Parallel and no web tool Jev ranks gets no descriptor at all. */
export function decisionKeysFor(env: NodeJS.ProcessEnv, needs: DecisionNeeds): Record<string, string> {
  const names = new Set<string>();
  for (const id of needs.providers) {
    const route = id === DEFAULT_DECISION_PROVIDER ? jevRoute(env) : undefined;
    // The gateway route lays no key: it runs on the run's own model key (layJevRunKey), never one the server holds.
    if (route === "typesafe" || route === "openrouter") names.add(route === "typesafe" ? JEV_KEY_ENV : JEV_OPENROUTER_KEY_ENV);
    if (id === "openrouter") names.add(JEV_OPENROUTER_KEY_ENV);
    if (id === "parallel") { const route = parallelRoute(env); if (route) names.add(route === "parallel" ? PARALLEL_KEY_ENV : JEV_OPENROUTER_KEY_ENV); }
  }
  if (needs.parallelWeb) names.add(PARALLEL_KEY_ENV);
  if (needs.jevWeb && jevRoute(env) === "typesafe") names.add(JEV_KEY_ENV);
  return Object.fromEntries(Object.entries(decisionKeysOf(env)).filter(([name]) => names.has(name)));
}

/** A stand-in for the model gateway's key, never a key: what decisionsUseGatewayKey sets in its place. */
const GATEWAY_KEY_PROBE = "agentrun-gateway-key-probe";

/** Whether decisionKeysFor would lay a key for `needs` from the model gateway's key (JEV_GATEWAY_KEY_ENV), were `env` to
 *  hold one: asked of decisionKeysFor itself with a stand-in in its place, so the answer is this file's rule
 *  (openRouterKeyEnv: no OpenRouter key of its own and AGENT_MODEL_BASE_URL on openrouter.ai, for a provider that reads an
 *  OpenRouter key) and never a copy of it. A claim that lays no model key reads the gateway's only where this holds
 *  (claim-secrets.ts claimSecrets). */
export function decisionsUseGatewayKey(env: NodeJS.ProcessEnv, needs: DecisionNeeds): boolean {
  return Object.values(decisionKeysFor({ ...env, [JEV_GATEWAY_KEY_ENV]: GATEWAY_KEY_PROBE }, needs)).includes(GATEWAY_KEY_PROBE);
}

/** Why Jev does not run here, naming the variable to set. */
export const jevMissing = `A workflow's judge, pick, sift, route and ask nodes need ${keyNeeded([JEV_KEY_ENV])}. Jev also runs through OpenRouter, on ${keyNeeded([JEV_OPENROUTER_KEY_ENV])}, or on ${JEV_GATEWAY_KEY_ENV} with AGENT_MODEL_BASE_URL on openrouter.ai, or through a model gateway with a TypeSafe route (AGENT_MODEL_BASE_URL) on each run's own model key, set where the server starts.`;

/** Why Parallel does not run here, naming the variable to set. */
export const parallelMissing = `A decision node naming the provider "parallel" needs ${keyNeeded([PARALLEL_KEY_ENV])}, or runs on OpenRouter's ${PARALLEL_ON_OPENROUTER} with ${keyNeeded([JEV_OPENROUTER_KEY_ENV])}.`;
/** The note on the OpenRouter route: which model and key, and how to use Parallel's API instead. */
export const parallelNote = (env: NodeJS.ProcessEnv) => `Runs on OpenRouter's ${PARALLEL_ON_OPENROUTER}, on ${openRouterKeyEnv(env)}, the model gateway key on this server, which a run's processes hold in their environment. Its web citations are its evidence, as on Parallel's API; set ${PARALLEL_KEY_ENV} to use Parallel's API directly.`;

/** Why the OpenRouter route is worth a note, naming the variable Jev runs on: its key is also the model gateway's, which
 *  a run's process holds. */
export const jevGatewayNote = (env: NodeJS.ProcessEnv) => `Jev runs on ${openRouterKeyEnv(env)}, the model gateway key on this server, which a run's processes hold in their environment for its model nodes. Set ${JEV_KEY_ENV} to keep the decision key out of them.`;

/** Why OpenRouter's decision models do not run here, naming the variable to set. */
export const openrouterMissing = `A decision node naming the provider "openrouter" needs ${keyNeeded([JEV_OPENROUTER_KEY_ENV])}, or ${JEV_GATEWAY_KEY_ENV} with AGENT_MODEL_BASE_URL on openrouter.ai, set where the server starts.`;

/** What to know of OpenRouter's decision models here: the key they run on, which a run's process holds as the model
 *  gateway's, and that images go only to a model the catalog lists with image input, untested live. */
export const openrouterNote = (env: NodeJS.ProcessEnv) => `Any OpenRouter Decisions model, named by the node's model (required), on ${openRouterKeyEnv(env)}, the model gateway key on this server, which a run's processes hold in their environment. Images are experimental: sent only to a model OpenRouter's catalog lists with image input.`;

const gatewayMissing = "Jev needs a valid AGENTRUN_JEV_ROUTE, the startup model gateway and the operator key for operator_gateway.";
const operatorNote = "Jev runs through the model gateway on the operator account.";
const runNote = "Jev runs through the model gateway on the run's own model key. A run without one cannot ask Jev.";

/** What this server offers of each decision provider. */
export function decisionsOf(env: NodeJS.ProcessEnv): DecisionOffer[] {
  const route = jevRoute(env);
  // Jev's models by TypeSafe's names, on its routes that send them (TypeSafe's, and the gateway's to TypeSafe); OpenRouter
  // names Jev otherwise (~typesafe/...), so none there.
  const jevModels = hostedJev(env) ? { models: [...HOSTED_JEV_MODELS], closed: true } : { models: [...JEV_MODELS] };
  const jev: DecisionOffer = hostedJev(env)
    ? route ? { id: "jev", available: true, ...jevModels, note: route === "operator_gateway" ? operatorNote : runNote }
      : { id: "jev", available: false, reason: gatewayMissing }
    : route === "typesafe" ? { id: "jev", available: true, ...jevModels } : route === "openrouter" ? { id: "jev", available: true, note: jevGatewayNote(env) } : route === "gateway" ? { id: "jev", available: true, note: jevGatewayRouteNote(env), ...jevModels } : { id: "jev", available: false, reason: jevMissing };
  const parallelOn = parallelRoute(env);
  const parallel: DecisionOffer = parallelOn === "parallel" ? { id: "parallel", available: true, route: "parallel", models: [...PARALLEL_MODELS], closed: true } : parallelOn === "openrouter" ? { id: "parallel", available: true, route: "openrouter", note: parallelNote(env), models: [...PARALLEL_MODELS], closed: true } : { id: "parallel", available: false, reason: parallelMissing };
  const openrouter: DecisionOffer = openRouterKeyEnv(env) ? { id: "openrouter", available: true, note: openrouterNote(env) } : { id: "openrouter", available: false, reason: openrouterMissing };
  return [jev, parallel, openrouter];
}

/** Why provider `id` does not run here and the variables that would make it run; undefined when it runs, and no `needs`
 *  for a provider this server does not have at all. */
export function providerMissing(env: NodeJS.ProcessEnv, id: string): { message: string; needs?: string[] } | undefined {
  if (id === DEFAULT_DECISION_PROVIDER) return jevRoute(env) ? undefined : hostedJev(env) ? { message: gatewayMissing } : { message: jevMissing, needs: [JEV_KEY_ENV] };
  if (id === "parallel") return parallelRoute(env) ? undefined : { message: parallelMissing, needs: [PARALLEL_KEY_ENV, JEV_OPENROUTER_KEY_ENV] };
  if (id === "openrouter") return openRouterKeyEnv(env) ? undefined : { message: openrouterMissing, needs: [JEV_OPENROUTER_KEY_ENV] };
  return { message: `This server's decision providers are jev, parallel and openrouter; this workflow also names the provider ${id}.` };
}

/** The providers a workflow's typed questions are answered by (`nodes` from workflowNodes): each decision node's and
 *  `ask` predicate's own, else the default, as is a generative node's `verify`. */
export function providersNamed(nodes: readonly Record<string, unknown>[]): string[] {
  const ids = new Set<string>();
  const add = (at: unknown) => ids.add(typeof (at as { provider?: unknown }).provider === "string" ? ((at as { provider: string }).provider) : DEFAULT_DECISION_PROVIDER);
  for (const node of nodes) {
    if (["judge", "pick", "sift"].includes(node.node as string) || (node.node === "route" && node.valuePath === undefined)) add(node);
    for (const predicate of [node.node === "loop" ? node.until : undefined, node.node === "escalate" ? node.when : undefined]) {
      if ((predicate as { predicate?: unknown } | undefined)?.predicate === "ask") add(predicate);
    }
    if (node.verify) ids.add(DEFAULT_DECISION_PROVIDER);
  }
  return [...ids];
}

/** Each decision a workflow asks that pins its model (`model`), with its node's label and its provider (Jev for one
 *  that names none): what a capped start prices before the run (runnable.ts). */
export function decisionModelsNamed(nodes: readonly Record<string, unknown>[]): { label: string; provider: string; model: string }[] {
  const out: { label: string; provider: string; model: string }[] = [];
  const add = (at: unknown, label: unknown) => {
    const { provider, model } = (at ?? {}) as { provider?: unknown; model?: unknown };
    if (typeof model === "string" && model.trim()) out.push({ label: String(label ?? ""), provider: typeof provider === "string" ? provider : DEFAULT_DECISION_PROVIDER, model });
  };
  for (const node of nodes) {
    if (["judge", "pick", "sift"].includes(node.node as string) || (node.node === "route" && node.valuePath === undefined)) add(node, node.label);
    for (const predicate of [node.node === "loop" ? node.until : undefined, node.node === "escalate" ? node.when : undefined]) {
      if ((predicate as { predicate?: unknown } | undefined)?.predicate === "ask") add(predicate, node.label);
    }
  }
  return out;
}


/** The Parallel key a call's environment holds: in the claim's own environment, where the runner's claim put it
 *  (claim-secrets.ts). Read from the environment the call is given each time, so a claim's key is its own. */
export function parallelKeyOf(env: NodeJS.ProcessEnv): string | undefined {
  return handedKeyOf(env, PARALLEL_KEY_ENV);
}

/** The key in the variable `name`, as a claim holds it: in `env`, the claim's own environment (claim-secrets.ts);
 *  undefined where it holds none. */
export function handedKeyOf(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return isSet(env[name]) ? env[name] : undefined;
}

/** Under --faux only: the fetch the module `env[name]` names, in place of a provider's API (the tests' fake). */
export const fauxFetch = async (env: NodeJS.ProcessEnv, name: string) =>
  env[FAUX_ENV] && env[name] ? ((await import(pathToFileURL(env[name]).href)) as { default: typeof fetch }).default : undefined;


/** In the runner (one process for many runs): a claim's decision providers, built from the decision keys in its own
 *  environment (claim-secrets.ts read them from the store into it), never from a shared pipe or a process-wide cache. On
 *  the gateway route, Jev runs on the run's own model key the claim laid on that environment (jevRunKeyOf), or refuses. */
export async function decisionProvidersIn(env: NodeJS.ProcessEnv): Promise<DecisionRegistry | undefined> {
  return decisionProvidersFrom(decisionKeysOf(env), env);
}

/** The decision providers a run on `env` can actually invoke during compile/replay: identical to `decisionProvidersIn`,
 *  except when Jev is only reachable via the model-gateway pass-through (`jevRoute(env) === "gateway"`) and the run
 *  carries no per-run model key (`!hasRunKey`). In that case gateway Jev rejects every decision node at runtime
 *  (`jevNoRunKey`), so omitting it keeps run-end compilation from authoring dead-on-arrival decision nodes. */
export async function runnableDecisionProvidersIn(env: NodeJS.ProcessEnv, hasRunKey: boolean): Promise<DecisionRegistry | undefined> {
  return decisionProvidersFrom(decisionKeysOf(env), env, hasRunKey);
}

/** A run's decision providers by id, the one a node that names none is asked, and who each one's requests are charged to
 *  (`chargedBy`, by provider id): the account whose key its route sends them on, the name a run's allowance for it is kept
 *  under, so a decision draws that allowance before the pool. */
export type DecisionRegistry = { providers: Record<string, DecisionProvider>; default: string; chargedBy: Record<string, string> };

/** The decision providers on the keys `handed` (by name), with each provider's faux fetch read from `env` under --faux: Jev
 *  (TypeSafe's or OpenRouter's route), Parallel (its own API or OpenRouter), and OpenRouter's Decisions models. Undefined
 *  when `handed` names no provider key. */
async function decisionProvidersFrom(handed: Record<string, string>, env: NodeJS.ProcessEnv, allowGatewayJev = true): Promise<DecisionRegistry | undefined> {
  const providers: Record<string, DecisionProvider> = {};
  const chargedBy: Record<string, string> = {};
  // TypeSafe's SDK reads TYPESAFE_BASE_URL from the process's environment when given no base, and sends the key there:
  // on TypeSafe's route the base is always given, read from `env` by the rule a saved key's check takes it by
  // (typesafeBase), so the key goes where it was checked.
  const hosted = hostedJev(env);
  const jev = hosted ? undefined : handed[JEV_KEY_ENV] !== undefined ? { apiKey: handed[JEV_KEY_ENV], baseURL: typesafeBase(env) } : handed[JEV_OPENROUTER_KEY_ENV] !== undefined ? { provider: "openrouter" as const, apiKey: handed[JEV_OPENROUTER_KEY_ENV] } : undefined;
  if (hosted?.provider) {
    providers.jev = hosted.provider;
    chargedBy.jev = "typesafe";
  } else if (jev) {
    const [{ jevProvider }, faux] = await Promise.all([import("@parcha/agentrun-jev"), fauxFetch(env, FAUX_JEV_ENV)]);
    providers.jev = jevProvider({ ...jev, ...(faux ? { fetch: faux } : {}) });
    chargedBy.jev = "provider" in jev ? "openrouter" : "typesafe";
  } else if (allowGatewayJev && jevRoute(env) === "gateway") {
    // No Jev key handed, and a model gateway: Jev through its TypeSafe route, on the run's own model key alone.
    const [{ jevProvider }, faux] = await Promise.all([import("@parcha/agentrun-jev"), fauxFetch(env, FAUX_JEV_ENV)]);
    const make: JevFactory = hosted ? options => hostedModelsOnly(jevProvider({ ...options, model: JEV_MODEL })) : jevProvider;
    providers.jev = gatewayJevProvider(make, hosted?.base ?? jevGatewayBase(env)!, jevRunKeyOf(env), faux);
    // The vendor behind the gateway's route, as a gateway model's request is held against its vendor.
    chargedBy.jev = "typesafe";
  }
  if (handed[PARALLEL_KEY_ENV] !== undefined) {
    const [{ parallelProvider }, faux] = await Promise.all([import("@parcha/agentrun-decisions"), fauxFetch(env, FAUX_PARALLEL_ENV)]);
    providers.parallel = parallelProvider({ apiKey: handed[PARALLEL_KEY_ENV], ...(faux ? { fetch: faux } : {}) });
    chargedBy.parallel = "parallel";
  } else if (handed[JEV_OPENROUTER_KEY_ENV] !== undefined) {
    // No Parallel key handed: Parallel's model through OpenRouter, on the OpenRouter key (parallelRoute chose it).
    const [{ parallelProvider }, faux] = await Promise.all([import("@parcha/agentrun-decisions"), fauxFetch(env, FAUX_OPENROUTER_ENV)]);
    providers.parallel = parallelProvider({ openrouter: { apiKey: handed[JEV_OPENROUTER_KEY_ENV], ...appOf(env) }, ...(faux ? { fetch: faux } : {}) });
    chargedBy.parallel = "openrouter";
  }
  if (handed[JEV_OPENROUTER_KEY_ENV] !== undefined) {
    const [{ openrouterProvider }, faux] = await Promise.all([import("@parcha/agentrun-decisions"), fauxFetch(env, FAUX_OPENROUTER_ENV)]);
    const openrouter = openrouterProvider({ apiKey: handed[JEV_OPENROUTER_KEY_ENV], ...(faux ? { fetch: faux } : {}), ...appOf(env) });
    providers.openrouter = !hosted ? openrouter : { ...openrouter, async decide(request, ctx) {
      if (/^~?typesafe\/jev(?:-|$)/i.test(request.model?.trim() ?? "")) {
        throw new DecisionProviderError("configuration", "Use the Jev provider on this model gateway.", { unsent: true });
      }
      return openrouter.decide(request, ctx);
    } };
    chargedBy.openrouter = "openrouter";
  }
  return Object.keys(providers).length ? { providers, default: DEFAULT_DECISION_PROVIDER, chargedBy } : undefined;
}
