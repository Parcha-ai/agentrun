// The shared machine-host adapter: new HostedProvider(host, options) is a whole ComputerProvider over a vendor's
// MachineHost (../host.ts). The vendor answers create, get, list, delete and exec about its own machines; everything a
// computer is beyond that is here, once, for every vendor: the spec's check, the computer's name from its create's
// request id (one create per request: a retry finds the first), the daemon's upload, install and sha256 read-back,
// the Archil mount, init's start (detached, or the machine's main process on a pid1 host), the stdio bridge, the
// read-back inside the computer (the daemon's credentials and network, the display, the network-none probe), the wait
// for the listing, list and attach, the network (fixed at create), the deadline and extend, delete-then-wait-gone, the
// sweep of a create whose answer never came, and the words of every refusal.
import { createHash, randomBytes } from "node:crypto";
import { type BigIntStats, closeSync, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { gzip } from "node:zlib";
import { ATTACH_EGRESS_ENV, ATTACH_PATH, type AttachHub, attachEgressOf, DAEMON_PATH, MACHINE_TOKEN_SOURCE, type MachineTokens, refusedError } from "../attach.js";
import { UnaskedTries } from "../client.js";
import { CreateRequests, endedWords, otherSpecWords, readBackDiffer } from "../create-requests.js";
import { noDaemonWords } from "../daemon-fix.js";
import { DAEMON_VERSION } from "../daemon-version.js";
import { dialVolumesRefusal, mountsOf, syncs } from "../descriptor.js";
import { type DesktopOptions, desktopOf, startDisplay } from "../desktop.js";
import { COMPUTER_LABEL, DAEMON_IN_COMPUTER, DEADLINE_LABEL, diagnosisOf, helloDrift, type ProbeReport, probeNetworkDrift, probeNotes, probeReportOf, show, WORK } from "../drift.js";
import { BACKSTOP_MARGIN_MS, type BakedImage, type HostCall, type HostFacts, type Machine, type MachineHost, type MachineRequest } from "../host.js";
import { builtImageName, type ImageSpec, imageSpecIssues } from "../image-spec.js";
import { declaredNetwork, readOwnNetwork, TOOL_USER } from "../isolation.js";
import { releaseOlder, runServerMatches } from "../janitor.js";
import type { KindCapabilities } from "../kinds.js";
import { EPOCH_LABEL, epochOf, IDLE_TTL_LABEL, OWNER_LABEL, OWNER_SERVER_LABEL, ownerLabels, ownerOf, RUN_LABEL, RUN_SERVER_LABEL, RUN_START_LABEL, serverRequestId } from "../labels.js";
import type { LastingState } from "../lasting.js";
import { checkMount, type SharedDisk, type MountKind, type MountReadBack, type Unmounted } from "../mount.js";
import {
	ARCHIL_TOOL_UID,
	type ArchilEgress,
	type ArchilMount,
	type ArchilRoot,
	type ArchilForce,
	type ArchilTakeOver,
	FOLDER_GONE_WAIT_MS,
	type FolderHolder,
	archilEgressOf,
	archilLabels,
	archilMount,
	archilRefusals,
	archilRelease,
	archilSync,
	claimEpoch,
	endPrograms,
	MOUNT_LABEL,
	type MountDistance,
	mountDistance,
	mountDrift,
	type ProviderNote,
	type RecordedFolder,
	readMount,
	recordedFolder as recordedFolderOf,
	recordedMount,
	SYNC_LABELS,
	sharedCommands,
	syncingClient,
} from "../mount-archil.js";
import { type EntryLease, type OrgoLedger, type OrgoLedgerEntry, orgoMemoryLedger, ownerHashOfLabels, ownerReadBack, renewEntry, settleEntry, takeEntry } from "../orgo-names.js";
import {
	type AttachedComputer,
	type AttachContext,
	type ConnectContext,
	type MountWatch,
	type BulkRecoveryFilter,
	type CallContext,
	type ExistingComputer,
	type ExistingContext,
	type ComputerCapabilities,
	type ComputerClaim,
	type ComputerConnection,
	type ComputerInfo,
	type ComputerProvider,
	type ComputerRef,
	type ComputerResources,
	type ComputerSpec,
	type CreateContext,
	type ListContext,
	type CreatedComputer,
	type CreateMark,
	checkGpu,
	checkTenure,
	checkVolumes,
	marked,
	ownerProblem,
	type NetworkPolicy,
	type NetworkSpec,
	type PortOpen,
	type Refusal,
	type ReleaseContext,
	type ReleaseHow,
	runLifetimeMs,
	VOLUME_NAME,
} from "../provider.js";
import type { ComputerClient, DaemonMethod, DaemonMethods } from "../protocol.js";
import { type ComputerError, failAs, failFor, ok, type Result, specRefused } from "../result.js";
import { daemonWatch, type ScreenWatch, type ScreenWatchHandlers, type WatchOptions } from "../screen-watch.js";
import { countTested } from "../test-connection.js";
import { waitUntil } from "../wait.js";
import { bounded, CALL_SLACK_MS, hostCall, type Opened, openBridge, pause, rootOf, runToExit, seconds, untilAborted, uploadThroughExec, words } from "./process.js";
import { downloadingConnection } from "./download.js";
import { isPackedKey, isWhole, PACKED_NAME, packLabels, unpackLabels } from "./values.js";
import { EGRESS_POLICY, EGRESS_PROXY_USER, EGRESS_RELAY, HOSTED_ALLOW, NETWORK_LABEL, networkFormOf, networkOfForm, networkRefusal, publicEgressOf, throughProxy } from "./network.js";
import {
	ARCHIL_GATE,
	BAKED_START,
	bakedStart,
	closedCommand,
	closedSocketsOf,
	type DaemonExpected,
	type DaemonReads,
	daemonDrift,
	daemonReads,
	diagnoseCommand,
	FOLDER_MISSING,
	FOLDER_READ_ONLY,
	folderCommand,
	type HostedCommands,
	hostedCommands,
	initFlags,
	INSTALL_LINE,
	INSTALL_REFUSED,
	installerOf,
	NOT_HELD,
	portCommands,
	READ_CLOSED,
	READY_DONE,
	runningStdioCommand,
	START_REFUSED,
	volumesCommand,
} from "./scripts.js";
import { BAKE_BUILD_MS, BAKE_KEEP_MS, BakeFailed, bakedOf, bakeKey, bakeOnce, evict, refuse, refused, SEED_LABEL, SEED_LIFETIME_MS, staleBakes } from "./bake.js";

/**
 * The daemon binary read once per file as it is now, with its sha256: every create and bake of the process reads it.
 * The file is known by its device, inode, size, mtime and ctime: a writer may put the size and mtime back (npm's fixed
 * mtime, rsync -t, cp -p, a reused inode), but no writer sets the ctime, and every write moves it.
 */
const DAEMONS = new Map<string, DaemonRead & { key: string }>();

/**
 * The daemon as read (daemonAt): its bytes, their sha256, and gz(), their gzip for the upload, made on the first ask in
 * zlib's own threads and the same promise on every ask after it, as long as the read is kept. The machine is sent the
 * gzip and unpacks it as root (./scripts.ts install); the sha256 read back is the daemon's, unpacked in place.
 */
export interface DaemonRead {
	daemon: Buffer;
	sha256: string;
	gz(): Promise<Buffer>;
}

const gzipOf = (daemon: Buffer) => new Promise<Buffer>((done, failed) => gzip(daemon, { level: 6 }, (error, packed) => (error ? failed(error) : done(packed))));

/**
 * The daemon's gzip as one caller waits for it: gz()'s shared promise raced against the caller's signal, and never
 * cancelled (another create may be waiting on it). undefined once signal aborts, so a start cut while the gzip is still
 * being made sends nothing to its machine; a gzip that failed answers its error. No bound of its own: the gzip is this
 * process's CPU, with no I/O to hang on.
 */
export function gzWithin(gz: DaemonRead["gz"], signal?: AbortSignal): Promise<{ packed: Buffer } | { error: unknown } | undefined> {
	return untilAborted(
		gz().then(
			(packed) => ({ packed }),
			(error: unknown) => ({ error }),
		),
		[signal],
	);
}

/**
 * How old a file's ctime is before a read of it is kept: a write in the same tick of the filesystem's clock as the
 * read leaves every number the same, so a file written that recently is read again by the next create.
 */
const DAEMON_SETTLED_NS = 3_000_000_000n;

const daemonKey = ({ dev, ino, size, mtimeNs, ctimeNs }: BigIntStats) => `${dev} ${ino} ${size} ${mtimeNs} ${ctimeNs}`;

/**
 * The daemon at path, from DAEMONS where the file is the one read; else read through one descriptor, statted before and
 * after its bytes, and kept only where both stats agree and its ctime is DAEMON_SETTLED_NS old. A gzip that fails lets
 * its read go, so the next create reads and gzips it again. Throws where there is no file to read.
 */
export function daemonAt(path: string): DaemonRead {
	const known = DAEMONS.get(path);
	if (known !== undefined && known.key === daemonKey(statSync(path, { bigint: true }))) return known;
	const fd = openSync(path, "r");
	try {
		const before = fstatSync(fd, { bigint: true });
		const daemon = readFileSync(fd);
		const after = fstatSync(fd, { bigint: true });
		const key = daemonKey(after);
		let packed: Promise<Buffer> | undefined;
		const read: DaemonRead & { key: string } = {
			key,
			daemon,
			sha256: createHash("sha256").update(daemon).digest("hex"),
			gz: () => {
				if (packed === undefined) {
					packed = gzipOf(daemon);
					packed.catch(() => {
						if (DAEMONS.get(path) === read) DAEMONS.delete(path);
					});
				}
				return packed;
			},
		};
		if (key === daemonKey(before) && BigInt(Date.now()) * 1_000_000n - after.ctimeNs >= DAEMON_SETTLED_NS) DAEMONS.set(path, read);
		else DAEMONS.delete(path);
		return read;
	} finally {
		closeSync(fd);
	}
}

/**
 * A pause that ends early when signal aborts, never rejects, and holds no process open (its timer unref'd): between
 * its polls, the listing's check after create answers (#untilListed), which no caller's signal stops, keeps no script
 * running. A listing call in flight still does until it returns, within listMs; no new one starts after listedMs.
 */
const idle = (ms: number, signal: AbortSignal) =>
	new Promise<void>((done) => {
		const timer = setTimeout(finish, ms);
		timer.unref();
		function finish() {
			clearTimeout(timer);
			signal.removeEventListener("abort", finish);
			done();
		}
		if (signal.aborted) finish();
		else signal.addEventListener("abort", finish, { once: true });
	});

/** What a seed keeps of its lifetime for its delete: the snapshot is bounded by the rest. */
const SEED_MARGIN_MS = 20_000;

/** The longest each kind of call may take, and the pauses between polls. */
export interface HostedTimeouts {
	/** One control-plane call: get, delete, a timer, a bridge's start. */
	requestMs: number;
	/** The vendor's create, and the wait until the machine runs. */
	createMs: number;
	/** The daemon's upload. */
	uploadMs: number;
	/** The install command, and init's start. */
	execMs: number;
	/** From a connect's start to the daemon's hello, and each read-back call after it. */
	helloMs: number;
	/** The probe, run through the daemon: it takes at most 20 s (10 s to connect, 10 s to answer, every target at once). */
	probeMs: number;
	/** One whole listing, every page; each listed machine's get after it has requestMs. */
	listMs: number;
	/** From a delete to get answering none for the machine. */
	goneMs: number;
	/**
	 * The first pause between two reads while release waits; the pauses double up to 5 s. The longest pause between two
	 * listings while the check after a create looks for the new computer: those start at 150 ms and double up to it.
	 */
	pollMs: number;
	/**
	 * How long the check after a create looks for the new computer in the vendor's listing. Create never waits for it:
	 * until the listing shows the computer, list() and a retry of its request read it by its id. A computer still not
	 * listed then is read by its id: one that reads running with its labels is kept, since a vendor's listing may trail
	 * its create (Daytona's is eventually consistent); any other is deleted. Either is said on onNote.
	 */
	listedMs: number;
	/**
	 * The listing's stability window: the check after a create ends once the listing has shown the new computer on two
	 * consecutive polls, the first of them at least this long before the last, and on every poll between.
	 */
	listedStableMs: number;
	/** Each root step of an Archil mount (the preflight, mount or revoke, serve), and its checkin at release. */
	mountMs: number;
	/** How long attach waits for a pause still under way to end before it resumes the machine. */
	parkedMs: number;
}

export interface HostedOptions {
	/** For a host that keeps an agent's computer: its current claim and detach time, shared across provider instances. */
	ledger?: OrgoLedger;
	/** desktop: an X server started through the daemon; linux (default): no screen. */
	kind?: "desktop" | "linux";
	/** The display and its X server, for kind desktop. Default Xvfb on :0, 1280x800. */
	desktop?: DesktopOptions;
	/** The longest lifetime check takes; at most facts.maxLifetimeMs, which is its default. */
	maxLifetimeMs?: number;
	/** The daemon binary for the host's arch on this machine. Default this package's dist/computerd-linux-<arch>. */
	daemonPath?: string;
	/**
	 * Who the daemon runs as, uid:gid in numbers, never root. Default 2510:2510 (TOOL_USER), a uid no vendor process
	 * holds: init refuses to start while another process does.
	 */
	daemonUser?: string;
	timeouts?: Partial<HostedTimeouts>;
	/**
	 * The addresses the probe tries, to show none of them answers a computer with network none: host:port over TCP, or
	 * host:port/udp, a DNS query over UDP.
	 */
	probeTargets?: string[];
	/**
	 * Told what is no failure of the call it came from: a release that did not let an Archil folder go cleanly, or a new
	 * computer the vendor's listing still left out at listedMs (kept, or deleted where a read by its id finds it not running).
	 */
	onNote?: ProviderNote;
	/**
	 * The egress gateway an Archil computer's archil client reaches Archil through, `<IPv4 gateway>:<mount lane>:<data
	 * lane>` such as 192.0.2.40:18100:42050 (archilEgressOf): for a vendor whose machines reach Archil only through it.
	 * Given to the helper's mount and revoke. Unset or empty, the client reaches Archil as the machine's network allows.
	 */
	archilEgress?: string;
	/** Experimental. Allow a whole Archil disk on a provider verified for shared mounts. Off by default. */
	sharedMount?: boolean;
	/**
	 * The relay a dial machine reaches this server through, `<IPv4 relay>:<port>` such as 192.0.2.40:18443
	 * (attachEgressOf): for a vendor whose machines reach only addresses the operator allows. A dial machine is booted with
	 * it as AGENTRUN_ATTACH_EGRESS, and its daemon fetch and attach socket both open TCP to it, speaking TLS and HTTP to
	 * the public host through it. Unset or empty, they go to the public host; a host whose machines don't dial ignores it.
	 */
	attachEgress?: string;
	/**
	 * The operator's public egress, `<IPv4>:<port>` such as 192.0.2.40:8443 (publicEgressOf): for a vendor whose machines
	 * reach only addresses the operator allows. A computer with a network (open, or a list) has its egress proxy send each
	 * tunnel to port 443 (HTTP or SOCKS5 CONNECT) there once every check has passed, in place of the checked public
	 * address, with the program's bytes unchanged, so the operator's gate admits by the ClientHello's server name, which
	 * the proxy holds to the host its checks passed (another name, none, or an IP literal, and the tunnel is closed with
	 * nothing sent); init takes it as --public-egress. Plain HTTP and every other port dial the checked address. Unset or empty, nothing
	 * changes; a computer with no network has no proxy and ignores it.
	 */
	publicEgress?: string;
	/** What a host whose facts.connect is "dial" needs: create refuses without it, before any call to the vendor, in words
	 *  that name serve's one-process start (a runner apart from the server has none). */
	dial?: HostedDial;
	/**
	 * Computers started from an image with the daemon baked in (./bake.ts), where the host has a bake hook
	 * (MachineHost.bake) and runs commands (exec): on by default. An image is baked beside a create that installs the
	 * daemon, from a seed machine made for that alone, and the creates after it start from it, the daemon read back
	 * there and held to their sha256. prefix names the image and its seed, `<prefix>-<8 hex>-<daemon's sha256, 12>`, the 8
	 * hex the account, host and image's (#bakeName): the same name in every process, so one that starts again finds the
	 * image (MachineBake.find) instead of baking another. Default agentrun-seed. sweepAfterMs: where the vendor keeps
	 * images until they are deleted (MachineBake.images), each bake deletes its group's images of other daemon builds
	 * unused (or, where the vendor reports no use, made) more than this long ago; default 7 days (BAKE_KEEP_MS). false:
	 * every computer installs the daemon. An Archil computer always does.
	 */
	bake?: false | { prefix?: string; sweepAfterMs?: number };
}

/** The server a dial host's machines reach, and what it holds of them (MachineHost facts.connect "dial"). */
export interface HostedDial {
	/**
	 * The server's public address, AGENTRUN_PUBLIC_URL: https://, which the vendor's machines must reach (http:// only on
	 * 127.0.0.1, for tests). They dial its /v2/computers/attach and fetch the daemon from its /v2/computers/daemon, which
	 * serves the build at this provider's daemonPath. Empty or unset: create refuses, in words.
	 */
	url?: string;
	/** The server's machine tokens: one minted at each create, revoked at its delete. */
	tokens: MachineTokens;
	/** The server's AttachHub, which the server's attach route gives each minted machine's socket. */
	hub: Pick<AttachHub, "online" | "connection" | "revoke" | "refused">;
}

const VERSION: string = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
export const NAME_LABEL = `${COMPUTER_LABEL}.name`;
/** The image create was asked for: a vendor may report another name for it (a template's id). */
export const IMAGE_LABEL = `${COMPUTER_LABEL}.image`;
/** The most extend may move the deadline to: create's time plus the cap, by this machine's clock, as init was given. */
export const MAX_LABEL = `${COMPUTER_LABEL}.max-deadline`;
/** A GPU computer's GPUs, type:count: a retry and attach read them here, so no vendor need read them back. */
export const GPU_LABEL = `${COMPUTER_LABEL}.gpu`;
/** A computer's named volumes (ComputerSpec.volumes): a hash of its map, so a retry of its request held to other volumes,
 *  or none, is refused rather than handed the computer that mounts these. Absent for none. */
export const VOLUMES_LABEL = `${COMPUTER_LABEL}.volumes`;
/** The hash VOLUMES_LABEL records: sha256 over the map's paths and names, sorted by path, cut to 16 hex. */
const volumesHash = (volumes: Readonly<Record<string, string>>): string =>
	createHash("sha256").update(JSON.stringify(Object.entries(volumes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))).digest("hex").slice(0, 16);
const NAME =/^computer-[0-9a-f]{12}$/;
const MACHINE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/;
const USER = /^(\d+):(\d+)$/;
/** A spec's user, where the host takes one: a uid, or uid:gid, in numbers (a uid alone is its own gid). */
const SPEC_USER = /^(\d+)(?::(\d+))?$/;
const MAX_ID = 4_294_967_294;
/** The most a delete of a parked computer waits for it to run again and let its folder go: under the 60 s its callers
 *  give the whole delete. */
const LET_GO_PARKED_MS = 30_000;
/** The provider whose own disks an Archil mount is of: the one that may pause a computer with such a mount. */
const ARCHIL_VENDOR = "archil";
const DEFAULTS: HostedTimeouts = {
	requestMs: 30_000,
	createMs: 120_000,
	uploadMs: 120_000,
	execMs: 60_000,
	helloMs: 30_000,
	probeMs: 30_000,
	listMs: 60_000,
	goneMs: 120_000,
	pollMs: 1_000,
	listedMs: 15_000,
	listedStableMs: 1_000,
	mountMs: 120_000,
	// A first pause writes all of the memory: up to 229 s measured on an Archil 4 vCPU / 8 GB box with 6 GB in use.
	parkedMs: 1_800_000,
};
/** The adapter's timeouts, the caller's over its defaults: what a host reads for its own requestMs or pollMs. */
export const timeoutsOf = (timeouts: Partial<HostedTimeouts> = {}): HostedTimeouts => ({ ...DEFAULTS, ...timeouts });
/** The user an Archil computer's tools run as: the image's agentrun-tool, with no sudo and no capability. */
const ARCHIL_USER = `${ARCHIL_TOOL_UID}:${ARCHIL_TOOL_UID}`;
const RELEASE_POLL_MAX_MS = 5_000;
const LISTED_POLL_MS = 150;
const LISTED_ROUNDS = 2;
const LISTEN_RETRY_MS = 250;
const START_POLL_MS = 500;
/**
 * How long create's connection waits for the computer's first connect (#keep). A real host's bridge holds node's event
 * loop while it is open, so a process that creates a computer and never connects to it or releases it would be held
 * open by it for good; a first lease no connect took by then is closed. A caller connects at once after create, so the
 * bound is short; it is fixed, not requestMs, because it bounds how long such a process lingers, not a vendor's call.
 */
const KEPT_UNTAKEN_MS = 10_000;
/** How much of agentrun-dial's output a dial failure carries (MachineHost.dialLog): its last lines, cut to these characters. */
const DIAL_LOG_LINES = 10;
const DIAL_LOG_CHARS = 800;
/**
 * agentrun-dial's exits after which it may be started once more in its machine (MachineHost.redial): its fetch failed
 * (3), or its init never listened and was ended (5). Neither leaves anything of it running; any other exit is final.
 */
const DIAL_AGAIN: ReadonlySet<number> = new Set([3, 5]);
/** agentrun-dial's exit for a daemon whose sha256 is not the one this release expects (box/install.sh): the server it was
 *  fetched from runs another release, so the create fails daemon_mismatch, and no machine started again finds a match. */
const DIAL_DAEMON_MISMATCH = 4;
/** What a daemon_mismatch create needs, after its cause. */
const DAEMON_MISMATCH_NEEDS = "this runner and the server the daemon is fetched from must run the same release";
/** The step by which a dial's wait goes past createMs while agentrun-dial runs and writes, up to twice createMs. */
const DIAL_STEP_MS = 30_000;
/** What a dial machine needs, after the cause of a dial failure. */
const DIAL_NEEDS = "the machine must reach that address, and run agentrun-dial (the box image's entrypoint while AGENTRUN_ATTACH_URL is set, or the provider's own start of it)";
/**
 * A machine token anywhere in what agentrun-dial wrote, not the tail of a longer word (`restart_…`): a dial timeout's
 * words carry `<token>` in its place.
 */
const MACHINE_TOKEN = new RegExp(`(?<![A-Za-z0-9_-])${MACHINE_TOKEN_SOURCE}`, "g");
/**
 * The computerd build a hosted machine of arch runs: HostedProvider's default daemonPath, and the file serve's daemon
 * route serves, so the sha256 a dial machine checks (AGENTRUN_DAEMON_SHA256) is this file's.
 */
export function hostedDaemonPath(arch: "amd64" | "arm64"): string {
	return fileURLToPath(new URL(`../computerd-linux-${arch}`, import.meta.url));
}

/** The dial creates in flight per request name, keyed by the server's AttachHub (#inTurn). */
const DIAL_TURNS = new WeakMap<object, Map<string, Promise<void>>>();
/** The longest a Node timer or AbortSignal.timeout holds. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** The longest timeout the adapter takes: the race of a call bounded by it must still fit a Node timer. */
const MAX_TIMEOUT_MS = MAX_TIMER_MS - CALL_SLACK_MS;
const STAGING = "/tmp/agentrun-computerd-";
/**
 * Public anycast resolvers, by address: TCP to 443, and DNS over UDP to 53, the classic path out where TCP is dropped,
 * over IPv4 and IPv6.
 */
const DEFAULT_PROBE_TARGETS = ["1.1.1.1:443", "8.8.8.8:443", "[2606:4700:4700::1111]:443", "1.1.1.1:53/udp", "[2606:4700:4700::1111]:53/udp"];
/** A probe target: host:port, over TCP, or host:port/udp, a DNS query over UDP. */
const TARGET = /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+):[0-9]{1,5}(?:\/udp)?$/;
const OWNER_KEYS = new Set([OWNER_LABEL, OWNER_SERVER_LABEL, IDLE_TTL_LABEL]);
const CLAIM_KEYS = new Set([RUN_LABEL, EPOCH_LABEL, RUN_START_LABEL]);
/** Init requires an end. A pause can outlast any run deadline, so init must outlive the host's repeating pause
 *  timer too: the host bounds each stretch running and the janitor applies the owner's idle TTL while detached. */
const OWNED_DEADLINE = "9999-12-31T23:59:59.000Z";

/** The spec's fields the adapter passes on or holds itself: a size goes in the request, for the host's check to refuse. */
const SPEC_FIELDS = new Set(["image", "lifetimeMs", "network", "labels", "mount", "gpu", "owner", "cpus", "memoryMb", "volumes"]);

const policyWords = (policy: NetworkPolicy) => (typeof policy === "string" ? policy : "other" in policy ? policy.other : JSON.stringify(policy));
/** What makes a computer's labels smaller, in words: the list only where its network is one. */
const shorterWords = (labels: Record<string, string>) => `give a shorter image, mount folder${labels[NETWORK_LABEL]?.startsWith("allow:") ? ", network list" : ""} or labels`;
const alive = (state: Machine["state"]) => state !== "gone";
/** The codes of a create the vendor refused, which made nothing. */
const REFUSED_CREATE: ReadonlySet<ComputerError["code"]> = new Set(["invalid", "denied", "limit", "not_found", "refused", "unauthorized", "exists"]);
/**
 * Whether a create that failed with code may have made a machine, so the request's name is swept. A refusal made
 * nothing: a machine under the name then is another's (exists: another instance's create of the request), never
 * deleted. Any other failure (the vendor's, a timeout) may have made one, answered in time or after create gave up.
 */
export const mayHaveMade = (code: ComputerError["code"]) => !REFUSED_CREATE.has(code);

/** An ISO time a label holds, or undefined when it is missing or not the ISO time create writes. */
export function isoOf(written: string | undefined): Date | undefined {
	const at = written === undefined ? Number.NaN : Date.parse(written);
	return Number.isNaN(at) || new Date(at).toISOString() !== written ? undefined : new Date(at);
}

/**
 * When a machine ends: its deadline label, as the vendor reads it back. A vendor that keeps no label change reads it
 * as the end its timer moved to (E2B's get), so a restarted provider reads an extend all the same.
 */
export const deadlineOf = (machine: Pick<Machine, "labels">): Date | undefined => isoOf(machine.labels[DEADLINE_LABEL]);

/** A computer's own name as it was made here (computerNameFor), with what a vendor's adapter puts after it. */
const NAMED_HERE = /^computer-[0-9a-f]{12}(?:-|$)/;
/** What an existing machine that does not run is, for ComputerError.standing; one in a state its vendor has no known word
 *  for has none. */
const EXISTING_STANDING: Readonly<Partial<Record<LastingState, NonNullable<ComputerError["standing"]>>>> = {
	starting: "starting",
	pausing: "paused",
	paused: "paused",
	stopping: "stopped",
	stopped: "stopped",
	failed: "failed",
};

/** Only a machine this adapter made counts: its label, a name of its making, and the name asked for when one is. */
export const ours = (labels: Record<string, string> | undefined, name?: string) =>
	labels?.[COMPUTER_LABEL] === "1" && NAME.test(labels[NAME_LABEL] ?? "") && (name === undefined || labels[NAME_LABEL] === name);

/** The mount (an Archil mount, a synced folder) a computer's agentrun.mount label records, or undefined when it has none. */
function recordedFolder(labels: Record<string, string> | undefined): RecordedFolder | undefined {
	if (labels?.[MOUNT_LABEL] === undefined) return undefined;
	const mount = recordedMount(labels);
	return recordedFolderOf(labels, mount === undefined ? { other: `the label ${MOUNT_LABEL} records a mount this provider never makes` } : { mount });
}

function filterProblem(labels: unknown): string | undefined {
	if (typeof labels !== "object" || labels === null || Array.isArray(labels)) return "labels must map names to strings";
	for (const [key, value] of Object.entries(labels)) {
		if (typeof value !== "string") return `the label ${key} must be a string`;
		if (key === "" || key.includes("\0") || value.includes("\0")) return `the label ${JSON.stringify(key)} must be a non-empty name with no NUL byte`;
	}
	return undefined;
}

/** A spec's user as uid:gid in numbers, or undefined when it is not one. */
function specUserOf(value: unknown): string | undefined {
	const found = typeof value === "string" ? SPEC_USER.exec(value) : null;
	if (found === null) return undefined;
	const [uid, gid] = [Number(found[1]), Number(found[2] ?? found[1])];
	return uid <= MAX_ID && gid <= MAX_ID ? `${uid}:${gid}` : undefined;
}

/** Keep the GPU as requested, even when the vendor names a more specific model.
 * A machine without the create label can still report its assigned resources. */
function gpuOf(machine: Machine): Pick<ComputerSpec, "gpu"> {
	const written = machine.labels[GPU_LABEL];
	if (written === undefined) return machine.resources?.gpu ? { gpu: machine.resources.gpu } : {};
	const at = written.lastIndexOf(":");
	if (at < 1) return {};
	const count = Number(written.slice(at + 1));
	return isWhole(count) ? { gpu: { type: written.slice(0, at), count } } : {};
}

/** The caller's labels of a machine: every one but the adapter's own namespace and the mount's. */
const callerLabels = (labels: Record<string, string>) => Object.fromEntries(Object.entries(labels).filter(([key]) => key !== COMPUTER_LABEL && !key.startsWith(`${COMPUTER_LABEL}.`) && key !== MOUNT_LABEL));

/** What create made before the machine: its deadlines, its labels, the daemon as read (with its sha256 and gzip), and its scripts. */
interface Made extends DaemonRead {
	deadline: string;
	maxDeadline: string;
	labels: Record<string, string>;
	commands: HostedCommands;
	/** Who the daemon runs as, uid:gid: the provider's daemon user, or the spec's where the host takes one. */
	user: string;
	/** The baked image the machine was made from (./bake.ts), with its key; none: the spec's image, the daemon installed. */
	baked?: { key: string; image: string };
	/** The key to bake once this create answers, where its image is bakeable and none was there to start from. */
	bake?: string;
	/** The machine as the vendor's create answered it, where it did (MachineHost.create): read with no get. */
	machine?: Machine;
	/** When the vendor's create request was sent, where the machine holds nothing of the caller's until it runs (#launch). */
	bareSince?: number;
}

type Extend = (ref: ComputerRef, ttlMs: number, context?: CallContext) => Promise<Result<{ deadline: Date }>>;
type Port = (ref: ComputerRef, port: number, context?: CallContext) => Promise<Result<PortOpen>>;

/** One connection held by leases (shared): closed once every lease is closed, or by its own close. */
type Shared = { lease(): ComputerConnection; close(): Promise<void> };

/** A create refused before any call to the vendor, since this server can't take its machines' dial: code refused, what
 *  the server lacks (ComputerError.serverLacks), and the fix in words. */
const undialed = ({ problem, lacks }: { problem: string; lacks: "relay" | "public_url" }): Result<never> => ({ ok: false, error: { code: "refused", message: problem, serverLacks: lacks } });

