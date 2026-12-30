// The one table from a harness id to what runs it, and the one place serve learns what a harness is. Every other file asks
// harnessOf for an entry and reads its facts (the adapter's own, AdapterFacts), never the harness's name: what differs
// between claude-agent, codex and opencode is the API their proxy speaks (the wire: provider.ts), their thinking levels,
// their search, their memory and their install, and each adapter states those itself. pi has no adapter: it runs in the
// run's own process, on its own models (model.ts).
//
// A test hands the server a module of entries of its own (HARNESS_TABLE_ENV, startServer's `harnessTable`), merged over
// these by id: what a test stands in for is an entry, never a branch here or anywhere else. The server sets the variable
// from its options alone (model.ts withoutFaux), so an operator's environment never loads a module.
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import type { AdapterFacts, AgentAdapter } from "@parcha/agentrun-kernel";
import type { ModelProxyOptions } from "@parcha/agentrun-kernel/host";
// Types only: serve loads the ACP package by name at run time (acp-package.ts), and a serve without it still runs.
import type { AcpProxy, AcpRecipe } from "@parcha/agentrun-harness-acp";
import { facts as claudeFacts } from "@parcha/agentrun-harness-claude/facts";
import { facts as codexFacts } from "@parcha/agentrun-harness-codex/facts";
import { facts as openCodeFacts } from "./harness-opencode/facts.js";
import { AGY_FACTS, CURSOR_FACTS, GOOSE_FACTS, GROK_FACTS, MUSE_FACTS } from "./adapter-facts.js";
import { agyHidden, agyMissing, agyModel, agyOwnedLook } from "./harness-agy.js";
import { GROK_NO_GATEWAY, grokCard, grokDefault, grokGatewayId, grokHidden, grokMissing, grokModel, grokOffers, grokOwnedLook } from "./harness-grok.js";
import { museHidden, museMissing, museModel, museModels, museOwnedLook, museServed } from "./harness-muse.js";
import { ACP_PACKAGE, acpPackage } from "./acp-package.js";
import { gooseHidden, gooseMissing } from "./harness-goose.js";
import type { OwnerMissing } from "./harness-owned.js";
import { CURSOR_DEFAULT_MODEL, CURSOR_KEY, cursorCardOf, cursorHidden, cursorLimitsOf, cursorMissing } from "./harness-cursor.js";
import type { AdapterNeeds } from "./adapters.js";
import { DEFAULT_HARNESS, HARNESS_ID_PATTERN, type HarnessId, PLAN_HARNESSES, RESERVED_HARNESS_IDS } from "./harness.js";
import { type BakedSeen, HARNESS_INSTALLS, IMAGE_INSTALLS, type HarnessInstallEntry, type HarnessPins } from "./harness-install.js";
import { chooseModel, gatewayClaudeModel, hostModel, MODEL_PROVIDER } from "./model.js";
import { HarnessUnavailable, type ModelChoice, modelOn, openRouterOnly, priceModelFor, providerFor } from "./provider.js";
import { modelWire, routedId, wireOf, WIRES } from "./wires.js";
import type { SkillCheck } from "./skills.js";
import type { RunnerHarness } from "./runner/adapters/index.js";
import { PLAN_PROVIDER, signedIn } from "./chatgpt-plan.js";
import { loadRecipe, resolveRecipe } from "./harness-recipe.js";
import { recipeServerEntry } from "./harness-recipe-entry.js";

/** A module of entries a test merges over the built-in ones (HarnessTableModule), by absolute path. */
export const HARNESS_TABLE_ENV = "AGENTRUN_HARNESS_TABLE";
/** The harness modules the owner names (the server's `harnessModules`), as a JSON array of absolute paths: each adds
 *  harnesses of its own to the table, under a test runner or not, and never replaces a built-in one. The server sets it
 *  from its options alone (model.ts withoutFaux drops an operator's). */
export const HARNESS_MODULES_ENV = "AGENTRUN_HARNESS_MODULES";

/** Why a harness cannot run here, in words a person can act on, and the model keys any one of which would let it
 *  (HarnessUnavailable's `keys`). */
export type Refusal = { reason: string; keys?: readonly string[] };

/** The model route a session's proxy takes for a run (a session proxy's options, ModelProxyOptions): the API, and the policy, model,
 *  endpoint, credential and price its adapter's own proxy is given. */
export type SessionRoute = { api: AdapterFacts["wire"]; options: Pick<ModelProxyOptions, "policy" | "model" | "origin" | "credential" | "price"> };

/** What a harness promises, as capabilities show it (each a person can rely on, measured, never named): how a run resumes
 *  after a crash (`exact`: its state mirrored into the journal; `load`: the agent's own session load; `restart`: the turn
 *  restarts with a recovery note), what holds its tool calls (`every_call`: each blocks until journaled; `permission`: the
 *  agent's permission requests; `config`: its built-ins are off by its config, our tools gated), and who pays for its
 *  model (`proxy`: through the session's proxy, on this server's cap; `plan`: the vendor bills the person's own plan). */
export type HarnessPromises = { readonly resume: "exact" | "load" | "restart"; readonly tool_gate: "every_call" | "permission" | "config"; readonly billing: "proxy" | "plan" };
/** The native harnesses' promises: pi and the three CLI adapters. */
export const NATIVE_PROMISES: HarnessPromises = Object.freeze({ resume: "exact", tool_gate: "every_call", billing: "proxy" });

export interface HarnessEntry {
  readonly id: string;
  /** Its name in a sentence ("Pi", "Claude"): an adapter's facts' label. */
  readonly label: string;
  /** What it promises (HarnessPromises). Absent: a native harness's (NATIVE_PROMISES). */
  readonly promises?: HarnessPromises;
  /** The runner's harness for it (runner/adapters/index.ts RunnerHarness): ON_TABLE on an entry moduleEntryOf builds (a
   *  module's, Goose's); absent on another built-in, whose runner is the runner's own (RUNNER_HARNESSES), else ON_TABLE
   *  for one run from its facts and adapter (Cursor). */
  readonly runner?: RunnerHarness;
  /** Whether it takes a message mid-turn; else a message waits for the turn's end. */
  readonly steer: boolean;
  /** A run on it goes on with another version of its agent (run-revision-move.ts): it takes the new instructions and
   *  tools at its next turn. Absent: its run stays on the version it was started on. */
  readonly movesRevision?: true;
  /** A run on it can work on a computer that exists already (existing-computer-rules.ts): its shell and file tools are this
   *  server's own, which go to that computer. Absent: a start that asks for one is refused. */
  readonly worksOnExisting?: true;
  /** A managed run's own admitted requests reach the runner's first-model-request hook. */
  readonly observesFirstModelRequest?: true;
  /** What one of its runs reserves in memory while its process lives, in MiB (host.ts). */
  readonly runMib: number;
  /** A server too small for even one of its runs still runs one at a time (pi's, as before runs were admitted by memory). */
  readonly oneAlwaysFits: boolean;
  /** Its adapter's facts; none for pi, which runs in the run's own process on its own models. */
  readonly facts?: AdapterFacts;
  /** What a first use installs into the data's harnesses directory (harness-install.ts); none when nothing does. */
  readonly installs?: HarnessInstallEntry;
  /** What an image may hold of it and no server ever installs (harness-install.ts IMAGE_INSTALLS): OpenCode's. A claim
   *  takes the image's install as it does one of `installs`; with none there, its adapter says what it runs. */
  readonly bakes?: HarnessInstallEntry;
  /** Whether it runs the model `id` (as named, `provider/model-id`). */
  runs(env: NodeJS.ProcessEnv, id: string): boolean;
  /** Whether its model is chosen and priced on its wire's own settings (modelOn, providerFor), not as pi's are. */
  onWire(env: NodeJS.ProcessEnv): boolean;
  /** Its model for `ref` (a revision's; none, this host's default for it). Undefined where its model is its own and it
   *  does not run here (`available` false): the harness says why. */
  model(env: NodeJS.ProcessEnv, ref: string | undefined, available: boolean): Promise<ModelChoice | undefined>;
  /** The models a person may pick for it (model-form.ts pickerCandidates), as `provider/model-id`, for a harness that runs
   *  models of its own (Muse's), or takes them in a form of its own (Grok's). Absent: those this host's keys and settings give it. */
  offers?(env: NodeJS.ProcessEnv): readonly string[];
  /** The catalog entry a run of `model` is capped and priced by. */
  priceModel(env: NodeJS.ProcessEnv, model: AdapterNeeds["model"]): AdapterNeeds["model"];
  /** Why it cannot run here, of the model `given` names (with none, a model of its wire's vendor): its package and pins,
   *  its provider, and the adapter's own check. `atStart`: asked by the start's probe. */
  refusal(env: NodeJS.ProcessEnv, given: AdapterNeeds | undefined, options: { atStart: boolean }): Promise<Refusal | undefined>;
  /** Its adapter for a run. */
  adapter?(env: NodeJS.ProcessEnv, needs: AdapterNeeds): Promise<AgentAdapter>;
  /** The route its adapter's proxy takes for a run (a stand-in's session proxy takes the same). */
  route?(env: NodeJS.ProcessEnv, needs: AdapterNeeds): Promise<SessionRoute>;
  /** Its adapter's own check of the skills it would load itself, where it loads them. */
  skillCheck?(): Promise<SkillCheck | undefined>;
  /** What its install needs (installs, bakes). */
  pins?(): Promise<HarnessPins>;
  /** A runner's pass of its binary in the image's install at `root`, which the runner checked (runner/harness-look.ts),
   *  for a claim's own process to keep in place of its own check (AdapterNeeds.cliVouch); none where the runner can't
   *  vouch for it, and that process checks it itself. claude-agent's: adapters.ts claudeCliVouch; Codex's: codexVouch.
   *  `how.start` false: for a claim whose Codex starts in its jail alone (runner/login-egress.ts codexStartsFree), so the
   *  check starts none. */
  vouch?(root: string, how?: { readonly start: boolean }): Promise<string | undefined>;
  /** A runner's look at the image's install of an owner-installed harness (agy's: harness-owned.ts ownedLook), for a
   *  claim's own process, which holds the install to it where it can't see owners (runner/harness-look.ts
   *  heldOwnedLook); none for a harness the image doesn't install for its owner. */
  ownedLook?(env: NodeJS.ProcessEnv): Promise<BakedSeen | { readonly why: string } | undefined>;
  /** Why it is not listed on `env` (harnessIds: capabilities, the tools' harnesses), in words that end with what to do;
   *  undefined while it is. One its owner installs (Goose: harness-goose.ts) is listed only once it is there and verified.
   *  It is still in the table, so a run or a save naming it is refused with these words. */
  hidden?(env: NodeJS.ProcessEnv): string | undefined;
  /** The secrets that are this harness's own (Cursor's CURSOR_API_KEY): a run of it is handed them, and a run of any
   *  other harness never is (run-secrets.ts keysFor). Only a built-in's count, each for that built-in alone
   *  (builtinOwns): a module's entry that names a key here moves no key from another harness's run, and one naming a
   *  built-in's (BUILTIN_OWN_KEYS) is refused at load (HARNESS_KEY_OWNED). */
  readonly ownKeys?: readonly string[];
  /** What its owner reads before running it (capabilities' `card`): who bills it, what stops it, whose terms it runs
   *  under. None for a harness that runs on this server's keys and cap. */
  card?(env: NodeJS.ProcessEnv): string | undefined;
}

