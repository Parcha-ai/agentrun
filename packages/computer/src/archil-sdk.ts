// The slice of Archil's JS SDK (the `disk` package) this package calls, as types, and how an error it throws is read. The
// host of a run's sandboxes (./archil.ts) and that of the lasting ones (./archil-lasting.ts) both call through it.
// Sources, from disk@1.15.1: S = dist/src-*.mjs (the SDK's code), T = dist/archil-*.d.mts (its types and docs).
import type { ComputerErrorCode } from "./result.js";

/** One output chunk of a process (T SandboxProcessOutput). */
export interface SdkOutput {
	stream: "stdout" | "stderr";
	data: Uint8Array;
}

/** A process run() started (T SandboxProcess), as far as exec calls it. */
export interface SdkProcess {
	output: AsyncIterable<SdkOutput>;
	/** Whether its connection is open. A pause or a stop of the sandbox closes it, and the process of a paused one lives on. */
	readonly connected: boolean;
	sendInput(data: Uint8Array): Promise<void>;
	closeStdin(): Promise<void>;
	/** Where its connection is not open, it opens another (S), and Archil wakes a paused sandbox for one (live, 12-29). */
	kill(): Promise<void>;
	/** Lets go of the process without ending it: what it runs keeps running. */
	disconnect(): Promise<void>;
	wait(): Promise<{ status: string; exitCode?: number }>;
}

/** A sandbox's outbound rule (T SandboxNetwork). */
export interface SdkNetwork {
	egress?: { default?: string; allow?: unknown[]; deny?: unknown[]; drain_on_pause?: unknown[] };
}

/** A rule this package gives a sandbox: nothing gets out but what it allows, and what it denies stays shut even so. */
export interface SdkRule {
	default: "deny";
	allow?: string[];
	deny?: string[];
}

/** One port token's metadata (T SandboxPortToken); create alone gives its secret and address (T CreatedSandboxPortToken). */
export interface SdkPortToken {
	id: string;
	port: number;
}

/**
 * A sandbox as the SDK gives one (T Sandbox): its fields as last read, and the calls this package makes. With wait false a
 * call answers as soon as Archil took it; without, the SDK polls until it is done, with no bound of its own (S).
 */
export interface SdkSandbox {
	id: string;
	name?: string;
	status: string;
	labels?: Record<string, string>;
	vcpuCount?: number;
	memSizeMiB?: number;
	/** The longest one session runs, and what Archil does then. */
	maxTtlSeconds?: number;
	onTimeout?: string;
	idleTtlSeconds?: number;
	/** The disks mounted at each boot, the sandbox's own root disk not among them. */
	mounts?: unknown[];
	/** The ports its own services publish (T SandboxEndpoint). */
	endpoints?: unknown[];
	createdAt?: Date;
	/** When its last session ended. Archil's reference gives the field no words of its own. */
	finishedAt?: Date;
	exitReason?: string;
	run(command: string, options: { env: Record<string, string>; collectOutput: false }): Promise<SdkProcess>;
	start(options: { wait: false }): Promise<unknown>;
	stop(options?: { wait: false }): Promise<unknown>;
	pause(options?: { wait: false }): Promise<unknown>;
	resume(options?: { wait: false }): Promise<unknown>;
	/** Pauses a source that runs, and forks its memory with its disk; one that is stopped it leaves as it is (S). */
	fork(options: { name: string; labels: Record<string, string>; wait: false }): Promise<SdkSandbox>;
	getNetwork(): Promise<SdkNetwork>;
	updateNetwork(network: { egress: { default: "deny" } }): Promise<SdkNetwork>;
	/** The ports made public by a call (T SandboxEndpoint). */
	listPorts(): Promise<unknown[]>;
	/** ttl: a Go duration, such as "90s". */
	createPortToken(port: number, options: { ttl: string }): Promise<SdkPortToken & { hostname: string; token: string }>;
	listPortTokens(): Promise<SdkPortToken[]>;
	deletePortToken(id: string): Promise<void>;
	setTimeout(options: { timeoutSeconds: number; idleTtlSeconds: number }): Promise<unknown>;
	delete(): Promise<unknown>;
}

/** What create sends (T CreateSandboxRequest), as far as the host fills it. */
export interface SdkCreate {
	name: string;
	baseImage: string;
	labels: Record<string, string>;
	maxTtlSeconds: number;
	/** What Archil does at maxTtlSeconds: delete it, or pause it (Archil's default). */
	onTimeout: "delete" | "pause";
	idleTtlSeconds: number;
	vcpuCount?: number;
	memSizeMiB?: number;
	network?: { egress: SdkRule };
}

/** The client's sandboxes (T Sandboxes). */
export interface SdkClient {
	sandboxes: {
		create(request: SdkCreate, options: { wait: boolean }): Promise<SdkSandbox>;
		get(id: string): Promise<SdkSandbox>;
		list(options?: { namePrefix: string }): Promise<SdkSandbox[]>;
	};
}

/** The SDK's errors carry the HTTP status (S ArchilError.status); a call that got no answer at all has none. */
export const statusOf = (error: unknown): number | undefined => {
	const status = (error as { status?: unknown } | null)?.status;
	return typeof status === "number" ? status : undefined;
};

export function codeOf(error: unknown): ComputerErrorCode {
	const status = statusOf(error);
	if (status === 404) return "not_found";
	if (status === 401 || status === 403) return "denied";
	if (status === 409) return "exists";
	if (status === 400 || status === 422) return "invalid";
	if (status === 429 || status === 503) return "limit";
	return "vendor";
}
