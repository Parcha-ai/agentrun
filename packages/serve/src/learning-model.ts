// Learning's model requirement, shared by its settings view and SDK admission. Metadata checks configured routes and
// sign-in state without reading or renewing a managed token. Only admission checks the actual credential; neither
// sends a model request or treats a tool/decision key as a generative model credential.
import { chooseModel, FAUX_ENV, hostModel, type ModelNeeds } from "./model.js";
import { harnessOf } from "./harness-table.js";
import { harnessOfBody } from "./harness.js";
import { HarnessUnavailable, modelWire, providerFor } from "./provider.js";
import { nativeOf } from "./native/binding.js";
import { noServerKeyFor, serverKeyMissing } from "./run-model-key.js";
import { askRouteOf } from "./runner/sdk-ask.js";
import { routeOf } from "./runner/model-route.js";
import { PI_WIRES } from "./runner/adapter-run-spec.js";
import type { AgenticBody } from "./store/agent-body.js";

export type LearningModel = {
  location: "server" | "native";
  ready: boolean;
  model: string | null;
  needs: ModelNeeds | null;
  reason: string | null;
};

/** Whose model key a kind of agent's learning spends: `run`, each run's own `model_key` (the server holds no key for its
 *  model's gateway); `server`, the server's own credential for its route (or a run's own key, where that run brings one). */
export type LearningKey = "run" | "server";

/** One kind of agent's learning here: whether this server serves that kind's runs and learning (`served`), whether its
 *  model is ready as an agent of that kind reads it, and on whose key (null while not ready). */
export type LearningKind = Omit<LearningModel, "location"> & { served: boolean; model_key: LearningKey | null };

/** capabilities.learning_model: the server-wide answer, with each kind's beside it. `managed`, an agent this server runs,
 *  whose compile turn, check and audit run in its runs' claims; `connected`, an SDK agent or a connected CLI, whose
 *  background compile is tied to no run and goes through the server's own route. */
export type ServerLearningModel = LearningModel & { kinds: { managed: LearningKind; connected: LearningKind } };

/** A managed agent that names nothing but itself: the server's default harness and model. */
const MANAGED = { kind: "agentic", body: {} };

/** `provider/model` as a ModelKeyTarget's model: the provider is what comes before the first slash (learningModelOf
 *  joins them so). */
function targetModel(model: string): { provider: string; modelId: string } {
  const at = model.indexOf("/");
  return at < 0 ? { provider: model, modelId: "" } : { provider: model.slice(0, at), modelId: model.slice(at + 1) };
}

function kindOf({ location: _location, ...answer }: LearningModel, env: NodeJS.ProcessEnv): LearningKind {
  // Ready on a model whose gateway the server holds no key for: only a managed agent is, on its runs' keys (learningModelOf).
  const onRuns = answer.ready && answer.model !== null && serverKeyMissing(env, { kind: "agentic", model: targetModel(answer.model) });
  return { served: true, ...answer, model_key: !answer.ready ? null : onRuns ? "run" : "server" };
}

/** The server-wide learning answer for `env`, on a server that serves both kinds: connected learning's at the top (an
 *  omitted revision's, as before), each kind's beside it. servedLearningModel narrows it to a server that serves less. */
export async function serverLearningModelOf(env: NodeJS.ProcessEnv): Promise<ServerLearningModel> {
  const connected = await learningModelOf(env);
  const managed = await learningModelOf(env, MANAGED);
  return { ...connected, kinds: { managed: kindOf(managed, env), connected: kindOf(connected, env) } };
}

/** `model` on a server that serves connected learning (`connectedServed`) or not: an API-only server serves none of its
 *  routes (api-only.ts). Where it does, unchanged. Where it does not, the top-level answer is managed agents', the only
 *  ones that learn there, and connected's says it is not served. */
export function servedLearningModel(model: ServerLearningModel, connectedServed: boolean): ServerLearningModel {
  if (connectedServed) return model;
  const { served: _served, model_key: _key, ...managed } = model.kinds.managed;
  const connected = model.kinds.connected;
  const reason = `This server serves the run API only: no SDK agent's run or connected CLI's learning starts here${connected.needs === "key" ? ". Their background learning, tied to no run, would need a server-owned model gateway key" : ""}.`;
  return { location: "server", ...managed, kinds: { managed: model.kinds.managed, connected: { ...connected, served: false, reason } } };
}

/** An omitted revision describes the default SDK compile route for a server with no agents yet. Native bindings keep
 *  their original sign-in. For managed harnesses the existing model selection checks their own wire/login; SDKs need
 *  the separate server compile route, even when the original application's harness already has its own credential.
 *  checkCredential is for SDK admission after its durable receipt lookup, never a metadata read. */
