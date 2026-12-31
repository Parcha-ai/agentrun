// A revision's skills as a run's harness gets them. pi, when the run has the `read` tool, gets each skill's name, what it
// is for and its SKILL.md's path in the system prompt, and reads the SKILL.md with read when it fits the step it is on
// (on demand); read answers every path under .agents/skills/ from the claim's SkillTexts, never from the folder
// (run-tools.ts agentsShut). A run without read (bash alone, whose `cat` reads the folder the computer can rewrite, or
// no tool that reads) gets every skill's SKILL.md inlined there. claude-agent, codex
// and opencode load skills themselves (claude-agent's Skill tool, from a local plugin the adapter writes; Codex's own skills
// list, from the session's CODEX_HOME/skills; OpenCode's instructions; codex and opencode read a skill's files with
// read_skill_file): each gets every skill whole, every file of it, and the prompt keeps only the skills its adapter would
// refuse. The adapter's own check (its exported skillProblems) says which: serve takes any <name>/SKILL.md, the adapter
// only a lowercase name, a SKILL.md whose front matter names the skill and describes it, plain file paths, and 1 MiB in
// all.
//
// Every skill's text comes from the revision (its stored files, or a moved project's pinned snapshot) and the computer
// kind's own skill, held by the runner at each claim (SkillTexts). None is ever read back from the run's folder: the
// model and its computer can write there, and a skill a harness loads can carry what that harness runs.
import { learnedFront } from "./learn/workflow-draft.js";
import { skillNames } from "./validate.js";

/** A skill: its name (its directory under `.agents/skills/`), and each of its files' text by its path inside that
 *  directory, from `SKILL.md` to nested files, e.g. `reference/sources.md`. */
export type SkillFiles = { name: string; files: Record<string, string> };

/** A run's skill files by their path under `.agents/skills/`: the revision's texts, its computer kind's skill, or a moved
 *  project's files as its pinned snapshot holds them (bytes, which a skill's asset may be). */
export type SkillTexts = Readonly<Record<string, string | Uint8Array>>;

/** A harness's check of the skills it would load: why it refuses them, or none. */
export type SkillCheck = (skills: readonly SkillFiles[]) => string[];

/** `path` under the run's skills directory, as the workspace reads it; under `at`, the absolute folder of the run's own
 *  files, where that is not the one a relative path is in. */
const skillPath = (path: string, at?: string) => [...(at === undefined ? [] : [at]), ".agents", "skills", path].join("/");

/** Each of `paths` as its text in `texts` (bytes as UTF-8), in order. A path `texts` does not hold is no skill file of
 *  the run's. */
function textsOf(texts: SkillTexts, paths: readonly string[]): string[] {
  return paths.map((path) => {
    if (!Object.hasOwn(texts, path)) throw new Error(`the skill file ${JSON.stringify(path)} is not one of the revision's`);
    const text = texts[path]!;
    return typeof text === "string" ? text : Buffer.from(text).toString("utf8");
  });
}

/** The tools that read a file in the run's work/. */
export const READING_TOOLS: readonly string[] = ["read", "bash"];
/** Whether a run with `tools` reads its own files. */
export const readsFiles = (tools: readonly string[]): boolean => tools.some((tool) => READING_TOOLS.includes(tool));
/** Whether a run with `tools` is given its skills on demand: it has read, which answers a skill's path from the claim's
 *  SkillTexts. bash alone is not enough: its `cat` reads the folder, which the run's computer can rewrite mid-claim. */
export const readsSkills = (tools: readonly string[]): boolean => tools.includes("read");

/** The line before the skills a run reads on demand. */
export const ON_DEMAND = "Your skills follow: each one's name, what it is for and its file. When one fits the step you are on, read its SKILL.md whole with the read tool before you act, and follow it; the files it names are in its folder, read the same way.";
/** The most of a skill's description its line carries. */
const DESCRIPTION_MAX = 1024;

/** What a skill is for, as its line says it: its SKILL.md's front matter description, else its first line of text (a
 *  heading's words), else its name. One line, at most DESCRIPTION_MAX characters. */
