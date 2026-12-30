// The scripts the shared machine-host adapter (./provider.ts) sends into a machine, exactly, and the read-back of the
// daemon it started: the same for every vendor. A child host (the vendor's own agent is the machine's first process:
// E2B's envd, Daytona's toolbox) gets the daemon through its upload, then installs it and starts init detached in one
// command (boot; an Archil computer's install and start are two, its folder mounted between them);
// a pid1 host's machine runs the entrypoint as its main process, which waits for the daemon and becomes init. Every
// connection runs stdio. Each is one argv, `sh -c '<script>' sh <args>`; shellCommand gives it as one string for a
// vendor whose exec takes a shell line.
import { PassThrough } from "node:stream";
import { DAEMON_IN_COMPUTER, helloDrift, type ProbeReport, SOCKET_DIR, WORK } from "../drift.js";
import { readNetworkGate, readOwnNetwork, TOOL_USER } from "../isolation.js";
import { WORKSPACE } from "../mount.js";
import type { ComputerCapabilities, ComputerConnection, NetworkSpec } from "../provider.js";
import { fail, ok, type Result } from "../result.js";

const PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const CAPS = ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"];

/** Root for what follows: the command's own user when it is root, else passwordless sudo, which the install checked. */
export const ROOT = 'p=; [ "$(id -u)" = 0 ] || p="sudo -n"';

/** held()'s words when the daemon's path is not root's alone: missing, another owner's, or writable by another user. */
export const NOT_HELD = "is not root's alone:";

/** Whether the daemon at d is root's alone: the binary and every directory above it owned by root and writable by no
 *  group or other user (and so no symbolic link, no ACL). Else a user who could rename an entry on the path could put
 *  another binary there, which init and every bridge would run as root. Only root can change an owner or a mode, so a
 *  path that holds once holds until root changes it. Prints why it does not, and fails. `ls -ldn` is in BusyBox and
 *  coreutils alike; a trailing `.` (an SELinux label) is allowed, a `+` (an ACL) is not. */
const HELD = 'held() { x=$1; while :; do set -- $(ls -ldn "$x" 2>/dev/null); case "$1" in ?????[!w]??[!w]?|?????[!w]??[!w]?.) ;; *) false ;; esac && [ "$3" = 0 ] || { echo "the daemon at $d ' + NOT_HELD + ' $x is ${1:-missing}, owner ${3:-none}"; return 1; }; [ "$x" = / ] && return 0; x=${x%/*}; x=${x:-/}; done; }';

/** Installs the uploaded daemon (its gzip, unpacked here: gzip is needed on the machine, as sha256sum is) root-owned and read-only to its user, makes its home and socket directory (init gives
 *  them to the daemon's user), and prints who installed it and the installed binary's sha256. As root, or through passwordless sudo; else
 *  it says why. The daemon's directory is made root's (0755) even when the image already had it, a stale entry at
 *  the daemon's path is removed first, and the whole path is held to `held` before and after; a path another user can
 *  change is refused with nothing installed. A synced folder's /workspace is made the daemon's user's, 0700, before the
 *  daemon is moved into place, so before init starts. Every tool is in BusyBox and in coreutils alike: no privilege tool
 *  of the image's is relied on. */
const INSTALL_SCRIPT = [
	"# agentrun-computer: install",
	// a: when set, the binary goes in beside its path and is moved into place last, so a pid1 entrypoint waiting for the
	// path never starts one half written; e: when set too, the sha256 it must read before it is moved, so the entrypoint
	// never starts one that is not the daemon uploaded; n: when set too, this create's nonce, written to the marker beside
	// the daemon once it is in place, so the entrypoint starts the daemon this create installed and never one the image
	// had there; k: when set, a synced folder's directory, made u's (the daemon's user, uid:gid). (Not x: held() assigns
	// x, and its `set --` the arguments, so every one is read here.)
	"s=$1; d=$2; h=$3; r=$4; a=${5-}; e=${6-}; n=${7-}; k=${8-}; u=${9-}; b=${d%/*}; t=$d; [ -z \"$a\" ] || t=$d.part",
	'if [ "$(id -u)" = 0 ]; then p=; elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then p="sudo -n"; else echo "the sandbox user $(id -un) is not root and has no passwordless sudo, so the daemon cannot be installed"; exit 3; fi',
	HELD,
	'[ -d "${b%/*}" ] || $p mkdir -p -m 0755 "${b%/*}" || { echo "installing the daemon at $d failed"; exit 5; }',
	'held "${b%/*}" || exit 6',
	'[ ! -L "$b" ] || { echo "the daemon at $d is not root\'s alone: $b is a symbolic link"; exit 6; }',
	// The upload is the daemon's gzip: unpacked by root into a file of root's alone that the noclobber makes new, then
	// made 0755. One that fails to unpack (cut short, corrupted, no gzip on the machine) leaves nothing of it behind.
	`$p mkdir -p "$b" "$h" "$r" && $p chown 0:0 "$b" && $p chmod 0755 "$b" && $p rm -f "$d" "$t" "$d.installed" && $p sh -c 'umask 077 && set -C && gzip -dc < "$1" > "$2"' sh "$s" "$t" && $p chown 0:0 "$t" && $p chmod 0755 "$t" || { $p rm -f "$t"; echo "installing the daemon at $d failed"; exit 5; }`,
	'[ -z "$k" ] || { [ ! -L "$k" ] && $p mkdir -p "$k" && $p chown "$u" "$k" && $p chmod 0700 "$k"; } || { echo "the synced folder $k was not made the computer user\'s"; exit 8; }',
	'if [ -n "$a" ] && [ -n "$e" ]; then w=$($p sha256sum "$t" | cut -c1-64); [ "$w" = "$e" ] || { echo "sha256 $w"; echo "the daemon written to $t reads sha256 $w, not $e, so it is not moved into place"; $p rm -f "$t"; exit 7; }; fi',
	'[ "$t" = "$d" ] || $p mv -f "$t" "$d" || { echo "installing the daemon at $d failed"; exit 5; }',
	'held "$d" || exit 6',
	`[ -z "$n" ] || { printf '%s\\n' "$n" | $p tee "$d.installed" >/dev/null; } || { echo "installing the daemon at $d failed: its marker was not written"; exit 5; }`,
	'rm -f "$s"',
	// Who installed it: the sandbox user's uid and name, and "sudo" when through passwordless sudo (installerOf).
	'echo "installer $(id -u) $(id -un 2>/dev/null || echo unnamed)${p:+ sudo}"',
	'echo "sha256 $($p sha256sum "$d" | cut -c1-64)"',
].join("\n");

/** A line of install's own output on success: who installed the daemon, and the sha256 the installed binary reads. */
export const INSTALL_LINE = /^(?:installer \d+ \S+(?: sudo)?|sha256 [0-9a-f]{64})$/;

/** Who ran install, from its output's `installer <uid> <name>[ sudo]` line, in words; undefined when it has none. */
export function installerOf(output: string): string | undefined {
	const found = /^installer (\d+) (\S+)( sudo)?$/m.exec(output);
	if (found === null) return undefined;
	const [, uid, name, sudo] = found;
	return `the daemon was installed by ${name} (uid ${uid})${sudo ? ", through passwordless sudo" : ", as root"}`;
}

/** Starts init, the long-lived command, as root in a clean environment from its home: `init --user` gives HOME and the
 *  socket's directory to the daemon's user, sets no_new_privs and empties every capability set on every thread, and
 *  becomes that user with no groups. `--own-network` first cuts init and its programs off from the vendor's agent beside
 *  them (Daytona's toolbox, E2B's envd), which runs commands as root for whoever reaches it: a network of their own,
 *  their loopback alone, no vsock, no other process of their uid (src/isolation.ts). Init holds every process and ends
 *  them at the deadline. A display, when given, is init's DISPLAY, the X display its screen and input methods drive; a
 *  maximum, when given, is the most deadline.extend may move the deadline to; a network form, when given (open, or
 *  allow: and a list), has init start the egress proxy that serves it before it leaves the machine's network
 *  (./network.ts); a ninth argument, when not empty, has init start the desktop's window manager on the display
 *  (--window-manager); a tenth, when not empty, is the public egress that proxy sends a tunnel to 443 through
 *  (--public-egress, with a network form alone). */
