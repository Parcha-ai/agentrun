// A revision's skills laid in a run's folder, through the run's Workspace, at each claim, where a run that reads its
// files finds them. A run whose computer is a desktop or a phone gets that kind's skill beside them, and a run the
// browser is bound to the browser's (kind-skills.ts).
// This is the one writer of the run's .agents/skills/, and at every claim it makes that folder the claim's skills
// exactly: a file whose bytes differ is written again, a file or a folder they do not have is removed, and a link or
// anything else at one of their paths is replaced. The run's computer can write there (its shell writes the folder it
// mounts itself, past the run's Workspace), so nothing an earlier claim's computer left there lasts into the next claim.
// What a harness loads and what the prompt names are never read back from there: they are the texts layOwnSkills
// returns, the revision's and the kind's. The run's own read answers a path there from the same texts (readingSkills),
// since the computer can still rewrite the folder mid-claim.
import type { SkillTexts } from "../skills.js";
import { BROWSER_SKILL, kindSkillOf } from "./kind-skills.js";
import { grepTexts } from "./local.js";
import { foldedBelow, foldedName } from "./folded.js";
import { AGENTS_DIR, relativeSegments } from "./paths.js";
import { type Entry, GREP_MAX, type GrepOptions, type Stat, type Workspace, WorkspaceError } from "./workspace.js";

/** Where a run's skills are, from its folder's root. */
export const RUN_SKILLS_DIR = ".agents/skills";

/** A skill file's bytes: a text as UTF-8. */
const bytesOf = (file: string | Uint8Array): Uint8Array => (typeof file === "string" ? Buffer.from(file, "utf8") : file);

/** Lays the claim's skills in the run's `.agents/skills/` exactly, at every claim: the revision's own (a moved project's
 *  as its pinned snapshot holds them), and a desktop's or a phone's kind skill. Every path is checked first, by the
 *  Workspace's own rule: one that would leave `.agents/skills/` (absolute, "..", an empty segment, a backslash, or none)
 *  is ESCAPE, and nothing is written. Then each of them whose bytes differ there (not there, another text, a folder, a
 *  link, anything but a file) is written again, and everything else there is removed: a file, a folder or a link a
 *  skill does not have. A link is removed with the folder it is in (the Workspace removes a link only inside a folder it
 *  removes), and that folder's files are written again. A link at `.agents/` itself is ESCAPE when there is a skill to
 *  lay: the Workspace neither follows it nor removes it, and nothing is written through it.
 *
 *  `computer`: the run's computer kind. A desktop or a phone brings its kind's skill (desktop-computer, phone-computer),
 *  laid as `<name>/SKILL.md` beside the agent's own, unless one of the agent's skills has that name (the agent's stays,
 *  and the kind's is not laid). `browser`: the browser is bound to the run (granted, or its computer), and its skill
 *  (`browser`) is laid the same way.
 *
 *  A file whose name folds to SKILL.md but is not exactly SKILL.md is skipped (shadowsSkillFile). This includes case
 *  variants, e.g. `cite/skill.md`, and trailing dots, e.g. `cite/SKILL.md.`. The file is never laid or returned.
 *
 *  `modes`: a moved project's skill modes, its pinned snapshot's (claim.ts movedSkills). A file this writes, and a
 *  folder this makes, that has one is given it again after the lay: a written file is a new one, whose mode is the
 *  Workspace's default, so a script the computer rewrote would lose its executable bit.
 *
 *  `folders`: a moved project's skill folders, its pinned snapshot's, by path under `.agents/skills/`. Each is kept, and
 *  made when it is not there, an empty one (a skill's `output/`) included; the run's read lists it (readingSkills).
 *
 *  Returns the run's skill files by path: the revision's, and the kind's `<name>/SKILL.md` where the kind brings one, so
 *  the run's skill list (the prompt's, or a harness's own) names it as it names the revision's. These, never the
 *  folder's files, are what the run's harness, its prompt and its read get at every claim. */
