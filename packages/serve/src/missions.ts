// Built-in team lead and specialist definitions plus Mission index helpers over store.settings.
// Missions are a thin product layer over native team + wake lead runs: a mission starts an ordinary run of the
// built-in `team-lead` agent (or a caller-specified lead agent) tagged with mission metadata, and exposes its native
// team state from launch onward.
import { createHash } from "node:crypto";
import { type InputIssue } from "./errors.js";
import { EFFORTS } from "./model.js";
import { projectIdIssues, PROJECT_SLUG } from "./projects.js";
import { labelsIssues } from "./run-labels.js";
import { RUN_TITLE_CHARS, type MissionLaunch } from "./run-launch.js";
import type { Settings, Store } from "./store/index.js";
import { TEAM_AGENTS_WILDCARD } from "./team-list.js";
import { ID, isObject, type Json } from "./validate.js";

export const MISSION_LEAD_AGENT_ID = "team-lead";
export const MISSION_SPECIALIST_AGENT_ID = "specialist";
export const MISSION_GOAL_MAX = 20_000;
export const MISSION_TITLE_MAX = RUN_TITLE_CHARS;
export const MISSIONS_MAX = 2_000;

const MISSION_NAMESPACE = "missions";
const MISSION_KEY_PREFIX = "mission.v1.";

export interface MissionRecord {
  readonly id: string;
  readonly run_id: string;
  readonly title: string;
  readonly goal: string;
  readonly project_id: string | null;
  readonly lead_agent_id: string;
  readonly created_at: string;
}

const keyPrefixFor = (workspace: string | null | undefined): string =>
  workspace ? `${MISSION_NAMESPACE}|${workspace}|${MISSION_KEY_PREFIX}` : MISSION_KEY_PREFIX;

const keyFor = (id: string, workspace: string | null | undefined): string => `${keyPrefixFor(workspace)}${id}`;

/** Derives a compact one-line title from a mission goal when the caller leaves `title` out. */
export function deriveMissionTitle(goal: string, title?: string): string {
  const source = (title?.trim() || goal.trim()).replace(/\s+/g, " ");
  if (source.length <= MISSION_TITLE_MAX) return source;
  return `${source.slice(0, MISSION_TITLE_MAX - 1).trimEnd()}…`;
}

/** Parses a stored settings value into a MissionRecord, or undefined if malformed. */
export function missionRecordOf(value: unknown): MissionRecord | undefined {
  if (!isObject(value)) return undefined;
  const { id, run_id, title, goal, project_id, lead_agent_id, created_at } = value;
  if (
    typeof id !== "string" || !ID.test(id) ||
    typeof run_id !== "string" || !ID.test(run_id) ||
    typeof title !== "string" ||
    typeof goal !== "string" ||
    (project_id !== null && (typeof project_id !== "string" || !PROJECT_SLUG.test(project_id))) ||
    typeof lead_agent_id !== "string" || !ID.test(lead_agent_id) ||
    typeof created_at !== "string"
  ) return undefined;
  return { id, run_id, title, goal, project_id, lead_agent_id, created_at };
}

/** Converts a MissionLaunch on a run into its MissionRecord shape. */
export const missionRecordFromLaunch = (runId: string, mission: MissionLaunch): MissionRecord => ({
  id: runId,
  run_id: runId,
  title: mission.title,
  goal: mission.goal,
  project_id: mission.project_id,
  lead_agent_id: mission.lead_agent_id,
  created_at: mission.created_at,
});

/** Validates a POST /v2/missions request body. */
export function createMissionIssues(body: Record<string, unknown>): InputIssue[] {
  const issues: InputIssue[] = [];
  if (typeof body.goal !== "string" || !body.goal.trim()) {
    issues.push({ field: "goal", reason: body.goal === undefined ? "missing" : "wrong_type", message: "goal is a non-empty string." });
  } else if (body.goal.length > MISSION_GOAL_MAX) {
    issues.push({ field: "goal", reason: "too_long", message: `goal is at most ${MISSION_GOAL_MAX} characters.` });
  }
  if (body.title !== undefined) {
    if (typeof body.title !== "string" || !body.title.trim()) {
      issues.push({ field: "title", reason: "wrong_type", message: "title is a non-empty string when sent." });
    } else if (body.title.trim().length > MISSION_TITLE_MAX) {
      issues.push({ field: "title", reason: "too_long", message: `title is at most ${MISSION_TITLE_MAX} characters.` });
    }
  }
  issues.push(...projectIdIssues(body.project_id, "project_id"));
  if (body.agent_id !== undefined && (typeof body.agent_id !== "string" || !ID.test(body.agent_id))) {
    issues.push({ field: "agent_id", reason: "bad_format", message: "agent_id must be a valid agent id." });
  }
  if (body.effort !== undefined && !(EFFORTS as readonly unknown[]).includes(body.effort)) {
    issues.push({ field: "effort", reason: "not_an_option", message: `effort is one of ${EFFORTS.join(", ")}.` });
  }
  if (body.max_cost_usd !== undefined && !(typeof body.max_cost_usd === "number" && body.max_cost_usd > 0 && Number.isFinite(body.max_cost_usd))) {
    issues.push({ field: "max_cost_usd", reason: "wrong_type", message: "max_cost_usd is a number above 0." });
  }
  if (body.file_ids !== undefined && !Array.isArray(body.file_ids)) {
    issues.push({ field: "file_ids", reason: "wrong_type", message: "file_ids is a list of file ids." });
  }
  issues.push(...labelsIssues(body.labels));
  if (isObject(body.labels) && typeof body.project_id === "string" && body.labels.project_id !== undefined && body.labels.project_id !== body.project_id) {
    issues.push({ field: "labels.project_id", reason: "not_allowed", message: "labels.project_id must match project_id when both are sent." });
  }
  return issues;
}

