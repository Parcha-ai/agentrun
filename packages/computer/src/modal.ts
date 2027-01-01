// The Modal host: Modal sandboxes on the VM runtime, and on gVisor for a GPU computer (Modal's one GPU runtime), every
// call through Modal's JS SDK client (the `modal` package, this package's optional dependency), whose types it imports as types only (erased at build: nothing loads at
// import). A Modal sandbox's command is its main process, so computerd is pid1: the sandbox's command is the
// shared entrypoint, which waits for the daemon and becomes init, and Modal finishes the sandbox when init exits. Modal
// has no file API, so the daemon goes in through exec's stdin; it has no kill for an exec (one is killed by its pid), and
// reads no network back, so the probe from inside stands for network none. With connect "dial", the sandbox's command is
// the box image's agentrun-dial instead, with the boot env, and the machine dials the server: no exec at all. The rest of the computer is the shared
// machine-host adapter's (./hosted/provider.ts). Every SDK fact below is cited in the README's Modal section, from
// modal-client@64880502 (js/src) and Modal's docs.
import type { App, Image, ModalClient, Sandbox, SandboxCreateParams } from "modal";
import { boxImageRef } from "./box-image.js";
import { MODAL, MODAL_MAX_MEMORY_GIB } from "./descriptors/modal.js";
import { DEFAULT_CPUS, DEFAULT_MEMORY_MB, WORK } from "./drift.js";
import { createHash } from "node:crypto";
import { type HostCall, HostError, type HostFacts, type Machine, type MachineBake, type MachineHost, type MachineProcess, type MachineRequest } from "./host.js";
import { type ImageSpec, imageSpecLayers } from "./image-spec.js";
import { HostedProvider, type HostedOptions, type HostedTimeouts } from "./hosted/provider.js";
import { httpsBase } from "./hosted/rest.js";
import { AGENTRUN_DIAL, PID_WRAPPER, pidKill, pidStderr } from "./hosted/scripts.js";
import { connectOf, kindRefusal } from "./descriptor.js";
import { isWhole } from "./hosted/values.js";
import type { ComputerResources, ComputerSpec, GpuSpec, PortOpen, Refusal } from "./provider.js";
import { type ComputerErrorCode, ok, type Result } from "./result.js";
import { vendorSdk } from "./vendor-sdk.js";

/**
 * The SDK's own types, imported as types only: erased at build, so nothing loads the SDK from here. The host passes its
 * own client (or the constructor), which these name.
 */
export type ModalSdk = object;
type SdkClient = ModalClient;

/**
 * The Modal provider's options: the client and the app, then the shared adapter's (HostedOptions), kind among them: a
 * desktop on connect dial alone.
 */
export interface ModalProviderOptions extends Omit<HostedOptions, "desktop" | "maxLifetimeMs"> {
	/** The host's Modal client. */
	sdk: ModalSdk;
	/** The Modal App the sandboxes live in; made when missing. */
	app: string;
	/** The longest lifetime check takes, in ms: at most 24 hours, Modal's longest timeout, which is the default. */
	maxLifetimeMs?: number;
	timeouts?: Partial<HostedTimeouts>;
	/**
	 * exec (default): the daemon goes in through exec's stdin and each connection is a bridge through Modal's exec. dial:
	 * the sandbox's command is the box image's agentrun-dial, and the machine dials the server (options.dial), which
	 * every connection goes over.
	 */
	connect?: "exec" | "dial";
}


/** A GPU as the SDK takes it: the type, then :count past one ("T4", "H100:8"). */
const modalGpu = ({ type, count }: GpuSpec) => (count === 1 ? type : `${type}:${count}`);

/** The Modal SDK's default API endpoint at revision 64880502. HTTPS uses port 443 when the endpoint omits the port. */
export const MODAL_DEFAULT_SERVER_URL = "https://api.modal.com";

/** What modalClient gives the SDK's ModalClient: the token, explicitly, so the SDK fills none of it in. */
export interface ModalClientParams {
	tokenId: string;
	tokenSecret: string;
}

/** The SDK's ModalClient constructor, or a stand-in for one. */
export type ModalClientConstructor = new (params: ModalClientParams) => unknown;

