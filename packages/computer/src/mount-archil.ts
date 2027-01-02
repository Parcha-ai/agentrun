// The Archil mount in a remote computer (Daytona, Modal, E2B): the run's folder on the owner's Archil disk at
// /workspace, exclusive, through the root helper the image ships (box/agentrun-archil). The provider runs the helper as
// root through its own exec (its ArchilRoot), never through computerd; computerd runs every tool as the tool user, which
// has no way to root and never holds the disk's token. What each provider shares lives here: the spec rule, the steps
// at create, the syncing client, the read-back, the mount's label and the release. Only the root channel is a
// provider's own. A synced folder's record and read-back live here beside Archil's, as the syncing client does, which
// takes either kind's sync.
//
// The token reaches only the helper's fd 0 (ArchilRoot.run's stdin, for mount and revoke): never an argument, a label,
// a read-back or an error. Whatever a computer prints is scrubbed of it before it reaches an error's words.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { unanswered } from "./client.js";
import { WORK } from "./drift.js";
import { bounded, untilAborted } from "./hosted/process.js";
import { EPOCH_LABEL, epochOf, RUN_LABEL, runProblem } from "./labels.js";
import { type MountReadBack, type MountSpec, readBackOf, type SharedDisk, checkMount, WORKSPACE } from "./mount.js";
import { type ComputerClient, type DaemonMethod, type DaemonMethods, MAX_CHUNK_BYTES } from "./protocol.js";
import type { ComputerRef, ComputerSpec, MountWatch, Refusal } from "./provider.js";
import { type ComputerError, type ComputerErrorCode, fail, failAs, noteOf, ok, type Result } from "./result.js";

/** EXPERIMENTAL. Where an Archil mount with `view` (an agent's workspace on its workspace's disk) also has the disk's
 *  shared folders, desk/ and repos/, read-only: read live, never written, and no other folder of the disk. */
export const WORKSPACE_VIEW = "/ws";
/** Where the image has the root helper, root:root 0755. */
export const ARCHIL_HELPER = "/usr/local/sbin/agentrun-archil";
/** The user computerd runs every tool as in a computer with an Archil mount: no sudo, no capability, no token. */
export const ARCHIL_TOOL_USER = "agentrun-tool";
/** The tool user's uid, and its gid: the image makes both 2510. */
export const ARCHIL_TOOL_UID = 2510;
/** The resident serve's socket (dir 0750 root:2510, socket 0660): one fixed byte asks for a sync, coalesced. It is not
 *  in computerd's own socket folder, /run/agentrun, which is the tool user's alone. */
export const ARCHIL_SYNC_SOCKET = "/run/agentrun-archil/archil.sock";
/** The archil client the image pins, the version the live checks ran. A mount by force rests on what this client does: one
 *  forced off a folder writes nothing there again, while the newer one holds it and once that one has let it go. Another
 *  version is held to both on a real disk before it is used. */
export const ARCHIL_VERSION = "0.10.1-1793222256";

/** An Archil mount, as a spec gives it. */
export type ArchilMount = Extract<MountSpec, { kind: "archil" }>;

/**
 * The label a remote computer carries its mount in, as JSON and never a token, so a kept computer is reattached as what
 * it records: an Archil mount's source (archilLabels), or a synced folder's kind alone (SYNC_LABELS).
 */
export const MOUNT_LABEL = "agentrun.mount";

/** A synced folder's labels: its kind alone, since the computer holds nothing else of it. */
export const SYNC_LABELS: Readonly<Record<string, string>> = Object.freeze({ [MOUNT_LABEL]: JSON.stringify({ kind: "sync" }) });

/** A mount as a computer's label records it (MOUNT_LABEL): an Archil mount's source, never the token, or a synced folder. */
type FolderMount = Exclude<ArchilMount, SharedDisk>;
type ArchilSource = SharedDisk | Omit<FolderMount, "token" | "viewToken">;
export type RecordedSource = ArchilSource | { kind: "sync" };

/**
 * A provider's own root channel into one of its computers: Daytona's toolbox exec, Modal's exec, E2B's commands as
 * root. run() runs argv as root, never through computerd, with `stdin` (one line, then closed) as its fd 0 when given,
 * bounded by timeoutMs and the signal; it answers the exit code and what it printed (both streams, cut). An error is the
 * channel's own (the call never ran, or its end was not seen), in words that never hold stdin.
 */
export interface ArchilRoot {
	run(argv: readonly string[], options: { stdin?: string; timeoutMs: number; signal?: AbortSignal }): Promise<Result<{ exitCode: number; output: string }>>;
}

/**
 * What a provider says, through its onNote option, that is no failure of the call it came from: a release whose final
 * sync or checkin did not let the run's folder go cleanly (no data is lost: every call that changed the folder synced
 * before it answered, and the run's next claim revokes a hold left behind). The computer, by name, and the words.
 */
export type ProviderNote = (note: { computer: string; note: string }) => void;

// Forward only the fixed helper line, never the rest of its output.
function reportEnded(output: string, tell?: (note: string) => void): string {
	const note = "Background programs were ended.";
	const lines = output.split(/\r?\n/);
	if (!tell || !lines.includes(note)) return output;
	try { tell(note); } catch {}
	return lines.filter(line => line !== note).join("\n");
}

// The shapes the helper itself checks (box/agentrun-archil), so a spec it would refuse is refused before any vendor call.
const DISK = /^(?:dsk-[0-9a-f]{16}|[A-Za-z0-9][A-Za-z0-9._@+-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;
/**
 * The region's one rule: a provider, a dash and its region, lowercase letters, digits and dashes. A pattern string, so the
 * helper's `grep -Ex` (box/agentrun-archil, where it is written out the same) and this RegExp read the same text.
 */
export const ARCHIL_REGION = "[a-z0-9]+-[a-z0-9][a-z0-9-]{0,62}";
const REGION = new RegExp(`^${ARCHIL_REGION}$`);
/**
 * The folders an Archil mount may name: a run's work folder, agents/<agent>/runs/<run>/work (its run is group 2), or,
 * EXPERIMENTAL (a Codex pane), its agent's workspace, agents/<agent>/workspace, which every pane of the agent mounts in
 * place of its run's (group 2 undefined: it carries no run). The helper's `matches` (box/agentrun-archil) reads the same.
 * An agent's workspace on its workspace's disk (serve's workspace-disk.ts) is the same folder, with `view`: the disk's
 * shared folders read-only at /ws beside it.
 */
const FOLDER = /^agents\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})\/(?:runs\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})\/work|workspace)$/;
/** A recorded mount's place (MOUNT_LABEL's `place`): its run's work folder, or its agent's workspace. */
type Place = "run" | "workspace";
const folderAt = (agent: string, run: string, place: Place) => (place === "workspace" ? `agents/${agent}/workspace` : `agents/${agent}/runs/${run}/work`);
const TOKEN = /^[A-Za-z0-9._~+/=-]{16,4096}$/;

/**
 * The Archil rule every provider's check() adds to checkMount's, with no vendor call: the run's agentrun.run and
 * agentrun.epoch labels (the claim the mount is made under), a disk, region and folder of the helper's shapes, the folder
 * of the labelled run, and a token of a disk token's shape. No word holds a value of the mount but the folder's run, and
 * only once the folder has the folder's shape. The tools' network is the provider's descriptor's to take (none, or open
 * and a list through init's egress proxy): the mount is root's, outside their network either way.
 */
export function archilRefusals(spec: ComputerSpec): Refusal[] {
	const mount = spec.mount as Record<string, unknown> | undefined;
	if (mount?.kind !== "archil") return [];
	const found: Refusal[] = [];
	const refuse = (field: string, message: string) => found.push({ field, message });
	const labels = spec.labels ?? {};
	const run = labels[RUN_LABEL];
	const runWrong = runProblem(run);
	if (runWrong !== undefined) refuse("labels", `an Archil mount is made for a run: the label ${RUN_LABEL} is required (${runWrong})`);
	const epoch = epochOf(labels);
	if (!epoch.ok) refuse("labels", `an Archil mount is made under the run's claim epoch: the label ${EPOCH_LABEL} is required (${epoch.error.message})`);
	const text = (value: unknown) => (typeof value === "string" ? value : "");
	if (!DISK.test(text(mount.disk))) refuse("mount", "mount.disk is a disk id (dsk- and 16 hex digits) or owner/name");
	if (!REGION.test(text(mount.region))) refuse("mount", "mount.region is a provider, a dash and its region, such as aws-us-east-1");
	if (mount.shared === true) {
		found.push(...checkMount(mount, ["archil"]));
		if (!TOKEN.test(text(mount.token))) refuse("mount", "mount.token is not a disk token");
		return found;
	}
	const folder = FOLDER.exec(text(mount.folder));
	if (folder === null) refuse("mount", "mount.folder is agents/<agent>/runs/<run>/work or agents/<agent>/workspace, nothing else");
	// An agent's workspace carries no run: the folder's run is held to the labelled run where it names one.
	else if (runWrong === undefined && folder[2] !== undefined && folder[2] !== run) refuse("mount", `mount.folder is run ${folder[2]}'s folder, not the run this computer is labelled for (${RUN_LABEL})`);
	if (!TOKEN.test(text(mount.token))) refuse("mount", "mount.token is not a disk token: 16 to 4096 of letters, digits and ._~+/=-");
	if (mount.view === true && !TOKEN.test(text(mount.viewToken))) refuse("mount", "mount.viewToken is not a disk token: 16 to 4096 of letters, digits and ._~+/=-");
	// The view at /ws is a workspace disk's: only beside an agent's workspace on it, never a run's folder.
	if (mount.view === true && folder !== null && folder[2] !== undefined) refuse("mount", `mount.view (the disk's shared folders read-only at ${WORKSPACE_VIEW}) goes only with an agent's workspace, agents/<agent>/workspace`);
	return found;
}

/** Pick fields explicitly so no credential ever enters a label or a read-back. */
function sharedSource({ kind, disk, region, cwd, hidden, readOnly, alone }: SharedDisk): SharedDisk {
	return { kind, shared: true, disk, region, cwd, ...(hidden && { hidden }), ...(readOnly && { readOnly }), ...(alone && { alone }) };
}

/** The shortest run of a token's characters (in any of its forms) that scrub takes out. */
const TOKEN_CHUNK = 8;

/**
 * What a computer printed, with the token taken out in every form it may be echoed in (as written, base64, base64url,
 * URL-encoded, hex) and any run of TOKEN_CHUNK or more characters of one of them, then cut to a line's length.
 */