const INIT_SCRIPT = [
	"# agentrun-computer: init",
	// The display is v, not x: held() assigns x, and runs before the exec that reads it. The network form is n, the
	// window manager g, the public egress e.
	"d=$1; t=$2; w=$3; h=$4; r=$5; v=${6-}; m=${7-}; n=${8-}; g=${9-}; e=${10-}",
	HELD,
	'held "$d" >&2 || exit 6',
	ROOT,
	`exec $p env -i PATH=${PATH} HOME="$h" AGENTRUN_COMPUTERD_SOCKET="$r/computerd.sock" \${v:+DISPLAY="$v"} sh -c 'cd "$HOME" && exec "$@"' sh "$d" init --deadline "$t" --user "$w" --own-network \${m:+--max-deadline "$m"} \${n:+--network "$n"} \${e:+--public-egress "$e"} \${g:+--window-manager}`,
].join("\n");

/** The bridge one connection runs: stdin and stdout to init's socket. As root, to reach a socket in a directory that is
 *  the daemon's user's alone; it only carries bytes, and the command's user is root or has passwordless sudo already.
 *  Like init, it runs the daemon only when its path is root's alone (`held`), so a computer attached from an older
 *  install is checked too. */
const STDIO_SCRIPT = ["# agentrun-computer: stdio", "d=$1; r=$2", HELD, 'held "$d" >&2 || exit 6', ROOT, `exec $p env -i PATH=${PATH} AGENTRUN_COMPUTERD_SOCKET="$r/computerd.sock" "$d" stdio`].join("\n");

/** One word for a shell, single-quoted. */
export const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
/** One string for a shell: `sh -c '<script>' sh '<arg>' ...`, every word quoted. */
export const shellCommand = (script: string, args: readonly string[]) => ["sh", "-c", quote(script), "sh", ...args.map(quote)].join(" ");
/** One argv as one shell line, every word but a plain one ("sh", "-c") single-quoted: for a vendor whose exec takes a line. */
export const shellLine = (argv: readonly string[]) => argv.map((word) => (/^[A-Za-z0-9_./:=@%+-]+$/.test(word) ? word : quote(word))).join(" ");
const argvOf = (script: string, args: readonly string[]): string[] => ["sh", "-c", script, "sh", ...args];

/** The box image's agentrun-dial (box/install.sh): what a dial machine runs first, from MachineRequest.boot.env. */
export const AGENTRUN_DIAL = "/usr/local/bin/agentrun-dial";

/** Where start leaves what init writes, root's alone: the words a create that never hears the daemon gives back. */
export const INIT_LOG = `${SOCKET_DIR}-init.log`;

/**
 * `shut <pattern>`: takes others' access off every path unix socket the pattern (a shell pattern with no space) names,
 * as root ($p): the owner's and group's access stays, so the vendor's own service keeps its socket; the computer's user
 * is neither. A link is never followed. Says `closed <path>` for each socket it closed and `failed <path>` for one it
 * could not, which sets failed=1.
 */
const SHUT = [
	"shut() {",
	"\tfor s in $1; do",
	'\t\t[ -S "$s" ] && [ ! -L "$s" ] || continue',
	'\t\tif $p chmod o-rwx "$s"; then echo "closed $s"; else echo "failed $s"; failed=1; fi',
	"\tdone",
	"}",
];

/** What start says, after the `failed <path>` lines, when a session bus would not close: init is then never started. */
export const START_REFUSED = "init was not started: a session bus in /tmp was not closed";

/**
 * A child's start, one command: [k, k patterns, log, init's argv]. First the session buses the patterns name are closed
 * to others (shut), as the sockets script closes them; one that will not close starts nothing, and start says so
 * (START_REFUSED) and fails. Then init starts detached from the call that starts it: in a session of its own (setsid),
 * its output to the log, its stdin none, so the vendor's call ends at once and nothing of it holds init. As root, or
 * through passwordless sudo, under umask 077, so the log is root's alone whatever the vendor's umask. One command, not
 * one for the buses and one for init: on a vendor whose command costs round trips (Daytona's session commands), each
 * is time before the computer answers.
 */
const START_SCRIPT = [
	"# agentrun-computer: start",
	ROOT,
	"failed=0",
	...SHUT,
	"k=$1; shift",
	'while [ "$k" -gt 0 ]; do shut "$1"; shift; k=$((k - 1)); done',
	`[ "$failed" = 0 ] || { echo "${START_REFUSED}"; exit 1; }`,
	"l=$1; shift",
	`exec $p sh -c 'umask 077; exec >"$0" 2>&1 </dev/null; setsid "$@" &' "$l" "$@"`,
].join("\n");

/** What boot says, after install's own words, when the install failed: nothing of start's then runs. */
export const INSTALL_REFUSED = "the daemon was not installed, so init was not started";

/**
 * A child's boot, one command after the daemon's upload: [install's nine arguments, then start's]. The install (atomic:
 * the daemon moved into place only once it reads the upload's sha256), then start (the session buses closed, then init).
 * An install that fails starts nothing, and boot says so (INSTALL_REFUSED) and fails with its code. Each keeps its own
 * words: install's `installer` and `sha256` lines, then start's. One command where there were two: on a vendor whose
 * command costs round trips (Daytona's session commands), each is time before the computer answers.
 */
const BOOT_SCRIPT = [
	"# agentrun-computer: boot",
	`sh -c ${quote(INSTALL_SCRIPT)} sh "$1" "$2" "$3" "$4" "$5" "$6" "$7" "$8" "$9" || { c=$?; echo "${INSTALL_REFUSED}"; exit $c; }`,
	"shift 9",
	`exec sh -c ${quote(START_SCRIPT)} sh "$@"`,
].join("\n");

/**
 * Where read-stage and tree-pieces leave their copies: a directory in /run, owned by root and writable by root alone,
 * that any user may pass through but none but root may list (0711). Each stage makes it so before it writes.
 */
export const READ_COPIES = `${SOCKET_DIR}-read`;

/**
 * read-stage: [uid, gid, path, copy, max]. Copies at most max bytes of path to copy (head -c, in coreutils and busybox),
 * the file opened as uid:gid with no supplementary groups, as the daemon opens it (setpriv, util-linux), so the copy
 * holds only what the daemon's user can read; root writes the copy under umask 077 in its directory, READ_COPIES, then
 * gives it to the calling user, 0400. The cap holds the copy, and the time and room it takes, to the size the caller
 * expects, however large the file has grown since. A copy that fails at any step is removed, and the script fails:
 * where setpriv is missing or takes no --reuid, every copy fails, and the daemon reads the file.
 *
 * Who may read a copy (read-stage's and tree-pieces' alike), and why. The copy is downloaded through the vendor's file
 * API (Daytona's toolbox), which opens it as the user the vendor's exec runs as: the calling user, root or one with
 * passwordless sudo (ROOT). So a stage gives the finished copy to that user, mode 0400, and to no other user but root:
 *  - The calling user's uid and gid are read with `id -u` and `id -g` before sudo, by the shell the vendor's exec
 *    started (the kernel's credentials of that process), and passed to the inner script as $5 and $6. Not
 *    SUDO_UID/SUDO_GID: sudo alone sets them, and where the calling user is root they are missing, or are what a
 *    parent's sudo left in the environment, naming another user.
 *  - This widens nothing: the calling user can already read any file as root through passwordless sudo. Where it is
 *    root, the chown is to root, and the copy is as it was. As the copy's owner it may chmod it; 0400 is what the stage
 *    leaves, not a bound on its owner.
 *  - The copy is never the daemon's user's: a stage whose calling user is the daemon's user ($5 = $0) fails before it
 *    writes anything. The copy's group and other bits are 0, so the daemon's user can neither read nor write it.
 *  - The directory is made root's (chown 0:0) and 0711 before each copy, whatever an earlier run or the image left
 *    there: any user may open a path in it by name, and none but root may list it, add to it, or rename or remove an
 *    entry. So the chmod and chown, which follow a symlink, act on the file root has just written, and no other user can
 *    put a file in its place. A copy's name is 128 random bits (download.ts): passing through finds none.
 *  - The copy is root's alone (umask 077) until the chmod and chown, which run only once it is whole.
 */
