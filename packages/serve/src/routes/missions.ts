// Missions API: POST /v2/missions, GET /v2/missions, GET /v2/missions/{mission_id}, POST /v2/missions/{mission_id}/stop.
// Thin product layer over native team + wake lead runs.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { RunOrigin } from "../agent-rows.js";
import type { AgentEntry } from "../agents-store.js";
import { BODY_FIELDS } from "../body-fields.js";
import { runTeams, runWakes } from "../env-switch.js";
import { ApiError, invalid, unsupported } from "../errors.js";
import { launchOf } from "../handed-values.js";
import { send } from "../http-reply.js";
import {
  builtInMissionAgentId,
  createMissionIssues,
  deriveMissionTitle,
  getMissionRecord,
  listMissionRecords,
  MISSION_LEAD_AGENT_ID,
  MISSION_SPECIALIST_AGENT_ID,
  missionRecordFromLaunch,
  type MissionRecord,
  saveMissionRecord,
  specialistDefinition,
  teamLeadDefinition,
} from "../missions.js";
import { getProject, projectIdIssues, type ProjectView } from "../projects.js";
import type { RunCut } from "../run-cut.js";
import type { MissionLaunch } from "../run-launch.js";
import { teamsOf } from "../run-team-view.js";
import { type RunMoment, type State, type Status, WITHHELD_TITLE } from "../run-view.js";
import { runWakesOf } from "../run-wake-view.js";
import { type EndRequest, idempotencyMismatch, type StartedRun, type StartOptions } from "../runs-over-store.js";
import type { Store } from "../store/index.js";
import type { runOfOrigin } from "../store-reads/runs.js";
import { summaryOfView } from "../store-view.js";
import { TEAM_TOOL } from "../team.js";
import { teamListOf } from "../team-list.js";
import { workersOf } from "../team-workers.js";
import { ID, type Json, unknownFields } from "../validate.js";
import { workspaceNow } from "../workspace-scope.js";

type Answer = { status: number; body: unknown; headers?: Record<string, string> };

interface MissionRouteDeps {
  readonly store: Store;
  readonly env: NodeJS.ProcessEnv;
  readonly hooked: boolean;
  bodyOf(req: IncomingMessage): Promise<Json>;
  linkOrigin(req: IncomingMessage): string;
  hasShellForAgents(): Promise<boolean>;
  getAgent(id: string): Promise<AgentEntry | undefined>;
  needRunnableAgent(id: string): Promise<AgentEntry>;
  createAgentOf(body: Json): Promise<{ entry: AgentEntry }>;
  startRunOf(entry: AgentEntry, body: Json, options?: StartOptions): Promise<StartedRun>;
  needRun(id: string): Promise<RunMoment>;
  runOutOfScope(id: string): Promise<boolean>;
  runRead(runId: string, origin: string, from?: undefined, readAgain?: boolean): Promise<Record<string, unknown> | undefined>;
  runStatusState(id: string): Promise<{ status: Status; state: State }>;
  runCut(runId: string): Promise<RunCut>;
  runOfOrigin(key: string): ReturnType<typeof runOfOrigin>;
  idempotent(req: IncomingMessage, path: string, body: Json, work: (origin?: RunOrigin) => Promise<Answer>): Promise<Answer>;
  stopRun(run: RunMoment, request: EndRequest): Promise<{ stopped: boolean; replayed?: { readonly sentAt: number }; wakesEnded: number }>;
  assertLocalProjects(): Promise<void>;
}

const TEAM_REQUIRED_MESSAGE = "Missions require teams and wakes to be enabled on this server (AGENTRUN_RUN_WAKES=1 and AGENTRUN_RUN_TEAMS=1).";

