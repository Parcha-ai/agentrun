import type { ComputerClient } from "./protocol.js";
import { fail, ok, type Result } from "./result.js";

/** The most the ending of a computer's programs may take. */
const END_PROGRAMS_MS = 15_000;
/** Each program computerd started, and all it left behind, is under a guard (daemon/internal/execrun/guard.go): TERM to
 *  one has it ask them to end and KILL what is left 2 s later. A guard still there after 4 s is killed itself, and init
 *  kills what it leaves. $PPID is this command's own; the others are those of the same init, never another computer's
 *  where a host shows its processes. */
const END_PROGRAMS = [
	`up() { sed -n 's/^PPid:[[:space:]]*//p' "/proc/$1/status" 2>/dev/null; }`,
	"init=$(up $PPID)",
	'[ -n "$init" ] || exit 1',
	'guards() { for d in /proc/[0-9]*; do p=${d#/proc/}; [ "$p" != "$PPID" ] && [ "$(tr "\\0" " " 2>/dev/null <"$d/cmdline")" = "computerd guard " ] && [ "$(up "$p")" = "$init" ] && echo "$p"; done; }',
	"left=$(guards)",
	'[ -z "$left" ] || kill -TERM $left 2>/dev/null',
	"tries=0",
	'while [ -n "$left" ] && [ "$tries" -lt 40 ]; do sleep 0.1; tries=$((tries + 1)); left=$(guards); done',
	'[ -z "$left" ] || kill -KILL $left 2>/dev/null',
	"exit 0",
].join("\n");

/** Every program running on `client`'s computer asked to end, then ended, with all it started: a background command, and
 *  one that left its parent for a session of its own. What computerd does itself (its files, an Archil mount's sync)
 *  goes on. */
export async function endPrograms(client: ComputerClient): Promise<Result<void>> {
	const ended = await client.call("exec.run", { argv: ["sh", "-c", END_PROGRAMS], timeoutMs: END_PROGRAMS_MS });
	if (!ended.ok) return ended;
	return ended.value.exitCode === 0 ? ok(undefined) : fail("refused", "the computer's programs could not be ended");
}