function scrub(text: string, token: string): string {
	if (token.length < TOKEN_CHUNK) return (token === "" ? text : text.replaceAll(token, "[token]")).trim().slice(0, 500);
	const bytes = Buffer.from(token);
	const forms = [token, bytes.toString("base64"), bytes.toString("base64").replace(/=+$/, ""), bytes.toString("base64url"), encodeURIComponent(token), bytes.toString("hex")];
	const windows = new Set<string>();
	for (const form of forms) for (let at = 0; at + TOKEN_CHUNK <= form.length; at++) windows.add(form.slice(at, at + TOKEN_CHUNK));
	// Every position a window of a form starts at is covered for the window's length; each covered run becomes one mark.
	const covered = new Array<boolean>(text.length).fill(false);
	for (let at = 0; at + TOKEN_CHUNK <= text.length; at++) {
		if (windows.has(text.slice(at, at + TOKEN_CHUNK))) covered.fill(true, at, at + TOKEN_CHUNK);
	}
	let out = "";
	for (let at = 0; at < text.length; at++) {
		if (!covered[at]) out += text[at];
		else if (at === 0 || !covered[at - 1]) out += "[token]";
	}
	return out.trim().slice(0, 500);
}

/** A run of characters long enough to hold a disk token whole, or a form of one: the helper takes none that is shorter
 *  than 16 characters or has one outside these ("%": URL-encoded). */
const TOKEN_LIKE = /[A-Za-z0-9._~+/=%-]{16,}/g;

/** What a computer or its vendor said where no token is known to compare with (a release, which may be another process's
 *  than the mount): every run a token could be is taken out, then cut to 300 characters. */
const withoutTokens = (text: string): string => text.replace(TOKEN_LIKE, "[cut]").trim().slice(0, 300);

let shippedSha256: string | undefined;
/** The sha256 of the helper this package ships (box/agentrun-archil): the one an image must have. */
export function helperSha256(): string {
	shippedSha256 ??= createHash("sha256").update(readFileSync(new URL("../box/agentrun-archil", import.meta.url))).digest("hex");
	return shippedSha256;
}

/** Prints, as root, what create checks of the image before anything else runs: the channel's uid, the helper's sha256,
 *  mode and owner, the archil client's version, the tool user's ids, and whether there is a sudo. The helper is given
 *  back to root, 0755, first (a regular file, never through a link): a provider's template build may leave the copy's
 *  mode (E2B's left it 0777), and the sha256 read next proves it is the package's helper. */
const PREFLIGHT = [
	"# agentrun-computer: archil preflight",
	"h=$1",
	'[ -f "$h" ] && [ ! -L "$h" ] && chown root:root "$h" && chmod 0755 "$h"',
	'echo "uid $(id -u)"',
	"echo \"helper $(sha256sum \"$h\" 2>/dev/null | cut -c1-64) $(ls -ln \"$h\" 2>/dev/null | awk '{ print $1, $3, $4 }')\"",
	'echo "archil $(/usr/bin/archil --version 2>/dev/null | head -n 1)"',
	`echo "tool $(id -u ${ARCHIL_TOOL_USER} 2>/dev/null):$(id -g ${ARCHIL_TOOL_USER} 2>/dev/null)"`,
	'echo "sudo $(command -v sudo 2>/dev/null || echo none)"',
	// The FUSE device, which the archil client mounts through: the runtime gives it, not the image (Daytona's GPU host
	// gives none, live 11-11).
	'echo "fuse $([ -c /dev/fuse ] && echo present || echo absent)"',
].join("\n");

/** Why a computer's preflight says the Archil folder cannot be mounted at all, before anything else is checked. */
const NO_FUSE = "this computer has no /dev/fuse, so the Archil folder can't be mounted";

/** How the preflight's words differ from the image the package ships, one line each; none when they do not. */
function preflightDrift(output: string, expectedSha: string): string[] {
	const lines = new Map<string, string>();
	for (const line of output.split("\n")) {
		const at = line.indexOf(" ");
		if (at > 0) lines.set(line.slice(0, at), line.slice(at + 1).trim());
	}
	const found: string[] = [];
	const show = (value: string | undefined) => JSON.stringify(value ?? "nothing");
	if (lines.get("uid") !== "0") found.push(`the provider's exec is not root (uid ${show(lines.get("uid"))}), so the helper cannot run`);
	const [sha, mode = "", owner, group] = (lines.get("helper") ?? "").split(/\s+/);
	if (sha !== expectedSha) found.push(`the helper at ${ARCHIL_HELPER} is not this package's (sha256 ${show(sha)}, not ${expectedSha})`);
	if (!/^-rwxr-xr-x\.?$/.test(mode) || owner !== "0" || group !== "0") found.push(`the helper at ${ARCHIL_HELPER} is not root:root 0755 (${show(`${mode} ${owner ?? ""}:${group ?? ""}`)})`);
	if (!(lines.get("archil") ?? "").includes(`v${ARCHIL_VERSION}`)) found.push(`the archil client is not ${ARCHIL_VERSION} (${show(lines.get("archil"))})`);
	if (lines.get("tool") !== `${ARCHIL_TOOL_UID}:${ARCHIL_TOOL_UID}`) found.push(`the tool user ${ARCHIL_TOOL_USER} is not ${ARCHIL_TOOL_UID}:${ARCHIL_TOOL_UID} (${show(lines.get("tool"))})`);
	if (lines.get("sudo") !== "none") found.push(`the image has sudo (${show(lines.get("sudo"))}), which gives the tool user a way to root`);
	if (lines.get("fuse") !== "present") found.push(`the preflight did not find /dev/fuse (${show(lines.get("fuse"))})`);
	return found;
}

/** The archil client the image installs (box/install.sh), the one the helper runs. */
const ARCHIL_CLIENT = "/usr/bin/archil";
/** Where the view's own archil client mounts the disk: in a folder only root enters, since a --read-only client is a
 *  shared one and may write a path no client holds. The tools reach the disk through the read-only binds under /ws alone.
 *  Outside every folder computerd walks at its start (isolate.SystemSockets, /run, walked before it listens; and
 *  probe.SocketRoots): a walk there was a walk of the whole disk over the network, which held every pane's hello past
 *  its timeout once the disk held a big tree (mount-archil.test.mjs reads both lists from the daemon's source). The
 *  /run walk now stops at a mount that is no tmpfs or ramfs, and is bounded; the probe's walk is bounded in time. */
const VIEW_AT = "/mnt/agentrun-view/disk";

/** The folders of a workspace disk a pane reads at /ws: what people and agents share (desk/) and the server's mirrors of
 *  the workspace's repositories (repos/). No other folder: agents/ holds each agent's runs, which are their own person's. */
const VIEW_FOLDERS = ["desk", "repos"];
/** The source of the root-owned tmpfs at /ws that holds VIEW_FOLDERS, by which the mount table tells this view. */
const VIEW_SOURCE = "agentrun-view";

/**
 * EXPERIMENTAL. A workspace disk's shared folders read-only at /ws (VIEW_FOLDERS), beside the agent's workspace the
 * helper mounted at /workspace: a fixed script of this package run as root through the provider's own exec, the way
 * PREFLIGHT is, never through computerd and never as the tool user. It moves into the helper (box/agentrun-archil) at the
 * next box bump; until then the published box image's helper is unchanged. Its arguments are the disk and region
 * (archilRefusals checked their shapes), the view's path, the client's mountpoint and the archil client; the token is one
 * line on fd 0, handed to the client in the environment of its exec alone, never an argument or a file. That token is the
 * view's own (mount.viewToken): a read-only disk user's, never the folder's (mount.token), so Archil grants the view's
 * client no write delegation on any folder of the disk, whoever asks it for one. The helper's mount ran first (/proc is
 * hidepid=2 by then, so the tools see no root process). Steps: the client mounts the disk --read-only at the root-only
 * folder, its listing cache set to 2 s (new files of other panes show within 2 s, not the default's 30 s); /ws gets a
 * small tmpfs of root's with one folder per name in VIEW_FOLDERS, the disk's folder of that name bound on it and
 * remounted read-only, and the tmpfs is remounted read-only last, so the kernel refuses every write under /ws (EROFS)
 * whatever the client allows, and no other folder of the disk has a path the tools can reach. A folder the disk does not
 * have yet stays an empty one. A view this script finished is nothing to do; anything else mounted at /ws (an earlier
 * build's view of the whole disk), or a /ws that is not an empty real directory, exits 2; a mount of /ws that fails exits
 * 4 and leaves nothing at /ws; a client that refuses exits with its code.
 */
export const VIEW = [
	"# agentrun-computer: archil view",
	"set -eu",
	"umask 077",
	"PATH=/usr/sbin:/usr/bin:/sbin:/bin",
	'disk=$1 region=$2 view=$3 at=$4 archil=$5',
	'say() { printf \'agentrun-archil view: %s\\n\' "$1" >&2; }',
	'[ "$(id -u)" = 0 ] || { say "run it as root"; exit 2; }',
	"token=",
	'IFS= read -r token || [ -n "$token" ] || { say "no token on fd 0"; exit 2; }',
	'listed() { awk -v m="$1" \'$2 == m { f = 1 } END { exit !f }\' /proc/self/mounts; }',
	`finished() { awk -v m="$1" '$2 == m { done = ($1 == "${VIEW_SOURCE}" && $3 == "tmpfs" && $4 ~ /^ro(,|$)/) } END { exit !done }' /proc/self/mounts; }`,
	'if listed "$view"; then',
	'  finished "$view" && { say "$view is mounted already"; exit 0; }',
	'  say "$view holds another mount, such as an earlier build\'s view of the whole disk: release this computer"; exit 2',
	"fi",
	'[ ! -e "$view" ] || { [ ! -L "$view" ] && [ -d "$view" ] && [ -z "$(ls -A "$view")" ]; } || { say "$view is not an empty real directory"; exit 2; }',
	'mkdir -p "$view" && chmod 0755 "$view"',
	'mkdir -p "${at%/*}" && chmod 0700 "${at%/*}" && mkdir -p "$at"',
	'if ! listed "$at"; then',
	"  rc=0",
	'  ARCHIL_MOUNT_TOKEN=$token "$archil" mount --read-only "$disk" "$at" --region "$region" || rc=$?',
	"  token=",
	'  [ "$rc" -eq 0 ] || exit "$rc"',
	"fi",
	"token=",
	'"$archil" set-cache-expiry --readdir-expiry 2 "$at" >/dev/null 2>&1 || say "the listing cache could not be set to 2 s, so new files of other panes may take about 30 s to show"',
	'undo() { say "the disk is mounted, but $1"; umount -R "$view" 2>/dev/null || true; exit 4; }',
	`mount -t tmpfs -o mode=0755,size=64k,nr_inodes=16,nosuid,nodev ${VIEW_SOURCE} "$view" || undo "$view could not be made"`,
	`for name in ${VIEW_FOLDERS.join(" ")}; do`,
	'  mkdir "$view/$name" && chmod 0755 "$view/$name" || undo "$view/$name could not be made"',
	'  if [ -d "$at/$name" ] && [ ! -L "$at/$name" ]; then',
	'    mount --bind "$at/$name" "$view/$name" && mount -o remount,bind,ro "$view/$name" || undo "$name/ could not be bound read-only at $view/$name"',
	"  else",
	'    say "the disk has no $name/ folder, so $view/$name is empty"',
	"  fi",
	"done",
	'mount -o remount,bind,ro "$view" || undo "$view could not be made read-only"',
].join("\n");