export async function layOwnSkills(work: Workspace, skills: SkillTexts, options: { readonly computer?: string; readonly browser?: boolean; readonly modes?: SkillModes; readonly folders?: readonly string[] } = {}): Promise<SkillTexts> {
  const dirs = options.folders ?? [];
  for (const path of [...Object.keys(skills), ...dirs]) {
    if (relativeSegments(path).length === 0) throw new WorkspaceError("ESCAPE", `the skill path ${JSON.stringify(path)} names no file under ${RUN_SKILLS_DIR}/`, { path });
  }
  const files = Object.entries(skills).filter(([path]) => !shadowsSkillFile(path));
  const own = new Set(files.map(([path]) => relativeSegments(path)[0]));
  for (const kind of [kindSkillOf(options.computer), options.browser ? BROWSER_SKILL : undefined]) {
    if (kind !== undefined && !own.has(kind.name)) files.push([`${kind.name}/SKILL.md`, kind.text]);
  }
  // Each file an own property of a plain object: assigned, a file named __proto__ would set the prototype instead.
  const texts: SkillTexts = Object.fromEntries(files);
  try {
    const made = await layExactly(work, texts, dirs, options.modes !== undefined);
    const moded = options.modes === undefined ? [] : made.filter((path) => options.modes!.has(path));
    if (moded.length) await options.modes!.set(moded);
  } catch (error) {
    throw laidFailed(error);
  }
  if (dirs.length) laidFolders.set(texts, dirs);
  return texts;
}

/** The `folders` each lay was given, by the skill files it returned: readingSkills answers them as folders. */
const laidFolders = new WeakMap<SkillTexts, readonly string[]>();

/** A moved project's skill modes (layOwnSkills `modes`): whether path `path` under `.agents/skills/` (a file's or a
 *  folder's) has one, and setting each of `paths`' to its own in the run's folder. */
export type SkillModes = { readonly has: (path: string) => boolean; readonly set: (paths: readonly string[]) => Promise<void> };

/** Whether skill path `path` ends in a name a filesystem that folds names reads as SKILL.md (folded.ts foldedName:
 *  `skill.md`, `Skill.MD`, `SKILL.md.`) and is not exactly SKILL.md. On a server whose disk folds names it is the
 *  SKILL.md beside it (the later write replaces the other), so it is never laid, listed or read. A skill is each
 *  exact `<name>/SKILL.md` (validate.ts skillNames), e.g. `team/review/SKILL.md` for the skill `team/review`. */
function shadowsSkillFile(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name !== "SKILL.md" && foldedName(name) === "skill.md";
}

/** `.agents/skills/` in `work` made `texts` exactly (layOwnSkills). What is there is asked with stat, which answers a
 *  missing path with undefined: no error is read as "not there", so no check of an error's class decides it (a run's own
 *  process gets its errors over its channel, where beta.50 lost WorkspaceError's class and failed every new run that had
 *  a skill).
 *
 *  With `made`, returns the paths it made under `.agents/skills/`: each file it wrote, and each folder that was not there
 *  before one of them was written; else none. */
async function layExactly(work: Workspace, texts: SkillTexts, dirs: readonly string[], made = false): Promise<string[]> {
  const wanted = new Map(Object.entries(texts).map(([path, file]) => [path, bytesOf(file)]));
  // Every folder on the way to a skill file, and each of `dirs` with the folders on the way to it, by its path under
  // .agents/skills/.
  const folders = new Set<string>(dirs);
  for (const path of [...wanted.keys(), ...dirs]) {
    const segments = path.split("/");
    for (let n = 1; n < segments.length; n++) folders.add(segments.slice(0, n).join("/"));
  }
  const at = (path: string): string => (path === "" ? RUN_SKILLS_DIR : `${RUN_SKILLS_DIR}/${path}`);
  /** The skill files already the claim's bytes there. */
  const right = new Set<string>();
  const sameBytes = async (path: string, stat: Stat, want: Uint8Array): Promise<boolean> => {
    if (stat.kind !== "file" || stat.size !== want.byteLength) return false;
    try {
      return Buffer.from(await work.read(at(path))).equals(want);
    } catch {
      // One it cannot read (a mode the computer took away, say) is replaced.
      return false;
    }
  };
  /** Folder `dir` (under .agents/skills/) made the claim's: each name in it the claim's or gone. */
  const walk = async (dir: string): Promise<void> => {
    const names = new Set((await work.list(at(dir))).map((entry) => entry.name));
    // A listing names no link, so each name the claim's skills have here is asked too.
    for (const path of [...wanted.keys(), ...folders]) {
      const cut = path.lastIndexOf("/");
      if ((cut === -1 ? "" : path.slice(0, cut)) === dir) names.add(path.slice(cut + 1));
    }
    for (const name of [...names].sort()) {
      const path = dir === "" ? name : `${dir}/${name}`;
      const stat = await work.stat(at(path));
      if (stat === undefined) continue;
      if (stat.kind === "link") {
        // Only the removal of the folder it is in takes a link away: that folder goes whole, and its files are laid again.
        await work.remove(at(dir), { recursive: true, force: true });
        for (const done of right) if (dir === "" || done.startsWith(`${dir}/`)) right.delete(done);
        return;
      }
      const want = wanted.get(path);
      if (want !== undefined) {
        if (await sameBytes(path, stat, want)) right.add(path);
        else await work.remove(at(path), { recursive: true, force: true });
      } else if (folders.has(path) && stat.kind === "dir") await walk(path);
      else await work.remove(at(path), { recursive: true, force: true });
    }
  };
  const agents = await work.stat(AGENTS_DIR);
  if (agents?.kind === "link") {
    if (wanted.size || dirs.length) throw new WorkspaceError("ESCAPE", `${AGENTS_DIR} is a link, which is never followed or written through`, { path: AGENTS_DIR });
    return [];
  }
  if (agents !== undefined && agents.kind !== "dir") await work.remove(AGENTS_DIR, { force: true });
  else if (agents !== undefined) {
    const there = await work.stat(RUN_SKILLS_DIR);
    // A link at .agents/skills goes with .agents/, which holds nothing but what this lays.
    if (there?.kind === "link") await work.remove(AGENTS_DIR, { recursive: true, force: true });
    else if (there !== undefined && there.kind !== "dir") await work.remove(RUN_SKILLS_DIR, { force: true });
    else if (there !== undefined) await walk("");
  }
  const written = Object.keys(texts).filter((path) => !right.has(path));
  // The folders that are not there: writing a file in one makes it, and each of `dirs` with nothing to write in it is
  // made below (mkdir makes the ones on the way).
  const missing: string[] = [];
  if (made || dirs.length) {
    for (const folder of [...folders].sort()) if ((await work.stat(at(folder))) === undefined) missing.push(folder);
  }
  const inside = (dir: string, path: string): boolean => path.startsWith(`${dir}/`);
  for (const path of written) await work.write(at(path), texts[path]!);
  for (const dir of dirs) {
    if (missing.includes(dir) && !written.some((path) => inside(dir, path)) && !dirs.some((other) => inside(dir, other))) await work.mkdir(at(dir));
  }
  return made ? [...missing, ...written] : [];
}