/** What modalClient takes: the token, the server it goes to, and the SDK's client class. */
export interface ModalClientOptions {
	/** The Modal token's id and secret. Serve passes its MODAL_TOKEN_ID and MODAL_TOKEN_SECRET; the conformance module the token it reads. */
	tokenId: string;
	tokenSecret: string;
	/** The server the token goes to, https alone; default the SDK's, https://api.modal.com. */
	serverUrl?: string;
	/** The SDK's ModalClient; imported from the host's modal package by default. */
	ModalClient?: ModalClientConstructor;
}

/** What create() takes: the provider's options, the client's in place of the SDK. */
export interface ModalCreateOptions extends Omit<ModalProviderOptions, "sdk">, ModalClientOptions {}

/** The construction now running, or the last one: the next waits for it, so two never overlap. */
let constructing: Promise<unknown> = Promise.resolve();

/**
 * A Modal client given the token passed in, and nothing of the environment: a tokenId and tokenSecret passed to
 * ModalClient replace what the environment or the profile held, and clear any OAuth credentials (client.ts:124-148), so a
 * MODAL_TOKEN_ID or ~/.modal.toml on the host is never used. The key goes only to options.serverUrl, else the SDK's
 * default (config.ts:143). ModalClient cannot take a server explicitly: it declares `endpoint` (client.ts:51) and never
 * reads it, and the control-plane client is made from the profile's serverUrl (client.ts:131, 175, 281), which getProfile
 * takes from MODAL_SERVER_URL before any profile's server_url (config.ts:140-143), the profile being MODAL_PROFILE's or the
 * active one in MODAL_CONFIG_PATH or ~/.modal.toml (config.ts:76-82, 126-137).
 *
 * So this is the library's one touch of the environment, a guard and not a setting (README, Settings): an ambient
 * MODAL_SERVER_URL is refused, and MODAL_SERVER_URL is set to the chosen server only while the client is constructed,
 * and put back after, so no profile can redirect the key. process.env is the whole process's: constructions run one at a
 * time, each waiting for the last, so none sees another's server. The modal package, an optional dependency, is loaded
 * only here.
 */
export async function modalClient({ tokenId, tokenSecret, serverUrl = MODAL_DEFAULT_SERVER_URL, ModalClient }: ModalClientOptions): Promise<ModalSdk> {
	if (typeof tokenId !== "string" || tokenId === "" || typeof tokenSecret !== "string" || tokenSecret === "") {
		throw new Error("the Modal provider needs options.tokenId and options.tokenSecret, a Modal token: it reads none from the environment, so the caller passes it");
	}
	const server = httpsBase(serverUrl, "the Modal server URL (options.serverUrl)");
	const ambient = `the Modal provider refuses to start while MODAL_SERVER_URL is set: the SDK would send the key there. Unset it, and pass the server as options.serverUrl if it is not ${MODAL_DEFAULT_SERVER_URL}`;
	if (process.env.MODAL_SERVER_URL) throw new Error(ambient);
	const Client = ModalClient ?? (await vendorSdk<{ ModalClient: ModalClientConstructor }>(MODAL.label, "modal")).ModalClient;
	// getProfile reads MODAL_SERVER_URL from process.env when the client is constructed (client.ts:123), and the
	// control-plane client is made then (client.ts:175); afterwards process.env is as it was. One construction at a time.
	const turn = constructing.then(() => {
		if (process.env.MODAL_SERVER_URL) throw new Error(ambient);
		const before = process.env.MODAL_SERVER_URL;
		process.env.MODAL_SERVER_URL = server;
		try {
			return new Client({ tokenId, tokenSecret }) as ModalSdk;
		} finally {
			if (before === undefined) delete process.env.MODAL_SERVER_URL;
			else process.env.MODAL_SERVER_URL = before;
		}
	});
	constructing = turn.catch(() => undefined);
	return turn;
}

/**
 * A ModalProvider from its options alone: the client as modalClient makes it from the token and server passed in, and
 * the app (required). It reads no environment but the guard modalClient keeps: serve passes its MODAL_TOKEN_ID,
 * MODAL_TOKEN_SECRET and AGENTRUN_BOX_APP, the conformance module the settings it reads. The app and the token are
 * checked before any client is made, and neither is ever echoed.
 */
