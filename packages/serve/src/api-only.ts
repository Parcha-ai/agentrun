// The API-only profile (AGENTRUN_API_ONLY=1): a server that runs behind its caller's backend serves the run routes and a
// deploy's routes alone, and refuses every other address before anything else reads the request: the console at "/" and
// its assets, sign-in and setup, settings but the MCP servers' names and Composio IDs, a Composio server's save and the delete of a server
// (the secret-write gate lets the token save over or delete only a server it saved, mcp-secret-writes.ts), the MCP
// endpoint, triggers but their reads, their turn on or off (apiOnlyTriggerEdit: a request in a workspace edits any field)
// and a firing's release (which the launch hook's host sends), the hooks but a webhook trigger's own with the launch hook
// set, the rest of agents and templates.
// Off by default.
import { API_ONLY_ENV } from "./env-switch.js";
import { TOKEN_SAVED_MCP_AUTHS } from "./mcp-api-only-origins.js";
import type { InputIssue } from "./errors.js";
import { FILE_CONTENT } from "./file-content.js";
import { NOT_SET_UP } from "./runnable.js";
import { isLiveRoute, type Route } from "./http-routes.js";
import { LAUNCH_HOOK_SECRET_ENV, LAUNCH_HOOK_URL_ENV } from "./trigger-launch-hook.js";
import { WORKSPACE_NAME } from "./workspace-scope.js";

/** The held computers' routes (computers-held.ts, server.ts's answers after heldRunOf), by name: every one of them an
 *  API-only server serves, to its token and in a workspace (API_ONLY_ROUTES, WORKSPACE_ROUTES). */
export const HELD_COMPUTER_ROUTES = [
  "listComputerProviders", "startHeldComputer", "listHeldComputers", "getHeldComputer", "releaseHeldComputer",
  "callHeldComputer", "execHeldComputer", "getHeldComputerExec", "pushHeldComputer", "openHeldComputerPort",
  "listComputerVolumes", "deleteComputerVolume",
] as const;

/** A backend's scripts (remote-script.ts): a script's start and its stream, a call's answer, and its stop. Every one of
 *  them an API-only server serves, to its token and in a workspace (API_ONLY_ROUTES, WORKSPACE_ROUTES). */
export const SCRIPT_ROUTES = ["startScript", "answerScript", "stopScript"] as const;

/** Named Projects and Missions over native teams + wakes: workspace-scoped and served on Mode 1 local-disk servers
 *  (including single-host `server-and-runner` with `--no-runner` sharing `--data`). Under `AGENTRUN_SHARED_STORE=1` or
 *  Archil Mode 2 (separate-disk servers or runners), local project routes and `project_id` return `501 unsupported_here`
 *  (`refuseLocalProjects`), while missions without `project_id` stay served. */
export const PROJECT_MISSION_ROUTES = [
  "listProjects", "createProject", "getProject", "listProjectFiles", "readProjectFile",
  "listMissions", "createMission", "getMission", "stopMission",
] as const;

