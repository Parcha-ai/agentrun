// The "Keys" section of a pane's instructions (runner/pane-instructions.ts): the names of the 1Password keys the owner
// granted the pane's agent (grants.ts), and how a command asks for them (secret-command.ts). Names and the command only,
// never a reference or a value. Read at each claim, so a grant made or taken back since the last one is what the pane is
// told. An agent granted nothing gets no section. A codex pane gets none either: its commands do not reach the pane's
// tool bridge yet, so `agentrun-secret` is not there to use.
import { AGY_CLI, CLAUDE_CLI, PI_CLI } from "../attach-clis.js";
import type { Settings } from "../store/index.js";
import { type GeneratedSection, SECTION_BYTES, type SectionContext, type SectionSource } from "../runner/pane-instructions.js";
import { grantedTo, readGrants } from "./grants.js";

export const KEYS_SECTION = "keys";

/** The CLIs whose commands reach the pane's tool bridge, where `agentrun-secret` is. Codex runs its commands in its own
 *  sandbox server, not covered yet, so a codex pane is told nothing of keys. */
const SECRET_CLIS: ReadonlySet<string> = new Set<string>([CLAUDE_CLI, PI_CLI, AGY_CLI]);

/** The section's text for `names` (each a SECRET_NAME, sorted), at most `bytes` long (pane-instructions.ts cuts a
 *  longer body, which would cut the commands off): the commands are always kept, and the names listed as far as they
 *  fit, the rest counted and left to `agentrun-secret ls`. */
export function keysBody(names: readonly string[], bytes = SECTION_BYTES): string {
  const first = names[0]!;
  const rest = [
    "",
    "The owner granted these to this agent from 1Password. A command gets them in its environment only when it asks:",
    "",
    "```sh",
    `agentrun-secret exec --keys ${first} -- <command> [args]   # a pipe or a chain after the -- sees them too`,
    "agentrun-secret ls                                       # the names granted",
    "```",
    "",
    `Ask for several as \`--keys A,B\`. A value a command prints is shown as \`*\`s. A name not granted, or one 1Password refuses, refuses the whole command, naming the key; nothing runs.`,
  ].join("\n");
  const body = (line: string) => `${line}\n${rest}`;
  const fits = (text: string) => Buffer.byteLength(text, "utf8") <= bytes;
  const whole = body(`Keys: ${names.join(", ")}.`);
  if (fits(whole)) return whole;
  // As many names as fit beside the count of the others.
  for (let shown = names.length - 1; shown >= 1; shown--) {
    const text = body(`Keys: ${names.slice(0, shown).join(", ")}, and ${names.length - shown} more (\`agentrun-secret ls\` lists them all).`);
    if (fits(text)) return text;
  }
  return body(`Keys: ${names.length} granted (\`agentrun-secret ls\` lists them).`);
}

/** The source of the "Keys" section, reading the grants in `settings` at each claim. */
export function keysSection(settings: Pick<Settings, "get">): SectionSource {
  return {
    ids: [KEYS_SECTION],
    async sections(context: SectionContext): Promise<readonly GeneratedSection[]> {
      if (!SECRET_CLIS.has(context.cli)) return [];
      const names = [...grantedTo(await readGrants(settings), context.agentId).keys()].sort();
      return names.length ? [{ id: KEYS_SECTION, title: "Keys", body: keysBody(names) }] : [];
    },
  };
}
