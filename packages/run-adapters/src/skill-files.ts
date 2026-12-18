// A host's skills, as every adapter that takes them checks them (`skillProblems`), and a skill's own files, read by the
// model through a host tool. Written for AgentRun.
//
// A host that gives a harness skills writes each skill's files under one root (`<root>/<skill>/<path>`). The model reads
// what SKILL.md points it at through `read_skill_file`, a read-only host tool, and nothing else of the disk: the skill
// and its directory come from the host's own list, never from the request; the path must be one of that skill's listed
// files, exactly, and is refused before any filesystem call when it is absolute or climbs (`..`); no link is followed
// anywhere in it (each part is checked, the file is opened without following one, and the opened file is checked to
// be the expected one after the open, so a link swapped in between is caught).
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { HostTool } from "./types.js";

/** A skill a host gives a harness, which the model may load: its name, and its files by path, `SKILL.md` among them. */
export interface HostSkill {
  /** Lowercase letters, digits and dashes; `SKILL.md`'s front matter names it the same. */
  name: string;
  /** Each file's text by its path inside the skill, from `SKILL.md` to nested files, e.g. `reference/sources.md`. */
  files: Readonly<Record<string, string>>;
}

/** A skill, as the tool knows it: its name, and the paths of its files. */
export interface SkillFileList {
  name: string;
  files: readonly string[];
}

/** The tool's name, as the model calls it. */
export const READ_SKILL_FILE = "read_skill_file";
const MAX_BYTES = 1024 * 1024;

const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SKILL_PATH = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]{0,99}\/){0,4}[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
/** The most bytes a host's skills hold in all, every file of every skill (`skillProblems`): over it the set is refused. */
export const SKILL_BYTES = 1024 * 1024;

/** The skills, checked, as every adapter that takes a host's skills checks them when it is made: each a name, a
 *  `SKILL.md` whose front matter has that name and a description, and files at plain relative paths no two of which differ
 *  only in case, with no name ending in a dot and none but the top one named SKILL.md in any case, 1 MiB in all; or the problems. What one harness would refuse or rename (the Claude Agent CLI, Codex) is refused here for all of them. */
export function skillProblems(skills: readonly HostSkill[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  for (const skill of skills) {
    const name = String(skill?.name ?? "");
    if (!SKILL_NAME.test(name)) { problems.push(`the skill name ${JSON.stringify(name.slice(0, 80))} is not lowercase letters, digits and dashes`); continue; }
    if (seen.has(name)) problems.push(`the skill ${name} is given twice`);
    seen.add(name);
    const files = skill.files ?? {};
    const md = files["SKILL.md"];
    const front = typeof md === "string" ? /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(md)?.[1] : undefined;
    if (front === undefined) problems.push(`the skill ${name} has no SKILL.md with front matter`);
    else {
      if (!new RegExp(`^name:\\s*(['"]?)${name}\\1\\s*$`, "m").test(front)) problems.push(`the skill ${name}'s SKILL.md names it otherwise`);
      if (!/^description:\s*\S/m.test(front)) problems.push(`the skill ${name}'s SKILL.md has no description`);
    }
    // A case-insensitive filesystem (macOS, Windows) takes two paths that differ only in case for one file, the later
    // write replacing the earlier (a skill.md over the SKILL.md served). A path that is another's folder can't be written
    // as both (the folder for e.g. `reference/sources.md` is `reference`). Each path is kept by its fold.
    // A SKILL.md in any case anywhere but the top folder has no use in a skill, and is the shape a loader could take for
    // a skill of its own.
    const byFold = new Map<string, string>();
    for (const path of Object.keys(files)) {
      if (path !== "SKILL.md" && fold(path.slice(path.lastIndexOf("/") + 1)) === "skill.md") problems.push(`the skill ${name}'s file ${JSON.stringify(path.slice(0, 80))} is named SKILL.md, which only the skill's top folder holds`);
      const first = byFold.get(fold(path));
      if (first === undefined) byFold.set(fold(path), path);
      else problems.push(`the skill ${name}'s files ${JSON.stringify(first.slice(0, 80))} and ${JSON.stringify(path.slice(0, 80))} differ only in case, so they are one file on macOS and Windows`);
    }
    for (const folder of new Set([...byFold.keys()].flatMap((path) => path.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))))) {
      const file = byFold.get(folder);
      if (file !== undefined) problems.push(`the skill ${name}'s ${file} is both a file and a folder`);
    }
    for (const [path, text] of Object.entries(files)) {
      if (!SKILL_PATH.test(path) || path.split("/").some((part) => part === "." || part === "..")) problems.push(`the skill ${name}'s file ${JSON.stringify(path.slice(0, 80))} is not a plain relative path`);
      // Windows drops the dots at the end of a name when a path is opened without the \\?\ prefix: SKILL.md. is SKILL.md.
      else if (path.split("/").some((part) => part.endsWith("."))) problems.push(`the skill ${name}'s file ${JSON.stringify(path.slice(0, 80))} has a file or folder name ending in ".", which Windows drops, so it can name another file there`);
      if (typeof text !== "string") problems.push(`the skill ${name}'s file ${path} is not text`);
      else bytes += Buffer.byteLength(text);
    }
  }
  if (bytes > SKILL_BYTES) problems.push(`the skills hold ${bytes} bytes, more than ${SKILL_BYTES}`);
  return problems;
}

