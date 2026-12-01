// claude-agent runs without skills on a server that serves others (serves-others.ts servesOthers), and wherever AgentRun
// can't tell that it serves its owner alone: a runner in a process of its own counts as serving others. The CLI reads a
// skill's text past AgentRun: an @path in a SKILL.md, or in the arguments the model hands the Skill tool, is read from the
// host's disk into the model's context between tool calls, whatever the run's tools allow. So on such a server the CLI is
// handed no skill and keeps its Skill tool off (the harness's own rule for a run with no skills), and an agent that
// carries skills of its own is refused, never run with them dropped: its save, a template's apply and a revision made
// current (422), its run's start (409), and its run's claim (before the run's skills are laid or its CLI starts). On a
// server that serves its owner alone, nothing changes. This is the one place that decides it and words it; every entry
// asks it.
import { builtinHarness, harnessOf } from "./harness-table.js";
import { servesOthers, type ServesOthersFacts } from "./serves-others.js";

/** The harness this module is about. */
export const CLAUDE_AGENT = "claude-agent";

/** Why an agent with skills does not run here, in words: a save's 422, a run's 409, a claim's failure. */
export const CLAUDE_SKILLS_OFF = "This server runs claude-agent without skills: a skill's text can make the CLI read files on the server's host. Remove the agent's skills, or run it on an AgentRun server of your own.";

/** What a runner told nothing of its server knows: that it is apart from it, with no answer from it. Serving others
 *  (serves-others.ts runnerUnproven). */
export const KNOWS_NOTHING: ServesOthersFacts = { runner: { placement: "separate" } };

/** How many skills an agent's definition carries: the skills it names (`definition.skills`, a list of names or a map of
 *  paths) and the skill files its revision holds. */
export function skillsCarried(body: { readonly skills?: unknown } | undefined, files?: unknown): number {
  const count = (given: unknown) => (Array.isArray(given) ? given.length : given !== null && typeof given === "object" ? Object.keys(given).length : 0);
  return Math.max(count(body?.skills), count(files));
}

/** Whether `harness` runs on claude-agent's adapter, read off its entry in `env`'s table, never its id alone: a harness
 *  module or a test's table is handed the built-in entries (harness-table.ts entriesOf), so it can add another id that
 *  spreads claude-agent's entry, with the same facts and adapter. */
export function onClaudeAgent(harness: string | undefined, env: NodeJS.ProcessEnv): boolean {
  if (harness === CLAUDE_AGENT) return true;
  const claude = builtinHarness(CLAUDE_AGENT);
  const entry = harnessOf(env, harness);
  return entry !== undefined && (entry.facts?.id === CLAUDE_AGENT || (claude?.adapter !== undefined && entry.adapter === claude.adapter));
}

/** Whether the CLI of a `harness` run is handed no skill on the server `facts` describe: claude-agent, or an id on its
 *  adapter in `env`'s table (onClaudeAgent), on one that serves others. */
export async function claudeSkillsOff(harness: string | undefined, facts: ServesOthersFacts, env: NodeJS.ProcessEnv): Promise<boolean> {
  return onClaudeAgent(harness, env) && (await servesOthers(facts));
}

/** Whether claude-agent hands a skill the arguments the model's Skill call gives it (its `$ARGUMENTS`) on the server `facts`
 *  describe: only on one that serves its owner alone. The CLI reads any `@path` in those arguments from the host's disk, so
 *  elsewhere (a server that serves others, a runner apart from its server that can't prove what its server serves) the
 *  model's arguments are dropped and a skill loads by its name alone. */
export async function claudeSkillArgs(facts: ServesOthersFacts): Promise<boolean> {
  return !(await servesOthers(facts));
}

/** Why a `harness` agent carrying `carried` skills does not run on the server `facts` describe, in words: CLAUDE_SKILLS_OFF
 *  for claude-agent with skills on a server that serves others; undefined otherwise. */
export async function claudeSkillsRefusal(harness: string | undefined, carried: number, facts: ServesOthersFacts, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  return carried > 0 && (await claudeSkillsOff(harness, facts, env)) ? CLAUDE_SKILLS_OFF : undefined;
}