function describedBy(name: string, text: string): string {
  const described = learnedFront(text)?.description;
  const body = text.replace(/\r\n/g, "\n").replace(/^---\n[\s\S]*?\n---\n/, "");
  const first = body.split("\n").map((line) => line.replace(/^#+\s*/, "").trim()).find(Boolean);
  return (described || first || name).replace(/\s+/g, " ").trim().slice(0, DESCRIPTION_MAX);
}

/** The instructions, then each skill as a line: its name, what it is for and its SKILL.md's path under the run's
 *  work/, which the run reads when the skill fits (on demand). */
function listingWith(instructions: string, skills: readonly { name: string; files: Readonly<Record<string, string>> }[], at?: string): string {
  const lines = skills.map(({ name, files }) => `- ${name}: ${describedBy(name, files["SKILL.md"] ?? "")} (${skillPath(`${name}/SKILL.md`, at)})`);
  return [instructions.trim(), ...(lines.length ? [ON_DEMAND, lines.join("\n")] : [])].join("\n\n");
}

/** The instructions, then each skill's SKILL.md, by name. */
function promptWith(instructions: string, skills: readonly { name: string; files: Readonly<Record<string, string>> }[]): string {
  const blocks = skills.map(({ name, files }) => `<skill name="${name}">\n${(files["SKILL.md"] ?? "").trim()}\n</skill>`);
  return [instructions.trim(), ...(blocks.length ? ["Your skills follow. Use the one that fits the step you are on.", ...blocks] : [])].join("\n\n");
}

/** The revision's instructions, then each skill's `<name>/SKILL.md` from `texts`, by name: whole, or, with `onDemand`
 *  (the run has read: readsSkills), as a line naming it, what it is for and its path (under `at`: skillPath). */
export function promptOf(instructions: string, skillFiles: Iterable<string>, texts: SkillTexts, { onDemand = false, at }: { onDemand?: boolean; at?: string } = {}): string {
  const names = skillNames(skillFiles);
  const read = textsOf(texts, names.map((name) => `${name}/SKILL.md`));
  const skills = names.map((name, i) => ({ name, files: { "SKILL.md": read[i]! } }));
  return onDemand ? listingWith(instructions, skills, at) : promptWith(instructions, skills);
}

/**
 * The revision's skills, by name, each with its files' text from `texts`. A file goes to the nearest skill above it
 * (e.g. `team/review/checklist.md` to `team/review` when there is a skill file there, e.g. `team/review/SKILL.md`,
 * else to `team` if it has one). A file with no skill above it belongs to none.
 */
export function skillsOf(skillFiles: Iterable<string>, texts: SkillTexts): SkillFiles[] {
  const paths = [...skillFiles].sort();
  const names = skillNames(paths);
  // The deepest first, so the first a path is under is the nearest.
  const deepest = [...names].sort((a, b) => b.length - a.length);
  const owned = paths.flatMap((path) => {
    const name = deepest.find((skill) => path.startsWith(`${skill}/`));
    return name === undefined ? [] : [{ name, path }];
  });
  const read = textsOf(texts, owned.map(({ path }) => path));
  const entries = new Map(names.map((name) => [name, [] as [string, string][]]));
  owned.forEach(({ name, path }, i) => entries.get(name)!.push([path.slice(name.length + 1), read[i]!]));
  // Each file an own property of a plain object: assigned, a file named __proto__ would set the prototype instead.
  return names.map((name) => ({ name, files: Object.fromEntries(entries.get(name)!) }));
}

/** The skills a harness loads itself (`native`) and the ones that stay in the prompt (`inlined`), by its own check: each
 *  skill on its own, then the ones it takes as a set (the set has a size cap). A set it refuses is inlined whole. */
export function splitSkills(skills: readonly SkillFiles[], check: SkillCheck): { native: SkillFiles[]; inlined: SkillFiles[] } {
  const native = skills.filter((skill) => check([skill]).length === 0);
  if (native.length && check(native).length) return { native: [], inlined: [...skills] };
  return { native, inlined: skills.filter((skill) => !native.includes(skill)) };
}

/** A run's system prompt, and the skills its harness loads itself. With the harness's `check`, the skills it takes are
 *  its own and leave the prompt, and the ones it refuses stay inlined; with none, the skills are as promptOf gives them
 *  (on demand, with `onDemand`). */
export function systemOf(instructions: string, skillFiles: Iterable<string>, texts: SkillTexts, check?: SkillCheck, { onDemand = false, at }: { onDemand?: boolean; at?: string } = {}): { system: string; native: SkillFiles[] } {
  if (!check) return { system: promptOf(instructions, skillFiles, texts, { onDemand, ...(at === undefined ? {} : { at }) }), native: [] };
  const { native, inlined } = splitSkills(skillsOf(skillFiles, texts), check);
  return { system: promptWith(instructions, inlined), native };
}
