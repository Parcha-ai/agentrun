// The Docker provisioner: every call through the docker CLI with execFile or spawn, never a shell.
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, type Stats, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DaemonClient } from "./client.js";
import { daemonCopy, defaultDaemonCache } from "./daemon-copy.js";
import { daemonFix } from "./daemon-fix.js";
import { DAEMON_VERSION } from "./daemon-version.js";
import { DOCKER } from "./descriptors/docker.js";
import { DESKTOP_GROUPS, type DesktopOptions, desktopOf, startDisplay } from "./desktop.js";
import {
	COMPUTER_LABEL,
	DAEMON_IN_COMPUTER,
	DEADLINE_LABEL,
	DEFAULT_CPUS,
	DEFAULT_MEMORY_MB,
	DEFAULT_PIDS,
	helloDrift,
	WORK,
} from "./drift.js";
import {
	CPU_PERIOD_US,
	DAEMON_DIR_IN_COMPUTER,
	type DockerHost,
	type DockerInspect,
	type DriftExpected,
	drift,
	egressShaped,
	hostOf,
	inspectDrift,
	mountOf,
	networkOf,
	samePolicy,
	tmpfsOf,
} from "./docker/inspect.js";
import { dockerEnv, type HostEnv } from "./child-env.js";
import { DOCKER_RECIPE, type EnsureImageOptions, ensureImage, type ImageSource, imageSourceProblem } from "./docker/image.js";
import {
	ALLOW_PORTS,
	allowOf,
	containerSigns,
	EGRESS_IMAGE,
	EGRESS_LABEL,
	EGRESS_MOUNT,
	EGRESS_NETWORK,
	EGRESS_READY_MS,
	EGRESS_SOCKET,
	type DockerNetworkInspect,
	type EgressCode,
	egressCode,
	egressCodeProblem,
	egressMountArg,
	egressNameOf,
	egressNetworkArgs,
	egressNetworkProblem,
	egressRunArgs,
	egressVolumeArgs,
	hostAddresses,
	MAX_ALLOW,
	NO_CONFIG_PROXY,
	policyWords,
	RELAY_FLAG,
} from "./docker/egress.js";
import { daemonStage, daemonVerified, egressStage, egressStaged } from "./docker/stage.js";
import { EGRESS_READY, MAX_TUNNELS_CEILING } from "./docker/egress-proxy.js";
import { type DockerVolume, OLD_ENGINE, outsideWords, subpathOf, VOLUME_SUBPATH_ENGINE, volumeMount, volumeOf } from "./docker/volume.js";
import { addressBytes } from "./docker/egress-table.js";
import { checkMount, type MountReadBack, WORKSPACE } from "./mount.js";
import {
	type AttachedComputer,
	type CallContext,
	type CreateContext,
	type ComputerCapabilities,
	checkGpu,
	checkTenure,
	type ComputerConnection,
	type ComputerInfo,
	type ComputerProvider,
	type ComputerRef,
	type ComputerSpec,
	type NetworkPolicy,
	type NetworkSpec,
	type Refusal,
	type ReleaseHow,
	runLifetimeMs,
} from "./provider.js";
import { type ComputerError, type ComputerErrorCode, failAs, failFor, ok, type Result, vendorFail, withBrought } from "./result.js";
import { epochOf, epochProblem, OWNER_LABEL, OWNER_SERVER_LABEL, RUN_LABEL, runProblem } from "./labels.js";
import { CreateRequests, endedWords, otherSpecWords } from "./create-requests.js";
import { daemonWatch, type ScreenWatch, type ScreenWatchHandlers, type WatchOptions } from "./screen-watch.js";
import { countTested } from "./test-connection.js";

/** This module's failures: one with code vendor names Docker. */
const fail = failFor("docker");

/**
 * A Docker desktop: an image with an X server (test/fixtures/desktop/Dockerfile is the smallest, Alpine and Xvfb).
 * computerd stays the first process and starts nothing of its own: create gives it DISPLAY, then starts the X server
 * through it with process.start (startDisplay in ./desktop.ts).
 */
export type DockerDesktopOptions = DesktopOptions;

/** A computer's egress proxy, for a spec whose network is open or an allowlist (src/docker/egress.ts). */
export interface DockerEgressOptions {
	/** The proxy container's image: one with Node 22.19 or later as `node`. Default EGRESS_IMAGE, pinned by digest. */
	image?: string;
	/** What a refusal of a host off the list says to do, after its words: printable ASCII, since it goes into a status line. */
	hint?: string;
	/** How long create waits for the proxy to say it is ready before it gives up, in ms. Default 10 s. */
	readyMs?: number;
	/**
	 * The Docker host's own addresses, each an IP address, which the proxy refuses as the host's (this-host), beside this
	 * machine's public ones. Required for open or an allowlist when this provider's interfaces are not the Docker host's: it runs
	 * in a container (containerSigns), or its docker CLI talks to a daemon that is not a local unix socket.
	 */
	hostAddresses?: string[];
	/**
	 * The root of the filesystem containerSigns reads to tell whether this provider runs in a container (/.dockerenv,
	 * /run/.containerenv, /proc/self/cgroup under it): an absolute path, default "/". For tests and embedders that know
	 * better; it never makes the refusal weaker than what that root shows.
	 */
	hostRoot?: string;
	/**
	 * The most connections one computer's proxy holds open at once (its tunnels and forwarded requests), past which a new
	 * one is refused with 429: a whole number from 1 to MAX_TUNNELS_CEILING (256). Default the proxy's, 64. A proxy keeps
	 * the cap it was made with.
	 */
	maxTunnels?: number;
}

export interface DockerProviderOptions {
	/** The daemon binary on this machine, for the computer's architecture (dist/computerd-linux-<arch>). Any mode this
	 *  process can read: a computer binds the provider's own 0755 copy of it (daemonCache), never this file. */
	daemonPath: string;
	/** The directory the provider copies the daemon into, the copy each computer binds: computerd-<sha256 of its bytes>,
	 *  mode 0755. Made 0700 when missing; refused in words when it is a link, another user's, open to other users, or
	 *  under a directory another user may write. Default ~/.cache/agentrun-computer; the provider reads no
	 *  environment, XDG_CACHE_HOME included. */
	daemonCache?: string;
	/** The egress proxy of a computer whose network is open or an allowlist. */
	egress?: DockerEgressOptions;
	/** Makes every computer a desktop (kind desktop): its image must have the X server. */
	desktop?: DockerDesktopOptions;
	/** The docker CLI. */
	docker?: string;
	/** Who a computer runs as when its spec does not say: uid or uid:gid, in numbers. Default: this process's uid:gid, or
	 *  1000:1000 when its uid or gid is 0. Root and root's group are refused here: a computer runs as either only when
	 *  its spec asks. */
	user?: string;
	/** The image its computers start from, which image() makes ready: a recipe, built once, or an image by name, pulled
	 *  when Docker has none. Default the provider's own recipe, DOCKER_RECIPE (src/docker/image.ts). */
	image?: ImageSource;
	/**
	 * For a provider whose paths are not the Docker daemon's: one in a container of that Docker's own, given its socket
	 * (compose), with its files on the named volume `name`, which this process has mounted at `root`. The daemon's copy
	 * (daemonCache) and a spec's run folder are then mounted as that volume's subpaths (`volume-subpath`, Docker Engine 26
	 * and later), never binds of this process's paths, which the daemon does not have, and never the volume's root.
	 * daemonCache must be at or below `root` (refused here when it is not), and a run folder below it (refused by check);
	 * an older engine is refused by check and create. Without it, every path is bound as it is (src/docker/volume.ts).
	 */
	volume?: { name: string; root: string };
	/** The host's environment variables, of which every docker CLI call holds the names docker reads (DOCKER_ENV_NAMES:
	 *  where the daemon is, its config and credential helpers, PATH and HOME) and nothing else, so no key the host holds
	 *  reaches docker or what it starts. The provider reads no environment: without env, docker starts with none. */
	env?: HostEnv;
	/**
	 * For tests: the bound, in ms, on the clean-up after a create that failed or was cut off, and on waiting for a removal
	 * Docker says is already under way (a release's, a stop's, a sweep's): past it, the container still there is the
	 * failure, in words naming this bound. Default 10 s. A test of a removal that never ends sets it short.
	 */
	settleMs?: number;
	/**
	 * For tests: how long, in ms, the looks after a docker run cut off before its own exit must find nothing in a row
	 * before what it may have made counts as gone, so a create Docker finishes a moment after the abort is still seen.
	 * Default 3 s. One as long as settleMs leaves nothing confirmed gone: that create's answer then says so.
	 */
	settleQuietMs?: number;
}


/** What create() takes: the provider's options, the daemon optional. */
export interface DockerCreateOptions extends Partial<DockerProviderOptions> {
	/** The longest `docker version` may take, when create asks Docker its architecture; default 30 s. */
	timeoutMs?: number;
}

/**
 * Docker's architecture as `docker version` reports it (amd64, arm64), within timeoutMs, or an error in words. The docker
 * CLI runs with the names of `env` docker reads (dockerEnv), as every call of the provider does, so it asks the Docker the
 * provider uses.
 */
export function dockerArch({ docker = "docker", timeoutMs = 30_000, env }: Pick<DockerCreateOptions, "docker" | "timeoutMs" | "env"> = {}): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(docker, ["version", "--format", "{{.Server.Arch}}"], { env: dockerEnv(env), encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
			if (!error) return resolve(stdout.trim());
			const killed = error.killed === true && error.signal === "SIGKILL";
			const why = killed ? `${docker} version did not answer within ${timeoutMs / 1000} s, so it was killed` : (stderr.trim() || error.message).split("\n")[0];
			reject(new Error(`cannot ask Docker its architecture (${docker} version): ${why}`));
		});
	});
}

/**
 * The daemon a Docker computer binds for Docker's architecture `arch` (dockerArch): computerd-linux-<arch> in `dir`,
 * default this package's own build, and, when no such file is there, why, with how to get it (daemonFix: build it in
 * a checkout, else reinstall). create() takes its daemon here, and so does a server's start check of Docker, so the two
 * can't disagree.
 */
export function dockerDaemonOf(arch: string, dir: string = fileURLToPath(new URL(".", import.meta.url))): { path: string; missing?: string } {
	const path = join(dir, `computerd-linux-${arch}`);
	return fileMode(path) === undefined ? { path, missing: `no daemon for Docker's ${arch} at ${path}: ${daemonFix()}` } : { path };
}

/**
 * A DockerProvider from its options alone; it reads no environment. Without options.daemonPath it asks Docker its
 * architecture and takes this package's daemon for it (dockerDaemonOf), and says when that daemon is not built (an error
 * of code no_daemon, in dockerDaemonOf's words). The image is an option too (default the provider's own recipe): no image
 * name is read from the environment.
 */
export async function create(options: DockerCreateOptions = {}): Promise<DockerProvider> {
	const { timeoutMs, ...given } = options;
	let daemonPath = given.daemonPath || undefined;
	if (daemonPath === undefined) {
		const daemon = dockerDaemonOf(await dockerArch({ ...(given.docker ? { docker: given.docker } : {}), ...(given.env ? { env: given.env } : {}), ...(timeoutMs === undefined ? {} : { timeoutMs }) }));
		if (daemon.missing !== undefined) throw Object.assign(new Error(daemon.missing), { code: "no_daemon" satisfies ComputerErrorCode });
		daemonPath = daemon.path;
	}
	return new DockerProvider({ ...given, daemonPath });
}

/** The conformance CLI's module for Docker: the drifted twin. */
export const conformance = () => import("./conformance/docker.js");

const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const NAME = /^computer-[0-9a-f]{12}$/;
/** A container id, whole or its first 12 or more hex digits. */
const ID = /^[0-9a-f]{12,64}$/;
/** A user in numbers, uid or uid:gid; (uid_t)-1 is no user. */
const USER = /^(\d+)(?::(\d+))?$/;
const MAX_ID = 4_294_967_294;
const USER_FORM = "a uid or uid:gid in numbers, such as 1000:1000; a name is refused, since the image may not have it";
/** The kernel's PID_MAX_LIMIT: a larger --pids-limit fails the create. */
const MAX_PIDS = 4_194_304;
/** Docker's least --memory. */
const MIN_MEMORY_MB = 6;
/** The most CPUs whose quota (CPU_PERIOD_US each) is still a whole number Docker takes. */
const MAX_CPUS = Math.floor(Number.MAX_SAFE_INTEGER / CPU_PERIOD_US);
const HELLO_TIMEOUT_MS = 30_000;
/** Ids a list() inspect takes at once, so its argv and output stay bounded however many computers match. */
const INSPECT_BATCH = 50;
/** Only the fields list() reads, in inspect's own shape: a whole inspect is kilobytes a container, and execFile's
 *  output is capped. The user and init's command are an allowlist's read-back: its relay, and its proxy's user.
 *  Docker runs the template on the inspect's JSON as a map and a missing key fails the whole inspect, so a field Docker
 *  leaves out when empty is read with index, which reads null: HostConfig.Mounts is absent from a container made with no
 *  --mount (one the label filter matches yet this provider never made), and one such container would fail the list. */
const LIST_FORMAT =
	'{"Id":{{json .Id}},"Name":{{json .Name}},"State":{"Running":{{json .State.Running}}},' +
	'"Config":{"Labels":{{json .Config.Labels}},"User":{{json .Config.User}},"Cmd":{{json .Config.Cmd}}},' +
	'"HostConfig":{"NetworkMode":{{json .HostConfig.NetworkMode}},"Mounts":{{json (index .HostConfig "Mounts")}}},"NetworkSettings":{"Networks":{{json .NetworkSettings.Networks}}},"Mounts":{{json .Mounts}}}';