/**
 * How far a mounted computer is from its files: the middle one of three TCP connects, in whole ms, to the address the
 * archil client is connected to; or why that could not be measured.
 */
export type MountDistance = { ms: number } | { why: "no_connection" | "timeout" | "refused" | "ended" };

/** How long the measurement may take before it is given up. */
export const MOUNT_DISTANCE_MS = 3_000;

/**
 * The measurement, run by bash as root through the provider's own exec, so no image or daemon changes for it. Its
 * arguments are the computer's connection tables (/proc/net/tcp and tcp6). The archil client's connection is root's
 * established one to a file server (32050), else to the mount endpoint (8100): the address is read there, decoded and
 * used by shell builtins alone, so it is in no process's arguments, and nothing but `ms=<n>` or `why=<word>` is printed.
 * Each connect is bash's own /dev/tcp, timed by EPOCHREALTIME.
 */
export const MOUNT_DISTANCE = [
	"# agentrun-computer: mount-distance",
	"set -u",
	"LC_ALL=C",
	'say() { printf \'%s\\n\' "$1"; exit 0; }',
	// A table's address is its 32-bit words as this little-endian machine holds them: each word's bytes in reverse.
	"ipv4() { printf '%d.%d.%d.%d' \"0x${1:6:2}\" \"0x${1:4:2}\" \"0x${1:2:2}\" \"0x${1:0:2}\"; }",
	"ipv6() { local at w out=; for at in 0 8 16 24; do w=${1:at:8}; out+=${out:+:}${w:6:2}${w:4:2}:${w:2:2}${w:0:2}; done; printf '%s' \"$out\"; }",
	"found() {",
	"  local want table remote state uid h",
	"  for want in 7D32 1FA4; do",
	'    for table in "$@"; do',
	'      [ -r "$table" ] || continue',
	"      while read -r _ _ remote state _ _ _ uid _; do",
	'        [ "$state" = 01 ] && [ "$uid" = 0 ] && [ "${remote##*:}" = "$want" ] || continue',
	"        h=${remote%:*}",
	'        [ "${#h}" = 32 ] && [ "${h:0:24}" = 0000000000000000FFFF0000 ] && h=${h:24}',
	'        if [ "${#h}" = 8 ]; then ip=$(ipv4 "$h"); else ip=$(ipv6 "$h"); fi',
	"        port=$((16#$want))",
	"        return 0",
	'      done < "$table"',
	"    done",
	"  done",
	"  return 1",
	"}",
	'found "$@" || say why=no_connection',
	"times=()",
	"for _ in 1 2 3; do",
	'  if ! out=$(exec 2>&1; from=${EPOCHREALTIME/./}; exec 3<>"/dev/tcp/$ip/$port" || exit 1; to=${EPOCHREALTIME/./}; echo $((to - from))); then',
	'    case "$out" in *"timed out"*) say why=timeout ;; *refused*) say why=refused ;; *) say why=no_connection ;; esac',
	"  fi",
	'  times+=("$out")',
	"done",
	"low=${times[0]} high=${times[0]} sum=0",
	'for t in "${times[@]}"; do sum=$((sum + t)); [ "$t" -ge "$low" ] || low=$t; [ "$t" -le "$high" ] || high=$t; done',
	'say "ms=$(((sum - low - high + 500) / 1000))"',
].join("\n");

/**
 * MOUNT_DISTANCE run in a computer with an Archil mount, given up after MOUNT_DISTANCE_MS. It never fails: what kept it
 * from measuring is its `why`. Through an egress gateway the client's connections are redirected to the relay on the
 * computer's own loopback, so a connect would measure that and none is made. A computer let go before an answer (`ended`
 * fires, or its root channel finds no machine) is `ended`, whatever the connects read by then.
 */
export async function mountDistance(root: ArchilRoot, { egress, ended }: { egress?: ArchilEgress; ended?: AbortSignal } = {}): Promise<MountDistance> {
	if (egress !== undefined) return { why: "no_connection" };
	const read = async (): Promise<MountDistance> => {
		// The computer's own bound too (timeout kills at 3 s), so a connect that never answers leaves no process behind.
		const argv = ["timeout", "-s", "KILL", String(MOUNT_DISTANCE_MS / 1000), "bash", "-c", MOUNT_DISTANCE, "bash", "/proc/net/tcp", "/proc/net/tcp6"];
		const ran = await root.run(argv, { timeoutMs: MOUNT_DISTANCE_MS, ...(ended ? { signal: ended } : {}) });
		if (!ran.ok) return { why: ran.error.code === "gone" || ran.error.code === "not_found" ? "ended" : ran.error.code === "timeout" ? "timeout" : "no_connection" };
		if (ran.value.exitCode === 124 || ran.value.exitCode === 137) return { why: "timeout" };
		const ms = /^ms=(\d{1,6})$/m.exec(ran.value.output)?.[1];
		if (ms !== undefined) return { ms: Number(ms) };
		const why = /^why=(no_connection|timeout|refused)$/m.exec(ran.value.output)?.[1] as "no_connection" | "timeout" | "refused" | undefined;
		return { why: why ?? "no_connection" };
	};
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<MountDistance>((resolve) => (timer = setTimeout(resolve, MOUNT_DISTANCE_MS, { why: "timeout" })));
	let onEnded = () => {};
	const letGo = new Promise<MountDistance>((resolve) => {
		onEnded = () => resolve({ why: "ended" });
		ended?.addEventListener("abort", onEnded, { once: true });
	});
	const answer = await Promise.race([read().catch((): MountDistance => ({ why: "no_connection" })), late, letGo]).finally(() => {
		clearTimeout(timer);
		ended?.removeEventListener("abort", onEnded);
	});
	// Its release checks the folder in first, so a script that ran meanwhile found no connection.
	return "why" in answer && ended?.aborted ? { why: "ended" } : answer;
}

/** What Archil answers a mount of a folder another client holds. */
const HELD = "has an outstanding delegation";

/**
 * An egress gateway the operator runs for the archil client: with one, the helper's mount starts
 * `computerd archil-relay` and redirects root's TCP to Archil's 8100 and 32050 to it, and the relay carries each
 * connection to the gateway's lane for its port with a PROXY v2 header naming the original destination. The gateway
 * forwards only to a destination that proves, by certificate, the Archil name the client asked for.
 */
export interface ArchilEgress {
	/** The gateway's IPv4 address. */
	gateway: string;
	/** The gateway's port for the client's connections to 8100 (the mount endpoint). */
	mountLane: number;
	/** The gateway's port for the client's connections to 32050 (the file servers). */
	dataLane: number;
}

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const LANE = /^[1-9]\d{0,4}$/;
/** Archil's own ports, which the computer redirects to the relay: no lane may be one. */
const ARCHIL_PORTS = new Set([8100, 32050]);

/**
 * Reads `<IPv4 gateway>:<mount lane>:<data lane>`, such as 192.0.2.40:18100:42050, as the helper checks it: an IPv4
 * address and two different ports, neither 8100 nor 32050. Anything else throws, in words.
 */
export function archilEgressOf(text: string): ArchilEgress {
	const [gateway = "", mount = "", data = "", ...rest] = text.split(":");
	const mountLane = Number(mount);
	const dataLane = Number(data);
	const lane = (port: string, n: number) => LANE.test(port) && n <= 65535 && !ARCHIL_PORTS.has(n);
	if (rest.length > 0 || !IPV4.test(gateway) || !lane(mount, mountLane) || !lane(data, dataLane) || mountLane === dataLane) {
		throw new Error(`the Archil egress is <IPv4 gateway>:<mount lane>:<data lane>, such as 192.0.2.40:18100:42050, with two different ports, neither 8100 nor 32050; not ${JSON.stringify(text)}`);
	}
	return { gateway, mountLane, dataLane };
}

/** The helper's argv for a verb. */
function helper(verb: "share" | "mount" | "revoke" | "serve" | "checkin", mount?: ArchilMount, egress?: ArchilEgress): string[] {
	if (mount) {
		const way = egress === undefined ? [] : [`egress=${egress.gateway}:${egress.mountLane}:${egress.dataLane}`];
		if (mount.shared) return [ARCHIL_HELPER, "share", mount.disk, mount.region, mount.cwd,
			...(mount.readOnly ?? []).map(name => `readOnly=${name}`), ...(mount.hidden ?? []).map(name => `hidden=${name}`), ...(mount.alone ? ["alone"] : []), ...way];
		return [ARCHIL_HELPER, verb, mount.disk, mount.region, mount.folder, ...way];
	}
	return [ARCHIL_HELPER, verb];
}

/**
 * EXPERIMENTAL. The server's takeover of an agent's workspace on a workspace disk (a mount with view) that another client
 * holds: it lets the hold go only when Archil lists every delegation on the folder as orphaned and `boxGone` answers true
 * (this provider has no other computer recording a mount of the folder, in any state), and answers ok then; else it refuses in
 * words, and nothing was revoked. The caller's (serve's folder-takeover.ts), since the disk's control key is the server's
 * and never the computer's.
 */
export type ArchilTakeOver = (folder: { disk: string; folder: string; boxGone: () => Promise<boolean> }) => Promise<Result<void>>;

/** Another computer that records a mount of the folder, as its provider reads it now, in whatever state. */
export interface FolderHolder {
	ref: ComputerRef;
	/** Its state in words. */
	state: string;
	/** It never runs again: its provider is deleting it, or it ended or failed and its record is still there. */
	over?: "deleting" | "ended";
	/** Made after the computer that asks, by the order one request's computers are kept in (the oldest first). Its own look
	 *  finds the asking one and refuses it, so it is waited for as one being deleted is. Absent: made before, or not known. */
	younger?: boolean;
}