/** The routes (server.ts ROUTES, by name) an API-only server serves. Past a run's own, why each group is here:
 *  - a run's hosted machine fetches computerd with the token its create minted, not the server's;
 *  - the computers list and the Archil settings are read before a launch, naming keys, never a value;
 *  - an agent its inline runs made has its disk, its delete and its runs' purges sent by the backend that made it. A run
 *    of an agent made here is purged too (deleteRun): the token may archive and delete that whole agent below, every
 *    run of it purged, so one run of it is no more;
 *  - a run's computer, take-over, hand-back and viewer link go to the backend, which has no owner's session here;
 *  - a backend reads what its agents learned (loop, promotions, audits, cost per run, a run's learning), cut as the
 *    console's, and resets it (deleteAgentLearning: the agent and its runs kept) when it erases what an agent learned;
 *  - a run's usage lines (what its cost.usd joins, by meter) and trace spans are reads of that run alone, cut as its timeline is;
 *  - a backend shares a run it ran (getRunExport, run-export.ts): an ended run's agentrun.share/1 bundle, every string
 *    cut by the scrubber as on the full server, its ?restore= a stateless re-export of cuts a preview may restore. A
 *    workflow run's bundle carries its graph, cut, though getRunGraph stays refused here; the share page (/share/{run})
 *    is the console's, refused with the rest of it;
 *  - an operator or a scaler reads the runners' capacity (getCapacity, capacity.ts) from the server whose runners run apart;
 *  - a backend reads the saved MCP servers' names (listMcpServerNames) and a saved Composio server's ID
 *    (getMcpServerComposioId), never a URL or a credential;
 *  - a backend reads the prices this server meters computer and browser time at (getPrices, prices.ts), to bound a run's
 *    budget in this server's figures before its launch: decimal prices and their source, never a key or an address;
 *  - a backend uploads an agent's package (importTemplate, as {files} alone: a GitHub source is refused in this profile's
 *    words, template-import.ts), which an apply then makes into its agent;
 *  - a backend that deploys agents here applies their template, reads the agent and its revisions, moves its current
 *    revision back, and archives it before its delete (or unarchives it, the triggers its archive turned off on again
 *    when the server has the launch hook, each one the apply would make). That is more than inline runs give its token:
 *    it makes agents and revisions that stay, archives and deletes any agent made here and purges any run of one, as the
 *    whole server's token does, and with the launch hook its apply makes schedule and feed triggers (never a webhook,
 *    whose secret its answer would not show). A trigger the apply can't make here is skipped, and said (apiOnlyTriggerSkipped). One
 *    the agent had before the profile stays as it was:
 *    without the hook, an enabled one that starts runs stays on, but each of its firings fails, starting no run here
 *    (triggers.ts HOOKLESS), until the hook is set or it is turned off (below);
 *  - a backend reads the triggers (their list, one, its firings) and turns one on or off (updateTrigger, `enabled` alone:
 *    apiOnlyTriggerEdit), since a trigger whose firings failed FAILURES_TO_PAUSE times in a row turns itself off and
 *    there is no console here to turn it on in. It turns one on under one rule: a schedule, a feed or a webhook (made in
 *    a workspace), with the launch hook. Making, deleting, firing a trigger, rotating its secret and changing any field but
 *    `enabled` stay refused to an unscoped request (a scoped one: WORKSPACE_ROUTES, where a webhook's make and its
 *    rotation show its signing secret once, and its edit takes any field);
 *  - with the launch hook, a webhook trigger's sender POSTs to its own hook (receiveHook on /v2/hooks/{trigger_id}, no
 *    token: its signature is the check, push-handler.ts), so the firing goes to the backend. Only a trigger it would
 *    turn on takes one (apiOnlyTurnsOn): any other id answers as one that names no trigger, and so does GitHub's hook,
 *    which every agent here shares. A path under a hook (Composio's) is not served;
 *  - an API-only server has no owner, so the token is the backend's own, as with take-over: it saves the Composio servers
 *    its agents need through the preset (saveComposioServer), saves over or deletes only a server it saved
 *    (mcp-secret-writes.ts tokenWriteOverRefused), and never writes a secret (secret-writes.ts). A Composio server names
 *    its key by api_key_env (one of COMPOSIO_KEY_ENVS, on the launcher's list of secrets, read at each use through secrets.ts
 *    secret, sent to Composio's origin alone: composio-made.ts composioEnvKey), and its body names no address or headers.
 *    The Composio listings (the toolkits, a toolkit's actions) read the catalog with that key, named the same way, for the
 *    backend's own picker. The names and Composio ID reads above disclose no URL or credential. The generic save
 *    (saveMcpServer) is apiOnlyMcpSave: the serve README's API-only section states it. Previews, refreshes, sign-ins
 *    and Composio's triggers stay refused;
 *  - the launch hook's host (the backend in front of this server) releases a firing it took and will start no run for
 *    (releaseTriggerFiring, triggers.ts release), so its trigger's room frees at once; with no launch hook the route is
 *    the route's own 422. It hands over what happened to a pull request that a run waits for (handPullRequestEvent,
 *    wake-pull-request.ts), or at a connection it waits on (handWakeEvent, wake-connection.ts); with no launch hook
 *    those routes are a 404;
 *  - the backend that charges for its users' fal jobs on its own fal key asks the price of each (quoteFalJob, fal-quote.ts):
 *    serve's pricer at the fal price it read, with its own token alone (never in a workspace: WORKSPACE_ROUTES leaves it
 *    out), stores nothing and holds no fal key. It lists the fal models this server can price (listFalModels,
 *    fal-catalog.ts falModelOptions: fal's public catalog less every model serve can't price), the same listing its
 *    picker reads, so its own catalog offers only models a job of can be priced: read with its own token alone, as the
 *    quote is, from fal's public catalog with no key, storing nothing;
 *  - a backend holds computers for its users' code (computers-held.ts, HELD_COMPUTER_ROUTES): the providers' ranking, a
 *    computer's start, read, list, calls, commands, push, port and release, and the named volumes a start kept. Each is
 *    on the operator's provider keys, which no route here saves, tests or reads (the settings routes stay refused); in a
 *    workspace each is that workspace's own (WORKSPACE_ROUTES);
 *  - a backend gives its users code mode over its own API (SCRIPT_ROUTES, remote-script.ts): a script runs here, jailed or
 *    not at all, and each call it makes goes back to the backend on the script's stream, which the backend makes as its
 *    user's own request and answers. This server answers none of them and holds nothing of the backend's; in a workspace
 *    a script is that workspace's own (WORKSPACE_ROUTES). */
