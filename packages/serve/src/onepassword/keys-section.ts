// The "Keys" section of a pane's instructions (runner/pane-instructions.ts): the names of the 1Password keys the owner
// granted the pane's agent (grants.ts), and how a command asks for them (secret-command.ts). Names and the command only,
// never a reference or a value. Read at each claim, so a grant made or taken back since the last one is what the pane is
// told. An agent granted nothing gets no section. A codex pane gets none either: its commands do not reach the pane's
// tool bridge yet, so `agentrun-secret` is not there to use.
import type { Settings } from "../store/index.js";
import type { GeneratedSection, SectionContext, SectionSource } from "../runner/pane-instructions.js";
import { grantedTo, readGrants } from "./grants.js";

export const KEYS_SECTION = "keys";

/** The section's text for `names` (each a SECRET_NAME, sorted). */
export function keysBody(names: readonly string[]): string {
  const first = names[0]!;
  return [
    `Keys: ${names.join(", ")}.`,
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
}

/** The source of the "Keys" section, reading the grants in `settings` at each claim. */
export function keysSection(settings: Pick<Settings, "get">): SectionSource {
  return {
    ids: [KEYS_SECTION],
    async sections(context: SectionContext): Promise<readonly GeneratedSection[]> {
      if (context.cli === "codex") return [];
      const names = [...grantedTo(await readGrants(settings), context.agentId).keys()].sort();
      return names.length ? [{ id: KEYS_SECTION, title: "Keys", body: keysBody(names) }] : [];
    },
  };
}
