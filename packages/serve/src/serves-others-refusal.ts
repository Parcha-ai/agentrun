// Why a process that reaches the person's own machine as the server's user (a local native run at its claim, a local
// source's capture) must refuse: the shared rule (serves-others.ts) on what the process knows of its server, never its
// environment alone, worded for the refusal. Told nothing of its server, it knows only that it is apart: serving others
// (KNOWS_NOTHING). Facts that throw, or a rule that throws on them, refuse too.
import { KNOWS_NOTHING } from "./claude-skills-off.js";
import { servesOthersWhy } from "./env-switch.js";
import { runnerUnproven, servesOthers, servesOthersByEnv, type ServesOthersFacts } from "./serves-others.js";

/** Why the process must refuse, as `{ byEnv, why }`: `byEnv` when its environment alone says its server serves others
 *  (`why` then names the variable, servesOthersWhy), else why it can't show that its server serves no one else.
 *  Undefined when the rule says it serves its owner alone. `facts`: what it is told of its server (absent: nothing);
 *  `env`: its own environment, the facts' env leg where the facts give none. */
export async function servesOthersRefusal(facts: (() => ServesOthersFacts) | undefined, env?: NodeJS.ProcessEnv): Promise<{ byEnv: boolean; why: string } | undefined> {
  const unreadable = { byEnv: false, why: "its server's facts could not be read" };
  let given: ServesOthersFacts;
  try {
    const told = facts ? facts() : KNOWS_NOTHING;
    if (told === null || typeof told !== "object") return unreadable;
    given = env !== undefined && told.env === undefined ? { ...told, env } : told;
  } catch {
    return unreadable;
  }
  try {
    if (!(await servesOthers(given))) return undefined;
  } catch {
    return unreadable;
  }
  if (given.env !== undefined && servesOthersByEnv(given.env)) return { byEnv: true, why: servesOthersWhy(given.env) ?? "AGENTRUN_API_ONLY is on" };
  if (given.runner !== undefined && runnerUnproven(given.runner)) return { byEnv: false, why: "it runs apart from its server, with no answer from it that it serves no one else" };
  return { byEnv: false, why: "its server serves others (API-only, a public URL, a listener past loopback, or more than one caller)" };
}
