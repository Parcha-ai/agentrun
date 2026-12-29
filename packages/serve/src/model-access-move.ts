// A run's moves from the model login it is on (RunCreate `model_access`), each asked for by one message, between turns and
// only from a server token (routes/run-commands.ts). Nothing else ever moves a run: a login that fails or a plan that is
// used up stops it.
//
// To a newer sign-in of the same connection (`model_access` as a start takes it, its `generation` alone higher), as often
// as the person signs in again: the launch body with that generation, its CLI's network held as it was. A
// claim reads its launch once it holds the run, and a message opens a run no claim holds, so each claim asks its host for
// one generation alone (model-login-claim.ts).
//
// To a model key (`model_access: {"kind": "model_key"}` with `model_key`): a new launch body, written with the message that
// opens the run again (Runs.reopen `relaunch`): the body with no `model_access`, its model on the route a key pays for, its
// web tools' ranking as the server has it, and `model_access_moved`, which says where the login's turns end. So every
// reader of the launch from then on, a runner of an earlier build among them, reads a run on a key, and none can ask for
// the login again. What the login's turns used stays on their own journal entries (`billing: "plan"`), at zero.
//
// A run on an OpenCode Go login takes the first move alone: no route here takes a key for its plan's models.
//
// A run on a Claude login moves to a key once and stays there. One on a ChatGPT login goes back by the message that moves
// it to a sign-in (its own connection, at the generation it left or a later one), and may move again: its launch keeps
// `model_access_moves`, each move and the login it left. The model stays the same through every move.
import { ApiError, type InputIssue, invalid } from "./errors.js";
import type { Revision } from "./agent-rows.js";
import { HOST_LOGIN, HOST_LOGIN_HARNESSES, hostLoginModel, type ModelAccess, keptModelAccessOf, MODEL_ACCESS_CODES, MODEL_ACCESS_FIELD, modelAccessBody, modelAccessOf } from "./model-access.js";
import { GO_HOST_LOGIN } from "./opencode-go.js";
import { gatewayRefusesKey } from "./model-gateway.js";
import { MODEL_PROVIDER, NoModelHere } from "./model.js";
import { HarnessUnavailable, providerFor } from "./provider.js";
import { type ModelAccessMoved, modelAccessMovedBody, modelAccessMovesBody, readModelAccessMoves, type RunLaunch } from "./run-launch.js";
import { type ModelKeyTarget, modelKeyMisfit, runModelOrigin, withRunModelKey } from "./run-model-key.js";
import type { AgentEntry } from "./agents-store.js";
import type { StartDeps } from "./runs-over-store.js";
import { runRevision } from "./default-tools.js";
import { planeFor } from "./tool-plane.js";
import { toolingOf } from "./tools.js";
import { isObject, type Json } from "./validate.js";

/** The kind of a message's `model_access` that moves the run to the key sent with it; any other is the run's own login's. */
export const MODEL_KEY_ACCESS = "model_key" as const;

/** The provider an agent names OpenAI's models under when a key pays for them. */
const OPENAI_MODELS = "openai";

const issue = (code: string, message: string, reason = "not_allowed", field: string = MODEL_ACCESS_FIELD): InputIssue => ({ field, reason, code, message });

/** What is wrong with a message body that asks for a move, before anything is read of the run. `keySent`: it hands a
 *  `model_key`, which an ask for an earlier answer alone (`resolve_only`) leaves out. */
export function moveBodyIssues(body: Json, keySent: boolean): InputIssue[] {
  const value = body[MODEL_ACCESS_FIELD];
  if (value === undefined) return [];
  const signIn = modelAccessOf(value) !== undefined;
  if (!signIn && (!isObject(value) || value.kind !== MODEL_KEY_ACCESS || Object.keys(value).length !== 1)) {
    return [issue(MODEL_ACCESS_CODES.shape, 'On a message, model_access is { "kind": "model_key" }, and the run leaves its host\'s model login for the model_key sent with it, or the run\'s own model_access as its start takes it, with a higher generation, and the run goes on at that newer sign-in.', "wrong_type")];
  }
  const out: InputIssue[] = [];
  if (signIn && keySent) out.push(issue(MODEL_ACCESS_CODES.modelKey, "A run that goes on at a newer sign-in of its host's model login takes no model_key: its model requests go on the login alone.", "not_allowed", "model_key"));
  if (!signIn && !keySent && body.resolve_only !== true) out.push({ field: "model_key", reason: "missing", code: MODEL_ACCESS_CODES.moveKey, message: "Send model_key with model_access: the key that pays for the run from this message on." });
  if (body.expect_mode !== undefined && body.expect_mode !== "follow_up") out.push(issue(MODEL_ACCESS_CODES.moveTurn, "A message with model_access starts the run's next turn: send expect_mode follow_up, or none.", "not_allowed", "expect_mode"));
  for (const field of ["question_asked_at", "trigger_firing", "max_cost_usd"]) if (body[field] !== undefined) out.push(issue(MODEL_ACCESS_CODES.moveTurn, `A message with model_access starts the run's next turn, so it takes no ${field}.`, "not_allowed", field));
  return out;
}