/** The longest lifetime: 30 days. A computer meant to live longer is asked for again. No extend(): the deadline is a
 *  container label, and a label cannot change after create. */
const MAX_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const SPEC_FIELDS = new Set(["image", "lifetimeMs", "network", "cpus", "memoryMb", "pids", "labels", "workdir", "user", "mount", "gpu"]);
const NUL = "a NUL byte cannot be passed to docker run";
/** What --mount's comma-separated fields cannot hold in a source path. */
const MOUNT_UNSAFE = /[,"\r\n]/;
/** Docker cannot move a container with no network onto one, nor take one off a network without a restart; an allowlist
 *  needs its volume mounted at create. */
const FIXED = "a Docker computer's network is fixed at create; create a new computer";
const NETWORKS = 'network is required: "none", "open" or { allow: [names or CIDRs] }';
/** How often create asks whether the egress proxy is ready. */
const EGRESS_POLL_MS = 100;
/** How long a create of a request whose computer another create is still making waits for it, and how often it looks:
 *  the image is on the host by then, so what is left is docker run, the display and the read-back. */
const REQUEST_WAIT_MS = 120_000;
const REQUEST_POLL_MS = 500;
/** After a docker run cut off before its own exit: how long, at most, the leftovers are removed and looked for again,
 *  how often, and for how long in a row the looks must find none of them before they count as gone (#settle). */
export const SETTLE_MS = 10_000;
const SETTLE_EVERY_MS = 500;
export const SETTLE_QUIET_MS = 3_000;
/** The label naming which create made a computer's container: after its own docker run failed or was cut off, a create
 *  removes the container it made, never one another create of the same request made under the name. */
const ATTEMPT_LABEL = "agentrun.computer.attempt";
/** The label naming the spec's own labels (a JSON array of their keys, sorted): a container's labels also hold its image's,
 *  so only this says which a create asked for, and a retry of the request that drops one is another spec (#differs). */
const ASKED_LABEL = "agentrun.computer.labels";
/** What #settle reads of each container it looks for: its id, its name, and its labels (whose attempt it is). */
const SETTLE_FORMAT = '{"Id":{{json .Id}},"Name":{{json .Name}},"Config":{"Labels":{{json .Config.Labels}}}}';

/** The bounds of #settle: its whole bound and its quiet window, in ms (the settleMs and settleQuietMs options). */
export interface SettleBounds {
	settleMs: number;
	quietMs: number;
}

/**
 * Why #settle could not show its leftovers gone within its bound (`bounds`, the defaults unless the provider was given
 * its own), in words that always name them: `there`, what its last look still found; or, when the last look found none
 * but the quiet window was not complete, every name it checked (`checked`), which could not be confirmed gone. Exported
 * for its test.
 */
export function settleWords(checked: readonly string[], there: readonly string[], bounds: SettleBounds = settleBoundsOf({})): string {
	if (there.length > 0) return `${there.join(" and ")} ${there.length === 1 ? "was" : "were"} still there ${bounds.settleMs / 1000} s after docker run was cut off`;
	const named = checked.length > 0 ? checked.join(" and ") : "what docker run may have made";
	return `${named} could not be confirmed gone within ${bounds.settleMs / 1000} s after docker run was cut off: the last look found none, but not for ${bounds.quietMs / 1000} s in a row`;
}

/** Only the fields hostOf reads, as JSON. */
const INFO_FORMAT =
	'{"Architecture":{{json .Architecture}},"SecurityOptions":{{json .SecurityOptions}},"MemoryLimit":{{json .MemoryLimit}},' +
	'"SwapLimit":{{json .SwapLimit}},"PidsLimit":{{json .PidsLimit}},"CPUCfsQuota":{{json .CPUCfsQuota}},"CPUCfsPeriod":{{json .CPUCfsPeriod}},' +
	'"ServerVersion":{{json .ServerVersion}}}';

interface Ran {
	exitCode: number;
	stdout: string;
	stderr: string;
}

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isWhole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
const noSuchContainer = (stderr: string) => /no such container/i.test(stderr);
/** Docker's answer to a docker rm of a container another removal of which is under way: it is going away (#gone). */
const removalUnderWay = (stderr: string) => /removal of container \S+ is already in progress/i.test(stderr);
/** Docker's words for a network it does not have: the CLI's "No such network", or the daemon's "network ... not found". */
const NO_SUCH_NETWORK = /no such network|network \S+ not found/i;
/** Docker's words for a docker run whose --name another container holds. */
const nameTaken = (stderr: string) => /Conflict\. The container name "[^"]*" is already in use/.test(stderr);
const nameOf = (report: DockerInspect) => (report.Name ?? "").replace(/^\//, "");
/** Only a container this provider made counts: its label, and a name of its making. */
const ours = (report: DockerInspect) => report.Config?.Labels?.[COMPUTER_LABEL] === "1" && NAME.test(nameOf(report));

export class DockerProvider implements ComputerProvider {
	readonly id = "docker";
	readonly version = DAEMON_VERSION;
	readonly #daemonPath: string;
	readonly #daemonCache: string;
	/** The volume option: the daemon's staged directory and a run folder are its subpaths (src/docker/volume.ts). */
	readonly #volume: DockerVolume | undefined;
	readonly #docker: string;
	/** Every docker CLI call's whole environment (dockerEnv of the env option). */
	readonly #env: Record<string, string>;
	readonly #user: string;
	readonly #desktop: Required<DockerDesktopOptions> | undefined;
	readonly #image: ImageSource;
	readonly #egress: { image: string; hint?: string; readyMs: number; hostAddresses?: string[]; hostRoot: string; maxTunnels?: number };
	/** The settleMs and settleQuietMs options: #settle's bounds; settleMs also bounds each removal #gone waits for. */
	readonly #settleBounds: SettleBounds;
	/** Each create in flight, and the names of the computers this provider deleted (create-requests.ts). */
	readonly #requests = new CreateRequests();
	/** Why this provider's own interfaces are not the Docker host's, in words, or none: read once, for the first allowlist
	 *  with no egress.hostAddresses (#elsewhere). */
	#elsewhere: string | null | undefined;
	/** Where the egress proxy's code is built: this package's own build. */
	readonly #built: EgressCode = egressCode();
	/** With the volume option: the built code's staged copy below the volume's root, once create has staged it. */
	#staged: EgressCode | undefined;

	/**
	 * Where the egress proxy's code is, as the proxy mounts it: this package's build, or, with the volume option, its
	 * staged copy below the volume's root (src/docker/stage.ts), read without writing for a read-back. A copy whose
	 * place cannot be read (the build is gone) is the volume's subpaths, unnamed, which the read-back holds by kind alone.
	 */
	get #code(): EgressCode {
		const volume = this.#volume;
		if (volume === undefined) return this.#built;
		const found = egressStaged(this.#built, this.#daemonCache, volume);
		// What create staged is what it runs; a read-back takes any verified copy (egressStaged's accepts) either way.
		if (this.#staged?.volume !== undefined) return { ...this.#staged, volume: { ...this.#staged.volume, ...(found.ok && found.value.volume?.accepts ? { accepts: found.value.volume.accepts } : {}) } };
		return found.ok ? found.value : { ...this.#built, volume: { name: volume.name } };
	}
	/** The host as docker info first read it: a host's enforcement does not change under a running provider. */
	#host: DockerHost | undefined;

	constructor({ daemonPath, daemonCache, docker = "docker", user, desktop, egress, image = { recipe: DOCKER_RECIPE }, volume, env, settleMs, settleQuietMs }: DockerProviderOptions) {
		this.#daemonPath = resolve(daemonPath);
		this.#daemonCache = resolve(daemonCache ?? defaultDaemonCache());
		this.#volume = volume === undefined ? undefined : volumeOf(volume);
		// The daemon's copy is mounted from the volume, so it must be there: the caller puts daemonCache below the root.
		if (this.#volume !== undefined && subpathOf(this.#volume, this.#daemonCache, { orRoot: true }) === undefined) {
			throw new Error(`${outsideWords(this.#volume, this.#daemonCache, "the provider's daemonCache")}: pass a daemonCache below it`);
		}
		this.#docker = docker;
		this.#env = dockerEnv(env);
		const unusable = imageSourceProblem(image);
		if (unusable !== undefined) throw new Error(`the provider's image: ${unusable}`);
		this.#image = image;
		this.#desktop = desktop === undefined ? undefined : desktopOf(desktop);
		this.#egress = egressOptionsOf(egress ?? {});
		this.#settleBounds = settleBoundsOf({ settleMs, settleQuietMs });
		const given = user === undefined ? defaultUser() : userOf(user);
		if (given === undefined) throw new Error(`the provider's user ${JSON.stringify(user)} must be ${USER_FORM}`);
		if (given.startsWith("0:")) throw new Error(`the provider's user ${user} is root; a computer runs as root only when its spec asks for user "0"`);
		if (given.endsWith(":0")) {
			throw new Error(`the provider's user ${user} is in root's group (gid 0); a computer is in group 0 only when its spec asks, such as user "${given}"`);
		}
		this.#user = given;
	}

	/** The uid:gid a computer runs as when its spec names no user: the user a bound run folder must be writable by. */
	get user(): string {
		return this.#user;
	}

	capabilities(): ComputerCapabilities {
		return {
			kind: this.#desktop ? "desktop" : "linux",
			lifetime: "janitor",
			network: [...DOCKER.network],
			allow: { domains: { max: MAX_ALLOW, ports: [...ALLOW_PORTS] }, cidrs: { max: MAX_ALLOW, ports: [...ALLOW_PORTS] }, mixed: true },
			networkReadBack: true,
			isolation: "container",
			os: "linux",
			daemon: "pid1",
			groups: ["exec", "files", "processes", ...(this.#desktop ? DESKTOP_GROUPS : [])],
			maxLifetimeMs: MAX_LIFETIME_MS,
			user: ["root", "uid"],
			release: ["stop", "delete"],
			stopDeletes: false,
			mount: [...DOCKER.mounts],
		};
	}

	/**
	 * The provider's image ready in Docker, and its tag for create's spec.image: built from its recipe, or pulled, when
	 * Docker has none; one inspect when it has. Concurrent calls in one process share one build (ensureImage).
	 */
	image(options: CallContext & Pick<EnsureImageOptions, "timeoutMs" | "onWait"> = {}): Promise<Result<string>> {
		return ensureImage(this.#image, { ...options, docker: this.#docker, env: this.#env });
	}

	/** The provider contract's prepareImage (its descriptor declares it): image(), its recipe built or its image pulled. */
	prepareImage(context: CallContext & Pick<EnsureImageOptions, "onWait"> = {}): Promise<Result<string>> {
		return this.image(context);
	}

	/** The spec's refusals, and the host's once create, attach or host() has read it: its problems, a bind or an
	 *  open or an allowlist (each through the egress proxy) on a host that remaps user ids or that this provider does not
	 *  run on. */
	check(spec: ComputerSpec): Refusal[] {
		const host = this.#host;
		const remapped = host?.remap !== undefined && spec?.mount?.kind === "bind" ? [{ field: "mount", message: remapWords(host.remap, String(spec.mount.path)) }] : [];
		const allowed: Refusal[] = [];
		if (spec?.network === "open" || isAllow(spec?.network)) {
			if (host?.remap !== undefined) allowed.push({ field: "network", message: remapAllowWords(host.remap) });
			if (typeof this.#elsewhere === "string" && this.#egress.hostAddresses === undefined) allowed.push({ field: "network", message: elsewhereWords(this.#elsewhere) });
		}
		return [...this.#checkSpec(spec), ...remapped, ...allowed, ...this.#volumeRefusals(spec, host), ...(host?.problems ?? []).map((message) => ({ field: "host", message }))];
	}

	/** With the volume option: a run folder not below the volume's root, and, once the host is read, an engine that
	 *  cannot mount a volume's subpath. */
	#volumeRefusals(spec: ComputerSpec, host: DockerHost | undefined): Refusal[] {
		const volume = this.#volume;
		if (volume === undefined) return [];
		const refusals: Refusal[] = [];
		const path = spec?.mount?.kind === "bind" ? spec.mount.path : undefined;
		if (typeof path === "string" && subpathOf(volume, path) === undefined) refusals.push({ field: "mount", message: outsideWords(volume, path, "mount.path") });
		if (host !== undefined && (host.engine === undefined || host.engine < VOLUME_SUBPATH_ENGINE)) {
			refusals.push({ field: "host", message: `${OLD_ENGINE} (this host's engine reads ${host.engine ?? "no version"})` });
		}
		return refusals;
	}

	#checkSpec(spec: ComputerSpec): Refusal[] {
		const refusals: Refusal[] = [];
		const refuse = (field: string, message: string) => refusals.push({ field, message });
		const given = spec as unknown as Record<string, unknown>;
		const { image, network, cpus, memoryMb, pids, labels, workdir, user, mount } = given;
		if (typeof image !== "string" || image.trim() === "" || image.startsWith("-")) {
			refuse("image", "an image is required, such as debian:bookworm-slim");
		} else if (image.includes("\0")) refuse("image", NUL);
		refusals.push(...checkTenure(given, this.capabilities(), "Docker"));
		if (typeof network === "object" && network !== null && "allow" in network) {
			const allow = allowOf((network as { allow: unknown }).allow);
			if ("problem" in allow) refuse("network", allow.problem);
		} else if (network !== "none" && network !== "open") refuse("network", NETWORKS);
		if (cpus !== undefined && !(isNumber(cpus) && cpus >= 0.01)) refuse("cpus", "cpus must be a number of CPUs of at least 0.01");
		// Its CFS quota is a whole number of microseconds per period: a count too large for one is no quota Docker takes.
		else if (cpus !== undefined && !Number.isSafeInteger(Math.round(cpus * CPU_PERIOD_US))) refuse("cpus", `cpus must be at most ${MAX_CPUS}`);
		if (memoryMb !== undefined && !(isWhole(memoryMb) && memoryMb >= MIN_MEMORY_MB)) {
			refuse("memoryMb", `memoryMb must be a whole number of MiB, at least ${MIN_MEMORY_MB}`);
		}
		if (pids !== undefined && !(isWhole(pids) && pids > 0 && pids <= MAX_PIDS)) {
			refuse("pids", `pids must be a whole number from 1 to ${MAX_PIDS}`);
		}
		if (labels !== undefined) {
			const entries = typeof labels === "object" && labels !== null && !Array.isArray(labels) ? Object.entries(labels) : undefined;
			const bad = entries === undefined ? "labels must map names to strings" : entries.map(([key, value]) => labelProblem(key, value)).find(Boolean);
			if (bad) refuse("labels", bad);
		}
		if (workdir !== undefined && !(typeof workdir === "string" && workdir.startsWith("/"))) {
			refuse("workdir", "workdir must be an absolute path in the computer");
		} else if (workdir?.includes("\0")) refuse("workdir", NUL);
		if (user !== undefined && userOf(user) === undefined) refuse("user", `user must be ${USER_FORM}`);
		const mounts = checkMount(mount, this.capabilities().mount);
		refusals.push(...mounts);
		const path = (mount as { path?: unknown } | undefined)?.path;
		if (mounts.length === 0 && typeof path === "string" && MOUNT_UNSAFE.test(path)) {
			refuse("mount", `mount.path ${JSON.stringify(path)}: a Docker mount cannot hold a comma, a double quote or a line break in its path`);
		}
		refusals.push(...checkGpu(given.gpu, this.capabilities()));
		for (const [field, value] of Object.entries(given)) {
			if (!SPEC_FIELDS.has(field) && value !== undefined) refuse(field, `a Docker computer does not support ${field}`);
		}
		return refusals;
	}

	/**
	 * Makes a computer, once per request (provider.md, Idempotent create): context.requestId names the container
	 * (computerNameFor). A request Docker holds a container for already answers that one (#taken); one whose computer
	 * was deleted here is refused exists; a create of a request in flight here waits for the first (CreateRequests).
	 */
	async create(spec: ComputerSpec, context: CreateContext): Promise<Result<ComputerRef>> {
		const refusals = this.check(spec);
		return this.#requests.create(spec, context, {
			refuse: fail,
			...(refusals.length > 0 ? { refused: refusals.map(({ field, message }) => `${field}: ${message}`).join("; ") } : {}),
			userOf: (asked) => this.#userFor(asked),
			make: (name) => this.#createNamed(spec, name, context.signal),
		});
	}

	/** The user a spec's computer runs as: the spec's, or the provider's. */
	#userFor(spec: ComputerSpec): string {
		return userOf(spec.user) ?? this.#user;
	}

	/**
	 * How spec differs from report, the container Docker holds under its request's name: every way create's own drift
	 * check would find it differs from spec (inspectDrift: each label asked, the image, user, network, mount, sizes and
	 * workdir among them), and each label the computer was made with that spec does not ask for (ASKED_LABEL). Empty
	 * when it is the same.
	 */
	async #differs(spec: ComputerSpec, report: DockerInspect, signal?: AbortSignal): Promise<Result<string[]>> {
		const host = await this.host({ signal });
		if (!host.ok) return host;
		const proxy = await this.#proxyOf(report, signal);
		if (!proxy.ok) return proxy;
		const daemon = this.#daemon();
		if (!daemon.ok) return daemon;
		const expected = this.#expected(host.value, report.Config?.Labels?.[DEADLINE_LABEL] ?? "", this.#userFor(spec), this.#mountedDaemon(report) ?? daemon.value, proxy.value);
		const labels = report.Config?.Labels ?? {};
		let made: unknown;
		try {
			made = JSON.parse(labels[ASKED_LABEL] ?? "");
		} catch {
			made = undefined;
		}
		const asked = Object.keys(spec.labels ?? {});
		const dropped = Array.isArray(made)
			? made.filter((key) => typeof key === "string" && !asked.includes(key)).map((key) => `label ${key}: not declared, made with ${JSON.stringify(labels[key])}`)
			: [`label ${ASKED_LABEL}: the spec's label keys, read back ${JSON.stringify(labels[ASKED_LABEL])}`];
		return ok([...inspectDrift(spec, report, expected), ...dropped]);
	}

	/**
	 * A create of a request whose name Docker holds already: its docker run (of the computer, or of the allowlist's proxy)
	 * found the name taken, by a create of the same request in another process or before this one. A container of
	 * another spec, one stopped, or one past its deadline is refused exists; one running is returned once attach reads it
	 * as create made it, and one not there yet is waited for, within REQUEST_WAIT_MS. None by then is exists: a create
	 * that took the name and removed what it made has ended.
	 */
	async #taken(spec: ComputerSpec, name: string, signal?: AbortSignal): Promise<Result<ComputerRef>> {
		const until = Date.now() + REQUEST_WAIT_MS;
		let last: { code: ComputerErrorCode; message: string } | undefined;
		for (;;) {
			const found = await this.#inspect([name], signal);
			if (!found.ok) return found;
			const report = found.value.find((one) => nameOf(one) === name);
			if (report !== undefined) {
				if (!ours(report)) return fail("exists", `a container named ${name} is on the Docker host and this provider did not make it: create with a new request id`);
				const status = report.State?.Status;
				const deadline = Date.parse(report.Config?.Labels?.[DEADLINE_LABEL] ?? "");
				if (status === "exited" || status === "dead" || status === "removing" || deadline <= Date.now()) return fail("exists", endedWords(name));
				if (report.State?.Running === true) {
					const attached = await this.attach({ id: name }, { signal });
					if (attached.ok) {
						// Up and sound: returned only when it is the computer this spec asks for, as create would have made it.
						const differ = await this.#differs(spec, report, signal);
						if (!differ.ok) return differ;
						if (differ.value.length > 0) return fail("exists", otherSpecWords(name, "was made", differ.value));
						// Still the one read, running and within its deadline after those reads: attach checks a stopped
						// container by inspect alone, so one that stopped or ended since would pass it.
						const again = await this.#inspect([name], signal);
						if (!again.ok) return again;
						const now = again.value.find((one) => nameOf(one) === name);
						if (now === undefined || now.Id !== report.Id || now.State?.Running !== true || Date.parse(now.Config?.Labels?.[DEADLINE_LABEL] ?? "") <= Date.now()) return fail("exists", endedWords(name));
						return ok({ id: attached.value.id, name });
					}
					if (attached.error.code === "aborted") return attached;
					// Its display or its daemon is not up yet: the first create is still making it.
					last = attached.error;
				}
			}
			if (Date.now() + REQUEST_POLL_MS >= until) {
				if (report === undefined) return fail("exists", endedWords(name));
				return fail("timeout", `${name}, made for this request, was not up within ${REQUEST_WAIT_MS / 1000} s${last ? `: ${last.message}` : ""}`);
			}
			await sleep(REQUEST_POLL_MS, undefined, { signal }).catch(() => undefined);
			if (signal?.aborted) return fail("aborted", `create was aborted while ${name}, made for this request, came up`);
		}
	}

	/** Everything create does under the request's name: the computer Docker holds under it, or a new one. */
	async #createNamed(spec: ComputerSpec, name: string, signal?: AbortSignal): Promise<Result<ComputerRef>> {
		const user = this.#userFor(spec);
		const bound = spec.mount?.kind === "bind" ? spec.mount.path : undefined;
		const daemon = this.#daemon();
		if (!daemon.ok) return daemon;
		// How the daemon's copy and the run's folder are mounted, known before anything is made.
		// With the volume option the daemon's staged directory is mounted at /opt/agentrun, its computerd at
		// DAEMON_IN_COMPUTER as on every computer.
		const daemonMount = this.#mountOf(daemon.value, this.#volume === undefined ? DAEMON_IN_COMPUTER : DAEMON_DIR_IN_COMPUTER, true);
		if (!daemonMount.ok) return daemonMount;
		const folder = bound === undefined ? undefined : this.#mountOf(bound, WORKSPACE, false);
		if (folder !== undefined && !folder.ok) return folder;
		const folderMount = folder?.value;
		// Open or an allowlist: what the proxy serves ("open", or the list as it reads it), and the proxy's code, built.
		const allow = spec.network === "open" ? ("open" as const) : typeof spec.network === "object" ? (allowOf(spec.network.allow) as { list: string[] }).list : undefined;
		if (allow !== undefined) {
			// With the volume option, the code is staged below the volume's root, where the Docker daemon can mount it from:
			// the copy (0755 directories, 0644 files) is what the computer's user must read.
			if (this.#volume !== undefined) {
				const staged = egressStage(this.#built, this.#daemonCache, this.#volume);
				if (!staged.ok) return staged;
				this.#staged = staged.value;
			}
			const unbuilt = egressCodeProblem(this.#code, user);
			if (unbuilt !== undefined) return fail("not_found", unbuilt);
		}
		if (signal?.aborted) return fail("aborted", "create was aborted before Docker was called");
		const host = await this.host({ signal });
		if (!host.ok) return host;
		if (host.value.problems.length > 0) return fail("refused", `host: ${host.value.problems.join("; ")}`);
		// With the volume option, an engine that cannot mount a volume's subpath, now that the host is read.
		const engine = this.#volumeRefusals(spec, host.value).filter(({ field }) => field === "host");
		if (engine.length > 0) return fail("refused", engine.map(({ field, message }) => `${field}: ${message}`).join("; "));
		// Under remapped ids the egress volume and the proxy's code belong to host ids the computer's user is not.
		if (allow !== undefined && host.value.remap !== undefined) return fail("refused", `network: ${remapAllowWords(host.value.remap)}`);
		// The proxy refuses the Docker host's own addresses only when it knows them: this machine's, when it is that host.
		if (allow !== undefined && this.#egress.hostAddresses === undefined) {
			const elsewhere = await this.#elsewhereOf(signal);
			if (!elsewhere.ok) return elsewhere;
			if (elsewhere.value !== null) return fail("refused", `network: ${elsewhereWords(elsewhere.value)}`);
		}
		if (bound !== undefined) {
			// Under remapped ids the folder's owner on the host is not the computer's user: refuse, never guess the mapping.
			if (host.value.remap !== undefined) return fail("refused", `mount: ${remapWords(host.value.remap, bound)}`);
			// The run folder is bound as it is: the computer's user, with no capabilities, must be able to write it.
			const unwritable = folderProblem(bound, user);
			if (unwritable !== undefined) return fail("refused", `mount: ${unwritable}`);
		}
		if (allow !== undefined) {
			// Both images on the host before the volume is made, so nothing from the volume to the computer pulls: the
			// sweep takes a proxy with no computer past its grace for a create that died (#leftoverGraceMs).
			for (const image of new Set([spec.image, this.#egress.image])) {
				const pulled = await this.#pull(image, signal);
				if (!pulled.ok) return pulled;
			}
		}
		if (signal?.aborted) return fail("aborted", "create was aborted before docker run");
		// This create's own mark on the container it runs: what a failed or cut-off run leaves is removed by it, never a
		// container another create of the request made under the name.
		const attempt = randomUUID();
		// The lifetime counts from here: what the proxy and docker run take comes out of it.
		const lifetimeFrom = Date.now();
		const deadline = new Date(lifetimeFrom + runLifetimeMs(spec)).toISOString();
		if (allow !== undefined) {
			// The egress bridge first: one of its name this provider did not make is refused before anything is made.
			const network = await this.#egressNetwork(signal);
			if (!network.ok) return fail(network.error.code, network.error.message);
			// The proxy next, ready before the computer exists: a computer never runs with a network it cannot reach.
			const started = await this.#startEgress(name, user, deadline, allow, spec.labels ?? {}, attempt, signal);
			if (!started.ok) {
				// Another create of this request, in another process, runs its proxy: what it makes is the request's.
				if (nameTaken(started.error.message)) return this.#taken(spec, name, signal);
				// The computer was never run by this create: only the proxy and volume it made go, never a container under the
				// name, nor a proxy or volume another create of the request made.
				const removed = await this.#removeProxy(name, attempt);
				const after = removed.ok ? "its proxy and volume were removed" : `its proxy and volume could not be removed (${removed.error.message})`;
				return fail(started.error.code, `${started.error.message}; the computer ${name} was never run, and ${after}`);
			}
		}
		const asked = JSON.stringify(Object.keys(spec.labels ?? {}).sort());
		const args = ["run", "--detach", "--name", name, "--label", `${COMPUTER_LABEL}=1`, "--label", `${DEADLINE_LABEL}=${deadline}`, "--label", `${ATTEMPT_LABEL}=${attempt}`, "--label", `${ASKED_LABEL}=${asked}`];
		for (const [key, value] of Object.entries(spec.labels ?? {})) args.push("--label", `${key}=${value}`);
		const memoryMb = spec.memoryMb ?? DEFAULT_MEMORY_MB;
		args.push("--user", user, "--env", `HOME=${WORK}`);
		if (this.#desktop) args.push("--env", `DISPLAY=${this.#desktop.display}`);
		args.push(...NO_CONFIG_PROXY);
		for (const [path, options] of Object.entries(tmpfsOf(user, memoryMb))) args.push("--tmpfs", `${path}:${options}`);
		args.push("--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", String(spec.pids ?? DEFAULT_PIDS));
		// Not the daemon's defaults, which a host may set to shareable IPC or, on cgroup v1, the host's cgroup namespace.
		args.push("--ipc", "private", "--cgroupns", "private");
		// No computer has a network of Docker's: open's and an allowlist's one way out is the proxy's socket.
		args.push("--network", "none");
		args.push("--cpu-period", String(CPU_PERIOD_US), "--cpu-quota", String(Math.round((spec.cpus ?? DEFAULT_CPUS) * CPU_PERIOD_US)));
		// Memory and swap together are the memory: swap never adds to it.
		const memory = `${memoryMb}m`;
		args.push("--memory", memory, "--memory-swap", memory);
		// The daemon's copy, read-only, and the run's folder, read-write at /workspace (HOME and the default workdir stay
		// /work): binds of this host's paths, or, with the volume option, the volume's subpaths.
		args.push("--mount", daemonMount.value, "--entrypoint", DAEMON_IN_COMPUTER);
		if (folderMount !== undefined) args.push("--mount", folderMount);
		// The proxy's volume, read-only: the computer reaches its socket and cannot replace it. Its image was pulled before
		// the volume was made, so this run never pulls. The mount carries the volume's labels, for a volume this run makes.
		if (allow !== undefined) args.push("--mount", egressMountArg(name, deadline, spec.labels ?? {}), "--pull", "never");
		args.push("--workdir", spec.workdir ?? WORK);
		// PID 1 ends the computer at the deadline the label holds, so a computer the janitor misses still stops. With open
		// or an allowlist it relays its loopback port 3128 to the proxy's socket, and names that port as every program's proxy.
		args.push(spec.image, "init", "--deadline", deadline, ...(allow === undefined ? [] : [RELAY_FLAG, EGRESS_SOCKET]));

		const started = await this.#run(args, signal);
		const ranMs = Date.now() - lifetimeFrom;
		if (started.ok && started.value.exitCode !== 0 && nameTaken(started.value.stderr)) {
			// Another create of this request, in another process, ran first: its computer is the request's, and this one's
			// proxy, made for a computer that never ran, goes.
			if (allow !== undefined) await this.#removeProxy(name, attempt);
			return this.#taken(spec, name, signal);
		}
		if (!started.ok || started.value.exitCode !== 0) {
			// A run that failed or was aborted may still have made the container; an allowlist's proxy and volume go with it.
			// Only what this create made goes: a container another create of the request made under the name stays (a retry
			// cut off before Docker answered that the name is taken).
			const released = await this.#removeAttempt(name, attempt);
			if (started.ok) return vendorFail("docker",`docker run failed: ${started.value.stderr.trim()}`);
			// Cut off before its own exit: the daemon may still make the computer after release looked, and then its egress
			// volume with it (#settle).
			const left = await this.#settle([name], allow === undefined ? [] : [egressNameOf(name)], attempt);
			const what = allow === undefined ? `the computer ${name}` : `the computer ${name}, its proxy and its volume`;
			const removed = allow === undefined ? "was removed, if Docker made it after" : "were removed, if Docker made them after";
			const words = !released.ok
				? `${what} could not all be removed: ${released.error.message}`
				: released.value
					? `the computer ${name} that another create of this request made is left as it is${allow === undefined ? "" : `, and this create's proxy and volume ${left === undefined ? "were removed" : `could not all be removed: ${left}`}`}`
					: left === undefined
						? `${what} ${removed}`
						: `${what} could not all be removed: ${left}`;
			return fail(started.error.code, `${started.error.message === "docker run was aborted" ? "create was aborted during docker run" : started.error.message}; ${words}`);
		}
		const ref = { id: started.value.stdout.trim(), name };
		// From here the computer exists: every step takes the caller's signal, and an abort deletes the computer.
		const inspected = await this.#inspect([name], signal);
		if (signal?.aborted) return this.#abandon(ref);
		const report = inspected.ok ? inspected.value[0] : undefined;
		const state = report?.State;
		if (state?.Running !== true) {
			await this.release(ref, "delete");
			// Init exits 0 at its deadline: one that passed before docker run finished is a lifetime the host's start ate.
			if (state?.ExitCode === 0 && Date.now() >= lifetimeFrom + runLifetimeMs(spec)) {
				return fail("timeout", `the computer ${name}'s lifetime of ${runLifetimeMs(spec) / 1000} s ended before docker run finished (it took ${Math.round(ranMs / 100) / 10} s), so init ended it and it was removed`);
			}
			const why = state ? `status ${state.Status}, exit code ${state.ExitCode}${state.Error ? `: ${state.Error}` : ""}` : "it could not be inspected";
			return vendorFail("docker",`the computer ${name} was not running after its start (${why}), so it was removed`);
		}
		if (this.#desktop) {
			const shown = await this.#startDisplay(ref, this.#desktop, signal);
			if (signal?.aborted) return this.#abandon(ref);
			if (!shown.ok) {
				const removed = await this.release(ref, "delete");
				const after = removed.ok ? "was deleted" : `could not be deleted (${removed.error.message})`;
				return fail(shown.error.code, `the computer ${name} ${after}: ${shown.error.message}`);
			}
		}
		const checked = await this.#check(spec, ref, report as DockerInspect, host.value, deadline, user, daemon.value, signal);
		// Fail closed: no create returns ok once its signal has aborted.
		if (signal?.aborted) return this.#abandon(ref);
		if (checked.ok) return ok(ref);
		// Fail closed: a computer that is not what was declared, or that cannot show it is, does not outlive create.
		const removed = await this.release(ref, "delete");
		const after = removed.ok ? "was deleted" : `could not be deleted (${removed.error.message})`;
		return fail(checked.error.code, `the computer ${name} ${after}: ${checked.error.message}`);
	}

	/** Makes sure `image` is on the Docker host: docker image inspect, and docker pull when it is not there. */
	async #pull(image: string, signal?: AbortSignal): Promise<Result<void>> {
		const aborted = () => fail("aborted", `create was aborted while it looked for or pulled the image ${image}; nothing was made`);
		const found = await this.#run(["image", "inspect", "--format", "{{.Id}}", image], signal);
		if (!found.ok) return signal?.aborted ? aborted() : found;
		if (found.value.exitCode === 0) return ok(undefined);
		const pulled = await this.#run(["pull", image], signal);
		if (!pulled.ok) return signal?.aborted ? aborted() : pulled;
		if (pulled.value.exitCode !== 0) return vendorFail("docker",`docker pull ${image} failed, so nothing was made: ${pulled.value.stderr.trim()}`);
		return ok(undefined);
	}

	/**
	 * After a `docker run` that did not end with an exit of the CLI's own (it was aborted, or the CLI could not be run):
	 * the CLI client is gone, but the Docker daemon may still finish making the container a moment later, after a single
	 * `docker rm` found nothing, and leave it Created. So the containers and volumes named are removed by name, then
	 * inspected, again and again SETTLE_EVERY_MS apart, until the looks have found none of them for the quiet window
	 * (settleQuietMs, default SETTLE_QUIET_MS) in a row (a create that lands a second after the abort is still seen), on a
	 * bound of their own (settleMs, default SETTLE_MS), never the caller's signal, which has already ended. Undefined when
	 * they are gone; else what is still there, or could not be confirmed gone, in words (settleWords). A create later than
	 * that is the janitor's: sweepLeftovers takes it at the next sweep, past #leftoverGraceMs, which stays the backstop.
	 */
	async #settle(containers: string[], volumes: string[], attempt: string): Promise<string | undefined> {
		const bound = AbortSignal.timeout(this.#settleBounds.settleMs);
		// Only what that create made (ATTEMPT_LABEL) is removed and waited for: a container or a volume another create of the
		// request made under the name is not this create's leftover.
		const mine = (reports: DockerInspect[]) => reports.filter((one) => one.Config?.Labels?.[ATTEMPT_LABEL] === attempt);
		const look = () => (containers.length === 0 ? Promise.resolve(ok([])) : this.#inspect(containers, bound, SETTLE_FORMAT));
		// When the looks first found none of them in the current run of empty looks; there, what the last look found.
		let quietSince: number | undefined;
		// Each named as what it is: a container and a volume may share a name (the egress proxy's).
		const containerWords = (name: string) => `the container ${name}`;
		const volumeWords = (name: string) => `the volume ${name}`;
		const checked = [...containers.map(containerWords), ...volumes.map(volumeWords)];
		let there = checked;
		while (!bound.aborted) {
			// --volumes, as release removes a computer: a late container of an image that declares a VOLUME has its own.
			// By id, the one looked at: never whatever holds the name by the time rm runs.
			const seen = await look();
			if (seen.ok) for (const one of mine(seen.value)) await this.#run(["rm", "--force", "--volumes", String(one.Id)], bound);
			const owned = await this.#volumesOf(volumes, attempt, bound);
			if (owned.ok) for (const volume of owned.value) await this.#run(["volume", "rm", "--force", volume], bound);
			const found = await look();
			const listed = await this.#volumesOf(volumes, attempt, bound);
			// A look the bound cut off says nothing: what the last whole look found stands.
			if (bound.aborted) break;
			// A read that fails counts as all still there.
			const foundNames = found.ok ? mine(found.value).map(nameOf) : containers;
			const listedNames = listed.ok ? listed.value : volumes;
			there = [...containers.filter((name) => foundNames.includes(name)).map(containerWords), ...volumes.filter((name) => listedNames.includes(name)).map(volumeWords)];
			if (there.length > 0) quietSince = undefined;
			else {
				quietSince ??= Date.now();
				if (Date.now() - quietSince >= this.#settleBounds.quietMs) return undefined;
			}
			await sleep(SETTLE_EVERY_MS, undefined, { signal: bound }).catch(() => undefined);
		}
		return settleWords(checked, there, this.#settleBounds);
	}

	/** Deletes a computer whose create was aborted after docker run; the delete itself is not signalled. */
	async #abandon(ref: ComputerRef): Promise<Result<never>> {
		const removed = await this.release(ref, "delete");
		const after = removed.ok ? "was deleted" : `could not be deleted (${removed.error.message})`;
		return fail("aborted", `create was aborted after docker run; the computer ${ref.name} ${after}`);
	}

	/**
	 * Makes computer `name`'s egress volume and proxy container (src/docker/egress.ts) and waits, within the provider's
	 * bound, until the proxy logs its ready line. A proxy that ends first fails with its own last words. The caller
	 * removes whatever was made when this fails.
	 */
	async #startEgress(name: string, user: string, deadline: string, allow: string[] | "open", specLabels: Record<string, string>, attempt: string, signal?: AbortSignal): Promise<Result<void>> {
		const proxy = egressNameOf(name);
		// The proxy and its volume carry the create's attempt too: its cleanup removes only what it made.
		const labels = { ...specLabels, [ATTEMPT_LABEL]: attempt };
		const volume = await this.#run(egressVolumeArgs(name, user, deadline, labels), signal);
		if (!volume.ok) return volume;
		if (volume.value.exitCode !== 0) return vendorFail("docker",`docker volume create ${proxy} failed: ${volume.value.stderr.trim()}`);
		const { image, hint, readyMs, maxTunnels } = this.#egress;
		const args = egressRunArgs({ name, user, image, allow, local: this.#hostLocal(), deadline, code: this.#code, labels, ...(hint === undefined ? {} : { hint }), ...(maxTunnels === undefined ? {} : { maxTunnels }) });
		const ran = await this.#run(args, signal);
		if (!ran.ok) {
			// Cut off before its own exit: the daemon may still make the proxy after the caller's cleanup looked (#settle).
			const left = await this.#settle([proxy], [proxy], attempt);
			const words = left === undefined ? "the proxy and its volume, if Docker made them after, were removed" : `the proxy and its volume could not all be removed: ${left}`;
			return fail(ran.error.code, `${ran.error.message === "docker run was aborted" ? "create was aborted during docker run of the egress proxy" : ran.error.message}; ${words}`);
		}
		if (ran.value.exitCode !== 0) return vendorFail("docker",`docker run of the egress proxy ${proxy} failed: ${ran.value.stderr.trim()}`);
		// Every call of the poll ends at the readiness bound, so a docker that stops answering cannot hold create past it: a
		// call the bound cut off is the timeout, and the caller's own abort stays aborted.
		const bound = AbortSignal.timeout(readyMs);
		const either = signal ? AbortSignal.any([signal, bound]) : bound;
		const late = () => fail("timeout", `the egress proxy ${proxy} was not ready within ${readyMs / 1000} s`);
		const cut = <T>(result: Result<T>): Result<T> => {
			if (result.ok) return result;
			if (signal?.aborted) return fail("aborted", `create was aborted while the egress proxy ${proxy} started`);
			return bound.aborted ? late() : result;
		};
		for (;;) {
			const logs = cut(await this.#run(["logs", proxy], either));
			if (!logs.ok) return logs;
			const said = `${logs.value.stdout}\n${logs.value.stderr}`;
			if (said.split("\n").some((line) => line.startsWith(EGRESS_READY))) return ok(undefined);
			const found = cut(await this.#inspect([proxy], either));
			if (!found.ok) return found;
			const state = found.value[0]?.State;
			if (state?.Running !== true) {
				const words = said.trim().split("\n").filter(Boolean).slice(-3).join("; ");
				return vendorFail("docker",`the egress proxy ${proxy} ended (exit code ${state?.ExitCode ?? "unknown"}) before it was ready${words ? `: ${words}` : ""}`);
			}
			await sleep(EGRESS_POLL_MS, undefined, { signal: either }).catch(() => undefined);
			if (signal?.aborted) return fail("aborted", `create was aborted while the egress proxy ${proxy} started`);
			if (bound.aborted) return late();
		}
	}

	/**
	 * The bridge every egress proxy is on (EGRESS_NETWORK), made when Docker has none of its name, and read back as the
	 * one egressNetworkArgs makes: a network of that name made otherwise is refused in words, and nothing is made. Two
	 * creates that both find none both make it; the one Docker refuses as already there reads it back.
	 */
	async #egressNetwork(signal?: AbortSignal): Promise<Result<void>> {
		const inspect = () => this.#run(["network", "inspect", "--format", "{{json .}}", EGRESS_NETWORK], signal);
		let found = await inspect();
		if (!found.ok) return found;
		if (found.value.exitCode !== 0 && NO_SUCH_NETWORK.test(found.value.stderr)) {
			const made = await this.#run(egressNetworkArgs(), signal);
			if (!made.ok) return made;
			if (made.value.exitCode !== 0 && !/already exists/i.test(made.value.stderr)) return vendorFail("docker", `docker network create ${EGRESS_NETWORK} failed: ${made.value.stderr.trim()}`);
			found = await inspect();
			if (!found.ok) return found;
		}
		if (found.value.exitCode !== 0) return vendorFail("docker", `docker network inspect ${EGRESS_NETWORK} failed: ${found.value.stderr.trim()}`);
		let network: DockerNetworkInspect;
		try {
			network = JSON.parse(found.value.stdout) as DockerNetworkInspect;
		} catch {
			return vendorFail("docker", `docker network inspect ${EGRESS_NETWORK} wrote what is not JSON: ${found.value.stdout.slice(0, 200)}`);
		}
		const problem = egressNetworkProblem(network ?? {});
		return problem === undefined ? ok(undefined) : fail("refused", problem);
	}

	/** Starts the desktop's X server through the daemon and waits until hello declares the display (startDisplay). */
	async #startDisplay(ref: ComputerRef, desktop: Required<DockerDesktopOptions>, signal?: AbortSignal): Promise<Result<void>> {
		const opened = await this.#open(ref, signal);
		if (!opened.ok) return opened;
		try {
			return await startDisplay(opened.value.client, desktop, { version: VERSION, vendor: "docker", signal });
		} finally {
			await opened.value.close();
		}
	}

	/** The drift check: the computer's own report, from inspect and from its daemon's hello, against the spec. */
	async #check(spec: ComputerSpec, ref: ComputerRef, report: DockerInspect, host: DockerHost, deadline: string, user: string, daemonPath: string, signal?: AbortSignal): Promise<Result<void>> {
		const proxy = await this.#proxyOf(report, signal);
		if (!proxy.ok) return proxy;
		const opened = await this.#open(ref, signal);
		if (!opened.ok) return opened;
		await opened.value.close();
		const found = drift(spec, report, opened.value.hello, this.#expected(host, deadline, user, daemonPath, proxy.value));
		return found.length === 0 ? ok(undefined) : fail("refused", `it did not match its spec: ${found.join("; ")}`);
	}

	/** What the drift check holds a computer to; daemonPath is the file it binds, the provider's copy of the daemon. */
	#expected(host: DockerHost, deadline: string, user: string, daemonPath: string, proxy?: DockerInspect | null): DriftExpected {
		const { arch, apparmor, selinux } = host;
		const { kind, groups } = this.capabilities();
		return {
			version: DAEMON_VERSION, kind, groups, arch, apparmor, selinux, daemonPath, deadline, user, proxy, egressCode: this.#code, hostAddresses: this.#hostLocal(),
			...(this.#volume === undefined ? {} : { volume: this.#volume }),
		};
	}

	/**
	 * The Docker host's own addresses the egress proxy refuses (its --local): this machine's public ones and
	 * egress.hostAddresses. Create gives them to the proxy, and every read-back holds the proxy to them as they are now.
	 */
	#hostLocal(): string[] {
		return [...new Set([...hostAddresses(), ...(this.#egress.hostAddresses ?? [])])];
	}

	/**
	 * The daemon file a computer binds: the provider's 0755 copy of daemonPath in daemonCache (daemonCopy), so a daemon
	 * installed under any umask runs as any computer user, and the file that is every computer's init sits where only
	 * this user may change it. Always the copy, even of a 0755 daemon, so create and attach have one path to compare.
	 */
	#daemon(): Result<string> {
		// With the volume option, a directory below the volume's root holding computerd (stage.ts), mounted whole at
		// /opt/agentrun: Docker mounts a volume's subpath that is a directory, and nothing leans on a file.
		let path: string;
		if (this.#volume === undefined) {
			const copied = daemonCopy(this.#daemonPath, this.#daemonCache);
			if (!copied.ok) return copied;
			path = copied.value;
		} else {
			const staged = daemonStage(this.#daemonPath, this.#daemonCache, this.#volume);
			if (!staged.ok) return staged;
			path = staged.value.path;
		}
		if (MOUNT_UNSAFE.test(path)) {
			return fail("invalid", `the daemon's copy ${path} has a comma, a double quote or a line break in its path, which a Docker mount cannot hold: give the provider another daemonCache`);
		}
		return ok(path);
	}

	/** With the volume option: the daemon's staged directory a computer mounts at /opt/agentrun, by its subpath in
	 *  HostConfig.Mounts, when it is a verified copy of this provider's daemon (stage.ts daemonVerified); else undefined. */
	#mountedDaemon(report: DockerInspect): string | undefined {
		const volume = this.#volume;
		if (volume === undefined) return undefined;
		const [mount] = (report.HostConfig?.Mounts ?? []).filter((entry) => entry.Target === DAEMON_DIR_IN_COMPUTER && entry.Type === "volume" && entry.Source === volume.name);
		const subpath = (mount?.VolumeOptions as { Subpath?: unknown } | undefined)?.Subpath;
		return typeof subpath === "string" ? daemonVerified(this.#daemonPath, this.#daemonCache, volume, subpath) : undefined;
	}

	/**
	 * The --mount value that puts `path` of this host at `dst`: a bind of it, or, with the volume option, its subpath of
	 * the volume (never the root); a path outside the volume is refused in words, and nothing is made.
	 */
	#mountOf(path: string, dst: string, readonly: boolean): Result<string> {
		const volume = this.#volume;
		if (volume === undefined) return ok(`type=bind,src=${path},dst=${dst}${readonly ? ",readonly" : ""}`);
		const subpath = subpathOf(volume, path);
		if (subpath === undefined) return fail("refused", `mount: ${outsideWords(volume, path, readonly ? "the daemon's copy" : "mount.path")}`);
		return ok(volumeMount(volume, subpath, dst, readonly));
	}

	/** The egress proxy container's inspect for a computer that shows any part of an allowlist, null when it is gone;
	 *  undefined, with no Docker call, for any other computer. */
	async #proxyOf(report: DockerInspect, signal?: AbortSignal): Promise<Result<DockerInspect | null | undefined>> {
		if (!egressShaped(report)) return ok(undefined);
		const found = await this.#inspect([egressNameOf(nameOf(report))], signal);
		return found.ok ? ok(found.value[0] ?? null) : found;
	}

	/**
	 * Why this provider's own interfaces are not the Docker host's, in words, or null when they are: it runs in a
	 * container (containerSigns), or its docker CLI talks to a daemon that is not a local unix socket, as the CLI itself
	 * resolves its context and DOCKER_HOST (`docker context inspect`). A CLI that cannot say is a reason too. Read once.
	 */
	async #elsewhereOf(signal?: AbortSignal): Promise<Result<string | null>> {
		if (this.#elsewhere !== undefined) return ok(this.#elsewhere);
		const sign = containerSigns(this.#egress.hostRoot);
		if (sign !== undefined) return ok((this.#elsewhere = `this provider runs in a container (${sign})`));
		const ran = await this.#run(["context", "inspect", "--format", "{{json .Endpoints.docker.Host}}"], signal);
		if (!ran.ok) return ran;
		let endpoint: unknown;
		try {
			endpoint = ran.value.exitCode === 0 ? JSON.parse(ran.value.stdout) : undefined;
		} catch {
			endpoint = undefined;
		}
		if (typeof endpoint !== "string") {
			const why = (ran.value.stderr.trim() || ran.value.stdout.trim()).split("\n")[0]?.slice(0, 200) ?? "";
			return ok((this.#elsewhere = `the docker CLI could not say where its Docker daemon is (docker context inspect: ${why || `exit ${ran.value.exitCode}`})`));
		}
		this.#elsewhere = endpoint.startsWith("unix://") ? null : `the docker CLI talks to a Docker daemon at ${endpoint.slice(0, 200)}, not a local unix socket`;
		return ok(this.#elsewhere);
	}

	/** The Docker host's architecture and enforcement (hostOf), read by docker info once per provider. */
	async host({ signal }: CallContext = {}): Promise<Result<DockerHost>> {
		if (this.#host) return ok(this.#host);
		const ran = await this.#run(["info", "--format", INFO_FORMAT], signal);
		if (!ran.ok) return ran;
		if (ran.value.exitCode !== 0) return vendorFail("docker",`docker info failed: ${ran.value.stderr.trim()}`);
		let info: unknown;
		try {
			info = JSON.parse(ran.value.stdout);
		} catch {
			return vendorFail("docker",`docker info wrote what is not JSON: ${ran.value.stdout.slice(0, 200)}`);
		}
		this.#host = hostOf(info as Parameters<typeof hostOf>[0]);
		return ok(this.#host);
	}

	/**
	 * The drift check of a computer attach did not make: the spec it was made with, read back from its own report and
	 * held to what check() allows, then inspect and, when it runs, hello, as at create. A computer that passes is
	 * returned with that spec.
	 */
	async #attached(report: DockerInspect, signal?: AbortSignal): Promise<Result<AttachedComputer>> {
		const ref = { id: report.Id ?? "", name: nameOf(report) };
		const host = await this.host({ signal });
		if (!host.ok) return host;
		if (host.value.problems.length > 0) return fail("refused", `host: ${host.value.problems.join("; ")}`);
		const config = report.Config ?? {};
		const limits = report.HostConfig ?? {};
		const found: string[] = [];
		const proxy = await this.#proxyOf(report, signal);
		if (!proxy.ok) return proxy;
		const network = networkOf(report, proxy.value, this.#code, this.#hostLocal());
		// Its own words say what is wrong: an old proxy's say what made it and what to do.
		if (typeof network !== "string" && "other" in network) found.push(`network: ${network.other}`);
		const deadline = config.Labels?.[DEADLINE_LABEL] ?? "";
		const at = Date.parse(deadline);
		if (Number.isNaN(at) || new Date(at).toISOString() !== deadline) {
			found.push(`deadline: the label ${DEADLINE_LABEL} reads ${JSON.stringify(deadline)}, not the ISO time create writes`);
		} else if (at > Date.now() + this.capabilities().maxLifetimeMs + 60_000) found.push(`deadline: ${deadline} is past the 30 days create allows`);
		// The run's folder as the computer has it. The folder on the host is not checked again: it is what is bound.
		const mount = mountOf(report, this.#volume);
		if (mount !== undefined && "other" in mount) found.push(`mount: ${mount.other}, which this provider never makes`);
		const bind = mount !== undefined && "kind" in mount && mount.kind === "bind" ? mount : undefined;
		const spec = {
			image: config.Image,
			lifetimeMs: 1,
			network: typeof network === "string" || "allow" in network ? network : "none",
			cpus: typeof limits.CpuQuota === "number" ? limits.CpuQuota / CPU_PERIOD_US : limits.CpuQuota,
			memoryMb: typeof limits.Memory === "number" ? limits.Memory / (1024 * 1024) : limits.Memory,
			pids: limits.PidsLimit,
			workdir: config.WorkingDir,
			user: config.User,
			...(bind === undefined ? {} : { mount: bind }),
		} as ComputerSpec;
		found.push(...this.#checkSpec({ ...spec, mount: undefined }).map(({ field, message }) => `${field}: ${message}, read back from the computer`));
		const user = userOf(config.User) ?? String(config.User);
		// The copy create binds for this provider's daemon: the same bytes, from any process, have the same path. With the
		// volume option, the staged directory the computer mounts when it is a verified copy (another provider may have
		// published one beside a tree that no longer held), else the one staging uses now.
		const daemon = this.#daemon();
		if (!daemon.ok) return daemon;
		const expected = this.#expected(host.value, deadline, user, this.#mountedDaemon(report) ?? daemon.value, proxy.value);
		found.push(...inspectDrift(spec, report, expected).filter((line) => typeof network === "string" || !("other" in network) || !line.startsWith("network:")));
		let kind: AttachedComputer["spec"]["kind"];
		if (report.State?.Running === true) {
			const opened = await this.#open(ref, signal);
			if (!opened.ok) return opened;
			await opened.value.close();
			found.push(...helloDrift(opened.value.hello, expected));
			kind = opened.value.hello.kind;
		}
		if (found.length > 0) {
			return fail("refused", `the computer ${ref.name} does not match this provider, so attach refuses it and it is left as it is: ${found.join("; ")}`);
		}
		const { image, network: read, cpus, memoryMb, pids, workdir } = spec;
		const readBack = { image, user, network: read, cpus, memoryMb, pids, workdir, deadline: new Date(at), ...(kind === undefined ? {} : { kind }), ...(bind === undefined ? {} : { mount: bind }) };
		return ok({ ...ref, spec: readBack });
	}

	/** The live view: screen.watch on a connection of the watch's own (daemonWatch); a linux computer has no screen. */
	watch(ref: ComputerRef, handlers: ScreenWatchHandlers, options?: WatchOptions): Promise<Result<ScreenWatch>> {
		return daemonWatch(this, ref, handlers, options);
	}

	async connect(ref: ComputerRef): Promise<Result<ComputerConnection>> {
		if (!NAME.test(ref.name)) return fail("invalid", `${ref.name} is not the name of a Docker computer (computer-<12 hex digits>)`);
		const opened = await this.#open(ref);
		if (!opened.ok) {
			// docker exec fails the same way whatever is wrong, so inspect says whether the container stopped. An inspect that
			// fails, or finds it in any other state, adds nothing: it may answer the next connect.
			if (opened.error.code !== "vendor") return opened;
			const found = await this.#inspect([ref.name], AbortSignal.timeout(HELLO_TIMEOUT_MS));
			const status = found.ok ? found.value[0]?.State?.Status : undefined;
			return status === "exited" || status === "dead" ? { ok: false, error: { ...opened.error, standing: "stopped" } } : opened;
		}
		const { kind, groups } = this.capabilities();
		const found = helloDrift(opened.value.hello, { version: DAEMON_VERSION, kind, groups });
		if (found.length === 0) return opened;
		await opened.value.close();
		return fail("refused", `the daemon in ${ref.name} does not match this provider: ${found.join("; ")}`);
	}

	/** One connection to the computer's daemon, after hello, unchecked. */
	async #open(ref: ComputerRef, signal?: AbortSignal): Promise<Result<ComputerConnection>> {
		const child = spawn(this.#docker, ["exec", "-i", ref.name, DAEMON_IN_COMPUTER, "stdio"], { env: this.#env, stdio: ["pipe", "pipe", "pipe"] });
		let stderr = "";
		child.stderr.on("data", (chunk: Buffer) => {
			stderr = (stderr + chunk.toString("utf8")).slice(-4096);
		});
		child.on("error", (error) => {
			stderr ||= error.message;
		});
		const exited = new Promise<void>((done) => child.once("close", () => done()));
		const client = new DaemonClient({ readable: child.stdout, writable: child.stdin });
		const close = async () => {
			client.close();
			const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
			await exited;
			clearTimeout(timer);
		};
		const timeout = AbortSignal.timeout(HELLO_TIMEOUT_MS);
		const either = signal ? AbortSignal.any([signal, timeout]) : timeout;
		const hello = await client.call("hello", { client: `@parcha/agentrun-computer ${VERSION}` }, { signal: either });
		if (!hello.ok) {
			await close();
			if (signal?.aborted) return fail("aborted", `hello to the daemon in ${ref.name} was aborted`);
			if (hello.error.code === "aborted") return fail("timeout", `the daemon in ${ref.name} did not answer hello within ${HELLO_TIMEOUT_MS / 1000} s`);
			if (hello.error.code !== "gone" || hello.error.unasked) return hello;
			const words = stderr.trim() || hello.error.message;
			const why = `cannot reach the daemon in ${ref.name}: ${words}`;
			return withBrought(noSuchContainer(words) ? fail("not_found", why) : vendorFail("docker", why), hello.error);
		}
		return ok({ client, hello: hello.value, close });
	}

	async attach(ref: { id: string } | { labels: Record<string, string> }, { signal }: CallContext = {}): Promise<Result<AttachedComputer>> {
		const given = (typeof ref === "object" && ref !== null ? ref : {}) as { id?: unknown; labels?: unknown };
		if ((given.id === undefined) === (given.labels === undefined)) return fail("invalid", "attach takes { id } or { labels }, one of them");
		if (given.id !== undefined) {
			const id = given.id;
			if (typeof id !== "string" || !(NAME.test(id) || ID.test(id))) {
				return fail("invalid", `${String(id)} is neither a Docker computer's name (computer-<12 hex digits>) nor a container id (12 to 64 hex digits)`);
			}
			const found = await this.#inspect([id], signal);
			if (!found.ok) return found;
			const [report] = found.value;
			// Docker resolves a name before an id prefix, so what it found must be what was asked for.
			const same = report !== undefined && (NAME.test(id) ? nameOf(report) === id : report.Id?.startsWith(id) === true);
			if (!same || !ours(report) || typeof report.Id !== "string") return fail("not_found", `no Docker computer has the id ${id}`);
			return this.#attached(report, signal);
		}
		const problem = filterProblem(given.labels);
		if (problem) return fail("invalid", problem);
		const labels = given.labels as Record<string, string>;
		if (Object.keys(labels).length === 0) return fail("invalid", "attach by labels needs at least one label");
		const listed = await this.list(labels, { signal });
		if (!listed.ok) return listed;
		const matches = listed.value.map((info) => info.ref);
		const words = JSON.stringify(labels);
		if (matches.length === 0) return fail("not_found", `no Docker computer has the labels ${words}`);
		if (matches.length > 1) return fail("invalid", `${matches.length} computers match the labels ${words}: ${matches.map((m) => m.name).join(", ")}`);
		const match = matches[0] as ComputerRef;
		const found = await this.#inspect([match.id], signal);
		if (!found.ok) return found;
		const [report] = found.value;
		if (report === undefined || report.Id !== match.id || !ours(report)) return fail("not_found", `no Docker computer has the labels ${words}`);
		return this.#attached(report, signal);
	}

	/**
	 * Settings' test: one docker ps by the provider's own label on this Docker host, which makes nothing. The count is the
	 * names of its making that ps lists, with no inspect of each.
	 */
	async testConnection({ signal }: CallContext = {}): Promise<Result<{ detail: string }>> {
		const ran = await this.#run(["ps", "-a", "--no-trunc", "--filter", `label=${COMPUTER_LABEL}=1`, "--format", "{{.Names}}"], signal);
		if (!ran.ok) return countTested("Docker", ran);
		if (ran.value.exitCode !== 0) return countTested("Docker", vendorFail("docker",`docker ps failed: ${ran.value.stderr.trim()}`));
		const names = ran.value.stdout.split("\n").map((line) => line.trim());
		return countTested("Docker", ok({ count: names.filter((name) => NAME.test(name)).length }));
	}

	async list(labels: Record<string, string>, { signal }: CallContext = {}): Promise<Result<ComputerInfo[]>> {
		const problem = filterProblem(labels);
		if (problem) return fail("invalid", problem);
		const args = ["ps", "-a", "--no-trunc", "--filter", `label=${COMPUTER_LABEL}=1`];
		for (const [key, value] of Object.entries(labels)) args.push("--filter", `label=${key}=${value}`);
		const ran = await this.#run([...args, "--format", "{{.ID}}"], signal);
		if (!ran.ok) return ran;
		if (ran.value.exitCode !== 0) return vendorFail("docker",`docker ps failed: ${ran.value.stderr.trim()}`);
		const ids = ran.value.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
		const infos: ComputerInfo[] = [];
		const local = this.#hostLocal();
		for (let at = 0; at < ids.length; at += INSPECT_BATCH) {
			// A computer removed between ps and inspect is left out.
			const found = await this.#inspect(ids.slice(at, at + INSPECT_BATCH), signal, LIST_FORMAT);
			if (!found.ok) return found;
			const computers = found.value.filter(ours);
			// The allowlist computers' proxies, in one inspect: each read-back holds the list its proxy runs with.
			const shaped = computers.filter(egressShaped).map((report) => egressNameOf(nameOf(report)));
			const proxies = new Map<string, DockerInspect>();
			if (shaped.length > 0) {
				const read = await this.#inspect(shaped, signal);
				if (!read.ok) return read;
				for (const proxy of read.value) proxies.set(nameOf(proxy), proxy);
			}
			infos.push(...computers.map((report) => infoOf(report, egressShaped(report) ? (proxies.get(egressNameOf(nameOf(report))) ?? null) : undefined, this.#code, local, this.#volume)));
		}
		return ok(infos);
	}

	/**
	 * The janitor's second pass (sweep calls it after the computers): every egress proxy container and egress volume
	 * labelled EGRESS_LABEL, and with all of `labels`, whose computer is not there, read by its name right before that
	 * part's removal, and that is past its deadline label (or the label is missing or unreadable, fail closed) or older
	 * than a create could take (#leftoverGraceMs). Per part, in this order: its labels and age; then `mine`, when given
	 * (serve's: a run of its own store that no claim holds); then its computer, by name (there, or a read that fails,
	 * keeps the part); then its removal by what its label found, a proxy before its volume, never by a name alone.
	 * `mine` comes before the computer so a create under the caller's claim that finishes between the two reads is seen:
	 * once the caller says no claim holds the run, nothing at that claim makes the computer, and a later claim's computer
	 * has another name. A part with an owner label is never removed: Docker makes no agent's computer (no persistence),
	 * so that label is a caller's, never a run's leftover. Returns the names removed, a volume's as "<name> (volume)".
	 * With `claimsBelow` (releaseOlder's: `labels` must name the run), a part of the run whose epoch label reads below it
	 * is an ended claim's, whose create is over: its age is not asked. Its computer is still read, and one there keeps it.
	 */
	async sweepLeftovers({ labels = {}, now = new Date(), signal, mine, claimsBelow }: { labels?: Record<string, string>; now?: Date; signal?: AbortSignal; mine?: (labels: Record<string, string>) => boolean | Promise<boolean>; claimsBelow?: number } = {}): Promise<Result<string[]>> {
		const problem = filterProblem(labels) ?? (claimsBelow === undefined ? undefined : (runProblem(labels[RUN_LABEL]) ?? epochProblem(claimsBelow)));
		if (problem) return fail("invalid", problem);
		const filters = [`label=${EGRESS_LABEL}`, ...Object.entries(labels).map(([key, value]) => `label=${key}=${value}`)].flatMap((filter) => ["--filter", filter]);
		const lines = (stdout: string) => stdout.split("\n").map((line) => line.trim()).filter(Boolean);
		const at = now.getTime();
		const grace = this.#leftoverGraceMs();
		// The computer a part was made for, when its labels and age allow it to be a leftover at all.
		const candidate = (labelsOf: Record<string, string> | null | undefined, created: unknown): string | undefined => {
			const owner = labelsOf?.[EGRESS_LABEL];
			if (typeof owner !== "string" || !NAME.test(owner)) return undefined;
			if (labelsOf?.[OWNER_LABEL] !== undefined || labelsOf?.[OWNER_SERVER_LABEL] !== undefined) return undefined;
			if (claimsBelow !== undefined) {
				const epoch = epochOf(labelsOf ?? undefined);
				if (epoch.ok && epoch.value < claimsBelow) return owner;
			}
			const deadline = Date.parse(labelsOf?.[DEADLINE_LABEL] ?? "");
			if (Number.isNaN(deadline) || deadline <= at) return owner;
			const made = typeof created === "string" ? Date.parse(created) : Number.NaN;
			return Number.isNaN(made) || at - made > grace ? owner : undefined;
		};
		// The caller's, when it says whose are its own: by the labels the leftover carries.
		const owned = async (labelsOf: Record<string, string> | null | undefined) => mine === undefined || (await mine({ ...(labelsOf ?? {}) })) === true;
		// Whether computer `name` is gone, read now: a container of that name, or a read that fails, says it is not.
		const gone = async (name: string): Promise<Result<boolean>> => {
			const found = await this.#inspect([name], signal);
			if (!found.ok) return signal?.aborted ? found : ok(false);
			return ok(found.value.length === 0);
		};
		// A part to remove: a candidate, the caller's, and its computer gone, read in that order.
		const removable = async (labelsOf: Record<string, string> | null | undefined, created: unknown): Promise<Result<boolean>> => {
			const computer = candidate(labelsOf, created);
			if (computer === undefined || !(await owned(labelsOf))) return ok(false);
			return gone(computer);
		};
		const removed: string[] = [];
		const ps = await this.#run(["ps", "-a", "--no-trunc", ...filters, "--format", "{{.ID}}"], signal);
		if (!ps.ok) return ps;
		if (ps.value.exitCode !== 0) return vendorFail("docker",`docker ps for egress proxies failed: ${ps.value.stderr.trim()}`);
		const ids = lines(ps.value.stdout);
		for (let from = 0; from < ids.length; from += INSPECT_BATCH) {
			const found = await this.#inspect(ids.slice(from, from + INSPECT_BATCH), signal);
			if (!found.ok) return found;
			for (const proxy of found.value) {
				if (typeof proxy.Id !== "string") continue;
				const take = await removable(proxy.Config?.Labels, (proxy as { Created?: unknown }).Created);
				if (!take.ok) return take;
				if (!take.value) continue;
				const ran = await this.#run(["rm", "--force", proxy.Id], signal);
				if (!ran.ok) return ran;
				const gone = await this.#gone(ran.value, proxy.Id, `docker rm of the egress proxy ${nameOf(proxy)}`, AbortSignal.timeout(this.#settleBounds.settleMs), signal);
				if (!gone.ok) return gone;
				removed.push(nameOf(proxy));
			}
		}
		const ls = await this.#run(["volume", "ls", ...filters, "--format", "{{.Name}}"], signal);
		if (!ls.ok) return ls;
		if (ls.value.exitCode !== 0) return vendorFail("docker",`docker volume ls for egress volumes failed: ${ls.value.stderr.trim()}`);
		const names = lines(ls.value.stdout);
		for (let from = 0; from < names.length; from += INSPECT_BATCH) {
			const read = await this.#run(["volume", "inspect", "--format", "{{json .}}", ...names.slice(from, from + INSPECT_BATCH)], signal);
			if (!read.ok) return read;
			for (const line of lines(read.value.stdout)) {
				let volume: { Name?: unknown; Labels?: Record<string, string> | null; CreatedAt?: unknown };
				try {
					volume = JSON.parse(line);
				} catch {
					return vendorFail("docker",`docker volume inspect wrote a line that is not JSON: ${line.slice(0, 200)}`);
				}
				if (typeof volume.Name !== "string") continue;
				const take = await removable(volume.Labels, volume.CreatedAt);
				if (!take.ok) return take;
				if (!take.value) continue;
				const ran = await this.#run(["volume", "rm", "--force", volume.Name], signal);
				if (!ran.ok) return ran;
				if (ran.value.exitCode !== 0) return vendorFail("docker",`docker volume rm ${volume.Name} failed: ${ran.value.stderr.trim()}`);
				removed.push(`${volume.Name} (volume)`);
			}
		}
		return ok(removed);
	}

	/**
	 * How long a proxy or volume with no computer may be a create under way: its ready wait, and two minutes more. It
	 * holds because no pull happens inside it: create pulls both images before it makes the volume, and both docker runs
	 * take --pull never, so from the volume to the computer it waits on the proxy's ready line and two local starts.
	 */
	#leftoverGraceMs(): number {
		return Math.max(this.#egress.readyMs, EGRESS_READY_MS) + 120_000;
	}

	async network(ref: ComputerRef, policy?: NetworkSpec, { signal }: CallContext = {}): Promise<Result<NetworkPolicy>> {
		if (!NAME.test(ref?.name)) return fail("invalid", `${ref?.name} is not the name of a Docker computer (computer-<12 hex digits>)`);
		let asked: NetworkSpec | undefined = policy;
		if (typeof policy === "object" && policy !== null && "allow" in policy) {
			const allow = allowOf(policy.allow);
			if ("problem" in allow) return fail("refused", `${allow.problem}; ${FIXED}`);
			asked = { allow: allow.list };
		} else if (policy !== undefined && policy !== "none" && policy !== "open") return fail("refused", `${FIXED}; ${NETWORKS}`);
		const found = await this.#inspect([ref.name], signal);
		if (!found.ok) return found;
		const [report] = found.value;
		if (report === undefined || !ours(report)) return fail("not_found", `no Docker computer is named ${ref.name}`);
		const proxy = await this.#proxyOf(report, signal);
		if (!proxy.ok) return proxy;
		const current = networkOf(report, proxy.value, this.#code, this.#hostLocal());
		if (asked === undefined || samePolicy(asked, current)) return ok(current);
		return fail("refused", `${FIXED}: ${ref.name} has network ${policyWords(current)}, not ${policyWords(asked)}`);
	}

	/**
	 * Stops or deletes the computer, then its egress proxy, found by its label (EGRESS_LABEL=<name>), and on delete its
	 * egress volume, found the same way: a container or volume of the proxy's name without that label is never touched.
	 * Each is ok when already gone, or once gone when Docker answers that its removal is already in progress (#gone).
	 */
	async release(ref: ComputerRef, how: ReleaseHow): Promise<Result<void>> {
		if (!NAME.test(ref.name)) return fail("invalid", `${ref.name} is not the name of a Docker computer (computer-<12 hex digits>)`);
		if (how !== "stop" && how !== "delete") return fail("invalid", `release is "stop" or "delete", not ${String(how)}`);
		// A deleted computer's request is spent: the same request id again is refused, never made a second time.
		if (how === "delete") this.#requests.end(ref.name);
		return this.#remove(ref, how);
	}

	/**
	 * An allowlist proxy and its volume that one create made for a computer it never ran: each only when it carries that
	 * create's attempt (ATTEMPT_LABEL) with the computer's egress label, found by both as release finds a proxy, the
	 * proxy removed by its id. One another create of the request made stays. Bounded by settleMs, never the caller's
	 * signal, which may have ended.
	 */
	async #removeProxy(name: string, attempt: string): Promise<Result<void>> {
		const proxy = egressNameOf(name);
		const bound = AbortSignal.timeout(this.#settleBounds.settleMs);
		const filters = ["--filter", `label=${EGRESS_LABEL}=${name}`, "--filter", `label=${ATTEMPT_LABEL}=${attempt}`];
		const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);
		const found = await this.#run(["ps", "-a", "--no-trunc", ...filters, "--format", "{{.ID}}"], bound);
		if (!found.ok) return found;
		if (found.value.exitCode !== 0) return vendorFail("docker", `docker ps for ${proxy} failed: ${found.value.stderr.trim()}`);
		for (const id of lines(found.value.stdout)) {
			const container = await this.#run(["rm", "--force", id], bound);
			if (!container.ok) return container;
			const gone = await this.#gone(container.value, id, `docker rm ${proxy}`, bound);
			if (!gone.ok) return gone;
		}
		const volumes = await this.#run(["volume", "ls", ...filters, "--format", "{{.Name}}"], bound);
		if (!volumes.ok) return volumes;
		if (volumes.value.exitCode !== 0) return vendorFail("docker", `docker volume ls for ${proxy} failed: ${volumes.value.stderr.trim()}`);
		for (const volume of lines(volumes.value.stdout)) {
			const removed = await this.#run(["volume", "rm", "--force", volume], bound);
			if (!removed.ok) return removed;
			if (removed.value.exitCode !== 0) return vendorFail("docker", `docker volume rm ${volume} failed: ${removed.value.stderr.trim()}`);
		}
		return ok(undefined);
	}

	/** Of the volumes named, the ones there that carry the attempt (ATTEMPT_LABEL); one that is not there is left out. */
	async #volumesOf(names: string[], attempt: string, signal: AbortSignal): Promise<Result<string[]>> {
		if (names.length === 0) return ok([]);
		const ran = await this.#run(["volume", "inspect", "--format", "{{json .}}", ...names], signal);
		if (!ran.ok) return ran;
		const errors = ran.value.stderr.split("\n").filter((line) => line.trim() !== "" && !/no such volume/i.test(line));
		if (ran.value.exitCode !== 0 && errors.length > 0) return vendorFail("docker", `docker volume inspect failed: ${errors.join("; ")}`);
		const mine: string[] = [];
		for (const line of ran.value.stdout.split("\n").filter((one) => one.trim() !== "")) {
			let volume: { Name?: unknown; Labels?: Record<string, string> | null };
			try {
				volume = JSON.parse(line);
			} catch {
				return vendorFail("docker", `docker volume inspect wrote a line that is not JSON: ${line.slice(0, 200)}`);
			}
			if (typeof volume.Name === "string" && volume.Labels?.[ATTEMPT_LABEL] === attempt) mine.push(volume.Name);
		}
		return ok(mine);
	}

	/**
	 * What one create made under the name, removed after its computer's docker run failed or was cut off: the container
	 * that carries its attempt (ATTEMPT_LABEL), and the allowlist proxy and volume it made (#removeProxy). A container
	 * another create of the request made under the name, in another process or before this one, is left as it is, with
	 * its proxy and volume: true then. The look is bounded (settleMs), never the caller's signal, which may have ended.
	 */
	async #removeAttempt(name: string, attempt: string): Promise<Result<boolean>> {
		const found = await this.#inspect([name], AbortSignal.timeout(this.#settleBounds.settleMs));
		if (!found.ok) return found;
		const report = found.value.find((one) => nameOf(one) === name);
		const mine = report?.Config?.Labels?.[ATTEMPT_LABEL] === attempt;
		// By the id looked at, never by the name, which another create may hold by the time rm runs.
		// The proxy and volume go whether or not the computer could be removed: the computer's failure is the answer.
		let computer: Result<void> = ok(undefined);
		if (mine) {
			const bound = AbortSignal.timeout(this.#settleBounds.settleMs);
			const removed = await this.#run(["rm", "--force", "--volumes", String(report.Id)], bound);
			computer = removed.ok ? await this.#gone(removed.value, String(report.Id), `docker rm ${name}`, bound) : removed;
		}
		const proxy = await this.#removeProxy(name, attempt);
		if (!computer.ok) return computer;
		return proxy.ok ? ok(report !== undefined && !mine) : proxy;
	}

	/**
	 * release's work, which create also does for what it made before its computer ran (its request is not spent). Its
	 * egress proxies are found by their label first, and a delete removes the computer and them in one docker rm, which
	 * Docker's CLI sends together: a teardown cut off once that call is made (its process ended) leaves no proxy running
	 * without its computer, and one cut off before it leaves both, for the janitor. A container that call did not remove
	 * is asked again alone and waited for (#gone). Neither part's failure keeps the other from being removed (a computer
	 * whose removal fails still has its proxy and volume removed): the first failure, the computer's before its proxy's,
	 * is the answer. A stop stops the computer, then its proxies, the same way.
	 */
	async #remove(ref: ComputerRef, how: "stop" | "delete"): Promise<Result<void>> {
		const label = `label=${EGRESS_LABEL}=${ref.name}`;
		const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);
		const proxies = await this.#run(["ps", "-a", "--no-trunc", "--filter", label, "--format", "{{.ID}}"]);
		const listed: Result<string[]> = !proxies.ok ? proxies : proxies.value.exitCode !== 0 ? vendorFail("docker", `docker ps for ${ref.name}'s egress proxy failed: ${proxies.value.stderr.trim()}`) : ok(lines(proxies.value.stdout));
		const ids = listed.ok ? listed.value : [];
		const proxyWords = `${ref.name}'s egress proxy`;
		// Every failure, in the order met: the first is the answer.
		const failures: ComputerError[] = [];
		const add = (result: Result<unknown>) => {
			if (!result.ok) failures.push(result.error);
		};
		const parts = (verb: string): [string, string][] => [[ref.name, `docker ${verb} ${ref.name}`], ...ids.map((id): [string, string] => [id, `docker ${verb} of ${proxyWords}`])];
		// The volume Docker made for the computer's egress mount, where its docker run found none (its create's proxy and
		// volume were removed first: a docker run that landed after its create was cut off and its parts swept). The mount
		// carries the volume's labels (egressMountArg), so the label's pass below and every sweep find that volume. A
		// computer made before the mount carried them has one with no label, which the label's pass never finds: it is read
		// off the computer's own mount before the computer goes, only when the computer has no proxy, and removed after the
		// computer, only while unlabelled. A read that fails removes nothing: with the computer gone, no later delete could
		// find that volume, so the computer stays for the next one.
		const unlabelled = how === "delete" && listed.ok && ids.length === 0 ? await this.#egressMount(ref.name) : ok(undefined);
		if (!unlabelled.ok) return failAs(unlabelled.error, `${ref.name} was not removed: its egress mount could not be read, ${unlabelled.error.message}`);
		if (how === "delete") {
			const all = await this.#run(["rm", "--force", "--volumes", ref.name, ...ids]);
			if (!all.ok) add(all);
			// Each one that call did not remove, asked again alone: one gone answers No such container, one whose removal is
			// under way is waited for, and any other answer is its failure in words.
			else if (all.value.exitCode !== 0) {
				for (const [key, what] of parts("rm")) {
					const again = await this.#run(["rm", "--force", ...(key === ref.name ? ["--volumes"] : []), key]);
					const gone = again.ok ? await this.#gone(again.value, key, what, AbortSignal.timeout(this.#settleBounds.settleMs)) : again;
					add(gone);
				}
			}
		} else {
			for (const [key, what] of parts("stop")) {
				const ran = await this.#run(["stop", key]);
				const gone = ran.ok ? await this.#gone(ran.value, key, what, AbortSignal.timeout(this.#settleBounds.settleMs)) : ran;
				add(gone);
			}
		}
		add(listed);
		if (how === "delete") {
			const volumes = await this.#run(["volume", "ls", "--filter", label, "--format", "{{.Name}}"]);
			if (!volumes.ok) add(volumes);
			else if (volumes.value.exitCode !== 0) add(vendorFail("docker", `docker volume ls for ${ref.name}'s egress volume failed: ${volumes.value.stderr.trim()}`));
			else {
				for (const volume of lines(volumes.value.stdout)) {
					const removed = await this.#run(["volume", "rm", "--force", volume]);
					if (!removed.ok) add(removed);
					else if (removed.value.exitCode !== 0) add(vendorFail("docker", `docker volume rm ${volume} failed: ${removed.value.stderr.trim()}`));
				}
			}
			if (unlabelled.value !== undefined) add(await this.#removeUnlabelled(unlabelled.value));
		}
		const [first] = failures;
		return first === undefined ? ok(undefined) : { ok: false, error: first };
	}

	/**
	 * The volume of computer `name`'s egress mount, read off the computer: one of its proxy's name at EGRESS_MOUNT.
	 * Undefined when the computer is gone or mounts none. Whether it is labelled is #removeUnlabelled's to read.
	 */
	async #egressMount(name: string): Promise<Result<string | undefined>> {
		const volume = egressNameOf(name);
		const found = await this.#inspect([name], AbortSignal.timeout(this.#settleBounds.settleMs));
		if (!found.ok) return found;
		const mounted = found.value.some((report) => nameOf(report) === name && (report.Mounts ?? []).some((mount) => mount.Type === "volume" && mount.Name === volume && mount.Destination === EGRESS_MOUNT));
		return ok(mounted ? volume : undefined);
	}

	/** The volume `volume` (#egressMount's), removed once its computer is gone, and only while it carries no label: one
	 *  Docker made at the computer's run because none was there (create labels every volume it makes). A labelled one is
	 *  the label's pass's, gone by now. */
	async #removeUnlabelled(volume: string): Promise<Result<void>> {
		const bound = AbortSignal.timeout(this.#settleBounds.settleMs);
		const read = await this.#run(["volume", "inspect", "--format", "{{json .}}", volume], bound);
		if (!read.ok) return read;
		if (read.value.exitCode !== 0) return /no such volume/i.test(read.value.stderr) ? ok(undefined) : vendorFail("docker", `docker volume inspect ${volume} failed: ${read.value.stderr.trim()}`);
		let found: { Name?: unknown; Labels?: unknown };
		try {
			found = JSON.parse(read.value.stdout.trim());
		} catch {
			return vendorFail("docker", `docker volume inspect wrote a line that is not JSON: ${read.value.stdout.slice(0, 200)}`);
		}
		const labels = found?.Labels;
		if (found?.Name !== volume || (labels !== null && labels !== undefined && (typeof labels !== "object" || Object.keys(labels).length > 0))) return ok(undefined);
		const removed = await this.#run(["volume", "rm", volume], bound);
		if (!removed.ok) return removed;
		return removed.value.exitCode === 0 || /no such volume/i.test(removed.value.stderr) ? ok(undefined) : vendorFail("docker", `docker volume rm ${volume} failed: ${removed.value.stderr.trim()}`);
	}

	/**
	 * Whether the docker rm (or stop) that answered `ran` left container `key` gone, `what` naming the call: ok on exit 0
	 * or "No such container". "Removal of container ... is already in progress" means another removal of it is under way,
	 * so it is going away: it is looked for, SETTLE_EVERY_MS apart, until it is gone (ok), the caller's `signal` aborts
	 * (aborted), or `bound` runs out with it still there (a failure that names it). Every other answer is the failure it is.
	 * `bound` is the settleMs bound every caller passes (default SETTLE_MS), which the failure's words name: never a time
	 * measured here, which a late wake-up would overstate.
	 */
	async #gone(ran: Ran, key: string, what: string, bound: AbortSignal, signal?: AbortSignal): Promise<Result<void>> {
		if (ran.exitCode === 0 || noSuchContainer(ran.stderr)) return ok(undefined);
		if (!removalUnderWay(ran.stderr)) return vendorFail("docker", `${what} failed: ${ran.stderr.trim()}`);
		const either = signal ? AbortSignal.any([signal, bound]) : bound;
		for (;;) {
			const look = await this.#inspect([key], either, "{{json .Id}}");
			if (look.ok && look.value.length === 0) return ok(undefined);
			if (signal?.aborted) return fail("aborted", `${what} was aborted while docker was still removing ${key}`);
			if (bound.aborted) return vendorFail("docker", `${what} failed: docker answered that the removal of ${key} was already in progress, and it was still there when the ${this.#settleBounds.settleMs / 1000} s bound ran out`);
			if (!look.ok) return look;
			await sleep(SETTLE_EVERY_MS, undefined, { signal: either }).catch(() => undefined);
		}
	}

	/** Inspects containers by name or id, whole or only the fields a format names; one that is gone is left out. */
	async #inspect(keys: string[], signal?: AbortSignal, format = "{{json .}}"): Promise<Result<DockerInspect[]>> {
		const ran = await this.#run(["inspect", "--type", "container", "--format", format, ...keys], signal);
		if (!ran.ok) return ran;
		const { exitCode, stdout, stderr } = ran.value;
		const errors = stderr.split("\n").filter((line) => line.trim() !== "" && !noSuchContainer(line));
		if (exitCode !== 0 && errors.length > 0) return vendorFail("docker",`docker inspect failed: ${errors.join("; ")}`);
		const found: DockerInspect[] = [];
		for (const line of stdout.split("\n").filter((line) => line.trim() !== "")) {
			try {
				found.push(JSON.parse(line) as DockerInspect);
			} catch {
				return vendorFail("docker",`docker inspect wrote a line that is not JSON: ${line.slice(0, 200)}`);
			}
		}
		return ok(found);
	}

	#run(args: string[], signal?: AbortSignal): Promise<Result<Ran>> {
		return new Promise((done) => {
			execFile(this.#docker, args, { env: this.#env, signal, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
				if (error === null) return done(ok({ exitCode: 0, stdout, stderr }));
				if (error.name === "AbortError") return done(fail("aborted", `docker ${args[0]} was aborted`));
				if (typeof error.code === "number") return done(ok({ exitCode: error.code, stdout, stderr }));
				if (error.code === "ENOENT") return done(vendorFail("docker",`the docker CLI (${this.#docker}) was not found`));
				done(vendorFail("docker",`docker ${args[0]} failed: ${error.message}`));
			});
		});
	}
}

function labelProblem(key: string, value: unknown): string | undefined {
	if (typeof value !== "string") return `the label ${key} must be a string`;
	if (key.includes("\0") || value.includes("\0")) return `the label ${JSON.stringify(key)}: ${NUL}`;
	if (key === "" || key.includes("=")) return `the label name "${key}" must be non-empty and have no "="`;
	if (key === COMPUTER_LABEL || key.startsWith(`${COMPUTER_LABEL}.`)) return `the label ${key} is in the provider's own namespace (${COMPUTER_LABEL})`;
	return undefined;
}

/** Why labels cannot be a docker ps filter, or undefined when they can. */
function filterProblem(labels: unknown): string | undefined {
	if (typeof labels !== "object" || labels === null || Array.isArray(labels)) return "labels must map names to strings";
	for (const [key, value] of Object.entries(labels)) {
		if (typeof value !== "string") return `the label ${key} must be a string`;
		if (key.includes("\0") || value.includes("\0")) return `the label ${JSON.stringify(key)}: a NUL byte cannot be passed to docker`;
		if (key === "" || key.includes("=")) return `the label name "${key}" must be non-empty and have no "="`;
	}
	return undefined;
}

/** A computer as list() reports it. The deadline counts only as the provider writes it, an ISO time; an allowlist's
 *  proxy must refuse each of `local`, the Docker host's own addresses. */
function infoOf(report: DockerInspect, proxy: DockerInspect | null | undefined, code: EgressCode, local: readonly string[], volume?: DockerVolume): ComputerInfo {
	const labels = { ...(report.Config?.Labels ?? {}) };
	const written = labels[DEADLINE_LABEL];
	const at = written === undefined ? Number.NaN : Date.parse(written);
	const deadline = Number.isNaN(at) || new Date(at).toISOString() !== written ? undefined : new Date(at);
	const state = report.State?.Running === true ? "running" : "stopped";
	const mount: MountReadBack | undefined = mountOf(report, volume);
	return { ref: { id: report.Id ?? "", name: nameOf(report) }, labels, deadline, state, network: networkOf(report, proxy, code, local), ...(mount === undefined ? {} : { mount }) };
}

/** The longest delay Node's timers, and so AbortSignal.timeout, hold: 2^31 - 1 ms. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * The settleMs and settleQuietMs options as #settle's bounds, with their defaults (SETTLE_MS, SETTLE_QUIET_MS), or a throw
 * in words: each is a whole number of milliseconds above 0 that a timer can hold. The one place the defaults are applied:
 * the constructor and settleWords both read it. Exported for its test, which reads the defaults instead of waiting them out.
 */
export function settleBoundsOf({ settleMs = SETTLE_MS, settleQuietMs = SETTLE_QUIET_MS }: Pick<DockerProviderOptions, "settleMs" | "settleQuietMs">): SettleBounds {
	for (const [name, ms] of [["settleMs", settleMs], ["settleQuietMs", settleQuietMs]] as const) {
		if (!Number.isSafeInteger(ms) || ms <= 0 || ms > MAX_TIMER_MS) throw new Error(`the provider's ${name} must be a whole number of milliseconds above 0 and at most ${MAX_TIMER_MS}, not ${ms}`);
	}
	return { settleMs, quietMs: settleQuietMs };
}

/** The egress options with their defaults, or a throw in words. */
function egressOptionsOf({ image = EGRESS_IMAGE, hint, readyMs = EGRESS_READY_MS, hostAddresses: given, hostRoot = "/", maxTunnels }: DockerEgressOptions): {
	image: string;
	hint?: string;
	readyMs: number;
	hostAddresses?: string[];
	hostRoot: string;
	maxTunnels?: number;
} {
	if (typeof hostRoot !== "string" || !hostRoot.startsWith("/")) throw new Error(`the egress proxy's hostRoot must be an absolute path, not ${JSON.stringify(hostRoot)}`);
	if (typeof image !== "string" || image.trim() === "" || image.startsWith("-") || image.includes("\0")) {
		throw new Error(`the egress proxy's image ${JSON.stringify(image)} must name an image, such as ${EGRESS_IMAGE}`);
	}
	// The hint goes into a status line, which carries printable ASCII only.
	if (hint !== undefined && (typeof hint !== "string" || !/^[\x20-\x7e]*$/.test(hint))) throw new Error("the egress proxy's hint must be printable ASCII: it goes into a status line");
	if (!Number.isSafeInteger(readyMs) || readyMs <= 0 || readyMs > MAX_TIMER_MS) {
		throw new Error(`the egress proxy's readyMs must be a whole number of milliseconds above 0 and at most ${MAX_TIMER_MS}, not ${readyMs}`);
	}
	if (given !== undefined && !(Array.isArray(given) && given.every((address) => typeof address === "string" && addressBytes(address) !== undefined && !address.includes(",")))) {
		throw new Error(`the egress proxy's hostAddresses must be a list of IP addresses, such as ["93.184.215.20"], not ${JSON.stringify(given)}`);
	}
	if (maxTunnels !== undefined && (!Number.isSafeInteger(maxTunnels) || maxTunnels < 1 || maxTunnels > MAX_TUNNELS_CEILING)) {
		throw new Error(`the egress proxy's maxTunnels must be a whole number from 1 to ${MAX_TUNNELS_CEILING}, not ${JSON.stringify(maxTunnels)}`);
	}
	return {
		image,
		readyMs,
		hostRoot,
		...(hint === undefined ? {} : { hint }),
		...(given === undefined ? {} : { hostAddresses: [...given] }),
		...(maxTunnels === undefined ? {} : { maxTunnels }),
	};
}

/**
 * Why an allowlist is refused when this provider's own interfaces are not the Docker host's: the proxy refuses the host's
 * own addresses as this-host only when it knows them, and here it does not.
 */
function elsewhereWords(why: string): string {
	return `${why}, so this provider's own interfaces are not the Docker host's, and the egress proxy could not refuse the host's own addresses: pass them as egress.hostAddresses, or ask for network none`;
}

/** Whether a spec's network is an allowlist. */
const isAllow = (network: unknown): network is { allow: unknown } => typeof network === "object" && network !== null && "allow" in network;

/**
 * Why an allowlist is refused on a host that remaps user ids: the egress volume's tmpfs owner and the proxy's code are
 * ids of the host, and the computer's user and its proxy run as other ones there, so the proxy could not make its socket
 * or the computer reach it. The provider does not guess the mapping.
 */
function remapAllowWords(remap: "userns" | "rootless"): string {
	return (
		`this Docker host remaps user ids (${remap === "userns" ? "userns-remap" : "rootless Docker"}), so the egress volume and the proxy's code are ` +
		"owned by host ids the computer's user does not map to, and the provider cannot give it open or an allowlist, each through that proxy: ask for network none, " +
		"or use a Docker host that does not remap ids"
	);
}

/**
 * Why a bind is refused on a host that remaps user ids. The computer's uid is then another uid on the host (one Docker
 * picks from /etc/subuid), so the folder's owner and mode say nothing about whether the computer can write it; the
 * provider does not guess the mapping, and never changes the folder.
 */
function remapWords(remap: "userns" | "rootless", path: string): string {
	return (
		`this Docker host remaps user ids (${remap === "userns" ? "userns-remap" : "rootless Docker"}), so the run folder's owner on the host is not the ` +
		`computer's user, and the provider cannot tell whether the computer can write ${path}; it never changes the folder: ` +
		"bind the run folder on a Docker host that does not remap ids"
	);
}

/**
 * Why the computer's user cannot write the run folder it would bind, or undefined when it can. The kernel picks one
 * class of the mode, the owner's, the group's or others', by the user's uid and gid; that class must allow write and
 * search. A user with no capabilities, root included, has no other way in. The provider never chowns or chmods it.
 */
function folderProblem(path: string, user: string): string | undefined {
	let stat: Stats;
	try {
		stat = statSync(path);
	} catch (error) {
		return `the run folder ${path} cannot be read: ${(error as Error).message}`;
	}
	const [uid, gid] = user.split(":").map(Number);
	const bits = stat.uid === uid ? (stat.mode >> 6) & 7 : stat.gid === gid ? (stat.mode >> 3) & 7 : stat.mode & 7;
	if ((bits & 3) === 3) return undefined;
	const mode = (stat.mode & 0o7777).toString(8).padStart(4, "0");
	return (
		`the run folder ${path} is not writable by the computer's user ${user}: it is owned by ${stat.uid}:${stat.gid} with mode ${mode}; ` +
		`the provider never changes it: chown it to ${user}, or give that user write and search permission`
	);
}

/** "uid:gid" for a user in numbers (a uid alone is its own gid, never root's group 0), or undefined when it is not one. */
function userOf(value: unknown): string | undefined {
	const match = typeof value === "string" ? USER.exec(value) : null;
	if (match === null) return undefined;
	const [uid, gid] = [Number(match[1]), Number(match[2] ?? match[1])];
	return uid <= MAX_ID && gid <= MAX_ID ? `${uid}:${gid}` : undefined;
}

/** This process's uid:gid, or 1000:1000 when either is 0 (root, or root's group) or unknown. */
function defaultUser(): string {
	const [uid, gid] = [process.getuid?.(), process.getgid?.()];
	return uid === undefined || gid === undefined || uid === 0 || gid === 0 ? "1000:1000" : `${uid}:${gid}`;
}

/** The mode of a regular file, or undefined when there is none. */
function fileMode(path: string): number | undefined {
	try {
		const stat = statSync(path);
		return stat.isFile() ? stat.mode : undefined;
	} catch {
		return undefined;
	}
}