export async function create(options: ModalCreateOptions): Promise<ModalProvider> {
	const { tokenId, tokenSecret, serverUrl, ModalClient, ...rest } = options ?? ({} as ModalCreateOptions);
	if (typeof rest.app !== "string" || rest.app.trim() === "") throw new Error("options.app, the Modal app its sandboxes live in, is required");
	const sdk = await modalClient({ tokenId, tokenSecret, ...(serverUrl === undefined ? {} : { serverUrl }), ...(ModalClient ? { ModalClient } : {}) });
	return new ModalProvider({ ...rest, sdk });
}

/** The conformance CLI's module for Modal: its live switch, the run's 30-minute cap and the drifted twin. */
export const conformance = () => import("./conformance/modal.js");

/** An image Modal already holds, by its id, as box/build-modal.py prints it: opened with images.fromId, never pulled. */
const MODAL_IMAGE_ID = /^im-[A-Za-z0-9]+$/;
/** "A Sandbox can carry up to 10 tags" (guide/sandboxes#tagging): the adapter's own labels count among them. */
const MAX_TAGS = 10;
/** Modal holds a sandbox's tags, their names and values together, to 512 bytes: a create past it is refused at Modal
 *  ("a sandbox's cumulative tags size (533 bytes) cannot exceed 512 bytes", 11-12). */
