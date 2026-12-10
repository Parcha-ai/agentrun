// The skills a run's computer kind brings: how to look, act, check and recover on a desktop (desktop-computer) or a phone
// (phone-computer), and how to look at a page in the browser (browser), which a run gets wherever the browser is bound to
// it: granted, or its computer. Each is the SKILL.md beside this file (kind-skills/<kind>/SKILL.md, copied next to the
// server by the build), laid in a run's .agents/skills/<name>/ with the agent's own skills at the claim
// (revision-skills.ts layOwnSkills).
import { readFileSync } from "node:fs";
import { serveFile } from "../serve-file.js";

/** A kind's skill: its name (its folder under .agents/skills/, as its front matter says it) and its SKILL.md's text. */
export type KindSkill = { readonly name: string; readonly text: string };

/** The computer kinds that bring a skill. */
export type SkillKind = "desktop" | "phone";

const read = (kind: SkillKind | "browser"): KindSkill => {
  const text = readFileSync(serveFile(`dist/workspace/kind-skills/${kind}/SKILL.md`), "utf8");
  const name = /^---\nname: ([a-z0-9-]+)\n/.exec(text)?.[1];
  if (!name) throw new Error(`the ${kind} kind's SKILL.md names no skill in its front matter`);
  return { name, text };
};

/** Each kind's skill, read once. */
export const KIND_SKILLS: Readonly<Record<SkillKind, KindSkill>> = Object.freeze({ desktop: read("desktop"), phone: read("phone") });

/** The browser's skill (kind-skills/browser/SKILL.md): laid for a run the browser is bound to, whatever its computer. */
export const BROWSER_SKILL: KindSkill = Object.freeze(read("browser"));

/** The skill a run's computer kind brings, if it brings one: a desktop's or a phone's. The browser's is laid wherever the
 *  browser is bound to the run (layOwnSkills `browser`), whatever its computer. */
export const kindSkillOf = (kind: string | undefined): KindSkill | undefined => (kind === "desktop" || kind === "phone" ? KIND_SKILLS[kind] : undefined);

/** A run's skill files without the one its computer kind brings: for a computer the claim did not start (every tool of
 *  it set to deny: ClaimComputer.off), whose skill is named to no one. An authored skill of that name is the agent's own,
 *  and stays. */
export function withoutKindSkill(files: readonly string[], authored: Readonly<Record<string, unknown>>, kind: string | undefined): readonly string[] {
  const skill = kindSkillOf(kind);
  return skill ? withoutSkill(files, authored, skill) : files;
}

/** A run's skill files without `skill`, one laid beside the agent's own (a kind's, or the browser's): for a run whose
 *  session did not get what it is about. An authored skill of that name is the agent's own, and stays. */
export function withoutSkill(files: readonly string[], authored: Readonly<Record<string, unknown>>, skill: KindSkill): readonly string[] {
  if (Object.keys(authored).some((path) => path.split("/")[0] === skill.name)) return files;
  return files.filter((file) => file !== `${skill.name}/SKILL.md`);
}
