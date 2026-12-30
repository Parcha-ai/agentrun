// Daytona's descriptor: a sandbox on Daytona's cloud, with GPUs when asked; the run's folder on an Archil disk only where
// the operator gives an Archil egress relay (a self-hosted Daytona target), never on Daytona's hosted cloud.
import { defineProvider } from "../descriptor.js";
import type { GpuCapability } from "../provider.js";
import { LINUX_DESKTOP, SANDBOX } from "./shared.js";

/** The key that turns on a Daytona computer's Archil mount: the operator's Archil egress relay (archilEgress). */
export const DAYTONA_ARCHIL_EGRESS = "DAYTONA_ARCHIL_EGRESS";

/**
 * The key that sends a Daytona machine that dials through the operator's relay, `<IPv4 relay>:<port>` (attachEgress):
 * for a self-hosted target whose sandboxes reach only the addresses its runners allow.
 */
export const DAYTONA_ATTACH_EGRESS = "DAYTONA_ATTACH_EGRESS";

/**
 * The key that sends a Daytona computer's HTTPS tunnels through the operator's public egress, `<IPv4>:<port>`
 * (publicEgress): for a self-hosted target whose sandboxes reach only the addresses its runners allow, with a gate there
 * that admits by the TLS server name.
 */
export const DAYTONA_PUBLIC_EGRESS = "DAYTONA_PUBLIC_EGRESS";

/** Why a Daytona computer made with no Archil egress takes no Archil mount: check() refuses one in these words. */
export const DAYTONA_NO_ARCHIL = `Archil mounts don't work on Daytona's hosted cloud, where Archil's client hangs on its sandboxes; a self-hosted Daytona target takes one once its operator sets ${DAYTONA_ARCHIL_EGRESS}`;

/** The image a Daytona computer starts from when its spec names "default": Daytona's own default snapshot. */
export const DAYTONA_DEFAULT_SNAPSHOT = "default";

/** The one region Daytona runs a GPU sandbox in, whatever the provider's target. */
export const DAYTONA_GPU_REGION = "earth";
/**
 * The snapshot every GPU sandbox is made from: Daytona's general GPU snapshot, its default sandbox image (user daytona,
 * passwordless sudo) with the CUDA toolkit, as Daytona's dashboard makes one (GET /snapshots/daytona-gpu, 11-11). A GPU
 * spec names it, or "default"; no other snapshot is proven to give a GPU computer, so check() refuses one.
 */
export const DAYTONA_GPU_SNAPSHOT = "daytona-gpu";
/**
 * The GPU a snapshot gives every sandbox made from it. A Daytona snapshot carries its own resources, GPUs among them: a
 * create that names a snapshot sends none (Daytona answers 400 "Cannot specify Sandbox resources when using a
 * snapshot", live 11-11), so a GPU computer's type and count are its snapshot's, and the read-back is held to them.
 */
export interface DaytonaSnapshotGpu {
	type: string;
	count: number;
}
/** Daytona's default snapshots, by name, each an exact type its pinned image (the snapshot) fixes the size of; a create
 *  that names none gets the default's, 1 vCPU and 1 GiB. Source:
 *  www.daytona.io/docs/snapshots/#default-snapshots (size catalog 12-07). */
export const DAYTONA_SIZED_TYPES = [
	{ name: "daytona-small", cpus: 1, memoryGb: 1, diskGb: 3 },
	{ name: "daytona-medium", cpus: 2, memoryGb: 4, diskGb: 8 },
	{ name: "daytona-large", cpus: 4, memoryGb: 8, diskGb: 10 },
] as const;
/** daytona-gpu's GPU, as GET /snapshots/daytona-gpu declares it (gpu 1, gpuType H100; 11-11). */
export const DAYTONA_GPU_SNAPSHOT_GPU: Readonly<DaytonaSnapshotGpu> = Object.freeze({ type: "H100", count: 1 });
/** The images a GPU computer made from GPU snapshot `snapshot` may be asked from: that snapshot, or "default", which
 *  stands for it; check() refuses any other with GPUs, and the descriptor declares the same (GpuCapability.images). */
export function daytonaGpuImages(snapshot: string): string[] {
	return [snapshot, DAYTONA_DEFAULT_SNAPSHOT];
}
/**
 * The GPUs Daytona offers, as capabilities().gpu and its configuration declare them: the GPU of its GPU snapshot,
 * daytona-gpu, alone (another type needs a snapshot of its own), with its limits on a GPU sandbox: its stop deletes it
 * (no pause, no snapshot: nothing is kept), it runs in region earth, it has the snapshot's 16 vCPUs, 100 GiB of memory
 * and 400 GiB of disk, it may be preempted (daytona.io/pricing lists its GPUs as "Preemptible GPU prices", 11-10), and
 * it takes a synced folder alone: Daytona's GPU host gives no /dev/fuse, even to root (live 11-11), and the archil client
 * mounts through FUSE, so an Archil mount is refused in words. A GPU computer starts from daytona-gpu, asked as its
 * name or "default", alone (daytonaGpuImages): a snapshot the operator names (AGENTRUN_DAYTONA_SNAPSHOT) gives none.
 */