const MAX_TAG_BYTES = 512;
/** "a timeout of up to 24 hours" (guide/sandboxes#timeouts). */
const MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** How long Modal keeps a baked image (snapshotFilesystem's ttlMs): a day, then it is baked again. */
const BAKE_TTL_MS = 24 * 60 * 60 * 1000;
/** Modal's own default request (guide/sandbox-resources, "Pay for what you use"): a spec's sizes are limits, as in Docker. */
const CPU_REQUEST = 0.125;
const MEMORY_REQUEST_MIB = 128;
/** "1 core = 2 vCPUs" (guide/sandbox-resources): a spec's cpus are CPUs, Modal's cpu is physical cores. */
const CPUS_PER_CORE = 2;

/**
 * A sandbox's size, as its computer is priced: the limits its create set (`cpuLimit` in cores, as vCPUs, and
 * `memoryLimitMiB`), read from the very params the create sends. Modal reads no size back, and bills a sandbox by
 * max(request, use) up to those limits, so the limit is the most its time can cost (ComputerResources).
 */
const sizeOf = (params: Pick<SandboxCreateParams, "cpuLimit" | "memoryLimitMiB">): ComputerResources => ({
	...(params.cpuLimit === undefined ? {} : { cpus: params.cpuLimit * CPUS_PER_CORE }),
	...(params.memoryLimitMiB === undefined ? {} : { memoryMb: params.memoryLimitMiB }),
});

/**
 * Modal's bounds over the adapter's: a create builds the image layer and waits for the sandbox to be scheduled, a
 * terminate is asynchronous, and the daemon is streamed in through exec.
 */
const MODAL_TIMEOUTS: Partial<HostedTimeouts> = { requestMs: 60_000, createMs: 600_000, uploadMs: 300_000, listMs: 120_000, goneMs: 120_000, pollMs: 500, mountMs: 120_000 };

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Classify Modal SDK errors by name or, for transport errors, by gRPC status code. */
function codeOf(error: unknown): ComputerErrorCode {
	const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
	if (name === "NotFoundError" || code === 5) return "not_found";
	if (name === "InvalidError" || code === 3) return "invalid";
	// gRPC's UNAUTHENTICATED and PERMISSION_DENIED: a token Modal refused.
	if (code === 16 || code === 7) return "denied";
	// gRPC's FAILED_PRECONDITION on an exec: the sandbox is ending on its own ("Modal Sandbox is shutting down", from
	// TaskExecStart, when its command, init, has exited). Gone, so create waits to read why.
	if (code === 9) return "gone";
	return "vendor";
}

/** Modal's sandboxes as a MachineHost (./host.ts). */
class ModalHost implements MachineHost {
	readonly descriptor = MODAL;
	readonly facts: HostFacts;
	/** connect exec alone: a dial host has none (HostFacts.connect). */
	readonly exec?: MachineHost["exec"];
	readonly dialExit?: MachineHost["dialExit"];
	readonly #sdk: SdkClient;
	readonly #appName: string;
	/** Each sandbox create or a read gave, by id: let go of at its delete. */
	readonly #sandboxes = new Map<string, Sandbox>();
	/** Each sandbox's size, by id, from the limits its create set (sizeOf): this provider's creates alone, let go of at
	 *  its delete. A sandbox another process made has none here, and is read with no size. */
	readonly #sizes = new Map<string, ComputerResources>();
	#app: App | undefined;

	constructor(sdk: SdkClient, app: string, connect: "exec" | "dial") {
		this.#sdk = sdk;
		this.#appName = app;
		this.facts = {
			// The sandbox's command is the entrypoint, which becomes init: Modal finishes the sandbox when that main process
			// exits (sandbox.ts:384-388), so init's exit ends the computer. On dial the command is agentrun-dial, which
			// starts init as its child and becomes `computerd attach`.
			daemon: connect === "dial" ? "child" : "pid1",
			...(connect === "dial" ? { connect } : {}),
			// A GPU computer runs on gVisor, Modal's one GPU runtime (its descriptor's gpu.isolation): vm is every other computer's.
			isolation: "vm",
			lifetime: "vendor",
			maxLifetimeMs: MAX_LIFETIME_MS,
			// Images must be linux/amd64 (guide/existing-images).
			arch: "amd64",
			// No listener of Modal's own inside a sandbox is documented, so none is declared.
			vendorAgentPorts: [],
			// The box image has xfwm4 (box/install.sh's desktop step), for a desktop (connect dial alone).
			windowManager: true,
			// Never root: each connection is Modal's exec of the stdio bridge, as Modal's root, outside the daemon.
			user: ["uid"],
			// Packed: the server's labels (a mount, a network list, an owner, a run and its deadlines) pass 512 bytes as they
			// are. A value holds 64 KiB, so the map is one tag. Sandboxes made before packing carry their tags as given.
			labels: { count: MAX_TAGS, bytes: MAX_TAG_BYTES, packed: { unpacked: true } },
		};
		if (connect === "exec") this.exec = (id, argv, ctx) => this.#exec(id, argv, ctx);
		else this.dialExit = (id) => this.#dialExit(id);
		// The account is the client's token id (public, never the secret) with its server and the app: no token id in the
		// client's profile, no account to scope an image to, and no bake.
		const { serverUrl, tokenId } = (sdk as { profile?: { serverUrl?: unknown; tokenId?: unknown } }).profile ?? {};
		if (connect === "exec" && typeof tokenId === "string" && tokenId !== "") {
			this.bake = {
				scope: createHash("sha256").update(`modal\n${String(serverUrl)}\n${tokenId}\n${app}`).digest("hex"),
				snapshot: (id, _name, ctx) => this.#snapshot(id, ctx),
				forget: async (image) => {
					await this.#sdk.images.delete(image);
				},
			};
		}
	}

	readonly bake?: MachineBake;

	/**
	 * A spec's image built by Modal's image builder (MachineHost.buildImage): FROM its ref (images.fromRegistry), then
	 * one layer of its env and its steps (dockerfileCommands, image-spec.ts imageSpecLayers), built in the app
	 * (Image.build), answering its im- id, which a create opens by fromId. Modal keeps an image by its definition
	 * (ImageGetOrCreate), so the same spec answers the same id and builds nothing. Modal's builder reads out no progress
	 * to this SDK: the one word is that it builds.
	 */
	async buildImage(spec: ImageSpec, name: string, say: (words: string) => void, ctx: HostCall): Promise<string> {
		void ctx;
		const layers = imageSpecLayers(spec);
		const base = this.#sdk.images.fromRegistry(spec.from);
		const image = layers.length === 0 ? base : base.dockerfileCommands(layers);
		// Its steps: the env and each RUN, never the USER root every spec's layers open with.
		const steps = layers.filter((line) => !line.startsWith("USER ")).length;
		say(`Modal builds ${name} FROM ${spec.from}${steps === 0 ? "" : ` with ${steps} step${steps === 1 ? "" : "s"}`}`);
		const built = await image.build((await this.#theApp(true)) as App);
		if (typeof built?.imageId !== "string" || !MODAL_IMAGE_ID.test(built.imageId)) throw new HostError("vendor", `Modal's build of ${name} answered no image id`);
		return built.imageId;
	}

	/** Whether Modal still holds the image `id` (MachineHost.hasImage): images.fromId, which throws NotFoundError for one it lost. */
	async hasImage(id: string, ctx: HostCall): Promise<boolean> {
		void ctx;
		const fromId = this.#sdk.images.fromId;
		if (typeof fromId !== "function") throw new HostError("unsupported", "options.sdk has no images.fromId to read an image by: pass the SDK's own ModalClient");
		try {
			await fromId.call(this.#sdk.images, id);
			return true;
		} catch (error) {
			if (codeOf(error) === "not_found") return false;
			throw error;
		}
	}

	/**
	 * The seed's filesystem as an image (Sandbox.snapshotFilesystem), which creates open by its id (images.fromId), kept by
	 * Modal for BAKE_TTL_MS: one whose process ended without forgetting it is dropped by Modal then.
	 */
	async #snapshot(id: string, ctx: HostCall): Promise<{ image: string; expiresAt: Date }> {
		const sandbox = await this.#sandbox(id);
		const made = await sandbox.snapshotFilesystem({ timeoutMs: ctx.timeoutMs, ttlMs: BAKE_TTL_MS });
		return { image: made.imageId, expiresAt: new Date(Date.now() + BAKE_TTL_MS) };
	}

	errorCode(error: unknown): ComputerErrorCode {
		return codeOf(error);
	}

	/**
	 * The app, looked up once per provider, and made when missing by create alone: a listing before any computer makes
	 * nothing and finds none (undefined). A failed or missing lookup is tried again next time.
	 */
	async #theApp(make: boolean): Promise<App | undefined> {
		try {
			this.#app ??= await this.#sdk.apps.fromName(this.#appName, { createIfMissing: make });
		} catch (error) {
			if (make || codeOf(error) !== "not_found") throw error;
		}
		return this.#app;
	}

	/** The sandbox with an id: the one create gave, or sandboxes.fromId, which throws NotFoundError for one Modal does not know. */
	async #sandbox(id: string): Promise<Sandbox> {
		return this.#sandboxes.get(id) ?? this.#sdk.sandboxes.fromId(id);
	}

	/**
	 * Modal's own rules of a spec, over the adapter's: an image Modal can pull or holds (no option, no space), sizes in
	 * the units Modal takes. No call; the adapter holds the tags to Modal's 10 and 512 bytes (facts.labels).
	 */
	check(spec: Partial<ComputerSpec>): Refusal[] {
		const refusals: Refusal[] = [];
		const refuse = (field: string, message: string) => refusals.push({ field, message });
		const { image, cpus, memoryMb } = spec;
		if (typeof image === "string" && (image.startsWith("-") || /\s/.test(image))) {
			refuse("image", "an image is a registry tag for linux/amd64 that Modal can pull, such as debian:bookworm-slim, or an image Modal holds by its id (im-...)");
		}
		if (cpus !== undefined && !(isNumber(cpus) && cpus >= CPU_REQUEST * CPUS_PER_CORE)) {
			refuse("cpus", `cpus must be a number of CPUs of at least ${CPU_REQUEST * CPUS_PER_CORE}: Modal counts physical cores, 2 CPUs each, and requests ${CPU_REQUEST} of one by default`);
		}
		if (memoryMb !== undefined && !(isWhole(memoryMb) && memoryMb > 0 && memoryMb <= MODAL_MAX_MEMORY_GIB * 1024)) {
			refuse("memoryMb", `Modal memoryMb must be a whole number of MiB above 0 and at most ${MODAL_MAX_MEMORY_GIB} GiB`);
		}
		return refusals;
	}

	/**
	 * sandboxes.create in the app: the request's image (an im- id opened by fromId, else a registry tag) with the
	 * workdir the computer's home, the image's own ENTRYPOINT cleared and the adapter's entrypoint as its command, the lifetime as its timeout in the whole seconds the
	 * SDK takes, the spec's sizes as limits over Modal's small default request, no network unless the adapter asks egress
	 * (an Archil computer's root, to reach Archil, or the egress proxy of a network open or a list), and the labels as its tags, on gVisor for a GPU computer.
	 */
	async create(req: MachineRequest, ctx: HostCall): Promise<{ id: string }> {
		void ctx;
		// A dial machine's command is the box image's agentrun-dial, and its boot env goes in as env, which the SDK sends as
		// an ephemeral Secret (Secret.fromObject, modal@0.11.1 dist/index.js mergeEnvIntoSecrets).
		const command = req.boot === undefined ? req.command : [AGENTRUN_DIAL];
		if (command === undefined) throw new HostError("invalid", "a Modal sandbox's command is the entrypoint the adapter gives a pid1 host, and the request has none");
		let base: Image;
		if (MODAL_IMAGE_ID.test(req.image)) {
			const fromId = this.#sdk.images.fromId;
			if (typeof fromId !== "function") throw new HostError("invalid", `the image ${req.image} is a Modal image id, and options.sdk has no images.fromId to open it: pass the SDK's own ModalClient`);
			base = await fromId.call(this.#sdk.images, req.image);
		} else base = this.#sdk.images.fromRegistry(req.image);
		const cpus = req.cpus ?? DEFAULT_CPUS;
		const memoryMb = req.memoryMb ?? DEFAULT_MEMORY_MB;
		const cpuLimit = cpus / CPUS_PER_CORE;
		// Each named volume, made where the account has none (v2, Modal's own pick for a new one: guide/volumes), by its path.
		const volumes = req.volumes === undefined ? undefined : Object.fromEntries(await Promise.all(Object.entries(req.volumes).map(async ([path, name]) => [path, await this.#sdk.volumes.fromName(name, { createIfMissing: true, version: 2 })] as const)));
		const params: SandboxCreateParams = {
			...(req.gpu === undefined ? { runtime: "vm" } : { runtime: "gvisor", gpu: modalGpu(req.gpu) }),
			...(volumes === undefined ? {} : { volumes }),
			command: [...command],
			...(req.boot === undefined ? {} : { env: { ...req.boot.env } }),
			timeoutMs: Math.ceil(req.lifetimeMs / 1000) * 1000,
			workdir: WORK,
			cpu: Math.min(CPU_REQUEST, cpuLimit),
			cpuLimit,
			memoryMiB: Math.min(MEMORY_REQUEST_MIB, memoryMb),
			memoryLimitMiB: memoryMb,
			...(req.egress ? {} : { blockNetwork: true as const }),
			tags: req.labels,
		};
		// The image's own ENTRYPOINT cleared: the command is the whole of what runs. One that names a program (a caller's
		// python image, a vLLM server's) would take the command as its arguments and end the sandbox (live 12-08).
		// HOME is root's own there, never the computer's home: what Modal's build of this layer runs, it runs as root, and a
		// cache it leaves in its HOME would lie in the computer's home as root's, where the computer's user can't write.
		// Init's HOME is its script's (./hosted/scripts.ts), whatever the image says.
		const image = base.dockerfileCommands(["ENV HOME=/root", `WORKDIR ${WORK}`, "ENTRYPOINT []"]);
		const app = (await this.#theApp(true)) as App;
		const sandbox = await this.#sdk.sandboxes.create(app, image, params).catch((error: unknown) => {
			// The SDK builds the image, its pull included, before it asks for the sandbox, and says a build that failed by these
			// words alone (modal@0.11.1 dist/index.js Image.build).
			const said = error instanceof Error ? error.message : "";
			throw said.startsWith("Image build for ") ? new HostError("vendor", `the image ${req.image} could not be made: ${said}`, undefined, false, true) : error;
		});
		this.#sandboxes.set(sandbox.sandboxId, sandbox);
		this.#sizes.set(sandbox.sandboxId, sizeOf(params));
		return { id: sandbox.sandboxId };
	}

	/**
	 * The sandbox as a machine: running while poll reads null (sandbox.ts:2761-2771), its labels from its tags, its size
	 * the limits its create set (sizeOf) where this provider made it. One that has finished, or that Modal no longer
	 * knows, is none: a finished sandbox cannot run again. Modal reads no network, size or GPU back.
	 */
	async get(id: string, ctx: HostCall): Promise<Machine | undefined> {
		void ctx;
		return this.#machine(await this.#sandbox(id));
	}

	/**
	 * agentrun-dial's exit code (MachineHost.dialExit): on dial it is the sandbox's command, so the sandbox finishes with it
	 * and poll answers its code. undefined while the sandbox runs. The machine is gone by then, so there is no redial, and
	 * no dialLog: the code alone says why.
	 */
	async #dialExit(id: string): Promise<number | undefined> {
		return (await (await this.#sandbox(id)).poll()) ?? undefined;
	}

	/** One sandbox read: none once it has finished or Modal no longer knows it. */
	async #machine(sandbox: Sandbox): Promise<Machine | undefined> {
		try {
			if ((await sandbox.poll()) !== null) return undefined;
			const size = this.#sizes.get(sandbox.sandboxId);
			return { id: sandbox.sandboxId, labels: await sandbox.getTags(), state: "running", ...(size === undefined ? {} : { resources: size }) };
		} catch (error) {
			if (codeOf(error) === "not_found") return undefined;
			throw error;
		}
	}

	/**
	 * Every running sandbox in the app whose tags carry these labels: Modal's list asks for running sandboxes only
	 * (includeFinished: false, sandbox.ts:1135-1140), yet one terminated a moment ago is still listed, so each is polled,
	 * and one finished or no longer known is left out. One bound, ctx.timeoutMs, for the listing and every read. An app
	 * not made yet holds none.
	 */
	async list(labels: Record<string, string>, ctx: HostCall): Promise<Machine[]> {
		const until = Date.now() + ctx.timeoutMs;
		const app = await this.#theApp(false);
		if (app === undefined) return [];
		const iterator = this.#sdk.sandboxes.list({ appId: app.appId, tags: labels })[Symbol.asyncIterator]();
		const machines: Machine[] = [];
		try {
			for (;;) {
				if (Date.now() >= until) throw new HostError("timeout", `sandboxes.list read ${machines.length} sandboxes, and did not finish within ${ctx.timeoutMs / 1000} s`);
				const next = await iterator.next();
				if (next.done) break;
				const machine = await this.#machine(next.value);
				if (machine !== undefined) machines.push(machine);
			}
		} finally {
			Promise.resolve(iterator.return?.()).catch(() => {});
		}
		return machines;
	}

	/**
	 * terminate, which returns before Modal has ended the sandbox (sandbox.ts:1292-1296): the adapter waits for it to be
	 * gone. One Modal no longer knows (not_found, done to the adapter), or one that had finished when terminate failed, is done.
	 */
	async delete(id: string, ctx: HostCall): Promise<void> {
		void ctx;
		const sandbox = await this.#sandbox(id).finally(() => {
			this.#sandboxes.delete(id);
			this.#sizes.delete(id);
		});
		try {
			await sandbox.terminate();
		} catch (error) {
			if (codeOf(error) === "not_found") throw error;
			const finished = await sandbox.poll().then(
				(code) => code !== null,
				(polled: unknown) => codeOf(polled) === "not_found",
			);
			if (!finished) throw error;
		}
	}

	/** volumes.delete of the account's volume: true once deleted, false for a name Modal has no volume of. */
	async deleteVolume(name: string, ctx: HostCall): Promise<boolean> {
		void ctx;
		try {
			await this.#sdk.volumes.delete(name);
			return true;
		} catch (error) {
			if (codeOf(error) === "not_found") return false;
			throw error;
		}
	}

	/**
	 * A connect token for the port (Sandbox.createConnectToken): Modal's HTTPS URL to it, which Modal's edge refuses
	 * (401) without the token as a bearer. A sandbox made with its network blocked takes none (Modal refuses in its words:
	 * FAILED_PRECONDITION). The token ends with the sandbox (probed live 12-08).
	 */
	async port(id: string, port: number, ctx: HostCall): Promise<PortOpen> {
		void ctx;
		const { url, token } = await (await this.#sandbox(id)).createConnectToken({ port });
		return { url, auth: { type: "provider_token", header: "Authorization", value: `Bearer ${token}` } };
	}

	/**
	 * exec in binary mode, as root (Modal containers always run as root), outside computerd, under PID_WRAPPER
	 * (./hosted/scripts.ts): Modal has no kill for an exec, so kill runs pidKill in an exec of its own, which ends the
	 * process and every process under it, then closes its stdin. Not once wait() read its exit: its pid may be another's.
	 */
	async #exec(id: string, argv: readonly string[], ctx: HostCall): Promise<MachineProcess> {
		const sandbox = await this.#sandbox(id);
		const program = await sandbox.exec([...PID_WRAPPER, ...argv], { mode: "binary" });
		const { stderr, pid } = pidStderr(program.stderr);
		let exited = false;
		let waited: Promise<number> | undefined;
		return {
			stdout: program.stdout,
			stderr,
			write: (bytes) => program.stdin.writeBytes(bytes),
			end: () => program.stdin.close(),
			wait: () => (waited ??= program.wait().then((code) => ((exited = true), code))),
			kill: async () => {
				try {
					const target = exited ? undefined : await pid(ctx.timeoutMs);
					if (target !== undefined && !exited) await (await sandbox.exec(pidKill(target), { mode: "binary" })).wait();
				} catch {
					// Best effort: kill never throws.
				}
				await program.stdin.close().catch(() => {});
			},
		};
	}
}

/**
 * Computers that are Modal sandboxes on the VM runtime, or on gVisor with a GPU, on the shared adapter. The daemon is
 * streamed in through an exec's stdin right after create, while the sandbox's command, the entrypoint, waits for it and
 * then becomes `computerd init`. A connection is `computerd stdio` through exec, so a computer with network none is still
 * reached. Modal ends each sandbox at its timeout, so the lifetime is the vendor's. A spec may size a computer (cpus,
 * memoryMb) and name the uid its programs run as, never root.
 */
export class ModalProvider extends HostedProvider {
	/**
	 * The provider contract's prepareImage (its descriptor declares it): the box image the release publishes, by its
	 * public registry tag (box-image.ts), which has the Archil client and its root helper. No call: Modal pulls a
	 * registry tag at the first create from it in a workspace (images.fromRegistry), so there is nothing to pull ahead of
	 * it, and onWait is never told (the claim's wait is the create's). A sandbox with GPUs starts from the same image.
	 */
	async prepareImage(): Promise<Result<string>> {
		return ok(boxImageRef());
	}

	constructor(options: ModalProviderOptions) {
		const { app, timeouts = {}, connect, ...rest } = options ?? ({} as ModalProviderOptions);
		const sdk = options?.sdk as SdkClient | undefined;
		const lacks = [
			["apps.fromName", sdk?.apps?.fromName],
			["images.fromRegistry", sdk?.images?.fromRegistry],
			["sandboxes.create", sdk?.sandboxes?.create],
			["sandboxes.fromId", sdk?.sandboxes?.fromId],
			["sandboxes.list", sdk?.sandboxes?.list],
		].filter(([, fn]) => typeof fn !== "function");
		if (lacks.length > 0) throw new Error(`options.sdk must be a Modal client; it lacks ${lacks.map(([name]) => name).join(", ")}`);
		if (typeof app !== "string" || app.trim() === "") throw new Error("options.app, the Modal app's name, is required");
		const via = connectOf(MODAL, { connect });
		const refused = kindRefusal(MODAL, { kind: rest.kind, connect: via });
		if (refused !== undefined) throw new Error(refused);
		super(new ModalHost(sdk as SdkClient, app, via), { ...rest, timeouts: { ...MODAL_TIMEOUTS, ...timeouts } });
	}
}