const READ_STAGE_SCRIPT = [
	"# agentrun-computer: read-stage",
	ROOT,
	`exec $p sh -c 'umask 077; [ "$5" != "$0" ] && mkdir -p "\${3%/*}" && chown 0:0 "\${3%/*}" && chmod 0711 "\${3%/*}" && setpriv --reuid="$0" --regid="$1" --clear-groups -- head -c "$4" -- "$2" >"$3" && chmod 0400 "$3" && chown "$5:$6" "$3" || { rm -f -- "$3"; exit 1; }' "$@" "$(id -u)" "$(id -g)"`,
].join("\n");

/** read-unstage: [copy]. Removes a copy read-stage made. */
const READ_UNSTAGE_SCRIPT = ["# agentrun-computer: read-unstage", ROOT, 'exec $p rm -f -- "$1"'].join("\n");

/** The read-stage argv: at most max bytes of path copied to copy, read as uid:gid. max is a whole number above 0. */
export const readStage = (uid: string, gid: string, path: string, copy: string, max: number): string[] => {
	if (!Number.isSafeInteger(max) || max < 1) throw new RangeError(`read-stage's cap is a whole number of bytes above 0: ${max}`);
	return argvOf(READ_STAGE_SCRIPT, [uid, gid, path, copy, String(max)]);
};

/** The read-unstage argv: copy removed. */
export const readUnstage = (copy: string): string[] => argvOf(READ_UNSTAGE_SCRIPT, [copy]);

/**
 * tree-pieces: [uid, gid, path, dir, bytes, idle]. Makes the tar computerd's tar.pull gives of path, once, and cuts it as
 * it comes into pieces of `bytes` bytes: dir/1, dir/2 and on, the last one shorter. So a tree of any size takes no more
 * of the machine than two pieces, one that waits to be taken and the next, being cut. The tar is made as uid:gid with no
 * supplementary groups (setpriv), so it holds only what the daemon's user can read: a directory's entries named relative
 * to it (a directory's name ending in "/"), a file one entry named for it; a hard link as a file of its own, a symlink as
 * a link, and sockets, devices and pipes left out (find's types f, d and l). A name past ustar's 100 bytes goes in a pax
 * header. The cutting runs on behind the command, in a session of its own (setsid, as start's init), and the command then
 * answers as tree-next does for the first piece: a tree of one piece takes one command.
 *
 * dir is a new one in READ_COPIES, root's and 0711, and so is all in it but a whole piece, which is the calling user's
 * alone, 0400, as read-stage's copy is, for the reasons its comment gives; a calling user who is the daemon's fails.
 *
 * A piece gets its name only once it is whole and tar has said no word: tar says that a file shrank before it writes the
 * zeros in its place, so no piece with such zeros is ever named. The last piece is named only once tar and find have
 * ended well. A file may change while tar reads it, as one a command is still writing does: its archive holds the file at
 * the size it had when tar opened it, and what comes after it whole, which is what the daemon's pull gives too. tar is
 * asked not to say it (--warning=no-file-changed), so an exit of 1 with no word at all is that alone; a tar that does
 * not know the option fails. A file or directory that went since find or tar listed it is left out, and ends nothing:
 * tar's and find's words for that alone, each a whole line in the C locale (broke), are passed over, while path itself is
 * there, and only where each came to its own end (find's 1, tar's 2 with its last line, ENDED): one killed is no whole tar.
 * A line not ended yet is not judged: tar ends its line before it writes what comes after.
 *
 * `end` says how it ended: "whole" and the last piece's number, or "failed". The cutting ends and takes dir with it when
 * dir is taken away (tree-unstage), or once `idle` seconds pass with no tree-next, as after a runner that is gone.
 */
const TREE_CUT_SCRIPT = `u=$1 n=$2 r=$3 d=$4 b=$5 idle=$6 o=$7 g=$8
export LC_ALL=C
ENDED="tar: Exiting with failure status due to previous errors"
nap() { sleep 0.05 2>/dev/null || sleep 1; }
as() { setpriv --reuid="$u" --regid="$n" --clear-groups -- "$@"; }
word() { [ -e "$d/word" ] || printf "%s\\n" "$1" >"$d/word"; }
left() { while IFS= read -r l; do case "$l" in "$1: "*": No such file or directory" | "$1: "*": File removed before we read it") return 0 ;; esac; done <"$d/err"; return 1; }
broke() {
	while IFS= read -r l; do
		case "$l" in
		"tar: "*": Cannot stat: No such file or directory" | "tar: "*": Cannot open: No such file or directory" | "tar: "*": File removed before we read it") ;;
		"$ENDED" | "find: "*": No such file or directory") ;;
		*) word "$l"; return 0 ;;
		esac
	done <"$d/err"
	return 1
}
whole() {
	broke && return 1
	[ -e "$r" ] || [ -L "$r" ] || { word "$r: No such file or directory"; return 1; }
	case "$(cat "$d/found")" in 0) ;; 1) left find || return 1 ;; *) return 1 ;; esac
	case "$(cat "$d/status")" in 0 | 1) ;; 2) left tar && grep -qxF "$ENDED" "$d/err" ;; *) return 1 ;; esac
}
ends() { echo "$*" >"$d/ending" && mv "$d/ending" "$d/end"; }
pack() {
	if [ -d "$r" ]; then
		{ as find "$r" -mindepth 1 \\( -type f -o -type d -o -type l \\) -printf "%P\\0"; echo $? >"$d/found"; } |
			as tar -C "$r" --null --no-recursion -T - --hard-dereference --warning=no-file-changed --format=pax -cf -
	else
		echo 0 >"$d/found"
		printf "%s\\0" "\${r##*/}" | as tar -C "\${r%/*}" --null --no-recursion -T - --warning=no-file-changed --format=pax -cf -
	fi 2>"$d/err"
	echo $? >"$d/status.new" && mv "$d/status.new" "$d/status"
}
cut() {
	k=1
	while head -c "$b" >"$d/part"; do
		s=$(stat -c %s "$d/part") || return
		if [ "$s" -lt "$b" ]; then
			until [ -e "$d/status" ]; do [ -d "$d" ] || return; nap; done
			whole || { ends failed; return; }
			if [ "$s" -gt 0 ]; then ends whole "$k"; else ends whole "$((k - 1))"; return; fi
		elif broke; then ends failed; return
		fi
		chmod 0400 "$d/part" && chown "$o:$g" "$d/part" && mv "$d/part" "$d/$k" || return
		[ "$s" -eq "$b" ] || return
		while [ -e "$d/$((k - 1))" ]; do nap; done
		k=$((k + 1))
	done
	word "no space left for a piece of it"
	ends failed
}
pack | cut &
while [ -d "$d" ] && [ $(($(date +%s) - $(stat -c %Y "$d/asked" 2>/dev/null || echo 0))) -le "$idle" ]; do sleep 1; done
rm -rf -- "$d"
kill -9 0`;

/** How long tree-pieces and tree-next wait for a piece before they answer "wait", in rounds of 0.05 s. */
const PIECE_ROUNDS = 600;

/** Waits for piece $k of $d and says which it is on stdout: "more" (others follow it), "last", "none" (the one before it was
 *  the last), or "wait" (not there yet: ask again). tar's words on stderr, and a failure, where the cutting failed. */
const PIECE_WAIT = `i=0
while [ ! -e "$d/$k" ] && [ ! -e "$d/end" ] && [ -d "$d" ] && [ "$i" -lt ${PIECE_ROUNDS} ]; do sleep 0.05 2>/dev/null || { sleep 1; i=$((i + 19)); }; i=$((i + 1)); done
e=$(cat "$d/end" 2>/dev/null)
case "$e" in "whole "*) [ "$k" -le "\${e#whole }" ] || { echo none; exit 0; }; until [ -e "$d/$k" ] || [ ! -d "$d" ]; do sleep 0.05 2>/dev/null || sleep 1; done ;; esac
if [ -e "$d/$k" ]; then [ "$e" = "whole $k" ] && echo last || echo more
elif [ "$e" = failed ]; then cat "$d/word" >&2 2>/dev/null || cat "$d/err" >&2; exit 1
elif [ -d "$d" ]; then echo wait
else echo "the tar was taken away" >&2; exit 1; fi`;

