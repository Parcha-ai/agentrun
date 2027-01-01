import { commandConflict } from "../body-fields.js";
import type { IncomingMessage } from "node:http";
import { isDeepStrictEqual } from "node:util";
import type { RunOrigin } from "../agent-rows.js";
import { type AgentEntry, externalKey, makeRevision, type SaveStamp } from "../agents-store.js";
import { BROWSER_SENDS_HEADER } from "../browser-sends.js";
import { paneIssues } from "../attach-clis.js";
import { ApiError, type InputIssue, invalid } from "../errors.js";
import { runRevision } from "../default-tools.js";
import { cutHanded, handedSecretValues, launchOf } from "../handed-values.js";
import { missingFilesWarning } from "../earlier-run.js";
import { opensFiles, unreadFilesWarning } from "../run-manifest.js";
import { agentlessCall, inlinePath, MEDIA_SOURCE, SERVER_SOURCES } from "../in-process.js";
import { RUN_LEARNING_NEEDS_CAP, RUN_LEARNING_OFF, triggerLearningIssue } from "../learning-setting.js";
import { type LearningMode, RUN_LEARNING_USE } from "../learning.js";
import { capOfBody } from "../run-limits.js";
import { MODEL_ACCESS_CODES, modelAccessOf } from "../model-access.js";
import { refuseCommandWhileEarlierRunner, refuseExistingComputerWhileEarlierRunner, refuseFilesFromRunWhileEarlierRunner, refuseLoginEgressUnkept, refuseModelLoginWhileEarlierRunner, refuseModelLoginWhileShared, refuseOperatorSystemWhileEarlierRunner } from "../runner/presence.js";
import { EGRESS_SERVER_ONLY, RUN_EGRESS_NONE, RUN_EGRESS_OPEN, runEgressIssues, runEgressOf } from "../run-egress.js";
import { noRunToken, notListed } from "../existing-computer-start.js";
import { heldEgressOf, idempotencyMismatch as mismatch, inlineAgentOf, type StartDeps, type StartedRun, startInline, type StartOptions } from "../runs-over-store.js";
import { type Starter, takeZone } from "../person-zone.js";
import { stepMarks, stepNow } from "../step-marks.js";
import type { runOfOrigin } from "../store-reads/runs.js";
import { type ViewDeps, viewOverStore } from "../store-view.js";
import type { NewRevision, RevisionRow, Store } from "../store/index.js";
import { permissionFrom } from "../tool-gate.js";
import type { ToolSettingsOverStore } from "../tool-settings-store.js";
import type { TriggerTargets } from "../trigger-targets.js";
import type { Triggers } from "../triggers.js";
import { checkDefinitionBody, inlineDefinitionIssues, isObject, type Json } from "../validate.js";
import { externalIssues } from "./run-input.js";

type Answer = { status: number; body: unknown; headers?: Record<string, string> };
type View = Awaited<ReturnType<typeof viewOverStore>>;

type RecoveredRun = NonNullable<Awaited<ReturnType<typeof runOfOrigin>>>;

/** A run body's fields that a launch hook's host can't set on a firing's run (RunCreate `trigger_firing`): its trigger's
 *  target fixes them, and the server makes the run's id (a trigger keeps its last run by the newest id). */
const HANDED_FIXED = ["revision", "hold", "hold_minutes", "run_id", "pane", "pane_name", "computer", "files_from_run"] as const;

// A scope has to round-trip exactly. Refuse one that would be rewritten in storage.
function cutStart(body: Json, values: readonly string[]): Json {
  const cut = cutHanded(body, values);
  if (!isDeepStrictEqual(cut.host_scope, body.host_scope)) {
    throw invalid([{ field: "host_scope", reason: "not_allowed", message: "Use a host scope independent of the run's credentials." }]);
  }
  if (!isDeepStrictEqual(cut.mcp_grants, body.mcp_grants)) {
    throw invalid([{ field: "mcp_grants", reason: "not_allowed", message: "Use MCP server and tool names independent of the run's credentials." }]);
  }
  return cut;
}