/** A lay's failure, saying it was the lay of the run's skills: a WorkspaceError keeps its code, its path and its words
 *  (the backend's: an Archil failure in serve's sentence for it, archil.ts, never Archil's own) after that. */
function laidFailed(error: unknown): unknown {
  const code = (error as { code?: unknown } | null)?.code;
  if (!(error instanceof Error) || error.name !== "WorkspaceError" || typeof code !== "string") return error;
  const path = (error as { path?: unknown }).path;
  return new WorkspaceError(code as WorkspaceError["code"], `laying the run's skills in ${RUN_SKILLS_DIR}/: ${error.message}`, { ...(typeof path === "string" ? { path } : {}), cause: error });
}

/** Workspace path `path`'s segments below the run's `.agents/skills/` ([] for that folder itself), as a filesystem that
 *  folds names would resolve it (folded.ts foldedBelow: ".AGENTS/Skills" is it too); undefined for a path not under it,
 *  or one the Workspace refuses. */
export function inRunSkills(path: string): string[] | undefined {
  let segments: string[];
  try {
    segments = relativeSegments(path);
  } catch {
    return undefined;
  }
  return foldedBelow(segments, RUN_SKILLS_DIR.split("/"));
}

/** Whether a grep from Workspace path `path` reaches into `.agents/skills/`: the root, or `.agents/` itself. */
function holdsRunSkills(path: string): boolean {
  try {
    const segments = relativeSegments(path);
    return segments.length === 0 || (segments.length === 1 && foldedName(segments[0]!) === AGENTS_DIR);
  } catch {
    return false;
  }
}

/** A Workspace's reads with every path under `.agents/skills/` (inRunSkills) answered from `skills`, the claim's skill
 *  files (layOwnSkills'), never from the folder: what the run's read, write and edit, and its hands, read through
 *  (run-tools.ts agentsShut). A path `skills` does not hold is not there; a folder is one on the way to a skill file, or
 *  one the lay that returned `skills` was given (layOwnSkills `folders`: a moved project's, an empty one included). A
 *  grep over the whole folder finds the skills' lines from `skills`, and none of the folder's own there. Every other
 *  path is `workspace`'s. */
