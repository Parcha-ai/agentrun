// The Daytona host: Daytona sandboxes over Daytona's v0 REST API with fetch (no SDK). Daytona's toolbox daemon is the
// sandbox's first process, so computerd is a child: its upload goes through the toolbox's file API, and every command
// (install, init's start, the stdio bridge, an Archil computer's root steps) is a session command, its output read from
// the command's log stream and its stdin sent as the command's input. With connect dial, create starts agentrun-dial
// itself in a toolbox session (README, Daytona on dial). The rest of the computer is the shared machine-host adapter's
// (./hosted/provider.ts). Every Daytona fact used here is cited in the README's Daytona section.
import { createHash, randomBytes } from "node:crypto";
import { daytonaBake, daytonaImageBuild, daytonaImageHeld } from "./daytona-bake.js";
import { connectOf, kindRefusal, mountsOf } from "./descriptor.js";
import { DAYTONA, DAYTONA_DEFAULT_SNAPSHOT, DAYTONA_GPU, DAYTONA_GPU_REGION, DAYTONA_GPU_SNAPSHOT, type DaytonaGpuSnapshot, daytonaGpuImages, daytonaGpuSnapshot } from "./descriptors/daytona.js";
import { COMPUTER_LABEL } from "./drift.js";
import { type HostCall, type HostDescriptor, HostError, type HostFacts, type Machine, type MachineBake, type MachineHost, type MachineProcess, type MachineRequest } from "./host.js";
import { type ExecPieces, type FramedEvent, framedExec } from "./hosted/framed-exec.js";
import { HostedProvider, type HostedOptions, type HostedTimeouts, timeoutsOf } from "./hosted/provider.js";
import { boundOf, orThrow, readAvailability, seconds, pause as sleep, words } from "./hosted/process.js";
import { allPages, httpsBase, jsonOf, type Rest, rest } from "./hosted/rest.js";
import { MAX_DOWNLOAD_BYTES } from "./hosted/download.js";
import type { ProviderNote } from "./mount-archil.js";
import { dialLaunch, shellLine } from "./hosted/scripts.js";
import { dateOf, isWhole, sizeRefusals } from "./hosted/values.js";
import { MAX_LINE_BYTES } from "./protocol.js";
import { type AvailabilityContext, type AvailabilityRow, type ComputerResources, type ComputerSpec, checkGpu, type PortOpen, type Refusal } from "./provider.js";
import { type ComputerError, type ComputerErrorCode, ok, type Result, vendorFail } from "./result.js";

/** The parts of a WebSocket the host uses: Node's global WebSocket, or a stand-in in tests. */
export interface WebSocketLike {
	binaryType: string;
	addEventListener(type: "open" | "message" | "close" | "error", listener: (event: { data?: unknown; code?: number; message?: string }) => void): void;
	close(code?: number): void;
}

export type WebSocketFactory = (url: string, init: { headers: Record<string, string>; protocols: string[] }) => WebSocketLike;

/** The adapter's bounds, and Daytona's own: the first pause before a retried request (each next one doubles). */
export type DaytonaTimeouts = HostedTimeouts & { retryMs: number };

/**
 * The Daytona provider's options: the key and Daytona's own settings, then the shared adapter's (HostedOptions), kind
 * among them: a desktop on connect dial alone (kindRefusal; the why is PROVIDERS.md's Daytona bullet).
 */
export interface DaytonaProviderOptions extends Omit<HostedOptions, "desktop" | "maxLifetimeMs" | "timeouts"> {
	/** The Daytona API key. The caller passes it; this provider never reads the environment and never puts it in a computer. */
	apiKey: string;
	/** The organization that owns this key. A live GPU check can also read it from the key itself. */
	organizationId?: string;
	/** Default https://app.daytona.io/api. */
	apiUrl?: string;
	/** Go's name for the sandboxes' architecture, which hello must report. Default amd64. */
	arch?: "amd64" | "arm64";
	/** The class the snapshots this provider is given make: container (default) or linux-vm. */
	sandboxClass?: "container" | "linux-vm";
	/** The Daytona target (region); default the organization's. */
	target?: string;
	/**
	 * The operator's Archil egress relay, `<IPv4 gateway>:<mount lane>:<data lane>` (HostedOptions.archilEgress, checked
	 * as the adapter checks it): for a self-hosted Daytona target whose sandboxes reach Archil only through it. With it,
	 * this provider takes an Archil mount (DAYTONA.mountsWith); without it, check() refuses one in DAYTONA_NO_ARCHIL's
	 * words, since Archil's client hangs on Daytona's hosted cloud. Set it only for such a target.
	 */
	archilEgress?: string;
	/**
	 * The operator's attach relay, `<IPv4 relay>:<port>` (HostedOptions.attachEgress, attachEgressOf): for a self-hosted
	 * Daytona target whose runners drop every sandbox connection outside an allow list that the public address is not on.
	 * A machine that dials (connect dial, and every desktop) fetches the daemon and opens its attach socket through it,
	 * with TLS end to end to the public host. Unset, it dials the public host; a machine on exec never reads it.
	 */
	attachEgress?: string;
	/**
	 * The operator's public egress, `<IPv4>:<port>` (HostedOptions.publicEgress, publicEgressOf): for a self-hosted
	 * Daytona target whose runners drop every sandbox connection outside an allow list, with a gate on it that admits by
	 * the TLS server name. A computer with a network (open, or a list) has its egress proxy send every tunnel to port 443
	 * that passed its checks there, the program's bytes unchanged, when its ClientHello names the host the checks passed
	 * (else the tunnel is closed); plain HTTP and other ports dial the checked address.
	 * Unset, every connection dials the address it was checked at.
	 */
	publicEgress?: string;
	/**
	 * How long the check after a create looks for a new sandbox in Daytona's label listing, in ms (timeouts.listedMs;
	 * serve's DAYTONA_LISTED_MS): a whole number above 0, as a number or its digits. Create never waits for it. Daytona's
	 * `GET /sandbox` is eventually consistent (an index, not the database), so a sandbox still unlisted then is read by
	 * its id and kept when it reads started. Unset, the adapter's 15 s; timeouts.listedMs, when given, wins.
	 */
	listedMs?: number | string;
	/**
	 * The warm pool kept on the current baked image (serve's DAYTONA_WARM_POOL): that many sandboxes of the bake's
	 * snapshot Daytona keeps started in the target, so a create of it is handed one at once (POST /sandbox 62-118 ms on
	 * our account, 12-03, against about 1 s cold). A whole number, 0 or more, as a number or its digits; 0 or unset
	 * (default) is no pool and no pool call. Above 0 it needs the target: Daytona serves only a create that names the
	 * pool's target. Only ever a pool on the bake's own snapshot, made once the bake is active and deleted before it
	 * (./daytona-bake.ts); a pool left when the option goes back to 0 is the operator's to delete. Each pooled sandbox
	 * is billed as a running one.
	 */
	warmPool?: number | string;
	/**
	 * The snapshot GPU computers are made from: one of ours, box/Dockerfile built with a GPU (box/build-daytona.py --gpu
	 * H100 prints its name, agentrun-archil-gpu-h100-<hash>), whose user is root; its GPU is the one its name says.
	 * Default Daytona's own daytona-gpu. Either way a GPU computer takes no mount: Daytona's GPU host gives no /dev/fuse.
	 */
	gpuSnapshot?: string;
	/**
	 * Daytona's autoStopInterval: minutes without outside activity after which Daytona stops the sandbox, whatever runs in
	 * it; 0 (default) is never. A whole number, 0 or more.
	 */
	autoStopMinutes?: number;
	/**
	 * Daytona's autoDeleteInterval: minutes a sandbox may stay stopped before Daytona deletes it; 0 deletes it as soon as it
	 * stops, so a stopped computer is never kept. A whole number, 0 or more; unset, Daytona never deletes a stopped one
	 * (-1 is sent) and the TTL ends it.
	 */
	autoDeleteMinutes?: number;
	/**
	 * exec (default): the daemon goes in through the toolbox's file API and each connection is a session command. dial:
	 * the sandbox gets the boot env as its env but AGENTRUN_ATTACH_URL, and create starts agentrun-dial with the URL in a
	 * session command of its own; the machine dials the server (options.dial), which every connection goes over. No
	 * Archil mount and no GPU on dial.
	 */
	connect?: "exec" | "dial";
	/** For tests: every request goes through it. Default the global fetch. */
	fetch?: typeof fetch;
	/** For tests: every log stream opens through it. Default Node's global WebSocket. */
	webSocket?: WebSocketFactory;
	/**
	 * For tests: the pause before a request is tried again, given its ms and the call's signal, and between two reads of a
	 * command's exit code. Default a timer.
	 */
	pause?: (ms: number, signal?: AbortSignal) => Promise<void>;
	timeouts?: Partial<DaytonaTimeouts>;
}

