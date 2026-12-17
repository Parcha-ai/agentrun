// EXPERIMENTAL (a pane: pane-loop.ts): the one place a pane's instructions are put together, for all four CLIs. Each
// driver writes the result into its own CLI's file (claude's instructions.md, codex's developer_instructions, pi's
// appended system prompt, agy's told file), so what one CLI is told, every CLI is told.
//
// In order: the operator section, the agent's own instructions (its revision's, as a headless run of it is given them), what the claim made
// of its repository, then the layers people write on the workspace disk (the workspace's desk/AGENTS.md, the agent's
// agents/<agent>/AGENTS.md), the repository's own instruction file, and last the sections the server generates (a
// SectionSource each). With none of the later layers, the text is the agent's instructions and the repository note
// alone, exactly as before.
//
// A section source is code the runner is composed with (paneSectionSources), never configuration: it declares its
// section ids up front, so two sources that would write the same section refuse the runner's start, and one source can
// never hide another's section. At each claim a source has SECTION_MS to answer; one that throws or takes longer is
// skipped and the pane starts without its section, said in the runner's log. A section it returns under an id it did not
// declare is dropped the same way. A body is cut at SECTION_BYTES.
import { keysSection } from "../onepassword/keys-section.js";
import type { Settings } from "../store/index.js";

/** One section the server generates for a pane's instructions: names and commands only, never a secret's value. */
export interface GeneratedSection {
  /** Stable, SECTION_ID; one section per id. */
  readonly id: string;
  /** The heading's text, such as "Keys". */
  readonly title: string;
  /** Markdown, at most SECTION_BYTES (longer is cut). */
  readonly body: string;
}

/** What a source is told of the claim it writes for. */
export interface SectionContext {
  readonly runId: string;
  readonly agentId: string;
  readonly workspace?: string;
  readonly cli: "claude" | "codex" | "pi" | "agy";
  readonly epoch: number;
}

/** Code that writes some of a pane's generated sections, under the ids it declares. */
export interface SectionSource {
  readonly ids: readonly string[];
  sections(context: SectionContext): Promise<readonly GeneratedSection[]>;
}

/** The layers people write, read at the claim (none yet where the workspace has no disk). */
export interface InstructionLayers {
  /** The workspace's desk/AGENTS.md (or CLAUDE.md where it has no AGENTS.md). */
  readonly workspace?: string;
  /** The agent's agents/<agent>/AGENTS.md (or CLAUDE.md). */
  readonly agent?: string;
  /** The repository's own CLAUDE.md or AGENTS.md, by the name it was read under. */
  readonly repo?: { readonly file: string; readonly text: string };
}

/** A section id: lowercase letters, digits and dashes, 1 to 32. */
export const SECTION_ID = /^[a-z0-9-]{1,32}$/;
/** The most bytes of one section's body (UTF-8); past it the body is cut and the cut said. */
export const SECTION_BYTES = 2048;
/** How long one source has to answer at a claim. */
export const SECTION_MS = 2000;

/** The ids of every source, checked once where the runner is composed: an id of the wrong shape, or one two sources
 *  declare, throws, so the runner does not start. Returns the sources as given. */
export function checkSectionSources(sources: readonly SectionSource[]): readonly SectionSource[] {
  const seen = new Set<string>();
  for (const source of sources) {
    for (const id of source.ids) {
      if (!SECTION_ID.test(id)) throw new Error(`a pane instruction section id is lowercase letters, digits and dashes, 1 to 32: not ${JSON.stringify(id)}`);
      if (seen.has(id)) throw new Error(`two pane instruction sources declare the section ${JSON.stringify(id)}: one would hide the other's`);
      seen.add(id);
    }
  }
  return sources;
}

/** The sources a runner is composed with, reading what they write from the store's `settings`: native 1Password's "keys"
 *  section (onepassword/keys-section.ts), the names of the keys the owner granted the pane's agent. */
