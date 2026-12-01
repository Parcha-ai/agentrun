// A skill declares no hooks. Claude Code reads a `hooks` key in a SKILL.md's front matter as commands to run in the CLI's
// own process on the host, outside every tool AgentRun gates. AgentRun runs none: the claude-agent adapter hands the CLI
// a SKILL.md cut to its name and description, with every hook off. A skill that declares one is refused at its save, in
// words, so no agent is saved that counts on a hook that would never run.
import { parseDocument } from "yaml";

/** Why a skill is refused for the hooks its SKILL.md declares, in words: a save's 422. */
export const SKILL_HOOKS_OFF = "A skill's SKILL.md declares hooks in its front matter. AgentRun runs no skill hooks: remove the hooks key.";

/** A SKILL.md's front matter: the text between its opening `---` line and the next `---` line, as the CLI reads it. */
const FRONT = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
/** A `hooks` key at a line's start, quoted or not: what a front matter that does not parse is read for. */
const HOOKS_LINE = /^[ \t]*(?:hooks|"hooks"|'hooks')[ \t]*:/m;

/** Whether a SKILL.md's `text` declares hooks: its front matter, read as YAML, is a mapping with a top-level `hooks` key;
 *  or it does not read as a mapping and a line of it starts with one. */
export function declaresHooks(text: string): boolean {
  const front = FRONT.exec(text);
  if (!front) return false;
  let map: unknown;
  try {
    const doc = parseDocument(front[1]!, { uniqueKeys: false, strict: false });
    map = doc.errors.length === 0 ? doc.toJS() : undefined;
  } catch {
    map = undefined;
  }
  if (map !== null && typeof map === "object" && !Array.isArray(map)) return Object.hasOwn(map, "hooks");
  return HOOKS_LINE.test(front[1]!);
}

/** The skill files (path to text, as a revision holds them) whose SKILL.md declares hooks, sorted. Anything but a map of
 *  paths holds none. */
export function skillsWithHooks(files: unknown): string[] {
  if (files === null || typeof files !== "object" || Array.isArray(files)) return [];
  return Object.entries(files as Record<string, unknown>).filter(([path, text]) => (path === "SKILL.md" || path.endsWith("/SKILL.md")) && typeof text === "string" && declaresHooks(text as string)).map(([path]) => path).sort();
}