export const API_ONLY_ROUTES: ReadonlySet<string> = new Set([
  "receiveEmbeddedEvent", // A reserved device may report an event to this installation only with a launch hook.
  "readOwnedPairing", "pairOwnedComputer", // A person's code is the credential, only where their computers are served.
  "pairEmbeddedDevice", // The code is the credential, accepted only with an embedded grant.
  ...HELD_COMPUTER_ROUTES,
  ...SCRIPT_ROUTES,
  ...PROJECT_MISSION_ROUTES,
  "createRun", "createInlineRun", "createMediaRun", "getComputerDaemon",
  "getRunComputer", "takeOverRunComputer", "handBackRunComputer", "createRunComputerViewer",
  "listComputers", "listRunningComputers", "getWorkspaceArchil", "getWorkspaceDisk", "ensureWorkspaceDisk", "deleteWorkspaceDisk", "listWorkspaceDiskFiles", "readWorkspaceDiskFile", "writeWorkspaceDiskFile", "deleteWorkspaceDiskFile", "importWorkspaceDiskFolder", "readSealedModelLogin", "writeSealedModelLogin", "deleteSealedModelLogin",
  "getAgentArchil", "deleteAgentArchil", "deleteAgent", "deleteAgentLearning", "deleteRun",
  "getLearningLoop", "listLearningPromotions", "listLearningAudits", "getLearningCost", "getRunLearning",
  "listKeptComputers", "endKeptComputer", "extendKeptComputer", "getRun", "getRunUsage", "getLiveRunUsage", "getRunTrace", "getRunChanges", "listRollouts", "listRunRollouts", "listRuns", "listAllRuns", "getTimeline",
  "sendMessage", "stopRun", "cancelRun", "raiseRunCap", "gradeRun",
  "listRunFiles", "listRunRecordings", "readRunFile", "getRunExport",
  "createFile", "listFiles", "getFile", "uploadFile", "deleteFile",
  "getCapabilities", "getCaller", "revokeCaller", "getHealth", "getLive", "getUsage", "getCapacity", "listMcpServerNames", "getMcpServerComposioId", "getPrices",
  "importTemplate", "applyTemplate", "getAgent", "listRevisions", "listAgentPanes", "setCurrent", "archiveAgent", "unarchiveAgent",
  "saveComposioServer", "deleteMcpServer", "releaseTriggerFiring", "handPullRequestEvent", "handWakeEvent",
  "listComposioToolkits", "listComposioTools", "quoteFalJob", "listFalModels",
  "listTriggers", "getTrigger", "listTriggerFirings", "getTriggerFiring", "getTriggerConversation", "updateTrigger",
  // Refused in its own words (403): it reads the machine's session files, which a server behind a backend does not have to give.
  "getWrapped",
]);

/** The routes a connected agent learns through: an SDK agent's run (startSdkRun) and a connected CLI's prompt window
 *  (startCliLearningRun), each compiled after it on the server's own model route, tied to no run's key. */
const CONNECTED_LEARNING_ROUTES = ["startSdkRun", "startCliLearningRun"];

/** Whether a server serves connected learning (capabilities.learning_model.kinds.connected.served): any server but an
 *  API-only (`apiOnly`) one, which serves it only where it serves one of those routes. */
export const servesConnectedLearning = (apiOnly: boolean): boolean => !apiOnly || CONNECTED_LEARNING_ROUTES.some((name) => API_ONLY_ROUTES.has(name));

/** The trigger sources an API-only server with the launch hook turns on and fires. A schedule and a feed fire on its own
 *  clock, and its apply makes them; a webhook, made with POST /triggers in a workspace alone (apiOnlyTriggerSkipped),
 *  fires on a signed request to its own hook (/v2/hooks/{trigger_id}, served with the launch hook: servedApiOnly). Each firing goes to the backend in front of it (trigger-launch-hook.ts), which starts the
 *  run through the API on its own keys and budget, never on this server's model key. A GitHub or Composio trigger is
 *  delivered to a hook every agent here shares, and an email trigger reads the account Settings → Email saves: none of
 *  them is made here, hook or not. */
export const API_ONLY_HOOKED_KINDS: ReadonlySet<string> = new Set(["schedule", "feed", "webhook"]);

/** Why an apply on an API-only server (and its dry run's plan) does not make `trigger` of the `packageName` template, or
 *  undefined for one it makes: a schedule or a feed when the server has the launch hook (`hooked`). Without it, those are
 *  not_set_up_here (set the hook and apply again); any other source is not_an_option, hook or not. A webhook is one of
 *  them: an apply's answer shows no signing secret (its Idempotency-Key record would keep it), so it is made with POST
 *  /triggers in a workspace alone, whose first answer shows it once. */