export const DAYTONA_GPU: Readonly<GpuCapability> = Object.freeze({
	types: [DAYTONA_GPU_SNAPSHOT_GPU.type],
	max: DAYTONA_GPU_SNAPSHOT_GPU.count,
	images: daytonaGpuImages(DAYTONA_GPU_SNAPSHOT),
	preemptible: true,
	stopDeletes: true,
	region: DAYTONA_GPU_REGION,
	perGpu: { cpus: 16, memoryMb: 100 * 1024, diskMb: 400 * 1024 },
	mounts: ["sync" as const],
	unmounted: Object.freeze({ why: "Daytona's GPU runtime gives it no /dev/fuse", yet: false }),
});

/**
 * Our GPU snapshots: box/Dockerfile built with a GPU (box/build-daytona.py --gpu <type>), named
 * agentrun-archil-gpu-<type>-<the recipe's hash>. Their user is root and they carry the Archil client and our helper,
 * but their GPU computers take no mount either: Daytona's GPU host gives no /dev/fuse. The name says the GPU: one of
 * the type it names (the build's resources).
 */
const ARCHIL_GPU_SNAPSHOT = /^agentrun-archil-gpu-(h100)-[0-9a-f]{12}$/;
const ARCHIL_GPU_TYPES: Readonly<Record<string, string>> = { h100: "H100" };

/** The snapshot a provider makes its GPU computers from, and its GPU. */
export interface DaytonaGpuSnapshot extends DaytonaSnapshotGpu {
	snapshot: string;
}

/**
 * The GPU snapshot a provider with the gpuSnapshot option (or none) makes its GPU computers from: daytona-gpu when none
 * is given; else ours, with the GPU its name says. Throws in words for a name that is not one of ours
 * (box/build-daytona.py --gpu prints it).
 */
export function daytonaGpuSnapshot(gpuSnapshot?: string): DaytonaGpuSnapshot {
	if (gpuSnapshot === undefined) return { snapshot: DAYTONA_GPU_SNAPSHOT, ...DAYTONA_GPU_SNAPSHOT_GPU };
	const named = ARCHIL_GPU_SNAPSHOT.exec(gpuSnapshot);
	const type = named === null ? undefined : ARCHIL_GPU_TYPES[named[1] as string];
	if (type === undefined) throw new Error(`gpuSnapshot ${JSON.stringify(gpuSnapshot)} is not a GPU snapshot of box/Dockerfile: box/build-daytona.py --gpu H100 prints its name, agentrun-archil-gpu-h100-<12 hex digits>`);
	return { snapshot: gpuSnapshot, type, count: 1 };
}

/** The GPUs a provider declares for its GPU snapshot (DAYTONA_GPU's limits and synced folder, the snapshot's GPU and
 *  images): a copy. */
export function daytonaGpu(gpuSnapshot?: string): GpuCapability {
	const { snapshot, type, count } = daytonaGpuSnapshot(gpuSnapshot);
	return { ...DAYTONA_GPU, types: [type], max: count, images: daytonaGpuImages(snapshot), perGpu: { ...(DAYTONA_GPU.perGpu as NonNullable<GpuCapability["perGpu"]>) }, mounts: ["sync"] };
}