/** How long boxGone waits for a computer that is being deleted or was made later, and the pause between its reads. */
export const FOLDER_GONE_WAIT_MS = 20_000;
const FOLDER_GONE_EVERY_MS = 2_000;

/** A run's folder mounted by force, told once the try has ended. */
export interface ForcedMount {
	folder: string;
	/** The run's older computers still being paused, listed right before the force: from the force on none of them can
	 *  write to the folder, so what one had not saved is lost. */
	pausing: ComputerRef[];
	/** The older ones deleted first, each confirmed gone. */
	released: ComputerRef[];
	/** Whether another client held the folder right before the force: a plain mount found it held, or Archil's list says
	 *  so (ArchilForce.held). Absent when neither answered. */
	held?: boolean;
	/** Whether the force mounted the folder. */
	mounted: boolean;
}

/** What a caller hears and answers of a mount by force. */
export interface ArchilForce {
	/** Whether a client holds `folder` now, asked beside the last look at the run's computers and only while an older one
	 *  is still being paused. It decides nothing: one that fails, or is slower than HELD_READ_MS, leaves `held` unsaid. */
	held?: (folder: string, signal: AbortSignal) => Promise<boolean>;
	/** Told after each force. One that throws is ignored. */
	told: (forced: ForcedMount) => void;
}

const HELD_READ_MS = 3_000;

export interface ArchilMountOptions {
	/** Only for a caller replacing a lost shared mount. Report any background programs ended for it. */
	remount?: true;
	onNote?: ProviderNote;
	root: ArchilRoot;
	mount: ArchilMount;
	/** The computer being made, as list() reports it: among releaseOlder's kept, it is no other computer. */
	self: ComputerRef;
	/** The takeover's first step: releaseOlder of this provider for the run at the claim's epoch (janitor.ts). */
	releaseOlder: () => Promise<Result<{ released: ComputerRef[]; kept: ComputerRef[]; unproven: unknown[]; parking?: ComputerRef[] }>>;
	/** The bound of each step in the computer. */
	timeoutMs: number;
	/** The egress gateway the archil client reaches Archil through; none, and it reaches Archil as the computer's network allows. */
	egress?: ArchilEgress;
	/** A pane's folder found held: the server's takeover (ArchilTakeOver). None, and a held pane's folder is refused. */
	takeOver?: ArchilTakeOver;
	/** The computers of this provider recording a mount of the same folder (its MOUNT_LABEL), in every state, for a pane's
	 *  mount and the takeover's `boxGone`: every one but `self` keeps the folder. */
	holders?: () => Promise<Result<FolderHolder[]>>;
	/** Deletes a holder that ended or failed, before boxGone reads the holders again. None, and such a one keeps the folder. */
	deleteHolder?: (ref: ComputerRef, signal: AbortSignal) => Promise<Result<void>>;
	/** What hears of a mount by force, never of a pane's: none is forced. */
	forced?: ArchilForce;
	/** How long boxGone waits for holders that are being deleted, or made after this computer (default FOLDER_GONE_WAIT_MS). */
	goneWaitMs?: number;
	/** Whether the provider lists another server's computer holding this folder, checked before a force. */
	otherServerHoldsFolder?: () => Promise<Result<boolean>>;
	signal?: AbortSignal;
}

/**
 * The run's folder mounted at /workspace in a computer that exists and has computerd installed, before init starts: no
 * tool program runs before it. Each step runs as root through the provider's own exec, and each failure stops the next:
 *   1. preflight: the image is as the package's recipe makes it (root exec, the helper's sha256 and mode, archil's
 *      version, the tool user, no sudo);
 *   2. the takeover: every computer of the run with a lower epoch is released; one that could not be (or a higher epoch,
 *      fenced) stops here, and nothing is revoked;
 *   3. mount, with the token on fd 0; or revoke (mount --force) when the takeover released any, or the mount found the
 *      folder held by a client that no listing shows: a forced-off client's later writes are lost, which is the fence.
 *      Another computer of the run at the claim's own epoch is never forced off: while one is listed there is no
 *      revoke, and a held folder refuses in words;
 *   4. serve: the resident sync server, which holds no token.
 * The archil client and serve run in the computer's own network namespace, which reaches Archil (through the egress
 * gateway, when one is given: the helper sets the relay and its redirect); the tools' network is init's own namespace,
 * loopback alone (computerd init --own-network), so there is no firewall to set here.
 */
export async function archilMount({ root, mount, remount, onNote, self: computer, releaseOlder, timeoutMs, egress, takeOver, forced, holders, deleteHolder, goneWaitMs = FOLDER_GONE_WAIT_MS, otherServerHoldsFolder, signal }: ArchilMountOptions): Promise<Result<void>> {
	/** What the computer said, with both tokens taken out: the folder's and the view's. */
	const scrubBoth = (text: string): string => scrub(mount.viewToken ? scrub(text, mount.viewToken) : text, mount.token);
	const step = async (argv: readonly string[], what: string, stdin?: string) => {
		const ran = await root.run(argv, { timeoutMs, ...(stdin === undefined ? {} : { stdin }), ...(signal ? { signal } : {}) });
		if (!ran.ok) return failAs(ran.error, `archil ${what} in the computer could not run: ${scrubBoth(ran.error.message)}`);
		return ran;
	};
	const failed = (what: string, ran: { exitCode: number; output: string }, code: ComputerErrorCode = "refused") =>
		fail(code, `archil ${what} in the computer failed (exit ${ran.exitCode}): ${scrubBoth(ran.output)}`);

	if (mount.shared) {
		const [bad] = checkMount(mount, ["archil"]);
		if (bad) return fail("refused", bad.message);
		if (!DISK.test(mount.disk) || !REGION.test(mount.region) || !TOKEN.test(mount.token)) return fail("refused", "invalid shared disk, region or token");
	}
	const pre = await step(["sh", "-c", PREFLIGHT, "sh", ARCHIL_HELPER], "preflight");
	if (!pre.ok) return pre;
	// No FUSE device: the mount cannot happen whatever else holds, so that is the one reason given.
	if (/^fuse absent$/m.test(pre.value.output)) return fail("refused", NO_FUSE);
	const drift = preflightDrift(pre.value.output, helperSha256());
	if (pre.value.exitCode !== 0 || drift.length > 0) {
		return fail("refused", `the computer is not as the Archil image makes it: ${drift.length > 0 ? drift.join("; ") : `the preflight exited ${pre.value.exitCode}`}`);
	}
	// There is no delegation to take back. Never list, release or revoke another computer.
	if (mount.shared) {
		const args = helper("share", mount, egress);
		if (remount) args.push("restart");
		const ran = await step(args, "share", `${mount.token}\n`);
		if (!ran.ok) return ran;
		if (remount) reportEnded(ran.value.output, note => onNote?.({ computer: computer.name, note }));
		if (ran.value.exitCode !== 0) return failed("share", ran.value);
		const served = await viewAndServe();
		if (!served.ok) await root.run(helper("checkin"), { timeoutMs });
		return served;
	}
	const older = await releaseOlder();
	if (!older.ok) return failAs(older.error, `the takeover could not release the run's lower epochs, so nothing was revoked or mounted: ${older.error.message}`);
	const twinsOf = (kept: ComputerRef[]) => kept.filter((ref) => ref.id !== computer.id).map((ref) => ref.name);
	const twins = twinsOf(older.value.kept);
	// Right before any force, the run's listing is read again: a higher epoch made since (two creates of one run
	// interleaving, this one lagging) fences it, and a twin made since stops it, so nothing is revoked from either.
	const beforeForce = async (): Promise<Result<{ released: ComputerRef[]; parking?: ComputerRef[] }>> => {
		const again = await releaseOlder();
		if (!again.ok) return failAs(again.error, `the run's computers, listed again right before the force, stop it, so nothing was revoked: ${again.error.message}`);
		const late = twinsOf(again.value.kept);
		if (late.length > 0) return fail("refused", `the run has ${late.join(", ")} at this claim's same epoch, listed right before the force: a create never forces off a computer of its own epoch, so nothing was revoked`);
		if (otherServerHoldsFolder) {
			const held = await otherServerHoldsFolder();
			if (!held.ok) return failAs(held.error, `the holders of folder ${mount.folder} could not be listed, so nothing was revoked: ${scrubBoth(held.error.message)}`);
			if (held.value) return fail("refused", `the folder ${mount.folder} is held by another server, so nothing was revoked`);
		}
		return ok(again.value);
	};
	/** Whether a client holds the folder, for ForcedMount.held; undefined when that was not answered in time. */
	const heldNow = async (): Promise<boolean | undefined> => {
		if (!forced?.held) return undefined;
		const bound = AbortSignal.timeout(HELD_READ_MS);
		const until = signal ? AbortSignal.any([signal, bound]) : bound;
		const late = new Promise<undefined>((done) => until.addEventListener("abort", () => done(undefined), { once: true }));
		return Promise.race([Promise.resolve().then(() => forced.held!(mount.folder, until)).catch(() => undefined), late]);
	};
	/** The folder mounted by force, the run's computers listed again right before it, and told. `found`: a plain mount
	 *  found the folder held. */
	const byForce = async (found: boolean) => {
		const asked = !found && (older.value.parking?.length ?? 0) > 0 ? heldNow() : undefined;
		const checked = await beforeForce();
		if (!checked.ok) return checked;
		const held = found ? true : await asked;
		const ran = await step(helper("revoke", mount, egress), "revoke", `${mount.token}\n`);
		try {
			forced?.told({ folder: mount.folder, pausing: checked.value.parking ?? [], released: [...older.value.released, ...checked.value.released], ...(held === undefined ? {} : { held }), mounted: ran.ok && ran.value.exitCode === 0 });
		} catch {
			// What hears of it decides nothing of the mount.
		}
		return ran;
	};
	// An agent's workspace on a workspace disk (view) is never forced: only the server's takeover (a dead box's orphaned
	// hold, the box confirmed gone) lets a hold go.
	if (mount.view === true) {
		const took = await paneMount(mount);
		if (!took.ok) return took;
		return viewAndServe();
	}
	// An older computer still being paused is left in place, and its hold is forced off like a released one's: it is frozen,
	// and whatever it writes if it wakes is refused, also once the newer one has let the folder go. That is the client's
	// own doing (ARCHIL_VERSION), measured on a real disk, not this package's.
	const force = twins.length === 0 && (older.value.released.length > 0 || older.value.unproven.length > 0 || (older.value.parking?.length ?? 0) > 0);
	let verb: "mount" | "revoke" = force ? "revoke" : "mount";
	let took = force ? await byForce(false) : await step(helper(verb, mount, egress), verb, `${mount.token}\n`);
	if (!took.ok) return took;
	if (verb === "mount" && took.value.exitCode !== 0 && took.value.output.includes(HELD) && twins.length > 0) {
		return fail("refused", `the run's folder is held, and the run has ${twins.join(", ")} at this claim's same epoch: a create never forces off a computer of its own epoch, so nothing was revoked; release that computer, or attach to it`);
	}
	if (verb === "mount" && took.value.exitCode !== 0 && took.value.output.includes(HELD)) {
		verb = "revoke";
		took = await byForce(true);
		if (!took.ok) return took;
	}
	if (took.value.exitCode !== 0) return failed(verb, took.value);
	return viewAndServe();

	/** A pane's folder on a workspace disk: mounted plainly, once this provider has no other computer that records it; found
	 *  held, taken over by the server (takeOver) and mounted once more. The provider is asked before the first mount,
	 *  whatever Archil lists: every other computer that records the folder keeps it. */
	async function paneMount(mount: FolderMount): Promise<Result<void>> {
		let standing = "";
		// Every state is asked for: a computer still starting or being deleted holds the folder like a running one. One that
		// ended or failed is deleted first, so its record never keeps the folder; one being deleted is waited for. So is one
		// made after this computer: of two that start at once and see each other, the older one waits, the younger is refused.
		const boxGone = async (): Promise<boolean> => {
			if (holders === undefined) return false;
			const until = Date.now() + goneWaitMs;
			const refused = new Map<string, string>();
			for (;;) {
				const listed = await holders();
				if (!listed.ok) {
					standing = `; the computers that record it could not be read: ${scrubBoth(listed.error.message)}`;
					return false;
				}
				const others = listed.value.filter(({ ref }) => ref.id !== computer.id);
				standing = others.length === 0 ? "" : `; ${others.map(({ ref, state, over }) => `${ref.name} (${ref.id}) reads ${state}${over === "ended" && refused.has(ref.id) ? `, and its delete failed: ${refused.get(ref.id)}` : ""}`).join("; ")}`;
				if (others.length === 0) return true;
				if (others.some(({ over, younger }) => over === undefined && younger !== true)) return false;
				const ended = others.filter(({ over }) => over === "ended");
				if (ended.some(({ ref }) => refused.has(ref.id))) return false;
				if (ended.length > 0 && deleteHolder === undefined) return false;
				const left = until - Date.now();
				if (left <= 0 || signal?.aborted) return false;
				if (ended.length === 0) {
					await new Promise((next) => setTimeout(next, Math.min(FOLDER_GONE_EVERY_MS, left)));
					continue;
				}
				const bound = AbortSignal.timeout(left);
				await Promise.all(ended.map(async ({ ref }) => {
					const deleted = await deleteHolder!(ref, signal ? AbortSignal.any([signal, bound]) : bound);
					refused.set(ref.id, deleted.ok ? "it is still there" : scrubBoth(deleted.error.message));
				}));
			}
		};
		if (holders !== undefined && !(await boxGone())) return fail("refused", `another computer may still be using this terminal's folder, so this one was not started and no file was changed: end the other terminal or run, or wait until it has ended, then start again (folder ${mount.folder}${standing})`);
		const first = await step(helper("mount", mount, egress), "mount", `${mount.token}\n`);
		if (!first.ok) return first;
		if (first.value.exitCode === 0) return ok(undefined);
		if (!first.value.output.includes(HELD)) return failed("mount", first.value);
		if (twins.length > 0) return fail("refused", `the pane's folder ${mount.folder} is held, and the run has ${twins.join(", ")} at this claim's same epoch: release that computer, or attach to it`);
		if (takeOver === undefined) return fail("refused", `the pane's folder ${mount.folder} is held by another client, and nothing here may take it over`);
		const taken = await takeOver({ disk: mount.disk, folder: mount.folder, boxGone });
		if (!taken.ok) return failAs(taken.error, `the pane's folder ${mount.folder} is held, and it was not taken over, so nothing is mounted: ${scrubBoth(taken.error.message)}${standing}`);
		const again = await step(helper("mount", mount, egress), "mount", `${mount.token}\n`);
		if (!again.ok) return again;
		return again.value.exitCode === 0 ? ok(undefined) : failed("mount", again.value);
	}

	/** The shared folders read-only at /ws where the mount asks for it, then the resident serve. */
	async function viewAndServe(): Promise<Result<void>> {
		if (mount.view === true) {
			const viewed = await step(["sh", "-c", VIEW, "sh", mount.disk, mount.region, WORKSPACE_VIEW, VIEW_AT, ARCHIL_CLIENT], "view", `${mount.viewToken ?? ""}\n`);
			if (!viewed.ok) return viewed;
			if (viewed.value.exitCode !== 0) return failed("view", viewed.value);
		}
		const served = await step(helper("serve"), "serve");
		if (!served.ok) return served;
		if (served.value.exitCode !== 0) return failed("serve", served.value);
		return ok(undefined);
	}
}