export async function learningModelOf(env: NodeJS.ProcessEnv, revision?: { kind: string; body: unknown } | null, options: { checkCredential?: boolean } = {}): Promise<LearningModel> {
  const body = (revision?.body ?? {}) as AgenticBody;
  const native = nativeOf(body);
  if (native) return { location: "native", ready: true, model: native.model ?? null, needs: null,
    reason: "Uses the connected runtime's existing sign-in. Native corrections do not need a server model key; learned workflows are unavailable on this connection." };
  const notReady = (model: string | null, needs: ModelNeeds | null, reason: string): LearningModel => ({ location: "server", ready: false, model, needs, reason });
  if (revision && revision.kind !== "agentic") return notReady(null, null, "Workflow definitions do not create new learning.");
  // An agent naming no harness runs on pi, and learns on pi's model (hostModel names the harness, so pi's own variable applies).
  const harness = harnessOfBody(body);
  const configured = body.model ?? hostModel(env, "default", harness) ?? null;
  try {
    const entry = harnessOf(env, body.harness);
    const choice = entry?.onWire(env) ? await entry.model(env, body.model, true) : await chooseModel(env, body.model, "default", harness);
    if (!choice) return notReady(configured, "model", "Choose a server model supported by this agent's harness in Settings → API Keys.");
    if ("why" in choice) return notReady(configured, choice.needs ?? (choice.host ? "key" : "model"), choice.why.replaceAll("Settings → Model keys", "Settings → API Keys"));
    if (!choice.model) return notReady(configured, "model", "Configure a server model in Settings → API Keys before enabling learning.");
    const model = `${choice.model.provider}/${choice.model.modelId}`;
    // A managed plan harness compiles in its own session, never through a server model proxy. Keep its installation,
    // own credential and adapter checks: naming a model alone does not establish that the harness can run here.
    if (revision && !body.sdk && entry?.facts && !modelWire(entry.facts.wire)) {
      const hidden = entry.hidden?.(env);
      if (hidden) return notReady(model, "model", hidden);
      const refused = await entry.refusal(env, { model: choice.model, models: { getModel: () => undefined } }, { atStart: false });
      if (refused) return notReady(model, entry.ownKeys?.some(key => !env[key]) ? "key" : "model", refused.reason);
      return { location: "server", ready: true, model, needs: null, reason: null };
    }
    // A managed agent's learning runs on each run's own model key where the server holds none for its gateway: its compile
    // turn in the run's claim, its check's replays and its audit's shadow on a sealed copy of that key (every run of it
    // brings one: a start without one is refused). Only an SDK agent's compile, tied to no run, needs the server's key.
    if (!env[FAUX_ENV] && revision && !body.sdk && serverKeyMissing(env, { kind: "agentic", model: choice.model }))
      return { location: "server", ready: true, model, needs: null, reason: "Compiles, checks and audits on each run's own model key (`model_key`): this server holds no gateway key of its own. A run's check and audit runs start at its end, whatever its job left of its cap (learning has its own safety bound past the cap, and what it spends past the cap is not billed to the run's owner), and the run lists them in `learning_work` until they end." };
    if (!env[FAUX_ENV] && (!revision || body.sdk) && noServerKeyFor(env, "Background learning") !== undefined)
      return notReady(model, "key", "Add a server-owned model gateway key in Settings → API Keys. A connected agent's background learning is tied to no run, so it cannot use a run's own key.");
    // Managed agents compile inside their own harness session, with that harness's model and authentication.
    // SDK agents compile separately through pi's server route. A native application's sign-in is never copied here.
    try {
      if (!revision || body.sdk) {
        const route = await askRouteOf(model, env, one => routeOf(one, env, "default", PI_WIRES));
        if (options.checkCredential) await route.provider.credential();
      } else if (entry?.onWire(env) && entry.facts) {
        // Wire model selection names a model even with no key. Its provider checks the actual harness login or key.
        const provider = providerFor(entry.facts.wire, env, choice.model, entry.id);
        if (options.checkCredential) await provider.credential();
      }
    } catch (error) {
      if (error instanceof HarnessUnavailable && !error.keys?.length)
        return notReady(model, "model", `${error.message} Check the learning model and harness in Settings → API Keys.`);
      return notReady(model, "key", "Configure a model credential for this server's selected learning model in Settings → API Keys. Tool and decision-provider keys do not enable workflow compilation.");
    }
    return { location: "server", ready: true, model, needs: null, reason: null };
  } catch {
    return notReady(configured, "model", "The configured learning model could not be resolved. Check its provider, model and credentials in Settings → API Keys.");
  }
}