/** The shared adapter's provider: a ComputerProvider whose vendor is host. */
export class HostedProvider implements ComputerProvider {
	readonly id: string;
	readonly version = DAEMON_VERSION;
	/** The vendor's machines, for the live sweep (conformance/sweep.ts); nothing else reaches past the provider to them. */
	readonly host: MachineHost;
	readonly extend?: Extend;
	readonly port?: Port;
	/** The host's descriptor's configuration of this provider's kind: its groups and GPUs. */
	readonly #configuration: KindCapabilities;
	readonly #label: string;
	readonly #ledger: OrgoLedger | undefined;
	readonly #fail: ReturnType<typeof failFor>;
	/** `error` in new words, as #fail names this provider, keeping the status its vendor answered with (failAs). */
	readonly #failAs = (error: ComputerError, message: string): Result<never> => failAs({ ...error, vendor: error.vendor ?? this.id }, message);
	readonly #daemonPath: string;
	readonly #kind: "desktop" | "linux";
	readonly #desktop: Required<DesktopOptions> | undefined;
	readonly #maxLifetimeMs: number;
	readonly #uid: string;
	readonly #gid: string;
	readonly #timeouts: HostedTimeouts;
	readonly #probeTargets: string[];
	readonly #onNote: ProviderNote | undefined;
	readonly #sharedMount: boolean;
	readonly #archilEgress: ArchilEgress | undefined;
	readonly #attachEgress: string | undefined;
	readonly #publicEgress: string;
	/** Each create in flight, and the names of the computers this provider ended (create-requests.ts). In memory alone:
	 *  past it, and past this process, the vendor's listing is what holds. */
	readonly #requests = new CreateRequests();
	/** Each computer's last extend, by machine id, while one runs: the next waits for it. */
	readonly #extending = new Map<string, Promise<void>>();
	/** What the vendor said a machine this create made was given (Machine.resources), by machine id, from its read once it
	 *  ran (#prepare) until the create answers with it (#createOnce). */
	readonly #given = new Map<string, ComputerResources>();
	/** The baked images this provider kept at its own settings (MachineBake.warm, or its own build or find), once each. */
	readonly #warmed = new Set<string>();
	/**
	 * The connection a create opened and checked from inside (#start), by machine id, on a host reached by bridges: bound
	 * to the computer's name, its first lease for the computer's first connect (#takeKept), shared with network none's
	 * tripwire probe. Closed, and gone from here, once every lease is closed, or when the machine is deleted (#kill) or
	 * released. untaken: the timer that closes the first lease no connect took within KEPT_UNTAKEN_MS.
	 */
	readonly #kept = new Map<string, { name: string; held: Shared; first: ComputerConnection | undefined; archil: boolean | SharedDisk; untaken: ReturnType<typeof setTimeout> }>();
	/** Network none's outside-address probe on a computer just started (#start), by machine id, from its start beside the
	 *  rest of create until the create answers with its tripwire (#createOnce). Never rejects. */
	readonly #wires = new Map<string, Promise<Result<ProbeReport>>>();
	/**
	 * Each computer create answered that the vendor's listing has not yet shown, by name to its machine id and the labels
	 * create gave it: a retry of its request finds it here, and list() reads it, by its id, where the listing would not
	 * show it yet. An entry goes once the listing's check sees the listing show the computer for its whole window
	 * (#checkListed; a retry's one listing never lets it go), a read by a retry or list() finds the machine gone or not
	 * this one, or release deletes it. This instance's alone: another instance's retry and list() go by the listing.
	 */
	readonly #keptUnlisted = new Map<string, { id: string; labels: Record<string, string> }>();
	/** The stop of each create's listing check still running (#checkListed), by machine id. */
	readonly #listing = new Map<string, AbortController>();
	/** A dial host's server: what its machines reach, and what holds their tokens and sockets. */
	readonly #dial: HostedDial | undefined;
	/** The host's descriptor's mounts as its machines reach this server (mountsOf): a dial host's take no Archil mount. */
	readonly #mounts: { mounts: MountKind[]; unmounted: Unmounted };
	/** The bakes' name prefix; none: no computer of this provider's starts from a baked image (HostedOptions.bake). */
	readonly #bakePrefix: string | undefined;
	/** The age past which a bake's sweep deletes its group's old builds (HostedOptions.bake sweepAfterMs). */
	readonly #sweepAfterMs: number;
	/**
	 * Where the host builds its bakes (MachineBake.build) for a child daemon: the entrypoint each build holds
	 * (scripts.ts bakedStart, which idles) and its sha256, a part of the bake's key and name.
	 */
	readonly #built: { script: string; sha256: string } | undefined;
	/**
	 * Each create's start of its last convergence, where the reads run beside the start (#createBeside), by machine id:
	 * called once the bridge's hello is sent, so the listing runs beside the reads from inside.
	 */
	readonly #bridged = new Map<string, () => void>();

	readonly listForBulkRecovery?: NonNullable<ComputerProvider["listForBulkRecovery"]>;

	constructor(host: MachineHost, options: HostedOptions) {
		const {
			kind = "linux",
			desktop = {},
			maxLifetimeMs = host.facts.maxLifetimeMs,
			daemonPath = hostedDaemonPath(host.facts.arch),
			daemonUser = TOOL_USER,
			timeouts = {},
			probeTargets = DEFAULT_PROBE_TARGETS,
			onNote,
			archilEgress,
			attachEgress,
			publicEgress,
		} = options;
		const { id, label, capabilities } = host.descriptor;
		if (kind !== "desktop" && kind !== "linux") throw new Error(`kind is desktop or linux, not ${String(kind)}`);
		const configuration = capabilities.find((one) => one.kind === kind);
		if (configuration === undefined) throw new Error(`${label} offers no ${kind} computer`);
		this.id = id;
		this.host = host;
		if (host.facts.keeps === "pause" && !this.#parks) throw new Error('keeping a computer needs parks "pause" and both pause and resume');
		this.#ledger = host.facts.keeps === "pause" ? options.ledger ?? orgoMemoryLedger() : undefined;
		this.#configuration = configuration;
		this.#label = label;
		this.#fail = failFor(id);
		// A note callback that throws is dropped: it never changes a create's, a bake's or a release's result, and never
		// rejects work running after create answered.
		this.#onNote =
			onNote === undefined
				? undefined
				: (note) => {
						try {
							onNote(note);
						} catch {}
					};
		this.#sharedMount = options.sharedMount === true && host.descriptor.sharedMount === true && host.facts.arch === "amd64" && host.facts.connect !== "dial";
		this.#archilEgress = archilEgress === undefined || archilEgress === "" ? undefined : archilEgressOf(archilEgress);
		this.#attachEgress = attachEgress === undefined || attachEgress === "" ? undefined : attachEgressOf(attachEgress);
		this.#publicEgress = publicEgress === undefined || publicEgress === "" ? "" : publicEgressOf(publicEgress);
		if (!isWhole(maxLifetimeMs) || maxLifetimeMs <= 0 || maxLifetimeMs > host.facts.maxLifetimeMs) {
			throw new Error(`maxLifetimeMs must be a whole number of ms above 0 and at most ${host.facts.maxLifetimeMs} ms, the longest ${label} keeps a computer`);
		}
		// Every connection of a dial host's machine goes over the socket it dials: nothing reaches into it from here.
		if (host.facts.connect === "dial" && (host.exec || host.upload)) throw new Error(`${label}'s machines dial this server (facts.connect "dial"), so its host has no exec and no upload: leave them out`);
		const user = USER.exec(daemonUser);
		if (user === null || Number(user[1]) > MAX_ID || Number(user[2]) > MAX_ID) throw new Error(`the daemon user ${daemonUser} must be uid:gid in numbers, such as 1000:1000`);
		// The numbers, not the text: "00" is root as much as "0" is.
		if (Number(user[1]) === 0 || Number(user[2]) === 0) throw new Error(`the daemon user ${daemonUser} is root or in root's group; ${a(label)} computer's daemon runs as neither`);
		const merged = timeoutsOf(timeouts);
		// AbortSignal.timeout and Node's timers take whole ms up to 2^31 - 1 (a fraction throws, a longer one fires at
		// once), and a call's race adds CALL_SLACK_MS to its bound: refused here, before any machine exists. The listing's
		// stability window alone may be 0: two consecutive polls, with no time between them asked for.
		for (const [key, value] of Object.entries(merged)) {
			const zero = key === "listedStableMs";
			if (!isWhole(value) || value < (zero ? 0 : 1) || value > MAX_TIMEOUT_MS) throw new Error(`timeouts.${key} must be a whole number of ms ${zero ? "0 or more" : "above 0"} and at most ${MAX_TIMEOUT_MS}, not ${value}`);
		}
		if (!Array.isArray(probeTargets) || probeTargets.length === 0 || probeTargets.some((target) => typeof target !== "string" || !TARGET.test(target))) {
			throw new Error("probeTargets must name at least one address for the probe, each host:port or host:port/udp");
		}
		this.#daemonPath = resolve(daemonPath);
		this.#kind = kind;
		this.#desktop = kind === "desktop" ? desktopOf(desktop) : undefined;
		this.#maxLifetimeMs = maxLifetimeMs;
		[this.#uid, this.#gid] = [String(Number(user[1])), String(Number(user[2]))];
		this.#timeouts = merged;
		this.#probeTargets = [...probeTargets];
		this.#dial = host.facts.connect === "dial" ? options.dial : undefined;
		// The descriptor's keyed mounts are the host's already (Daytona's): no key is read here.
		this.#mounts = mountsOf(host.descriptor, () => false, host.facts.connect === "dial");
		if (host.facts.labels?.runServerInName) this.listForBulkRecovery = (filter, { signal } = {}) => this.#list({}, signal, filter);
		// Extend only where the end can follow it: the host moves its timer or its deadline label.
		if (host.extend) this.extend = (ref, ttlMs, context) => this.#extendSerial(ref, ttlMs, context?.signal);
		// A port where the vendor has a tunnel with a guard, as its descriptor declares: the two agree, or nothing is made.
		if ((host.descriptor.ports !== undefined) !== (typeof host.port === "function")) throw new Error(`${label}'s descriptor ${host.descriptor.ports === undefined ? "declares no ports, and its host opens them" : "declares ports, and its host opens none"}: the two agree`);
		if (host.port) this.port = (ref, port, context) => this.#port(ref, port, context?.signal);
		const { bake = {} } = options;
		if (bake !== false && (typeof bake !== "object" || bake === null)) throw new Error(`bake is false or { prefix, sweepAfterMs }, not ${JSON.stringify(bake)}`);
		const prefix = bake === false ? undefined : (bake.prefix ?? "agentrun-seed");
		if (prefix !== undefined && !/^[a-z][a-z0-9-]{0,40}$/.test(prefix)) throw new Error(`bake.prefix must be lowercase letters, digits and -, at most 41, starting with a letter, not ${JSON.stringify(prefix)}`);
		const sweepAfterMs = bake === false || bake.sweepAfterMs === undefined ? BAKE_KEEP_MS : bake.sweepAfterMs;
		if (!Number.isSafeInteger(sweepAfterMs) || sweepAfterMs <= 0) throw new Error(`bake.sweepAfterMs must be a whole number of ms above 0, not ${String(sweepAfterMs)}`);
		this.#sweepAfterMs = sweepAfterMs;
		// A built image is a child's (its entrypoint idles, and ready starts init): a pid1 host's bake is its seed's snapshot
		// alone, whose entrypoint is init's.
		const script = host.bake?.build !== undefined && host.facts.daemon === "child" ? bakedStart() : undefined;
		this.#built = script === undefined ? undefined : { script, sha256: createHash("sha256").update(script).digest("hex") };
		const makes = this.#built !== undefined || host.bake?.snapshot !== undefined;
		// A dial machine fetches the daemon itself, and a host with no exec runs nothing to read it back.
		this.#bakePrefix = host.bake !== undefined && makes && host.exec !== undefined && host.facts.connect !== "dial" ? prefix : undefined;
	}

	/** The computer's facts, from the descriptor, the host's facts and the adapter's options alone. */
	capabilities(): ComputerCapabilities {
		const { facts, descriptor } = this.host;
		const { gpu, volumes } = this.#configuration;
		return {
			kind: this.#kind,
			lifetime: facts.lifetime,
			...(facts.lifetime === "vendor" && (!facts.labels?.named || facts.labels.runServerInName) ? { listing: "bulk" as const } : {}),
			network: [...descriptor.network],
			// A list is the egress proxy's, init's own (./network.ts): Docker's bounds and ports.
			...(descriptor.network.includes("allow") ? { allow: structuredClone(HOSTED_ALLOW) } : {}),
			// The probe and the proxy's policy from inside are the network's truth: no vendor's read of it is taken.
			networkReadBack: false,
			isolation: facts.isolation,
			os: "linux",
			daemon: facts.daemon,
			groups: [...this.#configuration.groups],
			maxLifetimeMs: this.#maxLifetimeMs,
			...(this.#ledger ? { persistence: { keepsState: true, resume: true } } : {}),
			...(this.#parks ? { release: ["stop", "delete"] as Array<"stop" | "delete">, parks: "pause" as const } : { release: ["delete"] as Array<"stop" | "delete"> }),
			// A synced folder is derived for this configuration alone (descriptor.ts syncs), whatever the descriptor's list
			// says: a dial machine takes one too, its /workspace made by the box image's agentrun-dial.
			mount: [...this.#mounts.mounts.filter((kind) => kind !== "sync"), ...(syncs(descriptor, this.#configuration) ? (["sync"] as const) : [])],
			vendorAgentPorts: [...facts.vendorAgentPorts],
			...(gpu === undefined ? {} : { gpu: structuredClone(gpu) }),
			...(facts.user === undefined ? {} : { user: [...facts.user] }),
			// The account's named volumes, where the configuration declares them and the host can delete one; none on dial,
			// whose machines run nothing as root to make a mount the computer user's (check refuses them in words).
			...(volumes === undefined || this.host.deleteVolume === undefined || this.#dialing ? {} : { volumes: { ...volumes } }),
		};
	}

	check(spec: ComputerSpec): Refusal[] {
		const refusals: Refusal[] = [];
		const refuse = (field: string, message: string) => refusals.push({ field, message });
		const given = (typeof spec === "object" && spec !== null ? spec : {}) as unknown as Record<string, unknown>;
		const { image, network, labels, mount } = given;
		const capabilities = this.capabilities();
		const label = this.#label;
		// An Archil mount's own rules hold only where the provider takes one; elsewhere checkMount's refusal says why alone.
		const disk = mount as { kind?: unknown; shared?: unknown } | undefined;
		const shared = disk?.kind === "archil" && disk.shared === true;
		const archil = disk?.kind === "archil" && (shared ? this.#sharedMount : (capabilities.mount ?? []).includes("archil"));
		if (shared && !archil) refuse("mount", "Shared Archil disks require sharedMount on a supported amd64 provider using exec.");
		else {
			if (!shared) refusals.push(...checkMount(mount, capabilities.mount, this.#mounts.unmounted));
			if (archil) refusals.push(...archilRefusals(given as unknown as ComputerSpec));
		}
		// A synced folder reads back under the run's claim epoch, as an Archil mount does: nothing in the computer holds one.
		if ((mount as { kind?: unknown } | undefined)?.kind === "sync" && (capabilities.mount ?? []).includes("sync")) {
			const epoch = epochOf(typeof labels === "object" && labels !== null ? (labels as Record<string, string>) : undefined);
			if (!epoch.ok) refuse("labels", `a synced folder is made under the run's claim epoch: the label ${EPOCH_LABEL} is required (${epoch.error.message})`);
		}
		const daemonUser = `${this.#uid}:${this.#gid}`;
		const asked = this.#takesUser ? given.user : undefined;
		if (asked !== undefined) {
			const user = specUserOf(asked);
			if (user === undefined) refuse("user", "user must be a uid or uid:gid in numbers, such as 1000:1000; a name is refused, since the image may not have it");
			else if (user.startsWith("0:") && !(this.host.facts.user ?? []).includes("root")) {
				refuse(
					"user",
					`${a(label)} computer does not run as root: each connection is the vendor's exec of the daemon's stdio bridge, as the vendor's root, outside the daemon, and a root computer user, though init leaves it no capability, owns the directories above the daemon, so it could replace what that exec runs; ask for another uid, such as 1000:1000`,
				);
			} else if (archil && user !== ARCHIL_USER) {
				refuse("user", `a computer with an Archil mount runs its tools as agentrun-tool, ${ARCHIL_USER}, the user its image makes with no way to root; leave user unset or ask for ${ARCHIL_USER}`);
			} else if (throughProxy(network) && user.split(":").includes(String(EGRESS_PROXY_USER))) {
				refuse("user", `the egress proxy of a network open or a list runs as uid and gid ${EGRESS_PROXY_USER} (nobody), so its programs' user may be neither; ask for another uid, such as 1000:1000`);
			}
		} else if (archil && daemonUser !== ARCHIL_USER) {
			refuse(
				"mount",
				`a computer with an Archil mount runs its tools as agentrun-tool, ${ARCHIL_USER}, the user its image makes with no way to root; this provider's daemon user is ${daemonUser}: make it with daemonUser ${ARCHIL_USER}`,
			);
		}
		if (typeof image !== "string" || image === "" || image.includes("\0")) refuse("image", `an image is required: the name of ${a(label)} image`);
		refusals.push(...checkTenure(given, capabilities, label));
		if (this.#ledger && given.owner !== undefined && mount !== undefined) refuse("mount", "an agent's computer outlives the run: it cannot keep a run's folder between claims");
		// Only the forms the descriptor declares, each one this computer enforces; any other is refused, never widened.
		const networkProblem = networkRefusal(label, capabilities.network, network);
		if (networkProblem) refuse("network", networkProblem);
		const entries = labels === undefined ? [] : typeof labels === "object" && labels !== null && !Array.isArray(labels) ? Object.entries(labels) : undefined;
		const bad = entries === undefined ? "labels must map names to strings" : entries.map(([key, value]) => labelProblem(key, value)).find(Boolean);
		if (bad) refuse("labels", bad);
		else if (this.#ledger && entries?.some(([key]) => OWNER_KEYS.has(key))) refuse("labels", "the provider labels the computer with its owner: give spec.owner instead");
		else if (typeof image === "string" && (shared ? !refusals.length : !archil || ["disk", "region", "folder"].every((key) => typeof (mount as Record<string, unknown>)[key] === "string"))) {
			const over = this.#labelsOver(given as unknown as ComputerSpec);
			if (over) refuse(archil && over.bytes ? "mount" : "labels", over.why);
		}
		refusals.push(...checkGpu(given.gpu, capabilities, mount));
		if (given.volumes !== undefined && this.#dialing && this.#configuration.volumes !== undefined) refuse("volumes", dialVolumesRefusal(this.host.descriptor));
		else refusals.push(...checkVolumes(given.volumes, capabilities, WORK));
		for (const [field, value] of Object.entries(given)) {
			if (SPEC_FIELDS.has(field) || (field === "user" && this.#takesUser) || value === undefined) continue;
			if (field === "pids") refuse(field, `${a(label)} computer has the size of its image: name an image of the size you need, not ${field}`);
			else if (field === "user") refuse(field, `${a(label)} computer's daemon runs as the provider's daemon user (${daemonUser}), never as one a spec names`);
			else if (field === "workdir") refuse(field, `${a(label)} computer works in ${WORK}, its home; a spec cannot name another`);
			else refuse(field, `${a(label)} computer does not support ${field}`);
		}
		if (this.host.check) refusals.push(...this.host.check(given as Partial<ComputerSpec>));
		return refusals;
	}

	/** Whether the host's machines dial this server (facts.connect "dial"): every connection goes over that socket. */
	get #dialing(): boolean {
		return this.host.facts.connect === "dial";
	}

	/**
	 * Where a dial host's machines reach this server: its attach route as ws(s) and its daemon route, from dial.url, an
	 * https address (http only on 127.0.0.1, for tests); or the refusal of a create, in words, where it has none or where
	 * the provider was given no dial (no hub, so no process to take the machine's socket).
	 */
	#dialed(): { attach: string; daemon: string; dial: HostedDial } | { problem: string; lacks: "relay" | "public_url" } {
		if (this.#dial === undefined) {
			// No dial: a runner in a process of its own (serve's runner subcommand, the image's server-and-runner) that relays
			// no socket. The remedies match the paired-computer refusal in packages/serve/src/workspace/attached-computers.ts
			// (RELAY_FIX, then ONE_PROCESS_FIX).
			return {
				problem: `${this.#label} machines dial in to this server, and this runner runs in a process of its own and relays no machine's socket: give the runner AGENTRUN_PUBLIC_URL (this server's public address), or start the image with the server options alone, without server-and-runner (outside the image: agentrun-serve without --no-runner)`,
				lacks: "relay",
			};
		}
		const url = this.#dial.url;
		const at = URL.canParse(url ?? "") ? new URL(url as string) : undefined;
		if (at === undefined || !(at.protocol === "https:" || (at.protocol === "http:" && at.hostname === "127.0.0.1"))) {
			return {
				problem: `${this.#label} machines dial this server, and it has no public https address: set AGENTRUN_PUBLIC_URL to one the internet reaches (a tunnel such as cloudflared or tailscale funnel works), or use a provider whose host has exec`,
				lacks: "public_url",
			};
		}
		// From the parsed address, whose scheme and host are lowercase: "HTTPS://Example.com/" is https://example.com.
		const path = at.pathname.replace(/\/+$/, "");
		return {
			attach: `${at.protocol === "https:" ? "wss:" : "ws:"}//${at.host}${path}${ATTACH_PATH}`,
			daemon: `${at.origin}${path}${DAEMON_PATH}?arch=${this.host.facts.arch}`,
			dial: this.#dial,
		};
	}

	/**
	 * A dial machine's token revoked, then its socket closed, best effort: the token first, so a redial while the revoke
	 * is written can't stay attached after the close. A token not revoked is refused past backstopAt.
	 */
	async #revoke(name: string): Promise<void> {
		const dial = this.#dial;
		if (dial === undefined) return;
		const { requestMs } = this.#timeouts;
		const said = (why: string) => this.#onNote?.({ computer: name, note: `its machine token could not be revoked (${why}): it is refused past the machine's backstop either way` });
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			// Bounded by requestMs: a store that never answers must not hold the socket open or the vendor's delete back.
			const late = await Promise.race([dial.tokens.revoke(name).then(() => false), new Promise<true>((done) => (timer = setTimeout(done, requestMs, true)))]);
			if (late) said(`the token store did not answer within ${requestMs / 1000} s`);
		} catch (error) {
			said(words(error));
		} finally {
			clearTimeout(timer);
			dial.hub.revoke(name, `${name} was deleted`);
		}
	}

	/**
	 * The server's words for a refusal of the machine's dial (MachineTokens refused), or undefined: while none is kept, and
	 * when the token store errs, or does not answer within ms or before signal aborts (the wait goes on to createMs as before).
	 */
	async #dialRefused(name: string, ms: number, signal?: AbortSignal): Promise<string | undefined> {
		const dial = this.#dial;
		if (dial === undefined) return undefined;
		const done = new AbortController();
		try {
			const bound = pause(ms, signal ? AbortSignal.any([signal, done.signal]) : done.signal).then(() => undefined);
			return await Promise.race([dial.tokens.refused(name), bound]);
		} catch {
			return undefined;
		} finally {
			done.abort();
		}
	}

	/** Whether the host parks by pause (facts.parks, with its pause and resume): release's stop parks, attach resumes. */
	get #parks(): boolean {
		return this.host.facts.parks === "pause" && typeof this.host.pause === "function" && typeof this.host.resume === "function";
	}

	/** Whether the host takes a spec's user (facts.user): then a computer's daemon runs as the one a spec names. */
	get #takesUser(): boolean {
		return this.host.facts.user !== undefined;
	}

	/** Who one create's daemon runs as, uid:gid: the spec's user where the host takes one, else the provider's daemon user. */
	#userOf(spec: ComputerSpec): string {
		return (this.#takesUser ? specUserOf(spec.user) : undefined) ?? `${this.#uid}:${this.#gid}`;
	}

	/**
	 * Why a spec's labels, with the adapter's own (#labelsOf, as create gives them, each deadline an ISO time at its
	 * longest), are more, or come to more bytes, or pack into more, than the vendor takes (facts.labels); undefined when
	 * they fit.
	 */
	#labelsOver(spec: ComputerSpec): { bytes: boolean; why: string } | undefined {
		const { count, bytes: max, packed } = this.host.facts.labels ?? {};
		// Stand-ins as long as create's name and deadlines and as mixed, fixed so a spec's answer never changes (attach and a
		// retry check the spec again): a packed map deflates them as it does create's, give or take a byte, and create packs
		// its own before the host's call (#stored).
		const name = "computer-5f3a9c1e7b2d";
		const labels = this.#labelsOf(spec, name, "2026-11-16T04:15:29.481Z", "2026-11-17T04:05:29.481Z");
		if (packed) {
			const { [RUN_SERVER_LABEL]: _, ...required } = labels;
			const fit = this.#stored(labels[RUN_START_LABEL] === undefined ? required : labels, name);
			return "problem" in fit ? { bytes: true, why: fit.problem } : undefined;
		}
		const keys = Object.keys(labels);
		if (count !== undefined && keys.length > count) {
			// labelProblem refuses a caller's label of the adapter's names, so the two never overlap.
			const own = keys.length - Object.keys(spec.labels ?? {}).length;
			return { bytes: false, why: `${a(this.#label)} computer carries at most ${count} labels, the adapter's own among them, and this one's would carry ${keys.length}, ${own} of them the adapter's: give at most ${count - own} labels` };
		}
		if (max === undefined) return undefined;
		const sizes = Object.entries(labels).map(([key, value]) => [key, Buffer.byteLength(key) + Buffer.byteLength(value)] as const);
		const bytes = sizes.reduce((sum, [, size]) => sum + size, 0);
		if (bytes <= max) return undefined;
		return { bytes: true, why: `${a(this.#label)} computer's labels come to at most ${max} bytes, names and values together, and this computer's would come to ${bytes} (${sizes.map(([key, size]) => `${key} ${size}`).join(", ")}): ${shorterWords(labels)}` };
	}

	/** The labels as the host is given them: packed where it declares facts.labels.packed, else as they are; or why they don't fit packed, in words. */
	#stored(labels: Record<string, string>, name: string): { labels: Record<string, string> } | { problem: string } {
		const room = packedRoom(this.host);
		if (room === undefined) return { labels };
		const fit = packLabels(labels, name, room);
		return "problem" in fit ? { problem: `${a(this.#label)} computer keeps its labels packed, and ${fit.problem}: ${shorterWords(labels)}` } : fit;
	}

	/** A host call bounded by ms, the caller's signal when given. */
	#call<T>(what: string, run: (ctx: HostCall) => Promise<T>, ms: number, signal?: AbortSignal): Promise<Result<T>> {
		return hostCall(this.host, what, run, ms, signal);
	}

	/**
	 * Makes a computer, once per request: context.requestId names it (computerNameFor), and a create of a request already made
	 * finds that computer instead of making another. One still starting is waited for (within createMs); one up is
	 * returned once its labels and daemon read back as attach reads them, else refused as exists; one that ended (or
	 * that this provider gave up on) is refused as exists, in words. A second create of a request still in flight waits
	 * for the first and answers what it does.
	 */
	async create(spec: ComputerSpec, context: CreateContext): Promise<Result<CreatedComputer>> {
		// Before any call to the vendor, so a machine that could never reach this server is never made or billed.
		const dialed = this.#dialing ? this.#dialed() : undefined;
		if (dialed !== undefined && "problem" in dialed) return undialed(dialed);
		const server = spec.labels?.[RUN_SERVER_LABEL];
		if (server !== undefined && this.host.facts.labels?.named && !this.host.facts.labels.runServerInName) {
			// The vendor name cannot attest a server label in the guest file.
			const { [RUN_SERVER_LABEL]: _, ...labels } = spec.labels!;
			spec = { ...spec, labels };
		} else if (server !== undefined && this.host.facts.lifetime === "vendor") {
			context = { ...context, requestId: serverRequestId(context?.requestId, server) };
		}
		const refusals = this.check(spec);
		return this.#requests.create(spec, context, {
			// A refusal of check's is of the spec itself (ComputerError.spec): no try on a new machine answers otherwise.
			refuse: (code, message) => (code === "refused" ? specRefused(this.#fail(code, message)) : this.#fail(code, message)),
			...(refusals.length > 0 ? { refused: refusals.map(({ field, message }) => `${field}: ${message}`).join("; ") } : {}),
			// The checks #again makes of a computer listed already, made here of the spec in flight: what it gives is shared
			// only with a create that asks the same.
			userOf: (asked) => this.#userOf(asked),
			make: async (name) => {
				// A pane folder's takeover, the request's, read by the mount step by the computer's name (#mountArchil).
				if (context.archilTakeOver !== undefined) this.#takeOvers.set(name, context.archilTakeOver);
				if (context.archilForce !== undefined) this.#forces.set(name, context.archilForce);
				if (context.mountDistance !== undefined) this.#distances.set(name, context.mountDistance);
				if (context.attachAhead === true) this.#asksAhead.add(name);
				if (context.startWithinMs !== undefined) this.#startsWithin.set(name, context.startWithinMs);
				try {
					return await (dialed === undefined ? this.#createOnce(spec, name, context.signal, undefined, context.mark, context.choice, context.onProgress) : this.#inTurn(dialed.dial.hub, name, context.signal, () => this.#createOnce(spec, name, context.signal, undefined, context.mark)));
				} finally {
					this.#takeOvers.delete(name);
					this.#forces.delete(name);
					this.#distances.delete(name);
					this.#asksAhead.delete(name);
					this.#startsWithin.delete(name);
				}
			},
		});
	}

	/** The takeover each create in flight was given (CreateContext.archilTakeOver), by its computer's name. */
	readonly #takeOvers = new Map<string, ArchilTakeOver>();
	/** What hears of a forced mount of each create in flight (CreateContext.archilForce), by its computer's name. */
	readonly #forces = new Map<string, ArchilForce>();
	/** Who is told how far each create in flight is from its files (CreateContext.mountDistance), by its computer's name. */
	readonly #distances = new Map<string, (distance: MountDistance) => void>();
	/** The measurements still under way, by their computer's id: ended where this provider lets the computer go. */
	readonly #measuring = new Map<string, AbortController>();

	/** The names of the computers whose create in flight was asked to begin attach's read (CreateContext.attachAhead). */
	readonly #asksAhead = new Set<string>();
	/** How long each create in flight waits for its machine to start, where asked (CreateContext.startWithinMs), by its computer's name. */
	readonly #startsWithin = new Map<string, number>();
	/** Each such read begun (#start), by machine id, until its create takes it (CreatedComputer.attached). */
	readonly #ahead = new Map<string, Promise<Result<AttachedComputer>>>();

	/**
	 * A dial create of one request after any other of it on this server, whichever provider instance makes it. A
	 * machine's token and socket go by the request's name, so two machines of one request must never dial at once: the
	 * second create finds the first's computer instead (#createOnce). The turns hold within one process alone: a dial
	 * request must be created by one process. Two processes sharing one MachineTokens that create one request's name
	 * cut each other's machine: the second mint replaces the first's token, and a converge delete revokes the name's
	 * token and drops the name's socket, which may be the kept machine's (#converge). Serve never does: its request
	 * carries the run's claim epoch, and each epoch is one claim's. A caller that aborts while it waits stops waiting;
	 * the turn after it still waits for the create before it.
	 */
	async #inTurn(hub: object, name: string, signal: AbortSignal | undefined, make: () => Promise<Result<CreatedComputer>>): Promise<Result<CreatedComputer>> {
		const turns = DIAL_TURNS.get(hub) ?? new Map<string, Promise<void>>();
		DIAL_TURNS.set(hub, turns);
		const before = turns.get(name) ?? Promise.resolve();
		let done = () => {};
		const mine = before.then(() => new Promise<void>((resolve) => (done = resolve)));
		turns.set(name, mine);
		try {
			if ((await untilAborted(before.then(() => true), [signal])) === undefined) {
				return this.#fail("aborted", "create was aborted while another create of this request was in flight");
			}
			return await make();
		} finally {
			// Once before has settled: a turn that stopped waiting holds the next one no longer than the create before it.
			void before.then(() => done());
			void mine.then(() => {
				if (turns.get(name) === mine) turns.delete(name);
			});
		}
	}

	/** A request's computer given up on or deleted: its request is refused from now on. */
	#end(name: string): void {
		this.#requests.end(name);
	}

	/** How spec's labels differ from labels, a computer's of this request (seen: "read back", or "in flight"), in words. */
	#labelDiffer(spec: ComputerSpec, name: string, labels: Record<string, string>, seen: string): string[] {
		const asked = this.#labelsOf(spec, name, labels[DEADLINE_LABEL] ?? "", labels[MAX_LABEL] ?? "");
		const differ = Object.entries(asked)
			// The GPU is checked in read-back. A packed host may have omitted the optional server label.
			.filter(([key, value]) => key !== DEADLINE_LABEL && key !== MAX_LABEL && key !== GPU_LABEL && labels[key] !== value)
			.filter(([key]) => key !== RUN_SERVER_LABEL || labels[key] !== undefined || spec.labels?.[RUN_START_LABEL] !== undefined || packedRoom(this.host) === undefined)
			.map(([key, value]) => `label ${key}: asked ${show(value)}, ${seen} ${show(labels[key])}`);
		const extra = Object.keys(callerLabels(labels)).filter((key) => !Object.hasOwn(asked, key));
		if (extra.length > 0) differ.push(`labels ${extra.join(", ")}: ${seen}, never asked for`);
		// Named volumes asked for none find a computer that mounts some too: the loop above reads only what was asked.
		if (asked[VOLUMES_LABEL] === undefined && labels[VOLUMES_LABEL] !== undefined) differ.push(`volumes: asked none, ${seen} ${show(labels[VOLUMES_LABEL])}`);
		return differ;
	}

	/**
	 * taken: the vendor refused this create's name as one a machine has (exists), so the name's machine is read once more.
	 * On a host whose names are unique (HostFacts.uniqueNames) the first try lists nothing: the vendor's refusal of a
	 * name it holds is the check, and this runs again with taken, which lists.
	 */
	async #createOnce(spec: ComputerSpec, name: string, signal?: AbortSignal, taken?: Result<never>, mark?: CreateMark, choice?: CreateContext["choice"], onProgress?: CreateContext["onProgress"]): Promise<Result<CreatedComputer>> {
		const unique = this.host.facts.uniqueNames === true;
		let at = performance.now();
		if (unique && taken === undefined) {
			const kept = await this.#keptOf(name, signal);
			if (!kept.ok) return kept;
			if (kept.value !== undefined) return this.#again(spec, name, kept.value, signal);
		} else {
			// By the request's name alone, never narrowed by this spec's run and epoch (nameAsk): the request's computer made
			// under another run or epoch is found, and refused as exists by #again, never made twice.
			const listed = await foundBy(this.host, "the listing by the request's name", byName(name), this.#timeouts, signal);
			marked(mark, "list", at);
			if (!listed.ok) return listed;
			const found = listed.value.filter((machine) => ours(machine.labels, name));
			// A kept computer this listing shows stays kept: one listing is no proof the next shows it, and only the listing's
			// check lets it go, once its polls span listedStableMs (#untilListed).
			if (found.length === 0) {
				const kept = await this.#keptOf(name, signal);
				if (!kept.ok) return kept;
				if (kept.value !== undefined) return this.#again(spec, name, kept.value, signal);
			}
			if (found.length > 1) return this.#fail("exists", `${found.length} machines carry the name ${name} (${found.map((m) => m.id).join(", ")}): create with a new request id`);
			if (found.length === 1) return this.#again(spec, name, found[0] as Machine, signal);
			if (taken) return taken;
		}
		const launched = await this.#launch(spec, name, signal, mark, choice, onProgress);
		if (!launched.ok) return launched.error.code === "exists" ? this.#createOnce(spec, name, signal, launched, mark) : launched;
		const { ref, made } = launched.value;
		if (this.#beside(spec)) return this.#createBeside(spec, name, ref, made, signal, mark);
		// From here the machine exists: every step takes the caller's signal, and a failure or an abort deletes it.
		// Another provider instance's create of this request may have made one too (#converge): the oldest is kept. This
		// first look may narrow by this spec's run and epoch (nameAsk: Render's one page by the whole name, not every page of
		// the workspace). It only stops a create early: a machine of the request under another run or epoch is settled by
		// the reads below, which never narrow, as each racing create makes them.
		at = performance.now();
		const first = await this.#converge(name, ref.id, signal, nameAsk(this.host, spec));
		marked(mark, "converge", at);
		if (first.ok && first.value !== undefined && first.value.id !== ref.id) return this.#again(spec, name, first.value, signal);
		const prepared = await this.#prepare(spec, ref, made, signal, mark);
		const given = this.#given.get(ref.id);
		this.#given.delete(ref.id);
		const ahead = this.#ahead.get(ref.id);
		this.#ahead.delete(ref.id);
		// A create that fails from here deletes the machine: its tripwire's probe ends with it, its answer read by nobody.
		const wire = this.#wires.get(ref.id);
		this.#wires.delete(ref.id);
		if (signal?.aborted) return this.#abandon(ref, { code: "aborted", message: "create was aborted" }, signal);
		if (!prepared.ok) {
			// A create of this request on another instance, whose machine is older, deletes this one under it: answer that one.
			const kept = await this.#converge(name, ref.id, signal);
			if (kept.ok && kept.value !== undefined && kept.value.id !== ref.id) {
				await this.#kill(ref.id);
				return this.#again(spec, name, kept.value, signal);
			}
			return this.#abandon(ref, prepared.error, signal);
		}
		// The last read of the name: one made by another instance and listed only now is settled here, the oldest kept and
		// every other deleted; one the listing shows only after create answers, by the listing's check (#checkListed).
		at = performance.now();
		const last = await this.#converge(name, ref.id, signal);
		marked(mark, "converge.last", at);
		if (!last.ok) return this.#abandon(ref, last.error, signal, true);
		if (last.value !== undefined && last.value.id !== ref.id) return this.#again(spec, name, last.value, signal);
		return this.#answer(spec, ref, made, prepared.value, given, wire, signal, ahead);
	}

	/**
	 * Whether a create of spec reads the request's name beside its start (#createBeside) rather than before and after it:
	 * on a host whose names are unique; and on any other that is not dialed (a dial machine's token and socket go by the
	 * name, #converge) and does not look a name up whole (facts.labels.named: the first read narrows by the run and epoch,
	 * nameAsk, and so does the listing's check after the answer), for a computer with no Archil mount (its folder is
	 * mounted before init, never beside a delete of its machine).
	 */
	#beside(spec: ComputerSpec): boolean {
		if (this.host.facts.uniqueNames === true) return true;
		return !this.#dialing && this.host.facts.labels?.named !== true && spec.mount?.kind !== "archil";
	}

	/**
	 * #createOnce from the vendor's answer where the convergence reads (#converge, as on any host) run beside the start
	 * instead of before and after it (#beside). The first from the vendor's answer, the last from the bridge's hello sent
	 * (#bridged; else once the start ends); create answers once both have. Where either keeps another, older machine of
	 * the request, the start is cut short, this one is deleted (once: by the read where it read this one, else here) and
	 * that one answered (#again), whatever the start came to. A start that failed where neither kept another reads the name once more, as
	 * the serial path does (#createOnce), on a host whose names are not unique: an older instance's delete of this machine
	 * may have failed the start after the last read began.
	 *
	 * Against the serial path, each read is at the same moment or earlier, but for one: a machine of another instance
	 * first listed between the bridge's hello and the end of the reads from inside is settled by the listing's check from
	 * the answer on (#checkListed), not before it, so the newer may be answered and then deleted (#lost). The two
	 * machines run together less than one listing longer than on the serial path.
	 */
	async #createBeside(spec: ComputerSpec, name: string, ref: ComputerRef, made: Made, signal?: AbortSignal, mark?: CreateMark): Promise<Result<CreatedComputer>> {
		const unique = this.host.facts.uniqueNames === true;
		const began = performance.now();
		// The start's own signal: the caller's, and cut once a read keeps another machine.
		const cut = new AbortController();
		const within = signal === undefined ? cut.signal : AbortSignal.any([signal, cut.signal]);
		const another = (read: Result<Machine | undefined>): read is { ok: true; value: Machine } => read.ok && read.value !== undefined && read.value.id !== ref.id;
		// A read's kept machine that a read since deleted (a later read listed an older one) is no longer the request's.
		const keeps = (read: Result<Machine | undefined>): read is { ok: true; value: Machine } => another(read) && !deleted.has(read.value.id);
		// Of the machines the reads kept and no read deleted, the oldest, as #converge picks: a listing may leave out a
		// machine an earlier read kept, so no one read's verdict decides alone.
		const oldestKept = (...reads: Result<Machine | undefined>[]): Machine | undefined => {
			const kept = reads.filter(keeps).map((read) => read.value);
			return kept.sort(oldestFirst(kept))[0];
		};
		const cutOn = (read: Result<Machine | undefined>) => {
			if (another(read)) cut.abort();
			return read;
		};
		// The machines the reads deleted: this one, where a read listed it (or read it by get) beside the older.
		const deleted = new Set<string>();
		const first = this.#converge(name, ref.id, signal, nameAsk(this.host, spec), deleted, cut).then((read) => (marked(mark, "converge", began), cutOn(read)));
		let last: Promise<Result<Machine | undefined>> | undefined;
		const startLast = (): Promise<Result<Machine | undefined>> => {
			const at = performance.now();
			last ??= this.#converge(name, ref.id, signal, undefined, deleted, cut).then((read) => (marked(mark, "converge.last", at), cutOn(read)));
			return last;
		};
		// Another instance's machine of this request, older, is answered: this one goes, by its own delete where no read
		// deleted it.
		const yieldTo = async (older: Machine): Promise<Result<CreatedComputer>> => {
			if (!deleted.has(ref.id)) await this.#kill(ref.id);
			return this.#again(spec, name, older, signal);
		};
		this.#bridged.set(ref.id, () => void startLast());
		let prepared: Result<string[]>;
		try {
			prepared = await this.#prepare(spec, ref, made, within, mark);
		} finally {
			this.#bridged.delete(ref.id);
		}
		const [looked, settled] = await Promise.all([first, startLast()]);
		const given = this.#given.get(ref.id);
		this.#given.delete(ref.id);
		const ahead = this.#ahead.get(ref.id);
		this.#ahead.delete(ref.id);
		const wire = this.#wires.get(ref.id);
		this.#wires.delete(ref.id);
		if (signal?.aborted) return this.#abandon(ref, { code: "aborted", message: "create was aborted" }, signal);
		// The oldest machine either read kept is answered; a kept machine a read deleted is passed over. Where no read's kept
		// machine is left, the start was cut, and a failed start reads the name once more, as below, by the same rule.
		const older = oldestKept(looked, settled);
		if (older !== undefined) return yieldTo(older);
		if (!prepared.ok) {
			if (!unique) {
				const kept = oldestKept(await this.#converge(name, ref.id, signal, undefined, deleted));
				if (kept !== undefined) return yieldTo(kept);
			}
			return this.#abandon(ref, prepared.error, signal);
		}
		if (!settled.ok) return this.#abandon(ref, settled.error, signal, true);
		return this.#answer(spec, ref, made, prepared.value, given, wire, signal, ahead);
	}

	/**
	 * A create's answer once its machine passed and no other of its request is kept: the listing's check started, the
	 * tripwire read once its probe ends, and the image baked for the creates after it.
	 */
	async #answer(spec: ComputerSpec, ref: ComputerRef, made: Made, notes: string[], given: ComputerResources | undefined, wire: Promise<Result<ProbeReport>> | undefined, signal?: AbortSignal, ahead?: Promise<Result<AttachedComputer>>): Promise<Result<CreatedComputer>> {
		// Only the create that made this machine writes its first claim. A retry must never put it back.
		if (spec.owner && this.#ledger) {
			// A detach closes the probe's bridge. Finish the tripwire before another claim can take or pause the
			// computer, lest that close fail the probe and delete the agent's computer under its new holder.
			if (wire) {
				const checked = await this.#tripwire(ref, wire);
				if (!checked.ok) return checked;
				wire = undefined;
			}
			if (signal?.aborted) return this.#abandon(ref, { code: "aborted", message: "create was aborted" }, signal);
			try {
				await this.#ledger.put({ id: ref.id, labels: made.labels });
			} catch (error) {
				return this.#abandon(ref, { code: "vendor", message: `the ledger of agents' computers could not be written: ${words(error)}` });
			}
		}
		this.#checkListed(ref, made.labels, nameAsk(this.host, spec));
		const tripwire = wire === undefined ? undefined : this.#tripwire(ref, wire);
		// Once this computer answers, never in its way: the image baked for the creates after it.
		// Nothing of the bake's is create's failure, which has answered: a throw ends the bake there.
		if (made.bake !== undefined) void this.#bake(made.bake, spec.image, made).catch(() => {});
		return ok({ ...ref, ...(notes.length > 0 ? { notes } : {}), ...(given === undefined ? {} : { resources: given }), ...(tripwire === undefined ? {} : { tripwire }), ...(ahead === undefined ? {} : { attached: ahead }) });
	}

	/**
	 * Network none's tripwire on a computer create made (CreatedComputer.tripwire): the outside addresses' probe started
	 * once its gate passed (#start), beside the rest of create and the caller's first call, read once it ends. An answer
	 * from any of them, or a probe that ended in no report
	 * (it failed, exited non-zero, wrote no report or did not end within probeMs), deletes the computer and gives up its
	 * request (no create of it makes another), and fails in words. An address that accepted and sent nothing back is said
	 * on onNote, as the read-back's notes said it before: a firewall that accepts first and decides after looks so.
	 */
	async #tripwire(ref: ComputerRef, wire: Promise<Result<ProbeReport>>): Promise<Result<void>> {
		const read = await wire;
		const words = !read.ok ? `network none's tripwire could not try the outside addresses, so it proves nothing: ${read.error.message}` : probeNetworkDrift(read.value).join("; ");
		if (read.ok) for (const note of probeNotes(read.value, "none")) this.#onNote?.({ computer: ref.name, note });
		if (words === "") return ok(undefined);
		this.#unkeep(ref);
		this.#end(ref.name);
		const killed = await this.#kill(ref.id);
		return this.#fail("refused", `the computer ${ref.name} ${killed.ok ? "was deleted" : `could not be deleted (${killed.error.message}); it ends at its deadline`}: ${words}`);
	}

	/**
	 * The computer create kept for this name while the listing left it out (#keptUnlisted), read by its id now: undefined
	 * when there is none, or the read finds it gone or not this name's (the entry then goes). A read that fails fails the
	 * create, the entry kept: a retry never asks the vendor for a second computer while the first may still be up.
	 */
	async #keptOf(name: string, signal?: AbortSignal): Promise<Result<Machine | undefined>> {
		const id = this.#keptUnlisted.get(name)?.id;
		if (id === undefined) return ok(undefined);
		const read = await this.#get(id, signal);
		if (!read.ok) return this.#fail(read.error.code, `${name} (machine ${id}), which create kept while the listing left it out, could not be read, so no second computer is made: ${read.error.message}`);
		if (read.value !== undefined && ours(read.value.labels, name) && alive(read.value.state)) return ok(read.value);
		this.#keptUnlisted.delete(name);
		return ok(undefined);
	}