/** What one run of a module's adapter harness is given (HarnessModuleKit.adapterEntry): the model as its provider names it,
 *  where the session's proxy forwards it (origin, credential, auth, `headers` each request on serve's gateway carries, its run and attempt, and `gateway` where serve's gateway is LiteLLM by its
 *  configuration: ModelProxyOptions.gateway), the price of a request's usage, a log, the
 *  confinement its process starts under, and the skills it loads itself. serve chooses each from the run's model and
 *  this server's keys (providerFor), as it does for the built-in harnesses. */
export interface ModuleLaunch {
  readonly model: string;
  readonly provider: { readonly origin: string; readonly credential: () => string | Promise<string>; readonly auth?: "bearer" | "x-api-key"; readonly headers?: Readonly<Record<string, string>>; readonly gateway?: "litellm" };
  /** What the session's proxy forwards with, for a model the route translates onto the harness's wire (an Ollama model on
   *  Anthropic's Messages: provider.ts routedProvider): the route's own fetch, answering at `provider.origin`. A module
   *  hands it to its model proxy (startModelProxy's `fetch`); absent, the network. */
  readonly fetch?: typeof fetch;
  /** The most output tokens a request may ask, for a gateway model that takes less than a harness asks (adapters.ts
   *  loweredCeiling): a module hands it to its model proxy, which holds each request to it. */
  readonly maxOutputTokens?: number;
  /** The most output tokens this server lets a request of a gateway model ask (adapters.ts routedLimits), whatever it
   *  is: for a harness that asks more than 32,000 of its own, whose model proxy holds each request to it. Absent for a
   *  model that is not the gateway's. */
  readonly gatewayCeiling?: number;
  /** The context window of a gateway model as this server takes it (model.ts catalogWindow), for a harness that sums up a
   *  conversation near it. Absent for a model that is not the gateway's. */
  readonly gatewayWindow?: number;
  readonly price: (model: string, usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number }) => number | null;
  readonly log: (message: string, fields?: Record<string, unknown>) => void;
  readonly confine?: AdapterNeeds["confine"];
  /** Set for a held run its model kept from running (AdapterNeeds.heldRefusal): its agent never starts, and `model` may
   *  be one the harness does not run, or none (`none`). A package that refuses such a model is given one of its own. */
  readonly held?: true;
  /** The run's skills its skillCheck accepted, taken out of the prompt for the harness to load itself; only with a
   *  skillCheck (adapterEntry's), and only when the run has some. */
  readonly skills?: AdapterNeeds["skills"];
  /** The server's environment, for the module's own settings (its binary's path, say). */
  readonly env: NodeJS.ProcessEnv;
}

/** What an ACP agent's module gives acpEntry: its facts, its recipe for a run (the binary, the run's model), and the model
 *  proxy each of its processes reaches the session's booking through (its wire's policy: what may leave on this server's
 *  key). It promises tool calls through its permission asks, billing through the proxy, and the resume `resume` says. */
export interface AcpEntryOptions extends ModuleChecks {
  readonly facts: AdapterFacts;
  /** How its run resumes after a crash, as capabilities show it: "restart" (the default, never wrong: a new session
   *  with the conversation so far) or "load" (the agent's own session/load), which its recipe must declare
   *  (`declares.load`), else its first launch is refused (HARNESS_RESUME_UNDECLARED). */
  readonly resume?: "load" | "restart";
  recipe(launch: ModuleLaunch): AcpRecipe;
  proxy(launch: ModuleLaunch): AcpProxy;
  beforeStart?(command: string): Promise<void>;
}

/** What a module's harness lacks that no model key gives it, asked before its model key, as the built-in harnesses ask
 *  for their binary first. */
export interface ModuleChecks {
  /** Why it cannot run on `env` whatever key is saved (its binary is not where its setting says, say), in words that end
   *  with what to do; undefined when nothing is missing. Its offer then says this and names no key, where without it a
   *  harness that lacks both would be offered as one a key runs. An error it throws whose `code` is one its facts'
   *  `install.codes` name is refused with that fix (install, pins), so the start's reason says to restart once fixed.
   *  `held`: the run is held, its model kept from running (AdapterNeeds.heldRefusal), so its agent never starts: what only
   *  its model needs (a gateway) is not asked, its install still is. */
  missing?(env: NodeJS.ProcessEnv, launch?: { readonly held: boolean }): string | undefined | Promise<string | undefined>;
}

/** What serve hands a harness module beside the built-ins (HarnessTableModule.entries' second argument): the builders the
 *  built-in harnesses are made with, so a module's entry chooses models, refuses and is offered as theirs are, on the
 *  running server's own copy, never a second serve's. */
export interface HarnessModuleKit {
  /** An adapter harness's whole entry: its models are its wire's vendor's (WIRES), its key rows those that run them, its
   *  refusal the adapter's own check. `adapter` builds its adapter for one run. */
  adapterEntry(facts: AdapterFacts, adapter: (launch: ModuleLaunch) => AgentAdapter | Promise<AgentAdapter>, extra?: Pick<HarnessEntry, "skillCheck" | "promises"> & ModuleChecks): HarnessEntry;
  /** An ACP agent's whole entry, on serve's own ACP adapter (@parcha/agentrun-harness-acp): adapterEntry over acpAdapter. */
  acpEntry(options: AcpEntryOptions): HarnessEntry;
}

/** What a harness module (and a test's table module) exports: entries by id, given the built-ins to build on and the kit
 *  (HarnessModuleKit). A test's are merged over the built-in one of that id (all of it, for one the server has none of);
 *  a harness module's add whole entries of new ids. Loaded with require: the module has no top-level await. */
export type HarnessTableModule = { entries(builtins: Readonly<Record<string, HarnessEntry>>, kit: HarnessModuleKit): Record<string, Partial<HarnessEntry>> };

// The memory one run of each harness reserves while its process lives, in MiB (each entry's runMib, an adapter's from its
// facts): what admission counts (host.ts).
//  Measured 2026-11-03 on 529c3882e with the pinned binaries' sha256 checked a chunk at a time, not read whole: a
//  real server in a cgroup of its own (MemoryMax 2048M, no swap), models on a loopback stand-in, one agent with read
//  and write asked to write a file, read it back and answer; the cgroup's anon (memory.stat) sampled every 100 ms. A
//  run's size is (the most anon with the runs going − the server's own after boot) / n, for n = 1 and n = 3, twice
//  each, and the largest of the four is kept. The server's own growth while it serves the runs is in it.
//    pi:           n=1 106, 106; n=3 96, 99 MB a run → 128 (+21%)
//    codex:        n=1 132, 143; n=3 120, 131 MB a run → 192 (+34%)
//    claude-agent: n=1 215, 208; n=3 211, 208 MB a run → 288 (+34%)
//    opencode:     n=1 524, 501; n=3 509, 514 MB a run → 704 (+34%), measured the same way 2026-11-04 on the pinned
//                  OpenCode 1.19.5 (its own process, a Bun binary, is most of it; at a 1024M limit two runs were
//                  OOM-killed, and at 512M one short run completed)
//  The margin covers a longer conversation than the probe's three steps; the CLI harnesses (codex, claude-agent) grow
//  more with one, so theirs is larger. At a 512M limit the same build completed pi x3, codex x2 and claude-agent x1
//  (and x2). A check that reads a binary whole adds its size to the server and to each run (294 MB for codex, 230 MB
//  for the claude-agent CLI), and these sizes do not cover it. The faux model and the faux
//  harness reserve the size of the harness they stand in for, so tests admit as a real server does.
//  Codex's is 256 since 2026-12-03: its app-server grows with the thread. Driven turn by turn on the pinned binary
//  (scripted models on a loopback stand-in, each turn a code-mode script reading five 30 KB pages), its anon was 37 MB
//  at the first turn, 75 MB with a 1.2 MB request and 114 MB with a 2.5 MB one, before Codex compacted the thread; its
//  code-mode host stayed at 5 MB. The probe's 143 MB plus that growth to a 2.5 MB request is 220 MB → 256 (+16%).