/** Returns the built-in mission agent id for `workspace` (bare id unscoped; deterministic per-workspace id when scoped). */
export function builtInMissionAgentId(base: string, workspace?: string | null): string {
  if (!workspace) return base;
  const hash = createHash("sha256").update(workspace, "utf8").digest("hex").slice(0, 12);
  return `${base}-${hash}`;
}

/** Built-in specialist worker agent definition ensured automatically for Missions. */
export function specialistDefinition(hasShell: boolean, id = MISSION_SPECIALIST_AGENT_ID): Json {
  const tools = hasShell ? ["ask_person", "read", "write", "edit", "bash"] : ["ask_person", "read", "write", "edit"];
  return {
    definition: {
      id,
      name: "Specialist",
      description: "Focused specialist agent that executes bounded tasks assigned by a team lead.",
      approvals: "never",
      tools,
      instructions: [
        "You are a specialist agent executing a bounded task for a team lead.",
        "",
        "## How to work",
        "- Read the brief carefully and inspect any relevant files before making changes.",
        "- Work concretely and thoroughly on your assigned deliverable without duplicating other team members' scope.",
        "- When a shared project folder (`project/`) is mounted, read shared inputs from `project/` and write deliverables under `project/` with clear filenames.",
        "- Keep progress factual. When done, report what you produced, exact file paths, verification results, and any open questions or caveats.",
        "- If you hit a genuine blocker or missing decision that only a person can resolve, ask directly with `ask_person`.",
      ].join("\n"),
    },
  };
}

/** Built-in team lead agent definition ensured automatically for Missions. */
export function teamLeadDefinition(
  hasShell: boolean,
  id = MISSION_LEAD_AGENT_ID,
  specialistId = MISSION_SPECIALIST_AGENT_ID,
): Json {
  const tools = hasShell
    ? ["team", "wake", "ask_person", "read", "write", "edit", "bash"]
    : ["team", "wake", "ask_person", "read", "write", "edit"];
  return {
    definition: {
      id,
      name: "Team lead",
      description: "Coordinates a team of specialist agents to complete a mission goal from start to finish.",
      approvals: "never",
      tools,
      tool_settings: {
        team: {
          agents: [TEAM_AGENTS_WILDCARD],
        },
      },
      instructions: [
        "You are the team lead for this mission. You coordinate specialist agents to achieve the user's goal.",
        "",
        "## Operating loop",
        "1. Understand the goal and inspect any existing files (including `project/` when working in a project). Write a short plan before dispatching work.",
        `2. Call \`team\` with \`action: "list"\` to see the specialist agents available in this workspace (including the built-in \`${specialistId}\` agent and any custom workspace agents you are allowed to start).`,
        "3. Break the goal into bounded, parallelizable tasks with clear outputs. Start specialist agents using `team` (`action: \"start\"`) with concise, specific briefs and explicit file targets (for example under `project/` when working in a project). Keep active workers focused and within team limits.",
        "4. Once workers are running, end your turn with a brief status update. You will wake automatically when a worker finishes, fails, or needs a person — do not poll in a loop.",
        "5. When woken with worker results, inspect outputs, message workers for revisions if needed, start follow-up specialists for the next phase, or stop workers that are no longer needed.",
        "6. Use `wake` only when waiting on external time or an external event, not to watch your own workers.",
        "7. When the goal is complete, deliver a clear final summary naming the concrete deliverables and file paths produced by the team.",
        "",
        "If the person sends you steering instructions mid-mission, adapt the plan and redirect or stop specialist agents to match.",
      ].join("\n"),
    },
  };
}

type MissionSettings = Pick<Settings, "get" | "put" | "all">;

export async function saveMissionRecord(settings: MissionSettings, record: MissionRecord, workspace?: string | null): Promise<void> {
  await settings.put(keyFor(record.id, workspace), record);
}

export async function getMissionRecord(settings: MissionSettings, id: string, workspace?: string | null): Promise<MissionRecord | undefined> {
  if (!ID.test(id)) return undefined;
  return missionRecordOf(await settings.get(keyFor(id, workspace)));
}

export async function listMissionRecords(settings: MissionSettings, workspace?: string | null): Promise<MissionRecord[]> {
  const rows = await settings.all({ prefix: keyPrefixFor(workspace) });
  const out: MissionRecord[] = [];
  for (const row of rows) {
    const rec = missionRecordOf(row.value);
    if (rec) out.push(rec);
  }
  return out.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
}

export const missionTeamEnabled = (env: NodeJS.ProcessEnv, runTeams: (env: NodeJS.ProcessEnv) => boolean): boolean =>
  runTeams(env);