/** Read through the same daemon that tried to save. Only a complete table showing
 *  no mount, or ENOTCONN from the directory itself, establishes a lost mount. */
async function missingMount(client: ComputerClient, signal: AbortSignal): Promise<boolean> {
	const table = await client.call("files.read", { path: "/proc/self/mounts" }, { signal });
	if (signal.aborted || !table.ok || !table.value.eof) return false;
	// proc files advertise size zero, so even a full chunk can say eof.
	const bytes = Buffer.from(table.value.data, "base64");
	if (bytes.length >= MAX_CHUNK_BYTES) return false;
	const mounts = bytes.toString("utf8");
	const absent = !archilReadBack({ mounts, epoch: undefined, served: false }) && mounts.split("\n").some(row => row.split(" ")[1] === "/");
	const folder = await client.call("files.stat", { path: WORKSPACE }, { signal });
	if (signal.aborted) return false;
	return absent || (!folder.ok && folder.error.code === "invalid" && /transport endpoint is not connected$/i.test(folder.error.message));
}

/** An Archil computer's sync, for syncingClient: computerd's mount.sync, which asks the resident serve to sync. `failed`: told
 *  the code of each one that failed. */
export function archilSync(client: ComputerClient, failed?: (code: ComputerErrorCode) => void, watch?: MountWatch): () => Promise<Result<void>> {
	const once = async (): Promise<Result<void>> => {
		try {
			const synced = await client.call("mount.sync", {});
			if (!synced.ok) return fail(synced.error.code, synced.error.message);
			if (synced.value.exitCode !== 0) return fail("refused", `archil sync exited ${synced.value.exitCode}`);
			return ok(undefined);
		} catch (error) {
			return fail("refused", `archil sync could not be asked: ${error instanceof Error ? error.message : String(error)}`);
		}
	};
	return async () => {
		const synced = await once();
		if (!synced.ok) {
			// A teller that throws is never the save's failure, nor its call's.
			try {
				failed?.(synced.error.code);
			} catch {}
		}
		// The changing call may mask a failed save. Once the mount disappears,
		// the sync server removes its socket, so later saves can return not_found.
		if (watch && (synced.ok || synced.error.code === "refused" || synced.error.code === "not_found")) {
			try {
				await watch(synced.ok ? undefined : signal => missingMount(client, signal));
			} catch {
				// An unanswered check says nothing about the mount.
			}
		}
		return synced;
	};
}

/** What asked a sync of syncingClient's: the first call that asked it (`why`, its computerd method), and how many calls
 *  its answer is shared by (`calls`: more than one where calls during the sync before it were coalesced into it).
 *  `starts`: every one of them started a program, so a save after each is still to come. */
export type SyncAsked = { readonly why: DaemonMethod; readonly calls: number; readonly starts?: true };

/** Whether `method` failed to save what it wrote, where the sync after it left the files `unsaved`: a write or a move onto
 *  one of them. Where the path can't be told from theirs (outside the folder, a folder with links, a pushed archive), it is
 *  one the same sync refused. Any other call's own work landed. */
function wroteUnsaved(method: DaemonMethod, params: unknown, unsaved: NonNullable<ComputerError["unsaved"]>): boolean {
	if (method === "tar.push.end") return unsaved.found === true;
	if (method !== "files.write" && method !== "files.move") return false;
	const { path, to } = params as { path?: string; to?: string };
	const at = posix.normalize((method === "files.move" ? to : path) ?? "").replace(/\/+$/, "");
	const rel = at.startsWith(`${WORKSPACE}/`) ? at.slice(WORKSPACE.length + 1) : undefined;
	if (rel !== undefined && (unsaved.left?.(rel) || unsaved.paths.some((one) => one === rel || one.startsWith(`${rel}/`)))) return true;
	// A folder over a cap: any other path in it is saved.
	if (rel !== undefined && unsaved.left !== undefined && unsaved.links !== true) return false;
	return unsaved.found === true && (rel === undefined || unsaved.links === true);
}

/** The computerd calls that may change the folder: each syncs before it answers. */
const MUTATING = new Set<DaemonMethod>(["files.write", "files.move", "files.remove", "files.mkdir", "tar.push.begin", "tar.push.end", "exec.run", "process.start", "process.write", "process.signal", "process.wait"]);

/** The calls that see a program ended: what a run that is stopping makes of its programs, after a signal. */
const ENDING = new Set<DaemonMethod>(["process.wait", "process.read"]);

/**
 * A computerd client whose every call that may change the folder (files.write, move, remove and mkdir; tar.push.begin,
 * which makes the destination and the folders above it, so a push never ended leaves none unsynced; tar.push.end, and
 * a tar.push.write that failed, which ends the push with no tar.push.end once its extraction stops; exec.run;
 * process.start, which makes its log and the folders above it; process.write and signal; a process seen
 * ended, by process.wait or a process.read that says so) syncs before it answers, through `sync` (an Archil computer's
 * archilSync, a synced folder's delta), coalesced: a call during a sync in flight waits for it, then shares one more. A failed sync fails the call in words; a call that
 * failed still syncs, and answers its own error (one the client timed out with no answer from the daemon does so at
 * once, not waiting for the sync, which rides the same transport; a timeout the daemon answered waits). A caller whose signal fires stops waiting, answered "aborted" in words
 * (or its own error), while the shared sync goes on for every other caller. A tar.push.begin answered with such an error
 * instead of its id first ends the push it began, so no push slot is held by a push its caller cannot name. Each sync is
 * told what asked it (SyncAsked), for its step mark alone. `stopping` fires once the run is stopping: from then a call
 * that sees a program end (ENDING), one already waiting included, answers its own answer without waiting for the sync,
 * which still goes on. Its caller makes a last copy of the folder after its programs have ended, and says when
 * that one did not land. A sync that left only files refused until they change (ComputerError.unsaved) fails no call but
 * the one that wrote such a file (wroteUnsaved): any other answers its own value, with the sync's words as its `note`.
 * A process.signal never waits for the sync it asks for, so a program is stopped at once: a failed one is told by `sync` alone.
 * A call asked with `keepAnswer` that the sync fails keeps its own answer on the error (ComputerError.answer). Once a
 * call's `saveFailed` fires, it answers as the computer did: it asks for no sync, and one already waiting waits no more
 * (the sync goes on).
 */