/** pi: the run's own process, on its own models. */
const PI: HarnessEntry = Object.freeze({
  id: DEFAULT_HARNESS,
  label: "Pi",
  steer: true,
  movesRevision: true,
  worksOnExisting: true,
  runMib: 128,
  oneAlwaysFits: true,
  runs: () => true,
  onWire: () => false,
  model: (env: NodeJS.ProcessEnv, ref: string | undefined) => chooseModel(env, ref, "default", DEFAULT_HARNESS),
  priceModel: (_env: NodeJS.ProcessEnv, model: AdapterNeeds["model"]) => model,
  refusal: async () => undefined,
});

/** Whether `id` names `vendor`'s model on OpenRouter (`openrouter/<vendor>/<model-id>`). */
const onOpenRouter = (id: string, vendor: string): boolean => new RegExp(`^openrouter/${vendor}/[^/]+$`).test(id);

/** An adapter harness's entry, from its facts and the factory that builds its adapter. */
function adapterEntry(facts: AdapterFacts, make: (env: NodeJS.ProcessEnv, needs: AdapterNeeds) => Promise<AgentAdapter>, extra: Pick<HarnessEntry, "skillCheck" | "pins" | "vouch" | "promises" | "hidden" | "observesFirstModelRequest" | "movesRevision"> = {}): HarnessEntry {
  const { wire, id } = facts;
  // A harness billed to its own plan is acpEntryOf's plan-billed entry (Cursor's): this one is for a model wire of ours.
  if (!modelWire(wire)) throw new Error(`${id} is billed to its own plan, so its table entry is its own, never adapterEntry's`);
  const { vendor, gateway } = WIRES[wire];
  const installs = HARNESS_INSTALLS[id];
  const bakes = IMAGE_INSTALLS[id];
  const onPlan = PLAN_HARNESSES.includes(id);
  const entry: HarnessEntry = {
    id,
    label: facts.label,
    steer: facts.steer,
    runMib: facts.runMib,
    oneAlwaysFits: false,
    facts,
    ...(installs ? { installs } : {}),
    ...(bakes ? { bakes } : {}),
    ...extra,
    // Its wire's vendor's model, or that vendor's on OpenRouter; behind serve's gateway, on the wire it serves, any id,
    // which is the gateway's own string and names no provider here, and on Messages any model the run names as the
    // gateway's (`agent-model/<id>`, a GPT or Gemini model included: the gateway takes Messages for every model it serves).
    // One that runs on a ChatGPT plan, the plan's models. A model the route translates onto its wire (wires.ts routed: an
    // Ollama model on Messages or Responses), where its proxy forwards with the route's fetch (its forwardsRoute fact),
    // except behind a gateway.
    runs: (env, model) => (Boolean(env.AGENT_MODEL_BASE_URL) && (gateway || model.startsWith(`${MODEL_PROVIDER}/`))) || model.slice(0, Math.max(0, model.indexOf("/"))) === vendor || onOpenRouter(model, vendor) || (onPlan && model.startsWith(`${PLAN_PROVIDER}/`)) || (facts.forwardsRoute === true && routedId(wire, model) && !env.AGENT_MODEL_BASE_URL),
    onWire: (env) => facts.ownModel || openRouterOnly(wire, env),
    // Where it does not run here and its model is its own, or the run names none, no model: the harness's reason says what
    // it needs. Its wire's generic "No model yet" would name keys it never runs on (an Anthropic key for codex).
    model: async (env, ref, available) => (!available && (facts.ownModel || ref === undefined) ? undefined : modelOn(wire, env, ref, id)),
    priceModel: (env, model) => priceModelFor(wire, env, model, id),
    adapter: make,
    route: async (env, needs) => {
      const { nativeOptions, priceOf } = await import("./adapters.js");
      const provider = providerFor(wire, env, needs.model, id);
      // A person's Claude Code login is its CLI's alone: no request of serve's own goes on it.
      if (provider.login) throw new HarnessUnavailable(`${id} runs on Claude Code's login on this machine, which only its CLI uses: this request needs a model key.`);
      // Nor on a person's OpenCode Go plan, which is its run's alone.
      if (provider.go) throw new HarnessUnavailable(`${id} runs on a person's OpenCode Go plan, which only its session uses: this request needs a model key.`);
      const policy = facts.policy({ model: provider.modelId, tools: [], auth: provider.auth, ...(provider.fetch ? {} : nativeOptions(facts, env)), ...(provider.billing === "plan" ? { plan: true } : {}) });
      return { api: wire, options: { policy, model: provider.modelId, origin: provider.origin, credential: async () => provider.credential(), price: priceOf({ ...needs, model: provider.priceModel }), ...(provider.fetch ? { fetch: provider.fetch } : {}) } };
    },
    refusal: async (env, given, { atStart }) => {
      const { harnessInstalled, startReason } = await import("./adapters.js");
      // Signed in to a ChatGPT plan, a harness that runs on it is asked of the plan's route, which needs no key. One whose
      // default here is a model the route translates onto its wire (the Ollama here, no key held) is asked of that one.
      // Behind serve's gateway with no key naming one, claude-agent's default is the gateway's Claude model (model.ts
      // gatewayClaudeModel), and it is asked of that one.
      const local = given ? undefined : hostModel(env, "default", id);
      const gatewayDefault = given || local !== undefined || wire !== "anthropic-messages" ? undefined : await gatewayClaudeModel(env);
      const probe = local && routedId(wire, local) ? { provider: local.slice(0, local.indexOf("/")), modelId: local.slice(local.indexOf("/") + 1) } : (gatewayDefault ?? { provider: onPlan && signedIn(env) ? PLAN_PROVIDER : vendor, modelId: "default" });
      const needs = given ?? { model: probe, models: { getModel: () => undefined } };
      try {
        // Not installed yet installs on first use (harness-install.ts): until then the provider decides, as it would for
        // a session.
        if (installs && !(await harnessInstalled(entry, env))) return void providerFor(wire, env, needs.model, id);
        const adapter = await make(env, needs);
        const problems = adapter.check({ key: "capabilities", label: "capabilities", system: [], tools: [], context: "fresh" });
        return problems.length ? { reason: problems.join(" ") } : undefined;
      } catch (error) {
        const keys = error instanceof HarnessUnavailable ? error.keys : undefined;
        return { reason: atStart ? startReason(error) : (error as Error).message, ...(keys?.length ? { keys } : {}) };
      }
    },
  };
  return Object.freeze(entry);
}

/** An adapter harness's adapter for one run, from `facts` and its builder: the launch serve chooses for the run's model
 *  on this server's keys (providerFor, priceOf). A module's, and the built-in Goose's. An error `missing` or the builder
 *  throws is a HarnessUnavailable with the fix its code names in the facts (fixOf: install, pins). */
function moduleAdapter(facts: AdapterFacts, build: (launch: ModuleLaunch) => AgentAdapter | Promise<AgentAdapter>, { missing }: ModuleChecks, host: AcpEntryHost = {}) {
  return async (env: NodeJS.ProcessEnv, needs: AdapterNeeds): Promise<AgentAdapter> => {
    const { fixOf, harnessLog, loweredCeiling, priceOf, providerOf, routedLimits } = await import("./adapters.js");
    const unavailable = (error: unknown) => (error instanceof HarnessUnavailable ? error : new HarnessUnavailable((error as Error).message, fixOf(facts, error)));
    // What no key fixes is said first (a binary): a refusal for it names no key.
    let lacks: string | undefined;
    try {
      lacks = await missing?.(env, { held: needs.heldRefusal !== undefined });
    } catch (error) {
      throw unavailable(error);
    }
    if (lacks) throw new HarnessUnavailable(lacks);
    const provider = providerOf(facts.wire, env, needs, facts.id);
    // A person's Claude Code login is its CLI's alone (claude-login.ts): no request of this harness goes on it; a key of
    // its wire's vendor's, or OpenRouter's, runs it.
    if (provider.login) throw new HarnessUnavailable(`${facts.label} runs on a model key: Claude Code's login on this machine is its CLI's alone.`, undefined, [wireOf(facts.wire)!.key, "OPENROUTER_API_KEY"]);
    const ceiling = routedLimits({}, needs).maxOutputTokens;
    const window = needs.model.provider === MODEL_PROVIDER ? needs.models.getModel(MODEL_PROVIDER, needs.model.modelId)?.contextWindow : undefined;
    try {
      return await build({
        model: provider.modelId,
        provider: { origin: provider.origin, credential: provider.credential, ...(provider.auth ? { auth: provider.auth } : {}), ...(provider.headers ? { headers: provider.headers } : {}), ...(provider.gateway ? { gateway: provider.gateway } : {}) },
        ...(provider.fetch ? { fetch: provider.fetch } : {}),
        ...loweredCeiling(needs),
        ...(ceiling ? { gatewayCeiling: ceiling } : {}),
        ...(window ? { gatewayWindow: window } : {}),
        price: priceOf({ ...needs, model: provider.priceModel }),
        log: host.log ?? harnessLog(facts.id, env, undefined, needs.redact),
        ...(needs.confine ? { confine: needs.confine } : {}),
        ...(needs.heldRefusal !== undefined ? { held: true as const } : {}),
        ...(needs.skills?.length ? { skills: needs.skills } : {}),
        env,
      });
    } catch (error) {
      throw unavailable(error);
    }
  };
}

/** What serve's own check of a recipe (harness-check.ts) gives acpEntryOf beside a module's options, so it runs the
 *  launch a server runs and still reads it: the log every launch writes to (the check reads the adapter's `acp:` lines).
 *  Never the kit's: a module's launches log as their harness. */
export interface AcpEntryHost {
  readonly log?: ModuleLaunch["log"];
}

/** `recipe`, once its `keys` name no key this server holds for something else (harness-recipe.ts serverKey, the
 *  loader's rule 1) but its own built-in harness's (builtinOwns: Cursor's CURSOR_API_KEY). Its keys are read from the
 *  launch's environment, where a server key is readable by name, and a module's or a check's recipe is not the loader's:
 *  checked as each launch's recipe is made, before its agent starts, so the harness's offer at start says it. */