export function apiOnlyTriggerSkipped(packageName: string, trigger: { name?: unknown; source?: unknown }, hooked: boolean): { reason: typeof NOT_SET_UP | "not_an_option"; message: string } | undefined {
  const kind = trigger.source !== null && typeof trigger.source === "object" ? String((trigger.source as { kind?: unknown }).kind) : "";
  const name = `The ${packageName} template's trigger ${String(trigger.name).trim()} (${kind}) was not made`;
  if (kind === "webhook") return { reason: "not_an_option", message: `${name}: on this server (${API_ONLY_ENV}=1) a webhook trigger is made with POST /v2/triggers in a workspace (${WORKSPACE_NAME}) alone, whose first answer shows its signing secret once; an apply's answer shows none. Make it there, or start its runs through the API.` };
  const named = `${name}: this server serves the run API only (${API_ONLY_ENV}=1)`;
  if (!API_ONLY_HOOKED_KINDS.has(kind)) return { reason: "not_an_option", message: `${named}, which serves no route or setting a ${kind} trigger needs. Start its runs through the API instead.` };
  if (hooked) return undefined;
  return { reason: NOT_SET_UP, message: `${named} and has no launch hook, so its firings have nowhere to go. Start its runs through the API, or set the launch hook (${LAUNCH_HOOK_URL_ENV} and ${LAUNCH_HOOK_SECRET_ENV}) and apply again: each firing then goes to your backend, which starts its run.` };
}

/** Whether an API-only server turns on a trigger whose source is `kind` and whose target is `target` (its PATCH, its
 *  agent's unarchive): a hooked source (including a device for its granted backend) aimed at an agent,
 *  with the launch hook `hooked`, so each firing goes to the backend. A message_run firing never goes to the hook
 *  (triggers.ts): on, it would open its run on this server's keys. */
export function apiOnlyTurnsOn(kind: string, target: string, hooked: boolean, embedded = false): boolean {
  return hooked && target === "start_run" && (API_ONLY_HOOKED_KINDS.has(kind) || (embedded && kind === "device"));
}

/** A trigger body's `source` or `target` kind, when it names one as a string. */
const kindOf = (value: unknown): string | undefined => {
  const kind = value !== null && typeof value === "object" ? (value as { kind?: unknown }).kind : undefined;
  return typeof kind === "string" ? kind : undefined;
};

/** Why an API-only server does not make or keep a trigger whose source is `source` and whose target is `target` (each a
 *  kind, or undefined when the body names none), `verb` saying which was asked ("made", "changed"): none for a
 *  schedule, a feed or a webhook that starts an agent's runs, with the launch hook `hooked`. These words reach a
 *  workspace's own people through the backend in front of this server, so they name no server setting: the operator's
 *  side is in the README (#api-only). */
function notMadeHere(source: string | undefined, target: string | undefined, hooked: boolean, verb: "made" | "changed", embedded: boolean): InputIssue[] {
  const issues: InputIssue[] = [];
  if (source !== undefined && !API_ONLY_HOOKED_KINDS.has(source) && !(embedded && source === "device")) {
    issues.push({ field: "source.kind", reason: "not_an_option", message: `Triggers here are schedules, feeds and webhooks that start an agent's runs, so a ${source} trigger is not ${verb} here. Use a schedule, a feed or a webhook, or start its runs through the API.` });
  } else if (source !== undefined && !hooked) {
    issues.push({ field: "source.kind", reason: NOT_SET_UP, message: `Triggers are not set up on this server yet (it has no launch hook), so this ${source} trigger's firings would have nowhere to go and it is not ${verb} here. Start its runs through the API until its operator sets the launch hook.` });
  }
  if (target !== undefined && target !== "start_run") {
    issues.push({ field: "target.kind", reason: "not_an_option", message: `Triggers here start an agent's runs (target kind start_run), so one that messages a run is not ${verb} here. Send the run its messages through the API instead.` });
  }
  return issues;
}

/** Why an API-only server refuses `body`, a PATCH of a trigger whose source is `kind` and whose target is `target`, each
 *  an issue (none: it goes on to the trigger's own checks). In a workspace (`scoped`), any field: a new source or target
 *  is held to what a make there takes (apiOnlyTriggerMade), on the trigger as it would stand, so a new source or target
 *  gives it nothing a delete and a new make would not; the trigger's own checks then refuse a target agent or run of
 *  another workspace in the words an unknown one gets (server.ts triggerDeps). A name, cap or catch-up window changes on
 *  any of its triggers, one from before the profile that no make here would take among them: it changes no firing's
 *  destination (each goes to the hook, or fails without one: triggers.ts HOOKLESS). A refusal names the field of the
 *  trigger as it would stand, which may be one the body did not send (a target moved on a server with no launch hook is
 *  refused under `source.kind`). Without a workspace (the server's own token), `enabled` alone:
 *  that token makes no trigger here, so a new source or target would let it aim one at an address or an agent of its
 *  own choosing (a feed's urls fetched by this server, a run of another agent). Turned off: always, it stops firings.
 *  Turned on: only where a make would take it (apiOnlyTurnsOn), so its firings go to the backend; any other would start
 *  or open runs on this server's keys, or wait on a hook or setting this profile refuses. Its words name no server
 *  setting (notMadeHere). */