export const DAYTONA = defineProvider({
	id: "daytona",
	availability: "gpu",
	label: "Daytona",
	keys: [
		{ name: "DAYTONA_API_KEY", option: "apiKey", required: true },
		{ name: "DAYTONA_ORGANIZATION_ID", option: "organizationId", required: false },
		{ name: "DAYTONA_API_URL", option: "apiUrl", required: false },
		{ name: "DAYTONA_TARGET", option: "target", required: false },
		{ name: DAYTONA_ARCHIL_EGRESS, option: "archilEgress", required: false },
		{ name: DAYTONA_ATTACH_EGRESS, option: "attachEgress", required: false },
		{ name: DAYTONA_PUBLIC_EGRESS, option: "publicEgress", required: false },
		// How long the check after a create looks for the sandbox in the label listing, in ms (DaytonaProviderOptions.listedMs): no secret, a tuning.
		{ name: "DAYTONA_LISTED_MS", option: "listedMs", required: false },
		// The warm pool kept on the current baked image, a whole number (DaytonaProviderOptions.warmPool): no secret, a
		// tuning; unset or 0, no pool and no pool call. Above 0 it needs DAYTONA_TARGET.
		{ name: "DAYTONA_WARM_POOL", option: "warmPool", required: false },
	],
	// How the server reaches its machines: exec (the provider's default, when the server's settings name none), a session
	// command through the toolbox per connection, or dial, the machine dials the server (a snapshot of box/Dockerfile).
	settings: [{ name: "daytonaConnect", option: "connect" }],
	// What the provider says that is no failure.
	notes: { option: "onNote" },
	connect: "either",
	metered: true,
	// A sandbox's create takes no size of its own: its snapshot fixes it (daytona.ts create: the image is the snapshot).
	// With none named, Daytona's default snapshot (1 vCPU, 1 GiB); each of its other default snapshots is an exact type
	// among the configurations below, with its size (DAYTONA_SIZED_TYPES). An operator's own snapshot (imageEnv) has its
	// own size, which no catalog knows. Source: www.daytona.io/docs/snapshots/#default-snapshots (size catalog 12-07).
	sizes: { sandbox: { default: { name: "default", cpus: 1, memoryGb: 1 } } },
	// Its create answers the size the vendor runs the computer at (resources), which its time is priced by.
	sized: true,
	// A port through its preview link (daytona.ts port), the sandbox made not public, so Daytona's proxy takes only
	// requests with the link's token.
	ports: "provider_token",
	// No mount by default: on Daytona's hosted cloud, Archil's client (0.10.1) mounts on its container sandboxes, but
	// nothing reads its /dev/fuse after, so the first statx of the folder hangs, on every kernel and mount shape tried
	// (live, 11-14). An Archil mount is refused in these words, before any request. A self-hosted Daytona target whose
	// sandboxes reach Archil through the operator's egress relay mounts it (live, 11-14): the operator sets
	// DAYTONA_ARCHIL_EGRESS, and a provider made with it takes an Archil mount (mountsOf).
	mounts: [],
	unmounted: { archil: DAYTONA_NO_ARCHIL },
	mountsWith: { archil: DAYTONA_ARCHIL_EGRESS },
	// None: its programs run in a network of their own, their loopback alone (isolation.ts), and the sandbox is made with
	// networkBlockAll. Open and a list: the sandbox is not blocked (the account's tier may still limit where it goes), and
	// its programs' one way out is init's egress proxy, which reaches the public internet alone, and with a list its hosts
	// alone (hosted/network.ts).
	network: ["none", "open", "allow"],
	// A linux computer, with GPUs when asked; or, on connect dial alone, a desktop with none: a snapshot of box/Dockerfile's
	// X server, started through computerd over the socket the sandbox dialed, and xfwm4, which computerd starts itself
	// (init --window-manager), at the snapshot's 2 CPUs and 4 GiB (box/build-daytona.py). The desktop's configuration
	// selects dial itself, whatever daytonaConnect says: a provider on connect exec refuses kind desktop when it is made
	// (kindRefusal; the why is PROVIDERS.md's Daytona bullet). Both are containers, the provider's default sandbox class.
	capabilities: [
		// No named volumes: Daytona's mount one over object storage that the computer's user can add a file to but not
		// delete one from (rm: Operation not permitted), nor chown, and a create naming one failed to start 2 times in 4
		// (400 "failed to mount S3 volume"; live 12-08). That is no folder to keep a computer's work in.
		{ ...SANDBOX, isolation: "container", gpu: DAYTONA_GPU },
		...DAYTONA_SIZED_TYPES.map(({ name, ...size }) => ({ ...SANDBOX, isolation: "container" as const, type: name, image: name, size })),
		{ ...LINUX_DESKTOP, isolation: "container", options: { kind: "desktop", connect: "dial" } },
	],
	defaultImage: { sandbox: DAYTONA_DEFAULT_SNAPSHOT },
	// The operator's own snapshot for every Daytona computer, named here; the default snapshot stands while unset. A
	// computer with an Archil mount needs a snapshot of box/Dockerfile (box/build-daytona.py prints its name).
	imageEnv: "AGENTRUN_DAYTONA_SNAPSHOT",
	// box/build-daytona.py registers this release's box snapshot at this shape. Other snapshots can have different sizes.
	boxImageSize: {
		imagePrefix: "agentrun-box-",
		kind: "desktop",
		size: { name: "default", cpus: 2, memoryGb: 4, diskGb: 10 },
	},
	// A sandbox starts from a snapshot its caller names, or one Daytona builds from a spec (daytona-bake.ts buildImage: a
	// snapshot named by the spec's digest, its Dockerfile FROM the ref with the env and each step), found by that name
	// once built.
	images: { names: "the name or id of a snapshot in this Daytona account", builds: true },
	load: () => import("../daytona.js"),
});