export function syncingClient(client: ComputerClient, once: (asked?: SyncAsked) => Promise<Result<void>>, stopping?: AbortSignal): ComputerClient {
	// At most one sync in flight, and at most one follower shared by every call that comes during it. The hand-over from a
	// run to its follower happens in one step, inside the run's own settling, so no call can land between them.
	let running: Promise<Result<void>> | undefined;
	let follower: { promise: Promise<Result<void>>; resolve: (run: Promise<Result<void>>) => void; why: DaemonMethod; calls: number; starts: boolean } | undefined;
	const start = (asked: SyncAsked): Promise<Result<void>> => {
		const now = once(asked)
			.catch((error: unknown) => fail("refused", `the run's folder's sync could not be asked: ${error instanceof Error ? error.message : String(error)}`))
			.then((result) => {
				const next = follower;
				follower = undefined;
				running = next === undefined ? undefined : start({ why: next.why, calls: next.calls, ...(next.starts ? { starts: true } : {}) });
				if (next !== undefined && running !== undefined) next.resolve(running);
				return result;
			});
		running = now;
		return now;
	};
	const sync = (why: DaemonMethod): Promise<Result<void>> => {
		if (running === undefined) return start({ why, calls: 1, ...(why === "process.start" ? { starts: true } : {}) });
		if (follower === undefined) {
			let resolve: (run: Promise<Result<void>>) => void = () => {};
			const promise = new Promise<Result<void>>((settle) => {
				resolve = settle;
			});
			follower = { promise, resolve, why, calls: 0, starts: true };
		}
		follower.calls += 1;
		if (why !== "process.start") follower.starts = false;
		return follower.promise;
	};
	return {
		async call<M extends DaemonMethod>(method: M, params: DaemonMethods[M]["params"], options?: { signal?: AbortSignal; keepAnswer?: true; saveFailed?: AbortSignal }) {
			const result = await client.call(method, params, options);
			const ended = method === "process.read" && result.ok && (result.value as DaemonMethods["process.read"]["result"]).exited;
			// A push write that failed has ended the push (the daemon drops it once its extraction stops): no tar.push.end
			// will come to sync what it wrote before.
			const pushEnded = method === "tar.push.write" && !result.ok;
			const saveFailed = options?.saveFailed;
			if (saveFailed?.aborted || (!MUTATING.has(method) && !ended && !pushEnded)) return result;
			// A read that says the program ended holds the last of its output: told now to a caller that asks (serve's
			// LandedOptions), whose own answer waits for the sync.
			if (ended) void (async () => (options as { landed?: (answer: Result<unknown>, sinceMs: number) => void } | undefined)?.landed?.(result, 0))().catch(() => undefined);
			// The sync is shared and goes on whatever this caller does; a caller whose signal fires stops waiting for it.
			const shared = sync(method);
			// A signal waits for no save: a program is stopped at once, and what it wrote is saved when its end is seen, or last.
			if (method === "process.signal") return result;
			const signal = options?.signal;
			// A push begun whose caller gets an error instead of its id could never be ended, and would hold one of the
			// connection's push slots for good: it is ended here, by its id, on the client beneath (no sync of its own), with
			// no signal, since the caller's may already have fired. Its end's own result changes nothing the caller is told.
			const beganPush = method === "tar.push.begin" && result.ok ? (result.value as DaemonMethods["tar.push.begin"]["result"]).id : undefined;
			const endBegun = async () => {
				if (beganPush !== undefined) await client.call("tar.push.end", { id: beganPush }).catch(() => undefined);
			};
			const stopped = async (): Promise<Result<never>> => {
				await endBegun();
				return fail("aborted", `${method} ran, but its caller stopped waiting for the sync that makes the run's folder durable; the sync goes on`);
			};
			if (signal?.aborted) return result.ok ? stopped() : result;
			// A call the client gave up on at its own timeoutMs got no answer over the transport, and a sync rides that same
			// transport: the caller gets its timeout now, and the sync it asked for goes on for the others. A timeout the
			// daemon answered came over a live transport, after the call may have run in part: that one waits for the sync.
			if (!result.ok && unanswered(result.error)) return result;
			const ending = ENDING.has(method) ? stopping : undefined;
			if (ending?.aborted) return result;
			const synced = signal === undefined && ending === undefined && saveFailed === undefined ? await shared : await new Promise<Result<void> | "stopped" | "unwaited">((resolve) => {
				const onAbort = () => resolve("stopped");
				const unwait = () => resolve("unwaited");
				signal?.addEventListener("abort", onAbort, { once: true });
				ending?.addEventListener("abort", unwait, { once: true });
				saveFailed?.addEventListener("abort", unwait, { once: true });
				shared.then((value) => {
					signal?.removeEventListener("abort", onAbort);
					ending?.removeEventListener("abort", unwait);
					saveFailed?.removeEventListener("abort", unwait);
					resolve(value);
				});
			});
			if (synced === "unwaited") return result;
			if (synced === "stopped") return result.ok ? stopped() : result;
			if (!result.ok || synced.ok) return result;
			const { unsaved } = synced.error;
			if (unsaved !== undefined && !wroteUnsaved(method, params, unsaved)) {
				const own = noteOf(result.value);
				return { ok: true, value: { ...result.value, note: own === undefined ? synced.error.message : `${own}; ${synced.error.message}` } };
			}
			await endBegun();
			const { unlanded } = synced.error;
			const failed = fail(synced.error.code, `${method} ran, but the run's folder could not be made durable: ${synced.error.message}${beganPush === undefined ? "" : "; the push it began is ended"}`);
			// An accessor, so that a print of the error here does not show the output.
			const { value: answer } = result;
			return options?.keepAnswer && !failed.ok ? { ok: false, error: { ...failed.error, unlanded: unlanded ?? [synced.error.message], get answer() { return answer; } } } : failed;
		},
		close: () => client.close(),
		brought: () => client.brought?.(),
	};
}

/**
 * The label an Archil computer carries its mount in: kind, disk, region and the folder's agent as JSON, never the token.
 * A run folder's run is the computer's agentrun.run label (check holds them equal), so the label does not repeat it, and
 * its label is as an earlier build wrote it; an agent's workspace adds `place: "workspace"`, so it reads back as itself.
 */
export function archilLabels(mount: ArchilMount): Record<string, string> {
	if (mount.shared) return { [MOUNT_LABEL]: JSON.stringify(sharedSource(mount)) };
	const folder = FOLDER.exec(mount.folder);
	const place = folder !== null && folder[2] === undefined ? { place: "workspace" } : {};
	// `view`: the disk's shared folders at /ws too (an agent's workspace on its workspace's disk).
	return { [MOUNT_LABEL]: JSON.stringify({ kind: "archil", disk: mount.disk, region: mount.region, agent: folder?.[1] ?? "", ...place, ...(mount.view === true ? { view: true } : {}) }) };
}

/**
 * The mount a computer's labels record: a synced folder (SYNC_LABELS), or an Archil mount, its folder from the
 * agent and agentrun.run; undefined when there is none, or it is not one.
 */
export function recordedMount(labels: Record<string, string> | undefined): RecordedSource | undefined {
	const text = labels?.[MOUNT_LABEL];
	if (text === undefined) return undefined;
	try {
		const parsed = (JSON.parse(text) ?? {}) as Record<string, unknown>;
		const { kind, disk, region, agent, place: written, view, ...rest } = parsed;
		if ("shared" in parsed) {
			if (kind !== "archil" || parsed.shared !== true || typeof disk !== "string" || !DISK.test(disk) || typeof region !== "string" || !REGION.test(region)) return undefined;
			if (runProblem(labels?.[RUN_LABEL]) || !epochOf(labels).ok || checkMount({ ...parsed, token: "unused" }, ["archil"]).length) return undefined;
			if ("token" in parsed) return undefined;
			return sharedSource(parsed as SharedDisk);
		}
		if (kind === "sync") return disk === undefined && region === undefined && agent === undefined && !("place" in parsed) && Object.keys(rest).length === 0 ? { kind } : undefined;
		// An earlier build's label has no place: a run folder's. A place written is "run" or "workspace", nothing else.
		const place = "place" in parsed ? written : "run";
		const run = labels?.[RUN_LABEL];
		if (place !== "run" && place !== "workspace") return undefined;
		// A view is an agent's workspace's alone, and is written only as true.
		if (view !== undefined && (view !== true || place !== "workspace")) return undefined;
		const folder = folderAt(String(agent), String(run), place);
		if (kind !== "archil" || typeof disk !== "string" || typeof region !== "string" || typeof agent !== "string" || typeof run !== "string" || Object.keys(rest).length > 0 || !FOLDER.test(folder)) return undefined;
		return { kind, disk, region, folder, ...(view === true ? { view: true } : {}) };
	} catch {
		return undefined;
	}
}

/** A single disk root and exactly the protected top-level directories recorded for this computer.
 * The client may print either disk or disk:/ and append the region. A folder is never a disk root. One mounted alone
 * is the one mount under /workspace, at its own path, from that folder of the disk. */
function sharedTable(rows: string[][], mount: SharedDisk): boolean {
	const wanted = new Map<string, "disk" | "bind" | "cover">([[mount.alone ? `${WORKSPACE}/${mount.cwd}` : WORKSPACE, "disk"]]);
	const roots = mount.alone ? [`${mount.disk}:/${mount.cwd}`] : ["", ":", ":/"].map(suffix => mount.disk + suffix);
	for (const name of mount.alone ? [] : ["repos", ...mount.readOnly ?? []]) wanted.set(`${WORKSPACE}/${name}`, "bind");
	for (const name of mount.hidden ?? []) wanted.set(`${WORKSPACE}/${name}`, "cover");
	for (const [source, path = "", type, options = ""] of rows) {
		if (path !== WORKSPACE && !path.startsWith(WORKSPACE + "/")) continue;
		const kind = wanted.get(path);
		const flags = options.split(",");
		if (!kind || !flags.includes("nosuid") || !flags.includes("nodev") || !flags.includes(kind === "disk" ? "rw" : "ro")) return false;
		if (kind === "cover") {
			if (source !== "agentrun-hidden" || type !== "tmpfs" || !flags.includes("mode=700")) return false;
		} else if (type !== "fuse.archil" || !roots.some(root => source === root || source === `${root}[${mount.region}]`)) return false;
		wanted.delete(path);
	}
	return wanted.size === 0;
}