export function apiOnlyTriggerEdit(body: unknown, kind: string, hooked: boolean, target: string, scoped = false, embedded = false): InputIssue[] {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return [];
  const sent = body as { source?: unknown; target?: unknown; enabled?: unknown };
  // A new source or target: the trigger it would be, checked as a make; one that passes may be on (apiOnlyTurnsOn).
  if (scoped && (sent.source !== undefined || sent.target !== undefined)) {
    return notMadeHere(kindOf(sent.source) ?? kind, kindOf(sent.target) ?? target, hooked, "changed", scoped && embedded);
  }
  // Device subscriptions also require the workspace backend for changes to their run limits.
  if (kind === "device" && scoped && !embedded && sent.enabled !== true && Object.keys(sent).some((key) => key !== "enabled")) {
    return [{ field: "source", reason: "not_allowed", message: "Only the workspace backend may change a device subscription." }];
  }
  const issues: InputIssue[] = scoped ? [] : Object.keys(body).filter((key) => key !== "enabled").map((field) => ({ field, reason: "not_allowed", message: `This server's own token turns a trigger on or off alone: send {"enabled": true} or {"enabled": false}, without ${field}. A request in a workspace (${WORKSPACE_NAME}) changes its other fields.` }));
  if (sent.enabled !== true || apiOnlyTurnsOn(kind, target, hooked, scoped && embedded)) return issues;
  if (target !== "start_run") {
    issues.push({ field: "enabled", reason: "not_an_option", message: "This trigger messages a run, and triggers here only start an agent's runs, so it is not turned on here. Send the run its messages through the API instead." });
    return issues;
  }
  issues.push(API_ONLY_HOOKED_KINDS.has(kind)
    ? { field: "enabled", reason: NOT_SET_UP, message: `Triggers are not set up on this server yet (it has no launch hook), so this ${kind} trigger's firings would have nowhere to go and it is not turned on here. Start its runs through the API until its operator sets the launch hook.` }
    : { field: "enabled", reason: "not_an_option", message: `Triggers here are schedules, feeds and webhooks that start an agent's runs, so this ${kind} trigger is not turned on here. Start its runs through the API instead.` });
  return issues;
}

/** Why an API-only server refuses `body`, a scoped request's new trigger, each an issue (none: it goes on to the trigger's
 *  own checks, a body with no source or target among them). It makes, on or off, a schedule, a feed or a webhook that
 *  starts its own workspace's agent's runs (apiOnlyTurnsOn), each firing handed to the backend by the launch hook; a
 *  webhook's first answer shows its signing secret once. A granted workspace also takes its own reserved board as
 *  a source, checked against the target revision by Triggers. Its events are never manual or template firings. Any other source needs a route or setting this profile
 *  refuses, and a message_run would open a run on this server's keys. */
export function apiOnlyTriggerMade(body: unknown, hooked: boolean, embedded = false): InputIssue[] {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return [];
  return notMadeHere(kindOf((body as { source?: unknown }).source), kindOf((body as { target?: unknown }).target), hooked, "made", embedded);
}

/** Whether an API-only server saves `body` through the generic save (saveMcpServer) over the name its path gives, or
 *  previews it (previewMcpServer, `preset` false): a per_run server (no credential kept) whose url's origin is one of
 *  `origins`, under a name that is not a Composio preset's (`preset`; Composio's own route saves those). A preview of a
 *  saved server by its name alone has no url, so it is not one. Checked before anything reaches the address. A body that
 *  carries a credential never gets here outside a workspace: the secret-write gate refuses it first (403), as it refuses
 *  the token's save over a server it did not save or one that seals a credential (mcp-secret-writes.ts
 *  tokenWriteOverRefused). In a workspace (`scoped`), also a server with headers or a bearer token at one of `origins`:
 *  its credential is sealed in the workspace's own row (mcp-secret-writes.ts workspaceWriteRefused). With the workspace
 *  public-https mode (`publicHttps`, WORKSPACE_MCP_PUBLIC_HTTPS_ENV) in a workspace, also a per_run server at any https
 *  address, the list or none. A server on the model gateway (auth `gateway`, mcp-probe.ts gatewayUrlOf), in a workspace
 *  or not, whatever `origins` lists: its url can only be a path on the gateway this server names, which already carries
 *  every model request, and it keeps no credential. The save itself refuses one, in words, on a server with no gateway. */