/** What Daytona reports of a sandbox, as far as this provider reads it (api.json Sandbox and SandboxListItem). */
interface Sandbox {
	id: string;
	state?: string;
	desiredState?: string;
	errorReason?: string;
	labels?: Record<string, string>;
	gpu?: number;
	/** The GPU type Daytona assigned (its GpuType enum), when the sandbox has GPUs. */
	gpuType?: string;
	/** The sandbox's CPUs, memory and disk as Daytona gave them (its Sandbox: memory and disk in GiB), which it bills by. */
	cpu?: number;
	memory?: number;
	disk?: number;
	autoDestroyAt?: string;
	/** When Daytona made the sandbox, by its clock: the adapter keeps the oldest of two machines one request made. */
	createdAt?: string;
	toolboxProxyUrl?: string;
}

/** options.listedMs as a whole number of ms above 0 (a number, or its digits as DAYTONA_LISTED_MS gives them), or undefined when unset. */
function listedMsOf(value: unknown): number | undefined {
	if (value === undefined || value === "") return undefined;
	const ms = typeof value === "string" && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
	if (!isWhole(ms) || ms <= 0) throw new Error(`listedMs (DAYTONA_LISTED_MS) is a whole number of ms above 0, not ${JSON.stringify(value)}`);
	return ms;
}

/** options.warmPool as a whole number, 0 or more (a number, or its digits as DAYTONA_WARM_POOL gives them); unset or "" is 0. */
function warmPoolOf(value: unknown, target: string | undefined): number {
	if (value === undefined || value === "") return 0;
	const size = typeof value === "string" && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
	if (!isWhole(size) || size < 0) throw new Error(`warmPool (DAYTONA_WARM_POOL) is a whole number, 0 or more, not ${JSON.stringify(value)}`);
	if (size > 0 && (target === undefined || target === "")) throw new Error(`warmPool (DAYTONA_WARM_POOL) needs a target (DAYTONA_TARGET): Daytona hands a pool's sandbox only to a create that names the pool's target`);
	return size;
}

/** A positive finite figure of Daytona's answer, else undefined (absent, zero or not a number: never guessed). */
const given = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined);

/** What Daytona says a sandbox was given (Machine.resources): its CPUs, its memory (GiB, as MB), its disk (GiB) and its
 *  GPUs (count and type), each where its answer says it; none where it says nothing. */
function resourcesOf(sb: Pick<Sandbox, "cpu" | "memory" | "disk" | "gpu" | "gpuType">): { resources?: ComputerResources } {
	const [cpus, memory, disk, gpus] = [given(sb.cpu), given(sb.memory), given(sb.disk), given(sb.gpu)];
	const resources: ComputerResources = {
		...(cpus === undefined ? {} : { cpus }),
		...(memory === undefined ? {} : { memoryMb: memory * 1024 }),
		...(disk === undefined ? {} : { diskGb: disk }),
		...(gpus !== undefined && typeof sb.gpuType === "string" && sb.gpuType !== "" ? { gpu: { type: sb.gpuType, count: gpus } } : {}),
	};
	return Object.keys(resources).length > 0 ? { resources } : {};
}

/**
 * A DaytonaProvider from its options alone; it reads no environment, so the key, the API URL (default Daytona's own) and
 * the target are the caller's: serve passes its DAYTONA_API_KEY, DAYTONA_API_URL and DAYTONA_TARGET, the conformance
 * module the settings it reads. Throws in words when an option is missing or wrong, never echoing the key.
 */
export function create(options: DaytonaProviderOptions): DaytonaProvider {
	return new DaytonaProvider(options);
}

/** The conformance CLI's module for Daytona: the run's idle stop and auto-delete, its snapshot, notes and drifted twin. */
export const conformance = () => import("./conformance/daytona.js");

