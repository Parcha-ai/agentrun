// Who leads (team.ts): an agent whose revision grants `team` and lists, in its own tool settings, the agents its runs may
// start (definition.tool_settings.team.agents). Read from the revision alone, never from a call, a label or the
// environment. A leaf module (a type import alone), so the settings check (tool-plane.ts) and the runner share it.
import type { InputIssue } from "./errors.js";

/** The most agents a lead lists. */
export const TEAM_AGENTS_MAX = 20;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** The issues of `value` as an agent's team list under `at`: 1 to TEAM_AGENTS_MAX agent ids, each once. Whether each is
 *  an agent of this one's workspace, and not itself, needs the store: the save asks it (server.ts teamSaveIssues). */
export function teamListIssues(value: unknown, at: string): InputIssue[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > TEAM_AGENTS_MAX) return [{ field: at, reason: "not_an_option", message: `${at} lists 1 to ${TEAM_AGENTS_MAX} agent ids, the agents its runs may start; leave it out for none` }];
  return value.flatMap((id, index): InputIssue[] => {
    if (typeof id !== "string" || !AGENT_ID.test(id)) return [{ field: `${at}[${index}]`, reason: "bad_format", message: `${at}[${index}] is not an agent id` }];
    return value.indexOf(id) === index ? [] : [{ field: `${at}[${index}]`, reason: "not_an_option", message: `${JSON.stringify(id)} is listed twice` }];
  });
}

/** The agents a revision's tool settings list, where the list reads (teamListIssues finds nothing); else none. */
export function teamListOf(toolSettings: unknown): readonly string[] {
  const team = (toolSettings as { team?: { agents?: unknown } } | undefined)?.team;
  return team?.agents === undefined || teamListIssues(team.agents, "agents").length ? [] : (team.agents as string[]);
}