export function missionRoutes({
  store, env, hooked, bodyOf, linkOrigin, hasShellForAgents, getAgent, needRunnableAgent, createAgentOf,
  startRunOf, needRun, runOutOfScope, runRead, runStatusState, runCut, runOfOrigin: findRunOfOrigin, idempotent, stopRun, assertLocalProjects,
}: MissionRouteDeps) {
  /** Ensures a built-in mission agent exists in the current workspace, handling concurrent creation idempotently. */
  async function ensureBuiltInAgent(id: string, buildDefinition: () => Json): Promise<AgentEntry> {
    const existing = await getAgent(id);
    if (existing) {
      if (existing.agent.archivedAt !== null) {
        throw new ApiError("agent_not_runnable", `Built-in mission agent "${id}" is archived. Unarchive it before starting a mission.`);
      }
      return existing;
    }
    try {
      const { entry } = await createAgentOf(buildDefinition());
      return entry;
    } catch (error) {
      if (error instanceof ApiError && (error.code === "agent_exists" || error.code === "name_taken")) {
        const created = await getAgent(id);
        if (created) return created;
      }
      throw error;
    }
  }

  /** Hydrates a run view with live `wake` and `team` metadata (matching GET /v2/runs/{id}). */
  async function decorateRun(run: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = String(run.run_id);
    const wake = runWakes(env) ? (await runWakesOf(store, [run], runCut, hooked)).get(id) : undefined;
    const team = runTeams(env) ? (await teamsOf(store, [run])).get(id) : undefined;
    return { ...run, ...(wake ?? {}), ...(team ?? {}) };
  }

  /** Builds the mission summary shape returned by GET /v2/missions and POST /v2/missions.
   *  Title and goal are taken exclusively from the redacted run view so withheld or secret-bearing text is never exposed. */
  function missionSummary(record: MissionRecord, run: Record<string, unknown>, project?: ProjectView) {
    const team = (run.team ?? { workers: 0 }) as { workers?: number; waiting?: number };
    const shownMission = run.mission && typeof run.mission === "object"
      ? (run.mission as { title?: unknown; goal?: unknown })
      : undefined;
    const title = typeof shownMission?.title === "string"
      ? shownMission.title
      : (typeof run.title === "string" ? run.title : WITHHELD_TITLE);
    const goal = typeof shownMission?.goal === "string" ? shownMission.goal : WITHHELD_TITLE;
    const runSummary = {
      ...summaryOfView(run),
      ...(run.team !== undefined ? { team: run.team } : {}),
      ...(run.wake !== undefined ? { wake: run.wake } : {}),
    };
    return {
      id: record.id,
      run_id: record.run_id,
      title,
      goal,
      project_id: record.project_id,
      project_name: project?.name ?? null,
      lead_agent_id: record.lead_agent_id,
      status: String(run.status ?? "queued"),
      state: String(run.state ?? "working"),
      created_at: record.created_at,
      updated_at: typeof run.updated_at === "string" ? run.updated_at : record.created_at,
      ended_at: typeof run.ended_at === "string" ? run.ended_at : null,
      team: {
        workers: typeof team.workers === "number" ? team.workers : 0,
        ...(typeof team.waiting === "number" && team.waiting > 0 ? { waiting: team.waiting } : {}),
      },
      ...(run.wake !== undefined ? { wake: run.wake } : {}),
      cost: run.cost,
      run: runSummary,
    };
  }

  /** Resolves a mission record by id in the current workspace, falling back to launch.mission on an existing run. */
  async function resolveMission(id: string, workspace: string | null): Promise<MissionRecord | undefined> {
    if (!ID.test(id)) return undefined;
    const stored = await getMissionRecord(store.settings, id, workspace);
    const runId = stored ? stored.run_id : id;
    if (await runOutOfScope(runId)) return undefined;
    const row = await store.runs.get(runId);
    if (!row || row.purgedAt !== null) return undefined;
    if (stored) return stored;
    const launch = await launchOf(store, id);
    if (!launch?.mission) return undefined;
    return missionRecordFromLaunch(id, launch.mission);
  }

  async function buildMissionDetail(record: MissionRecord, reqOrigin: string, workspace: string | null, includeWorkers: boolean) {
    const view = await runRead(record.run_id, reqOrigin, undefined, false);
    if (!view) throw new ApiError("not_found", `no mission ${record.id}`);
    const decorated = await decorateRun(view);
    const project = record.project_id ? await getProject(store.settings, record.project_id, workspace) : undefined;
    const workers: Record<string, unknown>[] = [];
    if (includeWorkers && runTeams(env)) {
      const rawWorkers = await workersOf(store, record.run_id);
      for (const worker of rawWorkers.values()) {
        if (!worker.run) continue;
        const wView = await runRead(worker.run.id, reqOrigin, undefined, false);
        if (!wView) continue;
        const wDec = await decorateRun(wView);
        workers.push({
          ...summaryOfView(wDec),
          ...(wDec.team !== undefined ? { team: wDec.team } : {}),
          ...(wDec.wake !== undefined ? { wake: wDec.wake } : {}),
        });
      }
    }
    const summary = missionSummary(record, decorated, project);
    return { ...summary, run: decorated, workers, project: project ?? null };
  }

  async function create(req: IncomingMessage, res: ServerResponse) {
    if (!runTeams(env)) throw unsupported("missions", TEAM_REQUIRED_MESSAGE);
    const body = await bodyOf(req);
    const extra = unknownFields(body, BODY_FIELDS.createMission);
    if (extra.length) throw invalid(extra);
    const issues = createMissionIssues(body);
    if (issues.length) throw invalid(issues);

    const workspace = workspaceNow() ?? null;
    const reqOrigin = linkOrigin(req);
    const answer = await idempotent(req, "/missions", body, async (origin): Promise<Answer> => {
      // Recover an earlier mission start committed under this Idempotency-Key before its HTTP response was saved.
      const first = origin && (await findRunOfOrigin(origin.key));
      if (first) {
        if (first.existing?.fingerprint !== origin.fingerprint) throw idempotencyMismatch();
        let recovered = await resolveMission(first.runId, workspace);
        if (!recovered) {
          const launch = await launchOf(store, first.runId);
          if (launch?.mission) {
            recovered = missionRecordFromLaunch(first.runId, launch.mission);
            await saveMissionRecord(store.settings, recovered, workspace);
          }
        }
        if (recovered) {
          const detail = await buildMissionDetail(recovered, reqOrigin, workspace, true);
          return {
            status: 202,
            body: detail,
            headers: {
              location: `/v2/missions/${encodeURIComponent(recovered.id)}`,
              "cache-control": "no-store",
              "idempotent-replayed": "true",
            },
          };
        }
      }

      const projectId = typeof body.project_id === "string" ? body.project_id : null;
      if (projectId) await assertLocalProjects();
      const project = projectId ? await getProject(store.settings, projectId, workspace) : undefined;
      if (projectId && !project) throw new ApiError("not_found", `no project ${projectId}`);

      const hasShell = await hasShellForAgents();
      const builtInSpecialistId = builtInMissionAgentId(MISSION_SPECIALIST_AGENT_ID, workspace);
      const builtInLeadId = builtInMissionAgentId(MISSION_LEAD_AGENT_ID, workspace);
      await ensureBuiltInAgent(builtInSpecialistId, () => specialistDefinition(hasShell, builtInSpecialistId));

      const requestedAgentId = typeof body.agent_id === "string" ? body.agent_id : undefined;
      let leadEntry: AgentEntry;
      if (requestedAgentId === undefined || requestedAgentId === builtInLeadId) {
        await ensureBuiltInAgent(builtInLeadId, () => teamLeadDefinition(hasShell, builtInLeadId, builtInSpecialistId));
        leadEntry = await needRunnableAgent(builtInLeadId);
      } else {
        leadEntry = await needRunnableAgent(requestedAgentId);
        const revBody = (leadEntry.revision?.body ?? {}) as { tools?: readonly string[]; toolSettings?: unknown };
        if (!revBody.tools?.includes(TEAM_TOOL) || teamListOf(revBody.toolSettings).length === 0) {
          throw invalid([{
            field: "agent_id",
            reason: "not_allowed",
            message: `Agent "${requestedAgentId}" must grant the team tool with tool_settings.team.agents configured to lead a mission.`,
          }]);
        }
      }

      const goal = (body.goal as string).trim();
      const title = deriveMissionTitle(goal, typeof body.title === "string" ? body.title : undefined);
      const createdAt = new Date().toISOString();
      const mission: MissionLaunch = {
        title,
        goal,
        project_id: project?.id ?? null,
        lead_agent_id: leadEntry.agent.id,
        created_at: createdAt,
      };

      const runBody: Json = {
        input: { content: goal },
        ...(body.effort !== undefined ? { effort: body.effort } : {}),
        ...(body.max_cost_usd !== undefined ? { max_cost_usd: body.max_cost_usd } : {}),
        ...(body.file_ids !== undefined ? { file_ids: body.file_ids } : {}),
        ...(body.labels !== undefined ? { labels: body.labels } : {}),
      };

      const started = await startRunOf(leadEntry, runBody, {
        title,
        mission,
        ...(origin ? { origin } : {}),
        ...(project ? { project: { id: project.id, name: project.name, description: project.description } } : {}),
      });

      const record: MissionRecord = {
        id: started.id,
        run_id: started.id,
        title,
        goal,
        project_id: project?.id ?? null,
        lead_agent_id: leadEntry.agent.id,
        created_at: new Date(started.startedAt).toISOString(),
      };
      await saveMissionRecord(store.settings, record, workspace);

      const detail = await buildMissionDetail(record, reqOrigin, workspace, false);
      return {
        status: 202,
        body: detail,
        headers: {
          location: `/v2/missions/${encodeURIComponent(record.id)}`,
          "cache-control": "no-store",
        },
      };
    });
    return send(res, answer.status, answer.body, answer.headers);
  }

  async function list(req: IncomingMessage, res: ServerResponse, url: URL) {
    const projectFilter = url.searchParams.get("project_id") ?? undefined;
    if (projectFilter !== undefined) {
      await assertLocalProjects();
      const issues = projectIdIssues(projectFilter, "project_id");
      if (issues.length) throw invalid(issues);
    }
    const workspace = workspaceNow() ?? null;
    const records = await listMissionRecords(store.settings, workspace);
    const filtered = projectFilter ? records.filter((rec) => rec.project_id === projectFilter) : records;
    const origin = linkOrigin(req);
    const projectCache = new Map<string, ProjectView | undefined>();
    const projectOf = async (id: string | null): Promise<ProjectView | undefined> => {
      if (!id) return undefined;
      if (!projectCache.has(id)) projectCache.set(id, await getProject(store.settings, id, workspace));
      return projectCache.get(id);
    };

    const missions = [];
    for (const record of filtered) {
      if (await runOutOfScope(record.run_id)) continue;
      const row = await store.runs.get(record.run_id);
      if (!row || row.purgedAt !== null) continue;
      const view = await runRead(record.run_id, origin, undefined, false);
      if (!view) continue;
      const decorated = await decorateRun(view);
      missions.push(missionSummary(record, decorated, await projectOf(record.project_id)));
    }
    return send(res, 200, { missions, teams_enabled: runTeams(env) }, { "cache-control": "no-store" });
  }

  async function get(req: IncomingMessage, res: ServerResponse, id: string) {
    const workspace = workspaceNow() ?? null;
    const record = await resolveMission(id, workspace);
    if (!record) throw new ApiError("not_found", `no mission ${id}`);
    const detail = await buildMissionDetail(record, linkOrigin(req), workspace, true);
    return send(res, 200, detail, { "cache-control": "no-store" });
  }

  async function stop(req: IncomingMessage, res: ServerResponse, url: URL, id: string) {
    const workspace = workspaceNow() ?? null;
    const record = await resolveMission(id, workspace);
    if (!record) throw new ApiError("not_found", `no mission ${id}`);
    const lastMessageId = url.searchParams.get("last_message_id") ?? undefined;
    if (lastMessageId === "") {
      throw invalid([{ field: "last_message_id", reason: "empty", message: "last_message_id is a message's id, or none for a run that has taken no message since its start" }]);
    }
    const target = lastMessageId === undefined ? {} : { last_message_id: lastMessageId };
    const answer = await idempotent(req, `/missions/${record.id}/stop`, target, async (origin): Promise<Answer> => {
      const run = await needRun(record.run_id);
      const { stopped, replayed, wakesEnded } = await stopRun(run, {
        ...(origin ? { key: origin.key } : {}),
        ...(lastMessageId !== undefined ? { lastMessageId } : {}),
      });
      const { status, state } = await runStatusState(run.id);
      return {
        status: 202,
        body: {
          id: record.id,
          run_id: record.run_id,
          stopped,
          status,
          state,
          ...(wakesEnded > 0 ? { wakes_ended: wakesEnded } : {}),
        },
        headers: {
          "cache-control": "no-store",
          ...(replayed ? { "idempotent-replayed": "true" } : {}),
        },
      };
    });
    return send(res, answer.status, answer.body, answer.headers);
  }

  return { create, list, get, stop };
}