interface RunCreateDeps<Handed> {
  readonly env: NodeJS.ProcessEnv;
  readonly learning: LearningMode;
  /** AGENTRUN_TURN_BUDGET_V1 as the server started: a host-scoped start may then learn under its turn's guard. */
  readonly turnSwitch?: boolean;
  readonly triggers: Pick<Triggers, "handedStart">;
  readonly targets: Pick<TriggerTargets, "start">;
  needRunnableAgent(id: string): Promise<AgentEntry>;
  startRunOf(entry: AgentEntry, body: Json, options?: StartOptions): Promise<StartedRun>;
  readonly store: Store;
  /** No runner in this server's process (ServeOptions.runnerApart). */
  readonly runnerApart: boolean;
  readonly agents: {
    request<T>(read: () => Promise<T>): Promise<T>;
    readonly store: { runOfOrigin(key: string): ReturnType<typeof runOfOrigin> };
  };
  readonly harnesses: readonly string[];
  readonly log?: (line: string) => void;
  bodyOf(req: IncomingMessage): Promise<Json>;
  byServerToken(req: IncomingMessage): boolean;
  /** Whether a server token the operator lists opened the request (existing-computer-start.ts): it may name a computer. */
  mayNameComputer(req: IncomingMessage): boolean;
  handedBy(req: IncomingMessage): "token" | "owner";
  handedLaunchSecrets(body: Json, by: "token" | "owner"): { body: Json; handed(workspace?: string | null): Promise<Handed> };
  startSeal(handed: Handed): StartOptions["sealed"];
  carriedOf(handed: Handed): Pick<StartOptions, "keys" | "ownModelKey">;
  runBodyIssues(body: Json): InputIssue[];
  saveable(revision: NewRevision, previous: RevisionRow | undefined, options: { workspace: string | null }): Promise<{ stamp: SaveStamp }>;
  idempotent(req: IncomingMessage, path: string, body: Json, work: (origin?: RunOrigin) => Promise<Answer>): Promise<Answer>;
  refuseTakenRunId(body: Json): Promise<void>;
  startDepsFor(body: Json): StartDeps;
  fetchGroupStart(req: IncomingMessage): Pick<StartOptions, "fetchGroup" | "browserSends">;
  /** Whether the credential that opened the request opens the server still: false once its key was revoked. */
  stillOpens(req: IncomingMessage): boolean;
  scopeOf(): { workspace?: string };
  linkOrigin(req: IncomingMessage): string;
  viewDepsFor(origin: string): ViewDeps;
  readonly settings: Pick<ToolSettingsOverStore, "get">;
  toolGateFor(body: { harness?: string } | undefined): string | undefined;
}