/** Read through computerd as the tool user, also on a re-opened connection. Keep the checks outside
 * syncingClient so even a failed sync or nonzero command cannot mask a disappearing mount. */
export function sharedCommands(client: ComputerClient, mount: SharedDisk, timeoutMs = 30_000): ComputerClient {
	const unknown = "It is not known whether the shared disk is mounted.";
	async function mounted(stop?: AbortSignal): Promise<Result<boolean>> {
		const signal = bounded(timeoutMs, stop);
		if (stop?.aborted) return fail("aborted", unknown);
		const pending = client.call("files.read", { path: "/proc/self/mounts" }, { signal }).catch(() => fail("refused", "The mount table could not be read."));
		const read = await untilAborted(pending, [signal]);
		if (!read || signal.aborted) return fail(stop?.aborted ? "aborted" : "timeout", unknown);
		if (!read.ok) return failAs(read.error, `${unknown} ${read.error.message}`, read.error.code === "stale" ? "refused" : read.error.code);
		if (!read.value.eof) return fail("limit", "The mount table was incomplete.");
		return ok(sharedTable(Buffer.from(read.value.data, "base64").toString().split("\n").map(line => line.split(" ")), mount));
	}
	return {
		async call<M extends DaemonMethod>(method: M, params: DaemonMethods[M]["params"], options?: Parameters<ComputerClient["call"]>[2]) {
			const start = method === "exec.run" || method === "process.start";
			if (method.startsWith("files.") || method.startsWith("tar.")) {
				const answer = await client.call(method, params, options);
				if (answer.ok) return answer;
				const check = await mounted(options?.signal);
				if (!check.ok) return check;
				return check.value ? answer : fail("stale", "The shared disk is not mounted on this computer.");
			}
			if (!start && !ENDING.has(method)) return client.call(method, params, options);
			if (start) {
				const before = await mounted(options?.signal);
				if (!before.ok) return failAs(before.error, `${before.error.message} The command did not start.`);
				if (!before.value) return fail("stale", "The folder is not mounted on this computer. The command did not start.");
			}
			const request = start && !("cwd" in params && params.cwd) ? { ...params, cwd: `${WORKSPACE}/${mount.cwd}` } : params;
			const answer = await client.call(method, request, options);
			if (answer.ok) {
				if (method === "process.start") return answer;
				if (method === "process.read" && !(answer.value as DaemonMethods["process.read"]["result"]).exited) return answer;
				if (method === "process.wait" && (answer.value as DaemonMethods["process.wait"]["result"]).running) return answer;
			}
			// Even a cancelled command may have written files. Give its final read its own bound.
			const stopped = options?.signal?.aborted || (!answer.ok && (answer.error.code === "aborted" || answer.error.code === "timeout"));
			const after = await mounted(stopped ? undefined : options?.signal);
			if (!after.ok) return failAs(after.error, `${unknown} What the command wrote last may be missing.`);
			if (!after.value) return fail("stale", "The folder is no longer mounted. What the command wrote last may be missing.");
			return answer;
		},
		close: () => client.close(),
		brought: () => client.brought?.(),
	};
}

/**
 * What is mounted at /workspace, read back from the computer's mount table (`mounts`, its /proc/self/mounts): an Archil
 * mount (fuse.archil, source `<disk>:/<folder>`, with `[<region>]` when the client shows it, else the recorded region)
 * under `epoch`, the computer's agentrun.epoch label, exclusive when the resident serve answered (`served`); anything
 * else at /workspace in words; undefined when nothing is mounted there.
 */
export function archilReadBack({ mounts, epoch, served, recorded }: { mounts: string; epoch: number | undefined; served: boolean; recorded?: ArchilSource }): MountReadBack | undefined {
	const unescape = (field: string) => field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
	const rows = mounts.split("\n").map((line) => line.split(" ").map(unescape));
	const at = rows.filter(([, mountpoint]) => mountpoint === (recorded?.shared && recorded.alone ? `${WORKSPACE}/${recorded.cwd}` : WORKSPACE)).at(-1);
	if (at === undefined) return undefined;
	const [source = "", , type = ""] = at;
	if (type !== "fuse.archil") return { other: `a ${type} mount of ${source} at ${WORKSPACE}, not an Archil mount` };
	if (recorded?.shared) {
		if (!sharedTable(rows, recorded)) return { other: "the shared Archil disk or its protections are missing" };
		return readBackOf({ ...recorded, token: "" }, epoch);
	}
	if (/:\/(?:\[[a-z0-9-]+\])?$/.test(source)) return { other: "an Archil disk root without a shared mount label" };
	const parsed = /^(.+?):\/(.+?)(?:\[([a-z0-9-]+)\])?$/.exec(source);
	if (parsed === null) return { other: `an Archil mount at ${WORKSPACE} whose source ${source} is not <disk>:/<folder>` };
	const [, disk = "", folder = "", shown] = parsed;
	const region = shown ?? recorded?.region;
	if (region === undefined) return { other: `an Archil mount of ${disk}:/${folder} whose region neither the mount table nor a label shows` };
	const read = readBackOf({ kind: "archil", disk, region, folder, token: "" }, epoch);
	if (!("kind" in read) || read.kind !== "archil" || read.shared) return read;
	// The view at /ws: VIEW's finished tmpfs, its client on this disk, and nothing mounted under it but this disk's shared
	// folders, read-only. An earlier build's view (the whole disk at /ws) is none.
	const rootOf = (source: string) => source.replace(/\[[a-z0-9-]+\]$/, "").replace(/:\/?$/, "");
	const readOnly = (options: string) => options.split(",").includes("ro");
	const top = rows.filter(([, mountpoint]) => mountpoint === WORKSPACE_VIEW).at(-1);
	const view = top !== undefined && top[0] === VIEW_SOURCE && top[2] === "tmpfs" && readOnly(top[3] ?? "") &&
		rows.some(([source = "", mountpoint, fstype]) => mountpoint === VIEW_AT && fstype === "fuse.archil" && rootOf(source) === disk) &&
		rows.filter(([, mountpoint = ""]) => mountpoint.startsWith(`${WORKSPACE_VIEW}/`)).every(([source = "", mountpoint = "", fstype, options = ""]) =>
			VIEW_FOLDERS.includes(mountpoint.slice(WORKSPACE_VIEW.length + 1)) && fstype === "fuse.archil" && rootOf(source) === disk && readOnly(options));
	return { ...read, exclusive: served, ...(view ? { view: true } : {}) };
}

/**
 * Every process of the tool user ended, as root through the provider's own exec: [uid]. computerd's init runs as that user
 * and goes with the rest, so nothing here tells one program from another, and the computer answers no connection after
 * it: only for a computer about to be deleted. One kill goes to all of them at once, sent as that user (kill -1), and
 * the kernel gives it to one being started too. It is sent again until a look finds none left: exit 0. Some left after 50
 * looks (about 5 s) exits 4, a look that does not even find root's own shell exits 3, and a kill that could not be sent as
 * that user (setpriv, util-linux: the box image has it) exits 5.
 */
export const END_PROGRAMS = [
	"# agentrun-computer: end-programs",
	"set -u",
	"PATH=/usr/sbin:/usr/bin:/sbin:/bin",
	'[ "$(id -u)" = 0 ] || { echo "run it as root" >&2; exit 2; }',
	`left() { cat /proc/[0-9]*/status 2>/dev/null | awk -v uid="$1" '$1 == "State:" { state = $2 } $1 == "Pid:" { pid = $2 } $1 == "Uid:" && $2 == uid && state != "Z" && state != "X" { print pid }'; }`,
	'[ -n "$(left 0)" ] || { echo "cannot read the process list" >&2; exit 3; }',
	"looks=0",
	"while :; do",
	// It goes out only from a process that reads itself as that user, never root. The shell that sends it is spared, so it
	// can say that it was sent; with none left, kill itself fails.
	`	[ "$(setpriv --reuid="$1" --regid="$1" --clear-groups -- sh -c '[ "$(id -u)" = "$0" ] && [ "$0" -gt 0 ] || exit; kill -KILL -1 2>/dev/null; echo sent' "$1" 2>/dev/null)" = sent ] || { echo "cannot end the programs of uid $1 as that user" >&2; exit 5; }`,
	'	pids=$(left "$1")',
	'	[ -n "$pids" ] || exit 0',
	"	looks=$((looks + 1))",
	'	[ "$looks" -le 50 ] || { echo "still running:" $pids >&2; exit 4; }',
	"	sleep 0.1",
	"done",
].join("\n");

/** END_PROGRAMS run in a computer with an Archil mount: ok once no process of the tool user runs there. */
export async function endPrograms(root: ArchilRoot, { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal }): Promise<Result<void>> {
	const ran = await root.run(["sh", "-c", END_PROGRAMS, "sh", String(ARCHIL_TOOL_UID)], { timeoutMs, ...(signal ? { signal } : {}) });
	if (!ran.ok) return ran;
	return ran.value.exitCode === 0 ? ok(undefined) : fail("vendor", `its programs were not all ended (exit ${ran.value.exitCode}): ${withoutTokens(ran.value.output)}`);
}

/** What Archil answers a checkin by a client that holds no delegation there: EROFS (30), measured on 0.10.1. */
const CHECKED_IN = /'checkin' operation failed .*Unexpected error \(30\)/;

/**
 * The folder let go at release: a final sync through computerd (when the computer still answers; as root where its
 * programs were ended, computerd among them: `programsEnded`), then checkin as root,
 * which takes serve's socket away first. Nothing mounted (the helper's exit 3), or a hold already forced off, is let go
 * already. A failed final sync is said, since writes after the last sync may be lost, and checkin still runs; the caller
 * deletes the computer whatever this answers. For shared disks a caller parking the computer passes onNote to hear
 * when programs ended, and leaves the computer awake if the helper failed.
 */