async function ownKeysOnly(facts: AdapterFacts, recipe: AcpRecipe): Promise<AcpRecipe> {
  const { RECIPE_CODES, serverKey } = await import("./harness-recipe.js");
  const named = (recipe.keys ?? []).filter((name) => serverKey(name) && !builtinOwns(facts.id, name));
  if (named.length) throw new HarnessUnavailable(`${RECIPE_CODES.keys}: ${facts.label}'s recipe names ${named.join(", ")} in keys, a key this server holds for something else; a recipe names only keys saved for its own harness.`);
  return recipe;
}

/** The runner of an entry run on serve's table (its facts' adapter, cli-run-spec.ts), never by a runner's adapter of its
 *  own: a module's, and Goose's and Cursor's (resolveHarness). Its adapter says so if it is ever asked. The loop keeps the
 *  run's record, as for every CLI harness. */
export const ON_TABLE: RunnerHarness = Object.freeze({
  record: "loop" as const,
  adapter: async () => {
    throw new Error("this harness runs from its table entry (facts and adapter), not a runner adapter");
  },
});

/** What an ACP harness promises by default: a resume by the agent's session/load, tool calls through its permission asks,
 *  its model through the session's proxy (Goose's). */
const ACP_PROMISES: HarnessPromises = Object.freeze({ resume: "load", tool_gate: "permission", billing: "proxy" });
/** As ACP_PROMISES, with a resume by a new session given the conversation so far: a module's ACP agent's, unless it
 *  says "load" (AcpEntryOptions.resume). */
const ACP_RESTART_PROMISES: HarnessPromises = Object.freeze({ ...ACP_PROMISES, resume: "restart" });
/** Goose's: as ACP_PROMISES, its tool calls held by its config. Its recipe's allowFile (Goose's permission file, written at
 *  each start) allows each tool of the run by name, so Goose asks nothing for a call of ours and the host's gate is asked at
 *  the MCP call. */
const GOOSE_PROMISES: HarnessPromises = Object.freeze({ ...ACP_PROMISES, tool_gate: "config" });

/** The code a module's ACP entry is refused by at its first launch when it promises resume "load" and its recipe
 *  declares no session/load (AcpEntryOptions.resume). */
export const HARNESS_RESUME_UNDECLARED = "HARNESS_RESUME_UNDECLARED";

/** An adapter harness's whole entry over the builder of its adapter for one run (moduleAdapter), run from the table
 *  (ON_TABLE): a module's (HarnessModuleKit.adapterEntry, which takes no `hidden`) and the built-in Goose's. */
const moduleEntryOf = (facts: AdapterFacts, adapter: (launch: ModuleLaunch) => AgentAdapter | Promise<AgentAdapter>, { missing, ...extra }: Pick<HarnessEntry, "skillCheck" | "promises" | "hidden"> & ModuleChecks = {}, host: AcpEntryHost = {}): HarnessEntry =>
  Object.freeze({ ...adapterEntry(facts, moduleAdapter(facts, adapter, missing ? { missing } : {}, host), extra), runner: ON_TABLE });

/** A proxy-billed ACP agent's whole entry, moduleEntryOf over serve's own ACP adapter: a module's (HarnessModuleKit.acpEntry,
 *  `host` none) and a proxy-billed recipe's under harness-check (AcpEntryHost). Its agent's allowlist and keys are read
 *  from the launch's environment, never this process's, and its recipe names no server key (ownKeysOnly). */
function acpProxyEntryOf(options: AcpEntryOptions, host: AcpEntryHost = {}): HarnessEntry {
  const { facts, resume = "restart" } = options;
  return moduleEntryOf(facts, async (launch) => {
    const acp = acpPackage();
    if (!acp) throw new HarnessUnavailable(`${facts.label} needs the ACP adapter (${ACP_PACKAGE}) beside this server`);
    const recipe = await ownKeysOnly(facts, options.recipe(launch));
    // Promising less than the recipe declares is allowed; promising a session/load the agent is never asked for is not.
    if (resume === "load" && !recipe.declares.load) throw new HarnessUnavailable(`${HARNESS_RESUME_UNDECLARED}: ${facts.label} (${facts.id}) promises resume "load", but its recipe's declares.load is false, so its run would restart instead: declare session/load in the recipe, or leave resume at "restart".`);
    return acp.acpAdapter({
      recipe,
      proxy: options.proxy(launch),
      ...(options.beforeStart ? { beforeStart: options.beforeStart } : {}),
      ...(launch.confine ? { confine: launch.confine } : {}),
      env: launch.env,
      log: launch.log,
    });
  }, { promises: resume === "load" ? ACP_PROMISES : ACP_RESTART_PROMISES, ...(options.missing ? { missing: options.missing } : {}) }, host);
}

/** What a run of a plan-billed ACP agent is given (acpEntryOf's plan branch): its model as its vendor names it (`default`
 *  for the vendor's own), a log, the confinement its process starts under and the server's environment. No provider or
 *  price: its vendor bills its owner's plan, and no request of it reaches a proxy of ours. */
export type PlanLaunch = Omit<ModuleLaunch, "provider" | "price" | "skills"> & {
  /** Set where the adapter is built only to say whether it would run (the entry's refusal: offers, a save's or a start's
   *  check), never to start its agent: a recipe's route reads its server's listing then, and only what a claim laid when
   *  its agent starts (harness-recipe-entry.ts). */
  readonly probe?: boolean;
  /** Set for a held run its model kept from running (AdapterNeeds.heldRefusal): its agent never starts, so a recipe's
   *  route reads no key for it (harness-recipe-entry.ts). */
  readonly held?: boolean;
};

/** What serve gives acpEntryOf for an ACP agent billed to its owner's plan (its facts' wire `plan`): Cursor's entry and
 *  harness-check's plan-billed recipes. Not the kit's: a module's acpEntry is proxy-billed. `missing` may throw a
 *  HarnessUnavailable of its own, which keeps the fix (install, pins) it names; `recipe` may throw one too (a key unset). */
export interface AcpPlanEntryOptions extends ModuleChecks, Pick<HarnessEntry, "ownKeys" | "card" | "hidden"> {
  readonly facts: AdapterFacts;
  /** As ModuleChecks.missing. `held`: the run is held, its model kept from running (AdapterNeeds.heldRefusal), so its
   *  agent never starts and its claim laid no key: what only a key or a sign-in fixes is not asked, its install still is. */
  missing?(env: NodeJS.ProcessEnv, launch?: { readonly held: boolean }): string | undefined | Promise<string | undefined>;
  recipe(launch: PlanLaunch): AcpRecipe | Promise<AcpRecipe>;
  beforeStart?(command: string): Promise<void>;
}

/** What a plan-billed ACP harness promises: as ACP_PROMISES, billed to its owner's plan. */
const ACP_PLAN_PROMISES: HarnessPromises = Object.freeze({ resume: "load", tool_gate: "permission", billing: "plan" });
/** The model id of a plan-billed agent's own default (`<id>/default`). */
const PLAN_DEFAULT_MODEL = "default";

/** A plan-billed ACP agent's whole entry: its models are the ones its vendor lists for its owner, named `<id>/<model-id>`
 *  (`<id>/default`: the vendor's own default), checked against that list when its session opens (ACP_MODEL_UNLISTED);
 *  no model key, route, proxy, catalog or price of ours is its, and it has no runner adapter of a module's (ON_TABLE). */
function acpPlanEntryOf(options: AcpPlanEntryOptions, host: AcpEntryHost = {}): HarnessEntry {
  const { facts } = options;
  const { id, label } = facts;
  if (modelWire(facts.wire)) throw new Error(`${id} runs on a model wire of ours, so its ACP entry is the proxy-billed one`);
  const prefix = `${id}/`;
  const make = async (env: NodeJS.ProcessEnv, needs: AdapterNeeds, probe = false): Promise<AgentAdapter> => {
    const { fixOf, harnessLog } = await import("./adapters.js");
    // A held run its model kept from running never starts its agent: it is asked for no key or sign-in (`missing`), its
    // route reads no key (PlanLaunch.held), its recipe names none (no keys, and no keyEnv naming one, which the adapter
    // refuses), and its start is refused in its create's words.
    const held = needs.heldRefusal;
    // What no key fixes is said first, as for the built-in harnesses' binaries.
    const lacks = await options.missing?.(env, { held: held !== undefined });
    if (lacks) throw new HarnessUnavailable(lacks);
    const acp = acpPackage();
    if (!acp) throw new HarnessUnavailable(`${label} needs the ACP adapter (${ACP_PACKAGE}) beside this server`);
    if (needs.model.provider !== id) throw new HarnessUnavailable(`${label} runs ${label}'s models, named ${prefix}<model-id>; the run's model is ${needs.model.provider}/${needs.model.modelId}.`);
    const log = host.log ?? harnessLog(id, env, undefined, needs.redact);
    try {
      const recipe = await ownKeysOnly(facts, await options.recipe({ model: needs.model.modelId, log, ...(needs.confine ? { confine: needs.confine } : {}), env, ...(probe ? { probe } : {}), ...(held !== undefined ? { held: true } : {}) }));
      const beforeStart = held !== undefined ? async () => { throw new HarnessUnavailable(held); } : options.beforeStart;
      const { keyEnv: _handedAs, ...keyless } = recipe;
      // Its keys (recipe.keys) are read from the run's environment, which holds its own (ownKeys: run-secrets.ts keysFor).
      return acp.acpAdapter({ recipe: held !== undefined ? { ...keyless, keys: [] } : recipe, ...(beforeStart ? { beforeStart } : {}), ...(needs.confine ? { confine: needs.confine } : {}), env, log });
    } catch (error) {
      if (error instanceof HarnessUnavailable) throw error;
      throw new HarnessUnavailable((error as Error).message, fixOf(facts, error));
    }
  };
  const entry: HarnessEntry = {
    id,
    label,
    steer: facts.steer,
    runMib: facts.runMib,
    oneAlwaysFits: false,
    facts,
    promises: ACP_PLAN_PROMISES,
    ...(options.ownKeys ? { ownKeys: Object.freeze([...options.ownKeys]) } : {}),
    ...(options.hidden ? { hidden: options.hidden } : {}),
    ...(options.card ? { card: options.card } : {}),
    runs: (_env, model) => model.startsWith(prefix),
    onWire: () => true,
    model: async (_env, ref, available) => {
      if (!available) return undefined;
      const named = ref ?? `${prefix}${PLAN_DEFAULT_MODEL}`;
      const modelId = named.startsWith(prefix) ? named.slice(prefix.length) : "";
      if (!modelId || !acpPackage()?.MODEL_ID.test(modelId)) return { why: `${label} runs a model ${label} lists for your ${label} API key, named ${prefix}<model-id> (${prefix}${PLAN_DEFAULT_MODEL} for ${label}'s own default); ${named} is not one.`, host: false, needs: "model" };
      return { model: { provider: id, modelId } };
    },
    priceModel: (_env, model) => model,
    adapter: (env, needs) => make(env, needs),
    // Built only to check it (a probe), never started.
    refusal: async (env, given, { atStart }) => {
      const { startReason } = await import("./adapters.js");
      try {
        const adapter = await make(env, given ?? { model: { provider: id, modelId: PLAN_DEFAULT_MODEL }, models: { getModel: () => undefined } }, true);
        const problems = adapter.check({ key: "capabilities", label: "capabilities", system: [], tools: [], context: "fresh" });
        return problems.length ? { reason: problems.join(" ") } : undefined;
      } catch (error) {
        return { reason: atStart ? startReason(error) : (error as Error).message };
      }
    },
  };
  return Object.freeze(entry);
}