/** What a move writes over the launch. */
export interface AccessMove {
  /** Where its model requests go once moved, for a move that changes who pays: the model on its key's route, or on its
   *  host's login (`hostLogin`), which no key pays for. */
  readonly target?: ModelKeyTarget;
  /** The moved launch body from the one the run has when the message is written; throws where another message moved it. */
  relaunch(body: unknown, moved: ModelAccessMoved): Json;
}

/** The refusal of a second move of a run that moves once (a Claude login's). */
export const alreadyMoved = (): ApiError =>
  new ApiError("not_continuable", "This run already moved to a model key. Send its messages without model_access, with a model_key as any run on a key takes one.", { details: { reason: MODEL_ACCESS_CODES.moved } });
const notOnLogin = (moved: boolean): ApiError =>
  moved ? alreadyMoved() : invalid([issue(MODEL_ACCESS_CODES.moveNoLogin, "This run is not on a model login its host supplies, so there is nothing to move: send the message without model_access.")]);

/** The move of the run whose launch body is `launch` to `access`: a newer sign-in of the connection it is on, or, where a
 *  ChatGPT login's run moved to a model key, back to that login at the generation it left or a later one. The run's own
 *  login is read again from the body the message is written over, so a run never goes back to an earlier generation, and
 *  one whose CLI's network is held (`egress`) stays held whatever `access` says. */
export function signInMoveOf(launch: unknown, access: ModelAccess): AccessMove {
  const leftOf = (body: unknown) => (isObject(body) && body.model_access === undefined ? readModelAccessMoves(body.model_access_moves) : undefined);
  const relaunch = (body: unknown, moved?: ModelAccessMoved): Json => {
    const left = leftOf(body);
    const own = left?.login ?? (isObject(body) ? keptModelAccessOf(body.model_access) : undefined);
    if (!isObject(body) || !own) throw notOnLogin(isObject(body) && body.model_access_moved !== undefined);
    if (access.provider !== own.provider || access.connectionId !== own.connectionId) {
      throw invalid([issue(MODEL_ACCESS_CODES.moveConnection, "This run is on another model login: a message moves it to a newer sign-in of its own provider and connection_id alone, never to another connection.")]);
    }
    if (left ? access.generation < own.generation : access.generation <= own.generation) {
      throw invalid([issue(MODEL_ACCESS_CODES.moveGeneration, access.generation === own.generation
        ? `This run is already on generation ${own.generation}: send the message without model_access to go on with it.`
        : `This run is on generation ${own.generation}, and ${access.generation} is an earlier one: a run moves to a higher generation alone.`)]);
    }
    const model_access = modelAccessBody(own.egress ? { ...access, egress: own.egress } : access);
    if (!left) return { ...body, model_access };
    // Back on the login: its model there, and its web tools with no ranking, as a start on it has them (planeFor hostLogin).
    const { model_access_moved: _key, plane, ...rest } = body;
    return {
      ...rest, model: { ...left.loginModel }, ...(plane !== undefined ? { plane: { ...(isObject(plane) ? plane : {}), jev: "off" } } : {}), model_access,
      model_access_moves: modelAccessMovesBody({ ...left, moves: [...left.moves, ...(moved ? [{ ...moved, to: HOST_LOGIN } as const] : [])] }),
    };
  };
  relaunch(launch); // Every refusal comes before anything is written.
  const left = leftOf(launch);
  return { ...(left ? { target: { kind: "agentic", model: left.loginModel, hostLogin: true } } : {}), relaunch };
}

/** The move of the run `launch` started (revision `revision` of `entry`'s agent) to `key`, checked as a start on that key
 *  is: its model is one the key's route serves, and the agent can run on it here. Every refusal comes before
 *  anything is written. `keys`: the names of the tool keys the message hands. */