const DEFAULT_API_URL = "https://app.daytona.io/api";
/** autoDeleteInterval when autoDeleteMinutes is unset: negative is disabled. */
const NO_AUTO_DELETE = -1;
const DEFAULT_RETRY_MS = 500;
const RETRY_ATTEMPTS = 3;
const DELETE_ATTEMPTS = 4;
/** How long a command's log stream may trail its exit code before the host stops reading it. */
const LOG_GRACE_MS = 5_000;
/** How many lines of a log stream's queue are read before they may be let go (#events). */
const COMPACT_AT = 1_024;
/** The first pause before an exit code the session's listing did not show yet is read again; each next one doubles. */
const EXIT_POLL_MS = 20;
const MAX_PAGES = 1000;
const MAX_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
/** The toolbox's port, on every interface of the sandbox (daytonaio/daytona@b5a5d9e7 apps/daemon/pkg/toolbox/config/config.go:6). */
const TOOLBOX_PORT = 2280;
const QUOTA = /quota|capacity|limit exceeded|too many/i;
const STARTING = new Set(["creating", "restoring", "starting", "pending_build", "building_snapshot", "pulling_snapshot", "resizing", "snapshotting", "forking", "resuming", "unknown"]);
const GONE = new Set(["destroyed", "destroying"]);
const FAILED = new Set(["error", "build_failed"]);
const OUT = Buffer.from([1, 1, 1]);
const ERR = Buffer.from([2, 2, 2]);
/** A line the client wrote, echoed back: a request or a notification is never a daemon's reply. */
const ECHO = /^\{"jsonrpc":"2\.0",("id":\d+,)?"method":/;
/**
 * The toolbox session a dial sandbox's agentrun-dial runs in, its one command: dialLog reads its log by this id. A
 * second start (redial) runs in a session of its own, this name with -2.
 */
const DIAL_SESSION = "agentrun-dial";

const decoder = new TextDecoder();

/**
 * Why a dial computer takes no GPU: check() refuses one in these words, and capabilities() declares none on dial.
 * daytona-gpu is Daytona's own image, with no agentrun-dial; our GPU snapshot holds it, but Daytona runs a GPU sandbox
 * unprivileged (apps/runner/pkg/docker/container_configs.go:205), and no dial has run there.
 */
const DIAL_NO_GPU = `a Daytona computer that dials this server takes no GPU: ${DAYTONA_GPU_SNAPSHOT} holds no agentrun-dial, and a box/Dockerfile GPU snapshot's dial on Daytona's GPU host, which runs it unprivileged, is not proven; a server whose Daytona connect is exec makes GPU computers`;

/** Why a dial computer is never made from Daytona's default snapshot: it holds no agentrun-dial, so it would never dial. */
const DIAL_NO_DEFAULT = `a Daytona computer that dials this server starts from a snapshot of box/Dockerfile, which holds agentrun-dial (box/build-daytona.py prints its name, agentrun-box-<recipe hash>); Daytona's default snapshot has none, so it would never dial`;

/**
 * A sandbox's state as the adapter reads a machine's: failed, destroying and asked to destroy are gone (none of them
 * starts again); stopping and pausing are stopped. A destroyed one get and list leave out, and the wait after a delete
 * waits for that.
 */
function stateOf(sb: Sandbox): Machine["state"] {
	const state = sb.state ?? "";
	if (GONE.has(state) || sb.desiredState === "destroyed" || FAILED.has(state)) return "gone";
	if (state === "started") return "running";
	return STARTING.has(state) ? "starting" : "stopped";
}

/** Daytona's own words for a refusal about quota or capacity; every other status is the shared table's. */
const explain = ({ status, text }: { status: number; text: string }): { code?: ComputerErrorCode } => ((status === 400 || status === 403 || status === 429 || status === 507) && QUOTA.test(text) ? { code: "limit" } : {});

/**
 * Whether an answer is Daytona's own 500: its error body ({"statusCode":500,...}), which its proxy, its runner and the
 * toolbox each answer for an error set before the request is passed on, or one the toolbox's route returned. The
 * toolbox's input route (daytonaio/daytona@b5a5d9e7 apps/daemon/pkg/session/input.go) answers 500 when it could not
 * open the command's input pipe (nothing written) or the write failed (the pipe's reader is gone: the command reads no
 * more); a request passed on that then fails is 502 with no body (libs/common-go/pkg/proxy/proxy.go, ErrorHandler).
 */
function internalRefusal(status: number, bytes: Uint8Array): boolean {
	return status === 500 && (jsonOf(bytes) as { statusCode?: unknown } | null)?.statusCode === 500;
}

/** The headers of every call to Daytona's REST API and of every log stream; split output keeps a session's stdout and stderr apart. */
const headersOf = (key: string): Record<string, string> => ({ Authorization: `Bearer ${key}`, "X-Daytona-Source": "agentrun-computer", "X-Daytona-Split-Output": "true" });

/** A sandbox's URL on the control plane, by id or name, and the sandboxes' own with neither. */
const sandboxUrl = (api: Rest, idOrName = "", tail = ""): string => api.url(`/sandbox${idOrName === "" ? "" : `/${encodeURIComponent(idOrName)}`}${tail}`);

/** Daytona's words for a create that made its sandbox and could not start it (its 400): one in error is left behind. */
const STARTED_FAILED = /Sandbox failed to start/i;

/** A sandbox by id or name; undefined when Daytona has none. */
async function sandboxOf(api: Rest, idOrName: string, signal?: AbortSignal): Promise<Result<Sandbox | undefined>> {
	const found = await api.json("GET", sandboxUrl(api, idOrName), { retry: true }, signal);
	if (!found.ok) return found.error.code === "not_found" ? ok(undefined) : found;
	const sb = found.value as Sandbox | null;
	return typeof sb?.id === "string" ? ok(sb) : vendorFail("daytona", `GET /sandbox/${idOrName}: no sandbox in the answer`);
}

/** Daytona's sandboxes as a MachineHost (./host.ts). */
class DaytonaHost implements MachineHost {
	/**
	 * Daytona's descriptor, the registry's, as the constructor gives it with the mounts of the keys this provider was made
	 * with (mountsOf): an Archil mount with an Archil egress, none without.
	 */
	readonly descriptor: HostDescriptor = DAYTONA;
	readonly facts: HostFacts;
	/** connect exec alone: a dial host has none of them (HostFacts.connect). */
	readonly exec?: MachineHost["exec"];
	readonly upload?: MachineHost["upload"];
	readonly download?: MachineHost["download"];
	/** connect exec alone: a whole command with no input, one process/execute (#run). */
	readonly run?: MachineHost["run"];
	/** connect dial alone: agentrun-dial's session command's log, its exit, and its second start. */
	readonly dialLog?: MachineHost["dialLog"];
	readonly dialExit?: MachineHost["dialExit"];
	readonly redial?: MachineHost["redial"];
	/** connect exec alone: Daytona builds the image a computer starts from, the daemon in it, and keeps its warm pool. */
	readonly bake?: MachineBake;
	/** connect exec alone: a caller's image Daytona builds from a spec, as a snapshot (MachineHost.buildImage). */
	readonly buildImage?: MachineHost["buildImage"];
	/** With buildImage: whether the snapshot it built is still Daytona's (MachineHost.hasImage). */
	readonly hasImage?: MachineHost["hasImage"];
	/**
	 * The session and command that run agentrun-dial, by sandbox id, from its create or its second start, and the attach
	 * URL its line sets: what dialLog and dialExit read, and redial starts again. Let go of at its delete.
	 */
	readonly #dials = new Map<string, { session: string; command: string; attach: string; starts: number }>();
	/** Daytona's REST API: the control plane, and the toolbox of each sandbox. */
	readonly #rest: Rest;
	readonly #headers: Record<string, string>;
	readonly #webSocket: WebSocketFactory;
	readonly #target: string | undefined;
	/** The snapshot its GPU computers are made from, and their GPU. */
	readonly #gpu: DaytonaGpuSnapshot;
	readonly #autoStop: number;
	readonly #autoDelete: number;
	readonly #pollMs: number;
	/** The pause between two reads of a command's exit code (DaytonaProviderOptions.pause). */
	readonly #pause: (ms: number) => Promise<void>;
	/** Each sandbox's toolbox URL, by id, once read: let go of at its delete. */
	readonly #toolboxes = new Map<string, string>();
	/**
	 * Each sandbox's session removals still out, by id: a command that exited answers before its session's DELETE does,
	 * and the sandbox's own delete waits for them, so the two never race.
	 */
	readonly #removing = new Map<string, Set<Promise<void>>>();
	/** Told a session's removal that failed (HostedOptions.onNote): no failure of the command, never dropped. */
	readonly #onNote: ProviderNote | undefined;

	constructor(options: { descriptor: HostDescriptor; rest: Rest; headers: Record<string, string>; webSocket: WebSocketFactory; arch: "amd64" | "arm64"; sandboxClass: "container" | "linux-vm"; target?: string; gpu: DaytonaGpuSnapshot; autoStop: number; autoDelete: number; pollMs: number; pause: (ms: number) => Promise<void>; connect: "exec" | "dial"; onNote: ProviderNote | undefined; warmPool: number; scope: string; fetch: typeof globalThis.fetch }) {
		this.descriptor = options.descriptor;
		this.#rest = options.rest;
		this.#headers = options.headers;
		this.#webSocket = options.webSocket;
		this.#target = options.target;
		this.#gpu = options.gpu;
		this.#autoStop = options.autoStop;
		this.#autoDelete = options.autoDelete;
		this.#pollMs = options.pollMs;
		this.#pause = options.pause;
		this.#onNote = options.onNote;
		// daemon child: Daytona's toolbox daemon is the sandbox's first process, and init a command started through it.
		// maxLifetimeMs is the 30 days check() has always given; Daytona's TTL is in whole minutes and documents no cap of
		// its own. The toolbox listens on 2280 on every interface and runs commands for whoever reaches it, so init starts
		// with --own-network, and network none is all a computer takes. Its D-Bus session bus in /tmp (/tmp/dbus-*), which
		// no network namespace cuts, is closed to the tool user before init starts, as on every child host. On dial init is
		// agentrun-dial's child, and agentrun-dial a session command create starts through the toolbox: still a child.
		this.facts = {
			daemon: "child",
			isolation: options.sandboxClass === "linux-vm" ? "vm" : "container",
			lifetime: "vendor",
			maxLifetimeMs: MAX_LIFETIME_MS,
			arch: options.arch,
			vendorAgentPorts: [TOOLBOX_PORT],
			// A snapshot of box/Dockerfile has xfwm4 (box/install.sh's desktop step), for a desktop (connect dial alone).
			// computerd starts it as root makes its network namespace: the tool user can make none here (Sysbox, with
			// kernel.apparmor_restrict_unprivileged_userns=1, measured 11-19).
			windowManager: true,
			// A sandbox name Daytona holds is refused 409 (create's named call: exists), so on exec no create lists first and
			// the convergence reads run beside the start. A dial machine's token and socket go by the name: it lists first.
			...(options.connect === "dial" ? { connect: options.connect } : { uniqueNames: true as const }),
			// A session command is a session, a command and a log stream: ready runs in the bridge's own, so a built image's
			// start is one command (ready && stdio), not a process/execute and then the bridge.
			...(options.connect === "exec" ? { readyInBridge: true as const } : {}),
			startsInSeconds: true,
		};
		if (options.connect === "exec") {
			this.exec = (id, argv, ctx) => this.#exec(id, argv, ctx);
			this.upload = (id, path, bytes, ctx) => this.#upload(id, path, bytes, ctx);
			this.download = (id, path, ctx, maxBytes) => this.#download(id, path, ctx, maxBytes);
			this.run = (id, argv, ctx) => this.#run(id, argv, ctx);
			// An image Daytona builds with the daemon in it (./daytona-bake.ts), and the warm pool on it: exec alone, as a dial
			// machine's start is agentrun-dial's session command.
			this.bake = daytonaBake({ rest: this.#rest, fetch: options.fetch, scope: options.scope, ...(options.target === undefined ? {} : { target: options.target }), pause: options.pause, warmPool: options.warmPool, onNote: options.onNote });
			// A caller's image built from a spec: a snapshot named by its digest (./daytona-bake.ts daytonaImageBuild).
			this.buildImage = daytonaImageBuild({ rest: this.#rest, ...(options.target === undefined ? {} : { target: options.target }), pause: options.pause });
			this.hasImage = daytonaImageHeld({ rest: this.#rest, pause: options.pause });
		} else {
			this.dialLog = (id, ctx) => this.#dialLog(id, ctx);
			this.dialExit = (id, ctx) => this.#dialExit(id, ctx);
			this.redial = (id, ctx) => this.#redial(id, ctx);
		}
	}

	/**
	 * A snapshot name has no control characters, and its size is the snapshot's; a GPU computer is made from the
	 * provider's GPU snapshot, which a spec names, or Daytona's default, never another. No call.
	 */
	check(given: Partial<ComputerSpec>): Refusal[] {
		const { image } = given;
		const refusals = sizeRefusals(given, "a Daytona computer", "snapshot");
		if (typeof image === "string" && image !== "" && image.trim() === "") refusals.push({ field: "image", message: `an image is the id or name of a Daytona snapshot, or "${DAYTONA_DEFAULT_SNAPSHOT}" for Daytona's default snapshot` });
		else if (typeof image === "string" && /[\x01-\x1f]/.test(image)) refusals.push({ field: "image", message: "a snapshot name has no control characters" });
		if (given.gpu !== undefined && this.facts.connect === "dial") return [...refusals, { field: "gpu", message: DIAL_NO_GPU }];
		if (image === DAYTONA_DEFAULT_SNAPSHOT && this.facts.connect === "dial") refusals.push({ field: "image", message: DIAL_NO_DEFAULT });
		const gpuSnapshot = this.#gpu.snapshot;
		// The images a GPU computer starts from: the ones the descriptor declares for it (daytonaGpuImages), the router's too.
		const offered = { gpu: { ...DAYTONA_GPU, types: [this.#gpu.type], max: this.#gpu.count, images: daytonaGpuImages(gpuSnapshot) } };
		if (given.gpu !== undefined && checkGpu(given.gpu, offered, given.mount).length === 0 && typeof image === "string" && !offered.gpu.images.includes(image)) {
			refusals.push({
				field: "image",
				message: `a Daytona GPU computer here is made from the GPU snapshot ${gpuSnapshot} alone, not ${JSON.stringify(image)}: give "${gpuSnapshot}" or "${DAYTONA_DEFAULT_SNAPSHOT}"; no other snapshot is proven to give a GPU computer`,
			});
		}
		return refusals;
	}

	/** A sandbox as the adapter reads a machine: its state, labels, start, end, and Daytona's words for a failure. */
	#machineOf(sb: Sandbox): Machine {
		const endsAt = dateOf(sb.autoDestroyAt);
		const made = dateOf(sb.createdAt);
		return {
			id: sb.id,
			labels: { ...(sb.labels ?? {}) },
			state: stateOf(sb),
			// A failed one asked to be destroyed is still failed: its delete is asked again.
			...(!FAILED.has(sb.state ?? "") && stateOf(sb) === "gone" ? { deleting: true as const } : {}),
			...(made ? { createdAt: made } : {}),
			...(endsAt ? { endsAt } : {}),
			...resourcesOf(sb),
			// A failed sandbox always carries a why, Daytona's or ours, so create stops on it as vendor, never as gone.
			...(typeof sb.errorReason === "string" && sb.errorReason !== "" ? { why: sb.errorReason } : FAILED.has(sb.state ?? "") ? { why: `Daytona reads the sandbox ${sb.state}, with no reason given` } : {}),
		};
	}

	/**
	 * POST /sandbox: its native name and labels, the lifetime as a TTL in whole minutes, the idle stop and auto-delete,
	 * no public port, and network none (block-all) unless the adapter asks egress (a network open or a list, or an Archil
	 * computer's root, which reaches Archil through the operator's relay). A GPU computer is made from the GPU snapshot in region earth, ephemeral (its stop deletes it). Never cancelled: the adapter
	 * races it, and deletes by name one whose answer never comes. A name Daytona already holds (409) made nothing: exists,
	 * and the adapter adopts the sandbox the name lists, as a retry does. req.backstopAt is left: the TTL is Daytona's own
	 * timer at the deadline (lifetime "vendor"), and autoDeleteInterval counts from a stop, not from create. A dial
	 * machine's boot env but AGENTRUN_ATTACH_URL is the sandbox's env, which every session command inherits, and create
	 * then starts agentrun-dial within ctx.timeoutMs (#startDial; README, Daytona on dial).
	 */
	async create(req: MachineRequest, ctx: HostCall): Promise<{ id: string; machine: Machine }> {
		const until = Date.now() + ctx.timeoutMs;
		const gpu = req.gpu !== undefined;
		const { AGENTRUN_ATTACH_URL: attach, ...boot } = req.boot?.env ?? {};
		const body = {
			name: req.name,
			// "default" sends no snapshot, and Daytona makes the sandbox from its default snapshot.
			...(gpu ? { snapshot: this.#gpu.snapshot } : req.image === DAYTONA_DEFAULT_SNAPSHOT ? {} : { snapshot: req.image }),
			labels: { ...req.labels },
			// A dial machine's agentrun-dial reads its boot env; on exec it is empty, so a warm pool may serve the create
			// (Daytona hands a pool's sandbox only to a create with no env).
			env: { ...boot },
			public: false,
			// A GPU sandbox runs in region earth alone, whatever the provider's target.
			...(gpu ? { target: DAYTONA_GPU_REGION } : this.#target === undefined ? {} : { target: this.#target }),
			ttlMinutes: Math.max(1, Math.ceil(req.lifetimeMs / 60_000)),
			autoStopInterval: this.#autoStop,
			// A GPU sandbox's stop deletes it (no pause, no snapshot): autoDeleteInterval 0 is Daytona's ephemeral (its SDK's
			// ephemeral sets it; CreateSandbox has no ephemeral field).
			autoDeleteInterval: gpu ? 0 : this.#autoDelete,
			networkBlockAll: !req.egress,
			// No resource field (cpu, gpu, gpuType, memory, disk): a snapshot carries its own, and Daytona refuses a create that
			// names a snapshot and sends any (400 "Cannot specify Sandbox resources when using a snapshot"). A GPU computer's
			// GPU is the snapshot's, held by the adapter's GPU label.
		};
		const posted = await this.#rest.json("POST", sandboxUrl(this.#rest), { json: body, timeoutMs: ctx.timeoutMs, named: true });
		if (!posted.ok && STARTED_FAILED.test(posted.error.message)) {
			// Daytona made the sandbox and it failed to start: it stays, in error, holding what it names (a volume it mounts
			// can't be deleted), and reads as gone (stateOf), so no sweep finds it. Deleted here, by name.
			const removed = await this.#rest.call("DELETE", sandboxUrl(this.#rest, req.name), { retry: true, timeoutMs: ctx.timeoutMs });
			throw new HostError("vendor", `${posted.error.message}${removed.ok ? "" : `; deleting the sandbox it left in error failed: ${removed.error.message}`}`);
		}
		const sb = orThrow(posted) as Sandbox | null;
		const id = sb?.id;
		if (typeof id !== "string" || id === "") throw new Error("POST /sandbox: no sandbox id in the answer");
		// The answer is the sandbox whole: its toolbox's URL is kept, so the first command reads no sandbox first.
		// One that is not https is left for #toolbox to refuse, on the first command.
		const proxy = (sb as Sandbox).toolboxProxyUrl;
		if (typeof proxy === "string" && proxy.startsWith("https://")) this.#toolboxes.set(id, `${httpsBase(proxy, `the toolbox URL Daytona gave for ${id}`)}/${encodeURIComponent(id)}`);
		if (req.boot !== undefined) await this.#startDial(sb as Sandbox, attach ?? "", until, ctx.timeoutMs);
		return { id, machine: this.#machineOf(sb as Sandbox) };
	}

	/**
	 * A dial sandbox's agentrun-dial, started once the sandbox reads started (by `until`, ms after create began): one
	 * toolbox session of its own (DIAL_SESSION), its one command async: dialLaunch's line, as root (the toolbox runs
	 * session commands as root), AGENTRUN_ATTACH_URL a quoted assignment on it. The token is never on it: it stays in the
	 * sandbox's env, which the command inherits. The session and the command's id are kept, so its log is the dial's last
	 * words (dialLog). A sandbox gone as a machine reads (stateOf: failed, destroying or asked to destroy), or a session or
	 * command Daytona refuses, throws vendor in Daytona's words, and one not started by `until` throws timeout: either is
	 * a create that made a machine to the adapter, which deletes it by its name.
	 */
	async #startDial(posted: Sandbox, attach: string, until: number, timeoutMs: number): Promise<void> {
		const { id } = posted;
		let sb: Sandbox = posted;
		for (let state = stateOf(sb); state !== "running"; state = stateOf(sb)) {
			if (state === "gone") throw new HostError("vendor", `Daytona reads the sandbox ${id} ${sb.state}${sb.desiredState === "destroyed" ? ", to be destroyed" : ""}, so agentrun-dial was not started: ${sb.errorReason || "no reason given"}`);
			if (Date.now() + this.#pollMs >= until) throw new HostError("timeout", `the sandbox ${id} did not read started within ${seconds(timeoutMs)} (it reads ${sb.state ?? "no state"}), so agentrun-dial was not started`);
			await sleep(this.#pollMs);
			const read = await sandboxOf(this.#rest, id);
			if (!read.ok) throw new HostError("vendor", `reading the sandbox ${id} while it starts failed: ${read.error.message}`);
			if (read.value === undefined) throw new HostError("vendor", `Daytona no longer has the sandbox ${id}, so agentrun-dial was not started`);
			sb = read.value;
		}
		try {
			const toolbox = await this.#toolbox(id);
			const { commandId } = await this.#runAsync(toolbox, id, DIAL_SESSION, dialLaunch({ rootOnly: this.facts.rootOnly, attach }), Math.max(1, until - Date.now()));
			this.#dials.set(id, { session: DIAL_SESSION, command: commandId, attach, starts: 1 });
		} catch (error) {
			throw new HostError("vendor", `starting agentrun-dial in ${id} failed: ${words(error)}`);
		}
	}

	/**
	 * What agentrun-dial wrote: one read of the log of the command create started. The toolbox answers a client that names
	 * no SDK version with the log as written, each write behind its stream's prefix (README, Daytona on dial), and the
	 * prefixes are dropped. undefined when this host started no agentrun-dial there.
	 */
	async #dialLog(id: string, ctx: HostCall): Promise<string | undefined> {
		const dial = this.#dials.get(id);
		if (dial === undefined) return undefined;
		const session = `${await this.#toolbox(id, ctx.signal)}/process/session/${dial.session}`;
		const logs = orThrow(await this.#rest.call("GET", `${session}/command/${encodeURIComponent(dial.command)}/logs`, { retry: true, timeoutMs: ctx.timeoutMs }, ctx.signal));
		return decoder.decode(logs.bytes).replaceAll(OUT.toString("latin1"), "").replaceAll(ERR.toString("latin1"), "");
	}

	/**
	 * agentrun-dial's exit code: one read of its session, whose command of the id its start returned carries exitCode
	 * once it has exited (as the exec path reads a command's exit). undefined while it runs, and where this host started
	 * no agentrun-dial.
	 */
	async #dialExit(id: string, ctx: HostCall): Promise<number | undefined> {
		const dial = this.#dials.get(id);
		if (dial === undefined) return undefined;
		const read = orThrow(await this.#rest.json("GET", `${await this.#toolbox(id, ctx.signal)}/process/session/${dial.session}`, { retry: true, timeoutMs: ctx.timeoutMs }, ctx.signal));
		const found = ((read as { commands?: Array<{ id?: unknown; exitCode?: unknown }> } | null)?.commands ?? []).find((one) => one.id === dial.command);
		return typeof found?.exitCode === "number" ? found.exitCode : undefined;
	}

	/**
	 * agentrun-dial started once more, as create started it (dialLaunch's line, the same attach URL; the token is the
	 * sandbox's env still), in a session of its own: dialLog and dialExit read that one from then. A sandbox this host
	 * started no agentrun-dial in is refused.
	 */
	async #redial(id: string, ctx: HostCall): Promise<void> {
		const dial = this.#dials.get(id);
		if (dial === undefined) throw new HostError("not_found", `no agentrun-dial was started in the sandbox ${id}, so it is not started again`);
		const session = `${DIAL_SESSION}-${dial.starts + 1}`;
		const { commandId } = await this.#runAsync(await this.#toolbox(id, ctx.signal), id, session, dialLaunch({ rootOnly: this.facts.rootOnly, attach: dial.attach }), ctx.timeoutMs, ctx.signal);
		this.#dials.set(id, { ...dial, session, command: commandId, starts: dial.starts + 1 });
	}

	/** GET /sandbox/{id}; one Daytona answers 404 for, or reads destroyed, is none. */
	async get(id: string, ctx: HostCall): Promise<Machine | undefined> {
		const found = orThrow(await sandboxOf(this.#rest, id, ctx.signal));
		return found === undefined || found.state === "destroyed" ? undefined : this.#machineOf(found);
	}

	/** Every sandbox with the adapter's label, all pages: one label query, filtered here by the rest of the labels. */
	async #listOwn(signal?: AbortSignal): Promise<Result<Sandbox[]>> {
		const found = await allPages<Sandbox>(
			async (cursor) => {
				const query = new URLSearchParams({ labels: JSON.stringify({ [COMPUTER_LABEL]: "1" }), limit: "100" });
				if (cursor !== undefined) query.set("cursor", cursor);
				const answer = await this.#rest.json("GET", `${sandboxUrl(this.#rest)}?${query}`, { retry: true }, signal);
				if (!answer.ok) return answer;
				const value = answer.value as { items?: unknown; nextCursor?: unknown } | Sandbox[] | null;
				const items = Array.isArray(value) ? value : Array.isArray(value?.items) ? (value.items as Sandbox[]) : undefined;
				if (items === undefined) return vendorFail("daytona", "GET /sandbox: the listing is not a page of sandboxes");
				const next = Array.isArray(value) ? undefined : value?.nextCursor;
				return ok({ items, ...(typeof next === "string" ? { next } : {}) });
			},
			MAX_PAGES,
			{ vendor: "daytona", what: "GET /sandbox: the listing" },
		);
		return found.ok ? ok(found.value.filter((sb) => typeof sb?.id === "string")) : found;
	}

	/**
	 * Every sandbox the listing shows with the adapter's label (destroyed ones are gone): Daytona's listing is asked for
	 * that label alone, as it always was, and the adapter keeps those with the rest.
	 */
	async list(labels: Record<string, string>, ctx: HostCall): Promise<Machine[]> {
		void labels;
		const listed = orThrow(await this.#listOwn(ctx.signal));
		return listed.filter((sb) => sb.state !== "destroyed").map((sb) => this.#machineOf(sb));
	}

	/**
	 * Deletes a sandbox and makes sure it is going: a DELETE that fails counts as done only when the sandbox is gone or
	 * being destroyed; a forced stop comes before the last attempt. Never signalled: a delete that cleans up after an abort
	 * must outlive it. It goes once the sandbox's session removals still out have answered (each bounded by its call's).
	 */
	async delete(id: string, ctx: HostCall): Promise<void> {
		this.#toolboxes.delete(id);
		this.#dials.delete(id);
		await Promise.all(this.#removing.get(id) ?? []);
		let failure: ComputerError | undefined;
		for (let attempt = 1; attempt <= DELETE_ATTEMPTS; attempt++) {
			const removed = await this.#rest.call("DELETE", sandboxUrl(this.#rest, id), { retry: true, timeoutMs: ctx.timeoutMs });
			if (removed.ok || removed.error.code === "not_found") return;
			failure = removed.error;
			const found = await sandboxOf(this.#rest, id);
			if (found.ok && (found.value === undefined || GONE.has(found.value.state ?? ""))) return;
			if (attempt === DELETE_ATTEMPTS - 1) await this.#rest.call("POST", sandboxUrl(this.#rest, id, "/stop?force=true"), { timeoutMs: ctx.timeoutMs });
			if (attempt < DELETE_ATTEMPTS) await sleep(DEFAULT_RETRY_MS);
		}
		throw new HostError(failure?.code ?? "vendor", failure?.message ?? `could not delete ${id}`);
	}

	/**
	 * GET /sandbox/{id}/ports/{port}/preview-url: the port's preview link, its URL https alone, and its token, which
	 * Daytona's proxy takes as x-daytona-preview-token: the sandbox is made not public (create), so a request without it
	 * is refused (401). A sandbox made with its network blocked still takes requests through it (probed live 12-08).
	 */
	async port(id: string, port: number, ctx: HostCall): Promise<PortOpen> {
		const answer = orThrow(await this.#rest.json("GET", sandboxUrl(this.#rest, id, `/ports/${port}/preview-url`), { retry: true, timeoutMs: ctx.timeoutMs }, ctx.signal)) as { url?: unknown; token?: unknown } | null;
		const url = typeof answer?.url === "string" ? httpsBase(answer.url, `the preview URL Daytona gave for port ${port} of ${id}`) : undefined;
		if (url === undefined || typeof answer?.token !== "string" || answer.token === "") throw new HostError("vendor", `Daytona's preview link for port ${port} of ${id} has no URL or no token`);
		return { url, auth: { type: "provider_token", header: "x-daytona-preview-token", value: answer.token } };
	}

	/** The sandbox's toolbox, as an https URL: never another scheme, so the key is never sent in the clear. */
	async #toolbox(id: string, signal?: AbortSignal): Promise<string> {
		const known = this.#toolboxes.get(id);
		if (known !== undefined) return known;
		const found = orThrow(await sandboxOf(this.#rest, id, signal));
		if (found === undefined) throw new HostError("not_found", `Daytona has no sandbox ${id}`);
		let proxy = found.toolboxProxyUrl;
		if (typeof proxy !== "string" || proxy === "") {
			const asked = orThrow(await this.#rest.json("GET", sandboxUrl(this.#rest, id, "/toolbox-proxy-url"), { retry: true }, signal));
			proxy = (asked as { url?: unknown } | null)?.url as string | undefined;
		}
		const toolbox = `${httpsBase(proxy ?? "", `the toolbox URL Daytona gave for ${id}`)}/${encodeURIComponent(id)}`;
		this.#toolboxes.set(id, toolbox);
		return toolbox;
	}

	/**
	 * A file's bytes to `path` in the sandbox: files/upload-v2, else files/upload. An older toolbox, as a self-hosted
	 * Daytona's runners may run (the open daemon's routes, daytonaio/daytona@b5a5d9e7 apps/daemon/pkg/toolbox/server.go),
	 * has no files/upload-v2 and answers it 404; its files/upload takes the same form (a path query, the bytes as
	 * "file"). A 404 alone moves to the older route, so a refusal of any other kind is never sent twice. Connect exec alone.
	 */
	async #upload(id: string, path: string, bytes: Uint8Array, ctx: HostCall): Promise<void> {
		const toolbox = await this.#toolbox(id, ctx.signal);
		const query = new URLSearchParams({ path });
		const send = (route: string, answerStatus?: number) => {
			const form = new FormData();
			form.append("file", new Blob([new Uint8Array(bytes)]), "computerd");
			return this.#rest.call("POST", `${toolbox}/${route}?${query}`, { form, retry: true, timeoutMs: ctx.timeoutMs, ...(answerStatus === undefined ? {} : { accept: (status: number) => status === answerStatus || (status >= 200 && status < 300) }) }, ctx.signal);
		};
		const current = orThrow(await send("files/upload-v2", 404));
		if (current.status !== 404) return;
		const missing = `POST ${new URL(`${toolbox}/files/upload-v2`).pathname}: 404 ${decoder.decode(current.bytes).replace(/\s+/g, " ").trim().slice(0, 300)}`;
		const older = await send("files/upload");
		if (!older.ok) throw new HostError(older.error.code, `${missing}, then ${older.error.message}`);
	}

	/**
	 * The bytes of the file at `path` in the sandbox, whole: the toolbox's GET files/download (the open daemon's routes,
	 * daytonaio/daytona@b5a5d9e7 apps/daemon/pkg/toolbox/server.go), as root. Far faster than exec's stdout, which is a
	 * session command's log read over a WebSocket (about 0.3 MB/s, the sandbox bench, 11-25). Connect exec alone. The body
	 * is held to maxBytes as it comes (MAX_DOWNLOAD_BYTES where none is given): one past it is cut off there and throws
	 * limit, so a file that grew never fills the process that reads it.
	 */
	async #download(id: string, path: string, ctx: HostCall, maxBytes: number = MAX_DOWNLOAD_BYTES): Promise<Uint8Array> {
		const toolbox = await this.#toolbox(id, ctx.signal);
		const got = orThrow(await this.#rest.call("GET", `${toolbox}/files/download?${new URLSearchParams({ path })}`, { retry: true, timeoutMs: ctx.timeoutMs, maxBytes }, ctx.signal));
		return got.bytes;
	}

	/**
	 * A session command of its own (#commands), on framedExec: argv as one shell line, run async with no input echo, as
	 * the toolbox's user (root, or one with passwordless sudo, which the adapter's scripts use). Connect exec alone.
	 */
	async #exec(id: string, argv: readonly string[], ctx: HostCall): Promise<MachineProcess> {
		return framedExec(this.#commands(await this.#toolbox(id, ctx.signal), id), argv, ctx);
	}

	/**
	 * argv run to its end in one request (MachineHost.run): the toolbox's POST process/execute, which pipes the command
	 * into the shell's stdin as the toolbox's user (root on our snapshots), kills its process group at timeout seconds
	 * (408), and answers its exit code and its output whole, stdout and stderr in one (daytonaio/daytona@b5a5d9e7
	 * apps/daemon/pkg/toolbox/process/execute.go). The line's own input is none (</dev/null), so a child that reads stdin
	 * never reads the rest of the line. Never retried: a command may start init, and a second start is not the first's.
	 * Connect exec alone.
	 */
	async #run(id: string, argv: readonly string[], ctx: HostCall): Promise<{ exitCode: number; stdout: string; stderr: string }> {
		const toolbox = await this.#toolbox(id, ctx.signal);
		const json = { command: `${shellLine(argv)} </dev/null`, timeout: Math.max(1, Math.ceil(ctx.timeoutMs / 1000)) };
		const answer = orThrow(await this.#rest.json("POST", `${toolbox}/process/execute`, { json, timeoutMs: ctx.timeoutMs }, ctx.signal)) as { exitCode?: unknown; result?: unknown } | null;
		const exitCode = answer?.exitCode;
		if (!isWhole(exitCode)) throw new HostError("vendor", `process/execute in ${id} answered no exit code`);
		return { exitCode, stdout: typeof answer?.result === "string" ? answer.result : "", stderr: "" };
	}

	/**
	 * Daytona's session commands in the toolbox as exec's pieces (./hosted/framed-exec.ts). start makes a session, runs
	 * the command in it and opens its log stream, where Daytona prefixes each stdout line with 01 01 01 and each stderr
	 * line with 02 02 02; an echo of a request the client wrote is dropped. The stream ends once the command's exit code
	 * is written (the toolbox reads the log until its exit code file holds one, daytonaio/daytona@b5a5d9e7
	 * apps/daemon/internal/util/log_reader.go), so the events read the exit code from the session then, never while it
	 * runs, read again after short doubling pauses within a grace for a read that lags; then the session is removed, a
	 * command that exited not waiting for it (#remove). write sends whole lines, since Daytona's
	 * input call ends what it is given with a newline (apps/daemon/pkg/session/input.go): the rest of a line waits for its
	 * end, or end(). kill closes the stream and removes the session, which ends the command.
	 */
	#commands(toolbox: string, sandbox: string): ExecPieces<Command> {
		return {
			start: (argv, ctx) => this.#startCommand(toolbox, sandbox, argv, ctx),
			events: (command) => this.#events(command),
			write: async (command, text) => {
				command.held += text;
				const at = command.held.lastIndexOf("\n");
				if (at < 0) return;
				const data = command.held.slice(0, at + 1);
				command.held = command.held.slice(at + 1);
				await this.#input(command, data);
			},
			end: async (command) => {
				const data = command.held;
				command.held = "";
				if (data !== "") await this.#input(command, data);
			},
			kill: async (command) => {
				command.killed = true;
				await this.#letGo(command);
			},
		};
	}

	/**
	 * A session of its own (sessionId) in the toolbox, with one command run in it async, no input echo: its session's URL
	 * and the command's id. A command Daytona does not take removes the session again.
	 */
	async #runAsync(toolbox: string, sandbox: string, sessionId: string, command: string, timeoutMs: number, signal?: AbortSignal): Promise<{ session: string; commandId: string }> {
		const session = `${toolbox}/process/session/${sessionId}`;
		orThrow(await this.#rest.call("POST", `${toolbox}/process/session`, { json: { sessionId }, timeoutMs }, signal));
		const ran = await this.#rest.json("POST", `${session}/exec`, { json: { command, runAsync: true, suppressInputEcho: true }, timeoutMs }, signal);
		const commandId = ran.ok ? (ran.value as { cmdId?: unknown } | null)?.cmdId : undefined;
		if (!ran.ok || typeof commandId !== "string") {
			await this.#remove(sandbox, session, "a command Daytona did not take");
			throw ran.ok ? new Error("POST exec: no command id in the answer") : new HostError(ran.error.code, ran.error.message);
		}
		return { session, commandId };
	}

	async #startCommand(toolbox: string, sandbox: string, argv: readonly string[], ctx: HostCall): Promise<Command> {
		const { session, commandId } = await this.#runAsync(toolbox, sandbox, `agentrun-${randomBytes(8).toString("hex")}`, shellLine(argv), ctx.timeoutMs, ctx.signal);
		let socket: WebSocketLike;
		try {
			socket = this.#webSocket(`${session.replace(/^https:/, "wss:")}/command/${encodeURIComponent(commandId)}/logs?follow=true`, { headers: this.#headers, protocols: [] });
		} catch (error) {
			await this.#remove(sandbox, session, "a command whose log stream did not open");
			throw new Error(`opening the log stream: ${(error as Error).message}`);
		}
		const command: Command = { sandbox, session, commandId, socket, output: [], ended: false, wake: () => {}, held: "", killed: false };
		const ended = (failure?: Error) => {
			command.failure ??= failure;
			command.ended = true;
			command.wake();
		};
		// The line not yet ended, as the pieces it came in: the toolbox sends its log in frames of 1 KiB or less, so a line
		// of a daemon's answer (up to MAX_LINE_BYTES) comes in a thousand of them. Each frame's bytes alone are searched
		// for its end, and a line's pieces joined once, at it: joining and searching the whole line at each frame took
		// time quadratic in its length, on the runner's event loop, and a backlog of frames read at once held the loop
		// (its claims' renewals with it) for seconds.
		let pending: Buffer[] = [];
		let pendingBytes = 0;
		const emit = (line: Buffer) => {
			if (line.subarray(0, 3).equals(ERR)) command.output.push({ stream: "stderr", text: line.subarray(3).toString("utf8") });
			else {
				const text = (line.subarray(0, 3).equals(OUT) ? line.subarray(3) : line).toString("utf8");
				if (!ECHO.test(text.slice(0, 64))) command.output.push({ stream: "stdout", text });
			}
		};
		const lines = (bytes: Buffer, last: boolean) => {
			let start = 0;
			for (let at = bytes.indexOf(0x0a); at >= 0; at = bytes.indexOf(0x0a, start)) {
				const piece = bytes.subarray(start, at + 1);
				emit(pending.length === 0 ? piece : Buffer.concat([...pending, piece], pendingBytes + piece.length));
				pending = [];
				pendingBytes = 0;
				start = at + 1;
			}
			if (start < bytes.length) {
				pending.push(bytes.subarray(start));
				pendingBytes += bytes.length - start;
			}
			if (last && pending.length > 0) {
				emit(Buffer.concat(pending, pendingBytes));
				pending = [];
				pendingBytes = 0;
			}
			command.wake();
			if (pendingBytes > MAX_LINE_BYTES + 8) {
				ended(new Error("the process sent a line over the 1 MiB limit"));
				socket.close(1000);
			}
		};
		let opened!: (failure?: string) => void;
		const open = new Promise<string | undefined>((done) => (opened = done));
		socket.binaryType = "arraybuffer";
		socket.addEventListener("open", () => opened());
		socket.addEventListener("message", ({ data }) => {
			if (data instanceof ArrayBuffer) lines(Buffer.from(data), false);
			else if (ArrayBuffer.isView(data)) lines(Buffer.from(data.buffer, data.byteOffset, data.byteLength), false);
			else if (typeof data === "string") lines(Buffer.from(data), false);
		});
		socket.addEventListener("error", (event) => {
			opened(`the log stream failed: ${event.message ?? "no reason given"}`);
			ended(new Error(`the log stream failed${event.message ? `: ${event.message}` : ""}`));
		});
		socket.addEventListener("close", ({ code }) => {
			opened(`the log stream closed before it opened (code ${code ?? "none"})`);
			lines(Buffer.alloc(0), true);
			ended();
		});
		// The command is the caller's once it runs, its stream asked for: what it writes before the stream opens is not
		// lost, since the stream reads the command's log, a file, from its start (session/execute.go:51 creates it before
		// the command runs, session/log.go:43 opens it on each upgrade, internal/util/log_reader.go:15-26 reads it from
		// offset 0; daytonaio/daytona@b5a5d9e7). So a write goes out at once (a bridge's hello), and the stream opens
		// within the call's bound beside it, or the command ends in that failure and is let go of.
		const bound = boundOf(ctx.timeoutMs, ctx.signal, "opening the log stream");
		void Promise.race([open, bound.promise])
			.then(
				(failed) => (failed === undefined ? undefined : new Error(failed)),
				(error: unknown) => (error instanceof Error ? error : new Error(String(error))),
			)
			.then(async (failure) => {
				bound.clear();
				if (failure === undefined) return;
				ended(failure);
				await this.#letGo(command);
			});
		return command;
	}

	/** The command's output as its log stream gives it, then its exit code; the session is removed once they end. */
	async *#events(command: Command): AsyncGenerator<FramedEvent> {
		let exited = false;
		try {
			// Read by index: a shift() of a long backlog moves every line after it, time quadratic in its length, on the
			// runner's event loop. The lines read are let go once they are half the queue, or all of it: a reader always a
			// little behind keeps no more than it has still to read, and each line is moved at most once more on average.
			for (let at = 0; ; ) {
				if (at < command.output.length) {
					yield command.output[at++]!;
					if (at >= COMPACT_AT && at * 2 >= command.output.length) {
						command.output.splice(0, at);
						at = 0;
					}
				} else if (((command.output.length = at = 0), command.ended)) break;
				else await new Promise<void>((done) => (command.wake = done));
			}
			if (command.failure) throw command.failure;
			if (command.killed) return;
			const until = Date.now() + LOG_GRACE_MS;
			// The session's listing may trail the stream's end by a moment: read again soon, each pause twice the one before,
			// up to pollMs, never a fixed pollMs; the pauses and the clock both held to the grace.
			let waited = 0;
			for (let delay = Math.min(EXIT_POLL_MS, this.#pollMs); ; delay = Math.min(delay * 2, this.#pollMs)) {
				const read = await this.#rest.json("GET", command.session, { retry: true });
				if (!read.ok) throw new Error(`reading the command's exit code failed (${read.error.code}): ${read.error.message}`);
				const found = ((read.value as { commands?: Array<{ id?: unknown; exitCode?: unknown }> } | null)?.commands ?? []).find((one) => one.id === command.commandId);
				if (typeof found?.exitCode === "number") {
					exited = true;
					yield { exit: found.exitCode };
					return;
				}
				// A stream that closed with the command still running (none written within the grace) is an exit never read.
				const step = Math.min(delay, LOG_GRACE_MS - waited);
				if (step <= 0 || Date.now() >= until) return;
				await this.#pause(step);
				waited += step;
			}
		} finally {
			// A command that exited has ended: its session's removal holds up nothing. One killed, or whose stream broke or
			// closed with no exit read, is held until its session is gone, which ends it.
			const removing = this.#letGo(command);
			if (!exited) await removing;
		}
	}

	/**
	 * Text to the command's input, one call. Daytona's own 500 alone is sent again: the line reached no reader
	 * (internalRefusal), so it is never read twice; a line read twice would be a JSON-RPC request run twice.
	 */
	async #input(command: Command, data: string): Promise<void> {
		const sent = await this.#rest.call("POST", `${command.session}/command/${encodeURIComponent(command.commandId)}/input`, { json: { data }, retry: internalRefusal });
		// Its words never hold what was written: it may be a disk's token.
		if (!sent.ok) throw new Error(`writing to the command failed (${sent.error.code}): ${sent.error.message}`);
	}

	/** Closes the command's log stream and removes its session, once. */
	#letGo(command: Command): Promise<void> {
		command.socket.close(1000);
		return (command.removed ??= this.#remove(command.sandbox, command.session, "a command that ended"));
	}

	/**
	 * Removes a session (DELETE), always: one that fails is said through onNote, never the caller's failure, and the
	 * promise never rejects. Held in #removing until it answers, so the sandbox's delete waits for it.
	 */
	#remove(sandbox: string, session: string, of: string): Promise<void> {
		const out = this.#removing.get(sandbox) ?? new Set<Promise<void>>();
		this.#removing.set(sandbox, out);
		const removing: Promise<void> = this.#rest
			.call("DELETE", session, {})
			.then((removed) => {
				if (removed.ok || removed.error.code === "not_found") return;
				const name = session.slice(session.lastIndexOf("/") + 1);
				this.#onNote?.({ computer: sandbox, note: `the session ${name} of ${of} was not removed: ${removed.error.message}; Daytona removes it with the sandbox` });
			})
			// An onNote that throws is no failure of the command's.
			.catch(() => {})
			.finally(() => {
				out.delete(removing);
				if (out.size === 0 && this.#removing.get(sandbox) === out) this.#removing.delete(sandbox);
			});
		out.add(removing);
		return removing;
	}
}

/** One session command (DaytonaHost.#commands): its sandbox and session, its log stream, and what the stream has given. */
interface Command {
	sandbox: string;
	session: string;
	commandId: string;
	socket: WebSocketLike;
	/** The stream's output not read yet. */
	output: FramedEvent[];
	/** The stream closed, or failed (failure). */
	ended: boolean;
	failure?: Error;
	/** Wakes the events waiting for more. */
	wake: () => void;
	/** Input not sent yet: the start of a line. */
	held: string;
	killed: boolean;
	removed?: Promise<void>;
}

/** GPU totals include fragments that may not fit a sandbox. Only the per-size on-demand count says it fits. */
function gpuCapacity(data: { observedAt: string; capacity: {
	gpuType: string;
	availableSandboxes: { gpuCount: number; onDemand: number }[];
}[] }, snapshot: DaytonaGpuSnapshot, arch: "amd64" | "arm64", connect: "exec" | "dial"): AvailabilityRow[] {
	const { observedAt, capacity } = data;
	if (!Array.isArray(capacity) || typeof observedAt !== "string" || !Number.isFinite(Date.parse(observedAt))) throw new Error("Invalid GPU capacity");
	const rows: AvailabilityRow[] = [];
	for (const { gpuType, availableSandboxes } of capacity) {
		if (typeof gpuType !== "string" || !gpuType.trim() || !Array.isArray(availableSandboxes)) throw new Error("Invalid GPU capacity");
		for (const { gpuCount, onDemand } of availableSandboxes) {
			if (!Number.isSafeInteger(gpuCount) || gpuCount < 1 || !Number.isSafeInteger(onDemand) || onDemand < 0) throw new Error("Invalid GPU capacity");
			if (onDemand === 0) continue;
			rows.push({
				type: gpuType, gpu: { type: gpuType, count: gpuCount }, arch, observed_at: observedAt,
				regions_with_capacity: [DAYTONA_GPU_REGION],
				...(connect === "exec" && gpuType === snapshot.type && gpuCount === snapshot.count ? {} : { startable: false }),
			});
		}
	}
	return rows;
}

/**
 * Computers that are Daytona sandboxes, on the shared adapter. A spec's image is a Daytona snapshot (its id or name),
 * which gives the class and the size; "default" is Daytona's default snapshot. See the README's Daytona section for
 * every call, and its citation.
 */
export class DaytonaProvider extends HostedProvider {
	readonly available: (context: AvailabilityContext) => Promise<AvailabilityRow[]>;
	constructor(options: DaytonaProviderOptions) {
		const {
			apiKey,
			apiUrl = DEFAULT_API_URL,
			organizationId,
			arch = "amd64",
			sandboxClass = "container",
			target,
			gpuSnapshot,
			autoStopMinutes = 0,
			autoDeleteMinutes,
			connect,
			fetch: fetcher,
			webSocket,
			pause,
			timeouts = {},
			listedMs,
			warmPool,
			...hosted
		} = options ?? ({} as DaytonaProviderOptions);
		const via = connectOf(DAYTONA, { connect });
		const refused = kindRefusal(DAYTONA, { kind: hosted.kind, connect: via });
		if (refused !== undefined) throw new Error(refused);
		if (typeof apiKey !== "string" || apiKey === "") throw new Error("options.apiKey, the Daytona API key, is required: the provider reads no environment, so the caller passes it");
		const base = httpsBase(apiUrl, "the Daytona API URL");
		if (arch !== "amd64" && arch !== "arm64") throw new Error(`options.arch is amd64 or arm64, not ${String(arch)}`);
		if (sandboxClass !== "container" && sandboxClass !== "linux-vm") throw new Error(`options.sandboxClass is container or linux-vm, not ${String(sandboxClass)}`);
		const minutes = (name: string, value: unknown) => {
			if (!isWhole(value) || value < 0) throw new Error(`${name} is a whole number of minutes, 0 or more, not ${String(value)}`);
		};
		minutes("autoStopMinutes", autoStopMinutes);
		if (autoDeleteMinutes !== undefined) minutes("autoDeleteMinutes", autoDeleteMinutes);
		const listed = listedMsOf(listedMs);
		const pool = warmPoolOf(warmPool, target);
		const { retryMs = DEFAULT_RETRY_MS, ...asked } = timeouts;
		const hostedTimeouts = { ...(listed === undefined ? {} : { listedMs: listed }), ...asked };
		if (!isWhole(retryMs) || retryMs <= 0) throw new Error(`timeouts.retryMs must be a whole number of ms above 0, not ${retryMs}`);
		const { requestMs, pollMs } = timeoutsOf(hostedTimeouts);
		const headers = headersOf(apiKey);
		// The keys it was made with, by the options they fill: DAYTONA_ARCHIL_EGRESS's archilEgress turns its Archil mount on.
		const given = options as unknown as Record<string, unknown>;
		const set = (name: string) => {
			const value = given[DAYTONA.keys.find((key) => key.name === name)?.option ?? ""];
			return typeof value === "string" && value !== "";
		};
		const snapshot = daytonaGpuSnapshot(gpuSnapshot);
		const host = new DaytonaHost({
			// On dial its capabilities declare no GPU (DIAL_NO_GPU).
			descriptor: { ...DAYTONA, ...mountsOf(DAYTONA, set), ...(via === "dial" ? { capabilities: DAYTONA.capabilities.map(({ gpu: _gpu, ...rest }) => rest) } : {}) },
			rest: rest({ base, headers: () => headers, vendor: "daytona", fetch: fetcher ?? fetch, timeoutMs: requestMs, retry: { attempts: RETRY_ATTEMPTS, baseMs: retryMs, ...(pause ? { pause } : {}) }, explain }),
			headers,
			webSocket: webSocket ?? ((url, init) => new WebSocket(url, init as never) as unknown as WebSocketLike),
			arch,
			sandboxClass,
			...(target === undefined ? {} : { target }),
			gpu: snapshot,
			autoStop: autoStopMinutes,
			autoDelete: autoDeleteMinutes ?? NO_AUTO_DELETE,
			pollMs,
			pause: pause ?? ((ms) => sleep(ms)),
			connect: via,
			onNote: hosted.onNote,
			warmPool: pool,
			// The account its baked images are of: the API, the target and the key, hashed (MachineBake.scope).
			scope: createHash("sha256").update(`daytona\n${base}\n${target ?? ""}\n${apiKey}`).digest("hex"),
			// The storage put of a build's context goes through it bare: none of Daytona's headers reach the storage.
			fetch: fetcher ?? fetch,
		});
		super(host, { ...hosted, timeouts: hostedTimeouts });
		// https://www.daytona.io/docs/en/gpu-sandboxes/#gpu-capacity
		// Share the key's organization lookup within this provider only. Never cache capacity or a failed lookup.
		const get = async (path: string, signal: AbortSignal, failure: string) => {
			signal.throwIfAborted();
			const response = await (fetcher ?? fetch)(base + path, { method: "GET", headers, signal, redirect: "error" });
			if (!response.ok) throw new Error(failure);
			return response.json();
		};
		const organization = async (signal: AbortSignal): Promise<string> => {
			const failure = "Cannot determine the Daytona key's organization";
			const id = organizationId === undefined ? (await get("/api-keys/current", signal, failure))?.organizationId : organizationId;
			if (typeof id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error(failure);
			return id;
		};
		let owner: string | { id: Promise<string>; controller: AbortController; waiters: number } | undefined;
		const ownerFor = async (signal: AbortSignal): Promise<string> => {
			if (typeof owner === "string") return owner;
			if (!owner) {
				const controller = new AbortController();
				const id = readAvailability({ signal: controller.signal, deadline: Date.now() + requestMs }, organization);
				owner = { id, controller, waiters: 0 };
			}
			const lookup = owner;
			lookup.waiters++;
			const leave = () => {
				if (--lookup.waiters === 0 && owner === lookup) {
					// A retry can arrive before the abandoned request rejects.
					owner = undefined;
					lookup.controller.abort();
				}
			};
			if (signal.aborted) leave();
			else signal.addEventListener("abort", leave, { once: true });
			let id: string | undefined;
			try {
				id = await lookup.id;
				return id;
			} finally {
				signal.removeEventListener("abort", leave);
				// Keep a settled id, forget a failure, and never overwrite a newer lookup.
				if (owner === lookup) owner = id;
			}
		};
		this.available = (ctx) => readAvailability(ctx, async (signal) => {
			const id = await ownerFor(signal).catch((error: unknown) => {
				// A late joiner can inherit an almost-spent request budget. Retry that timeout once,
				// sharing the next lookup too, without extending this caller's original deadline.
				if (!(error instanceof Error && error.name === "TimeoutError") || signal.aborted || Date.now() >= ctx.deadline) throw error;
				return ownerFor(signal);
			});
			const data = await get(`/organizations/${id}/gpu-capacity`, signal, "GPU capacity check failed");
			return gpuCapacity(data, snapshot, arch, via);
		});
	}
}