const TREE_PIECES_SCRIPT = [
	"# agentrun-computer: tree-pieces",
	ROOT,
	`exec $p sh -c 'umask 077; u=$1 n=$2 f=$3 d=$4 b=$5 idle=$6 cut=$7 o=$8 g=$9 k=1
[ "$o" != "$u" ] && cd / && mkdir -p "\${d%/*}" && chown 0:0 "\${d%/*}" && chmod 0711 "\${d%/*}" && r=$(realpath -e -- "$f") || exit 1
[ -d "$r" ] || { [ -f "$r" ] && [ "\${r##*/}" = "\${f##*/}" ]; } || exit 1
mkdir "$d" && chmod 0711 "$d" && : >"$d/asked" || exit 1
setsid sh -c "$cut" sh "$u" "$n" "$r" "$d" "$b" "$idle" "$o" "$g" >/dev/null 2>&1 </dev/null &
${PIECE_WAIT}' sh "$@" "$(id -u)" "$(id -g)"`,
].join("\n");

/** tree-next: [dir, k]. Piece k-1 taken away, then piece k waited for, as tree-pieces waits for the first. */
const TREE_NEXT_SCRIPT = [
	"# agentrun-computer: tree-next",
	ROOT,
	`exec $p sh -c 'd=$1 k=$2
[ -d "$d" ] && touch "$d/asked" && rm -f -- "$d/$((k - 1))" || { echo "the tar was taken away" >&2; exit 1; }
${PIECE_WAIT}' sh "$@"`,
].join("\n");

/** tree-unstage: [dir]. Removes what tree-pieces made, and ends its cutting. */
const TREE_UNSTAGE_SCRIPT = ["# agentrun-computer: tree-unstage", ROOT, 'exec $p rm -rf -- "$1"'].join("\n");

/** The tree-pieces argv: the tar of path, made as uid:gid, cut into pieces of `bytes` in dir, kept `idle` seconds unasked. */
export const treePieces = (uid: string, gid: string, path: string, dir: string, bytes: number, idle: number): string[] => argvOf(TREE_PIECES_SCRIPT, [uid, gid, path, dir, String(bytes), String(idle), TREE_CUT_SCRIPT]);

/** The tree-next argv: piece k of dir, the one before it taken away. */
export const treeNext = (dir: string, k: number): string[] => argvOf(TREE_NEXT_SCRIPT, [dir, String(k)]);

/** The tree-unstage argv: dir removed. */
export const treeUnstage = (dir: string): string[] => argvOf(TREE_UNSTAGE_SCRIPT, [dir]);

/**
 * The session buses a vendor's own processes leave in /tmp (Daytona's D-Bus, /tmp/dbus-Y8OW6E3FDx), which no network
 * namespace cuts: every child host's create closes them to the computer's user before init starts. The window
 * manager's bus is its own, at an abstract address, so closing these takes nothing from it.
 */
export const SESSION_BUSES: readonly string[] = ["/tmp/dbus-*"];

/**
 * Takes others' access off every path unix socket the patterns ($@) name, as root (shut): what init does itself under
 * /run (daemon/internal/isolate CloseSystemSockets), for a vendor's socket elsewhere. Any failure fails the script.
 * dialLaunch's step; on exec a child's start closes them itself, in the command that starts init.
 */
const SOCKETS_SCRIPT = ["# agentrun-computer: sockets", ROOT, "failed=0", ...SHUT, 'for g in "$@"; do shut "$g"; done', "exit $failed"].join("\n");

/**
 * Makes each path ($@) root's alone, as root, and for a directory everything under it (no link is followed): root owns
 * every entry (a link itself, `chown -h`), and no group or other user may write one. Only the entries that need it are
 * changed. Then it reads them back: an entry not root's alone fails the script, and create then refuses the computer.
 * An owner who is not root could give write back with chmod, so the owner is made root as well as the mode. A path the
 * image lacks is skipped. For a host whose image leaves places root runs or reads open to other users
 * (HostFacts.rootOnly); it runs before the daemon's upload. Root is the user `$p` runs as, read by `id -u`.
 */
const ROOT_ONLY_SCRIPT = [
	"# agentrun-computer: root-only",
	ROOT,
	'r=$($p id -u) || { echo "running a command as root failed"; exit 5; }',
	'for f in "$@"; do',
	'\t[ -e "$f" ] || [ -L "$f" ] || continue',
	'\t[ ! -L "$f" ] || { echo "$f is a symbolic link"; exit 6; }',
	'\t$p find "$f" ! -user "$r" -exec chown -h "$r" {} + || { echo "making root the owner of $f failed"; exit 5; }',
	'\t$p find "$f" ! -type l -perm /022 -exec chmod go-w {} + || { echo "taking write off $f failed"; exit 5; }',
	'\tw=$($p find "$f" \\( ! -user "$r" -o ! -type l -perm /022 \\) -print 2>/dev/null | head -n 1)',
	'\t[ -z "$w" ] || { echo "$w is not root\'s alone"; exit 5; }',
	"done",
].join("\n");

/**
 * volumes: [u, paths...]. Each named volume's mount made the computer user's (u, uid:gid), as root: a provider mounts a
 * volume root's, and every program on the computer runs as u. Only the mount's own folder: what is in it keeps its
 * owners (what u wrote is u's already). A path that is not a folder refuses. A link is followed: Modal's gVisor
 * sandboxes (its GPU ones) mount a volume as a link to /__modal/volumes/<id>. That link is the vendor's, read before
 * anything of the create's has run in the machine, so it is never one a program of the computer's user made.
 */
const VOLUMES_SCRIPT = [
	"# agentrun-computer: volumes",
	ROOT,
	"u=$1; shift",
	'for v in "$@"; do',
	'\t[ -d "$v" ] || { echo "the volume at $v is not a folder"; exit 6; }',
	'\t$p chown "$u" "$v" || { echo "the volume at $v was not made the computer user\'s ($(ls -ldn "$v" 2>&1))"; exit 5; }',
	"done",
].join("\n");

/** The command that makes each of `paths` (named volumes' mounts) user `user`'s (uid:gid), as root. */
export const volumesCommand = (user: string, paths: readonly string[]): string[] => argvOf(VOLUMES_SCRIPT, [user, ...paths]);

/** The sockets the sockets script closed, from its `closed <path>` lines. */
export function closedSocketsOf(output: string): string[] {
	return output.split("\n").flatMap((line) => (line.startsWith("closed ") ? [line.slice("closed ".length).trim()] : []));
}

/**
 * port-out: [d, port, socket, uid]. The machine's side of a port (computerd port-out, daemon/internal/portrelay), as
 * root or through passwordless sudo, in the machine's own network, where the vendor's tunnel ends: it checks the
 * computer's side serves the socket as uid, listens on the port and leaves its relay running, and ends.
 */
const PORT_OUT_SCRIPT = ["# agentrun-computer: port-out", ROOT, 'exec $p "$1" port-out --port "$2" --socket "$3" --uid "$4"'].join("\n");

/**
 * A port's two relays (daemon/internal/portrelay), meeting at a socket in the daemon's socket directory, the computer's
 * user's: `in`, the computer's side, as process.start runs it (the user, in the programs' own network); `out`, the
 * machine's side, as root runs it (PORT_OUT_SCRIPT).
 */
export function portCommands(port: number, uid: string, loopback = false): { readonly in: string[]; readonly out: string[] } {
	const socket = `${SOCKET_DIR}/port-${port}.sock`;
	const script = loopback ? `${PORT_OUT_SCRIPT} --loopback` : PORT_OUT_SCRIPT;
	return { in: [DAEMON_IN_COMPUTER, "port-in", "--port", String(port), "--socket", socket], out: argvOf(script, [DAEMON_IN_COMPUTER, String(port), socket, uid]) };
}

/** Where a machine keeps the id of the boot its own network was read closed in (closedCommand): root's alone. */
const NETWORK_CLOSED = `${SOCKET_DIR}-network-closed`;
const BOOT_ID = "/proc/sys/kernel/random/boot_id";
/** What diagnose says, in the report's place, where this boot's network was read closed already. */
export const READ_CLOSED = "read closed in this boot";

/**
 * diagnose: [d, c]. As root, in the machine's own network and not the programs': whether anything outside answers it
 * (computerd probe --diagnose), or READ_CLOSED where c holds this boot's id. It takes seconds where packets are dropped,
 * and a machine keeps its boot through a pause. It believes c, as it runs the daemon, only when its path is root's alone
 * (held): a link to the boot's id, or a file another user can write, says nothing.
 */