export function apiOnlyMcpSave(body: unknown, preset: boolean, origins: readonly string[], scoped = false, publicHttps = false): boolean {
  const anyHttps = scoped && publicHttps;
  if (preset || body === null || typeof body !== "object") return false;
  const { url, auth } = body as { url?: unknown; auth?: unknown };
  const type = auth !== null && typeof auth === "object" ? (auth as { type?: unknown }).type : undefined;
  if (type === "gateway") return true;
  if (origins.length === 0 && !anyHttps) return false;
  if (!(scoped ? TOKEN_SAVED_MCP_AUTHS : ["per_run"]).includes(String(type)) || typeof url !== "string") return false;
  const at = URL.parse(url);
  if (!at) return false;
  // The workspace public-https mode (WORKSPACE_MCP_PUBLIC_HTTPS_ENV): a per_run server at any https address, which its
  // every request holds to a public one (mcp-oauth.ts publicMcpServerAt). Headers or a bearer token stay at the list's.
  if (anyHttps && type === "per_run" && at.protocol === "https:") return true;
  return origins.includes(at.origin);
}

/** Whether a request in a workspace on an API-only server previews `body` (previewMcpServer): one of its own servers by
 *  `name` alone (an address it saved, one of `origins`), or an address whose origin is one of `origins`, per_run, with
 *  headers or a bearer token sent for the listing alone, or with none. Anything else (a github_app server, another address)
 *  is the refused route's own 404, before anything reaches the address. With the workspace public-https mode
 *  (`publicHttps`), also an https address at any origin, per_run or with none. */
export function apiOnlyMcpPreview(body: unknown, origins: readonly string[], publicHttps = false): boolean {
  if (body === null || typeof body !== "object") return false;
  const { url, auth } = body as { url?: unknown; auth?: unknown };
  if (url === undefined) return true;
  const type = auth === undefined ? "none" : auth !== null && typeof auth === "object" ? (auth as { type?: unknown }).type : undefined;
  // A server on the model gateway, as its save takes (apiOnlyMcpSave).
  if (type === "gateway") return true;
  if (typeof url !== "string" || !["none", "per_run", "headers", "bearer"].includes(String(type))) return false;
  const at = URL.parse(url);
  if (!at) return false;
  // The workspace public-https mode: per_run or no credential at any https address, as its save takes (apiOnlyMcpSave).
  if (publicHttps && (type === "none" || type === "per_run") && at.protocol === "https:") return true;
  return origins.includes(at.origin);
}

/** A run's computer live view: its page, files and socket, which take the viewer credential alone here (server.ts). */
const COMPUTER_LIVE = /^\/v2\/runs\/[^/]+\/computer\/live\//;

/** A trigger's own hook: one segment under /v2/hooks/, never a path under a hook (Composio's). */
const TRIGGER_HOOK = /^\/v2\/hooks\/[^/]+$/;

/** The MCP settings routes an API-only server serves when the operator names MCP origins or the server names a model
 *  gateway, each body checked at its route by apiOnlyMcpSave: the generic save, and the preview that lists such a
 *  server's tools before it is saved. */
const API_ONLY_MCP_ORIGIN_ROUTES: ReadonlySet<string> = new Set(["saveMcpServer", "previewMcpServer"]);

/** Whether an API-only server serves `method` on `raw` (the path as sent, its query cut): a /v2 path one of
 *  API_ONLY_ROUTES matches for that method (HEAD as GET), the generic MCP save and the preview when the operator names
 *  MCP origins or the server a model gateway (`mcpSave`, their bodies checked at the route: apiOnlyMcpSave), a POST to a trigger's own hook when the
 *  server has the launch hook (`hooks`: each firing goes to the backend), a GET of a run's computer live view, or a GET of
 *  a ready upload's bytes (file-content.ts: the backend's read, a server token's alone). */
export function servedApiOnly(routes: readonly Route[], method: string | undefined, raw: string, mcpSave = false, hooks = false): boolean {
  if (!raw.startsWith("/v2/")) return false;
  const path = raw.slice(3);
  const asked = method === "HEAD" ? "GET" : method;
  if (asked === "GET" && (COMPUTER_LIVE.test(raw) || FILE_CONTENT.test(raw))) return true;
  if (hooks && asked === "POST" && TRIGGER_HOOK.test(raw)) return true;
  const served = (name: string) => API_ONLY_ROUTES.has(name) || isLiveRoute(name) || (mcpSave && API_ONLY_MCP_ORIGIN_ROUTES.has(name));
  return routes.some((route) => served(route.name) && route.method === asked && route.pattern.test(path));
}