/** An ACP agent's whole entry on serve's own ACP adapter, by its facts' wire: proxy-billed (a module's, a proxy-billed
 *  recipe's) or billed to its owner's plan (Cursor's, a plan-billed recipe's). The one way an ACP agent other than the
 *  built-in Goose starts. A module's acpEntry is the proxy-billed one alone. */
export function acpEntryOf(options: AcpEntryOptions, host?: AcpEntryHost): HarnessEntry;
export function acpEntryOf(options: AcpPlanEntryOptions, host?: AcpEntryHost): HarnessEntry;
export function acpEntryOf(options: AcpEntryOptions | AcpPlanEntryOptions, host: AcpEntryHost = {}): HarnessEntry {
  return modelWire(options.facts.wire) ? acpProxyEntryOf(options as AcpEntryOptions, host) : acpPlanEntryOf(options as AcpPlanEntryOptions, host);
}

/** The kit a harness module is handed (HarnessModuleKit): never a host's log (AcpEntryHost), so its launches log as
 *  their harness. */
const MODULE_KIT: HarnessModuleKit = Object.freeze<HarnessModuleKit>({
  adapterEntry: (facts, adapter, extra) => moduleEntryOf(facts, adapter, extra),
  acpEntry: (options) => acpProxyEntryOf(options),
});

/** Why an owner-installed harness (Goose, agy, Muse, Grok) cannot run here (harness-owned.ts `missing`: not installed, or not the
 *  pinned binary) as an error of its code, so moduleAdapter refuses it with the install fix its facts name. */
const ownerRefused = (missing: OwnerMissing): Error => Object.assign(new Error(missing.message), { code: missing.code });

/** Goose's adapter for one run (moduleAdapter's builder, after its `missing`): its package's gooseAdapter on the binary
 *  its owner installed into the data's harnesses directory (`agentrun harness install goose`) and from nowhere else,
 *  looked up and verified again (its sha256 is kept per file identity, so only the first look reads it). Its model goes
 *  where claude-agent's does, the host's Anthropic Messages provider, through a model proxy of its own. */
async function gooseLaunch(launch: ModuleLaunch): Promise<AgentAdapter> {
  const found = await gooseMissing(launch.env);
  if ("missing" in found) throw ownerRefused(found.missing);
  return acpPackage()!.gooseAdapter({
    binary: found.binary, sha256: found.sha256, model: launch.model, provider: launch.provider, price: launch.price, log: launch.log,
    ...(launch.maxOutputTokens ? { maxOutputTokens: launch.maxOutputTokens } : {}),
    ...(launch.confine ? { confine: launch.confine } : {}),
    ...(launch.fetch ? { fetch: launch.fetch } : {}),
  });
}

/** agy's adapter for one run (moduleAdapter's builder, after its `missing`): its package's agyAdapter on the binary its
 *  owner installed into the data's harnesses directory (`agentrun harness install agy`) and from nowhere else, looked
 *  up and verified again. Its model goes to serve's gateway on Gemini's API (providerFor), through a model proxy of its
 *  own. */
async function agyLaunch(launch: ModuleLaunch): Promise<AgentAdapter> {
  const found = await agyMissing(launch.env);
  if ("missing" in found) throw ownerRefused(found.missing);
  const acp = acpPackage()!;
  return acp.agyAdapter!({
    binary: found.binary, sha256: found.sha256, model: launch.held ? acp.AGY_MODELS![0]! : launch.model, provider: launch.provider, price: launch.price, log: launch.log,
    ...(launch.confine ? { confine: launch.confine } : {}),
    ...(launch.fetch ? { fetch: launch.fetch } : {}),
  });
}

/** agy's entry: as Goose's (moduleEntryOf over its launch, listed once installed and verified), its model a Gemini
 *  model of serve's gateway, or with none a Gemini model OpenRouter serves (on the route), one its package lists, the
 *  first by default (harness-agy.ts agyModel); its start's probe asks of that default. */
function agyEntryOf(facts: AdapterFacts): HarnessEntry {
  const base = moduleEntryOf(facts, agyLaunch, {
    missing: async (env) => {
      const found = await agyMissing(env);
      if ("missing" in found) throw ownerRefused(found.missing);
      return undefined;
    },
    promises: ACP_PROMISES,
    // Read when called, never here: harness-agy's import of model.js reaches this table while harness-agy is still
    // loading when it is the first module imported, and its names are not yet set.
    hidden: (env) => agyHidden(env),
  });
  return Object.freeze({
    ...base,
    // Its proxy forwards with the route's fetch (its facts' forwardsRoute): a Gemini model OpenRouter serves runs on it
    // where the host has no gateway (agyModel's route).
    runs: (env: NodeJS.ProcessEnv, model: string) => "model" in agyModel(env, model, { route: true }),
    model: async (env: NodeJS.ProcessEnv, ref: string | undefined, available: boolean) => (available ? agyModel(env, ref, { route: true }) : undefined),
    refusal: (env: NodeJS.ProcessEnv, given: AdapterNeeds | undefined, options: { atStart: boolean }) => {
      const chosen = given ? undefined : agyModel(env, undefined, { route: true });
      return base.refusal(env, given ?? (chosen && "model" in chosen ? { model: chosen.model, models: { getModel: () => undefined } } : undefined), options);
    },
    // The runner's look at the image's install of it, for its claim's own process (runner/harness-look.ts).
    ownedLook: (env: NodeJS.ProcessEnv) => agyOwnedLook(env),
  });
}

/** Muse's adapter for one run: as agy's (agyLaunch), its package's museAdapter on the binary its owner installed
 *  (`agentrun harness install muse`), looked up and verified again. Its model goes to serve's gateway on the Responses
 *  API (providerFor), through a model proxy of its own, which holds each request to the model's ceiling here: Muse asks
 *  128,000 tokens of every model. */
async function museLaunch(launch: ModuleLaunch): Promise<AgentAdapter> {
  const found = await museMissing(launch.env);
  if ("missing" in found) throw ownerRefused(found.missing);
  const acp = acpPackage()!;
  return acp.museAdapter!({
    binary: found.binary, sha256: found.sha256, model: launch.held ? acp.MUSE_MODELS![0]! : launch.model, provider: launch.provider, price: launch.price, log: launch.log,
    ...(launch.gatewayCeiling ? { maxOutputTokens: launch.gatewayCeiling } : {}),
    ...(launch.confine ? { confine: launch.confine } : {}),
  });
}

/** Muse's entry: as agy's (agyEntryOf), its model a Meta model of serve's gateway alone, one its package lists, the
 *  first by default (harness-muse.ts museModel); its start's probe asks of that default. */
function museEntryOf(facts: AdapterFacts): HarnessEntry {
  const base = moduleEntryOf(facts, museLaunch, {
    missing: async (env) => {
      const found = await museMissing(env);
      if ("missing" in found) throw ownerRefused(found.missing);
      return undefined;
    },
    promises: ACP_PROMISES,
    // Read when called, as agy's: harness-muse's import of model.js reaches this table while it is still loading.
    hidden: (env) => museHidden(env),
  });
  return Object.freeze({
    ...base,
    // Whether the gateway lists the model is asked where the model is chosen (museServed), never here.
    runs: (env: NodeJS.ProcessEnv, model: string) => "model" in museModel(env, model),
    offers: () => museModels().map((id) => `${MODEL_PROVIDER}/${id}`),
    model: async (env: NodeJS.ProcessEnv, ref: string | undefined, available: boolean) => (available ? museServed(env, ref) : undefined),
    refusal: (env: NodeJS.ProcessEnv, given: AdapterNeeds | undefined, options: { atStart: boolean }) => {
      const chosen = given ? undefined : museModel(env, undefined);
      return base.refusal(env, given ?? (chosen && "model" in chosen ? { model: chosen.model, models: { getModel: () => undefined } } : undefined), options);
    },
    ownedLook: (env: NodeJS.ProcessEnv) => museOwnedLook(env),
  });
}