const DIAGNOSE_SCRIPT = [
	"# agentrun-computer: diagnose",
	"d=$1; c=$2",
	ROOT,
	HELD,
	`b=$(cat ${BOOT_ID}) && [ -n "$b" ] && held "$c" >/dev/null && [ "$($p cat "$c" 2>/dev/null)" = "$b" ] && { echo "${READ_CLOSED}"; exit 0; }`,
	'held "$d" >&2 || exit 6',
	`exec $p env -i PATH=${PATH} "$d" probe --diagnose`,
].join("\n");
export const diagnoseCommand = (): string[] => argvOf(DIAGNOSE_SCRIPT, [DAEMON_IN_COMPUTER, NETWORK_CLOSED]);
/** closed: [c]. Keeps this boot's id in c, once a diagnose of it was read and showed no way out: in a new file of root's,
 *  whatever was at its path. */
const CLOSED_SCRIPT = ["# agentrun-computer: closed", ROOT, `exec $p sh -c 'rm -rf -- "$0" && umask 077 && set -C && cat ${BOOT_ID} >"$0"' "$1"`].join("\n");
export const closedCommand = (): string[] => argvOf(CLOSED_SCRIPT, [NETWORK_CLOSED]);

/** folder: [f]. Whether the program's own user can work in the folder f of a machine somebody else made (openExisting): exit
 *  FOLDER_MISSING where it reaches no folder there, FOLDER_READ_ONLY where it may not write in it. It writes nothing. */
const FOLDER_SCRIPT = ["# agentrun-computer: folder", '[ -d "$1" ] || exit 3', 'cd -- "$1" && [ -w . ] && [ -x . ] || exit 4'].join("\n");
export const FOLDER_MISSING = 3;
export const FOLDER_READ_ONLY = 4;
export const folderCommand = (folder: string): string[] => argvOf(FOLDER_SCRIPT, [folder]);

/**
 * running-stdio: [d, r]. stdio's bridge where a program whose file is d runs, whatever is at that path since. Where none
 * does, it ends (exit 7) and runs nothing of the disk's: what a fork's disk holds at d was not read yet, and a bridge
 * would run it as root. Its look takes none of the bridge's stdin.
 */
const RUNNING_STDIO_SCRIPT = [
	"# agentrun-computer: running-stdio",
	"d=$1; r=$2",
	ROOT,
	`$p sh -c 'ls -l /proc/[0-9]*/exe 2>/dev/null' </dev/null | grep -q -e "-> $d\\$" -e "-> $d (deleted)\\$" || { echo "no computerd runs" >&2; exit 7; }`,
	`exec sh -c ${quote(STDIO_SCRIPT)} sh "$d" "$r"`,
].join("\n");
export const runningStdioCommand = (): string[] => argvOf(RUNNING_STDIO_SCRIPT, [DAEMON_IN_COMPUTER, SOCKET_DIR]);

/** The last words init wrote to its log, as root; nothing when it wrote none. */
const LOG_SCRIPT =["# agentrun-computer: log", "l=$1", ROOT, '$p tail -c 2000 "$l" 2>/dev/null || true'].join("\n");

/**
 * verify: [d, e, n, k, u]. A machine started from a baked image (one with the daemon already at d, put there by install
 * in a seed: ./bake.ts) holds the daemon to this create's expected sha256 before anything starts it: the path root's
 * alone (`held`), then the binary's sha256, printed as install prints it, and compared with e. A daemon that is not
 * there, not root's alone, or reads another sha256 fails it with its words (exit 6, or 7 for the sha256), and nothing
 * else is done. Then, as install does: k, when set, a synced folder's directory, made u's (uid:gid), 0700; n, when set,
 * this create's nonce, written to the marker a pid1 entrypoint waits for, so the entrypoint starts the daemon only once
 * it was read back here.
 */
const VERIFY_SCRIPT = [
	"# agentrun-computer: verify",
	// Not x: held() assigns x.
	"d=$1; e=$2; n=${3-}; k=${4-}; u=${5-}",
	ROOT,
	HELD,
	'held "$d" || exit 6',
	'w=$(sha256sum "$d" | cut -c1-64)',
	'echo "sha256 $w"',
	'[ -n "$e" ] && [ "$w" = "$e" ] || { echo "the daemon at $d reads sha256 $w, not ${e:-none}, so it is not started"; exit 7; }',
	'[ -z "$k" ] || { [ ! -L "$k" ] && $p mkdir -p "$k" && $p chown "$u" "$k" && $p chmod 0700 "$k"; } || { echo "the synced folder $k was not made the computer user\'s"; exit 8; }',
	`[ -z "$n" ] || { printf '%s\\n' "$n" | $p tee "$d.installed" >/dev/null; } || { echo "the daemon at $d was read back, but its marker was not written"; exit 5; }`,
].join("\n");

/**
 * ready: a child's whole start from a baked image, one command: [r, r root-only paths, init's home and socket folder,
 * verify's five arguments, then start's arguments]. The host's root-only paths made root's alone (when r is above 0),
 * the daemon read back (verify), init's home and socket folder made as install makes them (an image a vendor built
 * from a Dockerfile holds neither: no install ran in it), then start (the session buses closed, then init), each step
 * only once the one before it passed: a daemon that reads another sha256 starts and makes nothing. Each keeps its words
 * (verify's `sha256` line, start's `closed` lines and START_REFUSED). One command where the upload path runs boot after
 * the upload: on a vendor whose command is a round trip, each is time before the computer answers. A root-only path
 * holds no space.
 */
const READY_SCRIPT = [
	"# agentrun-computer: ready",
	'c=$1; shift; r=; while [ "$c" -gt 0 ]; do r="$r $1"; shift; c=$((c - 1)); done',
	// Split on spaces alone, never expanded here: root-only reads its paths as given.
	"set -f",
	`[ -z "$r" ] || sh -c ${quote(ROOT_ONLY_SCRIPT)} sh $r || exit $?`,
	"set +f",
	'h=$1; s=$2; shift 2',
	`sh -c ${quote(VERIFY_SCRIPT)} sh "$1" "$2" "$3" "$4" "$5" || exit $?`,
	"shift 5",
	ROOT,
	'$p mkdir -p "$h" "$s" || { echo "making $h and $s failed"; exit 5; }',
	`exec sh -c ${quote(START_SCRIPT)} sh "$@"`,
].join("\n");

/** What ready-stdio says on stderr once ready passed, before the bridge: init was started. */
export const READY_DONE = "ready: the daemon read back and init started";

/**
 * ready-stdio: [d, r, then ready's arguments]. A host whose bridge carries ready (HostFacts.readyInBridge): ready, then
 * the bridge (stdio's d and r), in one command, joined by && alone, so a ready that fails runs no bridge and the command
 * exits with ready's code. Every word ready says goes to stderr, none to stdout, where the protocol's first frame is the
 * first byte the client reads. Once ready passed it says READY_DONE (init was started: a bridge that then ends before
 * hello is the bridge's, and is tried again as stdio alone, never ready twice), then waits, bounded, for init's socket,
 * since stdio dials once and init has only just started.
 */
const READY_STDIO_SCRIPT = [
	"# agentrun-computer: ready-stdio",
	"d=$1; r=$2; shift 2",
	ROOT,
	`sh -c ${quote(READY_SCRIPT)} sh "$@" >&2 &&`,
	`\techo "${READY_DONE}" >&2 &&`,
	'\t{ i=0; until $p test -S "$r/computerd.sock" || [ "$i" -ge 100 ]; do sleep 0.05 2>/dev/null || sleep 1; i=$((i + 1)); done; } &&',
	`\texec sh -c ${quote(STDIO_SCRIPT)} sh "$d" "$r"`,
].join("\n");

/**
 * A pid1 machine's main process: waits, bounded, for the daemon this create installed to be moved into place executable
 * (the marker beside it, `<daemon>.installed`, holds this create's nonce: a daemon the image had at the path, or one an
 * earlier install left, has none, or another, and is never started), then becomes it with exec, so init is the machine's main process and the machine ends when init does. It starts init as start does a
 * child's: from its home (HOME, and the working directory), with the display, when given, as its DISPLAY. POSIX sh and
 * tools in BusyBox and coreutils alike; `date +%s` bounds the wait however long a sleep takes. An Archil computer's
 * (`--gate <path>` before init's arguments) also waits for the gate, which root makes once the run's folder is mounted;
 * a gate there before it starts (an image that holds one) is not this computer's, and goes first.
 */
