import type { Revision } from "../agent-rows.js";
import { COVER_MAX, HANDED_SECRET_FIELDS } from "../body-fields.js";
import { composioMadeKey, composioPerRun } from "../composio-made.js";
import { ownersComposioUsers, ownersUser } from "../composio-owners.js";
import { COMPOSIO_PER_RUN, type ComposioControl, composioServerId } from "../composio-preset.js";
import { ApiError, type InputIssue, invalid } from "../errors.js";
import { noRunToken } from "../existing-computer-start.js";
import { RETIRED_MAX, retiredValues } from "../handed-values.js";
import { RUN_LEARNING_FOLLOW_UP_NEEDS_KEY } from "../learning-setting.js";
import { mcpAuthOf } from "../mcp-probe.js";
import type { McpServersOverStore } from "../mcp-servers-store.js";
import { getMcpServer } from "../mcp-store.js";
import { declaredKeys, keysOwed, keysOwedRefusal, type RunKeys, runKeysOf, undeclaredKeys } from "../run-keys.js";
import { readLaunchBody } from "../run-launch.js";
import { HOST_LOGIN_KEY, type ModelKeyTarget, modelKeyMisfit, modelKeyOf, modelKeyRequired, runModelOrigin, serverKeyMissing } from "../run-model-key.js";
import { MODEL_ACCESS_CODES } from "../model-access.js";
import { runTokenOf } from "../onepassword/run-token.js";
import type { StartOptions } from "../runs-over-store.js";
import { type LaunchSealed, openRunLaunch, type RunLaunchSecrets, type RunMcpAuth, sealRunLaunch, type Store } from "../store/index.js";
import { isObject, type Json, unknownFields } from "../validate.js";
import { inWorkspace, outsideWorkspace, workspaceNow } from "../workspace-scope.js";

/** A run body's launch secrets, checked (handedLaunchSecrets): its MCP credentials, its own model key and tool keys, and
 *  its own 1Password service account token (onepassword/run-token.ts). */
type Handed = { mcp?: RunMcpAuth; model?: string; keys?: RunKeys; onepassword?: string; cover?: readonly string[]; earlierGone?: true };

/** The values of a body's `cover`: what earlier turns were handed, in the shape they were handed it, kept as values alone
 *  (store/seal.ts RunLaunchSecrets.cover). A server's name in it need name none saved here. No refusal quotes a value. */
function coverOf(value: unknown, issues: InputIssue[]): string[] {
  if (!Array.isArray(value) || value.length > COVER_MAX) return void issues.push({ field: "cover", reason: Array.isArray(value) ? "too_many" : "wrong_type", message: `cover is a list of up to ${COVER_MAX} objects, each with onepassword_token, mcp_auth or both` }), [];
  const out = new Set<string>();
  for (const [at, one] of value.entries()) {
    const field = `cover[${at}]`;
    if (!isObject(one)) {
      issues.push({ field, reason: "wrong_type", message: "Each entry of cover is an object with onepassword_token, mcp_auth or both." });
      continue;
    }
    const found: InputIssue[] = unknownFields(one, ["onepassword_token", "mcp_auth"]);
    const token = one.onepassword_token === undefined ? undefined : runTokenOf(one.onepassword_token, found);
    const mcp = one.mcp_auth === undefined ? {} : mcpAuthOf(one.mcp_auth, found) ?? {};
    issues.push(...found.map((issue) => ({ ...issue, field: `${field}.${issue.field}` })));
    if (token) out.add(token);
    for (const entry of Object.values(mcp)) {
      const values = "composio" in entry ? [entry.composio.user_id, entry.composio.connected_account_id] : Object.values(entry.headers);
      for (const each of values) if (each) out.add(each);
    }
  }
  if (out.size > RETIRED_MAX) issues.push({ field: "cover", reason: "too_many", message: `cover names up to ${RETIRED_MAX} values in all` });
  return [...out];
}

