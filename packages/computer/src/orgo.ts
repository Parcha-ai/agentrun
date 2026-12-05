// The Orgo provisioner: desktops on Orgo (orgo.ai), a Linux VM with a screen, for the desktop kind. computerd runs in the
// VM as everywhere (design: "computerd in every computer"), so a desktop is the same wire as every computer: it is
// uploaded, installed and started as a child of Orgo's own agent, on Orgo's own X display (:99), with its tools as
// 2510:2510 in init's own network namespace. Orgo's screenshot and input API is not used. Everything inside a computer
// goes through an OrgoChannel (orgo-channel.ts): Orgo's bash and upload calls and its root terminal, by default.
//
// Orgo has no labels and no list of computers but a workspace's: the computers of a deployment live in one workspace
// (the workspaceId option), and a computer's name carries what list needs with nothing run inside it: computer-<12 hex>,
// then -r<the run label's hash> and -e<the epoch label>. Every label, the deadline and its most are in a root-owned file
// in the computer, /opt/agentrun/labels.json, the truth attach reads. Every Orgo fact is cited in orgo-channel.ts and
// the plan: POST /computers takes workspace_id, name (≤ 80), os, ram, cpu, template_ref and ends_in_hours (1 to 720,
// after which Orgo deletes the computer); DELETE /computers/{id} answers 404 computer_not_found once it is gone and 409
// computer_waking while it wakes; POST /computers/{id}/extend { hours } with an Idempotency-Key lengthens Orgo's end.
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { networkRefusal } from "./hosted/network.js";
import { type DaemonRead, daemonAt, gzWithin } from "./hosted/provider.js";
import { httpsBase } from "./hosted/rest.js";
import { childCommands, type DaemonExpected, daemonDrift } from "./hosted/scripts.js";
import { DaemonClient } from "./client.js";
import { ORGO, ORGO_BASE_IMAGE } from "./descriptors/orgo.js";
import { DESKTOP_GROUPS } from "./desktop.js";
import { DAEMON_IN_COMPUTER, helloDrift, type ProbeReport, probeNetworkDrift, probeNotes, probeReportOf, SOCKET_DIR, WORK } from "./drift.js";
import { EPOCH_LABEL, OWNER_LABEL, OWNER_SERVER_LABEL, ownerLabels, RUN_HASH_LABEL, RUN_LABEL, runHash } from "./labels.js";
import { CreateRequests, endedWords, labelsDiffer, otherSpecWords, readBackDiffer } from "./create-requests.js";
import { checkMount } from "./mount.js";
import type { ProviderNote } from "./mount-archil.js";
import { type OrgoChannel, type OrgoRest, type OrgoStart, type OrgoWebSocketFactory, ORGO_API_URL, orgoRest, orgoTerminalChannel, START_LOG } from "./orgo-channel.js";
import { OrgoDesktopProvider, type OrgoDesktopOptions } from "./orgo-desktop.js";
import { type WorkspaceHolder, workspaceChoices, workspaceHolder } from "./orgo-workspaces.js";
import {
	COMPUTER_ID,
	filterProblem,
	type LabelsFile,
	labelProblem,
	labelsOf,
	NAME_MAX,
	NO_DEADLINE,
	nameParts,
	type OrgoComputer,
	type OrgoLedger,
	type OrgoLedgerEntry,
	orgoMemoryLedger,
	orgoName,
	orgoSize,
	claimProblem,
	andSettled,
	type EntryLease,
	inTurn,
	ownedListing,
	ownerHashOfLabels,
	ownerReadBack,
	refProblem,
	sameComputer,
	settleEntry,
	show,
	renewEntry,
	takeEntry,
	withDeadline,
} from "./orgo-names.js";
import type { Group } from "./protocol.js";
import {
	type AttachContext,
	type AttachedComputer,
	type CallContext,
	type ComputerCapabilities,
	type ComputerClaim,
	type ComputerConnection,
	type ComputerInfo,
	type ComputerProvider,
	type ComputerRef,
	type ComputerSpec,
	type CreateContext,
	type CreatedComputer,
	type CreateMark,
	type KeyChoice,
	checkGpu,
	checkTenure,
	marked,
	type NetworkPolicy,
	type NetworkSpec,
	type Refusal,
	type ReleaseContext,
	type ReleaseHow,
	runLifetimeMs,
} from "./provider.js";
import { type ComputerError, failFor, ok, type Result, vendorFail } from "./result.js";
import { daemonWatch, type ScreenWatch, type ScreenWatchHandlers, type WatchOptions } from "./screen-watch.js";
import { listTested } from "./test-connection.js";

/** This module's failures: one with code vendor names Orgo. */
const fail = failFor("orgo");

/** The groups every Orgo computer offers: a Linux shell, files and processes, and the desktop's screen and input. */
const GROUPS: Group[] = ["exec", "files", "processes", ...DESKTOP_GROUPS];


/** The conformance CLI's module for Orgo: its live switch, the run's 1 h cap and the drifted twin. */
export const conformance = () => import("./conformance/orgo.js");

/** The longest each kind of call may take, and the pause between two polls. */
export interface OrgoTimeouts {
	/** One REST call: get, delete, extend, a workspace's computers. */
	requestMs: number;
	/** The create call, and the wait until Orgo reads the computer running. */
	createMs: number;
	/** The daemon's upload. */
	uploadMs: number;
	/** One command through the channel: install, the X check, the labels file, the start. */
	execMs: number;
	/** From a bridge's start to the daemon's hello, and each read-back call after it. */
	helloMs: number;
	/** The probe, through the daemon. */
	probeMs: number;
	/** One whole list. */
	listMs: number;
	/** From a delete to a computer Orgo no longer has. */
	goneMs: number;
	/** The pause between two reads while create or release waits. */
	pollMs: number;
}

export interface OrgoProviderOptions {
	/** The Orgo API key. Serve passes ORGO_API_KEY's value; the provider never reads the environment or logs it. */
	apiKey: string;
	/**
	 * The workspace this deployment's computers live in; the provider lists, attaches and releases only there. Absent:
	 * the key's account's one workspace, read from Orgo when first needed; with several or none, every call that needs
	 * it is refused in words (orgo-workspaces.ts soleWorkspace).
	 */
	workspaceId?: string;
	/** Orgo's API, https; default https://www.orgo.ai/api. */
	apiUrl?: string;
	/** For tests: every REST call goes through it. Default the global fetch. */
	fetch?: typeof fetch;
	/** For tests: the terminal socket. Default Node's global WebSocket. */
	webSocket?: OrgoWebSocketFactory;
	/** The way into a computer; default Orgo's bash, upload and root terminal (orgoTerminalChannel). */
	channel?: OrgoChannel;
	/** The daemon binary for linux/amd64. Default this package's dist/computerd-linux-amd64. */
	daemonPath?: string;
	/** The longest lifetime check takes: at most Orgo's 720 h, the default. */
	maxLifetimeMs?: number;
	/** Who the tools run as, uid:gid in numbers, never root: default 2510:2510, the remote tool user. */
	user?: string;
	/** How init is started: from bash, detached (default), or in a named terminal session. */
	start?: OrgoStart;
	/** Orgo's X display, where the daemon's screen and input go. Default :99. */
	display?: string;
	timeouts?: Partial<OrgoTimeouts>;
	/** The addresses the probe tries, host:port over TCP or host:port/udp, to show none of them answers. */
	probeTargets?: string[];
	/**
	 * What does not fail a computer is said here: the outside addresses a create's tripwire found accepting with nothing
	 * sent back, once it passed (a firewall that accepts first and decides after looks so from inside).
	 */
	onNote?: ProviderNote;
	/**
	 * Where agents' own computers' labels are kept (the server's computer ledger, as its descriptor declares): a detached
	 * one is never woken to read its labels file. Default one in this process's memory.
	 */
	ledger?: OrgoLedger;
}

const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const HOUR = 3_600_000;
/** Orgo's longest end: ends_in_hours is at most 720. */
const MAX_LIFETIME_MS = 720 * HOUR;
/**
 * The most init's deadline of an agent's own computer may move to: none in practice. Its deadline is maxLifetimeMs out
 * from create, and each attach moves it maxLifetimeMs out again (deadline.extend), so only a desktop left detached for
 * longer than that loses its daemon, which the next attach then installs again (#replaceDaemon).
 */
const OWNED_MAX_DEADLINE = "9999-12-31T23:59:59.000Z";
/** Orgo's RAM sizes, in GB, and the vCPUs each takes by default. */
const RAM_GB = [4, 8, 16, 32] as const;
const CPU_FOR_RAM: Record<number, number> = { 4: 1, 8: 2, 16: 4, 32: 6 };
/** The vCPUs a computer may ask for on its own (8 needs Orgo to set the account up). */
const CPUS = [0.5, 1, 2, 4, 6];
/** An Orgo template: namespace/name@version. */
const TEMPLATE = /^[a-z0-9][a-z0-9_.-]{0,63}\/[a-z0-9][a-z0-9_.-]{0,63}@[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
/** Orgo's base desktop, no template: the image a spec names for a plain Linux desktop, and its descriptor's default. */
const BASE = ORGO_BASE_IMAGE;
const WORKSPACE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const USER = /^(\d+):(\d+)$/;
const DISPLAY = /^:(\d{1,5})(?:\.\d{1,5})?$/;
const TARGET = /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+):[0-9]{1,5}(?:\/udp)?$/;
const DEFAULT_PROBE_TARGETS = ["1.1.1.1:443", "8.8.8.8:443", "[2606:4700:4700::1111]:443", "1.1.1.1:53/udp", "[2606:4700:4700::1111]:53/udp"];
const DEFAULTS: OrgoTimeouts = { requestMs: 30_000, createMs: 300_000, uploadMs: 120_000, execMs: 60_000, helloMs: 30_000, probeMs: 30_000, listMs: 60_000, goneMs: 120_000, pollMs: 1_000 };
const DEFAULT_DAEMON_PATH = fileURLToPath(new URL("./computerd-linux-amd64", import.meta.url));
/** The labels file: every label, the deadline and its most, the image and sizes, root's, readable by all. */
export const LABELS_FILE = "/opt/agentrun/labels.json";
const STAGING = "/tmp/agentrun-computerd-";
const LISTEN_RETRY_MS = 250;
/** The order a request's computers are read in (#held, #converge): the oldest first, by created_at, then id. */
const oldestFirst = (a: OrgoComputer, b: OrgoComputer): number => String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")) || a.id.localeCompare(b.id);

/** How often a delete that answers 409 (the computer waking) is tried again. */
const DELETE_TRIES = 5;
const SPEC_FIELDS = new Set(["image", "lifetimeMs", "network", "cpus", "memoryMb", "labels", "gpu"]);
/** The request's name (computerNameFor) a computer's Orgo name begins with. */
const requestOf = (name: string) => `computer-${nameParts(name)?.hex ?? ""}`;
/** The states in which a computer runs, or is on its way to. */
const RUNNING = new Set(["running", "creating", "restarting", "updating", "resuming"]);
/** Why a network other than "none" is refused, in the words every hosted provider uses (hosted/network.ts), and why:
 *  this configuration makes none alone. */
const networkRefused = (network: unknown) =>
	`${networkRefusal("Orgo", ORGO.network, network)}: an Orgo computer's tools have no network of their own (init's namespace holds them to loopback), and Orgo's adapter, unlike the shared hosted one, starts no egress proxy out of it`;

/** The scripts the provider runs as root, each marked on its first line, its arguments after it. */
const X11_SCRIPT = ["# agentrun-computer: orgo-x11", "s=$1", '[ -S "$s" ] || { echo "no X socket at $s"; exit 1; }'].join("\n");
const LABELS_SCRIPT = ["# agentrun-computer: orgo-labels", 'p=$1; t=$2; d=${p%/*}', 'mkdir -p "$d" && printf \'%s\' "$t" > "$p.part" && chmod 0644 "$p.part" && mv -f "$p.part" "$p"'].join("\n");
const LABELS_READ_SCRIPT = ["# agentrun-computer: orgo-labels-read", 'cat "$1"'].join("\n");
/** What the computer holds when its daemon does not answer: init running (anchored, so this script never matches itself), its socket, its log's tail. */
const STATUS_SCRIPT = [
	"# agentrun-computer: orgo-status",
	"d=$1; s=$2; l=$3",
	'if pgrep -f "^$d init" >/dev/null 2>&1; then echo "init running"; else echo "init not running"; fi',
	'if [ -S "$s" ]; then echo "socket present"; else echo "socket absent"; fi',
	"echo \"log $(tail -c 300 \"$l\" 2>/dev/null | tr '\\n' ' ')\"",
].join("\n");
/**
 * Stops computerd init by its exact processes (pgrep anchored to init's own command line, so neither this script nor
 * pgrep matches itself): SIGTERM to each PID, on which init ends its programs, then up to 10 s for each to be gone (a
 * zombie counts as gone), then SIGKILL to those left. Prints `stopped <pids>`, or `no init running`; exits 1 when one
 * outlives the SIGKILL.
 */
