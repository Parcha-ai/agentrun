// A revision's skills laid in a run's folder, through the run's Workspace, at each claim, where a run that reads its
// files finds them. A run whose computer is a desktop or a phone gets that kind's skill beside them (kind-skills.ts).
// This is the one writer of the run's .agents/skills/: it only adds what is missing. What a harness loads and what the
// prompt names is never read back from there (the run's computer can write there): it is the texts layOwnSkills
// returns, the revision's and the kind's.
import type { SkillTexts } from "../skills.js";
import { kindSkillOf } from "./kind-skills.js";
import { relativeSegments } from "./paths.js";
import { type Workspace, WorkspaceError } from "./workspace.js";

/** Where a run's skills are, from its folder's root. */
export const RUN_SKILLS_DIR = ".agents/skills";

/** Lays the revision's own skills in the run's `.agents/skills/` at a claim, keeping what is there: each skill folder
 *  not there yet is written, one that is (laid at an earlier claim) is left as it is. Every path is checked first, by the Workspace's own rule: one that
 *  would leave `.agents/skills/` (absolute, "..", an empty segment, a backslash, or none) is ESCAPE, and nothing is
 *  written. A link on the way is ESCAPE too, and nothing is written through it.
 *
 *  `computer`: the run's computer kind. A desktop or a phone brings its kind's skill (desktop-computer, phone-computer),
 *  laid as `<name>/SKILL.md` beside the agent's own, unless one of the agent's skills has that name (the agent's stays,
 *  and the kind's is not laid), and only when that folder is not there yet.
 *
 *  Returns the run's skill files' texts by path: the revision's, and the kind's `<name>/SKILL.md` where the kind brings
 *  one (laid now or at an earlier claim), so the run's skill list (the prompt's, or a harness's own) names it as it
 *  names the revision's. These, never the folder's files, are what the run's harness and prompt get at every claim. */
export async function layOwnSkills(work: Workspace, skills: Readonly<Record<string, string>>, options: { readonly computer?: string } = {}): Promise<SkillTexts> {
  const files = Object.entries(skills);
  for (const [path] of files) {
    if (relativeSegments(path).length === 0) throw new WorkspaceError("ESCAPE", `the skill path ${JSON.stringify(path)} names no file under ${RUN_SKILLS_DIR}/`, { path });
  }
  const kind = kindSkillOf(options.computer);
  const own = new Set(files.map(([path]) => relativeSegments(path)[0]));
  if (kind !== undefined && !own.has(kind.name)) files.push([`${kind.name}/SKILL.md`, kind.text]);
  // Each file an own property of a plain object: assigned, a file named __proto__ would set the prototype instead.
  const texts: SkillTexts = Object.fromEntries(files);
  if (!files.length) return texts;
  try {
    // What is there is asked with stat, which answers a fresh folder's missing .agents/skills/ with undefined: no error
    // is read as "not there", so no check of an error's class decides it (a run's own process gets its errors over its
    // channel, where beta.50 lost WorkspaceError's class and failed every new run that had a skill).
    const there = (await work.stat(RUN_SKILLS_DIR)) === undefined ? new Set<string>() : new Set((await work.list(RUN_SKILLS_DIR)).map((entry) => entry.name));
    const missing = files.filter(([path]) => !there.has(relativeSegments(path)[0]!));
    if (!missing.length) return texts;
    await work.mkdir(RUN_SKILLS_DIR);
    for (const [path, text] of missing) await work.write(`${RUN_SKILLS_DIR}/${path}`, text);
  } catch (error) {
    throw laidFailed(error);
  }
  return texts;
}

/** A lay's failure, saying it was the lay of the run's skills: a WorkspaceError keeps its code, its path and its words
 *  (the backend's: an Archil failure in serve's sentence for it, archil.ts, never Archil's own) after that. */
function laidFailed(error: unknown): unknown {
  const code = (error as { code?: unknown } | null)?.code;
  if (!(error instanceof Error) || error.name !== "WorkspaceError" || typeof code !== "string") return error;
  const path = (error as { path?: unknown }).path;
  return new WorkspaceError(code as WorkspaceError["code"], `laying the run's skills in ${RUN_SKILLS_DIR}/: ${error.message}`, { ...(typeof path === "string" ? { path } : {}), cause: error });
}
