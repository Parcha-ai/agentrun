// The provisioner: one per vendor. It makes, finds and ends computers; the daemon inside does the work.
import type { ArchilForce, ArchilTakeOver, MountDistance } from "./mount-archil.js";
import type { ImageSpec } from "./image-spec.js";
import { createHash } from "node:crypto";
import type { MountKind, MountReadBack, MountSpec } from "./mount.js";
import type { ComputerClient, ComputerKind, ComputerOs, Group, HelloResult, NetworkFence } from "./protocol.js";
import type { ComputerErrorCode, Result } from "./result.js";
import type { ScreenWatch, ScreenWatchHandlers, WatchOptions } from "./screen-watch.js";

export type NetworkSpec = "none" | "open" | { allow: string[] };
/** A network's form, as a provider declares the ones it makes (capabilities().network, its descriptor's network): "allow"
 *  is NetworkSpec's allowlist. */
export type NetworkForm = "none" | "open" | "allow";

/** The agent a persistent computer belongs to (spec.owner): it outlives the agent's runs, which take it one at a time. */
export interface ComputerOwner {
	/** The agent's id: a non-empty string with no NUL byte (ownerProblem). */
	agent: string;
	/**
	 * The server the agent is on, where more than one server shares a vendor account: two servers may each have an agent
	 * of one id, and each owns its own computer. A non-empty string with no NUL byte. Absent: the agent's id alone.
	 */
	server?: string;
	/** How long the computer may stay detached before the janitor deletes it. Absent: it stays until it is deleted. */
	idleTtlMs?: number;
}

/** The claim a run holds a computer under: the run, and the claim's epoch (labels.ts). */
export interface ComputerClaim {
	run: string;
	epoch: number;
	/** When the run was made (RUN_START_LABEL's value: serve's run row's started_at), where the caller's runs carry one: a
	 *  run id freed and made again is a run of another start, whose claims an earlier start's epoch never fences. Absent:
	 *  the run has none, and a computer taken under the claim carries none. */
	start?: number;
}

export interface ComputerSpec {
	image: string;
	/**
	 * Required for a run's computer: one with no deadline is refused. An agent's computer (owner) has no run deadline and
	 * leaves it out (checkTenure).
	 */
	lifetimeMs?: number;
	/**
	 * Makes the computer the agent's, persistent across its runs, on a provider that declares persistence; refused in
	 * words by any other. It carries the owner's labels (ownerLabels).
	 */
	owner?: ComputerOwner;
	network: NetworkSpec;
	cpus?: number;
	memoryMb?: number;
	pids?: number;
	labels?: Record<string, string>;
	workdir?: string;
	/** uid or uid:gid, in numbers. Unset, the provider's non-root default; root ("0") only when asked here. */
	user?: string;
	/**
	 * The run's folder, mounted read-write at /workspace (WORKSPACE), of a kind capabilities().mount declares; check()
	 * refuses any other kind before a vendor call. An Archil token is never in a label, a read-back or an error.
	 */
	mount?: MountSpec;
	/**
	 * A browser's own options, for a provider whose capabilities().browser declares what they ask; check() refuses, in
	 * words and before any vendor call, one it does not declare.
	 */
	browser?: BrowserSpec;
	/**
	 * GPUs for the computer: a type the provider declares (capabilities().gpu.types, the vendor's own name, such as Modal's
	 * "A100-80GB" or Daytona's "H100") and how many, 1 up to capabilities().gpu.max. check() refuses one the provider does
	 * not declare in words before a vendor call; a provider that declares no gpu refuses any.
	 */
	gpu?: GpuSpec;
	/**
	 * Named volumes of the provider's account, by the absolute path each is mounted at: made where the account has none
	 * of that name, and kept when the computer ends (deleteVolume deletes one). check() refuses them (checkVolumes) on a
	 * provider that declares no volumes.
	 */
	volumes?: Record<string, string>;
}

/** A volume's name, as every provider that declares volumes takes it: a letter or digit, then letters, digits, dots,
 *  underscores and dashes, 63 at most (Modal's object names are under 64 of these). */
export const VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
/** The most volumes one computer mounts. */
export const MAX_VOLUMES = 8;
/** Where no volume is mounted: the system's own trees, and the run's folder. */
const VOLUME_BARRED = ["/proc", "/sys", "/dev", "/boot", "/etc", "/bin", "/sbin", "/lib", "/lib64", "/usr", "/run", "/var/run", "/workspace"];

/**
 * The one volumes rule every provider's check() shares, with no vendor call: none given is no refusal; given, an object
 * of at most MAX_VOLUMES absolute, normal paths (no `.` or `..` part, no `//`, not `/`, outside VOLUME_BARRED, and not
 * `home`, the computer's home, or a folder above it: one inside it is fine) to names VOLUME_NAME takes, `maxName`
 * characters at most (63, VOLUME_NAME's own, by default; a caller that names them at the provider with a prefix of its
 * own takes fewer), no name twice and no path inside another; a provider that declares no volumes refuses any.
 */
