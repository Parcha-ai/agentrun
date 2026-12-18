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
//
// `--files B,C` (after `--keys`, or alone) gives each named key as a file instead: its value travels in the same
// process's environment as `__AGENTRUN_FILE_B` (never in argv or the command's text), which the shell function keeps
// from every process the command starts; for the command after its `--` alone it writes the value to a file in a fresh
// 0700 folder under /dev/shm (0600, umask 077), unsets the variable, exports `B_FILE` (the file's path), runs the
// command, and removes the folder when it ends, on INT or TERM too. A sandbox without /dev/shm as tmpfs refuses the
// command (2) and writes nothing: the value is never written to a disk.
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
const LIST = `(${NAME}(?:,${NAME})*)`;
/** `exec --keys A,B [--files C,D] --`, or `exec --files C,D --`. */
const EXEC = new RegExp(`(?<![A-Za-z0-9_-])${SECRET_PROGRAM}\\s+exec\\s+(?:--keys(?:\\s+|=)${LIST}(?:\\s+--files(?:\\s+|=)${LIST})?|--files(?:\\s+|=)${LIST})\\s+--(?=\\s)`, "g");

/** The variable a key asked for as a file travels in, to the shell function that writes it (secretPrelude). */
export const FILE_ENV_PREFIX = "__AGENTRUN_FILE_";

/** What a pane is told when it uses the command any other way. */
export const SECRET_USAGE = "agentrun-secret runs a command with keys granted to this agent: `agentrun-secret exec --keys NAME[,NAME] -- cmd args` (a pipe or a chain after the `--` sees them too, e.g. `agentrun-secret exec --keys GH_TOKEN -- gh api user | jq .login`); `--files NAME[,NAME]`, after `--keys` or alone, gives each as a file only the command after the `--` reads, its path in NAME_FILE, removed when it ends (e.g. `agentrun-secret exec --files GCP_KEY -- gcloud auth activate-service-account --key-file=\"$GCP_KEY_FILE\"`); and `agentrun-secret ls` lists the names granted.";

/** What a command's text asks of the bridge: the keys it names for its environment (`keys`) and as files (`files`), in
 *  order, once each, and whether it lists them; or why it is refused. Undefined: it does not use the command at all. */
export type SecretAsk = { readonly keys: readonly string[]; readonly files: readonly string[]; readonly ls: boolean } | { readonly refused: string };

export function secretAsk(command: string): SecretAsk | undefined {
  const uses = [...command.matchAll(ANY)].length;
  if (!uses) return undefined;
  const keys = new Set<string>();
  const files = new Set<string>();
  let execs = 0;
  for (const match of command.matchAll(EXEC)) {
    execs++;
    for (const name of match[1]?.split(",") ?? []) keys.add(name);
    for (const name of (match[2] ?? match[3])?.split(",") ?? []) files.add(name);
  }
  const lists = [...command.matchAll(LS)].length;
  if (execs + lists !== uses) return { refused: SECRET_USAGE };
  return { keys: [...keys], files: [...files], ls: lists > 0 };
}

/** The shell function the command runs under (bash, as the bridge runs every command), defined first and exported so a
 *  `bash -c` under it has it too. `names`: the names granted, each a SECRET_NAME (nothing to quote). */
export function secretPrelude(names: readonly string[]): string {
  for (const name of names) if (!SECRET_NAME.test(name)) throw new Error("a granted name is an environment variable's name");
  const listed = names.length ? `printf '%s\\n' ${names.join(" ")}` : ":";
  const usage = `printf '%s\\n' "$u" >&2`;
  const say = (words: string) => `printf '%s\\n' ${shellQuote(`${SECRET_PROGRAM}: ${words}`)} >&2`;
  return [
    `${SECRET_PROGRAM}() { local u=${shellQuote(SECRET_USAGE)}; case "$1" in`,
    `  ls) if [ "$#" -ne 1 ]; then ${usage}; return 2; fi; ${listed} ;;`,
    `  exec) shift; local files=; while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do case "$1" in --files) files="$2"; shift ;; --files=*) files="\${1#--files=}" ;; esac; shift; done; [ "$#" -gt 0 ] && shift`,
    `    if [ -z "$files" ]; then "$@"; return; fi`,
    // A subshell, so its traps, umask and variables end with it.
    `    ( umask 077; d=; trap 'case "$d" in /dev/shm/${SECRET_PROGRAM}.?*) rm -rf -- "$d" ;; esac' EXIT; trap 'exit 130' INT; trap 'exit 143' TERM`,
    `      if [ "$(stat -f -c %T /dev/shm 2>/dev/null)" != tmpfs ]; then ${say("--files writes each key to /dev/shm, which this sandbox does not have as tmpfs, so nothing was written and nothing ran: ask for it with --keys instead")}; ${usage}; exit 2; fi`,
    `      d=$(mktemp -d /dev/shm/${SECRET_PROGRAM}.XXXXXX) || exit 2`,
    `      for n in \${files//,/ }; do`,
    `        v="${FILE_ENV_PREFIX}$n"`,
    `        if ! [[ "$n" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || [ -z "\${!v+x}" ]; then printf '%s\\n' "${SECRET_PROGRAM}: $n was not handed to this shell as a file: use agentrun-secret in the command itself, not in a shell it starts" >&2; exit 2; fi`,
    `        printf '%s' "\${!v}" > "$d/$n" || exit 2`,
    `        unset "$v"; export "\${n}_FILE=$d/$n"`,
    "      done",
    `      for v in \${!${FILE_ENV_PREFIX}@}; do unset "$v"; done`,
    `      "$@" ) ;;`,
    `  *) ${usage}; return 2 ;;`,
    "esac; }",
    `export -f ${SECRET_PROGRAM} 2>/dev/null || true`,
    // A key asked for as a file is in no process the command starts: the function alone reads it, in this shell.
    `for __agentrun_v in \${!${FILE_ENV_PREFIX}@}; do export -n "$__agentrun_v"; done; unset __agentrun_v`,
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
  const asked = [...new Set([...ask.keys, ...ask.files])];
  if (!asked.length) return { prelude };
  const got = await secrets.grant(asked, signal);
  if ("refused" in got) return refuse(got.refused);
  // Each key in the environment by its name, and each asked as a file by FILE_ENV_PREFIX and its name, for the shell
  // function alone. `delivered` reads a key as given when either holds its value.
  const env: Record<string, string> = {};
  for (const name of ask.keys) if (Object.hasOwn(got.env, name)) env[name] = got.env[name]!;
  for (const name of ask.files) if (Object.hasOwn(got.env, name)) env[`${FILE_ENV_PREFIX}${name}`] = got.env[name]!;
  const delivered = (started: Readonly<Record<string, string | undefined>>) => {
    const seen: Record<string, string | undefined> = { ...started };
    for (const name of ask.files) if (seen[name] !== got.env[name] && started[`${FILE_ENV_PREFIX}${name}`] === got.env[name]) seen[name] = got.env[name];
    got.delivered(seen);
  };
  return { prelude, env, delivered };
}