const STOP_INIT_SCRIPT = [
	"# agentrun-computer: orgo-stop-init",
	"d=$1",
	'pids=$(pgrep -f "^$d init") || { echo "no init running"; exit 0; }',
	"alive() { [ -e \"/proc/$1\" ] && [ \"$(awk '{ print $3 }' \"/proc/$1/stat\" 2>/dev/null)\" != Z ]; }",
	"kill -TERM $pids 2>/dev/null",
	"i=0",
	"while [ $i -lt 100 ]; do",
	"\tleft=",
	'\tfor p in $pids; do alive "$p" && left="$left $p"; done',
	'\t[ -n "$left" ] || { echo "stopped" $pids; exit 0; }',
	"\tsleep 0.1",
	"\ti=$((i + 1))",
	"done",
	"kill -KILL $left 2>/dev/null",
	"sleep 1",
	'for p in $left; do alive "$p" && { echo "init $p outlived SIGKILL"; exit 1; }; done',
	'echo "stopped" $pids',
].join("\n");
/**
 * The TCP ports root listens on in Orgo's own network (its agent, its VNC, anything else of the image's), one decimal
 * port a line, from /proc/net/tcp and tcp6 (state 0A, LISTEN): no tool of the image's is relied on but awk.
 */
const PORTS_SCRIPT = [
	"# agentrun-computer: orgo-ports",
	"for f in /proc/net/tcp /proc/net/tcp6; do [ -r \"$f\" ] && awk 'NR > 1 && $4 == \"0A\" { n = split($2, a, \":\"); print a[n] }' \"$f\"; done | sort -u | while read -r h; do printf '%d\\n' \"0x$h\"; done",
].join("\n");
/**
 * The ports Orgo's own agent listens on in a computer, which its tools must never reach: its VNC (5999), websockify
 * (6080) and desktop API (8080), as live run 4's notes read them (Orgo documents only the host's side). create reads
 * every port root listens on beside these and holds the tools to none of them either.
 */
const ORGO_AGENT_PORTS = [5999, 6080, 8080];
/**
 * Every path unix socket of Orgo's desktop made root's alone (owner root, mode 0600), but the display's own ($1) and
 * computerd's, before any tool runs: the tools reach the X server through that one and nothing else (live run 4 found
 * root's D-Bus buses connectable by the tool user). Prints `locked <path>` for each, and `failed <path>` for one it
 * could not lock. Any failure fails the script: the scan, the sort, or one socket's chown or chmod (a later socket that
 * locks hides none), and create then refuses the computer. Plain sh (no pipefail): the scan and the sort are each
 * checked, and the loop reads a here-document, so its failed flag is the script's own. Orgo's desktop runs as root, so
 * nothing of its own loses a socket.
 */
export const LOCKDOWN_SCRIPT = [
	"# agentrun-computer: orgo-lockdown",
	"x=$1",
	"set --",
	'for d in /tmp /run /var/run /dev/shm; do [ -d "$d" ] && set -- "$@" "$d"; done',
	"[ $# -gt 0 ] || exit 0",
	// GNU find's -ignore_readdir_race: a socket gone between listing and reading is no failure. Used only where find has it.
	"r=",
	"find / -maxdepth 0 -ignore_readdir_race >/dev/null 2>&1 && r=-ignore_readdir_race",
	'found=$(find "$@" $r -type s) || { echo "scanning for sockets failed"; exit 1; }',
	"sorted=$(printf '%s\\n' \"$found\" | sort -u) || { echo \"sorting the sockets failed\"; exit 1; }",
	"failed=0",
	"while IFS= read -r s; do",
	'\t[ -n "$s" ] || continue',
	'\tcase "$s" in "$x" | /run/agentrun/* | /run/agentrun-archil/*) continue ;; esac',
	'\tif chown 0:0 "$s" && chmod 0600 "$s"; then echo "locked $s"; else echo "failed $s"; failed=1; fi',
	"done <<EOF",
	"$sorted",
	"EOF",
	"exit $failed",
].join("\n");

/**
 * Ends Orgo's PRIMARY autocutsel, so a selection no longer takes the clipboard. Orgo's desktop runs two as root, one per
 * selection (`autocutsel -fork -selection CLIPBOARD` and `... PRIMARY`), both through CUT_BUFFER0: selecting text (Ctrl+L
 * in a file manager selects its location) sets PRIMARY, the PRIMARY one copies that text into the cut buffer, and the
 * CLIPBOARD one then takes CLIPBOARD with it as plain text, so a cut or copy of files is gone before its paste. The
 * CLIPBOARD one is kept: the clipboard still reaches Orgo's VNC viewer. Only a process whose whole command line is the
 * PRIMARY one's is ended (pgrep -x -f, which never matches this script or itself): SIGTERM, then up to 5 s for it to be
 * gone (a zombie counts as gone). Prints `ended <pids>`, or `none`; exits 1 when one outlives its SIGTERM or pgrep fails.
 */
export const PRIMARY_SYNC_SCRIPT = [
	"# agentrun-computer: orgo-primary-sync",
	'pids=$(pgrep -x -f "autocutsel -fork -selection PRIMARY")',
	'case $? in 0) ;; 1) echo none; exit 0 ;; *) echo "pgrep failed"; exit 1 ;; esac',
	// The state is the field after the last ")": the command's name before it, in parentheses, may hold spaces.
	"alive() { [ -e \"/proc/$1\" ] && [ \"$(sed -n 's/.*) \\([A-Z]\\).*/\\1/p' \"/proc/$1/stat\" 2>/dev/null)\" != Z ]; }",
	"kill -TERM $pids 2>/dev/null",
	"i=0",
	"while [ $i -lt 50 ]; do",
	"\tleft=",
	'\tfor p in $pids; do alive "$p" && left="$left $p"; done',
	'\t[ -n "$left" ] || { echo "ended" $pids; exit 0; }',
	"\tsleep 0.1",
	"\ti=$((i + 1))",
	"done",
	'echo "autocutsel$left outlived SIGTERM"',
	"exit 1",
].join("\n");

/** What a name of this provider's making says, as attach reads it. */
type Parts = { owner?: string; run?: string; epoch?: string };

const seconds = (ms: number) => `${ms / 1000} s`;
const pause = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((done) => {
		const timer = setTimeout(finish, ms);
		function finish() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", finish);
			done();
		}
		if (signal?.aborted) finish();
		else signal?.addEventListener("abort", finish, { once: true });
	});

/**
 * Orgo desktops: see the module's header. A spec's image is "linux" (Orgo's base desktop) or an Orgo template
 * (namespace/name@version); cpus and memoryMb are Orgo's sizes; the network is none.
 */
export class OrgoProvider implements ComputerProvider {
	readonly id = "orgo";
	readonly version = VERSION;
	readonly #rest: OrgoRest;
	readonly #channel: OrgoChannel;
	readonly #workspace: WorkspaceHolder;
	readonly #daemonPath: string;
	readonly #maxLifetimeMs: number;
	readonly #uid: string;
	readonly #gid: string;
	readonly #start: OrgoStart;
	readonly #display: string;
	readonly #timeouts: OrgoTimeouts;
	readonly #probeTargets: string[];
	readonly #onNote: ProviderNote | undefined;
	readonly #ledger: OrgoLedger;
	/** Each computer's extend in flight, by id: the next waits for it, so two never read the same old deadline. */
	readonly #extending = new Map<string, Promise<unknown>>();
	/** Each agent's computer's attach or detach in flight, by id: the next waits for it, so two never overlap here. */
	readonly #owning = new Map<string, Promise<unknown>>();
	/** Idempotent create's in-process half: one computer per request id (provider.md). */
	readonly #requests = new CreateRequests();