export async function keyMoveOf(
  deps: Pick<StartDeps, "modelOf" | "runnable" | "planeEnv" | "toolSettings">, env: NodeJS.ProcessEnv,
  entry: AgentEntry, revision: Revision, launch: RunLaunch | undefined, key: string, keys: readonly string[],
): Promise<AccessMove> {
  if (!launch?.modelAccess) throw notOnLogin(launch?.modelAccessMoved !== undefined);
  const own = launch.model!;
  const refuse = (why: string) => invalid([issue(MODEL_ACCESS_CODES.moveModel, `Not moved: the run stays on ${own.modelId}, and ${why}`, "not_an_option", "model_key")]);
  const { provider } = launch.modelAccess;
  if (provider === GO_HOST_LOGIN) throw refuse("no route here takes a key for an OpenCode Go plan's model.");
  // A ChatGPT login's agent names a plan's model, which no key pays for: on a key it is OpenAI's model of the same id, as
  // an agent that names that one is routed here.
  const keyed = provider === "chatgpt" ? ({ ...revision, body: { ...revision.body, model: `${OPENAI_MODELS}/${own.modelId}` } } as Revision) : revision;
  // The model as its agent names it (the gateway's Claude model, say), which a start on a key would pin, where it is
  // still the login's own; else the login's, on Anthropic's route. Never another model.
  const named = await deps.modelOf(entry, keyed).catch((error: unknown) => {
    if (provider === "chatgpt" && (error instanceof HarnessUnavailable || error instanceof NoModelHere)) return undefined; // No key of the server's, nor a gateway: refused below.
    throw error;
  });
  const sameModel = (model: { readonly provider: string; readonly modelId: string }): boolean =>
    provider === "chatgpt" ? model.modelId === own.modelId || model.modelId === `${OPENAI_MODELS}/${own.modelId}` : hostLoginModel(model, MODEL_PROVIDER)?.modelId === own.modelId;
  const target = (provider === "chatgpt" ? [named] : [named, own])
    .filter((model) => model !== undefined && sameModel(model))
    .map((model): ModelKeyTarget & { model: NonNullable<typeof model> } => ({ kind: revision.kind, model: model! }))
    .find((one) => modelKeyMisfit(env, one) === undefined);
  if (!target) throw refuse(modelKeyMisfit(env, { kind: revision.kind, model: provider === "chatgpt" ? { provider: OPENAI_MODELS, modelId: own.modelId } : own }) ?? "no route here takes a key for it.");
  const asRun = runRevision(keyed, launch);
  // Its computer is checked in the region of the disk the run is on, whatever disk its agent has by now.
  const disk = launch.archilDisk;
  await deps.runnable(asRun, launch.place, { capped: launch.maxCostUsd !== undefined, carried: keys, agent: entry.agent.id, ...(disk ? { namedDisk: disk.diskId } : {}), ...(disk?.region ? { diskRegion: disk.region } : {}) });
  const wire = provider === "chatgpt" ? "openai-responses" : "anthropic-messages";
  const sentAs = providerFor(wire, withRunModelKey(env, { origin: runModelOrigin(env)!, key: () => key }), target.model, HOST_LOGIN_HARNESSES[provider]).modelId;
  const lacks = await gatewayRefusesKey(env, key, sentAs);
  if (lacks !== undefined) throw refuse(`${lacks}.`);
  // Its tools' providers stay as its start resolved them: only the ranking the login kept off comes back.
  const { jev } = planeFor(deps.planeEnv(), await toolingOf(asRun), deps.toolSettings(), { capped: launch.maxCostUsd !== undefined, run: true });
  return {
    target,
    relaunch: (body, moved) => {
      if (!isObject(body) || body.model_access === undefined) throw notOnLogin(isObject(body) && body.model_access_moved !== undefined);
      const { model_access: login, plane, ...rest } = body;
      const { jev: _off, ...kept } = isObject(plane) ? plane : {};
      const model = { provider: target.model.provider, modelId: target.model.modelId };
      // The login as the body the message is written over has it: another message may have moved it to a newer sign-in.
      const left = keptModelAccessOf(login);
      const before = readModelAccessMoves(body.model_access_moves)?.moves ?? [];
      return {
        ...rest, model,
        ...(plane !== undefined ? { plane: { ...kept, ...(jev ? { jev } : {}) } } : {}),
        model_access_moved: modelAccessMovedBody(moved),
        ...(left?.provider === "chatgpt" ? { model_access_moves: modelAccessMovesBody({ login: left, loginModel: { provider: own.provider, modelId: own.modelId }, keyModel: model, moves: [...before, { ...moved, to: MODEL_KEY_ACCESS }] }) } : {}),
      };
    },
  };
}

/** Which payer each turn of a run started on its host's login ran on (a run read's `model_payer`): the login's up to and
 *  with `moved.after_turn`, the key's from the message `moved.message_id` on. A run on a ChatGPT login, which may move more
 *  than once, has each move in `moves`, oldest first, and `moved` while it is on a key. Undefined for any other run. */
export const modelPayerOf = (launch: Pick<RunLaunch, "modelAccess" | "modelAccessMoved" | "modelAccessMoves"> | undefined): Json | undefined => {
  const said = (moved: ModelAccessMoved): Json => ({ after_turn: moved.afterTurn, message_id: moved.messageId, at: new Date(moved.at).toISOString() });
  const moves = launch?.modelAccessMoves ? { moves: launch.modelAccessMoves.moves.map((one) => ({ to: one.to, ...said(one) })) } : {};
  if (launch?.modelAccess) return { now: launch.modelAccess.kind, ...moves };
  const moved = launch?.modelAccessMoved;
  return moved && { now: MODEL_KEY_ACCESS, moved: said(moved), ...moves };
};