const ENTRYPOINT_SCRIPT = [
	"# agentrun-computer: entrypoint",
	// The display is v, as in init's script; empty for a computer with no screen. n is this create's nonce.
	"d=$1; w=$2; h=$3; v=$4; n=$5; shift 5",
	'g=; if [ "${1-}" = --gate ]; then g=$2; shift 2; rm -f "$g"; fi',
	"end=$(( $(date +%s) + $w ))",
	// Ours: the daemon executable, and the marker install writes after the move holding this create's nonce.
	'ours() { [ -f "$d" ] && [ -x "$d" ] && [ -n "$n" ] && [ "$(cat "$d.installed" 2>/dev/null)" = "$n" ]; }',
	'until ours && { [ -z "$g" ] || [ -f "$g" ]; }; do',
	'\tif [ "$(date +%s)" -gt "$end" ]; then',
	'\t\tif ours; then echo "agentrun-computer: the Archil mount was not made within $w s ($g is not there), so this computer ends" >&2',
	'\t\telse echo "agentrun-computer: the daemon did not arrive at $d within $w s, so this computer ends" >&2; fi',
	"\t\texit 3",
	"\tfi",
	"\tsleep 0.2 2>/dev/null || sleep 1",
	"done",
	'export HOME="$h"',
	'cd "$h" || { echo "agentrun-computer: init\'s home $h cannot be entered, so this computer ends" >&2; exit 4; }',
	'if [ -n "$v" ]; then export DISPLAY="$v"; else unset DISPLAY; fi',
	'exec "$d" "$@"',
].join("\n");

/**
 * Where a pid1 Archil computer's entrypoint waits for root's word that the run's folder is mounted: beside the daemon,
 * in the directory install makes root's alone before root makes the gate, so no other user can make it early. (A path
 * under /run would hang on an image without /run, or one whose /run another user can write.)
 */
export const ARCHIL_GATE = `${DAEMON_IN_COMPUTER.slice(0, DAEMON_IN_COMPUTER.lastIndexOf("/"))}/archil-mounted`;

/** The scripts the adapter runs, each one argv (see the file's head). */
export interface HostedCommands {
	/** The daemon's install alone: a pid1 host's, and an Archil child's, whose folder is mounted before init starts. */
	install: string[];
	/** child: the session buses in /tmp (SESSION_BUSES) closed to others, then init's start, detached, one command; it answers once init is started. */
	start: string[];
	/** child, with no Archil mount: install (atomic, held to sha256, no marker), then start, one command after the upload. */
	boot: string[];
	/** The session buses alone, as dialLaunch closes them before agentrun-dial. */
	sockets: string[];
	/** Write taken off every user but root on the host's rootOnly paths, run before the daemon's upload. */
	rootOnly: string[];
	stdio: string[];
	log: string[];
	/** pid1: the machine's command. */
	entrypoint: string[];
	/** pid1, from a baked image: the daemon there read back and held to sha256, then the marker the entrypoint waits for. */
	verify: string[];
	/** child, from a baked image: rootOnly, the daemon read back (verify, no marker), the session buses, then init: one command. */
	ready: string[];
	/** child, from a baked image, on a host whose bridge carries ready: ready && the bridge, ready's words on stderr. */
	readyStdio: string[];
}

/**
 * The adapter's commands for one computer. Init's flags are the child's (childCommands) for both modes: --own-network
 * always, the display and the most deadline.extend may move the deadline to when given. waitS bounds a pid1 entrypoint's
 * wait for the daemon (and gate, for an Archil computer); with atomic, install moves the daemon into place last, and only
 * once it reads sha256, when given, then writes nonce, when given, to the marker the entrypoint waits for; boot's install
 * is always atomic and held to sha256, with no marker. sockets are
 * the patterns a child's start closes before init (default SESSION_BUSES); rootOnly the paths its root-only command takes
 * others' write off (default none). With workspace, install makes WORKSPACE the user's, 0700: a synced folder's.
 */
export function hostedCommands({
	staging = "",
	deadline = "",
	user = TOOL_USER,
	display = "",
	maxDeadline = "",
	atomic = false,
	waitS = 600,
	gate,
	sha256 = "",
	nonce = "",
	sockets = SESSION_BUSES,
	rootOnly = [],
	network = "",
	workspace = false,
	windowManager = false,
	publicEgress = "",
}: ChildCommandOptions & { atomic?: boolean; waitS?: number; gate?: string; sha256?: string; nonce?: string; sockets?: readonly string[]; rootOnly?: readonly string[]; workspace?: boolean } = {}): HostedCommands {
	const init = initScriptArgs({ deadline, user, display, maxDeadline, network, windowManager, publicEgress });
	const initArgs = ["init", ...initFlags({ deadline, user, maxDeadline, network, windowManager, publicEgress })];
	const atomicArgs = atomic ? ["1", sha256, nonce] : workspace ? ["", "", ""] : [];
	const folder = workspace ? [WORKSPACE, user] : ["", ""];
	const startArgs = [String(sockets.length), ...sockets, INIT_LOG, ...argvOf(INIT_SCRIPT, init)];
	// A child has no entrypoint waiting on a marker: no nonce.
	const readyArgs = [String(rootOnly.length), ...rootOnly, WORK, SOCKET_DIR, DAEMON_IN_COMPUTER, sha256, "", ...folder, ...startArgs];
	return {
		install: argvOf(INSTALL_SCRIPT, [staging, DAEMON_IN_COMPUTER, WORK, SOCKET_DIR, ...atomicArgs, ...(workspace ? [WORKSPACE, user] : [])]),
		verify: argvOf(VERIFY_SCRIPT, [DAEMON_IN_COMPUTER, sha256, nonce, ...folder]),
		ready: argvOf(READY_SCRIPT, readyArgs),
		readyStdio: argvOf(READY_STDIO_SCRIPT, [DAEMON_IN_COMPUTER, SOCKET_DIR, ...readyArgs]),
		start: argvOf(START_SCRIPT, startArgs),
		boot: argvOf(BOOT_SCRIPT, [staging, DAEMON_IN_COMPUTER, WORK, SOCKET_DIR, "1", sha256, "", ...folder, ...startArgs]),
		stdio: argvOf(STDIO_SCRIPT, [DAEMON_IN_COMPUTER, SOCKET_DIR]),
		log: argvOf(LOG_SCRIPT, [INIT_LOG]),
		sockets: argvOf(SOCKETS_SCRIPT, sockets),
		rootOnly: argvOf(ROOT_ONLY_SCRIPT, rootOnly),
		entrypoint: argvOf(ENTRYPOINT_SCRIPT, [DAEMON_IN_COMPUTER, String(waitS), WORK, display, nonce, ...(gate === undefined ? [] : ["--gate", gate]), ...initArgs]),
	};
}

/**
 * The shell line a provider that starts agentrun-dial itself runs, as root, under umask 077 whatever the vendor's, as on
 * the exec path (START_SCRIPT): init's start log is root's alone, and init and every program the computer runs inherit
 * 077 (init gives /work to the computer's user, 0700). On
 * dial the adapter runs nothing in the machine, so the line runs the steps the exec path runs before init first:
 * rootOnly made root's alone when it names paths (HostFacts.rootOnly), then the session buses in /tmp closed
 * (SESSION_BUSES). Joined by &&, so a step that fails starts nothing, and the machine never dials. attach, when given, is
 * AGENTRUN_ATTACH_URL's quoted assignment on the line.
 */
export function dialLaunch({ rootOnly = [], attach }: { rootOnly?: readonly string[] | undefined; attach?: string } = {}): string {
	return [
		"umask 077",
		...(rootOnly.length > 0 ? [shellLine(hostedCommands({ rootOnly }).rootOnly)] : []),
		shellLine(hostedCommands().sockets),
		`${attach === undefined ? "" : `AGENTRUN_ATTACH_URL=${quote(attach)} `}exec ${AGENTRUN_DIAL}`,
	].join(" && ");
}

/** Where a built bake's image holds its entrypoint (bakedStart): beside the daemon, in the directory that is root's alone. */
export const BAKED_START = `${DAEMON_IN_COMPUTER.slice(0, DAEMON_IN_COMPUTER.lastIndexOf("/"))}/baked-start`;

