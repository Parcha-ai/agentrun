// What claude-agent's CLI is handed of a skill on a server that serves others (serves-others.ts servesOthers), or wherever
// AgentRun can't tell that it serves its owner alone: a runner in a process of its own counts as serving others. Its skills
// run there as anywhere, on the guards its adapter always sets (run-adapters-claude-agent: no settings sources, every hook
// off, a skill's inline commands off, the CLI's own reads of absolute paths denied, a SKILL.md's front matter cut to its
// name and description). One more is decided here: the arguments the model's Skill call hands a skill (its `$ARGUMENTS`)
// are dropped, so no `@path` the model writes reaches the skill's text.
import { servesOthers, type ServesOthersFacts } from "./serves-others.js";

/** What a runner told nothing of its server knows: that it is apart from it, with no answer from it. Serving others
 *  (serves-others.ts runnerUnproven). */
export const KNOWS_NOTHING: ServesOthersFacts = { runner: { placement: "separate" } };

/** Whether claude-agent hands a skill the arguments the model's Skill call gives it (its `$ARGUMENTS`) on the server `facts`
 *  describe: only on one that serves its owner alone. The CLI reads any `@path` in those arguments from the host's disk, so
 *  elsewhere (a server that serves others, a runner apart from its server that can't prove what its server serves) the
 *  model's arguments are dropped and a skill loads by its name alone. */
export async function claudeSkillArgs(facts: ServesOthersFacts): Promise<boolean> {
  return !(await servesOthers(facts));
}