export function readingSkills(workspace: Workspace, skills: SkillTexts): Pick<Workspace, "read" | "stat" | "list" | "grep"> {
  const files = new Map(Object.entries(skills).map(([path, file]) => [path, bytesOf(file)]));
  // Each folder: one on the way to a skill file, and each the lay was given (layOwnSkills `folders`) with the ones on
  // the way to it; "" when there is any.
  const dirs = laidFolders.get(skills) ?? [];
  const folders = new Set<string>(dirs);
  for (const path of [...files.keys(), ...dirs]) {
    const segments = path.split("/");
    for (let n = 0; n < segments.length; n++) folders.add(segments.slice(0, n).join("/"));
  }
  const isFolder = (path: string): boolean => folders.has(path);
  const shown = (path: string): string => JSON.stringify(path);
  const missing = (path: string): WorkspaceError => new WorkspaceError("NOT_FOUND", `${shown(path)} is not there`, { path });
  return {
    async stat(path) {
      const below = inRunSkills(path);
      if (below === undefined) return workspace.stat(path);
      const file = files.get(below.join("/"));
      if (file !== undefined) return { kind: "file", size: file.byteLength, mtimeMs: 0 };
      return isFolder(below.join("/")) ? { kind: "dir", size: 0, mtimeMs: 0 } : undefined;
    },
    async read(path, range) {
      const below = inRunSkills(path);
      if (below === undefined) return workspace.read(path, range);
      const file = files.get(below.join("/"));
      if (file === undefined) throw isFolder(below.join("/")) ? new WorkspaceError("REFUSED", `${shown(path)} is a directory`, { path }) : missing(path);
      const offset = Math.max(0, range?.offset ?? 0);
      return file.subarray(offset, range?.length === undefined ? undefined : offset + Math.max(0, range.length));
    },
    async list(dir) {
      const below = inRunSkills(dir);
      if (below === undefined) return workspace.list(dir);
      const from = below.join("/");
      if (files.has(from)) throw new WorkspaceError("REFUSED", `${shown(dir)} is not a directory`, { path: dir });
      const prefix = from === "" ? "" : `${from}/`;
      const entries = new Map<string, Entry>();
      for (const [path, file] of files) {
        if (!path.startsWith(prefix)) continue;
        const rest = path.slice(prefix.length);
        const cut = rest.indexOf("/");
        if (cut === -1) entries.set(rest, { name: rest, kind: "file", size: file.byteLength, mtimeMs: 0 });
        else if (!entries.has(rest.slice(0, cut))) entries.set(rest.slice(0, cut), { name: rest.slice(0, cut), kind: "dir", size: 0, mtimeMs: 0 });
      }
      for (const folder of folders) {
        const rest = folder.slice(prefix.length);
        if (folder.startsWith(prefix) && rest !== "" && !rest.includes("/")) entries.set(rest, { name: rest, kind: "dir", size: 0, mtimeMs: 0 });
      }
      if (!isFolder(from)) throw missing(dir);
      return [...entries.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    },
    async grep(pattern, given: GrepOptions = {}) {
      // A caller's skip is never taken, on any path: the only folder a grep through the claim's skills skips is the
      // run's own .agents/skills/, below.
      const { skip: _skip, ...options } = given;
      const from = options.path ?? "";
      const below = inRunSkills(from);
      if (below === undefined && !holdsRunSkills(from)) return workspace.grep(pattern, options);
      const under = below?.join("/");
      if (under !== undefined && !files.has(under) && !isFolder(under)) throw missing(from);
      const texts = [...files]
        .filter(([path]) => under === undefined || under === "" || path === under || path.startsWith(`${under}/`))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([path, bytes]) => ({ path: `${RUN_SKILLS_DIR}/${path}`, bytes }));
      // Both settled before this returns or throws: a search that failed never leaves the other's worker running.
      const [oursSettled, theirsSettled] = await Promise.allSettled([
        // The skills' lines, searched in grep's worker as a folder is (local.ts grepTexts): the caller's regex never runs
        // on the run's thread, and the search stops at grep's deadline (truncated "time") and at `max` matches.
        grepTexts(texts, pattern, options),
        // The folder's own lines, its .agents/skills/ never searched (GrepOptions skip): the computer's copy there is
        // never shown, and never counts toward `max`.
        below !== undefined ? { matches: [], truncated: false as const } : workspace.grep(pattern, { ...options, skip: RUN_SKILLS_DIR }),
      ]);
      if (oursSettled.status === "rejected") throw oursSettled.reason;
      if (theirsSettled.status === "rejected") throw theirsSettled.reason;
      const ours = oursSettled.value, theirs = theirsSettled.value;
      // A match under .agents/skills/ from the folder is dropped here too, should a Workspace below have searched there
      // after all (one that did not forward skip): only the claim's texts answer that folder.
      const folderMatches = theirs.matches.filter((match) => inRunSkills(match.path) === undefined);
      const matches = [...folderMatches, ...ours.matches].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line));
      const max = Math.min(options.max ?? GREP_MAX, GREP_MAX);
      if (matches.length > max) return { matches: matches.slice(0, max), truncated: "max" };
      return { matches, truncated: ours.truncated || theirs.truncated };
    },
  };
}