interface LaunchSecretDeps {
  readonly store: Parameters<typeof ownersComposioUsers>[0] & {
    readonly runs: Pick<Store["runs"], "launch" | "get">;
    readonly agents: Pick<Store["agents"], "revision">;
  };
  readonly mcpStore: Parameters<typeof getMcpServer>[0] & { readonly settings: Pick<Store["settings"], "get"> };
  readonly mcpServers: Pick<McpServersOverStore, "tokenBinding">;
  readonly options: { apiOnly?: boolean; runKeys?: boolean; composioControl?: ComposioControl };
  readonly stopping: Pick<AbortController, "signal">;
  readonly sealKey: Buffer;
  getEnv(): NodeJS.ProcessEnv;
  /** Refuses a start or a message that hands `onepassword_token` while a runner of an earlier build that does not know it
   *  is there (runner/presence.ts refuseRunOnePasswordWhileEarlierRunner). 503 unavailable, retryable: nothing written. */
  refuseRunOnePassword?(): Promise<void>;
  /** What the earlier runs that run `runId`'s files came from said (earlier-run.ts EarlierRuns.saidFor). */
  saidFor?(runId: string): Promise<Readonly<Record<string, readonly string[]>>>;
}

const NEEDS_KEY = "This run was started with on_model_key_spent \"wait\": it spends only its caller's model keys, so send model_key with a message that starts a turn.";