	constructor({ apiKey, workspaceId, apiUrl = ORGO_API_URL, fetch, webSocket, channel, daemonPath = DEFAULT_DAEMON_PATH, maxLifetimeMs = MAX_LIFETIME_MS, user = "2510:2510", start = "bash", display = ":99", timeouts = {}, probeTargets = DEFAULT_PROBE_TARGETS, onNote, ledger = orgoMemoryLedger() }: OrgoProviderOptions) {
		if (typeof apiKey !== "string" || apiKey === "") throw new Error("options.apiKey, an Orgo API key, is required");
		if (workspaceId !== undefined && (typeof workspaceId !== "string" || !WORKSPACE_ID.test(workspaceId))) throw new Error("options.workspaceId, the Orgo workspace this deployment's computers live in, is an Orgo workspace id when given");
		const base = httpsBase(apiUrl, "the Orgo API URL");
		if (!Number.isSafeInteger(maxLifetimeMs) || maxLifetimeMs <= 0 || maxLifetimeMs > MAX_LIFETIME_MS) throw new Error(`maxLifetimeMs must be a whole number of ms above 0 and at most Orgo's 720 h (${MAX_LIFETIME_MS} ms)`);
		const ids = USER.exec(user);
		if (ids === null) throw new Error(`the user ${JSON.stringify(user)} must be uid:gid in numbers, such as 2510:2510`);
		if (Number(ids[1]) === 0 || Number(ids[2]) === 0) throw new Error(`the user ${user} is root or in root's group: an Orgo computer's tools run as neither`);
		if (start !== "bash" && start !== "session") throw new Error(`start is "bash" or "session", not ${JSON.stringify(start)}`);
		if (!DISPLAY.test(display)) throw new Error(`display ${JSON.stringify(display)} must be a local X display, such as :99`);
		const merged = { ...DEFAULTS, ...timeouts };
		for (const [key, value] of Object.entries(merged)) {
			if (!Number.isSafeInteger(value) || value <= 0 || value > 2 ** 31 - 1) throw new Error(`timeouts.${key} must be a whole number of ms above 0`);
		}
		if (!Array.isArray(probeTargets) || probeTargets.length === 0 || probeTargets.some((target) => typeof target !== "string" || !TARGET.test(target))) {
			throw new Error("probeTargets must name at least one address for the probe, each host:port or host:port/udp");
		}
		this.#rest = orgoRest({ apiKey, apiUrl: base, ...(fetch ? { fetch } : {}) });
		this.#workspace = workspaceHolder(workspaceId, this.#rest, merged.requestMs);
		this.#channel = channel ?? orgoTerminalChannel({ rest: this.#rest, workspace: (signal) => this.#workspace.read(signal), ...(webSocket ? { webSocket } : {}) });
		this.#daemonPath = daemonPath;
		this.#maxLifetimeMs = maxLifetimeMs;
		[this.#uid, this.#gid] = [String(Number(ids[1])), String(Number(ids[2]))];
		this.#start = start;
		this.#display = display;
		this.#timeouts = merged;
		this.#probeTargets = [...probeTargets];
		this.#onNote = onNote;
		this.#ledger = ledger;
	}

	/**
	 * daemon child: Orgo's own agent is the VM's first process, and init is a command it ran. lifetime janitor: Orgo ends
	 * a computer only in whole hours (ends_in_hours, the backstop), so the janitor deletes it at its exact deadline, which
	 * its name carries (list() reads it with nothing run inside); init ends its programs at that deadline inside. network
	 * none alone, read back by the probe from inside (Orgo reads no policy back). release delete, and detach for an
	 * agent's own computer: Orgo's suspend saves its memory and disk, so it resumes where it was (persistence resume),
	 * computerd init with it.
	 */
	capabilities(): ComputerCapabilities {
		return {
			kind: "desktop",
			lifetime: "janitor",
			// This configuration's form, one of Orgo's descriptor's: none (the Windows desktop's is open).
			network: ["none"],
			networkReadBack: false,
			isolation: "vm",
			os: "linux",
			daemon: "child",
			groups: [...GROUPS],
			maxLifetimeMs: this.#maxLifetimeMs,
			release: ["delete"],
			mount: [...ORGO.mounts],
			// Init starts with --own-network (childCommands): no tool reaches these, nor any port root listens on.
			vendorAgentPorts: [...ORGO_AGENT_PORTS],
			persistence: { keepsState: true, resume: true },
		};
	}

	check(spec: ComputerSpec): Refusal[] {
		const refusals: Refusal[] = [];
		const refuse = (field: string, message: string) => refusals.push({ field, message });
		const given = (typeof spec === "object" && spec !== null ? spec : {}) as unknown as Record<string, unknown>;
		const { image, network, cpus, memoryMb, labels, mount } = given;
		if (image !== BASE && !(typeof image === "string" && TEMPLATE.test(image))) refuse("image", `an image is "${BASE}" (Orgo's base desktop) or an Orgo template, namespace/name@version`);
		refusals.push(...checkTenure(given, this.capabilities(), "Orgo"));
		if (network !== "none") refuse("network", networkRefused(network));
		if (memoryMb !== undefined && !RAM_GB.some((gb) => gb * 1024 === memoryMb)) refuse("memoryMb", "memoryMb is one of Orgo's sizes: 4096, 8192, 16384 or 32768");
		if (cpus !== undefined && !CPUS.includes(cpus as number)) refuse("cpus", "cpus is one of Orgo's sizes: 0.5, 1, 2, 4 or 6");
		if (labels !== undefined) {
			const entries = typeof labels === "object" && labels !== null && !Array.isArray(labels) ? Object.entries(labels) : undefined;
			const bad = entries === undefined ? "labels must map names to strings" : entries.map(([key, value]) => labelProblem(key, value)).find(Boolean);
			if (bad) refuse("labels", bad);
		}
		refusals.push(...checkMount(mount, ORGO.mounts, ORGO.unmounted));
		refusals.push(...checkGpu(given.gpu, this.capabilities()));
		for (const [field, value] of Object.entries(given)) {
			if (SPEC_FIELDS.has(field) || field === "mount" || field === "owner" || value === undefined) continue;
			if (field === "user") refuse(field, `an Orgo computer's tools run as the provider's user (${this.#uid}:${this.#gid}, the remote tool user), never as one a spec names`);
			else if (field === "workdir") refuse(field, `an Orgo computer works in ${WORK}, its home; a spec cannot name another`);
			else if (field === "pids") refuse(field, "Orgo offers no pids limit to set; leave pids unset");
			else refuse(field, `an Orgo computer does not support ${field}`);
		}
		return refusals;
	}

	/**
	 * Makes a computer, once per request (provider.md, Idempotent create): context.requestId's name (computerNameFor)
	 * begins the computer's Orgo name, the run's hash, epoch and deadline after it. A request whose computer Orgo still
	 * holds answers that one (#held); one whose computer was deleted here is refused exists; a create of a request in
	 * flight here waits for the first (CreateRequests).
	 */
	async create(spec: ComputerSpec, context: CreateContext): Promise<Result<CreatedComputer>> {
		const refusals = this.check(spec);
		return this.#requests.create(spec, context, {
			refuse: fail,
			...(refusals.length > 0 ? { refused: refusals.map(({ field, message }) => `${field}: ${message}`).join("; ") } : {}),
			make: (request) => this.#createNamed(spec, request, context.signal, context.mark),
		});
	}

	/** Everything create does under the request's name: the computer Orgo holds under it, or a new one. `mark`: the
	 *  caller's step marks (CreateMark), the same steps a hosted provider's create tells where Orgo has them. */
	async #createNamed(spec: ComputerSpec, request: string, signal?: AbortSignal, mark?: CreateMark): Promise<Result<CreatedComputer>> {
		let at = performance.now();
		let daemon: DaemonRead;
		try {
			daemon = daemonAt(this.#daemonPath);
		} catch {
			return fail("not_found", `no daemon binary at ${this.#daemonPath}: run pnpm --filter @parcha/agentrun-computer run build:daemon`);
		}
		marked(mark, "daemon_read", at);
		// Its gzip, for the upload once Orgo's computer runs, made beside the create and waited for only there.
		void daemon.gz();
		if (signal?.aborted) return fail("aborted", "create was aborted before Orgo was called");
		at = performance.now();
		const workspace = await this.#workspace.read(signal);
		marked(mark, "workspace", at);
		if (!workspace.ok) return workspace;
		// An agent's own computer outlives the run: no janitor's deadline and no Orgo end, the owner in its name and labels.
		// Init still takes one, maxLifetimeMs out, since it ends its programs at its deadline, with no most in practice:
		// each attach moves it maxLifetimeMs out again (#ownedInit).
		const owner = spec.owner;
		const labels = { ...spec.labels, ...(owner === undefined ? {} : ownerLabels(owner)) };
		const now = Date.now();
		const maxDeadline = new Date(now + this.#maxLifetimeMs).toISOString();
		const deadline = owner === undefined ? new Date(now + runLifetimeMs(spec)).toISOString() : maxDeadline;
		const init = owner === undefined ? { deadline, maxDeadline } : this.#ownedInit(now);
		// The request's name first, then the janitor's deadline, so list() and the sweep read it with nothing run inside.
		const name = orgoName(labels, request.slice("computer-".length), owner === undefined ? new Date(deadline) : undefined, owner);
		if (name.length > NAME_MAX || nameParts(name) === undefined) return fail("invalid", `the name ${name} is not one Orgo holds: at most ${NAME_MAX} of letters, digits and dashes`);
		at = performance.now();
		const held = await this.#held(spec, request, labels, signal);
		marked(mark, "list", at);
		if (!held.ok || held.value !== undefined) return held as Result<CreatedComputer>;
		const ram =spec.memoryMb === undefined ? 4 : spec.memoryMb / 1024;
		const cpu = spec.cpus ?? (CPU_FOR_RAM[ram] as number);
		const body = {
			workspace_id: workspace.value,
			name,
			os: "linux",
			ram,
			cpu,
			// Orgo's end, the vendor's backstop: whole hours, deleting the computer and its disk. init ends it on time.
			...(owner === undefined ? { ends_in_hours: Math.max(1, Math.ceil(runLifetimeMs(spec) / HOUR)) } : {}),
			...(spec.image === BASE ? {} : { template_ref: spec.image }),
		};
		at = performance.now();
		const made = await this.#rest.request<OrgoComputer>("POST", "/computers", { body, timeoutMs: this.#timeouts.createMs, ...(signal ? { signal } : {}) });
		marked(mark, "create", at);
		if (!made.ok) {
			// A name Orgo holds already (409) is another process's create of this request in the same second: that computer
			// is answered as a retry's would be.
			if ((made as { status?: number }).status === 409) {
				const theirs = await this.#held(spec, request, labels, signal);
				return !theirs.ok || theirs.value !== undefined ? (theirs as Result<CreatedComputer>) : made;
			}
			// A create Orgo refused (a 4xx) made nothing. One whose answer never came may have: it goes by its name.
			if (["invalid", "denied", "limit", "not_found", "refused"].includes(made.error.code)) return made;
			this.#requests.end(request);
			return fail(made.error.code, `${made.error.message}${await this.#deleteNamed(name)}`);
		}
		const id = made.value?.id;
		if (typeof id !== "string" || !COMPUTER_ID.test(id)) {
			this.#requests.end(request);
			return vendorFail("orgo", `Orgo's create answered no computer id${await this.#deleteNamed(name)}`);
		}
		this.#requests.made(request);
		const ref = { id, name };
		// Another process's create of this request may have made one too (#converge): the older is kept.
		at = performance.now();
		const first = await this.#converge(spec, request, labels, made.value, signal);
		marked(mark, "converge", at);
		if (first !== undefined) return first;
		// An agent's computer's labels go in the ledger at once, so list finds it as the agent's whatever happens next.
		if (owner !== undefined) {
			const kept = await this.#keep({ id, labels });
			if (!kept.ok) return this.#abandon(ref, kept.error);
		}
		const file: LabelsFile = { name, labels, deadline: owner === undefined ? deadline : NO_DEADLINE, maxDeadline: owner === undefined ? maxDeadline : NO_DEADLINE, image: spec.image, cpus: cpu, memoryMb: ram * 1024 };
		// A create that fails from here deletes the computer: its tripwire's probe ends with it, its answer read by nobody.
		const prepared = await this.#prepare(ref, made.value.status, file, daemon, signal, init, mark, true);
		if (signal?.aborted) return this.#abandon(ref, { code: "aborted", message: "create was aborted" });
		if (!prepared.ok) return this.#abandon(ref, prepared.error);
		// The last read of the workspace, once this computer is up: an older one listed only now is answered here.
		at = performance.now();
		const last = await this.#converge(spec, request, labels, made.value, signal);
		marked(mark, "converge.last", at);
		if (last !== undefined) return last;
		const tripwire = prepared.wire === undefined ? undefined : this.#tripwire(ref, prepared.wire);
		return ok({ ...ref, ...(prepared.value.length > 0 ? { notes: prepared.value } : {}), ...orgoSize(made.value, { cpus: cpu, memoryMb: ram * 1024 }), ...(tripwire === undefined ? {} : { tripwire }) });
	}

	/**
	 * Network none's tripwire on a computer create made (CreatedComputer.tripwire), as the hosted providers': the probe of
	 * the outside addresses and Orgo's agent's ports on both loopbacks, started once the gate passed (#prepare), read once
	 * it ends. An answer from any of them, or a probe that ended in no report (it failed, exited non-zero, wrote no report
	 * or did not end within its bound), deletes the computer and gives up its request, and fails in words. An address that
	 * accepted and sent nothing back is said on onNote: a firewall that accepts first and decides after looks so.
	 */
	async #tripwire(ref: ComputerRef, wire: Promise<Result<ProbeReport>>): Promise<Result<void>> {
		const read = await wire;
		const words = !read.ok ? `network none's tripwire could not try the outside addresses, so it proves nothing: ${read.error.message}` : probeNetworkDrift(read.value).join("; ");
		if (read.ok) for (const note of probeNotes(read.value, "none")) this.#onNote?.({ computer: ref.name, note });
		return words === "" ? ok(undefined) : this.#abandon(ref, { code: "refused", message: words });
	}

	/**
	 * The one computer a request keeps. Two creates of one request in two processes can both find no computer for it
	 * (#held) and both make one: CreateRequests holds within one provider alone, and the names differ once the
	 * deadline in them does. So after Orgo's answer the workspace is read again: where an older computer of this request
	 * is there (the oldest by created_at, then id, the order #held reads), this one is deleted and the older answered
	 * through #held, as a retry's create answers it. Every process picks the same one from the same listing, so the
	 * newer creates delete their own and the oldest keeps its. Undefined when this computer is the request's oldest (or
	 * the listing fails: the create goes on with its own); an abort deletes this computer (#abandon, never under the
	 * caller's signal), and the create is aborted.
	 */
	async #converge(spec: ComputerSpec, request: string, labels: Record<string, string>, mine: OrgoComputer, signal?: AbortSignal): Promise<Result<CreatedComputer> | undefined> {
		const listed = await this.#desktops(signal);
		if (!listed.ok) {
			if (listed.error.code !== "aborted" && !signal?.aborted) return undefined;
			// The caller is gone: the computer this POST made is deleted, never under the caller's signal.
			return this.#abandon({ id: mine.id, name: mine.name }, { code: "aborted", message: "create was aborted" });
		}
		const hex = request.slice("computer-".length);
		const holders = listed.value.filter((one) => nameParts(one.name)?.hex === hex && this.#ours(one) && RUNNING.has(one.status));
		// Not listed yet, it was made just now: no older than now.
		if (!holders.some((one) => one.id === mine.id)) holders.push({ ...mine, created_at: mine.created_at ?? new Date().toISOString() });
		const [kept] = holders.sort(oldestFirst);
		if (kept === undefined || kept.id === mine.id) return undefined;
		const ref = { id: mine.id, name: mine.name };
		const deleted = await this.#delete(ref);
		if (!deleted.ok) return fail(deleted.error.code, `${kept.name}, the older computer of this request, is kept, and ${ref.name} could not be deleted (${deleted.error.message}); Orgo ends it at its end`);
		const theirs = await this.#held(spec, request, labels, signal);
		if (!theirs.ok || theirs.value !== undefined) return theirs as Result<CreatedComputer>;
		this.#requests.end(request);
		return fail("exists", `${ref.name} was deleted for ${kept.name}, the older computer of this request, which is gone now: create with a new request id`);
	}

	/**
	 * The computer Orgo holds for this request, when it holds one: undefined when it holds none, so create makes it. It
	 * is found by the request's name, the start of every name create gives (the rest moves with the deadline), among the
	 * workspace's computers, the oldest first. Up and sound (its labels file and its daemon, as attach reads them), it is
	 * returned when it is what this spec asks for, and refused exists when it is another spec's. One still being made
	 * (by another process's create) is waited for, within the time a create of its own takes; one that no longer runs,
	 * or whose deadline has passed, is refused exists.
	 */
	async #held(spec: ComputerSpec, request: string, labels: Record<string, string>, signal?: AbortSignal): Promise<Result<CreatedComputer | undefined>> {
		const hex = request.slice("computer-".length);
		const { createMs, uploadMs, helloMs, probeMs, pollMs } = this.#timeouts;
		const wait = createMs + uploadMs + helloMs + probeMs;
		const until = Date.now() + wait;
		let last: string | undefined;
		for (;;) {
			const listed = await this.#desktops(signal);
			if (!listed.ok) return listed;
			const found = listed.value.filter((one) => nameParts(one.name)?.hex === hex && this.#ours(one)).sort(oldestFirst);
			const record = found[0];
			if (record === undefined) return ok(undefined);
			const ref = { id: record.id, name: record.name };
			const deadline = nameParts(record.name)?.deadline;
			if (deadline !== undefined && deadline.getTime() <= Date.now()) return fail("exists", endedWords(record.name));
			if (!RUNNING.has(record.status)) return fail("exists", `${record.name} was made for this request and is ${record.status}, not running: create with a new request id`);
			if (record.status === "running") {
				const file = await this.#readLabels(ref, signal);
				if (file.ok) {
					const differ = [
						...labelsDiffer(labels, file.value.labels, "read back"),
						...readBackDiffer(spec, { image: file.value.image, user: `${this.#uid}:${this.#gid}`, network: "none", ...(file.value.cpus === undefined ? {} : { cpus: file.value.cpus }), ...(file.value.memoryMb === undefined ? {} : { memoryMb: file.value.memoryMb }) }, ["image", "cpus", "memoryMb"]),
					];
					if (differ.length > 0) return fail("exists", otherSpecWords(record.name, "was made", differ));
					const inside = await this.#inside(ref, signal);
					if (inside.ok) {
						// The workspace's listing carries no size: Orgo's read of the computer says the one it runs at.
						const read = await this.#get(record.id, signal);
						// A read that fails says no size: the size asked is never taken for the one it runs at.
						if (!read.ok) return read;
						const size = orgoSize(read.value, { ...(file.value.cpus === undefined ? {} : { cpus: file.value.cpus }), ...(file.value.memoryMb === undefined ? {} : { memoryMb: file.value.memoryMb }) });
						return ok({ ...ref, ...(inside.value.length > 0 ? { notes: inside.value } : {}), ...size });
					}
					if (inside.error.code === "aborted") return inside;
					// Its daemon is not up yet: the create that made it is still preparing it.
					last = inside.error.message;
				} else {
					if (file.error.code === "aborted") return file;
					last = file.error.message;
				}
			} else last = `Orgo reads it ${record.status}`;
			if (Date.now() + pollMs >= until) return fail("timeout", `${record.name}, made for this request, was not up within ${seconds(wait)}: ${last}`);
			await pause(pollMs, signal);
			if (signal?.aborted) return fail("aborted", `create was aborted while ${record.name}, made for this request, came up`);
		}
	}

	/**
	 * Everything between Orgo's answer and a computer that passed the drift check: running, computerd uploaded and
	 * installed (its sha256 read back), Orgo's X server's path socket there, the labels file, init started, its first
	 * connection, then the daemon's report, whose probe is network none's gate (no route out, no resolver it can reach),
	 * and the probe of the outside addresses and Orgo's agent's ports once it passed. Its value is the notes. `tripwire`
	 * (a create): that probe is started on the first connection, which closes once it ends, and handed back as `wire`
	 * for create's tripwire, never awaited here; else (a daemon replaced by an attach) it is read before this answers.
	 */
	async #prepare(
		ref: ComputerRef,
		status: string,
		file: LabelsFile,
		{ sha256, gz }: DaemonRead,
		signal?: AbortSignal,
		init: { deadline: string; maxDeadline: string } = file,
		mark?: CreateMark,
		tripwire = false,
	): Promise<Result<string[]> & { wire?: Promise<Result<ProbeReport>> }> {
		const { uploadMs, execMs } = this.#timeouts;
		let at = performance.now();
		const running = status === "running" ? ok(undefined) : await this.#untilRunning(ref, signal);
		marked(mark, "running", at);
		if (!running.ok) return running;
		const staging = `${STAGING}${randomBytes(8).toString("hex")}`;
		at = performance.now();
		// The daemon's gzip, which install unpacks as root: the sha256 read back is the daemon's, unpacked in place. This
		// create's own wait on the shared gzip: one aborted meanwhile sends nothing to the computer.
		const waited = await gzWithin(gz, signal);
		if (waited === undefined || "error" in waited) {
			marked(mark, "upload", at);
			return waited === undefined
				? fail("aborted", `the daemon's upload into ${ref.name} was aborted before it began`)
				: fail("invalid", `the daemon binary at ${this.#daemonPath} could not be gzipped for its upload: ${waited.error instanceof Error ? waited.error.message : String(waited.error)}`);
		}
		const { packed } = waited;
		const uploaded = await this.#channel.upload(ref.id, staging, packed, { timeoutMs: uploadMs, ...(signal ? { signal } : {}) });
		marked(mark, "upload", at);
		if (!uploaded.ok) return fail(uploaded.error.code, `the daemon's upload into ${ref.name} failed: ${uploaded.error.message}`);
		const commands = childCommands({ staging, deadline: init.deadline, user: `${this.#uid}:${this.#gid}`, display: this.#display, maxDeadline: init.maxDeadline });
		at = performance.now();
		const install = await this.#channel.run(ref.id, ["sh", "-c", commands.install], { timeoutMs: execMs, ...(signal ? { signal } : {}) });
		marked(mark, "install", at);
		if (!install.ok) return install;
		if (install.value.exitCode !== 0) return fail("refused", `installing the daemon failed (exit ${install.value.exitCode}): ${install.value.output.trim().slice(0, 500)}`);
		const read = /^sha256 ([0-9a-f]{64})$/m.exec(install.value.output)?.[1];
		if (read !== sha256) return fail("refused", `it did not match its spec: daemon: uploaded sha256 ${sha256}, the installed binary reads back ${show(read)}`);
		// The tools live in init's own network namespace, which cuts the X server's abstract socket: they reach it through
		// its path socket alone, so a display with none is no desktop here.
		const socket = `/tmp/.X11-unix/X${(DISPLAY.exec(this.#display) as RegExpExecArray)[1]}`;
		// Orgo's own: the display's socket, the labels, root's ports, the lockdown and the selection sync, as one step.
		at = performance.now();
		const x11 = await this.#channel.run(ref.id, ["sh", "-c", X11_SCRIPT, "sh", socket], { timeoutMs: execMs, ...(signal ? { signal } : {}) });
		if (!x11.ok) return x11;
		if (x11.value.exitCode !== 0) {
			return fail("refused", `Orgo's X server for ${this.#display} has no socket at ${socket}: the tools reach it only through that path, since init's own network namespace cuts the abstract one (${x11.value.output.trim().slice(0, 200)})`);
		}
		const written = await this.#writeLabels(ref, file, signal);
		if (!written.ok) return written;
		// Every port root listens on in Orgo's own network, read before init starts in a network of its own.
		const ports = await this.#rootPorts(ref, signal);
		if (!ports.ok) return ports;
		// Every path socket of Orgo's desktop root's alone but the display's own, before any tool runs.
		const locked = await this.#lockDown(ref, socket, signal);
		if (!locked.ok) return locked;
		// Orgo's PRIMARY autocutsel ended, before any tool runs, so a text selection never replaces a cut; one left running
		// is a warning in the notes, and the create goes on.
		const primary = await this.#endPrimarySync(ref, signal);
		marked(mark, "lockdown", at);
		if (!primary.ok) return primary;
		at = performance.now();
		const started = await this.#channel.start(ref.id, ["sh", "-c", commands.init], { how: this.#start, timeoutMs: execMs, ...(signal ? { signal } : {}) });
		marked(mark, "init", at);
		if (!started.ok) return fail(started.error.code, `starting the daemon in ${ref.name} failed: ${started.error.message}`);
		at = performance.now();
		const opened = await this.#openWhenListening(ref, signal);
		marked(mark, "hello", at);
		if (!opened.ok) {
			if (opened.error.code === "aborted") return opened;
			return fail(opened.error.code, `the daemon did not answer: ${opened.error.message}; in the computer: ${await this.#status(ref, signal)}`);
		}
		let wire: Promise<Result<ProbeReport>> | undefined;
		try {
			at = performance.now();
			const inside = await this.#checkInside(opened.value, ref.name, ports.value, signal, tripwire ? "tripwire" : "now");
			marked(mark, "inside", at);
			if (!inside.ok) return inside;
			// The gate passed: the outside addresses and Orgo's agent's ports are tried now, on this connection, beside the
			// caller's first call, never under create's signal; the connection closes once they end.
			if (tripwire) {
				const connection = opened.value;
				wire = this.#probe(connection, ref.name, ports.value).then(async (read) => {
					await connection.close().catch(() => undefined);
					return read;
				});
			}
			const tried = tripwire ? "its tripwire tries each and" : "the tools' probe was refused at each and at";
			const notes = [
				...inside.value,
				`Orgo's own network listens on ${ports.value.join(", ") || "no TCP port"} (TCP, as root reads it); ${tried} ${ORGO_AGENT_PORTS.join(", ")}, on both loopbacks`,
				`Orgo's desktop sockets made root's alone: ${locked.value.join(", ") || "none"} (the display's own, ${socket}, left to the tools)`,
				primary.value,
			];
			return wire === undefined ? ok(notes) : { ...ok(notes), wire };
		} finally {
			if (wire === undefined) await opened.value.close();
		}
	}

	/** Every path socket of Orgo's desktop made root's alone but the display's own (LOCKDOWN_SCRIPT): the paths it locked. */
	async #lockDown(ref: ComputerRef, display: string, signal?: AbortSignal): Promise<Result<string[]>> {
		const ran = await this.#channel.run(ref.id, ["sh", "-c", LOCKDOWN_SCRIPT, "sh", display], { timeoutMs: this.#timeouts.execMs, ...(signal ? { signal } : {}) });
		if (!ran.ok) return ran;
		if (ran.value.exitCode !== 0) return fail("refused", `making Orgo's desktop sockets root's alone in ${ref.name} failed (exit ${ran.value.exitCode}): ${ran.value.output.trim().slice(0, 200)}`);
		return ok(ran.value.output.split("\n").flatMap((line) => (line.startsWith("locked ") ? [line.slice("locked ".length).trim()] : [])));
	}

	/**
	 * Orgo's PRIMARY autocutsel ended (PRIMARY_SYNC_SCRIPT), and the create's note on it. One left running costs a cut its
	 * paste, not the desktop: one that outlives its SIGTERM, a pgrep that fails, or a channel that can't run the script is a
	 * warning in the note, and the create goes on. An abort alone fails it.
	 */
	async #endPrimarySync(ref: ComputerRef, signal?: AbortSignal): Promise<Result<string>> {
		const stillRunning = (pid: string) => `Orgo's PRIMARY autocutsel is still running (${pid}): selecting text after a cut replaces the clipboard, so linux.files.move may paste text`;
		const ran = await this.#channel.run(ref.id, ["sh", "-c", PRIMARY_SYNC_SCRIPT], { timeoutMs: this.#timeouts.execMs, ...(signal ? { signal } : {}) });
		if (!ran.ok) return ran.error.code === "aborted" ? ran : ok(stillRunning(`pid could not be read: ${ran.error.message}`));
		const { exitCode, output } = ran.value;
		if (exitCode !== 0) {
			const left = /^autocutsel (.+) outlived SIGTERM$/m.exec(output)?.[1].trim().split(/\s+/);
			return ok(stillRunning(left ? `pid ${left.join(", ")}` : `pid could not be read: ${output.trim().slice(0, 200) || `exit ${exitCode}`}`));
		}
		const ended = /^ended (.+)$/m.exec(output)?.[1].trim().split(/\s+/) ?? [];
		return ok(
			ended.length > 0
				? `Orgo's PRIMARY autocutsel ended (pid ${ended.join(", ")}), so a text selection no longer replaces the clipboard; its CLIPBOARD one runs on for the VNC viewer`
				: "no PRIMARY autocutsel ran in Orgo's desktop",
		);
	}

	/** The TCP ports root listens on in Orgo's own network, sorted, read through the channel. */
	async #rootPorts(ref: ComputerRef, signal?: AbortSignal): Promise<Result<number[]>> {
		const read = await this.#channel.run(ref.id, ["sh", "-c", PORTS_SCRIPT], { timeoutMs: this.#timeouts.execMs, ...(signal ? { signal } : {}) });
		if (!read.ok) return read;
		if (read.value.exitCode !== 0) return fail("refused", `reading the ports root listens on in ${ref.name} failed (exit ${read.value.exitCode}): ${read.value.output.trim().slice(0, 200)}`);
		const ports = read.value.output
			.split("\n")
			.map((line) => Number(line.trim()))
			.filter((port) => Number.isSafeInteger(port) && port > 0 && port < 65536);
		return ok([...new Set(ports)].sort((a, b) => a - b));
	}

	/** The probe's targets on the computer's own loopbacks: every port given and every declared agent port, on 127.0.0.1 and ::1. */
	#agentTargets(ports: readonly number[]): string[] {
		return [...new Set([...ports, ...ORGO_AGENT_PORTS])].sort((a, b) => a - b).flatMap((port) => [`127.0.0.1:${port}`, `[::1]:${port}`]); // key-gate: loopback-rule the computer's own loopbacks, where Orgo's agent listens and its tools must be refused
	}

	/** What the computer holds, in words, for a daemon that does not answer: init running or not, its socket, its log's tail. */
	async #status(ref: ComputerRef, signal?: AbortSignal): Promise<string> {
		const read = await this.#channel.run(ref.id, ["sh", "-c", STATUS_SCRIPT, "sh", DAEMON_IN_COMPUTER, `${SOCKET_DIR}/computerd.sock`, START_LOG], { timeoutMs: this.#timeouts.execMs, ...(signal ? { signal } : {}) });
		if (!read.ok) return `its status could not be read (${read.error.message})`;
		return read.value.output.trim().split("\n").map((line) => line.trim()).join("; ").slice(0, 600);
	}

	/** Polls Orgo until it reads the computer running, within createMs. */
	async #untilRunning(ref: ComputerRef, signal?: AbortSignal): Promise<Result<void>> {
		const until = Date.now() + this.#timeouts.createMs;
		let last = "unread";
		for (;;) {
			const read = await this.#get(ref.id, signal);
			if (!read.ok) return read;
			last = read.value.status;
			if (last === "running") return ok(undefined);
			if (!RUNNING.has(last)) return vendorFail("orgo",`Orgo read ${ref.name} ${last}, not running`);
			if (Date.now() >= until) return fail("timeout", `Orgo did not read ${ref.name} running within ${seconds(this.#timeouts.createMs)}; it last read ${last}`);
			await pause(this.#timeouts.pollMs, signal);
			if (signal?.aborted) return fail("aborted", "create was aborted while Orgo made the computer");
		}
	}

	/** The labels file written as root, readable by all, writable by root alone. */
	async #writeLabels(ref: ComputerRef, file: LabelsFile, signal?: AbortSignal): Promise<Result<void>> {
		const written = await this.#channel.run(ref.id, ["sh", "-c", LABELS_SCRIPT, "sh", LABELS_FILE, JSON.stringify(file)], { timeoutMs: this.#timeouts.execMs, ...(signal ? { signal } : {}) });
		if (!written.ok) return written;
		return written.value.exitCode === 0 ? ok(undefined) : fail("refused", `writing ${LABELS_FILE} in ${ref.name} failed (exit ${written.value.exitCode}): ${written.value.output.trim().slice(0, 300)}`);
	}

	/** The labels file, read through the channel. */
	async #readLabels(ref: ComputerRef, signal?: AbortSignal): Promise<Result<LabelsFile>> {
		const read = await this.#channel.run(ref.id, ["sh", "-c", LABELS_READ_SCRIPT, "sh", LABELS_FILE], { timeoutMs: this.#timeouts.execMs, ...(signal ? { signal } : {}) });
		if (!read.ok) return read;
		if (read.value.exitCode !== 0) return fail("refused", `${ref.name} has no labels file ${LABELS_FILE} to read (exit ${read.value.exitCode})`);
		const file = labelsOf(read.value.output, LABELS_FILE);
		return typeof file === "string" ? fail("refused", `${ref.name}: ${file}`) : ok(file);
	}

	/**
	 * The daemon's report (hello with the desktop groups, its credentials, home and binary) and the probe, which refuses
	 * on an answer from any target and records a silent accept in the notes it returns. `gate`, on an init just started:
	 * the daemon's own probe is network none's gate too (isolation.ts readNetworkGate), and a gate that fails refuses
	 * before any target is tried; "tripwire" leaves the targets to create's tripwire (#prepare), "now" tries them here.
	 */
	async #checkInside(connection: ComputerConnection, name: string, ports: readonly number[], signal?: AbortSignal, gate?: "tripwire" | "now"): Promise<Result<string[]>> {
		const found = await daemonDrift(connection, this.#daemonExpected(), this.#timeouts.helloMs, signal, gate === undefined ? undefined : "none");
		if (!found.ok) return found;
		if (gate !== undefined && found.value.length > 0) return fail("refused", `it did not match its spec: ${found.value.join("; ")}`);
		if (gate === "tripwire") return ok([]);
		const probe = await this.#probe(connection, name, ports, signal);
		if (!probe.ok) return probe;
		const drift = [...found.value, ...probeNetworkDrift(probe.value)];
		return drift.length === 0 ? ok(probeNotes(probe.value, "none")) : fail("refused", `it did not match its spec: ${drift.join("; ")}`);
	}

	/** Init's deadline and its most for an agent's own computer started at now: maxLifetimeMs out, and none in practice. */
	#ownedInit(now: number): { deadline: string; maxDeadline: string } {
		return { deadline: new Date(now + this.#maxLifetimeMs).toISOString(), maxDeadline: OWNED_MAX_DEADLINE };
	}

	#daemonExpected(): DaemonExpected {
		const { kind, groups } = this.capabilities();
		return { version: VERSION, uid: this.#uid, gid: this.#gid, arch: "amd64", kind, groups };
	}

	#bounded(ms: number, signal?: AbortSignal): AbortSignal {
		return signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
	}

	/** `computerd probe` through the daemon, as the tool user: the outside targets, and Orgo's agent's ports (ports and the declared ones) on both loopbacks. */
	async #probe(connection: ComputerConnection, name: string, ports: readonly number[], signal?: AbortSignal): Promise<Result<ProbeReport>> {
		const { probeMs } = this.#timeouts;
		const argv = [DAEMON_IN_COMPUTER, "probe", ...[...this.#probeTargets, ...this.#agentTargets(ports)].flatMap((target) => ["--connect", target])];
		const ran = await connection.client.call("exec.run", { argv, timeoutMs: probeMs }, { signal: this.#bounded(probeMs + 5_000, signal) });
		if (!ran.ok) {
			if (signal?.aborted) return fail("aborted", `the probe in ${name} was aborted`);
			return fail(ran.error.code === "aborted" ? "timeout" : ran.error.code, `the probe in ${name} failed: ${ran.error.message}`);
		}
		const { exitCode, stdout, stderr, timedOut } = ran.value;
		if (timedOut) return fail("timeout", `the probe in ${name} did not end within ${seconds(probeMs)}`);
		if (exitCode !== 0) return fail("refused", `the probe in ${name} exited with ${exitCode}: ${Buffer.from(stderr, "base64").toString("utf8").trim().slice(0, 300)}`);
		const report = probeReportOf(stdout);
		return "not" in report ? fail("refused", `the probe in ${name} ${report.not}`) : ok(report);
	}

	/** One connection to the daemon through the channel's stdio bridge, after hello, unchecked. */
	async #open(ref: ComputerRef, signal?: AbortSignal, helloMs = this.#timeouts.helloMs): Promise<Result<ComputerConnection> & { notListening?: true }> {
		const bridge = await this.#channel.stdio(ref.id, ["sh", "-c", childCommands().stdio], { timeoutMs: helloMs, ...(signal ? { signal } : {}) });
		if (!bridge.ok) return bridge;
		const stream = bridge.value;
		const client = new DaemonClient({ readable: stream.readable, writable: stream.writable });
		let closed: Promise<void> | undefined;
		const close = () =>
			(closed ??= (async () => {
				client.close();
				await stream.close();
			})());
		const hello = await client.call("hello", { client: `@parcha/agentrun-computer ${VERSION}` }, { signal: this.#bounded(helloMs, signal) });
		if (!hello.ok) {
			await close();
			if (signal?.aborted) return fail("aborted", `hello to the daemon in ${ref.name} was aborted`);
			if (hello.error.code === "aborted") return fail("timeout", `the daemon in ${ref.name} did not answer hello within ${seconds(helloMs)}`);
			if (hello.error.code !== "gone") return hello;
			return { ...vendorFail("orgo",`cannot reach the daemon in ${ref.name}: ${stream.said() || hello.error.message}`), notListening: true };
		}
		return ok({ client, hello: hello.value, close });
	}

	/** #open, tried again while the bridge finds no daemon listening, until hello or helloMs in all. */
	async #openWhenListening(ref: ComputerRef, signal?: AbortSignal): Promise<Result<ComputerConnection>> {
		const until = Date.now() + this.#timeouts.helloMs;
		for (;;) {
			const opened = await this.#open(ref, signal, Math.max(1, until - Date.now()));
			if (opened.ok || !opened.notListening || signal?.aborted || Date.now() + LISTEN_RETRY_MS >= until) return opened;
			await pause(LISTEN_RETRY_MS, signal);
		}
	}

	/** Orgo's record of a computer; not_found once Orgo no longer has it. */
	/** Orgo's record of a computer. The workspace is read first, so #ours knows it for every record read. */
	async #get(id: string, signal?: AbortSignal): Promise<Result<OrgoComputer>> {
		const workspace = await this.#workspace.read(signal);
		if (!workspace.ok) return workspace;
		const read = await this.#rest.request<OrgoComputer>("GET", `/computers/${encodeURIComponent(id)}`, { timeoutMs: this.#timeouts.requestMs, ...(signal ? { signal } : {}) });
		if (!read.ok) return read;
		if (typeof read.value?.name !== "string" || typeof read.value.status !== "string") return vendorFail("orgo",`Orgo's record of ${id} has no name or status`);
		return ok(read.value);
	}

	/** Whether Orgo's record is a computer of this provider: its name's shape, in this workspace. */
	#ours(record: OrgoComputer, name?: string): boolean {
		// A ref's name matches by its stable part: extend renames the computer with its new deadline.
		// A Windows or macOS computer in the workspace is the desktop provider's (orgo-desktop.ts), where Orgo says its os.
		return (
			nameParts(record.name) !== undefined &&
			this.#workspace.id !== undefined &&
			(record.workspace_id ?? record.project_id) === this.#workspace.id &&
			(name === undefined || sameComputer(record.name, name)) &&
			record.status !== "deleted" &&
			(record.os === undefined || record.os === "linux")
		);
	}

	/** This provider's computer for ref, as Orgo reads it, or why not. */
	async #own(ref: ComputerRef, signal?: AbortSignal): Promise<Result<OrgoComputer>> {
		const read = await this.#get(ref.id, signal);
		if (!read.ok) return read.error.code === "not_found" ? fail("not_found", `no Orgo computer is ${ref.name} (${ref.id})`) : read;
		if (!this.#ours(read.value, ref.name)) return fail("not_found", `no Orgo computer of this provider named ${ref.name} has the id ${ref.id}`);
		return read;
	}

	/** Deletes a computer create gives up on, and waits until Orgo no longer has it. Never signalled: it outlives an abort. */
	async #abandon(ref: ComputerRef, error: ComputerError): Promise<Result<never>> {
		this.#requests.end(requestOf(ref.name));
		const deleted = await this.#delete(ref);
		return fail(error.code, `the computer ${ref.name} ${deleted.ok ? "was deleted" : `could not be deleted (${deleted.error.message}); Orgo ends it at its end`}: ${error.message}`);
	}

	/** Every computer of this workspace with the name create gave: for a create whose answer never came. Best effort, in words. */
	async #deleteNamed(name: string): Promise<string> {
		const listed = await this.#desktops();
		if (!listed.ok) return `; a computer named ${name} may be left (${listed.error.message}), which Orgo ends at its end`;
		const found = listed.value.filter((one) => one.name === name);
		if (found.length === 0) return `; no computer named ${name} is in the workspace`;
		const said = [];
		for (const one of found) {
			const deleted = await this.#delete({ id: one.id, name });
			said.push(deleted.ok ? `${one.id} was deleted` : `${one.id} may be left (${deleted.error.message})`);
		}
		return `; the computer named ${name}: ${said.join("; ")}`;
	}

	/** An agent's computer's ledger entry, put; a ledger that fails is a failure in words. */
	async #keep(entry: OrgoLedgerEntry): Promise<Result<void>> {
		try {
			await this.#ledger.put(entry);
			return ok(undefined);
		} catch (error) {
			return vendorFail("orgo", `the ledger of agents' computers could not be written: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/** Every agent's computer's ledger entry, by id. */
	async #entries(): Promise<Result<Map<string, OrgoLedgerEntry>>> {
		try {
			return ok(new Map((await this.#ledger.list()).map((entry) => [entry.id, entry])));
		} catch (error) {
			return vendorFail("orgo", `the ledger of agents' computers could not be read: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/** A deleted computer's ledger entry, gone; best effort, since the computer is gone whatever the ledger says. */
	async #forget(id: string): Promise<void> {
		try {
			await this.#ledger.remove(id);
		} catch {
			// A stale entry names a computer Orgo no longer has: list never shows it.
		}
	}

	/**
	 * An agent's computer deleted under `claim` (ReleaseContext): its entry taken first, only while it carries exactly the
	 * claim's run and epoch and no attach or detach holds it (takeEntry, only), so a claim that made it and lost it never
	 * deletes it from under a later claim. A delete Orgo refused lets the entry go again; one Orgo took forgot it already.
	 */
	#claimedDelete(ref: ComputerRef, name: string, claim: ComputerClaim, signal?: AbortSignal): Promise<Result<void>> {
		const owner = nameParts(name)?.owner;
		if (owner === undefined) return Promise.resolve(fail("refused", `${ref.name} is a run's computer: a delete under a claim is an agent's own computer's alone, so it is left as it is`));
		return inTurn(this.#owning, ref.id, async () => {
			const taken = await takeEntry(this.#ledger, ref, owner, claim, "being deleted", { only: true });
			if (!taken.ok) return taken;
			const deleted = await this.#delete(ref, signal);
			if (deleted.ok) return deleted;
			const left = await this.#entries();
			return left.ok && !left.value.has(ref.id) ? deleted : andSettled(deleted, await settleEntry(this.#ledger, ref, taken.value));
		});
	}

	/**
	 * DELETE, tried again while Orgo answers 409 (waking) or 5xx, then the wait until Orgo no longer has the computer. A
	 * delete is idempotent (one Orgo no longer has is done), and Orgo answers 500 "Failed to delete computer" to deletes
	 * of several computers at once with the computer left running, which a later DELETE deletes.
	 */
	async #delete(ref: ComputerRef, signal?: AbortSignal): Promise<Result<void>> {
		const { requestMs, pollMs, goneMs } = this.#timeouts;
		for (let tries = 1; ; tries++) {
			const deleted = await this.#rest.request("DELETE", `/computers/${encodeURIComponent(ref.id)}`, { timeoutMs: requestMs });
			if (deleted.ok || deleted.error.code === "not_found") break;
			const status = (deleted as { status?: number }).status;
			const again = status === 409 || (status !== undefined && status >= 500);
			if (!again || tries >= DELETE_TRIES) return deleted;
			await pause(pollMs);
		}
		await this.#forget(ref.id);
		const until = Date.now() + goneMs;
		let last = "unread";
		for (;;) {
			const read = await this.#get(ref.id, signal);
			if (!read.ok && read.error.code === "not_found") return ok(undefined);
			if (read.ok && read.value.status === "deleted") return ok(undefined);
			if (!read.ok && read.error.code !== "timeout") return fail(read.error.code, `release of ${ref.name}: reading it back failed (${read.error.message})`);
			last = read.ok ? read.value.status : read.error.message;
			if (Date.now() >= until) return fail("timeout", `${ref.name} was still there ${seconds(goneMs)} after its delete; Orgo last read ${last}`);
			await pause(pollMs, signal);
			if (signal?.aborted) return fail("aborted", `the wait for ${ref.name} to go was aborted; Orgo last read ${last}`);
		}
	}

	/** The workspace's computers, as Orgo lists them. */
	async #desktops(signal?: AbortSignal): Promise<Result<OrgoComputer[]>> {
		const workspace = await this.#workspace.read(signal);
		if (!workspace.ok) return workspace;
		const id = workspace.value;
		const read = await this.#rest.request<{ desktops?: unknown }>("GET", `/workspaces/${encodeURIComponent(id)}`, { timeoutMs: this.#timeouts.listMs, ...(signal ? { signal } : {}) });
		if (!read.ok) return read;
		const desktops = read.value?.desktops;
		if (!Array.isArray(desktops)) return vendorFail("orgo",`Orgo's workspace ${id} lists no computers array`);
		return ok(desktops.filter((one): one is OrgoComputer => typeof one?.id === "string" && typeof one.name === "string").map((one) => ({ ...one, workspace_id: id })));
	}

	/** The live view: screen.watch on a connection of the watch's own (daemonWatch), never Orgo's VNC (proxy only). */
	watch(ref: ComputerRef, handlers: ScreenWatchHandlers, options?: WatchOptions): Promise<Result<ScreenWatch>> {
		return daemonWatch(this, ref, handlers, options);
	}

	async connect(ref: ComputerRef): Promise<Result<ComputerConnection>> {
		const problem = refProblem(ref);
		if (problem) return fail("invalid", problem);
		const found = await this.#own(ref);
		if (!found.ok) return found;
		if (found.value.status !== "running") return fail("refused", `${ref.name} is ${found.value.status}, not running: its daemon does not run`);
		const opened = await this.#open(ref);
		if (!opened.ok) return opened;
		const { kind, groups } = this.capabilities();
		const drift = helloDrift(opened.value.hello, { version: VERSION, kind, groups, arch: "amd64" });
		if (drift.length === 0) return opened;
		await opened.value.close();
		return fail("refused", `the daemon in ${ref.name} does not match this provider: ${drift.join("; ")}`);
	}

	async attach(ref: { id: string } | { labels: Record<string, string> }, { signal, claim }: AttachContext = {}): Promise<Result<AttachedComputer>> {
		const given = (typeof ref === "object" && ref !== null ? ref : {}) as { id?: unknown; labels?: unknown };
		if ((given.id === undefined) === (given.labels === undefined)) return fail("invalid", "attach takes { id } or { labels }, one of them");
		if (given.id !== undefined) {
			if (typeof given.id !== "string" || !COMPUTER_ID.test(given.id)) return fail("invalid", `${String(given.id)} is not an Orgo computer id`);
			const read = await this.#get(given.id, signal);
			if (!read.ok) return read.error.code === "not_found" ? fail("not_found", `no Orgo computer has the id ${given.id}`) : read;
			if (!this.#ours(read.value)) return fail("not_found", `no Orgo computer of this provider has the id ${given.id}`);
			return this.#attached(read.value, signal, claim);
		}
		const problem = filterProblem(given.labels);
		if (problem) return fail("invalid", problem);
		const labels = given.labels as Record<string, string>;
		if (Object.keys(labels).length === 0) return fail("invalid", "attach by labels needs at least one label");
		const listed = await this.list(labels, { signal });
		if (!listed.ok) return listed;
		const words = JSON.stringify(labels);
		if (listed.value.length === 0) return fail("not_found", `no Orgo computer has the labels ${words}`);
		if (listed.value.length > 1) return fail("invalid", `${listed.value.length} computers match the labels ${words}: ${listed.value.map((info) => info.ref.name).join(", ")}`);
		const found = await this.#own((listed.value[0] as ComputerInfo).ref, signal);
		if (!found.ok) return found;
		return this.#attached(found.value, signal, claim);
	}

	/**
	 * The drift check of a computer attach did not make: its labels file, the truth, held to its name, then its daemon
	 * and the probe, as at create. One that drifts is refused and left as it is. A computer that does not run is
	 * refused: reading it from inside would wake it. An agent's own computer is the exception: attaching it is asking
	 * for it. Its ledger entry is taken for the claim first, busy (takeEntry), before anything is done to the computer;
	 * one a detach suspended is then resumed (#wake), its memory and init with it; its daemon is moved on or installed
	 * again (#ownedInside); and it is marked held in the ledger last (settleEntry), by this attach alone, while the entry
	 * is still the one it holds. An attach that resumed it and then fails suspends it again, as it was found (#putBack).
	 * This process's attaches and detaches of one agent's computer are taken in turn; another process's are refused while
	 * this one holds the entry, so no attach or detach ends the programs or sleep of another's.
	 */
	async #attached(record: OrgoComputer, signal?: AbortSignal, claim?: ComputerClaim): Promise<Result<AttachedComputer>> {
		const ref = { id: record.id, name: record.name };
		const parts = nameParts(record.name) as Parts;
		if (parts.owner === undefined) {
			if (claim !== undefined) return fail("refused", claimProblem(ref.name, undefined, undefined, claim) as string);
			if (record.status !== "running") return fail("refused", `${ref.name} is ${record.status}: its labels file and daemon are read from inside, and a read would wake it`);
			return this.#checked(record, parts, signal);
		}
		const owner = parts.owner;
		return inTurn(this.#owning, ref.id, async (waited) => {
			// Read again after waiting: the attach or detach before this one may have resumed or suspended it.
			const now = waited ? await this.#own(ref, signal) : ok(record);
			if (!now.ok) return now;
			const taken = await takeEntry(this.#ledger, ref, owner, claim, "being attached");
			if (!taken.ok) return taken;
			const lease = taken.value;
			const woke = now.value.status !== "running";
			const attached = await this.#resumed(now.value, parts, lease, woke, signal, claim);
			if (!attached.ok && woke) return this.#putBack(ref, lease, attached.error);
			// Marked held (no longer detached) once attached; a failed attach that woke nothing leaves it as it was.
			return andSettled(attached, await settleEntry(this.#ledger, ref, lease, attached.ok ? ({ detachedAt: _held, ...held }) => held : undefined));
		});
	}

	/**
	 * An agent's own computer, its entry taken: resumed when it was not running; under a claim, its labels file carries
	 * the claim's run and epoch from now on, as the ledger does; then checked.
	 */
	async #resumed(record: OrgoComputer, parts: Parts, lease: EntryLease, woke: boolean, signal?: AbortSignal, claim?: ComputerClaim): Promise<Result<AttachedComputer>> {
		const ref = { id: record.id, name: record.name };
		if (woke) {
			const woken = await this.#wake(ref, record.status, signal);
			if (!woken.ok) return woken;
		}
		if (claim !== undefined) {
			// Its labels file is written under the claim only while this attach still holds the entry, however long the wake took.
			if (woke) {
				const renewed = await renewEntry(this.#ledger, ref, lease, "being attached");
				if (!renewed.ok) return renewed;
			}
			const read = await this.#readLabels(ref, signal);
			if (!read.ok) return read;
			const written = await this.#writeLabels(ref, { ...read.value, labels: lease.entry.labels }, signal);
			if (!written.ok) return written;
		}
		return this.#checked(record, parts, signal, lease);
	}

	/**
	 * An agent's own computer this attach resumed, suspended again once the attach fails, best effort, as release detach
	 * suspends it, so it is left as it was found; its ledger entry still says when it was detached (takeEntry kept it).
	 * One another claim has taken since is that claim's, and runs on. Never signalled: it outlives an abort.
	 */
	async #putBack(ref: ComputerRef, lease: EntryLease, error: ComputerError): Promise<Result<never>> {
		const renewed = await renewEntry(this.#ledger, ref, lease, "being put back to sleep by an attach that failed");
		if (!renewed.ok) return fail(error.code, `${error.message}; ${ref.name} runs on, not suspended again: ${renewed.error.message}`);
		const suspended = await this.#suspend(ref);
		const failed = fail(error.code, `${error.message}; ${ref.name}, which this attach resumed, ${suspended.ok ? "was suspended again, as it was found" : `could not be suspended again (${suspended.error.message})`}`);
		return andSettled(failed, await settleEntry(this.#ledger, ref, lease));
	}

	/** The labels file, the truth, held to the name, then the daemon and the probe: the drift check of #attached. `lease`:
	 *  an agent's computer's ledger entry as this attach holds it, for its daemon's replacement. */
	async #checked(record: OrgoComputer, parts: Parts, signal?: AbortSignal, lease?: EntryLease): Promise<Result<AttachedComputer>> {
		const ref = { id: record.id, name: record.name };
		const file = await this.#readLabels(ref, signal);
		if (!file.ok) return file;
		const found: string[] = [];
		const { labels } = file.value;
		if (typeof file.value.name !== "string" || !sameComputer(file.value.name, record.name)) found.push(`name: Orgo's is ${record.name}, the labels file's ${show(file.value.name)}`);
		if ((parts.owner ?? "") !== ownerHashOfLabels(labels)) found.push(`owner: the name's owner hash ${show(parts.owner)} is not the labels file's owner ${show(labels[OWNER_LABEL])}`);
		const run = labels[RUN_LABEL];
		// An agent's own computer is no run's: its name carries no run or epoch, whatever run made it.
		if (parts.owner === undefined && (parts.run ?? "") !== (typeof run === "string" && run !== "" ? runHash(run) : "")) found.push(`run: the name's run hash ${show(parts.run)} is not the labels file's run ${show(run)}`);
		if (parts.owner === undefined && (parts.epoch ?? "") !== (labels[EPOCH_LABEL] ?? "")) found.push(`epoch: the name says ${show(parts.epoch)}, the labels file ${show(labels[EPOCH_LABEL])}`);
		const deadline = parts.owner === undefined ? new Date(file.value.deadline) : undefined;
		if (deadline !== undefined && Number.isNaN(deadline.getTime())) found.push(`deadline: the labels file reads ${show(file.value.deadline)}, not a time`);
		if (parts.owner !== undefined && file.value.deadline !== NO_DEADLINE) found.push(`deadline: an agent's own computer has none, and the labels file reads ${show(file.value.deadline)}`);
		let notes: string[] = [];
		if (found.length === 0) {
			// lease is given for an agent's own computer alone (#resumed).
			const inside = lease === undefined ? await this.#inside(ref, signal) : await this.#ownedInside(ref, file.value, lease, signal);
			if (!inside.ok && inside.error.code !== "refused") return inside;
			if (!inside.ok) found.push(inside.error.message.replace(/^it did not match its spec: /, ""));
			else notes = inside.value;
		}
		if (found.length > 0) return fail("refused", `the computer ${ref.name} does not match this provider, so attach refuses it and it is left as it is: ${found.join("; ")}`);
		// The daemon's hello passed the drift check, which holds its kind to this provider's.
		const { kind } = this.capabilities();
		return ok({
			...ref,
			spec: {
				image: file.value.image,
				user: `${this.#uid}:${this.#gid}`,
				network: "none",
				...(file.value.cpus === undefined ? {} : { cpus: file.value.cpus }),
				...(file.value.memoryMb === undefined ? {} : { memoryMb: file.value.memoryMb }),
				workdir: WORK,
				...(deadline === undefined ? {} : { deadline }),
				kind,
				...ownerReadBack(labels),
			},
			...(notes.length > 0 ? { notes } : {}),
		});
	}

	/** A run's computer's daemon and the probe, as at create: the probe's notes. */
	async #inside(ref: ComputerRef, signal?: AbortSignal): Promise<Result<string[]>> {
		const ports = await this.#rootPorts(ref, signal);
		if (!ports.ok) return ports;
		const opened = await this.#open(ref, signal);
		if (!opened.ok) return opened;
		try {
			return await this.#checkInside(opened.value, ref.name, ports.value, signal);
		} finally {
			await opened.value.close();
		}
	}

	/**
	 * An agent's own computer's daemon: init's deadline moved maxLifetimeMs out (deadline.extend), then checked as at
	 * create. One that does not answer (init ended at its deadline: the desktop was detached past maxLifetimeMs), answers
	 * as another version (the package was upgraded while it was detached), or whose deadline no longer moves (init is
	 * ending) is installed and started again over the same disk (#replaceDaemon). A run's computer is never replaced
	 * (#inside): its daemon is its run's, and one that drifts refuses the attach.
	 */
	async #ownedInside(ref: ComputerRef, file: LabelsFile, lease: EntryLease, signal?: AbortSignal): Promise<Result<string[]>> {
		const ports = await this.#rootPorts(ref, signal);
		if (!ports.ok) return ports;
		const opened = await this.#open(ref, signal);
		if (!opened.ok) return opened.notListening ? this.#replaceDaemon(ref, file, lease, "its daemon did not answer (init had ended)", signal) : opened;
		let stale: string | undefined;
		try {
			const { client, hello } = opened.value;
			if (hello.version !== VERSION) stale = `its daemon was version ${hello.version}, not this provider's ${VERSION}`;
			else {
				const at = new Date(Date.now() + this.#maxLifetimeMs).toISOString();
				const extended = await client.call("deadline.extend", { at }, { signal: this.#bounded(this.#timeouts.helloMs, signal) });
				// invalid: init's deadline is already later than at (maxLifetimeMs was lowered since), and it is kept.
				if (!extended.ok && extended.error.code === "unsupported") stale = `its init's deadline no longer moved (${extended.error.message})`;
				else if (!extended.ok && extended.error.code !== "invalid") return fail(extended.error.code, `init's deadline in ${ref.name} did not move to ${at}: ${extended.error.message}`);
				else return await this.#checkInside(opened.value, ref.name, ports.value, signal);
			}
		} finally {
			await opened.value.close();
		}
		return this.#replaceDaemon(ref, file, lease, stale, signal);
	}

	/**
	 * An agent's own computer's daemon installed and started again, its disk kept: the old init stopped by its exact
	 * processes, which ends its programs (STOP_INIT_SCRIPT), then every step create takes (#prepare: the upload, the
	 * install with its sha256 read back, the X socket, the labels file, root's ports, the lockdown, init, its first
	 * connection and the drift check). The attach's busy marker is renewed first (renewEntry), only while the ledger entry
	 * is still the one this attach holds (`lease`): an attach that lost it (its marker went stale and another took the
	 * computer) stops nothing, so an older attach never stops the init a newer one started. The probe's notes, after one
	 * that says the daemon was replaced and why.
	 */
	async #replaceDaemon(ref: ComputerRef, file: LabelsFile, lease: EntryLease, why: string, signal?: AbortSignal): Promise<Result<string[]>> {
		let daemon: DaemonRead;
		try {
			daemon = daemonAt(this.#daemonPath);
		} catch {
			return fail("not_found", `${ref.name}'s daemon needs replacing, since ${why}, and there is no daemon binary at ${this.#daemonPath}: run pnpm --filter @parcha/agentrun-computer run build:daemon`);
		}
		const renewed = await renewEntry(this.#ledger, ref, lease, "its daemon being replaced by an attach");
		if (!renewed.ok) return fail(renewed.error.code, `${ref.name}'s daemon needs replacing, since ${why}, and is left as it is: ${renewed.error.message}`);
		const stopped = await this.#channel.run(ref.id, ["sh", "-c", STOP_INIT_SCRIPT, "sh", DAEMON_IN_COMPUTER], { timeoutMs: this.#timeouts.execMs, ...(signal ? { signal } : {}) });
		if (!stopped.ok) return stopped;
		if (stopped.value.exitCode !== 0) return fail("refused", `${ref.name}'s daemon needs replacing, since ${why}, and its old init could not be stopped (exit ${stopped.value.exitCode}): ${stopped.value.output.trim().slice(0, 200)}`);
		const prepared = await this.#prepare(ref, "running", file, daemon, signal, this.#ownedInit(Date.now()));
		if (!prepared.ok) return fail(prepared.error.code, `replacing ${ref.name}'s daemon, since ${why}, failed: ${prepared.error.message}`);
		return ok([`the daemon in ${ref.name} was replaced with this provider's ${VERSION}, its disk kept, since ${why}`, ...prepared.value]);
	}

	/**
	 * An agent's own computer that a detach suspended, resumed for its attach: Orgo's resume (its memory back, computerd
	 * init still running), then running. One stopped outside this provider comes back from its disk alone, with no init:
	 * Orgo's start, and the daemon is then installed again (#ownedInside).
	 */
	async #wake(ref: ComputerRef, status: string, signal?: AbortSignal): Promise<Result<void>> {
		const how = status === "suspended" || status === "suspending" ? "resume" : status === "frozen" || status === "stopped" ? "start" : undefined;
		if (how === undefined && !RUNNING.has(status)) return fail("refused", `${ref.name} is ${status}: no resume or start brings it back`);
		if (how !== undefined) {
			const woken = await this.#rest.request("POST", `/computers/${encodeURIComponent(ref.id)}/${how}`, { body: {}, timeoutMs: this.#timeouts.createMs, ...(signal ? { signal } : {}) });
			if (!woken.ok) return fail(woken.error.code, `${ref.name} could not ${how} for its attach: ${woken.error.message}`);
		}
		return this.#untilRunning(ref, signal);
	}

	/**
	 * Every computer of this provider in the workspace that carries all of these labels. The run and the epoch are read
	 * from the name, with nothing run in a computer, so a stopped one is listed too; any other label is read from the
	 * labels file of a running computer (a stopped one is not woken, so it proves no such label and is left out).
	 */
	async list(labels: Record<string, string>, { signal }: CallContext = {}): Promise<Result<ComputerInfo[]>> {
		const problem = filterProblem(labels);
		if (problem) return fail("invalid", problem);
		const listed = await this.#desktops(signal);
		if (!listed.ok) return listed;
		const others = Object.keys(labels).filter((key) => key !== RUN_LABEL && key !== EPOCH_LABEL);
		// An agent's computers' labels are the ledger's: read once, only when the workspace holds one.
		const owned = listed.value.some((record) => nameParts(record.name)?.owner !== undefined) ? await this.#entries() : ok(new Map<string, OrgoLedgerEntry>());
		if (!owned.ok) return owned;
		const infos: ComputerInfo[] = [];
		for (const record of listed.value) {
			const parts = nameParts(record.name);
			// Orgo's workspace listing names each desktop's os: a Windows or macOS one is the desktop provider's
			// (orgo-desktop.ts), never this one's to list or its janitor's to sweep.
			if (parts === undefined || record.status === "deleted" || (record.os !== undefined && record.os !== "linux")) continue;
			const ref = { id: record.id, name: record.name };
			const running = RUNNING.has(record.status);
			// An agent's computer: every label from its ledger entry, with nothing run inside, whatever its state; no deadline.
			if (parts.owner !== undefined) {
				const view = ownedListing(owned.value.get(record.id), labels);
				if (view === undefined) continue;
				infos.push({ ref, deadline: undefined, state: running ? "running" : "stopped", network: "none", ...view });
				continue;
			}
			if (labels[OWNER_LABEL] !== undefined || labels[OWNER_SERVER_LABEL] !== undefined) continue;
			if (labels[RUN_LABEL] !== undefined && parts.run !== runHash(labels[RUN_LABEL])) continue;
			if (labels[EPOCH_LABEL] !== undefined && parts.epoch !== labels[EPOCH_LABEL]) continue;
			// The name keeps the run's hash, not the run: listed with no run to match, the hash is given, so a caller (serve's
			// janitor) can still tell whose run a computer is.
			let read: Record<string, string> = {
				...(labels[RUN_LABEL] !== undefined ? { [RUN_LABEL]: labels[RUN_LABEL] } : parts.run !== undefined ? { [RUN_HASH_LABEL]: parts.run } : {}),
				...(parts.epoch !== undefined ? { [EPOCH_LABEL]: parts.epoch } : {}),
			};
			// The janitor's deadline is the name's, which every name this provider makes carries. One with none is listed
			// with none, and the janitor ends it (a run's computer with no deadline it can read).
			const deadline = parts.deadline;
			if (others.length > 0) {
				if (record.status !== "running") continue;
				const file = await this.#readLabels(ref, signal);
				if (!file.ok) continue;
				if (!others.every((key) => file.value.labels[key] === labels[key])) continue;
				read = { ...file.value.labels };
			}
			infos.push({ ref, labels: read, deadline, state: running ? "running" : "stopped", network: "none" });
		}
		return ok(infos);
	}

	/** none, read back by the probe from inside, as the tool user; a change is refused: none is the one network here. */
	/** Settings' test: one read of the workspace's computers (list with no label to read from inside), which makes nothing. */
	async testConnection(context: CallContext = {}): Promise<Result<{ detail: string }>> {
		return listTested("Orgo", await this.list({}, context));
	}

	/** Settings' pick of ORGO_WORKSPACE_ID (workspaceId): every workspace the key's account sees, by name. Makes nothing. */
	keyChoices(option: string, { signal }: CallContext = {}): Promise<Result<KeyChoice[]>> {
		return workspaceChoices(this.#rest, option, { timeoutMs: this.#timeouts.requestMs, ...(signal ? { signal } : {}) });
	}

	async network(ref: ComputerRef, policy?: NetworkSpec, { signal }: CallContext = {}): Promise<Result<NetworkPolicy>> {
		const problem = refProblem(ref);
		if (problem) return fail("invalid", problem);
		if (policy !== undefined && policy !== "none") return fail("refused", networkRefused(policy));
		const found = await this.#own(ref, signal);
		if (!found.ok) return found;
		if (found.value.status !== "running") return fail("refused", `${ref.name} is ${found.value.status}: its network is read from inside, and a read would wake it`);
		const ports = await this.#rootPorts(ref, signal);
		if (!ports.ok) return ports;
		const opened = await this.#open(ref, signal);
		if (!opened.ok) return opened;
		try {
			const probe = await this.#probe(opened.value, ref.name, ports.value, signal);
			if (!probe.ok) return probe;
			if (probe.value.reached.length > 0) return ok({ other: `created with network none, yet from inside an answer came back from ${probe.value.reached.join(", ")}` });
			return ok("none");
		} finally {
			await opened.value.close();
		}
	}

	/**
	 * delete: idempotent, a computer Orgo no longer has is done; it waits until Orgo no longer has it. detach, for an
	 * agent's own computer alone: Orgo's suspend, its memory and disk saved, read back suspended. No stop: a run's
	 * computer is deleted.
	 */
	async release(ref: ComputerRef, how: ReleaseHow, { signal, claim }: ReleaseContext = {}): Promise<Result<void>> {
		const problem = refProblem(ref);
		if (problem) return fail("invalid", problem);
		if (how !== "stop" && how !== "delete" && how !== "detach") return fail("invalid", `release is "stop", "delete" or "detach", not ${String(how)}`);
		if (how === "stop") return fail("unsupported", "an Orgo computer has no stop that this provider declares: release it with delete, or detach an agent's own");
		const read = await this.#get(ref.id);
		if (!read.ok) return read.error.code === "not_found" && how === "delete" ? ok(undefined) : read;
		if (read.value.status === "deleted") return how === "delete" ? ok(undefined) : fail("not_found", `${ref.name} is deleted: there is nothing to detach`);
		if (!this.#ours(read.value, ref.name)) return fail("not_found", `no Orgo computer of this provider is ${ref.name} (${ref.id}), so it is left as it is`);
		if (how === "delete") {
			// The request's computer is ended here: a later create of it is refused exists, never made again.
			if (claim === undefined) {
				this.#requests.end(requestOf(read.value.name));
				return this.#delete(ref, signal);
			}
			const deleted = await this.#claimedDelete(ref, read.value.name, claim, signal);
			if (deleted.ok) this.#requests.end(requestOf(read.value.name));
			return deleted;
		}
		const owner = nameParts(read.value.name)?.owner;
		if (owner === undefined) return fail("refused", `${ref.name} is a run's computer, not an agent's own: it is deleted at its release, never detached`);
		// In turn with this process's attaches, and holding the ledger entry from before the suspend until it is marked
		// detached (takeEntry, settleEntry), so no attach resumes it meanwhile and an attach under way refuses this detach.
		return inTurn(this.#owning, ref.id, async (waited) => {
			const taken = await takeEntry(this.#ledger, ref, owner, undefined, "being detached");
			if (!taken.ok) return taken;
			const now = waited ? await this.#own(ref, signal) : ok(read.value);
			const suspended = !now.ok ? now : now.value.status === "suspended" ? ok(undefined) : await this.#suspend(ref, signal);
			return andSettled(suspended, await settleEntry(this.#ledger, ref, taken.value, suspended.ok ? (entry) => ({ ...entry, detachedAt: entry.detachedAt ?? new Date().toISOString() }) : undefined));
		});
	}

	/** Orgo's suspend, the computer's memory and disk saved, then the wait until Orgo reads it suspended. */
	async #suspend(ref: ComputerRef, signal?: AbortSignal): Promise<Result<void>> {
		const suspended = await this.#rest.request<{ status?: unknown }>("POST", `/computers/${encodeURIComponent(ref.id)}/suspend`, { timeoutMs: this.#timeouts.createMs, ...(signal ? { signal } : {}) });
		if (!suspended.ok) return fail(suspended.error.code, `${ref.name} could not be suspended for its agent: ${suspended.error.message}`);
		// 202 suspending: its memory is still being saved. Read until Orgo says suspended.
		const until = Date.now() + this.#timeouts.goneMs;
		for (;;) {
			const now = await this.#get(ref.id, signal);
			if (!now.ok) return now;
			if (now.value.status === "suspended") return ok(undefined);
			if (Date.now() >= until) return fail("timeout", `${ref.name} was not suspended ${seconds(this.#timeouts.goneMs)} after its suspend; Orgo last read ${now.value.status}`);
			await pause(this.#timeouts.pollMs, signal);
			if (signal?.aborted) return fail("aborted", `the wait for ${ref.name} to be suspended was aborted`);
		}
	}

	/**
	 * Moves the deadline to now + ttlMs, never earlier and never past the most the labels file holds (create's time plus
	 * the cap): Orgo's end first, in whole hours with an Idempotency-Key, so it never ends the computer before init does;
	 * then init's deadline; then the name's, from the time init took; then the labels file. The result is the deadline
	 * init took. A computer's extends are taken in turn: each reads the deadline the one before it left, so a shorter one
	 * is refused as earlier, never renaming the computer back to an earlier deadline the janitor would trust.
	 */
	extend(ref: ComputerRef, ttlMs: number, context: CallContext = {}): Promise<Result<{ deadline: Date }>> {
		return inTurn(this.#extending, typeof ref?.id === "string" ? ref.id : "", () => this.#extend(ref, ttlMs, context));
	}

	async #extend(ref: ComputerRef, ttlMs: number, { signal }: CallContext = {}): Promise<Result<{ deadline: Date }>> {
		const problem = refProblem(ref);
		if (problem) return fail("invalid", problem);
		if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) return fail("invalid", "extend takes ttlMs, a whole number of milliseconds above 0");
		const found = await this.#own(ref, signal);
		if (!found.ok) return found;
		if (nameParts(found.value.name)?.owner !== undefined) return fail("refused", `${ref.name} is an agent's own computer: it has no deadline to move`);
		if (found.value.status !== "running") return fail("refused", `${ref.name} is ${found.value.status}, not running`);
		const file = await this.#readLabels(ref, signal);
		if (!file.ok) return file;
		const most = Date.parse(file.value.maxDeadline);
		const current = Date.parse(file.value.deadline);
		const target = Date.now() + ttlMs;
		if (Number.isNaN(most) || target > most) return fail("limit", `${new Date(target).toISOString()} is past ${file.value.maxDeadline}, the most this computer may live`);
		// An extend never shortens a computer's life: one that would is refused in words, and nothing moves.
		if (target < current) return fail("refused", `${new Date(target).toISOString()} is earlier than ${ref.name}'s deadline ${file.value.deadline}: an extend never moves it earlier; nothing moved`);
		if (target === current) return ok({ deadline: new Date(current) });
		const end = typeof found.value.ends_at === "string" ? Date.parse(found.value.ends_at) : Number.NaN;
		if (!Number.isNaN(end) && end < target) {
			const hours = Math.ceil((target - end) / HOUR);
			const moved = await this.#rest.request("POST", `/computers/${encodeURIComponent(ref.id)}/extend`, { body: { hours }, headers: { "idempotency-key": randomUUID() }, timeoutMs: this.#timeouts.requestMs, ...(signal ? { signal } : {}) });
			if (!moved.ok) return fail(moved.error.code, `Orgo's end did not move, so nothing did: ${moved.error.message}`);
		}
		// Init's deadline next, then the janitor's, in the name (a rename, its stable part kept), from the time init took:
		// the name, init and the labels file then agree. A step that fails leaves the janitor ending the computer no later
		// than init, never after it.
		const opened = await this.#open(ref, signal);
		if (!opened.ok) return fail(opened.error.code, `Orgo's end moved, and init's deadline did not: ${opened.error.message}`);
		let took: Date;
		try {
			const at = new Date(target).toISOString();
			const extended = await opened.value.client.call("deadline.extend", { at }, { signal: this.#bounded(this.#timeouts.helloMs, signal) });
			if (!extended.ok) return fail(extended.error.code, `Orgo's end moved, and init's deadline did not: ${extended.error.message}`);
			const answered = Date.parse(extended.value.at);
			took = new Date(Number.isNaN(answered) ? at : answered);
		} finally {
			await opened.value.close();
		}
		// The name's deadline never moves back: a name that already holds this deadline or a later one is kept.
		const parts = nameParts(found.value.name) as { stable: string; deadline?: Date };
		const name = parts.deadline !== undefined && parts.deadline.getTime() >= Math.ceil(took.getTime() / 1000) * 1000 ? found.value.name : withDeadline(parts.stable, took);
		if (name !== found.value.name) {
			const renamed = await this.#rest.request("PATCH", `/computers/${encodeURIComponent(ref.id)}`, { body: { name }, timeoutMs: this.#timeouts.requestMs, ...(signal ? { signal } : {}) });
			if (!renamed.ok) return fail(renamed.error.code, `init's deadline moved to ${took.toISOString()}, and the deadline in ${found.value.name} did not: ${renamed.error.message}`);
		}
		const written = await this.#writeLabels(ref, { ...file.value, name, deadline: took.toISOString() }, signal);
		if (!written.ok) return fail(written.error.code, `init's deadline moved to ${took.toISOString()}, and the labels file did not: ${written.error.message}`);
		return ok({ deadline: took });
	}
}

/**
 * An OrgoProvider from its options alone, its key included: it reads no environment. Serve passes apiKey from its
 * ORGO_API_KEY setting and its workspace; the conformance module reads COMPUTER_ORGO_* (settingsFromEnv).
 */
export function create(options: OrgoProviderOptions & { os?: "linux" }): OrgoProvider;
export function create(options: OrgoDesktopOptions & { os: "windows" | "macos" }): OrgoDesktopProvider;
export function create(options: (OrgoProviderOptions & { os?: "linux" }) | (OrgoDesktopOptions & { os: "windows" | "macos" })): OrgoProvider | OrgoDesktopProvider;
export function create(options: (OrgoProviderOptions & { os?: "linux" }) | (OrgoDesktopOptions & { os: "windows" | "macos" })): OrgoProvider | OrgoDesktopProvider {
	const os = (options as { os?: unknown } | undefined)?.os;
	if (os === "windows" || os === "macos") return new OrgoDesktopProvider(options as OrgoDesktopOptions);
	if (os !== undefined && os !== "linux") throw new Error(`os is "linux" (the default), "windows" or "macos", not ${JSON.stringify(os)}`);
	const { os: _os, ...linux } = options as OrgoProviderOptions & { os?: "linux" };
	return new OrgoProvider(linux);
}

export type { OrgoChannel, OrgoStart, OrgoStream, OrgoWebSocketFactory } from "./orgo-channel.js";