/** Grok's adapter for one run: as agy's (agyLaunch), its package's grokAdapter on the binary its owner installed
 *  (`agentrun harness install grok`) and the runtime beside it, looked up and verified again. Its model goes to serve's
 *  gateway on Messages (providerFor), through a model proxy of its own that admits Grok's agent host and holds
 *  each request to the model's ceiling here (Grok asks 128,000 tokens of a model). */
async function grokLaunch(launch: ModuleLaunch): Promise<AgentAdapter> {
  const found = await grokMissing(launch.env);
  if ("missing" in found) throw ownerRefused(found.missing);
  return acpPackage()!.grokAdapter!({
    binary: found.binary, runtime: join(dirname(found.binary), "runtime"), model: launch.held ? grokDefault() : launch.model, provider: launch.provider, price: launch.price, log: launch.log,
    ...(launch.gatewayCeiling ? { maxOutputTokens: launch.gatewayCeiling } : {}),
    ...(launch.gatewayWindow ? { contextWindow: launch.gatewayWindow } : {}),
    ...(launch.confine ? { confine: launch.confine } : {}),
    ...(launch.fetch ? { fetch: launch.fetch } : {}),
  });
}

/** Grok's entry: as agy's (agyEntryOf), on serve's gateway alone, any model the gateway lists, its package's default when
 *  the agent names none (harness-grok.ts grokModel); its start's probe asks of that default. */
function grokEntryOf(facts: AdapterFacts): HarnessEntry {
  const base = moduleEntryOf(facts, grokLaunch, {
    missing: async (env, launch) => {
      const found = await grokMissing(env);
      if ("missing" in found) throw ownerRefused(found.missing);
      return launch?.held || env.AGENT_MODEL_BASE_URL ? undefined : GROK_NO_GATEWAY;
    },
    promises: ACP_PROMISES,
    // Read when called, as agy's: harness-grok's import of model.js reaches this table while it is still loading.
    hidden: (env) => grokHidden(env),
  });
  return Object.freeze({
    ...base,
    // Whether the gateway lists the model is asked where the model is chosen (grokModel), never here.
    runs: (env: NodeJS.ProcessEnv, model: string) => Boolean(env.AGENT_MODEL_BASE_URL) && grokGatewayId(model) !== undefined,
    offers: (env: NodeJS.ProcessEnv) => grokOffers(env),
    model: async (env: NodeJS.ProcessEnv, ref: string | undefined, available: boolean) => (available ? grokModel(env, ref) : undefined),
    refusal: (env: NodeJS.ProcessEnv, given: AdapterNeeds | undefined, options: { atStart: boolean }) =>
      base.refusal(env, given ?? { model: { provider: MODEL_PROVIDER, modelId: grokDefault() }, models: { getModel: () => undefined } }, options),
    ownedLook: (env: NodeJS.ProcessEnv) => grokOwnedLook(env),
    card: () => grokCard(),
  });
}

/** What Cursor gives acpEntryOf for its plan-billed entry: billed to its owner's Cursor plan on the owner's Cursor API key
 *  (`ownKeys`), its model one Cursor lists for that key (`cursor/<model-id>`, `cursor/default` for Cursor's own). Listed
 *  only once its owner has installed it (`agentrun harness install cursor`): `missing` is its release, looked up and
 *  verified (harness-cursor.ts cursorMissing), and `beforeStart` checks its launcher and every file beside it again
 *  before each process starts. Stopped by its owner's turn and tool-call limits (cursorLimitsOf), which its card says.
 *  Exported for its tests, which read its recipe on a host with no Cursor release installed. */
export function cursorOptions(facts: AdapterFacts): AcpPlanEntryOptions {
  /** Cursor's launcher, or the HarnessUnavailable that says why it is not here, with the fix (install, pins) it names. */
  const launcher = async (env: NodeJS.ProcessEnv): Promise<string> => {
    const found = await cursorMissing(env);
    if (!("missing" in found)) return found.binary;
    const { fixOf } = await import("./adapters.js");
    throw new HarnessUnavailable(found.missing.message, fixOf(facts, found.missing));
  };
  return {
    facts,
    ownKeys: [CURSOR_KEY],
    hidden: cursorHidden,
    card: cursorCardOf,
    missing: async (env) => void (await launcher(env)),
    recipe: async (launch) => {
      // A held run its model kept from running is laid no key (claim-secrets.ts) and never starts Cursor (acpPlanEntryOf),
      // so it is never refused for the key: its claim holds its computer.
      if (!launch.held && !launch.env[CURSOR_KEY]) throw new HarnessUnavailable(`${facts.label} runs on your Cursor API key, and ${CURSOR_KEY} is not set where AgentRun starts: set it there (it is handed to Cursor's runs alone), then restart AgentRun.`);
      const acp = acpPackage()!;
      let limits: { maxTurns: number; maxToolCalls: number };
      try {
        limits = cursorLimitsOf(acp, launch.env);
      } catch (error) {
        throw new HarnessUnavailable((error as Error).message);
      }
      const model = launch.model === CURSOR_DEFAULT_MODEL ? undefined : launch.model;
      return acp.cursorRecipe({ command: await launcher(launch.env), limits, ...(model ? { model } : {}) });
    },
    beforeStart: async (command) => {
      const acp = acpPackage()!;
      const release = acp.pinnedRelease(acp.CURSOR_PIN, acp.acpPlatform(), true);
      const root = release && acp.cursorRootOf(command, release.cmd);
      // The launcher is the one cursorMissing found at its pinned path: a release or folder lost since is refused.
      if (!release?.treeSha256 || !root) throw new Error(`ACP_BINARY_MISMATCH: the Cursor launcher at ${command} is not at its pinned path inside its folder`);
      // The tree's digest covers every file it runs, the launcher among them (as cursorAdapter's check does).
      await acp.verifyPinnedTree(root, release.treeSha256);
    },
  };
}

/** The secrets the built-in harnesses own (each entry's ownKeys), whether or not its package is beside serve here: a
 *  server without Cursor's adapter still never hands CURSOR_API_KEY to another harness's run (run-secrets.ts keysFor). */
export const BUILTIN_OWN_KEYS: readonly string[] = Object.freeze([CURSOR_KEY]);

/** The harnesses this server runs, by id. */
const BUILTIN: Readonly<Record<HarnessId, HarnessEntry>> = Object.freeze({
  [DEFAULT_HARNESS]: PI,
  [claudeFacts.id]: adapterEntry(claudeFacts, async (env, needs) => (await import("./adapters.js")).claudeOf(env, needs), {
    movesRevision: true,
    skillCheck: async () => (await import("./adapters.js")).packageSkillCheck(() => import("@parcha/agentrun-harness-claude")),
    pins: async () => (await import("./adapters.js")).claudePins(),
    vouch: async (root) => (await import("./adapters.js")).claudeCliVouch(root),
  }),
  [codexFacts.id]: adapterEntry(codexFacts, async (env, needs) => (await import("./adapters.js")).codexOf(env, needs), {
    observesFirstModelRequest: true,
    movesRevision: true,
    skillCheck: async () => (await import("./adapters.js")).packageSkillCheck(() => import("@parcha/agentrun-harness-codex")),
    pins: async () => (await import("./adapters.js")).codexPins(),
    vouch: async (root, how) => (await import("./adapters.js")).codexVouch(root, how),
  }),
  [openCodeFacts.id]: adapterEntry(openCodeFacts, async (env, needs) => (await import("./adapters.js")).opencodeOf(env, needs), {
    // Checked as OpenCode is handed them (servedSkills, opencodeOf's): one size check on what it gets.
    skillCheck: async () => {
      const [{ packageSkillCheck }, { servedSkills }] = await Promise.all([import("./adapters.js"), import("./learn/workflow-draft.js")]);
      const check = await packageSkillCheck(() => import("./harness-opencode/index.js"));
      return check && ((skills) => check(servedSkills(skills)));
    },
    pins: async () => (await import("./adapters.js")).openCodeInstallPins(),
  }),
  // Goose, over ACP, where its package is beside serve (acp-package.ts): its owner installs its pinned binary
  // (`agentrun harness install goose`, harness-goose.ts), never a run; listed only once it is installed and verified.
  ...(GOOSE_FACTS ? {
    [GOOSE_FACTS.id]: moduleEntryOf(GOOSE_FACTS, gooseLaunch, {
      missing: async (env) => {
        const found = await gooseMissing(env);
        if ("missing" in found) throw ownerRefused(found.missing);
        return undefined;
      },
      promises: GOOSE_PROMISES,
      hidden: gooseHidden,
    }),
  } : {}),
  // Cursor, over ACP, where the same package is beside serve: its owner installs its pinned release (`agentrun harness
  // install cursor`, harness-cursor.ts) and sets CURSOR_API_KEY; listed only once it is installed and verified.
  ...(CURSOR_FACTS ? { [CURSOR_FACTS.id]: acpEntryOf(cursorOptions(CURSOR_FACTS)) } : {}),
  // agy (Antigravity's CLI), over ACP, where the same package has it: its owner installs its pinned binary (`agentrun
  // harness install agy`, harness-agy.ts); listed only once it is installed and verified, and its model only a Gemini
  // model of serve's gateway.
  ...(AGY_FACTS ? { [AGY_FACTS.id]: agyEntryOf(AGY_FACTS) } : {}),
  // Muse Code, over ACP, where the same package has it: as agy, installed by its owner (`agentrun harness install
  // muse`, harness-muse.ts), listed once installed and verified, its model only a Meta model of serve's gateway.
  ...(MUSE_FACTS ? { [MUSE_FACTS.id]: museEntryOf(MUSE_FACTS) } : {}),
  // Grok Build, over ACP, where the same package has it: as agy, installed by its owner (`agentrun harness install
  // grok`, harness-grok.ts), listed once installed and verified, its model any one serve's gateway lists.
  ...(GROK_FACTS ? { [GROK_FACTS.id]: grokEntryOf(GROK_FACTS) } : {}),
} as Record<HarnessId, HarnessEntry>);