	/**
	 * The one machine a request keeps. Two creates of one request on two provider instances can both find no machine by
	 * the name and both make one: #requests holds within one instance alone, and a vendor's name or label need not be
	 * unique. So after the vendor's answer the name's listing is read, with mine (read by get when not yet listed): where
	 * more than one machine holds the name, the oldest (createdAt, or the lowest id where any has none) is kept, and every
	 * other is deleted and read back gone, its Archil folder let go first. Every instance picks the same one from the
	 * same listing. Its value is the machine kept, or undefined when mine holds the name alone (or nothing is listed yet).
	 * The listing that settles a create (after a failed prepare, and the last) is by the name alone, never narrowed
	 * (nameAsk): two creates of one request that ask another run or epoch must still see each other's machine, so one is
	 * kept and the other answered exists. `also` narrows the first look after the vendor's answer alone (#createOnce).
	 * Across processes this settles the vendor's machines alone. A dial machine's token and hub socket go by the name,
	 * not the machine, so a delete here revokes the name's token and drops the name's socket in this process's hub, and
	 * either can be the kept machine's own. So a dial request must be created by one process (#inTurn). `deleted` is
	 * given each machine it deleted and read back gone. `cut` is aborted once another machine is kept, before any delete:
	 * a start still running in mine stops before it reaches a machine this read is about to delete.
	 */
	async #converge(name: string, mine: string, signal?: AbortSignal, also?: Record<string, string>, deleted?: Set<string>, cut?: AbortController): Promise<Result<Machine | undefined>> {
		const listed = await foundBy(this.host, "the listing by the request's name", byName(name), this.#timeouts, signal, also);
		if (!listed.ok) return listed;
		const holders = listed.value.filter((machine) => ours(machine.labels, name) && alive(machine.state));
		if (!holders.some((machine) => machine.id !== mine)) return ok(undefined);
		if (!holders.some((machine) => machine.id === mine)) {
			const read = await this.#get(mine, signal);
			if (read.ok && read.value !== undefined && alive(read.value.state)) holders.push(read.value);
		}
		const [kept, ...others] = holders.sort(oldestFirst(holders));
		if (kept !== undefined && kept.id !== mine) cut?.abort();
		for (const other of others) {
			const { letGo, gone } = await this.#remove({ id: other.id, name }, other, signal);
			if (!letGo.ok) this.#onNote?.({ computer: name, note: `${other.id}, a second machine of one request, was deleted, and ${letGo.error.message}` });
			if (!gone.ok) return this.#fail(gone.error.code, `${holders.length} machines carry the name ${name}: ${kept?.id}, the oldest, is kept, and ${other.id} could not be deleted (${gone.error.message})`);
			deleted?.add(other.id);
		}
		return ok(kept);
	}