export function checkVolumes(volumes: unknown, { volumes: offered }: Pick<ComputerCapabilities, "volumes">, home: string, maxName = 63): Refusal[] {
	if (volumes === undefined) return [];
	const refuse = (message: string): Refusal[] => [{ field: "volumes", message }];
	if (offered === undefined) return refuse("this provider keeps no named volumes: ask a provider that declares volumes (capabilities().volumes)");
	if (typeof volumes !== "object" || volumes === null || Array.isArray(volumes)) return refuse("volumes maps each absolute path to the name of the volume mounted there");
	const entries = Object.entries(volumes as Record<string, unknown>);
	if (entries.length === 0 || entries.length > MAX_VOLUMES) return refuse(`volumes mounts 1 to ${MAX_VOLUMES} volumes`);
	const names = new Set<string>();
	for (const [path, name] of entries) {
		const parts = path.split("/").slice(1);
		if (!path.startsWith("/") || path === "/" || parts.some((part) => part === "" || part === "." || part === "..") || path.includes("\0")) return refuse(`volume path ${JSON.stringify(path)} is not an absolute path with no empty, . or .. part, other than /`);
		const under = (root: string) => path === root || path.startsWith(`${root}/`);
		const barred = VOLUME_BARRED.find(under) ?? (path === home || home.startsWith(`${path}/`) ? home : undefined);
		if (barred !== undefined) return refuse(`volume path ${JSON.stringify(path)} is ${barred === home ? `the computer's home ${home}, or above it` : `under ${barred}`}, where no volume is mounted`);
		if (typeof name !== "string" || !VOLUME_NAME.test(name) || name.length > maxName) return refuse(`volume name ${JSON.stringify(name)} is not a name: a letter or digit, then letters, digits, dots, underscores and dashes, ${maxName} at most`);
		if (names.has(name)) return refuse(`volume ${name} is mounted twice: one path for each volume`);
		names.add(name);
		const outer = entries.find(([other]) => other !== path && path.startsWith(`${other}/`));
		if (outer !== undefined) return refuse(`volume path ${JSON.stringify(path)} is inside ${JSON.stringify(outer[0])}, another volume's`);
	}
	return [];
}

/** A computer's GPUs: one type, and how many of it. */
export interface GpuSpec {
	type: string;
	count: number;
}

/**
 * The GPUs a provider offers: the types it takes, by the vendor's own names, and the most one computer may have; and
 * how a GPU computer differs from the provider's others, each stated where the vendor makes it so.
 */
export interface GpuCapability {
	types: string[];
	max: number;
	/** A GPU computer's isolation, where it is not capabilities().isolation (Modal's GPUs run on gVisor only). */
	isolation?: ComputerCapabilities["isolation"];
	/** The vendor may end a GPU computer to free capacity, at any time. */
	preemptible?: boolean;
	/** A GPU computer's stop deletes it: nothing of it is kept (Daytona: no pause, no snapshot). */
	stopDeletes?: boolean;
	/** The one region a GPU computer runs in, whatever the provider's own (Daytona's "earth"). */
	region?: string;
	/** The size a GPU computer gets for each GPU (the vendor's defaults). */
	perGpu?: { cpus: number; memoryMb: number; diskMb: number };
	/**
	 * The images a GPU computer starts from, where the provider makes them from these alone and its check() refuses any
	 * other with GPUs (Daytona: its GPU snapshot, or its default). Absent: any image the configuration takes. The router
	 * reads it (route.ts offerRefusal), so it never offers GPUs from an image the provider would refuse.
	 */
	images?: string[];
	/** The mount kinds a GPU computer takes, where fewer than capabilities().mount: a synced folder, which needs no FUSE. */
	mounts?: MountKind[];
	/**
	 * Why a GPU computer takes none of the other mounts, in words naming no field: a fact of the vendor's runtime, or
	 * (yet) one not proven there. checkGpu's refusal of a mount gives it, and serve's refusal of the run's folder.
	 */
	unmounted?: { why: string; yet: boolean };
	/**
	 * How init holds a GPU computer's programs off its network, where it is not the plain network namespace: on Modal's
	 * gVisor, "userns-netns", one made inside a user namespace, as root there may not make one (measured). The fence holds
	 * either way; each computer's hello reads back the one it got.
	 */
	fence?: NetworkFence;
}

/** A browser session's options beside the protocol's. A flag set false asks for nothing, so it is never refused. */
export interface BrowserSpec {
	viewport?: { width: number; height: number };
	/** A saved profile the session opens: the pointer profiles.create gave, and whether the session saves back to it. */
	profile?: { pointer: string; save: boolean };
	/** The vendor's anti-bot mode (Browserbase's Verified browser and its CAPTCHA solver). */
	stealth?: boolean;
	headless?: boolean;
}

/** What a browser provider's sessions offer beyond the protocol: each optional feature is there only when declared. */
export interface BrowserFeatures {
	/** "wall-clock": the vendor ends a session lifetimeMs after create; "inactivity": that long after its last connection closes. */
	timeout: "wall-clock" | "inactivity";
	/** The shortest lifetimeMs a session takes (Kernel's shortest idle timeout); absent, any above 0. */
	minLifetimeMs?: number;
	/** settleMs: how long after a saving session ends the vendor may still be writing the profile back. */
	profiles?: { settleMs: number };
	stealth?: true;
	headless?: true;
	/** path: the directory a driver points Browser.setDownloadBehavior at, so the vendor keeps what is saved there. */
	downloads?: { path: string };
}

/** One kind of allowlist entry a provider takes: how many a list may hold, and the ports an entry opens. */
export interface AllowRule {
	max: number;
	/** The ports an entry opens: these, or "any". */
	ports: number[] | "any";
}

/** What a network allowlist may hold, for a provider that declares network "allow". */
export interface AllowCapability {
	domains?: AllowRule;
	cidrs?: AllowRule;
	/** Whether one allowlist may hold domains and CIDRs together. */
	mixed: boolean;
}

/**
 * Whether computerd init runs in the computer, and so keeps init's promises about programs; who answers the wire is
 * hello's business. pid1: init is the computer's main process, so its exit ends the computer. child: the vendor's own
 * agent is the main process and starts init at boot; init's exit does not end the computer. none: no init runs; the
 * provider answers the methods itself (adb, the vendor's API), or a driver on the machine does (an attached Mac).
 */
export type DaemonMode = "pid1" | "child" | "none";

/** What keeps a computer's programs apart (capabilities().isolation); descriptor.ts ISOLATIONS lists them, weakest first. */
export type Isolation = "host" | "container" | "gvisor" | "microvm" | "vm" | "machine";

export interface ComputerCapabilities {
	/** What the computer is: the shape its tools take. With daemon, it sets which groups are Core. */
	kind: ComputerKind;
	/** Who ends a computer at its deadline: the vendor, or our janitor by label. */
	lifetime: "vendor" | "janitor";
	/** Listing for recovery with ownership labels: bulk across runs with an empty filter, or scoped to one run. */
	listing?: "bulk" | "scoped";
	/** The network forms it makes: of its descriptor's network (the forms all its configurations make), its own. */
	network: NetworkForm[];
	/** With network "allow": what an allowlist may hold and which ports it opens. */
	allow?: AllowCapability;
	/**
	 * Whether network() reads the policy back from outside the computer, from the vendor's own report of it. false: the
	 * vendor has no read-back, so only a probe from inside the computer stands for one, and an allowlist counts only
	 * once the live bypass cases pass (ruling 9).
	 */
	networkReadBack?: boolean;
	/**
	 * What keeps the computer's programs apart from everything else. host: they are processes of the machine the
	 * provider runs on, as its user (the local browser's Chrome, held only by Chrome's own sandbox and its egress proxy).
	 */
	isolation: Isolation;
	os: ComputerOs;
	/**
	 * With release "stop": true when a stop ends in deletion, so release(ref, "stop") leaves no computer, listed or
	 * attachable. Absent or false: a stopped computer is kept, listed stopped, until deleted.
	 */
	stopDeletes?: boolean;
	daemon: DaemonMode;
	/** What each computer offers, as hello repeats it. */
	groups: Group[];
	/** The longest lifetime this provider instance gives a computer: the vendor's hard cap. check() refuses past it. */
	maxLifetimeMs: number;
	/** What spec.user may ask for instead of the non-root default: root ("0"), another uid. Absent: neither. */
	user?: Array<"root" | "uid">;
	/**
	 * How release may end a computer. "stop" keeps it, listed as stopped, until it is deleted; a provider that does not
	 * declare it refuses release(ref, "stop") in words and leaves the computer as it was.
	 */
	release: Array<"stop" | "delete">;
	/**
	 * "pause": its release(ref, "stop") parks the computer with its memory (a run's park), so its processes are there
	 * when attach brings it back, which resumes it; one stopped otherwise (by its vendor) is not resumed, and attach
	 * answers it gone, so a run's claim replaces it. Absent: a stop, where release takes one, keeps no process.
	 */
	parks?: "pause";
	/** The kinds of spec.mount this provider takes: bind (a host folder), archil (a folder of an Archil disk). Absent: none. */
	mount?: MountKind[];
	/**
	 * Present when the provider keeps computers for agents (spec.owner): release(ref, "detach") stops one with its state
	 * kept, and attach with a claim brings it back. keepsState: its files survive a detach. resume: true when it comes
	 * back as it was, its processes running; false when it boots again from its kept disk. Absent: spec.owner and detach
	 * are refused in words.
	 */
	persistence?: { keepsState: true; resume: boolean };
	/**
	 * The TCP ports the vendor's own agent listens on inside the computer (Daytona's toolbox 2280, E2B's envd 49983), each
	 * the provider's own fact: an agent that runs commands as root or with sudo for whoever reaches it. The computer's
	 * programs must reach none of them on any address (computerd init --own-network), which isolation.vendor-agent checks
	 * on both loopbacks. An empty list: a vendor with no known listener inside (Modal), checked on the interfaces alone.
	 * Absent: no vendor's agent runs beside the programs (Docker). A child daemon must declare it.
	 */
	vendorAgentPorts?: number[];
	/** The GPUs spec.gpu may ask for. Absent: none, and check() refuses any spec.gpu. */
	gpu?: GpuCapability;
	/** Present when spec.volumes is taken: the account's named volumes, made when missing and kept past the computer
	 *  (deleteVolume). `via`: what they are, in words. Absent: check() refuses any spec.volumes. `refused`: a server's
	 *  alone, never a descriptor's or a provider's own (dialVolumes: its machines dial it), why none is taken there. */
	volumes?: { via: string; refused?: string };
	/** With kind browser: what its sessions offer beyond the protocol, which spec.browser asks for. */
	browser?: BrowserFeatures;
}

/** The os and daemon modes each kind may have; no other pair is valid. */
export const KIND_SHAPES: Readonly<Record<ComputerKind, { os: readonly ComputerOs[]; daemon: readonly DaemonMode[] }>> = {
	linux: { os: ["linux"], daemon: ["pid1", "child"] },
	desktop: { os: ["linux", "windows", "macos"], daemon: ["pid1", "child", "none"] },
	android: { os: ["android"], daemon: ["none"] },
	ios: { os: ["ios"], daemon: ["none"] },
	// A browser: the provider answers it, its CDP target the connection's cdp.
	browser: { os: ["linux"], daemon: ["none"] },
	embedded: { os: ["esp-idf"], daemon: ["none"] },
};

/** Why kind, os and daemon are not a valid pair, in words; none when they are. */
export function kindRefusals({ kind, os, daemon }: Pick<ComputerCapabilities, "kind" | "os" | "daemon">): Refusal[] {
	const shape = Object.hasOwn(KIND_SHAPES, kind) ? KIND_SHAPES[kind] : undefined;
	if (shape === undefined) return [{ field: "kind", message: `kind ${JSON.stringify(kind)} is not one of ${Object.keys(KIND_SHAPES).join(", ")}` }];
	const refusals: Refusal[] = [];
	if (!shape.os.includes(os)) refusals.push({ field: "kind", message: `a ${kind} computer runs ${shape.os.join(" or ")}, not os ${JSON.stringify(os)}` });
	if (!shape.daemon.includes(daemon)) refusals.push({ field: "kind", message: `a ${kind} computer has daemon ${shape.daemon.join(" or ")}, not ${JSON.stringify(daemon)}` });
	return refusals;
}

const DAY_MS = 24 * 60 * 60_000;
const lifetimeWords = (ms: number) =>
	ms % DAY_MS === 0 ? `${ms / DAY_MS} ${ms === DAY_MS ? "day" : "days"}` : ms % 3_600_000 === 0 ? `${ms / 3_600_000} h` : ms % 60_000 === 0 ? `${ms / 60_000} min` : `${ms / 1000} s`;

/**
 * The one lifetime rule every provider's check() shares, with no vendor call: lifetimeMs is a whole number of
 * milliseconds above 0, and at most capabilities().maxLifetimeMs.
 */
export function checkLifetime(lifetimeMs: unknown, { lifetime, maxLifetimeMs }: Pick<ComputerCapabilities, "lifetime" | "maxLifetimeMs">): Refusal[] {
	if (!Number.isSafeInteger(lifetimeMs) || (lifetimeMs as number) <= 0) {
		const after = lifetime === "janitor" ? "the janitor deletes the computer" : "the vendor ends the computer";
		return [{ field: "lifetimeMs", message: `lifetimeMs is required: a whole number of milliseconds above 0, after which ${after}` }];
	}
	if ((lifetimeMs as number) > maxLifetimeMs) {
		return [{ field: "lifetimeMs", message: `lifetimeMs is at most ${lifetimeWords(maxLifetimeMs)} (${maxLifetimeMs} ms), this provider's cap; ask for a new computer after that` }];
	}
	return [];
}

/**
 * A run's computer's lifetime, in a provider's create once check() passed the spec: its lifetimeMs, which
 * checkLifetime requires of every spec with no owner. A spec without one is a caller's mistake past check(): a throw.
 */
export function runLifetimeMs(spec: Pick<ComputerSpec, "lifetimeMs">): number {
	if (spec.lifetimeMs === undefined) throw new TypeError("a run's computer needs lifetimeMs: check() refuses a spec with neither lifetimeMs nor owner");
	return spec.lifetimeMs;
}

/** Why owner is not an agent's ownership, in words, or undefined when it is one. */
export function ownerProblem(owner: unknown): string | undefined {
	if (typeof owner !== "object" || owner === null || Array.isArray(owner)) return "owner is { agent, server?, idleTtlMs? }";
	const { agent, server, idleTtlMs } = owner as Partial<ComputerOwner>;
	if (typeof agent !== "string" || agent === "") return "owner.agent must be the agent's id, a non-empty string";
	if (agent.includes("\0")) return "owner.agent cannot hold a NUL byte: no provider takes one in a label";
	if (server !== undefined && (typeof server !== "string" || server === "")) return "owner.server, when given, is the server's id, a non-empty string";
	if (typeof server === "string" && server.includes("\0")) return "owner.server cannot hold a NUL byte: no provider takes one in a label";
	if (idleTtlMs !== undefined && !(Number.isSafeInteger(idleTtlMs) && idleTtlMs > 0)) return `owner.idleTtlMs is a whole number of milliseconds above 0, not ${JSON.stringify(idleTtlMs)}`;
	return undefined;
}

/**
 * The lifetime rule every provider's check() shares, with no vendor call. A run's computer (no owner) takes
 * checkLifetime. An agent's computer (owner) needs a provider that declares persistence, an owner that is one
 * (ownerProblem), and no lifetimeMs: it has no run deadline.
 */
export function checkTenure(
	{ lifetimeMs, owner }: { lifetimeMs?: unknown; owner?: unknown },
	capabilities: Pick<ComputerCapabilities, "lifetime" | "maxLifetimeMs" | "persistence">,
	provider = "this",
): Refusal[] {
	if (owner === undefined) return checkLifetime(lifetimeMs, capabilities);
	if (capabilities.persistence === undefined) {
		return [{ field: "owner", message: `the ${provider} provider keeps no computer for an agent (it declares no persistence), so spec.owner is refused: leave it out for a run's computer` }];
	}
	const refusals: Refusal[] = [];
	const problem = ownerProblem(owner);
	if (problem !== undefined) refusals.push({ field: "owner", message: problem });
	if (lifetimeMs !== undefined) {
		refusals.push({ field: "lifetimeMs", message: "an agent's computer has no run deadline: leave lifetimeMs out (owner.idleTtlMs bounds how long it stays detached)" });
	}
	return refusals;
}

/**
 * The one GPU rule every provider's check() shares, with no vendor call: no spec.gpu is no refusal; one given is an
 * object of a declared type (capabilities().gpu.types) and a whole count from 1 to capabilities().gpu.max; a provider
 * that declares no gpu refuses any. With `mount`, the spec's as given, a GPU computer takes only the kinds gpu.mounts
 * names, where it names them. Serve's claim and readiness read the same rule, so a refusal reads alike wherever it is met.
 */
export function checkGpu(gpu: unknown, { gpu: offered }: Pick<ComputerCapabilities, "gpu">, mount?: unknown): Refusal[] {
	if (gpu === undefined) return [];
	const refuse = (message: string): Refusal[] => [{ field: "gpu", message }];
	if (offered === undefined) return refuse("this provider offers no GPU: ask a provider that declares one (capabilities().gpu) for a GPU computer");
	if (typeof gpu !== "object" || gpu === null || Array.isArray(gpu)) return refuse("gpu is { type, count }: a GPU type this provider declares, and how many");
	const { type, count } = gpu as { type?: unknown; count?: unknown };
	const types = offered.types.join(", ");
	if (typeof type !== "string" || !offered.types.includes(type)) return refuse(`gpu.type ${JSON.stringify(type)} is not one this provider offers: ${types}`);
	if (!Number.isSafeInteger(count) || (count as number) < 1 || (count as number) > offered.max) {
		return refuse(`gpu.count ${JSON.stringify(count)} is not a whole number from 1 to ${offered.max}, the most GPUs this provider gives one computer`);
	}
	// A mount that is not an object with a kind (null among them) is checkMount's refusal; nothing is read from it here.
	const kind = typeof mount === "object" && mount !== null ? (mount as { kind?: unknown }).kind : undefined;
	if (kind !== undefined && offered.mounts !== undefined && !offered.mounts.includes(kind as MountKind)) {
		const why = offered.unmounted?.why ?? "it is not proven on this provider's GPU computers yet";
		return refuse(`a GPU computer here takes no ${String(kind)} mount: ${why}; ask for a GPU computer without a mount, or a mount without a GPU`);
	}
	return [];
}

/** Why a spec is refused, in words, before any vendor call. */
export interface Refusal {
	field: string;
	message: string;
}

export interface ComputerRef {
	id: string;
	name: string;
}

/** A computer's network as read back from the computer itself. `other` is a network the provider never makes, in words. */
export type NetworkPolicy = NetworkSpec | { other: string };

/** The spec a computer runs with, read back from the computer itself, not from what was asked. */
export interface ReadBackSpec {
	/** The image as create was asked for it, read back from the computer (Docker's config, Daytona's label). */
	image: string;
	/** What the vendor resolved the image to, by its own name, when it reports one (a Daytona snapshot). */
	snapshot?: string;
	/** uid:gid in numbers: "0:0" is root. */
	user: string;
	network: NetworkPolicy;
	cpus?: number;
	memoryMb?: number;
	pids?: number;
	workdir?: string;
	/** When the computer ends; absent when the provider cannot read it. */
	deadline?: Date;
	/** What the computer says it is, from its hello; absent when it could not be asked (a stopped computer). */
	kind?: ComputerKind;
	/** What is mounted at /workspace, never a token; absent when nothing is. */
	mount?: MountReadBack;
	/** An agent's computer: its owner, read back; absent for a run's computer. */
	owner?: ComputerOwner;
	/** The GPUs the computer was given, as the vendor reports them (Daytona) or as create recorded them (Modal); absent: none. */
	gpu?: GpuSpec;
}

/**
 * What a read-back recorded that does not refuse the computer, in words, one line each: under network none, the probe
 * targets that accepted a connection and sent nothing back ("network: none; accepted with no answer (no bytes came
 * back): 1.1.1.1:443, ..."). Recorded, never refused and never hidden. Absent when there is nothing to record.
 */
export type ReadBackNotes = string[];

/**
 * What a computer was given, as its vendor's own answer for it says (its get or create answer): the figures the vendor
 * bills by. Each field is absent where the vendor's answer does not say it, never guessed from what was asked. One
 * exception: a provider whose vendor reads no size back and bills a computer by its use, up to limits its create set
 * (Modal), gives those limits, the most the computer's time can bill.
 */
export interface ComputerResources {
	cpus?: number;
	memoryMb?: number;
	/** Its disk, in GB as the vendor counts it. */
	diskGb?: number;
	gpu?: GpuSpec;
}

/**
 * What create returns: the computer's ref, what its read-back recorded that does not refuse it, and what the vendor says
 * it was given (`resources`), where the vendor's answer says it.
 */
export interface CreatedComputer extends ComputerRef {
	notes?: ReadBackNotes;
	resources?: ComputerResources;
	/**
	 * Network none's tripwire, where the provider proved network none from inside before create answered and tries the
	 * outside addresses after (the hosted providers, README "Network none, read from inside"): settled ok once none of them
	 * answered; failed, in words, once one answered or the probe ended in no report, the computer deleted by then. A caller
	 * holds every answer of the computer's until it settles, and ends its use of the computer on a failure.
	 */
	tripwire?: Promise<Result<void>>;
	/**
	 * What attach answers of this computer, begun once its init was started (nothing after that changes its network, its user
	 * or its mount) and beside create's own checks, where the caller asked (CreateContext.attachAhead) and the provider can:
	 * the vendor's record of it, read again, and its daemon's answers on a connection of its own. It reads from inside only
	 * once create's checks passed. A caller puts nothing in the computer before it answers ok, and ends it on a failure.
	 */
	attached?: Promise<Result<AttachedComputer>>;
}

/** A computer attach found: its ref, and the spec read back from it, so a caller sees what it attached to (root, open). */
export interface AttachedComputer extends ComputerRef {
	spec: ReadBackSpec;
	/** What attach's read-back recorded that does not refuse the computer (see ReadBackNotes). */
	notes?: ReadBackNotes;
}

/** One computer as list() reads it back. */
export interface ComputerInfo {
	ref: ComputerRef;
	labels: Record<string, string>;
	/** undefined when the deadline label is missing or unreadable: the janitor deletes such a run's computer. An agent's has none. */
	deadline: Date | undefined;
	/** starting: only in a listing that asked for those (ListContext.starting). */
	state: "running" | "stopped" | "starting";
	network: NetworkPolicy;
	/** What is mounted at /workspace, read back, never a token; absent when nothing is. */
	mount?: MountReadBack;
	/**
	 * An agent's computer (spec.owner), as the provider knows it, owner label or not: true. The janitor never deletes one
	 * by a deadline. A provider whose listing carries the owner label need not set it.
	 */
	owned?: boolean;
	/** An owned computer's owner, when the listing knows it (its labels, or the provider's own record). */
	owner?: ComputerOwner;
	/** An agent's computer that is detached now: when it was detached, the janitor's idle clock. Absent otherwise. */
	detachedAt?: Date;
	/** When the vendor made it, where its listing says (a browser vendor's session list does): what a host that releases
	 *  one no claim held (releaseUnheld) books its time from. Absent where the listing does not say. */
	createdAt?: Date;
}

export interface CallContext {
	signal?: AbortSignal;
}

/** What openExisting is asked with (ComputerProvider.openExisting). */
export interface ExistingContext extends CallContext {
	/**
	 * The caller's number, a whole one from 1, higher than every earlier caller's of the machine. A higher one than the
	 * machine knows takes it over; the same one again is the same caller's, whose programs run on.
	 */
	holder: number;
	/** The folder the caller works in, absolute. It is there already, and the user its programs run as may write in it. */
	folder: string;
}

/** A machine openExisting opened. */
export interface ExistingComputer {
	/** The caller's alone. Its client's calls answer refused once a later caller has the machine. */
	readonly connection: ComputerConnection;
	/** What was read that does not refuse the machine, in words. */
	readonly notes: string[];
}

/**
 * How the vendor guards a port's URL (ComputerProvider.port): "provider_token", the vendor's own token, sent with every
 * request as the header `header` whose value is `value`. A request without it is refused at the vendor's edge (401)
 * and never reaches the computer. No provider opens a port with no guard.
 */
export type PortAuth = { readonly type: "provider_token"; readonly header: string; readonly value: string };

/** A port of a computer's programs, open through the vendor's tunnel: its HTTPS URL and how it is guarded. */
export type PortOpen = { readonly url: string; readonly auth: PortAuth };

/** A bulk recovery list can ignore foreign names and nonterminal run hashes before reading any guest. */
export type BulkRecoveryFilter = { serverId: string; runHashes: ReadonlySet<string> };

/** One value Settings offers for a picked key (keyChoices): the value saved, and the words a person picks it by. */
export interface KeyChoice {
	value: string;
	label: string;
}

/** What a listing is asked for beside its labels. */
export interface ListContext extends CallContext {
	/** The computers still starting too: for a caller that deletes what a create under these labels left. */
	starting?: true;
}

/**
 * create's context: requestId is the caller's id of this request, not of the computer (serve passes the run's claim; a
 * conformance run one per create). Required, with no generated fallback. Every provider names the computer from it
 * (computerNameFor), so a retry of the same request (a timeout, a crash between the vendor's answer and ours) finds
 * the computer the first one made instead of making a second; one that ended is refused as exists. `mark`: told each of
 * the create's own steps as it ends (CreateMark).
 */
export interface CreateContext extends CallContext {
	/** One launch's server-selected offer. Never supplied by the computer program. */
	choice?: CapacityChoice;
	requestId: string;
	mark?: CreateMark;
	/** A change in the vendor's boot phase, for the run timeline. */
	onProgress?: (words: string) => void;
	/** EXPERIMENTAL. An agent's workspace on a workspace disk (a mount with view) found held at its mount: the server's
	 *  takeover of a dead box's hold (mount-archil.ts ArchilTakeOver). None, and such a held folder is refused. */
	archilTakeOver?: ArchilTakeOver;
	/** What hears of a mount of the run's Archil folder by force (mount-archil.ts ArchilForce). */
	archilForce?: ArchilForce;
	/** Told once how far the computer is from its files (mount-archil.ts mountDistance), after a create that mounted the
	 *  run's Archil folder. The create never waits for it. Absent: nothing is measured. */
	mountDistance?: (distance: MountDistance) => void;
	/** Asks create to begin attach's read of the computer it makes, beside its own checks (CreatedComputer.attached). */
	attachAhead?: true;
	/**
	 * The most ms from the vendor's create request, as sent, that a machine the vendor answered and still calls starting is
	 * waited for, where the host's machines start in seconds (HostFacts.startsInSeconds) and the machine holds nothing yet.
	 * Past it create gives the machine up for good and answers ComputerError.unstarted, whose delete is the caller's. Any
	 * other create waits as it does without it.
	 */
	startWithinMs?: number;
}

/**
 * A create's step marks, the caller's: told once per step as it ends, with its name (stable, dotted, lowercase: list,
 * create, running, upload, install, mount, init, hello, inside, listed, ...) and its length in ms. Steps alone: no
 * value of the step (an id, a key, an output) is told. Told synchronously; a mark that throws is ignored.
 */
export type CreateMark = (step: string, ms: number) => void;

/** `mark`'s step `step`, begun at `startedAt` (performance.now()), told as ended now; none told without a mark. */
export function marked(mark: CreateMark | undefined, step: string, startedAt: number): void {
	if (mark === undefined) return;
	try {
		mark(step, performance.now() - startedAt);
	} catch {
		// A caller's mark is never the create's failure.
	}
}

/** A request id's most characters: it is hashed into the name, never sent. */
const REQUEST_ID_MAX = 1024;

/** The name of the computer one create's request makes: computer- and the first 12 hex digits of its sha256. */
export function computerNameFor(requestId: string): string {
	return `computer-${createHash("sha256").update(requestId, "utf8").digest("hex").slice(0, 12)}`;
}

/** Why a create's request id is not one, or undefined: every provider's create refuses it as invalid. */
export function requestIdProblem(requestId: unknown): string | undefined {
	if (typeof requestId !== "string" || requestId === "") return "create needs context.requestId, the caller's id of this request (serve passes the run's claim): a retry with the same id finds the computer the first one made";
	if (requestId.length > REQUEST_ID_MAX || requestId.includes("\0")) return `context.requestId is at most ${REQUEST_ID_MAX} characters, with no NUL byte`;
	return undefined;
}

/** attach's context: with a claim, an agent's computer is brought back and taken by that run, under that epoch. */
export interface AttachContext extends CallContext {
	claim?: ComputerClaim;
	/** Told once when the computer is still being paused, before attach waits for the pause to end and resumes it. */
	onParking?: () => void;
	/** Told after each read of that wait, the one that ends it too: the pause still under way or over, or the code of a
	 *  read that failed or found no computer. */
	onParkingRead?: (last: "pausing" | "paused" | ComputerErrorCode) => void;
	/**
	 * Asked after onParking, once that pause has ended and before anything is sent to the computer: false when the caller
	 * no longer has it (another claim took it meanwhile). Attach then answers aborted and leaves the computer untouched.
	 */
	onWake?: () => Promise<boolean>;
	/**
	 * The daemon version the caller itself recorded putting in this computer, when an earlier version of this provider made
	 * it: hello must report exactly it. Absent: the provider's own version.
	 */
	daemonVersion?: string;
}

/** connect's context: daemonVersion as attach's. */
export interface ConnectContext extends Pick<AttachContext, "daemonVersion"> {
	/** Told the code of each save of a mounted folder that failed (syncingClient's, after a call that may change it), once,
	 *  where the provider's client makes them. The call's own answer says it as before. */
	onSaveFailed?: (code: ComputerErrorCode) => void;
}

/**
 * How release ends or lets go of a computer. stop: stopped and kept, until deleted. delete: gone. detach: an agent's
 * computer stops with its state kept, still the agent's (a provider that declares persistence; refused otherwise).
 */
export type ReleaseHow = "stop" | "delete" | "detach";

/**
 * release's context: with a claim (a provider that declares persistence), a delete of an agent's computer is that claim's
 * alone: done only while the computer still carries exactly the claim's run, epoch and start (RUN_START_LABEL, or none
 * for a claim with none) and no attach or detach holds it,
 * else refused in words (fenced, or busy) with the computer as it was. So a claim that made the computer and lost it
 * deletes it only where no later claim has taken it. A provider with no persistence has no agent's computer to fence.
 */
export interface ReleaseContext extends CallContext {
	/** A shared mount only: delete without waiting for the disk or waking the machine. */
	withoutSave?: true;
	/** The claim confirmed loss of this sandbox's exclusive mount. Check in and delete without another sync. */
	mountLost?: true;
	/** Once for a missed save, even where deletion succeeds. */
	onUnsaved?: (failure: { code: ComputerErrorCode | "stopped_at_once"; left: boolean }, deadline?: Date) => void;
	/** Only a confirmed save can take back an earlier failure. An absent machine cannot. */
	onSaved?: () => void;
	/** A mounted run's delete can wait for its owner after checkin and before the machine goes. */
	afterCheckin?: () => Promise<void>;
	claim?: ComputerClaim;
	/** Scoped recovery can make one release request under its current terminal-run check. */
	oneAttempt?: boolean;
}

/**
 * Where a browser's CDP answers, and how it is dialled. The URL and the headers are secrets, bearers of the session: never
 * logged, never in a result, a report or an error. With the URL alone, a driver dials it as any WebSocket.
 */
export interface CdpTarget {
	url: string;
	/** Sent with the socket's upgrade, for a browser its URL alone does not open. */
	headers?: Readonly<Record<string, string>>;
	/**
	 * The longest message, in bytes, a driver takes from this browser: a longer one ends the socket before it is held in
	 * memory. For a provider whose browser is not trusted to keep its messages small. Absent: the driver's own bound.
	 */
	maxMessageBytes?: number;
}

/** A refused save or a missing sync server offers a check of the exclusive mount on
 *  that same connection. A save that lands clears earlier evidence of a lost mount. */
export type MountWatch = (missing?: (signal: AbortSignal) => Promise<boolean>) => Promise<void>;

/** A live connection to a computer's daemon. */
export interface ComputerConnection {
	/** Only on a connection that saves an exclusive mounted folder. */
	watchMount?(watch: MountWatch): void;
	client: ComputerClient;
	hello: HelloResult;
	close(): Promise<void>;
	/** A browser computer's CDP target (group cdp): a secret. */
	cdp?: CdpTarget;
	/**
	 * From here the connection stays on the one socket it was made on: once the machine dials in on another, every call is
	 * refused as never sent (goneReason not_connected), not the first alone, so nothing reaches the machine before its
	 * holder has connected again and checked it. Only on a connection over a socket the machine dialed, whose calls go
	 * over the next one otherwise; every other connection ends with its stream.
	 */
	stay?(): void;
	/**
	 * Which end a connection that ended by itself had, once known: the way to the computer was lost (connection), or it
	 * stands and the program on the computer that answers ended (program). Undefined while it lives, when its holder
	 * closed it, and when it can't be told. For a log line.
	 */
	endedBy?(): "connection" | "program" | undefined;
}

export interface AvailabilityContext {
	signal: AbortSignal;
	deadline: number;
	cpus?: number;
	memoryGb?: number;
	size?: string;
}

export interface AvailabilityRow {
	type: string;
	/** False for a vendor offer the adapter cannot launch. Omitted means startable. */
	startable?: boolean;
	gpu?: GpuSpec;
	aliases?: string[];
	cpus?: number;
	memory_gb?: number;
	arch?: "amd64" | "arm64";
	/** null means unknown. Only a successful check can report an empty list. */
	regions_with_capacity: string[] | null;
	usd_per_hour?: number;
	billing?: string;
	observed_at?: string;
}

export interface CapacityChoice {
	row: AvailabilityRow;
	expires: number;
}

export interface ComputerProvider {
	/** A read-only observation, never a reservation. */
	available?(context: AvailabilityContext): Promise<AvailabilityRow[]>;
	readonly id: string;
	/**
	 * The version its computers' hello must report: the daemon's (daemon-version.ts) where they run computerd, else this
	 * package's. A kept computer's record holds it (ConnectContext.daemonVersion).
	 */
	readonly version: string;
	capabilities(): ComputerCapabilities;
	check(spec: ComputerSpec): Refusal[];
	/**
	 * Makes one computer for the spec, once per context.requestId (provider.md, Idempotent create): the same id again
	 * while that computer starts or runs answers it, and after it ended is refused exists. Never a second computer.
	 */
	create(spec: ComputerSpec, context: CreateContext): Promise<Result<CreatedComputer>>;
	/**
	 * Finds one computer this provider made, by its id or by labels, with the spec read back from it; none or several is
	 * an error in words. With context.claim (a provider that declares persistence): the agent's computer is brought back
	 * (started, when detached) and taken under the claim, so it carries the claim's run and epoch labels, and its start's
	 * (RUN_START_LABEL, none where the claim has none). A claim of the same run and start below the epoch the computer
	 * carries is refused as fenced (one of another start is another run's, and takes it), and a claim on a run's computer
	 * (no owner) is refused; neither changes anything.
	 */
	attach(ref: { id: string } | { labels: Record<string, string> }, context?: AttachContext): Promise<Result<AttachedComputer>>;
	/** Every computer this provider made that carries all of these labels: the janitor's view. One still starting is left
	 *  out unless the caller asks (ListContext.starting) and the provider can tell. */
	list(labels: Record<string, string>, context?: ListContext): Promise<Result<ComputerInfo[]>>;
	listForBulkRecovery?(filter: BulkRecoveryFilter, context?: CallContext): Promise<Result<ComputerInfo[]>>;
	/** A complete active list for exactly this run, or a failure, in at most two requests. Providers exposing this
	 *  method must honor oneAttempt on release and bound confirmation reads to seven requests. */
	listForRecovery?(runId: string, context?: CallContext): Promise<Result<ComputerInfo[]>>;
	/** Scoped recovery looks back this far from a run's end. Defaults to the provider's maximum lifetime. */
	readonly recoveryLookbackMs?: number;
	/** Reads the network back; with a policy, sets it, or refuses in words when it cannot. Never wider than asked. */
	network(ref: ComputerRef, policy?: NetworkSpec, context?: CallContext): Promise<Result<NetworkPolicy>>;
	/** Checks hello against this provider's version, kind and groups, and refuses on a mismatch. */
	connect(ref: ComputerRef, context?: ConnectContext): Promise<Result<ComputerConnection>>;
	/**
	 * Opens a machine that somebody else made, keeps and pays for, for one caller at a time (ExistingContext.holder). It
	 * makes, starts, wakes, pauses, stops, limits and deletes nothing: the machine's owner does. Read first is what wakes no
	 * machine: its state, and the outbound rule its vendor holds. Only one that runs and may reach nothing outside is sent
	 * anything at all: this release's daemon where none runs, the checks of a computer with network none, then the
	 * caller's number, which ends what every earlier caller left running. So an owner that pauses its machine between two of
	 * its callers finds it paused still, and so does one that pauses it while a caller has it: the caller's calls answer
	 * gone, and its close sends nothing to a machine that does not run. One that pauses it in the middle of this call may
	 * find it woken, since a vendor wakes a machine for any new command, as may one whose pause lands in the instant
	 * between a close's read of the state and what it then sends.
	 *
	 * Refused with a standing: it does not run (paused, stopped, starting, failed), or a later caller has it (other, which
	 * says nothing else here). Refused with none: its vendor reads it in a state not known here. Code
	 * not_found or gone: there is no such machine now. Code invalid: it can't be opened as it is, whoever asks: it is a
	 * computer made here for a run or an agent, its rule lets something out, it starts programs of its vendor's, or the
	 * folder is not there to work in. Code unsupported: the vendor can't, or the machine's daemon knows no holders. No error
	 * names the id. Asked again, it does what is left to do. A close of the connection is all that lets go of the machine,
	 * and leaves what the caller started there running. Absent on a provider that cannot.
	 */
	openExisting?(id: string, context: ExistingContext): Promise<Result<ExistingComputer>>;
	/**
	 * Has the vendor close the way to a computer this provider connected to before and open it again, for one that runs
	 * and whose way in takes no connection (ComputerError.refusal). The computer, its programs and its time stay as they
	 * are. ok says only that the vendor gave a new way: a connect, which takes that one alone, says whether it answers. A
	 * failure with standing failed left no way to it. One whose release has begun gets none.
	 */
	renewLine?(ref: ComputerRef, context?: CallContext): Promise<Result<void>>;
	/**
	 * Idempotent: a computer already gone is ok. A "stop" capabilities().release does not declare is refused in words. A
	 * "detach" is refused in words, the computer as it was, on a provider with no persistence and on a run's computer.
	 * context.claim: a delete under that claim alone (ReleaseContext).
	 */
	release(ref: ComputerRef, how: ReleaseHow, context?: ReleaseContext): Promise<Result<void>>;
	/**
	 * Deletes a run's computer whose id alone is known, once the machine's own labels are read and carry every one of
	 * `labels` (RUN_LABEL among them): any other machine is refused and left as it is. ok is proof that it is gone: none
	 * found twice running, before or after the delete. None found once and then one there is no answer: code not_ready.
	 */
	releaseById?(id: string, labels: Record<string, string>, context?: ReleaseContext): Promise<Result<void>>;
	/**
	 * Sets the deadline to now + ttlMs: never earlier than the current deadline, never past created + maxLifetimeMs. A
	 * ttlMs that would move it earlier, or past that cap, is refused in words with the deadline unchanged: an extend
	 * never shortens a computer's life, and the cap counts from create, not from each call. It moves the vendor's timer,
	 * the deadline label and init's own deadline, in that order; when a step fails the computer ends earlier than asked,
	 * never later, and the error names what moved. The result is the deadline read back.
	 * Optional: a provider without it asks for the whole lifetime at create.
	 */
	extend?(ref: ComputerRef, ttlMs: number, context?: CallContext): Promise<Result<{ deadline: Date }>>;
	/** A URL that shows the screen live, the vendor's own. Optional. */
	stream?(ref: ComputerRef, options?: { viewOnly?: boolean }, context?: CallContext): Promise<Result<{ url: string; expiresAt?: Date }>>;
	/**
	 * Opens `port` of the computer's programs to the internet through the vendor's own tunnel (PortOpen): its URL and how
	 * the vendor guards it. Nothing passes through the caller: a request goes from the client to the vendor's edge to the
	 * computer. Opening a port already open answers it again. The port closes with the computer; there is no other close.
	 * A security boundary: whoever holds the URL and its auth reaches the program on the port. Optional: a provider
	 * declares it in its descriptor (ProviderDescriptor.ports), and one without it opens none.
	 */
	port?(ref: ComputerRef, port: number, context?: CallContext): Promise<Result<PortOpen>>;
	/**
	 * The computer's live view, for the runner's viewer (src/screen-watch.ts): frames to handlers.frame, each acked
	 * before the next; input() and close() on what it answers. Every computerd provider and the phone answer it through
	 * daemonWatch, on a connection of the watch's own. Optional; a computer with no screen refuses it as unsupported.
	 */
	watch?(ref: ComputerRef, handlers: ScreenWatchHandlers, options?: WatchOptions): Promise<Result<ScreenWatch>>;
	/**
	 * Removes what this provider's computers left behind outside the computers themselves (Docker: an egress proxy and its
	 * volume whose computer is not there), with all of these labels, and returns what it removed, by name. Optional; the
	 * janitor's sweep calls it after the computers, which release their own parts. With `mine`, only a leftover whose
	 * labels (the computer's spec labels it carries) `mine` answers true for is removed: a host shared by several callers
	 * has each remove its own alone. `mine` is asked before the provider reads the leftover's computer, so a caller whose
	 * answer says no create of its own is under way makes that read the last word.
	 * With `claimsBelow` (`labels` then name one run, RUN_LABEL), a leftover of that run whose epoch label reads below it
	 * is an ended claim's (releaseOlder: a later claim holds the run, or the run is over), with no create of it under way:
	 * removed whatever its age. One whose computer is there is never removed, with it or without.
	 */
	sweepLeftovers?(context: { labels: Record<string, string>; now: Date; signal?: AbortSignal; mine?: (labels: Record<string, string>) => boolean | Promise<boolean>; claimsBelow?: number }): Promise<Result<string[]>>;
	/**
	 * One account-level read with the provider's keys (a list by label, the vendor's whoami) that never creates a
	 * computer, so it never spends: Settings' "test connection". ok with words on what it read, or the error: unauthorized
	 * for a key the vendor refused, unreachable for a vendor not reached, or another code, its message never carrying a
	 * key. Optional.
	 */
	testConnection?(context?: CallContext): Promise<Result<{ detail: string }>>;
	/**
	 * What is left of the account's prepaid credit, in whole US cents: one read of the account that spends nothing. A
	 * vendor whose credit runs out starts no computer, so the janitor's sweep writes it to the log. Optional: a provider
	 * whose vendor bills afterwards, or doesn't say, has none.
	 */
	credit?(context?: CallContext): Promise<Result<{ cents: number }>>;
	/**
	 * Whether the vendor says that the computer `ref`, released before, is gone: one read, which spends nothing. For a
	 * vendor that answers a delete before the computer has ended, whose list() leaves a released one out at once.
	 */
	gone?(ref: ComputerRef, context?: CallContext): Promise<Result<boolean>>;
	/**
	 * The values Settings offers for a key a person picks rather than types (its descriptor key's `picked`), by the
	 * create() option it fills, read from the vendor with the provider's other keys and never making a computer: Orgo's
	 * workspaces, each its id and its name. ok with each value and its words; an error in words where there is none to
	 * pick (an account with no workspace) or the read failed. Optional; a provider whose descriptor picks a key has it.
	 */
	keyChoices?(option: string, context?: CallContext): Promise<Result<KeyChoice[]>>;
	/**
	 * The image its computers start from, made ready on its engine before the first create: built from its recipe, or
	 * pulled by name, when the engine lacks it; ok with the tag to put in spec.image. `onWait` is told once, before a build
	 * or a pull it waits on, never when the image is there. A provider whose descriptor declares prepareImage has it;
	 * optional for every other.
	 */
	prepareImage?(context?: CallContext & { onWait?: (making: "build" | "pull", tag: string) => void }): Promise<Result<string>>;
	/**
	 * Deletes the account's volume `name` (spec.volumes), its files with it: ok with whether there was one (a name the
	 * account has none of is ok, deleted false). The vendor's refusal of a volume still mounted is an error in words.
	 * A provider that declares volumes has it.
	 */
	deleteVolume?(name: string, context?: CallContext): Promise<Result<{ deleted: boolean }>>;
	/**
	 * Builds a caller's image from `image` (image-spec.ts: FROM a registry ref, the env, each step) at the vendor, and
	 * answers the image a create starts from (spec.image): the same spec answers the same image, built once (the vendor
	 * keeps it by its digest's name, or dedups it by its definition). `onProgress` is told the build's progress in words,
	 * where the vendor reads it out. A provider whose descriptor's images.builds is true has it.
	 */
	buildImage?(image: ImageSpec, context?: CallContext & { onProgress?: (words: string) => void }): Promise<Result<string>>;
	/** Why buildImage builds no spec here (no builder, or machines that dial this server), in words; undefined where it
	 *  does. No vendor call: what a caller holding a pin of an earlier build reads before it starts from that pin. */
	buildRefusal?(): string | undefined;
	/** Whether the vendor still holds `image`, one buildImage answered: false where it is gone. Where buildImage is. */
	hasImage?(image: string, context?: CallContext): Promise<Result<boolean>>;
}