export async function archilRelease({ root, client, shared, programsEnded, timeoutMs, signal, onNote, onSync }: { onSync?: (failure?: ComputerErrorCode) => void; shared?: true; onNote?: (note: string) => void; root: ArchilRoot; client: ComputerClient | undefined; programsEnded?: true; timeoutMs: number; signal?: AbortSignal }): Promise<Result<void>> {
	// Shared disks must let programs finish writing before the helper's final sync.
	if (shared) {
		const ended = await root.run([...helper("checkin"), "end"], { timeoutMs, ...(signal ? { signal } : {}) });
		if (!ended.ok) return failAs(ended.error, withoutTokens(ended.error.message));
		const { exitCode } = ended.value;
		const output = reportEnded(ended.value.output, onNote);
		if (exitCode === 0) onSync?.();
		return exitCode === 0 || exitCode === 3 ? ok(undefined) : fail("refused", `shared disk release failed (exit ${exitCode}): ${withoutTokens(output)}`);
	}
	let syncWords: string | undefined;
	const synced = programsEnded
		? await root.run([ARCHIL_CLIENT, "sync", WORKSPACE], { timeoutMs, ...(signal ? { signal } : {}) })
		: await client?.call("mount.sync", {}, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
	if (synced !== undefined) {
		if (!synced.ok) syncWords = withoutTokens(synced.error.message);
		else if (synced.value.exitCode !== 0) syncWords = `archil sync exited ${synced.value.exitCode}`;
		onSync?.(!synced.ok ? synced.error.code : syncWords ? "refused" : undefined);
	}
	const checkin = await root.run(helper("checkin"), { timeoutMs, ...(signal ? { signal } : {}) });
	const checkinWords = !checkin.ok
		? `checkin could not run: ${withoutTokens(checkin.error.message)}`
		: checkin.value.exitCode === 0 || checkin.value.exitCode === 3 || (checkin.value.exitCode === 1 && CHECKED_IN.test(checkin.value.output))
			? undefined
			: `checkin failed (exit ${checkin.value.exitCode}): ${withoutTokens(checkin.value.output)}`;
	if (syncWords === undefined && checkinWords === undefined) return ok(undefined);
	const words = [syncWords === undefined ? undefined : `the final sync failed (${syncWords}), so writes since the last sync may be lost`, checkinWords].filter(Boolean);
	return fail(checkin.ok ? "refused" : checkin.error.code, `the run's folder was not let go cleanly: ${words.join("; ")}`);
}

/** A mount a computer records (a label, a tag), and what it must read back as under its epoch label. */
export interface RecordedFolder {
	/** The source as recorded; none when what is recorded is not a mount this provider makes. */
	mount?: RecordedSource;
	/** The computer's agentrun.epoch label, when it reads as one. */
	epoch?: number;
	/** What the mount must read back as: readBackOf under the label's epoch, or a mount in words. */
	expected: MountReadBack;
}

/**
 * The mount a computer records, from what its provider read of it (`recorded`: the mount, and words when what is
 * recorded is not one this provider makes, or not under the label's epoch; undefined for none at all), under the epoch
 * of its `labels`.
 */
export function recordedFolder(labels: Record<string, string> | undefined, recorded: { mount?: RecordedSource; other?: string } | undefined): RecordedFolder | undefined {
	if (recorded === undefined) return undefined;
	const read = epochOf(labels);
	const epoch = read.ok ? { epoch: read.value } : {};
	const mount = recorded.mount === undefined ? {} : { mount: recorded.mount };
	if (recorded.other !== undefined || recorded.mount === undefined) return { ...mount, ...epoch, expected: { other: recorded.other ?? "a mount this provider never makes" } };
	return { mount: recorded.mount, ...epoch, expected: readBackOf(recorded.mount.kind === "sync" ? recorded.mount : { ...recorded.mount, token: "" }, epoch.epoch) };
}

/** A mount read-back in words; `hold`, given, says an Archil mount's hold in place of whether it is exclusive. */
export function mountWords(mount: MountReadBack, hold?: string): string {
	if ("other" in mount) return mount.other;
	if (mount.kind === "bind") return `a bind of ${mount.path}`;
	if (mount.kind === "sync") return `a synced folder, epoch ${mount.epoch}`;
	if (mount.shared) return `shared archil ${mount.disk} in ${mount.region}, cwd ${mount.cwd}${mount.alone ? " alone" : ""}, hidden ${JSON.stringify(mount.hidden ?? [])}, read-only ${JSON.stringify(mount.readOnly ?? [])}, epoch ${mount.epoch}`;
	return `archil ${mount.disk}:/${mount.folder} in ${mount.region}, ${hold ?? (mount.exclusive ? "exclusive" : "not exclusive")}${mount.view === true ? `, the shared folders read-only at ${WORKSPACE_VIEW}` : ""}, epoch ${mount.epoch}`;
}

/** Whether two read-backs of a mount are the same mount. */
function sameMount(read: MountReadBack, expected: MountReadBack): boolean {
	if ("other" in read || "other" in expected || read.kind !== expected.kind) return false;
	if (read.kind === "bind") return expected.kind === "bind" && read.path === expected.path;
	if (read.kind === "sync") return expected.kind === "sync" && read.epoch === expected.epoch;
	return (
		expected.kind === "archil" &&
		read.shared === expected.shared &&
		(!read.shared || (expected.shared === true && read.cwd === expected.cwd && read.alone === expected.alone && JSON.stringify(read.hidden) === JSON.stringify(expected.hidden) && JSON.stringify(read.readOnly) === JSON.stringify(expected.readOnly))) &&
		read.disk === expected.disk &&
		read.region === expected.region &&
		read.folder === expected.folder &&
		read.exclusive === expected.exclusive &&
		(read.view === true) === (expected.view === true) &&
		read.epoch === expected.epoch
	);
}

/** How the mount read back from inside (undefined: nothing at /workspace) differs from the one expected, in words. */
export function mountDrift(expected: MountReadBack, read: MountReadBack | undefined): string[] {
	if ("other" in expected) return [`mount: ${expected.other}`];
	if (read === undefined) return [`mount: declared ${mountWords(expected)}, yet nothing is mounted at ${WORKSPACE}`];
	return sameMount(read, expected) ? [] : [`mount: declared ${mountWords(expected)}, read back ${mountWords(read)}`];
}

/**
 * What a computer holds at /workspace, read back through its computerd, under `epoch`, the computer's label, each call
 * bounded by timeoutMs and the signal: its mount table first. For a recorded synced folder, nothing may be mounted
 * there, and /workspace must be a directory (never a link) of the computer's user, the owner of its home (WORK); else
 * it is one in words. A shared disk is identified by the table alone. A failed save on it is reported separately.
 * For an exclusive folder, whether the resident serve answers a sync determines its hold. A sync
 * with no answer within the bound says nothing of the hold, so it is never read as one: it fails, code not_ready, unless
 * the mount table alone already shows another mount than the one expected, which is read back as it is.
 */
export async function readMount(
	client: ComputerClient,
	{ mount, epoch, expected }: RecordedFolder,
	{ name, timeoutMs, signal }: { name: string; timeoutMs: number; signal?: AbortSignal },
): Promise<Result<MountReadBack | undefined> & { saveFailed?: true }> {
	const bounded = () => (signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs));
	const table = await client.call("files.read", { path: "/proc/self/mounts" }, { signal: bounded() });
	if (!table.ok) {
		if (signal?.aborted) return fail("aborted", `reading the mount table in ${name} was aborted`);
		return fail(table.error.code === "aborted" ? "timeout" : table.error.code, `reading the mount table in ${name}: ${table.error.message}`);
	}
	const mounts = Buffer.from(table.value.data, "base64").toString("utf8");
	if (mount?.kind === "archil" && mount.shared) {
		if (!table.value.eof) return fail("limit", "The mount table was incomplete.");
		const read = archilReadBack({ mounts, epoch, served: false, recorded: mount });
		if (mountDrift(expected, read).length) return ok(read);
		const synced = await client.call("mount.sync", {}, { signal: bounded() });
		if (signal?.aborted) return fail("aborted", `the sync in ${name} was aborted`);
		if (synced.ok && synced.value.exitCode === 0) return ok(read);
		const late = !synced.ok && (synced.error.code === "aborted" || synced.error.code === "timeout");
		const why = synced.ok ? `archil sync exited ${synced.value.exitCode}` : withoutTokens(synced.error.message);
		return { ...fail(late ? "not_ready" : "refused", `The shared disk save failed (${why}).`), saveFailed: true };
	}
	if (mount?.kind === "sync") {
		const mounted = archilReadBack({ mounts, epoch, served: false });
		if (mounted !== undefined) return ok({ other: `${mountWords(mounted)}, where a synced folder has nothing mounted` });
		const [folder, home] = [await client.call("files.stat", { path: WORKSPACE }, { signal: bounded() }), await client.call("files.stat", { path: WORK }, { signal: bounded() })];
		if (signal?.aborted) return fail("aborted", `reading ${WORKSPACE} in ${name} was aborted`);
		if (!home.ok) return fail(home.error.code, `reading ${WORK} in ${name}: ${home.error.message}`);
		if (!folder.ok) return folder.error.code === "not_found" ? ok({ other: `no ${WORKSPACE} for a synced folder` }) : fail(folder.error.code, `reading ${WORKSPACE} in ${name}: ${folder.error.message}`);
		if (folder.value.type !== "dir") return ok({ other: `a ${folder.value.type} at ${WORKSPACE}, where a synced folder is a directory` });
		const [owner, user] = [`${folder.value.uid}:${folder.value.gid}`, `${home.value.uid}:${home.value.gid}`];
		if (owner !== user) return ok({ other: `${WORKSPACE} owned by ${owner}, not by the computer's user ${user}` });
		return ok(readBackOf(mount, epoch));
	}
	const synced = await client.call("mount.sync", {}, { signal: bounded() });
	if (signal?.aborted) return fail("aborted", `the sync in ${name} was aborted`);
	// Only the client itself says it did not hold the folder: no answer leaves the rest of the mount to be compared.
	const unanswered = !synced.ok && (synced.error.code === "aborted" || synced.error.code === "timeout");
	const read = archilReadBack({ mounts, epoch, served: unanswered || (synced.ok && synced.value.exitCode === 0), ...(mount === undefined ? {} : { recorded: mount }) });
	if (!unanswered) return ok(read);
	if (mountDrift(expected, read).length === 0) return fail("not_ready", `the folder's helper in ${name} did not answer a sync within ${timeoutMs / 1000}s`);
	// Another mount is told as it is, its hold as not read: nothing answered for it.
	return ok(read === undefined ? undefined : { other: mountWords(read, "whether exclusive not answered") });
}

/** The claim epoch of labels check() has held to it (archilRefusals): a caller's mistake otherwise, so it throws. */
export function claimEpoch(labels: Record<string, string> | undefined): number {
	const read = epochOf(labels);
	if (!read.ok) throw new TypeError(read.error.message);
	return read.value;
}