export function paneSectionSources(settings: Pick<Settings, "get">): readonly SectionSource[] {
  return checkSectionSources([keysSection(settings)]);
}

const cut = (body: string, log: (line: string) => void, id: string): string => {
  const bytes = Buffer.from(body, "utf8");
  if (bytes.length <= SECTION_BYTES) return body;
  // Cut on a character's boundary: back off while the first byte left out continues a character (10xxxxxx), so the
  // character it belongs to is left out whole and every character kept is kept whole, a real U+FFFD too.
  let end = SECTION_BYTES;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  log(`instruction section ${id}: ${bytes.length} bytes, cut to ${end}`);
  return bytes.subarray(0, end).toString("utf8");
};

/** Every source's sections for this claim, each source given SECTION_MS; what failed, took too long, or came back
 *  under an undeclared id is left out and said in `log`. In id order. */
export async function generatedSections(sources: readonly SectionSource[], context: SectionContext, log: (line: string) => void, ms = SECTION_MS): Promise<GeneratedSection[]> {
  const answers = await Promise.all(sources.map(async (source) => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const late = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), ms); });
      const got = await Promise.race([source.sections(context), late]);
      if (got === "late") {
        log(`instruction sections ${source.ids.join(", ")}: no answer in ${ms} ms, the pane starts without them`);
        return [];
      }
      const declared = new Set(source.ids);
      return got.filter((section) => {
        if (declared.has(section.id)) return true;
        log(`instruction section ${JSON.stringify(section.id)}: not one its source declared (${source.ids.join(", ")}), left out`);
        return false;
      }).map((section) => ({ id: section.id, title: section.title, body: cut(section.body, log, section.id) }));
    } catch (error) {
      log(`instruction sections ${source.ids.join(", ")}: ${error instanceof Error ? error.message : String(error)}; the pane starts without them`);
      return [];
    } finally {
      clearTimeout(timer);
    }
  }));
  const one = new Map<string, GeneratedSection>();
  for (const section of answers.flat()) if (!one.has(section.id)) one.set(section.id, section);
  return [...one.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The words that introduce the layers, so the agent knows which wins where they disagree. */
export const LAYERS_LEAD = "Instructions people wrote for this workspace follow. Where they disagree, the repository's file wins over the agent's, and the agent's over the workspace's.";

/** A pane's instructions, put together in order (this module's header). Empty parts are left out. */
export function composePaneInstructions(parts: { operatorSystem?: string | undefined; agent?: string; repoNote?: string; layers?: InstructionLayers; generated?: readonly GeneratedSection[]; tokenInBox?: boolean }): string {
  const head = [parts.operatorSystem, parts.agent?.trim() ?? "", parts.repoNote?.trim() ?? ""].filter(Boolean);
  const layers = parts.layers ?? {};
  const people: string[] = [];
  if (layers.workspace?.trim()) people.push(`## Workspace instructions (desk/AGENTS.md)\n\n${layers.workspace.trim()}`);
  if (layers.agent?.trim()) people.push(`## Agent instructions (agents/<agent>/AGENTS.md)\n\n${layers.agent.trim()}`);
  if (layers.repo?.text.trim()) people.push(`## Repository instructions (${layers.repo.file})\n\n${layers.repo.text.trim()}`);
  const generated = (parts.generated ?? []).filter((section) => section.body.trim()).map((section) => `## ${section.title} (generated by AgentRun)\n\n${section.body.trim()}`);
  // This instruction belongs to the launch. It still applies when the optional Keys section is absent or late.
  if (parts.tokenInBox) generated.push("## 1Password (generated by AgentRun)\n\nUse `op run --env-file .env -- <command>` with secret references. Direct `op read` or `op inject` output straight to its consumer. Never print a secret or save the service account token.");
  return [...head, ...(people.length ? [LAYERS_LEAD, ...people] : []), ...generated].join("\n\n");
}
