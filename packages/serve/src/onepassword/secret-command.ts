// `agentrun-secret`, a pane's way to run a command with keys the owner granted its agent (grants.ts), found by the pane's
// tool bridge (pane-bridge.ts /exec) in the text of each command it is sent. Each CLI sends that text its own way: pi the
// command as the model wrote it, Claude Code its whole wrapped invocation (`source <snapshot> … && eval '<command>' …`).
// So the bridge looks for its own syntax anywhere in the text, never at a position of the shell's: each
// `agentrun-secret exec --keys A,B --` names keys, `agentrun-secret ls` (no arguments) lists the names granted, and any other use of the
// word is refused with the usage, unsent.
//
// The command then runs in the sandbox with the keys asked in its process's environment (process.start env: never the
// CLI's own, on the runner) and a shell function `agentrun-secret` defined before it, which runs what follows its `--`
// (pipes and chains included: the keys are in the whole command's environment) or prints the names granted.
import { SECRET_NAME } from "./grants.js";
import type { Granted, PaneSecrets } from "./pane-secrets.js";

export const SECRET_PROGRAM = "agentrun-secret";

const NAME = SECRET_NAME.source.replace(/^\^|\$$/g, "");
/** Not part of a longer word: no letter, digit, _ or - on either side. */
const WORD = (body: string) => new RegExp(`(?<![A-Za-z0-9_-])${body}(?![A-Za-z0-9_-])`, "g");
const ANY = WORD(SECRET_PROGRAM);
/** `ls` ends its shell word and takes no arguments: what may follow is the end, a redirection, a separator, a closing
 *  quote (Claude Code's `eval '…'`) or a comment. `agentrun-secret ls --keys A; touch x` is not a list, so it is
 *  refused. */
const LS = new RegExp(`(?<![A-Za-z0-9_-])${SECRET_PROGRAM}\\s+ls(?=[ \\t]*(?:$|[0-9]*[<>]|[;&|)\\n\\r'"\`])|[ \\t]+#)`, "g");
const EXEC = new RegExp(`(?<![A-Za-z0-9_-])${SECRET_PROGRAM}\\s+exec\\s+--keys(?:\\s+|=)(${NAME}(?:,${NAME})*)\\s+--(?=\\s)`, "g");

/** What a pane is told when it uses the command any other way. */
export const SECRET_USAGE = "agentrun-secret runs a command with keys granted to this agent: `agentrun-secret exec --keys NAME[,NAME] -- cmd args` (a pipe or a chain after the `--` sees them too, e.g. `agentrun-secret exec --keys GH_TOKEN -- gh api user | jq .login`), and `agentrun-secret ls` lists the names granted.";

/** What a command's text asks of the bridge: the keys it names (in order, once each) and whether it lists them; or why it
 *  is refused. Undefined: it does not use the command at all. */
export type SecretAsk = { readonly keys: readonly string[]; readonly ls: boolean } | { readonly refused: string };

export function secretAsk(command: string): SecretAsk | undefined {
  const uses = [...command.matchAll(ANY)].length;
  if (!uses) return undefined;
  const keys = new Set<string>();
  let execs = 0;
  for (const match of command.matchAll(EXEC)) {
    execs++;
    for (const name of match[1]!.split(",")) keys.add(name);
  }
  const lists = [...command.matchAll(LS)].length;
  if (execs + lists !== uses) return { refused: SECRET_USAGE };
  return { keys: [...keys], ls: lists > 0 };
}

/** The shell function the command runs under (bash, as the bridge runs every command), defined first and exported so a
 *  `bash -c` under it has it too. `names`: the names granted, each a SECRET_NAME (nothing to quote). */
export function secretPrelude(names: readonly string[]): string {
  for (const name of names) if (!SECRET_NAME.test(name)) throw new Error("a granted name is an environment variable's name");
  const listed = names.length ? `printf '%s\\n' ${names.join(" ")}` : ":";
  return [
    `${SECRET_PROGRAM}() { case "$1" in`,
    `  ls) if [ "$#" -ne 1 ]; then printf '%s\\n' ${shellQuote(SECRET_USAGE)} >&2; return 2; fi; ${listed} ;;`,
    `  exec) shift; while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done; [ "$#" -gt 0 ] && shift; "$@" ;;`,
    `  *) printf '%s\\n' ${shellQuote(SECRET_USAGE)} >&2; return 2 ;;`,
    "esac; }",
    `export -f ${SECRET_PROGRAM} 2>/dev/null || true`,
    "",
  ].join("\n");
}

export const shellQuote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** What a command runs with when it uses `agentrun-secret`: the shell function, defined first, and the keys it asks for,
 *  for its own process's environment alone; or the one line it is refused with (naming each key and the fix), and then
 *  nothing it asked runs. Undefined: the command does not use `agentrun-secret`. `secrets`: the pane's keys; none, every
 *  use is refused. Each CLI's way to run a command applies it (pane-bridge.ts /exec; codex-secrets.ts for Codex). */
export async function secretExec(command: string, secrets: PaneSecrets | undefined, signal?: AbortSignal): Promise<{ readonly prelude: string; readonly env?: Record<string, string>; readonly delivered?: Granted["delivered"] } | { readonly refused: string } | undefined> {
  const ask = secretAsk(command);
  if (!ask) return undefined;
  // One line: 1Password's own words may hold a line break.
  const refuse = (words: string) => ({ refused: `${SECRET_PROGRAM}: ${words.replace(/\s+/g, " ")}` });
  if ("refused" in ask) return refuse(ask.refused);
  if (!secrets) return refuse("this pane has no keys: its runner holds no seal key to read 1Password with, so run the agent on one that does");
  // The names first, so the grant is the last thing the command waits on: a grant answered is a command run. Names that
  // could not be read refuse the command, in their words.
  let names: string[];
  try {
    names = await secrets.names();
  } catch (error) {
    return refuse(`the keys granted to this agent could not be listed (${(error as Error)?.message ?? error})`);
  }
  const prelude = secretPrelude(names);
  if (!ask.keys.length) return { prelude };
  const got = await secrets.grant(ask.keys, signal);
  if ("refused" in got) return refuse(got.refused);
  return { prelude, env: got.env, delivered: got.delivered };
}