/** The ids of the harnesses this server has built in (Goose and Cursor where their package is beside it, as a recipe
 *  needs it too): a recipe or module never takes one (harness-recipe.ts). */
export const BUILTIN_HARNESS_IDS: readonly string[] = Object.freeze(Object.keys(BUILTIN));

/** Whether built-in harness `id` owns secret `key`: its own built-in entry names it in ownKeys. By the pair, so a key one
 *  built-in owns never crosses to another built-in, a module's entry or a test's; and none is owned where its harness's
 *  package is not beside serve (run-secrets.ts keysFor). */
export function builtinOwns(id: string, key: string): boolean {
  return Object.hasOwn(BUILTIN, id) && (BUILTIN as Record<string, HarnessEntry>)[id]!.ownKeys?.includes(key) === true;
}

/** The code a harness module's entry is refused by when its ownKeys names a key a built-in harness owns (BUILTIN_OWN_KEYS). */
export const HARNESS_KEY_OWNED = "HARNESS_KEY_OWNED";

const loaded = new Map<string, Readonly<Record<string, HarnessEntry>>>();
const requireHere = createRequire(import.meta.url);

/** The members a harness module's new entry gives: what the table's readers ask of every entry. */
const WHOLE = Object.freeze(["label", "steer", "runMib", "oneAlwaysFits", "runs", "onWire", "model", "priceModel", "refusal", "runner"] as const satisfies readonly (keyof HarnessEntry)[]);

/** The entries module `path` gives (HarnessTableModule), `named` saying which setting named it. */
function entriesOf(path: string, named: string): Record<string, Partial<HarnessEntry>> {
  const module = requireHere(resolve(path)) as Partial<HarnessTableModule>;
  if (typeof module.entries !== "function") throw new Error(`${named} names ${path}, which exports no entries(builtins)`);
  return module.entries(BUILTIN, MODULE_KIT);
}

/** The harness modules `env` names (HARNESS_MODULES_ENV): none when it names none. */
function modulesOf(env: NodeJS.ProcessEnv): string[] {
  const given = env[HARNESS_MODULES_ENV];
  if (!given) return [];
  const paths: unknown = JSON.parse(given);
  if (!Array.isArray(paths) || !paths.every((path) => typeof path === "string")) throw new Error(`${HARNESS_MODULES_ENV} is a JSON array of module paths`);
  return paths;
}

const harnessId = new RegExp(HARNESS_ID_PATTERN);

/** The setting that names the recipes a server's table adds and the data directory they are installed in, as a run's
 *  process carries it (HARNESS_RECIPES_SETTING, `--harness-recipe`): JSON `{ "data": dir, "files": [absolute paths],
 *  "signIn": true }`, `signIn` only from a server whose start proved --harness-sign-in (server.ts harnessSignInRefusal),
 *  never from the owner's setting, so a runner apart never runs a recipe on its owner's sign-in. */
export const HARNESS_RECIPES_ENV = "AGENTRUN_HARNESS_RECIPES";

/** The recipes `env` names (HARNESS_RECIPES_ENV): none when it names none. */
function recipesOf(env: NodeJS.ProcessEnv): { data: string; files: string[]; signIn: boolean } | undefined {
  const given = env[HARNESS_RECIPES_ENV];
  if (!given) return undefined;
  const shape = `${HARNESS_RECIPES_ENV} is JSON { "data": the data directory, "files": recipe paths, "signIn": true or absent }`;
  let parsed: { data?: unknown; files?: unknown; signIn?: unknown } | null;
  try {
    parsed = JSON.parse(given) as { data?: unknown; files?: unknown; signIn?: unknown } | null;
  } catch {
    throw new Error(shape);
  }
  if (!parsed || typeof parsed.data !== "string" || !Array.isArray(parsed.files) || !parsed.files.every((file) => typeof file === "string") || (parsed.signIn !== undefined && parsed.signIn !== true)) throw new Error(shape);
  return parsed.files.length ? { data: parsed.data, files: parsed.files as string[], signIn: parsed.signIn === true } : undefined;
}

/** The owner's setting that names harness recipes when no option does: recipe files, comma-separated. */
export const HARNESS_RECIPES_SETTING = "AGENTRUN_SERVE_HARNESS_RECIPES";

/** The recipe files `given` names (a server's or a runner's `--harness-recipe`, else HARNESS_RECIPES_SETTING): each a
 *  file, or the name of a recipe AgentRun ships (harness-recipe.ts resolveRecipe). */
export const harnessRecipesOf = (given: readonly string[] | undefined, env: NodeJS.ProcessEnv): string[] =>
  given?.length ? [...given] : (env[HARNESS_RECIPES_SETTING] ?? "").split(",").map((name) => name.trim()).filter(Boolean);

/** HARNESS_RECIPES_ENV for the recipes `files` names (each resolved by resolveRecipe: a shipped one's name to its file, a
 *  name a file here also holds refused), installed into `data`: none for none. `signIn` only where the server's start
 *  proved --harness-sign-in. */
export const harnessRecipesEnv = (files: readonly string[], data: string, { signIn = false }: { signIn?: boolean } = {}): NodeJS.ProcessEnv =>
  (files.length ? { [HARNESS_RECIPES_ENV]: JSON.stringify({ data: resolve(data), files: files.map((file) => resolveRecipe(file).file), ...(signIn ? { signIn: true } : {}) }) } : {});

/** The table `env` runs on: the built-in entries; then, only under a test runner (node --test's NODE_TEST_CONTEXT, which a
 *  server's and a run's processes there carry), a test's module's (HARNESS_TABLE_ENV) merged over them by id; then the
 *  harnesses each of the owner's harness modules adds (HARNESS_MODULES_ENV), under a test runner or not. A module adds
 *  whole entries of new ids: one whose id is not one the API carries (HARNESS_ID_PATTERN), naming a name serve's own runs
 *  carry or every object has (RESERVED_HARNESS_IDS: a learning run's `learning` would reach the learning loop, and
 *  `constructor` would read Object's own member where serve looks a harness up in a plain object), naming a built-in harness, an
 *  id another module adds, or an entry missing a member is refused by name, so no module changes what a built-in harness
 *  is (grep pins claude-agent). Loaded once per setting. */
export function harnessTable(env: NodeJS.ProcessEnv): Readonly<Record<string, HarnessEntry>> {
  const path = env.NODE_TEST_CONTEXT ? env[HARNESS_TABLE_ENV] : undefined;
  const modules = modulesOf(env);
  const recipes = recipesOf(env);
  if (!path && !modules.length && !recipes) return BUILTIN;
  const key = JSON.stringify([path ?? null, modules, recipes ?? null]);
  let table = loaded.get(key);
  if (!table) {
    const built: Record<string, HarnessEntry> = { ...BUILTIN };
    if (path) for (const [id, entry] of Object.entries(entriesOf(path, HARNESS_TABLE_ENV))) built[id] = Object.freeze({ ...(BUILTIN as Record<string, HarnessEntry>)[id], ...entry, id }) as HarnessEntry;
    for (const module of modules) {
      for (const [id, entry] of Object.entries(entriesOf(module, HARNESS_MODULES_ENV))) {
        if (!harnessId.test(id)) throw new Error(`harness module ${module} names ${id}, which is not a harness id: an id matches ${HARNESS_ID_PATTERN}`);
        if (RESERVED_HARNESS_IDS.includes(id)) throw new Error(`harness module ${module} names ${id}, a name serve's own runs carry or every object already has: a module's harness takes none of ${RESERVED_HARNESS_IDS.join(", ")}`);
        if (Object.hasOwn(BUILTIN, id)) throw new Error(`harness module ${module} names ${id}, a built-in harness: a module adds a harness and never replaces one`);
        if (Object.hasOwn(built, id)) throw new Error(`harness module ${module} names ${id}, which another module already adds`);
        const missing = WHOLE.filter((member) => entry[member] === undefined);
        if (missing.length) throw new Error(`harness module ${module}: its entry ${id} lacks ${missing.join(", ")}`);
        const owned = (entry.ownKeys ?? []).filter((key) => BUILTIN_OWN_KEYS.includes(key));
        if (owned.length) throw Object.assign(new Error(`${HARNESS_KEY_OWNED}: harness module ${module}: its entry ${id} names ${owned.join(", ")} in ownKeys, a key a built-in harness owns and is handed alone: a module's harness takes none of ${BUILTIN_OWN_KEYS.join(", ")}`), { code: HARNESS_KEY_OWNED });
        built[id] = Object.freeze({ ...entry, id }) as HarnessEntry;
      }
    }
    // Then each recipe the owner names (HARNESS_RECIPES_ENV): loaded under its five rules, so a refused one, or one whose
    // id a module or another recipe already adds, refuses the start in words (a recipe never takes a built-in's id).
    for (const file of recipes?.files ?? []) {
      // One read: the entry, and the digest a run's keys are bound to, are of the same bytes.
      const loadedFile = loadRecipe(file);
      const entry = recipeServerEntry(loadedFile, recipes!.data, { signIn: recipes!.signIn });
      if (Object.hasOwn(built, entry.id)) throw new Error(`harness recipe ${file} names ${entry.id}, which a harness module or another recipe already adds`);
      built[entry.id] = entry;
      const { recipe, sha256 } = loadedFile;
      madeByRecipe.set(entry, { billing: recipe.model.billing, label: recipe.label, keys: Object.freeze([...recipe.keys]), digest: sha256, ...(recipe.ownTools ? { ownTools: recipe.ownTools } : {}) });
    }
    table = Object.freeze(built);
    loaded.set(key, table);
  }
  return table;
}