/**
 * A built bake's entrypoint (MachineBake.build): it idles, and starts nothing. A machine of the image waits as it is,
 * in the vendor's warm pool or not, with no env (a pool serves no create that has one), until a create runs ready in
 * it: the daemon held root's alone and its sha256 compared with the create's, inside, before init starts (the same
 * start as any baked image's). A sleep, exec'd, so the vendor's first process is the one that holds the machine up;
 * 2147483647 s, not `infinity`, which BusyBox's sleep does not take. Its sha256 is a part of the bake's name, so
 * another entrypoint is another image.
 */
export function bakedStart(): string {
	return ["#!/bin/sh", "# agentrun-computer: baked-start", "exec sleep 2147483647"].join("\n");
}

export interface ChildCommandOptions {
	/** Where the vendor's upload left the daemon. */
	staging?: string;
	/** Init's deadline, an ISO time. */
	deadline?: string;
	/** Who the daemon becomes, uid:gid in numbers. */
	user?: string;
	/** The X display init's screen and input methods drive (its DISPLAY); none for a computer with no screen. */
	display?: string;
	/** The most deadline.extend may move the deadline to, an ISO time; none, and the deadline cannot move. */
	maxDeadline?: string;
	/** The network form init's egress proxy serves (./network.ts networkFormOf): open, or allow: and a list; none, no proxy. */
	network?: string;
	/** Init starts the desktop's window manager on the display (--window-manager): a desktop whose host runs one. */
	windowManager?: boolean;
	/**
	 * The operator's public egress, `<IPv4>:<port>` (./network.ts publicEgressOf), that init's egress proxy sends a
	 * tunnel to 443 through (--public-egress): given only with a network form, which alone starts that proxy; none, and
	 * every connection dials the address it was checked at.
	 */
	publicEgress?: string;
}

/**
 * init's flags, as start and a pid1 entrypoint give them: the deadline, the user, --own-network, and the most
 * deadline.extend may move it to, the network form (and the public egress with it) and --window-manager where given. A dial machine's
 * AGENTRUN_INIT_ARGS, space-separated: no value holds a space.
 */
export function initFlags({ deadline = "", user = TOOL_USER, maxDeadline = "", network = "", windowManager = false, publicEgress = "" }: Omit<ChildCommandOptions, "staging" | "display">): string[] {
	return [
		"--deadline",
		deadline,
		"--user",
		user,
		"--own-network",
		...(maxDeadline === "" ? [] : ["--max-deadline", maxDeadline]),
		...(network === "" ? [] : ["--network", network]),
		...(network === "" || publicEgress === "" ? [] : ["--public-egress", publicEgress]),
		...(windowManager ? ["--window-manager"] : []),
	];
}

/** The init script's arguments: the daemon, the deadline, the user, home and the socket's folder, then the display, the
 *  maximum, the network form, the window manager ("1") and the public egress (with a network form alone), each empty
 *  when not given, where any of them is. */
function initScriptArgs({ deadline = "", user = TOOL_USER, display = "", maxDeadline = "", network = "", windowManager = false, publicEgress = "" }: ChildCommandOptions): string[] {
	const init = [DAEMON_IN_COMPUTER, deadline, user, WORK, SOCKET_DIR];
	if (network !== "" && publicEgress !== "") init.push(display, maxDeadline, network, windowManager ? "1" : "", publicEgress);
	else if (windowManager) init.push(display, maxDeadline, network, "1");
	else if (network !== "") init.push(display, maxDeadline, network);
	else if (display !== "" || maxDeadline !== "") init.push(display, maxDeadline);
	return init;
}

/**
 * The three shell commands a child-daemon provider sends into a computer, exactly: install (the upload moved into place,
 * its sha256 printed), init (long-lived) and stdio (one per connection). Each is one string for a shell, `sh -c` with
 * every argument quoted.
 */
export function childCommands({ staging = "", deadline = "", user = TOOL_USER, display = "", maxDeadline = "", network = "", windowManager = false, publicEgress = "" }: ChildCommandOptions = {}) {
	const init = initScriptArgs({ deadline, user, display, maxDeadline, network, windowManager, publicEgress });
	return {
		install: shellCommand(INSTALL_SCRIPT, [staging, DAEMON_IN_COMPUTER, WORK, SOCKET_DIR]),
		init: shellCommand(INIT_SCRIPT, init),
		stdio: shellCommand(STDIO_SCRIPT, [DAEMON_IN_COMPUTER, SOCKET_DIR]),
	};
}

export interface DaemonExpected {
	version: string;
	/** The uid and gid it runs as; with neither, any one user that is not root (a spec named it, and attach reads it back). */
	uid?: string;
	gid?: string;
	arch: string;
	kind: ComputerCapabilities["kind"];
	groups: ComputerCapabilities["groups"];
}

const show = (value: unknown) => (value === undefined ? "nothing" : JSON.stringify(value));

/**
 * daemonDrift's four reads from inside, sent together: its /proc/self/status, its network (with a gate, the gate's
 * probe), its working directory and its binary, each bounded by timeoutMs and the signal from now. None tries an outside
 * address. Started on their own, they may go with the bridge's hello (openBridge early), and daemonDrift reads them.
 */
export function daemonReads(client: ComputerConnection["client"], timeoutMs: number, signal?: AbortSignal, gate?: NetworkSpec) {
	const bounded = () => (signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs));
	return Promise.all([
		client.call("files.read", { path: "/proc/self/status" }, { signal: bounded() }),
		gate !== undefined ? readNetworkGate(client, gate, timeoutMs, bounded()) : readOwnNetwork(client, timeoutMs, bounded()).then((read) => (read.ok ? ok({ drift: read.value, report: undefined as ProbeReport | undefined }) : read)),
		client.call("files.stat", { path: "/proc/self/cwd" }, { signal: bounded() }),
		client.call("files.stat", { path: "/proc/self/exe" }, { signal: bounded() }),
	]);
}

/** daemonReads' answers, before daemonDrift holds them to what was declared. */
export type DaemonReads = ReturnType<typeof daemonReads>;

/**
 * What the daemon reports of itself, read back through it: hello, its credentials (no capability in any set,
 * no_new_privs, no groups, a seccomp filter), its network (its own loopback alone, from its /proc/self/net/dev), its
 * working directory and binary, the four sent together. Each read is bounded by timeoutMs and the caller's signal. `gate`: the network of a
 * computer just started, whatever it is, whose probe is the network gate too (isolation.ts readNetworkGate: no route
 * out, no resolver it can reach), its report the value's `probe`, so the first call never goes out before it passed.
 */