export function runLaunchSecrets({ store, mcpStore, mcpServers, options, stopping, sealKey, getEnv, refuseRunOnePassword, saidFor }: LaunchSecretDeps) {
  /** A run body's launch secrets taken out of it, before anything else reads the body: `mcp_auth`, the credentials a run's
   *  caller hands its per_run MCP servers for this run alone (mcp-probe.ts mcpAuthOf), and `model_key`, the run's own model
   *  key (run-model-key.ts), such as a LiteLLM virtual key minted for it. They never reach the run's saved body, its
   *  timeline, an idempotency fingerprint (a retry with a fresh credential or key replays its first answer) or a log: only
   *  the seal made of them, sealed for the run's id into its launch row (store/seal.ts sealRunLaunch), each MCP credential
   *  bound to its server's origin then and the model key to the gateway's (AGENT_MODEL_BASE_URL). `handed` is called only
   *  for new work, inside the request's idempotent work: there each mcp_auth entry must name a saved per_run server, and
   *  the model key must be text, else 422, nothing written. A retry its key already answered replays that answer even
   *  when the server has since changed or gone, since it does no new work. `keys`, the run's own tool keys (run-keys.ts),
   *  go the same way: each a tool key name to its value as text, else 422 by name, never with the value; whether the
   *  run's revision reads each is its start's check (prepareLaunch), by name alone. `by`: who hands them (handedBy). A
   *  per-run Composio binding is sealed with it, and the token's binding of a Composio user the owner connects here
   *  (composio-owners.ts, read at this check) is 422 at its composio_user_id, nothing written. `handed(workspace)`: the
   *  run's workspace (its agent's: null for none), whose servers its claim reads (mcp-workspace.ts runMcp), so each entry
   *  is checked against the server the run calls by that name, whoever starts it; omitted, the request's. */
  function handedLaunchSecrets(body: Json, by: "token" | "owner", byServer = false): { body: Json; handed: (workspace?: string | null) => Promise<Handed> } {
    // What is taken off the body is HANDED_SECRET_FIELDS (body-fields.ts), the list body-fields.test.mjs holds to the
    // documented bodies: a field read here but not listed there stays on the body, and its field check refuses it.
    const secret = (field: string) => (HANDED_SECRET_FIELDS as readonly string[]).includes(field);
    if (HANDED_SECRET_FIELDS.every((field) => body[field] === undefined)) return { body, handed: async () => ({}) };
    const rest: Json = Object.fromEntries(Object.entries(body).filter(([field]) => !secret(field)));
    const { mcp_auth, model_key, keys: given, onepassword_token, cover: covers } = body;
    if (covers !== undefined && !byServer) throw new ApiError("forbidden", "Only a server token can set cover.", { details: { reason: "server_token_only", field: "cover" } });
    const handed = async (workspace?: string | null): Promise<Handed> => {
      const target = workspace === undefined ? workspaceNow() : (workspace ?? undefined);
      if (target !== workspaceNow()) return target === undefined ? outsideWorkspace(() => handed()) : inWorkspace(target, () => handed());
      const issues: InputIssue[] = [];
      const mcp = mcp_auth === undefined ? undefined : mcpAuthOf(mcp_auth, issues);
      const auth: Record<string, RunMcpAuth[string]> = {};
      let owners: Set<string> | undefined;
      for (const [server, entry] of Object.entries(mcp ?? {})) {
        // The server a run in the workspace calls by this name, as its claim reads it (mcp-workspace.ts): the workspace's
        // own, else the shared one, each read and checked in its own reach.
        const own = workspaceNow() !== undefined && (await getMcpServer(mcpStore, server)) !== undefined;
        const reading = <T,>(work: () => Promise<T>): Promise<T> => (own ? work() : outsideWorkspace(work));
        const row = await reading(() => getMcpServer(mcpStore, server));
        const field = `mcp_auth.${server}`;
        if (!row) {
          issues.push({ field, reason: "not_an_option", message: `No MCP server ${server} is saved here.` });
          continue;
        }
        // A per-run Composio server takes a binding (its key is its own); a per_run server takes headers; no other takes either.
        const perRunComposio = composioPerRun(row, await reading(() => mcpStore.settings.get(composioMadeKey(server))));
        if ("composio" in entry) {
          // A token's binding never calls as a user the owner calls as here (composio-owners.ts), one refusal per profile: on
          // API-only, where every caller is the token, McpServersOverStore.tokenBinding (which also checks a named account
          // is listed under the user); on the full profile, the token's binding here. The owner's session binds any user.
          const refused = perRunComposio && options.apiOnly ? await reading(() => mcpServers.tokenBinding(server, row, entry.composio, field, options.composioControl ?? {}, stopping.signal)) : undefined;
          if (!perRunComposio) issues.push({ field, reason: "not_an_option", message: `The MCP server ${server} is not a per-run Composio server: only one saved through the Composio preset with user_id "${COMPOSIO_PER_RUN}" takes a Composio account from a run.` });
          else if (refused) issues.push(refused);
          else if (!options.apiOnly && by === "token" && ownersUser((owners ??= await ownersComposioUsers(store)), entry.composio.user_id)) issues.push({ field: `${field}.composio_user_id`, reason: "not_allowed", message: "That composio_user_id is a Composio user the owner connects on this install: a run the API token starts or messages binds its own person's Composio user, never the owner's." });
          else {
            const serverId = composioServerId(row.url);
            if (!serverId) issues.push({ field, reason: "not_an_option", message: `The saved address of ${server} has no Composio server ID.` });
            else auth[server] = { composio: { ...entry.composio, by, scope: { workspace: target ?? null, serverId } }, origin: new URL(row.url).origin };
          }
        } else if (row.auth === "per_run") auth[server] = { headers: entry.headers, origin: new URL(row.url).origin };
        else issues.push({ field, reason: "not_an_option", message: perRunComposio ? `The MCP server ${server} takes a Composio account from each run, not headers: send {"composio_user_id": "<user>", "connected_account_id": "ca_..."} (the account optional).` : `The MCP server ${server} keeps its own credential (auth ${row.auth}): only a per_run server takes one from a run.` });
      }
      const model = model_key === undefined ? undefined : modelKeyOf(model_key, issues);
      const keys = given === undefined ? undefined : runKeysOf(given, issues);
      const onepassword = onepassword_token === undefined ? undefined : runTokenOf(onepassword_token, issues);
      const cover = covers === undefined ? undefined : coverOf(covers, issues);
      if (issues.length) throw invalid(issues);
      // A runner that does not know the token would claim the run without it: refused while one is there. An empty
      // one hands no token.
      if (onepassword) await refuseRunOnePassword?.();
      // An empty set (keys, mcp or the token) is kept: on a message it replaces the run's with none (on a start, none is
      // what it has).
      return { ...(mcp_auth !== undefined ? { mcp: auth } : {}), ...(model !== undefined ? { model } : {}), ...(keys !== undefined ? { keys } : {}), ...(onepassword !== undefined ? { onepassword } : {}), ...(cover?.length ? { cover } : {}) };
    };
    return { body: rest, handed };
  }

  /** The start option naming the tool keys `handed` carries, by name (runs-over-store StartOptions.keys). */
  const carriedOf = (handed: Handed): { keys?: readonly string[]; ownModelKey?: true } => ({ ...(handed.keys ? { keys: Object.keys(handed.keys) } : {}), ...(handed.model !== undefined ? { ownModelKey: true as const } : {}) });

  /** The 422 for a model key where the run's model never takes it (run-model-key.ts modelKeyMisfit), at `model_key`. */
  const misfit = (why: string) => invalid([{ field: "model_key", reason: "not_an_option", message: why, ...(why === HOST_LOGIN_KEY ? { code: MODEL_ACCESS_CODES.modelKey } : {}) }]);

  /** A start's launch seal of `handed` (handedLaunchSecrets), made once the start prepared the run's launch: a model key
   *  where the run's model never takes it is refused (modelKeyMisfit), and a start that hands other secrets but no key
   *  is refused where the server holds no key for the run's route (serverKeyMissing). Undefined when nothing is handed,
   *  an empty mcp_auth and an empty onepassword_token among it:
   *  the start's own check (runs-over-store keyedOrRefused) refuses that one where it has no key to spend. */
  function startSeal(handed: Handed): StartOptions["sealed"] {
    if (!Object.keys(handed.mcp ?? {}).length && handed.model === undefined && handed.keys === undefined && !handed.onepassword && !handed.cover) return undefined;
    return (runId, _launch, target) => {
      if (handed.model !== undefined) {
        const why = modelKeyMisfit(getEnv(), target);
        if (why) throw misfit(why);
      } else if (serverKeyMissing(getEnv(), target)) throw modelKeyRequired(false, getEnv());
      const origin = runModelOrigin(getEnv());
      return sealRunLaunch(sealKey, runId, { ...(handed.mcp ? { mcp: handed.mcp } : {}), ...(handed.model !== undefined && origin ? { model: { key: handed.model, origin } } : {}), ...(handed.keys ? { keys: handed.keys } : {}), ...(handed.onepassword ? { onepassword: handed.onepassword } : {}), ...(handed.cover ? { cover: handed.cover } : {}) });
    };
  }

  /** What a turn is sealed with to be cut alone: `retired`, and what the earlier runs said (`again`, over what the turn was
   *  sealed with before, `was`), so it is cut and counted this turn too, where there is room for it (RunLaunchSecrets.said). */
  const withSaid = (retired: readonly string[], was: RunLaunchSecrets["said"], again: RunLaunchSecrets["said"]): Pick<RunLaunchSecrets, "retired" | "said"> => {
    const said = { ...again, ...was };
    const both = [...new Set([...retired, ...Object.values(said).flat()])];
    return both.length > RETIRED_MAX ? { retired, ...(was ? { said: was } : {}) } : { retired: both, said };
  };
  /** The same for a message that hands run `runId` nothing: what the launch holds stays as it is beside it. */
  async function sealedAgain(runId: string): Promise<LaunchSealed | undefined> {
    const again = await saidFor?.(runId);
    if (!again || !Object.keys(again).length) return undefined;
    return (current) => {
      const held = openRunLaunch(sealKey, runId, current);
      return !held || held.lost ? current : sealRunLaunch(sealKey, runId, { ...held, ...withSaid(held.retired ?? [], held.said, again) });
    };
  }

  /** A message's launch secrets for run `run` (its kind and launch as stored): what it hands replaces that part of the
   *  run's, inside the write that takes the message (store LaunchSealed: a function of what the launch holds then), and a
   *  part it does not hand is kept as the run holds it (none after its turn's end erased it). A model key is refused
   *  where the run's model never takes it. One is required where the server holds no key for the run's route and the
   *  run holds none when the message is written (its last turn ended): 422 model_key_required from inside that write,
   *  which then writes nothing, so a turn never starts with no key to spend. Its `keys` replace the run's whole, each one
   *  its revision reads (else 422 by name); under the run-keys setting, a message that would leave the run without a tool
   *  key its template declared and this host does not hold (its last turn's end erased them) is refused, 409, nothing
   *  written. A value the run held that the message replaces is kept sealed as `retired`, only to be cut, until the turn's
   *  end erases the seal; where what the run holds does not open here, or past RETIRED_MAX values replaced, the seal says
   *  so (`lost`), and the run is withheld until its end, which counts nothing (handed-values.ts launchValuesOf). `moved`:
   *  where its model requests go once this message moved the run to a model key, or back to its host's login
   *  (model-access-move.ts), over its launch's. `on`: the version of its agent the message names (run-revision-move.ts),
   *  whose tool keys count. The run's turn on it holds what this message hands and nothing it held before: credentials the
   *  message leaves out are gone in its write, all but a model key. */
  async function messageSeal(run: { id: string; kind: string; existingComputer?: true }, handed: Handed, moved?: ModelKeyTarget, on?: Revision): Promise<LaunchSealed | undefined> {
    if (run.existingComputer && handed.onepassword) throw invalid([noRunToken()]);
    const launch = readLaunchBody((await store.runs.launch(run.id)).body);
    // A held run its model kept from running takes no message (runs-over-store.ts message refuses it in its create's
    // words): nothing to seal, and no key check answers before that refusal (its launch pins no model to check).
    if (launch?.hold?.refused) return undefined;
    const target: ModelKeyTarget = moved ?? { kind: run.kind, model: launch?.model, native: Boolean(launch?.native), ...(launch?.modelAccess ? { hostLogin: true as const } : {}) };
    if (handed.model !== undefined) {
      const why = modelKeyMisfit(getEnv(), target);
      if (why) throw misfit(why);
    }
    const row = !on && (handed.keys || options.runKeys) ? await store.runs.get(run.id) : undefined;
    const revision = on ?? (row ? await store.agents.revision(row.revisionId) : undefined);
    if (handed.keys) {
      const undeclared = undeclaredKeys(Object.keys(handed.keys), revision ? await declaredKeys(revision as unknown as Revision) : []);
      if (undeclared.length) throw invalid(undeclared);
    }
    const owed = options.runKeys && revision ? keysOwed(revision, getEnv(), []) : [];
    const needsKey = handed.model === undefined && serverKeyMissing(getEnv(), target);
    // A run that asked to learn with its own settings spends its own key alone, its learning work with it: a message that
    // brings none, to a run whose key its last turn's end erased, would reopen it on the server's. Refused from inside the
    // write, whatever key the server holds: 400 learning_needs_cap, nothing written, no claim.
    // So does a run started to wait on a spent key (`on_model_key_spent`): it waits for its caller's next key, and its
    // spent-key end erased the last one.
    const waits = launch?.onModelKeySpent === "wait";
    const ownKeyOnly = handed.model === undefined && (launch?.learning?.settings !== undefined || waits);
    if (handed.mcp === undefined && handed.model === undefined && handed.keys === undefined && handed.onepassword === undefined && !handed.cover && !handed.earlierGone && !needsKey && !ownKeyOnly && !owed.length && !moved?.hostLogin && !on) return launch?.filesFromRun ? sealedAgain(run.id) : undefined;
    const origin = runModelOrigin(getEnv());
    const again = launch?.filesFromRun ? await saidFor?.(run.id) : undefined;
    return (current) => {
      const opened = openRunLaunch(sealKey, run.id, current);
      const held = opened ?? {};
      const mcp = handed.mcp ?? (on ? undefined : held.mcp);
      // A run moved back to its host's login holds no model key: one it still held is only cut from here on (`retired`).
      const model = handed.model !== undefined && origin ? { key: handed.model, origin } : moved?.hostLogin ? undefined : held.model;
      const keys = handed.keys ?? (on ? undefined : held.keys);
      // A message that hands no token keeps the run's; one that hands one replaces it from the run's next claim on, an
      // empty one with none.
      const onepassword = handed.onepassword ?? (on ? undefined : held.onepassword);
      if (!model && ownKeyOnly) throw waits ? new ApiError("model_key_required", NEEDS_KEY, { fields: [{ field: "model_key", reason: "missing", message: NEEDS_KEY }] }) : new ApiError("learning_needs_cap", RUN_LEARNING_FOLLOW_UP_NEEDS_KEY);
      if (!model && needsKey) throw modelKeyRequired(true, getEnv());
      const unpaid = owed.length && revision ? keysOwed(revision, getEnv(), Object.keys(keys ?? {})) : [];
      if (unpaid.length) throw keysOwedRefusal(unpaid);
      const next = { ...(mcp ? { mcp } : {}), ...(model ? { model } : {}), ...(keys ? { keys } : {}), ...(onepassword ? { onepassword } : {}) };
      // What the turn is counted for beside its own stands until its end, whatever a later message hands.
      const cover = [...new Set([...(held.cover ?? []), ...(handed.cover ?? [])])].slice(0, RETIRED_MAX);
      const { cover: _cover, ...was } = held;
      const beside = { ...(cover.length ? { cover } : {}), ...(handed.earlierGone || held.earlierGone ? { earlierGone: true as const } : {}) };
      const replaced = retiredValues(was, next);
      const lost = opened === undefined || held.lost === true || replaced.length > RETIRED_MAX;
      return sealRunLaunch(sealKey, run.id, { ...next, ...beside, ...(lost ? { lost: true as const } : withSaid(replaced, held.said, again)) });
    };
  }

  return { handedLaunchSecrets, carriedOf, startSeal, messageSeal };
}