/** The refusal's words for `raw` on an API-only server. */
export const apiOnlyRefusal = (raw: string): string => `this server serves the run API only (${API_ONLY_ENV}=1): ${raw} is not served here`;

/** The operations a scoped request (the AgentRun-Workspace header, workspace-scope.ts) is served: its own agents, runs,
 *  imported template packages, uploaded files, the triggers on its own agents and its own MCP servers, its agents' Archil
 *  disks and the runs of its own computers going now, four reads of what its agents learned (below), the computers this
 *  server offers (never the operator's paired ones), the marketplace's list (its `here` naming only a package the workspace sees), its own suggested agents (with
 *  GitHub read as not connected: the server's App is the operator's), and the server's description. Every other is
 *  refused with 403 not_scoped, whatever API_ONLY_ROUTES serves an unscoped request. listAgents, createAgent,
 *  updateDefinition, getTemplate, getTemplateSample, listTemplates, deleteTemplate, listMarketplaceTemplates, getOpenapi, getRunGraph,
 *  pauseRun, resumeRun, archiveRun, unarchiveRun, startRun, createTrigger, deleteTrigger, fireTrigger,
 *  rotateTriggerSecret, listMcpServers, getMcpServer, previewMcpServer, refreshMcpServer and the suggestion and GitHub
 *  reads are not in API_ONLY_ROUTES: an API-only server serves them to a scoped request alone (a new trigger under
 *  apiOnlyTriggerMade, an edit of any field under apiOnlyTriggerEdit, though updateTrigger is in API_ONLY_ROUTES for its
 *  `enabled` alone, a firing under apiOnlyTurnsOn, a webhook's new secret shown once to the backend, which decides who
 *  in the workspace sees it: trigger-secrets-shown.ts). Every run route here names its run first in its path, which the
 *  route's scope check reads as missing when it is another workspace's. answerApproval is not here: it takes the owner's
 *  session alone, never a token. Nor are the agent extras in API_ONLY_ROUTES; each names its agent first in its path, as
 *  the run routes name their run, and validateWorkflow names none. writeHomeFile is not here: nothing bounds a home's
 *  size on a disk the workspaces share. Nor is forgetSignIn: removing a secret takes the owner's console session, never a
 *  token (secret-writes.ts).
 *
 *  What its agents learned is read through four routes, so a backend shows a workspace what its agent learned and that
 *  a reset or a run's purge took it: the agent's view (getAgentLearning), its log (listLearningLog), a workflow draft's
 *  file (readLearningFile) and a run's learning (getRunLearning). Each names its agent or its run first in its path, and
 *  its handler's scope check (needAgent, needRun) reads another workspace's as missing, in the words an unknown id gets,
 *  before it reads a learning row, which is keyed by that agent alone. A file is named inside the agent's own learning, a
 *  workflow's workflow.json or README.md and never a path (learning-routes.ts fileOf: anything else is 400), so no name
 *  reaches another agent's. Three of them serve the learning's own text, which an unscoped request is not served here
 *  (API_ONLY_ROUTES): in a workspace it is the workspace's own agent's, cut as every learning read cuts it (the host's
 *  secrets and the agent's sign-in pointers). getRunLearning is in API_ONLY_ROUTES too, which an unscoped request alone
 *  reads; a scoped one is served by this set and nothing else. Every other learning route stays out: its writes (the
 *  reset, a workflow's approve, retire and restore, the corrections' save, a replay's start) and its other reads (the
 *  cost, promotions, audits, loop and corrections, a workflow's revisions and replay, a run's diff).
 *
 *  A workspace's MCP servers are its own rows (mcp-workspace.ts): it lists, reads, saves, refreshes and deletes those
 *  alone, another workspace's name reading as an unknown one, and its agents grant its own server of a name before the
 *  shared one. Its saves are of an address at the operator's MCP origins (apiOnlyMcpSave): per_run, or headers or a
 *  bearer token sealed in its own row (mcp-secret-writes.ts workspaceWriteRefused). listMcpServerNames is its own
 *  servers' names and the shared ones'. A preview is of its own server by name, or of an address at the operator's MCP
 *  origins (apiOnlyMcpPreview).
 *
 *  An inline start (createInlineRun) names its agent by its external reference. The first run makes both rows in
 *  the workspace. A reference already held outside it reads as a missing agent (routes/run-create.ts).
 *
 *  A workspace's held computers (HELD_COMPUTER_ROUTES) are its own: each is a run it started (computers-held.ts, called
 *  in process under its workspace), so a computer's routes read another workspace's as one no computer has, its list
 *  holds its own alone, and its named volumes are keyed and mounted as its own (volume-owner.ts; the claim's
 *  computer-for-claim.ts volumeOwnerOf reads the run's workspace). The providers' ranking is the server's, the same for
 *  every workspace: the operator's keys, read with no vendor call.
 *
 *  A workspace's scripts (SCRIPT_ROUTES) are its own: a script's answer and its stop name it by an id another
 *  workspace's request reads as one no script has, and a workspace runs SCRIPTS_PER_WORKSPACE of them at once. */