export async function daemonDrift(connection: ComputerConnection, expected: DaemonExpected, timeoutMs: number, signal?: AbortSignal, gate?: NetworkSpec, reads?: DaemonReads): Promise<Result<string[]> & { probe?: ProbeReport }> {
	// childCommands starts init with --own-network: hello must say which fence holds its programs.
	const found = helloDrift(connection.hello, { version: expected.version, kind: expected.kind, groups: expected.groups, arch: expected.arch, fence: true });
	const [status, net, cwd, exe] = await (reads ?? daemonReads(connection.client, timeoutMs, signal, gate));
	if (!status.ok) return fail(status.error.code === "aborted" && !signal?.aborted ? "timeout" : status.error.code, `reading the daemon's /proc/self/status: ${status.error.message}`);
	const fields = new Map<string, string>();
	for (const line of Buffer.from(status.value.data, "base64").toString("utf8").split("\n")) {
		const at = line.indexOf(":");
		if (at > 0) fields.set(line.slice(0, at), line.slice(at + 1).trim());
	}
	const ids = (name: string) => (fields.get(name) ?? "").split(/\s+/).filter(Boolean);
	const uids = ids("Uid");
	const gids = ids("Gid");
	// With no user expected, the one it runs as: every id of the four the same, and uid not root.
	const uid = expected.uid ?? (uids[0] === "0" ? undefined : uids[0]);
	const gid = expected.gid ?? gids[0];
	if (uids.length !== 4 || uid === undefined || uids.some((id) => id !== uid)) found.push(`daemon user: declared ${expected.uid === undefined ? "one uid that is not root" : `uid ${expected.uid}`}, read back ${show(fields.get("Uid"))}`);
	if (gids.length !== 4 || gid === undefined || gids.some((id) => id !== gid)) found.push(`daemon group: declared ${expected.gid === undefined ? "one gid" : `gid ${expected.gid}`}, read back ${show(fields.get("Gid"))}`);
	if ((fields.get("Groups") ?? "") !== "") found.push(`daemon groups: declared none, read back ${show(fields.get("Groups"))}`);
	if (fields.get("NoNewPrivs") !== "1") found.push(`daemon no_new_privs: declared 1, read back ${show(fields.get("NoNewPrivs"))}`);
	for (const set of CAPS) {
		const value = fields.get(set);
		if (value === undefined || !/^0+$/.test(value)) found.push(`daemon ${set}: declared no capabilities, read back ${show(value)}`);
	}
	if (fields.get("Seccomp") !== "2") found.push(`daemon seccomp: declared 2 (the filter that refuses vsock and io_uring), read back ${show(fields.get("Seccomp"))}`);
	// Its own network, as its user sees it: the live interfaces lo alone, and none it could bring up (computerd probe);
	// with a gate, also no way out (readNetworkGate), its report the value's probe.
	if (!net.ok) return fail(net.error.code === "aborted" && !signal?.aborted ? "timeout" : net.error.code, net.error.message);
	found.push(...net.value.drift);
	const probe = net.value.report;
	for (const [stat, path, want, what] of [
		[cwd, "/proc/self/cwd", WORK, "working directory"],
		[exe, "/proc/self/exe", DAEMON_IN_COMPUTER, "binary"],
	] as const) {
		if (!stat.ok) return fail(stat.error.code === "aborted" && !signal?.aborted ? "timeout" : stat.error.code, `reading the daemon's ${path}: ${stat.error.message}`);
		if (stat.value.target !== want) found.push(`daemon ${what}: declared ${want}, read back ${show(stat.value.target)}`);
	}
	return probe === undefined ? ok(found) : { ...ok(found), probe };
}

/** The echo of the running sh's pid and start time: PID_WRAPPER's line on stderr, and Groundbox's pid record in a file. */
export const PID_ECHO = 'echo "$$ $(s=$(cat /proc/$$/stat) && set -- ${s##*") "} && echo "${20}")"';

/**
 * The sh a process starts under where the vendor has no kill that ends it (framedExec with no kill, SSH, Modal): one
 * line on stderr, its pid and its start time (field 22 of /proc/<pid>/stat, counted past the command's name in
 * parentheses, which may hold spaces), then the command in its place, which keeps both. pidLine takes the line off.
 */
export const PID_WRAPPER = ["sh", "-c", `${PID_ECHO} >&2; exec "$@"`, "sh"];

/**
 * The sh pidKill starts, given the pid and start time: a pid whose process has ended, and may be another's now, is let
 * be. Otherwise it kills the process and every process under it (an upload's head and base64 would wait on the open
 * stdin, and hold stderr open, past their sh; a child that left the process group too): each is stopped as it is found,
 * so none forks away, by its parent pid (field 4 of its stat) until a pass over /proc finds no more, and then all are
 * killed. When the pid leads its own process group (field 5), as a command an sshd starts does, every process in that
 * group is taken too: a background job whose parent exited is under no process the walk finds, but still in the group.
 * A pid that leads no group of its own is let be past its tree, so a kill never reaches what it didn't start.
 * Once it starts it finishes, whatever becomes of the channel that started it: the walk can outlast the adapter's grace
 * on a loaded machine, which then closes that channel, and an sshd may hang up its command (SIGHUP) or close its pipes.
 * So it ignores SIGHUP and SIGPIPE and writes nowhere, and never leaves what it stopped stopped. (A SIGKILL mid-walk
 * still can: nothing in the walk outlives it.)
 */
const PID_WALK = [
	'trap "" HUP PIPE',
	"exec </dev/null >/dev/null 2>&1",
	"pid=$1 start=$2",
	'read -r s 2>/dev/null <"/proc/$pid/stat" || exit 0',
	'set -- ${s##*") "}',
	'[ "${20}" = "$start" ] || exit 0',
	'group=; [ "$3" = "$pid" ] && group=$pid',
	'kill -STOP "$pid" 2>/dev/null',
	'all=" $pid " new=$pid',
	'while [ -n "$new" ]; do',
	"\tnew=",
	"\tfor f in /proc/[0-9]*/stat; do",
	'\t\tread -r s 2>/dev/null <"$f" || continue',
	"\t\tp=${s%% *}",
	'\t\tset -- ${s##*") "}',
	'\t\tcase "$all" in *" $p "*) continue ;; esac',
	'\t\tcase "$all" in *" $2 "*) ;; *) [ -n "$group" ] && [ "$3" = "$group" ] || continue ;; esac',
	'\t\tall="$all$p " new="$new $p"; kill -STOP "$p" 2>/dev/null',
	"\tdone",
	"done",
];

export const PID_KILL = [...PID_WALK, "kill -KILL $all 2>/dev/null", "exit 0"].join("\n");

// A bulk kill can succeed for just one of its targets. Check every remaining
// member, allowing for children that exited before the signal.
const CHECKED_PID_KILL = [
	...PID_WALK,
	"failed=0",
	"for p in $all; do",
	'\tkill -KILL "$p" 2>/dev/null || [ ! -e "/proc/$p/stat" ] || failed=1',
	"done",
	'exit "$failed"',
].join("\n");

/** A process's pid and start time, from PID_WRAPPER's line. */
export interface PidOf {
	pid: string;
	start: string;
}

/** The argv that kills a process started under PID_WRAPPER, and every process under it, while its pid has that start time. */
export const pidKill = ({ pid, start }: PidOf, checked = false): string[] => ["sh", "-c", checked ? CHECKED_PID_KILL : PID_KILL, "sh", pid, start];

/** What pidLine and pidStderr answer: the pid and start time once the line ends, waited for at most ms. */
export type PidWithin = (ms: number) => Promise<PidOf | undefined>;

/**
 * PID_WRAPPER's line taken off a process's stderr: take() is given each piece of stderr and answers what of it is the
 * process's own (nothing while the line has not ended). pid answers once the line ends; undefined for a line that is
 * no pid and start time, once end() came first (the stream ended), or past ms.
 */
export function pidLine(): { take(bytes: Uint8Array): Buffer; end(): void; pid: PidWithin } {
	let held: Buffer | undefined = Buffer.alloc(0);
	let got: (found: PidOf | undefined) => void = () => {};
	const found = new Promise<PidOf | undefined>((done) => (got = done));
	return {
		take(bytes) {
			const piece = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
			if (held === undefined) return piece;
			held = Buffer.concat([held, piece]);
			const at = held.indexOf(0x0a);
			if (at < 0) return Buffer.alloc(0);
			const line = /^([1-9][0-9]*) ([0-9]+)$/.exec(held.subarray(0, at).toString("latin1").trim());
			got(line ? { pid: line[1] as string, start: line[2] as string } : undefined);
			const rest = held.subarray(at + 1);
			held = undefined;
			return rest;
		},
		end: () => got(undefined),
		pid: async (ms) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const late = new Promise<undefined>((done) => (timer = setTimeout(() => done(undefined), ms)));
			try {
				return await Promise.race([found, late]);
			} finally {
				clearTimeout(timer);
			}
		},
	};
}

/**
 * A stream's stderr with PID_WRAPPER's line taken off (pidLine), read from its start whether or not anyone reads what
 * it passes on, so the pid comes; the rest waits for its reader.
 */
export function pidStderr(source: AsyncIterable<Uint8Array>): { stderr: PassThrough; pid: PidWithin } {
	const line = pidLine();
	const stderr = new PassThrough().on("error", () => {});
	const drained = () =>
		new Promise<void>((done) => {
			const go = () => {
				stderr.off("drain", go).off("close", go);
				done();
			};
			stderr.on("drain", go).on("close", go);
		});
	void (async () => {
		try {
			for await (const bytes of source) {
				const own = line.take(bytes);
				if (own.length > 0 && !stderr.destroyed && !stderr.write(own)) await drained();
			}
		} catch {
			// A stream that broke ends here, as one that ended.
		}
		line.end();
		stderr.end();
	})();
	return { stderr, pid: line.pid };
}