	/**
	 * A create of a request whose computer is listed already: the same create, the computer as it is, read by get (a
	 * listing may leave its network out); see create.
	 */
	async #again(spec: ComputerSpec, name: string, first: Machine, signal?: AbortSignal): Promise<Result<CreatedComputer>> {
		const until = Date.now() + this.#timeouts.createMs;
		const read = await this.#get(first.id, signal);
		if (!read.ok) return read;
		let machine = read.value;
		let last: { code: ComputerError["code"]; message: string } | undefined;
		for (;;) {
			if (machine === undefined || (machine.state !== "starting" && machine.state !== "running")) return this.#fail("exists", endedWords(name));
			const deadline = deadlineOf(machine);
			if (deadline !== undefined && deadline.getTime() <= Date.now()) return this.#fail("exists", endedWords(name));
			if (machine.state === "running") {
				const differ = this.#labelDiffer(spec, name, machine.labels, "read back");
				if (differ.length > 0) return this.#fail("exists", otherSpecWords(name, "was made", differ));
				const attached = await this.#attached(machine, signal, undefined, true);
				if (spec.owner && !attached.ok && attached.error.code === "exists") return attached;
				// The image, an Archil mount and the GPUs are in the labels; the user and the network are read back. No vendor
				// shows a drift in a size.
				const drift = attached.ok ? readBackDiffer({ ...spec, network: networkOfForm(formOf(spec.network)) as NetworkSpec, user: this.#userOf(spec) }, attached.value.spec, ["user", "network", "gpu"]) : [];
				if (drift.length > 0) return this.#fail("exists", otherSpecWords(name, "was made", drift));
				// What the vendor gave it, from this read of it running, as a fresh create answers it (#prepare): a retry, or
				// another instance's computer adopted, is priced by the same figures.
				if (attached.ok) return ok({ id: attached.value.id, name: attached.value.name, ...(attached.value.notes ? { notes: attached.value.notes } : {}), ...(machine.resources ? { resources: machine.resources } : {}) });
				if (attached.error.left || attached.error.code === "aborted" || attached.error.code === "stale") return attached;
				// Its daemon is not up yet, or not yet as declared (a desktop whose display the first create is still
				// starting): the first create is still making it. A refusal that holds past createMs is exists.
				last = attached.error;
			}
			if (Date.now() + this.#startPollMs() >= until) {
				const within = seconds(this.#timeouts.createMs);
				if (last?.code === "refused") return this.#fail("exists", `${name} was made for this request, and after ${within} still ${last.message}`);
				return this.#fail("timeout", `${name}, made for this request, was not up within ${within}${last ? `: ${last.message}` : ""}`);
			}
			await pause(this.#startPollMs(), signal);
			if (signal?.aborted) return this.#fail("aborted", `create was aborted while ${name}, made for this request, came up`);
			const read = await this.#get(first.id, signal);
			if (!read.ok) return read;
			machine = read.value;
		}
	}

	/**
	 * The labels create gives a computer: the caller's, the adapter's own, and its mount's (never an Archil token). The
	 * most its deadline may reach only where the host can extend it, the label's one reader: a host with no extend (Modal,
	 * Daytona) spends none of its label bytes on it (Modal's 512 hold the box image's tag beside an Archil mount's label).
	 */
	#labelsOf(spec: ComputerSpec, name: string, deadline: string, maxDeadline: string): Record<string, string> {
		const network = formOf(spec.network);
		const owner = this.#ledger && spec.owner !== undefined && ownerProblem(spec.owner) === undefined ? spec.owner : undefined;
		return {
			...spec.labels,
			[COMPUTER_LABEL]: "1",
			[NAME_LABEL]: name,
			...(owner ? ownerLabels(owner) : { [DEADLINE_LABEL]: deadline }),
			[IMAGE_LABEL]: spec.image,
			...(this.host.extend && !owner ? { [MAX_LABEL]: maxDeadline } : {}),
			...(network === "" ? {} : { [NETWORK_LABEL]: network }),
			...(spec.mount?.kind === "archil" ? archilLabels(spec.mount) : spec.mount?.kind === "sync" ? SYNC_LABELS : {}),
			...(typeof spec.gpu?.type === "string" && typeof spec.gpu.count === "number" ? { [GPU_LABEL]: `${spec.gpu.type}:${spec.gpu.count}` } : {}),
			...(spec.volumes !== undefined && Object.keys(spec.volumes).length > 0 ? { [VOLUMES_LABEL]: volumesHash(spec.volumes) } : {}),
		};
	}

	/** Everything create does up to the vendor's answer: the daemon read, the machine made, by its request. */
	async #launch(spec: ComputerSpec, name: string, signal?: AbortSignal, mark?: CreateMark, choice?: CreateContext["choice"], onProgress?: CreateContext["onProgress"]): Promise<Result<{ ref: ComputerRef; made: Made }>> {
		const at = performance.now();
		let read: DaemonRead;
		try {
			read = daemonAt(this.#daemonPath);
		} catch {
			return this.#fail("no_daemon", noDaemonWords(this.#daemonPath));
		}
		const { sha256 } = read;
		marked(mark, "daemon_read", at);
		if (signal?.aborted) return this.#fail("aborted", `create was aborted before ${this.#label} was called`);
		const now = Date.now();
		const kept = spec.owner !== undefined;
		const lifetimeMs = kept ? this.#maxLifetimeMs : runLifetimeMs(spec);
		const deadline = kept ? OWNED_DEADLINE : new Date(now + lifetimeMs).toISOString();
		const maxDeadline = kept ? OWNED_DEADLINE : new Date(now + this.#maxLifetimeMs).toISOString();
		let labels = this.#labelsOf(spec, name, deadline, maxDeadline);
		// Pack the actual create labels. The server marker is optional when the required labels alone fit.
		let stored = this.#stored(labels, name);
		if ("problem" in stored && labels[RUN_SERVER_LABEL] !== undefined && labels[RUN_START_LABEL] === undefined) {
			const { [RUN_SERVER_LABEL]: _, ...required } = labels;
			labels = required;
			stored = this.#stored(labels, name);
		}
		if ("problem" in stored) return specRefused(this.#fail("refused", `labels: ${stored.problem}`));
		const archil = spec.mount?.kind === "archil";
		const user = this.#userOf(spec);
		// A desktop whose host runs a window manager has computerd start it (init --window-manager).
		const windowManager = this.#desktop !== undefined && this.host.facts.windowManager === true;
		const commands = hostedCommands({
			staging: `${STAGING}${randomBytes(8).toString("hex")}`,
			deadline,
			user,
			display: this.#desktop?.display ?? "",
			maxDeadline,
			atomic: this.host.facts.daemon === "pid1",
			sha256,
			// This create's own: the entrypoint starts the daemon whose marker holds it, never one the image had.
			nonce: randomBytes(16).toString("hex"),
			waitS: Math.ceil((this.#timeouts.createMs + this.#timeouts.uploadMs + this.#timeouts.execMs + (archil ? this.#timeouts.mountMs * 3 : 0)) / 1000),
			...(archil && this.host.facts.daemon === "pid1" ? { gate: ARCHIL_GATE } : {}),
			rootOnly: this.host.facts.rootOnly ?? [],
			network: formOf(spec.network),
			publicEgress: this.#publicEgress,
			// A synced folder's /workspace, the computer's user's, made by install before init.
			workspace: spec.mount?.kind === "sync",
			windowManager,
		});
		const backstopAt = new Date(now + this.#maxLifetimeMs + BACKSTOP_MARGIN_MS).toISOString();
		// An image with this daemon baked in, where one is made: the machine starts from it, and nothing is installed.
		const key = this.#bakeKeyOf(spec, sha256);
		const image = key === undefined ? undefined : bakedOf(key);
		// Not waited for: a pool of this provider's size serves the creates after this one.
		if (image !== undefined) void this.#warm(image).catch(() => {});
		// The daemon's gzip, for the upload after the vendor's answer, made beside the create and waited for only there. A
		// dial machine fetches the daemon itself, and a baked one has it: neither gzips it.
		if (!this.#dialing && image === undefined) void read.gz();
		const run = spec.labels?.[RUN_LABEL];
		const boot = this.#dialing ? await this.#boot(name, backstopAt, { deadline, user, maxDeadline, network: formOf(spec.network), windowManager, publicEgress: this.#publicEgress }, sha256, typeof run === "string" ? run : undefined) : undefined;
		if (boot !== undefined && !boot.ok) return boot;
		const request: MachineRequest = {
			...(choice ? { choice } : {}),
			name,
			image: image ?? spec.image,
			labels: stored.labels,
			lifetimeMs,
			...(kept ? { kept: true } : {}),
			backstopAt,
			// The machine has egress where its tools' network is open or a list, which init's proxy holds to the public
			// internet (./network.ts), and where an Archil computer's root reaches Archil. Its tools' none is init's own
			// either way, read back by the probe from inside, as the tool user. A dial machine's root reaches this server.
			egress: archil || throughProxy(spec.network) || boot !== undefined,
			...(this.host.facts.daemon === "pid1" && boot === undefined ? { command: commands.entrypoint } : {}),
			...(boot === undefined ? {} : { boot: { env: boot.value } }),
			...(spec.gpu === undefined ? {} : { gpu: spec.gpu }),
			...(spec.volumes === undefined ? {} : { volumes: { ...spec.volumes } }),
			...(spec.cpus === undefined ? {} : { cpus: spec.cpus }),
			...(spec.memoryMb === undefined ? {} : { memoryMb: spec.memoryMb }),
			...(this.#takesUser && spec.user !== undefined ? { user } : {}),
		};
		const { createMs } = this.#timeouts;
		// The vendor's create request, sent to answered.
		const sent = performance.now();
		const sentAt = Date.now();
		// Never signalled, only raced: an aborted call could leave a machine made whose id never came back. One that lands
		// after this gave up is deleted by its id; one that fails after it, by its name where it may have made one.
		// Only the caller still waiting for the create owns its progress. Keep the late cleanup independent.
		let progress = onProgress;
		const report = (words: string) => { if (!signal?.aborted) progress?.(words); };
		const created = await hostCall(this.host, `${this.#label}'s create`, (ctx) => this.host.create(request, { timeoutMs: ctx.timeoutMs, ...(onProgress ? { onProgress: report } : {}) }), createMs, signal, (made) =>
			made.ok ? this.#kill(made.value.id) : mayHaveMade(made.error.code) ? this.#deleteNamed(name, nameAsk(this.host, spec)) : undefined,
		);
		progress = undefined;
		marked(mark, "create", sent);
		if (!created.ok) {
			// A machine of this create's that lands after this never dials: its token goes with the create.
			await this.#revoke(name);
			const { code, message } = created.error;
			// A baked image the vendor no longer has (dropped, or deleted by another's hand): the next create installs.
			if (key !== undefined && image !== undefined && (code === "not_found" || code === "invalid")) evict(key, image);
			if (code === "aborted" || code === "timeout") {
				this.#end(name);
				return this.#fail(code, `${message}; a machine it makes after this is deleted as it lands, and ${this.#label} ends it by ${deadline} either way`);
			}
			if (!mayHaveMade(code) || created.error.noImage) return created;
			this.#end(name);
			const swept = await this.#deleteNamed(name, nameAsk(this.host, spec));
			return this.#failAs({ ...created.error, ...(swept.left ? { left: true as const } : {}) }, `${this.#label} did not create the machine: ${message}${swept.words}`);
		}
		this.#requests.made(name);
		const bakes = key === undefined ? {} : image === undefined ? { bake: key } : { baked: { key, image } };
		const { machine } = created.value;
		// What this request put in the machine: a boot env holds its token, a named volume the caller's files, and an Archil
		// computer's or an agent's own machine may be held elsewhere by its name. With none of them it is bare until it runs.
		const bare = request.boot === undefined && request.volumes === undefined && !archil && !kept;
		return ok({ ref: { id: created.value.id, name }, made: { ...(bare ? { bareSince: sentAt } : {}), deadline, maxDeadline, labels, daemon: read.daemon, sha256, gz: read.gz, commands, user, ...bakes, ...(machine === undefined ? {} : { machine }) } });
	}

	/**
	 * The bake key of a computer of spec with this daemon (./bake.ts), where it may start from a baked image: the host's
	 * account (bake.scope), the host, the image, the daemon's sha256 and the paths the seed makes root's alone. None for an
	 * Archil computer, whose mount is its own step before init; a GPU computer, whose machine is not the seed's kind (the
	 * seed has no GPU); one with volumes, which a warm machine made before it was asked for has none of; or where the
	 * provider bakes nothing. A build's key holds its entrypoint's sha256 too: another baked-start is another image.
	 */
	#bakeKeyOf(spec: ComputerSpec, sha256: string): string | undefined {
		const bake = this.host.bake;
		if (this.#bakePrefix === undefined || bake === undefined || spec.mount?.kind === "archil" || spec.gpu !== undefined || spec.volumes !== undefined) return undefined;
		return bakeKey([bake.scope, this.id, this.host.facts.daemon, spec.image, sha256, ...(this.host.facts.rootOnly ?? []), ...(this.#built === undefined ? [] : [`built ${this.#built.sha256}`])]);
	}

	/**
	 * The image of image with the daemon at daemonPath baked in, made once in this process for every provider over this
	 * host's account (./bake.ts): an image made already, a bake in flight, or a new bake from a seed machine made for it
	 * alone, which is deleted once the image is made. A failure is said on onNote once, and answered again until
	 * BAKE_RETRY_MS has passed. unsupported where the provider bakes nothing (HostedOptions.bake).
	 */
	async bakeImage(image: string): Promise<Result<string>> {
		let read: DaemonRead;
		try {
			read = daemonAt(this.#daemonPath);
		} catch {
			return this.#fail("no_daemon", noDaemonWords(this.#daemonPath));
		}
		const key = this.#bakeKeyOf({ image, lifetimeMs: 0, network: "none" }, read.sha256);
		if (key === undefined) return this.#fail("unsupported", `${this.#label} computers here install the daemon in each machine: no image is baked`);
		const baked = await this.#bake(key, image, read);
		return baked.ok ? ok(baked.image) : this.#failAs(baked.error, baked.error.message);
	}

	/**
	 * The provider contract's buildImage: the host's (MachineHost.buildImage) under the spec's digest's name
	 * (builtImageName), within BAKE_BUILD_MS; its progress said on onProgress. unsupported where the host builds none, or
	 * where its machines dial this server: a built image holds no agentrun-dial, so its machine would never dial.
	 */
	async buildImage(image: ImageSpec, { signal, onProgress }: CallContext & { onProgress?: (words: string) => void } = {}): Promise<Result<string>> {
		const build = this.host.buildImage;
		const refused = this.buildRefusal();
		if (build === undefined || refused !== undefined) return this.#fail("unsupported", refused ?? `${this.#label} builds no image from a spec`);
		const issues = imageSpecIssues(image, "image");
		if (issues.length > 0) return this.#fail("invalid", issues.map(({ message }) => message).join("; "));
		const name = builtImageName(image);
		const say = (words: string) => {
			try {
				onProgress?.(words);
			} catch {
				// A listener that throws is no failure of the build's.
			}
		};
		return this.#call(`the build of the image ${name} (FROM ${image.from})`, (ctx) => build.call(this.host, image, name, say, ctx), BAKE_BUILD_MS, signal);
	}

	/** The provider contract's buildRefusal: none where the host builds and its machines are exec'd; a machine that dials
	 *  this server takes the box image's agentrun-dial, which an image built from a spec lacks. */
	buildRefusal(): string | undefined {
		if (this.host.buildImage === undefined) return `${this.#label} builds no image from a spec`;
		if (this.host.facts.connect === "dial") return `${this.#label} computers here dial this server, which takes the box image's agentrun-dial: an image built from a spec has none, so it builds on connect exec alone`;
		return undefined;
	}

	/** The provider contract's hasImage: the host's (MachineHost.hasImage), within requestMs; unsupported where it has none. */
	async hasImage(image: string, { signal }: CallContext = {}): Promise<Result<boolean>> {
		const has = this.host.hasImage;
		if (has === undefined) return this.#fail("unsupported", `${this.#label} can't say whether it holds an image`);
		return this.#call(`the read of the image ${image}`, (ctx) => has.call(this.host, image, ctx), this.#timeouts.requestMs, signal);
	}

	/** bakeOnce of key, its failure said on onNote; once it has its image, the old builds' images go (#sweepBakes). */
	async #bake(key: string, image: string, read: DaemonRead) {
		const { sha256 } = read;
		let made: string | undefined;
		const baked = await bakeOnce(
			key,
			async () => {
				const baked = await this.#seed(key, image, read);
				made = baked.image;
				await this.#sweepBakes(image, this.#bakeName(image, sha256), baked.image);
				return baked;
			},
			(error) => this.#onNote?.({ computer: image, note: `baking the daemon (sha256 ${sha256.slice(0, 12)}) into ${image} failed, so computers install it as before: ${error.message}` }),
		);
		// Its own build or find kept the host's settings on it; another provider's bake did at that one's (#warm).
		if (baked.ok && made === baked.image) this.#warmed.add(baked.image);
		else if (baked.ok) await this.#warm(baked.image);
		return baked;
	}

	/**
	 * The host's own settings on a baked image another provider of the process made or found (MachineBake.warm: Daytona's
	 * warm pool of this provider's size), once per image: the bake cache is the process's, a pool's size the provider's.
	 * A failure is said on onNote; creates from the image go on either way.
	 */
	async #warm(image: string): Promise<void> {
		const bake = this.host.bake;
		const warm = bake?.warm;
		if (bake === undefined || warm === undefined || this.#warmed.has(image)) return;
		this.#warmed.add(image);
		const kept = await this.#call(`the warm pool of the baked image ${image}`, (ctx) => warm.call(bake, image, ctx), this.#timeouts.requestMs);
		if (!kept.ok) this.#onNote?.({ computer: image, note: `${kept.error.message}; creates from ${image} start cold` });
	}

	/**
	 * A bake's name: the prefix, 8 hex of the account, host and image (the bake key's parts but the daemon), and the
	 * daemon's sha256, 12. The same in every process for one key, so the vendor holds one image per account, image and
	 * daemon build however often the process starts; another daemon build is another name, so an image is never baked
	 * over one a process of the last build still starts from. A built image's 12 are of the daemon's sha256 and its
	 * entrypoint's together: a changed baked-start is a new name, never an old image reused.
	 */
	#bakeName(image: string, sha256: string): string {
		const bake = this.host.bake as NonNullable<MachineHost["bake"]>;
		const of = bakeKey([bake.scope, this.id, this.host.facts.daemon, image, ...(this.host.facts.rootOnly ?? [])]);
		const build = this.#built === undefined ? sha256 : createHash("sha256").update(`${sha256}\n${this.#built.sha256}`).digest("hex");
		return `${this.#bakePrefix}-${of.slice(0, 8)}-${build.slice(0, 12)}`;
	}

	/**
	 * A bake (./bake.ts). First the image a bake of this name made before, in any process, where the host finds images
	 * (MachineBake.find): it is the answer, and no seed is made. Else a seed machine from image, made for it alone (its one
	 * label SEED_LABEL, no computer's, no network, no boot, at most SEED_LIFETIME_MS to live; a pid1 host's command a
	 * sleep, never the entrypoint), the daemon installed as a create installs it and read back to sha256, init never
	 * started; then the host's snapshot of it, and the seed's delete by its id whatever happened. A found image is held to
	 * the create's sha256 as a made one is (#fromBaked). One this process refused for key (bake.ts refuse) is never the
	 * answer, though its delete failed: a new build is made under the same name, which E2B, whose image id is the name's,
	 * makes over it. Throws a step's failure (BakeFailed).
	 */
	async #seed(key: string, image: string, { daemon, sha256, gz }: DaemonRead): Promise<BakedImage> {
		const bake = this.host.bake as NonNullable<MachineHost["bake"]>;
		const name = this.#bakeName(image, sha256);
		if (bake.find !== undefined) {
			const find = bake.find.bind(bake);
			const found = await this.#call(`the lookup of the baked image ${name}`, (ctx) => find(name, ctx), this.#timeouts.createMs);
			if (!found.ok) throw new BakeFailed(found.error);
			if (found.value !== undefined && !refused(key, found.value)) return found.value;
		}
		const { build, snapshot: snapshotOf } = bake;
		if (this.#built !== undefined && build !== undefined) {
			// The vendor builds it, FROM image, with the daemon and baked-start in it: no seed machine.
			const entrypoint = { path: BAKED_START, script: this.#built.script };
			const bytes = new Uint8Array(daemon.buffer, daemon.byteOffset, daemon.byteLength);
			const made = await this.#call(`the build of the baked image ${name}`, (ctx) => build.call(bake, { name, image, daemon: bytes, sha256, entrypoint }, ctx), BAKE_BUILD_MS);
			if (!made.ok) throw new BakeFailed(made.error);
			// The build this process refused, answered again (its delete failed): never started from, and no build over it
			// here. A new build under the same name has an id of its own (BakedImage.build), and is taken.
			if (refused(key, made.value)) throw new BakeFailed({ code: "refused", message: `the build of ${name} answered ${made.value.image}${made.value.build === undefined ? "" : ` (build ${made.value.build})`}, a build whose daemon was refused here, so creates install the daemon` });
			return made.value;
		}
		if (snapshotOf === undefined) throw new BakeFailed({ code: "unsupported", message: `${this.#label} makes no image of a machine` });
		const pid1 = this.host.facts.daemon === "pid1";
		const now = Date.now();
		const ends = now + SEED_LIFETIME_MS;
		const request: MachineRequest = {
			name,
			image,
			labels: { [SEED_LABEL]: name },
			lifetimeMs: SEED_LIFETIME_MS,
			backstopAt: new Date(ends).toISOString(),
			egress: false,
			...(pid1 ? { command: ["sleep", String(SEED_LIFETIME_MS / 1000)] } : {}),
		};
		const created = await hostCall(this.host, `${this.#label}'s create of the seed ${name}`, (ctx) => this.host.create(request, { timeoutMs: ctx.timeoutMs }), this.#timeouts.createMs, undefined, (made) =>
			made.ok ? this.#kill(made.value.id) : undefined,
		);
		if (!created.ok) throw new BakeFailed(created.error);
		const ref = { id: created.value.id, name };
		try {
			const running = await this.#running(ref);
			if (!running.ok) throw new BakeFailed(running.error);
			// Atomic on every host: the daemon is moved into place only once it reads sha256, so an image never holds another.
			const commands = hostedCommands({ staging: `${STAGING}${randomBytes(8).toString("hex")}`, atomic: true, sha256, rootOnly: this.host.facts.rootOnly ?? [] });
			const uploaded = await this.#upload(ref, commands, gz);
			if (!uploaded.ok) throw new BakeFailed(uploaded.error);
			const installed = await this.#install(ref, commands, sha256);
			if (!installed.ok) throw new BakeFailed(installed.error);
			const left = ends - Date.now() - SEED_MARGIN_MS;
			if (left <= 0) throw new BakeFailed({ code: "timeout", message: `the seed ${name} had no time left for its snapshot` });
			const snapshot = await this.#call(`the snapshot of the seed ${name}`, (ctx) => snapshotOf.call(bake, ref.id, name, ctx), Math.min(left, MAX_TIMEOUT_MS));
			if (!snapshot.ok) throw new BakeFailed(snapshot.error);
			return snapshot.value;
		} finally {
			await this.#kill(ref.id);
		}
	}

	/**
	 * Where the host lists its images (MachineBake.images, a vendor that keeps them until they are deleted): this bake's
	 * group's images of other daemon builds last used more than sweepAfterMs ago (staleBakes), each deleted by the id the
	 * listing answered; never the current one. Best effort: a failure is said on onNote and the bake stands.
	 */
	async #sweepBakes(image: string, name: string, current: string): Promise<void> {
		const bake = this.host.bake;
		if (bake?.images === undefined) return;
		const images = bake.images.bind(bake);
		const group = `${name.slice(0, name.lastIndexOf("-"))}-`;
		const note = (words: string) => this.#onNote?.({ computer: image, note: `the old baked images ${group}* were not swept: ${words}` });
		const listed = await this.#call(`the listing of the baked images ${group}*`, (ctx) => images(group, ctx), this.#timeouts.listMs);
		if (!listed.ok) return note(listed.error.message);
		for (const old of staleBakes(listed.value, { name, image: current }, Date.now(), this.#sweepAfterMs)) {
			const gone = await this.#call(`the delete of the old baked image ${old}`, (ctx) => bake.forget(old, ctx), this.#timeouts.requestMs);
			if (!gone.ok) note(gone.error.message);
		}
	}

	/**
	 * A baked image whose daemon was not this create's: no create starts from it again, nor a find in this process
	 * (bake.ts refuse), and the vendor's copy is deleted, best effort (a vendor that keeps images until deleted keeps
	 * one whose delete failed, under its name, until a bake of that name builds over it).
	 */
	async #forgetBaked({ key, image }: { key: string; image: string }): Promise<void> {
		refuse(key, image);
		const bake = this.host.bake;
		if (bake !== undefined) await this.#call(`the delete of the baked image ${image}`, (ctx) => bake.forget(image, ctx), this.#timeouts.requestMs);
	}

	/**
	 * A dial machine's environment (MachineRequest.boot.env, spec/computer/attach.md): its own token, minted here to stop
	 * at backstopAt and naming the run its labels name (`run`), where it dials and fetches the daemon, the daemon's
	 * sha256, and init's flags as start gives them.
	 */
	async #boot(name: string, backstopAt: string, init: Parameters<typeof initFlags>[0], sha256: string, run: string | undefined): Promise<Result<Record<string, string>>> {
		const dialed = this.#dialed();
		if ("problem" in dialed) return undialed(dialed);
		let token: string;
		try {
			token = await dialed.dial.tokens.mint(name, { kind: this.#kind, os: "linux", arch: this.host.facts.arch, expiresAt: new Date(backstopAt), ...(run !== undefined ? { run } : {}) });
		} catch (error) {
			return this.#fail("refused", `minting ${name}'s machine token failed, so ${this.#label} was not called: ${words(error)}`);
		}
		return ok({
			AGENTRUN_ATTACH_URL: dialed.attach,
			AGENTRUN_ATTACH_TOKEN: token,
			AGENTRUN_DAEMON_URL: dialed.daemon,
			AGENTRUN_DAEMON_SHA256: sha256,
			AGENTRUN_INIT_ARGS: initFlags(init).join(" "),
			// A desktop's init gets its display as the exec path's start gives it: DISPLAY, which agentrun-dial passes on.
			...(this.#desktop === undefined ? {} : { DISPLAY: this.#desktop.display }),
			// The relay the machine reaches this server through: agentrun-dial's fetch and computerd attach both dial it.
			...(this.#attachEgress === undefined ? {} : { [ATTACH_EGRESS_ENV]: this.#attachEgress }),
		});
	}

	/** Deletes a machine create gives up on, then waits, under the caller's signal, until get answers none for it. One given
	 *  up as unstarted is left to the caller to delete. */
	async #abandon(ref: ComputerRef, error: ComputerError, signal?: AbortSignal, mounted = false): Promise<Result<never>> {
		this.#end(ref.name);
		// Given up before anything was put in it: its delete is the caller's (ComputerError.unstarted), never waited for here.
		if (error.unstarted !== undefined) return { ok: false, error };
		// A computer create made whole (its Archil folder mounted) lets go of the folder first, as release does.
		const read = mounted ? await this.#get(ref.id) : undefined;
		const { gone } = await this.#remove(ref, read?.ok ? read.value : undefined, signal);
		// The delete is never signalled, so an abort is the wait's, after the delete took.
		const after = gone.ok
			? "was deleted"
			: gone.error.code === "aborted"
				? `was deleted, and the wait for it to go was aborted; ${this.#label} ends it at its deadline if the delete did not take`
				: `could not be deleted (${gone.error.message}); it ends at its deadline`;
		// A delete that did not take leaves the machine running: the caller is told (ComputerError.left), never to start
		// another for the same request beside it.
		const left = !gone.ok && gone.error.code !== "aborted";
		return this.#failAs({ ...error, ...(left ? { left: true as const } : {}) }, `the computer ${ref.name} ${after}: ${error.message}`);
	}

	/**
	 * Every machine carrying a name create gave, deleted and read back gone: for a create that may have made one whose
	 * id never came (mayHaveMade), never after a refusal, where a machine under the name is another's. The
	 * listing shows a new machine a moment after the vendor makes it, so it is read for the name until one shows or
	 * listedMs passes, as create's listing check reads it. Best effort, in words. `also`: this create's run and epoch
	 * (nameAsk), which a machine it made carries in its name. `left`: one it found could not be deleted (ComputerError.left);
	 * none found is not one, as most failed creates made none.
	 */
	async #deleteNamed(name: string, also?: Record<string, string>): Promise<{ readonly words: string; readonly left: boolean }> {
		const { listedMs, pollMs } = this.#timeouts;
		const until = Date.now() + listedMs;
		let found: Machine[];
		for (let delay = Math.min(LISTED_POLL_MS, pollMs); ; delay = Math.min(delay * 2, pollMs)) {
			const listed = await foundBy(this.host, "the listing by name", byName(name), this.#timeouts, undefined, also);
			if (!listed.ok) return { words: `; a machine named ${name} may be left (${listed.error.message}), which ends at its deadline`, left: false };
			found = listed.value.filter((machine) => ours(machine.labels, name));
			if (found.length > 0 || Date.now() >= until) break;
			await pause(Math.min(delay, until - Date.now()));
		}
		if (found.length === 0) return { words: `; no machine named ${name} was listed within ${seconds(listedMs)}, and any it made ends at its deadline`, left: false };
		const said: string[] = [];
		let left = false;
		for (const machine of found) {
			const { gone } = await this.#remove({ id: machine.id, name }, undefined);
			left ||= !gone.ok;
			said.push(gone.ok ? `${machine.id} was deleted and read back gone` : `${machine.id} may be left (${gone.error.message}), which ends at its deadline`);
		}
		return { words: `; the machine named ${name} it made: ${said.join("; ")}`, left };
	}

	/** The host's delete, never signalled: a delete that cleans up after an abort must outlive it. Not found is done. */
	async #kill(id: string): Promise<Result<void>> {
		// Its bridge's kill is sent now, never waited on: the delete ends it either way.
		this.#closeKept(id);
		const killed = await this.#call(`the delete of ${id}`, (ctx) => this.host.delete(id, ctx), this.#timeouts.requestMs);
		if (!killed.ok && killed.error.code !== "not_found") return killed;
		return ok(undefined);
	}

	/** The pause between two reads of a machine that is starting: the next read comes after it, within createMs. */
	#startPollMs(): number {
		return Math.min(START_POLL_MS, this.#timeouts.pollMs * 10);
	}

	/** The host's get, bounded by requestMs; a machine the vendor reports as not found is none. */
	#get(id: string, signal?: AbortSignal): Promise<Result<Machine | undefined>> {
		return readMachine(this.host, id, this.#timeouts.requestMs, signal);
	}

	/** The machine running, read while it starts (within createMs, or until `giveUp`, where one still starting is given up as
	 *  unstarted); gone or failed is refused in words. */
	async #running(ref: ComputerRef, signal?: AbortSignal, giveUp?: { readonly at: number; readonly withinMs: number }): Promise<Result<Machine>> {
		const until = giveUp?.at ?? Date.now() + this.#timeouts.createMs;
		for (;;) {
			// Its labels are read after this, as written (#prepare).
			const read = await readMachine(this.host, ref.id, this.#timeouts.requestMs, signal);
			if (!read.ok) return read;
			const machine = read.value;
			// A machine the vendor failed, gone or stopped in its words: the create stops in them, not at createMs.
			if (machine?.why !== undefined && (machine.state === "gone" || machine.state === "stopped")) return this.#fail("vendor", `${this.#label} could not start ${ref.name}: ${machine.why}`);
			if (machine === undefined || machine.state === "gone") return this.#fail("gone", `${ref.name} was gone before it ran`);
			if (machine.state !== "starting") return ok(machine);
			if (Date.now() + this.#startPollMs() >= until) {
				if (giveUp === undefined) return this.#fail("timeout", `${ref.name} did not start within ${seconds(this.#timeouts.createMs)}`);
				return { ok: false, error: { code: "timeout", message: `${ref.name} did not start within ${seconds(giveUp.withinMs)} of its create`, unstarted: ref } };
			}
			await pause(this.#startPollMs(), signal);
			if (signal?.aborted) return this.#fail("aborted", "create was aborted while the machine started");
		}
	}

	/**
	 * Every way a machine, as the vendor reads it back, differs from what create asked for: its labels and its state. The
	 * rest is read from inside (the daemon, the probe). Pure: no call.
	 */
	#machineDrift(machine: Machine, labels: Record<string, string>): string[] {
		const found: string[] = [];
		for (const [key, value] of Object.entries(labels)) if (machine.labels[key] !== value) found.push(`label ${key}: declared ${show(value)}, read back ${show(machine.labels[key])}`);
		if (machine.state !== "running") found.push(`state: declared "running", read back ${show(machine.state)}`);
		return found;
	}

	/**
	 * Everything between the vendor's answer and a computer that passed the read-back, whose value is what the read-back
	 * recorded that does not refuse it (notes).
	 */
	async #prepare(spec: ComputerSpec, ref: ComputerRef, { labels, gz, sha256, commands, user, baked, machine, bareSince }: Made, signal?: AbortSignal, mark?: CreateMark): Promise<Result<string[]>> {
		const { execMs } = this.#timeouts;
		let at = performance.now();
		// The machine as the vendor's create answered it, where it reads as declared (running, its labels): no get. Else read
		// while it starts.
		const answered = machine === undefined ? undefined : unpacked(this.host, machine);
		const asAnswered = answered !== undefined && this.#machineDrift(answered, labels).length === 0;
		const withinMs = this.#startsWithin.get(ref.name);
		const giveUp = withinMs !== undefined && bareSince !== undefined && this.host.facts.startsInSeconds === true && spec.gpu === undefined ? { at: bareSince + withinMs, withinMs } : undefined;
		const running = asAnswered ? ok(answered) : await this.#running(ref, signal, giveUp);
		if (!asAnswered) marked(mark, "running", at);
		if (!running.ok) return running;
		if (running.value.resources !== undefined) this.#given.set(ref.id, running.value.resources);
		const drift = this.#machineDrift(running.value, labels);
		if (drift.length > 0) return this.#fail("refused", `it did not match its spec: ${drift.join("; ")}`);
		const gpu = spec.gpu !== undefined;
		const want: Expected = { user, isolation: (gpu ? this.#configuration.gpu?.isolation : undefined) ?? this.host.facts.isolation, gpu };
		// Named volumes mount root's: each made the computer user's before anything of the create's runs as it.
		if (spec.volumes !== undefined) {
			at = performance.now();
			const owned = await runToExit(this.host, ref.id, volumesCommand(user, Object.keys(spec.volumes)), { ms: this.#timeouts.execMs, ...(signal ? { signal } : {}), what: `making the volumes ${user}'s in ${ref.name}` });
			marked(mark, "volumes", at);
			if (!owned.ok) return owned;
			if (owned.value.exitCode !== 0) return this.#fail("refused", `making the volumes the computer user's failed (exit ${owned.value.exitCode}): ${`${owned.value.stdout} ${owned.value.stderr}`.trim().slice(0, 300)}`);
		}
		// A dial machine's agentrun-dial fetched the daemon, held it to AGENTRUN_DAEMON_SHA256 (this create's daemon's) and
		// started init itself: the drift check holds by that sha, so nothing is installed or read back here.
		if (this.#dialing) return this.#start(spec, ref, commands, want, signal, mark);
		if (baked !== undefined) return this.#fromBaked(spec, ref, commands, sha256, baked, want, signal, mark);
		const uploaded = await this.#upload(ref, commands, gz, signal, mark);
		if (!uploaded.ok) return uploaded;
		// A child with no Archil folder to mount between them installs the daemon and starts init in one command (boot).
		if (this.host.facts.daemon === "child" && spec.mount?.kind !== "archil") return this.#start(spec, ref, commands, want, signal, mark, sha256);
		const installed = await this.#install(ref, commands, sha256, signal, mark);
		if (!installed.ok) return installed;
		const installer = installed.value;
		// The run's folder, after the daemon is in place (serve runs it) and before init starts: no tool program runs before
		// it is mounted. A folder mounted for a computer create then gives up on is let go before the delete, never signalled.
		const started = async () => {
			const done = await this.#start(spec, ref, commands, want, signal, mark);
			return done.ok && installer !== undefined ? ok([installer, ...done.value]) : done;
		};
		if (spec.mount?.kind !== "archil") return started();
		const root = rootOf(this.host, ref.id, ref.name);
		at = performance.now();
		const mounted = await this.#mountArchil(root, ref, { mount: spec.mount, run: spec.labels?.[RUN_LABEL] as string, epoch: claimEpoch(spec.labels), serverId: spec.labels?.[RUN_SERVER_LABEL], startedAt: spec.labels?.[RUN_START_LABEL] }, signal);
		marked(mark, "mount", at);
		if (!mounted.ok) return mounted;
		if (this.host.facts.daemon === "pid1") {
			// The entrypoint waits for this gate as well as the daemon: init starts once the folder is there.
			const gated = await root.run(["sh", "-c", 'touch "$1"', "sh", ARCHIL_GATE], { timeoutMs: execMs, ...(signal ? { signal } : {}) });
			if (!gated.ok || gated.value.exitCode !== 0) {
				await archilRelease({ root, client: undefined, ...(spec.mount.shared ? { shared: true } : {}), timeoutMs: this.#timeouts.mountMs });
				return gated.ok ? this.#fail("refused", `the Archil gate was not made (exit ${gated.value.exitCode}): ${gated.value.output.trim().slice(0, 300)}`) : gated;
			}
		}
		const done = await started();
		if (!done.ok || signal?.aborted) await archilRelease({ root, client: undefined, ...(spec.mount.shared ? { shared: true } : {}), timeoutMs: this.#timeouts.mountMs });
		else {
			// Mounted and read back: measured beside what the caller does next, never waited for.
			const told = this.#distances.get(ref.name);
			if (told !== undefined) {
				const letGo = new AbortController();
				this.#measuring.set(ref.id, letGo);
				void mountDistance(root, { ...(this.#archilEgress ? { egress: this.#archilEgress } : {}), ended: letGo.signal })
					.then(told)
					.catch(() => undefined)
					.finally(() => this.#measuring.delete(ref.id));
			}
		}
		return done;
	}

	/**
	 * The daemon's bytes put in a machine made from the spec's image, as root: the host's root-only paths made root's
	 * alone first (before anything of this create's is in the machine: what root runs is root's alone; the Archil helper's
	 * sha256, read at the mount's preflight, is read after this), then the daemon's gzip, waited for here alone (it was
	 * started at the daemon's read), uploaded to install's staging path, where install unpacks it.
	 */
	async #upload(ref: ComputerRef, commands: HostedCommands, gz: DaemonRead["gz"], signal?: AbortSignal, mark?: CreateMark): Promise<Result<void>> {
		const { uploadMs, execMs } = this.#timeouts;
		let at = performance.now();
		if ((this.host.facts.rootOnly ?? []).length > 0) {
			const closed = await runToExit(this.host, ref.id, commands.rootOnly, { ms: execMs, ...(signal ? { signal } : {}), what: `making system paths root's alone in ${ref.name}` });
			marked(mark, "root_only", at);
			if (!closed.ok) return closed;
			if (closed.value.exitCode !== 0) return this.#fail("refused", `making system paths root's alone failed (exit ${closed.value.exitCode}): ${`${closed.value.stdout} ${closed.value.stderr}`.trim().slice(0, 300)}`);
		}
		const staging = commands.install[4] as string;
		const upload = this.host.upload?.bind(this.host);
		at = performance.now();
		// This start's own wait on the shared gzip: a start cut meanwhile (a read deleted its machine) sends nothing.
		const waited = await gzWithin(gz, signal);
		if (waited === undefined || "error" in waited) {
			marked(mark, "upload", at);
			return waited === undefined
				? this.#fail("aborted", `the daemon's upload into ${ref.name} was aborted before it began`)
				: this.#fail("invalid", `the daemon binary at ${this.#daemonPath} could not be gzipped for its upload: ${words(waited.error)}`);
		}
		const { packed } = waited;
		const bytes = new Uint8Array(packed.buffer, packed.byteOffset, packed.byteLength);
		const uploaded = upload
			? await this.#call(`the daemon's upload into ${ref.name}`, (ctx) => upload(ref.id, staging, bytes, ctx), uploadMs, signal)
			: await uploadThroughExec(this.host, ref.id, staging, bytes, uploadMs, signal);
		marked(mark, "upload", at);
		if (!uploaded.ok) return this.#failAs(uploaded.error, `the daemon's upload was refused: ${uploaded.error.message}`);
		return ok(undefined);
	}

	/** The uploaded daemon's install, read back to sha256: its value is who installed it (#installed), for the notes. */
	async #install(ref: ComputerRef, commands: HostedCommands, sha256: string, signal?: AbortSignal, mark?: CreateMark): Promise<Result<string | undefined>> {
		const at = performance.now();
		const install = await runToExit(this.host, ref.id, commands.install, { ms: this.#timeouts.execMs, ...(signal ? { signal } : {}), what: `the daemon's install in ${ref.name}` });
		marked(mark, "install", at);
		if (!install.ok) return install;
		return this.#installed(install.value, sha256, install.value.exitCode !== 0, `${install.value.stdout} ${install.value.stderr}`.trim());
	}

	/**
	 * #prepare on a machine made from a baked image (./bake.ts): no upload, no install. One command reads the daemon there
	 * back and holds it to this create's sha256 before anything starts it: a pid1 host's verify, which then writes the
	 * marker its entrypoint waits for; a child host's ready, which makes the root-only paths root's alone first, then
	 * closes the session buses and starts init. A daemon that reads another sha256, or none, refuses the create (the
	 * machine is deleted by #createOnce) and the image is forgotten: the next create installs the daemon and bakes anew.
	 * Loud, never a quiet install: an image whose daemon changed under its id is the vendor's fault or another's hand,
	 * and this create's name is spent on it.
	 */
	async #fromBaked(spec: ComputerSpec, ref: ComputerRef, commands: HostedCommands, sha256: string, baked: { key: string; image: string }, want: Expected, signal?: AbortSignal, mark?: CreateMark): Promise<Result<string[]>> {
		const pid1 = this.host.facts.daemon === "pid1";
		// A bridge that carries ready (HostFacts.readyInBridge): ready && stdio is the start's one command (#readyRefused).
		if (!pid1 && this.host.facts.readyInBridge) return this.#start(spec, ref, commands, want, signal, mark, undefined, { argv: commands.readyStdio, sha256, baked });
		const at = performance.now();
		const ran = await runToExit(this.host, ref.id, pid1 ? commands.verify : commands.ready, {
			ms: this.#timeouts.execMs,
			...(signal ? { signal } : {}),
			what: `${pid1 ? "reading the daemon back" : "reading the daemon back and starting it"} in ${ref.name}`,
		});
		marked(mark, pid1 ? "verify" : "ready", at);
		if (!ran.ok) return ran;
		const printed = `${ran.value.stdout} ${ran.value.stderr}`.trim();
		const read = /^sha256 ([0-9a-f]{64})$/m.exec(ran.value.stdout)?.[1];
		// Only verify's refusals forget the image: its exit 7 or a sha256 line of another daemon, and held's words (the
		// image's daemon path missing or not root's alone). A read-back that said no sha256 otherwise refuses this create
		// alone.
		if (ran.value.exitCode === 7 || (read !== undefined && read !== sha256)) return this.#bakedMismatch(baked, sha256, read, `exit ${ran.value.exitCode}: ${printed}`);
		if (read === undefined && printed.includes(NOT_HELD)) return this.#bakedUnheld(baked, printed);
		if (read === undefined) return this.#fail("refused", `readying the daemon from the baked image ${baked.image} failed before it was read back (exit ${ran.value.exitCode}): ${printed.slice(0, 500)}; the image is kept`);
		if (pid1) {
			if (ran.value.exitCode !== 0) return this.#fail("refused", `readying the daemon from the baked image ${baked.image} failed (exit ${ran.value.exitCode}): ${printed.slice(0, 500)}`);
			return this.#start(spec, ref, commands, want, signal, mark);
		}
		// ready's words past verify's are start's: the session buses it closed, or why init was not started.
		const said = this.#startSaid(ran.value);
		if (!said.ok) return said;
		const started = await this.#start(spec, ref, commands, want, signal, mark, undefined, true);
		return started.ok ? ok([...said.value, ...started.value]) : started;
	}

	/**
	 * A baked image whose daemon read back another sha256 than this create's, or none (read undefined; printed, what the
	 * command said): the image forgotten, and the create refused in those words.
	 */
	async #bakedMismatch(baked: { key: string; image: string }, sha256: string, read: string | undefined, printed: string): Promise<Result<never>> {
		await this.#forgetBaked(baked);
		const why = read === undefined ? `reads back no sha256 (${printed.slice(0, 300)})` : `reads sha256 ${read}, not ${sha256}`;
		return this.#fail("refused", `it did not match its spec: the daemon in the baked image ${baked.image} ${why}, so it was not started; the image is forgotten, and the next create installs the daemon`);
	}

	/**
	 * A baked image whose daemon path held() refused (printed, its words): the daemon missing from the image, or a path
	 * not root's alone. Every machine made from the image would be refused the same way, so the image is forgotten and
	 * the create refused in those words.
	 */
	async #bakedUnheld(baked: { key: string; image: string }, printed: string): Promise<Result<never>> {
		await this.#forgetBaked(baked);
		return this.#fail("refused", `the baked image ${baked.image} holds no daemon root's alone: ${printed.trim().slice(0, 300)}, so it was not started; the image is forgotten, and the next create installs the daemon`);
	}

	/**
	 * A bridge that carried ready and ended before hello with no READY_DONE: ready failed, so init was never started.
	 * Refused in ready's words, read from the bridge's stderr, as a one-shot ready's are: a sha256 line of another daemon
	 * (verify's exit 7, which always says it) or held's words with none (the image's daemon path missing or not root's
	 * alone) forget the image; anything else keeps it. No words at all (a log stream that ended or broke) prove nothing
	 * of ready: the create fails vendor, never refused. Other words with no sha256 line, a bus that would not close, or
	 * another failure refuse this create alone.
	 */
	async #readyRefused(said: string, ready: BridgeReady): Promise<Result<never>> {
		const read = /^sha256 ([0-9a-f]{64})$/m.exec(said)?.[1];
		if (read !== undefined && read !== ready.sha256) return this.#bakedMismatch(ready.baked, ready.sha256, read, said.trim());
		if (read === undefined && said.includes(NOT_HELD)) return this.#bakedUnheld(ready.baked, said);
		if (said.trim() === "") return this.#fail("vendor", `the bridge that carried ready ended before ready said a word (its output stream ended or broke), so nothing is known of the daemon in the baked image ${ready.baked.image}; the image is kept`);
		if (read === undefined) return this.#fail("refused", `readying the daemon from the baked image ${ready.baked.image} failed before it was read back: ${said.trim().slice(0, 500)}; the image is kept`);
		const start = this.#startSaid({ exitCode: undefined, stdout: said, stderr: "" });
		return start.ok ? this.#fail("refused", `starting the daemon failed: ${said.trim().slice(0, 500)}`) : start;
	}

	/**
	 * What start printed (a child's start, boot or ready), read: the session buses it closed, for the create's notes; or a
	 * refusal in its words: a bus that would not close (START_REFUSED), or another failure. Install's lines (who
	 * installed it, what it reads) are not its words. exitCode undefined: a failure whose code was not read (ready in a
	 * bridge that ended).
	 */
	#startSaid({ exitCode, stdout, stderr }: { exitCode: number | undefined; stdout: string; stderr: string }): Result<string[]> {
		const lines = stdout.split("\n").filter((line) => !INSTALL_LINE.test(line));
		const code = exitCode === undefined ? "" : ` (exit ${exitCode})`;
		if (exitCode !== 0 && lines.includes(START_REFUSED)) {
			const said = `${lines.filter((line) => line !== START_REFUSED).join("\n")} ${stderr}`.trim();
			return this.#fail("refused", `closing the session buses in /tmp to the computer's user failed${code}: ${said.slice(0, 300)}`);
		}
		if (exitCode !== 0) {
			const said = `${lines.filter((line) => !line.startsWith("closed ")).join("\n")} ${stderr}`.trim();
			return this.#fail("refused", `starting the daemon failed${code}: ${said.slice(0, 500)}`);
		}
		const found = closedSocketsOf(stdout);
		return ok(found.length > 0 ? [`session buses in /tmp closed to the computer's user: ${found.join(", ")}`] : []);
	}

	/**
	 * What an install printed, read: who installed the daemon (installerOf), for the create's notes; or a refusal, in the
	 * checksum's words when the binary it wrote reads back another sha256 than the upload's, else in its own when it
	 * failed (said, its output).
	 */
	#installed({ exitCode, stdout }: { exitCode: number; stdout: string }, sha256: string, failed: boolean, said: string): Result<string | undefined> {
		const read = /^sha256 ([0-9a-f]{64})$/m.exec(stdout)?.[1];
		// An atomic install that reads another sha256 says it and fails before the move (exit 7): nothing is in place.
		if (read !== undefined && read !== sha256 && exitCode !== 0) return this.#fail("refused", `it did not match its spec: daemon: uploaded sha256 ${sha256}, the binary written reads back ${read}, so it was not moved into place`);
		if (failed) return this.#fail("refused", `installing the daemon failed (exit ${exitCode}): ${said.slice(0, 500)}`);
		if (read !== sha256) return this.#fail("refused", `it did not match its spec: daemon: uploaded sha256 ${sha256}, the installed binary reads back ${show(read)}`);
		return ok(installerOf(stdout));
	}

	/**
	 * The rest of #prepare from the daemon's upload on (sha256 given: boot installs it) or its install on: init started,
	 * its first connection checked. ready: init was started already (a child's ready, #fromBaked), or a BridgeReady: the
	 * first bridge runs ready itself (#openWhenListening). Over a bridge, the reads from inside are sent with its hello
	 * (openBridge early) but for a desktop, whose display starts first; and the create's last convergence starts then
	 * (#bridged).
	 */
	async #start(spec: ComputerSpec, ref: ComputerRef, commands: HostedCommands, want: Expected, signal?: AbortSignal, mark?: CreateMark, sha256?: string, ready: boolean | BridgeReady = false): Promise<Result<string[]>> {
		/** What the start said, for the create's notes: who installed the daemon (boot), the session buses closed. */
		const started: string[] = [];
		let at = performance.now();
		if (this.host.facts.daemon === "child" && !this.#dialing && !ready) {
			// One command: the session buses in /tmp closed to the computer's user, then init started, so no program of its
			// runs before they are closed; a bus that will not close starts nothing (START_REFUSED). With sha256, the daemon's
			// install first, in the same command (boot); an install that fails starts nothing (INSTALL_REFUSED).
			const folded = sha256 !== undefined;
			const what = folded ? `installing the daemon, closing the session buses in /tmp and starting it in ${ref.name}` : `closing the session buses in /tmp and starting the daemon in ${ref.name}`;
			const init = await runToExit(this.host, ref.id, folded ? commands.boot : commands.start, { ms: this.#timeouts.execMs, ...(signal ? { signal } : {}), what });
			if (!init.ok) return init;
			const { exitCode, stdout, stderr } = init.value;
			if (folded) {
				const all = stdout.split("\n");
				const installed = this.#installed(init.value, sha256, exitCode !== 0 && all.includes(INSTALL_REFUSED), `${all.filter((line) => line !== INSTALL_REFUSED).join("\n")} ${stderr}`.trim());
				if (!installed.ok) return installed;
				// Who installed it, first in the create's notes.
				if (installed.value !== undefined) started.push(installed.value);
			}
			const said = this.#startSaid(init.value);
			if (!said.ok) return said;
			started.push(...said.value);
			marked(mark, "init", at);
			at = performance.now();
		}
		const dialNotes: string[] = [];
		const network = networkOfForm(formOf(spec.network));
		// The reads from inside, sent with the hello of the bridge that answers it (#checkInside's gate: a computer just
		// started, so its network's, where it is a form the probe reads).
		let reads: DaemonReads | undefined;
		const gate = typeof network === "string" || !("other" in network) ? network : undefined;
		const early = (client: ComputerConnection["client"]) => {
			reads = this.#desktop === undefined ? daemonReads(client, this.#timeouts.helloMs, signal, gate) : undefined;
			this.#bridged.get(ref.id)?.();
		};
		// To the daemon's hello: its first connection open (or its dial in), from init's start where it is not started here.
		const carried = typeof ready === "object" ? ready : undefined;
		const opened: Opened & { said?: string[]; refused?: true } = this.#dialing ? await this.#whenDialed(ref, dialNotes, signal) : await this.#openWhenListening(ref, signal, early, carried);
		marked(mark, "hello", at);
		// ready's words, from the bridge that carried it: the session buses it closed.
		started.push(...(opened.said ?? []));
		if (!opened.ok) {
			if (opened.error.code === "aborted" || this.#dialing || opened.refused) return opened;
			const why = await this.#initWords(ref);
			return this.#fail(opened.error.code, `the daemon did not answer: ${opened.error.message}${why ? `; init wrote: ${why}` : ""}`);
		}
		let notes: string[];
		let wire: Promise<Result<ProbeReport>> | undefined;
		let kept = false;
		// Attach's read, where create was asked to begin it: init is started, the last step that sets the computer's network,
		// user and mount, so what it reads is what stands. Its reads from inside wait for create's own checks (passed), so no
		// outside address is tried before the network's gate. Not for a dial machine (one connection), a desktop (its display
		// starts below) or an agent's computer (its ledger entry is written after).
		let passed: (ok: boolean) => void = () => {};
		if (this.#asksAhead.has(ref.name) && !this.#dialing && this.#desktop === undefined && spec.owner === undefined) {
			const checks = new Promise<boolean>((resolve) => (passed = resolve));
			this.#ahead.set(ref.id, this.#attachedById(ref.id, { ...(signal ? { signal } : {}) }, checks).catch((error: unknown) => this.#fail("vendor", `reading ${ref.name} back failed: ${words(error)}`)));
		}
		try {
			const mount = spec.mount?.kind === "archil" ? recordedMount({ ...spec.labels, ...archilLabels(spec.mount) }) : spec.mount?.kind === "sync" ? spec.mount : undefined;
			if (spec.mount?.kind === "archil" && !mount) return this.#fail("refused", "The Archil mount label is invalid.");
			const expected = mount === undefined ? undefined : recordedFolderOf(spec.labels, { mount });
			at = performance.now();
			const inside = await this.#checkInside(opened.value, ref.name, network, true, want, signal, expected, reads, mark);
			marked(mark, "inside", at);
			passed(inside.ok);
			if (!inside.ok) return inside;
			notes = inside.value;
			// Over a bridge, this connection, its daemon just checked, is kept for the computer's first connect (#kept), with
			// the hello read last (a desktop's, once its display answered), until its bridge ends. A dial machine's is the hub's
			// socket: closed.
			const held = this.#dialing ? undefined : this.#keep(ref, { ...opened.value, hello: inside.hello ?? opened.value.hello }, mount?.kind === "archil" && (mount.shared ? mount : true), opened.ended);
			kept = held !== undefined;
			// Network none passed its gate (#checkInside): the outside addresses are tried now, on this connection, beside the
			// rest of create and the caller's first call, never under create's signal; its lease closes once they end. On a
			// lease the caller shares, its answer can wait behind the caller's traffic past its bound: one it never had is
			// tried once more on a bridge of its own (#probeAlone) before the tripwire reads anything of it.
			if (network === "none") {
				const connection = held?.lease() ?? opened.value;
				wire = this.#probe(connection, ref.name).then(async (read) => {
					await connection.close().catch(() => undefined);
					return held !== undefined && !read.ok && read.unanswered ? this.#probeAlone(ref, read) : read;
				});
				this.#wires.set(ref.id, wire);
			}
		} finally {
			passed(false);
			if (wire === undefined && !kept) await opened.value.close();
		}
		return ok([...started, ...dialNotes, ...notes]);
	}

	/** What init wrote to its log (child) or the vendor's words of the machine (pid1): the end of it, or nothing. */
	async #initWords(ref: ComputerRef): Promise<string> {
		const { requestMs } = this.#timeouts;
		// A pid1 machine's init is its main process, with no log of start's: the vendor's words of the machine stand for it.
		if (this.host.facts.daemon === "child") {
			const log = await runToExit(this.host, ref.id, hostedCommands().log, { ms: requestMs, what: `reading init's log in ${ref.name}` });
			if (log.ok) return log.value.stdout.trim().slice(-500);
		}
		const read = await this.#get(ref.id);
		return read.ok && read.value?.why ? read.value.why.slice(-500) : "";
	}

	/**
	 * Inside the computer: for a desktop just made, the X server started through the daemon and hello declaring the
	 * display; then the daemon's own report (hello, credentials, home, binary) and the probe: on a computer just started
	 * (starting), the network gate whatever its network, read from inside with no outside address tried, then under open
	 * or a list the outside addresses and the relay (under none its tripwire tries them, #start); on one attached, the
	 * outside addresses, refused on an answer, a silent accept recorded in the notes it returns; and, for an Archil computer or a synced
	 * folder, the mount read back from inside, held to the one expected. want.user is the uid:gid the daemon runs as (undefined: read back,
	 * never root), want.runtime the kernel the probe must report. Its value says what was read back of the mount (mount)
	 * and, through the probe, the user the computer's programs run as (user). mark, a create's: told each part as it ends
	 * (inside.display, inside.reads, inside.outside, inside.mount), one after another, so together they are no longer
	 * than the create's inside step.
	 */
	async #checkInside(
		connection: ComputerConnection,
		name: string,
		network: NetworkPolicy,
		starting: boolean,
		want: Expected,
		signal?: AbortSignal,
		folder?: RecordedFolder,
		reads?: DaemonReads,
		mark?: CreateMark,
	): Promise<Result<string[]> & { mount?: MountReadBack; user?: string; hello?: ComputerConnection["hello"]; folderOnly?: true }> {
		let at = performance.now();
		const ended = (part: string) => {
			marked(mark, part, at);
			at = performance.now();
		};
		let current = connection;
		if (starting && this.#desktop) {
			const shown = await startDisplay(connection.client, this.#desktop, { version: VERSION, vendor: this.id, signal });
			if (!shown.ok) return (ended("inside.display"), shown);
			const hello = await connection.client.call("hello", { client: `@parcha/agentrun-computer ${VERSION}` }, { signal: bounded(this.#timeouts.helloMs, signal) });
			ended("inside.display");
			if (!hello.ok) return hello.error.code === "aborted" && !signal?.aborted ? this.#fail("timeout", `the daemon in ${name} did not answer hello within ${seconds(this.#timeouts.helloMs)}`) : hello;
			current = { ...connection, hello: hello.value };
		}
		// A computer just started, whatever its network: the daemon's own probe is the network gate too (no route out, no
		// resolver it can reach), and a gate that fails refuses it before any outside address is tried. Under none the
		// outside addresses are left to its tripwire (#start), after create's read-back; under open or a list they and the
		// relay are tried here, after the gate (#networkDrift).
		const asked = typeof network === "string" || !("other" in network) ? network : undefined;
		const gate = starting ? asked : undefined;
		// Reads sent with the bridge's hello (#start) are of this connection where no display was started on it first.
		const found = await daemonDrift(current, this.#daemonExpected(want.user, want.daemonVersion), this.#timeouts.helloMs, signal, gate, current === connection ? reads : undefined);
		ended("inside.reads");
		if (!found.ok) return found;
		const drift = [...found.value];
		const notes: string[] = [];
		let user: string | undefined;
		if (gate !== undefined) {
			if (found.probe === undefined) return this.#fail("refused", `network ${declaredNetwork(gate)}'s gate in ${name} read no probe report`);
			user = `${found.probe.uid}:${found.probe.gid}`;
			drift.push(...runtimeDrift(want, found.probe.kernel));
			if (drift.length > 0) return this.#fail("refused", `it did not match its spec: ${drift.join("; ")}`);
		}
		if (asked !== undefined && gate !== "none") {
			const read = await this.#networkDrift(current, name, asked, signal);
			ended("inside.outside");
			if (!read.ok) return read;
			drift.push(...read.value.drift);
			notes.push(...probeNotes(read.value.probe, asked));
			if (gate === undefined) {
				user = `${read.value.probe.uid}:${read.value.probe.gid}`;
				drift.push(...runtimeDrift(want, read.value.probe.kernel));
			}
		}
		// Which way init fenced its programs, as hello read it back: said once a way other than the plain one was taken.
		if (starting && current.hello.fence === "userns-netns") {
			notes.push(`fence: userns-netns: init made its programs' network namespace inside a user namespace of its own, as root on ${want.isolation ?? "this machine"} may not make one itself`);
		}
		const said = { ...(user === undefined ? {} : { user }), hello: current.hello };
		if (folder === undefined) return drift.length === 0 ? { ...ok(notes), ...said } : this.#fail("refused", `it did not match its spec: ${drift.join("; ")}`);
		const mount = await readMount(current.client, folder, { name, timeoutMs: this.#timeouts.helloMs, ...(signal ? { signal } : {}) });
		ended("inside.mount");
		// An existing computer may still have unsaved writes. Pass the save failure straight
		// through attach and a repeated create, leaving the machine in place for its caller.
		if (!mount.ok && mount.saveFailed && !starting) return { ok: false, error: { ...mount.error, left: true } };
		// What the rest of the check found stands, whether or not the folder's helper answered in time.
		if (!mount.ok) return mount.error.code === "not_ready" && drift.length > 0 ? this.#fail("refused", `it did not match its spec: ${drift.join("; ")}`) : mount;
		// A shared disk read back elsewhere is said before folderOnly, which lets a caller end the computer.
		const mismatch = mountDrift(folder.expected, mount.value);
		if (!starting && folder.mount?.kind === "archil" && folder.mount.shared && mismatch.length && !drift.length) return this.#fail("stale", mismatch.join(", "));
		const folderOnly = drift.length === 0 ? { folderOnly: true as const } : {};
		drift.push(...mismatch);
		const read = mount.value === undefined ? {} : { mount: mount.value };
		return drift.length === 0 ? { ...ok(notes), ...read, ...said } : { ...this.#fail("refused", `it did not match its spec: ${drift.join("; ")}`), ...folderOnly };
	}

	/** The shared Archil steps (archilMount) through root, with the takeover of this provider's lower epochs. */
	#mountArchil(root: ArchilRoot, computer: ComputerRef, { mount, run, epoch, serverId, startedAt }: { mount: ArchilMount; run: string; epoch: number; serverId?: string | undefined; startedAt?: string | undefined }, signal?: AbortSignal): Promise<Result<void>> {
		// A computer of the same folder holds it with or without the view at /ws.
		const folderHolders = async (): Promise<Result<ComputerInfo[]>> => {
			if (mount.shared) return ok([]);
			const { view: _view, ...bare } = mount;
			const infos = new Map<string, ComputerInfo>();
			for (const one of [bare, { ...bare, view: true }]) {
				const listed = await this.list({ [MOUNT_LABEL]: archilLabels(one)[MOUNT_LABEL]! }, signal ? { signal } : {});
				if (!listed.ok) return listed;
				for (const info of listed.value) infos.set(info.ref.id, info);
			}
			return ok([...infos.values()]);
		};
		return archilMount({
			root,
			mount,
			self: computer,
			releaseOlder: () => releaseOlder(this, run, epoch, { serverId, leaveStarting: true, leaveParking: mount.view !== true, ...(startedAt === undefined ? {} : { labels: { [RUN_START_LABEL]: startedAt } }), ...(signal ? { signal } : {}) }),
			timeoutMs: this.#timeouts.mountMs,
			...(this.#takeOvers.has(computer.name) ? { takeOver: this.#takeOvers.get(computer.name)! } : {}),
			...(this.#forces.has(computer.name) ? { forced: this.#forces.get(computer.name)! } : {}),
			holders: () => this.#boxesOf(mount, computer.id, signal),
			deleteHolder: (ref, bound) => this.release(ref, "delete", { signal: bound }),
			goneWaitMs: Math.min(this.#timeouts.goneMs, FOLDER_GONE_WAIT_MS),
			otherServerHoldsFolder: async () => {
				const listed = await folderHolders();
				if (!listed.ok) return listed;
				return ok(listed.value.some(({ ref, labels }) => {
					if (ref.id === computer.id || runServerMatches(labels, serverId)) return false;
					// A run folder's mount label omits the run; the decoded folder includes it.
					const held = recordedMount(labels);
					return held?.kind === "archil" && held.folder === mount.folder;
				}));
			},
			...(this.#archilEgress ? { egress: this.#archilEgress } : {}),
			...(signal ? { signal } : {}),
		});
	}

	/**
	 * Every computer of this provider that records a mount of `mount`'s folder, with or without the view at /ws, in
	 * whatever state: list() answers only the running and the stopped. One made here that the listing doesn't show yet is
	 * read by its id. A read that fails fails the whole answer. Each says whether it was made after `mounting`, where both have
	 * a time or the same one (oldestFirst); where one has none, it is not said, so it counts as older.
	 */
	async #boxesOf(mount: ArchilMount, mounting: string, signal?: AbortSignal): Promise<Result<FolderHolder[]>> {
		if (mount.shared) return ok([]);
		const { view: _view, ...bare } = mount;
		const machines = new Map<string, Machine>();
		for (const one of [bare, { ...bare, view: true }]) {
			const labels = { [COMPUTER_LABEL]: "1", [MOUNT_LABEL]: archilLabels(one)[MOUNT_LABEL]! };
			const listed = await foundBy(this.host, "the listing", labels, this.#timeouts, signal);
			if (!listed.ok) return listed;
			for (const machine of listed.value) machines.set(machine.id, machine);
			for (const [, { id }] of [...this.#keptUnlisted].filter(([, entry]) => !machines.has(entry.id) && carries(entry, labels))) {
				const read = await readMachine(this.host, id, this.#timeouts.requestMs, signal);
				if (!read.ok) return read;
				if (read.value !== undefined && carries(read.value, labels)) machines.set(id, read.value);
			}
		}
		const own = machines.get(mounting);
		return ok([...machines.values()].filter((machine) => ours(machine.labels)).map((machine) => {
			const ref = { id: machine.id, name: machine.labels[NAME_LABEL] as string };
			const younger = own !== undefined && dated(own) && dated(machine) && oldestFirst([own, machine])(own, machine) < 0;
			if (machine.state !== "gone") return { ref, state: machine.parked ? "paused" : machine.state, ...(younger ? { younger } : {}) };
			return machine.deleting || goingAway(machine) ? { ref, state: "being deleted", over: "deleting" } : { ref, state: "ended or failed", over: "ended" };
		}));
	}

	/** What the daemon must report: the user given (uid:gid), or, with none, any one user that is not root. */
	#daemonExpected(user?: string, version: string = DAEMON_VERSION): DaemonExpected {
		const { kind, groups } = this.capabilities();
		const [uid, gid] = user === undefined ? [] : user.split(":");
		return { version, ...(uid === undefined || gid === undefined ? {} : { uid, gid }), arch: this.host.facts.arch, kind, groups };
	}

	/**
	 * One stdio bridge into the machine, after hello, unchecked; its client says so once the machine is deleted. argv:
	 * the bridge's command (default stdio; ready-stdio for a bridge that carries ready), stderr given what it says there.
	 */
	async #open(ref: ComputerRef, signal?: AbortSignal, helloMs = this.#timeouts.helloMs, early?: (client: ComputerConnection["client"]) => void, argv: readonly string[] = hostedCommands().stdio, stderr?: (text: string) => void): Promise<Opened> {
		const { requestMs } = this.#timeouts;
		if (this.#dialing) {
			// A dial machine's connection is over the socket it dialed, which the hub holds under its name: a drop fails the
			// calls in flight gone, and the first call after a redial is refused gone (attach.ts, AttachHub.connection).
			const connection = this.#dial?.hub.connection(ref.name);
			if (connection === undefined && this.#dial?.hub.refused(ref.name)) return { ok: false, error: refusedError(ref.name) };
			if (connection === undefined) return { ok: false, error: { code: "gone", goneReason: "not_connected", message: `${ref.name} is not attached to this server now: its computerd dials back on its own, so try again shortly` } };
			// The hub holds the hello of the machine's dial; a desktop's display answered after it, so each open asks again,
			// as a bridge's open does.
			const hello = await connection.client.call("hello", { client: `@parcha/agentrun-computer ${VERSION}` }, { signal: bounded(helloMs, signal) });
			if (!hello.ok) {
				await connection.close();
				return hello.error.code === "aborted" && !signal?.aborted ? this.#fail("timeout", `the daemon in ${ref.name} did not answer hello within ${seconds(helloMs)}`) : hello;
			}
			return ok(deletedSaid(this.host, ref, this.#label, requestMs, { ...connection, hello: hello.value }));
		}
		const opened = await openBridge(this.host, ref.id, { argv, name: ref.name, version: VERSION, requestMs, helloMs, ...(signal ? { signal } : {}), ...(early ? { early } : {}), ...(stderr ? { stderr } : {}) });
		if (!opened.ok) return opened;
		// A host with download takes a read past one chunk out through it, not the bridge (./download.ts); a copy that fails
		// is said on onNote, with its reason.
		const download = this.host.download?.bind(this.host);
		const { execMs, uploadMs } = this.#timeouts;
		const said = (note: string) => this.#onNote?.({ computer: ref.name, note });
		const connection = download === undefined ? opened.value : downloadingConnection(this.host, download, ref.id, opened.value, { execMs, downloadMs: uploadMs }, said);
		return { ...ok(deletedSaid(this.host, ref, this.#label, requestMs, connection)), ...(opened.ended ? { ended: opened.ended } : {}) };
	}

	/**
	 * #open, tried again while the bridge finds no daemon listening, until hello or helloMs in all. ready: the first
	 * bridge carries ready (ready-stdio), its words read from its stderr (said: the session buses it closed). One that
	 * ends before hello with no READY_DONE is ready's refusal, in its words (refused: never tried again, never a hello
	 * timeout); with READY_DONE, init was started and the bridge alone missed the daemon, so it is tried again as stdio
	 * alone: ready, and init's start, run once.
	 */
	async #openWhenListening(ref: ComputerRef, signal?: AbortSignal, early?: (client: ComputerConnection["client"]) => void, ready?: BridgeReady): Promise<Opened & { said?: string[]; refused?: true }> {
		const until = Date.now() + this.#timeouts.helloMs;
		let carried = ready;
		let said: string[] = [];
		let tries = 0;
		const brought = new UnaskedTries();
		for (;;) {
			let words = "";
			let passed = () => {};
			const done = new Promise<void>((resolve) => (passed = resolve));
			const heard = (text: string) => {
				words += text;
				if (words.split("\n").includes(READY_DONE)) passed();
			};
			tries += 1;
			const opened = brought.add(await this.#open(ref, signal, Math.max(1, until - Date.now()), early, carried?.argv, carried === undefined ? undefined : heard));
			if (carried !== undefined) {
				if (opened.ok) {
					// ready passed (the bridge runs only after it), and said so before the first frame; stderr is read on its
					// own, so its words may trail hello's answer by a moment.
					let timer: ReturnType<typeof setTimeout> | undefined;
					await Promise.race([done, new Promise<void>((resolve) => (timer = setTimeout(resolve, this.#timeouts.requestMs)))]);
					clearTimeout(timer);
					return { ...opened, said: this.#readyNotes(words) };
				}
				if (!opened.notListening) return opened;
				if (!words.split("\n").includes(READY_DONE)) return { ...(await this.#readyRefused(words, carried)), refused: true };
				said = this.#readyNotes(words);
				carried = undefined;
			}
			if (opened.ok || !opened.notListening || brought.over || signal?.aborted || Date.now() + LISTEN_RETRY_MS >= until) {
				// A bridge tried after others is given what is left of helloMs: its timeout is said in the whole wait's
				// words, never in the last try's remainder ("within 0.365 s" after 30 s).
				if (!opened.ok && opened.error.code === "timeout" && tries > 1) return { ...this.#fail("timeout", `the daemon in ${ref.name} did not answer hello within ${seconds(this.#timeouts.helloMs)} (${tries} bridges tried)`), said };
				return { ...opened, said };
			}
			await pause(LISTEN_RETRY_MS, signal);
		}
	}

	/** ready's words in a bridge's stderr, for the create's notes: the session buses it closed. */
	#readyNotes(said: string): string[] {
		const read = this.#startSaid({ exitCode: 0, stdout: said, stderr: "" });
		return read.ok ? read.value : [];
	}

	/**
	 * A dial machine's first connection: its socket waited for in the hub, from its start, within createMs. One that never
	 * dials (a server it cannot reach, a daemon whose sha256 it refused, a hello the hub refused) fails timeout, naming the
	 * address it was given. One the server refused in words (a relay to this runner it could not make, MachineTokens
	 * refused) fails refused in those words as the read answers. The read, one at a time, bounded by requestMs, the time
	 * left and the signal, holds no poll of the hub back, and the hub is read once more before a timeout: a socket there
	 * wins. Create then deletes one that failed.
	 *
	 * Where the host reads agentrun-dial's exit (dialExit), it is read too, one at a time, every few polls: one that
	 * exited before the socket came fails refused at once, its words first. An exit in DIAL_AGAIN starts it once more in
	 * the same machine (redial), with a note, and the wait goes on, at least half of createMs from then. And one that runs
	 * and writes is waited for past createMs: its log is read a step (DIAL_STEP_MS, at most a quarter of createMs) before
	 * the deadline, beside the polls, and again at it, and a log that changed between them moves the deadline a step, up
	 * to twice createMs. The hub is read once more after those reads, so a socket that came while they ran wins.
	 */
	async #whenDialed(ref: ComputerRef, notes: string[], signal?: AbortSignal): Promise<Opened> {
		const { createMs, requestMs } = this.#timeouts;
		const { dialExit, dialLog, redial } = this.host;
		const began = Date.now();
		const cap = began + 2 * createMs;
		const step = Math.min(DIAL_STEP_MS, createMs / 4);
		let until = began + createMs;
		// The log's reads for the wait past createMs: a host that cannot say agentrun-dial still runs has none.
		const readLog =
			dialExit === undefined || dialLog === undefined
				? undefined
				: () => this.#call(`the dial log of ${ref.name}`, (ctx) => dialLog.call(this.host, ref.id, ctx), requestMs, signal).then((read) => (read.ok ? read.value : undefined));
		let logAt = until - step;
		// The step's first read, from logAt on: running beside the polls, it holds none of them back.
		let logged: Promise<string | undefined> | undefined;
		let refusing: Promise<{ refused: string | undefined }> | undefined;
		let exiting: Promise<{ exited: number | undefined }> | undefined;
		let exitAt = began;
		let first: number | undefined;
		for (;;) {
			const opened = await this.#open(ref, signal);
			if (opened.ok) return opened;
			if (readLog !== undefined && logged === undefined && Date.now() >= logAt) logged = readLog();
			const left = until - Date.now();
			if (left <= 0) {
				if (logged !== undefined) {
					const before = await logged;
					const now = await readLog?.();
					logged = undefined;
					if (before !== undefined && now !== undefined && now !== before && until + step <= cap) {
						until += step;
						// This read is the next step's first.
						logged = Promise.resolve(now);
						continue;
					}
				}
				// A socket that came while the log was read wins.
				const late = await this.#open(ref, signal);
				if (late.ok) return late;
				const said = await this.#dialSaid(ref, signal);
				return this.#fail("timeout", `${said === undefined ? "" : `${said}; `}${this.#notDialed(ref)} within ${seconds(until - began)}: ${DIAL_NEEDS}`);
			}
			const polled = pause(Math.min(this.#startPollMs(), left), signal).then(() => ({ polled: true as const }));
			refusing ??= this.#dialRefused(ref.name, Math.min(requestMs, left), signal).then((refused) => ({ refused }));
			if (exiting === undefined && dialExit !== undefined && Date.now() >= exitAt) {
				exiting = this.#call(`agentrun-dial's exit in ${ref.name}`, (ctx) => dialExit.call(this.host, ref.id, ctx), Math.min(requestMs, left), signal).then((read) => ({ exited: read.ok ? read.value : undefined }));
			}
			const read = await Promise.race([refusing, polled, ...(exiting === undefined ? [] : [exiting])]);
			if ("refused" in read) {
				refusing = undefined;
				if (read.refused !== undefined) return this.#fail("refused", `the server refused ${read.refused}`);
				await polled;
			} else if ("exited" in read) {
				exiting = undefined;
				exitAt = Date.now() + this.#startPollMs() * 4;
				if (read.exited === undefined) await polled;
				else {
					// A socket that came as it exited wins.
					const late = await this.#open(ref, signal);
					if (late.ok) return late;
					const said = await this.#dialSaid(ref, signal);
					const again = first === undefined && DIAL_AGAIN.has(read.exited) && redial !== undefined && !signal?.aborted ? await this.#call(`agentrun-dial's second start in ${ref.name}`, (ctx) => redial.call(this.host, ref.id, ctx), requestMs, signal) : undefined;
					if (again?.ok) {
						first = read.exited;
						notes.push(`agentrun-dial's first start in ${ref.name} exited ${read.exited}${said === undefined ? "" : ` (${said})`}, and it was started once more`);
						until = Math.min(cap, Math.max(until, Date.now() + createMs / 2));
						logged = undefined;
						logAt = until - step;
						continue;
					}
					const restart = again === undefined || again.ok ? "" : `, and starting it once more failed (${again.error.message})`;
					const before = first === undefined ? "" : `, and its first start exited ${first} before it was started once more`;
					const mismatch = read.exited === DIAL_DAEMON_MISMATCH;
					return this.#fail(mismatch ? "daemon_mismatch" : "refused", `${said === undefined ? "" : `${said}; `}${this.#notDialed(ref)}: agentrun-dial exited ${read.exited}${before}${restart}: ${mismatch ? DAEMON_MISMATCH_NEEDS : DIAL_NEEDS}`);
				}
			}
			if (signal?.aborted) return this.#fail("aborted", `create was aborted while it waited for ${ref.name} to dial`);
		}
	}

	/** "<name> did not dial <attach URL>[ through <relay>]": a dial failure's words, after its cause. */
	#notDialed(ref: ComputerRef): string {
		const dialed = this.#dialed();
		const to = "problem" in dialed ? "this server" : dialed.attach;
		const through = this.#attachEgress === undefined ? "" : ` through ${this.#attachEgress}`;
		return `${ref.name} did not dial ${to}${through}`;
	}

	/**
	 * What a dial failure's words lead with: what the host's dialLog read of agentrun-dial, every machine token replaced
	 * by `<token>`, its last DIAL_LOG_LINES lines within DIAL_LOG_CHARS characters, or that it never started or wrote
	 * nothing. undefined for a host without dialLog, or a read that fails, outlasts requestMs or is cut by the create's
	 * signal, so a cancel never waits on it.
	 */
	async #dialSaid(ref: ComputerRef, signal?: AbortSignal): Promise<string | undefined> {
		const { dialLog } = this.host;
		if (dialLog === undefined) return undefined;
		const read = await this.#call(`the dial log of ${ref.name}`, (ctx) => dialLog.call(this.host, ref.id, ctx), this.#timeouts.requestMs, signal);
		if (!read.ok) return undefined;
		if (read.value === undefined) return "agentrun-dial never started";
		const lines = read.value.replaceAll(MACHINE_TOKEN, "<token>").split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
		return lines.length === 0 ? "agentrun-dial wrote nothing" : `agentrun-dial said: ${lines.slice(-DIAL_LOG_LINES).join(" | ").slice(-DIAL_LOG_CHARS)}`;
	}

	/**
	 * Its tools' network as they meet it, against the one create made: the probe, as the computer's own user. Under none,
	 * no target answers. Under open or a list, still none answers directly (their own loopback alone), init's relay
	 * answers (the one way out, to the proxy), and the proxy's policy beside its socket holds the form create asked for.
	 */
	async #networkDrift(connection: ComputerConnection, name: string, network: NetworkSpec, signal?: AbortSignal): Promise<Result<{ drift: string[]; probe: ProbeReport }>> {
		if (network === "none") {
			const probe = await this.#probe(connection, name, signal);
			return probe.ok ? ok({ drift: probeNetworkDrift(probe.value), probe: probe.value }) : probe;
		}
		// The proxy's policy is read beside the probe, and held to the form after it, as when it was read after.
		const { helloMs } = this.#timeouts;
		const [probe, policy] = await Promise.all([this.#probe(connection, name, signal, [...this.#probeTargets, EGRESS_RELAY]), connection.client.call("files.read", { path: EGRESS_POLICY }, { signal: bounded(helloMs, signal) })]);
		if (!probe.ok) return probe;
		const form = formOf(network);
		const drift: string[] = [];
		const direct = probe.value.reached.filter((target) => target !== EGRESS_RELAY);
		if (direct.length > 0) drift.push(`network: declared ${form} through the egress proxy alone, read back a direct answer from ${direct.join(", ")}`);
		if (!probe.value.reached.includes(EGRESS_RELAY)) drift.push(`network: declared ${form} through the egress proxy, and init's relay at ${EGRESS_RELAY} did not answer from inside`);
		if (!policy.ok) {
			if (policy.error.code === "aborted") return signal?.aborted ? this.#fail("aborted", `reading ${EGRESS_POLICY} in ${name} was aborted`) : this.#fail("timeout", `reading ${EGRESS_POLICY} in ${name} did not answer within ${seconds(helloMs)}`);
			drift.push(`network: declared ${form}, and the egress proxy's policy ${EGRESS_POLICY} could not be read: ${policy.error.message}`);
		} else {
			const served = Buffer.from(policy.value.data, "base64").toString("utf8");
			if (served !== `${form}\n`) drift.push(`network: declared ${form}, the egress proxy serves ${show(served.trim().slice(0, 300))}`);
		}
		return ok({ drift, probe: probe.value });
	}

	/**
	 * Network none's tripwire probe once more, on a bridge into ref of its own, after first found no answer on create's
	 * connection, shared with the caller (a stream backed up behind a big answer looks so). The whole retry, its bridge's
	 * open included, is held to one bound, the probe's (probeMs and the call's slack), so the tripwire ends within twice
	 * that; the bridge is closed once its probe ends, never waited on. Its answer is the tripwire's, whatever it is;
	 * neither answering, or a bridge that does not open, says both.
	 */
	async #probeAlone(ref: ComputerRef, first: { error: ComputerError }): Promise<Result<ProbeReport>> {
		const { probeMs, helloMs } = this.#timeouts;
		const withinMs = probeMs + CALL_SLACK_MS;
		const deadline = AbortSignal.timeout(withinMs);
		let bridged = false;
		// Past the deadline the retry goes on alone: an open that lands late finds the deadline gone, so its probe ends at
		// once and its bridge is closed.
		const retry = (async () => {
			const opened = await this.#open(ref, deadline, Math.min(helloMs, withinMs));
			if (!opened.ok) return opened;
			bridged = true;
			const again = await this.#probe(opened.value, ref.name, deadline);
			void opened.value.close().catch(() => undefined);
			return { again };
		})();
		const ran = await untilAborted(retry, [deadline]);
		const both = `${first.error.message} on create's connection`;
		if (ran === undefined || (!("again" in ran) && deadline.aborted)) return bridged ? this.#fail("timeout", `${both}, nor on a bridge of its own`) : this.#fail("timeout", `${both}, and a bridge of its own did not open within ${seconds(withinMs)}`);
		if (!("again" in ran)) return this.#fail("timeout", `${both}, and a bridge of its own did not open: ${ran.error.message}`);
		const { again } = ran;
		return !again.ok && (again.unanswered || (deadline.aborted && again.error.code === "aborted")) ? this.#fail("timeout", `${both}, nor on a bridge of its own`) : again;
	}

	/**
	 * `computerd probe` through the daemon, so it runs as the computer's own user: to targets, the configured ones by
	 * default. unanswered: no answer came within probeMs and the call's slack (the daemon's own answer of a probe out of
	 * time is timedOut, never this).
	 */
	async #probe(connection: ComputerConnection, name: string, signal?: AbortSignal, targets: readonly string[] = this.#probeTargets): Promise<Result<ProbeReport> & { unanswered?: true }> {
		const { probeMs } = this.#timeouts;
		const argv = [DAEMON_IN_COMPUTER, "probe", ...targets.flatMap((target) => ["--connect", target])];
		const ran = await connection.client.call("exec.run", { argv, timeoutMs: probeMs }, { signal: bounded(probeMs + CALL_SLACK_MS, signal) });
		if (!ran.ok) {
			if (signal?.aborted) return this.#fail("aborted", `the probe in ${name} was aborted`);
			if (ran.error.code === "aborted") return { ...this.#fail("timeout", `the probe in ${name} did not answer within ${seconds(probeMs)}`), unanswered: true };
			return this.#fail(ran.error.code, `the probe in ${name} failed: ${ran.error.message}`);
		}
		const { exitCode, stdout, stderr, timedOut } = ran.value;
		if (timedOut) return this.#fail("timeout", `the probe in ${name} did not end within ${seconds(probeMs)}`);
		if (exitCode !== 0) return this.#fail("refused", `the probe in ${name} exited with ${exitCode}: ${Buffer.from(stderr, "base64").toString("utf8").trim().slice(0, 300)}`);
		const report = probeReportOf(stdout);
		return "not" in report ? this.#fail("refused", `the probe in ${name} ${report.not}`) : ok(report);
	}

	/**
	 * The listing's check of a computer create answers, after it answers: create never waits on the vendor's listing.
	 * Until the listing shows the computer, it is kept by its id (#keptUnlisted), so list() and a retry of its request
	 * read it by its id. The check ends once the listing shows it on two consecutive polls at least listedStableMs apart
	 * (and on every poll between): a listing that showed it once and then not starts over. The polls are 150 ms apart at
	 * first, the pause doubling up to pollMs, so a vendor slow to list costs a few calls. One not settled by listedMs is
	 * read by its id (#unlisted). The check stops, with nothing said, once release or a failed tripwire lets the computer
	 * go (#unkeep). Create's signal never stops it: a caller that aborts as create answers must not end the one read that
	 * settles a racing instance's machine listed after the last convergence. Its pauses hold no process open.
	 *
	 * create no longer waits for the listing, so two instances' creates of one request can each answer its own machine
	 * before the listing shows either. The check holds convergence's rule in their place: a poll that lists another machine
	 * of the request settles the name as #converge does, the oldest kept and every other deleted. Where this computer is
	 * not the one kept, it was deleted, and its request ends as at listedMs (#lost). A poll whose settling failed never
	 * counts as one that showed it, so the check does not end with two machines listed.
	 */
	#checkListed(ref: ComputerRef, labels: Record<string, string>, also?: Record<string, string>): void {
		this.#keptUnlisted.set(ref.name, { id: ref.id, labels: { ...labels } });
		const stop = new AbortController();
		this.#listing.set(ref.id, stop);
		void this.#untilListed(ref, stop.signal, also)
			// Nothing of the check's is create's failure, which has answered: a throw ends the check there.
			.catch(() => {})
			.finally(() => {
				if (this.#listing.get(ref.id) === stop) this.#listing.delete(ref.id);
			});
	}

	async #untilListed(ref: ComputerRef, signal: AbortSignal, also?: Record<string, string>): Promise<void> {
		const { listedMs, listMs, pollMs, listedStableMs } = this.#timeouts;
		const began = Date.now();
		const until = began + listedMs;
		let since: number | undefined;
		const seen = { polls: 0, shown: 0 };
		for (let hits = 0, delay = Math.min(LISTED_POLL_MS, pollMs); ; delay = Math.min(delay * 2, pollMs)) {
			const listed = await listedBy(this.host, "the listing by name", byName(ref.name), listMs, signal, also);
			if (signal.aborted || this.#keptUnlisted.get(ref.name)?.id !== ref.id) return;
			seen.polls += 1;
			let settled = true;
			if (listed.ok && listed.value.some((machine) => machine.id !== ref.id && ours(machine.labels, ref.name) && alive(machine.state))) {
				const kept = await this.#converge(ref.name, ref.id, signal);
				if (signal.aborted || this.#keptUnlisted.get(ref.name)?.id !== ref.id) return;
				if (kept.ok && kept.value !== undefined && kept.value.id !== ref.id) return this.#lost(ref, kept.value);
				settled = kept.ok;
			}
			// A listing that failed shows nothing: the polls in a row start over, and listedMs still bounds the check.
			if (settled && listed.ok && listed.value.some((machine) => machine.id === ref.id)) {
				hits += 1;
				seen.shown += 1;
				since ??= Date.now();
			} else [hits, since] = [0, undefined];
			if (hits >= LISTED_ROUNDS && since !== undefined && Date.now() - since >= listedStableMs) {
				this.#keptUnlisted.delete(ref.name);
				return;
			}
			if (Date.now() >= until) return this.#unlisted(ref, { ...seen, ms: Date.now() - began }, signal);
			await idle(Math.min(delay, until - Date.now()), signal);
			if (signal.aborted) return;
		}
	}

	/**
	 * A new computer the listing did not show twice in a row within listedMs, read by its id, said on onNote with the labels
	 * asked for, the machine, the polls and the time waited. One that reads running and carries its labels is kept (create
	 * reached its daemon and checked it from inside, so only the vendor's listing lags; list() and a retry read it by its
	 * id), and so is one the read could not reach: a vendor's passing error never ends a computer in use. One the read
	 * finds not running, or not there, is deleted, never signalled, and its request ends; one whose delete fails stays
	 * kept by its id, so list() and a sweep still find it.
	 */
	async #unlisted(ref: ComputerRef, seen: { polls: number; shown: number; ms: number }, signal: AbortSignal): Promise<void> {
		const what = `${listingWords(ref.name)} did not show ${ref.name} (machine ${ref.id}) on ${LISTED_ROUNDS} polls in a row within ${seconds(this.#timeouts.listedMs)} (${seen.polls} polls in ${seconds(seen.ms)}, ${seen.shown} of them showed it)`;
		const read = await this.#get(ref.id, signal);
		if (signal.aborted || this.#keptUnlisted.get(ref.name)?.id !== ref.id) return;
		const say = (note: string) => this.#onNote?.({ computer: ref.name, note: `${what}; ${note}` });
		if (!read.ok) return say(`a read by its id failed (${read.error.message}), so it is kept: list() and a retry read it by its id`);
		const machine = read.value !== undefined && ours(read.value.labels, ref.name) ? read.value : undefined;
		if (machine?.parked && this.#ledger && machine.labels[OWNER_LABEL] !== undefined) return say("a read by its id finds the agent's computer paused, so it is kept");
		if (machine?.state === "running") return say("a read by its id finds it running with its labels, so it is kept: the vendor's listing trails its create, and list() and a retry read the computer by its id until the listing shows it");
		// The check ends here; the entry stays until the delete is confirmed, so a delete that fails leaves the computer
		// where list(), and so a sweep, read it by its id (until a read finds it gone, or release deletes it).
		this.#listing.get(ref.id)?.abort();
		this.#end(ref.name);
		const { gone } = await this.#remove(ref, machine);
		if (gone.ok) this.#unkeep(ref);
		const found = machine === undefined ? (read.value === undefined ? "none" : "another machine, not this computer") : `it ${machine.state}`;
		say(`a read by its id finds ${found}, so it ${gone.ok ? "was deleted" : `could not be deleted (${gone.error.message}); it ends at its deadline`}`);
	}

	/**
	 * A computer create answered that #converge deleted from the listing's check (#untilListed), as another machine of its
	 * request, kept, is the oldest: its request ends, as for one deleted at listedMs (#unlisted), and that is said.
	 */
	#lost(ref: ComputerRef, kept: Machine): void {
		this.#unkeep(ref);
		this.#end(ref.name);
		this.#onNote?.({ computer: ref.name, note: `${listingWords(ref.name)} shows ${kept.id}, another machine of this request, which convergence keeps (the oldest), so ${ref.name} (machine ${ref.id}) was deleted` });
	}

	/** The listing's check of ref stopped, and its entry gone (#checkListed): its computer is let go. */
	#unkeep(ref: ComputerRef): void {
		if (this.#keptUnlisted.get(ref.name)?.id === ref.id) this.#keptUnlisted.delete(ref.name);
		this.#listing.get(ref.id)?.abort();
	}

	/**
	 * connection, create's checked one, kept for ref's first connect (#kept): the held connection, its first lease set
	 * aside. Once its bridge ends (ended: its close, or the vendor's end of the machine), nothing is kept: a later connect
	 * reads the machine. A first lease no connect took is closed then; one a connect took stays its caller's to close, so
	 * its calls keep their answers (deletedSaid). A first lease no connect took within KEPT_UNTAKEN_MS is closed then too:
	 * the bridge is closed with it unless network none's probe still holds a lease, and then once the probe ends. Its
	 * timer never holds the process open.
	 */
	#keep(ref: ComputerRef, connection: ComputerConnection, archil: boolean | SharedDisk, ended?: Promise<void>): Shared {
		const held = shared(connection, () => {
			clearTimeout(entry.untaken);
			if (this.#kept.get(ref.id)?.held === held) this.#kept.delete(ref.id);
		});
		const entry = {
			name: ref.name,
			held,
			first: held.lease() as ComputerConnection | undefined,
			archil,
			untaken: setTimeout(() => {
				const first = entry.first;
				entry.first = undefined;
				void first?.close().catch(() => undefined);
			}, KEPT_UNTAKEN_MS),
		};
		entry.untaken.unref();
		this.#kept.set(ref.id, entry);
		void ended?.then(() => {
			clearTimeout(entry.untaken);
			if (this.#kept.get(ref.id) !== entry) return;
			this.#kept.delete(ref.id);
			if (entry.first !== undefined) void entry.first.close().catch(() => undefined);
		});
		return held;
	}

	/** The connection kept for machine id closed, its bridge's kill sent and not waited on; where name is given, only if kept for that name. */
	#closeKept(id: string, name?: string): void {
		const entry = this.#kept.get(id);
		if (entry === undefined || (name !== undefined && entry.name !== name)) return;
		this.#kept.delete(id);
		void entry.held.close().catch(() => undefined);
	}

	/** The first lease of the connection kept for ref, once, where it is kept for ref's machine id under ref's name. */
	#takeKept(ref: ComputerRef): { connection: ComputerConnection; archil: boolean | SharedDisk } | undefined {
		const entry = this.#kept.get(ref.id);
		if (entry?.name !== ref.name || entry.first === undefined) return undefined;
		const connection = entry.first;
		entry.first = undefined;
		clearTimeout(entry.untaken);
		return { connection, archil: entry.archil };
	}

	/** This provider's machine for ref, as the vendor reads it, or why not. */
	async #own(ref: ComputerRef, signal?: AbortSignal): Promise<Result<Machine>> {
		const found = await this.#get(ref.id, signal);
		if (!found.ok) return found;
		if (found.value === undefined) return this.#fail("not_found", `no ${this.#label} computer is ${ref.name} (${ref.id})`);
		if (!ours(found.value.labels, ref.name)) return stood(this.#fail("not_found", `no ${this.#label} computer named ${ref.name} has the id ${ref.id}`), "other");
		return ok(found.value);
	}

	/** Why ref is not a computer's ref of this provider, or undefined. */
	#refProblem(ref: ComputerRef): string | undefined {
		if (typeof ref?.name !== "string" || !NAME.test(ref.name)) return `${String(ref?.name)} is not the name of ${a(this.#label)} computer (computer-<12 hex digits>)`;
		if (typeof ref.id !== "string" || !MACHINE_ID.test(ref.id)) return `${String(ref.id)} is not ${a(this.#label)} machine id`;
		return undefined;
	}

	/** The live view: screen.watch on a connection of the watch's own (daemonWatch); a linux computer has no screen. */
	watch(ref: ComputerRef, handlers: ScreenWatchHandlers, options?: WatchOptions): Promise<Result<ScreenWatch>> {
		return daemonWatch(this, ref, handlers, options);
	}

	async connect(ref: ComputerRef, { daemonVersion = DAEMON_VERSION, onSaveFailed }: ConnectContext = {}): Promise<Result<ComputerConnection>> {
		const problem = this.#refProblem(ref);
		if (problem) return this.#fail("invalid", problem);
		// The computer's first connect after its create here takes create's own connection, its daemon checked there (#kept):
		// no read of the machine, no new bridge, no new hello. Any other connect reads the machine and opens its own.
		let opened = this.#takeKept(ref);
		if (opened === undefined) {
			const found = await this.#own(ref);
			if (!found.ok) return found;
			// A machine on its way out (past its deadline or released, the vendor still deleting it) is gone, not merely stopped.
			if (found.value.state === "gone") return notRunning(this.#fail("gone", `${ref.name} passed its deadline or was released: it is going`), found.value);
			if (found.value.state !== "running") return stood(this.#fail("refused", `${ref.name} is ${found.value.state}, not running: its daemon does not run`), standingOf(found.value));
			const folder = recordedFolder(found.value.labels);
			if (folder && "other" in folder.expected) return this.#fail("refused", folder.expected.other);
			const mount = folder?.mount;
			if (mount?.kind === "archil" && mount.shared && !this.#sharedMount) return this.#fail("refused", "Shared Archil mounts are disabled.");
			const fresh = await this.#open(ref);
			if (!fresh.ok) return fresh;
			opened = { connection: fresh.value, archil: mount?.kind === "archil" && (mount.shared ? mount : true) };
		}
		const { connection, archil } = opened;
		const { kind, groups } = this.capabilities();
		// A desktop whose display is down says linux (an X server that died): drift, on dial as on exec.
		const drifted = helloDrift(connection.hello, { version: daemonVersion, kind, groups, arch: this.host.facts.arch, fence: true });
		// An Archil computer's client syncs the run's folder after every call that may change it, before it answers. A synced
		// folder's sync is its runner's (the sink is serve's), which wraps the client itself.
		if (drifted.length === 0) {
			if (!archil) return ok(connection);
			if (archil === true) {
				let watch: MountWatch | undefined;
				const sync = archilSync(connection.client, onSaveFailed, async look => watch?.(look));
				return ok({ ...connection, client: syncingClient(connection.client, sync), watchMount: listen => { watch = listen; } });
			}
			const synced = syncingClient(connection.client, archilSync(connection.client, onSaveFailed));
			return ok({ ...connection, client: sharedCommands(synced, archil, this.#timeouts.helloMs) });
		}
		await connection.close();
		return stood(this.#fail("refused", `the daemon in ${ref.name} does not match this provider: ${drifted.join("; ")}`), "other");
	}

	async attach(ref: { id: string } | { labels: Record<string, string> }, { signal, claim, onParking, onParkingRead, onWake, daemonVersion }: AttachContext = {}): Promise<Result<AttachedComputer>> {
		const given = (typeof ref === "object" && ref !== null ? ref : {}) as { id?: unknown; labels?: unknown };
		if ((given.id === undefined) === (given.labels === undefined)) return this.#fail("invalid", "attach takes { id } or { labels }, one of them");
		if (given.id !== undefined) {
			const id = given.id;
			if (typeof id !== "string" || !MACHINE_ID.test(id)) return this.#fail("invalid", `${String(id)} is not ${a(this.#label)} machine id`);
			return this.#attachedById(id, { ...(signal ? { signal } : {}), ...(claim ? { claim } : {}), ...(onParking ? { onParking } : {}), ...(onParkingRead ? { onParkingRead } : {}), ...(onWake ? { onWake } : {}), ...(daemonVersion === undefined ? {} : { daemonVersion }) });
		}
		const problem = filterProblem(given.labels);
		if (problem) return this.#fail("invalid", problem);
		const labels = given.labels as Record<string, string>;
		if (Object.keys(labels).length === 0) return this.#fail("invalid", "attach by labels needs at least one label");
		const listed = await this.list(labels, { ...(signal ? { signal } : {}) });
		if (!listed.ok) return listed;
		const text = JSON.stringify(labels);
		if (listed.value.length === 0) return this.#fail("not_found", `no ${this.#label} computer has the labels ${text}`);
		if (listed.value.length > 1) return this.#fail("invalid", `${listed.value.length} computers match the labels ${text}: ${listed.value.map((info) => info.ref.name).join(", ")}`);
		const found = await this.#own((listed.value[0] as ComputerInfo).ref, signal);
		if (!found.ok) return found;
		return this.#attached(found.value, signal, claim, false, onParking, daemonVersion, undefined, onWake, onParkingRead);
	}

	/**
	 * The host keeps the labels create gave it. The claim and detach time can change, so the server's ledger keeps
	 * those, under the same swap as Orgo's. Take it before touching the machine, even for a delete under a claim:
	 * a stale delete must leave the later holder's connections and create request alone too.
	 */
	async #holding<T>(machine: Machine, how: "attach" | "detach" | "delete", claim: ComputerClaim | undefined, work: (lease: EntryLease) => Promise<Result<T>>): Promise<Result<T>> {
		const ref = { id: machine.id, name: machine.labels[NAME_LABEL] as string };
		const ledger = this.#ledger!;
		const owner = ownerHashOfLabels(machine.labels);
		if (!owner) return stood(this.#fail("refused", `${ref.name} has no readable owner: only an agent's own computer takes this request`), "other");
		const doing = { attach: "being attached", detach: "being detached", delete: "being deleted" }[how];
		const taken = await takeEntry(ledger, ref, owner, claim, doing, { only: how === "delete" });
		// Refused: busy, or another claim's. Either way it is not this caller's now.
		if (!taken.ok) return taken.error.code === "refused" ? stood(this.#fail("refused", taken.error.message), "other") : this.#fail(taken.error.code, taken.error.message);
		const lease = taken.value;
		const done = ownerHashOfLabels(lease.entry.labels) === owner && lease.entry.labels[NAME_LABEL] === ref.name
			? await work(lease)
			: stood(this.#fail("refused", `${ref.name}'s owner or name does not match its ledger entry`), "other");
		if (done.ok && how === "delete") {
			await this.#forget(ref);
			return done;
		}
		const settled = await settleEntry(ledger, ref, lease, (entry) => {
			if (!done.ok) return entry;
			if (how === "detach") return { ...entry, detachedAt: entry.detachedAt ?? new Date().toISOString() };
			const { detachedAt: _held, ...held } = entry;
			return held;
		});
		if (settled.ok) return done;
		return done.ok ? this.#fail(settled.error.code, settled.error.message) : this.#failAs(done.error, `${done.error.message}; and ${settled.error.message}`);
	}

	/** The host no longer has it: a leftover entry cannot bring it back or make it appear in a listing. */
	async #forget(ref: ComputerRef): Promise<void> {
		try {
			await this.#ledger!.remove(ref.id);
		} catch (error) {
			this.#onNote?.({ computer: ref.name, note: `its ledger entry could not be removed: ${words(error)}` });
		}
	}

	/** attach by id. checks: a create's own of the computer it just made (#start), which the reads from inside wait for. */
	async #attachedById(id: string, { signal, claim, onParking, onParkingRead, onWake, daemonVersion }: AttachContext, checks?: Promise<boolean>): Promise<Result<AttachedComputer>> {
		const found = await this.#get(id, signal);
		if (!found.ok) return found;
		if (found.value === undefined) return this.#fail("not_found", `no ${this.#label} computer has the id ${id}`);
		if (!ours(found.value.labels)) return stood(this.#fail("not_found", `no ${this.#label} computer has the id ${id}`), "other");
		return this.#attached(found.value, signal, claim, false, onParking, daemonVersion, checks, onWake, onParkingRead);
	}

	async #attached(read: Machine, signal?: AbortSignal, claim?: ComputerClaim, retry = false, onParking?: () => void, daemonVersion?: string, checks?: Promise<boolean>, onWake?: AttachContext["onWake"], onParkingRead?: AttachContext["onParkingRead"]): Promise<Result<AttachedComputer>> {
		if (!this.#ledger || read.labels[OWNER_LABEL] === undefined) {
			if (this.#ledger && claim) return stood(this.#fail("refused", `${read.labels[NAME_LABEL]} is a run's computer: no other run takes it under a claim`), "other");
			return this.#checked(read, signal, undefined, false, onParking, daemonVersion, checks, onWake, onParkingRead);
		}
		const ref = { id: read.id, name: read.labels[NAME_LABEL] as string };
		return this.#holding(read, "attach", claim, async (lease) => {
			// A detach could have finished between the lookup and taking the entry.
			const now = await this.#own(ref, signal);
			if (!now.ok) return now;
			const machine = now.value;
			// A retry of create must not wake a detached machine or return one another claim took since create.
			if (retry && (machine.state !== "running" || lease.entry.detachedAt !== undefined || [...CLAIM_KEYS].some((key) => lease.entry.labels[key] !== read.labels[key]))) {
				return this.#fail("exists", endedWords(ref.name));
			}
			const woke = machine.state === "stopped" && machine.parked;
			if (!woke && machine.state !== "running") return notRunning(this.#fail("gone", `${ref.name} is ${machine.state}: its processes are gone, so attach does not start it again`), machine);
			const attached = await this.#checked(machine, signal, lease, !retry, onParking, daemonVersion, undefined, onWake, onParkingRead);
			if (attached.ok || !woke) return attached;
			// A failed attach that woke it leaves it paused again, even on abort, while this attach still holds it.
			const renewed = await renewEntry(this.#ledger!, ref, lease, "being paused after a failed attach");
			if (!renewed.ok) return this.#fail(renewed.error.code, renewed.error.message);
			const parked = await this.#park(ref);
			return parked.ok ? attached : this.#fail(attached.error.code, `${attached.error.message}; pausing it again failed: ${parked.error.message}`);
		});
	}

	/**
	 * The read-back of a computer attach did not make: its spec read back from the vendor and held to what check()
	 * allows, and, when it runs, its daemon, as at create. One that drifted is refused and left as it is.
	 */
	async #checked(read: Machine, signal?: AbortSignal, lease?: EntryLease, refresh = false, onParking?: () => void, daemonVersion?: string, checks?: Promise<boolean>, onWake?: AttachContext["onWake"], onParkingRead?: AttachContext["onParkingRead"]): Promise<Result<AttachedComputer>> {
		// One a run's park paused (release's stop) runs again first, its processes and mount as they were; never one past
		// its deadline, which is the janitor's to end.
		let machine = read;
		if (machine.state === "stopped" && machine.parked && this.#parks && ours(machine.labels)) {
			const ends = deadlineOf(machine);
			if (!lease && (ends === undefined || ends.getTime() <= Date.now())) return this.#fail("refused", `the computer ${machine.labels[NAME_LABEL]} is paused past its deadline (${ends?.toISOString() ?? "none read"}), so attach does not resume it, and it is left as it is for the janitor`);
			if (machine.parking) {
				onParking?.();
				const ended = await this.#pauseEnded(machine, signal, onParkingRead);
				if (!ended.ok) return ended;
				machine = ended.value;
				if (onWake && !(await onWake())) return this.#fail("aborted", `another claim took the computer ${machine.labels[NAME_LABEL]} while this one waited for its pause to end`);
			}
			// A pause the vendor gave up on leaves it running: nothing to resume.
			if (machine.state !== "running") {
				const resumed = await this.#resumed(machine, signal);
				if (!resumed.ok) return resumed;
				machine = resumed.value;
			}
		}
		const name = machine.labels[NAME_LABEL] as string;
		const ref = { id: machine.id, name };
		const found: string[] = [];
		let standing: ComputerError["standing"] = "other";
		let folderOnly = false;
		const owner = lease && ownerOf(machine.labels);
		if (owner && (!owner.ok || !owner.value || ownerHashOfLabels(lease.entry.labels) !== ownerHashOfLabels(machine.labels))) return stood(this.#fail("refused", `${name}'s owner does not match its ledger entry`), "other");
		if (lease && refresh && this.host.backstop) {
			const at = new Date(Date.now() + this.#maxLifetimeMs + BACKSTOP_MARGIN_MS).toISOString();
			const moved = await this.#call(`the backstop of ${name}`, (ctx) => this.host.backstop!(machine.id, at, ctx), this.#timeouts.requestMs, signal);
			if (!moved.ok) return moved;
		}
		const deadline = deadlineOf(machine);
		if (!lease && deadline === undefined) found.push(`deadline: the label ${DEADLINE_LABEL} reads ${show(machine.labels[DEADLINE_LABEL])}, not the ISO time create writes`);
		const folder = recordedFolder(machine.labels);
		if (folder?.mount?.kind === "archil" && folder.mount.shared && !this.#sharedMount) return this.#fail("refused", "Shared Archil mounts are disabled.");
		// Its tools' network as create recorded it, read from inside (#checkInside: the probe, and the proxy's policy):
		// no vendor's read of it is taken.
		const network = networkOfForm(machine.labels[NETWORK_LABEL]);
		const image = machine.labels[IMAGE_LABEL] ?? "";
		const labels = callerLabels(machine.labels);
		if (lease) for (const key of OWNER_KEYS) delete labels[key];
		const gpu = gpuOf(machine);
		const spec = { image, ...gpu, ...(owner ? { owner: owner.value } : { lifetimeMs: 1 }), network, labels } as ComputerSpec;
		found.push(...this.check(spec).map(({ field, message }) => `${field}: ${message}, read back from the computer`));
		let kind: AttachedComputer["spec"]["kind"];
		let notes: string[] = [];
		let mount: MountReadBack | undefined;
		let user: string | undefined;
		if (machine.state === "running") {
			const opened = await this.#open(ref, signal);
			if (!opened.ok) return opened;
			try {
				if (checks !== undefined && !(await checks)) return this.#fail("refused", `${name} did not pass its create's checks, so it is not read further`);
				// A host that takes a spec's user made this computer's daemon run as the one its spec named: read back, never root
				// (an Archil computer's is the tool user); every other runs as the provider's daemon user.
				const runsAs = this.#takesUser ? (folder?.mount?.kind !== "archil" ? {} : { user: ARCHIL_USER }) : { user: `${this.#uid}:${this.#gid}` };
				const want = { ...runsAs, ...(daemonVersion === undefined ? {} : { daemonVersion }) };
				const inside = await this.#checkInside(opened.value, name, network, false, want, signal, folder);
				// What was found before stands, whether or not the folder's helper answered in time.
				if (!inside.ok && inside.error.left) return inside;
				if (!inside.ok && inside.error.code !== "refused" && !(inside.error.code === "not_ready" && found.length > 0)) return inside;
				if (!inside.ok) {
					folderOnly = inside.folderOnly === true && found.length === 0 && !lease;
					found.push(inside.error.message.replace(/^it did not match its spec: /, ""));
				}
				else {
					notes = inside.value;
					mount = inside.mount;
					user = inside.user;
				}
			} finally {
				await opened.value.close();
			}
			kind = opened.value.hello.kind;
		} else if (folder !== undefined && machine.state === "stopped" && this.#parks && found.length === 0) {
			// On a host that parks by pause, a stopped machine that is not paused was stopped otherwise (its vendor's stop):
			// the run's processes and its folder's mount ended with it, and attach never starts it again. Gone, so a run's
			// claim takes it as lost and starts a new one, the folder kept on its disk. Elsewhere stopped can be paused or
			// asleep, so it stays refused.
			return stood(this.#fail("gone", `the computer ${name} is stopped: its processes and its folder's mount ended with it, and attach does not start it again`), "stopped");
		} else if (folder !== undefined) {
			// One that does not run, and matches otherwise, is said by its state: what cannot be read from inside it is no mismatch.
			if (found.length === 0) standing = standingOf(machine) ?? "other";
			found.push(`mount: ${name} is ${machine.state}, so its mount cannot be read back from inside`);
		}
		if (found.length > 0) return stood(this.#fail("refused", `the computer ${name} does not match this provider, so attach refuses it and it is left as it is: ${found.join("; ")}`), standing, folderOnly);
		return ok({
			...ref,
			spec: {
				image,
				user: (this.#takesUser ? user : undefined) ?? `${this.#uid}:${this.#gid}`,
				network,
				workdir: WORK,
				...(owner ? { owner: owner.value } : { deadline }),
				...(kind === undefined ? {} : { kind }),
				...(mount === undefined ? {} : { mount }),
				...gpu,
			},
			...(notes.length > 0 ? { notes } : {}),
		});
	}

	/**
	 * Settings' test: one list by the adapter's label, its computers counted as the listing reads them (no get of each),
	 * which makes nothing; a refused key is unauthorized, a vendor not reached unreachable, the message never carrying a key.
	 */
	/** The account's volume `name` deleted through the host (MachineHost.deleteVolume), within requestMs: whether there
	 *  was one. A provider whose configuration declares no volumes, or whose host deletes none, refuses as unsupported; a
	 *  name no volume has, as invalid. On dial too, which mounts none (capabilities()): the delete is the account's API
	 *  alone, so a volume made while this server was on exec still goes. */
	async deleteVolume(name: string, { signal }: CallContext = {}): Promise<Result<{ deleted: boolean }>> {
		const host = this.host;
		if (this.#configuration.volumes === undefined || host.deleteVolume === undefined) return this.#fail("unsupported", `${a(this.#label)} computer keeps no named volumes`);
		if (!VOLUME_NAME.test(name)) return this.#fail("invalid", `volume name ${JSON.stringify(name)} is not a name: a letter or digit, then letters, digits, dots, underscores and dashes, 63 at most`);
		const deleted = await this.#call(`${this.#label}'s delete of volume ${name}`, (ctx) => host.deleteVolume!(name, ctx), this.#timeouts.requestMs, signal);
		return deleted.ok ? ok({ deleted: deleted.value }) : deleted;
	}

	async testConnection({ signal }: CallContext = {}): Promise<Result<{ detail: string }>> {
		const listed = await listedBy(this.host, "the listing", { [COMPUTER_LABEL]: "1" }, this.#timeouts.listMs, signal);
		const counted = (machine: Machine) => ours(machine.labels) && alive(machine.state);
		return countTested(this.#label, listed.ok ? ok({ count: listed.value.filter(counted).length }) : listed);
	}

	/**
	 * Every computer this provider made that carries all of these labels, running or stopped: the listing finds them, and
	 * a get of each reads its state, labels and end (foundBy). A computer create answered that the listing does not show
	 * yet (#keptUnlisted) is read by its id where its labels match, so a sweep finds it the moment create answers; one that
	 * read finds gone or under another name is let go, and its listing's check stopped. Its network is the one its label
	 * records, as create made it (none without one); attach and network() read it from inside.
	 */
	async list(labels: Record<string, string>, { signal, starting }: ListContext = {}): Promise<Result<ComputerInfo[]>> {
		return this.#list(labels, signal, undefined, starting);
	}

	async #list(labels: Record<string, string>, signal?: AbortSignal, recovery?: BulkRecoveryFilter, starting?: true): Promise<Result<ComputerInfo[]>> {
		const problem = filterProblem(labels);
		if (problem) return this.#fail("invalid", problem);
		const { listMs, requestMs } = this.#timeouts;
		const wanted = { ...labels, [COMPUTER_LABEL]: "1", ...(recovery ? { [RUN_SERVER_LABEL]: recovery.serverId } : {}) };
		// The claim on an agent's computer can differ from its first. Filter those labels after the ledger read.
		const fixed = this.#ledger ? Object.fromEntries(Object.entries(wanted).filter(([key]) => !CLAIM_KEYS.has(key))) : wanted;
		const candidate = this.#ledger && Object.keys(wanted).some((key) => CLAIM_KEYS.has(key))
			? (machine: Pick<Machine, "labels">) => machine.labels[OWNER_LABEL] !== undefined || carries(machine, wanted)
			: undefined;
		const listed = await foundBy(this.host, "the listing", fixed, this.#timeouts, signal, undefined, recovery, candidate);
		if (!listed.ok) return listed.error.code === "timeout" ? this.#fail("timeout", `list did not finish within ${seconds(listMs)}: ${listed.error.message}`) : listed;
		const shown = new Set(listed.value.map(({ id }) => id));
		const kept = recovery ? [] : [...this.#keptUnlisted].filter(([, entry]) => !shown.has(entry.id) && carries(entry, fixed) && (!candidate || candidate(entry)));
		const reads = await Promise.all(kept.map(async ([name, { id }]) => ({ ref: { id, name }, read: await readMachine(this.host, id, requestMs, signal) })));
		const machines = [...listed.value];
		for (const { ref, read } of reads) {
			if (!read.ok) return read;
			// A read that finds it gone, or its id another name's, lets it go: no later list() reads it again (#keptOf).
			if (read.value === undefined || !ours(read.value.labels, ref.name) || !alive(read.value.state)) this.#unkeep(ref);
			else if (carries(read.value, fixed)) machines.push(read.value);
		}
		// One ledger read for all owners. Never fall back to the original claim if the entry is gone.
		let entries: Map<string, OrgoLedgerEntry> | undefined;
		if (this.#ledger && machines.some((m) => m.labels[OWNER_LABEL] !== undefined)) {
			try {
				entries = new Map((await this.#ledger.list()).map((entry) => [entry.id, entry]));
			} catch (error) {
				return this.#fail("vendor", `the ledger of agents' computers could not be read: ${words(error)}`);
			}
		}
		const infos: ComputerInfo[] = [];
		for (const machine of machines) {
			if (!ours(machine.labels) || (machine.state !== "running" && machine.state !== "stopped" && !(starting && machine.state === "starting"))) continue;
			const labels = { ...machine.labels };
			const owned = entries !== undefined && labels[OWNER_LABEL] !== undefined;
			const entry = owned ? entries?.get(machine.id) : undefined;
			if (owned) {
				for (const key of CLAIM_KEYS) {
					const value = entry?.labels[key];
					if (value === undefined) delete labels[key];
					else labels[key] = value;
				}
			}
			if (candidate && !carries({ labels }, wanted)) continue;
			const detachedAt = isoOf(entry?.detachedAt);
			// list runs nothing in a computer: a computer's mount is the one its label records, under its epoch label.
			const folder = recordedFolder(machine.labels);
			infos.push({
				ref: { id: machine.id, name: machine.labels[NAME_LABEL] as string },
				labels,
				...(owned ? { owned: true, ...ownerReadBack(labels), ...(detachedAt ? { detachedAt } : {}) } : {}),
				deadline: deadlineOf(machine),
				state: machine.state,
				network: networkOfForm(machine.labels[NETWORK_LABEL]),
				...(folder === undefined ? {} : { mount: folder.expected }),
			});
		}
		return ok(infos);
	}

	/** The probe and the proxy's policy read the network back from inside. A change is refused: it is fixed at create. */
	async network(ref: ComputerRef, policy?: NetworkSpec, { signal }: CallContext = {}): Promise<Result<NetworkPolicy>> {
		const problem = this.#refProblem(ref);
		if (problem) return this.#fail("invalid", problem);
		const fixed = `${a(this.#label)} computer's network is fixed at create: create a new computer`;
		const refused = policy === undefined ? undefined : networkRefusal(this.#label, this.capabilities().network, policy);
		if (refused) return this.#fail("refused", `${refused}; ${fixed}`);
		const found = await this.#own(ref, signal);
		if (!found.ok) return found;
		const recorded = networkOfForm(found.value.labels[NETWORK_LABEL]);
		let read: NetworkPolicy = recorded;
		// Its tools' network is read from inside, as the tool user, whatever the vendor's network is (an Archil computer's
		// root reaches Archil, an open one's proxy the internet): the daemon's own network namespace's live interfaces are
		// lo alone, none can be raised (computerd probe), no probe target answers directly, and an open or listed one's
		// relay and proxy serve what its label records.
		if (found.value.state === "running" && (typeof recorded === "string" || !("other" in recorded))) {
			const opened = await this.#open(ref, signal);
			if (!opened.ok) return opened;
			try {
				const own = await readOwnNetwork(opened.value.client, this.#timeouts.helloMs, bounded(this.#timeouts.helloMs, signal));
				if (!own.ok) return this.#fail(own.error.code, `${ref.name}: ${own.error.message}`);
				const drift = await this.#networkDrift(opened.value, ref.name, recorded, signal);
				if (!drift.ok) return drift;
				const found = [...own.value, ...drift.value.drift];
				if (found.length > 0) read = { other: `its tools' network was created ${policyWords(recorded)}, yet from inside: ${found.join("; ")}` };
			} finally {
				await opened.value.close();
			}
		}
		if (policy === undefined || isDeepStrictEqual(networkOfForm(formOf(policy)), read)) return ok(read);
		return this.#fail("refused", `${fixed}: ${ref.name} reads back network ${policyWords(read)}, not ${policyWords(policy)}`);
	}

	/**
	 * Lets in a machine that outlives a run (MachineHost.lasting) and runs now: its daemon started where none runs, then
	 * the machine held to what a computer with network none is held to. The caller has set its outbound rule and read it back.
	 * Its value is what was read that does not refuse it (notes). Asked again, it does what is left to do.
	 *
	 * A daemon that runs is kept, whatever release of ours started it: ending it would end the programs under it. Where none
	 * runs, the one on the disk is started if it reads this release's sha256; any other, or none, is replaced first, and is
	 * never run, as a bridge either (running-stdio).
	 *
	 * Code invalid: the machine holds a program the vendor starts by itself as it boots, and so does every other of its
	 * template. Code refused: something in it reaches the outside, or is not as declared. Any other: it could not be read.
	 */
	async admit(id: string, { signal }: CallContext = {}): Promise<Result<string[]>> {
		const problem = this.#lastingProblem(id);
		if (problem) return problem;
		const admitted = await this.#admitted({ id, name: `the machine ${id}` }, signal);
		if (!admitted.ok) return admitted;
		await admitted.value.connection.close();
		return ok(admitted.value.notes);
	}

	/** ComputerProvider.openExisting, on a vendor whose machines outlive a run (MachineHost.lasting). */
	async openExisting(id: string, { holder, folder, signal }: ExistingContext): Promise<Result<ExistingComputer>> {
		// The machine's id is its owner's to tell, here and in every refusal below: whoever reads why a run failed may not
		// know it.
		const problem = this.#lastingProblem(id, "the id given");
		if (problem) return problem;
		if (!Number.isSafeInteger(holder) || holder < 1) return this.#fail("invalid", `a holder's number is a whole number from 1, not ${show(holder)}`);
		if (typeof folder !== "string" || !folder.startsWith("/") || folder.includes("\0")) return this.#fail("invalid", `the folder to work in is an absolute path, not ${show(folder)}`);
		const opened = await this.#openedExisting({ id, name: "the machine" }, { holder, folder, ...(signal ? { signal } : {}) });
		return opened.ok ? opened : { ok: false, error: { ...opened.error, message: opened.error.message.replaceAll(id, "the machine's id") } };
	}

	async #openedExisting(ref: ComputerRef, { holder, folder, signal }: ExistingContext): Promise<Result<ExistingComputer>> {
		const lasting = this.host.lasting!;
		const { requestMs, execMs } = this.#timeouts;
		// None of the three wakes it. The host's own read is for its labels, unpacked, and gives the host a new handle of the
		// machine: a pause since the last one, by its owner, ended that handle's connection for good.
		const [read, closed, listed] = await Promise.all([
			this.#call(`the read of ${ref.name}`, (ctx) => lasting.read(ref.id, ctx), requestMs, signal),
			this.#call(`the read of the outbound rule of ${ref.name}`, (ctx) => lasting.denied(ref.id, ctx), requestMs, signal),
			this.#get(ref.id, signal),
		]);
		if (!read.ok) return read;
		const machine = read.value;
		if (machine === undefined) return this.#fail("not_found", `${this.#label} has no such machine`);
		if (machine.state === "deleting") return { ok: false, error: { code: "gone", goneReason: "provider_deleted", message: `${ref.name} is being deleted` } };
		if (!listed.ok) return listed;
		if (NAMED_HERE.test(machine.name) || ours(listed.value?.labels)) return this.#fail("invalid", `${ref.name} is a computer made here, for a run or an agent of its own: only a machine somebody else made is opened by its id`);
		if (machine.state !== "running") return stood(this.#fail("refused", `${ref.name} does not run: ${this.#label} reads it ${machine.state}. Nothing was sent to it`), EXISTING_STANDING[machine.state]);
		if (!closed.ok) return closed;
		if (!closed.value) return this.#fail("invalid", `the outbound rule ${this.#label} holds for ${ref.name} does not read "deny everything". Nothing was sent to it`);
		const admitted = await this.#admitted(ref, signal);
		if (!admitted.ok) return admitted;
		const { connection, notes } = admitted.value;
		const done = await this.#heldBy(connection, ref, holder, folder, execMs, signal);
		if (done.ok) return ok({ connection, notes });
		await connection.close();
		return done;
	}

	/** An admitted machine taken for holder, then the folder it works in read as its programs would. */
	async #heldBy(connection: ComputerConnection, ref: ComputerRef, holder: number, folder: string, ms: number, signal?: AbortSignal): Promise<Result<void>> {
		const took = await connection.client.takeHolder!(holder, { signal: bounded(ms, signal) });
		if (!took.ok) {
			const { code, message } = took.error;
			if (code === "refused") return stood(this.#fail("refused", `${ref.name} has a later holder than ${holder}`), "other");
			if (code === "unsupported") return this.#fail("unsupported", `the daemon that runs in ${ref.name}, ${show(connection.hello.version)}, is of a release before holders. Stop the machine and start it again: this release's is started there then`);
			if (code === "aborted" && !signal?.aborted) return this.#fail("timeout", `what an earlier holder left in ${ref.name} has not ended within ${seconds(ms)}`);
			return this.#fail(code, `${ref.name} was not taken: ${message}`);
		}
		const user = `${this.#uid}:${this.#gid}`;
		const looked = await connection.client.call("exec.run", { argv: folderCommand(folder), timeoutMs: ms }, signal ? { signal } : {});
		if (!looked.ok) return looked.error.code === "refused" ? stood(looked, "other") : looked;
		const { exitCode, timedOut } = looked.value;
		if (exitCode === 0) return ok(undefined);
		if (timedOut || (exitCode !== FOLDER_MISSING && exitCode !== FOLDER_READ_ONLY)) return this.#fail("vendor", `the folder ${show(folder)} in ${ref.name} could not be read: ${timedOut ? `no answer within ${seconds(ms)}` : `exit ${exitCode}`}`);
		return this.#fail("invalid", exitCode === FOLDER_MISSING ? `${ref.name} has no folder ${show(folder)} that its programs' user, ${user}, can reach` : `the folder ${show(folder)} in ${ref.name} can't be written in by its programs' user, ${user}`);
	}

	/** Why the machine id of a lasting machine is not taken here, naming it as `shown`; undefined where it is. */
	#lastingProblem(id: unknown, shown = String(id)): Result<never> | undefined {
		if (typeof id !== "string" || !MACHINE_ID.test(id)) return this.#fail("invalid", `${shown} is not ${a(this.#label)} machine id`);
		if (this.host.lasting === undefined || this.#dialing || this.host.facts.daemon !== "child") return this.#fail("unsupported", `${a(this.#label)} computer does not outlive its run`);
		return undefined;
	}

	/** admit, and the connection it was read over, still open. */
	async #admitted(ref: ComputerRef, signal?: AbortSignal): Promise<Result<{ connection: ComputerConnection; notes: string[] }>> {
		const { id } = ref;
		const user = `${this.#uid}:${this.#gid}`;
		const services = this.host.services?.bind(this.host);
		const [held, first] = await Promise.all([
			services === undefined ? ok<string[]>([]) : this.#call(`reading what ${this.#label} starts by itself in ${ref.name}`, (ctx) => services(id, ctx), this.#timeouts.execMs, signal),
			this.#open(ref, signal, undefined, undefined, runningStdioCommand()),
		]);
		let opened: Opened = first;
		let kept = false;
		try {
			if (!held.ok) return held;
			if (held.value.length > 0) return this.#fail("invalid", `${this.#label} starts programs of its own in ${ref.name} as it boots, before anything can check them: ${held.value.join(", ").slice(0, 300)}. Its template must hold none`);
			const notes: string[] = [];
			if (!first.ok && first.notListening) {
				const started = await this.#startLasting(ref, user, signal);
				if (!started.ok) return started;
				notes.push(...started.value);
				opened = await this.#openWhenListening(ref, signal);
				if (!opened.ok && opened.error.code !== "aborted") {
					const why = await this.#initWords(ref);
					return this.#fail(opened.error.code, `the daemon did not answer: ${opened.error.message}${why ? `; init wrote: ${why}` : ""}`);
				}
			}
			if (!opened.ok) return opened;
			const connection = opened.value;
			const [daemon, programs, machine] = await Promise.all([
				daemonDrift(connection, this.#daemonExpected(user, connection.hello.version), this.#timeouts.helloMs, signal, "none"),
				this.#networkDrift(connection, ref.name, "none", signal),
				this.#machineNetwork(ref, signal),
			]);
			const drift = [...(daemon.ok ? daemon.value : []), ...(programs.ok ? programs.value.drift : []), ...(machine.ok ? machine.value.drift : [])];
			if (drift.length > 0) return this.#fail("refused", `${ref.name} is not let in: ${drift.join("; ")}`);
			if (!daemon.ok) return daemon;
			if (!programs.ok) return programs;
			if (!machine.ok) return machine;
			kept = true;
			return ok({ connection, notes: [...notes, ...probeNotes(programs.value.probe, "none"), ...machine.value.notes] });
		} finally {
			if (opened.ok && !kept) await opened.value.close();
		}
	}

	/** The daemon started in a lasting machine where none runs (admit): the one on its disk, else this release's put there first. */
	async #startLasting(ref: ComputerRef, user: string, signal?: AbortSignal): Promise<Result<string[]>> {
		let read: DaemonRead;
		try {
			read = daemonAt(this.#daemonPath);
		} catch {
			return this.#fail("no_daemon", noDaemonWords(this.#daemonPath));
		}
		const { sha256, gz } = read;
		// Init must be given an end: the vendor's limit and its caller's clean-up are what end a lasting machine.
		const commands = hostedCommands({ staging: `${STAGING}${randomBytes(8).toString("hex")}`, deadline: OWNED_DEADLINE, maxDeadline: OWNED_DEADLINE, user, sha256, rootOnly: this.host.facts.rootOnly ?? [] });
		const bounds = { ms: this.#timeouts.execMs, ...(signal ? { signal } : {}) };
		const ready = await runToExit(this.host, ref.id, commands.ready, { ...bounds, what: `reading the daemon back and starting it in ${ref.name}` });
		if (!ready.ok) return ready;
		const printed = `${ready.value.stdout} ${ready.value.stderr}`;
		const there = /^sha256 ([0-9a-f]{64})$/m.exec(ready.value.stdout)?.[1];
		if (there === sha256 || (there === undefined && !printed.includes(NOT_HELD))) return this.#startSaid(ready.value);
		const uploaded = await this.#upload(ref, commands, gz, signal);
		if (!uploaded.ok) return uploaded;
		const boot = await runToExit(this.host, ref.id, commands.boot, { ...bounds, what: `installing the daemon and starting it in ${ref.name}` });
		if (!boot.ok) return boot;
		const { exitCode, stdout, stderr } = boot.value;
		const lines = stdout.split("\n");
		const installed = this.#installed(boot.value, sha256, exitCode !== 0 && lines.includes(INSTALL_REFUSED), `${lines.filter((line) => line !== INSTALL_REFUSED).join("\n")} ${stderr}`.trim());
		if (!installed.ok) return installed;
		const said = this.#startSaid(boot.value);
		return said.ok && installed.value !== undefined ? ok([installed.value, ...said.value]) : said;
	}

	/** Whether anything outside answers root in the machine's own network, which only the vendor's outbound rule closes: read
	 *  once a boot, until a read of it shows no way out. */
	async #machineNetwork(ref: ComputerRef, signal?: AbortSignal): Promise<Result<{ drift: string[]; notes: string[] }>> {
		const what = `the check of the machine's own network in ${ref.name}`;
		const ran = await runToExit(this.host, ref.id, diagnoseCommand(), { ms: this.#timeouts.probeMs, ...(signal ? { signal } : {}), what });
		if (!ran.ok) return ran;
		const { exitCode, stdout, stderr } = ran.value;
		if (exitCode !== 0) return this.#fail("vendor", `${what} exited with ${exitCode}: ${`${stdout} ${stderr}`.trim().slice(0, 300)}`);
		if (stdout.trim() === READ_CLOSED) return ok({ drift: [], notes: [] });
		const read = diagnosisOf(stdout);
		if ("not" in read) return this.#fail("vendor", `${what} ${read.not}`);
		if (read.answered.length > 0) return ok({ drift: [`the machine's own network: declared closed, read back an answer from ${read.answered.join(", ")}`], notes: [] });
		// Where this is not kept, the next admit reads the network again.
		const kept = await runToExit(this.host, ref.id, closedCommand(), { ms: this.#timeouts.execMs, ...(signal ? { signal } : {}), what: `keeping that ${ref.name} has no way out` });
		if (!kept.ok && kept.error.code === "aborted") return kept;
		return ok({
			drift: [],
			notes: read.accepted.length > 0 ? [`the machine's own network: accepted with no answer (no bytes came back): ${read.accepted.join(", ")}`] : [],
		});
	}

	/** One extend of a computer at a time, each reading the deadline the one before it left. */
	async #extendSerial(ref: ComputerRef, ttlMs: number, signal?: AbortSignal): Promise<Result<{ deadline: Date }>> {
		const problem = this.#refProblem(ref);
		if (problem) return this.#fail("invalid", problem);
		if (!isWhole(ttlMs) || ttlMs <= 0) return this.#fail("invalid", "extend takes ttlMs, a whole number of milliseconds above 0");
		const before = this.#extending.get(ref.id) ?? Promise.resolve();
		const mine = before.then(() => this.#extend(ref, ttlMs, signal));
		const done = mine.then(
			() => {},
			() => {},
		);
		this.#extending.set(ref.id, done);
		try {
			return await mine;
		} finally {
			if (this.#extending.get(ref.id) === done) this.#extending.delete(ref.id);
		}
	}

	/**
	 * Moves the deadline to now + ttlMs, refusing one earlier than it is (before any vendor call), never past create's time
	 * plus the cap (init's maximum): the host's extend first (its timer or its deadline label), then the end it reads back
	 * (get, deadlineOf), then init's own deadline, to that end. The deadline returned is the one init took. A host that
	 * keeps labels in the machine has no extend (the constructor).
	 */
	async #extend(ref: ComputerRef, ttlMs: number, signal?: AbortSignal): Promise<Result<{ deadline: Date }>> {
		const found = await this.#own(ref, signal);
		if (!found.ok) return found;
		const machine = found.value;
		if (machine.state !== "running") return this.#fail("refused", `${ref.name} is ${machine.state}, not running`);
		const most = isoOf(machine.labels[MAX_LABEL]);
		if (most === undefined) return this.#fail("refused", `${ref.name}'s label ${MAX_LABEL} reads ${show(machine.labels[MAX_LABEL])}, so the most it may live is unknown`);
		const current = deadlineOf(machine) ?? machine.endsAt;
		const now = Date.now();
		const target = now + ttlMs;
		if (target > most.getTime()) {
			return this.#fail("limit", `${new Date(target).toISOString()} is past ${most.toISOString()}, the most this computer may live: create's time plus this provider's ${seconds(this.#maxLifetimeMs)} cap`);
		}
		if (current !== undefined && target < current.getTime()) {
			return this.#fail("refused", `${new Date(target).toISOString()} is earlier than ${current.toISOString()}, the deadline ${ref.name} has now: an extend moves the deadline later, never earlier`);
		}
		if (current !== undefined && target === current.getTime()) return ok({ deadline: current });
		const extend = this.host.extend?.bind(this.host);
		if (!extend) return this.#fail("unsupported", `${a(this.#label)} computer's deadline cannot move`);
		const moved = await this.#call(`${this.#label}'s end of ${ref.name}`, (ctx) => extend(ref.id, new Date(target), ctx), this.#timeouts.requestMs, signal);
		if (!moved.ok) return moved.error.code === "limit" ? moved : this.#fail(moved.error.code, `${this.#label} did not move ${ref.name}'s end, so nothing did: ${moved.error.message}`);
		const after = await this.#get(ref.id, signal);
		const end = after.ok && after.value !== undefined ? deadlineOf(after.value) : undefined;
		if (end === undefined) {
			const why = !after.ok ? after.error.message : after.value === undefined ? `${ref.name} is gone` : `${ref.name} reads back no deadline`;
			return this.#fail(!after.ok ? after.error.code : after.value === undefined ? "gone" : "refused", `${this.#label} was asked to move ${ref.name}'s end, and reading it back failed: ${why}; init's deadline did not move`);
		}
		const opened = await this.#open(ref, signal);
		if (!opened.ok) return this.#fail(opened.error.code, `${ref.name}'s end moved to ${end.toISOString()}, and init's deadline did not: ${opened.error.message}`);
		try {
			// The vendor's end is its clock, and the call's own transit adds to it: init's never goes past the maximum it was given.
			const at = new Date(Math.min(end.getTime(), most.getTime())).toISOString();
			const extended = await opened.value.client.call("deadline.extend", { at }, { signal: bounded(this.#timeouts.helloMs, signal) });
			if (!extended.ok) return this.#fail(extended.error.code, `${ref.name}'s end moved to ${end.toISOString()}, and init's deadline did not: ${extended.error.message}`);
			const answered = Date.parse(extended.value.at);
			return ok({ deadline: new Date(Number.isNaN(answered) ? at : answered) });
		} finally {
			await opened.value.close();
		}
	}

	/**
	 * A port of the computer's programs, opened through the vendor's tunnel (ComputerProvider.port). The programs run in a
	 * network of their own (init --own-network) and the tunnel ends in the machine's, so two relays carry the port across
	 * (computerd port-in and port-out, daemon/internal/portrelay): port-in through the daemon (process.start, as the
	 * computer's user, in the programs' network), then port-out as root through the vendor's exec, which waits for
	 * port-in and leaves its relay listening on the port; then the vendor's tunnel to it (MachineHost.port). Each step is
	 * idempotent, so a port opened again answers its tunnel again. A port something else in the machine listens on (the
	 * vendor's own service) is refused: only the relay is ever handed a tunnel. A machine that dials this server takes no
	 * root command, so it opens none. The relays and the tunnel end with the machine.
	 */
	async #port(ref: ComputerRef, port: number, signal?: AbortSignal): Promise<Result<PortOpen>> {
		const problem = this.#refProblem(ref);
		if (problem) return this.#fail("invalid", problem);
		if (!isWhole(port) || port < 1 || port > 65_535) return this.#fail("invalid", `port is a whole number from 1 to 65535, not ${show(port)}`);
		if (this.#dialing) return this.#fail("unsupported", `${ref.name} dials this server, so no root command reaches it, and no port of it is carried out to ${this.#label}'s tunnel`);
		const found = await this.#own(ref, signal);
		if (!found.ok) return found;
		if (found.value.state !== "running") return this.#fail("refused", `${ref.name} is ${found.value.state}, not running`);
		const opened = await this.#open(ref, signal);
		if (!opened.ok) return this.#fail(opened.error.code, `the daemon in ${ref.name} was not reached to open port ${port}: ${opened.error.message}`);
		let relays: ReturnType<typeof portCommands>;
		try {
			// port-in runs as the daemon's user, which a host that takes a spec's user makes the spec's: port-out is told the
			// uid the daemon's own probe reads, never this provider's default, and never root's.
			const read = await this.#probe(opened.value, ref.name, signal, []);
			if (!read.ok) return this.#fail(read.error.code, `the user port ${port}'s relay in ${ref.name} runs as was not read: ${read.error.message}`);
			if (read.value.uid === 0) return this.#fail("refused", `the daemon in ${ref.name} reads back as root, so no port of it is carried out`);
			// Check every open, even if both relays are already running. The root side sees a different
			// network (and its own listener), so run the check beside the program, without dialing it.
			const ms = this.#timeouts.probeMs;
			const check = await opened.value.client.call("exec.run", { argv: [DAEMON_IN_COMPUTER, "probe", "--listening", String(port)], timeoutMs: ms }, { signal: bounded(ms + CALL_SLACK_MS, signal) });
			if (!check.ok) return this.#failAs(check.error, `Could not verify the listener on port ${port}: ${check.error.message}`);
			if (check.value.timedOut) return this.#fail("timeout", `Could not verify the listener on port ${port} before the check timed out.`);
			if (check.value.exitCode === 3) return this.#fail("refused", `Nothing is listening on port ${port}. Start the server first.`);
			if (check.value.exitCode !== 0) {
				const detail = Buffer.from(check.value.stderr, "base64").toString("utf8").trim().slice(0, 300);
				return this.#fail("refused", `Could not verify the listener on port ${port} (exit ${check.value.exitCode})${detail ? ": " + detail : "."}`);
			}
			relays = portCommands(port, String(read.value.uid), this.host.facts.loopbackPortRelay);
			const started = await opened.value.client.call("process.start", { argv: relays.in }, { signal: bounded(this.#timeouts.requestMs, signal) });
			if (!started.ok) return this.#fail(started.error.code, `port ${port}'s relay in ${ref.name} did not start: ${started.error.message}`);
		} finally {
			await opened.value.close();
		}
		const out = await runToExit(this.host, ref.id, relays.out, { ms: this.#timeouts.execMs, ...(signal ? { signal } : {}), what: `port ${port}'s relay out of ${ref.name}` });
		if (!out.ok) return out;
		if (out.value.exitCode !== 0) return this.#fail("refused", `port ${port} of ${ref.name} was not carried out to ${this.#label}'s tunnel (exit ${out.value.exitCode}): ${(out.value.stderr.trim() || out.value.stdout.trim()).slice(-500) || "it said nothing"}`);
		const open = this.host.port!.bind(this.host);
		const tunnel = await this.#call(`${this.#label}'s tunnel to port ${port} of ${ref.name}`, (ctx) => open(ref.id, port, ctx), this.#timeouts.requestMs, signal);
		return tunnel.ok ? tunnel : this.#fail(tunnel.error.code, `${this.#label} gave no tunnel to port ${port} of ${ref.name}: ${tunnel.error.message}`);
	}

	/**
	 * delete reads the machine back to check it is this provider's, then deletes it, both never signalled, so a release
	 * after an abort, or one aborted during the read, still sends the delete; it is idempotent: one the vendor no longer
	 * has is ok. The vendor answers a delete before the machine is gone, so release then waits (#settle) until get
	 * answers none (twice running), within goneMs and the caller's signal, the one step the signal ends. A running
	 * Archil computer lets go of the run's folder first (archilRelease: the final sync through computerd, then checkin as
	 * root), and a parked one runs again for it (#letGoParked); the delete runs whatever that answers. A folder not let go
	 * cleanly loses nothing (every call that changed it synced, and the next claim revokes the hold), so it is said through
	 * onNote, and the release succeeds once the machine is gone. A running computer on a shared disk whose last save fails
	 * is not deleted before its deadline (#standsUnsaved). Where the host parks by pause, stop parks a run's
	 * computer and detach keeps an agent's own.
	 */
	async release(ref: ComputerRef, how: ReleaseHow, context: ReleaseContext = {}): Promise<Result<void>> {
		const { signal, claim } = context;
		const problem = this.#refProblem(ref);
		if (problem) return this.#fail("invalid", problem);
		if (this.#ledger && (how === "detach" || how === "stop")) {
			const found = await this.#own(ref, signal);
			if (!found.ok) return found;
			if (found.value.labels[OWNER_LABEL] !== undefined) return this.#holding(found.value, "detach", undefined, () => this.#park(ref, context));
			if (how === "detach") return this.#fail("refused", `${ref.name} is a run's computer: it can be parked with stop, never detached`);
			return this.#pause(ref, found.value, context);
		}
		if (how === "detach") return this.#fail("unsupported", `the ${this.#label} provider keeps no computer for an agent (it declares no persistence), so release detach is refused: release it with delete`);
		if (how === "stop") return this.#parks ? this.#park(ref, context) : this.#fail("unsupported", `${a(this.#label)} computer is deleted, never stopped and kept: release it with delete`);
		if (how !== "delete") return this.#fail("invalid", `release is "delete", not ${String(how)}`);
		const claimed = this.#ledger && claim !== undefined;
		if (!claimed) {
			this.#unkeep(ref);
			this.#closeKept(ref.id, ref.name);
		}
		const found = await this.#get(ref.id);
		if (!found.ok) {
			// Its caller is done with it whatever the vendor answers now: its token goes and its socket closes, so it never
			// dials in again while its delete is still to be tried again.
			if (!claimed) await this.#revoke(ref.name);
			return found;
		}
		if (found.value === undefined) {
			this.#measuring.get(ref.id)?.abort();
			// Gone already (deleted by hand, or the vendor's timer): its token and socket still go.
			await this.#revoke(ref.name);
			return ok(undefined);
		}
		if (!ours(found.value.labels, ref.name)) return this.#fail("not_found", `no ${this.#label} computer is ${ref.name} (${ref.id}): the machine is not this provider's, so it is left as it is`);
		// Nothing of it is let go or revoked while it is being paused: the vendor would refuse the delete.
		if (found.value.parking) return this.#stillParking(ref.name);
		if (claimed) {
			const machine = found.value;
			if (machine.labels[OWNER_LABEL] === undefined) return this.#fail("refused", `${ref.name} is a run's computer: only an agent's own computer is deleted under a claim`);
			return this.#holding(machine, "delete", claim, () => {
				this.#unkeep(ref);
				this.#closeKept(ref.id, ref.name);
				return this.#delete(ref, machine, context);
			});
		}
		const done = await this.#delete(ref, found.value, context);
		if (done.ok && this.#ledger && found.value.labels[OWNER_LABEL] !== undefined) await this.#forget(ref);
		return done;
	}

	async releaseById(id: string, labels: Record<string, string>, context: ReleaseContext = {}): Promise<Result<void>> {
		const { signal } = context;
		if (typeof id !== "string" || !MACHINE_ID.test(id)) return this.#fail("invalid", `${String(id)} is not ${a(this.#label)} machine id`);
		if (!labels[RUN_LABEL]) return this.#fail("invalid", `a delete by id says whose computer it expects: the label ${RUN_LABEL}`);
		const none = (machine: Machine | undefined) => machine === undefined || machine.state === "gone";
		const found = await this.#get(id, signal);
		if (!found.ok) return found;
		if (none(found.value)) {
			await pause(this.#timeouts.pollMs, signal);
			const again = await this.#get(id, signal);
			if (!again.ok) return again;
			return none(again.value) ? ok(undefined) : this.#fail("not_ready", `the ${this.#label} machine ${id} was not found once, and then was`);
		}
		const own = found.value!.labels;
		if (!ours(own) || Object.entries(labels).some(([key, value]) => own[key] !== value)) return this.#fail("refused", `the ${this.#label} machine ${id} is not the computer expected, so it is left as it is`);
		const ref = { id, name: own[NAME_LABEL]! };
		const done = await this.release(ref, "delete", context);
		return done.ok ? this.#settle(ref, signal) : done;
	}

	async #delete(ref: ComputerRef, machine: Machine, { signal, afterCheckin, withoutSave, mountLost, onUnsaved, onSaved }: ReleaseContext): Promise<Result<void>> {
		const mount = recordedFolder(machine.labels)?.mount;
		const shared = mount?.kind === "archil" && mount.shared === true;
		const lost = mountLost && !shared && mount?.kind === "archil" && machine.labels[OWNER_LABEL] === undefined;
		const deadline = shared ? deadlineOf(machine) : undefined;
		const skip = shared && withoutSave;
		let missed: ComputerError["code"] | "stopped_at_once" | undefined;
		let landed = false;
		// An exclusive mount's checkin can fail after a successful sync.
		const synced = (code?: ComputerError["code"]) => {
			missed = code;
			landed = !code;
		};
		// Check in the exclusive hold even if the mount no longer answers. A failed
		// checkin cannot make this computer a candidate for a later save.
		const saved = lost ? await archilRelease({ root: rootOf(this.host, ref.id, ref.name), client: undefined, timeoutMs: this.#timeouts.mountMs, ...(signal ? { signal } : {}) })
			: !shared ? undefined
			: skip ? this.#fail("timeout", "the computer was stopped at once without a save")
			: await this.#letGoOf(ref, machine, undefined, synced);
		if (lost) missed = "gone";
		else if (saved && !saved.ok) {
			missed = withoutSave ? "stopped_at_once" : saved.error.code;
			if (!skip) {
				const stands = await this.#standsUnsaved(ref, machine, saved.error);
				if (stands) {
					onUnsaved?.({ code: missed, left: true }, deadline);
					return stands;
				}
			}
		}
		this.#measuring.get(ref.id)?.abort();
		this.#end(ref.name);
		const { letGo, gone: done } = await this.#remove(ref, machine, signal, saved, afterCheckin, synced);
		if (missed) onUnsaved?.({ code: missed, left: !done.ok });
		else if (landed) onSaved?.();
		if (letGo.ok) return done;
		if (!done.ok) return this.#fail(done.error.code, `${done.error.message}; and ${letGo.error.message}`);
		this.#onNote?.({ computer: ref.name, note: `${ref.name} was deleted, and ${letGo.error.message}` });
		return done;
	}

	/**
	 * Why ref, a running computer on a shared disk whose last save failed (`why`), is not deleted: the disk may lack what
	 * was written in it, so it stands until its own deadline, its token and its request with it, and a later delete saves
	 * again. The answer says so in words, and as ComputerError.left. undefined where a delete loses nothing more, or may
	 * wait no longer: it no longer runs, its deadline has passed, or none can be read.
	 */
	async #standsUnsaved(ref: ComputerRef, machine: Machine, why: ComputerError): Promise<Result<never> | undefined> {
		const deadline = deadlineOf(machine);
		if (deadline === undefined || deadline.getTime() <= Date.now()) return undefined;
		const read = await this.#get(ref.id);
		if (read.ok && read.value?.state !== "running") return undefined;
		const message = `${ref.name} was not deleted: files in it are not saved yet (${why.message}). It stays up until its deadline at ${deadline.toISOString()}, and a later delete saves them first.`;
		this.#onNote?.({ computer: ref.name, note: message });
		// Never the save's own code: a caller reads not_found or gone from a delete as done.
		return failAs({ ...why, left: true }, message, "refused");
	}

	/**
	 * A run's park on a host that parks by pause: the machine paused, its memory, processes and mount kept, its folder's
	 * hold too, until attach resumes it or a delete ends it. Its connections close with the pause (the vendor's attached
	 * ones). One parked already is ok; one not running is refused, and one not this provider's is not_found, each in words
	 * and left as it is.
	 */
	async #park(ref: ComputerRef, context: ReleaseContext = {}): Promise<Result<void>> {
		const { signal } = context;
		const found = await this.#get(ref.id, signal);
		if (!found.ok) return found;
		const machine = found.value;
		if (machine === undefined) return this.#fail("not_found", `no ${this.#label} computer is ${ref.name} (${ref.id})`);
		if (!ours(machine.labels, ref.name)) return this.#fail("not_found", `no ${this.#label} computer is ${ref.name} (${ref.id}): the machine is not this provider's, so it is left as it is`);
		return this.#pause(ref, machine, context);
	}

	async #pause(ref: ComputerRef, machine: Machine, context: ReleaseContext): Promise<Result<void>> {
		const { signal, withoutSave, onUnsaved, onSaved } = context;
		if (withoutSave && machine.labels[OWNER_LABEL] === undefined && sharesDisk(machine)) return this.release(ref, "delete", context);
		if (this.#ledger && machine.labels[OWNER_LABEL] !== undefined) this.#closeKept(ref.id, ref.name);
		if (machine.state === "stopped" && machine.parked) return ok(undefined);
		if (machine.state !== "running") return this.#fail("refused", `${ref.name} is ${machine.state}, so it cannot be parked`);
		// A shared disk is let go before sleep. Only Archil pauses an exclusive folder while mounted.
		const folder = recordedFolder(machine.labels);
		if (folder?.mount?.kind === "archil" && folder.mount.shared) {
			const tell = (note: string) => this.#onNote?.({ computer: ref.name, note });
			const ended = await this.#letGoShared(ref, signal, tell, onSaved);
			if (!ended.ok) {
				const deadline = deadlineOf(machine);
				onUnsaved?.({ code: ended.error.code, left: true }, deadline);
				const message = deadline ? `${ended.error.message}. The computer stays awake until its deadline at ${deadline.toISOString()} unless released earlier.` : ended.error.message;
				tell(message);
				return failAs({ ...ended.error, left: true }, message);
			}
		} else if (folder !== undefined && folder.mount?.kind !== "sync" && this.id !== ARCHIL_VENDOR) return this.#fail("refused", `${ref.name} mounts a folder of an Archil disk, so ${this.#label} does not pause it: only Archil does`);
		this.#measuring.get(ref.id)?.abort();
		const paused = await this.#call(`the pause of ${ref.name}`, (ctx) => this.host.pause!(ref.id, ctx), this.#timeouts.requestMs, signal);
		if (paused.ok) return ok(undefined);
		// A pause can outlast the request, and goes on at the vendor: what the machine reads says whether it took.
		const read = await this.#get(ref.id);
		return read.ok && read.value?.parked ? ok(undefined) : paused;
	}

	#stillParking(name: string): Result<never> {
		const failed = this.#fail("timeout", `${name} is still being paused, so it was left as it is`);
		return failed.ok ? failed : { ok: false, error: { ...failed.error, parking: true } };
	}

	/** A machine whose pause is still under way, read until it ends, within parkedMs: the machine as read then. */
	async #pauseEnded(machine: Machine, signal?: AbortSignal, told?: AttachContext["onParkingRead"]): Promise<Result<Machine>> {
		const name = machine.labels[NAME_LABEL] as string;
		const until = Date.now() + this.#timeouts.parkedMs;
		for (let delay = this.#startPollMs(); ; delay = Math.min(delay * 2, RELEASE_POLL_MAX_MS)) {
			if (signal?.aborted) return this.#fail("aborted", `the wait for the pause of ${name} was aborted`);
			if (Date.now() >= until) return this.#stillParking(name);
			await pause(Math.min(delay, until - Date.now()), signal);
			// A read that fails is read again: the pause goes on whatever this server hears of it.
			const read = await this.#get(machine.id, signal);
			if (!read.ok) {
				told?.(read.error.code);
				continue;
			}
			if (read.value === undefined) {
				told?.("not_found");
				return this.#fail("not_found", `${name} was gone after its pause`);
			}
			if (!read.value.parking) {
				told?.("paused");
				return ok(read.value);
			}
			told?.("pausing");
		}
	}

	/**
	 * A parked machine run again (host.resume), then read until it runs, within createMs: the machine as read then. One
	 * that does not come back is refused in words and left as it is. The request, once sent, is waited for even when the
	 * caller's signal is aborted: the vendor may still act on it, and a caller that then reads the machine (to pause it
	 * again) must not read it before it does.
	 */
	async #resumed(machine: Machine, signal?: AbortSignal): Promise<Result<Machine>> {
		const name = machine.labels[NAME_LABEL] as string;
		if (signal?.aborted) return this.#fail("aborted", `the resume of ${name} was aborted before it was called`);
		const resumed = await this.#call(`the resume of ${name}`, (ctx) => this.host.resume!(machine.id, ctx), this.#timeouts.requestMs);
		if (!resumed.ok) return resumed;
		const until = Date.now() + this.#timeouts.createMs;
		for (;;) {
			const read = await this.#get(machine.id, signal);
			if (!read.ok) return read;
			if (read.value === undefined) return this.#fail("not_found", `${name} was gone after its resume`);
			if (read.value.state === "running") return ok(read.value);
			if (read.value.state === "gone" || Date.now() + this.#startPollMs() >= until) return this.#fail("refused", `${name} did not run again within ${seconds(this.#timeouts.createMs)} of its resume: it reads ${read.value.state}`);
			await pause(this.#startPollMs(), signal);
		}
	}

	/**
	 * The one delete: machine's folder let go first (where it is a running or parked Archil computer, as read; none for
	 * undefined; `done`, how that went where it was done already), then the host's delete, then the wait until get answers
	 * none for it. The callers word what failed.
	 */
	async #remove(ref: ComputerRef, machine: Machine | undefined, signal?: AbortSignal, done?: Result<void>, afterCheckin?: ReleaseContext["afterCheckin"], onSync?: (code?: ComputerError["code"]) => void): Promise<{ letGo: Result<void>; gone: Result<void> }> {
		const letGo = done ?? (await this.#letGoOf(ref, machine, signal, onSync));
		if (afterCheckin) await afterCheckin();
		await this.#revoke(ref.name);
		const killed = await this.#kill(ref.id);
		return { letGo, gone: killed.ok ? await this.#settle(ref, signal) : killed };
	}

	/**
	 * #letGo where machine, as read, is a running Archil computer, or a parked one, run again first (#letGoParked): its
	 * mount still holds the folder. One stopped otherwise holds none, and a synced folder's final delta is its runner's,
	 * before it releases.
	 */
	#letGoOf(ref: ComputerRef, machine: Machine | undefined, signal?: AbortSignal, onSync?: (code?: ComputerError["code"]) => void): Promise<Result<void>> {
		const folder = machine === undefined ? undefined : recordedFolder(machine.labels);
		if (machine === undefined || folder === undefined || folder.mount?.kind === "sync") return Promise.resolve(ok(undefined));
		if (folder.mount?.kind === "archil" && folder.mount.shared) {
			return machine.state === "running" ? this.#letGoShared(ref, signal, undefined, onSync) : Promise.resolve(ok(undefined));
		}
		if (machine.state === "running") return this.#letGo(ref, signal, onSync);
		return machine.state === "stopped" && machine.parked && this.#parks ? this.#letGoParked(ref, machine, signal, onSync) : Promise.resolve(ok(undefined));
	}

	/**
	 * A parked Archil computer's folder let go: a pause keeps the mount and its hold, and a delete alone would leave the
	 * hold behind. It runs again only for this, and nothing of a run is sent to it. The run's programs are
	 * ended first (endPrograms); where they can't be, nothing is let go and the delete ends them. No connection is opened:
	 * every step runs as root. LET_GO_PARKED_MS bounds all of it together, whatever any step is waiting for, so the delete
	 * after it never waits longer.
	 */
	async #letGoParked(ref: ComputerRef, machine: Machine, signal?: AbortSignal, onSync?: (code?: ComputerError["code"]) => void): Promise<Result<void>> {
		const bound = new AbortController();
		const until = signal ? AbortSignal.any([signal, bound.signal]) : bound.signal;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<Result<void>>((done) => {
			timer = setTimeout(() => {
				done(this.#fail("timeout", `its folder was not let go within ${seconds(LET_GO_PARKED_MS)} of being run again for it`));
				bound.abort();
			}, LET_GO_PARKED_MS);
		});
		const letGo = async (): Promise<Result<void>> => {
			const resumed = await this.#resumed(machine, until);
			if (!resumed.ok) return resumed;
			const bounds = { timeoutMs: this.#timeouts.mountMs, signal: until };
			const root = rootOf(this.host, ref.id, ref.name);
			const ended = await endPrograms(root, bounds);
			return ended.ok ? archilRelease({ root, client: undefined, programsEnded: true, ...(onSync ? { onSync } : {}), ...bounds }) : ended;
		};
		try {
			return await Promise.race([letGo(), late]);
		} finally {
			clearTimeout(timer);
		}
	}

	#letGoShared(ref: ComputerRef, signal?: AbortSignal, onNote?: (note: string) => void, onSync?: () => void): Promise<Result<void>> {
		return archilRelease({ root: rootOf(this.host, ref.id, ref.name), shared: true, client: undefined, timeoutMs: this.#timeouts.mountMs, ...(onSync ? { onSync } : {}), ...(onNote ? { onNote } : {}), ...(signal ? { signal } : {}) });
	}

	/** A running Archil computer's folder let go: the final sync through a connection when it answers, then checkin as root. */
	async #letGo(ref: ComputerRef, signal?: AbortSignal, onSync?: (code?: ComputerError["code"]) => void): Promise<Result<void>> {
		const opened = await this.#open(ref, signal);
		try {
			return await archilRelease({ root: rootOf(this.host, ref.id, ref.name), client: opened.ok ? opened.value.client : undefined, ...(onSync ? { onSync } : {}), timeoutMs: this.#timeouts.mountMs, ...(signal ? { signal } : {}) });
		} finally {
			if (opened.ok) await opened.value.close();
		}
	}

	/** Waits until the vendor reads the machine gone after its delete (settle). */
	#settle(ref: ComputerRef, signal?: AbortSignal): Promise<Result<void>> {
		return settle(this.host, ref, { ...this.#timeouts, ...(signal ? { signal } : {}) });
	}
}

/** Whether machine, as its labels record, mounts a disk other computers hold too. */
const sharesDisk = (machine: Machine): boolean => {
	const mount = recordedFolder(machine.labels)?.mount;
	return mount?.kind === "archil" && mount.shared === true;
};

/** The labels a listing by one computer's name asks for. */
const byName = (name: string): Record<string, string> => ({ [COMPUTER_LABEL]: "1", [NAME_LABEL]: name });

/** A listing by one computer's name, in the listing check's notes' words. */
const listingWords = (name: string): string => `the listing by the labels ${Object.entries(byName(name)).map(([key, value]) => `${key}=${value}`).join(", ")}`;

/**
 * What a listing by a create's name asks beside byName on a host whose names carry the run and epoch (facts.labels.named):
 * the spec's run and epoch, where it has both, so the host can look up the whole name. Only asked, never required: a
 * machine of the name is kept whatever its get says of them (a sandbox before its labels file, read by its name alone).
 * Only the sweeps for a machine this create made ask it (#checkListed, #deleteNamed), and the first look for a racing
 * create's machine right after the vendor's answer, which only stops a create early: that machine's name is the whole
 * name. The first check and the convergence that settles a create look for any machine of the request, whatever run or
 * epoch it was made with.
 */
function nameAsk(host: MachineHost, spec: ComputerSpec): Record<string, string> | undefined {
	const run = spec.labels?.[RUN_LABEL];
	const epoch = spec.labels?.[EPOCH_LABEL];
	const server = spec.labels?.[RUN_SERVER_LABEL];
	const start = spec.labels?.[RUN_START_LABEL];
	return host.facts.labels?.named && typeof run === "string" && typeof epoch === "string"
		? { [RUN_LABEL]: run, [EPOCH_LABEL]: epoch, ...(server === undefined ? {} : { [RUN_SERVER_LABEL]: server }), ...(start === undefined ? {} : { [RUN_START_LABEL]: start }) }
		: undefined;
}

/** The room of a host that keeps its labels packed (facts.labels.packed), or undefined. */
function packedRoom(host: MachineHost): NonNullable<HostFacts["labels"]> | undefined {
	const room = host.facts.labels;
	return room?.packed ? room : undefined;
}

/**
 * A machine as the host read it, with a packed host's labels unpacked. One that holds no packed map has none (not the
 * adapter's), or its stored labels on a host whose machines may carry them as given (facts.labels.packed.unpacked).
 */
function unpacked(host: MachineHost, machine: Machine): Machine {
	const room = packedRoom(host);
	if (room === undefined) return machine;
	return { ...machine, labels: unpackLabels(machine.labels) ?? (room.packed?.unpacked ? machine.labels : {}) };
}

/**
 * The host's listing by labels, bounded by ms: only the machines that carry every one of them, since a vendor's listing
 * may answer more (MachineHost.list). A packed host is asked for PACKED_NAME alone, the name's where one is asked, and
 * its machines' labels unpacked. A listing by name on a host whose machines may also carry their labels as given
 * (facts.labels.packed.unpacked) asks both ways, one after the other within ms together, and answers every machine
 * either finds: across an upgrade one request can make one machine of each form, and convergence must see both. `also`:
 * labels a host that doesn't pack them is asked beside these, which only narrow its search (nameAsk): never required of
 * a machine.
 */
export async function listedBy(host: MachineHost, what: string, labels: Record<string, string>, ms: number, signal?: AbortSignal, also?: Record<string, string>, recovery?: BulkRecoveryFilter): Promise<Result<Machine[]>> {
	const name = labels[NAME_LABEL];
	const room = packedRoom(host);
	const asks = room === undefined ? [{ ...also, ...labels }] : name === undefined ? [{}] : room.packed?.unpacked ? [{ [PACKED_NAME]: name }, labels] : [{ [PACKED_NAME]: name }];
	const until = Date.now() + ms;
	const found = new Map<string, Machine>();
	for (const asked of asks) {
		const listed = await hostCall(host, what, (ctx) => host.list(asked, {
			...ctx, ...(also ? { exactName: true } : {}), ...(recovery ? { recovery } : {}),
		}), Math.max(1, until - Date.now()), signal);
		if (!listed.ok) return listed;
		for (const machine of listed.value) if (!found.has(machine.id)) found.set(machine.id, unpacked(host, machine));
	}
	return ok([...found.values()].filter((machine) => carries(machine, labels)));
}

/** Whether a machine carries every one of these labels. */
const carries = (machine: Pick<Machine, "labels">, labels: Record<string, string>) => Object.entries(labels).every(([key, value]) => machine.labels?.[key] === value);

/**
 * The listing finds, get answers (MachineHost.list): the machines the host's listing by labels names, each read now by
 * readMachine, within requestMs. One the vendor no longer has (not found) is dropped, and so is one whose get carries
 * not every label. A get that fails fails the whole listing. `also`: as listedBy's. `candidate` narrows the reads
 * when a filter names a claim: another run's computer can never match, an agent's may have changed hands.
 */
export async function foundBy(host: MachineHost, what: string, labels: Record<string, string>, { listMs, requestMs }: Pick<HostedTimeouts, "listMs" | "requestMs">, signal?: AbortSignal, also?: Record<string, string>, recovery?: BulkRecoveryFilter, candidate?: (machine: Machine) => boolean): Promise<Result<Machine[]>> {
	const listed = await listedBy(host, what, labels, listMs, signal, also, recovery);
	if (!listed.ok) return listed;
	const machines = candidate ? listed.value.filter(candidate) : listed.value;
	const reads = await Promise.all(machines.map(({ id }) => readMachine(host, id, requestMs, signal)));
	const found: Machine[] = [];
	for (const read of reads) {
		if (!read.ok) return read;
		if (read.value !== undefined && carries(read.value, labels)) found.push(read.value);
	}
	return ok(found);
}

/** What a machine that does not run is, for ComputerError.standing; undefined for one that runs, or that is being
 *  deleted (gone with no why). */
const standingOf = (machine: Machine): ComputerError["standing"] => {
	if (machine.state === "gone") return goingAway(machine) ? undefined : "failed";
	if (machine.state === "stopped") return machine.parked ? "paused" : "stopped";
	return machine.state === "starting" ? "starting" : undefined;
};

/** `failed`, saying what its machine is (ComputerError.standing), where that is known. */
const stood = (failed: Result<never>, standing: ComputerError["standing"], folderOnly = false): Result<never> => (failed.ok || standing === undefined ? failed : { ok: false, error: { ...failed.error, standing, ...(folderOnly ? { folderOnly: true as const } : {}) } });

/** Whether the vendor is deleting `machine`, or has: it reads gone with no why (a failed machine is gone with its why). */
const goingAway = (machine: Machine): boolean => machine.state === "gone" && machine.why === undefined;

/** `failed` with code gone, saying what its `machine` is: one being deleted is a confirmed deletion, which no caller waits
 *  for; any other by standingOf. */
const notRunning = (failed: Result<never>, machine: Machine): Result<never> => (!failed.ok && goingAway(machine) ? { ok: false, error: { ...failed.error, goneReason: "provider_deleted" } } : stood(failed, standingOf(machine)));

/**
 * The host's get of one machine, bounded by ms, a packed host's labels unpacked: a machine the vendor reports as not
 * found is none, never an error.
 */
async function readMachine(host: MachineHost, id: string, ms: number, signal?: AbortSignal): Promise<Result<Machine | undefined>> {
	const read = await hostCall(host, `the read of ${id}`, (ctx) => host.get(id, ctx), ms, signal);
	if (!read.ok) return read.error.code === "not_found" ? ok(undefined) : read;
	return ok(read.value === undefined ? undefined : unpacked(host, read.value));
}

/**
 * connection held by leases: each lease is the connection with a close of its own, which counts once, whether by the
 * lease's close or its client's (the only two closes a connection has); the connection is closed when the last lease open
 * is closed, or at once by the holder's close, and onClosed runs then, once. A lease closed keeps ComputerClient.close's
 * promise on its own client while another lease still holds the bridge: its calls in flight answer gone at once (their
 * signal aborted on the shared client), and its later calls answer gone without reaching the daemon.
 */
function shared(connection: ComputerConnection, onClosed: () => void): Shared {
	let leases = 0;
	let closed: Promise<void> | undefined;
	const close = () => {
		if (closed === undefined) {
			onClosed();
			closed = connection.close();
		}
		return closed;
	};
	return {
		close,
		lease() {
			leases += 1;
			let mine: Promise<void> | undefined;
			// This lease's own end while another lease still holds the bridge: its calls answer gone from it. The last lease's
			// close is the bridge's own, whose client answers its calls in its own words.
			const ended = new AbortController();
			const gone: ComputerError = { code: "gone", message: "the connection was closed" };
			const release = () => {
				if (mine) return mine;
				const last = --leases === 0;
				if (!last) ended.abort();
				return (mine = last ? close() : Promise.resolve());
			};
			const client: ComputerClient = {
				call<M extends DaemonMethod>(method: M, params: DaemonMethods[M]["params"], options?: { signal?: AbortSignal }): Promise<Result<DaemonMethods[M]["result"]>> {
					if (ended.signal.aborted) return Promise.resolve({ ok: false, error: gone });
					const signal = options?.signal ? AbortSignal.any([options.signal, ended.signal]) : ended.signal;
					// Each call listens for the lease's end only while it runs, so a finished call leaves nothing on the lease.
					return new Promise((answer, fail) => {
						const onEnd = () => answer({ ok: false, error: gone });
						ended.signal.addEventListener("abort", onEnd, { once: true });
						const done = () => ended.signal.removeEventListener("abort", onEnd);
						connection.client.call(method, params, { ...options, signal }).then(
							(result) => (done(), answer(result)),
							(error: unknown) => (done(), fail(error)),
						);
					});
				},
				close() {
					void release().catch(() => undefined);
				},
				brought: () => connection.client.brought?.(),
			};
			return { ...connection, client, close: release };
		},
	};
}

/**
 * A connection that says its computer was deleted (the vendor's own API can delete it mid-run). Once its client answers
 * gone (the stream ended or failed), the machine is read once, and that one read answers every call in flight at that
 * moment and every later call. A machine the vendor no longer has, or reads gone with no why (going), makes each of them
 * gone with reason provider_deleted. A machine still there, a failed machine, a failed read, or a caller's abort or
 * close during the read leaves the client's own answer. A call with no answer by its own timeout answers timeout, as the
 * client says; the machine is read beside it, and a deleted one ends the connection, so every call still waiting on the
 * hung transport and every later call answers the confirmed deletion. A connection its caller closed is never read back.
 */
function deletedSaid(host: MachineHost, ref: ComputerRef, label: string, requestMs: number, connection: ComputerConnection): ComputerConnection {
	const { client } = connection;
	const closing = new AbortController();
	let deleted: ComputerError | undefined;
	let ended: Promise<ComputerError | undefined> | undefined;
	let checking: Promise<ComputerError | undefined> | undefined;
	const read = async (): Promise<ComputerError | undefined> => {
		const got = await readMachine(host, ref.id, requestMs, closing.signal);
		// Gone with no why is being deleted; a failed machine (gone with its why) keeps the client's own answer.
		if (got.ok && (got.value === undefined || goingAway(got.value)) && deleted === undefined && !closing.signal.aborted) {
			const how = got.value === undefined ? `${label} no longer has it` : `${label} reads it going`;
			deleted = { code: "gone", goneReason: "provider_deleted", message: `the computer ${ref.name} (${ref.id}) was deleted: ${how}` };
			// Every call still waiting on the transport settles now, with these words, as later ones do.
			void connection.close();
		}
		return deleted;
	};
	const close = () => {
		closing.abort();
		return connection.close();
	};
	return {
		...connection,
		client: {
			async call<M extends DaemonMethod>(method: M, params: DaemonMethods[M]["params"], options?: { signal?: AbortSignal }): Promise<Result<DaemonMethods[M]["result"]>> {
				if (deleted) return { ok: false, error: deleted };
				const answered = await client.call(method, params, options);
				if (answered.ok) return answered;
				if (deleted) return { ok: false, error: deleted };
				if (closing.signal.aborted) return answered;
				if (answered.error.code === "timeout") {
					checking ??= read().finally(() => (checking = undefined));
					return answered;
				}
				if (answered.error.code !== "gone") return answered;
				const found = await untilAborted((ended ??= read()), [options?.signal, closing.signal]);
				return found ? { ok: false, error: found } : answered;
			},
			...(client.takeHolder === undefined ? {} : { takeHolder: (holder: number, options?: { signal?: AbortSignal }) => client.takeHolder!(holder, options) }),
			close() {
				void close();
			},
			brought: () => client.brought?.(),
		},
		close,
	};
}

/**
 * Waits, through waitUntil, until get answers none for a machine after its delete, twice running: the vendor no longer
 * has it. A machine read gone is still going (a vendor still destroying it), so it holds the wait like any other state.
 * A listing may show a deleted machine for a while (MachineHost.list), so it is not read. Pauses double from pollMs to
 * 5 s, bounded by goneMs and the caller's signal; a failed read ends the wait with that error. Shared with the live sweep.
 */
export async function settle(
	host: MachineHost,
	ref: ComputerRef,
	{ requestMs, pollMs, goneMs, signal }: Pick<HostedTimeouts, "requestMs" | "pollMs" | "goneMs"> & { signal?: AbortSignal },
): Promise<Result<void>> {
	const fail = failFor(host.descriptor.id);
	type Read = { failed: Result<never> } | { settled: true } | { last: string };
	let agreed = 0;
	let last = "unread";
	const read = async (readSignal: AbortSignal): Promise<Read> => {
		const got = await readMachine(host, ref.id, requestMs, readSignal);
		if (!got.ok) {
			if (got.error.code === "aborted") return { last };
			return { failed: fail(got.error.code, `release of ${ref.name}: reading it back failed (${got.error.message}); it last read ${last}`) };
		}
		const state = got.value?.state;
		last = state ?? "gone (not found)";
		if (state !== undefined) {
			agreed = 0;
			return { last };
		}
		return ++agreed >= LISTED_ROUNDS ? { settled: true } : { last };
	};
	const waited = await waitUntil(read, (state) => !("last" in state), {
		boundMs: goneMs,
		...(signal ? { signal } : {}),
		minMs: Math.min(pollMs, RELEASE_POLL_MAX_MS),
		maxMs: RELEASE_POLL_MAX_MS,
		what: `${ref.name} to be gone after its delete`,
		describe: (state) => ("last" in state ? `the vendor read it ${state.last}` : "done"),
	});
	if (!waited.ok) return waited;
	return "failed" in waited.value ? waited.value.failed : ok(undefined);
}

/** When the vendor says it made `machine`, in ms; NaN where it says none. */
const madeAt = (machine: Machine): number => (machine.createdAt instanceof Date ? machine.createdAt.getTime() : Number.NaN);
const dated = (machine: Machine): boolean => !Number.isNaN(madeAt(machine));

/**
 * The order #converge keeps by: the oldest first, by createdAt when every machine has one, else by id; ties by id. The
 * same machines give the same order on every instance.
 */
function oldestFirst(machines: Machine[]): (a: Machine, b: Machine) => number {
	const at = madeAt;
	const all = machines.every(dated);
	const byId = (a: Machine, b: Machine) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
	return (a, b) => (all && at(a) !== at(b) ? at(a) - at(b) : byId(a, b));
}

/** What the read-back inside a computer holds it to, beside its spec: its daemon's user and the isolation declared. */
interface Expected {
	user?: string;
	/** The isolation declared for this computer: a GPU computer's own where its GPUs declare one (Modal's gVisor). */
	isolation?: ComputerCapabilities["isolation"];
	gpu?: boolean;
	/** AttachContext.daemonVersion. */
	daemonVersion?: string;
}

/** A start whose bridge carries ready (HostFacts.readyInBridge): ready-stdio's argv, and what a refusal holds and forgets. */
interface BridgeReady {
	argv: readonly string[];
	sha256: string;
	baked: { key: string; image: string };
}

/** The probe's kernel against the isolation declared: gVisor exactly where it says gvisor, never where it says vm. */
function runtimeDrift({ isolation, gpu }: Expected, kernel: string): string[] {
	const gvisor = /gvisor/i.test(kernel);
	if (isolation === "vm" && gvisor) return [`runtime: declared vm, read back gVisor (the kernel reports ${JSON.stringify(kernel)})`];
	if (isolation === "gvisor" && !gvisor) return [`runtime: declared gVisor${gpu ? " (a GPU computer)" : ""}, read back another kernel (${JSON.stringify(kernel)})`];
	return [];
}

function labelProblem(key: string, value: unknown): string | undefined {
	if (typeof value !== "string") return `the label ${key} must be a string`;
	if (key.includes("\0") || value.includes("\0")) return `the label ${JSON.stringify(key)}: a NUL byte cannot be sent to the vendor`;
	if (key === "") return "a label name must be non-empty";
	if (key === COMPUTER_LABEL || key.startsWith(`${COMPUTER_LABEL}.`)) return `the label ${key} is in the provider's own namespace (${COMPUTER_LABEL})`;
	if (key === MOUNT_LABEL) return `the label ${key} is the provider's own: it records a computer's mount`;
	// Labels stored as given (an older server's, a host that doesn't pack) under one of these would read back as a packed map.
	if (isPackedKey(key)) return `the label ${key} is reserved: ${PACKED_NAME} and ${PACKED_NAME}-<n> (${PACKED_NAME}-0, ${PACKED_NAME}-1 and on) hold a computer's packed labels`;
	return undefined;
}

/** "a" or "an" before a vendor's name, by its first letter. */
function a(label: string): string {
	return `${/^[AEIOU]/i.test(label) ? "an" : "a"} ${label}`;
}

/** A spec's network as init's form (networkFormOf): "" for none, and for a network check() refuses. */
function formOf(network: unknown): string {
	try {
		return networkFormOf(network as NetworkSpec);
	} catch {
		return "";
	}
}