export const WORKSPACE_ROUTES: ReadonlySet<string> = new Set([
  ...HELD_COMPUTER_ROUTES,
  ...SCRIPT_ROUTES,
  ...PROJECT_MISSION_ROUTES,
  "getCaller", "listAllRuns", "listRuns", "listKeptComputers", "endKeptComputer", "extendKeptComputer", "getRun", "getTimeline", "listRunFiles", "listRunRecordings", "readRunFile", "getRunExport",
  "listAgents", "getAgent", "listRevisions", "listAgentPanes", "createAgent", "updateDefinition", "setCurrent",
  "archiveAgent", "unarchiveAgent", "deleteAgent",
  "createEmbeddedPairing", "deleteEmbeddedDevice", "getEmbeddedDevice", "listEmbeddedReservations",
  "createOwnedPairing", "listOwnedComputers", "getOwnedComputer", "deleteOwnedComputer", "withdrawOwnedComputers",
  "getAgentArchil", "deleteAgentArchil", "getWorkspaceDisk", "ensureWorkspaceDisk", "deleteWorkspaceDisk", "listWorkspaceDiskFiles", "readWorkspaceDiskFile", "writeWorkspaceDiskFile", "deleteWorkspaceDiskFile", "importWorkspaceDiskFolder", "readSealedModelLogin", "writeSealedModelLogin", "deleteSealedModelLogin", "listComputers", "listRunningComputers",
  "getAgentPackage", "getRevisionSkills", "validateWorkflow", "listHomeFiles", "readHomeFile", "deleteHomeFile",
  "getAgentLearning", "listLearningLog", "readLearningFile", "getRunLearning",
  "importTemplate", "applyTemplate", "getTemplate", "getTemplateSample", "listTemplates", "deleteTemplate", "listMarketplaceTemplates",
  "createRun", "createInlineRun", "createMediaRun", "sendMessage", "handPullRequestEvent", "handWakeEvent", "stopRun", "cancelRun",
  "deleteRun", "raiseRunCap", "getRunGraph", "getRunTrace", "getRunChanges", "listRollouts", "listRunRollouts", "getRunUsage", "getLiveRunUsage", "pauseRun", "resumeRun", "archiveRun", "unarchiveRun", "gradeRun", "startRun",
  "createFile", "listFiles", "getFile", "uploadFile", "deleteFile",
  "listMcpServerNames", "listMcpServers", "getMcpServer", "getMcpServerComposioId", "previewMcpServer", "saveMcpServer", "saveComposioServer", "refreshMcpServer", "deleteMcpServer",
  "listTriggers", "getTrigger", "listTriggerFirings", "getTriggerFiring", "getTriggerConversation", "createTrigger", "updateTrigger", "deleteTrigger", "fireTrigger",
  "rotateTriggerSecret",
  "listSuggestions", "scanForSuggestions", "getSuggestion", "discardSuggestion", "restoreSuggestion", "createSuggestedAgent",
  "getGitHubConnection", "listGitHubRepositories",
  "getCapabilities", "getHealth", "getLive", "getOpenapi",
  // Composio's catalog, read with the server's own key (api_key_env alone: mcp-secret-writes.ts composioListingOwners): no
  // workspace's row in it.
  "listComposioToolkits", "listComposioTools",
]);

/** How a scoped request for `method` on `raw` is served: "served" for a /v2 path one of WORKSPACE_ROUTES matches, and
 *  for a GET of a ready upload's bytes (file-content.ts: the workspace's own file alone, as GET /files/{file_id} reads
 *  it), "not_scoped" for one only another operation matches, "none" for a path no operation has. */
export function servedScoped(routes: readonly Route[], method: string | undefined, raw: string): "served" | "not_scoped" | "none" {
  if (!raw.startsWith("/v2/")) return "none";
  const path = raw.slice(3);
  const asked = method === "HEAD" ? "GET" : method;
  if (asked === "GET" && FILE_CONTENT.test(raw)) return "served";
  const matched = routes.filter((route) => route.method === asked && route.pattern.test(path));
  if (matched.some((route) => WORKSPACE_ROUTES.has(route.name) || isLiveRoute(route.name))) return "served";
  return matched.length || COMPUTER_LIVE.test(raw) ? "not_scoped" : "none";
}