export function runCreateRoutes<Handed extends Parameters<typeof handedSecretValues>[0]>({
  byServerToken, mayNameComputer,
  store, runnerApart, agents, harnesses, log, bodyOf, handedBy, handedLaunchSecrets, startSeal, carriedOf,
  runBodyIssues, saveable, idempotent, refuseTakenRunId, startDepsFor, fetchGroupStart, stillOpens, scopeOf,
  linkOrigin, viewDepsFor, settings, toolGateFor, env,
  learning, turnSwitch, needRunnableAgent, triggers, targets, startRunOf,
}: RunCreateDeps<Handed>) {
  /** A run create's answer goes back to the caller who sent its body, and an Idempotency-Key replay of it only to a caller
   *  holding that same body: its input is the one sent (`sent`), whole, when what the server wrote of it (the run's launch,
   *  cut of the values the server hands) is that input unchanged, and null otherwise, so no value the server hands goes
   *  back: it holds nothing the caller did not send. The run's reads, which other readers and later sessions see (its
   *  view, Run again), serve its input whole or not at all by their own rule (store-view.ts viewOfRun). */
  async function inputAsSent(view: View, runId: string, sent: unknown): Promise<View> {
    if (!view) return view;
    const launch = await launchOf(store, runId);
    return { ...view, input: isObject(sent) && isDeepStrictEqual(launch?.input, sent) ? sent : null };
  }

  /** A run create's answer (`view`, the run as read): with what its start lacks in `warnings`, where `body`'s
   *  file_ids names files and the run's revision grants no tool that reads them (run-manifest.ts opensFiles), and where
   *  the earlier run it takes its files from may miss some (earlier-run.ts missingFilesWarning). The run
   *  starts all the same, its model told the files' names only; a replay under the same key answers the same. */
  async function withFileWarning(view: View, runId: string, body: { readonly file_ids?: unknown; readonly files_from_run?: unknown }): Promise<View> {
    const from = view && body.files_from_run !== undefined ? (await launchOf(store, runId))?.filesFromRun : undefined;
    const warnings = [...(from?.missing ? [missingFilesWarning(from)] : []), ...(await fileWarnings(view, runId, body.file_ids))];
    return view && warnings.length ? { ...view, warnings } : view;
  }

  async function fileWarnings(view: View, runId: string, fileIds: unknown): Promise<InputIssue[]> {
    if (!view || !Array.isArray(fileIds) || fileIds.length === 0) return [];
    const row = await store.runs.get(runId);
    const stored = row ? await store.agents.revision(row.revisionId) : undefined;
    // As the run runs it (default-tools.ts runRevision): its start's defaults and its own denies (RunCreate tool_settings).
    const revision = stored ? runRevision(stored, await launchOf(store, runId)) : undefined;
    const body = revision?.body as { tools?: readonly unknown[]; harness?: string; toolSettings?: Parameters<typeof permissionFrom>[2] } | undefined;
    // A reader whose permission in force is deny (the agent's setting, the run's or this server's) reads nothing, as the run's gate refuses it.
    const server = settings.get() as Parameters<typeof permissionFrom>[1];
    const denied = (tool: string) => permissionFrom(tool, server, body?.toolSettings ?? {}).permission === "deny";
    if (!revision || opensFiles(revision.kind, body?.tools, toolGateFor(body), denied)) return [];
    return [unreadFilesWarning()];
  }

  /** Why a create's request may start no run any more (StartOptions.still), `origin` its Idempotency-Key's: its key was
   *  revoked, or its caller hung up with no key to find the run by. A keyed start goes on past a hang-up: a retry under
   *  the key answers its run. */
  const stillOf = (req: IncomingMessage, origin: RunOrigin | undefined) => (): ApiError | undefined => {
    if (!stillOpens(req)) return new ApiError("unauthenticated", "The key that sent this start was revoked while the run's files were being copied, so it was not started.");
    if (!origin && req.socket?.destroyed) return new ApiError("agent_not_runnable", "The caller hung up while the run's files were being copied, and sent no Idempotency-Key to find the run by, so it was not started.");
    return undefined;
  };

  function checkFingerprint(first: RecoveredRun, origin: RunOrigin) {
    if (first.existing?.fingerprint !== origin.fingerprint) throw mismatch();
  }

  function replayHeaders(first: RecoveredRun): Record<string, string> {
    return { location: `/v2/runs/${first.runId}`, "idempotent-replayed": "true" };
  }

  /** A start's body without the zone it names, and the person of that zone. */
  const starterOf = (sent: Json): { body: Json; person?: Starter } => {
    const { body, zone } = takeZone(sent);
    return { body, ...(zone !== undefined ? { person: { zone, at: new Date() } } : {}) };
  };

  async function runBody(req: IncomingMessage, agent: "saved" | "inline"): Promise<Json> {
    const body = await bodyOf(req);
    // Check the caller before idempotency, including on a retry. A server token can act for a named person.
    if (isObject(body) && body.mcp_grants !== undefined) {
      if (!byServerToken(req)) throw new ApiError("forbidden", "Only a server token can set mcp_grants.");
      if (agent !== "saved" || body.pane === undefined || body.trigger_firing !== undefined) {
        throw invalid([{ field: "mcp_grants", reason: "not_allowed", message: "Only a pane start on a saved agent takes mcp_grants." }]);
      }
    }
    if (isObject(body) && body.operator_system !== undefined) {
      if (!byServerToken(req)) throw new ApiError("forbidden", "Only a server token can set operator_system.");
      if (typeof body.operator_system !== "string" || !body.operator_system.length) {
        throw invalid([{ field: "operator_system", reason: "wrong_type", message: "operator_system must be nonempty text." }]);
      }
      await refuseOperatorSystemWhileEarlierRunner(store.runners);
    }
    // A model login its host supplies (RunCreate `model_access`, model-access.ts): the host's decision alone, like
    // operator_system, since the host bills its person's plan for the run. Refused by name for any other caller.
    if (isObject(body) && body.model_access !== undefined && !byServerToken(req)) {
      throw new ApiError("forbidden", "Only a server token can set model_access: the run's host supplies its model login.", { details: { reason: MODEL_ACCESS_CODES.serverToken, field: "model_access" } });
    }
    if (isObject(body) && body.command_seconds !== undefined) {
      if (!byServerToken(req)) throw new ApiError("forbidden", "Only a server token can set command_seconds.", { details: { reason: "server_token_only", field: "command_seconds" } });
      if (body.computer !== undefined && !mayNameComputer(req)) throw notListed();
      const issue = commandConflict(body);
      if (issue && body.pane !== undefined) throw new ApiError("bad_request", issue.message, { fields: [issue] });
      if (issue) throw invalid([issue]);
    }
    // A runner of an earlier build would read the launch without it and run the run on a key: refused while one is there.
    if (isObject(body) && body.model_access !== undefined) {
      await refuseModelLoginWhileEarlierRunner(store.runners, modelAccessOf(body.model_access)?.provider);
      // A server with no runner of its own takes its runners' word for how they keep runs apart.
      if (runnerApart) await refuseModelLoginWhileShared(store.runners, store.settings);
      await refuseLoginEgressUnkept(store.runners, store.settings, env, modelAccessOf(body.model_access)?.provider);
    }
    // Open egress for the run's computer (RunCreate `egress`): the host's decision alone, like operator_system. A key made
    // in the console, the owner's or the console's session, and so every workspace member's key, is refused by name.
    // "none" only narrows, so anyone who may start the run sends it (run-egress.ts).
    if (isObject(body) && body.egress !== undefined && body.egress !== RUN_EGRESS_NONE && !byServerToken(req)) {
      throw new ApiError("forbidden", `Only a server token can set egress: "${RUN_EGRESS_OPEN}" opens the run's computer to the public internet.`, { details: { reason: EGRESS_SERVER_ONLY, field: "egress" } });
    }
    // The workspace's whole disk holds every agent's folder (RunCreate `one_file_system`): the server's own token alone
    // asks for it, also for a person it names.
    if (isObject(body) && body.one_file_system !== undefined && !byServerToken(req)) {
      throw new ApiError("forbidden", `Only a server token can set one_file_system: "workspace" gives a run the whole workspace's disk, every agent's files on it. Send the start without one_file_system.`, { details: { reason: "server_token_only", field: "one_file_system" } });
    }
    // A computer that exists already (RunCreate `computer`, existing-computer-start.ts): this server reaches it with its
    // own key at its provider, so only a token its operator lists names one.
    if (isObject(body) && body.computer !== undefined) {
      if (!mayNameComputer(req)) throw notListed();
      if (body.onepassword_token !== undefined && body.onepassword_token !== "") throw invalid([noRunToken()]);
      await refuseExistingComputerWhileEarlierRunner(store.runners);
    }
    // An earlier run's files (RunCreate `files_from_run`, earlier-run.ts): the host answers for whoever asked it, so a
    // server token alone names one.
    if (isObject(body) && body.files_from_run !== undefined) {
      if (!byServerToken(req)) throw new ApiError("forbidden", "Only a server token can set files_from_run.", { details: { reason: "server_token_only", field: "files_from_run" } });
    }
    return body;
  }

  /** What a new start of `body` waits for, asked only once no run exists under its key: a repeat is answered its run. */
  const refuseNewStart = async (body: Json): Promise<void> => {
    if (body.command_seconds !== undefined) await refuseCommandWhileEarlierRunner(store.runners);
    if (body.files_from_run !== undefined) await refuseFilesFromRunWhileEarlierRunner(store.runners);
  };

  async function startCreatedRun(req: IncomingMessage, agentId: string, deviceBackend = false) {
    const entry = await needRunnableAgent(agentId);
    const { body: raw, person } = starterOf(await runBody(req, "saved"));
    // A run that asks to learn with its own settings spends its own key, all its learning work with it, bounded by its own
    // cap and learning's runaway bound past it (learning-work.ts learningCeilingOf):
    // asked with no model_key or no max_cost_usd of its own, nothing starts and nothing is stored. On a server whose
    // learning is off it could learn nothing: refused in words, never started given nothing.
    if (isObject(raw) && isObject(raw.learning) && learning === "off") throw new ApiError("learning_off", RUN_LEARNING_OFF);
    // A pane never learns (paneIssues): refused first, so it is never sent to add a cap it couldn't use.
    const paneLearning = isObject(raw) ? paneIssues(raw).filter((issue) => issue.field === "learning") : [];
    if (paneLearning.length) throw invalid(paneLearning);
    // With the turn switch on, a host-scoped one with no cap is left to its start, which takes it only when the run is
    // held to its turn's guard ($1,000, learning's bound then; prepareLaunch learningNeedsCap): never a cap stored.
    const guardLater = isObject(raw) && isObject(raw.learning) && turnSwitch === true && raw.host_scope !== undefined && capOfBody(raw) === undefined;
    if (isObject(raw) && isObject(raw.learning) && (raw.model_key === undefined || (capOfBody(raw) === undefined && !guardLater))) throw new ApiError("learning_needs_cap", RUN_LEARNING_NEEDS_CAP);
    const { body, handed } = handedLaunchSecrets(raw, handedBy(req));
    // Its mcp_auth checked against the servers its agent's runs call: the agent's workspace's, whoever starts it.
    const runIn = (await store.agents.workspace(agentId)) ?? null;
    // The host's run for a firing the launch hook handed it: the firing's own run, under the firing's key (a second start
    // answers that run), started by the trigger's target policy as a firing here starts one (its cap, which the host's may
    // lower, its effort when it sets one, its previous result, its trigger, origin and title), with the host's body and
    // launch secrets over it. The firing is its key, so it takes no Idempotency-Key, whose check across a restart is the run's origin.
    if (body.trigger_firing !== undefined) {
      // Its egress is checked here too: a second start answers the firing's run before any of its body's checks, and an
      // egress it cannot take is no absent one.
      const egressIssues = runEgressIssues(body.egress);
      if (egressIssues.length) throw invalid(egressIssues);
      if (req.headers["idempotency-key"] !== undefined) throw invalid([{ field: "trigger_firing", reason: "not_allowed", message: "A run for a trigger firing is keyed by the firing, and a second start answers its run: send it without Idempotency-Key." }]);
      // It starts on its trigger's target as a firing here would: on the agent's current revision, holding no computer.
      const fixed = HANDED_FIXED.filter((field) => body[field] !== undefined);
      if (fixed.length) throw invalid(fixed.map((field) => ({ field, reason: "not_allowed", message: `A run for a trigger firing starts on its trigger's target, on the agent's current revision, holding no computer and under a run id the server makes: send it without ${field}.` })));
      // It learns as its trigger's run does (its revision's learning): refused before its firing's room is held, nothing
      // stored (prepareLaunch refuses it for every trigger start too).
      if (isObject(body.learning)) throw invalid([triggerLearningIssue()]);
      const { trigger_firing: given, ...rest } = body;
      // The firing's room is checked and held as drive's is while its run is written; the firing is started with the run.
      const run = await triggers.handedStart(given, agentId, async (firing) => {
        await refuseNewStart(rest);
        const secrets = await handed(runIn);
        const seal = startSeal(secrets);
        // What the server writes of the start (its input, which the run's title is read from) is cut of what it hands.
        const cut = cutStart(rest, handedSecretValues(secrets));
        // Only a handed start distinguishes the operator's explicit "none" from an omitted header. Neither is stored.
        const limits = { ...fetchGroupStart(req), ...(req.headers[BROWSER_SENDS_HEADER] === "none" ? { browserSends: "none" as const } : {}) };
        return targets.start(firing.target, cut.input, firing.trigger, firing.from, firing.title, firing.previous, { body: cut, admittedAt: firing.admittedAt, ...(firing.told !== undefined ? { told: firing.told } : {}), ...(seal ? { sealed: seal } : {}), ...carriedOf(secrets), ...limits });
      }, { deviceBackend });
      if (run.replayed && body.host_scope !== undefined &&
          !isDeepStrictEqual((await launchOf(store, run.run_id))?.hostScope, body.host_scope)) {
        throw new ApiError("idempotency_mismatch", "This firing already has a run with a different host scope.");
      }
      // Its egress is its first start's: a second start that asks another is told so, never answered the run as if it held it.
      // Checked on every answer, not a replay's alone: a start that raced another server's for the same firing is answered
      // that server's run, not marked replayed. A launch that cannot be read now is no mismatch: the start is answered
      // retryably, to be sent again.
      if (runEgressOf(body.egress) !== (await heldEgressOf(store.runs, run.run_id, `This firing's run (${run.run_id}) could not be read just now to check its egress: send the start again.`))) {
        throw new ApiError("idempotency_mismatch", "This firing already has a run with a different egress.");
      }
      return { status: 202, body: await viewOverStore(store, run.run_id, viewDepsFor(linkOrigin(req))), headers: { location: `/v2/runs/${run.run_id}`, ...(run.replayed ? { "idempotent-replayed": "true" } : {}) } };
    }
    return idempotent(req, `/agents/${agentId}/runs`, body, async (origin) => {
      // A run the store started under this key, though no answer was kept (its server went down first): that run, as it is now.
      const first = origin && (await agents.request(() => agents.store.runOfOrigin(origin.key)));
      if (first) {
        checkFingerprint(first, origin);
        const headers = replayHeaders(first);
        return { status: 202, body: await inputAsSent(await withFileWarning(await viewOverStore(store, first.runId, viewDepsFor(linkOrigin(req))), first.runId, body), first.runId, body.input), headers };
      }
      await refuseNewStart(body);
      await refuseTakenRunId(body);
      const secrets = await handed(runIn);
      const seal = startSeal(secrets);
      // What the server writes of the start (its input, which the run's title is read from) is cut of what it hands; the
      // idempotency fingerprint stays the body's as sent.
      const run = await startRunOf(entry, cutStart(body, handedSecretValues(secrets)), { ...(person ? { person } : {}), ...(origin ? { origin } : {}), ...(seal ? { sealed: seal } : {}), ...carriedOf(secrets), ...fetchGroupStart(req), still: stillOf(req, origin), ...(guardLater ? { learningNeedsCap: true as const } : {}), ...(byServerToken(req) ? { serverToken: true as const } : {}) });
      // EXPERIMENTAL: a pane start that found its agent's live pane (an agent has one) answers it, as it is: 200, its view
      // and `existing`. Nothing was started, so nothing of this request's input is in it.
      if (run.existing) return { status: 200, body: { ...(await viewOverStore(store, run.id, viewDepsFor(linkOrigin(req)))), existing: true }, headers: { location: `/v2/runs/${run.id}` } };
      // Its view from the store: the run and its launch were inserted in one transaction, so the view reads it whole.
      return { status: 202, body: await inputAsSent(await withFileWarning(await viewOverStore(store, run.id, viewDepsFor(linkOrigin(req))), run.id, body), run.id, body.input), headers: { location: `/v2/runs/${run.id}` } };
    });
  }

  /** POST /runs: a run of an agent another system owns, given inline. The body is POST /agents/{agent_id}/runs' own, but
   *  `revision` (the run's revision is its external version's), with the agent's reference in its source (`external`) and
   *  the agent as POST /agents takes one (`definition`, `skills`, `note`), checked as that route checks it, in its words.
   *  Its first run makes the agent, a version's first run its revision; a later run of the version reuses both
   *  (runs-over-store startInline). The answer is POST /agents/{agent_id}/runs' own: 202 and the run. */
  async function startInlineRun(req: IncomingMessage) {
    const { body: given, person } = starterOf(await runBody(req, "inline"));
    const { body, handed } = handedLaunchSecrets(given, handedBy(req));
    // Its create's step mark (step-marks.ts) holds the body's checks, the inline agent and revision work and the start, as
    // startRunOf's holds a stored agent's.
    const at = stepNow();
    if (isObject(body.definition) && body.definition.cli_learning !== undefined) throw new ApiError("input_invalid", "CLI learning references are registered only through /cli-learning/connections on the source machine.");
    if (isObject(body.definition) && body.definition.native !== undefined) throw new ApiError("input_invalid", "Native references are registered only through /native/connect on the source machine; an inline definition cannot create one.");
    const { external, definition, skills, note, revision: pinned, ...run } = body;
    const scope = scopeOf();
    // A scoped POST /runs is served only for an agent given inline by its external reference.
    if (scope.workspace !== undefined && external === undefined) throw new ApiError("forbidden", "A workspace starts an inline run with an external reference.", { details: { reason: "not_scoped" } });
    const inlined = { definition, ...(skills !== undefined ? { skills } : {}), ...(note !== undefined ? { note } : {}) };
    const issues: InputIssue[] = [
      ...externalIssues(external),
      ...(pinned !== undefined ? [{ field: "revision", reason: "not_allowed", message: "An inline run pins no revision: it runs the revision of its external version.", fix: "Remove revision." }] : []),
      // An inline run's learning is "use" or absent: only a run of a stored agent asks to learn with its own settings.
      ...(isObject(run.learning) ? [{ field: "learning", reason: "not_an_option", message: `An inline run's learning is "${RUN_LEARNING_USE}" or absent: only a run of a stored agent (POST /agents/{agent_id}/runs) asks to learn with its own settings.`, fix: `Send learning "${RUN_LEARNING_USE}", or none.` }, ...runBodyIssues({ ...run, learning: RUN_LEARNING_USE })] : runBodyIssues(run)),
      ...inlineDefinitionIssues(inlined, harnesses),
    ];
    if (issues.length) throw invalid(issues);
    const checked = checkDefinitionBody(inlined, { harnesses });
    const made = makeRevision(checked.definition, checked.skills ?? {}, checked.note);
    // A version's first run is its save: refused where POST /agents refuses the definition (one this host can never run),
    // its MCP tools pinned as a save pins them (a server down keeps the agent's current pin when this version grants nothing
    // new from it). A version already stored is a run of its revision, as a run of a stored agent is: no save, nothing
    // listed here, its pin as stored (one stored with no pin is pinned at this run, StartDeps.pinFirst). What this host
    // still lacks for either is the run's own refusal (prepareLaunch's runnable).
    const ref = external as { source: string; kind: string; id: string; version: string | number };
    // A server-built start uses an agent in no workspace. Only its run belongs to the workspace.
    const agentless = agentlessCall(req);
    // A server source's reference is the server's own: a workspace that took it first would own every such start's agent.
    if (!agentless && scope.workspace !== undefined && SERVER_SOURCES.has(ref.source)) throw new ApiError("forbidden", `A workspace can't start an inline run with external.source "${ref.source}": it is this server's own.`, { details: { reason: "reserved" } });
    // Even an unscoped caller cannot supply the server's media definition.
    const media = agentless !== undefined && "media" in agentless;
    if ((ref.source === MEDIA_SOURCE) !== media) throw new ApiError("forbidden", "The media source belongs to the server's own media starts.");
    // null: the shared agent must be in no workspace.
    const workspace = agentless ? null : scope.workspace;
    const mapped = await inlineAgentOf(store, externalKey(ref), workspace);
    const stored = mapped ? await store.agents.externalRevision(mapped.id, String(ref.version)) : undefined;
    const current = !stored && mapped?.currentRevision ? await store.agents.revision(mapped.currentRevision) : undefined;
    // An unscoped start of an existing agent still saves in that agent's workspace.
    const saveIn = !stored && mapped && workspace === undefined ? await store.agents.workspace(mapped.id) : workspace;
    const revision = stored ? made : { ...made, ...(await saveable(made, current, { workspace: saveIn ?? null })).stamp };
    const inline = {
      external: { source: ref.source, kind: ref.kind, id: ref.id, version: String(ref.version) },
      name: checked.definition.name as string,
      description: typeof checked.definition.description === "string" ? checked.definition.description : null,
      revision,
      ...(stored ? { stored } : {}),
    };
    return idempotent(req, inlinePath(req), body, async (origin) => {
      // A run the store started under this key, though no answer was kept (its server went down first): that run, as it is now.
      const first = origin && (await agents.request(() => agents.store.runOfOrigin(origin.key)));
      if (first) {
        checkFingerprint(first, origin);
        const headers = replayHeaders(first);
        return { status: 202, body: await inputAsSent(await withFileWarning(await viewOverStore(store, first.runId, viewDepsFor(linkOrigin(req))), first.runId, run), first.runId, run.input), headers };
      }
      await refuseNewStart(run);
      await refuseTakenRunId(run);
      // An inline agent already stored is in its own workspace: its runs call that workspace's servers.
      const secrets = await handed(mapped ? ((await store.agents.workspace(mapped.id)) ?? null) : undefined);
      const seal = startSeal(secrets);
      // What the server writes of the start (its input, which the run's title is read from) is cut of what it hands.
      const started = await startInline(store, startDepsFor(run), inline, cutStart(run, handedSecretValues(secrets)), { ...(person ? { person } : {}), ...(origin ? { origin } : {}), ...(seal ? { sealed: seal } : {}), ...carriedOf(secrets), ...fetchGroupStart(req), still: stillOf(req, origin), ...scope, ...(agentless ? { agentless } : {}) });
      if (started.state === "queued") {
        const mark = stepMarks(started.id, log);
        mark("run.create", at);
        const queued = stepNow();
        mark("run.queued", queued, {}, queued);
      }
      return { status: 202, body: await inputAsSent(await withFileWarning(await viewOverStore(store, started.id, viewDepsFor(linkOrigin(req))), started.id, run), started.id, run.input), headers: { location: `/v2/runs/${started.id}` } };
    });
  }

  return { startCreatedRun, startInlineRun };
}