/** A path as a case-insensitive filesystem compares it: case folded both ways (ß is SS is ss) and one Unicode form, so
 *  paths that differ in either name the same file. */
function fold(path: string): string {
  return path.toUpperCase().toLowerCase().normalize("NFD");
}

/** Why `path` of `skill` is not readable, or undefined: the checks made before any filesystem call. */
function refusedBeforeDisk(skills: ReadonlyMap<string, ReadonlySet<string>>, skill: unknown, path: unknown): string | undefined {
  if (typeof skill !== "string" || typeof path !== "string") return "give a skill's name and a file's path, both as text";
  if (path.startsWith("/") || path.includes("\\") || path.split("/").some((part) => part === ".." || part === "." || part === "")) return `the path ${JSON.stringify(path.slice(0, 120))} is absolute or climbs (..): give a path inside the skill, as its SKILL.md names it`;
  const files = skills.get(skill);
  if (!files) return `${JSON.stringify(skill.slice(0, 80))} is not one of your skills`;
  if (!files.has(path)) return `${JSON.stringify(path.slice(0, 120))} is not one of the skill ${skill}'s files`;
  return undefined;
}

/** The file's text, read without following a link anywhere in its path; throws a reason a model can read. */
function readNoFollow(root: string, skill: string, path: string): string {
  // The root is resolved (its own path may pass through a link, as /tmp does on some machines); the skill's directory under
  // it is not: a link there would make its target the trusted base.
  const dir = join(realpathSync(root), skill);
  if (lstatSync(dir).isSymbolicLink()) throw new Error(`the skill ${skill}'s directory is a link, which is not followed`);
  let at = dir;
  for (const part of path.split("/")) {
    at = join(at, part);
    if (lstatSync(at).isSymbolicLink()) throw new Error(`the skill ${skill}'s ${path} goes through a link, which is not followed`);
  }
  const fd = openSync(at, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    // After the open: the file opened is the one checked, not a link swapped in between.
    if (process.platform === "linux") {
      if (readlinkSync(`/proc/self/fd/${fd}`) !== at) throw new Error(`the skill ${skill}'s ${path} is not the file it was`);
    } else {
      const opened = fstatSync(fd);
      const expected = lstatSync(at);
      if (opened.dev !== expected.dev || opened.ino !== expected.ino) throw new Error(`the skill ${skill}'s ${path} is not the file it was`);
    }
    if (!fstatSync(fd).isFile()) throw new Error(`the skill ${skill}'s ${path} is not a file`);
    if (fstatSync(fd).size > MAX_BYTES) throw new Error(`the skill ${skill}'s ${path} is larger than ${MAX_BYTES} bytes`);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** The host tool that reads the skills' files under `root` (`<root>/<skill>/<path>`): replay-safe, read-only. */
export function readSkillFileTool(root: string, skills: readonly SkillFileList[]): HostTool {
  const known = new Map(skills.map((skill) => [skill.name, new Set(skill.files)] as const));
  return {
    name: READ_SKILL_FILE,
    description: "Read a file of one of your skills: the skill's name and the file's path inside it, as its SKILL.md names it.",
    inputSchema: { type: "object", properties: { skill: { type: "string", enum: [...known.keys()] }, path: { type: "string" } }, required: ["skill", "path"], additionalProperties: false },
    replay: "safe",
    async call(args) {
      const { skill, path } = (args ?? {}) as { skill?: unknown; path?: unknown };
      const refused = refusedBeforeDisk(known, skill, path);
      if (refused) return { text: `Not read: ${refused}.`, isError: true };
      try {
        return { text: readNoFollow(root, skill as string, path as string) };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        return { text: `Not read: ${code === "ELOOP" ? `the skill ${String(skill)}'s ${String(path)} is a link, which is not followed` : (error as Error).message}.`, isError: true };
      }
    },
  };
}