/** What harnessTable kept of each entry it made from a recipe (HARNESS_RECIPES_ENV): its billing, its label, the names
 *  of the keys it runs on (recipe.keys) and the sha256 of its file as loaded. */
type RecipeMade = { readonly billing: "proxy" | "plan"; readonly label: string; readonly keys: readonly string[]; readonly digest: string; readonly ownTools?: "refused" };
const madeByRecipe = new WeakMap<HarnessEntry, RecipeMade>();

/** How `id` on `env`'s table is billed when it is a recipe's harness, else undefined. A recipe's install, its check's
 *  note and its owner's sign-in are the server user's alone (0700 and 0600 under `<data>/harnesses`), so its runs run as
 *  that user, never a slot's; and a plan-billed one runs on keys saved for it or, for a person's run alone, its owner's
 *  own sign-in (harness-recipe-entry.ts serverRoute). */
export const recipeHarness = (env: NodeJS.ProcessEnv, id: string): "proxy" | "plan" | undefined => {
  const entry = Object.hasOwn(harnessTable(env), id) ? harnessTable(env)[id] : undefined;
  return entry === undefined ? undefined : madeByRecipe.get(entry)?.billing;
};

/** A harness on `env`'s table whose keys are saved for it alone (harness-keys.ts): a recipe billed to its vendor's plan.
 *  `digest`: its recipe file's sha256 as loaded, which each key saved for it is bound to, so a later file of the same id
 *  (another agent, another vendor) never opens them. */
export type PlanRecipe = { readonly id: string; readonly label: string; readonly keys: readonly string[]; readonly digest: string };

const planRecipe = (entry: HarnessEntry): PlanRecipe | undefined => {
  const made = madeByRecipe.get(entry);
  return made?.billing === "plan" ? { id: entry.id, label: made.label, keys: made.keys, digest: made.digest } : undefined;
};

/** `id` when it is a plan-billed recipe's harness on `env`'s table, else undefined. */
export const planRecipeOf = (env: NodeJS.ProcessEnv, id: string): PlanRecipe | undefined =>
  (Object.hasOwn(harnessTable(env), id) ? planRecipe(harnessTable(env)[id]!) : undefined);

/** Every plan-billed recipe's harness on `env`'s table, in its order: what Settings → Harness keys lists. */
export const planRecipesOf = (env: NodeJS.ProcessEnv): PlanRecipe[] =>
  Object.values(harnessTable(env)).flatMap((entry) => planRecipe(entry) ?? []);

/** The owner's setting that names harness modules when no option does: package names or paths, comma-separated. */
export const HARNESS_MODULES_SETTING = "AGENTRUN_SERVE_HARNESS_MODULES";

/** The harness modules `given` names (a server's or a runner's `--harness-module`, else HARNESS_MODULES_SETTING): none
 *  when neither names one. */
export const harnessModulesOf = (given: readonly string[] | undefined, env: NodeJS.ProcessEnv): string[] =>
  given?.length ? [...given] : (env[HARNESS_MODULES_SETTING] ?? "").split(",").map((name) => name.trim()).filter(Boolean);

/** Each harness module `names` names, as the absolute path HARNESS_MODULES_ENV carries: a path as it resolves; a package
 *  from `<data>/harnesses` (where its owner installs it: npm install --prefix <data>/harnesses <package>), else from
 *  where the server runs. One that resolves nowhere refuses the start, naming the command that installs it. */
export function harnessModulePaths(names: readonly string[], data: string): string[] {
  return names.map((name) => {
    if (name.startsWith("/") || name.startsWith(".")) return resolve(name);
    for (const from of [join(resolve(data), "harnesses", "package.json"), join(process.cwd(), "package.json")]) {
      try {
        return createRequire(from).resolve(name);
      } catch {
        // Not there: the next place.
      }
    }
    throw new Error(`harness module ${name} is not installed: npm install --prefix ${join(resolve(data), "harnesses")} ${name}`);
  });
}

/** HARNESS_MODULES_ENV for the harness modules `names` names: none for none. */
export const harnessModulesEnv = (names: readonly string[], data: string): NodeJS.ProcessEnv => (names.length ? { [HARNESS_MODULES_ENV]: JSON.stringify(harnessModulePaths(names, data)) } : {});

/** The ids of the harnesses `env`'s table lists, in its order: the built-in ones (pi first), then those its modules add;
 *  not one its entry hides on `env` (HarnessEntry.hidden: Goose until it is installed). */
export const harnessIds = (env: NodeJS.ProcessEnv): readonly string[] => Object.entries(harnessTable(env)).filter(([, entry]) => entry.hidden?.(env) === undefined).map(([id]) => id);

/** The ids capabilities offer (harness.ts harnessOffers), in the table's order: harnessIds', and each recipe the server is
 *  started with though its entry hides it (not installed, not checked, keys not saved): its owner named it, so it is
 *  offered as not available, with why and the command that fixes it, never left out. */
export const offeredIds = (env: NodeJS.ProcessEnv): readonly string[] => Object.entries(harnessTable(env)).filter(([, entry]) => entry.hidden?.(env) === undefined || madeByRecipe.has(entry)).map(([id]) => id);

/** The ids of every harness `env`'s table has, hidden ones too: those a definition may name (a save warns of a hidden one,
 *  a run is refused with why). */
export const tableIds = (env: NodeJS.ProcessEnv): readonly string[] => Object.keys(harnessTable(env));

/** The built-in harnesses whose every program runs on the run's computer: pi runs AgentRun's tools alone, Claude Code,
 *  Codex and OpenCode have their own shell off, Goose has every extension of its own off (its recipe), and agy, Muse and
 *  Grok are refused their own tools (ownTools "refused"). Cursor's own shell runs on this server, behind its approvals. */
const PROGRAMS_ON_THE_COMPUTER: ReadonlySet<string> = new Set([DEFAULT_HARNESS, "claude-agent", "codex", "opencode", "goose", "agy", "muse", "grok"]);
/** Whether harness `id` (none: the default, pi) may run a program of its own on this server, not on the run's computer,
 *  which a run with no network may not (run-egress.ts noNetworkRefusal). Fails closed: a recipe that doesn't refuse its
 *  own tools, a harness module's and any other id may. */
export const runsOwnPrograms = (env: NodeJS.ProcessEnv, id: string | undefined): boolean => {
  const key = id ?? DEFAULT_HARNESS;
  const entry = harnessTable(env)[key];
  const recipe = entry === undefined ? undefined : madeByRecipe.get(entry);
  return recipe ? recipe.ownTools !== "refused" : !PROGRAMS_ON_THE_COMPUTER.has(key);
};

/** The built-in entry of harness `id` (none: the default, pi), for what a test's entry never changes: its memory (host.ts),
 *  which a stand-in reserves as the harness it stands in for does, so tests admit as a real server does. */
export const builtinHarness = (id: string | undefined): HarnessEntry | undefined => (BUILTIN as Record<string, HarnessEntry>)[id ?? DEFAULT_HARNESS];

/** The owner's table on `env`: the built-in entries and those its harness modules add (HARNESS_MODULES_ENV), never a test
 *  table's. What a run weighs and whether one fits (host.ts, runner/memory-claim.ts) read it, so a test's stand-in admits
 *  as the built-in harness it stands in for, and a module's harness as its entry declares. */
export const ownerTable = (env: NodeJS.ProcessEnv): Readonly<Record<string, HarnessEntry>> =>
  harnessTable({ ...(env[HARNESS_MODULES_ENV] ? { [HARNESS_MODULES_ENV]: env[HARNESS_MODULES_ENV] } : {}), ...(env[HARNESS_RECIPES_ENV] ? { [HARNESS_RECIPES_ENV]: env[HARNESS_RECIPES_ENV] } : {}) });

/** The entry of harness `id` (none: the default, pi) on the owner's table (ownerTable); undefined for one it has not. */
export const ownerHarness = (env: NodeJS.ProcessEnv, id: string | undefined): HarnessEntry | undefined => {
  const table = ownerTable(env);
  const key = id ?? DEFAULT_HARNESS;
  return Object.hasOwn(table, key) ? table[key] : undefined;
};

/** The facts of harness `id`'s adapter on the owner's table (ownerTable: the built-in harnesses and those `env`'s modules
 *  add, never a test table's, so a stand-in keeps the facts of the harness it stands in for). Every reader of a harness's
 *  facts by id asks here: its models (model-form.ts), its key rows (model.ts), its search and tool names (tool-plane.ts,
 *  tool-gate.ts). Undefined for pi, for a module's harness that gives none, and for an id the table has none of. */
export const factsOf = (env: NodeJS.ProcessEnv, id: string | undefined): AdapterFacts | undefined => ownerHarness(env, id)?.facts;

/** The entry of harness `id` (none: the default, pi) on `env`'s table; undefined for an id this server has none of. */
export const harnessOf = (env: NodeJS.ProcessEnv, id: string | undefined): HarnessEntry | undefined => harnessTable(env)[id ?? DEFAULT_HARNESS];

/** Whether `id` runs on an adapter (every harness but pi): a session of its own, beside the run's process. */
export const onAdapter = (env: NodeJS.ProcessEnv, id: string | undefined): boolean => harnessOf(env, id)?.facts !== undefined;

/** The harness a definition stores: none for the default, which is never stored. */
export const storedHarness = (id: string | undefined): string | undefined => (id === undefined || id === DEFAULT_HARNESS ? undefined : id);

/** The managed adapter for an imported native protocol. Source discovery never chooses execution by a bare runtime string. */
export const harnessForSourceProtocol = (protocol: "codex-json" | "claude-json"): string => ({
  "codex-json": "codex", "claude-json": "claude-agent",
})[protocol];
